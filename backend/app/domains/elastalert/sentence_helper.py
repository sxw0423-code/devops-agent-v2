"""Business-centric rule summarizer & hybrid (LLM-first + deterministic) log/intent rule synthesizer."""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any

import yaml

try:
    _YAML_LOADER: type[yaml.SafeLoader] = yaml.CSafeLoader  # type: ignore[attr-defined]
except AttributeError:
    _YAML_LOADER = yaml.SafeLoader

_PROTECTED_KEYS = {"es_host", "es_port", "es_username", "es_password", "use_ssl", "verify_certs", "import"}
_SUMMARY_CACHE_MAX = 4096
# Maps blake2b(16B) of redacted_yaml -> (subject, notify_tuple, trigger, filter_preview, health_flags_tuple, es_host, is_ump, is_im_notify, ump_app)
_SUMMARY_CACHE: dict[bytes, tuple[str, tuple[str, ...], str, str, tuple[str, ...], str, bool, bool, str]] = {}


def _safe_load_yaml(raw: str) -> dict[str, Any]:
    if not raw:
        return {}
    doc = yaml.load(raw, Loader=_YAML_LOADER)
    return doc if isinstance(doc, dict) else {}


def _format_duration_cn(dur: Any) -> str:
    if not isinstance(dur, dict):
        return ""
    parts = []
    for k, unit in (("days", "天"), ("hours", "小时"), ("minutes", "分钟"), ("seconds", "秒")):
        if dur.get(k):
            parts.append(f"{dur[k]}{unit}")
    return "".join(parts)


def _duration_seconds(dur: Any) -> int:
    if not isinstance(dur, dict):
        return 0
    return int(dur.get("days", 0)) * 86400 + int(dur.get("hours", 0)) * 3600 + int(dur.get("minutes", 0)) * 60 + int(dur.get("seconds", 0))


def _fmt_query_key(qk: Any) -> str:
    if isinstance(qk, list):
        return ", ".join(str(x) for x in qk if x)
    return str(qk or "").strip()


def extract_filter_preview(flt: Any) -> str:
    """Pull a readable Lucene/term/bool summary from an ElastAlert filter list/dict."""
    if not flt:
        return "全部文档"
    items = flt if isinstance(flt, list) else [flt]
    parts: list[str] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        q = item.get("query") if isinstance(item.get("query"), dict) else item
        qs = q.get("query_string") if isinstance(q, dict) else None
        if isinstance(qs, dict) and qs.get("query"):
            parts.append(str(qs["query"]).strip())
            continue
        for k_single in ("term", "match_phrase", "match", "wildcard"):
            if isinstance(item.get(k_single), dict):
                for fk, fv in item[k_single].items():
                    parts.append(f"{fk}:{fv}")
                break
        else:
            if isinstance(item.get("terms"), dict):
                for fk, fv in item["terms"].items():
                    vals = ", ".join(map(str, fv[:4])) + (f"…共{len(fv)}项" if len(fv) > 4 else "") if isinstance(fv, list) else str(fv)
                    parts.append(f"{fk}:({vals})")
            elif isinstance(item.get("range"), dict):
                for fk, fv in item["range"].items():
                    parts.append(f"{fk}范围({fv})")
            elif isinstance(item.get("exists"), dict) and item["exists"].get("field"):
                parts.append(f"存在 {item['exists']['field']}")
            elif isinstance(item.get("bool"), dict):
                b = item["bool"]
                sub = []
                if b.get("must"):
                    sub.append(extract_filter_preview(b["must"]))
                if b.get("filter"):
                    sub.append(extract_filter_preview(b["filter"]))
                if b.get("must_not"):
                    sub.append(f"NOT ({extract_filter_preview(b['must_not'])})")
                parts.append(" AND ".join(x for x in sub if x and x != "全部文档") or "bool 复合过滤")
    return " AND ".join(parts) if parts else "全部文档"


