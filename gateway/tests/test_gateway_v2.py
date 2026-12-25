"""Security and functional tests for single-process ElastAlert Gateway V2."""
from __future__ import annotations

import json
import secrets
import time
from pathlib import Path

import httpx
import pytest

from elastalert_gateway_v2.app import create_gateway_app
from elastalert_gateway_v2.config import GatewayConfig
from elastalert_gateway_v2.security import compute_request_signature

TOKEN = "unit-test-shared-gateway-token-2026"

VALID_YAML = """# 支付核心超时告警
name: pay_timeout_alert
type: frequency
index: pay-prod-*
num_events: 5
timeframe:
  minutes: 5
es_host: 10.0.1.9
es_password: SuperSecretPassword123
alert:
  - alertmanager
team: 支付团队
system: 交易核心
"""


def _sign(method: str, path: str, body_dict: dict | None = None, *, nonce: str | None = None) -> tuple[bytes, dict[str, str]]:
    body = json.dumps(body_dict, ensure_ascii=False).encode("utf-8") if body_dict is not None else b""
    ts = str(int(time.time()))
    nc = nonce or secrets.token_hex(12)
    sig = compute_request_signature(token=TOKEN, timestamp=ts, nonce=nc, method=method, path=path, body=body)
    return body, {
        "Content-Type": "application/json",
        "x-gw-timestamp": ts,
        "x-gw-nonce": nc,
        "x-gw-signature": sig,
    }


@pytest.mark.parametrize("action", ["create", "update", "delete"])
def test_apply_stops_before_mutation_if_ledger_cannot_be_written(tmp_path: Path, monkeypatch, action: str) -> None:
    import hashlib

    from elastalert_gateway_v2.service import GatewayService

    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "not-a-directory")
    cfg.rules_dir.mkdir()
    cfg.backup_dir.write_text("unavailable")
    svc = GatewayService(cfg)
    monkeypatch.setattr(svc, "validate", lambda text: {"ok": True})
    rule = cfg.rules_dir / "demo.yaml"
    original = b"name: before\n"
    if action != "create":
        rule.write_bytes(original)
    with pytest.raises(OSError):
        svc.apply_operation(
            action=action, relative_path=rule.name, expected_sha256=hashlib.sha256(original).hexdigest(),
            content="name: after\n" if action != "delete" else None,
            requester="alice", approver="bob", approval_id="demo",
        )
    assert not rule.exists() if action == "create" else rule.read_bytes() == original


def test_delete_and_rollback_preserve_original_bytes(tmp_path: Path) -> None:
    import hashlib

    from elastalert_gateway_v2.service import GatewayService

    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "backups")
    cfg.rules_dir.mkdir()
    svc = GatewayService(cfg)
    rule = cfg.rules_dir / "legacy.yaml"
    original = b"name: demo\n# \xff\n"
    rule.write_bytes(original)
    res = svc.apply_operation(
        action="delete", relative_path=rule.name, expected_sha256=hashlib.sha256(original).hexdigest(),
        content=None, requester="alice", approver="bob", approval_id="demo",
    )
    assert not rule.exists()
    svc.rollback_operation(parent_operation_id=res["operation_id"], actor="bob")
    assert rule.read_bytes() == original


def test_rollback_rejects_lossy_legacy_backup_before_replacing_live_rule(tmp_path: Path) -> None:
    import hashlib

    from elastalert_gateway_v2.security import GatewaySecurityError
    from elastalert_gateway_v2.service import GatewayService

    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "backups")
    cfg.rules_dir.mkdir()
    cfg.backup_dir.mkdir()
    rule = cfg.rules_dir / "demo.yaml"
    original = b"name: before\n# \xff\n"
    published = b"name: after\n"
    rule.write_bytes(published)
    ledger = cfg.backup_dir / "gwop_legacy.json"
    ledger.write_text(json.dumps({
        "normalized_path": rule.name, "pre_existed": True, "rolled_back": False,
        "pre_content_utf8": original.decode("utf-8", errors="replace"),
        "pre_sha256": hashlib.sha256(original).hexdigest(),
        "post_sha256": hashlib.sha256(published).hexdigest(),
    }), encoding="utf-8")
    with pytest.raises(GatewaySecurityError) as err:
        GatewayService(cfg).rollback_operation(parent_operation_id="gwop_legacy", actor="bob")
    assert err.value.status_code == 409 and err.value.code == "backup_hash_mismatch"
    assert rule.read_bytes() == published
    assert not json.loads(ledger.read_text())["rolled_back"]


