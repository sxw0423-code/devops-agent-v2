"""Comment-preserving YAML AST Patcher, Dual-Diff Preview, Credential Materializer, and 24h ES Simulator."""
from __future__ import annotations

import difflib
import hashlib
import re
from typing import Any, Literal
from urllib.parse import urlparse

import httpx
import yaml
from pydantic import BaseModel, ConfigDict, Field
from yaml.nodes import MappingNode, Node, ScalarNode, SequenceNode

_PROTECTED_ROOT = {
    "import", "es_host", "es_port", "es_username", "es_password", "use_ssl", "verify_certs",
    "enhancements", "command", "pipe_match_json", "pipe_alert_text",
}
_SECRET_KEY_RE = re.compile(r"(password|passwd|secret|token|api[_-]?key|private[_-]?key|smtp_auth|credential)", re.IGNORECASE)
_SCRIPT_KEY_RE = re.compile(r"(?:^|_)scripts?(?:$|_)")
_ES_HEADER_FIELDS = ("es_host", "es_port", "use_ssl", "verify_certs", "es_username", "es_password")


class PatchOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal["test", "replace", "add", "remove"]
    path: str = Field(min_length=2, max_length=512, description="JSON Pointer path, e.g. /num_events or /timeframe/minutes")
    value: Any = None


def _parse_pointer(path: str) -> list[str]:
    if not path.startswith("/") or path == "/":
        raise ValueError(f"YAML Patch 路径无效: {path}")
    parts = [p.replace("~1", "/").replace("~0", "~") for p in path[1:].split("/")]
    if not all(parts) or len(parts) > 32:
        raise ValueError(f"YAML Patch 路径非法: {path}")
    if parts[0].lower() in _PROTECTED_ROOT or any(_SECRET_KEY_RE.search(p) for p in parts if not p.isdigit()):
        raise PermissionError(f"安全红线：字段 `{path}` 禁止由 Agent 或 Patch 直接修改")
    return parts


def _mapping_entry(node: MappingNode, key: str) -> tuple[Node, Node] | None:
    for kn, vn in node.value:
        if isinstance(kn, ScalarNode) and kn.value == key:
            return kn, vn
    return None


def _resolve_node(root: Node, parts: list[str]) -> Node:
    cur = root
    for seg in parts:
        if isinstance(cur, MappingNode):
            entry = _mapping_entry(cur, seg)
            if entry is None:
                raise KeyError(f"路径不存在: {'/'.join(parts)}")
            cur = entry[1]
        elif isinstance(cur, SequenceNode) and seg.isdigit() and int(seg) < len(cur.value):
            cur = cur.value[int(seg)]
        else:
            raise KeyError(f"路径不存在: {'/'.join(parts)}")
    return cur


def _data_at(doc: Any, parts: list[str]) -> Any:
    cur = doc
    for seg in parts:
        if isinstance(cur, dict) and seg in cur:
            cur = cur[seg]
        elif isinstance(cur, list) and seg.isdigit() and int(seg) < len(cur):
            cur = cur[int(seg)]
        else:
            raise KeyError(f"路径不存在: {'/'.join(parts)}")
    return cur


def _dump_value(val: Any) -> str:
    txt = yaml.safe_dump(val, allow_unicode=True, sort_keys=False, default_flow_style=False, width=4096)
    if txt.endswith("\n...\n"):
        txt = txt[:-5] + "\n"
    return txt.rstrip("\n")


def _node_end_idx(node: Node) -> int:
    if getattr(node, "flow_style", False):
        return node.end_mark.index
    if isinstance(node, MappingNode) and node.value:
        return _node_end_idx(node.value[-1][1])
    if isinstance(node, SequenceNode) and node.value:
        return _node_end_idx(node.value[-1])
    return node.end_mark.index


def compute_preview_digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def build_unified_diff(before: str, after: str, path_label: str = "rule.yaml") -> str:
    lines = difflib.unified_diff(
        before.splitlines(),
        after.splitlines(),
        fromfile=f"a/{path_label}",
        tofile=f"b/{path_label}",
        n=3,
        lineterm="",
    )
    return "\n".join(lines)


