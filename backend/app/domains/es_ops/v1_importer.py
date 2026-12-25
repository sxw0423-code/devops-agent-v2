"""Lossless V1 Forensic Playbook JSON -> V2 ES Ops Single Graph IR converter."""
from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from app.domains.es_ops.dag_engine import DagEdge, DagNode, PlaybookGraph

_V1_SINGLE_BRACE_RE = re.compile(r"(?<!\{)\{([a-zA-Z_][a-zA-Z0-9_.]*)\??\}(?!\})")


def convert_v1_template(text: str | None) -> str:
    if not text:
        return ""
    out = text.replace("{{time_start}}", "{{ env.start_utc }}").replace("{{time_end}}", "{{ env.end_utc }}")
    out = _V1_SINGLE_BRACE_RE.sub(r"{{ vars.\1 }}", out)
    return out


def _collect_v1_outputs(step: dict[str, Any]) -> list[dict[str, Any]]:
    """Collect V1 outputs + legacy bind / outputs_blackboard losslessly."""
    seen: set[str] = set()
    merged: list[dict[str, Any]] = []
    for item in step.get("outputs") or []:
        if isinstance(item, dict) and item.get("name"):
            name = str(item["name"]).strip()
            if name and name not in seen:
                seen.add(name)
                merged.append({
                    "name": name,
                    "type": str(item.get("type") or "string"),
                    "description": str(item.get("description") or ""),
                })
        elif isinstance(item, str) and item.strip() and item.strip() not in seen:
            seen.add(item.strip())
            merged.append({"name": item.strip(), "type": "string", "description": ""})
    for key in [*(step.get("bind") or []), *(step.get("outputs_blackboard") or [])]:
        k = str(key).strip()
        if k and k not in seen:
            seen.add(k)
            merged.append({"name": k, "type": "string", "description": ""})
    return merged


def _convert_condition_clause(c: dict[str, Any]) -> dict[str, Any]:
    if c.get("source") == "step" and c.get("step_id"):
        metric = str(c.get("metric") or "hit_count")
        v2_field = "count" if metric in {"hit_count", "hits", "count"} else metric
        left = f"{{{{ nodes.{c['step_id']}.{v2_field} }}}}"
    else:
        left = f"{{{{ vars.{c.get('key', '')} }}}}"
    return {"left": left, "op": c.get("op", "exists"), "right": c.get("value")}


