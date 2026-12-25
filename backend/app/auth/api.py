"""Auth, User/RBAC, and API Key REST endpoints."""
from __future__ import annotations

import asyncio
import math
import secrets
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import (
    ALL_PERMISSION,
    PERMISSION_GROUPS,
    derive_compat_role,
    normalize_permissions,
)
from app.auth.service import (
    CSRF_COOKIE,
    SESSION_COOKIE,
    Principal,
    authenticate_user,
    create_auth_session,
    get_current_user,
    get_db,
    hash_token,
    load_ldap_default_permissions,
    require_admin,
)
from app.db.models import ApiKey, AuthSession, SystemSetting, User
from app.infra.audit import record_audit
from app.infra.crypto import hash_password, verify_password

router = APIRouter(prefix="/api/v2/auth", tags=["auth"])


def _user_dict(u: User) -> dict:
    perms = normalize_permissions(u.permissions, fallback_role=u.role)
    return {
        "id": u.id,
        "username": u.username,
        "display_name": u.display_name or u.username,
        "role": derive_compat_role(perms),
        "permissions": perms,
        "is_admin": ALL_PERMISSION in perms,
        "auth_source": u.auth_source,
        "is_active": u.is_active,
        "must_change_password": u.must_change_password,
        "created_at": u.created_at.isoformat() if u.created_at else None,
    }


class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=256)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1)
    new_password: str = Field(min_length=8, max_length=128)