def apply_restricted_patch(source_yaml: str, ops: list[PatchOp], *, path_label: str = "rule.yaml") -> dict[str, Any]:
    """Apply constrained JSON-Pointer YAML patches preserving original comments & formatting."""
    if not ops or len(ops) > 16:
        raise ValueError("单次 Patch 须包含 1~16 条操作")
    current = source_yaml
    semantic_changes: list[dict[str, Any]] = []

    for op in ops:
        parts = _parse_pointer(op.path)
        root = yaml.compose(current)
        doc = yaml.safe_load(current)
        if not isinstance(root, MappingNode) or not isinstance(doc, dict):
            raise ValueError("源 YAML 根文档必须是映射对象")

        if op.op == "test":
            actual = _data_at(doc, parts)
            if actual != op.value:
                raise ValueError(f"Patch test 断言失败 ({op.path}): 期望 {op.value!r}, 实际 {actual!r}")
            continue

        if op.op == "replace":
            old_val = _data_at(doc, parts)
            target_node = _resolve_node(root, parts)
            start = target_node.start_mark.index
            end = _node_end_idx(target_node)
            col = target_node.start_mark.column
            dumped = _dump_value(op.value)
            if isinstance(op.value, (dict, list)):
                indented = "\n" + "\n".join(f"{' ' * col}{ln}" for ln in dumped.splitlines())
                # Replace from colon/newline cleanly
                line_start = current.rfind("\n", 0, start) + 1
                colon_idx = current.find(":", line_start, start)
                if colon_idx != -1:
                    start = colon_idx + 1
                    line_prefix = current[line_start:colon_idx]
                    key_indent = len(line_prefix) - len(line_prefix.lstrip(" "))
                    indented = "\n" + "\n".join(f"{' ' * (key_indent + 2)}{ln}" for ln in dumped.splitlines())
                current = current[:start] + indented + current[end:]
            else:
                if start == end:
                    while end < len(current) and current[end] in " \t":
                        end += 1
                prefix = " " if (start > 0 and current[start - 1] == ":") else ""
                suffix = " " if (end < len(current) and current[end] == "#") else ""
                current = current[:start] + prefix + dumped + suffix + current[end:]
            semantic_changes.append({"op": "replace", "path": op.path, "before": old_val, "after": op.value})
            continue

        if op.op == "add":
            parent_parts, key = parts[:-1], parts[-1]
            parent_node = root if not parent_parts else _resolve_node(root, parent_parts)
            if not isinstance(parent_node, MappingNode):
                raise ValueError(f"add 仅支持向映射节点插入键: {op.path}")
            if _mapping_entry(parent_node, key) is not None:
                raise ValueError(f"字段已存在，请改用 replace: {op.path}")
            if getattr(parent_node, "flow_style", False) or not parent_node.value:
                existing_dict = _data_at(doc, parent_parts) if parent_parts else doc
                merged = {**(existing_dict if isinstance(existing_dict, dict) else {}), key: op.value}
                if not parent_parts:
                    current = _dump_value(merged)
                else:
                    p_start = parent_node.start_mark.index
                    p_end = _node_end_idx(parent_node)
                    line_start = current.rfind("\n", 0, p_start) + 1
                    colon_idx = current.find(":", line_start, p_start)
                    rep_start = (colon_idx + 1) if colon_idx != -1 else p_start
                    line_prefix = current[line_start:colon_idx] if colon_idx != -1 else ""
                    key_indent = len(line_prefix) - len(line_prefix.lstrip(" "))
                    block = _dump_value(merged)
                    indented_block = "\n".join(f"{' ' * (key_indent + 2)}{ln}" for ln in block.splitlines())
                    current = current[:rep_start] + "\n" + indented_block + current[p_end:]
            else:
                indent = " " * parent_node.value[0][0].start_mark.column
                block = _dump_value({key: op.value})
                indented_block = "\n".join(f"{indent}{ln}" for ln in block.splitlines())
                insert_at = _node_end_idx(parent_node)
                prefix = "" if (insert_at == 0 or current[insert_at - 1] == "\n") else "\n"
                current = current[:insert_at] + prefix + indented_block + "\n" + current[insert_at:].lstrip("\r\n")
            semantic_changes.append({"op": "add", "path": op.path, "before": None, "after": op.value})
            continue

        if op.op == "remove":
            old_val = _data_at(doc, parts)
            parent_parts, key = parts[:-1], parts[-1]
            parent_node = root if not parent_parts else _resolve_node(root, parent_parts)
            if not isinstance(parent_node, MappingNode):
                raise ValueError(f"remove 仅支持映射键: {op.path}")
            entry = _mapping_entry(parent_node, key)
            if entry is None:
                raise KeyError(f"字段不存在: {op.path}")
            line_start = current.rfind("\n", 0, entry[0].start_mark.index) + 1
            end_idx = _node_end_idx(entry[1])
            if end_idx < len(current) and current[end_idx] == "\r":
                end_idx += 1
            if end_idx < len(current) and current[end_idx] == "\n":
                end_idx += 1
            current = current[:line_start] + current[end_idx:]
            semantic_changes.append({"op": "remove", "path": op.path, "before": old_val, "after": None})

    if not current.endswith("\n"):
        current += "\n"
    # Verify patched YAML remains valid
    yaml.safe_load(current)
    return {
        "patched_yaml": current,
        "unified_diff": build_unified_diff(source_yaml, current, path_label),
        "semantic_diff": semantic_changes,
        "preview_digest": compute_preview_digest(current),
    }


