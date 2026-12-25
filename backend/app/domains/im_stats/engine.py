"""Async read-only Elasticsearch metrics engine & 企业 IM text renderer."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import logging
import re
from typing import Any
from urllib.parse import quote

import httpx

from app.infra.audit import validate_outbound_url
from app.infra.scheduling import resolve_tz

logger = logging.getLogger("devops_agent_v2.im_stats.engine")

_INDEX_RE = re.compile(r"^[A-Za-z0-9._,*+-]{1,255}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_NUMBERED_PREFIX_RE = re.compile(r"^\d+[、.．]\s*")


@dataclass(frozen=True)
class EsClusterConn:
    id: str
    name: str
    endpoint: str
    username: str
    secret: str
    verify_tls: bool
    timeout: float


def validate_index_pattern(raw_index: str) -> str:
    idx = (raw_index or "").strip()
    if not idx or ".." in idx or not _INDEX_RE.fullmatch(idx):
        raise ValueError(f"非法的 ES 索引模式: {raw_index!r}")
    return idx


def resolve_time_window(
    *,
    time_range: str = "yesterday",
    tz_name: str = "Asia/Shanghai",
    target_date: str | None = None,
    now: datetime | None = None,
) -> tuple[dict[str, Any], str]:
    """Build ES @timestamp range filter and human-readable date label."""
    tz = resolve_tz(tz_name)
    cur = now.astimezone(tz) if now is not None else datetime.now(tz)
    tz_key = tz.key

    if target_date and target_date.strip():
        d_str = target_date.strip()
        if not _DATE_RE.fullmatch(d_str):
            raise ValueError("target_date 必须为 YYYY-MM-DD 格式")
        d = date.fromisoformat(d_str)
        next_d = (d + timedelta(days=1)).isoformat()
        return {"gte": f"{d_str}T00:00:00", "lt": f"{next_d}T00:00:00", "time_zone": tz_key}, d_str

    mode = (time_range or "yesterday").strip().lower()
    if mode == "today":
        d_str = cur.date().isoformat()
        return {"gte": f"{d_str}T00:00:00", "lte": "now", "time_zone": tz_key}, d_str
    if mode == "last_1h":
        d_str = cur.strftime("%Y-%m-%d %H:%M")
        return {"gte": "now-1h", "lte": "now"}, d_str
    # default: yesterday full day
    yest = cur.date() - timedelta(days=1)
    y_str = yest.isoformat()
    today_str = cur.date().isoformat()
    return {"gte": f"{y_str}T00:00:00", "lt": f"{today_str}T00:00:00", "time_zone": tz_key}, y_str


def _build_es_client(conn: EsClusterConn, transport: httpx.AsyncBaseTransport | None) -> httpx.AsyncClient:
    base = validate_outbound_url(conn.endpoint).rstrip("/")
    auth = (conn.username, conn.secret) if (conn.username or conn.secret) else None
    kwargs: dict[str, Any] = {
        "base_url": base,
        "auth": auth,
        "verify": conn.verify_tls,
        "timeout": httpx.Timeout(conn.timeout),
    }
    if transport is not None:
        kwargs["transport"] = transport
    return httpx.AsyncClient(**kwargs)


async def _es_count(
    client: httpx.AsyncClient,
    index: str,
    query: str,
    range_filter: dict[str, Any],
) -> int:
    body = {
        "query": {
            "bool": {
                "filter": [
                    {"query_string": {"query": query}},
                    {"range": {"@timestamp": range_filter}},
                ]
            }
        }
    }
    encoded_idx = quote(index, safe="*,._+-")
    resp = await client.post(f"/{encoded_idx}/_count", json=body)
    if resp.status_code >= 400:
        raise RuntimeError(f"ES _count HTTP {resp.status_code}: {resp.text[:180]}")
    data = resp.json()
    return int(data.get("count") or 0)


async def _es_max_tps(
    client: httpx.AsyncClient,
    index: str,
    query: str,
    range_filter: dict[str, Any],
    tz_name: str,
) -> tuple[int, str]:
    encoded_idx = quote(index, safe="*,._+-")

    def _body(interval_key: str) -> dict[str, Any]:
        return {
            "track_total_hits": True,
            "size": 0,
            "query": {
                "bool": {
                    "filter": [
                        {"query_string": {"query": query}},
                        {"range": {"@timestamp": range_filter}},
                    ]
                }
            },
            "aggs": {
                "by_second": {
                    "date_histogram": {
                        "field": "@timestamp",
                        interval_key: "1s",
                        "time_zone": tz_name,
                        "min_doc_count": 1,
                    }
                },
                "max_tps": {"max_bucket": {"buckets_path": "by_second>_count"}},
            },
        }

    resp = await client.post(f"/{encoded_idx}/_search", json=_body("calendar_interval"))
    if resp.status_code == 400 and ("calendar_interval" in resp.text or "parsing_exception" in resp.text):
        resp = await client.post(f"/{encoded_idx}/_search", json=_body("interval"))
    if resp.status_code >= 400:
        raise RuntimeError(f"ES max_tps HTTP {resp.status_code}: {resp.text[:180]}")
    agg = (resp.json().get("aggregations") or {}).get("max_tps") or {}
    tps = int(agg.get("value") or 0)
    keys = agg.get("keys") or []
    peak_time = "-"
    if keys and isinstance(keys[0], str):
        raw_k = keys[0]
        peak_time = raw_k[11:19] if len(raw_k) >= 19 else (raw_k[11:] or "-")
    return tps, peak_time


async def _es_success_rate_terms(
    client: httpx.AsyncClient,
    index: str,
    query: str,
    range_filter: dict[str, Any],
    *,
    success_field: str,
    success_codes: list[str],
) -> float:
    encoded_idx = quote(index, safe="*,._+-")
    body = {
        "size": 0,
        "query": {
            "bool": {
                "filter": [
                    {"query_string": {"query": query}},
                    {"range": {"@timestamp": range_filter}},
                ]
            }
        },
        "aggs": {
            "total": {"value_count": {"field": success_field}},
            "success": {
                "filter": {"terms": {success_field: success_codes}},
                "aggs": {"count": {"value_count": {"field": success_field}}},
            },
        },
    }
    resp = await client.post(f"/{encoded_idx}/_search", json=body)
    if resp.status_code >= 400:
        raise RuntimeError(f"ES success_rate HTTP {resp.status_code}: {resp.text[:180]}")
    aggs = resp.json().get("aggregations") or {}
    total = int((aggs.get("total") or {}).get("value") or 0)
    succ = int(((aggs.get("success") or {}).get("count") or {}).get("value") or 0)
    if total <= 0:
        return 0.0
    return round((succ / total) * 100.0, 2)


async def _es_multi_dimension(
    client: httpx.AsyncClient,
    index: str,
    query: str,
    range_filter: dict[str, Any],
    *,
    fields: list[str],
    size: int = 100,
) -> dict[str, list[dict[str, Any]]]:
    encoded_idx = quote(index, safe="*,._+-")
    aggs = {f"dim_{i}": {"terms": {"field": f, "size": size}} for i, f in enumerate(fields)}
    body = {
        "size": 0,
        "query": {
            "bool": {
                "filter": [
                    {"query_string": {"query": query}},
                    {"range": {"@timestamp": range_filter}},
                ]
            }
        },
        "aggs": aggs,
    }
    resp = await client.post(f"/{encoded_idx}/_search", json=body)
    if resp.status_code >= 400:
        raise RuntimeError(f"ES dimension agg HTTP {resp.status_code}: {resp.text[:180]}")
    resp_aggs = resp.json().get("aggregations") or {}
    out: dict[str, list[dict[str, Any]]] = {}
    for i, f in enumerate(fields):
        buckets = (resp_aggs.get(f"dim_{i}") or {}).get("buckets") or []
        out[f] = [{"key": str(b.get("key", "")), "doc_count": int(b.get("doc_count") or 0)} for b in buckets]
    return out


async def _run_one_metric(
    metric: dict[str, Any],
    *,
    clients: dict[str, httpx.AsyncClient],
    conn_map: dict[str, EsClusterConn],
    default_ds_id: str,
    range_filter: dict[str, Any],
    tz_name: str,
    sem: asyncio.Semaphore,
) -> dict[str, Any]:
    name = str(metric.get("name") or "").strip()
    group = str(metric.get("group") or "").strip()
    ds_id = str(metric.get("datasource_id") or "").strip() or default_ds_id
    metric_type = str(metric.get("metric_type") or "standard").strip().lower()
    raw_index = str(metric.get("index") or "").strip()
    query = str(metric.get("query") or "").strip()

    base_item: dict[str, Any] = {
        "name": name,
        "group": group,
        "datasource_id": ds_id,
        "datasource_name": conn_map[ds_id].name if ds_id in conn_map else "",
        "index": raw_index,
        "query": query,
        "metric_type": metric_type,
        "count": 0,
        "max_tps": 0,
        "max_tps_time": "-",
        "has_success_rate": False,
        "success_rate": 0.0,
        "dimensions": [],
        "error": "",
    }

    client = clients.get(ds_id)
    if client is None:
        base_item["error"] = f"ES 数据源 `{ds_id or '未指定'}` 不存在或未启用"
        return base_item

    try:
        index = validate_index_pattern(raw_index)
        if not query:
            raise ValueError("查询语句 query 不能为空")

        async with sem:
            if metric_type == "dimension":
                raw_fields = metric.get("agg_fields") or []
                fields = [str(f.get("field") if isinstance(f, dict) else f).strip() for f in raw_fields]
                fields = [f for f in fields if f]
                if not fields:
                    raise ValueError("维度聚合指标缺少 agg_fields")
                size = max(1, min(500, int(metric.get("agg_size") or 100)))
                agg_map = await _es_multi_dimension(
                    client, index, query, range_filter, fields=fields, size=size
                )
                dims = []
                for idx_i, f_item in enumerate(raw_fields):
                    f_name = str(f_item.get("field") if isinstance(f_item, dict) else f_item).strip()
                    if not f_name:
                        continue
                    label = (
                        str(f_item.get("label") or f_name).strip()
                        if isinstance(f_item, dict)
                        else f_name
                    )
                    prefix = str(f_item.get("prefix") or "").strip() if isinstance(f_item, dict) else ""
                    item_label = (
                        str(f_item.get("item_label") or metric.get("agg_label") or "数量").strip()
                        if isinstance(f_item, dict)
                        else str(metric.get("agg_label") or "数量").strip()
                    )
                    dims.append(
                        {
                            "field": f_name,
                            "label": label,
                            "prefix": prefix,
                            "item_label": item_label,
                            "buckets": agg_map.get(f_name, []),
                        }
                    )
                base_item["dimensions"] = dims
                base_item["count"] = sum(
                    sum(b["doc_count"] for b in d["buckets"]) for d in dims[:1]
                )
                return base_item

            # standard metric
            count = await _es_count(client, index, query, range_filter)
            base_item["count"] = count

            if bool(metric.get("calc_tps", True)):
                tps, peak_time = await _es_max_tps(client, index, query, range_filter, tz_name)
                base_item["max_tps"] = tps
                base_item["max_tps_time"] = peak_time

            success_mode = str(metric.get("success_mode") or "none").strip().lower()
            if success_mode == "terms":
                codes = [str(c).strip() for c in (metric.get("success_codes") or []) if str(c).strip()]
                s_field = str(metric.get("success_field") or "respcd.keyword").strip() or "respcd.keyword"
                if codes:
                    base_item["has_success_rate"] = True
                    base_item["success_rate"] = await _es_success_rate_terms(
                        client,
                        index,
                        query,
                        range_filter,
                        success_field=s_field,
                        success_codes=codes,
                    )
            elif success_mode == "query":
                s_query = str(metric.get("success_query") or "").strip()
                if s_query:
                    base_item["has_success_rate"] = True
                    succ_cnt = await _es_count(client, index, s_query, range_filter)
                    base_item["success_rate"] = round((succ_cnt / count) * 100.0, 2) if count > 0 else 0.0
    except Exception as exc:  # noqa: BLE001
        err_msg = str(exc)
        conn = conn_map.get(ds_id)
        if conn and conn.secret:
            err_msg = err_msg.replace(conn.secret, "***")
        base_item["error"] = err_msg[:300]
        logger.warning("im_stats metric failed name=%s index=%s err=%s", name, raw_index, base_item["error"])
    return base_item


def render_im_notify_report_text(
    *,
    job_name: str,
    system_name: str = "",
    title_template: str,
    date_label: str,
    format_style: str,
    results: list[dict[str, Any]],
) -> str:
    """Render 企业 IM message body matching legacy order_api_all layouts."""
    tmpl = (title_template or "【{name}】{date}数据统计").strip()
    try:
        header = tmpl.format(
            name=job_name,
            date=date_label,
            system=system_name,
            system_name=system_name,
        )
    except Exception:  # noqa: BLE001
        header = f"【{job_name}】{date_label}数据统计"

    style = (format_style or "standard").strip().lower()
    lines: list[str] = [header]

    if style == "dimension":
        for item in results:
            for dim in item.get("dimensions") or []:
                lines.append(f"\n{dim['label']}")
                prefix = str(dim.get("prefix") or "")
                item_label = str(dim.get("item_label") or "数量")
                buckets = dim.get("buckets") or []
                if not buckets:
                    lines.append("\n暂无数据")
                for b in buckets:
                    lines.append(f"\n{prefix}{b['key']}\n{item_label}:{b['doc_count']}")
                lines.append("\n")
        return "".join(lines).rstrip()

    if style in {"grouped_compact", "grouped_numbered"}:
        grouped: OrderedDict[str, list[dict[str, Any]]] = OrderedDict()
        for item in results:
            g = str(item.get("group") or "默认分组").strip() or "默认分组"
            grouped.setdefault(g, []).append(item)

        for idx_g, (g_name, items) in enumerate(grouped.items(), start=1):
            if style == "grouped_compact":
                lines.append(f"\n【{g_name}】")
                for it in items:
                    lines.append(f"\n{it['name']}:{it['count']}，最大TPS：{it['max_tps']}")
            else:
                heading = g_name if _NUMBERED_PREFIX_RE.match(g_name) else f"{idx_g}、{g_name}"
                lines.append(f"\n{heading}")
                for it in items:
                    line = f"\n{it['name']}: {it['count']}"
                    if it.get("has_success_rate"):
                        line += f" 成功率:{float(it.get('success_rate') or 0.0):.2f}%"
                    line += f" TPS:{it['max_tps']} {it.get('max_tps_time') or '-'}"
                    lines.append(line)
        return "".join(lines)

    # default: standard flat format
    for it in results:
        line = f"\n{it['name']}: {it['count']}"
        if it.get("has_success_rate"):
            line += f" 成功率:{float(it.get('success_rate') or 0.0):.2f}%"
        line += f" TPS:{it['max_tps']}"
        peak = str(it.get("max_tps_time") or "-")
        if peak and peak != "-":
            line += f" {peak}"
        lines.append(line)
    return "".join(lines)


async def execute_job_metrics(
    *,
    job_name: str,
    system_name: str = "",
    title_template: str,
    format_style: str,
    metrics: list[dict[str, Any]],
    default_datasource_id: str,
    conn_map: dict[str, EsClusterConn],
    time_range: str = "yesterday",
    tz_name: str = "Asia/Shanghai",
    target_date: str | None = None,
    now: datetime | None = None,
    es_transport: httpx.AsyncBaseTransport | None = None,
    max_concurrency: int = 6,
) -> dict[str, Any]:
    """Execute all enabled metrics for a job concurrently and render the final 企业 IM text."""
    range_filter, date_label = resolve_time_window(
        time_range=time_range,
        tz_name=tz_name,
        target_date=target_date,
        now=now,
    )
    active_metrics = [m for m in metrics if isinstance(m, dict) and m.get("enabled", True)]

    used_ds_ids = {
        str(m.get("datasource_id") or "").strip() or default_datasource_id
        for m in active_metrics
    }
    clients: dict[str, httpx.AsyncClient] = {}
    try:
        for ds_id in used_ds_ids:
            if ds_id and ds_id in conn_map:
                clients[ds_id] = _build_es_client(conn_map[ds_id], es_transport)

        sem = asyncio.Semaphore(max(1, min(16, max_concurrency)))
        tasks = [
            _run_one_metric(
                m,
                clients=clients,
                conn_map=conn_map,
                default_ds_id=default_datasource_id,
                range_filter=range_filter,
                tz_name=resolve_tz(tz_name).key,
                sem=sem,
            )
            for m in active_metrics
        ]
        results = list(await asyncio.gather(*tasks))
    finally:
        await asyncio.gather(*(c.aclose() for c in clients.values()), return_exceptions=True)

    rendered_text = render_im_notify_report_text(
        job_name=job_name,
        system_name=system_name,
        title_template=title_template,
        date_label=date_label,
        format_style=format_style,
        results=results,
    )
    error_count = sum(1 for r in results if r.get("error"))
    return {
        "date_label": date_label,
        "time_range": time_range,
        "timezone": resolve_tz(tz_name).key,
        "metric_count": len(results),
        "error_count": error_count,
        "results": results,
        "rendered_text": rendered_text,
    }