def import_v1_playbook(raw: dict[str, Any]) -> dict[str, Any]:
    """Convert a V1 Forensic playbook dict into V2 EsOpsPlaybook payload + migration report."""
    pb_id = str(raw.get("playbook_id") or raw.get("id") or "imported_playbook").strip()
    name = str(raw.get("name") or pb_id).strip()
    description = str(raw.get("description") or "")
    tags = list(raw.get("scene_keywords") or raw.get("tags") or [])
    steps = raw.get("steps") or []

    pos_by_id: dict[str, dict[str, float]] = {}
    v1_graph = raw.get("graph") or {}
    for gn in v1_graph.get("nodes") or []:
        if gn.get("id") and gn.get("x") is not None and gn.get("y") is not None:
            pos_by_id[str(gn["id"])] = {"x": float(gn["x"]), "y": float(gn["y"])}

    edge_branch: dict[tuple[str, str], str] = {}
    edge_label: dict[tuple[str, str], str] = {}
    for ge in v1_graph.get("edges") or []:
        src, tgt = ge.get("source"), ge.get("target")
        if src and tgt:
            if ge.get("branch") in {"true", "false", "hit", "miss"}:
                edge_branch[(str(src), str(tgt))] = str(ge["branch"])
            if ge.get("label"):
                edge_label[(str(src), str(tgt))] = str(ge["label"])

    nodes: list[DagNode] = []
    edges: list[DagEdge] = []
    warnings: list[str] = []
    depth: dict[str, int] = {}
    lane_count: dict[int, int] = defaultdict(int)

    for step in steps:
        sid = str(step.get("id") or f"step_{len(nodes)+1}")
        stype = str(step.get("type") or "search")
        label = str(step.get("name") or sid)
        deps = [str(d) for d in (step.get("depends_on") or [])]

        d_level = max((depth.get(d, 0) + 1 for d in deps), default=0)
        depth[sid] = d_level
        pos = pos_by_id.get(sid) or {"x": float(d_level * 300 + 60), "y": float(lane_count[d_level] * 150 + 60)}
        lane_count[d_level] += 1

        v2_type, cfg = _convert_step(stype, step, warnings)
        nodes.append(DagNode(id=sid, type=v2_type, label=label, position=pos, config=cfg))
        for dep in deps:
            handle = edge_branch.get((dep, sid), "default")
            edges.append(DagEdge(id=f"e_{dep}_{sid}", source=dep, target=sid, source_handle=handle, label=edge_label.get((dep, sid), "")))  # type: ignore[arg-type]

    nodes, edges = _fold_fanout_and_conditions(nodes, edges, warnings)
    node_by_id = {n.id: n for n in nodes}

    # Unify all query hit/miss and transform verify branches onto single-exit (`default`) edge conditions.
    norm_edges: list[DagEdge] = []
    for e in edges:
        src_node = node_by_id.get(e.source)
        lbl = (e.label or "").strip().lower()
        cond = e.condition
        out_label = e.label
        if src_node and src_node.type == "query":
            if e.source_handle in {"true", "hit"} or lbl in {"true", "✓ 命中", "命中", "命中 (hit)"}:
                if not cond:
                    cond = {"all": [{"left": f"{{{{ nodes.{src_node.id}.count }}}}", "op": "gt", "right": 0}], "any": []}
                out_label = out_label or "命中"
            elif e.source_handle in {"false", "miss"} or lbl in {"false", "✗ 未命中", "未命中", "未命中 (miss)"}:
                if not cond:
                    cond = {"all": [{"left": f"{{{{ nodes.{src_node.id}.count }}}}", "op": "eq", "right": 0}], "any": []}
                out_label = out_label or "未命中"
            e = e.model_copy(update={"source_handle": "default", "label": out_label, "condition": cond})
        elif src_node and src_node.type == "transform" and (src_node.config or {}).get("verify_rules"):
            if cond is None and (e.source_handle == "true" or lbl in {"true", "✓ 成功", "成功"}):
                cond = {"all": [{"left": f"{{{{ nodes.{src_node.id}.all_passed }}}}", "op": "eq", "right": "True"}], "any": []}
                out_label = out_label or "核验通过"
            elif cond is None and (e.source_handle == "false" or lbl in {"false", "✗ 失败", "失败"}):
                cond = {"all": [{"left": f"{{{{ nodes.{src_node.id}.all_passed }}}}", "op": "eq", "right": "False"}], "any": []}
                out_label = out_label or "核验不通过"
            e = e.model_copy(update={"source_handle": "default", "label": out_label, "condition": cond})
        norm_edges.append(e)
    edges = norm_edges

    # Preserve V1 route.required_entities into intake.config.required_input_groups
    v1_route = raw.get("route") if isinstance(raw.get("route"), dict) else {}
    req_ents = [str(x).strip() for x in (v1_route.get("required_entities") or []) if str(x).strip()]
    if req_ents:
        for n in nodes:
            if n.type == "intake":
                n.config.setdefault("required_input_groups", [req_ents])
                break

    graph = PlaybookGraph(schema_version=2, nodes=nodes, edges=edges)
    from app.domains.es_ops.profile_compiler import compile_routing_profile

    return {
        "id": pb_id, "name": name, "description": description, "tags": tags,
        "business_system": str(raw.get("business_system") or raw.get("system") or ""),
        "sample_complaints": list(raw.get("sample_complaints") or []),
        "exclude_when": str(raw.get("exclude_when") or ""),
        "probe_enabled": bool(raw.get("probe_enabled", True)),
        "routing_profile": compile_routing_profile(graph),
        "enabled": bool(raw.get("enabled", True)), "graph": graph.model_dump(),
        "migration_warnings": warnings,
    }


_INVERT_OP = {"exists": "not_exists", "not_exists": "exists", "eq": "ne", "ne": "eq", "gt": "lte", "lte": "gt", "lt": "gte", "gte": "lt"}


