"""Deterministic entity extraction, PII redaction, and DAG Routing Profile compiler for ES Ops."""
from __future__ import annotations

import json
import re
from collections import defaultdict
from typing import Any

from app.domains.es_ops.dag_engine import (
    DagEdge,
    DagNode,
    PlaybookGraph,
    resolve_entry_probe_default_hours,
)
from app.domains.es_ops.guardrails import parse_time_window
from app.infra.crypto import ID_CARD_RE, PHONE_RE, redact_text

# Universal PII / common display metadata only (NEVER used as a gatekeeper for new playbook fields).
ENTITY_META: dict[str, dict[str, Any]] = {
    "phone": {"label": "用户手机号", "hint": "11 位大陆手机号"},
    "idCard": {"label": "身份证号", "hint": "18 位身份证号（系统将自动脱敏）"},
    "id_card": {"label": "身份证号", "hint": "18 位身份证号（系统将自动脱敏）"},
    "card_no": {"label": "银行卡号", "hint": "银行卡号（系统将自动脱敏）"},
    "merchant_orderid": {"label": "商户订单号", "hint": "商户侧交易订单号", "aliases": ["订单号", "商户订单"]},
    "invoice": {"label": "发票号 / 发票代码", "hint": "发票号码或发票代码", "aliases": ["发票号码", "发票编号"]},
    "customerName": {"label": "客户姓名", "hint": "消费者或客户姓名"},
    "couponName": {"label": "补贴品类 / 券名称", "hint": "补贴品类或优惠券名称"},
    "event_time": {"label": "发生时间", "hint": "如 昨天 14:20 或 2026-11-24 14:20"},
}

# Only universal PII formats (for redaction & timezone math) — NO per-business-field regex enumeration!
_INPUT_REF_RE = re.compile(r"\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_]*)\b")
_VAR_REF_RE = re.compile(r"\{\{\s*vars\.(?:entities\.)?([a-zA-Z_][a-zA-Z0-9_]*)\b")
_ENTITY_REF_RE = re.compile(r"\{\{\s*vars\.entities\.([a-zA-Z_][a-zA-Z0-9_]*)\b")
_OR_ENTITY_RE = re.compile(
    r"\{\{\s*(?:vars\.entities\.|inputs\.)([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}(?:(?!(?<=[\s)])AND(?=[\s(]))[^;]){0,140}?(?<=[\s)])OR(?=[\s(])(?:(?!(?<=[\s)])AND(?=[\s(]))[^;]){0,140}?\{\{\s*(?:vars\.entities\.|inputs\.)([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}",
    re.IGNORECASE,
)
_SQL_FROM_RE = re.compile(r"\bFROM\s+[\"`']?([a-zA-Z0-9_.*:-]+)[\"`']?", re.IGNORECASE)
_SQL_LIT_RE = re.compile(r"['\"]([A-Za-z0-9_./:-]{4,40})['\"]")
_META_INPUT_KEYS = {"complaint_text", "message", "business_system", "raw_text", "time_window"}


def extract_deterministic_entities(
    complaint_text: str,
    extra_inputs: dict[str, Any] | None = None,
    *,
    default_hours: int = 24,
) -> dict[str, Any]:
    """Extract only universal PII formats (phone / id_card) + Asia/Shanghai->UTC time window + explicit inputs.

    Business-specific fields (e.g. sn, imei, merchant_orderid, invoice, batch_no) are NEVER enumerated here;
    they are bound dynamically from each playbook's compiled schema via LLM slot binding + grounding validation.
    """
    text = (complaint_text or "").strip()
    entities: dict[str, Any] = {}
    m_ph = PHONE_RE.search(text)
    if m_ph:
        entities["phone"] = m_ph.group(1)
    m_id = ID_CARD_RE.search(text)
    if m_id:
        entities["id_card"] = m_id.group(1)
        entities["idCard"] = m_id.group(1)

    tw = parse_time_window(text, default_hours=default_hours)
    tw["default_hours"] = str(default_hours)
    entities["time_window"] = tw
    if tw.get("source") not in {"default", "default_lookback"}:
        entities["event_time"] = tw.get("start_local", "")
        entities["eventDate"] = tw.get("start_local", "")

    for k, v in (extra_inputs or {}).items():
        if v not in (None, "", []):
            entities[str(k)] = v
    if "idCard" in entities and "id_card" not in entities:
        entities["id_card"] = entities["idCard"]
    if "id_card" in entities and "idCard" not in entities:
        entities["idCard"] = entities["id_card"]
    return entities


