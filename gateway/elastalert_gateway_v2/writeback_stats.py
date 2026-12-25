"""Plan A: Zero-intrusion daily per-rule trigger stats aggregated from ElastAlert's writeback_index."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
import yaml

from .config import GatewayConfig


@dataclass(frozen=True)
class WritebackConnection:
    base_url: str
    writeback_index: str
    username: str
    password: str
    verify_certs: bool


def resolve_writeback_connection(cfg: GatewayConfig) -> WritebackConnection | None:
    """Resolve read-only ES connection from elastalertd config.yaml + env overrides (secrets stay local)."""
    doc: dict[str, Any] = {}
    if cfg.elastalert_config and cfg.elastalert_config.exists() and cfg.elastalert_config.is_file():
        try:
            loaded = yaml.safe_load(cfg.elastalert_config.read_text(encoding="utf-8", errors="replace"))
        except (OSError, yaml.YAMLError):
            loaded = None
        if isinstance(loaded, dict):
            doc = loaded

    base_url = cfg.writeback_es_url.strip().rstrip("/")
    if not base_url and doc.get("es_host"):
        raw_host = str(doc["es_host"]).strip()
        if raw_host.startswith(("http://", "https://")):
            base_url = raw_host.rstrip("/")
        else:
            use_ssl = bool(doc.get("use_ssl", False))
            port = int(doc.get("es_port") or (443 if use_ssl else 9200))
            scheme = "https" if use_ssl else "http"
            base_url = f"{scheme}://{raw_host}:{port}"

    if not base_url:
        return None

    wb_index = cfg.writeback_index.strip() or str(doc.get("writeback_index") or "elastalert_status").strip()
    username = cfg.writeback_es_username.strip() or str(doc.get("es_username") or "").strip()
    password = cfg.writeback_es_password or str(doc.get("es_password") or "")
    verify_certs = (
        bool(cfg.writeback_verify_certs)
        if cfg.writeback_verify_certs is not None
        else bool(doc.get("verify_certs", True))
    )
    return WritebackConnection(
        base_url=base_url,
        writeback_index=wb_index,
        username=username,
        password=password,
        verify_certs=verify_certs,
    )


def _build_date_window(days: int, tz_name: str) -> tuple[list[str], str]:
    safe_days = min(max(int(days or 7), 1), 30)
    tz, resolved_tz = _resolve_tz_obj(tz_name)
    today = datetime.now(tz).date()
    dates = [(today - timedelta(days=safe_days - 1 - i)).isoformat() for i in range(safe_days)]
    return dates, resolved_tz


def _build_agg_body(dates: list[str], tz_name: str, *, rule_field: str, interval_key: str) -> dict[str, Any]:
    return {
        "size": 0,
        "query": {
            "bool": {
                "filter": [
                    {"range": {"@timestamp": {"gte": f"{dates[0]}T00:00:00", "lte": "now", "time_zone": tz_name}}},
                    {"exists": {"field": "rule_name"}},
                ]
            }
        },
        "aggs": {
            "by_rule": {
                "terms": {"field": rule_field, "size": 2000},
                "aggs": {
                    "by_day": {
                        "date_histogram": {
                            "field": "@timestamp",
                            interval_key: "1d",
                            "time_zone": tz_name,
                            "format": "yyyy-MM-dd",
                            "min_doc_count": 0,
                            "extended_bounds": {"min": dates[0], "max": dates[-1]},
                        },
                        "aggs": {"sent": {"filter": {"term": {"alert_sent": True}}}},
                    },
                    "last_triggered": {"max": {"field": "@timestamp"}},
                    "total_sent": {"filter": {"term": {"alert_sent": True}}},
                },
            }
        },
    }


_ES_FALLBACK_ATTEMPTS = (
    ("rule_name.keyword", "calendar_interval"),
    ("rule_name", "calendar_interval"),
    ("rule_name.keyword", "interval"),
    ("rule_name", "interval"),
)


def _extract_total_hits(data: dict[str, Any]) -> int:
    total = (data.get("hits") or {}).get("total", 0)
    return int(total.get("value", 0)) if isinstance(total, dict) else int(total or 0)


async def _post_es_with_fallback(
    client: httpx.AsyncClient,
    url: str,
    build_body: Any,
    *,
    is_final: Any,
    format_400: Any = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {}
    last_exc: Exception | None = None
    succeeded = False
    for rule_field, interval_key in _ES_FALLBACK_ATTEMPTS:
        resp = await client.post(url, json=build_body(rule_field, interval_key))
        if resp.status_code == 200:
            succeeded = True
            data = resp.json()
            if is_final(data, rule_field):
                return data
            continue
        if resp.status_code == 400:
            msg = format_400(resp, rule_field, interval_key) if format_400 else f"ES 400 ({rule_field}/{interval_key})"
            last_exc = RuntimeError(msg)
            continue
        resp.raise_for_status()
    if not succeeded and last_exc:
        raise last_exc
    return data


async def _search_with_fallback(
    client: httpx.AsyncClient,
    url: str,
    dates: list[str],
    tz_name: str,
) -> dict[str, Any]:
    def _done(data: dict[str, Any], rule_field: str) -> bool:
        buckets = ((data.get("aggregations") or {}).get("by_rule") or {}).get("buckets") or []
        return bool(buckets or rule_field == "rule_name" or _extract_total_hits(data) == 0)

    return await _post_es_with_fallback(
        client,
        url,
        lambda rf, ik: _build_agg_body(dates, tz_name, rule_field=rf, interval_key=ik),
        is_final=_done,
    )


async def _query_error_counts(
    client: httpx.AsyncClient,
    conn: WritebackConnection,
    dates: list[str],
    tz_name: str,
) -> dict[str, int]:
    """Best-effort aggregation of `{writeback_index}_error` (silently skipped if index doesn't exist)."""
    for rule_field in ("rule_name.keyword", "rule_name"):
        body = {
            "size": 0,
            "query": {
                "bool": {
                    "filter": [
                        {"range": {"@timestamp": {"gte": f"{dates[0]}T00:00:00", "lte": "now", "time_zone": tz_name}}},
                        {"exists": {"field": "rule_name"}},
                    ]
                }
            },
            "aggs": {"by_rule": {"terms": {"field": rule_field, "size": 2000}}},
        }
        try:
            resp = await client.post(f"{conn.base_url}/{conn.writeback_index}_error/_search", json=body)
            if resp.status_code == 404:
                return {}
            if resp.status_code == 200:
                buckets = ((resp.json().get("aggregations") or {}).get("by_rule") or {}).get("buckets") or []
                if buckets:
                    return {str(b["key"]): int(b.get("doc_count", 0)) for b in buckets if b.get("key")}
        except Exception:  # noqa: BLE001
            return {}
    return {}


async def query_daily_writeback_stats(
    cfg: GatewayConfig,
    *,
    days: int = 7,
    tz_name: str = "Asia/Shanghai",
    es_transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    dates, resolved_tz = _build_date_window(days, tz_name)
    conn = resolve_writeback_connection(cfg)
    if conn is None:
        return {
            "ok": True,
            "available": False,
            "reason": "writeback_not_configured",
            "writeback_index": "",
            "timezone": resolved_tz,
            "days": len(dates),
            "dates": dates,
            "collected_at": datetime.now(timezone.utc).isoformat(),
            "totals": {"today_triggers": 0, "yesterday_triggers": 0, "window_triggers": 0, "active_rules": 0, "error_total": 0},
            "by_rule": {},
        }

    auth = httpx.BasicAuth(conn.username, conn.password) if conn.username else None
    async with httpx.AsyncClient(verify=conn.verify_certs, timeout=15.0, auth=auth, transport=es_transport) as client:
        data = await _search_with_fallback(client, f"{conn.base_url}/{conn.writeback_index}/_search", dates, resolved_tz)
        err_map = await _query_error_counts(client, conn, dates, resolved_tz)

    buckets = ((data.get("aggregations") or {}).get("by_rule") or {}).get("buckets") or []
    by_rule: dict[str, dict[str, Any]] = {}
    today_sum = yesterday_sum = window_sum = 0
    for b in buckets:
        rname = str(b.get("key") or "").strip()
        if not rname:
            continue
        day_map: dict[str, tuple[int, int]] = {}
        for dbkt in (b.get("by_day") or {}).get("buckets") or []:
            dk = str(dbkt.get("key_as_string") or "")[:10]
            cnt = int(dbkt.get("doc_count", 0))
            sent = int((dbkt.get("sent") or {}).get("doc_count", cnt))
            day_map[dk] = (cnt, sent)
        daily_counts = [day_map.get(d, (0, 0))[0] for d in dates]
        daily_sent = [day_map.get(d, (0, 0))[1] for d in dates]
        tot = sum(daily_counts)
        sent_tot = int((b.get("total_sent") or {}).get("doc_count", sum(daily_sent)))
        today_c = daily_counts[-1] if daily_counts else 0
        yest_c = daily_counts[-2] if len(daily_counts) >= 2 else 0
        last_ts = str((b.get("last_triggered") or {}).get("value_as_string") or "")
        today_sum += today_c
        yesterday_sum += yest_c
        window_sum += tot
        by_rule[rname] = {
            "today": today_c,
            "yesterday": yest_c,
            "total": tot,
            "sent_total": sent_tot,
            "error_count": int(err_map.get(rname, 0)),
            "last_triggered_at": last_ts,
            "daily": daily_counts,
            "daily_sent": daily_sent,
        }

    for rname, ec in err_map.items():
        if rname not in by_rule and ec > 0:
            by_rule[rname] = {
                "today": 0, "yesterday": 0, "total": 0, "sent_total": 0,
                "error_count": int(ec), "last_triggered_at": "",
                "daily": [0] * len(dates), "daily_sent": [0] * len(dates),
            }

    return {
        "ok": True,
        "available": True,
        "reason": "",
        "writeback_index": conn.writeback_index,
        "timezone": resolved_tz,
        "days": len(dates),
        "dates": dates,
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "totals": {
            "today_triggers": today_sum,
            "yesterday_triggers": yesterday_sum,
            "window_triggers": window_sum,
            "active_rules": sum(1 for v in by_rule.values() if v["total"] > 0),
            "error_total": sum(v["error_count"] for v in by_rule.values()),
        },
        "by_rule": by_rule,
    }



def _zero_hours() -> list[dict[str, Any]]:
    return [{"hour": h, "label": f"{h:02d}:00", "count": 0, "sent": 0} for h in range(24)]


def _validate_iso_date(raw_date: str) -> str:
    txt = (raw_date or "").strip()
    try:
        datetime.strptime(txt, "%Y-%m-%d")
    except ValueError as exc:
        raise ValueError("date 参数格式必须为 YYYY-MM-DD") from exc
    return txt


_HOUR_KEY_RE = re.compile(r"T(\d{2})(?:[:]|$)")


def _safe_es_400_reason(resp: httpx.Response, rule_field: str, interval_key: str) -> str:
    err_type = ""
    try:
        err = (resp.json() or {}).get("error")
        if isinstance(err, dict):
            root = (err.get("root_cause") or [{}])[0] if isinstance(err.get("root_cause"), list) and err.get("root_cause") else {}
            err_type = str(root.get("type") or err.get("type") or "").strip()[:48]
    except Exception:  # noqa: BLE001
        err_type = ""
    suffix = f": {err_type}" if err_type else ""
    return f"ES 400 ({rule_field}/{interval_key}{suffix})"


def _resolve_tz_obj(tz_name: str) -> tuple[Any, str]:
    resolved_tz = tz_name or "Asia/Shanghai"
    try:
        return ZoneInfo(resolved_tz), resolved_tz
    except ZoneInfoNotFoundError:
        resolved_tz = "Asia/Shanghai"
        try:
            return ZoneInfo(resolved_tz), resolved_tz
        except ZoneInfoNotFoundError:
            return timezone(timedelta(hours=8)), resolved_tz


def _extract_bucket_hour(bkt: dict[str, Any], tz_obj: Any) -> int | None:
    key_str = str(bkt.get("key_as_string") or "").strip()
    m = _HOUR_KEY_RE.search(key_str)
    if m:
        h = int(m.group(1))
        if 0 <= h <= 23:
            return h
    raw_ms = bkt.get("key")
    if isinstance(raw_ms, (int, float)):
        try:
            return datetime.fromtimestamp(float(raw_ms) / 1000.0, tz=timezone.utc).astimezone(tz_obj).hour
        except (OverflowError, OSError, ValueError):
            return None
    return None


async def query_rule_hourly_writeback_stats(
    cfg: GatewayConfig,
    *,
    rule_name: str,
    date: str,
    tz_name: str = "Asia/Shanghai",
    es_transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    clean_date = _validate_iso_date(date)
    next_date = (datetime.strptime(clean_date, "%Y-%m-%d").date() + timedelta(days=1)).isoformat()
    clean_rule = (rule_name or "").strip()
    if not clean_rule:
        raise ValueError("rule_name 不能为空")
    tz_obj, resolved_tz = _resolve_tz_obj(tz_name)
    conn = resolve_writeback_connection(cfg)
    if conn is None:
        return {
            "ok": True,
            "available": False,
            "reason": "writeback_not_configured",
            "rule_name": clean_rule,
            "date": clean_date,
            "timezone": resolved_tz,
            "total": 0,
            "sent_total": 0,
            "peak_hour": "",
            "peak_count": 0,
            "hours": _zero_hours(),
        }

    auth = httpx.BasicAuth(conn.username, conn.password) if conn.username else None
    url = f"{conn.base_url}/{conn.writeback_index}/_search"

    def _build_hourly_body(rule_field: str, interval_key: str) -> dict[str, Any]:
        return {
            "size": 0,
            "query": {
                "bool": {
                    "filter": [
                        {"range": {"@timestamp": {"gte": f"{clean_date}T00:00:00", "lt": f"{next_date}T00:00:00", "time_zone": resolved_tz}}},
                        {"term": {rule_field: clean_rule}},
                    ]
                }
            },
            "aggs": {
                "by_hour": {
                    "date_histogram": {
                        "field": "@timestamp",
                        interval_key: "1h",
                        "time_zone": resolved_tz,
                        "format": "yyyy-MM-dd'T'HH:mm:ss",
                    },
                    "aggs": {"sent": {"filter": {"term": {"alert_sent": True}}}},
                }
            },
        }

    async with httpx.AsyncClient(verify=conn.verify_certs, timeout=15.0, auth=auth, transport=es_transport) as client:
        data = await _post_es_with_fallback(
            client,
            url,
            _build_hourly_body,
            is_final=lambda parsed, rf: _extract_total_hits(parsed) > 0 or rf == "rule_name",
            format_400=_safe_es_400_reason,
        )

    hour_map: dict[int, tuple[int, int]] = {}
    for bkt in ((data.get("aggregations") or {}).get("by_hour") or {}).get("buckets") or []:
        h_num = _extract_bucket_hour(bkt, tz_obj)
        if h_num is None:
            continue
        cnt = int(bkt.get("doc_count", 0))
        sent = int((bkt.get("sent") or {}).get("doc_count", cnt))
        prev_cnt, prev_sent = hour_map.get(h_num, (0, 0))
        hour_map[h_num] = (prev_cnt + cnt, prev_sent + sent)

    hours = [
        {"hour": h, "label": f"{h:02d}:00", "count": hour_map.get(h, (0, 0))[0], "sent": hour_map.get(h, (0, 0))[1]}
        for h in range(24)
    ]
    total = sum(x["count"] for x in hours)
    sent_total = sum(x["sent"] for x in hours)
    peak = max(hours, key=lambda x: x["count"]) if hours else {"label": "", "count": 0}
    return {
        "ok": True,
        "available": True,
        "reason": "",
        "writeback_index": conn.writeback_index,
        "rule_name": clean_rule,
        "date": clean_date,
        "timezone": resolved_tz,
        "total": total,
        "sent_total": sent_total,
        "peak_hour": peak["label"] if peak["count"] > 0 else "",
        "peak_count": peak["count"],
        "hours": hours,
    }