async def test_gateway_v2_security_and_apply_rollback_cycle(tmp_path: Path) -> None:
    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "backups", allow_self_approval=False)
    cfg.rules_dir.mkdir(parents=True)
    cfg.backup_dir.mkdir(parents=True)
    app = create_gateway_app(cfg)
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://gw") as client:
        # 1. Unsigned request rejected
        assert (await client.get("/v2/health")).status_code == 401

        # 2. Valid signed health + replay block
        _, hdrs = _sign("GET", "/v2/health", nonce="fixed_nonce_123456")
        assert (await client.get("/v2/health", headers=hdrs)).status_code == 200
        assert (await client.get("/v2/health", headers=hdrs)).status_code == 409

        # 3. Dangerous command alert rejected by subprocess validator
        bad_yaml = "name: bad\ntype: any\nindex: logs-*\nalert:\n  - command\ncommand: ['id']\n"
        b_val, h_val = _sign("POST", "/v2/validate", {"content": bad_yaml})
        r_val = await client.post("/v2/validate", content=b_val, headers=h_val)
        assert r_val.status_code == 200 and r_val.json()["ok"] is False

        # 4. Path traversal rejected
        b_esc, h_esc = _sign("POST", "/v2/apply", {"action": "create", "relative_path": "../escape.yaml", "content": VALID_YAML, "requester": "alice", "approver": "bob", "approval_id": "apr_1"})
        assert (await client.post("/v2/apply", content=b_esc, headers=h_esc)).status_code in {403, 422}

        # 5. Self-approval rejected
        b_self, h_self = _sign("POST", "/v2/apply", {"action": "create", "relative_path": "pay/core/timeout.yaml", "content": VALID_YAML, "requester": "alice", "approver": "alice", "approval_id": "apr_2"})
        assert (await client.post("/v2/apply", content=b_self, headers=h_self)).status_code == 403

        # 6. Create rule -> verify disk & redacted inventory sync (no es_password!)
        b_cr, h_cr = _sign("POST", "/v2/apply", {"action": "create", "relative_path": "pay/core/timeout.yaml", "content": VALID_YAML, "requester": "alice", "approver": "bob", "approval_id": "apr_3"})
        r_cr = await client.post("/v2/apply", content=b_cr, headers=h_cr)
        assert r_cr.status_code == 200
        sha1 = r_cr.json()["post_sha256"]

        _, h_inv = _sign("GET", "/v2/inventory/changes")
        inv = (await client.get("/v2/inventory/changes", headers=h_inv)).json()
        assert inv["total_files"] == 1
        assert "SuperSecretPassword123" not in inv["changed_items"][0]["redacted_yaml"]
        assert "[REDACTED]" in inv["changed_items"][0]["redacted_yaml"]

        # 7. CAS mismatch rejected, then valid update + rollback restores exact V1 bytes
        b_bad_cas, h_bad_cas = _sign("POST", "/v2/apply", {"action": "update", "relative_path": "pay/core/timeout.yaml", "expected_sha256": "0" * 64, "content": VALID_YAML.replace("num_events: 5", "num_events: 9"), "requester": "alice", "approver": "bob", "approval_id": "apr_4"})
        assert (await client.post("/v2/apply", content=b_bad_cas, headers=h_bad_cas)).status_code == 409

        # 7b. Updating using redacted_yaml (containing es_password: "[REDACTED]") preserves original disk password
        redacted_patched = inv["changed_items"][0]["redacted_yaml"].replace("num_events: 5", "num_events: 9")
        b_upd, h_upd = _sign("POST", "/v2/apply", {"action": "update", "relative_path": "pay/core/timeout.yaml", "expected_sha256": sha1, "content": redacted_patched, "requester": "alice", "approver": "bob", "approval_id": "apr_5"})
        r_upd = await client.post("/v2/apply", content=b_upd, headers=h_upd)
        assert r_upd.status_code == 200
        op_id = r_upd.json()["operation_id"]
        disk_after = (cfg.rules_dir / "pay/core/timeout.yaml").read_text(encoding="utf-8")
        assert "num_events: 9" in disk_after and "SuperSecretPassword123" in disk_after and "[REDACTED]" not in disk_after

        # Creating a brand-new rule with unresolved [REDACTED] secret must be rejected (422)
        b_unres, h_unres = _sign("POST", "/v2/apply", {"action": "create", "relative_path": "pay/core/new_bad.yaml", "content": redacted_patched, "requester": "alice", "approver": "bob", "approval_id": "apr_6"})
        assert (await client.post("/v2/apply", content=b_unres, headers=h_unres)).status_code == 422

        b_rb, h_rb = _sign("POST", "/v2/rollback", {"parent_operation_id": op_id, "actor": "bob"})
        r_rb = await client.post("/v2/rollback", content=b_rb, headers=h_rb)
        assert r_rb.status_code == 200 and r_rb.json()["restored_sha256"] == sha1
        assert "num_events: 5" in (cfg.rules_dir / "pay/core/timeout.yaml").read_text(encoding="utf-8")



