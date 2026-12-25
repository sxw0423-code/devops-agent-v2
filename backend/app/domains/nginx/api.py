"""REST API for Nginx instance management, live topology inspection, sharing ACL, and CST change proposals."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_db, require_perm
from app.db.models import Approval
from app.domains.host_ops.executor import HostOpsExecutionError
from app.domains.nginx.cst_engine import NginxChangeOp
from app.domains.nginx.service import (
    add_instance_share,
    delete_instance,
    draft_nginx_change,
    fetch_live_topology,
    get_accessible_instance,
    instance_public,
    list_visible_instances,
    probe_and_register_instance,
    propose_nginx_approval,
    refresh_instance_probe,
    remove_instance_share,
)

router = APIRouter(prefix="/api/v2/nginx", tags=["nginx"])


@router.get("/instances")
async def list_instances(
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    return await list_visible_instances(db, username=principal.username, is_admin=principal.is_admin)


class RegisterInstanceBody(BaseModel):
    name: str = Field(default="", max_length=128)
    nodes: list[str] = Field(min_length=1, max_length=10)
    conf_path: str = Field(default="/etc/nginx/nginx.conf", min_length=3, max_length=512)
    bastion_host_id: str | None = None


@router.post("/instances")
async def register_instance_endpoint(
    body: RegisterInstanceBody,
    request: Request,
    principal: Principal = Depends(require_perm("nginx:instance")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await probe_and_register_instance(
            db, name=body.name, nodes=body.nodes, conf_path=body.conf_path,
            bastion_host_id=body.bastion_host_id, username=principal.username,
            is_admin=principal.is_admin, secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/instances/{instance_id}")
async def get_instance_detail(
    instance_id: str,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        inst, sh_users = await get_accessible_instance(db, instance_id=instance_id, username=principal.username, is_admin=principal.is_admin)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return instance_public(inst, shared_users=sh_users, viewer=principal.username, is_admin=principal.is_admin)
@router.get("/instances/{instance_id}/topology")
async def get_instance_topology(
    instance_id: str,
    request: Request,
    refresh: bool = False,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await fetch_live_topology(
            db, instance_id=instance_id, username=principal.username, is_admin=principal.is_admin,
            secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor, refresh=refresh,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/instances/{instance_id}/history")
async def get_instance_history(
    instance_id: str,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        await get_accessible_instance(db, instance_id=instance_id, username=principal.username, is_admin=principal.is_admin)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    rows = (
        await db.execute(
            select(Approval)
            .where(Approval.domain == "nginx", Approval.target_ref.startswith(f"{instance_id} "))
            .order_by(Approval.created_at.desc())
            .limit(100)
        )
    ).scalars().all()
    items = []
    for a in rows:
        p = a.payload if isinstance(a.payload, dict) else {}
        if p.get("instance_id") != instance_id:
            continue
        ds = a.diff_summary if isinstance(a.diff_summary, dict) else {}
        br = ds.get("blast_radius") if isinstance(ds.get("blast_radius"), dict) else {}
        items.append({
            "id": a.id, "title": a.title, "status": a.status, "version": a.version,
            "requester": a.requester, "approver": a.approver,
            "risk_level": br.get("risk_level", "L2"),
            "unified_diff": ds.get("unified_diff", ""),
            "created_at": a.created_at.isoformat(),
        })
    return items[:40]


@router.post("/instances/{instance_id}/probe")
async def probe_instance_endpoint(
    instance_id: str,
    request: Request,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await refresh_instance_probe(
            db, instance_id=instance_id, username=principal.username, is_admin=principal.is_admin,
            secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


class ShareBody(BaseModel):
    username: str = Field(min_length=1, max_length=128)


@router.post("/instances/{instance_id}/shares")
async def share_instance_endpoint(
    instance_id: str,
    body: ShareBody,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await add_instance_share(db, instance_id=instance_id, target_username=body.username, actor=principal.username, is_admin=principal.is_admin)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete("/instances/{instance_id}/shares/{target_username}")
async def unshare_instance_endpoint(
    instance_id: str,
    target_username: str,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await remove_instance_share(db, instance_id=instance_id, target_username=target_username, actor=principal.username, is_admin=principal.is_admin)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.delete("/instances/{instance_id}")
async def delete_instance_endpoint(
    instance_id: str,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await delete_instance(db, instance_id=instance_id, actor=principal.username, is_admin=principal.is_admin)
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


class DraftNginxBody(BaseModel):
    operations: list[NginxChangeOp] = Field(min_length=1, max_length=16)
    reason: str = Field(default="", max_length=500)


@router.post("/instances/{instance_id}/draft")
async def draft_nginx_endpoint(
    instance_id: str,
    body: DraftNginxBody,
    request: Request,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await draft_nginx_change(
            db, instance_id=instance_id, operations=body.operations, reason=body.reason,
            username=principal.username, is_admin=principal.is_admin,
            secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


class ProposeNginxBody(BaseModel):
    draft: dict[str, Any]
    reason: str = Field(default="", max_length=500)


@router.post("/instances/{instance_id}/propose")
async def propose_nginx_endpoint(
    instance_id: str,
    body: ProposeNginxBody,
    request: Request,
    principal: Principal = Depends(require_perm("nginx:instance", "nginx:operate")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await propose_nginx_approval(
            db, instance_id=instance_id, draft=body.draft, reason=body.reason,
            username=principal.username, is_admin=principal.is_admin,
            secret_box=request.app.state.secret_box,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