def _invert_single_cond(cond: dict[str, Any]) -> dict[str, Any] | None:
    all_c, any_c = cond.get("all") or [], cond.get("any") or []
    if len(all_c) == 1 and not any_c and all_c[0].get("op") in _INVERT_OP:
        c = all_c[0]
        return {"all": [{**c, "op": _INVERT_OP[c["op"]]}], "any": []}
    if len(any_c) == 1 and not all_c and any_c[0].get("op") in _INVERT_OP:
        c = any_c[0]
        return {"all": [{**c, "op": _INVERT_OP[c["op"]]}], "any": []}
    return None


def _fold_fanout_and_conditions(nodes: list[DagNode], edges: list[DagEdge], warnings: list[str]) -> tuple[list[DagNode], list[DagEdge]]:
    """Collapse redundant V1 fanout -> query.multi_value and V1 condition -> edge guards / query hit-miss."""
    node_map = {n.id: n for n in nodes}
    dropped: set[str] = set()

    # 1. Fold for_each (fanout) into downstream query.config.multi_value
    for n in list(nodes):
        if n.type != "for_each":
            continue
        inc = [e for e in edges if e.target == n.id]
        out = [e for e in edges if e.source == n.id]
        if not inc or not out:
            continue
        targets = [node_map[e.target] for e in out if e.target in node_map]
        if targets and all(t.type == "query" for t in targets):
            list_var = str(n.config.get("item_var") or "").strip()
            for t in targets:
                t.config["multi_value"] = {"mode": "fanout", "list_var": list_var, "max_items": int(n.config.get("max_items", 20))}
            edges = [e for e in edges if e.source != n.id and e.target != n.id]
            for ie in inc:
                for oe in out:
                    edges.append(DagEdge(id=f"e_{ie.source}_{oe.target}", source=ie.source, target=oe.target, source_handle=ie.source_handle, label=oe.label or ie.label, condition=ie.condition))
            dropped.add(n.id)
            warnings.append(f"已自动将 V1 fanout 节点 `{n.id}` 合并为下游查询节点的多值并发模式")

    # 2. Fold branch (condition) with predecessors + successors into unified edge guards (with else fallback)
    for n in list(nodes):
        if n.type != "branch":
            continue
        inc = [e for e in edges if e.target == n.id]
        out = [e for e in edges if e.source == n.id]
        if not inc or not out:
            continue
        inv_cond = _invert_single_cond(n.config)
        new_edges: list[DagEdge] = []
        for ie in inc:
            pred = node_map.get(ie.source)
            all_c = n.config.get("all") or []
            is_hit_check = (
                pred is not None and pred.type == "query" and len(all_c) == 1 and not (n.config.get("any") or [])
                and all_c[0].get("left") == f"{{{{ nodes.{pred.id}.count }}}}" and all_c[0].get("op") == "gt" and str(all_c[0].get("right")) in {"0", "0.0"}
            )
            for oe in out:
                if is_hit_check:
                    is_miss = oe.source_handle == "false"
                    cond_to_attach = {"all": [{"left": f"{{{{ nodes.{pred.id}.count }}}}", "op": "eq" if is_miss else "gt", "right": 0}], "any": []}
                    lbl = oe.label or ("未命中" if is_miss else "命中")
                    new_edges.append(DagEdge(id=f"e_{ie.source}_{oe.target}", source=ie.source, target=oe.target, source_handle="default", label=lbl, condition=cond_to_attach))
                else:
                    cond_to_attach = (inv_cond or {"else": True}) if oe.source_handle == "false" else n.config
                    new_edges.append(DagEdge(id=f"e_{ie.source}_{oe.target}", source=ie.source, target=oe.target, source_handle="default", label=oe.label or n.label, condition=cond_to_attach))
        edges = [e for e in edges if e.source != n.id and e.target != n.id] + new_edges
        dropped.add(n.id)
        warnings.append(f"已自动将 V1 条件节点 `{n.id}` 收敛为统一连线条件")

    return [n for n in nodes if n.id not in dropped], edges


