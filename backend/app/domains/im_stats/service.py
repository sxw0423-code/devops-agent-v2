"""企业 IM business statistics service: CRUD, preset import, preview, Gateway relay, and multi-worker scheduler."""
from __future__ import annotations

from datetime import datetime, time as dt_time, timedelta, timezone
import logging
import re
from typing import Any
import uuid

import httpx
from sqlalchemy import delete, desc, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Datasource, ElastAlertTarget, ReportDispatchLog, ImStatJob
from app.domains.elastalert.service import build_gateway_client
from app.domains.im_stats.engine import (
    EsClusterConn,
    execute_job_metrics,
    validate_index_pattern,
)
from app.domains.im_stats.presets import get_preset_by_key
from app.infra.scheduling import PeriodicScheduler, check_scheduled_run_gate, is_within_schedule_window, prune_dispatch_logs, resolve_tz
from app.infra.audit import record_audit

logger = logging.getLogger("devops_agent_v2.im_stats.service")

REPORT_TYPE_PREFIX = "im_stats:"
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_VALID_TIME_RANGES = {"yesterday", "today", "last_1h"}
_VALID_FORMAT_STYLES = {"standard", "grouped_compact", "grouped_numbered", "dimension"}
_VALID_METRIC_TYPES = {"standard", "dimension"}
_VALID_SUCCESS_MODES = {"none", "terms", "query"}
_MAX_SCHEDULED_RETRIES = 3
MAX_JOB_LOG_HISTORY = 30


def normalize_receivers(raw: list[str] | str | None) -> list[str]:
    if raw is None:
        return []
    tokens = re.split(r"[,，;\s]+", raw) if isinstance(raw, str) else [str(x or "") for x in raw]
    out: list[str] = []
    seen: set[str] = set()
    for t in tokens:
        v = t.strip()
        if not v:
            continue
        if any(ch in v for ch in ("\r", "\n", "\x00")):
            raise ValueError(f"接收人包含非法字符: {v[:32]}")
        if v not in seen:
            seen.add(v)
            out.append(v)
    return out


def normalize_metric_item(raw: dict[str, Any], idx: int) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ValueError(f"第 {idx + 1} 条指标配置必须为对象")
    name = str(raw.get("name") or "").strip()
    if not name:
        raise ValueError(f"第 {idx + 1} 条指标名称不能为空")
    index = validate_index_pattern(str(raw.get("index") or ""))
    query = str(raw.get("query") or "").strip()
    if not query:
        raise ValueError(f"指标 `{name}` 的查询语句不能为空")
    metric_type = str(raw.get("metric_type") or "standard").strip().lower()
    if metric_type not in _VALID_METRIC_TYPES:
        raise ValueError(f"指标 `{name}` 类型无效: {metric_type}")
    success_mode = str(raw.get("success_mode") or "none").strip().lower()
    if success_mode not in _VALID_SUCCESS_MODES:
        raise ValueError(f"指标 `{name}` 成功率模式无效: {success_mode}")

    raw_codes = raw.get("success_codes") or []
    if isinstance(raw_codes, str):
        codes = [c.strip() for c in re.split(r"[,，;\n]+", raw_codes) if c.strip()]
    else:
        codes = [str(c).strip() for c in raw_codes if str(c).strip()]

    agg_fields_out: list[dict[str, str]] = []
    for f in raw.get("agg_fields") or []:
        if isinstance(f, str) and f.strip():
            agg_fields_out.append({"field": f.strip(), "label": f.strip(), "prefix": "", "item_label": "数量"})
        elif isinstance(f, dict) and str(f.get("field") or "").strip():
            fname = str(f["field"]).strip()
            agg_fields_out.append(
                {
                    "field": fname,
                    "label": str(f.get("label") or fname).strip(),
                    "prefix": str(f.get("prefix") or "").strip(),
                    "item_label": str(f.get("item_label") or raw.get("agg_label") or "数量").strip() or "数量",
                }
            )
    if metric_type == "dimension" and not agg_fields_out:
        raise ValueError(f"维度聚合指标 `{name}` 至少需要配置 1 个聚合字段")

    return {
        "name": name[:128],
        "group": str(raw.get("group") or "").strip()[:128],
        "datasource_id": str(raw.get("datasource_id") or "").strip()[:64],
        "index": index,
        "query": query[:4000],
        "metric_type": metric_type,
        "calc_tps": bool(raw.get("calc_tps", metric_type == "standard")),
        "success_mode": success_mode,
        "success_field": str(raw.get("success_field") or "").strip()[:128],
        "success_codes": codes[:50],
        "success_query": str(raw.get("success_query") or "").strip()[:2000],
        "agg_fields": agg_fields_out[:10],
        "agg_size": max(1, min(500, int(raw.get("agg_size") or 100))),
        "agg_label": str(raw.get("agg_label") or "数量").strip()[:32] or "数量",
        "enabled": bool(raw.get("enabled", True)),
    }


