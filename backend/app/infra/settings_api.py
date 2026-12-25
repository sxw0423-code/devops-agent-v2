"""Unified Settings Control Plane API (Health, Dual-Model LLM, Agents, Datasources, Hosts, Audit)."""
from __future__ import annotations

import asyncio
import inspect
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.approvals.api import can_view_approval
from app.auth.service import Principal, _ldap_bind_sync, get_current_user, get_db, require_admin, require_perm
from app.db.models import Approval, AuditLog, Datasource, EsOpsPlaybook, ManagedHost, SystemSetting
from app.infra.audit import record_audit, validate_outbound_url
from app.infra.settings_store import load_agents_config, load_llm_profiles, public_llm_profiles

router = APIRouter(prefix="/api/v2/settings", tags=["settings"])


@router.get("/health")
async def settings_health(request: Request, principal: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    db_h = await request.app.state.db.health()
    rd_h = await request.app.state.redis_bus.health()
    ds_count = (await db.execute(select(func.count(Datasource.id)).where(Datasource.enabled.is_(True)))).scalar_one()
    host_count = (await db.execute(select(func.count(ManagedHost.id)).where(ManagedHost.enabled.is_(True)))).scalar_one()
    pb_count = (await db.execute(select(func.count(EsOpsPlaybook.id)).where(EsOpsPlaybook.enabled.is_(True)))).scalar_one()
    pending_rows = (
        await db.execute(
            select(Approval)
            .where(Approval.status == "pending")
            .options(load_only(Approval.id, Approval.domain, Approval.requester, Approval.payload))
        )
    ).scalars().all()
    pending_approvals = sum(1 for r in pending_rows if can_view_approval(principal, r))
    profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    return {
        "database": db_h,
        "redis": rd_h,
        "llm": public_llm_profiles(profiles),
        "counts": {
            "datasources": ds_count,
            "hosts": host_count,
            "playbooks": pb_count,
            "pending_approvals": pending_approvals,
        },
    }


class LlmProfileInput(BaseModel):
    base_url: str = Field(min_length=4, max_length=512)
    model: str = Field(min_length=1, max_length=128)
    api_key: str | None = None
    clear_api_key: bool = False
    temperature: float = Field(default=0.1, ge=0.0, le=2.0)
    timeout_seconds: int = Field(default=60, ge=5, le=300)


class LlmSettingsUpdate(BaseModel):
    fast: LlmProfileInput
    reasoning: LlmProfileInput


@router.get("/llm")
async def get_llm_settings(request: Request, _: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    return public_llm_profiles(profiles)


@router.put("/llm")
async def update_llm_settings(
    body: LlmSettingsUpdate,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    box = request.app.state.secret_box
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "llm"))).scalar_one_or_none()
    prev = row.value if row and isinstance(row.value, dict) else {}
    new_val: dict[str, Any] = {}
    for slot, cfg in (("fast", body.fast), ("reasoning", body.reasoning)):
        try:
            url = validate_outbound_url(cfg.base_url).rstrip("/")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"{slot}: {exc}") from exc
        prev_enc = (prev.get(slot) or {}).get("encrypted_api_key", "")
        if cfg.clear_api_key:
            enc = ""
        elif cfg.api_key:
            enc = box.encrypt(cfg.api_key.strip())
        else:
            enc = prev_enc
        new_val[slot] = {
            "base_url": url, "model": cfg.model.strip(), "encrypted_api_key": enc,
            "temperature": cfg.temperature, "timeout_seconds": cfg.timeout_seconds,
        }
    if row is None:
        db.add(SystemSetting(key="llm", value=new_val, updated_by=principal.username))
    else:
        row.value = new_val
        row.updated_by = principal.username
    await db.commit()
    await record_audit(db, actor=principal.username, action="update_llm", resource_type="setting", resource_id="llm")
    return public_llm_profiles(await load_llm_profiles(db, request.app.state.settings, box))


