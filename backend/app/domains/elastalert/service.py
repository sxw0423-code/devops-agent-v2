"""Shared ElastAlert domain service used by both Rule Engineer Agent tools and REST APIs."""
from __future__ import annotations

import hashlib
from datetime import datetime, timezone
from typing import Any

from urllib.parse import urlparse

import httpx
import yaml
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import Approval, Datasource, ElastAlertChannelTemplate, ElastAlertRule, ElastAlertTarget
from app.domains.elastalert.gateway_client import GatewayV2Client
from app.domains.elastalert.rules_engine import (
    _PROTECTED_ROOT,
    PatchOp,
    apply_restricted_patch,
    build_unified_diff,
    compute_preview_digest,
    materialize_cluster_credentials,
    render_new_rule_yaml,
)
from app.infra.audit import record_audit


def make_rule_id(target_id: str, normalized_path: str) -> str:
    digest = hashlib.sha256(f"{target_id}:{normalized_path}".encode("utf-8")).hexdigest()[:16]
    return f"ear_{digest}"


def build_gateway_client(
    target: ElastAlertTarget,
    secret_box: Any,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> GatewayV2Client:
    token = secret_box.decrypt(target.encrypted_token)
    verify_tls = True if target.verify_tls is None else bool(target.verify_tls)
    return GatewayV2Client(target.gateway_url, token, verify_tls=verify_tls, transport=transport)


async def sync_target_inventory(
    db: AsyncSession,
    target: ElastAlertTarget,
    secret_box: Any,
    *,
    full: bool = False,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    client = build_gateway_client(target, secret_box, transport=transport)
    cursor = "" if full else (target.last_cursor or "")
    data = await client.sync_inventory(cursor=cursor)
    active_paths = set(data.get("active_paths") or [])
    now = datetime.now(timezone.utc)

    # Remove rules deleted on target host
    existing_rows = (
        await db.execute(select(ElastAlertRule).where(ElastAlertRule.target_id == target.id))
    ).scalars().all()
    removed = 0
    for row in existing_rows:
        if row.normalized_path not in active_paths:
            await db.delete(row)
            removed += 1

    upserted = 0
    for item in data.get("changed_items") or []:
        norm_path = str(item["normalized_path"])
        rid = make_rule_id(target.id, norm_path)
        rec = await db.get(ElastAlertRule, rid)
        if rec is None:
            rec = ElastAlertRule(
                id=rid, target_id=target.id, normalized_path=norm_path,
                sha256=item.get("sha256", ""), team=item.get("team", ""), system=item.get("system", ""),
                module=item.get("module", ""), rule_name=item.get("rule_name", ""), rule_type=item.get("rule_type", ""),
                index_pattern=item.get("index_pattern", ""), is_enabled=bool(item.get("is_enabled", True)),
                cluster_id=target.default_cluster_id, redacted_yaml=item.get("redacted_yaml", ""),
                parsed_meta=item.get("parsed_meta") or {}, synced_at=now,
            )
            db.add(rec)
        else:
            rec.sha256 = item.get("sha256", "")
            rec.team = item.get("team", "")
            rec.system = item.get("system", "")
            rec.module = item.get("module", "")
            rec.rule_name = item.get("rule_name", "")
            rec.rule_type = item.get("rule_type", "")
            rec.index_pattern = item.get("index_pattern", "")
            rec.is_enabled = bool(item.get("is_enabled", True))
            rec.redacted_yaml = item.get("redacted_yaml", "")
            rec.parsed_meta = item.get("parsed_meta") or {}
            rec.synced_at = now
        upserted += 1

    target.status = "online"
    target.last_cursor = str(data.get("cursor") or "")
    target.last_synced_at = now
    await db.commit()
    return {"total_files": int(data.get("total_files", 0)), "upserted": upserted, "removed": removed, "cursor": target.last_cursor}


async def _resolve_target_alertmanager_baseline(db: AsyncSession, target_id: str) -> dict[str, Any]:
    """Auto-inherit unified Alertmanager protocol parameters from existing rules synced on this target."""
    rows = (
        await db.execute(select(ElastAlertRule).where(ElastAlertRule.target_id == target_id).limit(20))
    ).scalars().all()
    for r in rows:
        doc = yaml.safe_load(r.redacted_yaml) if r.redacted_yaml else None
        if isinstance(doc, dict) and doc.get("alertmanager_hosts"):
            am_labels = doc.get("alertmanager_labels") if isinstance(doc.get("alertmanager_labels"), dict) else {}
            return {
                "alert": doc.get("alert") or ["alertmanager"],
                "alertmanager_hosts": doc.get("alertmanager_hosts"),
                "alertmanager_api_version": doc.get("alertmanager_api_version") or "v2",
                "alertmanager_annotations": doc.get("alertmanager_annotations") or {"severity": "notice"},
                "alertmanager_labels": {"source": am_labels.get("source") or "ELK日志监控"},
                "alert_text_type": doc.get("alert_text_type") or "alert_text_only",
            }
    return {}


async def resolve_create_es_routing(
    db: AsyncSession,
    *,
    target: ElastAlertTarget,
    cluster_id: str | None = None,
    clone_es_from_path: str | None = None,
) -> dict[str, Any]:
    """Explain exact dual-plane ES routing (OA search vs Production YAML write) without exposing secrets."""
    resolved_cid = (cluster_id or "").strip() or target.default_cluster_id or ""
    ds = await db.get(Datasource, resolved_cid) if resolved_cid else None
    if ds is not None and ds.kind != "elasticsearch":
        ds = None
    oa_ep = ds.endpoint if ds else ""
    cname = ds.name if ds else ""
    if (clone_es_from_path or "").strip():
        src = str(clone_es_from_path).strip()
        return {
            "mode": "clone_source_local",
            "label": f"沿用源规则生产 ES 连接头（Gateway 同机本地复制 {src}）",
            "cluster_id": ds.id if ds else resolved_cid,
            "cluster_name": cname,
            "oa_endpoint": oa_ep,
            "source_path": src,
        }
    prod_ep = str((ds.options or {}).get("prod_es_endpoint") or "").strip() if ds else ""
    if ds is not None and prod_ep:
        parsed = urlparse(prod_ep if "://" in prod_ep else f"http://{prod_ep}")
        host = parsed.hostname or prod_ep.split(":")[0]
        port = parsed.port or (443 if parsed.scheme == "https" else 9200)
        return {
            "mode": "explicit_prod_host",
            "label": f"审批落盘将注入生产 es_host ({host}:{port})，与 OA 地址隔离",
            "cluster_id": ds.id,
            "cluster_name": cname,
            "oa_endpoint": oa_ep,
            "prod_host": host,
            "prod_port": port,
        }
    return {
        "mode": "inherit_global_config",
        "label": "不写 es_host，继承生产 ElastAlert 全局 config.yaml",
        "cluster_id": ds.id if ds else "",
        "cluster_name": cname,
        "oa_endpoint": oa_ep,
    }


async def preview_new_rule_change(
    db: AsyncSession,
    *,
    target_id: str,
    relative_path: str,
    rule_spec: dict[str, Any],
    channel_id: str | None,
    cluster_id: str | None = None,
    clone_es_from_path: str | None = None,
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    target = await db.get(ElastAlertTarget, target_id)
    if target is None or not target.enabled:
        raise ValueError(f"ElastAlert 目标 `{target_id}` 不存在或未启用")
    ch_cfg: dict[str, Any] | None = None
    if channel_id:
        ch = await db.get(ElastAlertChannelTemplate, channel_id)
        if ch is None or not ch.enabled:
            raise ValueError(f"告警渠道模板 `{channel_id}` 不存在或未启用")
        ch_cfg = ch.config
    es_routing = await resolve_create_es_routing(db, target=target, cluster_id=cluster_id, clone_es_from_path=clone_es_from_path)
    baseline = await _resolve_target_alertmanager_baseline(db, target_id)
    rendered = render_new_rule_yaml(rule_spec, ch_cfg, baseline_alertmanager=baseline)
    if rendered.get("semantic_diff"):
        rendered["semantic_diff"][0]["after"]["es_routing"] = es_routing["label"]
    validation = await build_gateway_client(target, secret_box, transport=transport).validate(rendered["redacted_yaml"])
    return {
        "action": "create",
        "target_id": target_id,
        "relative_path": relative_path.strip().lstrip("/"),
        "cluster_id": es_routing.get("cluster_id") or "",
        "es_routing": es_routing,
        "validation": validation,
        **rendered,
    }


async def preview_patch_rule_change(
    db: AsyncSession,
    *,
    rule_id: str,
    operations: list[PatchOp],
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    rule = await db.get(ElastAlertRule, rule_id)
    if rule is None:
        raise ValueError(f"规则 `{rule_id}` 不存在")
    target = await db.get(ElastAlertTarget, rule.target_id)
    if target is None or not target.enabled:
        raise ValueError("所属 ElastAlert 目标不可用")
    patched = apply_restricted_patch(rule.redacted_yaml, operations, path_label=rule.normalized_path)
    validation = await build_gateway_client(target, secret_box, transport=transport).validate(patched["patched_yaml"])
    return {
        "action": "update",
        "rule_id": rule.id,
        "target_id": rule.target_id,
        "relative_path": rule.normalized_path,
        "expected_sha256": rule.sha256,
        "validation": validation,
        "redacted_yaml": patched["patched_yaml"],
        "unified_diff": patched["unified_diff"],
        "semantic_diff": patched["semantic_diff"],
        "preview_digest": patched["preview_digest"],
    }


async def create_rule_approval_proposal(
    db: AsyncSession,
    *,
    action: str,
    target_id: str,
    relative_path: str,
    redacted_yaml: str | None,
    preview_digest: str,
    expected_sha256: str | None,
    cluster_id: str,
    clone_es_from_path: str | None = None,
    reason: str,
    requester: str,
    unified_diff: str = "",
    semantic_diff: list[dict[str, Any]] | None = None,
    simulation: dict[str, Any] | None = None,
) -> Approval:
    target = await db.get(ElastAlertTarget, target_id)
    if target is None or not target.enabled:
        raise ValueError(f"目标 `{target_id}` 不存在或未启用")
    norm_path = relative_path.strip().lstrip("/")
    if action in {"update", "delete"} and not (expected_sha256 or "").strip():
        raise ValueError("修改或删除规则必须提供 expected_sha256（CAS 基线哈希）")
    computed_diff = unified_diff
    if action in {"create", "update"}:
        if not redacted_yaml or compute_preview_digest(redacted_yaml) != preview_digest:
            raise ValueError("preview_digest 与脱敏 YAML 不一致，请先重新预览再提交审批")
        try:
            new_doc = yaml.safe_load(redacted_yaml)
        except yaml.YAMLError as exc:
            raise ValueError(f"YAML 格式无效: {exc}") from exc
        if not isinstance(new_doc, dict):
            raise ValueError("规则 YAML 根节点必须是映射对象")
        new_alert = new_doc.get("alert")
        new_alerts = [str(a).strip().lower() for a in (new_alert if isinstance(new_alert, list) else ([new_alert] if new_alert else []))]
        if action == "create":
            for pk in _PROTECTED_ROOT:
                if pk in new_doc:
                    raise PermissionError(f"安全红线：新建规则禁止包含受保护字段 `{pk}`")
            if "command" in new_alerts:
                raise PermissionError("安全红线：禁止使用 command 告警执行器")
            computed_diff = build_unified_diff("", redacted_yaml, norm_path)
        else:
            existing = (
                await db.execute(
                    select(ElastAlertRule).where(
                        ElastAlertRule.target_id == target_id,
                        ElastAlertRule.normalized_path == norm_path,
                    )
                )
            ).scalar_one_or_none()
            if existing is None:
                raise ValueError("目标规则尚未同步至台账，请先同步后再提交修改审批")
            if existing.sha256 and expected_sha256 != existing.sha256:
                raise ValueError("规则 SHA256 已过期（CAS 冲突），请先同步台账后重试")
            old_doc = yaml.safe_load(existing.redacted_yaml) or {}
            if isinstance(old_doc, dict):
                for pk in _PROTECTED_ROOT:
                    if old_doc.get(pk) != new_doc.get(pk):
                        raise PermissionError(f"安全红线：禁止篡改受保护字段 `{pk}`")
                old_alert = old_doc.get("alert")
                old_alerts = [str(a).strip().lower() for a in (old_alert if isinstance(old_alert, list) else ([old_alert] if old_alert else []))]
                if "command" in new_alerts and "command" not in old_alerts:
                    raise PermissionError("安全红线：禁止添加 command 告警执行器")
            computed_diff = build_unified_diff(existing.redacted_yaml, redacted_yaml, norm_path)
    resolved_cluster = cluster_id or target.default_cluster_id
    title = f"[ElastAlert {action}] {relative_path}"
    approval = Approval(
        domain="elastalert",
        action=action,
        title=title,
        target_ref=f"{target_id}:{relative_path}",
        reason=reason.strip() or "运维规则调整",
        status="pending",
        requester=requester,
        version=1,
        preview_digest=preview_digest,
        payload={
            "target_id": target_id,
            "relative_path": relative_path,
            "expected_sha256": expected_sha256,
            "cluster_id": resolved_cluster,
            "clone_es_from_path": (clone_es_from_path or "").strip() or None,
            "redacted_yaml": redacted_yaml,
        },
        diff_summary={
            "unified_diff": computed_diff,
            "semantic_diff": semantic_diff or [],
            "simulation": simulation,
        },
    )
    db.add(approval)
    await db.commit()
    await db.refresh(approval)
    await record_audit(db, actor=requester, action="propose_elastalert_rule", resource_type="approval", resource_id=approval.id, detail={"action": action, "path": relative_path})
    return approval


async def execute_elastalert_approval(
    db: AsyncSession,
    approval: Approval,
    *,
    approver: str,
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    p = approval.payload or {}
    target = await db.get(ElastAlertTarget, str(p.get("target_id", "")))
    if target is None or not target.enabled:
        raise ValueError("ElastAlert 目标不存在或已停用")
    final_yaml: str | None = None
    clone_es_from_path = p.get("clone_es_from_path") if approval.action == "create" else None
    if approval.action == "update":
        # HARD RULE: Never inject OA Datasource endpoint into existing production rules;
        # keep original production es_host untouched and let Gateway restore es_password locally.
        final_yaml = str(p.get("redacted_yaml") or "")
    elif approval.action == "create":
        redacted = str(p.get("redacted_yaml") or "")
        cluster_id = str(p.get("cluster_id") or target.default_cluster_id or "")
        if not clone_es_from_path and cluster_id:
            ds = await db.get(Datasource, cluster_id)
            prod_ep = str((ds.options or {}).get("prod_es_endpoint") or "").strip() if (ds and ds.kind == "elasticsearch") else ""
            if ds is not None and prod_ep:
                prod_user = str((ds.options or {}).get("prod_es_username") or ds.username or "")
                final_yaml = materialize_cluster_credentials(
                    redacted,
                    endpoint=prod_ep,
                    username=prod_user,
                    secret=secret_box.decrypt(ds.encrypted_secret),
                    verify_tls=bool((ds.options or {}).get("verify_tls", True)),
                )
        if final_yaml is None:
            final_yaml = redacted

    gw = build_gateway_client(target, secret_box, transport=transport)
    return await gw.apply(
        action=approval.action,
        relative_path=str(p["relative_path"]),
        expected_sha256=p.get("expected_sha256"),
        content=final_yaml,
        requester=approval.requester,
        approver=approver,
        approval_id=approval.id,
        clone_es_from_path=clone_es_from_path,
    )


async def sync_approval_inventory(
    db: AsyncSession,
    approval: Approval,
    *,
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> None:
    p = approval.payload or {}
    target = await db.get(ElastAlertTarget, str(p.get("target_id", "")))
    if target is None:
        raise ValueError("目标不存在")
    rolled_back = approval.status == "rolled_back"
    await sync_target_inventory(db, target, secret_box, full=rolled_back, transport=transport)
    if not rolled_back and approval.action == "create":
        chosen_cid = str(p.get("cluster_id") or "").strip()
        if chosen_cid:
            norm_path = str(p["relative_path"]).strip().lstrip("/")
            rec = await db.get(ElastAlertRule, make_rule_id(target.id, norm_path))
            if rec is not None and rec.cluster_id != chosen_cid:
                rec.cluster_id = chosen_cid
                await db.commit()


async def rollback_elastalert_approval(
    db: AsyncSession,
    approval: Approval,
    *,
    actor: str,
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    p = approval.payload or {}
    res = approval.result or {}
    op_id = str(res.get("operation_id") or "")
    if not op_id:
        raise ValueError("该审批单缺少 Gateway operation_id，无法自动回滚")
    target = await db.get(ElastAlertTarget, str(p.get("target_id", "")))
    if target is None:
        raise ValueError("目标不存在")
    gw = build_gateway_client(target, secret_box, transport=transport)
    return await gw.rollback(parent_operation_id=op_id, actor=actor)
