"""Redesigned Single Graph IR Async DAG Engine for ES Ops Playbooks."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Literal

from pydantic import BaseModel, Field

from app.domains.es_ops.expressions import TypedRunState, eval_expression, extract_refs, render_template
from app.domains.es_ops.guardrails import parse_time_window
from app.domains.es_ops.sql_compiler import compile_sql_template
from app.infra.crypto import redact_sensitive, redact_text

logger = logging.getLogger("devops_agent_v2.dag")

NodeType = Literal["intake", "query", "transform", "branch", "for_each", "llm"]


class DagNode(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    type: NodeType
    label: str = ""
    position: dict[str, float] = Field(default_factory=lambda: {"x": 0.0, "y": 0.0})
    config: dict[str, Any] = Field(default_factory=dict)


class DagEdge(BaseModel):
    id: str = ""
    source: str
    target: str
    source_handle: Literal["default", "true", "false", "hit", "miss"] = "default"
    label: str = ""
    condition: dict[str, Any] | None = None


class PlaybookGraph(BaseModel):
    schema_version: int = 2
    nodes: list[DagNode] = Field(default_factory=list)
    edges: list[DagEdge] = Field(default_factory=list)
    viewport: dict[str, Any] = Field(default_factory=dict)


@dataclass
class NodeTrace:
    node_id: str
    node_type: str
    label: str
    status: Literal["completed", "skipped", "failed"] = "completed"
    latency_ms: float = 0.0
    hit_count: int = 0
    query_echo: str = ""
    outputs: dict[str, Any] = field(default_factory=dict)
    branch_taken: str | None = None
    error: str | None = None
    inputs: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "node_id": self.node_id, "node_type": self.node_type, "label": self.label,
            "status": self.status, "latency_ms": self.latency_ms, "hit_count": self.hit_count,
            "query_echo": self.query_echo, "inputs": self.inputs, "outputs": self.outputs,
            "branch_taken": self.branch_taken, "error": self.error,
        }


def _collect_template_inputs(texts: list[Any], state: TypedRunState) -> dict[str, Any]:
    resolved: dict[str, Any] = {}
    for item in texts:
        if not isinstance(item, str):
            continue
        for ref in extract_refs(item):
            if ref and ref not in resolved:
                resolved[ref] = state.resolve_path(ref)
    return resolved


@dataclass
class DagRunResult:
    status: Literal["completed", "failed", "cancelled"]
    state: TypedRunState
    traces: list[NodeTrace]
    final_report: str = ""
    timeline: list[dict[str, Any]] = field(default_factory=list)
    total_ms: float = 0.0


def validate_graph(graph: PlaybookGraph) -> list[str]:
    """Static validation: duplicate IDs, dangling edges, cycles."""
    issues: list[str] = []
    node_ids: set[str] = set()
    for n in graph.nodes:
        if n.id in node_ids:
            issues.append(f"重复节点 ID: {n.id}")
        node_ids.add(n.id)
    adj: dict[str, list[str]] = defaultdict(list)
    indeg: dict[str, int] = {nid: 0 for nid in node_ids}
    for e in graph.edges:
        if e.source not in node_ids or e.target not in node_ids:
            issues.append(f"连线引用了不存在的节点: {e.source} -> {e.target}")
            continue
        adj[e.source].append(e.target)
        indeg[e.target] += 1
    queue = [nid for nid, deg in indeg.items() if deg == 0]
    visited = 0
    while queue:
        cur = queue.pop(0)
        visited += 1
        for nxt in adj[cur]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                queue.append(nxt)
    if visited != len(node_ids):
        issues.append("DAG 存在循环依赖（Cycle），请检查连线方向")
    return issues


QueryExecutorFn = Callable[[str, str, str, dict[str, Any]], Awaitable[list[dict[str, Any]]]]
LlmExecutorFn = Callable[[str, str, str], Awaitable[str]]


def _eval_clause(clause: dict[str, Any], state: TypedRunState) -> bool:
    raw_left = str(clause.get("left") or "")
    left = eval_expression(raw_left.removeprefix("{{").removesuffix("}}").strip(), state) if raw_left else None
    op = str(clause.get("op") or "exists")
    right = render_template(clause.get("right"), state)
    if op == "exists":
        return left not in (None, "", [])
    if op == "not_exists":
        return left in (None, "", [])
    if left is None:
        return False
    if isinstance(left, bool) and str(right).strip().lower() in {"true", "false"}:
        r_bool = str(right).strip().lower() == "true"
        if op == "eq":
            return left is r_bool
        if op == "ne":
            return left is not r_bool
    if op == "eq":
        return str(left) == str(right)
    if op == "ne":
        return str(left) != str(right)
    if op == "contains":
        return str(right) in (left if isinstance(left, (list, str)) else str(left))
    if op in {"gt", "gte", "lt", "lte"}:
        try:
            a, b = float(left), float(right)
            return {"gt": a > b, "gte": a >= b, "lt": a < b, "lte": a <= b}[op]
        except (TypeError, ValueError):
            return False
    return False


def _has_active_condition(cfg: dict[str, Any] | None) -> bool:
    if not isinstance(cfg, dict):
        return False
    return bool(cfg.get("all") or cfg.get("any") or cfg.get("left"))


def _eval_condition(cfg: dict[str, Any], state: TypedRunState) -> bool:
    if cfg.get("left") and not cfg.get("all") and not cfg.get("any"):
        return _eval_clause(cfg, state)
    all_clauses = cfg.get("all") or []
    any_clauses = cfg.get("any") or []
    if all_clauses and not all(_eval_clause(c, state) for c in all_clauses):
        return False
    if any_clauses and not any(_eval_clause(c, state) for c in any_clauses):
        return False
    return True


def _get_nested(row: dict[str, Any], path: str) -> Any:
    if path in row:
        return row[path]
    cur: Any = row
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def match_inline_entries(entries: Any, text_val: str) -> str | list[str] | None:
    """Match a keyword/alias mapping list or dict directly against complaint text."""
    if not entries or not text_val:
        return None
    tl = text_val.lower()
    hits: list[str] = []
    if isinstance(entries, list):
        for item in entries:
            if not isinstance(item, dict):
                continue
            code = str(item.get("code") or item.get("value") or "").strip()
            if not code:
                continue
            kws: list[str] = []
            if item.get("keyword"):
                kws.append(str(item["keyword"]).strip())
            for arr_k in ("keywords", "aliases"):
                if isinstance(item.get(arr_k), list):
                    kws.extend(str(x).strip() for x in item[arr_k] if str(x).strip())
            if any(kw and (kw.lower() in tl or tl == code.lower()) for kw in kws):
                if code not in hits:
                    hits.append(code)
        return hits[0] if len(hits) == 1 else (hits if hits else None)
    if isinstance(entries, dict):
        if text_val in entries:
            return str(entries[text_val])
        for k, v in entries.items():
            ks = str(k).strip()
            if ks and ks.lower() in tl:
                val = str(v)
                if val not in hits:
                    hits.append(val)
        return hits[0] if len(hits) == 1 else (hits if hits else None)
    return None


def _set_nested_copy(mapping: dict[str, Any], path: str, value: Any) -> dict[str, Any]:
    """Return a shallow-copied dict with dotted path (e.g. 'entities.catecode') set to value."""
    out = dict(mapping)
    if "." not in path:
        out[path] = value
        return out
    head, tail = path.split(".", 1)
    sub = out.get(head)
    out[head] = _set_nested_copy(sub if isinstance(sub, dict) else {}, tail, value)
    return out


def _extract_from_rows(rows: list[dict[str, Any]], rules: list[dict[str, Any]], declared_outputs: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    llm_keys: set[str] = set()
    for rule in rules:
        key = str(rule.get("key") or rule.get("name") or "").strip()
        if not key:
            continue
        if str(rule.get("method") or "").lower() == "llm":
            llm_keys.add(key)
            continue
        field_name = str(rule.get("field") or rule.get("source") or key or "message")
        regex_pat = rule.get("regex")
        values: list[Any] = []
        for row in rows:
            val = _get_nested(row, field_name)
            if val is None:
                continue
            if regex_pat:
                m = re.search(str(regex_pat), str(val))
                if m:
                    values.append(m.group(1) if m.lastindex else m.group(0))
            else:
                values.append(val)
        out[key] = values[0] if len(values) == 1 else (values if values else None)
    for decl in declared_outputs or []:
        key = str(decl.get("name") or "").strip()
        if not key or key in out or key in llm_keys:
            continue
        field_name = str(decl.get("source") or decl.get("field") or key)
        values = [v for row in rows if (v := _get_nested(row, field_name)) is not None]
        out[key] = values[0] if len(values) == 1 else (values if values else None)
    return out


async def _extract_llm_fields(
    rows: list[dict[str, Any]],
    rules: list[dict[str, Any]],
    llm_executor: LlmExecutorFn | None,
    *,
    select_strategy: str = "first",
) -> dict[str, Any]:
    """Batch-extract all method='llm' rules of a query node in ONE strict-JSON LLM call."""
    llm_rules = [r for r in rules if str(r.get("method") or "").lower() == "llm" and str(r.get("key") or r.get("name") or "").strip()]
    if not llm_rules or not rows or llm_executor is None:
        return {}
    specs = [
        {"key": str(r.get("key") or r.get("name")).strip(), "field": str(r.get("field") or r.get("source") or "message"), "hint": str(r.get("hint") or "")}
        for r in llm_rules
    ]
    sample_rows = []
    for idx, row in enumerate(rows[:6], start=1):
        if not isinstance(row, dict):
            continue
        compact: dict[str, Any] = {"_row": idx}
        if "@timestamp" in row:
            compact["@timestamp"] = row["@timestamp"]
        for sp in specs:
            v = _get_nested(row, sp["field"])
            if v is not None:
                compact[sp["field"]] = str(v)[:1200]
        sample_rows.append(compact)
    if not sample_rows:
        return {}
    sys_p = (
        "你是日志字段精准提取器。严格按要求的 key 与提取提示(hint)从日志样本中提取原始值，"
        "严禁编造；找不到填 null。仅输出严格 JSON 对象，格式 {\"<key>\": \"值\" 或 [\"值1\", ...]}。"
    )
    usr_p = json.dumps({"select_strategy": select_strategy, "fields": specs, "rows": sample_rows}, ensure_ascii=False)
    try:
        raw = await llm_executor(sys_p, usr_p, "fast")
        m = re.search(r"\{[\s\S]*\}", (raw or "").strip())
        if not m:
            return {}
        parsed = json.loads(m.group(0))
        if not isinstance(parsed, dict):
            return {}
        out: dict[str, Any] = {}
        for sp in specs:
            k = sp["key"]
            val = parsed.get(k)
            if val in (None, "", []):
                continue
            if select_strategy == "first" and isinstance(val, list):
                val = val[0] if val else None
            elif select_strategy == "all" and not isinstance(val, list):
                val = [val]
            if val not in (None, "", []):
                out[k] = val
        return out
    except Exception:  # noqa: BLE001
        return {}


_IN_PLACEHOLDER_RE = re.compile(r"\bIN\s*\(\s*(\{\{[^}]+\}\})\s*\)", re.IGNORECASE)
_ANY_PLACEHOLDER_RE = re.compile(r"\{\{\s*([^}|]+?)\s*\}\}")


def _coerce_default_hours(raw: Any, fallback: int = 24) -> int:
    if raw is None or str(raw).strip() == "":
        return fallback
    try:
        val = int(raw)
        if val > 0:
            return max(1, min(30 * 24, val))
    except (TypeError, ValueError):
        pass
    return fallback


def resolve_graph_default_hours(graph: PlaybookGraph, fallback: int = 24) -> int:
    """Resolve the playbook's default lookback hours from its `intake` (客诉解析) node config."""
    for n in graph.nodes:
        if n.type == "intake":
            return _coerce_default_hours((n.config or {}).get("default_hours"), fallback=fallback)
    return fallback