@router.post("/llm/test")
async def test_llm_profile(
    body: dict[str, Any],
    request: Request,
    _: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    slot = str(body.get("profile") or "fast")
    if slot not in {"fast", "reasoning"}:
        raise HTTPException(status_code=422, detail="profile 须为 fast 或 reasoning")
    profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    cfg = profiles[slot]
    headers = {"Content-Type": "application/json"}
    if cfg["api_key"]:
        headers["Authorization"] = f"Bearer {cfg['api_key']}"
    payload = {
        "model": cfg["model"],
        "messages": [{"role": "user", "content": "Call ping tool with value ok."}],
        "tools": [{
            "type": "function",
            "function": {
                "name": "ping",
                "description": "Connectivity test tool",
                "parameters": {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"]},
            },
        }],
        "max_tokens": 512,
    }
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.post(f"{cfg['base_url']}/chat/completions", headers=headers, json=payload)
            resp.raise_for_status()
            data = resp.json()
        msg = (data.get("choices") or [{}])[0].get("message", {})
        fc_supported = bool(msg.get("tool_calls"))
        return {"ok": True, "model": cfg["model"], "function_calling": fc_supported}
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "model": cfg["model"], "detail": f"{type(exc).__name__}: {str(exc)[:180]}"}


@router.get("/agents")
async def get_agents_settings(request: Request, _: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    return await load_agents_config(db, request.app.state.settings)


class AgentDomainConfigBody(BaseModel):
    enabled: bool = True
    profile: Literal["fast", "reasoning"] | None = None
    label: str | None = None


class AgentsSettingsBody(BaseModel):
    cross_domain_readonly: bool = True
    max_total_tokens: int = Field(default=0, ge=0)
    max_parallel_dispatches: int = Field(default=3, ge=1)
    max_steps: int = Field(default=10, ge=1, le=30)
    tool_timeout_seconds: int = Field(default=45, ge=5, le=300)
    turn_timeout_seconds: int = Field(default=180, ge=15, le=900)
    context_char_budget: int = Field(default=160_000, ge=16_000, le=500_000)
    domains: dict[str, AgentDomainConfigBody] = Field(default_factory=dict)


class LdapSettingsBody(BaseModel):
    enabled: bool = False
    uri: str = Field(default="", max_length=512)
    base_dn: str = Field(default="", max_length=512)
    user_filter: str = Field(default="(uid={username})", max_length=256)
    bind_dn_template: str = Field(default="", max_length=512)
    start_tls: bool = False
    allow_insecure: bool = False
    admin_users: str = Field(default="", max_length=2000)


@router.put("/agents")
async def update_agents_settings(
    body: AgentsSettingsBody,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    payload = body.model_dump()
    payload["domains"] = {k: v.model_dump(exclude_none=True) for k, v in body.domains.items()}
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "agents"))).scalar_one_or_none()
    # Older settings forms omit these fields. Preserve stored values or inherit the environment.
    for key in ("max_total_tokens", "max_parallel_dispatches"):
        if key not in body.model_fields_set:
            payload.pop(key)
            if row and isinstance(row.value, dict) and key in row.value:
                payload[key] = row.value[key]
    if row is None:
        db.add(SystemSetting(key="agents", value=payload, updated_by=principal.username))
    else:
        row.value = payload
        row.updated_by = principal.username
    await db.commit()
    await record_audit(db, actor=principal.username, action="update_agents", resource_type="setting", resource_id="agents")
    return await load_agents_config(db, request.app.state.settings)


@router.get("/ldap")
async def get_ldap_settings(request: Request, _: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    from app.auth.service import load_ldap_config

    return await load_ldap_config(db, request.app.state.settings)


@router.put("/ldap")
async def update_ldap_settings(
    body: LdapSettingsBody, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    payload = body.model_dump()
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "ldap"))).scalar_one_or_none()
    if row is None:
        db.add(SystemSetting(key="ldap", value=payload, updated_by=principal.username))
    else:
        row.value = payload
        row.updated_by = principal.username
    await db.commit()
    await record_audit(db, actor=principal.username, action="update_ldap", resource_type="setting", resource_id="ldap")
    return payload


