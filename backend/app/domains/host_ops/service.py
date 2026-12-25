"""HostOps core service: catalog sync, Scope arbitration, readonly exec, and CAS-protected mutation ops."""
from __future__ import annotations

from datetime import timedelta
import hmac
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Approval, HostOpsAction, HostOpsOperation, HostOpsScope, ManagedHost
from app.domains.host_ops.executor import SshHostOpsExecutor
from app.domains.host_ops.policy import (
    authorize_targets,
    compute_preview_digest,
    render_command_previews,
    scope_allows_action,
    validate_action_params,
    validate_target_ips,
)
from app.infra.audit import record_audit
from app.infra.crypto import SecretBox
from app.infra.scheduling import as_utc as _as_utc, utcnow as _utcnow

OPERATION_TTL_MINUTES = 5


def bastion_to_cfg(h: ManagedHost, secret_box: Any) -> dict[str, Any]:
    return {
        "id": h.id,
        "name": h.name,
        "host": h.host,
        "port": h.port,
        "ssh_user": h.ssh_user,
        "private_key_pem": secret_box.decrypt(h.encrypted_private_key) if h.encrypted_private_key else "",
        "password": secret_box.decrypt(h.encrypted_password) if h.encrypted_password else "",
        "private_key_path": h.private_key_path or "",
        "host_key_fingerprint": h.host_key_fingerprint or "",
        "host_key_trusted": bool(h.host_key_trusted),
        "options": h.options if isinstance(h.options, dict) else {},
    }


async def get_bastion(db: AsyncSession, bastion_host_id: str, *, require_trusted: bool = True) -> ManagedHost:
    host = await db.get(ManagedHost, bastion_host_id)
    if host is None or not host.enabled or "host_ops_bastion" not in (host.roles or []):
        raise ValueError(f"运维机 `{bastion_host_id}` 不存在、未启用或未分配 host_ops_bastion 角色")
    if require_trusted and (not host.host_key_trusted or not host.host_key_fingerprint):
        raise PermissionError(f"运维机 `{host.name}` 的 SSH 主机指纹尚未信任，请先在设置中心信任指纹")
    return host


def action_public(a: HostOpsAction) -> dict[str, Any]:
    return {
        "id": a.id,
        "action_id": a.action_id,
        "bastion_host_id": a.bastion_host_id,
        "name": a.name,
        "description": a.description,
        "mode": a.mode,
        "approval_mode": "approval" if a.mode == "mutation" else a.approval_mode,
        "runner": a.runner,
        "max_targets": a.max_targets,
        "timeout_seconds": a.timeout_seconds,
        "params_schema": a.params_schema or [],
        "command_templates": a.command_templates or [],
        "enabled": a.enabled,
        "synced_at": a.synced_at.isoformat() if a.synced_at else None,
    }


def scope_public(s: HostOpsScope) -> dict[str, Any]:
    return {
        "id": s.id,
        "name": s.name,
        "bastion_host_id": s.bastion_host_id,
        "cidrs": s.cidrs or [],
        "allowed_actions": s.allowed_actions or ["*"],
        "allowed_roles": s.allowed_roles or [],
        "allowed_users": s.allowed_users or [],
        "enabled": s.enabled,
        "updated_by": s.updated_by,
        "updated_at": s.updated_at.isoformat() if s.updated_at else None,
    }


def operation_public(op: HostOpsOperation) -> dict[str, Any]:
    return {
        "id": op.id,
        "bastion_host_id": op.bastion_host_id,
        "action_id": op.action_id,
        "action_name": op.action_name,
        "title": op.title,
        "summary": op.summary,
        "targets": op.targets or [],
        "params": op.params or {},
        "command_previews": op.command_previews or [],
        "requested_by": op.requested_by,
        "session_id": op.session_id,
        "preview_digest": op.preview_digest,
        "approval_id": op.approval_id,
        "status": op.status,
        "version": op.version,
        "expires_at": _as_utc(op.expires_at).isoformat() if op.expires_at else None,
        "result": op.result,
        "error_detail": op.error_detail,
        "created_at": _as_utc(op.created_at).isoformat() if op.created_at else None,
        "updated_at": _as_utc(op.updated_at).isoformat() if op.updated_at else None,
    }



