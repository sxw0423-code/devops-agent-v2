"""Service layer for architecture systems, consumable pools, Excel reconciliation, and versioning."""
from __future__ import annotations

import copy
from collections.abc import Callable, Iterable
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.auth.service import Principal
from app.db.models import ArchDiagramVersion, ArchExternalSystem, ArchHost, ArchMiddleware, ArchReleaseTask, ArchStorage, ArchSystem, AuditLog
from app.infra.audit import record_audit
from app.infra.crypto import redact_sensitive

from .diff_engine import compute_graph_diff, compute_import_diff
from .excel_parser import MIDDLEWARE_CATEGORIES, _build_container_ciid, parse_workbook_bytes, resolve_external_systems_from_relations


class ArchConflictError(ValueError):
    """Raised when optimistic lock or exclusive asset allocation conflicts occur (HTTP 409)."""


class ArchNotFoundError(ValueError):
    """Raised when target system, version, or asset does not exist (HTTP 404)."""


def can_edit_system(system: ArchSystem, principal: Principal) -> bool:
    if principal.is_admin or "arch:manage" in principal.permissions:
        return True
    is_member = principal.username == system.owner_username or principal.username in (system.collaborators or [])
    if not is_member:
        return False
    return "arch:edit" in principal.permissions or "arch:read" in principal.permissions


def can_view_system_in_list(system: ArchSystem, principal: Principal) -> bool:
    if principal.is_admin or "arch:manage" in principal.permissions:
        return True
    return principal.username == system.owner_username or principal.username in (system.collaborators or [])


def _require_view_system(system: ArchSystem, principal: Principal) -> None:
    if not can_view_system_in_list(system, principal):
        raise PermissionError("无权查看该业务系统的架构详情（仅管理员、负责人或协作者可见）")


def _is_arch_manager(principal: Principal | None) -> bool:
    return bool(principal and (principal.is_admin or "arch:manage" in principal.permissions))


def _asset_visible_to_system(asset: Any, system_id: str) -> bool:
    owner_id = asset.get("owner_system_id") if isinstance(asset, dict) else getattr(asset, "owner_system_id", None)
    mode = asset.get("allocation_mode") if isinstance(asset, dict) else getattr(asset, "allocation_mode", "exclusive")
    shared_ids = asset.get("shared_system_ids") if isinstance(asset, dict) else getattr(asset, "shared_system_ids", None)
    if owner_id == system_id:
        return True
    if mode == "shared":
        return True
    return system_id in (shared_ids or [])


def _asset_visible_to_principal(
    asset: Any,
    *,
    principal: Principal | None,
    editable_system_ids: set[str],
    visible_system_id: str | None = None,
) -> bool:
    owner_id = asset.get("owner_system_id") if isinstance(asset, dict) else getattr(asset, "owner_system_id", None)
    if visible_system_id:
        return _asset_visible_to_system(asset, visible_system_id)
    if principal is None or _is_arch_manager(principal):
        return True
    mode = asset.get("allocation_mode") if isinstance(asset, dict) else getattr(asset, "allocation_mode", "exclusive")
    if mode == "shared":
        return True
    if owner_id and owner_id in editable_system_ids:
        return True
    shared_ids = asset.get("shared_system_ids") if isinstance(asset, dict) else getattr(asset, "shared_system_ids", None)
    return any(sid in editable_system_ids for sid in (shared_ids or []))


def _can_edit_owned_asset(
    owner_system_id: str | None,
    *,
    systems_by_id: dict[str, ArchSystem],
    principal: Principal | None,
) -> bool:
    if principal is None:
        return False
    if _is_arch_manager(principal):
        return True
    if not owner_system_id:
        return False
    sys_obj = systems_by_id.get(owner_system_id)
    return bool(sys_obj and can_edit_system(sys_obj, principal))


def _require_edit_system(system: ArchSystem, principal: Principal) -> None:
    if not can_edit_system(system, principal):
        raise PermissionError("仅系统负责人、协作者或架构管理员可修改此业务系统")


def _host_dict(h: ArchHost) -> dict[str, Any]:
    return {
        "id": h.id,
        "ciid": h.ciid,
        "resource_type": h.resource_type or "vm",
        "host_name": h.host_name,
        "manage_ip": h.manage_ip,
        "service_ip": h.service_ip,
        "manage_ipv6": h.manage_ipv6,
        "service_ipv6": h.service_ipv6,
        "is_xc": h.is_xc,
        "sub_system_name": h.sub_system_name,
        "cluster": h.cluster,
        "images": h.images,
        "raw_system_name": h.raw_system_name,
        "belong_host_name": h.belong_host_name,
        "setmeal": h.setmeal,
        "site_name": h.site_name,
        "area_name": h.area_name,
        "app_user": h.app_user,
        "apl": h.apl,
        "aps": h.aps,
        "gmt_create": h.gmt_create,
        "owner_system_id": h.owner_system_id,
        "allocation_mode": h.allocation_mode,
        "shared_system_ids": list(h.shared_system_ids or []),
        "status": h.status,
        "extra_attrs": h.extra_attrs or {},
    }


def _mw_dict(m: ArchMiddleware) -> dict[str, Any]:
    cat_key, cat_label = MIDDLEWARE_CATEGORIES.get(m.mw_type, ("other", m.mw_type))
    return {
        "id": m.id,
        "mw_type": m.mw_type,
        "category": cat_key,
        "category_label": cat_label,
        "name": m.name,
        "display_name": m.display_name,
        "endpoints": list(m.endpoints or []),
        "endpoints_v6": list(m.endpoints_v6 or []),
        "architecture": m.architecture,
        "setmeal": m.setmeal,
        "cpu_arch": m.cpu_arch,
        "version": m.version,
        "disk_size_gb": m.disk_size_gb,
        "disk_type": m.disk_type,
        "is_xc": m.is_xc,
        "site_name": m.site_name,
        "area_name": m.area_name,
        "owner_name": m.owner_name,
        "child_system_name": m.child_system_name,
        "raw_system_name": m.raw_system_name,
        "health_status": m.health_status,
        "gmt_create": m.gmt_create,
        "owner_system_id": m.owner_system_id,
        "allocation_mode": m.allocation_mode,
        "shared_system_ids": list(m.shared_system_ids or []),
        "status": m.status,
        "extra_attrs": m.extra_attrs or {},
    }


def _storage_dict(s: ArchStorage) -> dict[str, Any]:
    return {
        "id": s.id,
        "storage_type": s.storage_type,
        "nfs_direct_name": s.nfs_direct_name,
        "local_dir": s.local_dir,
        "nfs_size": s.nfs_size,
        "nfs_data_size": s.nfs_data_size,
        "mount_hosts": list(s.mount_hosts or []),
        "owner_system_id": s.owner_system_id,
        "allocation_mode": s.allocation_mode,
        "shared_system_ids": list(s.shared_system_ids or []),
        "status": s.status,
        "extra_attrs": s.extra_attrs or {},
    }


def _external_dict(e: ArchExternalSystem) -> dict[str, Any]:
    return {
        "id": e.id,
        "owner_system_id": e.owner_system_id,
        "peer_system_name": e.peer_system_name,
        "direction": e.direction,
        "peer_ips": list(e.peer_ips or []),
        "peer_ports": list(e.peer_ports or []),
        "allocation_mode": e.allocation_mode,
        "shared_system_ids": list(e.shared_system_ids or []),
        "status": e.status,
        "extra_attrs": e.extra_attrs or {},
    }


def _extract_graph_refs(graph: dict[str, Any]) -> tuple[dict[str, list[dict[str, str]]], dict[str, list[dict[str, str]]], dict[str, list[dict[str, str]]], dict[str, list[dict[str, str]]]]:
    host_refs: dict[str, list[dict[str, str]]] = {}
    mw_refs: dict[str, list[dict[str, str]]] = {}
    stg_refs: dict[str, list[dict[str, str]]] = {}
    ext_refs: dict[str, list[dict[str, str]]] = {}
    for node in (graph or {}).get("nodes", []):
        nid = str(node.get("id") or "")
        ntype = str(node.get("type") or "")
        data = node.get("data") or {}
        label = str(data.get("label") or nid)
        if ntype == "host_container" and data.get("host_id"):
            hid = str(data["host_id"])
            host_refs.setdefault(hid, []).append({"node_id": nid, "node_label": label, "usage_kind": "host_container"})
        elif ntype == "service":
            for hid in dict.fromkeys(str(x) for x in (data.get("bound_host_ids") or []) if x):
                host_refs.setdefault(hid, []).append({"node_id": nid, "node_label": label, "usage_kind": "service"})
        elif ntype == "middleware" and data.get("middleware_id"):
            mid = str(data["middleware_id"])
            mw_refs.setdefault(mid, []).append({"node_id": nid, "node_label": label, "usage_kind": "middleware"})
        elif ntype == "storage" and data.get("storage_id"):
            sid = str(data["storage_id"])
            stg_refs.setdefault(sid, []).append({"node_id": nid, "node_label": label, "usage_kind": "storage"})
        elif ntype == "external" and data.get("external_id"):
            eid = str(data["external_id"])
            ext_refs.setdefault(eid, []).append({"node_id": nid, "node_label": label, "usage_kind": "external"})
    return host_refs, mw_refs, stg_refs, ext_refs


async def compute_allocation_index(db: AsyncSession) -> dict[str, dict[str, list[dict[str, str]]]]:
    systems = (await db.execute(select(ArchSystem))).scalars().all()
    return _allocation_index(systems)


def _allocation_index(systems: Iterable[ArchSystem]) -> dict[str, dict[str, list[dict[str, str]]]]:
    hosts_idx: dict[str, list[dict[str, str]]] = {}
    mws_idx: dict[str, list[dict[str, str]]] = {}
    stgs_idx: dict[str, list[dict[str, str]]] = {}
    exts_idx: dict[str, list[dict[str, str]]] = {}
    for sys_obj in systems:
        h_refs, m_refs, s_refs, e_refs = _extract_graph_refs(sys_obj.draft_graph or {})
        for hid, items in h_refs.items():
            for it in items:
                hosts_idx.setdefault(hid, []).append({"system_id": sys_obj.id, "system_name": sys_obj.name, **it})
        for mid, items in m_refs.items():
            for it in items:
                mws_idx.setdefault(mid, []).append({"system_id": sys_obj.id, "system_name": sys_obj.name, **it})
        for sid, items in s_refs.items():
            for it in items:
                stgs_idx.setdefault(sid, []).append({"system_id": sys_obj.id, "system_name": sys_obj.name, **it})
        for eid, items in e_refs.items():
            for it in items:
                exts_idx.setdefault(eid, []).append({"system_id": sys_obj.id, "system_name": sys_obj.name, **it})
    return {"hosts": hosts_idx, "middlewares": mws_idx, "storages": stgs_idx, "externals": exts_idx}


