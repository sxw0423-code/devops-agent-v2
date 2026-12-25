"""Tests for 企业 IM alert relay embedded in ElastAlert Gateway V2."""
from __future__ import annotations

from pathlib import Path
import re
from urllib.parse import parse_qs

import httpx
import pytest

from elastalert_gateway_v2.app import create_gateway_app
from elastalert_gateway_v2.config import GatewayConfig
from elastalert_gateway_v2.im_notify import ImNotifyClient, decode_im_notify_response, normalize_proxy_url, resolve_im_notify_settings

TOKEN = "unit-test-shared-gateway-token-2026"
FAKE_API_KEY = "unit-test-im_notify-secret-key-xyz"
FAKE_IM_URL = "http://im-gateway.mock.local/im-gateway/api/v1/multinotify"


def _make_cfg(tmp_path: Path, **overrides) -> GatewayConfig:
    rules_dir = tmp_path / "rules"
    backup_dir = tmp_path / "backups"
    rules_dir.mkdir(parents=True, exist_ok=True)
    backup_dir.mkdir(parents=True, exist_ok=True)
    base = dict(
        token=TOKEN,
        rules_dir=rules_dir,
        backup_dir=backup_dir,
        im_webhook_url=FAKE_IM_URL,
        im_api_key=FAKE_API_KEY,
        im_max_retries=2,
    )
    base.update(overrides)
    return GatewayConfig(**base)