def normalize_job_payload(raw: dict[str, Any]) -> dict[str, Any]:
    name = str(raw.get("name") or "").strip()
    if not name or len(name) > 128:
        raise ValueError("任务名称必填且不超过 128 字符")
    schedule_time = str(raw.get("schedule_time") or "08:00").strip()
    if not _TIME_RE.match(schedule_time):
        raise ValueError("定时发送时间必须为 HH:MM 格式（如 08:00）")
    raw_wd = raw.get("schedule_weekdays")
    if raw_wd is None:
        weekdays = [0, 1, 2, 3, 4, 5, 6]
    else:
        weekdays = sorted({int(w) for w in raw_wd if 0 <= int(w) <= 6}) or [0, 1, 2, 3, 4, 5, 6]
    tz_name = str(raw.get("timezone") or "Asia/Shanghai").strip() or "Asia/Shanghai"
    resolve_tz(tz_name)
    time_range = str(raw.get("time_range") or "yesterday").strip().lower()
    if time_range not in _VALID_TIME_RANGES:
        raise ValueError(f"时间范围不支持: {time_range}")
    format_style = str(raw.get("format_style") or "standard").strip().lower()
    if format_style not in _VALID_FORMAT_STYLES:
        raise ValueError(f"消息排版风格不支持: {format_style}")

    receivers = normalize_receivers(raw.get("receivers"))
    raw_metrics = raw.get("metrics")
    if not isinstance(raw_metrics, list) or not raw_metrics:
        raise ValueError("至少需要配置 1 条统计指标")
    metrics = [normalize_metric_item(m, idx) for idx, m in enumerate(raw_metrics)]

    enabled = bool(raw.get("enabled", False))
    default_ds_id = str(raw.get("default_datasource_id") or "").strip()
    gateway_target_id = str(raw.get("gateway_target_id") or "").strip()
    if enabled:
        if not gateway_target_id:
            raise ValueError("开启定时推送前，请先选择 企业 IM推送 Gateway 目标")
        if not receivers:
            raise ValueError("开启定时推送前，至少需要配置 1 个 企业 IM接收人工号")
        active_metrics = [m for m in metrics if m["enabled"]]
        if not active_metrics:
            raise ValueError("开启定时推送前，至少需要启用 1 条统计指标")
        if not default_ds_id and any(not m["datasource_id"] for m in active_metrics):
            raise ValueError("开启定时推送前，请配置默认 ES 集群或为每条指标指定 ES 集群")

    return {
        "name": name,
        "system_name": str(raw.get("system_name") or "").strip()[:128],
        "description": str(raw.get("description") or "").strip()[:1000],
        "title_template": str(raw.get("title_template") or "【{name}】{date}数据统计").strip()[:255]
        or "【{name}】{date}数据统计",
        "enabled": enabled,
        "schedule_time": schedule_time,
        "schedule_weekdays": weekdays,
        "timezone": tz_name,
        "time_range": time_range,
        "default_datasource_id": default_ds_id,
        "gateway_target_id": gateway_target_id,
        "receivers": receivers,
        "format_style": format_style,
        "prepend_timestamp": bool(raw.get("prepend_timestamp", False)),
        "metrics": metrics,
    }


def compute_next_run_iso(job: ImStatJob, now: datetime | None = None) -> str | None:
    if not job.enabled:
        return None
    tz = resolve_tz(job.timezone)
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    hh, mm = [int(p) for p in (job.schedule_time or "08:00").split(":", 1)]
    weekdays = set(job.schedule_weekdays or [0, 1, 2, 3, 4, 5, 6])
    for offset in range(8):
        cand_date = cur.date() + timedelta(days=offset)
        if cand_date.weekday() not in weekdays:
            continue
        cand = datetime.combine(cand_date, dt_time(hh, mm), tzinfo=tz)
        if cand > cur:
            return cand.isoformat()
    return None