def _strip_graph_resolved(graph: dict[str, Any]) -> dict[str, Any]:
    raw_nodes = (graph or {}).get("nodes", [])
    valid_ext_ids = {
        str(n.get("id"))
        for n in raw_nodes
        if n.get("id") and n.get("type") in ("external", "external_layer")
    }
    valid_mw_ids = {
        str(n.get("id"))
        for n in raw_nodes
        if n.get("id") and n.get("type") in ("middleware", "storage", "middleware_layer")
    }
    cleaned_nodes = []
    for n in raw_nodes:
        ncopy = copy.deepcopy(n)
        if isinstance(ncopy.get("data"), dict):
            ncopy["data"].pop("resolved", None)
            for k in list(ncopy["data"].keys()):
                if str(k).startswith("_"):
                    ncopy["data"].pop(k, None)
            if ncopy.get("type") == "service":
                if isinstance(ncopy["data"].get("bound_host_ids"), list):
                    ncopy["data"]["bound_host_ids"] = list(dict.fromkeys(str(x) for x in ncopy["data"]["bound_host_ids"] if x))
                if isinstance(ncopy["data"].get("linked_external_node_ids"), list):
                    ncopy["data"]["linked_external_node_ids"] = list(
                        dict.fromkeys(str(x) for x in ncopy["data"]["linked_external_node_ids"] if str(x) in valid_ext_ids)
                    )
                if isinstance(ncopy["data"].get("linked_middleware_node_ids"), list):
                    ncopy["data"]["linked_middleware_node_ids"] = list(
                        dict.fromkeys(str(x) for x in ncopy["data"]["linked_middleware_node_ids"] if str(x) in valid_mw_ids)
                    )
            elif ncopy.get("type") == "external":
                raw_lsid = ncopy["data"].get("linked_system_id")
                clean_lsid = str(raw_lsid).strip() if raw_lsid is not None else ""
                if clean_lsid:
                    ncopy["data"]["linked_system_id"] = clean_lsid
                else:
                    ncopy["data"].pop("linked_system_id", None)
                if "linked_service_ids" in ncopy["data"]:
                    raw_svcs = ncopy["data"].get("linked_service_ids")
                    if isinstance(raw_svcs, list) and clean_lsid:
                        ncopy["data"]["linked_service_ids"] = list(
                            dict.fromkeys(str(x).strip() for x in raw_svcs if str(x).strip())
                        )
                    else:
                        ncopy["data"].pop("linked_service_ids", None)
        cleaned_nodes.append(ncopy)
    cleaned_edges = []
    for e in (graph or {}).get("edges", []):
        ecopy = copy.deepcopy(e)
        if isinstance(ecopy.get("data"), dict):
            for k in list(ecopy["data"].keys()):
                if str(k).startswith("_"):
                    ecopy["data"].pop(k, None)
        cleaned_edges.append(ecopy)
    return {
        "nodes": cleaned_nodes,
        "edges": cleaned_edges,
    }


async def _validate_graph_allocations(db: AsyncSession, *, system: ArchSystem, candidate_graph: dict[str, Any]) -> None:
    h_refs, m_refs, s_refs, e_refs = _extract_graph_refs(candidate_graph)
    all_systems = (await db.execute(select(ArchSystem).where(ArchSystem.id != system.id))).scalars().all()
    other_hosts: dict[str, list[str]] = {}
    other_mws: dict[str, list[str]] = {}
    other_stgs: dict[str, list[str]] = {}
    for other in all_systems:
        oh, om, os_, _oe = _extract_graph_refs(other.draft_graph or {})
        for hid in oh:
            other_hosts.setdefault(hid, []).append(other.name)
        for mid in om:
            other_mws.setdefault(mid, []).append(other.name)
        for sid in os_:
            other_stgs.setdefault(sid, []).append(other.name)

    if h_refs:
        db_hosts = {h.id: h for h in (await db.execute(select(ArchHost).where(ArchHost.id.in_(list(h_refs.keys()))))).scalars().all()}
        for hid, usages in h_refs.items():
            h = db_hosts.get(hid)
            if not h:
                raise ValueError(f"引用的计算资源不存在: {hid}")
            res_label = "容器" if (h.resource_type or "vm") == "container" else "虚机"
            if h.status == "retired":
                raise ValueError(f"{res_label} {h.host_name} ({h.service_ip}) 已确认下线，无法继续使用")
            if sum(1 for u in usages if u["usage_kind"] == "host_container") > 1:
                raise ArchConflictError(f"{res_label} {h.host_name} ({h.service_ip}) 在当前画布中被重复放为多个容器节点")
            if h.owner_system_id and not _asset_visible_to_system(h, system.id):
                raise ArchConflictError(f"{res_label} {h.host_name} ({h.service_ip}) 未分享给当前系统「{system.name}」，请先由归属系统负责人或管理员在全局资源池中分享")
            if h.allocation_mode != "shared" and not (h.shared_system_ids or []) and hid in other_hosts:
                raise ArchConflictError(f"专属{res_label} {h.host_name} ({h.service_ip}) 已被系统「{other_hosts[hid][0]}」消耗（如需跨系统共用请先在全局资源池中分享）")

    if m_refs:
        db_mws = {m.id: m for m in (await db.execute(select(ArchMiddleware).where(ArchMiddleware.id.in_(list(m_refs.keys()))))).scalars().all()}
        for mid in m_refs:
            mw = db_mws.get(mid)
            if not mw:
                raise ValueError(f"引用的中间件资源不存在: {mid}")
            if mw.status == "retired":
                raise ValueError(f"中间件 {mw.name} 已确认下线，无法继续使用")
            if mw.owner_system_id and not _asset_visible_to_system(mw, system.id):
                raise ArchConflictError(f"中间件 {mw.name} 未分享给当前系统「{system.name}」，请先由归属系统负责人或管理员在全局资源池中分享")
            if mw.allocation_mode != "shared" and not (mw.shared_system_ids or []) and mid in other_mws:
                raise ArchConflictError(f"专属中间件 {mw.name} 已被系统「{other_mws[mid][0]}」占用（如需跨系统使用请先在全局资源池中分享）")

    if s_refs:
        db_stgs = {s.id: s for s in (await db.execute(select(ArchStorage).where(ArchStorage.id.in_(list(s_refs.keys()))))).scalars().all()}
        for sid in s_refs:
            stg = db_stgs.get(sid)
            if not stg:
                raise ValueError(f"引用的存储资源不存在: {sid}")
            if stg.status == "retired":
                raise ValueError(f"存储 {stg.nfs_direct_name} 已确认下线，无法继续使用")
            if stg.owner_system_id and not _asset_visible_to_system(stg, system.id):
                raise ArchConflictError(f"存储 {stg.nfs_direct_name} 未分享给当前系统「{system.name}」，请先由归属系统负责人或管理员在全局资源池中分享")
            if stg.allocation_mode != "shared" and not (stg.shared_system_ids or []) and sid in other_stgs:
                raise ArchConflictError(f"专属存储 {stg.nfs_direct_name} 已被系统「{other_stgs[sid][0]}」占用")

    if e_refs:
        db_exts = {e.id: e for e in (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.id.in_(list(e_refs.keys()))))).scalars().all()}
        for eid in e_refs:
            ext = db_exts.get(eid)
            if not ext:
                raise ValueError(f"引用的外部系统不存在: {eid}")
            if ext.status == "retired":
                raise ValueError(f"外部系统 {ext.peer_system_name} 已确认下线，无法继续使用")
            if not _asset_visible_to_system(ext, system.id):
                raise ArchConflictError(f"外部系统 {ext.peer_system_name} 未分享给当前系统「{system.name}」，请先由归属系统负责人或管理员在全局资源池中分享")

    linked_sys_ids: set[str] = set()
    for node in (candidate_graph or {}).get("nodes", []):
        if node.get("type") != "external":
            continue
        lsid = str((node.get("data") or {}).get("linked_system_id") or "").strip()
        if not lsid:
            continue
        if lsid == system.id:
            raise ValueError("外部系统节点不能关联当前业务系统自身")
        linked_sys_ids.add(lsid)
    if linked_sys_ids:
        valid_other_ids = {s.id for s in all_systems}
        missing_lsids = sorted(linked_sys_ids - valid_other_ids)
        if missing_lsids:
            raise ValueError(f"关联的业务系统不存在: {missing_lsids[0]}")


