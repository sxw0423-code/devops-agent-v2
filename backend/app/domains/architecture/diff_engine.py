"""Diff engines for CMDB Excel reconciliation and architecture diagram version comparison."""
from __future__ import annotations

from typing import Any

from .excel_parser import CONTAINER_SHEET, EXTERNAL_SHEET, HOST_SHEET, PVC_SHEET, STORAGE_SHEET, ParsedWorkbook

_HOST_COMPARE_FIELDS = (
    "resource_type", "host_name", "manage_ip", "service_ip", "manage_ipv6", "service_ipv6",
    "is_xc", "sub_system_name", "cluster", "images", "raw_system_name",
    "belong_host_name", "setmeal", "site_name", "area_name", "app_user", "apl", "aps",
)

_MW_COMPARE_FIELDS = (
    "display_name", "endpoints", "endpoints_v6", "architecture", "setmeal",
    "cpu_arch", "version", "disk_size_gb", "disk_type", "is_xc", "site_name",
    "area_name", "owner_name", "child_system_name", "raw_system_name", "health_status",
)

_STORAGE_COMPARE_FIELDS = (
    "storage_type", "local_dir", "nfs_size", "nfs_data_size", "mount_hosts",
)

_EXT_COMPARE_FIELDS = (
    "direction", "peer_ips", "peer_ports",
)


def _field_changes(existing: dict[str, Any], incoming: dict[str, Any], fields: tuple[str, ...]) -> dict[str, dict[str, Any]]:
    changes: dict[str, dict[str, Any]] = {}
    for f in fields:
        old_val = existing.get(f)
        new_val = incoming.get(f)
        if old_val != new_val:
            changes[f] = {"old": old_val, "new": new_val}
    if existing.get("status") == "missing_suspected":
        changes["status"] = {"old": "missing_suspected", "new": "active"}
    return changes