def summarize_rule_doc(redacted_yaml: str, *, include_parsed_doc: bool = True) -> dict[str, Any]:
    digest = hashlib.blake2b(redacted_yaml.encode("utf-8"), digest_size=16).digest() if redacted_yaml else b""
    cached = _SUMMARY_CACHE.get(digest) if digest else None
    if cached is not None and not include_parsed_doc:
        subject, notify_t, trigger, fp, flags_t, raw_host, is_ump, is_im_notify, ump_app = cached
        return {
            "alert_subject": subject,
            "notify": list(notify_t),
            "trigger_summary": trigger,
            "filter_preview": fp,
            "health_flags": list(flags_t),
            "es_host": raw_host,
            "is_ump": is_ump,
            "is_im_notify": is_im_notify,
            "ump_app": ump_app,
            "parsed_doc": {},
        }

    doc = _safe_load_yaml(redacted_yaml)
    safe_doc = {k: v for k, v in doc.items() if k not in _PROTECTED_KEYS} if include_parsed_doc else {}
    if cached is not None:
        subject, notify_t, trigger, fp, flags_t, raw_host, is_ump, is_im_notify, ump_app = cached
        return {
            "alert_subject": subject,
            "notify": list(notify_t),
            "trigger_summary": trigger,
            "filter_preview": fp,
            "health_flags": list(flags_t),
            "es_host": raw_host,
            "is_ump": is_ump,
            "is_im_notify": is_im_notify,
            "ump_app": ump_app,
            "parsed_doc": safe_doc,
        }

    raw_host = str(doc.get("es_host") or "").strip()
    rtype = str(doc.get("type") or "")
    am_labels = doc.get("alertmanager_labels") if isinstance(doc.get("alertmanager_labels"), dict) else {}
    raw_notify = str(am_labels.get("notify") or "").strip()
    notify_list = [x.strip() for x in re.split(r"[,，;\s]+", raw_notify) if x.strip()]
    is_ump = str(am_labels.get("is_ump") or "").strip().upper() == "Y"
    is_im_notify = str(am_labels.get("is_im_notify") or "").strip().upper() == "Y"
    ump_app = str(am_labels.get("app") or "").strip()
    subject = str(doc.get("alert_subject") or doc.get("alertmanager_alertname") or doc.get("name") or "")

    tf_cn = _format_duration_cn(doc.get("timeframe") or doc.get("buffer_time") or doc.get("bucket_interval"))
    qk_str = _fmt_query_key(doc.get("query_key"))
    if rtype == "frequency":
        trigger = f"{tf_cn or '窗'}内 ≥ {doc.get('num_events', 1)} 次"
    elif rtype == "metric_aggregation":
        agg = f"{doc.get('metric_agg_type', 'avg')}({doc.get('metric_agg_key', 'metric')})"
        if "max_threshold" in doc:
            th = f"> {doc['max_threshold']}"
        elif "min_threshold" in doc:
            th = f"< {doc['min_threshold']}"
        else:
            th = ""
        trigger = f"{tf_cn} {agg} {th}".strip()
    elif rtype == "percentage_match":
        # ElastAlert: min_percentage alerts when match ratio < min_percentage; max_percentage alerts when > max_percentage
        if "min_percentage" in doc and "max_percentage" in doc:
            pct = f"< {doc['min_percentage']}% 或 > {doc['max_percentage']}%"
        elif "min_percentage" in doc:
            pct = f"< {doc['min_percentage']}%"
        else:
            pct = f"> {doc.get('max_percentage', '')}%"
        mbf = extract_filter_preview(doc.get("match_bucket_filter"))
        mbf_hint = f" [{mbf}]" if mbf and mbf != "全部文档" else ""
        trigger = f"{tf_cn}{mbf_hint} 占比 {pct}".strip()
    elif rtype in {"spike", "spike_aggregation"}:
        st = str(doc.get("spike_type") or "up").lower()
        verb = "骤降" if st == "down" else ("突变" if st == "both" else "突增")
        agg = f"{doc.get('metric_agg_type', 'avg')}({doc.get('metric_agg_key')}) " if doc.get("metric_agg_key") else ""
        trigger = f"{tf_cn} {agg}{verb} {doc.get('spike_height', '')} 倍".strip()
    elif rtype == "change":
        ck = doc.get("compare_key") or "字段"
        ck_s = ", ".join(ck) if isinstance(ck, list) else str(ck)
        trigger = f"{tf_cn} {ck_s} 值变更".strip()
    elif rtype == "flatline":
        trigger = f"{tf_cn} 低于 {doc.get('threshold', 1)} 次(断流)".strip()
    else:
        trigger = f"{rtype or 'custom'} {tf_cn}".strip()

    health_flags: list[str] = []
    if rtype == "frequency" and int(doc.get("num_events") or 0) == 1 and 0 < _duration_seconds(doc.get("timeframe")) <= 60 and not doc.get("realert"):
        health_flags.append("high_sensitivity")
    if not notify_list:
        health_flags.append("missing_notify")

    fp = extract_filter_preview(doc.get("filter"))
    if fp == "全部文档" and qk_str:
        fp = f"全量 · 按 {qk_str} 分组"

    if digest:
        if len(_SUMMARY_CACHE) >= _SUMMARY_CACHE_MAX:
            _SUMMARY_CACHE.clear()
        _SUMMARY_CACHE[digest] = (subject, tuple(notify_list), trigger, fp, tuple(health_flags), raw_host, is_ump, is_im_notify, ump_app)

    return {
        "alert_subject": subject,
        "notify": notify_list,
        "trigger_summary": trigger,
        "filter_preview": fp,
        "health_flags": health_flags,
        "es_host": raw_host,
        "is_ump": is_ump,
        "is_im_notify": is_im_notify,
        "ump_app": ump_app,
        "parsed_doc": safe_doc,
    }


_EXC_RE = re.compile(r"\b([A-Za-z][A-Za-z0-9_]*(?:Exception|Error|Timeout|Failure|Refused|Reset|Unavailable|Denied))\b")
_KV_ERR_RE = re.compile(r"\b((?:respCd|resp_cd|errCode|err_code|errorCode|error_code|retCode|code|status)\s*[=:]\s*[\"']?[A-Za-z0-9_-]{2,20}[\"']?)", re.IGNORECASE)
_CN_FAULT_RE = re.compile(r"([\u4e00-\u9fa5A-Za-z0-9]{2,18}(?:异常|失败|超时|错误|拒绝|中断|不足|耗尽|限流|熔断|报错|宕机|断开|丢失|积压|阻塞|溢出|不一致))")
_LOG_PREFIX_RE = re.compile(r"^\s*\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*(?:ERROR|WARN|INFO|DEBUG|TRACE)?\s*(?:\[[^\]]*\]\s*)*(?:[a-zA-Z0-9_.$]{2,80}\s*[-:]\s*)?")
_NOISE_WORDS = {"INFO", "DEBUG", "WARN", "TRACE", "ERROR", "http", "https", "true", "false", "null", "localhost", "message", "level", "timestamp", "监控", "索引", "告警", "报警", "通知", "日志", "系统", "服务"}
_SLUG_MAP = {
    "支付": "pay", "订单": "order", "超时": "timeout", "失败": "fail", "异常": "exc", "错误": "err",
    "连接池": "pool", "耗尽": "exhausted", "成功率": "succper", "耗时": "cost", "限流": "limit",
    "熔断": "breaker", "渠道": "channel", "核验": "check", "查询": "query", "下单": "create",
    "退货": "refund", "销账": "settle", "内存": "mem", "断流": "flatline", "变更": "change",
    "报错": "error", "告警": "alert", "接口": "api", "网关": "gw", "数据库": "db", "调用": "call",
}


