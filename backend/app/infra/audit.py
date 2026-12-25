"""Redacted append-only audit logging and egress SSRF validator."""
from __future__ import annotations

import ipaddress
from typing import Any
from urllib.parse import urlparse

from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import AuditLog
from app.infra.crypto import redact_sensitive

_FORBIDDEN_METADATA_HOSTS = {
    "metadata",
    "metadata.google.internal",
    "metadata.google",
    "instance-data",
    "instance-data.ec2.internal",
    "169.254.169.254",
    "100.100.100.200",
    "fd00:ec2::254",
}


async def record_audit(
    db: AsyncSession,
    *,
    actor: str,
    action: str,
    resource_type: str,
    resource_id: str = "",
    status: str = "ok",
    detail: dict[str, Any] | None = None,
) -> AuditLog:
    entry = AuditLog(
        actor=actor,
        action=action,
        resource_type=resource_type,
        resource_id=resource_id,
        status=status,
        detail=redact_sensitive(detail or {}),
    )
    db.add(entry)
    await db.commit()
    return entry


def validate_outbound_url(raw_url: str, *, allow_http: bool = True) -> str:
    """Block cloud metadata, link-local, userinfo, and invalid schemes on outbound URLs."""
    url = (raw_url or "").strip()
    parsed = urlparse(url)
    allowed_schemes = {"http", "https"} if allow_http else {"https"}
    if parsed.scheme not in allowed_schemes or not parsed.hostname:
        raise ValueError("URL 协议或主机名无效")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("URL 不允许内嵌用户名或密码，请使用独立凭据字段")
    host = parsed.hostname.rstrip(".").lower()
    if host in _FORBIDDEN_METADATA_HOSTS or host.endswith(".metadata.google.internal"):
        raise ValueError("禁止访问云元数据端点")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None:
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
            raise ValueError("禁止访问 link-local / 保留地址")
    return url
