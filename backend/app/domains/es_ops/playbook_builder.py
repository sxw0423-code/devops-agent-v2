"""Multi-step conversational complex DAG playbook builder & layout/handle validator."""
from __future__ import annotations

import re
import uuid
from collections import defaultdict
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import EsOpsPlaybook
from app.domains.es_ops.dag_engine import DagEdge, DagNode, PlaybookGraph, validate_graph
from app.domains.es_ops.profile_compiler import compile_routing_profile
from app.infra.audit import record_audit

_ID_SAFE_RE = re.compile(r"[^a-zA-Z0-9_-]+")


def sanitize_id(raw: str, prefix: str = "pb") -> str:
    cleaned = _ID_SAFE_RE.sub("_", (raw or "").strip()).strip("_-")
    if not cleaned or not cleaned[0].isalnum():
        cleaned = f"{prefix}_{uuid.uuid4().hex[:8]}"
    return cleaned[:78]


def _edge_lane_rank(e: DagEdge) -> int:
    cond = e.condition if isinstance(e.condition, dict) else {}
    if cond.get("else") is True:
        return 2
    clauses = list(cond.get("all") or []) + list(cond.get("any") or [])
    if not clauses and cond.get("left"):
        clauses = [cond]
    for c in clauses:
        left = str(c.get("left") or "")
        op = str(c.get("op") or "")
        right = str(c.get("right") or "").strip().lower()
        if ".count" in left and op in {"gt", "gte"}:
            return 0
        if ".count" in left and op == "eq" and right in {"0", "0.0"}:
            return 2
        if ".all_passed" in left and op == "eq":
            return 0 if right == "true" else 2
    return 1


def assert_valid_handles(graph: PlaybookGraph) -> list[str]:
    """Validate single-exit edges and prevent duplicate (source, target) connections."""
    issues: list[str] = []
    seen_edges: set[tuple[str, str]] = set()
    for e in graph.edges:
        key = (e.source, e.target)
        if key in seen_edges:
            issues.append(f"存在重复连线: {e.source} -> {e.target}")
        seen_edges.add(key)
    return issues


def auto_layout_graph(graph: PlaybookGraph) -> PlaybookGraph:
    """Assign deterministic left-to-right layered positions for React Flow readability."""
    nodes_by_id = {n.id: n for n in graph.nodes}
    indeg: dict[str, int] = {n.id: 0 for n in graph.nodes}
    children: dict[str, list[tuple[int, str]]] = defaultdict(list)
    for e in graph.edges:
        if e.source in nodes_by_id and e.target in nodes_by_id:
            indeg[e.target] += 1
            children[e.source].append((_edge_lane_rank(e), e.target))

    depth: dict[str, int] = {}
    order_hint: dict[str, tuple[int, int]] = {}
    queue = [n.id for n in graph.nodes if indeg[n.id] == 0]
    for idx, nid in enumerate(queue):
        depth[nid] = 0
        order_hint[nid] = (0, idx)
    while queue:
        cur = queue.pop(0)
        cur_d = depth[cur]
        sorted_ch = sorted(children.get(cur, []), key=lambda item: item[0])
        for idx, (rank, nxt) in enumerate(sorted_ch):
            nd = cur_d + 1
            if nd > depth.get(nxt, -1):
                depth[nxt] = nd
                order_hint[nxt] = (rank, idx)
            indeg[nxt] -= 1
            if indeg[nxt] == 0:
                queue.append(nxt)
    for n in graph.nodes:
        depth.setdefault(n.id, 0)
        order_hint.setdefault(n.id, (1, 999))

    cols: dict[int, list[DagNode]] = defaultdict(list)
    for n in graph.nodes:
        cols[depth[n.id]].append(n)
    for col_idx, col_nodes in cols.items():
        col_nodes.sort(key=lambda nd: (order_hint.get(nd.id, (1, 999)), nd.id))
        for row_idx, nd in enumerate(col_nodes):
            nd.position = {"x": float(80 + col_idx * 320), "y": float(80 + row_idx * 175)}
    return graph