async def health_check_bastion(
    db: AsyncSession,
    *,
    bastion_host_id: str,
    actor: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    host = await get_bastion(db, bastion_host_id, require_trusted=True)
    res = await executor.health_check(bastion_to_cfg(host, secret_box))
    opts = dict(host.options or {})
    opts["last_health_check_at"] = _utcnow().isoformat()
    opts["last_health_ok"] = bool(res.get("ok"))
    host.options = opts
    await db.commit()
    await record_audit(
        db, actor=actor, action="host_ops_health_check", resource_type="host",
        resource_id=bastion_host_id, status="ok" if res.get("ok") else "error",
        detail={"ok": bool(res.get("ok"))},
    )
    return res


async def sync_bastion_catalog(
    db: AsyncSession,
    *,
    bastion_host_id: str,
    actor: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    host = await get_bastion(db, bastion_host_id, require_trusted=True)
    res = await executor.list_catalog(bastion_to_cfg(host, secret_box))
    if not res.get("ok") or not isinstance(res.get("actions"), list):
        raise ValueError(f"同步运维机能力目录失败: {res.get('error') or '响应格式异常'}")

    existing_rows = (
        await db.execute(select(HostOpsAction).where(HostOpsAction.bastion_host_id == bastion_host_id))
    ).scalars().all()
    existing_by_aid = {r.action_id: r for r in existing_rows}
    seen_aids: set[str] = set()
    now = _utcnow()
    synced_records: list[HostOpsAction] = []

    for item in res["actions"]:
        aid = str(item.get("id") or "").strip()
        if not aid:
            continue
        seen_aids.add(aid)
        item_mode = str(item.get("mode") or "readonly")
        item_approval_mode = "approval" if item_mode == "mutation" else str(item.get("approval_mode") or "none")
        rec = existing_by_aid.get(aid)
        if rec is None:
            rec = HostOpsAction(
                id=f"{bastion_host_id}:{aid}",
                action_id=aid,
                bastion_host_id=bastion_host_id,
                name=str(item.get("name") or aid),
                description=str(item.get("description") or ""),
                mode=item_mode,
                approval_mode=item_approval_mode,
                runner=str(item.get("runner") or "cmd_policy"),
                max_targets=int(item.get("max_targets") or 10),
                timeout_seconds=int(item.get("timeout_seconds") or 20),
                params_schema=list(item.get("params") or []),
                command_templates=list(item.get("command_templates") or []),
                enabled=True,
                synced_at=now,
            )
            db.add(rec)
        else:
            rec.name = str(item.get("name") or aid)
            rec.description = str(item.get("description") or "")
            rec.mode = item_mode
            rec.approval_mode = item_approval_mode
            rec.runner = str(item.get("runner") or "cmd_policy")
            rec.max_targets = int(item.get("max_targets") or 10)
            rec.timeout_seconds = int(item.get("timeout_seconds") or 20)
            rec.params_schema = list(item.get("params") or [])
            rec.command_templates = list(item.get("command_templates") or [])
            rec.synced_at = now
        synced_records.append(rec)

    removed = 0
    for aid, row in existing_by_aid.items():
        if aid not in seen_aids:
            await db.delete(row)
            removed += 1

    opts = dict(host.options or {})
    opts["catalog_synced_at"] = now.isoformat()
    opts["catalog_action_count"] = len(synced_records)
    host.options = opts
    await db.commit()
    await record_audit(
        db, actor=actor, action="host_ops_sync_catalog", resource_type="host",
        resource_id=bastion_host_id, detail={"synced": len(synced_records), "removed": removed},
    )
    return {
        "ok": True,
        "bastion_host_id": bastion_host_id,
        "synced_count": len(synced_records),
        "removed_count": removed,
        "actions": [action_public(r) for r in synced_records],
    }



async def resolve_action_and_bastion(
    db: AsyncSession,
    *,
    action_id: str,
    bastion_host_id: str | None = None,
) -> tuple[HostOpsAction, ManagedHost]:
    stmt = select(HostOpsAction).where(
        HostOpsAction.action_id == action_id.strip(),
        HostOpsAction.enabled.is_(True),
    )
    if bastion_host_id:
        stmt = stmt.where(HostOpsAction.bastion_host_id == bastion_host_id.strip())
    rows = (await db.execute(stmt)).scalars().all()
    if not rows:
        raise ValueError(f"未找到已启用的运维动作 `{action_id}`，请先在设置中心同步运维机策略目录")
    if len(rows) > 1 and not bastion_host_id:
        ids = ", ".join(r.bastion_host_id for r in rows)
        raise ValueError(f"动作 `{action_id}` 存在于多台运维机（{ids}），请显式指定 bastion_host_id")
    action = rows[0]
    host = await get_bastion(db, action.bastion_host_id, require_trusted=True)
    return action, host


async def list_user_capabilities(db: AsyncSession) -> dict[str, Any]:
    scopes = (await db.execute(select(HostOpsScope).where(HostOpsScope.enabled.is_(True)))).scalars().all()
    actions = (
        await db.execute(
            select(HostOpsAction).where(HostOpsAction.enabled.is_(True)).order_by(HostOpsAction.mode, HostOpsAction.action_id)
        )
    ).scalars().all()
    allowed_actions: list[dict[str, Any]] = []
    for a in actions:
        matching = [
            s for s in scopes
            if s.bastion_host_id == a.bastion_host_id and scope_allows_action(s, a.action_id)
        ]
        if matching:
            item = action_public(a)
            item["authorized_cidrs"] = sorted({c for s in matching for c in (s.cidrs or [])})
            allowed_actions.append(item)
    return {
        "actions": allowed_actions,
        "scopes": [
            {"id": s.id, "name": s.name, "bastion_host_id": s.bastion_host_id, "cidrs": s.cidrs or [], "allowed_actions": s.allowed_actions or ["*"]}
            for s in scopes
        ],
    }


async def _authorize_action(
    db: AsyncSession, action: HostOpsAction, host: ManagedHost,
    targets: list[str], params: dict[str, Any] | None, *, username: str,
) -> tuple[list[str], dict[str, Any], list[str]]:
    clean_targets = validate_target_ips(targets, max_targets=action.max_targets, bastion_host=host.host)
    clean_params = validate_action_params(params, action.params_schema or [])
    scopes = (await db.execute(select(HostOpsScope).where(HostOpsScope.enabled.is_(True)))).scalars().all()
    try:
        matched_scopes = authorize_targets(
            scopes=list(scopes), bastion_host_id=host.id, targets=clean_targets,
            action_id=action.action_id,
        )
    except PermissionError as exc:
        await record_audit(
            db, actor=username, action="host_ops_denied", resource_type="host_ops",
            resource_id=action.action_id, status="denied",
            detail={"bastion_host_id": host.id, "targets": clean_targets, "reason": str(exc)},
        )
        raise
    return clean_targets, clean_params, matched_scopes


async def run_readonly_action(
    db: AsyncSession,
    *,
    action_id: str,
    targets: list[str],
    params: dict[str, Any] | None,
    bastion_host_id: str | None,
    username: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    action, host = await resolve_action_and_bastion(db, action_id=action_id, bastion_host_id=bastion_host_id)
    if action.mode != "readonly":
        raise PermissionError(f"动作 `{action.action_id}` 属于变更操作（{action.mode}），必须走 preview_host_mutation 预览确认流程")
    clean_targets, clean_params, matched_scopes = await _authorize_action(
        db, action, host, targets, params, username=username,
    )

    result = await executor.execute_action(
        host_cfg=bastion_to_cfg(host, secret_box),
        action_id=action.action_id,
        targets=clean_targets,
        params=clean_params,
        timeout_seconds=action.timeout_seconds,
    )
    await record_audit(
        db, actor=username, action=f"host_ops_ro:{action.action_id}", resource_type="host_ops",
        resource_id=host.id, status="ok" if result.get("ok") else "error",
        detail={"targets": clean_targets, "params": clean_params, "scopes": matched_scopes, "duration_ms": result.get("duration_ms")},
    )
    return {
        "bastion_host_id": host.id,
        "bastion_name": host.name,
        "action_id": action.action_id,
        "action_name": action.name,
        "mode": action.mode,
        "targets": clean_targets,
        "params": clean_params,
        **result,
    }



async def create_mutation_preview(
    db: AsyncSession,
    *,
    action_id: str,
    targets: list[str],
    params: dict[str, Any] | None,
    reason: str,
    bastion_host_id: str | None,
    username: str,
    role: str,
    session_id: str = "",
    secret_box: SecretBox | None = None,
    executor: SshHostOpsExecutor | None = None,
) -> dict[str, Any]:
    action, host = await resolve_action_and_bastion(db, action_id=action_id, bastion_host_id=bastion_host_id)
    if action.mode != "mutation":
        raise ValueError(f"动作 `{action.action_id}` 为只读动作，请直接调用 run_readonly_host_action")
    clean_targets, clean_params, matched_scopes = await _authorize_action(
        db, action, host, targets, params, username=username,
    )

    previews = render_command_previews(action.command_templates or [], clean_params)
    file_diffs: list[dict[str, Any]] = []
    if action.runner == "builtin" and executor is not None and secret_box is not None:
        try:
            dry_res = await executor.execute_action(
                host_cfg=bastion_to_cfg(host, secret_box),
                action_id=action.action_id,
                targets=clean_targets,
                params=clean_params,
                timeout_seconds=action.timeout_seconds,
                dry_run=True,
            )
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"变更预演失败：{exc}") from exc
        hosts_res = dry_res.get("hosts") if isinstance(dry_res, dict) else None
        if isinstance(hosts_res, list):
            failed = [h for h in hosts_res if not h.get("ok")]
            if failed:
                err_lines = [f"{h.get('host')}: {h.get('summary') or '预演失败'}" for h in failed[:3]]
                raise ValueError("变更预演校验未通过：" + "；".join(err_lines))
            for h in hosts_res:
                if h.get("diff") or h.get("file_path"):
                    file_diffs.append({
                        "host": str(h.get("host") or ""),
                        "file_path": str(h.get("file_path") or ""),
                        "diff": str(h.get("diff") or ""),
                        "changed": bool(h.get("changed", True)),
                        "summary": str(h.get("summary") or ""),
                        "existing_matches": h.get("existing_matches") or [],
                    })
    digest = compute_preview_digest(
        bastion_host_id=host.id,
        action_id=action.action_id,
        targets=clean_targets,
        params=clean_params,
        requested_by=username,
    )
    now = _utcnow()
    expires_at = now + timedelta(minutes=OPERATION_TTL_MINUTES)
    title = f"{action.name} · {', '.join(clean_targets[:3])}{' 等' if len(clean_targets) > 3 else ''}"
    summary = (reason or "").strip() or f"拟在 {len(clean_targets)} 台主机执行 {action.name}"

    apr = Approval(
        domain="host_ops",
        action=action.action_id,
        title=title,
        target_ref=f"{host.id} -> {','.join(clean_targets)}",
        reason=summary,
        status="pending",
        requester=username,
        preview_digest=digest,
        payload={
            "bastion_host_id": host.id,
            "action_id": action.action_id,
            "action_name": action.name,
            "targets": clean_targets,
            "params": clean_params,
            "command_previews": previews,
            "requester_role": role,
        },
        diff_summary={
            "unified_diff": (
                "\n\n".join(f"# {d['host']} ({d['file_path']})\n{d['diff'] or '(无变更)'}" for d in file_diffs)
                if file_diffs
                else ("\n".join(f"+ {cmd}" for cmd in previews) or f"+ {action.action_id}")
            ),
            "semantic_diff": [
                {"op": "exec", "path": ip, "after": {"action": action.action_id, "params": clean_params}}
                for ip in clean_targets
            ],
        },
    )
    db.add(apr)
    await db.flush()
    approval_id = apr.id

    op = HostOpsOperation(
        bastion_host_id=host.id,
        action_id=action.action_id,
        action_name=action.name,
        title=title,
        summary=summary,
        targets=clean_targets,
        params=clean_params,
        command_previews=previews,
        requested_by=username,
        session_id=session_id,
        preview_digest=digest,
        approval_id=approval_id,
        status="pending",
        version=1,
        expires_at=expires_at,
    )
    db.add(op)
    await db.commit()
    await db.refresh(op)
    await record_audit(
        db, actor=username, action="host_ops_preview", resource_type="host_ops_operation",
        resource_id=op.id,
        detail={"action_id": action.action_id, "targets": clean_targets, "approval_mode": "approval", "approval_id": approval_id, "scopes": matched_scopes},
    )
    out = operation_public(op)
    out["approval_mode"] = "approval"
    out["bastion_name"] = host.name
    out["params_schema"] = action.params_schema or []
    if file_diffs:
        out["file_diffs"] = file_diffs
    return out



class HostOpsServiceError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


async def confirm_operation(db: AsyncSession, *, op_id: str) -> dict[str, Any]:
    op = await db.get(HostOpsOperation, op_id)
    if op is None:
        raise HostOpsServiceError(404, "操作单不存在")
    if op.approval_id:
        raise HostOpsServiceError(409, f"该变更须由管理员在统一审批中心审批执行（审批单 {op.approval_id}），操作本人无权确认审批")
    raise HostOpsServiceError(403, "安全红线：主机受控变更权限已全部上收管理员，操作本人无权直接确认执行，请重新发起审批")



async def cancel_operation(
    db: AsyncSession, *, op_id: str, username: str
) -> dict[str, Any]:
    op = await db.get(HostOpsOperation, op_id)
    if op is None:
        raise HostOpsServiceError(404, "操作单不存在")
    if op.requested_by != username:
        raise HostOpsServiceError(403, "仅操作发起人本人可取消该操作单")
    if op.status != "pending":
        raise HostOpsServiceError(409, f"当前状态 `{op.status}` 不可取消")
    op.status = "cancelled"
    op.version += 1
    if op.approval_id:
        apr = await db.get(Approval, op.approval_id)
        if apr is not None:
            if apr.status != "pending":
                raise HostOpsServiceError(409, f"关联审批单已进入 `{apr.status}` 状态，不可取消")
            cas = await db.execute(
                update(Approval)
                .where(Approval.id == apr.id, Approval.status == "pending", Approval.version == apr.version)
                .values(status="cancelled", version=apr.version + 1)
            )
            if cas.rowcount != 1:
                raise HostOpsServiceError(409, "关联审批单已被并发处理，不可取消")
    await db.commit()
    await db.refresh(op)
    await record_audit(
        db, actor=username, action="host_ops_cancel", resource_type="host_ops_operation",
        resource_id=op.id, detail={"action_id": op.action_id},
    )
    return operation_public(op)


async def execute_host_ops_approval(
    db: AsyncSession,
    approval: Approval,
    *,
    approver: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    op = (
        await db.execute(select(HostOpsOperation).where(HostOpsOperation.approval_id == approval.id))
    ).scalar_one_or_none()
    if op is not None:
        if op.status != "pending":
            raise ValueError(f"关联操作单状态为 `{op.status}`，不可执行")
        if _as_utc(op.expires_at) < _utcnow():
            op.status = "expired"
            op.version += 1
            await db.commit()
            raise ValueError("关联操作单预览已超过 5 分钟有效期，请重新发起预览")

    payload = approval.payload if isinstance(approval.payload, dict) else {}
    bastion_host_id = str(payload.get("bastion_host_id") or "")
    action_id = str(payload.get("action_id") or approval.action or "")
    targets = list(payload.get("targets") or [])
    params = dict(payload.get("params") or {})

    action, host = await resolve_action_and_bastion(db, action_id=action_id, bastion_host_id=bastion_host_id or None)
    clean_targets, clean_params, _ = await _authorize_action(
        db, action, host, targets, params, username=approval.requester,
    )
    expected_digest = compute_preview_digest(
        bastion_host_id=host.id,
        action_id=action.action_id,
        targets=clean_targets,
        params=clean_params,
        requested_by=approval.requester,
    )
    stored_digest = str(approval.preview_digest or (op.preview_digest if op is not None else "") or "")
    if stored_digest and not hmac.compare_digest(stored_digest, expected_digest):
        raise ValueError("审批载荷与预览摘要不一致，已拒绝执行，请重新发起预览")
    if op is not None and op.preview_digest and not hmac.compare_digest(op.preview_digest, expected_digest):
        raise ValueError("操作单预览摘要校验失败，已拒绝执行，请重新发起预览")

    try:
        exec_res = await executor.execute_action(
            host_cfg=bastion_to_cfg(host, secret_box),
            action_id=action.action_id,
            targets=clean_targets,
            params=clean_params,
            timeout_seconds=action.timeout_seconds,
        )
    except Exception as exc:
        if op is not None:
            op.status = "failed"
            op.error_detail = str(exc)[:500]
            op.version += 1
            await db.commit()
        raise
    if op is not None:
        op.result = exec_res
        op.status = "completed" if exec_res.get("ok") else "failed"
        op.error_detail = "" if exec_res.get("ok") else str(exec_res.get("error") or "执行失败")
        op.version += 1
        await db.commit()
    if not exec_res.get("ok"):
        raise ValueError(f"HostOps 执行未全部成功: {exec_res.get('error') or '部分主机失败'}")
    return {"operation_id": op.id if op else approval.id, "approver": approver, "execution": exec_res}
