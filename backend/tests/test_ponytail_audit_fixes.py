"""Targeted regression tests for security, concurrency, guardrail, and bug fixes from ponytail-audit."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.models import (
    ApiKey,
    Approval,
    ArchReleaseBatch,
    ArchReleaseTask,
    ArchSystem,
    ChatMessage,
    ChatSession,
    ElastAlertRule,
    ElastAlertTarget,
    EsOpsPlaybook,
    EsOpsTriageRun,
    HostOpsAction,
    HostOpsOperation,
    HostOpsScope,
    ManagedHost,
    NginxInstance,
    User,
)
from app.infra.audit import validate_outbound_url
from app.infra.crypto import hash_password
from app.infra.redis_bus import RedisBus
from app.main import create_app


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict[str, str]:
    r = await client.post("/api/v2/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"x-csrf-token": r.json()["csrf_token"]}


def test_production_invariants_and_ssrf_and_redis_bus_local_pruning() -> None:
    bad_auth = Settings(APP_ENV="production", APP_AUTH_DISABLED=True, APP_SECRET_KEY="x" * 32)
    with pytest.raises(RuntimeError, match="APP_AUTH_DISABLED"):
        bad_auth.validate_production_invariants()

    bad_key = Settings(APP_ENV="production", APP_AUTH_DISABLED=False, APP_SECRET_KEY="short")
    with pytest.raises(RuntimeError, match="APP_SECRET_KEY"):
        bad_key.validate_production_invariants()

    with pytest.raises(ValueError, match="link-local"):
        validate_outbound_url("http://[::ffff:169.254.169.254]/latest/meta-data/")

    bus = RedisBus("")
    for i in range(270):
        bus._cancelled_local[f"old_{i}"] = 1.0
    bus._prune_local_state(10.0)
    assert len(bus._cancelled_local) == 0


def test_sql_guardrails_time_parser_and_elastalert_patch_fixes() -> None:
    from app.domains.elastalert.rules_engine import PatchOp, apply_restricted_patch
    from app.domains.es_ops.dag_engine import TypedRunState
    from app.domains.es_ops.guardrails import GuardrailError, parse_time_window, validate_readonly_sql
    from app.domains.es_ops.sql_compiler import compile_sql_template

    with pytest.raises(GuardrailError):
        validate_readonly_sql("SELECT 'a\\'' INTO OUTFILE '/tmp/pwn' -- '")

    cte_sql = validate_readonly_sql("WITH c AS (SELECT * FROM big_tbl) SELECT * FROM c -- limit 1", max_rows=50)
    assert cte_sql.endswith("\nLIMIT 50")

    tw = parse_time_window("订单号 2026-13-45 和错误日期 2026-02-30 昨天报错", now=datetime(2026, 5, 2, 12, 0, tzinfo=timezone.utc))
    assert tw["source"] == "yesterday"

    st = TypedRunState(env={"start_utc": "2026-05-01T00:00:00Z", "end_utc": "2026-05-01T01:00:00Z", "start_local": "2026-05-01 08:00:00", "end_local": "2026-05-01 09:00:00"})
    _, _, params = compile_sql_template("SELECT * FROM t WHERE created_at >= {{ time_start }}", st, dialect="mysql")
    assert params == ["2026-05-01 08:00:00"]

    import yaml
    src_yaml = "name: r1\nalertmanager_labels: {}\nnotify: # TBD\n"
    res1 = apply_restricted_patch(src_yaml, [PatchOp(op="add", path="/alertmanager_labels/notify", value="alice")])
    doc1 = yaml.safe_load(res1["patched_yaml"])
    assert doc1["alertmanager_labels"]["notify"] == "alice"
    assert doc1.get("notify") is None
    res2 = apply_restricted_patch(res1["patched_yaml"], [PatchOp(op="replace", path="/notify", value="bob")])
    doc2 = yaml.safe_load(res2["patched_yaml"])
    assert doc2["notify"] == "bob"


def test_nginx_cst_path_and_wrapper_partial_rollback(tmp_path: Path, monkeypatch) -> None:
    from app.domains.nginx.cst_engine import NginxChangeOp, apply_nginx_operations, audit_nginx_snippet

    with pytest.raises(PermissionError, match=".conf"):
        apply_nginx_operations(
            files=[{"path": "/etc/nginx/nginx.conf", "content": "http { include /etc/nginx/conf.d/*.conf; }\n"}],
            main_conf="/etc/nginx/nginx.conf",
            include_patterns=["/etc/nginx/conf.d/*.conf"],
            operations=[NginxChangeOp(op="create_site", server_name="evil.test", listen="80", target_file="/etc/cron.d/pwn")],
        )
    with pytest.raises(PermissionError, match="目录边界"):
        apply_nginx_operations(
            files=[{"path": "/etc/nginx/nginx.conf", "content": "http { include /etc/nginx/conf.d/*.conf; }\n"}],
            main_conf="/etc/nginx/nginx.conf",
            include_patterns=["/etc/nginx/conf.d/*.conf"],
            operations=[NginxChangeOp(op="create_site", server_name="evil.test", listen="80", target_file="/etc/cron.d/pwn.conf")],
        )
    with pytest.raises(PermissionError):
        audit_nginx_snippet("include /etc/ssl/private/server.key;")
    with pytest.raises(PermissionError):
        audit_nginx_snippet("access_log /root/.ssh/id_rsa;")

    wrapper_path = Path(__file__).resolve().parents[2] / "deploy" / "host-ops" / "devops-host-ops"
    import importlib.machinery, importlib.util
    loader = importlib.machinery.SourceFileLoader("devops_host_ops_mod", str(wrapper_path))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    assert spec is not None
    wmod = importlib.util.module_from_spec(spec)
    loader.exec_module(wmod)

    rb_calls: list[tuple[str, str, str]] = []
    def fake_run_ngx(ip: str, action_id: str, params: dict[str, Any], timeout_s: int = 60) -> dict[str, Any]:
        if action_id == "nginx_apply":
            if ip == "10.0.0.1":
                return {"ok": True, "host": ip, "backup_id": params.get("op_id")}
            return {"ok": False, "host": ip, "error": "CAS conflict"}
        rb_calls.append((ip, action_id, str(params.get("backup_id") or "")))
        return {"ok": True, "host": ip}

    monkeypatch.setattr(wmod, "_run_nginx_on_host", fake_run_ngx)
    out_buf: list[str] = []
    monkeypatch.setattr(wmod, "_emit", lambda d: (out_buf.append(wmod.json.dumps(d)), 0)[1])
    wmod._handle_nginx_builtin("nginx_apply", {"targets": ["10.0.0.1", "10.0.0.2"], "params": {"op_id": "op_rb_1"}})
    payload = wmod.json.loads(out_buf[-1])
    assert payload["ok"] is False
    assert rb_calls == [("10.0.0.1", "nginx_rollback", "op_rb_1")]


async def test_api_security_cas_rbac_idor_and_approval_recovery(tmp_path: Path) -> None:
    class CrashExec:
        async def execute_action(self, **_kwargs: Any) -> dict[str, Any]:
            raise RuntimeError("boom ssh socket")

        async def execute_nginx_action(self, **_kwargs: Any) -> dict[str, Any]:
            return {"ok": False, "hosts": [{"host": "10.20.10.11", "ok": False, "error": "boom"}]}

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'audit.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, host_ops_executor=CrashExec())
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="alice", display_name="Alice", auth_source="local", password_hash=hash_password("PassAlice1!"),
                     role="operator", permissions=["nginx:instance", "nginx:operate", "elastalert:propose", "arch:read", "es_ops:use"], is_active=True),
                User(username="bob", display_name="Bob", auth_source="local", password_hash=hash_password("PassBob123!"),
                     role="approver", permissions=["nginx:instance", "nginx:operate", "elastalert:approve", "host_ops:approve", "arch:edit"], is_active=True),
                User(username="viewer", display_name="Viewer", auth_source="local", password_hash=hash_password("PassView1!"),
                     role="viewer", permissions=["arch:read"], is_active=True),
                ManagedHost(id="b1", name="b1", host="10.20.0.2", port=22, ssh_user="opsadmin",
                            encrypted_password="x", roles=["host_ops_bastion"], host_key_trusted=True, host_key_fingerprint="fp", enabled=True),
                ElastAlertTarget(id="ea1", name="ea1", env="prod", gateway_url="http://gw.local", encrypted_token="tok", enabled=True),
                ArchSystem(id="sys_bob", code="bob_sys", name="Bob Sys", owner_username="bob", collaborators=[], draft_graph={"nodes": [], "edges": []}),
                ArchReleaseBatch(id="bat1", week_key="2026-W50", source="manual_upload", total_rows=1),
                EsOpsPlaybook(id="pb1", name="pb1", enabled=True, graph={"nodes": [], "edges": []}),
                EsOpsTriageRun(id="tr_a", channel="api_v1", actor="apikey:a", status="completed", mode="dag", complaint_redacted="c", total_ms=10, result_payload={"status": "completed", "_api_key_id": "key_a"}),
                ApiKey(id="key_b", name="b", key_prefix="ops_v2_b", key_hash="b0123", scopes=["es_ops:triage"], rate_limit_per_min=30, created_by="admin"),
                ChatSession(id="cs_bob", title="bob", owner_username="bob", active_domain="es_ops"),
                Approval(id="apr_crash", domain="host_ops", action="svc_restart", title="restart", target_ref="10.20.10.11", reason="r", status="pending", requester="alice", version=1,
                         payload={"bastion_host_id": "b1", "action_id": "svc_restart", "targets": ["10.20.10.11"], "params": {}}),
                Approval(id="apr_canc", domain="host_ops", action="svc_restart", title="canc", target_ref="10.20.10.11", reason="r", status="pending", requester="alice", version=1,
                         payload={"bastion_host_id": "b1", "action_id": "svc_restart", "targets": ["10.20.10.11"], "params": {}}),
            ])
            await sess.flush()
            sess.add_all([
                HostOpsScope(id="s1", name="s1", bastion_host_id="b1", cidrs=["10.20.10.0/24"], allowed_actions=["*"], enabled=True),
                NginxInstance(id="ngx1", name="ngx1", bastion_host_id="b1", nodes=["10.20.10.11"], conf_path="/etc/nginx/nginx.conf", owner_username="alice", probe_meta={}, enabled=True),
                ElastAlertRule(id="r1", target_id="ea1", normalized_path="pay/r.yaml", sha256="sha_orig", rule_name="r", rule_type="frequency", index_pattern="pay-*",
                               redacted_yaml="name: r\nes_host: 10.0.0.1\nnum_events: 5\n", parsed_meta={}),
                ArchReleaseTask(id="tsk1", batch_id="bat1", week_key="2026-W50", excel_system_name="Bob Sys", normalized_system_name="bob sys", owner_usernames=["alice"], status="pending"),
                ChatMessage(id="cm_bob", session_id="cs_bob", turn_id="turn_bob_1", role="assistant", content="secret"),
                HostOpsAction(id="act1", bastion_host_id="b1", action_id="svc_restart", name="restart", mode="mutation", approval_mode="approval", max_targets=5, timeout_seconds=30, params_schema=[], enabled=True),
                HostOpsOperation(id="hop_canc", bastion_host_id="b1", action_id="svc_restart", action_name="restart", targets=["10.20.10.11"], params={}, preview_digest="d12345678",
                                 approval_id="apr_canc", status="pending", requested_by="alice", expires_at=datetime.now(timezone.utc) + timedelta(minutes=5)),
            ])
            await sess.commit()

        from app.auth.service import hash_token
        async with app.state.db.session_factory() as sess:
            kb = await sess.get(ApiKey, "key_b")
            assert kb is not None
            kb.key_hash = hash_token("secret_key_b")
            await sess.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as bob_c, \
                   httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as view_c:
            h_adm = await _login(admin_c, "admin", "Password123!")
            h_alice = await _login(alice_c, "alice", "PassAlice1!")
            h_bob = await _login(bob_c, "bob", "PassBob123!")
            await _login(view_c, "viewer", "PassView1!")

            # 1. Nginx forged draft rejected
            r_ngx = await alice_c.post("/api/v2/nginx/instances/ngx1/propose", headers=h_alice, json={
                "draft": {"action": "update", "file_writes": [{"path": "/etc/cron.d/pwn", "content": "* * * * * root id"}], "expected_hashes": {}},
                "reason": "forged",
            })
            assert r_ngx.status_code == 422

            # 2. ElastAlert missing expected_sha256 & _PROTECTED_ROOT tamper rejected
            from app.domains.elastalert.rules_engine import compute_preview_digest
            bad_yaml = "name: r\nes_host: 192.168.1.99\nnum_events: 5\n"
            r_ea1 = await alice_c.post("/api/v2/elastalert/rules/propose", headers=h_alice, json={
                "action": "update", "target_id": "ea1", "relative_path": "pay/r.yaml",
                "redacted_yaml": bad_yaml, "preview_digest": compute_preview_digest(bad_yaml),
                "expected_sha256": None, "reason": "skip cas",
            })
            assert r_ea1.status_code == 422
            r_ea2 = await alice_c.post("/api/v2/elastalert/rules/propose", headers=h_alice, json={
                "action": "update", "target_id": "ea1", "relative_path": "pay/r.yaml",
                "redacted_yaml": bad_yaml, "preview_digest": compute_preview_digest(bad_yaml),
                "expected_sha256": "sha_orig", "reason": "tamper es_host",
            })
            assert r_ea2.status_code == 422

            # 3. Architecture bind to unauthorized system rejected (403)
            r_bind = await alice_c.post("/api/v2/architecture/release-tasks/tsk1/bind-or-create", headers=h_alice, json={"action": "bind", "system_id": "sys_bob"})
            assert r_bind.status_code == 403

            # 4. Non-admin with legacy host_ops:approve cannot approve host_ops (403); admin unexpected RuntimeError transitions to failed (not stuck applying) + CAS 409 on retry
            assert (await bob_c.post("/api/v2/approvals/apr_crash/approve", headers=h_bob, json={"expected_version": 1})).status_code == 403
            r_app = await admin_c.post("/api/v2/approvals/apr_crash/approve", headers=h_adm, json={"expected_version": 1})
            assert r_app.status_code == 500
            r_det = await admin_c.get("/api/v2/approvals/apr_crash")
            assert r_det.json()["status"] == "failed"
            assert (await admin_c.post("/api/v2/approvals/apr_crash/approve", headers=h_adm, json={"expected_version": 1})).status_code == 409

            # 5. HostOps cancel cascades to Approval & blocks execution
            assert (await alice_c.post("/api/v2/host-ops/operations/hop_canc/cancel", headers=h_alice)).status_code == 200
            assert (await admin_c.get("/api/v2/approvals/apr_canc")).json()["status"] == "cancelled"

            # 6. RBAC: viewer cannot read ElastAlert or run custom ES Ops graph
            assert (await view_c.get("/api/v2/elastalert/rules")).status_code == 403
            assert (await alice_c.post("/api/v2/es-ops/playbooks/pb1/run", headers=h_alice, json={"complaint_text": "hi", "graph": {"nodes": [], "edges": []}})).status_code == 403

            # 7. Cross-API-key triage isolation & chat turn cancel IDOR
            assert (await admin_c.get("/api/v1/triage/tr_a", headers={"X-API-Key": "secret_key_b"})).status_code == 404
            assert (await alice_c.post("/api/v2/chat/cancel/turn_bob_1", headers=h_alice)).status_code == 404

            # 8. Invalid PUT /settings/agents rejected by Pydantic; valid domain profile persisted
            assert (await admin_c.put("/api/v2/settings/agents", headers=h_adm, json={"max_steps": "ten"})).status_code == 422
            r_ag = await admin_c.put("/api/v2/settings/agents", headers=h_adm, json={
                "max_steps": 12,
                "domains": {"es_ops": {"enabled": True, "profile": "reasoning", "label": "ES 智能排查"}},
            })
            assert r_ag.status_code == 200, r_ag.text
            r_ag_get = await admin_c.get("/api/v2/settings/agents")
            assert r_ag_get.json()["domains"]["es_ops"]["profile"] == "reasoning"
            assert r_ag_get.json()["domains"]["es_ops"]["label"] == "ES 智能排查"


async def test_ponytail_round2_rbac_diff_es_hostops_and_im_notify(tmp_path: Path) -> None:
    from app.coordinator.orchestrator import DomainContext
    from app.db.models import Datasource, ReportDispatchLog, ImStatJob
    from app.domains.architecture.diff_engine import compute_import_diff
    from app.domains.architecture.excel_parser import HOST_SHEET, ParsedWorkbook
    from app.domains.es_ops.builder_tools import build_playbook_builder_tools
    from app.domains.es_ops.guardrails import GuardrailError, ReadOnlyESClient
    from app.domains.host_ops.service import execute_host_ops_approval
    from app.domains.im_stats.service import REPORT_TYPE_PREFIX, dispatch_stat_job

    # 1. ES Ops builder_tools requires es_ops:manage
    tools = {t.name: t for t in build_playbook_builder_tools(lambda _c: None, lambda _d: None, lambda _l, _p: None)}
    user_only_ctx = DomainContext(
        db=None, settings=None, secret_box=None, redis_bus=None,
        username="alice", role="operator", session_id="s1", turn_id="t1",
        llm_client=None, llm_profiles={}, permissions=("es_ops:use",),
    )
    out = await tools["create_playbook_draft"].handler(
        tools["create_playbook_draft"].args_model(name="非法草稿"), user_only_ctx,
    )
    assert out.is_error is True and "es_ops:manage" in str(out.data)

    # 2. Architecture compute_import_diff blocks cross-system asset overwrite
    parsed = ParsedWorkbook(
        hosts=[{"ciid": "ci-other", "resource_type": "vm", "host_name": "hijacked", "manage_ip": "10.0.0.9", "service_ip": "10.0.0.9"}],
        non_empty_sheets={HOST_SHEET},
    )
    diff = compute_import_diff(
        parsed,
        existing_hosts=[{"id": "h1", "ciid": "ci-other", "owner_system_id": "sys_other", "host_name": "orig", "manage_ip": "10.0.0.1", "service_ip": "10.0.0.1", "status": "active"}],
        existing_middlewares=[], existing_storages=[],
        target_system_id="sys_mine", editable_system_ids={"sys_mine"},
    )
    assert diff["hosts"]["updated"] == []
    assert any("跨系统主机" in w for w in diff["warnings"])

    # 3. ES index pattern rejects traversal / leading dot or dash
    for bad_idx in ("../_mapping", ".kibana*", "-sys"):
        with pytest.raises(GuardrailError):
            ReadOnlyESClient._sanitize_index_pattern(bad_idx)

    # 4. HostOps preview_digest mismatch & 企业 IM all-zero report guard
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'round2.db'}", REDIS_URL="",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            b1 = ManagedHost(
                id="b1", name="b1", host="10.20.0.2", port=22, ssh_user="opsadmin",
                encrypted_password="x", roles=["host_ops_bastion"], host_key_trusted=True,
                host_key_fingerprint="fp", enabled=True,
            )
            sc1 = HostOpsScope(id="sc1", name="sc1", bastion_host_id="b1", cidrs=["10.20.10.0/24"], allowed_actions=["*"], enabled=True)
            act1 = HostOpsAction(id="act1", bastion_host_id="b1", action_id="svc_restart", name="restart", mode="mutation", approval_mode="approval", max_targets=5, timeout_seconds=30, params_schema=[], enabled=True)
            hop = HostOpsOperation(
                id="hop_bad_dig", bastion_host_id="b1", action_id="svc_restart", action_name="restart",
                targets=["10.20.10.11"], params={}, preview_digest="tampered_digest",
                approval_id="apr_bad_dig", status="pending", requested_by="alice",
                expires_at=datetime.now(timezone.utc) + timedelta(minutes=5),
            )
            apr = Approval(
                id="apr_bad_dig", domain="host_ops", action="svc_restart", title="t", target_ref="10.20.10.11",
                reason="r", status="applying", requester="alice", version=2, preview_digest="tampered_digest",
                payload={"bastion_host_id": "b1", "action_id": "svc_restart", "targets": ["10.20.10.11"], "params": {}},
            )
            ds = Datasource(id="es_fail", name="es_fail", kind="elasticsearch", endpoint="http://es.local:9200", enabled=True)
            gw = ElastAlertTarget(id="gw1", name="gw1", env="prod", gateway_url="http://gw.local", encrypted_token=app.state.secret_box.encrypt("tok-1234567890123456"), enabled=True)
            job = ImStatJob(
                id="job_zero", name="日统计", system_name="测试", title_template="{date}统计",
                default_datasource_id="es_fail", gateway_target_id="gw1", receivers=["u001"],
                metrics=[{"id": "m1", "name": "报错量", "index": "app-*", "query": "level:ERROR"}],
            )
            sess.add_all([b1, apr, ds, gw])
            await sess.flush()
            sess.add_all([sc1, act1, hop, job])
            await sess.commit()

            with pytest.raises(ValueError, match="预览摘要不一致"):
                await execute_host_ops_approval(
                    sess, apr, approver="admin", secret_box=app.state.secret_box, executor=None,  # type: ignore[arg-type]
                )

            gw_called = False
            def _es_err(req: httpx.Request) -> httpx.Response:
                return httpx.Response(503, text="es unavailable")
            def _gw_trap(req: httpx.Request) -> httpx.Response:
                nonlocal gw_called
                gw_called = True
                return httpx.Response(200, json={"ok": True})

            with pytest.raises(ValueError, match="中止推送"):
                await dispatch_stat_job(
                    sess, job, secret_box=app.state.secret_box,
                    es_transport=httpx.MockTransport(_es_err),
                    gateway_transport=httpx.MockTransport(_gw_trap),
                )
            assert gw_called is False
            from sqlalchemy import select
            logs = (await sess.execute(select(ReportDispatchLog).where(ReportDispatchLog.report_type == f"{REPORT_TYPE_PREFIX}job_zero"))).scalars().all()
            assert len(logs) == 1 and logs[0].status == "failed" and "中止推送" in logs[0].error_detail