def serialize_job(
    job: ImStatJob,
    *,
    last_log: ReportDispatchLog | None = None,
    ds_name_map: dict[str, str] | None = None,
    gw_name_map: dict[str, str] | None = None,
) -> dict[str, Any]:
    ds_map = ds_name_map or {}
    gw_map = gw_name_map or {}
    return {
        "id": job.id,
        "name": job.name,
        "system_name": job.system_name or "",
        "description": job.description,
        "title_template": job.title_template,
        "enabled": bool(job.enabled),
        "schedule_time": job.schedule_time,
        "schedule_weekdays": list(job.schedule_weekdays or [0, 1, 2, 3, 4, 5, 6]),
        "timezone": job.timezone,
        "time_range": job.time_range,
        "default_datasource_id": job.default_datasource_id,
        "default_datasource_name": ds_map.get(job.default_datasource_id, ""),
        "gateway_target_id": job.gateway_target_id,
        "gateway_target_name": gw_map.get(job.gateway_target_id, ""),
        "receivers": list(job.receivers or []),
        "format_style": job.format_style,
        "prepend_timestamp": bool(job.prepend_timestamp),
        "metrics": list(job.metrics or []),
        "next_run_at": compute_next_run_iso(job),
        "last_run": serialize_log(last_log) if last_log is not None else None,
        "created_by": job.created_by,
        "updated_by": job.updated_by,
        "created_at": job.created_at.isoformat() if job.created_at else None,
        "updated_at": job.updated_at.isoformat() if job.updated_at else None,
    }


def serialize_log(row: ReportDispatchLog) -> dict[str, Any]:
    job_id = row.report_type[len(REPORT_TYPE_PREFIX):] if row.report_type.startswith(REPORT_TYPE_PREFIX) else ""
    return {
        "id": row.id,
        "job_id": job_id,
        "report_type": row.report_type,
        "period_key": row.period_key,
        "trigger_mode": row.trigger_mode,
        "triggered_by": row.triggered_by,
        "receivers": list(row.recipients or []),
        "subject": row.subject,
        "status": row.status,
        "summary": row.summary or {},
        "error_detail": row.error_detail or "",
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "finished_at": row.finished_at.isoformat() if row.finished_at else None,
    }


async def load_es_connections(db: AsyncSession, secret_box: Any) -> dict[str, EsClusterConn]:
    rows = (
        await db.execute(
            select(Datasource).where(Datasource.kind == "elasticsearch", Datasource.enabled.is_(True))
        )
    ).scalars().all()
    out: dict[str, EsClusterConn] = {}
    for ds in rows:
        opts = ds.options if isinstance(ds.options, dict) else {}
        out[ds.id] = EsClusterConn(
            id=ds.id,
            name=ds.name,
            endpoint=ds.endpoint,
            username=ds.username or "",
            secret=secret_box.decrypt(ds.encrypted_secret) if ds.encrypted_secret else "",
            verify_tls=bool(opts.get("verify_tls", True)),
            timeout=max(5.0, min(180.0, float(opts.get("timeout") or 60))),
        )
    return out


async def import_preset_jobs(
    db: AsyncSession,
    *,
    preset_keys: list[str],
    default_datasource_id: str,
    secondary_datasource_id: str = "",
    gateway_target_id: str = "",
    receivers: list[str] | str | None = None,
    overwrite_existing: bool = False,
    actor: str,
) -> dict[str, Any]:
    clean_receivers = normalize_receivers(receivers)
    created: list[str] = []
    updated: list[str] = []
    skipped: list[str] = []

    for key in preset_keys:
        preset = get_preset_by_key(str(key).strip())
        if preset is None:
            skipped.append(str(key))
            continue
        metrics: list[dict[str, Any]] = []
        for m in preset["metrics"]:
            item = dict(m)
            uses_sec = bool(item.pop("uses_secondary_cluster", False))
            if uses_sec and secondary_datasource_id:
                item["datasource_id"] = secondary_datasource_id
            metrics.append(item)

        payload = normalize_job_payload(
            {
                "name": preset["name"],
                "system_name": str(preset.get("system_name") or "").strip(),
                "description": preset["description"],
                "title_template": preset["title_template"],
                "enabled": False,  # Imported disabled by default so operator verifies preview before enabling schedule
                "schedule_time": preset.get("schedule_time", "08:00"),
                "schedule_weekdays": [0, 1, 2, 3, 4, 5, 6],
                "timezone": "Asia/Shanghai",
                "time_range": "yesterday",
                "default_datasource_id": default_datasource_id,
                "gateway_target_id": gateway_target_id,
                "receivers": clean_receivers,
                "format_style": preset["format_style"],
                "prepend_timestamp": False,
                "metrics": metrics,
            }
        )

        existing = (
            await db.execute(select(ImStatJob).where(ImStatJob.name == payload["name"]))
        ).scalar_one_or_none()
        if existing is not None:
            if not overwrite_existing:
                skipped.append(payload["name"])
                continue
            for k, v in payload.items():
                setattr(existing, k, v)
            existing.updated_by = actor
            updated.append(existing.name)
        else:
            db.add(ImStatJob(**payload, created_by=actor, updated_by=actor))
            created.append(payload["name"])

    await db.commit()
    await record_audit(
        db,
        actor=actor,
        action="import_im_notify_stat_presets",
        resource_type="im_notify_stat_job",
        resource_id=",".join(preset_keys)[:64],
        detail={"created": created, "updated": updated, "skipped": skipped},
    )
    return {"created": created, "updated": updated, "skipped": skipped}


