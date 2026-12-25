"""Platform-side persistence & aggregation of daily ElastAlert rule trigger statistics (Plan A)."""
from __future__ import annotations

import hashlib
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ElastAlertRule, ElastAlertRuleDailyStat, ElastAlertTarget
from app.domains.elastalert.gateway_client import GatewayClientError
from app.domains.elastalert.sentence_helper import summarize_rule_doc
from app.domains.elastalert.service import build_gateway_client


from app.infra.scheduling import resolve_tz


def _make_stat_id(target_id: str, rule_name: str, stat_date: str) -> str:
    return hashlib.sha256(f"{target_id}:{rule_name}:{stat_date}".encode("utf-8")).hexdigest()[:32]


def build_window_dates(days: int = 7, tz_name: str = "Asia/Shanghai") -> list[str]:
    safe_days = min(max(int(days or 7), 1), 30)
    today = datetime.now(resolve_tz(tz_name)).date()
    return [(today - timedelta(days=safe_days - 1 - i)).isoformat() for i in range(safe_days)]


async def sync_target_daily_stats(
    db: AsyncSession,
    target: ElastAlertTarget,
    secret_box: Any,
    *,
    days: int = 7,
    tz: str = "Asia/Shanghai",
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Pull daily per-rule trigger stats from Gateway V2's writeback_index aggregation and upsert into DB."""
    client = build_gateway_client(target, secret_box, transport=transport)
    data = await client.get_daily_stats(days=days, tz=tz)
    if not data.get("available"):
        return {
            "ok": True,
            "available": False,
            "reason": str(data.get("reason") or "writeback_not_configured"),
            "target_id": target.id,
            "target_name": target.name,
            "writeback_index": "",
            "synced_rules": 0,
            "dates": data.get("dates") or build_window_dates(days, tz),
            "totals": data.get("totals") or {},
        }

    dates: list[str] = [str(d) for d in (data.get("dates") or build_window_dates(days, tz))]
    by_rule: dict[str, dict[str, Any]] = data.get("by_rule") or {}
    now = datetime.now(timezone.utc)

    existing_rows = (
        await db.execute(
            select(ElastAlertRuleDailyStat).where(
                ElastAlertRuleDailyStat.target_id == target.id,
                ElastAlertRuleDailyStat.stat_date.in_(dates),
            )
        )
    ).scalars().all()
    existing_by_id = {r.id: r for r in existing_rows}

    upserted = 0
    for rule_name, item in by_rule.items():
        daily_counts = item.get("daily") or [0] * len(dates)
        daily_sent = item.get("daily_sent") or daily_counts
        err_total = int(item.get("error_count") or 0)
        last_ts = str(item.get("last_triggered_at") or "")
        for idx, stat_date in enumerate(dates):
            cnt = int(daily_counts[idx]) if idx < len(daily_counts) else 0
            sent = int(daily_sent[idx]) if idx < len(daily_sent) else cnt
            # Attribute window error_count to the latest date bucket so total_7d error sum stays exact
            err_day = err_total if idx == len(dates) - 1 else 0
            sid = _make_stat_id(target.id, rule_name, stat_date)
            rec = existing_by_id.get(sid)
            if rec is None:
                rec = ElastAlertRuleDailyStat(
                    id=sid, target_id=target.id, rule_name=rule_name, stat_date=stat_date,
                    trigger_count=cnt, sent_count=sent, error_count=err_day,
                    last_triggered_at=last_ts if cnt > 0 else "", synced_at=now,
                )
                db.add(rec)
            else:
                rec.trigger_count = cnt
                rec.sent_count = sent
                rec.error_count = err_day
                if last_ts and cnt > 0:
                    rec.last_triggered_at = last_ts
                rec.synced_at = now
            upserted += 1

    await db.commit()
    return {
        "ok": True,
        "available": True,
        "reason": "",
        "target_id": target.id,
        "target_name": target.name,
        "writeback_index": str(data.get("writeback_index") or ""),
        "synced_rules": len(by_rule),
        "upserted_rows": upserted,
        "dates": dates,
        "totals": data.get("totals") or {},
    }


def empty_rule_stats(dates: list[str]) -> dict[str, Any]:
    return {
        "today": 0,
        "yesterday": 0,
        "total_7d": 0,
        "sent_7d": 0,
        "error_7d": 0,
        "last_triggered_at": "",
        "daily": [{"date": d, "count": 0} for d in dates],
    }


async def load_daily_stats_index(
    db: AsyncSession,
    *,
    target_id: str | None = None,
    days: int = 7,
    tz: str = "Asia/Shanghai",
) -> tuple[list[str], dict[tuple[str, str], dict[str, Any]], dict[str, Any]]:
    dates = build_window_dates(days, tz)
    stmt = select(ElastAlertRuleDailyStat).where(ElastAlertRuleDailyStat.stat_date >= dates[0])
    if target_id:
        stmt = stmt.where(ElastAlertRuleDailyStat.target_id == target_id)
    rows = (await db.execute(stmt)).scalars().all()

    by_rule_day: dict[tuple[str, str], dict[str, ElastAlertRuleDailyStat]] = {}
    last_synced: datetime | None = None
    for row in rows:
        by_rule_day.setdefault((row.target_id, row.rule_name), {})[row.stat_date] = row
        if row.synced_at and (last_synced is None or row.synced_at > last_synced):
            last_synced = row.synced_at

    date_totals = {d: 0 for d in dates}
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for key, day_map in by_rule_day.items():
        daily = []
        sent_tot = err_tot = 0
        last_ts = ""
        for d in dates:
            rec = day_map.get(d)
            c = int(rec.trigger_count) if rec else 0
            daily.append({"date": d, "count": c})
            date_totals[d] = date_totals.get(d, 0) + c
            if rec:
                sent_tot += int(rec.sent_count)
                err_tot += int(rec.error_count)
                if rec.last_triggered_at and rec.last_triggered_at > last_ts:
                    last_ts = rec.last_triggered_at
        tot = sum(x["count"] for x in daily)
        by_key[key] = {
            "today": daily[-1]["count"] if daily else 0,
            "yesterday": daily[-2]["count"] if len(daily) >= 2 else 0,
            "total_7d": tot,
            "sent_7d": sent_tot,
            "error_7d": err_tot,
            "last_triggered_at": last_ts,
            "daily": daily,
        }

    daily_totals = [{"date": d, "count": date_totals[d]} for d in dates]
    meta = {
        "has_data": len(rows) > 0,
        "days": len(dates),
        "dates": dates,
        "daily_totals": daily_totals,
        "today_triggers": daily_totals[-1]["count"] if daily_totals else 0,
        "yesterday_triggers": daily_totals[-2]["count"] if len(daily_totals) >= 2 else 0,
        "window_triggers": sum(x["count"] for x in daily_totals),
        "last_synced_at": last_synced.isoformat() if last_synced else None,
    }
    return dates, by_key, meta


async def build_daily_stats_overview(
    db: AsyncSession,
    *,
    target_id: str | None = None,
    days: int = 7,
    tz: str = "Asia/Shanghai",
) -> dict[str, Any]:
    dates, by_key, meta = await load_daily_stats_index(db, target_id=target_id, days=days, tz=tz)
    rule_stmt = select(ElastAlertRule)
    if target_id:
        rule_stmt = rule_stmt.where(ElastAlertRule.target_id == target_id)
    rules = (await db.execute(rule_stmt)).scalars().all()
    active_count = silent_count = error_rules_count = 0
    ranked: list[dict[str, Any]] = []
    for r in rules:
        st = by_key.get((r.target_id, r.rule_name)) or empty_rule_stats(dates)
        if st["total_7d"] > 0:
            active_count += 1
            summ = summarize_rule_doc(r.redacted_yaml, include_parsed_doc=False)
            ranked.append({
                "rule_id": r.id, "rule_name": r.rule_name, "normalized_path": r.normalized_path,
                "alert_subject": summ["alert_subject"] or r.rule_name,
                "team": r.team, "system": r.system, "index_pattern": r.index_pattern,
                "notify": summ["notify"], "trigger_summary": summ["trigger_summary"],
                "yesterday": st["yesterday"], "today": st["today"],
                "total_7d": st["total_7d"], "error_7d": st["error_7d"],
            })
        else:
            silent_count += 1
        if st["error_7d"] > 0:
            error_rules_count += 1
    ranked.sort(key=lambda x: (x["total_7d"], x["yesterday"]), reverse=True)
    return {
        **meta,
        "total_rules": len(rules),
        "active_rules_count": active_count,
        "silent_rules_count": silent_count,
        "error_rules_count": error_rules_count,
        "top_rules": ranked[:10],
    }



async def query_rule_hourly_stats(
    db: AsyncSession,
    *,
    rule: ElastAlertRule,
    target: ElastAlertTarget,
    secret_box: Any,
    date: str,
    tz: str = "Asia/Shanghai",
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    clean_date = (date or "").strip()
    try:
        datetime.strptime(clean_date, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError("date 参数格式必须为 YYYY-MM-DD") from exc

    sid = _make_stat_id(rule.target_id, rule.rule_name, clean_date)
    daily_rec = await db.get(ElastAlertRuleDailyStat, sid)
    day_total = int(daily_rec.trigger_count) if daily_rec else 0

    zero_hours = [{"hour": h, "label": f"{h:02d}:00", "count": 0, "sent": 0} for h in range(24)]
    try:
        client = build_gateway_client(target, secret_box, transport=transport)
        res = await client.get_rule_hourly_stats(rule_name=rule.rule_name, date=clean_date, tz=tz)
        res.setdefault("day_total", day_total)
        return res
    except GatewayClientError as exc:
        if exc.status_code == 404:
            reason = "gateway_hourly_not_supported"
        elif exc.status_code in (401, 403):
            reason = "gateway_auth_failed"
        else:
            reason = f"gateway_error_{exc.status_code}"
        return {
            "ok": True,
            "available": False,
            "reason": reason,
            "detail": str(exc.detail or "")[:160],
            "rule_name": rule.rule_name,
            "date": clean_date,
            "timezone": tz,
            "day_total": day_total,
            "total": 0,
            "sent_total": 0,
            "peak_hour": "",
            "peak_count": 0,
            "hours": zero_hours,
        }
    except httpx.HTTPError as exc:
        return {
            "ok": True,
            "available": False,
            "reason": "gateway_unreachable",
            "detail": type(exc).__name__,
            "rule_name": rule.rule_name,
            "date": clean_date,
            "timezone": tz,
            "day_total": day_total,
            "total": 0,
            "sent_total": 0,
            "peak_hour": "",
            "peak_count": 0,
            "hours": zero_hours,
        }
