from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
import hmac
import json
import os

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, ValidationError
from urllib.parse import quote

from . import SERVICE_VERSION
from .cdp_client import find_browser_executable
from .fetcher import (
    DEFAULT_EXPORT_STEPS,
    DEFAULT_LOGIN_URL_KEYWORDS,
    WpsFetchConfig,
    WpsFetchError,
    WpsFetchResult,
    fetch_wps_workbook_async,
)

XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


class FetchRequest(BaseModel):
    doc_url: str
    sso_username: str = ""
    sso_password: str = Field(default="", repr=False)
    export_steps: str = DEFAULT_EXPORT_STEPS
    ignore_https_errors: bool = False
    login_url_keywords: list[str] = Field(default_factory=lambda: list(DEFAULT_LOGIN_URL_KEYWORDS))
    username_selector: str = ""
    password_selector: str = ""
    submit_selector: str = ""
    allowed_download_hosts: list[str] = Field(default_factory=list)
    timeout_seconds: int = 180
    page_settle_seconds: float = 8.0


def _error(status_code: int, error_code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"ok": False, "error_code": error_code, "message": message})


def _redact(message: str, *sensitive_values: str) -> str:
    for value in sensitive_values:
        if value:
            message = message.replace(value, "***")
    return message


def create_app(
    *,
    env: str | None = None,
    token: str | None = None,
    max_timeout_seconds: int | None = None,
    browser_path: str | None = None,
    fetcher_fn: Callable[..., Awaitable[WpsFetchResult]] | None = None,
    browser_probe_fn: Callable[[str], str] | None = None,
) -> FastAPI:
    effective_env = env if env is not None else os.environ.get("WPS_FETCHER_ENV", "development")
    effective_token = (token if token is not None else os.environ.get("WPS_FETCHER_TOKEN", "")).strip()
    if effective_env.lower() == "production" and len(effective_token) < 16:
        raise RuntimeError("WPS_FETCHER_TOKEN (>= 16 chars) is required in production")

    try:
        env_max_timeout = int(os.environ.get("WPS_FETCHER_MAX_TIMEOUT_SECONDS", "300"))
    except ValueError:
        env_max_timeout = 300
    configured_max_timeout = max_timeout_seconds if max_timeout_seconds is not None else env_max_timeout
    effective_max_timeout = max(30, min(600, configured_max_timeout))
    effective_browser_path = (
        browser_path if browser_path is not None else os.environ.get("WPS_FETCHER_BROWSER_PATH", "")
    )
    effective_fetcher = fetcher_fn or fetch_wps_workbook_async
    browser_probe = browser_probe_fn or find_browser_executable

    app = FastAPI(title="wps-fetcher", version=SERVICE_VERSION)

    @app.get("/healthz")
    async def healthz() -> dict[str, object]:
        try:
            browser_probe(effective_browser_path)
            browser_ready = True
        except Exception:  # noqa: BLE001
            browser_ready = False
        return {
            "ok": True,
            "service": "wps-fetcher",
            "browser_ready": browser_ready,
            "version": SERVICE_VERSION,
        }

    @app.post("/v1/fetch")
    async def fetch(request: Request) -> Response:
        if not effective_token:
            return _error(503, "fetcher_token_unconfigured", "抓取服务未配置 WPS_FETCHER_TOKEN")
        expected = f"Bearer {effective_token}".encode("utf-8")
        supplied = request.headers.get("Authorization", "").encode("utf-8")
        if not hmac.compare_digest(supplied, expected):
            return _error(401, "unauthorized", "无效的抓取服务鉴权令牌")

        try:
            raw_body = await request.json()
            payload = FetchRequest.model_validate(raw_body)
        except (ValueError, ValidationError):
            return _error(422, "invalid_request", "请求参数不合法")

        cfg = WpsFetchConfig(
            doc_url=payload.doc_url,
            sso_username=payload.sso_username,
            sso_password=payload.sso_password,
            export_steps=payload.export_steps,
            ignore_https_errors=payload.ignore_https_errors,
            browser_path=effective_browser_path,
            login_url_keywords=tuple(payload.login_url_keywords),
            username_selector=payload.username_selector,
            password_selector=payload.password_selector,
            submit_selector=payload.submit_selector,
            allowed_download_hosts=tuple(payload.allowed_download_hosts),
            timeout_seconds=max(30, min(payload.timeout_seconds, effective_max_timeout)),
            page_settle_seconds=max(0.5, min(payload.page_settle_seconds, 20.0)),
        )
        try:
            res = await effective_fetcher(cfg)
        except FileNotFoundError:
            return _error(503, "browser_unavailable", "抓取服务未检测到可用 Chromium 浏览器")
        except WpsFetchError as exc:
            safe_msg = _redact(str(exc), payload.sso_password, effective_token)
            return _error(422, exc.code, safe_msg)
        except (asyncio.TimeoutError, TimeoutError):
            return _error(504, "fetch_timeout", "无头浏览器拉取超时")

        return Response(
            content=res.content,
            media_type=XLSX_MEDIA_TYPE,
            headers={
                "X-WPS-File-Name": quote(res.file_name, safe=""),
                "X-WPS-SHA256": res.sha256,
                "X-WPS-Size": str(res.size),
                "X-WPS-Logged-In": "true" if res.logged_in else "false",
                "X-WPS-Steps-Log": quote(json.dumps(res.steps_log[:30], ensure_ascii=False), safe=""),
            },
        )

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        app,
        host=os.environ.get("WPS_FETCHER_HOST", "0.0.0.0"),
        port=int(os.environ.get("WPS_FETCHER_PORT", "8090")),
    )
