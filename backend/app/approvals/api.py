"""Unified Approval Inbox API: list, detail, approve->apply, reject, and 1-click rollback."""
from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_current_user, get_db
from app.db.models import Approval, AuditLog, HostOpsOperation
from app.domains.elastalert.gateway_client import GatewayClientError
from app.domains.elastalert.service import execute_elastalert_approval, rollback_elastalert_approval, sync_approval_inventory
from app.domains.host_ops.executor import HostOpsExecutionError
from app.domains.host_ops.service import execute_host_ops_approval
from app.domains.nginx.service import execute_nginx_approval, invalidate_topology_cache, rollback_nginx_approval
from app.infra.audit import record_audit

router = APIRouter(prefix="/api/v2/approvals", tags=["approvals"])
logger = logging.getLogger(__name__)
_EXECUTING = ("applying", "rolling_back")
_STALE_AFTER_SECONDS = 600


def can_view_approval(principal: Principal, rec: Approval) -> bool:
    if principal.is_admin or rec.requester == principal.username:
        return True
    if rec.domain == "nginx":
        payload = rec.payload if isinstance(rec.payload, dict) else {}
        if payload.get("owner_username") == principal.username:
            return True
        shared = payload.get("shared_users") or []
        return principal.username in shared
    return principal.can_access_domain(rec.domain)


def _can_review_approval(principal: Principal, rec: Approval) -> bool:
    if principal.is_admin:
        return True
    if rec.domain == "host_ops":
        return False
    if rec.domain == "nginx":
        payload = rec.payload if isinstance(rec.payload, dict) else {}
        return payload.get("owner_username") == principal.username
    return principal.has_perm(f"{rec.domain}:approve")


def _can_delete_approval(principal: Principal, rec: Approval) -> bool:
    if rec.status in ("applying", "rolling_back"):
        return False
    if _can_review_approval(principal, rec):
        return True
    if rec.requester == principal.username and rec.status in ("pending", "rejected", "failed"):
        return True
    return False


def _can_self_approve(principal: Principal, rec: Approval, auth_disabled: bool) -> bool:
    if auth_disabled:
        return True
    if rec.requester != principal.username:
        return True
    if rec.domain == "host_ops":
        return principal.is_admin
    if rec.domain == "nginx":
        payload = rec.payload if isinstance(rec.payload, dict) else {}
        return principal.is_admin or payload.get("owner_username") == principal.username
    return False


def _approval_dict(a: Approval, principal: Principal | None = None, *, auth_disabled: bool = False) -> dict[str, Any]:
    can_review = (
        _can_review_approval(principal, a)
        and (a.status != "pending" or _can_self_approve(principal, a, auth_disabled))
    ) if principal is not None else False
    can_delete = _can_delete_approval(principal, a) if principal is not None else False
    return {
        "id": a.id, "domain": a.domain, "action": a.action, "title": a.title,
        "target_ref": a.target_ref, "reason": a.reason, "status": a.status,
        "requester": a.requester, "approver": a.approver, "version": a.version,
        "preview_digest": a.preview_digest, "diff_summary": a.diff_summary or {},
        "result": a.result, "can_review": can_review, "can_delete": can_delete,
        "created_at": a.created_at.isoformat(),
        "updated_at": a.updated_at.isoformat(),
    }


def _is_stale_approval(rec: Approval, cutoff: datetime) -> bool:
    if rec.status not in _EXECUTING:
        return False
    updated = rec.updated_at if rec.updated_at.tzinfo else rec.updated_at.replace(tzinfo=UTC)
    return updated <= cutoff


