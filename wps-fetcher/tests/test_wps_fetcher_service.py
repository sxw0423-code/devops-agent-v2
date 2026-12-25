from __future__ import annotations

import asyncio
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import threading
from typing import Any
from urllib.parse import parse_qs, unquote

import httpx
from openpyxl import Workbook
import pytest

from wps_fetcher_service import SERVICE_VERSION
from wps_fetcher_service.app import create_app
from wps_fetcher_service.cdp_client import find_browser_executable
from wps_fetcher_service.fetcher import (
    WpsFetchConfig,
    WpsFetchError,
    WpsFetchResult,
    _build_browser_env,
    fetch_wps_workbook,
)

TOKEN = "0123456789abcdef"
PASSWORD = "SuperSecret!Pass"


def _build_release_xlsx(rows: list[list[Any]], *, merges: list[str] | None = None, sheet_name: str = "需求+版本计划") -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = sheet_name
    headers = [""] * 21
    headers[0] = "需求名称"
    headers[1] = "需求编号"
    headers[3] = "开发负责人"
    headers[4] = "需求状态"
    headers[14] = "系统名称"
    headers[15] = "变更摘要"
    headers[16] = "开发点"
    headers[17] = "版本状态"
    headers[18] = "涉及模块及DP"
    headers[20] = "发版时间"
    ws.append(headers)
    for r in rows:
        padded = list(r) + [""] * max(0, 21 - len(r))
        ws.append(padded[:21])
    for rng in merges or []:
        ws.merge_cells(rng)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _row(
    *,
    req_name: str = "新增主渠道App回调通道",
    req_code: str = "REQ-1001",
    owner: str = "张三",
    req_status: str = "开发中",
    system_name: str = "订单中心系统",
    change_summary: str = "新增容器模块 ETICKET_GW 与 Redis 缓存集群对接",
    dev_points: str = "新增 DP_GW",
    version_status: str = "待发版",
    modules_dp: str = "ETICKET_GW / DP-01",
    release_date: Any = "2026-12-09",
) -> list[Any]:
    r = [""] * 21
    r[0] = req_name
    r[1] = req_code
    r[3] = owner
    r[4] = req_status
    r[14] = system_name
    r[15] = change_summary
    r[16] = dev_points
    r[17] = version_status
    r[18] = modules_dp
    r[20] = release_date
    return r


async def _unexpected_fetch(_cfg: WpsFetchConfig) -> WpsFetchResult:
    raise AssertionError("fetcher should not be called")


def _client(app: Any) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test")


async def test_healthz_browser_ready() -> None:
    probed_paths: list[str] = []

    def probe(path: str) -> str:
        probed_paths.append(path)
        return "/private/browser/path"

    app = create_app(token=TOKEN, browser_path="/configured/browser", browser_probe_fn=probe)
    async with _client(app) as client:
        response = await client.get("/healthz")

    assert response.status_code == 200
    assert response.json() == {
        "ok": True,
        "service": "wps-fetcher",
        "browser_ready": True,
        "version": SERVICE_VERSION,
    }
    assert probed_paths == ["/configured/browser"]
    assert "/private/browser/path" not in response.text
    assert TOKEN not in response.text


async def test_healthz_browser_failure_does_not_leak_path() -> None:
    def probe(_path: str) -> str:
        raise RuntimeError("/private/browser/path is missing")

    app = create_app(browser_probe_fn=probe)
    async with _client(app) as client:
        response = await client.get("/healthz")

    assert response.status_code == 200
    assert response.json()["browser_ready"] is False
    assert "/private/browser/path" not in response.text


def test_production_token_redline() -> None:
    with pytest.raises(RuntimeError, match="WPS_FETCHER_TOKEN"):
        create_app(env="production", token="short")
    with pytest.raises(RuntimeError, match="WPS_FETCHER_TOKEN"):
        create_app(env="production", token="  short  ")
    assert create_app(env="production", token=TOKEN).title == "wps-fetcher"


async def test_fetch_strips_configured_token() -> None:
    content = b"workbook"

    async def fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
        return WpsFetchResult(
            content=content,
            file_name="release_plan.xlsx",
            sha256=hashlib.sha256(content).hexdigest(),
            size=len(content),
            logged_in=False,
        )

    app = create_app(token=f"  {TOKEN}\r\n", fetcher_fn=fetcher)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={"doc_url": "https://example.com/doc"},
        )

    assert response.status_code == 200
    assert response.content == content


