"""Async 企业 IM notification relay for ElastAlert Gateway V2 (replaces legacy legacy IM webhook)."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import json
import logging
import re
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httpx
from pydantic import BaseModel, ConfigDict, Field

from .config import GatewayConfig

logger = logging.getLogger("elastalert_gateway_v2.im_notify")

_UNICODE_ESC_RE = re.compile(r"\\u[0-9a-fA-F]{4}")
_PROXY_AUTH_RE = re.compile(r"(https?|socks5h?)://[^/@\s]+@", re.IGNORECASE)
_RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}


class ImNotifyConfigError(RuntimeError):
    """Raised when 企业 IM relay is called without valid gateway.env settings."""


class ImNotifyDeliveryError(RuntimeError):
    """Raised when upstream 企业 IM gateway rejects or fails delivery."""

    def __init__(self, message: str, *, status_code: int = 502) -> None:
        super().__init__(message)
        self.status_code = status_code


class AlertAnnotations(BaseModel):
    model_config = ConfigDict(extra="ignore")

    description: str = ""
    summary: str = ""


class AlertItem(BaseModel):
    model_config = ConfigDict(extra="ignore")

    annotations: AlertAnnotations = Field(default_factory=AlertAnnotations)
    status: str = ""
    labels: dict[str, Any] = Field(default_factory=dict)


class CommonLabels(BaseModel):
    model_config = ConfigDict(extra="ignore")

    notify: str = ""


class AlertmanagerDeliverRequest(BaseModel):
    """Compatible with Alertmanager webhook payloads and legacy legacy IM webhook /im/deliver."""

    model_config = ConfigDict(extra="ignore")

    alerts: list[AlertItem] = Field(default_factory=list)
    commonLabels: CommonLabels = Field(default_factory=CommonLabels)


class ImNotifyRequest(BaseModel):
    """Compatible with legacy legacy IM webhook /im/notify payloads."""

    model_config = ConfigDict(extra="ignore")

    notify: str = Field(min_length=1, max_length=4096)
    description: str = Field(min_length=1, max_length=65536)
    prepend_timestamp: bool = True


@dataclass(frozen=True)
class ImNotifySettings:
    url: str
    api_key: str
    proxy: str | None
    msg_type: str
    verify_tls: bool
    timeout_seconds: float
    max_retries: int
    timezone: str


def normalize_proxy_url(raw_proxy: str) -> str | None:
    """Accept both `http://host:port` and legacy `host:port` forms."""
    cleaned = (raw_proxy or "").strip()
    if not cleaned:
        return None
    if "://" not in cleaned:
        cleaned = f"http://{cleaned}"
    parsed = urlsplit(cleaned)
    if parsed.scheme.lower() not in {"http", "https", "socks5", "socks5h"} or not parsed.netloc:
        raise ImNotifyConfigError("GATEWAY_IM_PROXY 格式无效，请使用 host:port 或 http(s)://host:port")
    return cleaned


def resolve_im_notify_settings(cfg: GatewayConfig) -> ImNotifySettings | None:
    """Resolve 企业 IM settings from GatewayConfig; returns None when unconfigured."""
    url = (cfg.im_webhook_url or "").strip()
    api_key = (cfg.im_api_key or "").strip()
    if not url or not api_key:
        return None
    parsed = urlsplit(url)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        raise ImNotifyConfigError("GATEWAY_IM_WEBHOOK_URL 格式无效，必须为 http:// 或 https:// 地址")
    return ImNotifySettings(
        url=url,
        api_key=api_key,
        proxy=normalize_proxy_url(cfg.im_proxy),
        msg_type=(cfg.im_msg_type or "1").strip() or "1",
        verify_tls=bool(cfg.im_verify_tls),
        timeout_seconds=max(1.0, min(60.0, float(cfg.im_timeout_seconds))),
        max_retries=max(0, min(5, int(cfg.im_max_retries))),
        timezone=(cfg.im_timezone or "Asia/Shanghai").strip() or "Asia/Shanghai",
    )


def sanitize_im_notify_text(text: str, *, api_key: str = "", proxy: str | None = None) -> str:
    """Ensure API keys and proxy credentials never leak into responses or logs."""
    cleaned = str(text or "")
    if api_key:
        cleaned = cleaned.replace(api_key, "***")
    if proxy:
        cleaned = _PROXY_AUTH_RE.sub(r"\1://***@", cleaned)
    return cleaned


def decode_im_notify_response(raw: bytes) -> str:
    """Decode UTF-8 response safely and unescape ASCII `\\uXXXX` payloads without mojibake."""
    text = raw.decode("utf-8", errors="replace")
    if not _UNICODE_ESC_RE.search(text):
        return text
    try:
        parsed = json.loads(text)
    except ValueError:
        if text.isascii():
            try:
                return raw.decode("unicode_escape")
            except UnicodeDecodeError:
                return text
        return text
    if isinstance(parsed, (dict, list)):
        return json.dumps(parsed, ensure_ascii=False)
    if isinstance(parsed, str):
        return parsed
    return text


def format_local_timestamp(tz_name: str = "Asia/Shanghai") -> str:
    from .writeback_stats import _resolve_tz_obj

    tz, _ = _resolve_tz_obj(tz_name)
    return datetime.now(tz).strftime("%Y-%m-%d %H:%M:%S")


class ImNotifyClient:
    """Async 企业 IM gateway client with bounded retry, per-client TLS/proxy isolation, and redaction."""

    def __init__(
        self,
        cfg: GatewayConfig,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        retry_backoff_seconds: float = 0.3,
    ) -> None:
        self._cfg = cfg
        self._transport = transport
        self._retry_backoff_seconds = max(0.0, float(retry_backoff_seconds))

    def is_configured(self) -> bool:
        return bool((self._cfg.im_webhook_url or "").strip() and (self._cfg.im_api_key or "").strip())

    def _require_settings(self) -> ImNotifySettings:
        settings = resolve_im_notify_settings(self._cfg)
        if settings is None:
            raise ImNotifyConfigError(
                "企业 IM 推送尚未配置，请在 gateway.env 中设置 GATEWAY_IM_WEBHOOK_URL 和 GATEWAY_IM_API_KEY"
            )
        return settings

    def build_client_kwargs(self, settings: ImNotifySettings) -> dict[str, Any]:
        client_kwargs: dict[str, Any] = {
            "verify": settings.verify_tls,
            "timeout": httpx.Timeout(settings.timeout_seconds),
            "trust_env": False,
        }
        if self._transport is not None:
            client_kwargs["transport"] = self._transport
        elif settings.proxy:
            client_kwargs["proxy"] = settings.proxy
        return client_kwargs

    async def send_message(
        self,
        *,
        notify: str,
        description: str,
        prepend_timestamp: bool = True,
    ) -> str:
        settings = self._require_settings()
        userids = (notify or "").strip()
        desc = (description or "").strip()
        if not userids:
            raise ValueError("notify 不能为空")
        if not desc:
            raise ValueError("description 不能为空")

        content = f"{format_local_timestamp(settings.timezone)} {desc}" if prepend_timestamp else desc
        form_data = {
            "apikey": settings.api_key,
            "userids": userids,
            "content": content,
            "type": settings.msg_type,
        }
        headers = {"Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"}
        client_kwargs = self.build_client_kwargs(settings)

        last_err = "未知错误"
        attempts = settings.max_retries + 1
        async with httpx.AsyncClient(**client_kwargs) as client:
            for attempt in range(attempts):
                try:
                    resp = await client.post(settings.url, data=form_data, headers=headers)
                except (httpx.TimeoutException, httpx.TransportError) as exc:
                    last_err = sanitize_im_notify_text(
                        f"{type(exc).__name__}: {exc}",
                        api_key=settings.api_key,
                        proxy=settings.proxy,
                    )
                    logger.warning(
                        "im_notify send transport error attempt=%d/%d err=%s",
                        attempt + 1,
                        attempts,
                        last_err[:200],
                    )
                    if attempt + 1 < attempts and self._retry_backoff_seconds > 0:
                        await asyncio.sleep(self._retry_backoff_seconds * (2**attempt))
                    continue

                decoded = sanitize_im_notify_text(
                    decode_im_notify_response(resp.content),
                    api_key=settings.api_key,
                    proxy=settings.proxy,
                )
                if 200 <= resp.status_code < 300:
                    return decoded

                last_err = f"HTTP {resp.status_code}: {decoded[:200]}"
                logger.warning(
                    "im_notify send http error attempt=%d/%d status=%d",
                    attempt + 1,
                    attempts,
                    resp.status_code,
                )
                if resp.status_code in _RETRYABLE_STATUS_CODES and attempt + 1 < attempts:
                    if self._retry_backoff_seconds > 0:
                        await asyncio.sleep(self._retry_backoff_seconds * (2**attempt))
                    continue
                raise ImNotifyDeliveryError(f"企业 IM网关返回异常状态: {last_err}", status_code=502)

        raise ImNotifyDeliveryError(f"企业 IM网关推送失败（已重试 {settings.max_retries} 次）: {last_err}", status_code=502)

    async def deliver_alertmanager(self, payload: AlertmanagerDeliverRequest) -> dict[str, Any]:
        # Validate configuration upfront so unconfigured relays fail fast with 503 even on empty/resolved hooks.
        self._require_settings()

        results: list[dict[str, Any]] = []
        errors: list[dict[str, Any]] = []
        skipped = 0
        default_notify = (payload.commonLabels.notify or "").strip()

        for idx, alert in enumerate(payload.alerts):
            if (alert.status or "").strip().lower() != "firing":
                skipped += 1
                continue

            raw_label_notify = alert.labels.get("notify") if isinstance(alert.labels, dict) else ""
            target_notify = str(raw_label_notify or "").strip() or default_notify
            message = (alert.annotations.description or "").strip() or (alert.annotations.summary or "").strip()
            if not target_notify or not message:
                skipped += 1
                logger.warning("im_notify deliver skipped firing alert index=%d due to missing notify/description", idx)
                continue

            try:
                upstream_resp = await self.send_message(notify=target_notify, description=message)
                results.append({"index": idx, "notify": target_notify, "response": upstream_resp})
            except ImNotifyDeliveryError as exc:
                errors.append({"index": idx, "notify": target_notify, "error": str(exc)})

        if not results and errors:
            raise ImNotifyDeliveryError(errors[0]["error"], status_code=502)

        return {
            "ok": len(errors) == 0,
            "sent": len(results),
            "failed": len(errors),
            "skipped": skipped,
            "results": results,
            "errors": errors,
        }