def normalize_node_config(node_type: str, config: dict[str, Any] | None) -> dict[str, Any]:
    cfg = dict(config or {})
    if node_type == "intake":
        cfg.setdefault("default_hours", 24)
        if "mappings" in cfg and isinstance(cfg["mappings"], list):
            norm_m: list[dict[str, Any]] = []
            for m in cfg["mappings"]:
                if not isinstance(m, dict):
                    continue
                item = dict(m)
                if isinstance(item.get("entries"), list):
                    item["entries"] = [
                        {
                            "code": str(e.get("code") or e.get("value") or "").strip(),
                            "keyword": str(e.get("keyword") or "").strip(),
                            **(
                                {"aliases": [str(a).strip() for a in e["aliases"] if str(a).strip()]}
                                if isinstance(e.get("aliases"), list) and e["aliases"]
                                else {}
                            ),
                        }
                        for e in item["entries"]
                        if isinstance(e, dict) and str(e.get("code") or e.get("value") or "").strip()
                    ]
                norm_m.append(item)
            cfg["mappings"] = norm_m
    elif node_type == "query":
        cfg.setdefault("mode", "es_sql")
        cfg.setdefault("max_rows", 100)
        if "extract" in cfg and not isinstance(cfg["extract"], list):
            cfg["extract"] = []
    elif node_type == "transform":
        if "assignments" in cfg and not isinstance(cfg["assignments"], dict):
            cfg["assignments"] = {}
        if "verify_rules" in cfg and not isinstance(cfg["verify_rules"], list):
            cfg["verify_rules"] = []
    elif node_type == "llm":
        cfg.setdefault("output_var", "conclusion")
        mode = str(cfg.get("output_mode") or "llm").strip().lower()
        cfg["output_mode"] = "template" if mode == "template" else "llm"
    return cfg


def build_draft_card_payload(pb: EsOpsPlaybook, change_summary: str) -> dict[str, Any]:
    graph = PlaybookGraph.model_validate(pb.graph or {})
    prof = pb.routing_profile if isinstance(pb.routing_profile, dict) else compile_routing_profile(graph)
    return {
        "playbook_id": pb.id,
        "name": pb.name,
        "business_system": pb.business_system or "",
        "description": pb.description or "",
        "version": pb.version,
        "enabled": bool(pb.enabled),
        "change_summary": change_summary,
        "node_count": len(graph.nodes),
        "edge_count": len(graph.edges),
        "nodes": [{"id": n.id, "type": n.type, "label": n.label or n.id} for n in graph.nodes],
        "edges": [
            {"id": e.id, "source": e.source, "source_handle": e.source_handle, "target": e.target, "label": e.label or ""}
            for e in graph.edges
        ],
        "required_input_groups": prof.get("required_input_groups") or [],
        "probe_ready": bool((prof.get("entry_probe_plan") or {}).get("probe_ready")),
    }


async def _validate_and_persist(
    db: AsyncSession, pb: EsOpsPlaybook, graph: PlaybookGraph, *, actor: str, audit_action: str, detail: dict[str, Any]
) -> EsOpsPlaybook:
    issues = validate_graph(graph) + assert_valid_handles(graph)
    if issues:
        raise ValueError("；".join(issues))
    auto_layout_graph(graph)
    pb.graph = graph.model_dump()
    pb.routing_profile = compile_routing_profile(graph)
    pb.version = (pb.version or 0) + 1
    pb.updated_by = actor
    await db.commit()
    await db.refresh(pb)
    await record_audit(db, actor=actor, action=audit_action, resource_type="es_ops_playbook", resource_id=pb.id, detail={**detail, "version": pb.version})
    return pb