async def test_fetch_rejects_unconfigured_server_token() -> None:
    app = create_app(token="", fetcher_fn=_unexpected_fetch)
    async with _client(app) as client:
        response = await client.post("/v1/fetch", json={"doc_url": "https://example.com/doc"})

    assert response.status_code == 503
    assert response.json() == {
        "ok": False,
        "error_code": "fetcher_token_unconfigured",
        "message": "抓取服务未配置 WPS_FETCHER_TOKEN",
    }


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Authorization": "Bearer wrong-token"},
        {"Authorization": f"Basic {TOKEN}"},
    ],
)
async def test_fetch_rejects_missing_or_wrong_bearer_token(headers: dict[str, str]) -> None:
    app = create_app(token=TOKEN, fetcher_fn=_unexpected_fetch)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            json={"doc_url": "https://example.com/doc"},
            headers=headers,
        )

    assert response.status_code == 401
    assert response.json() == {
        "ok": False,
        "error_code": "unauthorized",
        "message": "无效的抓取服务鉴权令牌",
    }


@pytest.mark.parametrize("body", [b"{}", b"{bad json"])
async def test_fetch_authenticates_before_parsing_body(body: bytes) -> None:
    app = create_app(token=TOKEN, fetcher_fn=_unexpected_fetch)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            content=body,
            headers={"Content-Type": "application/json"},
        )

    assert response.status_code == 401
    assert response.json() == {
        "ok": False,
        "error_code": "unauthorized",
        "message": "无效的抓取服务鉴权令牌",
    }


async def test_fetch_success_roundtrip() -> None:
    content = _build_release_xlsx([_row(owner="张三", system_name="API测试系统")])
    file_name = "建行 发布计划.xlsx"
    steps_log = ["登录完成", *[f"step-{idx}" for idx in range(34)]]
    captured: dict[str, WpsFetchConfig] = {}

    async def fetcher(cfg: WpsFetchConfig) -> WpsFetchResult:
        captured["cfg"] = cfg
        return WpsFetchResult(
            content=content,
            file_name=file_name,
            sha256=hashlib.sha256(content).hexdigest(),
            size=len(content),
            logged_in=True,
            steps_log=steps_log,
        )

    app = create_app(
        token=TOKEN,
        max_timeout_seconds=120,
        browser_path="/configured/browser",
        fetcher_fn=fetcher,
    )
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={
                "doc_url": "https://example.com/doc",
                "sso_username": "svc_user",
                "sso_password": PASSWORD,
                "timeout_seconds": 999,
                "page_settle_seconds": -1,
            },
        )

    assert response.status_code == 200
    assert response.content == content
    assert response.headers["Content-Type"] == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    assert unquote(response.headers["X-WPS-File-Name"]) == file_name
    assert response.headers["X-WPS-SHA256"] == hashlib.sha256(content).hexdigest()
    assert response.headers["X-WPS-Size"] == str(len(content))
    assert response.headers["X-WPS-Logged-In"] == "true"
    assert json.loads(unquote(response.headers["X-WPS-Steps-Log"])) == steps_log[:30]
    assert captured["cfg"].timeout_seconds == 120
    assert captured["cfg"].page_settle_seconds == 0.5
    assert captured["cfg"].browser_path == "/configured/browser"
    assert captured["cfg"].sso_password == PASSWORD


async def test_fetch_wps_error_redacts_credentials() -> None:
    async def fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
        raise WpsFetchError("sso_login_failed", f"登录失败: {PASSWORD}; token={TOKEN}")

    app = create_app(token=TOKEN, fetcher_fn=fetcher)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={"doc_url": "https://example.com/doc", "sso_password": PASSWORD},
        )

    assert response.status_code == 422
    assert response.json()["error_code"] == "sso_login_failed"
    assert PASSWORD not in response.text
    assert TOKEN not in response.text
    assert "***" in response.json()["message"]


async def test_fetch_timeout() -> None:
    async def fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
        raise asyncio.TimeoutError("browser timed out")

    app = create_app(token=TOKEN, fetcher_fn=fetcher)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={"doc_url": "https://example.com/doc"},
        )

    assert response.status_code == 504
    assert response.json() == {"ok": False, "error_code": "fetch_timeout", "message": "无头浏览器拉取超时"}


async def test_fetch_browser_unavailable() -> None:
    async def fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
        raise FileNotFoundError("/private/browser/path")

    app = create_app(token=TOKEN, fetcher_fn=fetcher)
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={"doc_url": "https://example.com/doc"},
        )

    assert response.status_code == 503
    assert response.json() == {
        "ok": False,
        "error_code": "browser_unavailable",
        "message": "抓取服务未检测到可用 Chromium 浏览器",
    }
    assert "/private/browser/path" not in response.text


@pytest.mark.parametrize(
    "doc_url",
    [
        "http://169.254.169.254/latest",
        "file:///etc/passwd",
        "http://user:pass@example.com",
    ],
)
async def test_fetch_rejects_ssrf_and_invalid_urls(doc_url: str) -> None:
    app = create_app(token=TOKEN, browser_path="/missing/browser")
    async with _client(app) as client:
        response = await client.post(
            "/v1/fetch",
            headers={"Authorization": f"Bearer {TOKEN}"},
            json={"doc_url": doc_url, "sso_password": PASSWORD},
        )

    assert response.status_code == 422
    assert response.json()["error_code"] == "invalid_url"
    assert PASSWORD not in response.text