@router.post("/login")
async def login(body: LoginRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    settings = request.app.state.settings
    client_ip = (request.client.host if request.client else "") or "unknown"
    uname_key = body.username.strip().lower()[:64]
    allowed_ip = await request.app.state.redis_bus.allow_rate(f"login_ip:{client_ip}", limit=40, window_seconds=60)
    allowed_acct = await request.app.state.redis_bus.allow_rate(f"login:{client_ip}:{uname_key}", limit=15, window_seconds=60)
    if not allowed_ip or not allowed_acct:
        raise HTTPException(status_code=429, detail="登录尝试过于频繁，请稍后再试")
    user = await authenticate_user(db, settings, body.username, body.password)
    if user is None:
        await record_audit(db, actor=body.username, action="login", resource_type="auth", status="denied")
        raise HTTPException(status_code=401, detail="用户名或密码错误")
    raw_token, csrf_token = await create_auth_session(db, user)
    if settings.normalized_base_path:
        response.delete_cookie(SESSION_COOKIE, path=settings.normalized_base_path)
        response.delete_cookie(CSRF_COOKIE, path=settings.normalized_base_path)
    response.set_cookie(
        SESSION_COOKIE, raw_token, httponly=True, samesite="lax",
        secure=settings.app_cookie_secure, max_age=86400, path="/",
    )
    response.set_cookie(
        CSRF_COOKIE, csrf_token, httponly=False, samesite="lax",
        secure=settings.app_cookie_secure, max_age=86400, path="/",
    )
    await record_audit(db, actor=user.username, action="login", resource_type="auth", resource_id=user.id)
    return {
        "user": _user_dict(user),
        "csrf_token": csrf_token,
    }


@router.post("/logout")
async def logout(request: Request, response: Response, db: AsyncSession = Depends(get_db)):
    settings = request.app.state.settings
    raw = request.cookies.get(SESSION_COOKIE)
    if raw:
        await db.execute(delete(AuthSession).where(AuthSession.token_hash == hash_token(raw)))
        await db.commit()
    for p in dict.fromkeys([settings.normalized_base_path or "/", "/"]):
        response.delete_cookie(SESSION_COOKIE, path=p)
        response.delete_cookie(CSRF_COOKIE, path=p)
    return {"ok": True}


@router.get("/me")
async def me(principal: Principal = Depends(get_current_user)):
    return {
        "user": {
            "id": principal.user_id, "username": principal.username,
            "display_name": principal.display_name, "role": principal.role,
            "permissions": list(principal.permissions),
            "is_admin": principal.is_admin,
            "auth_source": principal.auth_source,
            "must_change_password": principal.must_change_password,
        },
        "csrf_token": principal.csrf_token,
    }


@router.get("/permissions/catalog")
async def get_permissions_catalog(_: Principal = Depends(get_current_user)):
    return {
        "all_permission": ALL_PERMISSION,
        "all_label": "全部权限（含系统设置与全局管理）",
        "groups": PERMISSION_GROUPS,
    }


class LdapDefaultPermsBody(BaseModel):
    permissions: list[str] = Field(default_factory=list)


@router.get("/ldap-default-permissions")
async def get_ldap_default_permissions(
    request: Request,
    _: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    perms = await load_ldap_default_permissions(db)
    return {"permissions": perms}


@router.put("/ldap-default-permissions")
async def update_ldap_default_permissions(
    body: LdapDefaultPermsBody,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        clean = normalize_permissions(body.permissions, strict=True)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    row = await db.get(SystemSetting, "ldap_default_permissions")
    if row is None:
        row = SystemSetting(key="ldap_default_permissions", value={"permissions": clean}, updated_by=principal.username)
        db.add(row)
    else:
        row.value = {"permissions": clean}
        row.updated_by = principal.username
    await db.commit()
    await record_audit(db, actor=principal.username, action="update_ldap_default_permissions", resource_type="setting", resource_id="ldap_default_permissions", detail={"permissions": clean})
    return {"ok": True, "permissions": clean}


@router.post("/change-password")
async def change_password(
    body: ChangePasswordRequest,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if principal.auth_source != "local":
        raise HTTPException(status_code=400, detail="LDAP 账号请在企业目录修改密码")
    user = await db.get(User, principal.user_id)
    if user is None or not await asyncio.to_thread(verify_password, body.current_password, user.password_hash):
        raise HTTPException(status_code=400, detail="当前密码不正确")
    user.password_hash = await asyncio.to_thread(hash_password, body.new_password)
    user.must_change_password = False
    cur_raw = request.cookies.get(SESSION_COOKIE)
    del_stmt = delete(AuthSession).where(AuthSession.user_id == user.id)
    if cur_raw:
        del_stmt = del_stmt.where(AuthSession.token_hash != hash_token(cur_raw))
    await db.execute(del_stmt)
    await db.commit()
    await record_audit(db, actor=principal.username, action="change_password", resource_type="user", resource_id=user.id)
    return {"ok": True}


class UserUpsert(BaseModel):
    username: str = Field(min_length=2, max_length=128)
    display_name: str = ""
    password: str = ""
    auth_source: Literal["local", "ldap"] = "local"
    role: Literal["viewer", "operator", "approver", "admin"] | None = None
    permissions: list[str] | None = None
    is_active: bool = True


@router.get("/users")
async def list_users(
    page: int | None = Query(default=None, ge=1),
    page_size: int = Query(default=20, ge=1, le=100),
    q: str = Query(default=""),
    auth_source: Literal["", "local", "ldap"] = Query(default=""),
    status: Literal["", "active", "inactive"] = Query(default=""),
    _: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(User)
    kw = q.strip()
    if kw:
        escaped = kw.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        like_pat = f"%{escaped}%"
        stmt = stmt.where(
            or_(
                User.username.ilike(like_pat, escape="\\"),
                User.display_name.ilike(like_pat, escape="\\"),
            )
        )
    if auth_source in {"local", "ldap"}:
        stmt = stmt.where(User.auth_source == auth_source)
    if status == "active":
        stmt = stmt.where(User.is_active.is_(True))
    elif status == "inactive":
        stmt = stmt.where(User.is_active.is_(False))

    if page is None:
        rows = (await db.execute(stmt.order_by(User.created_at.desc(), User.id.asc()))).scalars().all()
        return [_user_dict(u) for u in rows]

    total = int((await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one() or 0)
    total_pages = max(1, math.ceil(total / page_size)) if total > 0 else 1
    safe_page = min(page, total_pages)
    offset = (safe_page - 1) * page_size
    rows = (
        await db.execute(
            stmt.order_by(User.created_at.desc(), User.id.asc()).offset(offset).limit(page_size)
        )
    ).scalars().all()
    return {
        "items": [_user_dict(u) for u in rows],
        "total": total,
        "page": safe_page,
        "page_size": page_size,
        "total_pages": total_pages,
    }


@router.post("/users")
async def create_user(
    body: UserUpsert, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    uname = body.username.strip()
    if body.auth_source == "local" and len(body.password) < 8:
        raise HTTPException(status_code=422, detail="新建本地用户密码至少 8 位")
    exists = (await db.execute(select(User).where(User.username == uname))).scalar_one_or_none()
    if exists:
        raise HTTPException(status_code=409, detail="用户名已存在")
    try:
        eff_perms = (
            normalize_permissions(body.permissions, strict=True)
            if body.permissions is not None
            else normalize_permissions(None, fallback_role=body.role or "operator")
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    pwd_hash = await asyncio.to_thread(hash_password, body.password) if body.auth_source == "local" else ""
    user = User(
        username=uname, display_name=body.display_name.strip() or uname,
        auth_source=body.auth_source, password_hash=pwd_hash,
        role=derive_compat_role(eff_perms), permissions=eff_perms, is_active=body.is_active,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    await record_audit(db, actor=principal.username, action="create_user", resource_type="user", resource_id=user.id, detail={"permissions": eff_perms, "auth_source": user.auth_source})
    return _user_dict(user)


@router.put("/users/{user_id}")
@router.patch("/users/{user_id}")
async def update_user(
    user_id: str, body: dict, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    user = await db.get(User, user_id)
    if user is None:
        raise HTTPException(status_code=404, detail="用户不存在")
    cur_perms = normalize_permissions(user.permissions, fallback_role=user.role)
    new_perms = cur_perms
    if "permissions" in body and body["permissions"] is not None:
        if not isinstance(body["permissions"], list):
            raise HTTPException(status_code=422, detail="permissions 必须为数组")
        try:
            new_perms = normalize_permissions(body["permissions"], strict=True)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
    elif "role" in body:
        if body["role"] not in {"viewer", "operator", "approver", "admin"}:
            raise HTTPException(status_code=422, detail="无效的角色值")
        new_perms = normalize_permissions(None, fallback_role=body["role"])
    new_active = bool(body["is_active"]) if "is_active" in body else user.is_active
    if ALL_PERMISSION in cur_perms and (ALL_PERMISSION not in new_perms or not new_active):
        all_users = (await db.execute(select(User).where(User.is_active.is_(True)))).scalars().all()
        other_admins = [
            u for u in all_users
            if u.id != user.id and ALL_PERMISSION in normalize_permissions(u.permissions, fallback_role=u.role)
        ]
        if not other_admins:
            raise HTTPException(status_code=409, detail="安全红线：至少保留一位拥有全部权限（*）的活跃管理员")
    user.permissions = new_perms
    user.role = derive_compat_role(new_perms)
    if "display_name" in body:
        user.display_name = str(body["display_name"]).strip()
    user.is_active = new_active
    if body.get("password"):
        if user.auth_source != "local":
            raise HTTPException(status_code=400, detail="LDAP 账号不支持修改本地密码")
        if len(str(body["password"])) < 8:
            raise HTTPException(status_code=422, detail="新密码至少 8 位")
        user.password_hash = await asyncio.to_thread(hash_password, str(body["password"]))
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
    elif not new_active:
        await db.execute(delete(AuthSession).where(AuthSession.user_id == user.id))
    await db.commit()
    await db.refresh(user)
    await record_audit(db, actor=principal.username, action="update_user", resource_type="user", resource_id=user.id, detail={"permissions": new_perms, "is_active": user.is_active})
    return {"ok": True, "user": _user_dict(user)}


class ApiKeyCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    scopes: list[str] = Field(default_factory=lambda: ["es_ops:run"])
    rate_limit_per_min: int = Field(default=30, ge=1, le=600)


@router.get("/api-keys")
async def list_api_keys(_: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(ApiKey).order_by(ApiKey.created_at.desc()))).scalars().all()
    return [
        {
            "id": k.id, "name": k.name, "key_prefix": k.key_prefix, "scopes": k.scopes,
            "rate_limit_per_min": k.rate_limit_per_min, "is_active": k.is_active,
            "created_by": k.created_by, "last_used_at": k.last_used_at.isoformat() if k.last_used_at else None,
            "created_at": k.created_at.isoformat(),
        }
        for k in rows
    ]


@router.post("/api-keys")
async def create_api_key(
    body: ApiKeyCreate, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)
):
    raw_secret = f"ops_v2_{secrets.token_urlsafe(32)}"
    rec = ApiKey(
        name=body.name.strip(), key_prefix=raw_secret[:14], key_hash=hash_token(raw_secret),
        scopes=body.scopes, rate_limit_per_min=body.rate_limit_per_min, created_by=principal.username,
    )
    db.add(rec)
    await db.commit()
    await record_audit(db, actor=principal.username, action="create_api_key", resource_type="api_key", resource_id=rec.id)
    return {"id": rec.id, "name": rec.name, "key_prefix": rec.key_prefix, "plaintext_key": raw_secret}


@router.delete("/api-keys/{key_id}")
async def revoke_api_key(key_id: str, principal: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    rec = await db.get(ApiKey, key_id)
    if rec is None:
        raise HTTPException(status_code=404, detail="API Key 不存在")
    rec.is_active = False
    await db.commit()
    await record_audit(db, actor=principal.username, action="revoke_api_key", resource_type="api_key", resource_id=rec.id)
    return {"ok": True}