def _convert_step(stype: str, step: dict[str, Any], warnings: list[str]) -> tuple[Any, dict[str, Any]]:
    outputs = _collect_v1_outputs(step)

    if stype == "extraction":
        ext = step.get("extraction") or {}
        mappings = [
            {"source": m.get("source", ""), "target": m.get("target", ""), "group": m.get("mapping_group", ""), "strategy": m.get("strategy", "keyword")}
            for m in (ext.get("field_mappings") or [])
        ]
        cfg: dict[str, Any] = {"extra_hint": ext.get("extra_hint", ""), "system_prompt": ext.get("system_prompt", ""), "mappings": mappings, "default_hours": 24}
        if outputs:
            cfg["outputs"] = outputs
        return "intake", cfg

    if stype == "search":
        q = step.get("query") or {}
        extract: list[dict[str, Any]] = []
        extracted_keys: set[str] = set()
        for r in step.get("extract") or []:
            key = str(r.get("key") or "").strip()
            if not key:
                continue
            extracted_keys.add(key)
            item: dict[str, Any] = {"key": key, "field": r.get("source") or r.get("field") or "message", "method": r.get("method", "doc_field")}
            if r.get("regex"):
                item["regex"] = r["regex"]
            if r.get("pattern_ref"):
                item["pattern_ref"] = r["pattern_ref"]
            if r.get("hint"):
                item["hint"] = r["hint"]
            extract.append(item)
        # Preserve V1 outputs/bind into extract slots if not already declared in extract
        for o in outputs:
            if o["name"] not in extracted_keys:
                extract.append({"key": o["name"], "field": o["name"], "method": "doc_field", "description": o.get("description", "")})
        cfg = {
            "datasource": q.get("datasource") or q.get("cluster") or "",
            "index": q.get("index") or "",
            "mode": "es_sql",
            "sql": convert_v1_template(q.get("sql")),
            "time_field": q.get("time_field") or "@timestamp",
            "size": int(q.get("size") or 50),
            "extract": extract,
            "outputs": outputs,
            "branch_on_hit": False,
        }
        if q.get("time_source"):
            cfg["time_source"] = q["time_source"]
        if step.get("select"):
            cfg["select"] = step["select"]
        if step.get("on_missing_bind"):
            cfg["on_missing_bind"] = step["on_missing_bind"]
        return "query", cfg

    if stype == "sm3_hash":
        spec = step.get("sm3_hash") or {}
        return "transform", {"assignments": {spec.get("output_key", "sm3_out"): f"{{{{ vars.{spec.get('input_key', '')} | sm3 }}}}"}, "outputs": outputs}

    if stype == "base64_decode":
        spec = step.get("base64_decode") or {}
        return "transform", {"assignments": {spec.get("output_key", "b64_out"): f"{{{{ vars.{spec.get('input_key', '')} | base64_decode }}}}"}, "outputs": outputs}

    if stype == "verify":
        rules = [
            {"left": f"{{{{ vars.{r.get('left', '')} }}}}", "op": r.get("op", "eq"), "right": f"{{{{ vars.{r.get('right', '')} }}}}", "label": r.get("label", "")}
            for r in ((step.get("verify") or {}).get("rules") or [])
        ]
        return "transform", {"verify_rules": rules, "outputs": outputs}

    if stype == "condition":
        when = step.get("when") or {}
        return "branch", {
            "all": [_convert_condition_clause(c) for c in (when.get("all") or [])],
            "any": [_convert_condition_clause(c) for c in (when.get("any") or [])],
        }

    if stype == "fanout":
        fo = step.get("fanout") or {}
        return "for_each", {"items_expr": f"{{{{ vars.{fo.get('input_key', '')} }}}}", "item_var": fo.get("input_key", "item")}

    if stype in {"llm", "report"}:
        llm_cfg = step.get("llm") or (step.get("report") or {}).get("llm") or {}
        cfg = {
            "system_prompt": convert_v1_template(llm_cfg.get("system_prompt")),
            "user_prompt": convert_v1_template(llm_cfg.get("user_prompt")),
            "output_var": llm_cfg.get("output_key", "conclusion"),
        }
        if llm_cfg.get("inputs"):
            cfg["inputs"] = list(llm_cfg["inputs"])
        if outputs:
            cfg["outputs"] = outputs
        return "llm", cfg

    warnings.append(f"未知 V1 节点类型 '{stype}' 已降级为 transform 节点")
    return "transform", {"outputs": outputs}
