"""REST API for HostOps control plane and interactive preview confirmation (/api/v2/host-ops)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_current_user, get_db, require_admin, require_perm
from app.db.models import HostOpsAction, HostOpsOperation, HostOpsScope, ManagedHost
from app.domains.host_ops.executor import HostOpsExecutionError
from app.domains.host_ops.policy import normalize_cidrs
from app.domains.host_ops.service import (
    HostOpsServiceError,
    action_public,
    cancel_operation,
    confirm_operation,
    health_check_bastion,
    operation_public,
    scope_public,
    sync_bastion_catalog,
)
from app.infra.audit import record_audit

router = APIRouter(prefix="/api/v2/host-ops", tags=["host_ops"])


@router.post("/bastions/{host_id}/health-check")
async def bastion_health_check(
    host_id: str,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await health_check_bastion(
            db, bastion_host_id=host_id, actor=principal.username,
            secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        return {"ok": False, "status": "error", "error_code": exc.code, "error": str(exc)}


@router.post("/bastions/{host_id}/sync-catalog")
async def bastion_sync_catalog(
    host_id: str,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await sync_bastion_catalog(
            db, bastion_host_id=host_id, actor=principal.username,
            secret_box=request.app.state.secret_box, executor=request.app.state.host_ops_executor,
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except HostOpsExecutionError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/actions")
async def list_actions(
    bastion_host_id: str | None = None,
    include_disabled: bool = False,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(HostOpsAction).order_by(HostOpsAction.bastion_host_id, HostOpsAction.mode, HostOpsAction.action_id)
    if bastion_host_id:
        stmt = stmt.where(HostOpsAction.bastion_host_id == bastion_host_id)
    if not (include_disabled and principal.role == "admin"):
        stmt = stmt.where(HostOpsAction.enabled.is_(True))
    rows = (await db.execute(stmt)).scalars().all()
    return [action_public(r) for r in rows]


class ActionToggleBody(BaseModel):
    enabled: bool


@router.patch("/actions/{action_pk:path}")
async def toggle_action(
    action_pk: str,
    body: ActionToggleBody,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    rec = await db.get(HostOpsAction, action_pk)
    if rec is None:
        raise HTTPException(status_code=404, detail="能力动作不存在")
    rec.enabled = body.enabled
    await db.commit()
    await db.refresh(rec)
    await record_audit(
        db, actor=principal.username, action="host_ops_toggle_action", resource_type="host_ops_action",
        resource_id=action_pk, detail={"enabled": body.enabled},
    )
    return action_public(rec)



class ScopeUpsertBody(BaseModel):
    """Scope 仅按 enabled、bastion_host_id、allowed_actions 和 cidrs 限制操作范围。
    操作人须通过 host_ops:read / host_ops:mutate 权限及变更审批，Scope 由管理员管理。
    """

    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,62}$")
    name: str = Field(min_length=1, max_length=128)
    bastion_host_id: str = Field(min_length=1, max_length=64)
    cidrs: list[str] = Field(min_length=1, max_length=100)
    allowed_actions: list[str] = Field(default_factory=lambda: ["*"], min_length=1)
    allowed_roles: list[str] = Field(default_factory=list, deprecated=True, description="历史兼容字段，忽略该值")
    allowed_users: list[str] = Field(default_factory=list, deprecated=True, description="历史兼容字段，忽略该值")
    enabled: bool = True


@router.get("/scopes")
async def list_scopes(
    bastion_host_id: str | None = None,
    _: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(HostOpsScope).order_by(HostOpsScope.bastion_host_id, HostOpsScope.name)
    if bastion_host_id:
        stmt = stmt.where(HostOpsScope.bastion_host_id == bastion_host_id)
    rows = (await db.execute(stmt)).scalars().all()
    return [scope_public(r) for r in rows]


@router.put("/scopes/{scope_id}")
async def upsert_scope(
    scope_id: str,
    body: ScopeUpsertBody,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    if body.id != scope_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    bastion = await db.get(ManagedHost, body.bastion_host_id)
    if bastion is None or "host_ops_bastion" not in (bastion.roles or []):
        raise HTTPException(status_code=422, detail=f"关联运维机 `{body.bastion_host_id}` 不存在或未分配 host_ops_bastion 角色")
    try:
        clean_cidrs = normalize_cidrs(body.cidrs, bastion_ip=bastion.host)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    clean_actions = [a.strip() for a in body.allowed_actions if a.strip()]

    rec = await db.get(HostOpsScope, scope_id)
    if rec is None:
        rec = HostOpsScope(
            id=scope_id, name=body.name.strip(), bastion_host_id=body.bastion_host_id,
            cidrs=clean_cidrs, allowed_actions=clean_actions,
            allowed_roles=[], allowed_users=[],
            enabled=body.enabled, updated_by=principal.username,
        )
        db.add(rec)
    else:
        rec.name = body.name.strip()
        rec.bastion_host_id = body.bastion_host_id
        rec.cidrs = clean_cidrs
        rec.allowed_actions = clean_actions
        rec.allowed_roles = []
        rec.allowed_users = []
        rec.enabled = body.enabled
        rec.updated_by = principal.username
    await db.commit()
    await db.refresh(rec)
    await record_audit(
        db, actor=principal.username, action="host_ops_upsert_scope", resource_type="host_ops_scope",
        resource_id=scope_id, detail={"bastion_host_id": body.bastion_host_id, "cidrs": clean_cidrs},
    )
    return scope_public(rec)


@router.delete("/scopes/{scope_id}")
async def delete_scope(
    scope_id: str,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    rec = await db.get(HostOpsScope, scope_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="授权范围不存在")
    await db.delete(rec)
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="host_ops_delete_scope", resource_type="host_ops_scope",
        resource_id=scope_id,
    )
    return {"ok": True}


@router.get("/operations")
async def list_operations(
    limit: int = Query(default=50, ge=1, le=200),
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(HostOpsOperation).order_by(HostOpsOperation.created_at.desc()).limit(limit)
    if principal.role != "admin":
        stmt = stmt.where(HostOpsOperation.requested_by == principal.username)
    rows = (await db.execute(stmt)).scalars().all()
    return [operation_public(r) for r in rows]


@router.post("/operations/{op_id}/confirm")
async def confirm_operation_endpoint(
    op_id: str,
    request: Request,
    principal: Principal = Depends(require_perm("host_ops:mutate")),
    db: AsyncSession = Depends(get_db),
):
    if not await request.app.state.redis_bus.allow_rate(f"hostops_mut:{principal.username}", limit=15, window_seconds=60):
        raise HTTPException(status_code=429, detail="主机变更确认频次超限，请稍后再试")
    try:
        return await confirm_operation(db, op_id=op_id)
    except HostOpsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.post("/operations/{op_id}/cancel")
async def cancel_operation_endpoint(
    op_id: str,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await cancel_operation(db, op_id=op_id, username=principal.username)
    except HostOpsServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
