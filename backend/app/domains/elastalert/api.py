"""ElastAlert V2 REST APIs: Targets (1-line token), Channels, Directory Catalog, Preview, Simulate, Propose."""
from __future__ import annotations

from typing import Any, Literal
from urllib.parse import urlparse

import yaml
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_db, require_admin, require_perm
from app.db.models import Datasource, ElastAlertChannelTemplate, ElastAlertRule, ElastAlertTarget, SystemSetting
from app.domains.elastalert.form_schema import derive_form_schema
from app.domains.elastalert.gateway_client import GatewayClientError
from app.domains.elastalert.rules_engine import PatchOp, simulate_rule_hits, validate_channel_config
from app.domains.elastalert.sentence_helper import summarize_rule_doc, synthesize_rule_hybrid
from app.domains.elastalert.weekly_report import (
    build_weekly_report_data,
    build_weekly_subject,
    compute_last_full_week,
    compute_next_run_iso,
    dispatch_weekly_report,
    generate_ai_weekly_insights_with_status,
    list_weekly_report_logs,
    load_weekly_report_config,
    normalize_platform_base_url,
    render_weekly_report_html,
    render_weekly_report_text,
    save_weekly_report_config,
)
from app.infra.mailer import extract_request_base_url, load_smtp_config
from app.infra.settings_store import load_llm_profiles
from app.domains.elastalert.service import (
    build_gateway_client,
    create_rule_approval_proposal,
    preview_new_rule_change,
    preview_patch_rule_change,
    sync_target_inventory,
)
from app.domains.elastalert.stats_service import (
    build_daily_stats_overview,
    empty_rule_stats,
    load_daily_stats_index,
    query_rule_hourly_stats,
    sync_target_daily_stats,
)
from app.infra.audit import record_audit, validate_outbound_url

router = APIRouter(prefix="/api/v2/elastalert", tags=["elastalert"])


class TargetUpsert(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,62}$")
    name: str = Field(min_length=1, max_length=128)
    env: str = Field(default="prod", min_length=1, max_length=64)
    gateway_url: str = Field(min_length=4, max_length=512)
    verify_tls: bool = True
    token: str | None = None
    clear_token: bool = False
    default_cluster_id: str = ""
    enabled: bool = True


def _target_public(t: ElastAlertTarget) -> dict[str, Any]:
    return {
        "id": t.id, "name": t.name, "env": t.env, "gateway_url": t.gateway_url,
        "verify_tls": True if t.verify_tls is None else bool(t.verify_tls),
        "has_token": bool(t.encrypted_token), "default_cluster_id": t.default_cluster_id,
        "status": t.status, "last_cursor": t.last_cursor,
        "last_synced_at": t.last_synced_at.isoformat() if t.last_synced_at else None,
        "enabled": t.enabled,
    }