def _extract_system_services_from_graph(
    graph: dict[str, Any],
    hosts_map: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    services: list[dict[str, Any]] = []
    for node in (graph or {}).get("nodes", []):
        if node.get("type") != "service":
            continue
        nid = str(node.get("id") or "").strip()
        if not nid:
            continue
        ndata = node.get("data") or {}
        label = str(ndata.get("label") or nid).strip() or nid
        host_ids = list(dict.fromkeys(str(x) for x in (ndata.get("bound_host_ids") or []) if x))
        ips: list[str] = []
        for hid in host_ids:
            hinfo = hosts_map.get(hid)
            ip = str((hinfo or {}).get("service_ip") or "").strip()
            if ip and ip != "已移除":
                ips.append(ip)
        services.append({
            "id": nid,
            "label": label,
            "bound_host_count": len(host_ids),
            "ips": list(dict.fromkeys(ips)),
        })
    services.sort(key=lambda item: (item["label"].lower(), item["id"]))
    return services


async def _load_preferred_system_graphs(
    db: AsyncSession,
    systems: list[ArchSystem],
) -> dict[str, tuple[dict[str, Any], str, int]]:
    ver_pairs = [(s.id, int(s.published_version)) for s in systems if int(s.published_version or 0) > 0]
    ver_map: dict[tuple[str, int], dict[str, Any]] = {}
    if ver_pairs:
        ver_rows = (
            await db.execute(
                select(ArchDiagramVersion).where(
                    tuple_(ArchDiagramVersion.system_id, ArchDiagramVersion.version_no).in_(ver_pairs)
                )
            )
        ).scalars().all()
        for v in ver_rows:
            ver_map[(v.system_id, v.version_no)] = v.snapshot_graph or {"nodes": [], "edges": []}

    out: dict[str, tuple[dict[str, Any], str, int]] = {}
    for s in systems:
        pver = int(s.published_version or 0)
        if pver > 0 and (s.id, pver) in ver_map:
            out[s.id] = (ver_map[(s.id, pver)], "published", pver)
        else:
            out[s.id] = (s.draft_graph or {"nodes": [], "edges": []}, "draft", 0)
    return out


async def _build_linked_systems_lookup(
    db: AsyncSession,
    linked_sys_ids: set[str],
) -> tuple[dict[str, ArchSystem], dict[str, tuple[str, int, dict[str, dict[str, Any]]]]]:
    if not linked_sys_ids:
        return {}, {}
    sys_rows = (await db.execute(select(ArchSystem).where(ArchSystem.id.in_(list(linked_sys_ids))))).scalars().all()
    sys_map = {s.id: s for s in sys_rows}
    pref_graphs = await _load_preferred_system_graphs(db, sys_rows)

    needed_host_ids: set[str] = set()
    for target_graph, _src, _pver in pref_graphs.values():
        for n in (target_graph or {}).get("nodes", []):
            if n.get("type") == "service":
                for hid in (n.get("data") or {}).get("bound_host_ids") or []:
                    if hid:
                        needed_host_ids.add(str(hid))
    linked_hosts_map: dict[str, dict[str, Any]] = {}
    if needed_host_ids:
        hrows = (await db.execute(select(ArchHost).where(ArchHost.id.in_(list(needed_host_ids))))).scalars().all()
        linked_hosts_map = {h.id: _host_dict(h) for h in hrows}

    svc_lookup: dict[str, tuple[str, int, dict[str, dict[str, Any]]]] = {}
    for sid, (target_graph, src_kind, pver) in pref_graphs.items():
        svcs = _extract_system_services_from_graph(target_graph, linked_hosts_map)
        svc_lookup[sid] = (src_kind, pver, {item["id"]: item for item in svcs})
    return sys_map, svc_lookup


def _resolve_node_linked_system(
    data: dict[str, Any],
    linked_sys_map: dict[str, ArchSystem],
    linked_svc_lookup: dict[str, tuple[str, int, dict[str, dict[str, Any]]]],
) -> tuple[dict[str, Any] | None, bool]:
    lsid = str(data.get("linked_system_id") or "").strip()
    if not lsid:
        return None, False
    target_sys = linked_sys_map.get(lsid)
    if not target_sys:
        return {
            "id": lsid,
            "code": "",
            "name": str(data.get("label") or lsid),
            "source": "draft",
            "published_version": 0,
            "missing": True,
            "services": [],
        }, True
    src_kind, pver, svc_by_id = linked_svc_lookup.get(lsid, ("draft", 0, {}))
    raw_svc_ids = list(dict.fromkeys(str(x).strip() for x in (data.get("linked_service_ids") or []) if str(x).strip()))
    resolved_svcs: list[dict[str, Any]] = []
    any_svc_missing = False
    for svc_id in raw_svc_ids:
        sinfo = svc_by_id.get(svc_id)
        if sinfo:
            resolved_svcs.append({**sinfo, "missing": False})
        else:
            any_svc_missing = True
            resolved_svcs.append({
                "id": svc_id,
                "label": f"已移除服务 ({svc_id})",
                "bound_host_count": 0,
                "ips": [],
                "missing": True,
            })
    return {
        "id": target_sys.id,
        "code": target_sys.code,
        "name": target_sys.name,
        "source": src_kind,
        "published_version": pver,
        "missing": False,
        "services": resolved_svcs,
    }, any_svc_missing


async def _hydrate_graph(db: AsyncSession, graph: dict[str, Any], alloc_idx: dict[str, Any] | None = None) -> dict[str, Any]:
    h_refs, m_refs, s_refs, e_refs = _extract_graph_refs(graph)
    hosts_map = {}
    if h_refs:
        rows = (await db.execute(select(ArchHost).where(ArchHost.id.in_(list(h_refs.keys()))))).scalars().all()
        hosts_map = {h.id: _host_dict(h) for h in rows}
    mws_map = {}
    if m_refs:
        rows = (await db.execute(select(ArchMiddleware).where(ArchMiddleware.id.in_(list(m_refs.keys()))))).scalars().all()
        mws_map = {m.id: _mw_dict(m) for m in rows}
    stgs_map = {}
    if s_refs:
        rows = (await db.execute(select(ArchStorage).where(ArchStorage.id.in_(list(s_refs.keys()))))).scalars().all()
        stgs_map = {s.id: _storage_dict(s) for s in rows}
    exts_map = {}
    if e_refs:
        rows = (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.id.in_(list(e_refs.keys()))))).scalars().all()
        exts_map = {e.id: _external_dict(e) for e in rows}

    linked_sys_ids = {
        str((raw.get("data") or {}).get("linked_system_id") or "").strip()
        for raw in (graph or {}).get("nodes", [])
        if raw.get("type") == "external" and str((raw.get("data") or {}).get("linked_system_id") or "").strip()
    }
    linked_sys_map, linked_svc_lookup = await _build_linked_systems_lookup(db, linked_sys_ids)

    idx = alloc_idx or await compute_allocation_index(db)
    out_nodes = []
    for raw in (graph or {}).get("nodes", []):
        node = copy.deepcopy(raw)
        ntype = node.get("type")
        data = dict(node.get("data") or {})
        if ntype == "service":
            bound_hosts = []
            has_missing = False
            for hid in data.get("bound_host_ids") or []:
                hinfo = hosts_map.get(hid)
                if hinfo:
                    bound_hosts.append(hinfo)
                    if hinfo["status"] == "missing_suspected":
                        has_missing = True
                else:
                    bound_hosts.append({"id": hid, "host_name": hid, "service_ip": "已移除", "status": "missing_suspected"})
                    has_missing = True
            data["resolved"] = {"hosts": bound_hosts, "has_missing": has_missing}
        elif ntype == "host_container" and data.get("host_id"):
            hid = data["host_id"]
            hinfo = hosts_map.get(hid)
            refs = idx["hosts"].get(hid, [])
            data["resolved"] = {
                "host": hinfo,
                "reference_count": len({r["system_id"] for r in refs}),
                "has_missing": (hinfo is None or hinfo["status"] == "missing_suspected"),
            }
        elif ntype == "middleware" and data.get("middleware_id"):
            mid = data["middleware_id"]
            minfo = mws_map.get(mid)
            refs = idx["middlewares"].get(mid, [])
            data["resolved"] = {
                "middleware": minfo,
                "reference_count": len({r["system_id"] for r in refs}),
                "has_missing": (minfo is None or minfo["status"] == "missing_suspected"),
            }
        elif ntype == "storage" and data.get("storage_id"):
            sid = data["storage_id"]
            sinfo = stgs_map.get(sid)
            refs = idx["storages"].get(sid, [])
            data["resolved"] = {
                "storage": sinfo,
                "reference_count": len({r["system_id"] for r in refs}),
                "has_missing": (sinfo is None or sinfo["status"] == "missing_suspected"),
            }
        elif ntype == "external":
            eid = data.get("external_id")
            linked_info, linked_svc_missing = _resolve_node_linked_system(data, linked_sys_map, linked_svc_lookup)
            if eid or linked_info is not None:
                einfo = exts_map.get(eid) if eid else None
                ext_missing = bool(eid) and (einfo is None or einfo["status"] == "missing_suspected")
                linked_missing = bool(linked_info and (linked_info.get("missing") or linked_svc_missing))
                resolved_payload: dict[str, Any] = {"has_missing": ext_missing or linked_missing}
                if eid:
                    resolved_payload["external"] = einfo
                    resolved_payload["reference_count"] = len({r["system_id"] for r in idx["externals"].get(eid, [])})
                if linked_info is not None:
                    resolved_payload["linked_system"] = linked_info
                data["resolved"] = resolved_payload
        node["data"] = data
        out_nodes.append(node)
    return {"nodes": out_nodes, "edges": copy.deepcopy((graph or {}).get("edges", []))}


def _release_task_brief(t: ArchReleaseTask) -> dict[str, Any]:
    return {
        "id": t.id,
        "week_key": t.week_key,
        "excel_system_name": t.excel_system_name,
        "release_date": t.release_date,
        "status": t.status,
        "owner_names": list(t.owner_names or []),
        "llm_summary": t.llm_summary,
        "llm_impact_level": t.llm_impact_level,
        "llm_reasons": list(t.llm_reasons_json or []),
        "llm_suggested_checks": list(t.llm_suggested_checks_json or []),
        "item_count": len(t.raw_items_json or []),
    }


def _system_public(
    s: ArchSystem,
    principal: Principal,
    *,
    stats: dict[str, int] | None = None,
    pending_tasks: list[ArchReleaseTask] | None = None,
) -> dict[str, Any]:
    ptasks = pending_tasks or []
    return {
        "id": s.id,
        "code": s.code,
        "name": s.name,
        "description": s.description,
        "owner_username": s.owner_username,
        "collaborators": list(s.collaborators or []),
        "aliases": list(s.aliases or []),
        "draft_revision": s.draft_revision,
        "published_version": s.published_version,
        "has_unpublished_changes": s.has_unpublished_changes,
        "can_edit": can_edit_system(s, principal),
        "pending_release_count": len(ptasks),
        "latest_pending_release": _release_task_brief(ptasks[0]) if ptasks else None,
        "stats": stats or {"node_count": len((s.draft_graph or {}).get("nodes", [])), "edge_count": len((s.draft_graph or {}).get("edges", []))},
        "created_at": s.created_at.isoformat() if s.created_at else "",
        "updated_at": s.updated_at.isoformat() if s.updated_at else "",
    }


async def _get_system_or_404(db: AsyncSession, system_id: str) -> ArchSystem:
    sys_obj = (await db.execute(select(ArchSystem).where(ArchSystem.id == system_id))).scalar_one_or_none()
    if not sys_obj:
        raise ArchNotFoundError(f"业务系统不存在: {system_id}")
    return sys_obj


async def list_linkable_systems(db: AsyncSession, principal: Principal) -> list[dict[str, Any]]:
    # 跨团队连线只开放系统标识、别名与发布版本，不返回成员或画布。
    systems = (await db.execute(select(ArchSystem).order_by(ArchSystem.name.asc(), ArchSystem.code.asc()))).scalars().all()
    return [
        {
            "id": s.id,
            "code": s.code,
            "name": s.name,
            "aliases": list(s.aliases or []),
            "published_version": int(s.published_version or 0),
        }
        for s in systems
    ]


