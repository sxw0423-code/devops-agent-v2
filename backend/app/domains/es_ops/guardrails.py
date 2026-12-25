"""Strict read-only ES / MySQL guardrails, Asia/Shanghai -> UTC time parser, and clients."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

import httpx

from app.domains.es_ops.sql_compiler import normalize_es_sql_literals, strip_sql_string_literals
from app.infra.crypto import redact_sensitive, redact_text

es_logger = logging.getLogger("devops_agent_v2.es")
mysql_logger = logging.getLogger("devops_agent_v2.mysql")

SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")

_FORBIDDEN_SQL_RE = re.compile(
    r"\b(insert|update|delete|drop|alter|create|truncate|replace|grant|revoke|merge|call|exec|execute|set|load|outfile|dumpfile|copy)\b",
    re.IGNORECASE,
)
_FULL_DATETIME_RE = re.compile(r"(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?")
_REL_HOURS_RE = re.compile(r"(?:最近|近|过去)\s*(\d+)\s*(?:小时|h)", re.IGNORECASE)
_REL_MINS_RE = re.compile(r"(?:最近|近|过去)\s*(\d+)\s*(?:分钟|min|m)", re.IGNORECASE)
_REL_DAYS_RE = re.compile(r"(?:最近|近|过去)\s*(\d+)\s*(?:天|日|d)", re.IGNORECASE)


class GuardrailError(ValueError):
    """Raised when a query violates read-only or bounded-execution invariants."""


def parse_time_window(
    text: str = "",
    *,
    default_hours: int = 24,
    max_days: int = 30,
    now: datetime | None = None,
) -> dict[str, str]:
    """Parse Chinese/ISO complaint time in Asia/Shanghai; emit UTC Z (ES) and local (MySQL)."""
    cur_local = (now or datetime.now(timezone.utc)).astimezone(SHANGHAI_TZ)
    raw = (text or "").strip()
    start_local: datetime
    end_local: datetime
    source = "default"

    for m_full in _FULL_DATETIME_RE.finditer(raw):
        y, mo, d = int(m_full.group(1)), int(m_full.group(2)), int(m_full.group(3))
        try:
            if m_full.group(4) is not None:
                hh, mm, ss = int(m_full.group(4)), int(m_full.group(5)), int(m_full.group(6) or 0)
                anchor = datetime(y, mo, d, hh, mm, ss, tzinfo=SHANGHAI_TZ)
                start_local = anchor - timedelta(minutes=30)
                end_local = anchor + timedelta(minutes=30)
                source = "explicit_datetime"
            else:
                start_local = datetime(y, mo, d, 0, 0, 0, tzinfo=SHANGHAI_TZ)
                end_local = datetime(y, mo, d, 23, 59, 59, tzinfo=SHANGHAI_TZ)
                source = "explicit_date"
            break
        except ValueError:
            continue
    else:
        if m_min := _REL_MINS_RE.search(raw):
            mins = min(int(m_min.group(1)), max_days * 1440)
            start_local, end_local, source = cur_local - timedelta(minutes=max(1, mins)), cur_local, "relative_minutes"
        elif m_hr := _REL_HOURS_RE.search(raw):
            hrs = min(int(m_hr.group(1)), max_days * 24)
            start_local, end_local, source = cur_local - timedelta(hours=max(1, hrs)), cur_local, "relative_hours"
        elif m_day := _REL_DAYS_RE.search(raw):
            days = min(int(m_day.group(1)), max_days)
            start_local, end_local, source = cur_local - timedelta(days=max(1, days)), cur_local, "relative_days"
        elif "昨天" in raw:
            day = (cur_local - timedelta(days=1)).date()
            start_local = datetime(day.year, day.month, day.day, 0, 0, 0, tzinfo=SHANGHAI_TZ)
            end_local = datetime(day.year, day.month, day.day, 23, 59, 59, tzinfo=SHANGHAI_TZ)
            source = "yesterday"
        elif "前天" in raw:
            day = (cur_local - timedelta(days=2)).date()
            start_local = datetime(day.year, day.month, day.day, 0, 0, 0, tzinfo=SHANGHAI_TZ)
            end_local = datetime(day.year, day.month, day.day, 23, 59, 59, tzinfo=SHANGHAI_TZ)
            source = "day_before_yesterday"
        elif "今天" in raw:
            day = cur_local.date()
            start_local = datetime(day.year, day.month, day.day, 0, 0, 0, tzinfo=SHANGHAI_TZ)
            end_local = cur_local
            source = "today"
        else:
            start_local = cur_local - timedelta(hours=min(default_hours, max_days * 24))
            end_local = cur_local

    if (end_local - start_local) > timedelta(days=max_days):
        start_local = end_local - timedelta(days=max_days)
    return {
        "start_utc": start_local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "end_utc": end_local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "start_local": start_local.strftime("%Y-%m-%d %H:%M:%S"),
        "end_local": end_local.strftime("%Y-%m-%d %H:%M:%S"),
        "source": source,
    }


_MATCH_DQ_LIT_RE = re.compile(
    r'MATCH\s*\(\s*"([^"]*)"\s*,\s*"([^"]*)"(\s*,[^)]*)?\)',
    re.IGNORECASE,
)


def _format_es_http_error(ds_id: str, action: str, resp: httpx.Response) -> str:
    body = resp.text or ""
    reason = ""
    es_type = ""
    try:
        err = (json.loads(body) or {}).get("error")
        if isinstance(err, dict):
            reason = str(err.get("reason") or "")
            es_type = str(err.get("type") or "")
            root = err.get("root_cause")
            if isinstance(root, list) and root and isinstance(root[0], dict):
                reason = str(root[0].get("reason") or reason)
                es_type = str(root[0].get("type") or es_type)
        elif isinstance(err, str):
            reason = err
    except (ValueError, TypeError):
        pass
    detail = f"{es_type}: {reason}" if (es_type and reason) else (reason or body[:400] or resp.reason_phrase)
    return f"[{ds_id}] ES {action} 返回 HTTP {resp.status_code}: {detail}"


_SQL_COMMENT_RE = re.compile(r"/\*.*?\*/|--[^\r\n]*|#[^\r\n]*", re.DOTALL)


def validate_readonly_sql(sql: str, *, max_rows: int = 200) -> str:
    cleaned = (sql or "").strip().rstrip(";").strip()
    if not cleaned:
        raise GuardrailError("SQL 查询语句不能为空")
    cleaned = _MATCH_DQ_LIT_RE.sub(
        lambda m: f"MATCH(\"{m.group(1)}\", '{m.group(2).replace(chr(39), chr(39)*2)}'{m.group(3) or ''})",
        cleaned,
    )
    unquoted = _SQL_COMMENT_RE.sub(" ", strip_sql_string_literals(cleaned)).strip()
    if ";" in unquoted:
        raise GuardrailError("禁止执行多语句 SQL")
    if not re.match(r"^(select|with|show|describe|desc)\b", unquoted, re.IGNORECASE):
        raise GuardrailError("仅允许只读 SELECT / DESCRIBE / SHOW 查询")
    if _FORBIDDEN_SQL_RE.search(unquoted):
        raise GuardrailError("检测到禁止的写操作或特权 SQL 关键字")
    if re.match(r"^(select|with)\b", unquoted, re.IGNORECASE) and not re.search(r"\blimit\s+\d+\b", unquoted, re.IGNORECASE):
        cleaned = f"{cleaned}\nLIMIT {max_rows}"
    return cleaned


class CircuitBreaker:
    def __init__(self, fail_threshold: int = 3, open_seconds: float = 30.0) -> None:
        self._fails: dict[str, int] = {}
        self._open_until: dict[str, float] = {}
        self.fail_threshold = fail_threshold
        self.open_seconds = open_seconds

    def check(self, key: str) -> None:
        until = self._open_until.get(key, 0.0)
        if until > time.time():
            raise GuardrailError(f"数据源 {key} 连续失败已触发熔断，请稍后重试")

    def ok(self, key: str) -> None:
        self._fails.pop(key, None)
        self._open_until.pop(key, None)

    def fail(self, key: str) -> None:
        cnt = self._fails.get(key, 0) + 1
        self._fails[key] = cnt
        if cnt >= self.fail_threshold:
            self._open_until[key] = time.time() + self.open_seconds


_BREAKER = CircuitBreaker()


def _es_auth(username: str, secret: str) -> httpx.BasicAuth | None:
    return httpx.BasicAuth(username, secret) if username else None


class ReadOnlyESClient:
    """Strictly read-only Elasticsearch client (_sql, _search, _mapping, _cat/indices)."""

    def __init__(
        self,
        ds_id: str,
        endpoint: str,
        *,
        username: str = "",
        secret: str = "",
        verify_tls: bool = True,
        timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.ds_id = ds_id
        self.endpoint = endpoint.rstrip("/")
        self.auth = _es_auth(username, secret)
        self.verify_tls = verify_tls
        self.timeout = timeout
        self.transport = transport

    def _client(self, *, timeout: float | None = None) -> httpx.AsyncClient:
        kw: dict[str, Any] = {"verify": self.verify_tls, "timeout": timeout or self.timeout, "auth": self.auth}
        if self.transport is not None:
            kw["transport"] = self.transport
        return httpx.AsyncClient(**kw)

    @staticmethod
    def _sanitize_index_pattern(index_pattern: str) -> str:
        safe_idx = re.sub(r"[^A-Za-z0-9_.*,-]", "", index_pattern or "")
        if not safe_idx or ".." in safe_idx or safe_idx.startswith((".", "-")):
            raise GuardrailError("索引名无效")
        return safe_idx

    async def ping(self) -> dict[str, Any]:
        started = time.perf_counter()
        async with self._client(timeout=8.0) as client:
            resp = await client.get(f"{self.endpoint}/")
            resp.raise_for_status()
            info = resp.json()
        return {
            "ok": True,
            "cluster_name": info.get("cluster_name", ""),
            "version": (info.get("version") or {}).get("number", ""),
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
        }

    async def get_mapping(self, index_pattern: str) -> dict[str, Any]:
        _BREAKER.check(self.ds_id)
        safe_idx = self._sanitize_index_pattern(index_pattern)
        try:
            async with self._client() as client:
                m_resp = await client.get(f"{self.endpoint}/{safe_idx}/_mapping")
                m_resp.raise_for_status()
                s_resp = await client.post(f"{self.endpoint}/{safe_idx}/_search", json={"size": 3, "sort": [{"@timestamp": {"order": "desc", "unmapped_type": "date"}}]})
                samples = [h.get("_source", {}) for h in (s_resp.json().get("hits", {}).get("hits", []))] if s_resp.is_success else []
            _BREAKER.ok(self.ds_id)
            raw_map = m_resp.json()
            first_idx = next(iter(raw_map.values()), {}) if isinstance(raw_map, dict) else {}
            props = (first_idx.get("mappings") or {}).get("properties") or {}
            fields = {k: (v.get("type") or "object") for k, v in list(props.items())[:120] if isinstance(v, dict)}
            return {"index": safe_idx, "fields": fields, "sample_docs": samples}
        except Exception:
            _BREAKER.fail(self.ds_id)
            raise

    async def run_sql(self, sql: str, *, max_rows: int = 100, params: list[Any] | None = None) -> list[dict[str, Any]]:
        _BREAKER.check(self.ds_id)
        norm_sql, norm_params = normalize_es_sql_literals(sql, params)
        safe_sql = validate_readonly_sql(norm_sql, max_rows=max_rows)
        payload: dict[str, Any] = {
            "query": safe_sql,
            "fetch_size": min(max_rows, 200),
            "field_multi_value_leniency": True,
        }
        if norm_params:
            payload["params"] = norm_params
        es_logger.debug("[es:%s] -> POST /_sql?format=json payload=%s", self.ds_id, redact_text(json.dumps(payload, ensure_ascii=False)))
        started = time.perf_counter()
        try:
            async with self._client() as client:
                resp = await client.post(f"{self.endpoint}/_sql", params={"format": "json"}, json=payload)
                elapsed = round((time.perf_counter() - started) * 1000, 1)
                if resp.status_code >= 400:
                    if resp.status_code >= 500:
                        _BREAKER.fail(self.ds_id)
                    else:
                        _BREAKER.ok(self.ds_id)
                    msg = _format_es_http_error(self.ds_id, "SQL", resp)
                    es_logger.error(
                        "[es:%s] <- POST /_sql HTTP %s elapsed=%.1fms sql=%s params=%s resp=%s",
                        self.ds_id, resp.status_code, elapsed, redact_text(safe_sql), redact_sensitive(norm_params), redact_text((resp.text or "")[:2000]),
                    )
                    raise RuntimeError(msg)
                data = resp.json()
                cursor = data.get("cursor")
                if isinstance(cursor, str) and cursor:
                    try:
                        await client.post(f"{self.endpoint}/_sql/close", json={"cursor": cursor})
                        es_logger.debug("[es:%s] closed SQL cursor", self.ds_id)
                    except Exception as close_exc:  # noqa: BLE001
                        es_logger.debug("[es:%s] ignore /_sql/close error: %s", self.ds_id, close_exc)
        except RuntimeError:
            raise
        except Exception as exc:
            _BREAKER.fail(self.ds_id)
            es_logger.error("[es:%s] <- POST /_sql network error elapsed=%.1fms err=%s: %s", self.ds_id, (time.perf_counter() - started) * 1000, type(exc).__name__, exc)
            raise
        _BREAKER.ok(self.ds_id)
        cols = [c.get("name", f"col_{i}") for i, c in enumerate(data.get("columns") or [])]
        rows = [dict(zip(cols, row)) for row in (data.get("rows") or [])[:max_rows]]
        es_logger.debug("[es:%s] <- POST /_sql HTTP %s elapsed=%.1fms cols=%d rows=%d", self.ds_id, resp.status_code, elapsed, len(cols), len(rows))
        return rows

    async def run_dsl(self, index_pattern: str, body: dict[str, Any], *, max_rows: int = 100) -> list[dict[str, Any]]:
        _BREAKER.check(self.ds_id)
        safe_idx = self._sanitize_index_pattern(index_pattern)
        safe_body = dict(body)
        safe_body["size"] = min(int(safe_body.get("size", 50)), max_rows)
        es_logger.debug("[es:%s] -> POST /%s/_search body=%s", self.ds_id, safe_idx, redact_text(json.dumps(safe_body, ensure_ascii=False)[:2000]))
        started = time.perf_counter()
        try:
            async with self._client() as client:
                resp = await client.post(f"{self.endpoint}/{safe_idx}/_search", json=safe_body)
        except Exception as exc:
            _BREAKER.fail(self.ds_id)
            es_logger.error("[es:%s] <- POST /%s/_search network error elapsed=%.1fms err=%s: %s", self.ds_id, safe_idx, (time.perf_counter() - started) * 1000, type(exc).__name__, exc)
            raise
        elapsed = round((time.perf_counter() - started) * 1000, 1)
        if resp.status_code >= 400:
            if resp.status_code >= 500:
                _BREAKER.fail(self.ds_id)
            else:
                _BREAKER.ok(self.ds_id)
            msg = _format_es_http_error(self.ds_id, f"DSL({safe_idx})", resp)
            es_logger.error("[es:%s] <- POST /%s/_search HTTP %s elapsed=%.1fms resp=%s", self.ds_id, safe_idx, resp.status_code, elapsed, (resp.text or "")[:2000])
            raise RuntimeError(msg)
        hits = (resp.json().get("hits") or {}).get("hits") or []
        _BREAKER.ok(self.ds_id)
        es_logger.debug("[es:%s] <- POST /%s/_search HTTP %s elapsed=%.1fms hits=%d", self.ds_id, safe_idx, resp.status_code, elapsed, len(hits))
        return [{"_id": h.get("_id"), "_index": h.get("_index"), **(h.get("_source") or {})} for h in hits[:max_rows]]


async def run_mysql_readonly(
    endpoint: str,
    *,
    username: str,
    secret: str,
    sql: str,
    database: str = "",
    max_rows: int = 100,
    params: list[Any] | None = None,
) -> list[dict[str, Any]]:
    """Run strictly read-only MySQL SELECT with bounded rows."""
    safe_sql = validate_readonly_sql(sql, max_rows=max_rows)
    parsed = urlparse(endpoint if "://" in endpoint else f"mysql://{endpoint}")
    host = parsed.hostname or endpoint.split(":")[0]
    port = parsed.port or 3306
    db_name = database or parsed.path.lstrip("/")
    mysql_logger.debug("[mysql:%s:%s/%s] -> query sql=%s params=%s", host, port, db_name, redact_text(safe_sql), redact_sensitive(params or []))
    started = time.perf_counter()

    def _exec() -> list[dict[str, Any]]:
        import pymysql
        conn = pymysql.connect(host=host, port=port, user=username, password=secret, database=db_name or None, connect_timeout=5, read_timeout=15, cursorclass=pymysql.cursors.DictCursor)
        try:
            with conn.cursor() as cur:
                cur.execute("SET SESSION TRANSACTION READ ONLY")
                cur.execute("SET SESSION sql_mode = CONCAT(@@sql_mode, ',NO_BACKSLASH_ESCAPES')")
                cur.execute(safe_sql, tuple(params) if params else None)
                return list(cur.fetchmany(max_rows))
        finally:
            conn.close()

    rows = await asyncio.to_thread(_exec)
    mysql_logger.debug("[mysql:%s:%s/%s] <- rows=%d elapsed=%.1fms", host, port, db_name, len(rows), (time.perf_counter() - started) * 1000)
    return rows