async def create_playbook_draft_op(
    db: AsyncSession,
    *,
    playbook_id: str | None,
    name: str,
    business_system: str = "",
    description: str = "",
    tags: list[str] | None = None,
    sample_complaints: list[str] | None = None,
    exclude_when: str = "",
    default_hours: int = 24,
    intake_mappings: list[dict[str, Any]] | None = None,
    extra_hint: str = "",
    actor: str = "agent",
) -> tuple[EsOpsPlaybook, str]:
    pb_id = sanitize_id(playbook_id or "", prefix="draft")
    if await db.get(EsOpsPlaybook, pb_id) is not None:
        pb_id = f"{pb_id[:68]}_{uuid.uuid4().hex[:6]}"

    intake_cfg: dict[str, Any] = {"default_hours": int(default_hours or 24)}
    if intake_mappings:
        intake_cfg["mappings"] = intake_mappings
    if extra_hint.strip():
        intake_cfg["extra_hint"] = extra_hint.strip()
    intake_node = DagNode(
        id="intake_1",
        type="intake",
        label="客诉解析",
        config=normalize_node_config("intake", intake_cfg),
    )
    graph = auto_layout_graph(PlaybookGraph(schema_version=2, nodes=[intake_node], edges=[]))
    compiled = compile_routing_profile(graph)
    samples = [s.strip() for s in (sample_complaints or []) if str(s).strip()][:8]
    pb = EsOpsPlaybook(
        id=pb_id,
        name=name.strip(),
        description=description.strip(),
        business_system=business_system.strip(),
        sample_complaints=samples,
        exclude_when=exclude_when.strip(),
        probe_enabled=True,
        routing_profile=compiled,
        tags=list(dict.fromkeys([*(tags or []), "chat_draft"])),
        enabled=False,
        version=1,
        graph=graph.model_dump(),
        updated_by=actor,
    )
    db.add(pb)
    await db.commit()
    await db.refresh(pb)
    await record_audit(db, actor=actor, action="create_playbook_draft", resource_type="es_ops_playbook", resource_id=pb.id, detail={"name": pb.name})
    return pb, f"已创建剧本草稿「{pb.name}」({pb.id})，包含入口解析节点 `intake_1`（默认停用草稿态）"


def _attach_edge(graph: PlaybookGraph, nodes_by_id: dict[str, DagNode], target_id: str, spec: dict[str, Any]) -> str | None:
    src_id = str(spec.get("source") or "").strip()
    if src_id not in nodes_by_id:
        raise ValueError(f"上游源节点 `{src_id}` 不存在")
    src = nodes_by_id[src_id]
    when = str(spec.get("when") or "").strip().lower()
    if not when:
        sh = str(spec.get("source_handle") or "").strip().lower()
        if sh in {"hit", "miss"}:
            when = sh

    label = str(spec.get("label") or "").strip()
    condition = spec.get("condition") if isinstance(spec.get("condition"), dict) else None
    note = None

    if when == "hit":
        condition = {"all": [{"left": f"{{{{ nodes.{src.id}.count }}}}", "op": "gt", "right": 0}], "any": []}
        label = label or "命中"
    elif when == "miss":
        condition = {"all": [{"left": f"{{{{ nodes.{src.id}.count }}}}", "op": "eq", "right": 0}], "any": []}
        label = label or "未命中"
        if src.type == "query":
            for existing in graph.edges:
                if existing.source == src.id and not existing.condition:
                    existing.condition = {"all": [{"left": f"{{{{ nodes.{src.id}.count }}}}", "op": "gt", "right": 0}], "any": []}
                    if not existing.label:
                        existing.label = "命中"
                    note = f"已自动将 `{src.id}` 原无条件出边补全为「命中 (count > 0)」条件"
    elif when in {"verify_pass", "pass"}:
        condition = {"all": [{"left": f"{{{{ nodes.{src.id}.all_passed }}}}", "op": "eq", "right": "True"}], "any": []}
        label = label or "核验通过"
    elif when in {"verify_fail", "fail"}:
        condition = {"all": [{"left": f"{{{{ nodes.{src.id}.all_passed }}}}", "op": "eq", "right": "False"}], "any": []}
        label = label or "核验不通过"
    elif when == "else":
        condition = {"else": True}
        label = label or "其余情况"

    edge_id = f"e_{src_id}_{target_id}"
    if any(e.id == edge_id for e in graph.edges):
        edge_id = f"{edge_id}_{uuid.uuid4().hex[:4]}"
    graph.edges.append(DagEdge(id=edge_id, source=src_id, target=target_id, source_handle="default", label=label, condition=condition))
    return note


async def add_playbook_node_op(
    db: AsyncSession,
    *,
    playbook_id: str,
    node_id: str,
    node_type: str,
    label: str,
    config: dict[str, Any] | None = None,
    connect_from: list[dict[str, Any]] | None = None,
    actor: str = "agent",
) -> tuple[EsOpsPlaybook, str]:
    pb = await db.get(EsOpsPlaybook, playbook_id)
    if pb is None:
        raise ValueError(f"剧本 `{playbook_id}` 不存在")
    graph = PlaybookGraph.model_validate(pb.graph or {})
    nid = sanitize_id(node_id, prefix=node_type)
    if any(n.id == nid for n in graph.nodes):
        raise ValueError(f"节点 ID `{nid}` 已存在，如需修改请调用 `update_playbook_node`")

    new_node = DagNode(id=nid, type=node_type, label=label.strip() or nid, config=normalize_node_config(node_type, config))  # type: ignore[arg-type]
    graph.nodes.append(new_node)
    nodes_by_id = {n.id: n for n in graph.nodes}
    notes: list[str] = []
    for spec in connect_from or []:
        n = _attach_edge(graph, nodes_by_id, nid, spec)
        if n:
            notes.append(n)
    pb = await _validate_and_persist(db, pb, graph, actor=actor, audit_action="add_playbook_node", detail={"node_id": nid, "node_type": node_type})
    note_str = f"（{'；'.join(notes)}）" if notes else ""
    return pb, f"已新增节点 `{nid}` ({node_type} · {new_node.label}){note_str}"