async def list_systems(db: AsyncSession, principal: Principal) -> list[dict[str, Any]]:
    all_systems = (await db.execute(select(ArchSystem).order_by(ArchSystem.updated_at.desc()))).scalars().all()
    systems = [s for s in all_systems if can_view_system_in_list(s, principal)]
    if not systems:
        return []
    hosts = (await db.execute(select(ArchHost).where(ArchHost.status != "retired"))).scalars().all()
    mws = (await db.execute(select(ArchMiddleware).where(ArchMiddleware.status != "retired"))).scalars().all()
    exts = (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.status != "retired"))).scalars().all()
    open_tasks = (
        await db.execute(
            select(ArchReleaseTask)
            .where(ArchReleaseTask.matched_system_id.is_not(None), ArchReleaseTask.status.in_(("pending", "in_update")))
            .order_by(ArchReleaseTask.release_date.desc(), ArchReleaseTask.updated_at.desc())
        )
    ).scalars().all()
    tasks_by_sys: dict[str, list[ArchReleaseTask]] = {}
    for t in open_tasks:
        if t.matched_system_id:
            tasks_by_sys.setdefault(t.matched_system_id, []).append(t)
    out = []
    for s in systems:
        sys_hosts_all = [h for h in hosts if h.owner_system_id == s.id]
        sys_vms = [h for h in sys_hosts_all if (h.resource_type or "vm") != "container"]
        sys_ctrs = [h for h in sys_hosts_all if (h.resource_type or "vm") == "container"]
        sys_mws = [m for m in mws if m.owner_system_id == s.id]
        sys_exts = [e for e in exts if e.owner_system_id == s.id]
        missing = (
            sum(1 for h in sys_hosts_all if h.status == "missing_suspected")
            + sum(1 for m in sys_mws if m.status == "missing_suspected")
            + sum(1 for e in sys_exts if e.status == "missing_suspected")
        )
        stats = {
            "node_count": len((s.draft_graph or {}).get("nodes", [])),
            "edge_count": len((s.draft_graph or {}).get("edges", [])),
            "host_count": len(sys_vms),
            "container_count": len(sys_ctrs),
            "middleware_count": len(sys_mws),
            "external_count": len(sys_exts),
            "missing_count": missing,
        }
        out.append(_system_public(s, principal, stats=stats, pending_tasks=tasks_by_sys.get(s.id)))
    return out


def _clean_aliases(aliases: list[str] | None) -> list[str]:
    """Trim, drop empty entries, and deduplicate aliases case-insensitively."""
    seen: set[str] = set()
    cleaned: list[str] = []
    for raw in aliases or []:
        val = str(raw or "").strip()
        key = val.casefold()
        if not val or key in seen:
            continue
        seen.add(key)
        cleaned.append(val)
    return cleaned


async def create_system(
    db: AsyncSession,
    *,
    code: str,
    name: str,
    description: str,
    collaborators: list[str],
    principal: Principal,
    aliases: list[str] | None = None,
) -> dict[str, Any]:
    clean_code = code.strip().lower()
    if not clean_code or not name.strip():
        raise ValueError("系统编码与名称不能为空")
    dup = (await db.execute(select(ArchSystem).where(ArchSystem.code == clean_code))).scalar_one_or_none()
    if dup:
        raise ArchConflictError(f"系统编码已存在: {clean_code}")
    sys_obj = ArchSystem(
        code=clean_code,
        name=name.strip(),
        description=description.strip(),
        owner_username=principal.username,
        collaborators=[c.strip() for c in collaborators if c.strip() and c.strip() != principal.username],
        aliases=_clean_aliases(aliases),
        draft_graph={"nodes": [], "edges": []},
    )
    db.add(sys_obj)
    await db.commit()
    await db.refresh(sys_obj)
    await record_audit(db, actor=principal.username, action="arch.system.create", resource_type="arch_system", resource_id=sys_obj.id, detail={"code": sys_obj.code, "name": sys_obj.name})
    return _system_public(sys_obj, principal)


async def update_system(
    db: AsyncSession,
    *,
    system_id: str,
    name: str | None,
    description: str | None,
    owner_username: str | None,
    collaborators: list[str] | None,
    principal: Principal,
    code: str | None = None,
    aliases: list[str] | None = None,
) -> dict[str, Any]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_edit_system(sys_obj, principal)
    if code is not None:
        clean_code = code.strip().lower()
        if not clean_code:
            raise ValueError("系统编码不能为空")
        if clean_code != sys_obj.code:
            dup = (
                await db.execute(
                    select(ArchSystem).where(ArchSystem.code == clean_code, ArchSystem.id != sys_obj.id)
                )
            ).scalar_one_or_none()
            if dup:
                raise ArchConflictError(f"系统编码已存在: {clean_code}")
            sys_obj.code = clean_code
    if name is not None and name.strip():
        sys_obj.name = name.strip()
    if description is not None:
        sys_obj.description = description.strip()
    if owner_username is not None and owner_username.strip():
        if not (principal.is_admin or "arch:manage" in principal.permissions or principal.username == sys_obj.owner_username):
            raise PermissionError("仅系统负责人或管理员可变更负责人")
        sys_obj.owner_username = owner_username.strip()
    if collaborators is not None:
        sys_obj.collaborators = sorted({c.strip() for c in collaborators if c.strip() and c.strip() != sys_obj.owner_username})
    if aliases is not None:
        sys_obj.aliases = _clean_aliases(aliases)
    await db.commit()
    await db.refresh(sys_obj)
    await record_audit(db, actor=principal.username, action="arch.system.update", resource_type="arch_system", resource_id=sys_obj.id, detail={"code": sys_obj.code, "name": sys_obj.name, "owner": sys_obj.owner_username})
    return _system_public(sys_obj, principal)


async def delete_system(db: AsyncSession, *, system_id: str, principal: Principal) -> dict[str, Any]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_edit_system(sys_obj, principal)
    # External resources, unlike other pool assets, cascade on owner deletion.
    external_ids = (await db.execute(
        select(ArchExternalSystem.id).where(ArchExternalSystem.owner_system_id == system_id)
    )).scalars().all()
    if external_ids:
        if not principal.is_admin:
            raise PermissionError("删除该业务系统将同时删除其外部系统资源，仅管理员可执行")
        refs = (await compute_allocation_index(db))["externals"]
        if any(r["system_id"] != system_id for eid in external_ids for r in refs.get(eid, [])):
            raise ArchConflictError("该业务系统的外部系统资源仍被其他架构图引用，请先移除引用后再删除")
    await db.delete(sys_obj)
    await db.commit()
    await record_audit(db, actor=principal.username, action="arch.system.delete", resource_type="arch_system", resource_id=system_id, detail={"code": sys_obj.code})
    return {"deleted": system_id}


async def _refresh_linked_systems_only(db: AsyncSession, graph: dict[str, Any] | None) -> dict[str, Any] | None:
    if not graph:
        return graph
    linked_sys_ids = {
        str((raw.get("data") or {}).get("linked_system_id") or "").strip()
        for raw in (graph or {}).get("nodes", [])
        if raw.get("type") == "external" and str((raw.get("data") or {}).get("linked_system_id") or "").strip()
    }
    if not linked_sys_ids:
        return graph
    linked_sys_map, linked_svc_lookup = await _build_linked_systems_lookup(db, linked_sys_ids)
    out_nodes = []
    for raw in graph.get("nodes", []):
        if raw.get("type") != "external" or not str((raw.get("data") or {}).get("linked_system_id") or "").strip():
            out_nodes.append(raw)
            continue
        ncopy = copy.deepcopy(raw)
        ndata = dict(ncopy.get("data") or {})
        linked_info, linked_svc_missing = _resolve_node_linked_system(ndata, linked_sys_map, linked_svc_lookup)
        prev_resolved = dict(ndata.get("resolved") or {})
        ext_missing = False
        if ndata.get("external_id"):
            einfo = prev_resolved.get("external")
            ext_missing = einfo is None or einfo.get("status") == "missing_suspected"
        linked_missing = bool(linked_info and (linked_info.get("missing") or linked_svc_missing))
        prev_resolved["linked_system"] = linked_info
        prev_resolved["has_missing"] = ext_missing or linked_missing
        ndata["resolved"] = prev_resolved
        ncopy["data"] = ndata
        out_nodes.append(ncopy)
    return {"nodes": out_nodes, "edges": graph.get("edges", [])}


def _service_reference(service: dict[str, Any]) -> dict[str, Any]:
    return {key: service[key] for key in ("id", "label", "missing") if key in service}


async def _limit_linked_services(
    db: AsyncSession, principal: Principal, *graphs: dict[str, Any] | None,
) -> None:
    """Apply current membership to response copies, including links frozen in older snapshots."""
    if _is_arch_manager(principal):
        return
    links = []
    for graph in graphs:
        for node in (graph or {}).get("nodes", []):
            if node.get("type") == "external":
                resolved = (node.get("data") or {}).get("resolved") or {}
                if link := resolved.get("linked_system"):
                    links.append(link)
    if not links:
        return
    targets = await db.scalars(
        select(ArchSystem).where(ArchSystem.id.in_({link["id"] for link in links}))
        .options(load_only(ArchSystem.id, ArchSystem.owner_username, ArchSystem.collaborators))
    )
    visible = {s.id for s in targets if can_view_system_in_list(s, principal)}
    for link in links:
        if link["id"] not in visible:
            link["services"] = [_service_reference(s) for s in link.get("services", [])]


async def list_system_services(db: AsyncSession, *, system_id: str, principal: Principal) -> dict[str, Any]:
    # 跨团队连线只开放服务节点引用，完整图数据由 get_system_canvas 验权。
    sys_obj = await _get_system_or_404(db, system_id)
    _, svc_lookup = await _build_linked_systems_lookup(db, {sys_obj.id})
    src_kind, pver, svc_by_id = svc_lookup.get(sys_obj.id, ("draft", 0, {}))
    services = sorted(svc_by_id.values(), key=lambda item: (item["label"].lower(), item["id"]))
    if not can_view_system_in_list(sys_obj, principal):
        services = [_service_reference(s) for s in services]
    return {
        "system_id": sys_obj.id,
        "system_code": sys_obj.code,
        "system_name": sys_obj.name,
        "source": src_kind,
        "published_version": pver,
        "services": services,
    }