async def test_gateway_v2_writeback_index_daily_stats(tmp_path: Path) -> None:
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    ea_cfg = tmp_path / "config.yaml"
    ea_cfg.write_text(
        "es_host: 10.88.1.9\nes_port: 9200\nuse_ssl: true\nverify_certs: false\nes_username: ea_svc\nes_password: LocalOnlySecret999\nwriteback_index: elastalert_status\n",
        encoding="utf-8",
    )
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    yest = (today - timedelta(days=1)).isoformat()
    today_s = today.isoformat()

    seen_urls: list[str] = []

    def _mock_es(req: httpx.Request) -> httpx.Response:
        seen_urls.append(str(req.url))
        if "_error/_search" in str(req.url):
            return httpx.Response(200, json={
                "aggregations": {"by_rule": {"buckets": [{"key": "pay-timeout", "doc_count": 2}]}},
            })
        return httpx.Response(200, json={
            "hits": {"total": {"value": 11}},
            "aggregations": {
                "by_rule": {
                    "buckets": [
                        {
                            "key": "pay-timeout",
                            "doc_count": 11,
                            "total_sent": {"doc_count": 9},
                            "last_triggered": {"value_as_string": f"{today_s}T09:15:00+08:00"},
                            "by_day": {
                                "buckets": [
                                    {"key_as_string": yest, "doc_count": 7, "sent": {"doc_count": 6}},
                                    {"key_as_string": today_s, "doc_count": 4, "sent": {"doc_count": 3}},
                                ]
                            },
                        }
                    ]
                }
            },
        })

    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "backups", elastalert_config=ea_cfg)
    cfg.rules_dir.mkdir(parents=True)
    cfg.backup_dir.mkdir(parents=True)
    app = create_gateway_app(cfg, es_transport=httpx.MockTransport(_mock_es))

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        _, h_h = _sign("GET", "/v2/health")
        hdata = (await client.get("/v2/health", headers=h_h)).json()
        assert hdata["writeback_configured"] is True and hdata["writeback_index"] == "elastalert_status"

        _, h_st = _sign("GET", "/v2/stats/daily")
        r = await client.get("/v2/stats/daily?days=7&tz=Asia/Shanghai", headers=h_st)
        assert r.status_code == 200
        d = r.json()
        assert "LocalOnlySecret999" not in r.text
        assert d["available"] is True and d["writeback_index"] == "elastalert_status"
        assert d["totals"]["yesterday_triggers"] == 7 and d["totals"]["today_triggers"] == 4 and d["totals"]["window_triggers"] == 11
        pt = d["by_rule"]["pay-timeout"]
        assert pt["yesterday"] == 7 and pt["today"] == 4 and pt["sent_total"] == 9 and pt["error_count"] == 2
        assert any("https://10.88.1.9:9200/elastalert_status/_search" in u for u in seen_urls)


