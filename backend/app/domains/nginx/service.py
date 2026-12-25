"""Nginx domain service: registration via host_ops probe, owner/share ACL, live topology, CST draft, approval apply & rollback."""
from __future__ import annotations

import difflib
import hashlib
import json
import re
import secrets
from datetime import datetime, timezone
from pathlib import PurePosixPath
from typing import Any

from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Approval, HostOpsScope, ManagedHost, NginxInstance, NginxInstanceShare
from app.domains.host_ops.executor import HostOpsExecutionError, SshHostOpsExecutor
from app.domains.host_ops.policy import (
    scope_contains_ip,
    validate_safe_posix_path,
    validate_target_ips,
)
from app.domains.host_ops.service import bastion_to_cfg, get_bastion
from app.domains.nginx.cst_engine import (
    NginxChangeOp,
    apply_nginx_operations,
    audit_nginx_snippet,
    build_nginx_topology,
    validate_nginx_target_path,
)
from app.domains.nginx.logrotate import (
    build_logrotate_path,
    extract_nginx_log_and_pid_paths,
    render_logrotate_config,
)
from app.infra.audit import record_audit
from app.infra.scheduling import utcnow as _utcnow


class _NginxExecutionError(ValueError):
    """Execution failure carrying backup_id and per-host execution details for Approval.result."""

    def __init__(self, message: str, *, detail_payload: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.detail_payload = detail_payload or {}


_LOGROTATE_PATH_RE = re.compile(r"^/etc/logrotate\.d/devops-nginx-[A-Za-z0-9._-]+$")


async def _assert_nginx_scope(db: AsyncSession, *, bastion_host_id: str, nodes: list[str]) -> None:
    scopes = (
        await db.execute(
            select(HostOpsScope).where(
                HostOpsScope.enabled.is_(True),
                HostOpsScope.bastion_host_id == bastion_host_id,
            )
        )
    ).scalars().all()
    denied = [ip for ip in nodes if not any(scope_contains_ip(s, ip) for s in scopes)]
    if denied:
        raise PermissionError(f"网段围栏拦截：节点 IP {', '.join(denied)} 未在已启用 HostOps Scope 白名单内")


def _draft_sig_payload(*, instance_id: str, username: str, draft: dict[str, Any]) -> bytes:
    canonical = {
        "action": str(draft.get("action") or "update"),
        "instance_id": instance_id,
        "username": username,
        "conf_path": str(draft.get("conf_path") or ""),
        "nginx_prefix": str(draft.get("nginx_prefix") or ""),
        "logrotate_path": str(draft.get("logrotate_path") or ""),
        "file_writes": list(draft.get("file_writes") or []),
        "file_deletes": list(draft.get("file_deletes") or []),
        "expected_hashes": dict(draft.get("expected_hashes") or {}),
        "preview_digest": str(draft.get("preview_digest") or ""),
        "unified_diff": str(draft.get("unified_diff") or ""),
    }
    return json.dumps(canonical, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _sign_nginx_draft(secret_box: Any, *, instance_id: str, username: str, draft: dict[str, Any]) -> str:
    return secret_box.sign(_draft_sig_payload(instance_id=instance_id, username=username, draft=draft))


def _validate_logrotate_content(content: str) -> None:
    lines = content.splitlines()
    in_script = False
    for raw in lines:
        s = raw.strip()
        low = s.lower()
        if not s or s.startswith("#"):
            continue
        if low in {"prerotate", "firstaction", "lastaction"}:
            raise PermissionError(f"安全红线：logrotate 配置禁止包含 `{low}` 脚本块")
        if low == "postrotate":
            in_script = True
            continue
        if low == "endscript":
            in_script = False
            continue
        if in_script:
            ok_kill = bool(re.fullmatch(r'if \[ -f "/[A-Za-z0-9._/@+-]+" \]; then kill -USR1 "\$\(cat "/[A-Za-z0-9._/@+-]+"\)"; fi', s))
            ok_su = bool(re.fullmatch(r"su - -s /bin/sh [A-Za-z0-9._-]+ -c '/[A-Za-z0-9._/@+-]+ (?:-p /[A-Za-z0-9._/@+-]+ )?-s reopen -c /[A-Za-z0-9._/@+-]+' >/dev/null 2>&1 \|\| true", s))
            ok_bin = bool(re.fullmatch(r"/[A-Za-z0-9._/@+-]+ (?:-p /[A-Za-z0-9._/@+-]+ )?-s reopen -c /[A-Za-z0-9._/@+-]+ >/dev/null 2>&1 \|\| true", s))
            if not (ok_kill or ok_su or ok_bin or s == "true"):
                raise PermissionError(f"安全红线：logrotate postrotate 包含未授权命令: `{s[:80]}`")


def _validate_nginx_draft_payload(
    *,
    action: str,
    conf_path: str,
    include_patterns: list[str],
    logrotate_path: str,
    file_writes: list[dict[str, Any]],
    file_deletes: list[str],
    expected_hashes: dict[str, Any],
) -> None:
    if action == "logrotate":
        lr = (logrotate_path or "").strip()
        if not _LOGROTATE_PATH_RE.fullmatch(lr) or ".." in PurePosixPath(lr).parts:
            raise PermissionError(f"安全红线：logrotate_path 非法 `{lr}`")
        if file_deletes or len(file_writes) != 1 or str(file_writes[0].get("path") or "").strip() != lr:
            raise ValueError("logrotate 变更仅允许写入单个目标配置文件")
        if lr not in expected_hashes:
            raise ValueError("logrotate 变更缺少 expected_hashes CAS 校验")
        content = str(file_writes[0].get("content") or "")
        if not content.strip():
            raise ValueError("logrotate 配置内容不能为空")
        _validate_logrotate_content(content)
        return

    if not file_writes and not file_deletes:
        raise ValueError("Nginx 变更草案不能为空")
    if not expected_hashes:
        raise ValueError("Nginx 变更缺少 expected_hashes CAS 校验")
    for w in file_writes:
        fp = validate_nginx_target_path(str(w.get("path") or ""), conf_path, include_patterns)
        if fp not in expected_hashes:
            raise ValueError(f"变更文件 `{fp}` 缺少 expected_hashes CAS 校验")
        audit_nginx_snippet(str(w.get("content") or ""))
    for dp in file_deletes:
        fp = validate_nginx_target_path(str(dp), conf_path, include_patterns)
        if fp not in expected_hashes:
            raise ValueError(f"删除文件 `{fp}` 缺少 expected_hashes CAS 校验")


def _validate_conf_path(conf_path: str) -> str:
    return validate_safe_posix_path(conf_path, label="配置文件绝对路径", sensitive_exc=PermissionError)


def _validate_optional_prefix(prefix: str | None) -> str:
    p = validate_safe_posix_path(prefix, label="Nginx prefix 绝对路径", allow_empty=True, sensitive_exc=PermissionError)
    return str(PurePosixPath(p)) if p else ""


async def get_instance_share_usernames(db: AsyncSession, instance_id: str) -> list[str]:
    rows = (
        await db.execute(select(NginxInstanceShare.username).where(NginxInstanceShare.instance_id == instance_id))
    ).scalars().all()
    return sorted(set(rows))


def instance_public(
    inst: NginxInstance,
    *,
    shared_users: list[str],
    viewer: str,
    is_admin: bool,
) -> dict[str, Any]:
    is_owner = inst.owner_username == viewer
    return {
        "id": inst.id,
        "name": inst.name,
        "bastion_host_id": inst.bastion_host_id,
        "nodes": list(inst.nodes or []),
        "conf_path": inst.conf_path,
        "owner_username": inst.owner_username,
        "shared_users": shared_users,
        "probe_meta": inst.probe_meta or {},
        "enabled": inst.enabled,
        "is_owner": is_owner,
        "can_manage": is_admin or is_owner,
        "can_approve": is_admin or is_owner,
        "created_at": inst.created_at.isoformat() if inst.created_at else None,
        "updated_at": inst.updated_at.isoformat() if inst.updated_at else None,
    }


async def list_visible_instances(
    db: AsyncSession, *, username: str, is_admin: bool
) -> list[dict[str, Any]]:
    rows = (
        await db.execute(select(NginxInstance).where(NginxInstance.enabled.is_(True)).order_by(NginxInstance.updated_at.desc()))
    ).scalars().all()
    shares_rows = (await db.execute(select(NginxInstanceShare))).scalars().all()
    by_inst: dict[str, list[str]] = {}
    for sh in shares_rows:
        by_inst.setdefault(sh.instance_id, []).append(sh.username)
    out: list[dict[str, Any]] = []
    for inst in rows:
        sh_users = sorted(set(by_inst.get(inst.id, [])))
        if is_admin or inst.owner_username == username or username in sh_users:
            out.append(instance_public(inst, shared_users=sh_users, viewer=username, is_admin=is_admin))
    return out
async def get_accessible_instance(
    db: AsyncSession,
    *,
    instance_id: str,
    username: str,
    is_admin: bool,
    require_manage: bool = False,
) -> tuple[NginxInstance, list[str]]:
    inst = await db.get(NginxInstance, instance_id)
    if inst is None or not inst.enabled:
        raise ValueError(f"Nginx 实例 `{instance_id}` 不存在")
    sh_users = await get_instance_share_usernames(db, inst.id)
    is_owner = inst.owner_username == username
    if require_manage:
        if not (is_admin or is_owner):
            raise PermissionError("仅实例负责人（Owner）或管理员可执行此管理操作")
    else:
        if not (is_admin or is_owner or username in sh_users):
            raise PermissionError("您无权访问该 Nginx 实例（请联系实例负责人分享）")
    return inst, sh_users


async def _resolve_bastion_for_registration(
    db: AsyncSession, *, targets: list[str], bastion_host_id: str | None
) -> ManagedHost:
    scopes = (await db.execute(select(HostOpsScope).where(HostOpsScope.enabled.is_(True)))).scalars().all()
    if bastion_host_id:
        bastion = await get_bastion(db, bastion_host_id, require_trusted=True)
        b_scopes = [s for s in scopes if s.bastion_host_id == bastion.id]
        denied = [ip for ip in targets if not any(scope_contains_ip(s, ip) for s in b_scopes)]
        if denied:
            raise PermissionError(f"网段围栏拦截：目标 IP {', '.join(denied)} 未在运维机 `{bastion.name}` 的 HostOps Scope 白名单内")
        return bastion

    bastions = (await db.execute(select(ManagedHost).where(ManagedHost.enabled.is_(True)))).scalars().all()
    candidates = [h for h in bastions if "host_ops_bastion" in (h.roles or []) and h.host_key_trusted and h.host_key_fingerprint]
    for b in candidates:
        b_scopes = [s for s in scopes if s.bastion_host_id == b.id]
        if all(any(scope_contains_ip(s, ip) for s in b_scopes) for ip in targets):
            return b
    raise PermissionError(f"网段围栏拦截：未找到已信任且授权覆盖 IP {', '.join(targets)} 的运维机 HostOps Scope")


def _build_probe_meta(hosts_res: list[dict[str, Any]]) -> dict[str, Any]:
    first = hosts_res[0]
    syntax_ok = all(bool(h.get("syntax_ok")) for h in hosts_res)
    if syntax_ok:
        syntax_output = str(first.get("syntax_output") or "")
    else:
        bad = [h for h in hosts_res if not h.get("syntax_ok")]
        if len(hosts_res) > 1:
            syntax_output = "\n".join(
                f"[{h.get('host') or 'node'}] {str(h.get('syntax_output') or 'nginx -t 语法检查未通过').strip()}"
                for h in bad
            )
        else:
            syntax_output = str((bad[0] if bad else first).get("syntax_output") or "")
    return {
        "nginx_bin": first.get("nginx_bin", ""),
        "nginx_prefix": _validate_optional_prefix(str(first.get("nginx_prefix") or "")),
        "version": first.get("version", "unknown"),
        "run_user": first.get("run_user", "unknown"),
        "master_user": first.get("master_user", ""),
        "conf_owner": first.get("conf_owner", ""),
        "include_patterns": first.get("include_patterns") or [],
        "reload_mode": first.get("reload_mode", "signal"),
        "syntax_ok": syntax_ok,
        "syntax_output": syntax_output[:2000],
        "last_probed_at": _utcnow().isoformat(),
    }


async def _execute_probe_for_nodes(
    *,
    bastion: ManagedHost,
    nodes: list[str],
    conf_path: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
    err_prefix: str = "Nginx 探测失败",
) -> dict[str, Any]:
    probe_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_probe",
        targets=nodes,
        params={"conf_path": _validate_conf_path(conf_path)},
        timeout_seconds=30,
    )
    hosts_res = probe_res.get("hosts") or []
    failed = [h for h in hosts_res if not h.get("ok")]
    if not probe_res.get("ok") or not hosts_res or failed:
        err = "; ".join(f"{h.get('host')}: {h.get('error') or '探测失败'}" for h in failed) or str(probe_res.get("error") or "部分节点不可达")
        raise HostOpsExecutionError(f"{err_prefix}：{err}", code="nginx_probe_failed")
    return _build_probe_meta(hosts_res)


async def probe_and_register_instance(
    db: AsyncSession,
    *,
    name: str,
    nodes: list[str],
    conf_path: str,
    bastion_host_id: str | None,
    username: str,
    is_admin: bool,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    clean_path = _validate_conf_path(conf_path)
    clean_nodes = validate_target_ips(nodes, max_targets=10)
    bastion = await _resolve_bastion_for_registration(db, targets=clean_nodes, bastion_host_id=bastion_host_id)
    validate_target_ips(clean_nodes, max_targets=10, bastion_host=bastion.host)

    # Anti-hijack uniqueness check per (bastion, node_ip, conf_path)
    existing_all = (
        await db.execute(select(NginxInstance).where(NginxInstance.bastion_host_id == bastion.id, NginxInstance.conf_path == clean_path, NginxInstance.enabled.is_(True)))
    ).scalars().all()
    for ex in existing_all:
        overlap = set(ex.nodes or []) & set(clean_nodes)
        if overlap:
            raise ValueError(f"实例冲突：IP {', '.join(sorted(overlap))} 的 `{clean_path}` 已被 @{ex.owner_username} 纳管为「{ex.name}」，请联系负责人分享或管理员处理")

    meta = await _execute_probe_for_nodes(
        bastion=bastion,
        nodes=clean_nodes,
        conf_path=clean_path,
        secret_box=secret_box,
        executor=executor,
        err_prefix="Nginx 基础信息探测失败",
    )
    inst = NginxInstance(
        name=(name or "").strip() or f"Nginx-{clean_nodes[0]}",
        bastion_host_id=bastion.id,
        nodes=clean_nodes,
        conf_path=clean_path,
        owner_username=username,
        probe_meta=meta,
        enabled=True,
    )
    db.add(inst)
    await db.commit()
    await db.refresh(inst)
    await record_audit(
        db, actor=username, action="nginx_register_instance", resource_type="nginx_instance",
        resource_id=inst.id, detail={"nodes": clean_nodes, "conf_path": clean_path, "version": meta["version"]},
    )
    return instance_public(inst, shared_users=[], viewer=username, is_admin=is_admin)
async def add_instance_share(
    db: AsyncSession, *, instance_id: str, target_username: str, actor: str, is_admin: bool
) -> dict[str, Any]:
    inst, sh_users = await get_accessible_instance(db, instance_id=instance_id, username=actor, is_admin=is_admin, require_manage=True)
    uname = target_username.strip()
    if not uname:
        raise ValueError("分享目标用户名不能为空")
    if uname == inst.owner_username:
        raise ValueError("实例负责人本人无需重复分享")
    if uname not in sh_users:
        db.add(NginxInstanceShare(instance_id=inst.id, username=uname, shared_by=actor))
        await db.commit()
        sh_users = sorted(set(sh_users + [uname]))
        await record_audit(db, actor=actor, action="nginx_share_add", resource_type="nginx_instance", resource_id=inst.id, detail={"target_username": uname})
    return instance_public(inst, shared_users=sh_users, viewer=actor, is_admin=is_admin)


async def remove_instance_share(
    db: AsyncSession, *, instance_id: str, target_username: str, actor: str, is_admin: bool
) -> dict[str, Any]:
    inst, _ = await get_accessible_instance(db, instance_id=instance_id, username=actor, is_admin=is_admin, require_manage=True)
    uname = target_username.strip()
    await db.execute(delete(NginxInstanceShare).where(NginxInstanceShare.instance_id == inst.id, NginxInstanceShare.username == uname))
    await db.commit()
    sh_users = await get_instance_share_usernames(db, inst.id)
    await record_audit(db, actor=actor, action="nginx_share_remove", resource_type="nginx_instance", resource_id=inst.id, detail={"target_username": uname})
    return instance_public(inst, shared_users=sh_users, viewer=actor, is_admin=is_admin)


async def delete_instance(
    db: AsyncSession, *, instance_id: str, actor: str, is_admin: bool
) -> dict[str, Any]:
    inst, _ = await get_accessible_instance(db, instance_id=instance_id, username=actor, is_admin=is_admin, require_manage=True)
    await db.delete(inst)
    await db.commit()
    await record_audit(db, actor=actor, action="nginx_delete_instance", resource_type="nginx_instance", resource_id=instance_id)
    return {"ok": True, "id": instance_id}


async def refresh_instance_probe(
    db: AsyncSession,
    *,
    instance_id: str,
    username: str,
    is_admin: bool,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    inst, sh_users = await get_accessible_instance(db, instance_id=instance_id, username=username, is_admin=is_admin)
    bastion = await get_bastion(db, inst.bastion_host_id, require_trusted=True)
    nodes = validate_target_ips(list(inst.nodes or []), max_targets=10, bastion_host=bastion.host)
    await _assert_nginx_scope(db, bastion_host_id=bastion.id, nodes=nodes)
    meta = await _execute_probe_for_nodes(
        bastion=bastion,
        nodes=nodes,
        conf_path=inst.conf_path,
        secret_box=secret_box,
        executor=executor,
        err_prefix="Nginx 探测刷新失败",
    )
    inst.probe_meta = meta
    inst.cached_topology = None
    await db.commit()
    await db.refresh(inst)
    await record_audit(
        db, actor=username, action="nginx_refresh_probe", resource_type="nginx_instance",
        resource_id=inst.id, detail={"nodes": nodes, "version": meta["version"], "syntax_ok": meta["syntax_ok"]},
    )
    return instance_public(inst, shared_users=sh_users, viewer=username, is_admin=is_admin)


async def _read_live_tree_for_instance(
    db: AsyncSession,
    inst: NginxInstance,
    *,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> tuple[ManagedHost, list[dict[str, Any]], dict[str, Any]]:
    bastion = await get_bastion(db, inst.bastion_host_id, require_trusted=True)
    nodes = validate_target_ips(list(inst.nodes or []), max_targets=10, bastion_host=bastion.host)
    await _assert_nginx_scope(db, bastion_host_id=bastion.id, nodes=nodes)
    meta = inst.probe_meta if isinstance(inst.probe_meta, dict) else {}
    saved_prefix = _validate_optional_prefix(str(meta.get("nginx_prefix") or ""))
    res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_read_tree",
        targets=[nodes[0]],
        params={
            "conf_path": _validate_conf_path(inst.conf_path),
            "nginx_bin": str(meta.get("nginx_bin") or ""),
            "nginx_prefix": saved_prefix,
        },
        timeout_seconds=30,
    )
    hosts_res = res.get("hosts") or []
    if not res.get("ok") or not hosts_res or not hosts_res[0].get("ok"):
        err = (hosts_res[0].get("error") if hosts_res else None) or res.get("error") or "读取线上配置失败"
        raise HostOpsExecutionError(f"实时读取 Nginx 配置失败: {err}", code="nginx_read_failed")
    files = list(hosts_res[0].get("files") or [])
    tree_meta = hosts_res[0].get("tree_meta") if isinstance(hosts_res[0].get("tree_meta"), dict) else {}
    runtime_prefix = _validate_optional_prefix(str(tree_meta.get("nginx_prefix") or saved_prefix))
    return bastion, files, {
        "file_count": int(tree_meta.get("file_count") or len(files)),
        "truncated": bool(tree_meta.get("truncated", False)),
        "warnings": list(tree_meta.get("warnings") or []),
        "prefix": str(tree_meta.get("prefix") or runtime_prefix),
        "nginx_prefix": runtime_prefix,
    }


async def invalidate_topology_cache(db: AsyncSession, instance_id: str) -> None:
    if not instance_id:
        return
    inst = await db.get(NginxInstance, instance_id)
    if inst is not None and inst.cached_topology is not None:
        inst.cached_topology = None


async def fetch_live_topology(
    db: AsyncSession,
    *,
    instance_id: str,
    username: str,
    is_admin: bool,
    secret_box: Any,
    executor: SshHostOpsExecutor,
    refresh: bool = False,
) -> dict[str, Any]:
    inst, sh_users = await get_accessible_instance(db, instance_id=instance_id, username=username, is_admin=is_admin)
    if not refresh and isinstance(inst.cached_topology, dict) and "domains" in inst.cached_topology:
        pub = instance_public(inst, shared_users=sh_users, viewer=username, is_admin=is_admin)
        return {
            "instance": pub,
            **inst.cached_topology,
            "cached": True,
        }
    if refresh:
        bastion = await get_bastion(db, inst.bastion_host_id, require_trusted=True)
        nodes = validate_target_ips(list(inst.nodes or []), max_targets=10, bastion_host=bastion.host)
        await _assert_nginx_scope(db, bastion_host_id=bastion.id, nodes=nodes)
        inst.probe_meta = await _execute_probe_for_nodes(
            bastion=bastion,
            nodes=nodes,
            conf_path=inst.conf_path,
            secret_box=secret_box,
            executor=executor,
            err_prefix="Nginx 状态探测失败",
        )
    _, files, tree_meta = await _read_live_tree_for_instance(db, inst, secret_box=secret_box, executor=executor)
    topo = build_nginx_topology(files, main_conf=inst.conf_path, prefix=tree_meta["prefix"])
    snapshot = {
        "domains": topo["domains"],
        "upstreams": topo["upstreams"],
        "references": topo["references"],
        "summary": topo["summary"],
        "file_count": tree_meta["file_count"],
        "truncated": bool(tree_meta.get("truncated", False)),
        "included_files": [str(f["path"]) for f in files],
        "warnings": tree_meta["warnings"],
        "fetched_at": _utcnow().isoformat(),
    }
    inst.cached_topology = snapshot
    await db.commit()
    await db.refresh(inst)
    pub = instance_public(inst, shared_users=sh_users, viewer=username, is_admin=is_admin)
    return {
        "instance": pub,
        **snapshot,
        "cached": False,
    }
async def draft_nginx_change(
    db: AsyncSession,
    *,
    instance_id: str,
    operations: list[NginxChangeOp],
    reason: str,
    username: str,
    is_admin: bool,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    inst, _ = await get_accessible_instance(db, instance_id=instance_id, username=username, is_admin=is_admin)
    bastion, files, tree_meta = await _read_live_tree_for_instance(db, inst, secret_box=secret_box, executor=executor)
    meta = inst.probe_meta if isinstance(inst.probe_meta, dict) else {}
    nginx_prefix = _validate_optional_prefix(str(tree_meta.get("nginx_prefix") or meta.get("nginx_prefix") or ""))
    patch_res = apply_nginx_operations(
        files=files,
        main_conf=inst.conf_path,
        include_patterns=list(meta.get("include_patterns") or []),
        operations=operations,
    )
    nodes = validate_target_ips(list(inst.nodes or []), max_targets=10, bastion_host=bastion.host)
    val_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_validate_stage",
        targets=[nodes[0]],
        params={
            "conf_path": inst.conf_path,
            "nginx_bin": str(meta.get("nginx_bin") or ""),
            "nginx_prefix": nginx_prefix,
            "file_writes": patch_res["file_writes"],
            "file_deletes": patch_res["file_deletes"],
        },
        timeout_seconds=35,
    )
    vhosts = val_res.get("hosts") or []
    v_ok = bool(val_res.get("ok") and vhosts and vhosts[0].get("ok"))
    v_out = (vhosts[0].get("output") if vhosts else "") or str(val_res.get("error") or "")
    if not v_ok:
        raise ValueError(f"影子目录 nginx -t 预检失败，已阻止生成变更提案:\n{v_out[:1200]}")

    resolved_prefix = _validate_optional_prefix(str((vhosts[0].get("nginx_prefix") if vhosts else "") or nginx_prefix))
    draft = {
        "instance_id": inst.id,
        "instance_name": inst.name,
        "owner_username": inst.owner_username,
        "nodes": nodes,
        "conf_path": inst.conf_path,
        "nginx_prefix": resolved_prefix,
        "reason": (reason or "").strip() or (patch_res["semantic_diff"][0]["after"] if patch_res["semantic_diff"] else "Nginx 配置变更"),
        "can_self_approve": is_admin or inst.owner_username == username,
        "stage_test_ok": True,
        "stage_test_output": v_out[:1000],
        **patch_res,
    }
    draft["draft_sig"] = _sign_nginx_draft(secret_box, instance_id=inst.id, username=username, draft=draft)
    return draft


async def draft_nginx_logrotate(
    db: AsyncSession,
    *,
    instance_id: str,
    rotate_days: int = 14,
    compress: bool = True,
    dateext: bool = True,
    reason: str = "",
    username: str,
    is_admin: bool,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    inst, _ = await get_accessible_instance(db, instance_id=instance_id, username=username, is_admin=is_admin)
    bastion, files, tree_meta = await _read_live_tree_for_instance(db, inst, secret_box=secret_box, executor=executor)
    extracted = extract_nginx_log_and_pid_paths(files, inst.conf_path, prefix=tree_meta.get("prefix", ""))
    log_paths = extracted["log_paths"]
    if not log_paths:
        raise ValueError("未从 nginx.conf 及 include 配置中解析到任何静态 access_log / error_log 路径")
    meta = inst.probe_meta if isinstance(inst.probe_meta, dict) else {}
    nginx_prefix = _validate_optional_prefix(str(tree_meta.get("nginx_prefix") or meta.get("nginx_prefix") or ""))
    nodes = validate_target_ips(list(inst.nodes or []), max_targets=10, bastion_host=bastion.host)
    lr_path = build_logrotate_path(inst.id)
    insp_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_logrotate_inspect",
        targets=[nodes[0]],
        params={
            "conf_path": inst.conf_path,
            "nginx_bin": str(meta.get("nginx_bin") or ""),
            "nginx_prefix": nginx_prefix,
            "log_paths": log_paths,
            "logrotate_path": lr_path,
        },
        timeout_seconds=30,
    )
    ihosts = insp_res.get("hosts") or []
    if not insp_res.get("ok") or not ihosts or not ihosts[0].get("ok"):
        err = (ihosts[0].get("error") if ihosts else None) or insp_res.get("error") or "探测日志属主失败"
        raise HostOpsExecutionError(f"探测 Nginx 日志属主与 logrotate 状态失败：{err}", code="nginx_logrotate_inspect_failed")
    h0 = ihosts[0]
    if not h0.get("logrotate_bin"):
        raise ValueError("目标主机未安装 logrotate，无法配置日志每日切割")
    actual_lr_path = str(h0.get("logrotate_path") or lr_path)
    resolved_prefix = _validate_optional_prefix(str(h0.get("nginx_prefix") or nginx_prefix))
    new_content = render_logrotate_config(
        log_owners=list(h0.get("log_owners") or []),
        rotate_days=rotate_days,
        compress=compress,
        dateext=dateext,
        pid_path=extracted["pid_path"],
        nginx_bin=str(h0.get("nginx_bin") or meta.get("nginx_bin") or ""),
        conf_path=inst.conf_path,
        nginx_prefix=resolved_prefix,
        exec_user=str(h0.get("exec_user") or "root"),
        exec_group=str(h0.get("exec_group") or "root"),
        instance_name=inst.name,
    )
    val_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_logrotate_validate",
        targets=[nodes[0]],
        params={"content": new_content, "logrotate_path": actual_lr_path},
        timeout_seconds=30,
    )
    vhosts = val_res.get("hosts") or []
    v_out = (vhosts[0].get("output") if vhosts else "") or str(val_res.get("error") or "")
    if not val_res.get("ok") or not vhosts or not vhosts[0].get("ok"):
        raise ValueError(f"logrotate -d 预检失败，变更已拦截：\n{v_out[:1200]}")

    old_content = str(h0.get("existing_content") or "") if h0.get("existed") else None
    exp_sha = h0.get("existing_sha256")
    diff_lines = list(difflib.unified_diff(
        (old_content or "").splitlines(), new_content.splitlines(),
        fromfile=f"a{actual_lr_path}" if old_content is not None else "/dev/null",
        tofile=f"b{actual_lr_path}", lineterm="",
    ))
    warnings = [f"跳过含动态变量的日志路径（无法直接写入 logrotate）：{p}" for p in extracted["skipped_dynamic"]]
    file_writes = [{"path": actual_lr_path, "content": new_content}]
    expected_hashes = {actual_lr_path: exp_sha}
    digest = hashlib.sha256(json.dumps({"writes": file_writes, "expected": expected_hashes}, sort_keys=True).encode()).hexdigest()[:32]
    summary_text = f"配置每日日志切割（保留 {max(1, min(365, int(rotate_days)))} 天，覆盖 {len(log_paths)} 条日志，保持原属主）"
    draft = {
        "action": "logrotate",
        "logrotate_path": actual_lr_path,
        "instance_id": inst.id,
        "instance_name": inst.name,
        "owner_username": inst.owner_username,
        "nodes": nodes,
        "conf_path": inst.conf_path,
        "reason": (reason or "").strip() or summary_text,
        "can_self_approve": is_admin or inst.owner_username == username,
        "stage_test_ok": True,
        "stage_test_output": v_out[:1000],
        "file_writes": file_writes,
        "file_deletes": [],
        "expected_hashes": expected_hashes,
        "preview_digest": digest,
        "unified_diff": "\n".join(diff_lines),
        "semantic_diff": [{"op": "configure_logrotate", "path": actual_lr_path, "after": summary_text}],
        "blast_radius": {"affected_routes": log_paths, "warnings": warnings, "risk_level": "L1"},
        "log_owners": h0.get("log_owners") or [],
    }
    draft["draft_sig"] = _sign_nginx_draft(secret_box, instance_id=inst.id, username=username, draft=draft)
    return draft


async def propose_nginx_approval(
    db: AsyncSession,
    *,
    instance_id: str,
    draft: dict[str, Any],
    reason: str,
    username: str,
    is_admin: bool,
    secret_box: Any,
) -> dict[str, Any]:
    inst, sh_users = await get_accessible_instance(db, instance_id=instance_id, username=username, is_admin=is_admin)
    meta = inst.probe_meta if isinstance(inst.probe_meta, dict) else {}
    action_name = "logrotate" if draft.get("action") == "logrotate" else "update"
    draft_sig = str(draft.get("draft_sig") or "")
    if not secret_box.verify(_draft_sig_payload(instance_id=inst.id, username=username, draft=draft), draft_sig):
        raise ValueError("Nginx 变更草案签名无效或已被篡改，请重新执行预检后再提交审批")
    file_writes = list(draft.get("file_writes") or [])
    file_deletes = list(draft.get("file_deletes") or [])
    expected_hashes = dict(draft.get("expected_hashes") or {})
    logrotate_path = str(draft.get("logrotate_path") or "")
    _validate_nginx_draft_payload(
        action=action_name,
        conf_path=inst.conf_path,
        include_patterns=list(meta.get("include_patterns") or []),
        logrotate_path=logrotate_path,
        file_writes=file_writes,
        file_deletes=file_deletes,
        expected_hashes=expected_hashes,
    )
    sem = draft.get("semantic_diff") or []
    title_hint = sem[0].get("after") if sem and isinstance(sem[0], dict) else "Nginx 配置变更"
    title = f"{inst.name} · {title_hint}"[:250]
    apr = Approval(
        domain="nginx",
        action=action_name,
        title=title,
        target_ref=f"{inst.id} ({','.join(inst.nodes or [])})",
        reason=(reason or "").strip() or title_hint,
        status="pending",
        requester=username,
        preview_digest=str(draft.get("preview_digest") or ""),
        payload={
            "instance_id": inst.id,
            "instance_name": inst.name,
            "owner_username": inst.owner_username,
            "shared_users": sh_users,
            "bastion_host_id": inst.bastion_host_id,
            "nodes": list(inst.nodes or []),
            "conf_path": inst.conf_path,
            "include_patterns": list(meta.get("include_patterns") or []),
            "nginx_bin": str(meta.get("nginx_bin") or ""),
            "nginx_prefix": _validate_optional_prefix(str(draft.get("nginx_prefix") or meta.get("nginx_prefix") or "")),
            "reload_mode": str(meta.get("reload_mode") or "signal"),
            "logrotate_path": logrotate_path,
            "file_writes": file_writes,
            "file_deletes": file_deletes,
            "expected_hashes": expected_hashes,
        },
        diff_summary={
            "unified_diff": str(draft.get("unified_diff") or ""),
            "semantic_diff": sem,
            "blast_radius": draft.get("blast_radius") or {},
            "stage_test_ok": bool(draft.get("stage_test_ok", True)),
        },
    )
    db.add(apr)
    await db.commit()
    await db.refresh(apr)
    await record_audit(db, actor=username, action="nginx_propose_approval", resource_type="approval", resource_id=apr.id, detail={"instance_id": inst.id, "title": title})
    return {
        "approval_id": apr.id,
        "status": apr.status,
        "version": apr.version,
        "title": apr.title,
        "can_self_approve": is_admin or inst.owner_username == username,
    }


async def execute_nginx_approval(
    db: AsyncSession,
    approval: Approval,
    *,
    approver: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    p = approval.payload if isinstance(approval.payload, dict) else {}
    bastion = await get_bastion(db, str(p.get("bastion_host_id") or ""), require_trusted=True)
    nodes = validate_target_ips(list(p.get("nodes") or []), max_targets=10, bastion_host=bastion.host)
    await _assert_nginx_scope(db, bastion_host_id=bastion.id, nodes=nodes)
    op_id = f"ngxop_{secrets.token_hex(6)}"
    conf_path = _validate_conf_path(str(p.get("conf_path") or ""))
    _validate_nginx_draft_payload(
        action=approval.action,
        conf_path=conf_path,
        include_patterns=list(p.get("include_patterns") or []),
        logrotate_path=str(p.get("logrotate_path") or ""),
        file_writes=list(p.get("file_writes") or []),
        file_deletes=list(p.get("file_deletes") or []),
        expected_hashes=dict(p.get("expected_hashes") or {}),
    )
    if approval.action == "logrotate":
        writes = list(p.get("file_writes") or [])
        lr_path = str(p.get("logrotate_path") or (writes[0].get("path") if writes else ""))
        content = str(writes[0].get("content") if writes else "")
        exp_hashes = dict(p.get("expected_hashes") or {})
        exec_res = await executor.execute_nginx_action(
            host_cfg=bastion_to_cfg(bastion, secret_box),
            action_id="nginx_logrotate_apply",
            targets=nodes,
            params={
                "logrotate_path": lr_path,
                "content": content,
                "op_id": op_id,
                "expected_sha256": exp_hashes.get(lr_path),
            },
            timeout_seconds=60,
        )
        if not exec_res.get("ok"):
            failed = [h for h in (exec_res.get("hosts") or []) if not h.get("ok")]
            msg = "; ".join(f"{h.get('host')}: {h.get('error') or '失败'}" for h in failed) or str(exec_res.get("error") or "执行失败")
            raise _NginxExecutionError(
                f"Nginx logrotate 配置落盘失败：{msg}",
                detail_payload={"operation_id": op_id, "backup_id": op_id, "nodes": nodes, "execution": exec_res},
            )
        return {"operation_id": op_id, "backup_id": op_id, "approver": approver, "nodes": nodes, "execution": exec_res}
    exec_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_apply",
        targets=nodes,
        params={
            "conf_path": conf_path,
            "nginx_bin": str(p.get("nginx_bin") or ""),
            "nginx_prefix": _validate_optional_prefix(str(p.get("nginx_prefix") or "")),
            "reload_mode": str(p.get("reload_mode") or "signal"),
            "op_id": op_id,
            "expected_hashes": dict(p.get("expected_hashes") or {}),
            "file_writes": list(p.get("file_writes") or []),
            "file_deletes": list(p.get("file_deletes") or []),
        },
        timeout_seconds=60,
    )
    if not exec_res.get("ok"):
        failed = [h for h in (exec_res.get("hosts") or []) if not h.get("ok")]
        msg = "; ".join(f"{h.get('host')}: {h.get('error') or '失败'}" for h in failed) or str(exec_res.get("error") or "执行失败")
        raise _NginxExecutionError(
            f"Nginx 金丝雀滚动落盘中止：{msg}",
            detail_payload={"operation_id": op_id, "backup_id": op_id, "nodes": nodes, "execution": exec_res},
        )
    await invalidate_topology_cache(db, str(p.get("instance_id") or ""))
    return {"operation_id": op_id, "backup_id": op_id, "approver": approver, "nodes": nodes, "execution": exec_res}


async def rollback_nginx_approval(
    db: AsyncSession,
    approval: Approval,
    *,
    actor: str,
    secret_box: Any,
    executor: SshHostOpsExecutor,
) -> dict[str, Any]:
    p = approval.payload if isinstance(approval.payload, dict) else {}
    res = approval.result if isinstance(approval.result, dict) else {}
    backup_id = str(res.get("backup_id") or res.get("operation_id") or "")
    if not backup_id:
        raise ValueError("该审批单缺少备份快照 ID，无法回滚")
    # Older backup manifests lack post-change hashes. Recover them from the approved payload.
    expected_post = {
        item["path"]: hashlib.sha256(item["content"].encode("utf-8")).hexdigest()
        for item in p.get("file_writes") or []
    }
    expected_post.update(dict.fromkeys(p.get("file_deletes") or []))
    bastion = await get_bastion(db, str(p.get("bastion_host_id") or ""), require_trusted=True)
    nodes = validate_target_ips(list(p.get("nodes") or []), max_targets=10, bastion_host=bastion.host)
    await _assert_nginx_scope(db, bastion_host_id=bastion.id, nodes=nodes)
    logrotate = approval.action == "logrotate"
    params = {"backup_id": backup_id, "expected_post_hashes": expected_post}
    if not logrotate:
        params.update({
            "conf_path": _validate_conf_path(str(p.get("conf_path") or "")),
            "nginx_bin": str(p.get("nginx_bin") or ""),
            "nginx_prefix": _validate_optional_prefix(str(p.get("nginx_prefix") or "")),
            "reload_mode": str(p.get("reload_mode") or "signal"),
        })
    rb_res = await executor.execute_nginx_action(
        host_cfg=bastion_to_cfg(bastion, secret_box),
        action_id="nginx_logrotate_rollback" if logrotate else "nginx_rollback",
        targets=nodes,
        params=params,
        timeout_seconds=60,
    )
    if not rb_res.get("ok"):
        hosts = rb_res.get("hosts") or []
        preflight = bool(rb_res.get("preflight_failed"))
        completed = [h["host"] for h in hosts if h.get("ok") and not preflight]
        failed = [h for h in hosts if not h.get("ok")]
        errors = "；".join(f"{h.get('host')}: {h.get('error') or '回滚失败'}" for h in failed)
        label = "Nginx logrotate" if logrotate else "Nginx"
        if preflight:
            message = f"{label} 回滚预检失败，本次未修改任何节点"
        elif completed:
            message = f"{label} 仅部分回滚成功（{', '.join(completed)}），请核对失败节点后重试"
        else:
            message = f"{label} 回滚失败"
        raise _NginxExecutionError(
            f"{message}。{errors or rb_res.get('error') or '请检查节点状态'}",
            detail_payload={"rollback_attempt": {
                "message": message, "completed_hosts": completed,
                "failed_hosts": [h.get("host") for h in failed], "preflight_failed": preflight,
            }},
        )
    if not logrotate:
        await invalidate_topology_cache(db, str(p.get("instance_id") or ""))
    return {"backup_id": backup_id, "actor": actor, "nodes": nodes, "execution": rb_res}