async def get_system_canvas(db: AsyncSession, *, system_id: str, principal: Principal) -> dict[str, Any]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_view_system(sys_obj, principal)
    alloc_idx = await compute_allocation_index(db)
    draft_hydrated = await _hydrate_graph(db, sys_obj.draft_graph or {"nodes": [], "edges": []}, alloc_idx)
    latest_ver = (
        await db.execute(
            select(ArchDiagramVersion)
            .where(ArchDiagramVersion.system_id == system_id)
            .order_by(ArchDiagramVersion.version_no.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    published_hydrated = await _refresh_linked_systems_only(db, latest_ver.snapshot_graph) if latest_ver else None
    await _limit_linked_services(db, principal, draft_hydrated, published_hydrated)
    open_tasks = (
        await db.execute(
            select(ArchReleaseTask)
            .where(ArchReleaseTask.matched_system_id == system_id, ArchReleaseTask.status.in_(("pending", "in_update")))
            .order_by(ArchReleaseTask.release_date.desc(), ArchReleaseTask.updated_at.desc())
        )
    ).scalars().all()
    return {
        "system": _system_public(sys_obj, principal, pending_tasks=open_tasks),
        "draft_graph": draft_hydrated,
        "published_graph": published_hydrated,
        "pending_release_tasks": [_release_task_brief(t) for t in open_tasks],
        "latest_version": {
            "version_no": latest_ver.version_no,
            "release_batch": latest_ver.release_batch,
            "summary": latest_ver.summary,
            "published_by": latest_ver.published_by,
            "published_at": latest_ver.published_at.isoformat() if latest_ver.published_at else "",
        } if latest_ver else None,
    }


async def _editable_draft(
    db: AsyncSession, system_id: str, principal: Principal, expected_revision: int | None,
) -> ArchSystem:
    system = await _get_system_or_404(db, system_id)
    _require_edit_system(system, principal)
    if expected_revision is not None and system.draft_revision != expected_revision:
        raise ArchConflictError(f"草稿版本冲突（当前为 rev {system.draft_revision}，请刷新后重试）")
    return system


async def _write_draft(
    db: AsyncSession,
    system: ArchSystem,
    graph: dict[str, Any],
    *,
    unpublished: bool,
    version: int | None = None,
) -> None:
    # Reserve the revision before inserting a version or closing release tasks.
    revision = system.draft_revision
    stmt = update(ArchSystem).where(
        ArchSystem.id == system.id, ArchSystem.draft_revision == revision,
    ).values(draft_graph=graph, draft_revision=revision + 1, has_unpublished_changes=unpublished)
    if version is not None:
        stmt = stmt.values(published_version=version)
    result = await db.execute(stmt)
    if result.rowcount != 1:
        await db.rollback()
        raise ArchConflictError("草稿已被其他操作更新，请刷新后重试")


async def save_draft(
    db: AsyncSession,
    *,
    system_id: str,
    graph: dict[str, Any],
    expected_draft_revision: int,
    principal: Principal,
) -> dict[str, Any]:
    sys_obj = await _editable_draft(db, system_id, principal, expected_draft_revision)
    stripped = _strip_graph_resolved(graph)
    await _validate_graph_allocations(db, system=sys_obj, candidate_graph=stripped)
    await _write_draft(db, sys_obj, stripped, unpublished=True)
    await db.commit()
    await db.refresh(sys_obj)
    return await get_system_canvas(db, system_id=system_id, principal=principal)


async def discard_draft(
    db: AsyncSession, *, system_id: str, principal: Principal, expected_draft_revision: int | None = None,
) -> dict[str, Any]:
    sys_obj = await _editable_draft(db, system_id, principal, expected_draft_revision)
    latest_ver = (
        await db.execute(
            select(ArchDiagramVersion)
            .where(ArchDiagramVersion.system_id == system_id)
            .order_by(ArchDiagramVersion.version_no.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    target = _strip_graph_resolved(latest_ver.snapshot_graph if latest_ver else {"nodes": [], "edges": []})
    await _validate_graph_allocations(db, system=sys_obj, candidate_graph=target)
    await _write_draft(db, sys_obj, target, unpublished=False)
    await db.commit()
    return await get_system_canvas(db, system_id=system_id, principal=principal)


async def _create_next_version(
    db: AsyncSession,
    *,
    sys_obj: ArchSystem,
    candidate: dict[str, Any],
    release_batch: str,
    summary_or_default: Callable[[int], str],
    published_by: str,
) -> ArchDiagramVersion:
    await _validate_graph_allocations(db, system=sys_obj, candidate_graph=candidate)
    frozen_snapshot = await _hydrate_graph(db, candidate)
    prev_ver = (
        await db.execute(
            select(ArchDiagramVersion)
            .where(ArchDiagramVersion.system_id == sys_obj.id)
            .order_by(ArchDiagramVersion.version_no.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    next_ver_no = (prev_ver.version_no if prev_ver else 0) + 1
    diff_obj = compute_graph_diff(prev_ver.snapshot_graph if prev_ver else {"nodes": [], "edges": []}, frozen_snapshot)
    ver = ArchDiagramVersion(
        system_id=sys_obj.id,
        version_no=next_ver_no,
        release_batch=release_batch,
        summary=summary_or_default(next_ver_no),
        snapshot_graph=frozen_snapshot,
        diff_summary=diff_obj["summary"],
        published_by=published_by,
    )
    await _write_draft(db, sys_obj, candidate, unpublished=False, version=next_ver_no)
    db.add(ver)
    return ver


async def publish_version(
    db: AsyncSession,
    *,
    system_id: str,
    expected_draft_revision: int,
    summary: str,
    release_batch: str,
    graph: dict[str, Any] | None,
    principal: Principal,
) -> dict[str, Any]:
    sys_obj = await _editable_draft(db, system_id, principal, expected_draft_revision)
    candidate = _strip_graph_resolved(graph) if graph is not None else _strip_graph_resolved(sys_obj.draft_graph or {})
    ver = await _create_next_version(
        db,
        sys_obj=sys_obj,
        candidate=candidate,
        release_batch=release_batch.strip(),
        summary_or_default=lambda n: summary.strip() or f"发布版本 v{n}",
        published_by=principal.username,
    )
    next_ver_no = ver.version_no
    open_tasks = (
        await db.execute(
            select(ArchReleaseTask).where(
                ArchReleaseTask.matched_system_id == system_id,
                ArchReleaseTask.status.in_(("pending", "in_update")),
            )
        )
    ).scalars().all()
    closed_task_ids: list[str] = []
    now_utc = datetime.now(timezone.utc)
    for t in open_tasks:
        t.status = "updated"
        t.published_version_no = next_ver_no
        t.confirmed_by = principal.username
        t.confirmed_at = now_utc
        if not t.confirm_note:
            t.confirm_note = f"随拓扑版本 v{next_ver_no} 发布自动核销"
        closed_task_ids.append(t.id)
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="arch.version.publish", resource_type="arch_system",
        resource_id=system_id, detail={"version_no": next_ver_no, "release_batch": release_batch.strip(), "summary": ver.summary, "closed_release_task_ids": closed_task_ids},
    )
    return {
        "version": {
            "id": ver.id,
            "version_no": ver.version_no,
            "release_batch": ver.release_batch,
            "summary": ver.summary,
            "diff_summary": ver.diff_summary,
            "published_by": ver.published_by,
            "published_at": ver.published_at.isoformat() if ver.published_at else "",
        },
        "closed_release_task_ids": closed_task_ids,
        "canvas": await get_system_canvas(db, system_id=system_id, principal=principal),
    }


async def list_versions(db: AsyncSession, *, system_id: str, principal: Principal) -> list[dict[str, Any]]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_view_system(sys_obj, principal)
    rows = (
        await db.execute(
            select(ArchDiagramVersion).where(ArchDiagramVersion.system_id == system_id).order_by(ArchDiagramVersion.version_no.desc())
        )
    ).scalars().all()
    return [
        {
            "id": v.id,
            "system_id": v.system_id,
            "version_no": v.version_no,
            "release_batch": v.release_batch,
            "summary": v.summary,
            "diff_summary": v.diff_summary or {},
            "published_by": v.published_by,
            "published_at": v.published_at.isoformat() if v.published_at else "",
            "node_count": len((v.snapshot_graph or {}).get("nodes", [])),
            "edge_count": len((v.snapshot_graph or {}).get("edges", [])),
        }
        for v in rows
    ]


async def get_version(db: AsyncSession, *, system_id: str, principal: Principal, version_no: int) -> dict[str, Any]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_view_system(sys_obj, principal)
    ver = (
        await db.execute(
            select(ArchDiagramVersion).where(ArchDiagramVersion.system_id == system_id, ArchDiagramVersion.version_no == version_no)
        )
    ).scalar_one_or_none()
    if not ver:
        raise ArchNotFoundError(f"版本不存在: v{version_no}")
    snapshot = copy.deepcopy(ver.snapshot_graph)
    await _limit_linked_services(db, principal, snapshot)
    return {
        "id": ver.id,
        "system_id": ver.system_id,
        "version_no": ver.version_no,
        "release_batch": ver.release_batch,
        "summary": ver.summary,
        "snapshot_graph": snapshot,
        "diff_summary": ver.diff_summary or {},
        "published_by": ver.published_by,
        "published_at": ver.published_at.isoformat() if ver.published_at else "",
    }


async def diff_versions(db: AsyncSession, *, system_id: str, principal: Principal, from_version: int, to_version: int) -> dict[str, Any]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_view_system(sys_obj, principal)

    async def _load_graph(vno: int) -> dict[str, Any]:
        if vno == 0:
            draft = await _hydrate_graph(db, sys_obj.draft_graph or {"nodes": [], "edges": []})
            await _limit_linked_services(db, principal, draft)
            return draft
        ver = await get_version(db, system_id=system_id, principal=principal, version_no=vno)
        return ver["snapshot_graph"]

    base_graph = await _load_graph(from_version)
    target_graph = await _load_graph(to_version)
    diff = compute_graph_diff(base_graph, target_graph)
    return {
        "system_id": system_id,
        "from_version": from_version,
        "to_version": to_version,
        "base_graph": base_graph,
        "target_graph": target_graph,
        "diff": diff,
    }


async def rollback_version(
    db: AsyncSession,
    *,
    system_id: str,
    target_version: int,
    summary: str,
    principal: Principal,
    expected_draft_revision: int | None = None,
) -> dict[str, Any]:
    sys_obj = await _editable_draft(db, system_id, principal, expected_draft_revision)
    target = await get_version(db, system_id=system_id, principal=principal, version_no=target_version)
    candidate = _strip_graph_resolved(target["snapshot_graph"])
    ver = await _create_next_version(
        db,
        sys_obj=sys_obj,
        candidate=candidate,
        release_batch="",
        summary_or_default=lambda _n: summary.strip() or f"回滚至 v{target_version}",
        published_by=principal.username,
    )
    next_ver_no = ver.version_no
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="arch.version.rollback", resource_type="arch_system",
        resource_id=system_id, detail={"from_target_version": target_version, "new_version_no": next_ver_no},
    )
    return {
        "version": {"id": ver.id, "version_no": ver.version_no, "summary": ver.summary},
        "canvas": await get_system_canvas(db, system_id=system_id, principal=principal),
    }


async def list_pool(
    db: AsyncSession,
    *,
    owner_system_id: str | None = None,
    allocation_state: str = "all",
    q: str = "",
    kind: str | None = None,
    page: int | None = None,
    page_size: int | None = None,
    visible_system_id: str | None = None,
    principal: Principal,
) -> dict[str, Any]:
    systems_list = (await db.execute(select(ArchSystem))).scalars().all()
    systems_by_id = {s.id: s for s in systems_list}
    if not _is_arch_manager(principal):
        for system_id in (visible_system_id, owner_system_id):
            if system_id:
                if system_id not in systems_by_id:
                    raise ArchNotFoundError(f"业务系统不存在: {system_id}")
                _require_view_system(systems_by_id[system_id], principal)
    alloc_idx = _allocation_index(systems_list)
    systems = {s.id: s.name for s in systems_list}
    editable_system_ids = {s.id for s in systems_list if can_edit_system(s, principal)}

    hosts_raw = (
        await db.execute(
            select(ArchHost)
            .where(ArchHost.status != "retired")
            .order_by(ArchHost.host_name.asc(), ArchHost.service_ip.asc())
        )
    ).scalars().all()
    hosts_visible = [
        h for h in hosts_raw
        if _asset_visible_to_principal(h, principal=principal, editable_system_ids=editable_system_ids, visible_system_id=visible_system_id)
    ]
    vm_hosts_raw = [h for h in hosts_visible if (h.resource_type or "vm") != "container"]
    ctr_hosts_raw = [h for h in hosts_visible if (h.resource_type or "vm") == "container"]
    mws_raw = [
        m for m in (await db.execute(select(ArchMiddleware).where(ArchMiddleware.status != "retired").order_by(ArchMiddleware.mw_type.asc(), ArchMiddleware.name.asc()))).scalars().all()
        if _asset_visible_to_principal(m, principal=principal, editable_system_ids=editable_system_ids, visible_system_id=visible_system_id)
    ]
    stgs_raw = [
        s for s in (await db.execute(select(ArchStorage).where(ArchStorage.status != "retired").order_by(ArchStorage.nfs_direct_name.asc()))).scalars().all()
        if _asset_visible_to_principal(s, principal=principal, editable_system_ids=editable_system_ids, visible_system_id=visible_system_id)
    ]
    exts_raw = [
        e for e in (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.status != "retired").order_by(ArchExternalSystem.peer_system_name.asc()))).scalars().all()
        if _asset_visible_to_principal(e, principal=principal, editable_system_ids=editable_system_ids, visible_system_id=visible_system_id)
    ]

    kw = q.strip().lower()

    def _enrich(item: dict[str, Any], refs: list[dict[str, str]], search_fields: list[str], *, is_external: bool = False) -> dict[str, Any] | None:
        if owner_system_id and item.get("owner_system_id") != owner_system_id:
            return None
        seen_sys: dict[str, str] = {}
        for r in refs:
            sid = r.get("system_id") or ""
            if sid and sid not in seen_sys:
                seen_sys[sid] = systems.get(sid) or r.get("system_name") or sid
        ref_systems = sorted(seen_sys.keys())
        is_allocated = len(refs) > 0
        if allocation_state == "available":
            if item["status"] == "missing_suspected" or is_allocated:
                return None
        elif allocation_state == "allocated" and not is_allocated:
            return None
        elif allocation_state == "missing" and item["status"] != "missing_suspected":
            return None
        if kw and not any(kw in str(f or "").lower() for f in search_fields):
            return None
        item["owner_system_name"] = systems.get(item.get("owner_system_id") or "", "")
        item["allocated_to"] = refs
        item["allocated_systems"] = [{"id": sid, "name": seen_sys[sid]} for sid in seen_sys]
        item["reference_count"] = len(ref_systems)
        item["is_allocated"] = is_allocated
        can_edit = _can_edit_owned_asset(
            item.get("owner_system_id"),
            systems_by_id=systems_by_id,
            principal=principal,
        )
        item["can_share"] = bool(can_edit and principal and principal.has_any_perm("arch:edit", "arch:manage"))
        item["can_delete"] = bool(principal and principal.is_admin)
        if is_external:
            item["can_edit"] = can_edit
        return item

    def _host_search_fields(h: ArchHost) -> list[str]:
        return [h.host_name, h.service_ip, h.manage_ip, h.ciid, h.sub_system_name, h.cluster, h.area_name, h.site_name, h.setmeal]

    hosts = [x for h in vm_hosts_raw if (x := _enrich(_host_dict(h), alloc_idx["hosts"].get(h.id, []), _host_search_fields(h))) is not None]
    containers = [x for h in ctr_hosts_raw if (x := _enrich(_host_dict(h), alloc_idx["hosts"].get(h.id, []), _host_search_fields(h))) is not None]
    middlewares = [x for m in mws_raw if (x := _enrich(_mw_dict(m), alloc_idx["middlewares"].get(m.id, []), [m.name, m.mw_type, m.display_name, m.child_system_name, *m.endpoints])) is not None]
    storages = [
        x for s in stgs_raw
        if (x := _enrich(
            _storage_dict(s),
            alloc_idx["storages"].get(s.id, []),
            [s.nfs_direct_name, s.local_dir, s.storage_type, *(m.get("host_name", "") for m in (s.mount_hosts or []))],
        )) is not None
    ]
    externals = [x for e in exts_raw if (x := _enrich(_external_dict(e), alloc_idx["externals"].get(e.id, []), [e.peer_system_name, *(e.peer_ips or []), *(e.peer_ports or [])], is_external=True)) is not None]

    all_hosts = [h for h in vm_hosts_raw if (not owner_system_id or h.owner_system_id == owner_system_id)]
    all_containers = [h for h in ctr_hosts_raw if (not owner_system_id or h.owner_system_id == owner_system_id)]
    all_mws = [m for m in mws_raw if (not owner_system_id or m.owner_system_id == owner_system_id)]
    all_stgs = [s for s in stgs_raw if (not owner_system_id or s.owner_system_id == owner_system_id)]
    all_exts = [e for e in exts_raw if (not owner_system_id or e.owner_system_id == owner_system_id)]

    filtered_counts = {
        "hosts": len(hosts),
        "containers": len(containers),
        "middlewares": len(middlewares),
        "storages": len(storages),
        "externals": len(externals),
    }

    pagination: dict[str, Any] | None = None
    if page is not None or page_size is not None:
        eff_size = min(max(int(page_size or 20), 1), 200)
        req_page = max(int(page or 1), 1)
        buckets: dict[str, list[dict[str, Any]]] = {
            "hosts": hosts,
            "containers": containers,
            "middlewares": middlewares,
            "storages": storages,
            "externals": externals,
        }
        if kind in buckets:
            total = filtered_counts[kind]
            total_pages = max(1, (total + eff_size - 1) // eff_size)
            safe_page = min(req_page, total_pages)
            start = (safe_page - 1) * eff_size
            end = start + eff_size
            for bucket_key in buckets:
                buckets[bucket_key] = buckets[bucket_key][start:end] if bucket_key == kind else []
            hosts, containers, middlewares, storages, externals = (
                buckets["hosts"],
                buckets["containers"],
                buckets["middlewares"],
                buckets["storages"],
                buckets["externals"],
            )
            pagination = {
                "kind": kind,
                "page": safe_page,
                "page_size": eff_size,
                "total": total,
                "total_pages": total_pages,
            }
        else:
            total = max(filtered_counts.values(), default=0)
            total_pages = max(1, (total + eff_size - 1) // eff_size)
            safe_page = min(req_page, total_pages)
            start = (safe_page - 1) * eff_size
            end = start + eff_size
            hosts = hosts[start:end]
            containers = containers[start:end]
            middlewares = middlewares[start:end]
            storages = storages[start:end]
            externals = externals[start:end]
            pagination = {
                "kind": None,
                "page": safe_page,
                "page_size": eff_size,
                "total": total,
                "total_pages": total_pages,
            }

    payload: dict[str, Any] = {
        "hosts": hosts,
        "containers": containers,
        "middlewares": middlewares,
        "storages": storages,
        "externals": externals,
        "filtered_counts": filtered_counts,
        "summary": {
            "host_total": len(all_hosts),
            "host_shared": sum(1 for h in all_hosts if h.allocation_mode == "shared"),
            "host_available": sum(1 for h in all_hosts if h.status != "missing_suspected" and (h.allocation_mode == "shared" or not alloc_idx["hosts"].get(h.id))),
            "container_total": len(all_containers),
            "container_shared": sum(1 for h in all_containers if h.allocation_mode == "shared"),
            "container_available": sum(1 for h in all_containers if h.status != "missing_suspected" and (h.allocation_mode == "shared" or not alloc_idx["hosts"].get(h.id))),
            "mw_total": len(all_mws),
            "mw_shared": sum(1 for m in all_mws if m.allocation_mode == "shared"),
            "mw_available": sum(1 for m in all_mws if m.status != "missing_suspected" and (m.allocation_mode == "shared" or not alloc_idx["middlewares"].get(m.id))),
            "storage_total": len(all_stgs),
            "external_total": len(all_exts),
            "external_available": sum(1 for e in all_exts if e.status != "missing_suspected" and (e.allocation_mode == "shared" or not alloc_idx["externals"].get(e.id))),
            "missing_count": sum(1 for x in (*all_hosts, *all_containers, *all_mws, *all_stgs, *all_exts) if x.status == "missing_suspected"),
        },
    }
    if pagination is not None:
        payload["pagination"] = pagination
    return payload


async def upsert_manual_host(db: AsyncSession, *, payload: dict[str, Any], host_id: str | None, principal: Principal) -> dict[str, Any]:
    owner_system_id = payload.get("owner_system_id") or None
    if owner_system_id:
        sys_obj = await _get_system_or_404(db, owner_system_id)
        _require_edit_system(sys_obj, principal)
    elif not _is_arch_manager(principal):
        raise ValueError("请选择归属业务系统")

    if host_id:
        h = (await db.execute(select(ArchHost).where(ArchHost.id == host_id))).scalar_one_or_none()
        if not h:
            raise ArchNotFoundError("主机资源不存在")
        if h.owner_system_id:
            _require_edit_system(await _get_system_or_404(db, h.owner_system_id), principal)
        if payload.get("resource_type") in ("vm", "container"):
            h.resource_type = payload["resource_type"]
    else:
        res_type = "container" if payload.get("resource_type") == "container" else "vm"
        ciid = (payload.get("ciid") or "").strip()
        if not ciid:
            if res_type == "container":
                hname = (payload.get("host_name") or "").strip()
                sip = (payload.get("service_ip") or "").strip()
                if not hname:
                    raise ValueError("容器服务名不能为空")
                ciid = _build_container_ciid(hname, sip, (payload.get("cluster") or "").strip(), 1)
            else:
                raise ValueError("ciid 不能为空")
        dup = (await db.execute(select(ArchHost).where(ArchHost.ciid == ciid))).scalar_one_or_none()
        if dup:
            raise ArchConflictError(f"ciid 已存在: {ciid}")
        h = ArchHost(ciid=ciid, resource_type=res_type)
        db.add(h)

    for k in ("host_name", "manage_ip", "service_ip", "setmeal", "site_name", "area_name", "sub_system_name", "cluster", "is_xc", "app_user"):
        if k in payload and payload[k] is not None:
            setattr(h, k, str(payload[k]).strip())
    if "owner_system_id" in payload:
        h.owner_system_id = owner_system_id
    if payload.get("allocation_mode") in ("exclusive", "shared"):
        h.allocation_mode = payload["allocation_mode"]
    if h.status == "retired":
        h.status = "active"
    await db.commit()
    await db.refresh(h)
    return _host_dict(h)


async def upsert_manual_middleware(db: AsyncSession, *, payload: dict[str, Any], mw_id: str | None, principal: Principal) -> dict[str, Any]:
    owner_system_id = payload.get("owner_system_id") or None
    if owner_system_id:
        _require_edit_system(await _get_system_or_404(db, owner_system_id), principal)
    elif not _is_arch_manager(principal):
        raise ValueError("请选择归属业务系统")

    if mw_id:
        mw = (await db.execute(select(ArchMiddleware).where(ArchMiddleware.id == mw_id))).scalar_one_or_none()
        if not mw:
            raise ArchNotFoundError("中间件资源不存在")
        if mw.owner_system_id:
            _require_edit_system(await _get_system_or_404(db, mw.owner_system_id), principal)
    else:
        mw_type = (payload.get("mw_type") or "").strip()
        name = (payload.get("name") or "").strip()
        if not mw_type or not name:
            raise ValueError("mw_type 与服务名称不能为空")
        dup = (await db.execute(select(ArchMiddleware).where(ArchMiddleware.mw_type == mw_type, ArchMiddleware.name == name))).scalar_one_or_none()
        if dup:
            raise ArchConflictError(f"中间件已存在: {mw_type}/{name}")
        mw = ArchMiddleware(mw_type=mw_type, name=name)
        db.add(mw)

    for k in ("display_name", "architecture", "setmeal", "version", "site_name", "area_name", "owner_name", "child_system_name", "is_xc", "health_status"):
        if k in payload and payload[k] is not None:
            setattr(mw, k, str(payload[k]).strip())
    if "endpoints" in payload and isinstance(payload["endpoints"], list):
        mw.endpoints = [str(x).strip() for x in payload["endpoints"] if str(x).strip()]
    if "owner_system_id" in payload:
        mw.owner_system_id = owner_system_id
    if payload.get("allocation_mode") in ("exclusive", "shared"):
        mw.allocation_mode = payload["allocation_mode"]
    if mw.status == "retired":
        mw.status = "active"
    await db.commit()
    await db.refresh(mw)
    return _mw_dict(mw)


async def upsert_manual_storage(db: AsyncSession, *, payload: dict[str, Any], storage_id: str | None, principal: Principal) -> dict[str, Any]:
    owner_system_id = payload.get("owner_system_id") or None
    if owner_system_id:
        _require_edit_system(await _get_system_or_404(db, owner_system_id), principal)
    elif not _is_arch_manager(principal):
        raise ValueError("请选择归属业务系统")

    if storage_id:
        stg = (await db.execute(select(ArchStorage).where(ArchStorage.id == storage_id))).scalar_one_or_none()
        if not stg:
            raise ArchNotFoundError("存储资源不存在")
        if stg.owner_system_id:
            _require_edit_system(await _get_system_or_404(db, stg.owner_system_id), principal)
    else:
        nfs_name = (payload.get("nfs_direct_name") or "").strip()
        if not nfs_name:
            raise ValueError("nfs_direct_name 不能为空")
        dup = (await db.execute(select(ArchStorage).where(ArchStorage.nfs_direct_name == nfs_name))).scalar_one_or_none()
        if dup:
            raise ArchConflictError(f"存储路径已存在: {nfs_name}")
        stg = ArchStorage(nfs_direct_name=nfs_name)
        db.add(stg)

    for k in ("local_dir", "nfs_size", "nfs_data_size", "storage_type"):
        if k in payload and payload[k] is not None:
            setattr(stg, k, str(payload[k]).strip())
    if "owner_system_id" in payload:
        stg.owner_system_id = owner_system_id
    if payload.get("allocation_mode") in ("exclusive", "shared"):
        stg.allocation_mode = payload["allocation_mode"]
    if stg.status == "retired":
        stg.status = "active"
    await db.commit()
    await db.refresh(stg)
    return _storage_dict(stg)


async def upsert_manual_external(db: AsyncSession, *, payload: dict[str, Any], ext_id: str | None, principal: Principal) -> dict[str, Any]:
    owner_system_id = (payload.get("owner_system_id") or "").strip()
    def _clean_peer_name(raw: Any) -> str:
        name = str(raw or "").strip()
        if not name:
            raise ValueError("对端系统名称不能为空")
        if len(name) > 255:
            raise ValueError("对端系统名称不能超过 255 字符")
        return name

    if ext_id:
        ext = (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.id == ext_id))).scalar_one_or_none()
        if not ext:
            raise ArchNotFoundError("外部系统资源不存在")
        owner_sys = await _get_system_or_404(db, ext.owner_system_id)
        _require_edit_system(owner_sys, principal)
        if "peer_system_name" in payload:
            new_name = _clean_peer_name(payload.get("peer_system_name"))
            if new_name != ext.peer_system_name:
                dup = (
                    await db.execute(
                        select(ArchExternalSystem).where(
                            ArchExternalSystem.owner_system_id == ext.owner_system_id,
                            ArchExternalSystem.peer_system_name == new_name,
                            ArchExternalSystem.id != ext.id,
                        )
                    )
                ).scalar_one_or_none()
                if dup:
                    raise ArchConflictError(f"该系统已存在对端系统: {new_name}")
            ext.peer_system_name = new_name
    else:
        if not owner_system_id:
            raise ValueError("外部系统必须指定归属业务系统")
        owner_sys = await _get_system_or_404(db, owner_system_id)
        _require_edit_system(owner_sys, principal)
        peer_name = _clean_peer_name(payload.get("peer_system_name"))
        dup = (
            await db.execute(
                select(ArchExternalSystem).where(
                    ArchExternalSystem.owner_system_id == owner_system_id,
                    ArchExternalSystem.peer_system_name == peer_name,
                )
            )
        ).scalar_one_or_none()
        if dup:
            raise ArchConflictError(f"该系统已存在对端系统: {peer_name}")
        ext = ArchExternalSystem(owner_system_id=owner_system_id, peer_system_name=peer_name)
        db.add(ext)
    if "direction" in payload and payload["direction"] is not None:
        if payload["direction"] not in ("downstream", "upstream", "bidirectional"):
            raise ValueError("交互方向必须为 downstream、upstream 或 bidirectional")
        ext.direction = payload["direction"]
    if "peer_ips" in payload:
        if not isinstance(payload["peer_ips"], list):
            raise ValueError("对端 IP 列表格式无效")
        ext.peer_ips = list(dict.fromkeys(str(x).strip() for x in payload["peer_ips"] if str(x).strip()))
    if "peer_ports" in payload:
        if not isinstance(payload["peer_ports"], list):
            raise ValueError("对端端口列表格式无效")
        ext.peer_ports = list(dict.fromkeys(str(x).strip() for x in payload["peer_ports"] if str(x).strip()))
    if ext.status == "retired":
        ext.status = "active"
    await db.commit()
    await db.refresh(ext)
    result = {
        **_external_dict(ext),
        "owner_system_name": owner_sys.name,
        "can_edit": True,
        "can_share": principal.has_any_perm("arch:edit", "arch:manage"),
        "can_delete": principal.is_admin,
    }
    await record_audit(
        db,
        actor=principal.username,
        action="arch.pool.external.update" if ext_id else "arch.pool.external.create",
        resource_type="arch_external",
        resource_id=ext.id,
        detail={
            "owner_system_id": result["owner_system_id"],
            "peer_system_name": result["peer_system_name"],
            "direction": result["direction"],
        },
    )
    return result


_POOL_MODELS = {"hosts": ArchHost, "middlewares": ArchMiddleware, "storages": ArchStorage, "externals": ArchExternalSystem}


def _set_pool_share(
    obj: ArchHost | ArchMiddleware | ArchStorage | ArchExternalSystem,
    share_all: bool,
    target_ids: set[str],
    refs: list[dict[str, str]],
) -> None:
    if share_all:
        obj.allocation_mode = "shared"
        obj.shared_system_ids = []
        return
    blocked_names = sorted({
        r["system_name"]
        for r in refs
        if r.get("system_id") and r["system_id"] != obj.owner_system_id and r["system_id"] not in target_ids
    })
    if blocked_names:
        raise ArchConflictError(f"系统「{'、'.join(blocked_names)}」的架构图正在使用该资源，请先从画布移除后再取消分享")
    obj.allocation_mode = "exclusive"
    obj.shared_system_ids = sorted(sid for sid in target_ids if sid != obj.owner_system_id)


def _pool_share_detail(obj: ArchHost | ArchMiddleware | ArchStorage | ArchExternalSystem) -> dict[str, Any]:
    return {"share_all": obj.allocation_mode == "shared", "shared_system_ids": list(obj.shared_system_ids or [])}


async def mutate_asset_action(
    db: AsyncSession,
    *,
    kind: str,
    asset_id: str,
    action: str,
    allocation_mode: str | None = None,
    share_all: bool | None = None,
    shared_system_ids: list[str] | None = None,
    principal: Principal,
) -> dict[str, Any]:
    index_key = kind + "s"
    model = _POOL_MODELS[index_key]
    obj = (await db.execute(select(model).where(model.id == asset_id))).scalar_one_or_none()
    if not obj:
        raise ArchNotFoundError("资产不存在")
    if obj.owner_system_id:
        _require_edit_system(await _get_system_or_404(db, obj.owner_system_id), principal)
    elif not _is_arch_manager(principal):
        raise PermissionError("仅管理员可操作无归属全局资产")

    idx = await compute_allocation_index(db)
    refs = idx[index_key].get(asset_id, [])

    if action == "retire":
        if refs:
            sys_names = ", ".join(sorted({r["system_name"] for r in refs}))
            raise ArchConflictError(f"该资产仍在架构图中被使用（{sys_names}），请先从画布移除后再确认下线")
        obj.status = "retired"
    elif action == "restore":
        obj.status = "active"
    elif action == "set_mode":
        if allocation_mode not in ("exclusive", "shared"):
            raise ValueError("allocation_mode 必须为 exclusive 或 shared")
        ref_systems = {r["system_id"] for r in refs}
        if allocation_mode == "exclusive" and len(ref_systems) > 1:
            raise ArchConflictError("该资源已被多个系统架构图同时引用，无法切换回独占模式")
        _set_pool_share(obj, allocation_mode == "shared", set(obj.shared_system_ids or []), refs)
    elif action == "set_share":
        target_ids = {str(sid).strip() for sid in (shared_system_ids or []) if str(sid).strip()}
        if target_ids and not share_all:
            target_ids.intersection_update((await db.execute(select(ArchSystem.id))).scalars())
        _set_pool_share(obj, bool(share_all), target_ids, refs)
    else:
        raise ValueError(f"不支持的动作: {action}")

    await db.commit()
    await db.refresh(obj)
    if action == "set_share":
        await record_audit(
            db,
            actor=principal.username,
            action="arch.pool.share",
            resource_type=f"arch_{kind}",
            resource_id=asset_id,
            detail=_pool_share_detail(obj),
        )
    if kind == "host":
        return _host_dict(obj)
    if kind == "middleware":
        return _mw_dict(obj)
    if kind == "storage":
        return _storage_dict(obj)
    return _external_dict(obj)


def _pool_delete_detail(kind: str, obj: Any, refs: list[dict[str, str]]) -> dict[str, Any]:
    if refs:
        sys_names = ", ".join(sorted({r["system_name"] for r in refs}))
        raise ArchConflictError(f"该资产仍在架构图中被使用（{sys_names}），请先从画布移除后再删除")

    detail: dict[str, Any] = {"owner_system_id": obj.owner_system_id}
    if kind == "host":
        detail.update({"ciid": obj.ciid, "host_name": obj.host_name, "resource_type": obj.resource_type, "service_ip": obj.service_ip})
    elif kind == "middleware":
        detail.update({"mw_type": obj.mw_type, "name": obj.name})
    elif kind == "storage":
        detail.update({"storage_type": obj.storage_type, "nfs_direct_name": obj.nfs_direct_name})
    elif kind == "external":
        detail.update({"peer_system_name": obj.peer_system_name})
    return detail


async def delete_pool_asset(
    db: AsyncSession,
    *,
    kind: str,
    asset_id: str,
    principal: Principal,
) -> dict[str, Any]:
    if not principal.is_admin:
        raise PermissionError("仅管理员可删除全局生产资源池资产")
    index_key = kind + "s"
    model = _POOL_MODELS.get(index_key)
    if model is None:
        raise ValueError(f"不支持的资源类型: {kind}")
    obj = (await db.execute(select(model).where(model.id == asset_id))).scalar_one_or_none()
    if not obj:
        raise ArchNotFoundError("资产不存在")

    idx = await compute_allocation_index(db)
    detail = _pool_delete_detail(kind, obj, idx[index_key].get(asset_id, []))

    await db.delete(obj)
    await db.commit()
    await record_audit(
        db,
        actor=principal.username,
        action="arch.pool.delete",
        resource_type=f"arch_{kind}",
        resource_id=asset_id,
        detail=detail,
    )
    return {"deleted": asset_id, "kind": kind}


async def batch_pool_assets(
    db: AsyncSession,
    *,
    kind: str,
    action: str,
    asset_ids: list[str],
    principal: Principal,
    share_all: bool = False,
    shared_system_ids: list[str] | None = None,
) -> dict[str, Any]:
    if action == "delete":
        if not principal.is_admin:
            raise PermissionError("仅管理员可删除全局生产资源池资产")
    elif action == "share":
        if not principal.has_any_perm("arch:edit", "arch:manage"):
            raise PermissionError("无权限分享生产资源")
    else:
        raise ValueError("不支持的批量动作")

    index_key = "hosts" if kind == "containers" else kind
    model = _POOL_MODELS.get(index_key)
    if model is None:
        raise ValueError("不支持的资源类型")
    asset_kind = index_key.removesuffix("s")
    ids = list(dict.fromkeys(asset_id.strip() for asset_id in asset_ids))
    if not ids or "" in ids:
        raise ValueError("请选择有效的资源")
    targets = {sid.strip() for sid in shared_system_ids or []}
    if action == "share" and not share_all and not targets:
        raise ValueError("请选择分享目标系统")

    # Read the selected assets in a consistent order before merging share lists.
    stmt = select(model).where(model.id.in_(ids), model.status != "retired")
    if kind == "containers":
        stmt = stmt.where(ArchHost.resource_type == "container")
    elif kind == "hosts":
        stmt = stmt.where(ArchHost.resource_type != "container")
    assets = {obj.id: obj for obj in (await db.execute(stmt.order_by(model.id).with_for_update())).scalars()}
    systems = {s.id: s for s in (await db.execute(select(ArchSystem))).scalars()}
    if action == "share" and not targets.issubset(systems):
        raise ValueError("所选分享目标系统不存在")

    index = _allocation_index(systems.values())[index_key]
    succeeded: list[str] = []
    failed: list[dict[str, str]] = []
    for asset_id in ids:
        obj = assets.get(asset_id)
        if obj is None or (
            action == "share" and not _can_edit_owned_asset(obj.owner_system_id, systems_by_id=systems, principal=principal)
        ):
            failed.append({"id": asset_id, "reason": "资源不存在或无操作权限"})
            continue
        refs = index.get(asset_id, [])
        try:
            if action == "delete":
                detail = _pool_delete_detail(asset_kind, obj, refs)
                await db.delete(obj)
            else:
                # Batch sharing is additive. Broad grants must never become narrower.
                share_ids = targets.union(obj.shared_system_ids or [])
                _set_pool_share(obj, share_all or obj.allocation_mode == "shared", share_ids, refs)
                detail = _pool_share_detail(obj)
        except ArchConflictError as exc:
            failed.append({"id": asset_id, "reason": str(exc)})
            continue
        succeeded.append(asset_id)
        # record_audit commits immediately. Keep the same redacted per-asset
        # records and write them in the transaction containing the whole batch.
        db.add(AuditLog(
            actor=principal.username,
            action=f"arch.pool.{action}",
            resource_type=f"arch_{asset_kind}",
            resource_id=asset_id,
            detail=redact_sensitive(detail),
        ))
    if succeeded:
        await db.commit()
    return {"succeeded": succeeded, "failed": failed}


async def _compute_import_plan(
    db: AsyncSession,
    *,
    content: bytes,
    filename: str,
    system_id: str,
    mode: str,
    csv_sheet_type: str | None,
    principal: Principal,
) -> tuple[ArchSystem, dict[str, Any]]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_edit_system(sys_obj, principal)
    if mode not in ("full_reconcile", "upsert_only"):
        raise ValueError("导入模式必须为 full_reconcile 或 upsert_only")
    parsed = parse_workbook_bytes(content, filename, csv_sheet_type=csv_sheet_type)
    ex_hosts = [_host_dict(h) for h in (await db.execute(select(ArchHost))).scalars().all()]
    ex_mws = [_mw_dict(m) for m in (await db.execute(select(ArchMiddleware))).scalars().all()]
    ex_stgs = [_storage_dict(s) for s in (await db.execute(select(ArchStorage))).scalars().all()]
    ex_exts = [_external_dict(e) for e in (await db.execute(select(ArchExternalSystem))).scalars().all()]
    vm_ips = [
        ip
        for h in (*[x for x in ex_hosts if x.get("owner_system_id") == system_id and x.get("status") != "retired"], *parsed.hosts)
        for ip in (h.get("service_ip"), h.get("manage_ip"))
        if ip
    ]
    resolved_exts = resolve_external_systems_from_relations(parsed.external_relations, vm_ips)
    all_systems = (await db.execute(select(ArchSystem))).scalars().all()
    editable_ids = {s.id for s in all_systems if can_edit_system(s, principal)} | {system_id}
    plan = compute_import_diff(
        parsed,
        existing_hosts=ex_hosts,
        existing_middlewares=ex_mws,
        existing_storages=ex_stgs,
        resolved_externals=resolved_exts,
        existing_externals=ex_exts,
        target_system_id=system_id,
        mode=mode,
        editable_system_ids=editable_ids,
    )
    return sys_obj, plan


async def preview_import(
    db: AsyncSession,
    *,
    content: bytes,
    filename: str,
    system_id: str,
    mode: str = "full_reconcile",
    csv_sheet_type: str | None = None,
    principal: Principal,
) -> dict[str, Any]:
    sys_obj, plan = await _compute_import_plan(
        db, content=content, filename=filename, system_id=system_id,
        mode=mode, csv_sheet_type=csv_sheet_type, principal=principal,
    )
    return {"system_id": sys_obj.id, "system_name": sys_obj.name, **plan}


async def commit_import(
    db: AsyncSession,
    *,
    content: bytes,
    filename: str,
    system_id: str,
    mode: str = "full_reconcile",
    csv_sheet_type: str | None = None,
    principal: Principal,
) -> dict[str, Any]:
    sys_obj, plan = await _compute_import_plan(
        db, content=content, filename=filename, system_id=system_id,
        mode=mode, csv_sheet_type=csv_sheet_type, principal=principal,
    )

    for section, model, immutable_keys, claim_owner in (
        ("hosts", ArchHost, {"ciid"}, True),
        ("middlewares", ArchMiddleware, {"mw_type", "name"}, True),
        ("storages", ArchStorage, {"nfs_direct_name"}, True),
        ("externals", ArchExternalSystem, {"peer_system_name"}, False),
    ):
        bucket = plan[section]
        for item in bucket["created"]:
            db.add(model(**item, owner_system_id=system_id, status="active"))
        touch_ids = {r["id"] for r in (*bucket["updated"], *bucket["missing_suspected"])}
        existing_map = (
            {row.id: row for row in (await db.execute(select(model).where(model.id.in_(touch_ids)))).scalars().all()}
            if touch_ids else {}
        )
        for upd in bucket["updated"]:
            row = existing_map[upd["id"]]
            for k, v in upd["item"].items():
                if k not in immutable_keys:
                    setattr(row, k, v)
            row.status = "active"
            if claim_owner and not row.owner_system_id:
                row.owner_system_id = system_id
        for miss in bucket["missing_suspected"]:
            existing_map[miss["id"]].status = "missing_suspected"

    await db.commit()
    await record_audit(
        db, actor=principal.username, action="arch.pool.import", resource_type="arch_system",
        resource_id=system_id, detail={"filename": filename, "mode": mode, "summary": plan["summary"]},
    )
    return {"system_id": sys_obj.id, "system_name": sys_obj.name, "summary": plan["summary"], "non_empty_sheets": plan["non_empty_sheets"]}


async def export_system_assets(db: AsyncSession, *, system_id: str, principal: Principal) -> tuple[ArchSystem, list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    sys_obj = await _get_system_or_404(db, system_id)
    _require_view_system(sys_obj, principal)
    hosts = [_host_dict(h) for h in (await db.execute(select(ArchHost).where(ArchHost.owner_system_id == system_id, ArchHost.status != "retired"))).scalars().all()]
    mws = [_mw_dict(m) for m in (await db.execute(select(ArchMiddleware).where(ArchMiddleware.owner_system_id == system_id, ArchMiddleware.status != "retired"))).scalars().all()]
    stgs = [_storage_dict(s) for s in (await db.execute(select(ArchStorage).where(ArchStorage.owner_system_id == system_id, ArchStorage.status != "retired"))).scalars().all()]
    exts = [_external_dict(e) for e in (await db.execute(select(ArchExternalSystem).where(ArchExternalSystem.owner_system_id == system_id, ArchExternalSystem.status != "retired"))).scalars().all()]
    return sys_obj, hosts, mws, stgs, exts