def test_validator_frozen_dispatch_description_and_error_guards(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import stat
    import subprocess
    import sys
    from elastalert_gateway_v2.validator import validate_rule_in_subprocess

    # 1. Rules containing `description` / nested `alert` label must NOT be falsely blocked
    ok_yaml = (
        "name: desc_rule\ntype: frequency\nindex: app-*\nnum_events: 3\n"
        "timeframe:\n  minutes: 5\ndescription: 接口超时描述\n"
        "alert:\n  - alertmanager\n"
        "alertmanager_annotations:\n  description: 服务异常描述\n"
        "alertmanager_labels:\n  alert: utp.gateway\n"
    )
    res = validate_rule_in_subprocess(ok_yaml)
    assert res["ok"] is True, res

    # 2. Real script directives must still be rejected
    bad_script = "name: s\ntype: any\nindex: app-*\nfilter:\n  - script:\n      painless_script: x\n"
    res_bad = validate_rule_in_subprocess(bad_script)
    assert res_bad["ok"] is False and any("script" in e for e in res_bad["errors"])

    # 3. Missing test_rule_bin must fail gracefully instead of raising FileNotFoundError
    res_bin = validate_rule_in_subprocess(ok_yaml, test_rule_bin="/nonexistent/elastalert-test-rule")
    assert res_bin["ok"] is False and any("执行失败" in e for e in res_bin["errors"])

    # 4. Simulate PyInstaller frozen executable: sys.executable invokes app.main() directly with scrubbed env (no GATEWAY_TOKEN)
    fake_bin = tmp_path / "elastalert-gateway-v2"
    gw_root = Path(__file__).resolve().parents[1]
    fake_bin.write_text(
        f"#!/bin/sh\nPYTHONPATH={gw_root} exec {sys.executable} -m elastalert_gateway_v2.app \"$@\"\n",
        encoding="utf-8",
    )
    fake_bin.chmod(fake_bin.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(fake_bin))
    res_frozen = validate_rule_in_subprocess(ok_yaml)
    assert res_frozen["ok"] is True, res_frozen

    # Verify calling app entrypoint without --validate-stdin still fails when GATEWAY_TOKEN is absent
    p = subprocess.run([str(fake_bin)], capture_output=True, text=True, env={}, check=False)
    assert p.returncode != 0 and "GATEWAY_TOKEN" in p.stderr


def test_inventory_broken_yaml_resilience_clone_and_writeback_overrides(tmp_path: Path) -> None:
    from elastalert_gateway_v2.security import redact_yaml_text
    from elastalert_gateway_v2.service import GatewayService
    from elastalert_gateway_v2.writeback_stats import resolve_writeback_connection

    # 1. Prose inside alert_text block scalar must not be mangled by secret redaction
    prose_yaml = "name: r1\nes_password: Secret1\nalert_text: |\n  认证失败 token: 过期\n"
    redacted, meta = redact_yaml_text(prose_yaml)
    assert 'es_password: "[REDACTED]"' in redacted
    assert "Secret1" not in redacted
    assert "认证失败 token: 过期" in redacted and meta["name"] == "r1"

    # 2. One syntactically broken YAML file on disk must not crash scan_inventory
    rules_dir = tmp_path / "rules"
    backups_dir = tmp_path / "backups"
    (rules_dir / "pay").mkdir(parents=True)
    backups_dir.mkdir()
    (rules_dir / "pay" / "valid.yaml").write_text(VALID_YAML, encoding="utf-8")
    (rules_dir / "pay" / "broken.yaml").write_text("name: [unterminated\n\tbad: :\n", encoding="utf-8")
    cfg = GatewayConfig(token=TOKEN, rules_dir=rules_dir, backup_dir=backups_dir)
    svc = GatewayService(cfg)
    inv = svc.scan_inventory()
    assert inv["total_files"] == 2
    assert any(it["normalized_path"] == "pay/valid.yaml" for it in inv["changed_items"])

    # 3. Creating a cloned rule with es_password: "[REDACTED]" + clone_es_from_path must succeed
    cloned_incoming = VALID_YAML.replace("SuperSecretPassword123", '"[REDACTED]"').replace("pay_timeout_alert", "pay_clone")
    res = svc.apply_operation(
        action="create",
        relative_path="pay/cloned.yaml",
        expected_sha256=None,
        content=cloned_incoming,
        requester="alice",
        approver="bob",
        approval_id="apr_clone",
        clone_es_from_path="pay/valid.yaml",
    )
    assert res["ok"] is True
    cloned_disk = (rules_dir / "pay" / "cloned.yaml").read_text(encoding="utf-8")
    assert "SuperSecretPassword123" in cloned_disk and "[REDACTED]" not in cloned_disk

    # 4. writeback verify_certs env override takes precedence over config.yaml, and broken config.yaml doesn't crash
    ea_cfg = tmp_path / "ea_cfg.yaml"
    ea_cfg.write_text("es_host: 10.1.1.1\nes_port: 9200\nuse_ssl: true\nverify_certs: true\n", encoding="utf-8")
    conn_override = resolve_writeback_connection(
        GatewayConfig(token=TOKEN, rules_dir=rules_dir, backup_dir=backups_dir, elastalert_config=ea_cfg, writeback_verify_certs=False)
    )
    assert conn_override is not None and conn_override.verify_certs is False
    ea_cfg.write_text(":\n  - [broken\n", encoding="utf-8")
    assert resolve_writeback_connection(GatewayConfig(token=TOKEN, rules_dir=rules_dir, backup_dir=backups_dir, elastalert_config=ea_cfg)) is None



@pytest.mark.asyncio
async def test_gateway_hourly_writeback_stats(tmp_path: Path) -> None:
    rules_dir = tmp_path / "rules"
    backups_dir = tmp_path / "backups"
    rules_dir.mkdir()
    backups_dir.mkdir()
    ea_cfg = tmp_path / "ea_cfg.yaml"
    ea_cfg.write_text("es_host: 10.1.1.1\nes_port: 9200\nwriteback_index: elastalert_status\n", encoding="utf-8")

    def _mock_es(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8"))
        dh = body["aggs"]["by_hour"]["date_histogram"]
        assert "extended_bounds" not in dh
        assert dh["format"] == "yyyy-MM-dd'T'HH:mm:ss"
        # Simulate ES 6 rejecting calendar_interval so interval fallback is exercised
        if "calendar_interval" in dh:
            return httpx.Response(400, json={"error": {"type": "parsing_exception", "reason": "unknown field [calendar_interval]"}})
        return httpx.Response(200, json={
            "hits": {"total": {"value": 9}},
            "aggregations": {
                "by_hour": {
                    "buckets": [
                        {"key_as_string": "2026-11-30T09:00:00", "doc_count": 2, "sent": {"doc_count": 2}},
                        # Also verify epoch-ms key fallback when key_as_string is omitted (2026-11-30 14:00 Asia/Shanghai = 06:00 UTC)
                        {"key": 1796018400000, "doc_count": 7, "sent": {"doc_count": 6}},
                    ]
                }
            },
        })

    gw = create_gateway_app(
        GatewayConfig(token=TOKEN, rules_dir=rules_dir, backup_dir=backups_dir, elastalert_config=ea_cfg),
        es_transport=httpx.MockTransport(_mock_es),
    )
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gw), base_url="http://gw") as c:
        _, hdrs = _sign("GET", "/v2/stats/hourly")
        r = await c.get("/v2/stats/hourly", params={"rule_name": "pay_timeout_alert", "date": "2026-11-30"}, headers=hdrs)
        assert r.status_code == 200, r.text
        d = r.json()
        assert d["available"] is True and d["total"] == 9 and d["sent_total"] == 8
        assert d["peak_hour"] == "14:00" and d["peak_count"] == 7 and len(d["hours"]) == 24

    # Without writeback config returns graceful unavailable with 24 zero buckets
    gw_plain = create_gateway_app(GatewayConfig(token=TOKEN, rules_dir=rules_dir, backup_dir=backups_dir))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=gw_plain), base_url="http://gw") as c2:
        _, hdrs2 = _sign("GET", "/v2/stats/hourly")
        r2 = await c2.get("/v2/stats/hourly", params={"rule_name": "pay_timeout_alert", "date": "2026-11-30"}, headers=hdrs2)
        assert r2.status_code == 200 and r2.json()["available"] is False and len(r2.json()["hours"]) == 24


