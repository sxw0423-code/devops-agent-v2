"""Shared async SMTP mailer & encrypted SMTP settings helpers (reusable across domains)."""
from __future__ import annotations

import asyncio
from email.message import EmailMessage
from email.utils import formataddr, formatdate, make_msgid
import inspect
import re
import smtplib
import ssl
from typing import Any, Callable

from urllib.parse import urlparse

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db.models import SystemSetting
from app.infra.crypto import SecretBox

_EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
_VALID_SECURITY = {"starttls", "ssl", "none"}


def sanitize_header_text(value: str, *, max_len: int = 240) -> str:
    cleaned = re.sub(r"[\r\n\x00]+", " ", str(value or "")).strip()
    return cleaned[:max_len]


def extract_request_base_url(request: Any) -> str:
    """Resolve externally reachable platform base URL including APP_BASE_PATH."""
    base_path = str(getattr(request.app.state.settings, "normalized_base_path", "") or "").rstrip("/")

    def _clean(raw: str) -> str:
        s = (raw or "").strip().rstrip("/")
        if not s:
            return ""
        p = urlparse(s)
        return s if p.scheme in {"http", "https"} and p.netloc else ""

    origin = _clean(request.headers.get("origin") or "")
    if origin:
        return f"{origin}{base_path}"
    fwd_host = (request.headers.get("x-forwarded-host") or "").split(",", 1)[0].strip()
    fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
    if fwd_host:
        scheme = fwd_proto if fwd_proto in {"http", "https"} else (request.url.scheme or "http")
        norm = _clean(f"{scheme}://{fwd_host}{base_path}")
        if norm:
            return norm
    if request.url.scheme in {"http", "https"} and request.url.netloc:
        norm = _clean(f"{request.url.scheme}://{request.url.netloc}{base_path}")
        if norm:
            return norm
    return base_path


def normalize_email_list(raw: list[str] | str | None, *, field_name: str = "收件人") -> list[str]:
    if raw is None:
        return []
    tokens = re.split(r"[,，;\s]+", raw) if isinstance(raw, str) else [str(x or "") for x in raw]
    out: list[str] = []
    seen: set[str] = set()
    for item in tokens:
        addr = item.strip()
        if not addr:
            continue
        if any(ch in addr for ch in ("\r", "\n", "\x00")) or not _EMAIL_RE.match(addr):
            raise ValueError(f"{field_name}包含非法邮箱地址: {addr[:64]}")
        low = addr.lower()
        if low not in seen:
            seen.add(low)
            out.append(addr)
    return out


async def load_smtp_config(db: AsyncSession, settings: Settings, box: SecretBox) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "smtp"))).scalar_one_or_none()
    stored = row.value if row and isinstance(row.value, dict) else {}
    enc_pwd = str(stored.get("encrypted_password") or "")
    password = box.decrypt(enc_pwd) if enc_pwd else settings.smtp_password
    host = str(stored.get("host") if "host" in stored else settings.smtp_host).strip()
    port = int(stored.get("port") if "port" in stored else settings.smtp_port)
    sec = str(stored.get("security") if "security" in stored else settings.smtp_security).strip().lower()
    if sec not in _VALID_SECURITY:
        sec = "starttls"
    username = str(stored.get("username") if "username" in stored else settings.smtp_username).strip()
    from_email = str(stored.get("from_email") if "from_email" in stored else settings.smtp_from_email).strip() or username
    from_name = sanitize_header_text(
        str(stored.get("from_name") if "from_name" in stored else settings.smtp_from_name) or "DevOps Agent V2",
        max_len=80,
    )
    verify_tls = bool(stored.get("verify_tls") if "verify_tls" in stored else settings.smtp_verify_tls)
    timeout_seconds = max(3, min(60, int(stored.get("timeout_seconds") if "timeout_seconds" in stored else settings.smtp_timeout_seconds)))
    return {
        "host": host,
        "port": port,
        "security": sec,
        "username": username,
        "password": password,
        "has_password": bool(password),
        "from_email": from_email,
        "from_name": from_name,
        "verify_tls": verify_tls,
        "timeout_seconds": timeout_seconds,
        "configured": bool(host and from_email),
    }


def public_smtp_config(cfg: dict[str, Any]) -> dict[str, Any]:
    return {
        "host": cfg.get("host", ""),
        "port": int(cfg.get("port", 587)),
        "security": cfg.get("security", "starttls"),
        "username": cfg.get("username", ""),
        "has_password": bool(cfg.get("has_password", False)),
        "from_email": cfg.get("from_email", ""),
        "from_name": cfg.get("from_name", "DevOps Agent V2"),
        "verify_tls": bool(cfg.get("verify_tls", True)),
        "timeout_seconds": int(cfg.get("timeout_seconds", 15)),
        "configured": bool(cfg.get("configured", False)),
    }


def _safe_smtp_error(exc: Exception, password: str) -> str:
    text = f"{type(exc).__name__}: {str(exc).strip()}"
    if password:
        text = text.replace(password, "***")
    return text[:300]