def test_build_browser_env_strips_service_token(tmp_path: Path) -> None:
    env = _build_browser_env(
        tmp_path,
        {
            "WPS_FETCHER_TOKEN": TOKEN,
            "HOME": "/home/service",
            "PATH": "/usr/bin",
        },
    )

    assert "WPS_FETCHER_TOKEN" not in env
    assert env["HOME"] == str(tmp_path)
    assert env["XDG_CONFIG_HOME"] == str(tmp_path / ".config")
    assert env["XDG_CACHE_HOME"] == str(tmp_path / ".cache")
    assert env["PATH"] == "/usr/bin"


def test_wps_fetcher_real_headless_cdp_smoke_and_captcha_abort(tmp_path: Path) -> None:
    try:
        browser_exe = find_browser_executable()
    except FileNotFoundError:
        pytest.skip("No local Chromium/Chrome executable installed for CDP smoke test")

    sample_xlsx = _build_release_xlsx([_row(owner="张三", system_name="CDP测试系统", release_date="2026-12-09")])
    state = {"captcha": False, "logged_in": False}

    class MockWpsHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            if self.path.startswith("/weboffice/l/release-plan"):
                if "session=ok" not in (self.headers.get("Cookie") or ""):
                    self.send_response(302)
                    self.send_header("Location", "/Account/Login?returnUrl=/weboffice/l/release-plan")
                    self.end_headers()
                    return
                html_doc = (
                    "<html><head><title>ReleasePlan</title></head><body>"
                    "<button id='menu-btn' style='position:fixed;left:80px;top:8px;width:32px;height:24px' "
                    "onclick=\"document.getElementById('dl').style.display='block'\">菜单</button>"
                    "<button id='dl' style='display:none;position:fixed;left:95px;top:137px;width:40px;height:24px' "
                    "onclick=\"fetch('/minio/wpsfile/release_plan.xlsx?token=secret_tok').then(r=>r.blob())\">导出</button>"
                    "</body></html>"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html_doc)
                return
            if self.path.startswith("/Account/Login"):
                cap = "<div class='captcha'>请输入图形验证码</div>" if state["captcha"] else ""
                html_login = (
                    f"<html><body><form method='POST' action='/Account/Login'>{cap}"
                    "<input type='text' name='username' /><input type='password' name='password' />"
                    "<button type='submit'>登录</button></form></body></html>"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(html_login)
                return
            if self.path.startswith("/minio/wpsfile/"):
                if "session=ok" not in (self.headers.get("Cookie") or ""):
                    self.send_response(403)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
                self.send_header("Content-Disposition", 'attachment; filename="release_plan_smoke.xlsx"')
                self.end_headers()
                self.wfile.write(sample_xlsx)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            ln = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(ln).decode("utf-8", errors="ignore")
            form = parse_qs(body)
            if form.get("username") == ["svc_user"] and form.get("password") == [PASSWORD]:
                state["logged_in"] = True
                self.send_response(302)
                self.send_header("Set-Cookie", "session=ok; Path=/; HttpOnly")
                self.send_header("Location", "/weboffice/l/release-plan")
                self.end_headers()
                return
            self.send_response(401)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), MockWpsHandler)
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    try:
        port = srv.server_address[1]
        work = tmp_path / "cdp_work"
        work.mkdir()
        res = fetch_wps_workbook(
            WpsFetchConfig(
                doc_url=f"http://127.0.0.1:{port}/weboffice/l/release-plan",
                sso_username="svc_user",
                sso_password=PASSWORD,
                export_steps="xy:96,20>xy:115,149",
                browser_path=browser_exe,
                page_settle_seconds=1.5,
                work_dir=str(work),
            )
        )
        assert res.logged_in is True
        assert state["logged_in"] is True
        assert res.content == sample_xlsx
        assert res.file_name == "release_plan_smoke.xlsx"
        assert list(work.iterdir()) == []

        state["captcha"] = True
        with pytest.raises(WpsFetchError) as exc_info:
            fetch_wps_workbook(
                WpsFetchConfig(
                    doc_url=f"http://127.0.0.1:{port}/weboffice/l/release-plan",
                    sso_username="svc_user",
                    sso_password=PASSWORD,
                    browser_path=browser_exe,
                    page_settle_seconds=1.5,
                    work_dir=str(work),
                )
            )
        assert exc_info.value.code == "captcha_detected"
        assert PASSWORD not in str(exc_info.value)
        assert list(work.iterdir()) == []
    finally:
        srv.shutdown()
        srv.server_close()