async def test_gateway_allowed_ips_supports_multi_ip_and_cidr(tmp_path: Path) -> None:
    from elastalert_gateway_v2.security import is_ip_allowed, parse_allowed_ips

    nets = parse_allowed_ips(["10.10.1.20", "10.10.2.0/24", "fd00:1::/64"])
    assert is_ip_allowed("10.10.1.20", nets) is True
    assert is_ip_allowed("10.10.2.88", nets) is True
    assert is_ip_allowed("::ffff:10.10.2.88", nets) is True
    assert is_ip_allowed("fd00:1::42", nets) is True
    assert is_ip_allowed("10.10.3.1", nets) is False
    assert is_ip_allowed("not-an-ip", nets) is False

    with pytest.raises(ValueError, match="GATEWAY_ALLOWED_IPS"):
        parse_allowed_ips(["10.10.1.20", "bad-cidr/99"])

    cfg = GatewayConfig(
        token=TOKEN,
        rules_dir=tmp_path / "rules",
        backup_dir=tmp_path / "backups",
        allowed_ips={"10.10.1.20", "10.10.2.0/24"},
    )
    cfg.rules_dir.mkdir(parents=True)
    cfg.backup_dir.mkdir(parents=True)
    app = create_gateway_app(cfg)

    for allowed_client in ("10.10.1.20", "10.10.2.88", "::ffff:10.10.1.20"):
        transport = httpx.ASGITransport(app=app, client=(allowed_client, 54321))
        async with httpx.AsyncClient(transport=transport, base_url="http://gw") as client:
            _, hdrs = _sign("GET", "/v2/health")
            r = await client.get("/v2/health", headers=hdrs)
            assert r.status_code == 200, (allowed_client, r.text)

    blocked_transport = httpx.ASGITransport(app=app, client=("10.10.3.99", 54321))
    async with httpx.AsyncClient(transport=blocked_transport, base_url="http://gw") as client:
        _, hdrs = _sign("GET", "/v2/health")
        r_blocked = await client.get("/v2/health", headers=hdrs)
        assert r_blocked.status_code == 403 and r_blocked.json()["code"] == "ip_not_allowed"