def build_email_message(
    *,
    from_email: str,
    from_name: str,
    to_emails: list[str],
    cc_emails: list[str],
    subject: str,
    html_body: str,
    text_body: str,
    inline_images: dict[str, tuple[bytes, str]] | None = None,
) -> EmailMessage:
    """Build an RFC 5322 compliant EmailMessage with Date, Message-ID, and optional CID images."""
    msg = EmailMessage()
    msg["From"] = formataddr((from_name, from_email)) if from_name else from_email
    msg["To"] = ", ".join(to_emails)
    if cc_emails:
        msg["Cc"] = ", ".join(cc_emails)
    msg["Subject"] = sanitize_header_text(subject, max_len=240)
    msg["Date"] = formatdate(localtime=True)
    domain = from_email.split("@", 1)[1].strip() if "@" in from_email else None
    msg["Message-ID"] = make_msgid(domain=domain or None)
    msg.set_content(text_body or "请使用支持 HTML 的邮件客户端查看本邮件。", subtype="plain", charset="utf-8")
    if html_body:
        msg.add_alternative(html_body, subtype="html", charset="utf-8")
        if inline_images:
            html_part = msg.get_payload()[-1]
            for cid, (img_bytes, mime_type) in inline_images.items():
                mt, st = (mime_type.split("/", 1) + ["png"])[:2] if "/" in mime_type else ("image", "png")
                html_part.add_related(
                    img_bytes, maintype=mt, subtype=st, cid=f"<{cid}>", filename=f"{cid}.{st}"
                )
    return msg


def _send_email_sync(
    cfg: dict[str, Any],
    *,
    to_emails: list[str],
    cc_emails: list[str],
    subject: str,
    html_body: str,
    text_body: str,
    inline_images: dict[str, tuple[bytes, str]] | None = None,
) -> None:
    host = str(cfg.get("host") or "").strip()
    port = int(cfg.get("port") or 587)
    sec = str(cfg.get("security") or "starttls").lower()
    username = str(cfg.get("username") or "").strip()
    password = str(cfg.get("password") or "")
    from_email = str(cfg.get("from_email") or username).strip()
    from_name = sanitize_header_text(str(cfg.get("from_name") or "DevOps Agent V2"), max_len=80)
    verify_tls = bool(cfg.get("verify_tls", True))
    timeout = max(3, min(60, int(cfg.get("timeout_seconds") or 15)))

    if not host:
        raise ValueError("尚未配置 SMTP 服务器地址")
    if not from_email or not _EMAIL_RE.match(from_email):
        raise ValueError("发件人邮箱地址未配置或格式非法")

    msg = build_email_message(
        from_email=from_email,
        from_name=from_name,
        to_emails=to_emails,
        cc_emails=cc_emails,
        subject=subject,
        html_body=html_body,
        text_body=text_body,
        inline_images=inline_images,
    )

    ssl_ctx = ssl.create_default_context()
    if not verify_tls:
        ssl_ctx.check_hostname = False
        ssl_ctx.verify_mode = ssl.CERT_NONE

    all_rcpts = [*to_emails, *cc_emails]
    try:
        if sec == "ssl":
            with smtplib.SMTP_SSL(host, port, timeout=timeout, context=ssl_ctx) as server:
                if username:
                    server.login(username, password)
                server.send_message(msg, from_addr=from_email, to_addrs=all_rcpts)
        else:
            with smtplib.SMTP(host, port, timeout=timeout) as server:
                server.ehlo()
                if sec == "starttls":
                    server.starttls(context=ssl_ctx)
                    server.ehlo()
                if username:
                    server.login(username, password)
                server.send_message(msg, from_addr=from_email, to_addrs=all_rcpts)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError(_safe_smtp_error(exc, password)) from exc


async def send_email_async(
    cfg: dict[str, Any],
    *,
    to_emails: list[str],
    subject: str,
    html_body: str,
    text_body: str = "",
    cc_emails: list[str] | None = None,
    inline_images: dict[str, tuple[bytes, str]] | None = None,
    custom_sender: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    clean_to = normalize_email_list(to_emails, field_name="收件人")
    clean_cc = normalize_email_list(cc_emails or [], field_name="抄送人")
    if not clean_to:
        raise ValueError("至少需要配置 1 个收件人邮箱")
    clean_subject = sanitize_header_text(subject, max_len=240)
    if custom_sender is not None:
        res = custom_sender(
            cfg=cfg,
            to_emails=clean_to,
            cc_emails=clean_cc,
            subject=clean_subject,
            html_body=html_body,
            text_body=text_body,
            inline_images=inline_images,
        )
        if inspect.isawaitable(res):
            await res
    else:
        await asyncio.to_thread(
            _send_email_sync,
            cfg,
            to_emails=clean_to,
            cc_emails=clean_cc,
            subject=clean_subject,
            html_body=html_body,
            text_body=text_body,
            inline_images=inline_images,
        )
    return {"ok": True, "to": clean_to, "cc": clean_cc, "subject": clean_subject}