def resolve_node_effective_default_hours(node_cfg: dict[str, Any] | None, base_default_hours: int) -> int:
    """Combine intake default_hours with a query node's `time_source` when no explicit complaint time is given."""
    ts = (node_cfg or {}).get("time_source")
    if not isinstance(ts, dict):
        return base_default_hours
    mode = str(ts.get("mode") or "").strip().lower()
    if mode == "recent_days":
        days = max(1, min(30, int(ts.get("days") or 7)))
        return min(30 * 24, max(base_default_hours, days * 24))
    if mode == "recent_hours":
        hours = max(1, min(30 * 24, int(ts.get("hours") or 24)))
        return min(30 * 24, max(base_default_hours, hours))
    if mode == "upstream_ref":
        win_hours = _parse_window_hours(ts.get("window"), default_hours=24)
        return min(30 * 24, max(base_default_hours, win_hours))
    return base_default_hours


def resolve_entry_probe_default_hours(
    graph: PlaybookGraph,
    first_query: DagNode | None = None,
    fallback: int = 24,
) -> int:
    """Resolve effective lookback hours for the entry probe (intake default_hours + first query time_source)."""
    base = resolve_graph_default_hours(graph, fallback=fallback)
    target_q = first_query
    if target_q is None:
        for n in graph.nodes:
            if n.type == "query":
                target_q = n
                break
    return resolve_node_effective_default_hours(target_q.config if target_q else None, base)