@router.get("/targets")
async def list_targets(_: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")), db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(ElastAlertTarget).order_by(ElastAlertTarget.env, ElastAlertTarget.name))).scalars().all()
    return [_target_public(t) for t in rows]


@router.put("/targets/{target_id}")
async def upsert_target(
    target_id: str,
    body: TargetUpsert,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    if body.id != target_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    try:
        gw_url = validate_outbound_url(body.gateway_url).rstrip("/")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    box = request.app.state.secret_box
    rec = await db.get(ElastAlertTarget, target_id)
    if rec is None:
        if not body.token or len(body.token.strip()) < 16:
            raise HTTPException(status_code=422, detail="新建目标必须提供至少 16 位的共享 GATEWAY_TOKEN")
        rec = ElastAlertTarget(
            id=target_id, name=body.name.strip(), env=body.env.strip(), gateway_url=gw_url,
            verify_tls=body.verify_tls,
            encrypted_token=box.encrypt(body.token.strip()), default_cluster_id=body.default_cluster_id.strip(),
            enabled=body.enabled,
        )
        db.add(rec)
    else:
        rec.name, rec.env, rec.gateway_url = body.name.strip(), body.env.strip(), gw_url
        rec.verify_tls = body.verify_tls
        rec.default_cluster_id, rec.enabled = body.default_cluster_id.strip(), body.enabled
        if body.clear_token:
            rec.encrypted_token = ""
        elif body.token:
            if len(body.token.strip()) < 16:
                raise HTTPException(status_code=422, detail="共享 Token 至少 16 位")
            rec.encrypted_token = box.encrypt(body.token.strip())
    await db.commit()
    await db.refresh(rec)
    await record_audit(db, actor=principal.username, action="upsert_elastalert_target", resource_type="elastalert_target", resource_id=target_id)
    return _target_public(rec)


@router.delete("/targets/{target_id}")
async def delete_target(target_id: str, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    rec = await db.get(ElastAlertTarget, target_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="目标不存在")
    await db.delete(rec)
    await db.commit()
    await record_audit(db, actor=principal.username, action="delete_elastalert_target", resource_type="elastalert_target", resource_id=target_id)
    return {"ok": True}


@router.post("/targets/{target_id}/test")
async def test_target_gateway(target_id: str, request: Request, _: Principal = Depends(require_perm("elastalert:propose")), db: AsyncSession = Depends(get_db)):
    t = await db.get(ElastAlertTarget, target_id)
    if t is None:
        raise HTTPException(status_code=404, detail="目标不存在")
    try:
        res = await build_gateway_client(t, request.app.state.secret_box, transport=request.app.state.elastalert_gateway_transport).health()
        t.status = "online" if res.get("ok") else "offline"
        await db.commit()
        return res
    except Exception as exc:  # noqa: BLE001
        t.status = "offline"
        await db.commit()
        return {"ok": False, "detail": f"{type(exc).__name__}: {str(exc)[:180]}"}


@router.post("/targets/{target_id}/sync")
async def sync_target_endpoint(
    target_id: str,
    request: Request,
    full: bool = False,
    principal: Principal = Depends(require_perm("elastalert:propose")),
    db: AsyncSession = Depends(get_db),
):
    if not await request.app.state.redis_bus.allow_rate(f"ea_sync:{principal.username}", limit=15, window_seconds=60):
        raise HTTPException(status_code=429, detail="台账同步频次超限")
    t = await db.get(ElastAlertTarget, target_id)
    if t is None or not t.enabled:
        raise HTTPException(status_code=404, detail="目标不存在或已停用")
    try:
        res = await sync_target_inventory(db, t, request.app.state.secret_box, full=full, transport=request.app.state.elastalert_gateway_transport)
        await record_audit(db, actor=principal.username, action="sync_elastalert_inventory", resource_type="elastalert_target", resource_id=target_id, detail=res)
        return res
    except GatewayClientError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.post("/targets/{target_id}/sync-stats")
async def sync_target_stats_endpoint(
    target_id: str,
    request: Request,
    days: int = Query(default=7, ge=1, le=30),
    tz: str = Query(default="Asia/Shanghai"),
    principal: Principal = Depends(require_perm("elastalert:propose")),
    db: AsyncSession = Depends(get_db),
):
    if not await request.app.state.redis_bus.allow_rate(f"ea_stats_sync:{principal.username}", limit=15, window_seconds=60):
        raise HTTPException(status_code=429, detail="统计同步频次超限")
    t = await db.get(ElastAlertTarget, target_id)
    if t is None or not t.enabled:
        raise HTTPException(status_code=404, detail="目标不存在或已停用")
    try:
        res = await sync_target_daily_stats(
            db, t, request.app.state.secret_box, days=days, tz=tz, transport=request.app.state.elastalert_gateway_transport,
        )
        await record_audit(db, actor=principal.username, action="sync_elastalert_daily_stats", resource_type="elastalert_target", resource_id=target_id, detail={"available": res.get("available"), "synced_rules": res.get("synced_rules")})
        return res
    except GatewayClientError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.post("/stats/sync")
async def sync_all_targets_stats_endpoint(
    request: Request,
    days: int = Query(default=7, ge=1, le=30),
    tz: str = Query(default="Asia/Shanghai"),
    principal: Principal = Depends(require_perm("elastalert:propose")),
    db: AsyncSession = Depends(get_db),
):
    if not await request.app.state.redis_bus.allow_rate(f"ea_stats_sync:{principal.username}", limit=15, window_seconds=60):
        raise HTTPException(status_code=429, detail="统计同步频次超限")
    targets = (await db.execute(select(ElastAlertTarget).where(ElastAlertTarget.enabled.is_(True)))).scalars().all()
    results = []
    for t in targets:
        try:
            r = await sync_target_daily_stats(
                db, t, request.app.state.secret_box, days=days, tz=tz, transport=request.app.state.elastalert_gateway_transport,
            )
            results.append(r)
        except Exception as exc:  # noqa: BLE001
            results.append({"ok": False, "available": False, "target_id": t.id, "target_name": t.name, "reason": f"{type(exc).__name__}: {str(exc)[:120]}"})
    await record_audit(db, actor=principal.username, action="sync_elastalert_daily_stats_all", resource_type="elastalert", resource_id="all", detail={"targets": len(results)})
    return {
        "ok": True,
        "any_available": any(r.get("available") for r in results),
        "synced_rules": sum(int(r.get("synced_rules") or 0) for r in results),
        "results": results,
    }


@router.get("/stats/daily")
async def get_daily_stats_overview(
    target_id: str | None = None,
    days: int = Query(default=7, ge=1, le=30),
    tz: str = Query(default="Asia/Shanghai"),
    _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")),
    db: AsyncSession = Depends(get_db),
):
    return await build_daily_stats_overview(db, target_id=target_id, days=days, tz=tz)


class ChannelUpsert(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,62}$")
    name: str = Field(min_length=1, max_length=128)
    channel_type: Literal["alertmanager", "email", "webhook"] = "alertmanager"
    config: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


@router.get("/channels")
async def list_channels(_: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")), db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(ElastAlertChannelTemplate).order_by(ElastAlertChannelTemplate.name))).scalars().all()
    return [{"id": c.id, "name": c.name, "channel_type": c.channel_type, "config": c.config, "enabled": c.enabled, "updated_by": c.updated_by} for c in rows]


@router.put("/channels/{ch_id}")
async def upsert_channel(ch_id: str, body: ChannelUpsert, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    if body.id != ch_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    try:
        validate_channel_config(body.config)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    rec = await db.get(ElastAlertChannelTemplate, ch_id)
    if rec is None:
        rec = ElastAlertChannelTemplate(id=ch_id, name=body.name.strip(), channel_type=body.channel_type, config=body.config, enabled=body.enabled, updated_by=principal.username)
        db.add(rec)
    else:
        rec.name, rec.channel_type, rec.config, rec.enabled, rec.updated_by = body.name.strip(), body.channel_type, body.config, body.enabled, principal.username
    await db.commit()
    return {"id": rec.id, "name": rec.name, "channel_type": rec.channel_type, "config": rec.config, "enabled": rec.enabled}


@router.delete("/channels/{ch_id}")
async def delete_channel(ch_id: str, _: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    rec = await db.get(ElastAlertChannelTemplate, ch_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="渠道模板不存在")
    await db.delete(rec)
    await db.commit()
    return {"ok": True}


def _host_of(ep: str) -> str:
    s = (ep or "").strip()
    if not s:
        return ""
    p = urlparse(s if "://" in s else f"http://{s}")
    return (p.hostname or s.split(":")[0]).lower()


async def _load_es_cluster_maps(db: AsyncSession) -> tuple[dict[str, Datasource], dict[str, Datasource], list[dict[str, Any]]]:
    rows = (await db.execute(select(Datasource).where(Datasource.kind == "elasticsearch", Datasource.enabled.is_(True)))).scalars().all()
    by_id: dict[str, Datasource] = {d.id: d for d in rows}
    by_host: dict[str, Datasource] = {}
    for d in rows:
        prod_ep = str((d.options or {}).get("prod_es_endpoint") or "").strip()
        if prod_ep:
            by_host[_host_of(prod_ep)] = d
        oa_h = _host_of(d.endpoint)
        if oa_h and oa_h not in by_host:
            by_host[oa_h] = d
    clusters = [{"id": d.id, "name": d.name, "has_prod_endpoint": bool((d.options or {}).get("prod_es_endpoint"))} for d in rows]
    return by_id, by_host, clusters


def _resolve_rule_cluster_label(
    r: ElastAlertRule,
    by_id: dict[str, Datasource],
    by_host: dict[str, Datasource],
    *,
    raw_host: str | None = None,
) -> tuple[str, str]:
    if raw_host is None:
        doc = yaml.safe_load(r.redacted_yaml) if r.redacted_yaml else {}
        host_val = str(doc.get("es_host") or "").strip() if isinstance(doc, dict) else ""
    else:
        host_val = raw_host.strip()
    if host_val:
        ds = by_host.get(_host_of(host_val))
        if ds is not None:
            return ds.id, ds.name
    if r.cluster_id and r.cluster_id in by_id:
        return r.cluster_id, by_id[r.cluster_id].name
    if host_val:
        return "", "独立生产 ES 集群（待设置页登记）"
    return "", "生产默认 ES 集群（全局 config.yaml）"


@router.get("/rules")
async def list_rules(
    target_id: str | None = None,
    q: str = Query(default=""),
    _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(ElastAlertRule).order_by(ElastAlertRule.normalized_path)
    if target_id:
        stmt = stmt.where(ElastAlertRule.target_id == target_id)
    rows = (await db.execute(stmt)).scalars().all()
    by_id, by_host, _ = await _load_es_cluster_maps(db)
    stat_dates, stat_map, _ = await load_daily_stats_index(db, target_id=target_id, days=7)
    kw = q.strip().lower()
    out = []
    for r in rows:
        summary = summarize_rule_doc(r.redacted_yaml, include_parsed_doc=False)
        cid, cname = _resolve_rule_cluster_label(r, by_id, by_host, raw_host=summary.get("es_host", ""))
        r_stats = stat_map.get((r.target_id, r.rule_name)) or empty_rule_stats(stat_dates)
        haystack = " ".join([
            r.normalized_path, r.rule_name, r.team, r.system, r.module,
            r.index_pattern, r.rule_type, summary["alert_subject"], " ".join(summary["notify"]),
            summary["filter_preview"], cname, cid,
            "ump" if summary["is_ump"] else "", "im_notify" if summary["is_im_notify"] else "", summary["ump_app"],
        ]).lower()
        if kw and kw not in haystack:
            continue
        out.append({
            "id": r.id, "target_id": r.target_id, "normalized_path": r.normalized_path, "sha256": r.sha256,
            "team": r.team, "system": r.system, "module": r.module, "rule_name": r.rule_name,
            "rule_type": r.rule_type, "index_pattern": r.index_pattern, "is_enabled": r.is_enabled,
            "cluster_id": cid or r.cluster_id, "cluster_name": cname,
            "synced_at": r.synced_at.isoformat() if r.synced_at else None,
            "alert_subject": summary["alert_subject"], "notify": summary["notify"],
            "is_ump": summary["is_ump"], "is_im_notify": summary["is_im_notify"], "ump_app": summary["ump_app"],
            "trigger_summary": summary["trigger_summary"], "filter_preview": summary["filter_preview"],
            "health_flags": summary["health_flags"],
            "stats": r_stats,
        })
    return out


@router.get("/rules/{rule_id}")
async def get_rule_detail(rule_id: str, _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")), db: AsyncSession = Depends(get_db)):
    r = await db.get(ElastAlertRule, rule_id)
    if r is None:
        raise HTTPException(status_code=404, detail="规则不存在")
    by_id, by_host, _ = await _load_es_cluster_maps(db)
    stat_dates, stat_map, _ = await load_daily_stats_index(db, target_id=r.target_id, days=7)
    summary = summarize_rule_doc(r.redacted_yaml)
    cid, cname = _resolve_rule_cluster_label(r, by_id, by_host, raw_host=summary.get("es_host", ""))
    return {
        "id": r.id, "target_id": r.target_id, "normalized_path": r.normalized_path, "sha256": r.sha256,
        "team": r.team, "system": r.system, "module": r.module, "rule_name": r.rule_name,
        "rule_type": r.rule_type, "index_pattern": r.index_pattern, "is_enabled": r.is_enabled,
        "cluster_id": cid or r.cluster_id, "cluster_name": cname,
        "redacted_yaml": r.redacted_yaml, "parsed_meta": r.parsed_meta,
        "alert_subject": summary["alert_subject"], "notify": summary["notify"],
        "is_ump": summary["is_ump"], "is_im_notify": summary["is_im_notify"], "ump_app": summary["ump_app"],
        "trigger_summary": summary["trigger_summary"], "filter_preview": summary["filter_preview"],
        "health_flags": summary["health_flags"], "parsed_doc": summary["parsed_doc"],
        "stats": stat_map.get((r.target_id, r.rule_name)) or empty_rule_stats(stat_dates),
        "form_schema": derive_form_schema(r.redacted_yaml),
    }


@router.get("/rules/{rule_id}/stats/hourly")
async def get_rule_hourly_stats(
    rule_id: str,
    request: Request,
    date: str = Query(pattern=r"^\d{4}-\d{2}-\d{2}$"),
    tz: str = Query(default="Asia/Shanghai"),
    _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")),
    db: AsyncSession = Depends(get_db),
):
    r = await db.get(ElastAlertRule, rule_id)
    if r is None:
        raise HTTPException(status_code=404, detail="规则不存在")
    t = await db.get(ElastAlertTarget, r.target_id)
    if t is None:
        raise HTTPException(status_code=404, detail="关联 Gateway Target 不存在")
    try:
        return await query_rule_hourly_stats(
            db,
            rule=r,
            target=t,
            secret_box=request.app.state.secret_box,
            date=date,
            tz=tz,
            transport=request.app.state.elastalert_gateway_transport,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


class BindRuleClusterBody(BaseModel):
    cluster_id: str = Field(default="", max_length=64)


@router.patch("/rules/{rule_id}/cluster")
async def bind_rule_cluster(
    rule_id: str,
    body: BindRuleClusterBody,
    principal: Principal = Depends(require_perm("elastalert:propose")),
    db: AsyncSession = Depends(get_db),
):
    """Bind/update a rule's OA simulation cluster_id in platform metadata without mutating production YAML."""
    r = await db.get(ElastAlertRule, rule_id)
    if r is None:
        raise HTTPException(status_code=404, detail="规则不存在")
    cid = body.cluster_id.strip()
    if cid:
        ds = await db.get(Datasource, cid)
        if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
            raise HTTPException(status_code=422, detail="所选 Elasticsearch 集群不存在或未启用")
    r.cluster_id = cid
    await db.commit()
    await record_audit(db, actor=principal.username, action="bind_elastalert_rule_cluster", resource_type="elastalert_rule", resource_id=rule_id, detail={"cluster_id": cid})
    return {"id": r.id, "cluster_id": r.cluster_id}


class SynthesizeFilterBody(BaseModel):
    positive_log: str = Field(default="", max_length=16_000)
    negative_log: str = Field(default="", max_length=16_000)
    intent: str = Field(default="", max_length=2000)


@router.post("/rules/synthesize-filter")
async def synthesize_filter_endpoint(
    body: SynthesizeFilterBody,
    request: Request,
    _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")),
    db: AsyncSession = Depends(get_db),
):
    rows = (await db.execute(select(ElastAlertRule.index_pattern, ElastAlertRule.normalized_path, ElastAlertRule.team, ElastAlertRule.system, ElastAlertRule.module))).all()
    hints = [
        {
            "index": idx,
            "dir": path.rsplit("/", 1)[0] if "/" in path else "",
            "team": team,
            "system": system,
            "module": module,
        }
        for idx, path, team, system, module in rows
        if idx
    ]
    _, _, es_clusters = await _load_es_cluster_maps(db)
    llm_row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "llm"))).scalar_one_or_none()
    profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    chosen_profile: dict[str, Any] | None = None
    for pname in ("fast", "reasoning"):
        p = profiles.get(pname) or {}
        if p.get("base_url") and p.get("model") and (llm_row is not None or p.get("has_api_key") or p["base_url"] != "http://localhost:11434/v1"):
            chosen_profile = {**p, "timeout_seconds": min(int(p.get("timeout_seconds", 20)), 20)}
            break
    try:
        return await synthesize_rule_hybrid(
            positive_log=body.positive_log,
            negative_log=body.negative_log,
            intent=body.intent,
            catalog_hints=hints,
            es_clusters=es_clusters,
            llm_profile=chosen_profile,
            llm_client=getattr(request.app.state.coordinator, "llm_client", None) if chosen_profile else None,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


class PreviewNewBody(BaseModel):
    target_id: str
    relative_path: str
    rule_spec: dict[str, Any]
    channel_id: str | None = None
    cluster_id: str | None = None
    clone_es_from_path: str | None = None


class ProbeHitsBody(BaseModel):
    cluster_id: str = Field(min_length=1, max_length=64)
    index_pattern: str = Field(min_length=1, max_length=256)
    filter: list[dict[str, Any]] | dict[str, Any] | None = None
    threshold: int = Field(default=1, ge=1, le=100_000)
    lookback_hours: int = Field(default=24, ge=1, le=168)
    timestamp_field: str = Field(default="@timestamp", min_length=1, max_length=128)


class PreviewPatchBody(BaseModel):
    operations: list[PatchOp] = Field(min_length=1, max_length=16)


class SimulateBody(BaseModel):
    cluster_id: str | None = None
    lookback_hours: int = Field(default=24, ge=1, le=168)


class ProposeBody(BaseModel):
    action: Literal["create", "update", "delete"]
    target_id: str
    relative_path: str
    redacted_yaml: str | None = None
    preview_digest: str = ""
    expected_sha256: str | None = None
    cluster_id: str = ""
    clone_es_from_path: str | None = None
    reason: str = Field(min_length=2, max_length=500)
    unified_diff: str = ""
    semantic_diff: list[dict[str, Any]] = Field(default_factory=list)
    simulation: dict[str, Any] | None = None


@router.post("/rules/probe-hits")
async def probe_hits_endpoint(
    body: ProbeHitsBody,
    request: Request,
    _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")),
    db: AsyncSession = Depends(get_db),
):
    """Read-only OA-plane ES hit probe before creating/cloning a rule."""
    ds = await db.get(Datasource, body.cluster_id.strip())
    if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
        raise HTTPException(status_code=400, detail="请选择已启用的 Elasticsearch 集群数据源")
    try:
        sim = await simulate_rule_hits(
            endpoint=ds.endpoint,
            username=ds.username,
            secret=request.app.state.secret_box.decrypt(ds.encrypted_secret),
            verify_tls=bool((ds.options or {}).get("verify_tls", True)),
            index_pattern=body.index_pattern.strip(),
            rule_filter=body.filter,
            threshold=body.threshold,
            lookback_hours=body.lookback_hours,
            timestamp_field=body.timestamp_field,
            transport=request.app.state.elastalert_es_transport,
        )
        prod_ep = str((ds.options or {}).get("prod_es_endpoint") or "").strip()
        return {
            **sim,
            "cluster_id": ds.id,
            "cluster_name": ds.name,
            "oa_endpoint": ds.endpoint,
            "prod_es_mode": "explicit_prod_host" if prod_ep else "inherit_global_config",
            "prod_es_endpoint": prod_ep,
        }
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"OA 侧 ES 索引试查失败: {type(exc).__name__}: {str(exc)[:180]}") from exc


@router.post("/rules/preview-new")
async def preview_new_endpoint(body: PreviewNewBody, request: Request, _: Principal = Depends(require_perm("elastalert:propose")), db: AsyncSession = Depends(get_db)):
    try:
        return await preview_new_rule_change(
            db, target_id=body.target_id, relative_path=body.relative_path, rule_spec=body.rule_spec,
            channel_id=body.channel_id, cluster_id=body.cluster_id, clone_es_from_path=body.clone_es_from_path,
            secret_box=request.app.state.secret_box, transport=request.app.state.elastalert_gateway_transport,
        )
    except (ValueError, PermissionError, GatewayClientError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/rules/{rule_id}/preview-patch")
async def preview_patch_endpoint(rule_id: str, body: PreviewPatchBody, request: Request, _: Principal = Depends(require_perm("elastalert:propose")), db: AsyncSession = Depends(get_db)):
    try:
        return await preview_patch_rule_change(
            db, rule_id=rule_id, operations=body.operations, secret_box=request.app.state.secret_box, transport=request.app.state.elastalert_gateway_transport,
        )
    except (ValueError, PermissionError, KeyError, GatewayClientError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/rules/{rule_id}/simulate")
async def simulate_rule_endpoint(rule_id: str, body: SimulateBody, request: Request, _: Principal = Depends(require_perm("elastalert:read", "elastalert:propose", "elastalert:approve")), db: AsyncSession = Depends(get_db)):
    r = await db.get(ElastAlertRule, rule_id)
    if r is None:
        raise HTTPException(status_code=404, detail="规则不存在")
    target = await db.get(ElastAlertTarget, r.target_id)
    cid = body.cluster_id or r.cluster_id or (target.default_cluster_id if target else "")
    ds = await db.get(Datasource, cid) if cid else None
    if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
        raise HTTPException(status_code=400, detail="请先在目标或数据源中心绑定可用的 Elasticsearch 集群")
    doc = yaml.safe_load(r.redacted_yaml) or {}
    threshold = int(doc.get("num_events") or doc.get("threshold") or 1)
    try:
        return await simulate_rule_hits(
            endpoint=ds.endpoint, username=ds.username, secret=request.app.state.secret_box.decrypt(ds.encrypted_secret),
            verify_tls=bool((ds.options or {}).get("verify_tls", True)),
            index_pattern=str(doc.get("index") or r.index_pattern),
            rule_filter=doc.get("filter"), threshold=threshold, lookback_hours=body.lookback_hours,
            timestamp_field=str(doc.get("timestamp_field") or "@timestamp"),
            transport=request.app.state.elastalert_es_transport,
        )
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"ES 回测失败: {type(exc).__name__}: {str(exc)[:180]}") from exc


@router.post("/rules/propose")
async def propose_rule_endpoint(body: ProposeBody, principal: Principal = Depends(require_perm("elastalert:propose")), db: AsyncSession = Depends(get_db)):
    try:
        apr = await create_rule_approval_proposal(
            db, action=body.action, target_id=body.target_id, relative_path=body.relative_path,
            redacted_yaml=body.redacted_yaml, preview_digest=body.preview_digest,
            expected_sha256=body.expected_sha256, cluster_id=body.cluster_id,
            clone_es_from_path=body.clone_es_from_path, reason=body.reason,
            requester=principal.username, unified_diff=body.unified_diff, semantic_diff=body.semantic_diff,
            simulation=body.simulation,
        )
        return {"approval_id": apr.id, "status": apr.status, "title": apr.title, "version": apr.version}
    except (ValueError, PermissionError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


class BatchProposeItem(BaseModel):
    target_id: str
    relative_path: str
    redacted_yaml: str
    preview_digest: str
    expected_sha256: str | None = None
    cluster_id: str = ""
    unified_diff: str = ""
    semantic_diff: list[dict[str, Any]] = Field(default_factory=list)


class BatchProposeBody(BaseModel):
    reason: str = Field(min_length=2, max_length=500)
    items: list[BatchProposeItem] = Field(min_length=1, max_length=20)


@router.post("/rules/batch-propose")
async def batch_propose_rules_endpoint(
    body: BatchProposeBody,
    principal: Principal = Depends(require_perm("elastalert:propose")),
    db: AsyncSession = Depends(get_db),
):
    created: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    for item in body.items:
        try:
            apr = await create_rule_approval_proposal(
                db, action="update", target_id=item.target_id, relative_path=item.relative_path,
                redacted_yaml=item.redacted_yaml, preview_digest=item.preview_digest,
                expected_sha256=item.expected_sha256, cluster_id=item.cluster_id,
                reason=body.reason, requester=principal.username,
                unified_diff=item.unified_diff, semantic_diff=item.semantic_diff,
            )
            created.append({"approval_id": apr.id, "relative_path": item.relative_path, "title": apr.title, "status": apr.status})
        except (ValueError, PermissionError) as exc:
            errors.append({"relative_path": item.relative_path, "error": str(exc)})
    if not created and errors:
        raise HTTPException(status_code=422, detail=f"批量提案均未通过校验：{errors[0]['error']}")
    return {"created_count": len(created), "error_count": len(errors), "approvals": created, "errors": errors}


class WeeklyReportConfigBody(BaseModel):
    enabled: bool = False
    weekday: int = Field(default=0, ge=0, le=6)
    send_time: str = Field(default="09:00", pattern=r"^([01]\d|2[0-3]):([0-5]\d)$")
    timezone: str = Field(default="Asia/Shanghai", min_length=1, max_length=64)
    target_ids: list[str] = Field(default_factory=list)
    recipients: list[str] = Field(default_factory=list)
    cc: list[str] = Field(default_factory=list)
    subject_prefix: str = Field(default="[ElastAlert 告警周报]", max_length=80)
    platform_base_url: str = Field(default="", max_length=255)
    top_n: int = Field(default=10, ge=5, le=30)
    include_ai_summary: bool = True
    sync_before_send: bool = True
    fail_on_sync_error: bool = True


class WeeklyReportPreviewBody(BaseModel):
    target_ids: list[str] | None = None
    top_n: int | None = Field(default=None, ge=5, le=30)
    subject_prefix: str | None = Field(default=None, max_length=80)
    platform_base_url: str | None = Field(default=None, max_length=255)
    fallback_base_url: str | None = Field(default=None, max_length=255)
    sync_before_send: bool = False
    include_ai_summary: bool = False


class WeeklyReportSendNowBody(BaseModel):
    recipients: list[str] | None = None
    cc: list[str] | None = None
    is_test: bool = False
    sync_before_send: bool | None = None
    include_ai_summary: bool | None = None


@router.get("/weekly-report/config")
async def get_weekly_report_config_endpoint(
    request: Request,
    _: Principal = Depends(require_perm("elastalert:read")),
    db: AsyncSession = Depends(get_db),
):
    cfg = await load_weekly_report_config(db)
    smtp = await load_smtp_config(db, request.app.state.settings, request.app.state.secret_box)
    return {
        "config": cfg,
        "next_run_at": compute_next_run_iso(cfg),
        "current_window": compute_last_full_week(tz_name=cfg["timezone"]),
        "smtp_configured": bool(smtp.get("configured")),
    }


@router.put("/weekly-report/config")
async def update_weekly_report_config_endpoint(
    body: WeeklyReportConfigBody,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        cfg = await save_weekly_report_config(db, body.model_dump(), updated_by=principal.username)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    await record_audit(
        db, actor=principal.username, action="update_elastalert_weekly_report", resource_type="setting",
        resource_id="elastalert_weekly_report",
        detail={
            "enabled": cfg["enabled"],
            "weekday": cfg["weekday"],
            "send_time": cfg["send_time"],
            "recipients_count": len(cfg["recipients"]),
            "cc_count": len(cfg["cc"]),
        },
    )
    smtp = await load_smtp_config(db, request.app.state.settings, request.app.state.secret_box)
    return {
        "config": cfg,
        "next_run_at": compute_next_run_iso(cfg),
        "current_window": compute_last_full_week(tz_name=cfg["timezone"]),
        "smtp_configured": bool(smtp.get("configured")),
    }


@router.post("/weekly-report/preview")
async def preview_weekly_report_endpoint(
    body: WeeklyReportPreviewBody,
    request: Request,
    _: Principal = Depends(require_perm("elastalert:read")),
    db: AsyncSession = Depends(get_db),
):
    cfg = await load_weekly_report_config(db)
    eff = dict(cfg)
    if body.target_ids is not None:
        eff["target_ids"] = [str(x).strip() for x in body.target_ids if str(x).strip()]
    if body.top_n is not None:
        eff["top_n"] = body.top_n
    if body.subject_prefix is not None and body.subject_prefix.strip():
        eff["subject_prefix"] = body.subject_prefix.strip()
    if body.platform_base_url is not None:
        try:
            eff["platform_base_url"] = normalize_platform_base_url(body.platform_base_url)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    fallback_url = ""
    if body.fallback_base_url:
        try:
            fallback_url = normalize_platform_base_url(body.fallback_base_url)
        except ValueError:
            fallback_url = ""
    if not fallback_url:
        fallback_url = extract_request_base_url(request)
    report = await build_weekly_report_data(
        db,
        request.app.state.secret_box,
        config=eff,
        settings=request.app.state.settings,
        fallback_base_url=fallback_url,
        sync_before_send=body.sync_before_send,
        transport=request.app.state.elastalert_gateway_transport,
    )
    if body.include_ai_summary:
        ai_text, ai_note = await generate_ai_weekly_insights_with_status(
            report,
            llm_client=getattr(request.app.state.coordinator, "llm_client", None),
            db=db,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
        )
        report["ai_summary"] = ai_text
        report["ai_summary_note"] = ai_note
    subject = build_weekly_subject(report, eff["subject_prefix"])
    return {
        "subject": subject,
        "report": report,
        "html": render_weekly_report_html(report, eff["subject_prefix"]),
        "text": render_weekly_report_text(report, eff["subject_prefix"]),
    }


@router.post("/weekly-report/send-now")
async def send_weekly_report_now_endpoint(
    body: WeeklyReportSendNowBody,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        res = await dispatch_weekly_report(
            db,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
            llm_client=getattr(request.app.state.coordinator, "llm_client", None),
            transport=request.app.state.elastalert_gateway_transport,
            custom_sender=getattr(request.app.state, "mail_sender", None),
            trigger_mode="test" if body.is_test else "manual",
            triggered_by=principal.username,
            override_recipients=body.recipients,
            override_cc=[] if body.is_test else body.cc,
            sync_before_send=body.sync_before_send,
            include_ai_summary=body.include_ai_summary,
            fallback_base_url=extract_request_base_url(request),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"发送周报失败：{exc}") from exc
    await record_audit(
        db, actor=principal.username, action="send_elastalert_weekly_report", resource_type="report",
        resource_id=res.get("log", {}).get("id", "elastalert_weekly"),
        detail={"recipients": res.get("log", {}).get("recipients", []), "period_key": res.get("log", {}).get("period_key", "")},
    )
    return {"ok": True, "log": res["log"]}


@router.get("/weekly-report/logs")
async def list_weekly_report_logs_endpoint(
    limit: int = Query(default=5, ge=1, le=5),
    _: Principal = Depends(require_perm("elastalert:read")),
    db: AsyncSession = Depends(get_db),
):
    return await list_weekly_report_logs(db, limit=limit)