async def recover_stale_approvals(
    db: AsyncSession, *, stale_after_seconds: int = _STALE_AFTER_SECONDS, approval_ids: list[str] | None = None,
) -> int:
    now = datetime.now(UTC)
    cutoff = now - timedelta(seconds=stale_after_seconds)
    stmt = select(Approval.id, Approval.status, Approval.version, Approval.result).where(
        Approval.status.in_(_EXECUTING), Approval.updated_at <= cutoff,
    )
    if approval_ids is not None:
        stmt = stmt.where(Approval.id.in_(approval_ids))
    rows = (await db.execute(stmt)).all()
    recovered = 0
    for row in rows:
        # A second worker may have completed or refreshed the operation since SELECT.
        result = {
            **(row.result or {}),
            "error": "执行进程异常中断或超时（>10分钟），请先核实目标端实际生效状态后再决定后续操作",
            "recovered_from_status": row.status,
            "recovered_at": now.isoformat(),
        }
        changed = await db.execute(
            update(Approval).where(
                Approval.id == row.id, Approval.status == row.status,
                Approval.version == row.version, Approval.updated_at <= cutoff,
            ).values(status="failed", version=row.version + 1, result=result, updated_at=now)
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount == 1:
            db.add(AuditLog(
                actor="system", action="recover_stale_approval", resource_type="approval", resource_id=row.id,
                detail={"recovered_from_status": row.status, "version": row.version + 1},
            ))
            recovered += 1
    if rows:
        await db.commit()
    return recovered


@router.get("")
async def list_approvals(
    request: Request,
    domain: str | None = None,
    status: str | None = None,
    q: str | None = None,
    limit: int = Query(default=500, ge=1, le=1000),
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(Approval).order_by(Approval.created_at.desc())
    if domain:
        stmt = stmt.where(Approval.domain == domain)
    if status:
        stmt = stmt.where(Approval.status == status)
    stmt = stmt.limit(max(limit * 4, 2000))
    rows = (await db.execute(stmt)).scalars().all()
    cutoff = datetime.now(UTC) - timedelta(seconds=_STALE_AFTER_SECONDS)
    stale = [r.id for r in rows if _is_stale_approval(r, cutoff) and can_view_approval(principal, r)]
    if stale:
        await recover_stale_approvals(db, approval_ids=stale)
        # Reapply the status filter and read the winning worker's committed result.
        rows = (await db.scalars(stmt.execution_options(populate_existing=True))).all()
    kw = (q or "").strip().lower()
    visible: list[dict[str, Any]] = []
    for r in rows:
        if not can_view_approval(principal, r):
            continue
        if kw:
            hay = " ".join([
                r.id, r.domain, r.action, r.title, r.target_ref,
                r.reason, r.requester, r.approver or "",
            ]).lower()
            if kw not in hay:
                continue
        visible.append(_approval_dict(r, principal, auth_disabled=request.app.state.settings.app_auth_disabled))
        if len(visible) >= limit:
            break
    return visible


@router.get("/{approval_id}")
async def get_approval_detail(approval_id: str, request: Request, principal: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    rec = await db.get(Approval, approval_id)
    if rec is None or not can_view_approval(principal, rec):
        raise HTTPException(status_code=404, detail="审批单不存在")
    if _is_stale_approval(rec, datetime.now(UTC) - timedelta(seconds=_STALE_AFTER_SECONDS)):
        await recover_stale_approvals(db, approval_ids=[approval_id])
        await db.refresh(rec)
    return _approval_dict(rec, principal, auth_disabled=request.app.state.settings.app_auth_disabled)


class ReviewBody(BaseModel):
    expected_version: int = Field(ge=1)
    comment: str = Field(default="", max_length=1000)


async def _save_execution_success(
    db: AsyncSession, rec: Approval, principal: Principal, request: Request,
) -> dict[str, Any]:
    # Persist the remote outcome and rollback handle before any fallible follow-up work.
    rec.version += 1
    await db.commit()
    response = _approval_dict(rec, principal, auth_disabled=request.app.state.settings.app_auth_disabled)
    approval_id = rec.id
    action = "rollback_approval" if rec.status == "rolled_back" else "approve_and_apply"
    remote_warnings = response["result"].get("warnings") or []
    warnings = list(remote_warnings)
    if rec.domain == "elastalert":
        try:
            await sync_approval_inventory(
                db, rec, secret_box=request.app.state.secret_box,
                transport=request.app.state.elastalert_gateway_transport,
            )
        except Exception as exc:  # noqa: BLE001
            await db.rollback()
            logger.warning("Approval %s inventory sync failed: %s", approval_id, type(exc).__name__)
            warnings.append("网关操作已成功，规则台账同步失败，请重新同步台账。")
    try:
        await record_audit(
            db, actor=principal.username, action=action, resource_type="approval", resource_id=approval_id,
            status="ok", detail={"domain": response["domain"], "operation_id": response["result"].get("operation_id"), "warnings": warnings},
        )
    except Exception as exc:  # noqa: BLE001
        await db.rollback()
        logger.error("Approval %s audit write failed: %s", approval_id, type(exc).__name__)
        warnings.append("操作已成功，审计记录写入失败，请核对审计日志。")
    if warnings != remote_warnings:
        response["result"] = {**response["result"], "warnings": warnings}
        try:
            # A concurrent rollback may already have advanced the approval.
            await db.execute(
                update(Approval).where(Approval.id == approval_id, Approval.version == response["version"])
                .values(result=response["result"])
            )
            await db.commit()
        except Exception as exc:  # noqa: BLE001
            await db.rollback()
            logger.error("Approval %s warning persistence failed: %s", approval_id, type(exc).__name__)
    return response


async def _load_pending_for_review(
    db: AsyncSession,
    approval_id: str,
    expected_version: int,
    principal: Principal,
    *,
    auth_disabled: bool,
    verb: str,
) -> Approval:
    rec = await db.get(Approval, approval_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="审批单不存在")
    if not _can_review_approval(principal, rec):
        detail = "主机受控变更仅允许管理员审批" if rec.domain == "host_ops" else f"缺少审批 `{rec.domain}` 变更的权限"
        raise HTTPException(status_code=403, detail=detail)
    if rec.status != "pending":
        raise HTTPException(status_code=409, detail=f"当前状态 `{rec.status}` 不可{verb}")
    if rec.version != expected_version:
        raise HTTPException(status_code=409, detail="审批单版本已变更（CAS 冲突），请刷新重试")
    if not _can_self_approve(principal, rec, auth_disabled):
        raise HTTPException(status_code=403, detail="安全红线：禁止审批自己提交的变更提案")
    return rec


@router.post("/{approval_id}/approve")
async def approve_and_apply(
    approval_id: str,
    body: ReviewBody,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    rec = await _load_pending_for_review(
        db, approval_id, body.expected_version, principal,
        auth_disabled=request.app.state.settings.app_auth_disabled, verb="审批",
    )

    claim_res = await db.execute(
        update(Approval)
        .where(
            Approval.id == approval_id,
            Approval.status == "pending",
            Approval.version == body.expected_version,
        )
        .values(
            status="applying",
            approver=principal.username,
            version=body.expected_version + 1,
        )
    )
    if (claim_res.rowcount or 0) != 1:
        await db.rollback()
        raise HTTPException(status_code=409, detail="审批单状态或版本已变更（CAS 冲突），请刷新重试")
    await db.commit()
    await db.refresh(rec)

    try:
        if rec.domain == "elastalert":
            apply_res = await execute_elastalert_approval(
                db, rec, approver=principal.username, secret_box=request.app.state.secret_box,
                transport=request.app.state.elastalert_gateway_transport,
            )
        elif rec.domain == "host_ops":
            apply_res = await execute_host_ops_approval(
                db, rec, approver=principal.username, secret_box=request.app.state.secret_box,
                executor=request.app.state.host_ops_executor,
            )
        elif rec.domain == "nginx":
            apply_res = await execute_nginx_approval(
                db, rec, approver=principal.username, secret_box=request.app.state.secret_box,
                executor=request.app.state.host_ops_executor,
            )
        else:
            raise ValueError(f"领域 `{rec.domain}` 执行器尚未注册")
    except Exception as exc:  # noqa: BLE001
        await db.rollback()
        rec_fresh = await db.get(Approval, approval_id) or rec
        extra_res = getattr(exc, "detail_payload", None)
        rec_fresh.status = "failed"
        rec_fresh.version += 1
        rec_fresh.result = {
            "error": str(exc),
            "comment": body.comment,
            **(extra_res if isinstance(extra_res, dict) else {}),
        }
        await db.commit()
        await record_audit(db, actor=principal.username, action="approve_and_apply", resource_type="approval", resource_id=approval_id, status="error", detail={"error": str(exc)[:200]})
        raise HTTPException(status_code=_exc_http_status(exc), detail=str(exc)) from exc
    rec.status = "applied"
    rec.result = {**apply_res, "comment": body.comment}
    return await _save_execution_success(db, rec, principal, request)


def _exc_http_status(exc: Exception) -> int:
    if isinstance(exc, GatewayClientError):
        return exc.status_code
    if isinstance(exc, HostOpsExecutionError):
        return 502
    if isinstance(exc, (ValueError, PermissionError)):
        return 422
    return 500


@router.post("/{approval_id}/reject")
async def reject_approval(
    approval_id: str,
    body: ReviewBody,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    rec = await _load_pending_for_review(
        db, approval_id, body.expected_version, principal,
        auth_disabled=request.app.state.settings.app_auth_disabled, verb="驳回",
    )
    claim_res = await db.execute(
        update(Approval)
        .where(
            Approval.id == approval_id,
            Approval.status == "pending",
            Approval.version == body.expected_version,
        )
        .values(
            status="rejected",
            approver=principal.username,
            version=body.expected_version + 1,
            result={"comment": body.comment},
        )
    )
    if (claim_res.rowcount or 0) != 1:
        await db.rollback()
        raise HTTPException(status_code=409, detail="审批单状态或版本已变更（CAS 冲突），请刷新重试")
    if rec.domain == "host_ops":
        linked_ops = (
            await db.execute(select(HostOpsOperation).where(HostOpsOperation.approval_id == approval_id))
        ).scalars().all()
        for op in linked_ops:
            if op.status == "pending":
                op.status = "cancelled"
                op.version += 1
    await db.commit()
    await db.refresh(rec)
    await record_audit(db, actor=principal.username, action="reject_approval", resource_type="approval", resource_id=approval_id, detail={"domain": rec.domain})
    return _approval_dict(rec, principal, auth_disabled=request.app.state.settings.app_auth_disabled)


@router.post("/{approval_id}/rollback")
async def rollback_approval(
    approval_id: str,
    body: ReviewBody,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    rec = await db.get(Approval, approval_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="审批单不存在")
    if not _can_review_approval(principal, rec):
        raise HTTPException(status_code=403, detail=f"缺少回滚 `{rec.domain}` 变更的权限")
    if rec.status != "applied":
        raise HTTPException(status_code=409, detail=f"仅已生效（applied）的审批单支持回滚，当前状态 `{rec.status}`")
    if rec.version != body.expected_version:
        raise HTTPException(status_code=409, detail="审批单版本已变更（CAS 冲突），请刷新重试")
    claim_res = await db.execute(
        update(Approval)
        .where(
            Approval.id == approval_id,
            Approval.status == "applied",
            Approval.version == body.expected_version,
        )
        .values(
            status="rolling_back",
            version=body.expected_version + 1,
        )
    )
    if (claim_res.rowcount or 0) != 1:
        await db.rollback()
        raise HTTPException(status_code=409, detail="审批单状态或版本已变更（CAS 冲突），请刷新重试")
    await db.commit()
    await db.refresh(rec)
    try:
        if rec.domain == "elastalert":
            rb_res = await rollback_elastalert_approval(
                db, rec, actor=principal.username, secret_box=request.app.state.secret_box,
                transport=request.app.state.elastalert_gateway_transport,
            )
        elif rec.domain == "nginx":
            rb_res = await rollback_nginx_approval(
                db, rec, actor=principal.username, secret_box=request.app.state.secret_box,
                executor=request.app.state.host_ops_executor,
            )
        else:
            raise ValueError(f"领域 `{rec.domain}` 暂不支持回滚")
    except Exception as exc:  # noqa: BLE001
        await db.rollback()
        rec_fresh = await db.get(Approval, approval_id) or rec
        rec_fresh.status = "applied"
        rec_fresh.version += 1
        detail = getattr(exc, "detail_payload", None)
        if rec_fresh.domain == "nginx" and detail:
            rec_fresh.result = {**(rec_fresh.result or {}), **detail}
            await invalidate_topology_cache(db, (rec_fresh.payload or {}).get("instance_id") or "")
        await db.commit()
        raise HTTPException(status_code=_exc_http_status(exc), detail=str(exc)) from exc
    rec.status = "rolled_back"
    previous = dict(rec.result or {})
    previous.pop("rollback_attempt", None)
    if "warnings" in previous:
        previous["apply_warnings"] = previous.pop("warnings")
    rec.result = {**previous, "rollback": rb_res, "rollback_comment": body.comment}
    if rb_res.get("warnings"):
        rec.result["warnings"] = rb_res["warnings"]
    return await _save_execution_success(db, rec, principal, request)


@router.delete("/{approval_id}")
async def delete_approval(
    approval_id: str,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    rec = await db.get(Approval, approval_id)
    if rec is None or not can_view_approval(principal, rec):
        raise HTTPException(status_code=404, detail="审批单不存在")
    if rec.status in ("applying", "rolling_back"):
        raise HTTPException(status_code=409, detail="执行中的审批单不可删除")
    if not _can_delete_approval(principal, rec):
        raise HTTPException(status_code=403, detail="缺少删除该审批单的权限")
    prev_status = rec.status
    domain = rec.domain
    title = rec.title[:120]
    requester = rec.requester
    await db.delete(rec)
    await db.commit()
    await record_audit(
        db,
        actor=principal.username,
        action="delete_approval",
        resource_type="approval",
        resource_id=approval_id,
        status="ok",
        detail={"domain": domain, "status": prev_status, "title": title, "requester": requester},
    )
    return {"ok": True, "id": approval_id, "deleted": True}