@router.post("/ldap/test")
async def test_ldap_bind(body: dict[str, Any], _: Principal = Depends(require_admin())):
    ok, _ = await asyncio.to_thread(
        _ldap_bind_sync, body, str(body.get("test_username") or ""), str(body.get("test_password") or ""), lookup_name=False,
    )
    return {"ok": ok}


class DatasourceUpsert(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,62}$")
    name: str = Field(min_length=1, max_length=128)
    kind: Literal["elasticsearch", "mysql"]
    endpoint: str = Field(min_length=3, max_length=512)
    username: str = ""
    secret: str | None = None
    clear_secret: bool = False
    options: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


def _ds_public(d: Datasource) -> dict[str, Any]:
    return {
        "id": d.id, "name": d.name, "kind": d.kind, "endpoint": d.endpoint,
        "username": d.username, "has_secret": bool(d.encrypted_secret),
        "options": d.options or {}, "enabled": d.enabled,
        "updated_at": d.updated_at.isoformat() if d.updated_at else None,
    }


@router.get("/datasources")
async def list_datasources(
    kind: str | None = None, _: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    stmt = select(Datasource).order_by(Datasource.kind, Datasource.name)
    if kind:
        stmt = stmt.where(Datasource.kind == kind)
    rows = (await db.execute(stmt)).scalars().all()
    return [_ds_public(d) for d in rows]


@router.put("/datasources/{ds_id}")
async def upsert_datasource(
    ds_id: str,
    body: DatasourceUpsert,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    if body.id != ds_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    if body.kind == "elasticsearch":
        try:
            validate_outbound_url(body.endpoint)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    box = request.app.state.secret_box
    rec = await db.get(Datasource, ds_id)
    if rec is None:
        rec = Datasource(
            id=ds_id, name=body.name.strip(), kind=body.kind, endpoint=body.endpoint.strip(),
            username=body.username.strip(),
            encrypted_secret=box.encrypt(body.secret) if body.secret else "",
            options=body.options, enabled=body.enabled,
        )
        db.add(rec)
    else:
        rec.name = body.name.strip()
        rec.kind = body.kind
        rec.endpoint = body.endpoint.strip()
        rec.username = body.username.strip()
        if body.clear_secret:
            rec.encrypted_secret = ""
        elif body.secret:
            rec.encrypted_secret = box.encrypt(body.secret)
        rec.options = body.options
        rec.enabled = body.enabled
    await db.commit()
    await db.refresh(rec)
    await record_audit(db, actor=principal.username, action="upsert_datasource", resource_type="datasource", resource_id=ds_id, detail={"kind": body.kind})
    return _ds_public(rec)


@router.delete("/datasources/{ds_id}")
async def delete_datasource(
    ds_id: str, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    rec = await db.get(Datasource, ds_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="数据源不存在")
    await db.delete(rec)
    await db.commit()
    await record_audit(db, actor=principal.username, action="delete_datasource", resource_type="datasource", resource_id=ds_id)
    return {"ok": True}


@router.get("/audit")
async def list_audit_logs(
    actor: str | None = None,
    resource_type: str | None = None,
    limit: int = Query(default=100, ge=1, le=500),
    _: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(AuditLog).order_by(AuditLog.id.desc()).limit(limit)
    if actor:
        stmt = stmt.where(AuditLog.actor == actor)
    if resource_type:
        stmt = stmt.where(AuditLog.resource_type == resource_type)
    rows = (await db.execute(stmt)).scalars().all()
    return [
        {
            "id": r.id, "actor": r.actor, "action": r.action,
            "resource_type": r.resource_type, "resource_id": r.resource_id,
            "status": r.status, "detail": r.detail,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in rows
    ]


class ManagedHostUpsert(BaseModel):
    id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{1,62}$")
    name: str = Field(min_length=1, max_length=128)
    host: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    ssh_user: str = Field(default="opsadmin", min_length=1, max_length=64)
    private_key: str | None = None
    clear_private_key: bool = False
    password: str | None = None
    clear_password: bool = False
    private_key_path: str = ""
    roles: list[str] = Field(default_factory=lambda: ["host_ops_bastion"])
    cidr_tags: list[str] = Field(default_factory=list)
    zone: str = ""
    options: dict[str, Any] = Field(default_factory=dict)
    enabled: bool = True


def _sanitize_host_options(raw: dict[str, Any], prev: dict[str, Any] | None = None) -> dict[str, Any]:
    import re

    merged = dict(prev or {})
    for key in ("local_root_key_path", "wrapper_path"):
        if key in raw:
            val = str(raw.get(key) or "").strip()
            if val and not re.fullmatch(r"^/[A-Za-z0-9._/@+-]{1,255}$", val):
                raise HTTPException(status_code=422, detail=f"非法路径配置 {key}")
            if ".." in val.split("/"):
                raise HTTPException(status_code=422, detail=f"路径配置 {key} 不允许包含 ..")
            if val:
                merged[key] = val
            else:
                merged.pop(key, None)
    return merged


def _host_public(h: ManagedHost) -> dict[str, Any]:
    return {
        "id": h.id, "name": h.name, "host": h.host, "port": h.port, "ssh_user": h.ssh_user,
        "has_private_key": bool(h.encrypted_private_key or h.private_key_path),
        "has_password": bool(h.encrypted_password),
        "private_key_path": h.private_key_path,
        "host_key_fingerprint": h.host_key_fingerprint, "host_key_trusted": h.host_key_trusted,
        "roles": h.roles or [], "cidr_tags": h.cidr_tags or [], "zone": h.zone,
        "options": h.options or {}, "enabled": h.enabled,
        "updated_at": h.updated_at.isoformat() if h.updated_at else None,
    }


@router.get("/hosts")
async def list_managed_hosts(
    role: str | None = None, _: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    rows = (await db.execute(select(ManagedHost).order_by(ManagedHost.zone, ManagedHost.name))).scalars().all()
    if role:
        rows = [h for h in rows if role in (h.roles or [])]
    return [_host_public(h) for h in rows]


@router.put("/hosts/{host_id}")
async def upsert_managed_host(
    host_id: str,
    body: ManagedHostUpsert,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    if body.id != host_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    box = request.app.state.secret_box
    rec = await db.get(ManagedHost, host_id)
    if rec is None:
        rec = ManagedHost(
            id=host_id, name=body.name.strip(), host=body.host.strip(), port=body.port,
            ssh_user=body.ssh_user.strip(),
            encrypted_private_key=box.encrypt(body.private_key) if body.private_key else "",
            encrypted_password=box.encrypt(body.password) if body.password else "",
            private_key_path=body.private_key_path.strip(),
            roles=body.roles, cidr_tags=body.cidr_tags, zone=body.zone.strip(),
            options=_sanitize_host_options(body.options, {}),
            enabled=body.enabled,
        )
        db.add(rec)
    else:
        host_changed = rec.host != body.host.strip() or rec.port != body.port
        rec.name = body.name.strip()
        rec.host = body.host.strip()
        rec.port = body.port
        rec.ssh_user = body.ssh_user.strip()
        if body.clear_private_key:
            rec.encrypted_private_key = ""
        elif body.private_key:
            rec.encrypted_private_key = box.encrypt(body.private_key)
        if body.clear_password:
            rec.encrypted_password = ""
        elif body.password:
            rec.encrypted_password = box.encrypt(body.password)
        rec.private_key_path = body.private_key_path.strip()
        rec.roles = body.roles
        rec.cidr_tags = body.cidr_tags
        rec.zone = body.zone.strip()
        rec.options = _sanitize_host_options(body.options, rec.options if isinstance(rec.options, dict) else {})
        rec.enabled = body.enabled
        if host_changed:
            rec.host_key_trusted = False
            rec.host_key_fingerprint = ""
    await db.commit()
    await db.refresh(rec)
    await record_audit(db, actor=principal.username, action="upsert_host", resource_type="host", resource_id=host_id, detail={"roles": body.roles})
    return _host_public(rec)


@router.delete("/hosts/{host_id}")
async def delete_managed_host(
    host_id: str, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    rec = await db.get(ManagedHost, host_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="主机不存在")
    await db.delete(rec)
    await db.commit()
    await record_audit(db, actor=principal.username, action="delete_host", resource_type="host", resource_id=host_id)
    return {"ok": True}



@router.post("/hosts/{host_id}/inspect-key")
async def inspect_host_key_endpoint(
    host_id: str, _: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    from app.domains.host_ops.executor import inspect_ssh_host_key

    host = await db.get(ManagedHost, host_id)
    if host is None:
        raise HTTPException(status_code=404, detail="主机不存在")
    try:
        obs = await asyncio.to_thread(inspect_ssh_host_key, host.host, host.port)
        return {"host_id": host.id, "host": host.host, "port": host.port, **obs}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"获取主机指纹失败: {type(exc).__name__}: {exc}") from exc


class TrustKeyBody(BaseModel):
    fingerprint: str = Field(min_length=10, max_length=128)


@router.post("/hosts/{host_id}/trust-key")
async def trust_host_key_endpoint(
    host_id: str,
    body: TrustKeyBody,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    host = await db.get(ManagedHost, host_id)
    if host is None:
        raise HTTPException(status_code=404, detail="主机不存在")
    host.host_key_fingerprint = body.fingerprint.strip()
    host.host_key_trusted = True
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="trust_ssh_host_key", resource_type="host",
        resource_id=host_id, detail={"fingerprint": host.host_key_fingerprint},
    )
    return {"ok": True, "fingerprint": host.host_key_fingerprint}


class SmtpSettingsUpdate(BaseModel):
    host: str = Field(default="", max_length=255)
    port: int = Field(default=587, ge=1, le=65535)
    security: Literal["starttls", "ssl", "none"] = "starttls"
    username: str = Field(default="", max_length=255)
    password: str | None = None
    clear_password: bool = False
    from_email: str = Field(default="", max_length=255)
    from_name: str = Field(default="DevOps Agent V2", max_length=80)
    verify_tls: bool = True
    timeout_seconds: int = Field(default=15, ge=3, le=60)


class SmtpTestBody(BaseModel):
    to_email: str = Field(min_length=3, max_length=255)


@router.get("/smtp")
async def get_smtp_settings(
    request: Request,
    _: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    from app.infra.mailer import load_smtp_config, public_smtp_config

    cfg = await load_smtp_config(db, request.app.state.settings, request.app.state.secret_box)
    return public_smtp_config(cfg)


@router.put("/smtp")
async def update_smtp_settings(
    body: SmtpSettingsUpdate,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    from app.infra.mailer import load_smtp_config, normalize_email_list, public_smtp_config, sanitize_header_text

    host = sanitize_header_text(body.host, max_len=255)
    from_email = body.from_email.strip() or body.username.strip()
    if from_email:
        try:
            normalize_email_list([from_email], field_name="发件人邮箱")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    box = request.app.state.secret_box
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "smtp"))).scalar_one_or_none()
    prev = row.value if row and isinstance(row.value, dict) else {}
    prev_enc = str(prev.get("encrypted_password") or "")
    if body.clear_password:
        enc_pwd = ""
    elif body.password is not None and body.password != "":
        enc_pwd = box.encrypt(body.password)
    else:
        enc_pwd = prev_enc

    new_val = {
        "host": host,
        "port": body.port,
        "security": body.security,
        "username": body.username.strip(),
        "encrypted_password": enc_pwd,
        "from_email": from_email,
        "from_name": sanitize_header_text(body.from_name or "DevOps Agent V2", max_len=80),
        "verify_tls": body.verify_tls,
        "timeout_seconds": body.timeout_seconds,
    }
    if row is None:
        db.add(SystemSetting(key="smtp", value=new_val, updated_by=principal.username))
    else:
        row.value = new_val
        row.updated_by = principal.username
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="update_smtp", resource_type="setting",
        resource_id="smtp", detail={"host": host, "port": body.port, "security": body.security},
    )
    return public_smtp_config(await load_smtp_config(db, request.app.state.settings, box))


@router.post("/smtp/test")
async def test_smtp_settings(
    body: SmtpTestBody,
    request: Request,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    from app.infra.mailer import load_smtp_config, send_email_async

    cfg = await load_smtp_config(db, request.app.state.settings, request.app.state.secret_box)
    if not cfg.get("configured"):
        raise HTTPException(status_code=422, detail="请先配置并保存 SMTP 服务器与发件人邮箱")
    try:
        res = await send_email_async(
            cfg,
            to_emails=[body.to_email],
            subject="[DevOps Agent V2] SMTP 发信通道测试邮件",
            text_body="这是一封来自 DevOps Agent V2 平台的 SMTP 测试邮件，收到即表示邮件通道配置正常。",
            html_body="<div style='font-family:sans-serif;padding:16px'><h3>SMTP 发信通道测试成功</h3><p>这是一封来自 <b>DevOps Agent V2</b> 的测试邮件，收到即表示发信通道配置正常。</p></div>",
            custom_sender=getattr(request.app.state, "mail_sender", None),
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"测试邮件发送失败：{exc}") from exc
    await record_audit(
        db, actor=principal.username, action="test_smtp", resource_type="setting",
        resource_id="smtp", detail={"to": res["to"]},
    )
    return {"ok": True, "to": res["to"]}


class ArchReleaseSyncTestLdapBody(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    department_keyword: str | None = Field(default=None, max_length=128)


@router.get("/arch-release-sync")
async def get_arch_release_sync_settings(
    request: Request,
    _: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    from app.domains.architecture.release_sync import load_release_sync_config, public_release_sync_config
    from app.domains.architecture.wps_fetcher import probe_wps_fetcher_health

    cfg = await load_release_sync_config(db, request.app.state.secret_box, include_secret=False)
    health_probe = getattr(request.app.state, "arch_wps_health_probe", None)
    if health_probe is not None:
        probe_result = health_probe()
        fetcher_status = await probe_result if inspect.isawaitable(probe_result) else probe_result
    else:
        fetcher_status = await probe_wps_fetcher_health(
            fetcher_url=request.app.state.settings.wps_fetcher_url,
            verify_tls=request.app.state.settings.wps_fetcher_verify_tls,
        )
    return {**public_release_sync_config(cfg), "fetcher_status": fetcher_status}


@router.put("/arch-release-sync")
async def update_arch_release_sync_settings(
    body: dict[str, Any],
    request: Request,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    from app.domains.architecture.release_sync import save_release_sync_config

    try:
        return await save_release_sync_config(db, request.app.state.secret_box, body, updated_by=principal.username)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/arch-release-sync/test")
async def test_arch_release_sync_fetch(
    request: Request,
    _: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    from app.domains.architecture.release_sync import test_wps_fetch_and_preview
    from app.domains.architecture.wps_fetcher import WpsFetchError

    try:
        return await test_wps_fetch_and_preview(
            db,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
            wps_fetcher_fn=getattr(request.app.state, "arch_wps_fetcher", None),
        )
    except WpsFetchError as exc:
        return {"ok": False, "error_code": exc.code, "detail": exc.message}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/arch-release-sync/test-ldap")
async def test_arch_release_sync_ldap(
    body: ArchReleaseSyncTestLdapBody,
    request: Request,
    _: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    from app.domains.architecture.release_sync import test_ldap_owner_lookup

    return await test_ldap_owner_lookup(
        db,
        settings=request.app.state.settings,
        secret_box=request.app.state.secret_box,
        name=body.name,
        department_keyword=body.department_keyword,
        ldap_lookup_fn=getattr(request.app.state, "arch_ldap_lookup", None),
    )