async def update_playbook_node_op(
    db: AsyncSession,
    *,
    playbook_id: str,
    node_id: str | None = None,
    label: str | None = None,
    config_patch: dict[str, Any] | None = None,
    replace_config: dict[str, Any] | None = None,
    add_edges: list[dict[str, Any]] | None = None,
    remove_edge_ids: list[str] | None = None,
    metadata_patch: dict[str, Any] | None = None,
    actor: str = "agent",
) -> tuple[EsOpsPlaybook, str]:
    pb = await db.get(EsOpsPlaybook, playbook_id)
    if pb is None:
        raise ValueError(f"剧本 `{playbook_id}` 不存在")
    graph = PlaybookGraph.model_validate(pb.graph or {})
    nodes_by_id = {n.id: n for n in graph.nodes}
    changes: list[str] = []

    if node_id:
        node = nodes_by_id.get(node_id)
        if node is None:
            raise ValueError(f"节点 `{node_id}` 不存在")
        if label is not None and label.strip():
            node.label = label.strip()
        if replace_config is not None:
            node.config = normalize_node_config(node.type, replace_config)
        elif config_patch:
            node.config = normalize_node_config(node.type, {**(node.config or {}), **config_patch})
        changes.append(f"更新节点 `{node_id}`")

    if remove_edge_ids:
        rm = set(remove_edge_ids)
        before = len(graph.edges)
        graph.edges = [e for e in graph.edges if e.id not in rm]
        changes.append(f"移除 {before - len(graph.edges)} 条连线")
    for spec in add_edges or []:
        tgt = str(spec.get("target") or "").strip()
        if tgt not in nodes_by_id:
            raise ValueError(f"目标节点 `{tgt}` 不存在")
        _attach_edge(graph, nodes_by_id, tgt, spec)
        changes.append(f"连线 {spec.get('source')} -> {tgt}")
    if metadata_patch:
        for field_name in ("name", "business_system", "description", "exclude_when"):
            if field_name in metadata_patch and metadata_patch[field_name] is not None:
                setattr(pb, field_name, str(metadata_patch[field_name]).strip())
        if isinstance(metadata_patch.get("sample_complaints"), list):
            pb.sample_complaints = [str(x).strip() for x in metadata_patch["sample_complaints"] if str(x).strip()][:8]
        if isinstance(metadata_patch.get("tags"), list):
            pb.tags = [str(x).strip() for x in metadata_patch["tags"] if str(x).strip()]
        changes.append("更新剧本元信息")

    pb = await _validate_and_persist(db, pb, graph, actor=actor, audit_action="update_playbook_node", detail={"node_id": node_id, "changes": changes})
    return pb, "、".join(changes) or "已保存剧本更新"


async def remove_playbook_node_op(
    db: AsyncSession, *, playbook_id: str, node_id: str, actor: str = "agent"
) -> tuple[EsOpsPlaybook, str]:
    pb = await db.get(EsOpsPlaybook, playbook_id)
    if pb is None:
        raise ValueError(f"剧本 `{playbook_id}` 不存在")
    graph = PlaybookGraph.model_validate(pb.graph or {})
    if not any(n.id == node_id for n in graph.nodes):
        raise ValueError(f"节点 `{node_id}` 不存在")
    graph.nodes = [n for n in graph.nodes if n.id != node_id]
    graph.edges = [e for e in graph.edges if e.source != node_id and e.target != node_id]
    pb = await _validate_and_persist(db, pb, graph, actor=actor, audit_action="remove_playbook_node", detail={"node_id": node_id})
    return pb, f"已删除节点 `{node_id}` 及其关联连线"