async def test_gateway_requires_expected_sha256_on_update_delete_and_bounds_nonce_cache(tmp_path: Path) -> None:
    from elastalert_gateway_v2.security import NonceReplayCache

    cache = NonceReplayCache(ttl_seconds=300, max_entries=3)
    assert cache.check_and_record("n1", now=100.0) is True
    assert cache.check_and_record("n2", now=101.0) is True
    assert cache.check_and_record("n3", now=102.0) is True
    assert cache.check_and_record("n4", now=103.0) is True
    assert len(cache._seen) <= 3
    assert cache.check_and_record("n1", now=104.0) is True  # evicted oldest

    cfg = GatewayConfig(token=TOKEN, rules_dir=tmp_path / "rules", backup_dir=tmp_path / "backups")
    cfg.rules_dir.mkdir(parents=True)
    cfg.backup_dir.mkdir(parents=True)
    (cfg.rules_dir / "pay").mkdir()
    (cfg.rules_dir / "pay" / "r.yaml").write_text(VALID_YAML, encoding="utf-8")
    app = create_gateway_app(cfg)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://gw") as client:
        b_no_sha, h_no_sha = _sign(
            "POST", "/v2/apply",
            {"action": "update", "relative_path": "pay/r.yaml", "expected_sha256": None, "content": VALID_YAML, "requester": "alice", "approver": "bob", "approval_id": "apr_x"},
        )
        r_upd = await client.post("/v2/apply", content=b_no_sha, headers=h_no_sha)
        assert r_upd.status_code == 409

        b_del, h_del = _sign(
            "POST", "/v2/apply",
            {"action": "delete", "relative_path": "pay/r.yaml", "expected_sha256": "", "requester": "alice", "approver": "bob", "approval_id": "apr_y"},
        )
        r_del = await client.post("/v2/apply", content=b_del, headers=h_del)
        assert r_del.status_code == 409