def validate_channel_config(config: dict[str, Any]) -> None:
    """Reject command/script/enhancements in channel templates."""
    def _walk(node: Any, depth: int = 0) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                kn = str(k).lower().replace("-", "_")
                if kn in {"command", "enhancements", "pipe_match_json", "pipe_alert_text"} or _SCRIPT_KEY_RE.search(kn):
                    raise ValueError(f"渠道模板禁止高危字段: {k}")
                if depth == 0 and kn == "alert":
                    vals = v if isinstance(v, list) else [v]
                    for item in vals:
                        if isinstance(item, str) and (item.lower().strip() == "command" or "." in item):
                            raise ValueError(f"渠道模板禁止危险告警插件: {item}")
                _walk(v, depth + 1)
        elif isinstance(node, list):
            for item in node:
                _walk(item, depth + 1)
    _walk(config)


INVARIANT_ALERTMANAGER_DEFAULTS: dict[str, Any] = {
    "timestamp_field": "@timestamp",
    "alert": ["alertmanager"],
    "alertmanager_api_version": "v2",
    "alertmanager_annotations": {"severity": "notice"},
    "alertmanager_source": "ELK日志监控",
    "alert_text_type": "alert_text_only",
    "alert_text": "[{team}][{env}][{system}][{module}][{keyword1}],失败次数：[{num_hits}]请注意",
    "alert_text_kw": {
        "team": "team",
        "num_hits": "num_hits",
        "env": "env",
        "system": "system",
        "module": "module",
        "alert_subject": "keyword1",
    },
    "env": "生产环境",
}