def _parse_window_hours(spec: Any, default_hours: int = 24) -> int:
    s = str(spec or "").strip().lower()
    m = re.match(r"^(\d+)\s*([dhm])$", s)
    if not m:
        return default_hours
    val, unit = int(m.group(1)), m.group(2)
    if unit == "d":
        return max(1, min(30 * 24, val * 24))
    if unit == "h":
        return max(1, min(30 * 24, val))
    return max(1, (val + 59) // 60)


def _resolve_node_time_env(cfg: dict[str, Any], state: TypedRunState) -> dict[str, str]:
    """Honor node-level `time_source` (`recent_days` / `recent_hours` / `upstream_ref`) on top of state.env."""
    env = dict(state.env)
    ts = cfg.get("time_source")
    if not isinstance(ts, dict):
        return env
    mode = str(ts.get("mode") or "").strip().lower()
    if mode == "recent_days":
        days = max(1, min(30, int(ts.get("days") or 7)))
        eff_hours = (
            max(days * 24, _coerce_default_hours(env.get("default_hours"), fallback=0))
            if env.get("source") == "default"
            else days * 24
        )
        eff_hours = max(1, min(30 * 24, eff_hours))
        env.update(parse_time_window("", default_hours=eff_hours))
        env["default_hours"] = str(eff_hours)
        return env
    if mode == "recent_hours":
        hours = max(1, min(30 * 24, int(ts.get("hours") or 24)))
        eff_hours = (
            max(hours, _coerce_default_hours(env.get("default_hours"), fallback=0))
            if env.get("source") == "default"
            else hours
        )
        eff_hours = max(1, min(30 * 24, eff_hours))
        env.update(parse_time_window("", default_hours=eff_hours))
        env["default_hours"] = str(eff_hours)
        return env
    if mode == "upstream_ref":
        ref_key = str(ts.get("ref_key") or "").strip()
        ref_val = (_get_nested(state.vars, ref_key) if ref_key else None) or (state.resolve_path(ref_key) if ref_key else None)
        win_hours = _parse_window_hours(ts.get("window"), default_hours=24)
        if ref_val not in (None, "", []):
            ref_text = str(ref_val[0] if isinstance(ref_val, list) else ref_val).strip()
            if ref_text:
                env.update(parse_time_window(ref_text, default_hours=win_hours))
                env["default_hours"] = str(win_hours)
                return env
        if env.get("source") == "default" and win_hours > _coerce_default_hours(env.get("default_hours"), fallback=24):
            env.update(parse_time_window("", default_hours=win_hours))
            env["default_hours"] = str(win_hours)
    return env


def _auto_export_columns(rows: list[dict[str, Any]]) -> dict[str, Any]:
    """Automatically promote returned SQL/ES columns into node outputs & vars (zero boilerplate)."""
    if not rows:
        return {}
    buckets: dict[str, list[Any]] = defaultdict(list)
    for row in rows[:50]:
        if not isinstance(row, dict):
            continue
        for k, v in row.items():
            if not k or k.startswith(("_", "@")) or v is None:
                continue
            if v not in buckets[k]:
                buckets[k].append(v)
    return {k: (vals[0] if len(vals) == 1 else vals) for k, vals in buckets.items() if vals}


def _detect_auto_list_var(raw_sql: str, state: TypedRunState) -> tuple[str, str]:
    """Zero-config detection: if a {{ vars.x }} placeholder holds a list, auto choose sql_in or fanout."""
    in_spans = {m.group(1).strip() for m in _IN_PLACEHOLDER_RE.finditer(raw_sql)}
    for m in _ANY_PLACEHOLDER_RE.finditer(raw_sql):
        expr = m.group(1).strip()
        if "|" in expr:
            continue
        val = eval_expression(expr, state)
        if isinstance(val, list) and len(val) > 0:
            var_name = expr.removeprefix("vars.").removeprefix("inputs.")
            if m.group(0).strip() in in_spans:
                return "sql_in", var_name
            return "fanout", var_name
    return "none", ""


async def execute_single_node(
    node: DagNode,
    state: TypedRunState,
    *,
    query_executor: QueryExecutorFn,
    llm_executor: LlmExecutorFn | None = None,
    mapping_lookup: Callable[[str, str], Any] | None = None,
    graph_slot_specs: list[dict[str, str]] | None = None,
    required_input_groups: list[list[str]] | None = None,
) -> NodeTrace:
    started = time.perf_counter()
    cfg = node.config or {}
    query_echo = ""
    node_inputs: dict[str, Any] = {}
    logger.debug("[dag] -> node=%s type=%s label=%s", node.id, node.type, node.label or node.id)
    try:
        if node.type == "intake":
            from app.domains.es_ops.profile_compiler import (
                extract_deterministic_entities,
                extract_slots_by_schema_fallback,
                extract_slots_with_llm,
            )

            text = str(state.inputs.get("complaint_text") or state.inputs.get("message") or "")
            default_hours = _coerce_default_hours(cfg.get("default_hours"), fallback=24)
            node_inputs = {
                "complaint_text": text,
                **{k: v for k, v in state.inputs.items() if k not in {"complaint_text", "message"}},
                "default_hours": default_hours,
            }
            tw = parse_time_window(text, default_hours=default_hours)
            tw["default_hours"] = str(default_hours)
            state.env.update(tw)
            det = extract_deterministic_entities(text, state.inputs)
            entities: dict[str, Any] = {k: v for k, v in det.items() if k != "time_window"}
            extracted: dict[str, Any] = {"time_window": tw, "raw_text": text, **entities}
            for pat in cfg.get("patterns") or []:
                m = re.search(str(pat.get("regex", "")), text)
                if m:
                    val = m.group(1) if m.lastindex else m.group(0)
                    extracted[str(pat["key"])] = val
                    entities[str(pat["key"])] = val
            missing_specs = [sp for sp in (graph_slot_specs or []) if sp.get("key") and sp["key"] not in entities]
            if missing_specs and text:
                # 1. Fast zero-latency deterministic schema fallback first
                fb_bound = extract_slots_by_schema_fallback(text, missing_specs)
                for k, v in fb_bound.items():
                    extracted[k] = v
                    entities[k] = v
                still_missing = [sp for sp in missing_specs if sp["key"] not in entities]
                # 2. Skip redundant alternative OR-group slots once any OR group is already satisfied
                redundant_or_keys: set[str] = set()
                req_groups = required_input_groups or []
                if len(req_groups) > 1:
                    present_keys = {k for k, v in entities.items() if v not in (None, "", [])}
                    sat_groups = [g for g in req_groups if g and all(k in present_keys for k in g)]
                    if sat_groups:
                        sat_keys = {k for g in sat_groups for k in g}
                        all_or_keys = {k for g in req_groups for k in g}
                        redundant_or_keys = all_or_keys - sat_keys
                llm_missing = [sp for sp in still_missing if sp["key"] not in redundant_or_keys]
                if llm_missing and llm_executor is not None:
                    llm_bound = await extract_slots_with_llm(text, llm_missing, llm_executor, state.inputs)
                    for k, v in llm_bound.items():
                        extracted[k] = v
                        entities[k] = v
            for mp in cfg.get("mappings") or []:
                grp = str(mp.get("group") or "").strip()
                tgt = str(mp.get("target") or "").strip()
                if not tgt:
                    continue
                src_val = extracted.get(mp.get("source")) or state.inputs.get(mp.get("source")) or text
                inline_entries = mp.get("entries")
                mapped = match_inline_entries(inline_entries, str(src_val)) if inline_entries else None
                if mapped is None and grp and mapping_lookup:
                    mapped = mapping_lookup(grp, str(src_val))
                if mapped is not None:
                    extracted[tgt] = mapped
                    entities[tgt] = mapped
            for k, v in extracted.items():
                if k not in {"time_window", "raw_text"}:
                    state.set_var(k, v)
            existing_ents = state.vars.get("entities") if isinstance(state.vars.get("entities"), dict) else {}
            state.set_var("entities", {**existing_ents, **entities})
            state.set_var("raw_text", text)
            state.set_node_output(node.id, extracted)
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", round((time.perf_counter() - started) * 1000, 1), outputs=extracted, inputs=node_inputs)

        if node.type == "query":
            ds_id = str(cfg.get("datasource") or cfg.get("cluster") or "")
            raw_sql = str(cfg.get("sql") or "")
            raw_stripped = raw_sql.lstrip()
            mode = "es_dsl" if raw_stripped.startswith("{") or raw_stripped.upper().startswith(("GET ", "POST ")) else str(cfg.get("mode") or "es_sql")
            mv = cfg.get("multi_value") if isinstance(cfg.get("multi_value"), dict) else {}
            mv_mode = str(mv.get("mode") or "none")
            list_var = str(mv.get("list_var") or "").strip()
            max_items = min(50, max(1, int(mv.get("max_items") or 20)))
            if mv_mode == "none" or not list_var:
                mv_mode, list_var = _detect_auto_list_var(raw_sql, state)

            raw_mv_val = _get_nested(state.vars, list_var) if list_var else None
            node_env = _resolve_node_time_env(cfg, state)
            q_state = TypedRunState(inputs=state.inputs, env=node_env, nodes=state.nodes, vars=state.vars)
            node_inputs = {
                "datasource": ds_id,
                "mode": mode,
                "bound_vars": _collect_template_inputs([raw_sql], q_state),
                "time_window": {
                    "start_utc": node_env.get("start_utc", ""),
                    "end_utc": node_env.get("end_utc", ""),
                    "start_local": node_env.get("start_local", ""),
                    "end_local": node_env.get("end_local", ""),
                    "source": node_env.get("source", ""),
                    "default_hours": node_env.get("default_hours", ""),
                },
            }
            dialect = "mysql" if mode == "mysql" else "es"
            if mode == "es_dsl":
                if mv_mode == "fanout" and list_var and isinstance(raw_mv_val, list) and len(raw_mv_val) > 0:
                    items = raw_mv_val[:max_items]
                    rendered_list = [
                        str(render_template(raw_sql, TypedRunState(inputs=state.inputs, env=node_env, nodes=state.nodes, vars={**_set_nested_copy(state.vars, list_var, it), "item": it})) or "")
                        for it in items
                    ]
                    query_echo = f"[auto-fanout×{len(items)} on {list_var}] {rendered_list[0]}"
                    batches = await asyncio.gather(*(query_executor(ds_id, mode, q, cfg) for q in rendered_list))
                    rows = [r for batch in batches for r in batch]
                else:
                    query_echo = str(render_template(raw_sql, q_state) or "")
                    logger.debug("[dag] dsl node=%s ds=%s body=%s", node.id, ds_id, redact_text(query_echo[:1500]))
                    rows = await query_executor(ds_id, mode, query_echo, cfg)
            elif mv_mode == "fanout" and list_var and isinstance(raw_mv_val, list) and len(raw_mv_val) > 0:
                items = raw_mv_val[:max_items]
                compiled_batch = [
                    compile_sql_template(
                        raw_sql,
                        TypedRunState(inputs=state.inputs, env=node_env, nodes=state.nodes, vars={**_set_nested_copy(state.vars, list_var, it), "item": it}),
                        dialect=dialect,
                        max_in_values=max_items,
                    )
                    for it in items
                ]
                query_echo = f"[auto-fanout×{len(items)} on {list_var}] {compiled_batch[0][0]}"
                logger.debug("[dag] query fanout×%d node=%s ds=%s sample_sql=%s sample_params=%s", len(items), node.id, ds_id, redact_text(compiled_batch[0][1]), redact_sensitive(compiled_batch[0][2]))
                batches = await asyncio.gather(
                    *(query_executor(ds_id, mode, r_sql, {**cfg, "_sql_compiled": c_sql, "_sql_params": c_params}) for r_sql, c_sql, c_params in compiled_batch)
                )
                rows = [r for batch in batches for r in batch]
            else:
                rendered_sql, compiled_sql, sql_params = compile_sql_template(raw_sql, q_state, dialect=dialect, max_in_values=max_items)
                query_echo = rendered_sql
                logger.debug("[dag] query node=%s ds=%s mode=%s env=%s..%s rendered_sql=%s compiled_sql=%s params=%s", node.id, ds_id, mode, node_env.get("start_utc"), node_env.get("end_utc"), redact_text(rendered_sql), redact_text(compiled_sql), redact_sensitive(sql_params))
                rows = await query_executor(ds_id, mode, rendered_sql, {**cfg, "_sql_compiled": compiled_sql, "_sql_params": sql_params})
            rendered_sql = query_echo

            auto_cols = _auto_export_columns(rows)
            sel_cfg = cfg.get("select") if isinstance(cfg.get("select"), dict) else {}
            sel_strat = str(sel_cfg.get("strategy") or "first")
            det_extracted = _extract_from_rows(rows, cfg.get("extract") or [], cfg.get("outputs") or [])
            llm_extracted = await _extract_llm_fields(rows, cfg.get("extract") or [], llm_executor, select_strategy=sel_strat)
            extracted = {**auto_cols, **det_extracted, **llm_extracted}
            hit_branch = "hit" if len(rows) > 0 else "miss"
            outputs: dict[str, Any] = {"rows": rows, "count": len(rows), "has_hits": len(rows) > 0, "first": rows[0] if rows else None, **extracted}
            for var_k, expr in (cfg.get("bind_vars") or {}).items():
                state.set_var(str(var_k), render_template(expr, state) if isinstance(expr, str) and "{{" in expr else outputs.get(str(expr)))
            for k, v in extracted.items():
                if v is not None:
                    state.set_var(k, v)
            state.set_node_output(node.id, outputs)
            node_inputs["query"] = rendered_sql
            elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
            logger.debug("[dag] <- query node=%s hits=%d elapsed=%.1fms extracted_keys=%s", node.id, len(rows), elapsed_ms, list(extracted.keys()))
            trace_out = {"count": len(rows), "has_hits": len(rows) > 0, "first": outputs["first"], "rows_preview": rows[:5], **extracted}
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", elapsed_ms, hit_count=len(rows), query_echo=rendered_sql, outputs=trace_out, branch_taken=hit_branch, inputs=node_inputs)

        if node.type == "transform":
            assign_cfg = cfg.get("assignments") or {}
            vrules_cfg = cfg.get("verify_rules") or []
            ref_texts = list(assign_cfg.values()) + [x for vr in vrules_cfg if isinstance(vr, dict) for x in (vr.get("left"), vr.get("right"))]
            node_inputs = _collect_template_inputs(ref_texts, state)
            outputs = {}
            for k, tmpl in assign_cfg.items():
                val = render_template(tmpl, state)
                outputs[str(k)] = val
                state.set_var(str(k), val)
            verifications = []
            for vr in vrules_cfg:
                passed = _eval_clause(vr, state)
                verifications.append({"label": vr.get("label") or vr.get("left"), "passed": passed})
            if verifications:
                outputs["verifications"] = verifications
                outputs["all_passed"] = all(v["passed"] for v in verifications)
            state.set_node_output(node.id, outputs)
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", round((time.perf_counter() - started) * 1000, 1), outputs=outputs, inputs=node_inputs)

        if node.type == "branch":
            clauses = [c for grp in (cfg.get("all") or [], cfg.get("any") or []) for c in grp if isinstance(c, dict)]
            node_inputs = _collect_template_inputs([x for c in clauses for x in (c.get("left"), c.get("right"))], state)
            passed = _eval_condition(cfg, state)
            branch_taken = "true" if passed else "false"
            outputs = {"matched": passed, "branch": branch_taken}
            state.set_node_output(node.id, outputs)
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", round((time.perf_counter() - started) * 1000, 1), outputs=outputs, branch_taken=branch_taken, inputs=node_inputs)

        if node.type == "for_each":
            items_expr = str(cfg.get("items_expr") or "")
            node_inputs = {"items_expr": items_expr, **_collect_template_inputs([items_expr], state), "max_items": int(cfg.get("max_items", 20))}
            raw_items = render_template(items_expr, state)
            items = raw_items if isinstance(raw_items, list) else ([raw_items] if raw_items not in (None, "") else [])
            capped = items[: int(cfg.get("max_items", 20))]
            outputs = {"items": capped, "count": len(capped)}
            state.set_node_output(node.id, outputs)
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", round((time.perf_counter() - started) * 1000, 1), hit_count=len(capped), outputs=outputs, inputs=node_inputs)

        if node.type == "llm":
            compact_nodes = {
                nid: {k: v for k, v in nout.items() if k != "rows"}
                for nid, nout in state.nodes.items()
                if isinstance(nout, dict)
            }
            bb = {k: v for k, v in state.vars.items() if k not in {"raw_text", "complaint_text", "message"}}
            llm_vars = {
                **state.vars,
                "traces": state.vars.get("traces") or json.dumps(compact_nodes, ensure_ascii=False, default=str)[:4000],
                "blackboard": state.vars.get("blackboard") or json.dumps(bb, ensure_ascii=False, default=str)[:4000],
                "findings": state.vars.get("findings") or json.dumps(
                    {nid: {"count": v.get("count"), "all_passed": v.get("all_passed"), "verifications": v.get("verifications")}
                     for nid, v in compact_nodes.items() if "count" in v or "verifications" in v},
                    ensure_ascii=False, default=str,
                ),
            }
            llm_state = TypedRunState(inputs=state.inputs, env=state.env, nodes=state.nodes, vars=llm_vars)
            output_mode = str(cfg.get("output_mode") or "llm").strip().lower()
            raw_usr = cfg.get("user_prompt")
            if output_mode == "template":
                tmpl_src = raw_usr if raw_usr is not None else cfg.get("template") or ""
                node_inputs = {"output_mode": "template", **_collect_template_inputs([str(tmpl_src)], llm_state)}
                rendered = render_template(tmpl_src, llm_state)
                text = (str(rendered) if rendered is not None else "").strip()
            else:
                default_sys = (
                    "你是运维客诉自动化排查的最终结论生成器。上游查询与取证已完成，详细步骤与日志会单独展示在查证详情中。\n"
                    "输出铁律：\n"
                    "1. 仅精准输出结论节点要求的核心结论本身（简明、客观、直给，通常 1~3 句话）；\n"
                    "2. 严禁展开排查起因、步骤过程、时间线或复述原始日志；严禁添加「根据排查…」「排查建议」「如有需要请告诉我」等冗余废话与客套；\n"
                    "3. 严禁编造未查到的字段，不要反问用户。\n"
                    f"客诉原文：{state.inputs.get('complaint_text') or ''}\n"
                    f"已查证变量：{json.dumps(bb, ensure_ascii=False, default=str)[:1500]}"
                )
                sys_p = str(render_template(cfg.get("system_prompt") or default_sys, llm_state))
                usr_p = (
                    str(render_template(raw_usr, llm_state))
                    if raw_usr
                    else f"请基于以下查证变量，用一句话直接输出最终排查结论：\n{json.dumps(bb, ensure_ascii=False, default=str)[:3000]}"
                )
                profile_name = str(cfg.get("profile") or "reasoning")
                ref_vars = _collect_template_inputs([str(cfg.get("system_prompt") or ""), str(raw_usr or "")], llm_state)
                node_inputs = {"output_mode": "llm", "profile": profile_name, "evidence_vars": ref_vars or bb, "user_prompt": usr_p}
                text = await llm_executor(sys_p, usr_p, profile_name) if llm_executor else f"[LLM 总结预览] 变量: {state.vars}"
            out_var = str(cfg.get("output_var") or "conclusion")
            outputs = {"output_var": out_var, "text": text}
            state.set_var(out_var, text)
            state.set_node_output(node.id, outputs)
            return NodeTrace(node.id, node.type, node.label or node.id, "completed", round((time.perf_counter() - started) * 1000, 1), outputs=outputs, inputs=node_inputs)

        raise ValueError(f"不支持的节点类型: {node.type}")
    except Exception as exc:  # noqa: BLE001
        elapsed_ms = round((time.perf_counter() - started) * 1000, 1)
        logger.error("[dag] <- node=%s (%s) FAILED elapsed=%.1fms query=%s err=%s: %s", node.id, node.type, elapsed_ms, redact_text(query_echo[:1000]), type(exc).__name__, redact_text(str(exc)))
        err_inputs = {**node_inputs, **({"query": query_echo} if query_echo and "query" not in node_inputs else {})}
        return NodeTrace(node.id, node.type, node.label or node.id, "failed", elapsed_ms, query_echo=query_echo, error=f"{type(exc).__name__}: {exc}", inputs=err_inputs)


def _trace_to_step_dict(t: NodeTrace) -> dict[str, Any]:
    return {
        "node_id": t.node_id,
        "label": t.label,
        "type": t.node_type,
        "status": t.status,
        "latency_ms": t.latency_ms,
        "hit_count": t.hit_count,
        "query": t.query_echo,
        "error": t.error,
    }


async def run_dag(
    graph: PlaybookGraph,
    *,
    inputs: dict[str, Any],
    query_executor: QueryExecutorFn,
    llm_executor: LlmExecutorFn | None = None,
    mapping_lookup: Callable[[str, str], Any] | None = None,
    cancel_check: Callable[[], Awaitable[bool]] | None = None,
    precomputed_nodes: dict[str, dict[str, Any]] | None = None,
    on_progress: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> DagRunResult:
    started = time.perf_counter()
    issues = validate_graph(graph)
    if issues:
        raise ValueError("；".join(issues))

    default_hours = resolve_graph_default_hours(graph)
    tw = parse_time_window(str(inputs.get("complaint_text") or inputs.get("message") or ""), default_hours=default_hours)
    tw["default_hours"] = str(default_hours)
    state = TypedRunState(inputs=dict(inputs), env=tw)
    for k, v in inputs.items():
        state.set_var(k, v)
    state.set_var("entities", {k: v for k, v in inputs.items() if k not in {"complaint_text", "message"}})
    precomp = precomputed_nodes or {}
    from app.domains.es_ops.profile_compiler import _infer_required_input_groups, infer_graph_slot_specs

    graph_slot_specs = infer_graph_slot_specs(graph)
    req_input_groups = _infer_required_input_groups(graph)

    nodes_by_id = {n.id: n for n in graph.nodes}
    in_edges: dict[str, list[DagEdge]] = defaultdict(list)
    out_edges: dict[str, list[DagEdge]] = defaultdict(list)
    for e in graph.edges:
        in_edges[e.target].append(e)
        out_edges[e.source].append(e)

    pending = set(nodes_by_id.keys())
    completed: dict[str, NodeTrace] = {}
    active_edges: set[tuple[str, str]] = set()
    traces: list[NodeTrace] = []
    final_report = ""

    async def _notify_progress(
        phase: str,
        batch_steps: list[dict[str, Any]] | None = None,
        running_nodes: list[dict[str, Any]] | None = None,
    ) -> None:
        if on_progress is None:
            return
        steps_snapshot = [_trace_to_step_dict(t) for t in traces]
        if batch_steps:
            steps_snapshot.extend(batch_steps)
        try:
            await on_progress({
                "phase": phase,
                "running_nodes": running_nodes or [],
                "steps": steps_snapshot,
                "vars": dict(state.vars),
                "total_ms": round((time.perf_counter() - started) * 1000, 1),
            })
        except Exception as exc:  # noqa: BLE001
            logger.warning("DAG on_progress callback failed: %s", exc)

    while pending:
        if cancel_check and await cancel_check():
            return DagRunResult("cancelled", state, traces, final_report, total_ms=round((time.perf_counter() - started) * 1000, 1))
        ready = [nid for nid in pending if all(e.source in completed for e in in_edges[nid])]
        if not ready:
            break
        run_batch: list[DagNode] = []
        skipped_in_round = False
        for nid in ready:
            pending.remove(nid)
            incoming = in_edges[nid]
            if incoming and not any((e.source, e.target) in active_edges for e in incoming):
                tr = NodeTrace(nid, nodes_by_id[nid].type, nodes_by_id[nid].label or nid, "skipped")
                completed[nid] = tr
                traces.append(tr)
                skipped_in_round = True
            else:
                run_batch.append(nodes_by_id[nid])

        if not run_batch:
            if skipped_in_round:
                await _notify_progress("node_done")
            continue

        batch_order = [n.id for n in run_batch]
        batch_live: dict[str, dict[str, Any]] = {
            n.id: {
                "node_id": n.id,
                "label": n.label or n.id,
                "type": n.type,
                "status": "running",
                "latency_ms": 0.0,
                "hit_count": 0,
                "query": "",
                "error": "",
            }
            for n in run_batch
        }
        await _notify_progress(
            "node_start",
            batch_steps=[batch_live[nid] for nid in batch_order],
            running_nodes=[{"node_id": n.id, "label": n.label or n.id, "type": n.type} for n in run_batch],
        )

        async def _run_or_reuse(n: DagNode) -> NodeTrace:
            cached = precomp.get(n.id)
            if cached and isinstance(cached.get("trace"), NodeTrace):
                if isinstance(cached.get("env"), dict):
                    state.env.update(cached["env"])
                if isinstance(cached.get("vars"), dict):
                    state.vars.update(cached["vars"])
                node_out = dict(cached["node_output"]) if isinstance(cached.get("node_output"), dict) else cached.get("node_output")
                tr = cached["trace"]
                if n.type == "query" and isinstance(node_out, dict) and isinstance(node_out.get("rows"), list) and llm_executor is not None:
                    sel_cfg = (n.config or {}).get("select") if isinstance((n.config or {}).get("select"), dict) else {}
                    llm_ext = await _extract_llm_fields(
                        node_out["rows"], (n.config or {}).get("extract") or [], llm_executor,
                        select_strategy=str(sel_cfg.get("strategy") or "first"),
                    )
                    if llm_ext:
                        node_out.update(llm_ext)
                        for k, v in llm_ext.items():
                            state.set_var(k, v)
                        tr = NodeTrace(
                            tr.node_id, tr.node_type, tr.label, tr.status, tr.latency_ms,
                            tr.hit_count, tr.query_echo, {**tr.outputs, **llm_ext}, tr.branch_taken, tr.error,
                            inputs=tr.inputs,
                        )
                if "node_output" in cached:
                    state.set_node_output(n.id, node_out)
            else:
                tr = await execute_single_node(
                    n, state, query_executor=query_executor, llm_executor=llm_executor,
                    mapping_lookup=mapping_lookup, graph_slot_specs=graph_slot_specs,
                    required_input_groups=req_input_groups,
                )
            batch_live[n.id] = _trace_to_step_dict(tr)
            still_running = [
                {"node_id": batch_live[nid]["node_id"], "label": batch_live[nid]["label"], "type": batch_live[nid]["type"]}
                for nid in batch_order
                if batch_live[nid]["status"] == "running"
            ]
            await _notify_progress(
                "node_done",
                batch_steps=[batch_live[nid] for nid in batch_order],
                running_nodes=still_running,
            )
            return tr

        batch_traces = await asyncio.gather(*(_run_or_reuse(n) for n in run_batch))
        for node, tr in zip(run_batch, batch_traces):
            completed[node.id] = tr
            traces.append(tr)
            if tr.status == "completed":
                if node.type == "llm" and tr.outputs.get("text"):
                    final_report = str(tr.outputs["text"])
                eligible_edges: list[DagEdge] = []
                for e in out_edges[node.id]:
                    handle_ok = True
                    if node.type == "branch":
                        handle_ok = e.source_handle == tr.branch_taken
                    elif node.type == "query" and e.source_handle in {"hit", "miss"}:
                        handle_ok = e.source_handle == tr.branch_taken
                    if handle_ok:
                        eligible_edges.append(e)

                else_edges = [e for e in eligible_edges if isinstance(e.condition, dict) and e.condition.get("else") is True]
                cond_edges = [e for e in eligible_edges if e not in else_edges and _has_active_condition(e.condition)]
                always_edges = [e for e in eligible_edges if e not in else_edges and not _has_active_condition(e.condition)]

                for e in always_edges:
                    active_edges.add((e.source, e.target))
                any_cond_matched = False
                for e in cond_edges:
                    if _eval_condition(e.condition or {}, state):
                        active_edges.add((e.source, e.target))
                        any_cond_matched = True
                if else_edges and not any_cond_matched:
                    for e in else_edges:
                        active_edges.add((e.source, e.target))

    timeline = [_trace_to_step_dict(t) for t in traces]
    overall = "failed" if any(t.status == "failed" for t in traces) else "completed"
    return DagRunResult(overall, state, traces, final_report, timeline, round((time.perf_counter() - started) * 1000, 1))


_PROBE_ERROR_RE = re.compile(
    r"(?:ERROR|FATAL|Exception|Timeout|Refused|failed|失败|异常|超时|拒绝|错误)",
    re.IGNORECASE,
)


def _detect_error_in_rows(rows: list[dict[str, Any]]) -> bool:
    for row in rows[:20]:
        if not isinstance(row, dict):
            continue
        lvl = str(row.get("level") or row.get("log_level") or "").upper()
        if lvl in {"ERROR", "FATAL", "WARN", "WARNING"}:
            return True
        rc = str(row.get("respCd") or row.get("resp_cd") or row.get("errCode") or row.get("error_code") or "").strip()
        if rc and rc not in {"00", "0000", "0", "200", "OK", "SUCCESS"}:
            return True
        if _PROBE_ERROR_RE.search(str(row.get("message") or row.get("msg") or "")):
            return True
    return False


async def execute_probe_subgraph(
    graph: PlaybookGraph,
    entry_probe_plan: dict[str, Any],
    *,
    inputs: dict[str, Any],
    query_executor: QueryExecutorFn,
    mapping_lookup: Callable[[str, str], Any] | None = None,
    max_rows: int = 20,
    timeout_seconds: float = 30.0,
) -> dict[str, Any]:
    """Execute minimal read-only entry chain up to first query node; return reusable precomputed cache."""
    started = time.perf_counter()
    node_ids: list[str] = list(entry_probe_plan.get("node_ids") or [])
    first_qid = str(entry_probe_plan.get("first_query_node_id") or "")
    nodes_by_id = {n.id: n for n in graph.nodes}
    default_hours = resolve_graph_default_hours(graph)
    effective_hours = resolve_entry_probe_default_hours(graph, nodes_by_id.get(first_qid))
    if not node_ids or first_qid not in nodes_by_id:
        return {"ok": False, "hit_count": 0, "error_hit": False, "sample_snippet": "", "default_hours": effective_hours, "latency_ms": 0.0, "error": "探针计划不可用", "precomputed_nodes": {}}

    tw = parse_time_window(str(inputs.get("complaint_text") or inputs.get("message") or ""), default_hours=default_hours)
    tw["default_hours"] = str(default_hours)
    state = TypedRunState(inputs=dict(inputs), env=tw)
    for k, v in inputs.items():
        state.set_var(k, v)

    async def _bounded_exec(ds_id: str, mode: str, query_text: str, cfg: dict[str, Any]) -> list[dict[str, Any]]:
        probe_cfg = {**cfg, "max_rows": min(int(cfg.get("max_rows") or max_rows), max_rows)}
        return await query_executor(ds_id, mode, query_text, probe_cfg)

    precomputed: dict[str, dict[str, Any]] = {}
    last_trace: NodeTrace | None = None
    try:
        async def _run_chain() -> None:
            nonlocal last_trace
            for nid in node_ids:
                node = nodes_by_id[nid]
                tr = await execute_single_node(node, state, query_executor=_bounded_exec, mapping_lookup=mapping_lookup)
                last_trace = tr
                if tr.status != "completed":
                    raise RuntimeError(tr.error or f"节点 {nid} 执行失败")
                precomputed[nid] = {
                    "trace": tr,
                    "node_output": state.nodes.get(nid),
                    "vars": dict(state.vars),
                    "env": dict(state.env),
                }

        await asyncio.wait_for(_run_chain(), timeout=max(5.0, float(timeout_seconds)))
    except asyncio.TimeoutError:
        return {
            "ok": False, "hit_count": 0, "error_hit": False, "sample_snippet": "",
            "default_hours": effective_hours,
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "error": f"首跳探针超时（>{timeout_seconds:.0f}s）", "precomputed_nodes": {},
        }
    except Exception as exc:  # noqa: BLE001
        return {
            "ok": False, "hit_count": 0, "error_hit": False, "sample_snippet": "",
            "default_hours": effective_hours,
            "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            "error": str(exc)[:200], "precomputed_nodes": {},
        }

    q_out = state.nodes.get(first_qid) or {}
    rows = q_out.get("rows") if isinstance(q_out.get("rows"), list) else []
    snippet = ""
    if rows and isinstance(rows[0], dict):
        snippet = str(rows[0].get("message") or rows[0].get("msg") or rows[0])[:180]
    q_tw = (last_trace.inputs.get("time_window") if last_trace and isinstance(last_trace.inputs, dict) else None) or {}
    actual_tw = {
        k: str(q_tw.get(k) or state.env.get(k) or "")
        for k in ("start_utc", "end_utc", "start_local", "end_local", "source", "default_hours")
    }
    resolved_hours = _coerce_default_hours(actual_tw.get("default_hours"), fallback=effective_hours)
    actual_tw["default_hours"] = str(resolved_hours)
    return {
        "ok": True,
        "hit_count": len(rows),
        "error_hit": _detect_error_in_rows(rows),
        "sample_snippet": snippet,
        "query_echo": last_trace.query_echo if last_trace else "",
        "default_hours": resolved_hours,
        "time_window": actual_tw,
        "latency_ms": round((time.perf_counter() - started) * 1000, 1),
        "error": "",
        "precomputed_nodes": precomputed,
    }
