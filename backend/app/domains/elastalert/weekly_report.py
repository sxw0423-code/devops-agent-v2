"""ElastAlert weekly summary email report: aggregation, HTML rendering, and multi-worker safe scheduler."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime, time as dt_time, timedelta, timezone
import html
import json
import logging
import re
from typing import Any, Callable
from urllib.parse import quote, urlparse

import httpx
from sqlalchemy import delete, desc, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.llm import complete_text_with_llm
from app.db.models import ElastAlertRule, ElastAlertRuleDailyStat, ElastAlertTarget, ReportDispatchLog, SystemSetting
from app.domains.elastalert.sentence_helper import summarize_rule_doc
from app.domains.elastalert.stats_service import sync_target_daily_stats
from app.domains.elastalert.trend_chart import render_daily_trend_data_uri, render_daily_trend_png
from app.infra.scheduling import PeriodicScheduler, check_scheduled_run_gate, is_within_schedule_window, prune_dispatch_logs, resolve_tz
from app.infra.mailer import load_smtp_config, normalize_email_list, sanitize_header_text, send_email_async
from app.infra.settings_store import load_llm_profiles

logger = logging.getLogger("devops_agent_v2.elastalert.weekly_report")

REPORT_TYPE = "elastalert_weekly"
SETTING_KEY = "elastalert_weekly_report"
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_WEEKDAY_CN = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")
_MAX_SCHEDULED_RETRIES = 3
MAX_DISPATCH_LOG_HISTORY = 5

DEFAULT_WEEKLY_REPORT_CONFIG: dict[str, Any] = {
    "enabled": False,
    "weekday": 0,  # 0=Monday .. 6=Sunday
    "send_time": "09:00",
    "timezone": "Asia/Shanghai",
    "target_ids": [],
    "recipients": [],
    "cc": [],
    "subject_prefix": "[ElastAlert 告警周报]",
    "platform_base_url": "",
    "top_n": 10,
    "include_ai_summary": True,
    "sync_before_send": True,
    "fail_on_sync_error": True,
}


def normalize_platform_base_url(raw: str | None) -> str:
    val = str(raw or "").strip()
    if not val:
        return ""
    if any(ch in val for ch in ("\r", "\n", "\x00")):
        raise ValueError("平台访问地址包含非法字符")
    parsed = urlparse(val)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("平台访问地址必须为合法的 http:// 或 https:// URL")
    if parsed.query or parsed.fragment:
        raise ValueError("平台访问地址不支持包含查询参数或锚点")
    path = (parsed.path or "").rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def resolve_platform_base_url(
    *,
    config_url: str | None = None,
    settings: Any = None,
    fallback_base_url: str | None = None,
) -> str:
    for cand in (config_url,):
        try:
            norm = normalize_platform_base_url(cand)
            if norm:
                return norm
        except ValueError:
            pass
    base_path = str(getattr(settings, "normalized_base_path", "") or "").rstrip("/")
    env_url = str(getattr(settings, "app_public_url", "") or "").strip()
    if env_url:
        try:
            norm_env = normalize_platform_base_url(env_url)
            if norm_env:
                if base_path and not urlparse(norm_env).path.rstrip("/").endswith(base_path):
                    return f"{norm_env}{base_path}"
                return norm_env
        except ValueError:
            pass
    if fallback_base_url:
        try:
            norm_fb = normalize_platform_base_url(fallback_base_url)
            if norm_fb:
                return norm_fb
        except ValueError:
            pass
    return base_path


def build_rule_detail_url(base_url: str, rule_id: str) -> str:
    rid = str(rule_id or "").strip()
    if not rid:
        return ""
    prefix = (base_url or "").rstrip("/")
    return f"{prefix}/elastalert?rule={quote(rid, safe='')}"


def normalize_weekly_report_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    weekday = int(src.get("weekday", DEFAULT_WEEKLY_REPORT_CONFIG["weekday"]))
    if weekday < 0 or weekday > 6:
        raise ValueError("weekday 必须为 0（周一）到 6（周日）")
    send_time = str(src.get("send_time") or DEFAULT_WEEKLY_REPORT_CONFIG["send_time"]).strip()
    if not _TIME_RE.match(send_time):
        raise ValueError("send_time 必须为 HH:MM 格式（如 09:00）")
    tz_name = str(src.get("timezone") or "Asia/Shanghai").strip() or "Asia/Shanghai"
    resolve_tz(tz_name)
    target_ids = [str(x).strip() for x in (src.get("target_ids") or []) if str(x).strip()]
    recipients = normalize_email_list(src.get("recipients") or [], field_name="收件人")
    cc = normalize_email_list(src.get("cc") or [], field_name="抄送人")
    top_n = max(5, min(30, int(src.get("top_n", DEFAULT_WEEKLY_REPORT_CONFIG["top_n"]))))
    subject_prefix = sanitize_header_text(
        str(src.get("subject_prefix") or DEFAULT_WEEKLY_REPORT_CONFIG["subject_prefix"]), max_len=80
    ) or "[ElastAlert 告警周报]"
    platform_base_url = normalize_platform_base_url(src.get("platform_base_url"))
    return {
        "enabled": bool(src.get("enabled", False)),
        "weekday": weekday,
        "send_time": send_time,
        "timezone": tz_name,
        "target_ids": list(dict.fromkeys(target_ids)),
        "recipients": recipients,
        "cc": cc,
        "subject_prefix": subject_prefix,
        "platform_base_url": platform_base_url,
        "top_n": top_n,
        "include_ai_summary": bool(src.get("include_ai_summary", True)),
        "sync_before_send": bool(src.get("sync_before_send", True)),
        "fail_on_sync_error": bool(src.get("fail_on_sync_error", True)),
    }


async def load_weekly_report_config(db: AsyncSession) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == SETTING_KEY))).scalar_one_or_none()
    if row is None or not isinstance(row.value, dict):
        return dict(DEFAULT_WEEKLY_REPORT_CONFIG)
    try:
        return normalize_weekly_report_config(row.value)
    except ValueError:
        return dict(DEFAULT_WEEKLY_REPORT_CONFIG)


async def save_weekly_report_config(db: AsyncSession, raw: dict[str, Any], *, updated_by: str) -> dict[str, Any]:
    cfg = normalize_weekly_report_config(raw)
    if cfg["enabled"] and not cfg["recipients"]:
        raise ValueError("开启定时发送时，至少需要配置 1 个收件人邮箱")
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == SETTING_KEY))).scalar_one_or_none()
    if row is None:
        db.add(SystemSetting(key=SETTING_KEY, value=cfg, updated_by=updated_by))
    else:
        row.value = cfg
        row.updated_by = updated_by
    await db.commit()
    return cfg


def compute_last_full_week(now: datetime | None = None, tz_name: str = "Asia/Shanghai") -> dict[str, Any]:
    """Return previous complete natural week (Mon..Sun) and the prior week for WoW comparison."""
    tz = resolve_tz(tz_name)
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    this_monday = cur.date() - timedelta(days=cur.weekday())
    last_monday = this_monday - timedelta(days=7)
    prev_monday = last_monday - timedelta(days=7)
    week_dates = [(last_monday + timedelta(days=i)).isoformat() for i in range(7)]
    prev_week_dates = [(prev_monday + timedelta(days=i)).isoformat() for i in range(7)]
    iso_year, iso_week, _ = last_monday.isocalendar()
    return {
        "period_key": f"{iso_year}-W{iso_week:02d}",
        "timezone": tz.key,
        "start_date": week_dates[0],
        "end_date": week_dates[-1],
        "prev_start_date": prev_week_dates[0],
        "prev_end_date": prev_week_dates[-1],
        "week_dates": week_dates,
        "prev_week_dates": prev_week_dates,
    }


def compute_next_run_iso(cfg: dict[str, Any], now: datetime | None = None) -> str | None:
    if not cfg.get("enabled"):
        return None
    tz = resolve_tz(str(cfg.get("timezone") or "Asia/Shanghai"))
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    hh, mm = [int(p) for p in str(cfg.get("send_time") or "09:00").split(":", 1)]
    target_wd = int(cfg.get("weekday", 0))
    days_ahead = (target_wd - cur.weekday()) % 7
    cand = datetime.combine(cur.date() + timedelta(days=days_ahead), dt_time(hh, mm), tzinfo=tz)
    if cand <= cur:
        cand = cand + timedelta(days=7)
    return cand.isoformat()


def _calc_wow_pct(curr: int, prev: int) -> float | None:
    if prev <= 0:
        return None
    return round(((curr - prev) / prev) * 100.0, 1)


async def _sync_targets_for_report(
    db: AsyncSession,
    targets: list[ElastAlertTarget],
    secret_box: Any,
    *,
    tz_name: str,
    transport: httpx.AsyncBaseTransport | None = None,
) -> tuple[int, list[str]]:
    ok_count = 0
    warnings: list[str] = []
    for t in targets:
        try:
            res = await sync_target_daily_stats(db, t, secret_box, days=15, tz=tz_name, transport=transport)
            if res.get("available"):
                ok_count += 1
            else:
                warnings.append(f"{t.name}: 统计索引不可用（{res.get('reason') or '未配置 writeback_index'}）")
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"{t.name}: 同步失败（{type(exc).__name__}: {str(exc)[:120]}）")
    return ok_count, warnings


async def build_weekly_report_data(
    db: AsyncSession,
    secret_box: Any,
    *,
    config: dict[str, Any],
    settings: Any = None,
    fallback_base_url: str | None = None,
    now: datetime | None = None,
    sync_before_send: bool | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    tz_name = str(config.get("timezone") or "Asia/Shanghai")
    window = compute_last_full_week(now=now, tz_name=tz_name)
    week_dates: list[str] = window["week_dates"]
    prev_week_dates: list[str] = window["prev_week_dates"]
    week_set = set(week_dates)
    prev_set = set(prev_week_dates)

    target_stmt = select(ElastAlertTarget).where(ElastAlertTarget.enabled.is_(True))
    selected_ids = list(config.get("target_ids") or [])
    if selected_ids:
        target_stmt = target_stmt.where(ElastAlertTarget.id.in_(selected_ids))
    targets = (await db.execute(target_stmt)).scalars().all()
    target_map = {t.id: t.name for t in targets}
    target_ids = [t.id for t in targets]

    do_sync = bool(config.get("sync_before_send", True) if sync_before_send is None else sync_before_send)
    sync_warnings: list[str] = []
    sync_ok_count = 0
    if do_sync and targets:
        sync_ok_count, sync_warnings = await _sync_targets_for_report(
            db, targets, secret_box, tz_name=tz_name, transport=transport
        )

    rule_stmt = select(ElastAlertRule)
    stat_stmt = select(ElastAlertRuleDailyStat).where(
        ElastAlertRuleDailyStat.stat_date >= prev_week_dates[0],
        ElastAlertRuleDailyStat.stat_date <= week_dates[-1],
    )
    if selected_ids:
        rule_stmt = rule_stmt.where(ElastAlertRule.target_id.in_(selected_ids))
        stat_stmt = stat_stmt.where(ElastAlertRuleDailyStat.target_id.in_(selected_ids))
    elif target_ids:
        rule_stmt = rule_stmt.where(ElastAlertRule.target_id.in_(target_ids))
        stat_stmt = stat_stmt.where(ElastAlertRuleDailyStat.target_id.in_(target_ids))

    rules = (await db.execute(rule_stmt)).scalars().all()
    stat_rows = (await db.execute(stat_stmt)).scalars().all()
    resolved_base_url = resolve_platform_base_url(
        config_url=str(config.get("platform_base_url") or ""),
        settings=settings,
        fallback_base_url=fallback_base_url,
    )
    return _aggregate_weekly_stats(
        window=window,
        targets=targets,
        target_map=target_map,
        rules=rules,
        stat_rows=stat_rows,
        week_dates=week_dates,
        week_set=week_set,
        prev_set=prev_set,
        top_n=int(config.get("top_n", 10)),
        platform_base_url=resolved_base_url,
        sync_attempted=bool(do_sync and targets),
        sync_ok_count=sync_ok_count,
        sync_warnings=sync_warnings,
    )


def _aggregate_weekly_stats(
    *,
    window: dict[str, Any],
    targets: list[ElastAlertTarget],
    target_map: dict[str, str],
    rules: list[ElastAlertRule],
    stat_rows: list[ElastAlertRuleDailyStat],
    week_dates: list[str],
    week_set: set[str],
    prev_set: set[str],
    top_n: int,
    platform_base_url: str = "",
    sync_attempted: bool,
    sync_ok_count: int,
    sync_warnings: list[str],
) -> dict[str, Any]:
    daily_map: dict[str, dict[str, int]] = {d: {"sent": 0, "triggers": 0, "errors": 0} for d in week_dates}
    rule_curr: dict[tuple[str, str], dict[str, int]] = {}
    rule_prev: dict[tuple[str, str], dict[str, int]] = {}
    prev_sent_total = prev_trig_total = 0

    for row in stat_rows:
        key = (row.target_id, row.rule_name)
        sent = int(row.sent_count or 0)
        trig = int(row.trigger_count or 0)
        err = int(row.error_count or 0)
        if row.stat_date in week_set:
            b = daily_map[row.stat_date]
            b["sent"] += sent
            b["triggers"] += trig
            b["errors"] += err
            rc = rule_curr.setdefault(key, {"sent": 0, "triggers": 0, "errors": 0})
            rc["sent"] += sent
            rc["triggers"] += trig
            rc["errors"] += err
        elif row.stat_date in prev_set:
            prev_sent_total += sent
            prev_trig_total += trig
            rp = rule_prev.setdefault(key, {"sent": 0, "triggers": 0})
            rp["sent"] += sent
            rp["triggers"] += trig

    total_sent = sum(v["sent"] for v in daily_map.values())
    total_triggers = sum(v["triggers"] for v in daily_map.values())
    total_errors = sum(v["errors"] for v in daily_map.values())

    rule_meta: dict[tuple[str, str], ElastAlertRule] = {(r.target_id, r.rule_name): r for r in rules}
    all_keys = set(rule_meta.keys()) | set(rule_curr.keys())
    ranked: list[dict[str, Any]] = []
    error_rules: list[dict[str, Any]] = []
    system_acc: dict[str, dict[str, int]] = {}
    active_rules_count = silent_rules_count = 0

    for key in all_keys:
        tid, rname = key
        r = rule_meta.get(key)
        rc = rule_curr.get(key) or {"sent": 0, "triggers": 0, "errors": 0}
        rp = rule_prev.get(key) or {"sent": 0, "triggers": 0}
        sent = rc["sent"]
        trig = rc["triggers"]
        err = rc["errors"]
        if sent > 0 or trig > 0:
            active_rules_count += 1
        elif r is not None:
            silent_rules_count += 1
        if sent == 0 and trig == 0 and err == 0:
            continue
        summ = summarize_rule_doc(r.redacted_yaml, include_parsed_doc=False) if r else {"alert_subject": rname, "notify": []}
        team_name = (r.team if r else "") or "未归属团队"
        sys_name = (r.system if r else "") or "未归属系统"
        rule_id = r.id if r is not None else ""
        rule_url = build_rule_detail_url(platform_base_url, rule_id)
        item = {
            "rule_id": rule_id,
            "rule_url": rule_url,
            "target_id": tid,
            "target_name": target_map.get(tid, tid),
            "rule_name": rname,
            "alert_subject": summ.get("alert_subject") or rname,
            "team": team_name,
            "system": sys_name,
            "notify": summ.get("notify") or [],
            "sent_count": sent,
            "prev_sent_count": rp["sent"],
            "wow_pct": _calc_wow_pct(sent, rp["sent"]),
            "trigger_count": trig,
            "error_count": err,
            "share_pct": round((sent / total_sent) * 100.0, 1) if total_sent > 0 else 0.0,
        }
        ranked.append(item)
        if err > 0:
            error_rules.append(item)
        sa = system_acc.setdefault(sys_name, {"active_rules": 0, "sent_count": 0, "trigger_count": 0, "error_count": 0})
        sa["active_rules"] += 1
        sa["sent_count"] += sent
        sa["trigger_count"] += trig
        sa["error_count"] += err

    ranked.sort(key=lambda x: (x["sent_count"], x["trigger_count"]), reverse=True)
    error_rules.sort(key=lambda x: (x["error_count"], x["sent_count"]), reverse=True)
    by_system = [
        {
            "system": sname,
            **vals,
            "share_pct": round((vals["sent_count"] / total_sent) * 100.0, 1) if total_sent > 0 else 0.0,
        }
        for sname, vals in system_acc.items()
    ]
    by_system.sort(key=lambda x: (x["sent_count"], x["trigger_count"]), reverse=True)

    daily_trend = []
    for idx, d in enumerate(week_dates):
        b = daily_map[d]
        daily_trend.append({"date": d, "weekday": _WEEKDAY_CN[idx % 7], **b})

    return {
        **window,
        "target_names": [t.name for t in targets],
        "target_count": len(targets),
        "has_data": len(stat_rows) > 0,
        "total_sent": total_sent,
        "prev_total_sent": prev_sent_total,
        "sent_wow_pct": _calc_wow_pct(total_sent, prev_sent_total),
        "total_triggers": total_triggers,
        "prev_total_triggers": prev_trig_total,
        "triggers_wow_pct": _calc_wow_pct(total_triggers, prev_trig_total),
        "total_errors": total_errors,
        "total_rules": len(rules),
        "active_rules_count": active_rules_count,
        "silent_rules_count": silent_rules_count,
        "error_rules_count": len(error_rules),
        "daily_trend": daily_trend,
        "top_rules": ranked[:top_n],
        "error_rules": error_rules[:10],
        "by_system": by_system[:20],
        "platform_base_url": platform_base_url,
        "sync_attempted": sync_attempted,
        "sync_ok_count": sync_ok_count,
        "sync_warnings": sync_warnings,
        "ai_summary": "",
        "ai_summary_note": "",
    }


def _pick_weekly_ai_profile(profiles: dict[str, dict[str, Any]]) -> dict[str, Any] | None:
    for key in ("fast", "reasoning"):
        cand = profiles.get(key)
        if isinstance(cand, dict) and cand.get("base_url") and cand.get("model"):
            return cand
    return None


async def generate_ai_weekly_insights_with_status(
    report: dict[str, Any],
    *,
    llm_client: Any,
    db: AsyncSession,
    settings: Any,
    secret_box: Any,
) -> tuple[str, str]:
    """Generate a concise Chinese weekly summary via platform LLM profile (fails open with a readable note)."""
    if llm_client is None:
        return "", "未初始化 LLM 客户端，已跳过 AI 点评"
    try:
        profiles = await load_llm_profiles(db, settings, secret_box)
        chosen = _pick_weekly_ai_profile(profiles)
        if not chosen:
            return "", "未配置可用 LLM 模型（请先在「设置 → 模型与引擎」中配置 Fast 或 Reasoning 模型的 Base URL 与 Model）"
        run_profile = {
            **chosen,
            "temperature": 0.1,
            "timeout_seconds": min(int(chosen.get("timeout_seconds") or 30), 20),
        }
        compact = {
            "period": f"{report['start_date']} ~ {report['end_date']}",
            "total_sent": report["total_sent"],
            "prev_total_sent": report["prev_total_sent"],
            "sent_wow_pct": report["sent_wow_pct"],
            "active_rules_count": report["active_rules_count"],
            "total_rules": report["total_rules"],
            "top_3": [
                {"name": x["rule_name"], "system": x["system"], "sent": x["sent_count"], "share_pct": x["share_pct"]}
                for x in (report.get("top_rules") or [])[:3]
            ],
            "by_system": [
                {"system": s["system"], "active_rules": s["active_rules"], "sent": s["sent_count"], "share_pct": s["share_pct"]}
                for s in (report.get("by_system") or [])[:5]
            ],
        }
        messages = [
            {
                "role": "system",
                "content": (
                    "你是资深运维专家。请根据 ElastAlert 周报统计 JSON，用 2~3 句简洁中文输出周报点评"
                    "（重点指出总量环比变化、主要高频规则和收敛建议），禁止编造数字，超过千位的数量使用千分位逗号（如 1,234），"
                    "不输出 Markdown 标题，总字数不超过 160 字。"
                ),
            },
            {"role": "user", "content": json.dumps(compact, ensure_ascii=False)},
        ]
        summary = (await complete_text_with_llm(llm_client, run_profile, messages, timeout_seconds=20.0)).strip()[:400]
        if not summary:
            return "", "模型未返回有效文本内容，已跳过 AI 点评"
        return summary, ""
    except asyncio.TimeoutError:
        logger.info("Weekly report AI summary skipped: TimeoutError")
        return "", "AI 点评生成超时（>20s），已自动降级"
    except Exception as exc:  # noqa: BLE001
        logger.warning("Weekly report AI summary skipped: %s", type(exc).__name__)
        return "", f"AI 点评调用失败（{type(exc).__name__}），已自动降级"


def _fmt_int(val: Any) -> str:
    return f"{int(val or 0):,}"


def _fmt_wow(pct: float | None) -> str:
    if pct is None:
        return "无上期基数"
    sign = "+" if pct > 0 else ""
    return f"较上上周 {sign}{pct:,.1f}%"


def _wow_color(pct: float | None) -> str:
    if pct is None:
        return "#64748b"
    if pct > 20:
        return "#dc2626"
    if pct < -10:
        return "#16a34a"
    return "#475569"


def build_weekly_subject(report: dict[str, Any], subject_prefix: str = "[ElastAlert 告警周报]") -> str:
    prefix = sanitize_header_text(subject_prefix or "[ElastAlert 告警周报]", max_len=80)
    return sanitize_header_text(
        f"{prefix} {report['start_date']} ~ {report['end_date']}（共发送 {_fmt_int(report['total_sent'])} 条）",
        max_len=240,
    )


def render_weekly_report_text(report: dict[str, Any], subject_prefix: str = "[ElastAlert 告警周报]") -> str:
    lines = [
        build_weekly_subject(report, subject_prefix),
        f"统计周期：{report['start_date']} 00:00 ~ {report['end_date']} 23:59 ({report['timezone']})",
        f"目标范围：{', '.join(report.get('target_names') or []) or '全部启用目标'}",
        "",
        f"- 上周发送总数：{_fmt_int(report['total_sent'])}（{_fmt_wow(report.get('sent_wow_pct'))}）",
        f"- 上周触发总数：{_fmt_int(report['total_triggers'])}（{_fmt_wow(report.get('triggers_wow_pct'))}）",
        f"- 活跃/总规则：{_fmt_int(report['active_rules_count'])} / {_fmt_int(report['total_rules'])}（静默 {_fmt_int(report['silent_rules_count'])} 条）",
    ]
    if report.get("ai_summary"):
        lines += ["", f"智能点评：{report['ai_summary']}"]
    if report.get("sync_warnings"):
        lines += ["", "同步提示：" + "；".join(report["sync_warnings"])]
    lines += ["", "每日发送趋势："]
    for d in report.get("daily_trend") or []:
        lines.append(f"  {d['date']} ({d['weekday']}): 发送 {_fmt_int(d['sent'])} / 触发 {_fmt_int(d['triggers'])}")
    if report.get("top_rules"):
        lines += ["", "高频告警规则 Top："]
        for i, item in enumerate(report["top_rules"], 1):
            url_suffix = f" | 详情：{item['rule_url']}" if item.get("rule_url") else ""
            lines.append(
                f"  {i}. {item['rule_name']} [{item['system']}] - 发送 {_fmt_int(item['sent_count'])} ({item['share_pct']}%){url_suffix}"
            )
    if report.get("by_system"):
        lines += ["", "按系统分布汇总："]
        for item in report["by_system"]:
            lines.append(
                f"  - {item['system']}: 活跃规则 {_fmt_int(item['active_rules'])} 条，发送 {_fmt_int(item['sent_count'])} ({item['share_pct']}%)"
            )
    return "\n".join(lines)


def _esc(val: Any) -> str:
    return html.escape(str(val if val is not None else ""), quote=True)


def _render_rule_cell(item: dict[str, Any]) -> str:
    e = _esc
    rule_name = e(item["rule_name"])
    alert_subject = e(item["alert_subject"])
    url = str(item.get("rule_url") or "").strip()
    if url:
        return (
            f"<a href='{e(url)}' target='_blank' rel='noopener noreferrer' "
            "style='color:#2563eb;text-decoration:none;display:block'>"
            f"<strong style='color:#2563eb;text-decoration:underline'>{rule_name}</strong>"
            f"<div style='color:#475569;font-size:11px;margin-top:2px'>{alert_subject}</div>"
            "</a>"
        )
    return f"<strong>{rule_name}</strong><div style='color:#64748b;font-size:11px;margin-top:2px'>{alert_subject}</div>"


def render_weekly_report_html(
    report: dict[str, Any],
    subject_prefix: str = "[ElastAlert 告警周报]",
    *,
    trend_chart_src: str | None = None,
) -> str:
    e = _esc
    period = f"{e(report['start_date'])} ~ {e(report['end_date'])}"
    targets_label = e(", ".join(report.get("target_names") or []) or "全部已启用目标")
    sent_wow = e(_fmt_wow(report.get("sent_wow_pct")))
    sent_wow_color = _wow_color(report.get("sent_wow_pct"))
    trig_wow = e(_fmt_wow(report.get("triggers_wow_pct")))

    ai_block = ""
    if report.get("ai_summary"):
        ai_block = (
            "<div style='margin:16px 0;padding:12px 14px;background:#eef6ff;border-left:4px solid #2563eb;"
            "border-radius:6px;color:#1e3a8a;font-size:13px;line-height:1.6'>"
            f"<strong>AI 周报点评：</strong>{e(report['ai_summary'])}</div>"
        )

    warn_block = ""
    if report.get("sync_warnings"):
        items = "".join(f"<li>{e(w)}</li>" for w in report["sync_warnings"])
        warn_block = (
            "<div style='margin:14px 0;padding:10px 14px;background:#fffbeb;border:1px solid #fde68a;"
            "border-radius:6px;color:#92400e;font-size:12px'>"
            f"<strong>统计同步提醒：</strong><ul style='margin:6px 0 0 16px;padding:0'>{items}</ul></div>"
        )

    daily = report.get("daily_trend") or []
    chart_src = trend_chart_src or render_daily_trend_data_uri(daily)

    top_rules = report.get("top_rules") or []
    if top_rules:
        trows = "".join(
            "<tr>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#64748b'>{idx}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #e2e8f0;font-size:12px'>{_render_rule_cell(x)}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#475569'>{e(x['system'])}</td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600;font-size:12px'>{_fmt_int(x['sent_count'])}<div style='color:#94a3b8;font-size:11px;font-weight:400'>{x['share_pct']}%</div></td>"
            f"<td style='padding:7px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-size:12px;color:{_wow_color(x.get('wow_pct'))}'>{e(_fmt_wow(x.get('wow_pct')))}</td>"
            "</tr>"
            for idx, x in enumerate(top_rules, 1)
        )
        top_section = (
            f"<h3 style='margin:22px 0 8px;font-size:14px;color:#0f172a'>高频告警规则 Top {len(top_rules)}</h3>"
            "<table width='100%' cellspacing='0' cellpadding='0' style='border-collapse:collapse;border:1px solid #e2e8f0'>"
            "<thead><tr style='background:#f8fafc;color:#475569;font-size:12px'>"
            "<th align='left' style='padding:7px 8px'>#</th><th align='left' style='padding:7px 8px'>规则 / 主题</th>"
            "<th align='left' style='padding:7px 8px'>所属系统</th><th align='right' style='padding:7px 8px'>发送量</th>"
            "<th align='right' style='padding:7px 8px'>周环比</th></tr></thead>"
            f"<tbody>{trows}</tbody></table>"
        )
    else:
        top_section = "<p style='margin:18px 0;color:#64748b;font-size:13px'>上周无触发或发送的告警规则。</p>"

    system_section = ""
    if report.get("by_system"):
        sys_rows = "".join(
            "<tr>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;font-size:12px'>{e(s['system'])}</td>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-size:12px'>{_fmt_int(s['active_rules'])}</td>"
            f"<td style='padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:600;font-size:12px'>{_fmt_int(s['sent_count'])} ({s['share_pct']}%)</td>"
            "</tr>"
            for s in report["by_system"]
        )
        system_section = (
            "<h3 style='margin:22px 0 8px;font-size:14px;color:#0f172a'>按系统分布汇总</h3>"
            "<table width='100%' cellspacing='0' cellpadding='0' style='border-collapse:collapse;border:1px solid #e2e8f0'>"
            "<thead><tr style='background:#f8fafc;color:#475569;font-size:12px'>"
            "<th align='left' style='padding:6px 8px'>系统</th><th align='right' style='padding:6px 8px'>活跃规则</th>"
            "<th align='right' style='padding:6px 8px'>发送量 (占比)</th></tr></thead>"
            f"<tbody>{sys_rows}</tbody></table>"
        )

    return (
        "<!doctype html><html><head><meta charset='utf-8'></head>"
        "<body style='margin:0;padding:20px;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,PingFang SC,Microsoft YaHei,sans-serif;color:#0f172a'>"
        "<div style='max-width:760px;margin:0 auto;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e2e8f0'>"
        "<div style='background:#0f172a;color:#ffffff;padding:20px 24px'>"
        f"<div style='font-size:18px;font-weight:700'>{e(subject_prefix or '[ElastAlert 告警周报]')}</div>"
        f"<div style='margin-top:6px;font-size:12px;color:#cbd5e1'>统计周期：{period} ({e(report['timezone'])}) · 目标范围：{targets_label}</div>"
        "</div>"
        "<div style='padding:20px 24px'>"
        f"{ai_block}{warn_block}"
        "<table width='100%' cellspacing='8' cellpadding='0' style='margin:0 -8px 16px;table-layout:fixed'><tr>"
        f"<td style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px'><div style='font-size:11px;color:#64748b'>上周发送总量</div><div style='font-size:22px;font-weight:700;margin-top:4px'>{_fmt_int(report['total_sent'])}</div><div style='font-size:11px;margin-top:4px;color:{sent_wow_color}'>{sent_wow}</div></td>"
        f"<td style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px'><div style='font-size:11px;color:#64748b'>上周触发总数</div><div style='font-size:22px;font-weight:700;margin-top:4px'>{_fmt_int(report['total_triggers'])}</div><div style='font-size:11px;margin-top:4px;color:#64748b'>{trig_wow}</div></td>"
        f"<td style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px'><div style='font-size:11px;color:#64748b'>活跃 / 总规则</div><div style='font-size:22px;font-weight:700;margin-top:4px'>{_fmt_int(report['active_rules_count'])} / {_fmt_int(report['total_rules'])}</div><div style='font-size:11px;margin-top:4px;color:#64748b'>静默 {_fmt_int(report['silent_rules_count'])} 条</div></td>"
        "</tr></table>"
        "<h3 style='margin:18px 0 8px;font-size:14px;color:#0f172a'>每日告警发送趋势（周一至周日）</h3>"
        f"<img src='{e(chart_src)}' alt='每日告警发送趋势折线图' style='display:block;width:100%;max-width:680px;height:auto;border:1px solid #e2e8f0;border-radius:8px;margin-bottom:10px' />"
        f"{top_section}{system_section}"
        "<div style='margin-top:24px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:11px;color:#94a3b8'>由 DevOps Agent V2 自动汇总并发送 · 统计来源：ElastAlert writeback_index 每日聚合数据</div>"
        "</div></div></body></html>"
    )


def serialize_dispatch_log(rec: ReportDispatchLog) -> dict[str, Any]:
    return {
        "id": rec.id,
        "report_type": rec.report_type,
        "period_key": rec.period_key,
        "trigger_mode": rec.trigger_mode,
        "triggered_by": rec.triggered_by,
        "recipients": rec.recipients or [],
        "cc": rec.cc or [],
        "subject": rec.subject,
        "status": rec.status,
        "summary": rec.summary or {},
        "error_detail": rec.error_detail or "",
        "created_at": rec.created_at.isoformat() if rec.created_at else None,
        "finished_at": rec.finished_at.isoformat() if rec.finished_at else None,
    }


async def prune_weekly_report_logs(db: AsyncSession, *, keep: int = MAX_DISPATCH_LOG_HISTORY) -> int:
    return await prune_dispatch_logs(db, REPORT_TYPE, keep=keep)


async def list_weekly_report_logs(db: AsyncSession, *, limit: int = MAX_DISPATCH_LOG_HISTORY) -> list[dict[str, Any]]:
    stmt = (
        select(ReportDispatchLog)
        .where(ReportDispatchLog.report_type == REPORT_TYPE)
        .order_by(desc(ReportDispatchLog.created_at), desc(ReportDispatchLog.id))
        .limit(max(1, min(limit, MAX_DISPATCH_LOG_HISTORY)))
    )
    rows = (await db.execute(stmt)).scalars().all()
    return [serialize_dispatch_log(r) for r in rows]


async def dispatch_weekly_report(
    db: AsyncSession,
    *,
    settings: Any,
    secret_box: Any,
    llm_client: Any = None,
    transport: httpx.AsyncBaseTransport | None = None,
    custom_sender: Callable[..., Any] | None = None,
    trigger_mode: str = "manual",
    triggered_by: str = "admin",
    override_recipients: list[str] | None = None,
    override_cc: list[str] | None = None,
    sync_before_send: bool | None = None,
    include_ai_summary: bool | None = None,
    fallback_base_url: str | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    cfg = await load_weekly_report_config(db)
    window = compute_last_full_week(now=now, tz_name=cfg["timezone"])
    period_key = window["period_key"]

    if override_recipients is not None:
        recipients = normalize_email_list(override_recipients, field_name="收件人")
        if not recipients:
            raise ValueError("请至少填写 1 个收件人邮箱")
    else:
        recipients = normalize_email_list(cfg.get("recipients") or [], field_name="收件人")
        if not recipients:
            raise ValueError("尚未配置周报收件人邮箱，请先在设置中配置收件人")
    cc = normalize_email_list(override_cc if override_cc is not None else cfg.get("cc") or [], field_name="抄送人")

    smtp_cfg = await load_smtp_config(db, settings, secret_box)
    if not smtp_cfg.get("configured") and custom_sender is None:
        raise ValueError("尚未配置 SMTP 发信服务器或发件人邮箱")

    dedup_key = f"{REPORT_TYPE}:{period_key}" if trigger_mode == "scheduled" else None
    log_rec = ReportDispatchLog(
        report_type=REPORT_TYPE,
        period_key=period_key,
        dedup_key=dedup_key,
        trigger_mode=trigger_mode,
        triggered_by=triggered_by,
        recipients=recipients,
        cc=cc,
        status="running",
    )
    db.add(log_rec)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        return {"ok": True, "skipped": True, "reason": "already_dispatched", "period_key": period_key}

    try:
        report = await build_weekly_report_data(
            db,
            secret_box,
            config=cfg,
            settings=settings,
            fallback_base_url=fallback_base_url,
            now=now,
            sync_before_send=sync_before_send,
            transport=transport,
        )
        if (
            cfg.get("fail_on_sync_error", True)
            and report.get("sync_attempted")
            and report.get("target_count", 0) > 0
            and report.get("sync_ok_count", 0) == 0
        ):
            raise RuntimeError("所有启用目标的统计同步均失败，已中止发送以免产生空周报：" + "；".join(report.get("sync_warnings") or []))

        want_ai = bool(cfg.get("include_ai_summary", True) if include_ai_summary is None else include_ai_summary)
        if want_ai:
            ai_text, ai_note = await generate_ai_weekly_insights_with_status(
                report, llm_client=llm_client, db=db, settings=settings, secret_box=secret_box
            )
            report["ai_summary"] = ai_text
            report["ai_summary_note"] = ai_note

        subject = build_weekly_subject(report, cfg["subject_prefix"])
        chart_png = render_daily_trend_png(report.get("daily_trend") or [])
        html_body = render_weekly_report_html(
            report, cfg["subject_prefix"], trend_chart_src="cid:weekly_trend_chart"
        )
        text_body = render_weekly_report_text(report, cfg["subject_prefix"])
        await send_email_async(
            smtp_cfg,
            to_emails=recipients,
            cc_emails=cc,
            subject=subject,
            html_body=html_body,
            text_body=text_body,
            inline_images={"weekly_trend_chart": (chart_png, "image/png")},
            custom_sender=custom_sender,
        )
        log_rec.subject = subject
        log_rec.status = "sent"
        log_rec.summary = {
            "start_date": report["start_date"],
            "end_date": report["end_date"],
            "total_sent": report["total_sent"],
            "prev_total_sent": report["prev_total_sent"],
            "total_triggers": report["total_triggers"],
            "total_errors": report["total_errors"],
            "active_rules_count": report["active_rules_count"],
            "total_rules": report["total_rules"],
            "sync_warnings": report["sync_warnings"],
        }
        log_rec.finished_at = datetime.now(timezone.utc)
        await db.flush()
        await prune_weekly_report_logs(db)
        await db.commit()
        return {"ok": True, "skipped": False, "log": serialize_dispatch_log(log_rec), "report": report}
    except Exception as exc:  # noqa: BLE001
        log_rec.status = "failed"
        log_rec.error_detail = str(exc)[:500]
        log_rec.finished_at = datetime.now(timezone.utc)
        if trigger_mode == "scheduled":
            log_rec.dedup_key = None  # allow bounded retries on transient outage
        await db.flush()
        await prune_weekly_report_logs(db)
        await db.commit()
        if trigger_mode == "scheduled":
            logger.warning("Scheduled ElastAlert weekly report failed for %s: %s", period_key, log_rec.error_detail)
            return {"ok": False, "skipped": False, "log": serialize_dispatch_log(log_rec), "error": log_rec.error_detail}
        raise


def should_trigger_scheduled_run(cfg: dict[str, Any], now: datetime | None = None) -> tuple[bool, str]:
    if not cfg.get("enabled") or not cfg.get("recipients"):
        return False, ""
    tz_name = str(cfg.get("timezone") or "Asia/Shanghai")
    due, cur = is_within_schedule_window(
        tz_name=tz_name,
        weekdays=(int(cfg.get("weekday", 0)),),
        schedule_time=str(cfg.get("send_time") or "09:00"),
        window_hours=6,
        now=now,
    )
    if not due:
        return False, ""
    window = compute_last_full_week(now=cur, tz_name=resolve_tz(tz_name).key)
    return True, window["period_key"]


class WeeklyReportScheduler(PeriodicScheduler):
    task_name = "elastalert-weekly-report-scheduler"

    async def tick_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        db_mgr = self.app.state.db
        redis_bus = self.app.state.redis_bus
        async with db_mgr.session_factory() as sess:
            cfg = await load_weekly_report_config(sess)
            due, period_key = should_trigger_scheduled_run(cfg, now=now)
            if not due:
                return {"triggered": False, "reason": "not_due"}

        lock_key = f"weekly:{REPORT_TYPE}:{period_key}"
        async with redis_bus.hold_lock(lock_key, ttl_seconds=300, renew_interval=60.0) as acquired:
            if not acquired:
                return {"triggered": False, "reason": "lock_busy", "period_key": period_key}
            async with db_mgr.session_factory() as sess:
                scope = (
                    ReportDispatchLog.report_type == REPORT_TYPE,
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
                    return {"triggered": False, "reason": blocked, "period_key": period_key}

                res = await dispatch_weekly_report(
                    sess,
                    settings=self.app.state.settings,
                    secret_box=self.app.state.secret_box,
                    llm_client=getattr(self.app.state.coordinator, "llm_client", None),
                    transport=getattr(self.app.state, "elastalert_gateway_transport", None),
                    custom_sender=getattr(self.app.state, "mail_sender", None),
                    trigger_mode="scheduled",
                    triggered_by="scheduler",
                    now=now,
                )
                return {"triggered": not res.get("skipped", False), **res}
