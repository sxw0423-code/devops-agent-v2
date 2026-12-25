"""Async HTTP client for the standalone WPS workbook fetcher service."""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
from typing import Any
from urllib.parse import unquote, urlsplit

import httpx

from app.infra.audit import validate_outbound_url

DEFAULT_EXPORT_STEPS = "xy:96,20>xy:115,149"
DEFAULT_LOGIN_URL_KEYWORDS = ("/account/login",)
MAX_XLSX_BYTES = 30 * 1024 * 1024
ZIP_MAGIC = b"PK\x03\x04"


class WpsFetchError(RuntimeError):
    """Safe, credential-free fetch failure with a stable machine-readable code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class WpsFetchConfig:
    doc_url: str
    sso_username: str = ""
    sso_password: str = field(default="", repr=False)
    export_steps: str = DEFAULT_EXPORT_STEPS
    ignore_https_errors: bool = False
    login_url_keywords: tuple[str, ...] = DEFAULT_LOGIN_URL_KEYWORDS
    username_selector: str = ""
    password_selector: str = ""
    submit_selector: str = ""
    allowed_download_hosts: tuple[str, ...] = ()
    timeout_seconds: int = 180
    page_settle_seconds: float = 8.0


@dataclass
class WpsFetchResult:
    content: bytes = field(repr=False)
    file_name: str
    sha256: str
    size: int
    logged_in: bool
    steps_log: list[str] = field(default_factory=list)


def validate_xlsx_bytes(content: bytes) -> str:
    if len(content) > MAX_XLSX_BYTES:
        raise WpsFetchError("file_too_large", f"导出文件超过 {MAX_XLSX_BYTES // 1024 // 1024} MB 上限")
    if not content.startswith(ZIP_MAGIC):
        raise WpsFetchError("invalid_file", "下载内容不是合法的 .xlsx（ZIP 魔数校验失败，可能被重定向到登录页）")
    return hashlib.sha256(content).hexdigest()


def _redact(msg: str, *secrets: str) -> str:
    for secret in secrets:
        if secret:
            msg = msg.replace(secret, "***")
    return msg


def _fetcher_base_url(fetcher_url: str) -> str:
    raw = (fetcher_url or "").strip()
    try:
        parsed = urlsplit(raw)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("invalid fetcher URL")
        parsed.port
    except ValueError as exc:
        raise WpsFetchError("fetcher_unconfigured", "WPS_FETCHER_URL 格式不合法") from exc
    return raw.rstrip("/")


async def fetch_wps_workbook_async(
    cfg: WpsFetchConfig,
    *,
    fetcher_url: str = "",
    fetcher_token: str = "",
    request_timeout_seconds: int = 210,
    verify_tls: bool = True,
    http_client: httpx.AsyncClient | None = None,
) -> WpsFetchResult:
    try:
        validate_outbound_url(cfg.doc_url, allow_http=True)
    except ValueError as exc:
        raise WpsFetchError("invalid_url", f"WPS 文档链接不合法: {exc}") from exc

    if not (fetcher_url or "").strip():
        raise WpsFetchError(
            "fetcher_unconfigured",
            "未配置独立 WPS 抓取服务（WPS_FETCHER_URL），请在 deploy.env 配置后重试或改用手工上传",
        )
    base_url = _fetcher_base_url(fetcher_url)
    headers = {}
    if fetcher_token.strip():
        headers["Authorization"] = f"Bearer {fetcher_token.strip()}"
    payload = {
        "doc_url": cfg.doc_url,
        "sso_username": cfg.sso_username,
        "sso_password": cfg.sso_password,
        "export_steps": cfg.export_steps,
        "ignore_https_errors": cfg.ignore_https_errors,
        "login_url_keywords": list(cfg.login_url_keywords),
        "username_selector": cfg.username_selector,
        "password_selector": cfg.password_selector,
        "submit_selector": cfg.submit_selector,
        "allowed_download_hosts": list(cfg.allowed_download_hosts),
        "timeout_seconds": cfg.timeout_seconds,
        "page_settle_seconds": cfg.page_settle_seconds,
    }
    url = f"{base_url}/v1/fetch"
    try:
        if http_client is not None:
            resp = await http_client.post(url, json=payload, headers=headers)
        else:
            async with httpx.AsyncClient(
                verify=verify_tls,
                trust_env=False,
                timeout=httpx.Timeout(max(30, request_timeout_seconds), connect=10.0),
            ) as client:
                resp = await client.post(url, json=payload, headers=headers)
    except httpx.TimeoutException as exc:
        raise WpsFetchError("fetcher_timeout", "调用独立 WPS 抓取服务超时，请稍后重试或改用手工上传") from exc
    except httpx.HTTPError as exc:
        raise WpsFetchError("fetcher_unreachable", "无法连接独立 WPS 抓取服务，请检查服务运行状态") from exc

    if resp.status_code in (401, 403):
        raise WpsFetchError("fetcher_auth_failed", "独立 WPS 抓取服务鉴权失败，请核对 WPS_FETCHER_TOKEN")
    if resp.status_code == 504:
        raise WpsFetchError("fetcher_timeout", "独立 WPS 抓取服务拉取超时")
    if resp.status_code != 200:
        data: Any = None
        try:
            data = resp.json()
        except ValueError:
            pass
        if isinstance(data, dict) and data.get("error_code"):
            error_code = data["error_code"]
            message = data.get("message")
            raise WpsFetchError(
                str(error_code)[:64],
                _redact(str(message or error_code), cfg.sso_password, fetcher_token)[:400],
            )
        raise WpsFetchError("fetcher_error", f"独立 WPS 抓取服务异常（HTTP {resp.status_code}）")

    sha256 = validate_xlsx_bytes(resp.content)
    hdr_sha = resp.headers.get("X-WPS-SHA256")
    if hdr_sha is not None and hdr_sha.lower() != sha256:
        raise WpsFetchError("checksum_mismatch", "抓取服务返回的表格校验和不一致")
    file_name = unquote(resp.headers.get("X-WPS-File-Name", "")) or "release_plan.xlsx"
    logged_in = resp.headers.get("X-WPS-Logged-In") == "true"
    steps_log: list[str] = []
    raw_steps = resp.headers.get("X-WPS-Steps-Log", "")
    if raw_steps:
        try:
            parsed_steps = json.loads(unquote(raw_steps))
            if isinstance(parsed_steps, list):
                steps_log = [str(step) for step in parsed_steps]
        except (TypeError, ValueError):
            pass
    return WpsFetchResult(
        content=resp.content,
        file_name=file_name,
        sha256=sha256,
        size=len(resp.content),
        logged_in=logged_in,
        steps_log=steps_log,
    )


async def probe_wps_fetcher_health(
    *,
    fetcher_url: str,
    timeout_seconds: float = 2.5,
    verify_tls: bool = True,
    http_client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    if not (fetcher_url or "").strip():
        return {
            "configured": False,
            "reachable": False,
            "browser_ready": False,
            "status": "unconfigured",
            "detail": "未配置 WPS_FETCHER_URL",
        }
    try:
        base_url = _fetcher_base_url(fetcher_url)
    except WpsFetchError:
        return {
            "configured": False,
            "reachable": False,
            "browser_ready": False,
            "status": "unconfigured",
            "detail": "WPS_FETCHER_URL 格式无效",
        }

    unreachable = {
        "configured": True,
        "reachable": False,
        "browser_ready": False,
        "status": "unreachable",
        "detail": "无法连接抓取服务",
    }
    try:
        if http_client is not None:
            resp = await http_client.get(f"{base_url}/healthz")
        else:
            async with httpx.AsyncClient(verify=verify_tls, trust_env=False, timeout=timeout_seconds) as client:
                resp = await client.get(f"{base_url}/healthz")
        data = resp.json() if resp.status_code == 200 else {}
        if not isinstance(data, dict) or data.get("ok") is not True:
            return unreachable
        if data.get("browser_ready") is True:
            return {
                "configured": True,
                "reachable": True,
                "browser_ready": True,
                "status": "ready",
                "detail": "抓取服务就绪",
            }
        return {
            "configured": True,
            "reachable": True,
            "browser_ready": False,
            "status": "degraded",
            "detail": "抓取服务在线但未检测到可用 Chromium",
        }
    except (httpx.HTTPError, ValueError):
        return unreachable