def compute_import_diff(
    parsed: ParsedWorkbook,
    *,
    existing_hosts: list[dict[str, Any]],
    existing_middlewares: list[dict[str, Any]],
    existing_storages: list[dict[str, Any]],
    resolved_externals: list[dict[str, Any]] | None = None,
    existing_externals: list[dict[str, Any]] | None = None,
    target_system_id: str,
    mode: str = "full_reconcile",
    editable_system_ids: set[str] | None = None,
) -> dict[str, Any]:
    non_empty = set(parsed.non_empty_sheets)
    warnings = list(parsed.warnings)
    allowed_owners = editable_system_ids if editable_system_ids is not None else {target_system_id}
    host_by_ciid = {h["ciid"]: h for h in existing_hosts}
    mw_by_key = {(m["mw_type"], m["name"]): m for m in existing_middlewares}
    stg_by_key = {s["nfs_direct_name"]: s for s in existing_storages}

    def _owner_blocked(ex: dict[str, Any], kind_label: str, ident: str) -> bool:
        owner = ex.get("owner_system_id")
        if owner and owner not in allowed_owners:
            warnings.append(f"跳过跨系统{kind_label} `{ident}`（归属其他系统，当前账号无权覆盖）")
            return True
        return False

    created_hosts: list[dict[str, Any]] = []
    updated_hosts: list[dict[str, Any]] = []
    unchanged_hosts = 0
    seen_ciids: set[str] = set()
    for item in parsed.hosts:
        seen_ciids.add(item["ciid"])
        ex = host_by_ciid.get(item["ciid"])
        if not ex:
            created_hosts.append(item)
        elif _owner_blocked(ex, "主机", item["ciid"]):
            unchanged_hosts += 1
        else:
            ch = _field_changes(ex, item, _HOST_COMPARE_FIELDS)
            if ch:
                updated_hosts.append({"id": ex["id"], "ciid": item["ciid"], "resource_type": item.get("resource_type") or "vm", "label": item["host_name"], "changes": ch, "item": item})
            else:
                unchanged_hosts += 1

    missing_hosts: list[dict[str, Any]] = []
    if mode == "full_reconcile" and (HOST_SHEET in non_empty or CONTAINER_SHEET in non_empty):
        for h in existing_hosts:
            h_type = h.get("resource_type") or "vm"
            sheet_match = (CONTAINER_SHEET in non_empty) if h_type == "container" else (HOST_SHEET in non_empty)
            if sheet_match and h.get("owner_system_id") == target_system_id and h.get("status") != "retired" and h["ciid"] not in seen_ciids:
                missing_hosts.append({"id": h["id"], "ciid": h["ciid"], "resource_type": h_type, "host_name": h["host_name"], "service_ip": h.get("service_ip", "")})

    created_mws: list[dict[str, Any]] = []
    updated_mws: list[dict[str, Any]] = []
    unchanged_mws = 0
    seen_mw_keys: set[tuple[str, str]] = set()
    for item in parsed.middlewares:
        key = (item["mw_type"], item["name"])
        seen_mw_keys.add(key)
        ex = mw_by_key.get(key)
        if not ex:
            created_mws.append(item)
        elif _owner_blocked(ex, "中间件", f"{item['mw_type']}/{item['name']}"):
            unchanged_mws += 1
        else:
            ch = _field_changes(ex, item, _MW_COMPARE_FIELDS)
            if ch:
                updated_mws.append({"id": ex["id"], "mw_type": item["mw_type"], "name": item["name"], "changes": ch, "item": item})
            else:
                unchanged_mws += 1

    missing_mws: list[dict[str, Any]] = []
    if mode == "full_reconcile":
        for m in existing_middlewares:
            if (
                m.get("owner_system_id") == target_system_id
                and m.get("status") != "retired"
                and m["mw_type"] in non_empty
                and (m["mw_type"], m["name"]) not in seen_mw_keys
            ):
                missing_mws.append({"id": m["id"], "mw_type": m["mw_type"], "name": m["name"], "display_name": m.get("display_name", "")})

    created_storages: list[dict[str, Any]] = []
    updated_storages: list[dict[str, Any]] = []
    unchanged_storages = 0
    seen_stg_keys: set[str] = set()
    for item in parsed.storages:
        key = item["nfs_direct_name"]
        seen_stg_keys.add(key)
        ex = stg_by_key.get(key)
        if not ex:
            created_storages.append(item)
        elif _owner_blocked(ex, "存储", key):
            unchanged_storages += 1
        else:
            ch = _field_changes(ex, item, _STORAGE_COMPARE_FIELDS)
            if ch:
                updated_storages.append({"id": ex["id"], "storage_type": item.get("storage_type") or "nfs", "nfs_direct_name": key, "changes": ch, "item": item})
            else:
                unchanged_storages += 1

    missing_storages: list[dict[str, Any]] = []
    if mode == "full_reconcile" and (STORAGE_SHEET in non_empty or PVC_SHEET in non_empty):
        for s in existing_storages:
            s_type = s.get("storage_type") or "nfs"
            sheet_match = (PVC_SHEET in non_empty) if s_type == "pvc" else (STORAGE_SHEET in non_empty)
            if sheet_match and s.get("owner_system_id") == target_system_id and s.get("status") != "retired" and s["nfs_direct_name"] not in seen_stg_keys:
                missing_storages.append({"id": s["id"], "storage_type": s_type, "nfs_direct_name": s["nfs_direct_name"], "local_dir": s.get("local_dir", "")})

    ext_by_name = {
        e["peer_system_name"]: e
        for e in (existing_externals or [])
        if e.get("owner_system_id") == target_system_id
    }
    created_exts: list[dict[str, Any]] = []
    updated_exts: list[dict[str, Any]] = []
    unchanged_exts = 0
    seen_ext_names: set[str] = set()
    for item in (resolved_externals or []):
        pname = item["peer_system_name"]
        seen_ext_names.add(pname)
        ex = ext_by_name.get(pname)
        if not ex:
            created_exts.append(item)
        else:
            ch = _field_changes(ex, item, _EXT_COMPARE_FIELDS)
            if ch:
                updated_exts.append({"id": ex["id"], "peer_system_name": pname, "changes": ch, "item": item})
            else:
                unchanged_exts += 1

    missing_exts: list[dict[str, Any]] = []
    if mode == "full_reconcile" and EXTERNAL_SHEET in non_empty:
        for e in ext_by_name.values():
            if e.get("status") != "retired" and e["peer_system_name"] not in seen_ext_names:
                missing_exts.append({"id": e["id"], "peer_system_name": e["peer_system_name"]})

    return {
        "mode": mode,
        "non_empty_sheets": parsed.non_empty_sheets,
        "warnings": warnings,
        "hosts": {"created": created_hosts, "updated": updated_hosts, "unchanged_count": unchanged_hosts, "missing_suspected": missing_hosts},
        "middlewares": {"created": created_mws, "updated": updated_mws, "unchanged_count": unchanged_mws, "missing_suspected": missing_mws},
        "storages": {"created": created_storages, "updated": updated_storages, "unchanged_count": unchanged_storages, "missing_suspected": missing_storages},
        "externals": {"created": created_exts, "updated": updated_exts, "unchanged_count": unchanged_exts, "missing_suspected": missing_exts},
        "summary": {
            "created": len(created_hosts) + len(created_mws) + len(created_storages) + len(created_exts),
            "updated": len(updated_hosts) + len(updated_mws) + len(updated_storages) + len(updated_exts),
            "unchanged": unchanged_hosts + unchanged_mws + unchanged_storages + unchanged_exts,
            "missing_suspected": len(missing_hosts) + len(missing_mws) + len(missing_storages) + len(missing_exts),
        },
    }