async def preview_stat_job(
    db: AsyncSession,
    job: ImStatJob,
    *,
    secret_box: Any,
    time_range: str | None = None,
    target_date: str | None = None,
    es_transport: httpx.AsyncBaseTransport | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    conn_map = await load_es_connections(db, secret_box)
    return await execute_job_metrics(
        job_name=job.name,
        system_name=job.system_name or "",
        title_template=job.title_template,
        format_style=job.format_style,
        metrics=list(job.metrics or []),
        default_datasource_id=job.default_datasource_id,
        conn_map=conn_map,
        time_range=time_range or job.time_range,
        tz_name=job.timezone,
        target_date=target_date,
        now=now,
        es_transport=es_transport,
    )


async def prune_job_logs(db: AsyncSession, report_type: str, *, keep: int = MAX_JOB_LOG_HISTORY) -> None:
    await prune_dispatch_logs(db, report_type, keep=keep)


async def dispatch_stat_job(
    db: AsyncSession,
    job: ImStatJob,
    *,
    secret_box: Any,
    trigger_mode: str = "manual",
    triggered_by: str = "operator",
    override_receivers: list[str] | str | None = None,
    time_range: str | None = None,
    target_date: str | None = None,
    es_transport: httpx.AsyncBaseTransport | None = None,
    gateway_transport: httpx.AsyncBaseTransport | None = None,
    now: datetime | None = None,
    period_key_override: str | None = None,
) -> dict[str, Any]:
    receivers = (
        normalize_receivers(override_receivers)
        if override_receivers is not None
        else list(job.receivers or [])
    )
    if not receivers:
        raise ValueError("尚未配置 企业 IM接收人工号")
    if not job.gateway_target_id:
        raise ValueError("尚未绑定 企业 IM推送 Gateway 目标")

    target = await db.get(ElastAlertTarget, job.gateway_target_id)

    tz = resolve_tz(job.timezone)
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    report_type = f"{REPORT_TYPE_PREFIX}{job.id}"
    period_key = period_key_override or f"{cur.date().isoformat()}@{job.schedule_time}"
    dedup_key = f"{report_type}:{period_key}" if trigger_mode == "scheduled" else None

    log_rec = ReportDispatchLog(
        report_type=report_type,
        period_key=period_key,
        dedup_key=dedup_key,
        trigger_mode=trigger_mode,
        triggered_by=triggered_by,
        recipients=receivers,
        cc=[],
        subject=f"【{job.name}】数据统计",
        status="running",
        summary={
            "job_name": job.name,
            "system_name": job.system_name or "",
            "gateway_target_id": job.gateway_target_id,
            "gateway_target_name": target.name if target else "",
        },
        error_detail="",
    )
    db.add(log_rec)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        return {"ok": True, "skipped": True, "reason": "duplicate_period"}
    await db.refresh(log_rec)

    try:
        # Record missing/disabled targets like other failures so retries are bounded.
        if target is None or not target.enabled:
            raise ValueError(f"推送 Gateway 目标 `{job.gateway_target_id}` 不存在或未启用")
        preview = await preview_stat_job(
            db,
            job,
            secret_box=secret_box,
            time_range=time_range,
            target_date=target_date,
            es_transport=es_transport,
            now=now,
        )
        if preview["metric_count"] > 0 and preview["error_count"] >= preview["metric_count"]:
            raise ValueError(f"全部 {preview['metric_count']} 个 ES 统计指标查询失败，已中止推送全 0 报表")
        gw = build_gateway_client(target, secret_box, transport=gateway_transport)
        gw_response = await gw.send_im_notify(
            notify=",".join(receivers),
            description=preview["rendered_text"],
            prepend_timestamp=bool(job.prepend_timestamp),
        )
        log_rec.subject = preview["rendered_text"].splitlines()[0][:255] if preview["rendered_text"] else job.name
        log_rec.status = "sent"
        log_rec.summary = {
            "job_name": job.name,
            "system_name": job.system_name or "",
            "date_label": preview["date_label"],
            "metric_count": preview["metric_count"],
            "error_count": preview["error_count"],
            "gateway_target_id": target.id,
            "gateway_target_name": target.name,
            "gateway_response": str(gw_response)[:300],
            "rendered_preview": preview["rendered_text"][:2000],
        }
        log_rec.finished_at = datetime.now(timezone.utc)
        await db.flush()
        await prune_job_logs(db, report_type)
        await db.commit()
        if trigger_mode != "scheduled":
            await record_audit(
                db,
                actor=triggered_by,
                action="dispatch_im_notify_stat_job",
                resource_type="im_notify_stat_job",
                resource_id=job.id,
                detail={"job_name": job.name, "receivers_count": len(receivers), "gateway_target_id": target.id},
            )
        return {
            "ok": True,
            "skipped": False,
            "log": serialize_log(log_rec),
            "preview": preview,
            "gateway_response": gw_response,
        }
    except Exception as exc:  # noqa: BLE001
        log_rec.status = "failed"
        log_rec.error_detail = str(exc)[:500]
        log_rec.finished_at = datetime.now(timezone.utc)
        if trigger_mode == "scheduled":
            log_rec.dedup_key = None  # allow bounded retries
        await db.flush()
        await prune_job_logs(db, report_type)
        await db.commit()
        if trigger_mode == "scheduled":
            logger.warning("Scheduled im_stats job `%s` failed: %s", job.name, log_rec.error_detail)
            return {"ok": False, "skipped": False, "log": serialize_log(log_rec), "error": log_rec.error_detail}
        raise


def should_trigger_job(job: ImStatJob, now: datetime | None = None) -> tuple[bool, str]:
    if not job.enabled or not job.receivers or not job.gateway_target_id:
        return False, ""
    due, cur = is_within_schedule_window(
        tz_name=job.timezone,
        weekdays=job.schedule_weekdays or [0, 1, 2, 3, 4, 5, 6],
        schedule_time=job.schedule_time or "08:00",
        window_hours=3,
        now=now,
    )
    return (True, f"{cur.date().isoformat()}@{job.schedule_time}") if due else (False, "")


class IMStatsScheduler(PeriodicScheduler):
    task_name = "im-stats-scheduler"

    async def tick_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        db_mgr = self.app.state.db
        async with db_mgr.session_factory() as sess:
            jobs = (
                await sess.execute(select(ImStatJob).where(ImStatJob.enabled.is_(True)))
            ).scalars().all()

        dispatched: list[dict[str, Any]] = []
        for job in jobs:
            try:
                result = await self._dispatch_due(job, now)
            except Exception as exc:
                logger.warning("IMStatsScheduler job %s failed: %s", job.id, type(exc).__name__)
                result = {"ok": False}
            if result is not None:
                dispatched.append({"job_id": job.id, "job_name": job.name, "ok": result.get("ok", False)})
        return {"triggered_count": len(dispatched), "items": dispatched}

    async def _dispatch_due(self, job: ImStatJob, now: datetime | None) -> dict[str, Any] | None:
        db_mgr = self.app.state.db
        redis_bus = self.app.state.redis_bus
        due, period_key = should_trigger_job(job, now=now)
        if not due:
            return None
        report_type = f"{REPORT_TYPE_PREFIX}{job.id}"
        lock_key = f"im_stats:{job.id}:{period_key}"
        async with redis_bus.hold_lock(lock_key, ttl_seconds=180, renew_interval=60.0) as acquired:
            if not acquired:
                return None
            async with db_mgr.session_factory() as sess:
                fresh = await sess.get(ImStatJob, job.id)
                if fresh is None or should_trigger_job(fresh, now=now) != (True, period_key):
                    return None
                scope = (
                    ReportDispatchLog.report_type == report_type,
                    ReportDispatchLog.period_key == period_key,
                    ReportDispatchLog.trigger_mode == "scheduled",
                )
                blocked = await check_scheduled_run_gate(
                    sess, ReportDispatchLog, scope, now=now,
                    done_statuses=("sent",),
                    stale_values={"dedup_key": None, "error_detail": "stale_running_recovered"},
                    max_retries=_MAX_SCHEDULED_RETRIES,
                )
                if blocked:
                    return None
                return await dispatch_stat_job(
                    sess,
                    fresh,
                    secret_box=self.app.state.secret_box,
                    trigger_mode="scheduled",
                    triggered_by="scheduler",
                    es_transport=getattr(self.app.state, "elastalert_es_transport", None),
                    gateway_transport=getattr(self.app.state, "elastalert_gateway_transport", None),
                    now=now,
                    period_key_override=period_key,
                )
