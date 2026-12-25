"""Authentication (Local + LDAP), Cookie/CSRF sessions, RBAC, and /api/v1 API Keys."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from typing import Any

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.middleware.base import BaseHTTPMiddleware

from app.auth.permissions import (
    ALL_PERMISSION,
    DEFAULT_LDAP_PERMISSIONS,
    DOMAIN_ACCESS_PERMS,
    derive_compat_role,
    normalize_permissions,
)
from app.config import Settings, get_settings
from app.db.models import ApiKey, AuthSession, SystemSetting, User
from app.infra.crypto import hash_password, verify_password

SESSION_COOKIE = "ops_v2_session"
CSRF_COOKIE = "ops_v2_csrf"
CSRF_HEADER = "x-csrf-token"
DEFAULT_LDAP_USER_FILTER = "(uid={username})"


@dataclass(frozen=True)
class Principal:
    user_id: str
    username: str
    display_name: str
    role: str
    auth_source: str = "local"
    must_change_password: bool = False
    csrf_token: str = ""
    permissions: tuple[str, ...] = ()

    @property
    def is_admin(self) -> bool:
        return ALL_PERMISSION in self.permissions or self.role == "admin"

    def has_perm(self, perm: str) -> bool:
        return self.is_admin or perm in self.permissions

    def has_any_perm(self, *perms: str) -> bool:
        return self.is_admin or any(p in self.permissions for p in perms)

    def can_access_domain(self, domain: str) -> bool:
        if self.is_admin:
            return True
        needed = DOMAIN_ACCESS_PERMS.get(domain)
        if not needed:
            return True
        return any(p in self.permissions for p in needed)


def hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


async def load_ldap_default_permissions(db: AsyncSession) -> list[str]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "ldap_default_permissions"))).scalar_one_or_none()
    if row and isinstance(row.value, dict) and isinstance(row.value.get("permissions"), list):
        return normalize_permissions(row.value["permissions"], strict=False)
    return list(DEFAULT_LDAP_PERMISSIONS)


async def load_ldap_config(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "ldap"))).scalar_one_or_none()
    defaults = {
        "enabled": bool(settings.ldap_enabled),
        "uri": str(settings.ldap_uri or ""),
        "base_dn": str(settings.ldap_base_dn or ""),
        "user_filter": str(settings.ldap_user_filter or DEFAULT_LDAP_USER_FILTER),
        "bind_dn_template": str(settings.ldap_bind_dn_template or ""),
        "start_tls": bool(settings.ldap_start_tls),
        "allow_insecure": bool(settings.ldap_allow_insecure),
        "admin_users": str(settings.ldap_admin_users or ""),
    }
    if row and isinstance(row.value, dict):
        return {**defaults, **row.value}
    return defaults


async def bootstrap_admin(db: AsyncSession, settings: Settings) -> None:
    existing = (await db.execute(select(User).limit(1))).scalar_one_or_none()
    if existing is not None:
        return
    admin = User(
        username=settings.app_admin_username,
        display_name="系统管理员",
        auth_source="local",
        password_hash=await asyncio.to_thread(hash_password, settings.app_admin_password),
        role="admin",
        permissions=[ALL_PERMISSION],
        is_active=True,
    )
    db.add(admin)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()


def _ldap_display_name(conn: Any, cfg: dict[str, Any], username: str, bind_dn: str) -> str:
    import ldap3
    from ldap3.utils.conv import escape_filter_chars

    base_dn = str(cfg.get("base_dn") or "").strip()
    template = str(cfg.get("user_filter") or DEFAULT_LDAP_USER_FILTER).strip()
    bound_dn = "=" in bind_dn
    if bound_dn and (not base_dn or template == DEFAULT_LDAP_USER_FILTER):
        # A short uid anywhere under a shared search root may belong to someone else.
        search_base, scope, search_filter = bind_dn, ldap3.BASE, "(objectClass=*)"
    else:
        if not base_dn:
            roots = (getattr(conn.server.info, "other", None) or {}).get("defaultNamingContext") or []
            if len(roots) != 1 or not roots[0]:
                return ""
            base_dn = roots[0]
        if "{username}" not in template:
            return ""
        search_base, scope = base_dn, ldap3.SUBTREE
        search_filter = template.replace("{username}", escape_filter_chars(username))
        if template == DEFAULT_LDAP_USER_FILTER:
            attrs = getattr(conn.server.schema, "attribute_types", None)
            identifiers = {"sAMAccountName": username, "userPrincipalName": bind_dn if "@" in bind_dn else username}
            extra = "".join(
                f"({key}={escape_filter_chars(value)})" for key, value in identifiers.items() if not attrs or key in attrs
            )
            if extra:
                search_filter = f"(|{search_filter}{extra})"

    conn.search(
        search_base=search_base, search_scope=scope, search_filter=search_filter,
        attributes=["displayName", "cn"], size_limit=2, time_limit=3,
    )
    if (conn.result or {}).get("result") != 0:
        return ""
    if len(conn.entries) != 1:
        return ""
    entry = conn.entries[0]
    if bound_dn and entry.entry_dn.casefold() != bind_dn.casefold():
        return ""
    for key in ("displayName", "cn"):
        values = getattr(getattr(entry, key, None), "value", None)
        for value in values if isinstance(values, list) else [values]:
            name = str(value or "").strip()
            if name and name.casefold() not in (username.casefold(), bind_dn.casefold()):
                return name[:128]
    return ""


def _ldap_bind_sync(cfg: dict[str, Any], username: str, password: str, *, lookup_name: bool = True) -> tuple[bool, str]:
    import ldap3

    uri = str(cfg.get("uri") or "").strip()
    template = str(cfg.get("bind_dn_template") or "").strip()
    if not uri or not template or not password:
        return False, ""
    if uri.startswith("ldap://") and not cfg.get("allow_insecure") and not cfg.get("start_tls"):
        return False, ""
    bind_dn = template.replace("{username}", ldap3.utils.dn.escape_rdn(username))
    need_root = not str(cfg.get("base_dn") or "").strip() and "=" not in bind_dn
    server = ldap3.Server(uri, connect_timeout=5, get_info=ldap3.ALL if need_root else ldap3.SCHEMA)
    conn = ldap3.Connection(server, user=bind_dn, password=password, auto_bind=False, receive_timeout=5)
    try:
        conn.open()
        if cfg.get("start_tls"):
            conn.start_tls()
        if not conn.bind():
            return False, ""
        if not lookup_name:
            return True, ""
        try:
            return True, _ldap_display_name(conn, cfg, username, bind_dn)
        except Exception:  # noqa: BLE001 - an authenticated account may not have directory search access
            return True, ""
    except Exception:  # noqa: BLE001
        return False, ""
    finally:
        try:
            conn.unbind()
        except Exception:  # noqa: BLE001
            pass


async def authenticate_user(db: AsyncSession, settings: Settings, username: str, password: str) -> User | None:
    uname = username.strip()
    if not uname or not password:
        return None
    user = (await db.execute(select(User).where(User.username == uname))).scalar_one_or_none()
    if user is not None and user.auth_source == "local":
        if not user.is_active or not await asyncio.to_thread(verify_password, password, user.password_hash):
            return None
        return user

    ldap_cfg = await load_ldap_config(db, settings)
    if ldap_cfg.get("enabled"):
        ok, display_name = await asyncio.to_thread(_ldap_bind_sync, ldap_cfg, uname, password)
        if not ok:
            return None
        import re
        admin_users = {
            u.strip().lower()
            for u in re.split(r"[,，\s]+", str(ldap_cfg.get("admin_users") or ""))
            if u.strip()
        }
        is_admin_user = uname.lower() in admin_users
        needs_save = user is None
        if user is None:
            init_perms = [ALL_PERMISSION] if is_admin_user else await load_ldap_default_permissions(db)
            user = User(
                username=uname, display_name=display_name or uname, auth_source="ldap",
                role=derive_compat_role(init_perms), permissions=init_perms, is_active=True,
            )
            db.add(user)
        elif is_admin_user and ALL_PERMISSION not in normalize_permissions(user.permissions, fallback_role=user.role):
            user.role = "admin"
            user.permissions = [ALL_PERMISSION]
            needs_save = True
        if user.is_active and display_name and display_name != user.display_name:
            user.display_name = display_name
            needs_save = True
        if needs_save:
            await db.commit()
            await db.refresh(user)
        return user if user.is_active else None
    return None


async def create_auth_session(db: AsyncSession, user: User, ttl_hours: int = 24) -> tuple[str, str]:
    raw_token = secrets.token_urlsafe(32)
    csrf_token = secrets.token_urlsafe(24)
    sess = AuthSession(
        token_hash=hash_token(raw_token),
        csrf_token=csrf_token,
        user_id=user.id,
        expires_at=datetime.now(timezone.utc) + timedelta(hours=ttl_hours),
    )
    db.add(sess)
    await db.commit()
    return raw_token, csrf_token


async def get_db(request: Request):
    async for sess in request.app.state.db.session():
        yield sess


async def get_current_user(request: Request, db: AsyncSession = Depends(get_db)) -> Principal:
    settings: Settings = request.app.state.settings
    if settings.app_auth_disabled:
        return Principal(
            user_id="dev_anonymous", username="admin", display_name="本地开发管理员",
            role="admin", auth_source="local", csrf_token="dev-csrf", permissions=(ALL_PERMISSION,),
        )
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="未登录或会话已失效")
    sess = (await db.execute(select(AuthSession).where(AuthSession.token_hash == hash_token(raw)))).scalar_one_or_none()
    now = datetime.now(UTC)
    if sess is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="会话已过期，请重新登录")
    exp = sess.expires_at if sess.expires_at.tzinfo else sess.expires_at.replace(tzinfo=UTC)
    if exp <= now:
        await db.execute(delete(AuthSession).where(AuthSession.token_hash == sess.token_hash))
        await db.commit()
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="会话已过期，请重新登录")
    if request.method in {"POST", "PUT", "PATCH", "DELETE"} and not request.url.path.startswith("/api/v1/"):
        header_csrf = request.headers.get(CSRF_HEADER, "")
        if not header_csrf or not hmac.compare_digest(sess.csrf_token, header_csrf):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="CSRF 校验失败")
    user = await db.get(User, sess.user_id)
    if user is None or not user.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="账号已停用")
    eff_perms = normalize_permissions(user.permissions, fallback_role=user.role)
    return Principal(
        user_id=user.id, username=user.username, display_name=user.display_name or user.username,
        role=derive_compat_role(eff_perms), auth_source=user.auth_source,
        must_change_password=user.must_change_password, csrf_token=sess.csrf_token,
        permissions=tuple(eff_perms),
    )


def require_admin():
    async def _dep(principal: Principal = Depends(get_current_user)) -> Principal:
        if not principal.is_admin:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="需要全部权限（*）才可执行此操作")
        return principal
    return _dep


def require_perm(*perms: str):
    async def _dep(principal: Principal = Depends(get_current_user)) -> Principal:
        if not principal.has_any_perm(*perms):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"缺少所需场景权限：{' 或 '.join(perms)}",
            )
        return principal
    return _dep


async def require_api_key(request: Request, db: AsyncSession = Depends(get_db)) -> ApiKey:
    auth_header = request.headers.get("authorization", "")
    raw_key = ""
    if auth_header.lower().startswith("bearer "):
        raw_key = auth_header.split(" ", 1)[1].strip()
    elif request.headers.get("x-api-key"):
        raw_key = request.headers.get("x-api-key", "").strip()
    if not raw_key:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="缺少 API Key（请传入 Authorization: Bearer <key> 或 X-API-Key）")
    record = (await db.execute(select(ApiKey).where(ApiKey.key_hash == hash_token(raw_key)))).scalar_one_or_none()
    if record is None or not record.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="API Key 无效或已吊销")
    allowed = await request.app.state.redis_bus.allow_rate(
        f"apikey:{record.id}", limit=record.rate_limit_per_min, window_seconds=60
    )
    if not allowed:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="API Key 请求频次超限")
    now_utc = datetime.now(timezone.utc)
    last_used = record.last_used_at.replace(tzinfo=timezone.utc) if record.last_used_at else None
    if last_used is None or (now_utc - last_used).total_seconds() >= 60:
        record.last_used_at = now_utc
        await db.commit()
    return record


class CSRFMiddleware(BaseHTTPMiddleware):
    """Enforce Double-Submit Cookie CSRF on state-changing cookie-authenticated requests."""

    async def dispatch(self, request: Request, call_next):  # noqa: ANN001, ANN201
        if request.method in {"POST", "PUT", "PATCH", "DELETE"}:
            settings: Settings = getattr(request.app.state, "settings", get_settings())
            path = request.url.path
            exempt = path.startswith("/api/v1/") or path in {"/api/v2/auth/login"}
            if not settings.app_auth_disabled and not exempt and request.cookies.get(SESSION_COOKIE):
                cookie_csrf = request.cookies.get(CSRF_COOKIE, "")
                header_csrf = request.headers.get(CSRF_HEADER, "")
                if not cookie_csrf or not header_csrf or not hmac.compare_digest(cookie_csrf, header_csrf):
                    from fastapi.responses import JSONResponse
                    return JSONResponse(status_code=403, content={"detail": "CSRF 校验失败"})
        return await call_next(request)