def _clean_log_body(text: str) -> str:
    s = (text or "").strip()
    if s.startswith("{") and s.endswith("}"):
        try:
            obj = json.loads(s)
            if isinstance(obj, dict):
                bits = [str(obj[k]) for k in ("message", "msg", "error", "errMsg", "exception") if obj.get(k)]
                for k in ("respCd", "resp_cd", "code", "errCode", "status"):
                    if obj.get(k) not in (None, "", "0000", "200", 200, "0"):
                        bits.append(f"{k}={obj[k]}")
                if bits:
                    return " ".join(bits)
        except json.JSONDecodeError:
            pass
    return _LOG_PREFIX_RE.sub("", s, count=1).strip() or s


def _extract_log_candidates(text: str) -> list[str]:
    body = _clean_log_body(text)
    found: list[str] = []
    for m in _KV_ERR_RE.finditer(body):
        tok = m.group(1).strip().replace(" ", "")
        val = re.split(r"[=:]", tok, maxsplit=1)[-1].strip("\"'").upper()
        if val not in {"0", "0000", "0000000000", "200", "OK", "SUCCESS", "TRUE"} and tok not in found:
            found.append(tok)
    for m in _EXC_RE.finditer(body):
        tok = m.group(1).strip()
        if tok and tok not in found and tok not in _NOISE_WORDS:
            found.append(tok)
    for m in _CN_FAULT_RE.finditer(body):
        tok = re.sub(r"^(?:出现|发生|存在|产生|导致|触发|引起|遇到)+", "", m.group(1).strip())
        if len(tok) >= 2 and tok not in found and tok not in _NOISE_WORDS:
            found.append(tok)
    if not found:
        for seg in re.split(r"[\s,;|]+", body):
            tok = seg.strip("\"'[](){}")
            if len(tok) >= 3 and tok not in _NOISE_WORDS and not tok.isdigit() and not re.match(r"^(?:orderId|traceId|reqId|spanId|id)=", tok, re.I):
                found.append(tok)
                if len(found) >= 2:
                    break
    return found


def _make_slug(index_hint: str, *texts: str) -> str:
    parts: list[str] = []
    if index_hint:
        idx_clean = re.sub(r"[^a-z0-9]+", "-", index_hint.lower()).strip("-")
        if idx_clean:
            parts.append(idx_clean[:18])
    joined = " ".join(t for t in texts if t)
    for cn, en in _SLUG_MAP.items():
        if cn in joined and en not in parts:
            parts.append(en)
            if len(parts) >= 4:
                break
    for tok in re.findall(r"[A-Za-z][A-Za-z0-9_-]{2,16}", joined):
        low = tok.lower()
        if low not in parts and low not in {"message", "and", "not", "error", "respcd"}:
            parts.append(low)
            if len(parts) >= 4:
                break
    return "-".join(parts)[:40] or "custom-alert"


def _quote_term(tok: str) -> str:
    safe = tok.replace("\\", "\\\\").replace('"', '\\"')
    return f'message: "{safe}"'