def redact_complaint_text(text: str) -> str:
    return redact_text(text or "")[:600]


def redact_entities(entities: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in entities.items():
        if k in {"phone", "id_card", "idCard", "card_no"} and isinstance(v, str) and len(v) >= 7:
            out[k] = f"{v[:3]}****{v[-4:]}"
        else:
            out[k] = v
    return out


def _walk_strings(obj: Any) -> list[str]:
    if isinstance(obj, str):
        return [obj]
    if isinstance(obj, dict):
        return [s for v in obj.values() for s in _walk_strings(v)]
    if isinstance(obj, list):
        return [s for v in obj for s in _walk_strings(v)]
    return []


def _infer_required_input_groups(graph: PlaybookGraph) -> list[list[str]]:
    # 1. Explicit AND/OR anchor groups declared on intake node
    for n in graph.nodes:
        if n.type == "intake":
            raw_groups = (n.config or {}).get("required_input_groups")
            if isinstance(raw_groups, list) and raw_groups:
                cleaned = [
                    [str(k).strip() for k in grp if str(k).strip() and str(k).strip() not in _META_INPUT_KEYS]
                    for grp in raw_groups if isinstance(grp, list)
                ]
                cleaned = [g for g in cleaned if g]
                if cleaned:
                    return cleaned

    # 2. Auto-infer from {{ inputs.xxx }} and {{ vars.entities.xxx }} across the whole graph
    seen: list[str] = []
    produced_vars: set[str] = set()
    mapping_target_to_source: dict[str, str] = {}
    or_pairs: list[tuple[str, str]] = []
    for n in graph.nodes:
        cfg = n.config or {}
        if n.type == "intake":
            for mp in cfg.get("mappings") or []:
                if isinstance(mp, dict) and mp.get("source") and mp.get("target"):
                    mapping_target_to_source[str(mp["target"]).strip()] = str(mp["source"]).strip()
        elif n.type == "transform":
            produced_vars.update(str(k) for k in (cfg.get("assignments") or {}).keys())
        elif n.type == "query":
            for ex in cfg.get("extract") or []:
                if isinstance(ex, dict) and ex.get("key"):
                    produced_vars.add(str(ex["key"]))
            for o in cfg.get("outputs") or []:
                if isinstance(o, dict) and o.get("name"):
                    produced_vars.add(str(o["name"]))
            sql_txt = str(cfg.get("sql") or "")
            for om in _OR_ENTITY_RE.finditer(sql_txt):
                a, b = om.group(1), om.group(2)
                if a != b and (a, b) not in or_pairs:
                    or_pairs.append((a, b))
        for txt in _walk_strings(cfg):
            for m in _INPUT_REF_RE.finditer(txt):
                k = m.group(1)
                if k not in _META_INPUT_KEYS and k not in seen:
                    seen.append(k)
            for m in _ENTITY_REF_RE.finditer(txt):
                k = mapping_target_to_source.get(m.group(1), m.group(1))
                if k not in _META_INPUT_KEYS and k not in seen:
                    seen.append(k)

    # 3. Also catch known entity keys referenced via {{ vars.phone }} before any query produces them
    if not seen:
        for n in graph.nodes:
            if n.type in {"transform", "query"}:
                for txt in _walk_strings(n.config or {}):
                    for m in _VAR_REF_RE.finditer(txt):
                        k = mapping_target_to_source.get(m.group(1), m.group(1))
                        if k in ENTITY_META and k not in produced_vars and k not in seen:
                            seen.append(k)
    if not seen:
        return []
    # Expand detected OR anchor pair (e.g. merchant_orderid OR invoice) into two alternative groups
    for a, b in or_pairs:
        a_m, b_m = mapping_target_to_source.get(a, a), mapping_target_to_source.get(b, b)
        if a_m in seen and b_m in seen:
            base = [k for k in seen if k not in {a_m, b_m}]
            return [[*base, a_m], [*base, b_m]]
    return [seen]


def _compile_entry_probe_plan(graph: PlaybookGraph) -> dict[str, Any]:
    nodes_by_id = {n.id: n for n in graph.nodes}
    in_edges: dict[str, list[DagEdge]] = defaultdict(list)
    out_edges: dict[str, list[DagEdge]] = defaultdict(list)
    for e in graph.edges:
        in_edges[e.target].append(e)
        out_edges[e.source].append(e)

    roots = [n.id for n in graph.nodes if not in_edges[n.id]]
    queue = list(roots)
    visited: set[str] = set()
    first_query: DagNode | None = None
    while queue:
        nid = queue.pop(0)
        if nid in visited:
            continue
        visited.add(nid)
        node = nodes_by_id.get(nid)
        if node is None:
            continue
        if node.type == "query":
            first_query = node
            break
        if node.type in {"intake", "transform", "for_each"}:
            for e in out_edges[nid]:
                if e.target not in visited:
                    queue.append(e.target)

    if first_query is None:
        return {"probe_ready": False, "node_ids": [], "first_query_node_id": "", "datasource_id": "", "reason": "未找到入口查询节点"}

    cfg = first_query.config or {}
    ds_id = str(cfg.get("datasource") or cfg.get("cluster") or "").strip()
    sql = str(cfg.get("sql") or "").strip()
    if not ds_id or not sql:
        return {"probe_ready": False, "node_ids": [], "first_query_node_id": first_query.id, "datasource_id": ds_id, "reason": "首跳查询节点缺少数据源或 SQL"}

    # Collect minimal ancestor chain up to first_query (must not depend on another query/llm)
    ancestors: set[str] = {first_query.id}
    stack = [first_query.id]
    while stack:
        cur = stack.pop()
        for e in in_edges[cur]:
            src = e.source
            if src not in ancestors:
                if src in nodes_by_id and nodes_by_id[src].type in {"query", "llm", "branch"}:
                    return {"probe_ready": False, "node_ids": [], "first_query_node_id": first_query.id, "datasource_id": ds_id, "reason": "首跳查询前置存在多跳或分支依赖"}
                ancestors.add(src)
                stack.append(src)

    # Topological order of ancestors
    indeg = {nid: sum(1 for e in in_edges[nid] if e.source in ancestors) for nid in ancestors}
    q = [nid for nid, d in indeg.items() if d == 0]
    ordered: list[str] = []
    while q:
        u = q.pop(0)
        ordered.append(u)
        for e in out_edges[u]:
            if e.target in ancestors:
                indeg[e.target] -= 1
                if indeg[e.target] == 0:
                    q.append(e.target)

    return {
        "probe_ready": True,
        "node_ids": ordered,
        "first_query_node_id": first_query.id,
        "first_query_label": first_query.label or first_query.id,
        "datasource_id": ds_id,
        "default_hours": resolve_entry_probe_default_hours(graph, first_query),
        "reason": "",
    }


def compile_routing_profile(graph: PlaybookGraph) -> dict[str, Any]:
    """Deterministically compile routing metadata from a playbook's Single Graph IR."""
    groups = _infer_required_input_groups(graph)
    all_keys: list[str] = []
    for g in groups:
        for k in g:
            if k not in all_keys:
                all_keys.append(k)
    param_specs = [
        {"key": k, "label": (ENTITY_META.get(k) or {}).get("label", k), "hint": (ENTITY_META.get(k) or {}).get("hint", "")}
        for k in all_keys
    ]

    datasources: list[str] = []
    indices: list[str] = []
    literals: list[str] = []
    for n in graph.nodes:
        if n.type != "query":
            continue
        cfg = n.config or {}
        ds = str(cfg.get("datasource") or cfg.get("cluster") or "").strip()
        if ds and ds not in datasources:
            datasources.append(ds)
        idx = str(cfg.get("index") or "").strip()
        if idx and idx not in indices:
            indices.append(idx)
        sql = str(cfg.get("sql") or "")
        for m in _SQL_FROM_RE.finditer(sql):
            tbl = m.group(1).strip()
            if tbl and tbl not in indices:
                indices.append(tbl)
        for m in _SQL_LIT_RE.finditer(sql):
            lit = m.group(1).strip()
            if "{{" not in lit and not lit.startswith("@") and lit not in literals and len(literals) < 20:
                literals.append(lit)

    return {
        "required_input_groups": groups,
        "param_specs": param_specs,
        "entry_probe_plan": _compile_entry_probe_plan(graph),
        "indexed_hints": {"datasources": datasources, "indices": indices, "literals": literals},
    }


def ensure_routing_profile(graph_data: dict[str, Any] | PlaybookGraph, stored_profile: Any) -> dict[str, Any]:
    """Return cached routing_profile when up-to-date, else recompile (auto-upgrades legacy plans lacking default_hours)."""
    if isinstance(stored_profile, dict) and "required_input_groups" in stored_profile:
        ep = stored_profile.get("entry_probe_plan")
        if isinstance(ep, dict) and (not ep.get("probe_ready") or ep.get("default_hours") is not None):
            return stored_profile
    graph = graph_data if isinstance(graph_data, PlaybookGraph) else PlaybookGraph.model_validate(graph_data or {})
    return compile_routing_profile(graph)


def _norm_ground(s: str) -> str:
    return re.sub(r"[\s-]+", "", s).lower()


def is_grounded_value(
    val: Any,
    complaint_text: str,
    extra_inputs: dict[str, Any] | None = None,
) -> bool:
    """Anti-hallucination guard: every extracted slot value must literally appear in user input."""
    if val is None:
        return False
    if isinstance(val, list):
        return bool(val) and all(is_grounded_value(x, complaint_text, extra_inputs) for x in val)
    s = str(val).strip()
    if not s or len(s) > 200:
        return False
    norm_s = _norm_ground(s)
    if not norm_s:
        return False
    if norm_s in _norm_ground(complaint_text or ""):
        return True
    for ev in (extra_inputs or {}).values():
        if ev is not None and norm_s == _norm_ground(str(ev)):
            return True
    return False


def filter_grounded_slots(
    raw_slots: Any,
    allowed_keys: set[str],
    complaint_text: str,
    extra_inputs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Keep only schema-declared keys whose values pass deterministic grounding verification."""
    if not isinstance(raw_slots, dict):
        return {}
    out: dict[str, Any] = {}
    for k, v in raw_slots.items():
        ks = str(k).strip()
        if not ks or ks in _META_INPUT_KEYS or (allowed_keys and ks not in allowed_keys):
            continue
        if is_grounded_value(v, complaint_text, extra_inputs):
            out[ks] = v.strip() if isinstance(v, str) else v
    return out


def infer_graph_slot_specs(graph: PlaybookGraph) -> list[dict[str, str]]:
    """Collect every non-mapped entity/input slot referenced anywhere in a playbook graph."""
    mapped_targets: set[str] = set()
    custom_labels: dict[str, str] = {}
    for n in graph.nodes:
        if n.type == "intake":
            cfg = n.config or {}
            for mp in cfg.get("mappings") or []:
                if isinstance(mp, dict) and mp.get("target"):
                    mapped_targets.add(str(mp["target"]).strip())
            for k, v in (cfg.get("param_labels") or {}).items():
                custom_labels[str(k)] = str(v)
    seen: list[str] = []
    any_entity_re = re.compile(r"\{\{\s*(?:vars\.)?entities\.([a-zA-Z_][a-zA-Z0-9_]*)\b")
    for n in graph.nodes:
        for txt in _walk_strings(n.config or {}):
            for pat in (any_entity_re, _INPUT_REF_RE):
                for m in pat.finditer(txt):
                    k = m.group(1)
                    if k not in _META_INPUT_KEYS and k not in mapped_targets and k not in {"eventDate", "event_time"} and k not in seen:
                        seen.append(k)
    return [
        {
            "key": k,
            "label": custom_labels.get(k) or (ENTITY_META.get(k) or {}).get("label") or k,
            "hint": (ENTITY_META.get(k) or {}).get("hint") or "",
        }
        for k in seen
    ]


def format_required_groups_text(
    groups: list[list[str]] | list[list[dict[str, str]]],
    param_specs: list[dict[str, str]] | None = None,
) -> str:
    """Render OR-of-AND required_input_groups into an unambiguous Chinese rule string."""
    if not groups:
        return ""
    spec_labels = {
        str(s.get("key")): str(s.get("label") or s.get("key"))
        for s in (param_specs or [])
        if isinstance(s, dict) and s.get("key")
    }
    rendered_groups: list[str] = []
    for grp in groups:
        labels: list[str] = []
        for item in grp:
            if isinstance(item, dict):
                lbl = str(item.get("label") or item.get("key") or "").strip()
            else:
                k = str(item).strip()
                lbl = spec_labels.get(k) or str((ENTITY_META.get(k) or {}).get("label") or k)
            if lbl:
                labels.append(lbl)
        if labels:
            rendered_groups.append(" + ".join(labels))
    if not rendered_groups:
        return ""
    if len(rendered_groups) == 1:
        return f"必填：{rendered_groups[0]}"
    return "满足以下任意一组即可（任选其一，无需全部提供）：" + " 或 ".join(f"[{g}]" for g in rendered_groups)


def extract_slots_by_schema_fallback(text: str, specs: list[dict[str, str]]) -> dict[str, str]:
    """Zero-enum offline fallback: match only literal key/label tokens declared by the playbook schema."""
    found: dict[str, str] = {}
    if not text or not specs:
        return found
    for sp in specs:
        key = str(sp.get("key") or "").strip()
        if not key:
            continue
        tokens = [t.strip() for t in re.split(r"[/、|,，]+", str(sp.get("label") or "")) if len(t.strip()) >= 2]
        for alias in (ENTITY_META.get(key) or {}).get("aliases") or []:
            a = str(alias).strip()
            if len(a) >= 2 and a not in tokens:
                tokens.append(a)
        if key not in tokens:
            tokens.append(key)
        # Try longer tokens first so "商户订单号" / "发票号码" win before shorter substrings
        tokens.sort(key=len, reverse=True)
        for tok in tokens:
            m = re.search(rf"{re.escape(tok)}[\s：:=【\[（(「“\"'`]+([A-Za-z0-9_-]{{3,48}})", text, re.IGNORECASE)
            if m:
                found[key] = m.group(1).strip()
                break
    return found


async def extract_slots_with_llm(
    complaint_text: str,
    missing_specs: list[dict[str, str]],
    llm_executor: Any,
    extra_inputs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Schema-driven LLM slot extractor with strict grounding guard (used by direct DAG intake runs)."""
    if not complaint_text or not missing_specs or llm_executor is None:
        return {}
    sys_p = (
        "你是结构化参数提取器。根据给定的目标字段 Schema，从用户原文中精准抽取对应值并严格输出 JSON 对象。"
        "每个值必须是原文中真实出现的子串（不要编造、不要推测）；原文中未提供的字段不要输出或置为 null。"
    )
    usr_p = json.dumps({"schema": missing_specs, "text": complaint_text[:4000]}, ensure_ascii=False)
    try:
        raw = await llm_executor(sys_p, usr_p, "fast")
    except Exception:  # noqa: BLE001
        return {}
    from app.agent_sdk.llm import extract_json_object

    obj = extract_json_object(raw)
    if not obj:
        return {}
    allowed = {str(s["key"]) for s in missing_specs if s.get("key")}
    return filter_grounded_slots(obj, allowed, complaint_text, extra_inputs)