def test_im_notify_config_from_env_and_proxy_normalization(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GATEWAY_TOKEN", TOKEN)
    monkeypatch.setenv("GATEWAY_RULES_DIR", str(tmp_path / "rules"))
    monkeypatch.setenv("GATEWAY_BACKUP_DIR", str(tmp_path / "backups"))
    monkeypatch.setenv("GATEWAY_IM_WEBHOOK_URL", FAKE_IM_URL)
    monkeypatch.setenv("GATEWAY_IM_API_KEY", FAKE_API_KEY)
    monkeypatch.setenv("GATEWAY_IM_PROXY", "10.1.2.3:8080")
    monkeypatch.setenv("GATEWAY_IM_MSG_TYPE", "2")
    monkeypatch.setenv("GATEWAY_IM_VERIFY_TLS", "false")
    monkeypatch.setenv("GATEWAY_IM_TIMEOUT_SECONDS", "999")
    monkeypatch.setenv("GATEWAY_IM_MAX_RETRIES", "99")
    monkeypatch.setenv("GATEWAY_IM_TIMEZONE", "Asia/Shanghai")

    cfg = GatewayConfig.from_env()
    settings = resolve_im_notify_settings(cfg)
    assert settings is not None
    assert settings.url == FAKE_IM_URL
    assert settings.api_key == FAKE_API_KEY
    assert settings.proxy == "http://10.1.2.3:8080"
    assert settings.msg_type == "2"
    assert settings.verify_tls is False
    assert settings.timeout_seconds == 60.0
    assert settings.max_retries == 5

    kwargs = ImNotifyClient(cfg).build_client_kwargs(settings)
    assert kwargs["proxy"] == "http://10.1.2.3:8080"
    assert kwargs["verify"] is False
    assert kwargs["trust_env"] is False

    assert normalize_proxy_url("") is None
    assert normalize_proxy_url("https://proxy.local:8443") == "https://proxy.local:8443"


def test_decode_im_notify_response_handles_utf8_and_unicode_escapes() -> None:
    assert decode_im_notify_response('{"code":"0","msg":"\\u53d1\\u9001\\u6210\\u529f"}'.encode("ascii")) == (
        '{"code": "0", "msg": "发送成功"}'
    )
    assert decode_im_notify_response('{"code":"0","msg":"原生中文正常"}'.encode("utf-8")) == (
        '{"code":"0","msg":"原生中文正常"}'
    )


async def test_im_notify_unconfigured_returns_503_without_blocking_gateway(tmp_path: Path) -> None:
    cfg = _make_cfg(tmp_path, im_webhook_url="", im_api_key="")
    app = create_gateway_app(cfg, im_retry_backoff=0)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        r1 = await client.post("/im/notify", json={"notify": "u001", "description": "test"})
        r2 = await client.post("/im/deliver", json={"alerts": [], "commonLabels": {"notify": "u001"}})
        assert r1.status_code == 503
        assert r2.status_code == 503


async def test_im_notify_notify_no_extra_auth_and_bypasses_platform_ip_allowlist(tmp_path: Path) -> None:
    captured: list[dict[str, list[str]]] = []

    def _mock_im_notify(req: httpx.Request) -> httpx.Response:
        assert str(req.url) == FAKE_IM_URL
        assert "application/x-www-form-urlencoded" in req.headers.get("content-type", "")
        captured.append(parse_qs(req.content.decode("utf-8")))
        return httpx.Response(200, content=b'{"code":"0","msg":"\\u6210\\u529f"}')

    # Even with platform IP allowlist set, /im/* requires no extra auth while /v2/* remains guarded.
    cfg = _make_cfg(tmp_path, allowed_ips={"10.99.99.99"})
    app = create_gateway_app(cfg, im_transport=httpx.MockTransport(_mock_im_notify), im_retry_backoff=0)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        assert (await client.get("/v2/health")).status_code == 403

        resp = await client.post(
            "/im/notify",
            json={"notify": "user_a,user_b", "description": "支付接口耗时飙升"},
        )
        assert resp.status_code == 200
        assert resp.headers["content-type"].startswith("text/plain")
        assert "成功" in resp.text
        assert FAKE_API_KEY not in resp.text

        assert len(captured) == 1
        form = captured[0]
        assert form["apikey"] == [FAKE_API_KEY]
        assert form["userids"] == ["user_a,user_b"]
        assert form["type"] == ["1"]
        assert re.match(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} 支付接口耗时飙升$", form["content"][0])

        # prepend_timestamp=False preserves exact multi-line report header
        resp_raw = await client.post(
            "/im/notify",
            json={"notify": "user_a", "description": "【订单中心】2026-12-06数据统计\n客票:10", "prepend_timestamp": False},
        )
        assert resp_raw.status_code == 200
        assert captured[1]["content"] == ["【订单中心】2026-12-06数据统计\n客票:10"]

        bad = await client.post("/im/notify", json={"notify": "   ", "description": "hello"})
        assert bad.status_code == 422


async def test_im_notify_deliver_alertmanager_multi_alert_and_partial_failure(tmp_path: Path) -> None:
    sent_calls: list[dict[str, str]] = []

    def _mock_im_notify(req: httpx.Request) -> httpx.Response:
        form = {k: v[0] for k, v in parse_qs(req.content.decode("utf-8")).items()}
        sent_calls.append(form)
        if form["userids"] == "fail_user":
            return httpx.Response(400, text=f"bad request apikey={FAKE_API_KEY}")
        return httpx.Response(200, text='{"code":"0","msg":"ok"}')

    cfg = _make_cfg(tmp_path)
    app = create_gateway_app(cfg, im_transport=httpx.MockTransport(_mock_im_notify), im_retry_backoff=0)

    payload = {
        "receiver": "im-webhook",
        "status": "firing",
        "commonLabels": {"notify": "default_ops", "severity": "critical"},
        "alerts": [
            {"status": "resolved", "annotations": {"description": "已恢复告警", "summary": "ok"}},
            {"status": "firing", "annotations": {"description": "核心交易超时", "summary": "timeout"}},
            {
                "status": "firing",
                "labels": {"notify": "override_ops"},
                "annotations": {"description": "", "summary": "仅包含 summary 的告警"},
            },
            {
                "status": "firing",
                "labels": {"notify": "fail_user"},
                "annotations": {"description": "触发下游 400 的告警"},
            },
        ],
    }

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        r = await client.post("/im/deliver", json=payload)
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is False
        assert body["sent"] == 2
        assert body["failed"] == 1
        assert body["skipped"] == 1
        assert FAKE_API_KEY not in r.text
        assert [c["userids"] for c in sent_calls] == ["default_ops", "override_ops", "fail_user"]
        assert "仅包含 summary 的告警" in sent_calls[1]["content"]

        # Empty or resolved-only webhook returns 200 without invoking upstream
        before_count = len(sent_calls)
        r_empty = await client.post("/im/deliver", json={"alerts": [{"status": "resolved"}]})
        assert r_empty.status_code == 200
        assert r_empty.json()["sent"] == 0
        assert len(sent_calls) == before_count


async def test_im_notify_bounded_retry_and_secret_redaction(tmp_path: Path) -> None:
    attempts = {"count": 0}

    def _flaky_then_ok(req: httpx.Request) -> httpx.Response:
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise httpx.ConnectTimeout("timeout")
        if attempts["count"] == 2:
            return httpx.Response(503, text="upstream busy")
        return httpx.Response(200, text="delivered")

    cfg = _make_cfg(tmp_path, im_max_retries=2)
    app = create_gateway_app(cfg, im_transport=httpx.MockTransport(_flaky_then_ok), im_retry_backoff=0)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        r = await client.post("/im/notify", json={"notify": "u001", "description": "retry check"})
        assert r.status_code == 200
        assert r.text == "delivered"
        assert attempts["count"] == 3

    # Non-retryable 400 fails immediately without retrying and never leaks api_key
    bad_attempts = {"count": 0}

    def _always_400(req: httpx.Request) -> httpx.Response:
        bad_attempts["count"] += 1
        return httpx.Response(400, text=f"invalid key {FAKE_API_KEY}")

    app2 = create_gateway_app(cfg, im_transport=httpx.MockTransport(_always_400), im_retry_backoff=0)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app2), base_url="http://gw") as client:
        r2 = await client.post("/im/notify", json={"notify": "u001", "description": "fail check"})
        assert r2.status_code == 502
        assert bad_attempts["count"] == 1
        assert FAKE_API_KEY not in r2.text