def _parse_intent_slots(
    intent_text: str,
    known_indexes: list[str] | None = None,
    es_clusters: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    s = (intent_text or "").strip()
    out: dict[str, Any] = {
        "rule_type": "frequency",
        "suggested_cluster_id": "",
        "suggested_cluster_name": "",
        "suggested_index": "",
        "suggested_notify": "",
        "explicit_subject": "",
        "explicit_keywords": [],
        "explicit_team": "",
        "explicit_system": "",
        "explicit_module": "",
        "timeframe_unit": "minutes",
        "timeframe_value": 5,
        "timeframe_minutes": 5,
        "threshold": 3,
        "threshold_key": "num_events",
        "metric_agg_type": "avg",
        "metric_agg_key": "",
        "compare_key": "",
        "spike_type": "up",
        "suggested_is_ump": False,
        "suggested_is_im_notify": False,
        "suggested_ump_app": "",
        "clean_fault": "",
    }
    if not s:
        return out

    rem = s
    # -4. UMP & 企业 IM flags (and optional app code like "接入UMP(app=order_api)" / "开启UMP推送 app:pay_gw")
    m_ump_app = re.search(r"\b(?:ump[_-]?app|app)\s*[=：:]\s*([a-zA-Z0-9_-]{2,40})", rem, re.I)
    if m_ump_app:
        out["suggested_is_ump"] = True
        out["suggested_is_im_notify"] = True
        out["suggested_ump_app"] = m_ump_app.group(1).strip()
        rem = rem[:m_ump_app.start()] + " " + rem[m_ump_app.end():]
    m_ump = re.search(r"(?:支持|接入|开启|启用|推送到?|同步)?\s*UMP(?:\s*[（(]([a-zA-Z0-9_-]{2,40})[)）])?", rem, re.I)
    if m_ump:
        out["suggested_is_ump"] = True
        out["suggested_is_im_notify"] = True
        if m_ump.group(1) and not out["suggested_ump_app"]:
            out["suggested_ump_app"] = m_ump.group(1).strip()
        rem = rem[:m_ump.start()] + " " + rem[m_ump.end():]
    if re.search(r"\bim_notify\b", rem, re.I):
        out["suggested_is_im_notify"] = True
        rem = re.sub(r"(?:支持|接入|开启|启用|推送到?|同步)?\s*\bim_notify\b", " ", rem, flags=re.I)

    # -3. Explicit ownership triple: 归属（团队/L2系统/索引名） or 所属团队/系统（...）
    m_own = re.search(r"(?:所属团队\s*/\s*系统|所属归属|所属团队|归属)\s*[：:为]?\s*[（(]([^)）]+)[)）]", rem)
    if not m_own:
        m_own = re.search(r"(?:所属归属|归属)\s*[：:为]\s*([^\s，,。；;]+/[^\s，,。；;]+(?:/[^\s，,。；;]+)?)", rem)
    if m_own:
        parts = [p.strip() for p in re.split(r"\s*/\s*", m_own.group(1).strip()) if p.strip()]
        if len(parts) >= 1:
            out["explicit_team"] = parts[0]
        if len(parts) >= 2:
            out["explicit_system"] = parts[1]
        if len(parts) >= 3:
            out["explicit_module"] = parts[2]
        rem = rem[:m_own.start()] + " " + rem[m_own.end():]

    # -2. Explicit quoted alert subject: 发送告警“中央平台请求超时” / 告警标题「...」
    m_subj = re.search(r"(?:发送告警|告警标题|告警名称|标题)\s*[：:为]?\s*[“\"「『]([^”\"」』]+)[”\"」』]", rem)
    if m_subj:
        out["explicit_subject"] = m_subj.group(1).strip()
        rem = rem[:m_subj.start()] + " " + rem[m_subj.end():]

    # -1. Explicit quoted keyword/filter: 关键字“send request failed” / 匹配“...”
    m_kw = re.search(r"(?:关键字|关键词|匹配条件|过滤条件|匹配|包含|过滤)\s*[：:为]?\s*(?:message\s*[:：]\s*)?[“\"「『]([^”\"」』]+)[”\"」』]", rem, re.I)
    if m_kw:
        kw_val = m_kw.group(1).strip()
        if kw_val:
            out["explicit_keywords"] = [kw_val]
        rem = rem[:m_kw.start()] + " " + rem[m_kw.end():]

    # 0. ES Cluster extraction (match configured datasource name or id BEFORE index/fault parsing)
    if es_clusters:
        ordered = sorted(es_clusters, key=lambda c: len(str(c.get("name") or "")), reverse=True)
        for c in ordered:
            cid, cname = str(c.get("id") or "").strip(), str(c.get("name") or "").strip()
            candidates: list[tuple[str, bool]] = []
            if cname:
                candidates.append((cname, False))
                short_cn = re.sub(r"(?:\s*ES\s*集群|\s*集群|\s*ES)$", "", cname, flags=re.I).strip()
                if len(short_cn) >= 2 and short_cn != cname:
                    candidates.append((short_cn, False))
            if cid and len(cid) >= 2:
                candidates.append((cid, True))
            matched = False
            for tok, need_bound in candidates:
                core = rf"(?<![A-Za-z0-9_-]){re.escape(tok)}(?![A-Za-z0-9_-])" if need_bound else re.escape(tok)
                pat = rf"(?:在|走|用|从|通过|查询|检索|查)?\s*{core}\s*(?:ES\s*集群|集群|ES)?(?:的|中|里|上)?"
                m = re.search(pat, rem, re.I)
                if m:
                    out["suggested_cluster_id"] = cid
                    out["suggested_cluster_name"] = cname or cid
                    rem = rem[:m.start()] + " " + rem[m.end():]
                    matched = True
                    break
            if matched:
                break

    # 1. Index extraction (prefer "<idx> 索引" or explicit "索引为/是/: <idx>")
    for pat in (
        r"(?:监控|当|在|针对)\s*([a-zA-Z][a-zA-Z0-9_.*-]{1,40})\s*索引(?:中|里|内)?",
        r"([a-zA-Z][a-zA-Z0-9_.*-]{1,40})\s*索引(?:中|里|内)?",
        r"索引\s*[为是:：]\s*([a-zA-Z][a-zA-Z0-9_.*-]{1,40})",
    ):
        m = re.search(pat, rem)
        if m:
            out["suggested_index"] = m.group(1).strip()
            rem = rem[:m.start()] + " " + rem[m.end():]
            break
    if not out["suggested_index"] and known_indexes:
        for idx in sorted(known_indexes, key=len, reverse=True):
            bare = idx.rstrip("*")
            if len(bare) >= 3 and re.search(rf"(?<![A-Za-z0-9_-]){re.escape(bare)}(?![A-Za-z0-9_-])", rem, re.I):
                out["suggested_index"] = idx
                rem = re.sub(rf"(?<![A-Za-z0-9_-]){re.escape(bare)}\*?(?![A-Za-z0-9_-])", " ", rem, count=1, flags=re.I)
                break

    # 2. Notify extraction
    m_notify = re.search(r"(?:通知|告警给|发给|发送给|抄送|@)\s*([a-zA-Z][a-zA-Z0-9_.-]*(?:\s*[,，、\s]\s*[a-zA-Z][a-zA-Z0-9_.-]*)*)", rem)
    if m_notify:
        people = [p.strip() for p in re.split(r"[,，、\s]+", m_notify.group(1)) if p.strip()]
        out["suggested_notify"] = ",".join(people)
        rem = rem[:m_notify.start()] + " " + rem[m_notify.end():]

    # 3. Timeframe extraction
    m_tf = re.search(r"(?:在|近|最近|每)?\s*(\d+)\s*(秒钟?|分钟|分|小时|天)(?:内|之内|里)?", rem)
    if m_tf:
        v = max(1, int(m_tf.group(1)))
        u_raw = m_tf.group(2)
        if u_raw.startswith("秒"):
            out["timeframe_unit"], out["timeframe_value"], out["timeframe_minutes"] = "seconds", v, max(1, (v + 59) // 60)
        elif u_raw == "小时":
            out["timeframe_unit"], out["timeframe_value"], out["timeframe_minutes"] = "hours", v, v * 60
        elif u_raw == "天":
            out["timeframe_unit"], out["timeframe_value"], out["timeframe_minutes"] = "days", v, v * 1440
        else:
            out["timeframe_unit"], out["timeframe_value"], out["timeframe_minutes"] = "minutes", v, v
        rem = rem[:m_tf.start()] + " " + rem[m_tf.end():]

    # 4. Rule type & threshold extraction
    m_pct = re.search(r"(?:成功率|占比|比例|百分比)?\s*(低于|小于|<|高于|大于|超过|>)\s*(\d+(?:\.\d+)?)\s*%", rem)
    m_pct2 = re.search(r"(?:成功率|占比|比例|百分比)\s*(低于|小于|<|高于|大于|超过|>)\s*(\d+(?:\.\d+)?)", rem)
    m_spike = re.search(r"(突增|暴涨|骤降|突变)\s*(\d+(?:\.\d+)?)\s*倍", rem)
    m_metric = re.search(r"(平均|最大|最小|总和|avg|max|min|sum)?\s*(耗时|延迟|响应时间|内存|堆内存|CPU|cost|latency|[a-zA-Z_][a-zA-Z0-9_.-]*)\s*(超过|高于|大于|>|低于|小于|<)\s*(\d+(?:\.\d+)?)", rem, re.I)
    if m_pct or m_pct2:
        m = m_pct or m_pct2
        op, val = m.group(1), float(m.group(2))
        out["rule_type"] = "percentage_match"
        out["threshold"] = int(val) if val.is_integer() else val
        out["threshold_key"] = "min_percentage" if op in {"低于", "小于", "<"} else "max_percentage"
        rem = rem[:m.start()] + " " + rem[m.end():]
    elif m_spike:
        op, val = m_spike.group(1), float(m_spike.group(2))
        out["rule_type"] = "spike_aggregation"
        out["threshold"] = int(val) if val.is_integer() else val
        out["threshold_key"] = "spike_height"
        out["spike_type"] = "down" if op == "骤降" else ("both" if op == "突变" else "up")
        out["metric_agg_key"] = "cost" if ("耗时" in s or "延迟" in s) else "value"
        rem = rem[:m_spike.start()] + " " + rem[m_spike.end():]
    elif re.search(r"(?:状态变[更化]|值变[更化]|字段变[更化]|发生变[更化])", rem):
        out["rule_type"] = "change"
        out["threshold"] = 1
        out["threshold_key"] = "compare_key"
        mk = re.search(r"([A-Za-z][A-Za-z0-9_.-]+)\s*(?:状态|值|字段)?(?:变[更化]|发生)", rem)
        if mk:
            out["compare_key"] = mk.group(1)
            rem = rem[:mk.start()] + " " + rem[mk.end():]
        else:
            out["compare_key"] = "Status.keyword"
        rem = re.sub(r"(?:状态变[更化]|值变[更化]|字段变[更化]|发生变[更化])", " ", rem)
    elif re.search(r"(?:断流|无日志|没有日志|停止上报)", rem):
        out["rule_type"] = "flatline"
        out["threshold"] = 1
        out["threshold_key"] = "threshold"
        rem = re.sub(r"(?:断流|无日志|没有日志|停止上报)", " ", rem)
    elif m_metric and (m_metric.group(1) or m_metric.group(2).lower() in {"耗时", "延迟", "响应时间", "内存", "堆内存", "cpu", "cost", "latency"}):
        agg_raw, key_raw, op, val = (m_metric.group(1) or "").lower(), m_metric.group(2), m_metric.group(3), float(m_metric.group(4))
        out["rule_type"] = "metric_aggregation"
        out["metric_agg_type"] = {"最大": "max", "max": "max", "最小": "min", "min": "min", "总和": "sum", "sum": "sum"}.get(agg_raw, "avg")
        out["metric_agg_key"] = {"耗时": "cost", "延迟": "latency", "响应时间": "cost", "内存": "jvm_heap_used_mb", "堆内存": "jvm_heap_used_mb"}.get(key_raw, key_raw)
        out["threshold"] = int(val) if val.is_integer() else val
        out["threshold_key"] = "max_threshold" if op in {"超过", "高于", "大于", ">"} else "min_threshold"
        rem = rem[:m_metric.start()] + " " + rem[m_metric.end():]
    else:
        m_cnt = re.search(r"(?:超过|达到|出现|累计|发生|>=|≥)?\s*(\d+)\s*(?:次|条|个)", rem)
        if m_cnt:
            out["threshold"] = max(1, int(m_cnt.group(1)))
            rem = rem[:m_cnt.start()] + " " + rem[m_cnt.end():]

    # 5. Clean remaining fault phrase (preserve characters inside words like 超时/耗时/实时)
    rem = re.sub(r"(?:当|在|中|里|监控|集群|索引|检索|查询|通过|的?日志|出现|发生|超过|达到|累计|触发|就告警|就报警|告警|报警|提醒|通知|成功率|占比|比例|百分比|就|则|需要|请|帮我)", " ", rem)
    rem = re.sub(r"(?<![超耗实定延历及按])时(?=[，,。；;：\s]|$)", " ", rem)
    rem = re.sub(r"[，,。；;：:！!？?、()（）\s]+", " ", rem).strip()
    out["clean_fault"] = rem[:40]
    return out


def _eval_sample_matches(pos_text: str, neg_text: str, chosen_pos: list[str], excluded: list[str]) -> tuple[bool, bool]:
    src = pos_text.lower()
    pos_matched = True if not chosen_pos else (all(t.lower() in src for t in chosen_pos) and not any(t.lower() in src for t in excluded))
    neg_excluded = True
    if neg_text and chosen_pos:
        nl = neg_text.lower()
        neg_excluded = (not all(t.lower() in nl for t in chosen_pos)) or any(t.lower() in nl for t in excluded)
    return pos_matched, neg_excluded


def _match_catalog_hint(
    catalog_hints: list[dict[str, str]] | None,
    *,
    index_name: str = "",
    system_hint: str = "",
) -> dict[str, str] | None:
    if not catalog_hints:
        return None
    idx = (index_name or "").strip().lower()
    if idx:
        # 1. Exact index match
        for h in catalog_hints:
            if (h.get("index") or "").strip().lower() == idx:
                return h
        # 2. Wildcard / prefix match (e.g. order-api-2026 matches order-api*)
        best: tuple[int, dict[str, str]] | None = None
        idx_bare = idx.rstrip("*")
        for h in catalog_hints:
            hi = (h.get("index") or "").strip().lower()
            hb = hi.rstrip("*")
            if len(hb) < 3:
                continue
            if idx_bare.startswith(hb) or hb.startswith(idx_bare):
                score = len(hb)
                if best is None or score > best[0]:
                    best = (score, h)
        if best is not None:
            return best[1]
    sh = (system_hint or "").strip().lower()
    if sh:
        for h in catalog_hints:
            hs = (h.get("system") or "").strip().lower()
            if hs and (sh == hs or sh in hs or hs in sh):
                return h
    return None


def synthesize_filter_from_logs(
    *,
    positive_log: str = "",
    negative_log: str = "",
    intent: str = "",
    catalog_hints: list[dict[str, str]] | None = None,
    es_clusters: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Upgraded structured-sentence + log-diff slot parser with wildcard catalog linking."""
    pos_text = (positive_log or "").strip()
    neg_text = (negative_log or "").strip()
    intent_text = (intent or "").strip()
    if not pos_text and not intent_text:
        raise ValueError("请至少输入一条规范规则句或报错日志")

    known_indexes = sorted({h["index"] for h in (catalog_hints or []) if h.get("index")})
    slots = _parse_intent_slots(intent_text, known_indexes=known_indexes, es_clusters=es_clusters)

    chosen_pos: list[str] = []
    excluded: list[str] = []
    if slots["explicit_keywords"]:
        chosen_pos = list(slots["explicit_keywords"])
    elif pos_text:
        pos_cands = _extract_log_candidates(pos_text)
        neg_lower = neg_text.lower()
        exclusive_pos = [t for t in pos_cands if not neg_text or t.lower() not in neg_lower]
        chosen_pos = (exclusive_pos or pos_cands)[:2]
        if not chosen_pos:
            chosen_pos = [_clean_log_body(pos_text).splitlines()[0].strip()[:36]]
        if neg_text and all(t.lower() in neg_lower for t in chosen_pos):
            pos_lower = pos_text.lower()
            for tok in _extract_log_candidates(neg_text) + re.findall(r"[A-Za-z][A-Za-z0-9_=-]{2,24}|[\u4e00-\u9fa5]{2,10}", _clean_log_body(neg_text)):
                if tok not in _NOISE_WORDS and tok.lower() not in pos_lower and tok not in excluded:
                    excluded.append(tok)
                    break
    else:
        fault = slots["clean_fault"]
        if fault:
            chosen_pos = [t for t in fault.split(" ") if t and t not in _NOISE_WORDS][:2]
        elif slots["rule_type"] in {"metric_aggregation", "spike_aggregation", "change"}:
            chosen_pos = []
        else:
            chosen_pos = ["ERROR"]

    if chosen_pos:
        pos_expr = " AND ".join(_quote_term(t) for t in chosen_pos)
        query_str = pos_expr if not excluded else f"{pos_expr} AND NOT ({' OR '.join(_quote_term(t) for t in excluded)})"
        flt: list[dict[str, Any]] = [{"query": {"query_string": {"query": query_str}}}]
    else:
        query_str = "*"
        flt = []

    pos_matched, neg_excluded = _eval_sample_matches(pos_text or intent_text, neg_text, chosen_pos, excluded)

    # Wildcard / prefix match against synced 265-rule catalog
    matched_hint = _match_catalog_hint(catalog_hints, index_name=slots["suggested_index"] or slots["explicit_module"], system_hint=slots["explicit_system"])
    cn_term = next((t for t in chosen_pos if re.search(r"[\u4e00-\u9fa5]", t)), "")
    fault_label = slots["explicit_subject"] or slots["clean_fault"] or cn_term or (chosen_pos[0] if chosen_pos else "")
    prefix_lbl = fault_label or slots["suggested_index"] or "业务"
    if slots["explicit_subject"]:
        subject = slots["explicit_subject"]
    elif slots["rule_type"] == "percentage_match":
        dir_txt = "低于" if slots["threshold_key"] == "min_percentage" else "高于"
        subject = f"{prefix_lbl}成功率{dir_txt}{slots['threshold']}%" if "成功率" in intent_text else f"{prefix_lbl}占比{dir_txt}{slots['threshold']}%"
    elif slots["rule_type"] == "metric_aggregation":
        dir_txt = "超过" if slots["threshold_key"] == "max_threshold" else "低于"
        agg_s = f"{slots['metric_agg_type']}({slots['metric_agg_key']})"
        subject = f"{prefix_lbl} {agg_s} {dir_txt}{slots['threshold']}".strip()
    elif slots["rule_type"] == "spike_aggregation":
        verb = "骤降" if slots["spike_type"] == "down" else ("突变" if slots["spike_type"] == "both" else "突增")
        subject = f"{prefix_lbl}{verb}{slots['threshold']}倍告警"
    elif slots["rule_type"] == "change":
        subject = f"{prefix_lbl} {slots['compare_key']}状态变更告警".strip()
    elif slots["rule_type"] == "flatline":
        subject = f"{prefix_lbl}数据断流告警"
    else:
        subject = prefix_lbl if prefix_lbl.endswith(("告警", "报警")) else f"{prefix_lbl}告警"

    team_out = slots["explicit_team"] or (matched_hint or {}).get("team", "")
    # Prefer full L2 system name from catalog when user writes shorthand like "订单中心"
    if slots["explicit_system"] and matched_hint and slots["explicit_system"] in (matched_hint.get("system") or ""):
        system_out = matched_hint["system"]
    else:
        system_out = slots["explicit_system"] or (matched_hint or {}).get("system", "")
    module_out = slots["explicit_module"] or slots["suggested_index"] or (matched_hint or {}).get("module", "")

    slug = _make_slug(slots["suggested_index"], fault_label or slots["metric_agg_key"] or slots["compare_key"], *chosen_pos)
    dir_prefix = (matched_hint or {}).get("dir") or ""
    rel_path = f"{dir_prefix}/{slug}.yaml" if dir_prefix else f"{slug}.yaml"

    return {
        "engine": "deterministic_log_diff",
        "rule_type": slots["rule_type"],
        "query_string": query_str,
        "filter": flt,
        "matched_terms": chosen_pos,
        "excluded_terms": excluded,
        "positive_matched": pos_matched,
        "negative_excluded": neg_excluded,
        "suggested_cluster_id": slots["suggested_cluster_id"],
        "suggested_cluster_name": slots["suggested_cluster_name"],
        "suggested_index": slots["suggested_index"],
        "suggested_notify": slots["suggested_notify"],
        "suggested_subject": subject[:48],
        "suggested_name": slug,
        "suggested_relative_path": rel_path,
        "suggested_team": team_out,
        "suggested_system": system_out,
        "suggested_module": module_out,
        "suggested_num_events": slots["threshold"],
        "suggested_threshold": slots["threshold"],
        "suggested_threshold_key": slots["threshold_key"],
        "suggested_timeframe_minutes": slots["timeframe_minutes"],
        "suggested_timeframe_unit": slots["timeframe_unit"],
        "suggested_timeframe_value": slots["timeframe_value"],
        "suggested_metric_agg_type": slots["metric_agg_type"],
        "suggested_metric_agg_key": slots["metric_agg_key"],
        "suggested_compare_key": slots["compare_key"],
        "suggested_spike_type": slots["spike_type"],
        "suggested_match_bucket_filter": 'respCd: "0000"' if slots["rule_type"] == "percentage_match" else "",
        "suggested_query_key": "",
        "suggested_is_ump": bool(slots["suggested_is_ump"]),
        "suggested_is_im_notify": bool(slots["suggested_is_im_notify"]),
        "suggested_ump_app": str(slots["suggested_ump_app"] or ""),
        "explanation": "本地语义槽位与日志特征解析（配置大模型后将自动升级为 LLM 精准反推）",
    }


_LLM_SYNTH_SYSTEM = """你是 ElastAlert 告警规则工程师。根据用户提供的监控诉求、正样本报错日志和可选负样本正常日志，提取精确的 ElastAlert 规则参数并仅输出单个合法 JSON 对象（不要输出 Markdown 代码块或多余解释）。
JSON 字段：
- rule_type: "frequency" | "percentage_match" | "metric_aggregation" | "spike_aggregation" | "change" | "flatline"
- query_string: 精准 Lucene 表达式（仅放日志里的真实错误特征词/错误码/异常类名，绝不把“监控/索引/分钟内/告警”等提示词放进查询；无过滤条件填 "*"）
- matched_terms: 字符串数组（从日志或诉求中提取的核心命中词）
- excluded_terms: 字符串数组（若提供了负样本，用于 NOT 排除的词）
- suggested_cluster_id: 匹配到的已配置 ES 集群 id（必须来自 known_es_clusters 的 id；未提及则 ""）
- suggested_index: 监控 ES 索引名（未提及则 ""）
- suggested_notify: 逗号分隔通知接收人（未提及则 ""）
- suggested_subject: 简短清晰的中文告警标题（如 "支付订单超时告警"，不要照抄整句诉求）
- suggested_name: 英文小写短横线规则名 slug（如 "order-pay-timeout"）
- suggested_threshold: 数字阈值（frequency为次数；percentage_match为百分比数字如80；metric_aggregation为阈值；spike_aggregation为倍数）
- suggested_threshold_key: "num_events"|"min_percentage"|"max_percentage"|"max_threshold"|"min_threshold"|"spike_height"|"threshold"|"compare_key"
- suggested_timeframe_unit: "seconds"|"minutes"|"hours"|"days"
- suggested_timeframe_value: 正整数
- suggested_metric_agg_type: "avg"|"max"|"min"|"sum"|"value_count"（非聚合留 ""）
- suggested_metric_agg_key: 指标字段名（如 "cost"、"jvm_heap_used_mb"，非聚合留 ""）
- suggested_match_bucket_filter: percentage_match 分子成功条件（如 'resp_code.keyword: "0000"'，非占比留 ""）
- suggested_compare_key: change 规则监控变化字段（非 change 留 ""）
- suggested_query_key: 分组字段（如 "host.keyword"，未提及留 ""）
- suggested_spike_type: "up"|"down"|"both"
- suggested_is_ump: 布尔值，诉求要求支持/接入/推送 UMP 则为 true，否则 false
- suggested_is_im_notify: 布尔值，接入 UMP 或提及 企业 IM 时一般为 true，否则 false
- suggested_ump_app: 字符串，UMP 应用编码（如 "order_api"、"pay_gw"，未提及留 ""）
- explanation: 一句简短中文说明提取逻辑"""


async def synthesize_rule_hybrid(
    *,
    positive_log: str = "",
    negative_log: str = "",
    intent: str = "",
    catalog_hints: list[dict[str, str]] | None = None,
    es_clusters: list[dict[str, Any]] | None = None,
    llm_profile: dict[str, Any] | None = None,
    llm_client: Any = None,
) -> dict[str, Any]:
    """LLM-first rule sentence synthesis with deterministic validation and automatic offline fallback."""
    base = synthesize_filter_from_logs(
        positive_log=positive_log, negative_log=negative_log, intent=intent,
        catalog_hints=catalog_hints, es_clusters=es_clusters,
    )
    if not llm_profile or not llm_profile.get("base_url") or not llm_profile.get("model") or llm_client is None:
        return base

    known_indexes = sorted({h["index"] for h in (catalog_hints or []) if h.get("index")})[:40]
    cluster_choices = [{"id": c["id"], "name": c["name"]} for c in (es_clusters or []) if c.get("id")]
    user_payload = json.dumps({
        "intent": intent.strip(),
        "positive_log": positive_log.strip()[:3000],
        "negative_log": negative_log.strip()[:2000],
        "known_es_clusters": cluster_choices,
        "known_indexes_sample": known_indexes,
    }, ensure_ascii=False)
    try:
        chunks: list[str] = []
        async for ev in llm_client.stream_chat(
            profile=llm_profile,
            messages=[{"role": "system", "content": _LLM_SYNTH_SYSTEM}, {"role": "user", "content": user_payload}],
        ):
            if ev.kind == "content" and ev.text:
                chunks.append(ev.text)
        raw = "".join(chunks).strip()
        m = re.search(r"\{[\s\S]*\}", raw)
        parsed = json.loads(m.group(0) if m else raw)
        if not isinstance(parsed, dict):
            return base
    except Exception:  # noqa: BLE001
        return base

    valid_types = {"frequency", "percentage_match", "metric_aggregation", "spike_aggregation", "change", "flatline"}
    rtype = str(parsed.get("rule_type") or base["rule_type"])
    if rtype not in valid_types:
        rtype = base["rule_type"]
    qstr = str(parsed.get("query_string") or "").strip() or base["query_string"]
    matched = [str(x).strip() for x in (parsed.get("matched_terms") or []) if str(x).strip()] or base["matched_terms"]
    excluded = [str(x).strip() for x in (parsed.get("excluded_terms") or []) if str(x).strip()]
    pos_ok, neg_ok = _eval_sample_matches((positive_log or intent).strip(), negative_log.strip(), matched, excluded)
    unit = str(parsed.get("suggested_timeframe_unit") or base["suggested_timeframe_unit"])
    val = max(1, int(parsed.get("suggested_timeframe_value") or base["suggested_timeframe_value"]))
    tf_min = val * 1440 if unit == "days" else (val * 60 if unit == "hours" else (max(1, (val + 59) // 60) if unit == "seconds" else val))
    th = parsed.get("suggested_threshold")
    th_num = float(th) if isinstance(th, (int, float)) else base["suggested_threshold"]
    th_num = int(th_num) if isinstance(th_num, float) and th_num.is_integer() else th_num
    idx = str(parsed.get("suggested_index") or base["suggested_index"]).strip()
    matched_hint = _match_catalog_hint(catalog_hints, index_name=idx)
    raw_cid = str(parsed.get("suggested_cluster_id") or "").strip()
    matched_cluster = next(
        (c for c in (es_clusters or []) if raw_cid and (c.get("id") == raw_cid or c.get("name") == raw_cid)),
        None,
    )
    resolved_cid = matched_cluster["id"] if matched_cluster else base["suggested_cluster_id"]
    resolved_cname = matched_cluster["name"] if matched_cluster else base["suggested_cluster_name"]
    slug = re.sub(r"[^a-z0-9-]+", "-", str(parsed.get("suggested_name") or base["suggested_name"]).lower()).strip("-")[:40] or base["suggested_name"]
    dir_prefix = (matched_hint or {}).get("dir") or ""

    return {
        **base,
        "engine": f"llm:{llm_profile.get('model')}",
        "rule_type": rtype,
        "query_string": qstr,
        "filter": [] if qstr == "*" else [{"query": {"query_string": {"query": qstr}}}],
        "matched_terms": matched,
        "excluded_terms": excluded,
        "positive_matched": pos_ok,
        "negative_excluded": neg_ok,
        "suggested_cluster_id": resolved_cid,
        "suggested_cluster_name": resolved_cname,
        "suggested_index": idx,
        "suggested_notify": str(parsed.get("suggested_notify") or base["suggested_notify"]).strip(),
        "suggested_subject": str(parsed.get("suggested_subject") or base["suggested_subject"]).strip()[:48],
        "suggested_name": slug,
        "suggested_relative_path": f"{dir_prefix}/{slug}.yaml" if dir_prefix else f"{slug}.yaml",
        "suggested_team": (matched_hint or {}).get("team") or base["suggested_team"],
        "suggested_system": (matched_hint or {}).get("system") or base["suggested_system"],
        "suggested_module": (matched_hint or {}).get("module") or base["suggested_module"],
        "suggested_num_events": th_num,
        "suggested_threshold": th_num,
        "suggested_threshold_key": str(parsed.get("suggested_threshold_key") or base["suggested_threshold_key"]),
        "suggested_timeframe_minutes": tf_min,
        "suggested_timeframe_unit": unit if unit in {"seconds", "minutes", "hours", "days"} else "minutes",
        "suggested_timeframe_value": val,
        "suggested_metric_agg_type": str(parsed.get("suggested_metric_agg_type") or base["suggested_metric_agg_type"]),
        "suggested_metric_agg_key": str(parsed.get("suggested_metric_agg_key") or base["suggested_metric_agg_key"]),
        "suggested_match_bucket_filter": str(parsed.get("suggested_match_bucket_filter") or base["suggested_match_bucket_filter"]),
        "suggested_compare_key": str(parsed.get("suggested_compare_key") or base["suggested_compare_key"]),
        "suggested_query_key": str(parsed.get("suggested_query_key") or base["suggested_query_key"]),
        "suggested_spike_type": str(parsed.get("suggested_spike_type") or base["suggested_spike_type"]),
        "suggested_is_ump": bool(parsed["suggested_is_ump"]) if isinstance(parsed.get("suggested_is_ump"), bool) else base["suggested_is_ump"],
        "suggested_is_im_notify": bool(parsed["suggested_is_im_notify"]) if isinstance(parsed.get("suggested_is_im_notify"), bool) else base["suggested_is_im_notify"],
        "suggested_ump_app": str(parsed.get("suggested_ump_app") or base["suggested_ump_app"]).strip(),
        "explanation": str(parsed.get("explanation") or "大模型语义解析完成"),
    }