def _semantic_node_payload(node: dict[str, Any]) -> dict[str, Any]:
    data = dict(node.get("data") or {})
    data.pop("resolved", None)
    return {
        "type": node.get("type", ""),
        "parentId": node.get("parentId") or "",
        "data": data,
    }


def _semantic_edge_payload(edge: dict[str, Any]) -> dict[str, Any]:
    return {
        "source": edge.get("source", ""),
        "target": edge.get("target", ""),
        "sourceHandle": edge.get("sourceHandle") or "",
        "targetHandle": edge.get("targetHandle") or "",
        "label": edge.get("label") or "",
        "data": edge.get("data") or {},
    }


def compute_graph_diff(base_graph: dict[str, Any], target_graph: dict[str, Any]) -> dict[str, Any]:
    base_nodes = {n["id"]: n for n in (base_graph or {}).get("nodes", []) if n.get("id")}
    target_nodes = {n["id"]: n for n in (target_graph or {}).get("nodes", []) if n.get("id")}
    base_edges = {e["id"]: e for e in (base_graph or {}).get("edges", []) if e.get("id")}
    target_edges = {e["id"]: e for e in (target_graph or {}).get("edges", []) if e.get("id")}

    added_nodes: list[dict[str, Any]] = []
    removed_nodes: list[dict[str, Any]] = []
    modified_nodes: list[dict[str, Any]] = []
    moved_only_ids: list[str] = []

    for nid, tnode in target_nodes.items():
        label = (tnode.get("data") or {}).get("label") or nid
        if nid not in base_nodes:
            added_nodes.append({"id": nid, "type": tnode.get("type", ""), "label": label})
            continue
        bnode = base_nodes[nid]
        bp = _semantic_node_payload(bnode)
        tp = _semantic_node_payload(tnode)
        if bp != tp:
            old_hosts = set((bnode.get("data") or {}).get("bound_host_ids") or [])
            new_hosts = set((tnode.get("data") or {}).get("bound_host_ids") or [])
            modified_nodes.append({
                "id": nid,
                "type": tnode.get("type", ""),
                "label": label,
                "added_host_ids": sorted(new_hosts - old_hosts),
                "removed_host_ids": sorted(old_hosts - new_hosts),
                "before": bp,
                "after": tp,
            })
        else:
            bpos = bnode.get("position") or {}
            tpos = tnode.get("position") or {}
            if abs((bpos.get("x") or 0) - (tpos.get("x") or 0)) >= 5 or abs((bpos.get("y") or 0) - (tpos.get("y") or 0)) >= 5:
                moved_only_ids.append(nid)

    for nid, bnode in base_nodes.items():
        if nid not in target_nodes:
            label = (bnode.get("data") or {}).get("label") or nid
            removed_nodes.append({"id": nid, "type": bnode.get("type", ""), "label": label})

    added_edges = [{"id": eid, "source": e.get("source"), "target": e.get("target"), "label": e.get("label") or ((e.get("data") or {}).get("protocol") or "")} for eid, e in target_edges.items() if eid not in base_edges]
    removed_edges = [{"id": eid, "source": e.get("source"), "target": e.get("target"), "label": e.get("label") or ((e.get("data") or {}).get("protocol") or "")} for eid, e in base_edges.items() if eid not in target_edges]
    modified_edges = [
        {"id": eid, "source": e.get("source"), "target": e.get("target"), "before": _semantic_edge_payload(base_edges[eid]), "after": _semantic_edge_payload(e)}
        for eid, e in target_edges.items()
        if eid in base_edges and _semantic_edge_payload(base_edges[eid]) != _semantic_edge_payload(e)
    ]

    return {
        "added_nodes": added_nodes,
        "removed_nodes": removed_nodes,
        "modified_nodes": modified_nodes,
        "moved_only_node_ids": moved_only_ids,
        "added_edges": added_edges,
        "removed_edges": removed_edges,
        "modified_edges": modified_edges,
        "summary": {
            "nodes_added": len(added_nodes),
            "nodes_removed": len(removed_nodes),
            "nodes_modified": len(modified_nodes),
            "edges_added": len(added_edges),
            "edges_removed": len(removed_edges),
            "edges_modified": len(modified_edges),
        },
    }