def _is_ump_flag(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    return str(val or "").strip().upper() in {"Y", "YES", "TRUE", "1"}


def render_new_rule_yaml(
    spec: dict[str, Any],
    channel_config: dict[str, Any] | None = None,
    baseline_alertmanager: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Render production-aligned redacted YAML matching existing rules layout; invariant Alertmanager params auto-injected."""
    for forbidden in _PROTECTED_ROOT:
        if forbidden in spec:
            raise PermissionError(f"规则规格禁止直接包含受保护字段: {forbidden}")
    if channel_config:
        validate_channel_config(channel_config)

    merged_am = {**(baseline_alertmanager or {}), **(channel_config or {})}
    rtype = str(spec.get("type") or "frequency")
    rule_name = str(spec.get("name") or "new-rule")
    subject = str(spec.get("alert_subject") or spec.get("alertmanager_alertname") or rule_name)

    doc: dict[str, Any] = {"name": rule_name, "type": rtype, "index": str(spec.get("index") or "")}
    if "is_enabled" in spec and spec["is_enabled"] is False:
        doc["is_enabled"] = False
    if rtype == "frequency":
        doc["use_count_query"] = bool(spec.get("use_count_query", True))
    for k in (
        "num_events", "threshold", "max_threshold", "min_threshold", "metric_agg_key", "metric_agg_type",
        "min_percentage", "max_percentage", "min_denominator", "spike_height", "spike_type", "threshold_cur",
        "compare_key", "timeframe", "buffer_time", "bucket_interval", "sync_bucket_interval", "realert", "query_key",
    ):
        if k in spec and spec[k] is not None:
            doc[k] = spec[k]
    doc["timestamp_field"] = str(spec.get("timestamp_field") or INVARIANT_ALERTMANAGER_DEFAULTS["timestamp_field"])
    if spec.get("filter") is not None:
        doc["filter"] = spec["filter"]
    if spec.get("match_bucket_filter") is not None:
        doc["match_bucket_filter"] = spec["match_bucket_filter"]

    # Unified invariant Alertmanager API block (exact production key order)
    doc["alert"] = merged_am.get("alert") or list(INVARIANT_ALERTMANAGER_DEFAULTS["alert"])
    hosts = merged_am.get("alertmanager_hosts")
    if hosts:
        doc["alertmanager_hosts"] = hosts
    doc["alertmanager_api_version"] = str(merged_am.get("alertmanager_api_version") or INVARIANT_ALERTMANAGER_DEFAULTS["alertmanager_api_version"])
    doc["alertmanager_alertname"] = subject
    doc["alertmanager_annotations"] = merged_am.get("alertmanager_annotations") or dict(INVARIANT_ALERTMANAGER_DEFAULTS["alertmanager_annotations"])

    am_labels_base = merged_am.get("alertmanager_labels") if isinstance(merged_am.get("alertmanager_labels"), dict) else {}
    spec_am_labels = spec.get("alertmanager_labels") if isinstance(spec.get("alertmanager_labels"), dict) else {}
    notify_val = str(spec.get("notify") or spec_am_labels.get("notify") or am_labels_base.get("notify") or "").strip()
    raw_ump = spec["is_ump"] if "is_ump" in spec else spec_am_labels.get("is_ump")
    is_ump = _is_ump_flag(raw_ump)
    if "is_im_notify" in spec:
        is_im_notify = _is_ump_flag(spec.get("is_im_notify"))
    elif "is_im_notify" in spec_am_labels:
        is_im_notify = _is_ump_flag(spec_am_labels.get("is_im_notify"))
    else:
        is_im_notify = is_ump
    ump_app = str(spec.get("ump_app") or spec.get("app") or spec_am_labels.get("app") or am_labels_base.get("app") or "").strip()

    labels: dict[str, Any] = {"source": str(am_labels_base.get("source") or INVARIANT_ALERTMANAGER_DEFAULTS["alertmanager_source"])}
    if is_ump:
        labels["is_ump"] = "Y"
        if is_im_notify:
            labels["is_im_notify"] = "Y"
        if ump_app:
            labels["app"] = ump_app
    elif is_im_notify:
        labels["is_im_notify"] = "Y"
    if notify_val:
        labels["notify"] = notify_val
    doc["alertmanager_labels"] = labels

    doc["alert_subject"] = subject
    doc["alert_text_type"] = str(merged_am.get("alert_text_type") or INVARIANT_ALERTMANAGER_DEFAULTS["alert_text_type"])
    doc["alert_text"] = str(spec.get("alert_text") or merged_am.get("alert_text") or INVARIANT_ALERTMANAGER_DEFAULTS["alert_text"])
    doc["alert_text_kw"] = merged_am.get("alert_text_kw") or dict(INVARIANT_ALERTMANAGER_DEFAULTS["alert_text_kw"])

    # Canonical business identity block at tail
    doc["team"] = str(spec.get("team") or "")
    doc["env"] = str(spec.get("env") or INVARIANT_ALERTMANAGER_DEFAULTS["env"])
    doc["system"] = str(spec.get("system") or "")
    doc["module"] = str(spec.get("module") or "")

    rendered = yaml.safe_dump(doc, allow_unicode=True, sort_keys=False, width=4096)
    sem_after: dict[str, Any] = {"name": rule_name, "type": rtype, "index": doc["index"], "notify": notify_val}
    if is_ump:
        sem_after["is_ump"] = True
        if ump_app:
            sem_after["ump_app"] = ump_app
    return {
        "redacted_yaml": rendered,
        "unified_diff": build_unified_diff("", rendered, f"{rule_name}.yaml"),
        "semantic_diff": [{"op": "add", "path": "/", "before": None, "after": sem_after}],
        "preview_digest": compute_preview_digest(rendered),
    }


def materialize_cluster_credentials(
    redacted_yaml: str, *, endpoint: str, username: str = "", secret: str = "", verify_tls: bool = True
) -> str:
    """Strip any placeholder ES fields and prepend authoritative connection block right before Gateway apply."""
    pattern = re.compile(r"^(?:" + "|".join(_ES_HEADER_FIELDS) + r"):.*(?:\n|$)", re.MULTILINE)
    cleaned = pattern.sub("", redacted_yaml).lstrip("\n")
    parsed = urlparse(endpoint if "://" in endpoint else f"http://{endpoint}")
    host = parsed.hostname or endpoint.split(":")[0]
    use_ssl = parsed.scheme == "https"
    port = parsed.port or (443 if use_ssl else 9200)
    block: dict[str, Any] = {"es_host": host, "es_port": port, "use_ssl": use_ssl, "verify_certs": verify_tls}
    if username:
        block["es_username"] = username
    if secret:
        block["es_password"] = secret
    header_yaml = yaml.safe_dump(block, allow_unicode=True, sort_keys=False)
    return header_yaml + cleaned


def _unwrap_elastalert_filter(f: dict[str, Any]) -> dict[str, Any]:
    """Unwrap legacy ElastAlert `{"query": {...}}` wrapper into ES 7/8 bool.filter DSL."""
    if list(f.keys()) == ["query"] and isinstance(f.get("query"), dict):
        return f["query"]
    return f


async def simulate_rule_hits(
    *,
    endpoint: str,
    username: str,
    secret: str,
    verify_tls: bool,
    index_pattern: str,
    rule_filter: list[dict[str, Any]] | dict[str, Any] | None,
    threshold: int = 1,
    lookback_hours: int = 24,
    timestamp_field: str = "@timestamp",
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Read-only 24h ES date_histogram simulation predicting alert frequency & storm risk."""
    safe_idx = re.sub(r"[^A-Za-z0-9_.*,-]", "", index_pattern or "")
    if not safe_idx:
        raise ValueError("索引模式无效")
    filters: list[dict[str, Any]] = [
        {"range": {timestamp_field: {"gte": f"now-{min(max(lookback_hours, 1), 168)}h", "lte": "now"}}}
    ]
    if isinstance(rule_filter, list):
        filters.extend(_unwrap_elastalert_filter(f) for f in rule_filter if isinstance(f, dict))
    elif isinstance(rule_filter, dict):
        filters.append(_unwrap_elastalert_filter(rule_filter))

    body = {
        "size": 3,
        "query": {"bool": {"filter": filters}},
        "sort": [{timestamp_field: {"order": "desc", "unmapped_type": "date"}}],
        "aggs": {
            "per_hour": {
                "date_histogram": {
                    "field": timestamp_field,
                    "fixed_interval": "1h",
                    "min_doc_count": 0,
                }
            }
        },
    }
    auth = httpx.BasicAuth(username, secret) if username else None
    async with httpx.AsyncClient(verify=verify_tls, timeout=15.0, auth=auth, transport=transport) as client:
        resp = await client.post(f"{endpoint.rstrip('/')}/{safe_idx}/_search", json=body)
        resp.raise_for_status()
        data = resp.json()

    total_raw = (data.get("hits") or {}).get("total", 0)
    total_hits = int(total_raw.get("value", 0)) if isinstance(total_raw, dict) else int(total_raw or 0)
    raw_buckets = ((data.get("aggregations") or {}).get("per_hour") or {}).get("buckets") or []
    buckets = [{"time": str(b.get("key_as_string") or b.get("key")), "hits": int(b.get("doc_count", 0))} for b in raw_buckets]
    raw_hits = (data.get("hits") or {}).get("hits") or []
    matched_indices = sorted({str(h.get("_index")) for h in raw_hits if h.get("_index")})
    samples = [
        {k: v for k, v in (h.get("_source") or {}).items() if not _SECRET_KEY_RE.search(str(k))}
        for h in raw_hits
    ]

    safe_th = max(1, int(threshold or 1))
    est_alerts = sum(1 for b in buckets if b["hits"] >= safe_th)
    if total_hits == 0:
        risk, rec = "zero_hits", "过去窗口 0 命中：请确认索引名、字段名或过滤关键字拼写是否正确。"
    elif est_alerts >= 18 or total_hits >= safe_th * 50:
        risk, rec = "storm_risk", f"告警风暴高风险（预估触发 {est_alerts} 次/总命中 {total_hits} 条）：建议调高阈值或收紧过滤条件/拉长 realert。"
    elif est_alerts >= 8:
        risk, rec = "noisy", f"噪音偏高（预估触发 {est_alerts} 次）：建议适度调高 num_events 或补充排除条件。"
    else:
        risk, rec = "healthy", f"命中频次健康（总命中 {total_hits} 条，预估触发 {est_alerts} 次），噪音可控。"

    return {
        "index": safe_idx,
        "lookback_hours": lookback_hours,
        "total_hits": total_hits,
        "estimated_alerts": est_alerts,
        "risk_level": risk,
        "recommendation": rec,
        "matched_indices": matched_indices,
        "buckets": buckets,
        "samples": samples,
    }
