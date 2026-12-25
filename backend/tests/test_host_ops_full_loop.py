"""End-to-end backend tests for DevOps Agent V2 HostOps (Unified Single-Track Command Policy Engine)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.db.models import HostOpsOperation, User
from app.domains.host_ops.executor import SshHostOpsExecutor, build_outer_command
from app.domains.host_ops.policy import normalize_cidrs
from app.infra.crypto import hash_password
from app.main import create_app


class FakeHostOpsExecutor(SshHostOpsExecutor):
    def __init__(self, catalog_actions: list[dict[str, Any]] | None = None) -> None:
        super().__init__()
        self.calls: list[dict[str, Any]] = []
        self.catalog_actions: list[dict[str, Any]] = catalog_actions or [
            {
                "id": "host_status",
                "name": "主机基础状态巡检",
                "description": "采集负载内存磁盘",
                "mode": "readonly",
                "approval_mode": "none",
                "runner": "cmd_policy",
                "max_targets": 10,
                "timeout_seconds": 15,
                "params": [],
                "command_templates": ["uptime", "free -h"],
            },
            {
                "id": "useradd_app",
                "name": "批量创建应用用户",
                "description": "创建普通应用用户",
                "mode": "mutation",
                "approval_mode": "confirm",
                "runner": "cmd_policy",
                "max_targets": 10,
                "timeout_seconds": 30,
                "params": [{"key": "username", "label": "应用用户名", "type": "username", "required": True}],
                "command_templates": [
                    "mkdir -p /APS/usr",
                    "useradd -m -d /APS/usr/{{username}} -s /bin/bash -p {{ENV:HOST_OPS_USER_PASSWORD_HASH}} {{username}}",
                    "chmod 775 /APS/usr/{{username}}",
                    "id {{username}}",
                ],
            },
            {
                "id": "high_risk_restart",
                "name": "重启关键服务",
                "description": "需审批重启服务",
                "mode": "mutation",
                "approval_mode": "approval",
                "runner": "cmd_policy",
                "max_targets": 5,
                "timeout_seconds": 30,
                "params": [{"key": "service_name", "label": "服务名", "type": "string", "required": True, "pattern": "^[a-z0-9-]+$"}],
                "command_templates": ["systemctl restart -- {{service_name}}"],
            },
        ]

    async def health_check(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        if not host_cfg.get("host_key_trusted"):
            raise PermissionError("untrusted host key")
        return {"ok": True, "status": "ok", "checks": {"python_version": "3.9.7", "actions_count": len(self.catalog_actions)}}

    async def list_catalog(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        if not host_cfg.get("host_key_trusted"):
            raise PermissionError("untrusted host key")
        return {"ok": True, "schema_version": 1, "actions": list(self.catalog_actions)}

    async def execute_action(
        self, *, host_cfg: dict[str, Any], action_id: str, targets: list[str], params: dict[str, Any], timeout_seconds: int = 30
    ) -> dict[str, Any]:
        self.calls.append({"bastion": host_cfg["id"], "action_id": action_id, "targets": list(targets), "params": dict(params)})
        return {
            "ok": True,
            "action_id": action_id,
            "duration_ms": 42,
            "total_targets": len(targets),
            "succeeded_targets": len(targets),
            "failed_targets": 0,
            "hosts": [
                {"host": ip, "ok": True, "duration_ms": 20, "summary": "执行成功", "sections": {"OUTPUT": f"mock {action_id} on {ip}"}}
                for ip in targets
            ],
        }


class RecordingLLMClient:
    def __init__(self, script: list[list[LLMStreamChunk]]) -> None:
        self._script = list(script)
        self.recorded_messages: list[list[dict[str, Any]]] = []

    async def stream_chat(self, *, profile, messages, tools=None):  # noqa: ANN001
        self.recorded_messages.append(list(messages))
        chunks = self._script.pop(0) if self._script else [LLMStreamChunk(kind="content", text="done"), LLMStreamChunk(kind="done")]
        for ch in chunks:
            yield ch


def test_outer_command_and_cidr_guardrails() -> None:
    assert build_outer_command() == "ssh -o BatchMode=yes -o ConnectTimeout=5 -o StrictHostKeyChecking=no -o LogLevel=ERROR root@localhost /usr/local/sbin/devops-host-ops"
    cmd_hardened = build_outer_command({"local_root_key_path": "/home/opsadmin/.ssh/id_ed25519_hostops"})
    assert "-i /home/opsadmin/.ssh/id_ed25519_hostops root@localhost /usr/local/sbin/devops-host-ops" in cmd_hardened
    with pytest.raises(ValueError):
        build_outer_command({"local_root_key_path": "/tmp/a;rm -rf /"})
    assert normalize_cidrs(["10.20.10.0/24", "10.20.11.5"], bastion_ip="10.20.0.2") == ["10.20.10.0/24", "10.20.11.5"]
    for bad in (["0.0.0.0/0"], ["127.0.0.0/8"], ["169.254.0.0/16"], ["224.0.0.0/24"], ["10.20.0.2"]):
        with pytest.raises(ValueError):
            normalize_cidrs(bad, bastion_ip="10.20.0.2")


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict[str, str]:
    r = await client.post("/api/v2/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"x-csrf-token": r.json()["csrf_token"]}


@pytest.mark.parametrize("audit_failure", [False, True])
async def test_host_ops_credentials_scope_readonly_and_confirm_cas_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, audit_failure: bool,
) -> None:
    fake_exec = FakeHostOpsExecutor()
    llm = RecordingLLMClient([
        # Turn 1 (readonly): call run_readonly_host_action with 1 allowed + 1 unauthorized IP -> rejected, then retry allowed IP
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c1", name="run_readonly_host_action", arguments='{"action_id":"host_status","targets":["10.20.10.11","10.99.99.99"],"params":{}}')])],
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c2", name="run_readonly_host_action", arguments='{"action_id":"host_status","targets":["10.20.10.11"],"params":{}}')])],
        [LLMStreamChunk(kind="content", text="巡检完成。"), LLMStreamChunk(kind="done")],
        # Turn 2 (mutation): preview_host_mutation -> emits host_ops_preview card (never executes directly!)
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c3", name="preview_host_mutation", arguments='{"action_id":"useradd_app","targets":["10.20.10.11","10.20.10.12"],"params":{"username":"appdemo"},"reason":"开发联调建应用用户"}')])],
        [LLMStreamChunk(kind="content", text="已生成确认预览卡，请点击确认执行。"), LLMStreamChunk(kind="done")],
        # Turn 3 (second mutation for cancel + expiry checks)
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c4", name="preview_host_mutation", arguments='{"action_id":"useradd_app","targets":["10.20.10.11"],"params":{"username":"appcancel"},"reason":"测试取消"}')])],
        [LLMStreamChunk(kind="content", text="已生成取消测试预览卡。"), LLMStreamChunk(kind="done")],
        # Turn 4 (third mutation for expiry 410 check)
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c5", name="preview_host_mutation", arguments='{"action_id":"useradd_app","targets":["10.20.10.11"],"params":{"username":"appexpire"},"reason":"测试过期"}')])],
        [LLMStreamChunk(kind="content", text="已生成过期测试预览卡。"), LLMStreamChunk(kind="done")],
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'hostops.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, llm_client=llm, host_ops_executor=fake_exec)
    async with app.router.lifespan_context(app):
        # Seed a second user with host_ops read + mutate permissions (dev_bob)
        async with app.state.db.session_factory() as sess:
            sess.add(User(username="dev_bob", display_name="Bob", auth_source="local", password_hash=hash_password("BobPass123!"), role="operator", permissions=["host_ops:read", "host_ops:mutate"], is_active=True))
            await sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as bob_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            h_bob = await _login(bob_c, "dev_bob", "BobPass123!")

            # 1. Create bastion with encrypted password -> zero echo in API!
            r_put = await admin_c.put(
                "/api/v2/settings/hosts/dev_bastion",
                headers=h_admin,
                json={
                    "id": "dev_bastion", "name": "Dev Bastion", "host": "10.20.0.2", "port": 22,
                    "ssh_user": "opsadmin", "password": "SuperSecretOpsadminPass!", "roles": ["host_ops_bastion"], "zone": "dev",
                },
            )
            assert r_put.status_code == 200
            pub = r_put.json()
            assert pub["has_password"] is True
            assert "SuperSecretOpsadminPass!" not in r_put.text

            # Untrusted fingerprint must block health-check & sync-catalog (403)
            r_untrusted = await admin_c.post("/api/v2/host-ops/bastions/dev_bastion/sync-catalog", headers=h_admin)
            assert r_untrusted.status_code == 403

            # Trust fingerprint -> health-check & sync-catalog succeed
            assert (await admin_c.post("/api/v2/settings/hosts/dev_bastion/trust-key", headers=h_admin, json={"fingerprint": "SHA256:bastionfp123456"})).status_code == 200
            r_hc = await admin_c.post("/api/v2/host-ops/bastions/dev_bastion/health-check", headers=h_admin)
            assert r_hc.status_code == 200 and r_hc.json()["ok"] is True
            r_sync = await admin_c.post("/api/v2/host-ops/bastions/dev_bastion/sync-catalog", headers=h_admin)
            assert r_sync.status_code == 200 and r_sync.json()["synced_count"] == 3

            # 2. Scope creation: reject 0.0.0.0/0, accept 10.20.10.0/24 (pure network/action fence)
            r_bad_scp = await admin_c.put(
                "/api/v2/host-ops/scopes/bad_all", headers=h_admin,
                json={"id": "bad_all", "name": "Bad", "bastion_host_id": "dev_bastion", "cidrs": ["0.0.0.0/0"], "allowed_actions": ["*"]},
            )
            assert r_bad_scp.status_code == 422

            r_scp = await admin_c.put(
                "/api/v2/host-ops/scopes/dev_net", headers=h_admin,
                json={"id": "dev_net", "name": "Dev Subnet", "bastion_host_id": "dev_bastion", "cidrs": ["10.20.10.0/24"], "allowed_actions": ["*"]},
            )
            assert r_scp.status_code == 200

            # 3. Readonly SSE turn (dev_bob): 1 unauthorized IP fails whole call, retry allowed IP emits host_ops_result
            sse_ro = await bob_c.post("/api/v2/chat/stream", headers=h_bob, json={"message": "查 10.20.10.11 状态", "explicit_domain": "host_ops"})
            assert sse_ro.status_code == 200
            assert "host_ops_result" in sse_ro.text
            assert len(fake_exec.calls) == 1 and fake_exec.calls[0]["targets"] == ["10.20.10.11"]

            # Audit log should have recorded host_ops_denied for 10.99.99.99
            audits = (await admin_c.get("/api/v2/settings/audit?resource_type=host_ops")).json()
            assert any(a["action"] == "host_ops_denied" and a["status"] == "denied" for a in audits)

            # 4. Mutation preview SSE turn (dev_bob): forces approval flow & blocks self-confirm!
            sse_mut = await bob_c.post("/api/v2/chat/stream", headers=h_bob, json={"message": "创建 appdemo", "explicit_domain": "host_ops"})
            assert sse_mut.status_code == 200 and "host_ops_preview" in sse_mut.text
            assert len(fake_exec.calls) == 1  # still 1 — preview NEVER executes!

            # Verify sync-catalog forced approval_mode="approval" on mutation actions
            actions_res = (await admin_c.get("/api/v2/host-ops/actions")).json()
            assert next(a for a in actions_res if a["action_id"] == "useradd_app")["approval_mode"] == "approval"

            ops = (await bob_c.get("/api/v2/host-ops/operations")).json()
            assert len(ops) == 1
            op1 = ops[0]
            assert op1["status"] == "pending"
            assert op1["approval_id"]

            # Direct /confirm is blocked for both admin and requester (409)
            r_403 = await admin_c.post(f"/api/v2/host-ops/operations/{op1['id']}/confirm", headers=h_admin, json={"expected_digest": op1["preview_digest"]})
            assert r_403.status_code == 409
            r_bob_cfm = await bob_c.post(f"/api/v2/host-ops/operations/{op1['id']}/confirm", headers=h_bob, json={"expected_digest": op1["preview_digest"]})
            assert r_bob_cfm.status_code == 409

            # Requester cannot self-approve (403)
            apr1 = (await admin_c.get(f"/api/v2/approvals/{op1['approval_id']}")).json()
            assert (await bob_c.post(f"/api/v2/approvals/{apr1['id']}/approve", headers=h_bob, json={"expected_version": apr1["version"]})).status_code == 403

            # Admin approves -> executes and completes!
            async def unavailable(*args, **kwargs):
                raise RuntimeError("internal audit failure")

            with monkeypatch.context() as scoped:
                if audit_failure:
                    scoped.setattr("app.approvals.api.record_audit", unavailable)
                r_ok = await admin_c.post(f"/api/v2/approvals/{apr1['id']}/approve", headers=h_admin, json={"expected_version": apr1["version"], "comment": "管理员确认通过"})
            assert r_ok.status_code == 200 and r_ok.json()["status"] == "applied"
            if audit_failure:
                assert "审计记录写入失败" in r_ok.json()["result"]["warnings"][0]
                assert "internal audit failure" not in r_ok.text
            saved = (await bob_c.get("/api/v2/host-ops/operations")).json()[0]
            assert saved["status"] == "completed" and saved["result"]["ok"]
            assert len(fake_exec.calls) == 2 and fake_exec.calls[1]["action_id"] == "useradd_app"

            # Duplicate approve blocked (409)
            r_dup = await admin_c.post(f"/api/v2/approvals/{apr1['id']}/approve", headers=h_admin, json={"expected_version": apr1["version"]})
            assert r_dup.status_code == 409

            # 5. Cancel -> cascades to approval & cannot approve/confirm afterwards (409)
            await bob_c.post("/api/v2/chat/stream", headers=h_bob, json={"message": "创建 appcancel", "explicit_domain": "host_ops"})
            op_cancel = (await bob_c.get("/api/v2/host-ops/operations")).json()[0]
            r_can = await bob_c.post(f"/api/v2/host-ops/operations/{op_cancel['id']}/cancel", headers=h_bob)
            assert r_can.status_code == 200 and r_can.json()["status"] == "cancelled"
            r_can_cfm = await bob_c.post(f"/api/v2/host-ops/operations/{op_cancel['id']}/confirm", headers=h_bob, json={"expected_digest": op_cancel["preview_digest"]})
            assert r_can_cfm.status_code == 409
            r_can_apr = await admin_c.post(f"/api/v2/approvals/{op_cancel['approval_id']}/approve", headers=h_admin, json={"expected_version": 1})
            assert r_can_apr.status_code == 409

            # 6. Expired TTL -> approval fails (422) and marks operation expired
            await bob_c.post("/api/v2/chat/stream", headers=h_bob, json={"message": "创建 appexpire", "explicit_domain": "host_ops"})
            op_exp = (await bob_c.get("/api/v2/host-ops/operations")).json()[0]
            async with app.state.db.session_factory() as sess:
                rec = await sess.get(HostOpsOperation, op_exp["id"])
                assert rec is not None
                rec.expires_at = datetime.now(timezone.utc) - timedelta(seconds=10)
                await sess.commit()
            r_exp = await admin_c.post(f"/api/v2/approvals/{op_exp['approval_id']}/approve", headers=h_admin, json={"expected_version": 1})
            assert r_exp.status_code == 422
            assert (await bob_c.get("/api/v2/host-ops/operations")).json()[0]["status"] == "expired"



async def test_coordinator_dynamic_routing_and_approval_mode_closed_loop(tmp_path: Path) -> None:
    fake_exec = FakeHostOpsExecutor()
    # Dynamically add a new custom action (check_jvm) to simulate zero-code bastion extension
    fake_exec.catalog_actions.append({
        "id": "check_jvm",
        "name": "查看 JVM 进程列表",
        "description": "检查目标虚机 Java 服务进程",
        "mode": "readonly",
        "approval_mode": "none",
        "runner": "cmd_policy",
        "max_targets": 5,
        "timeout_seconds": 15,
        "params": [],
        "command_templates": ["jps -l"],
    })
    llm = RecordingLLMClient([
        # Turn 1 (auto mode — Coordinator _plan): Coordinator sees host_ops_actions with check_jvm and dispatches host_ops!
        [LLMStreamChunk(kind="content", text='{"mode":"single","reason":"命中 check_jvm","dispatches":[{"domain":"host_ops","goal":"查 JVM"}]}'), LLMStreamChunk(kind="done")],
        # host_ops agent executes check_jvm
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="j1", name="run_readonly_host_action", arguments='{"action_id":"check_jvm","targets":["10.20.20.5"],"params":{}}')])],
        [LLMStreamChunk(kind="content", text="已查到 JVM 进程。"), LLMStreamChunk(kind="done")],
        # Turn 2 (approval_mode="approval"): preview_host_mutation creates V2 Approval
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="a1", name="preview_host_mutation", arguments='{"action_id":"high_risk_restart","targets":["10.20.20.5"],"params":{"service_name":"order-api"},"reason":"内存泄漏需重启"}')])],
        [LLMStreamChunk(kind="content", text="已提交统一审批流。"), LLMStreamChunk(kind="done")],
        # Turn 3 (admin initiates mutation): preview_host_mutation creates V2 Approval, admin cannot self-approve
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="a2", name="preview_host_mutation", arguments='{"action_id":"high_risk_restart","targets":["10.20.20.5"],"params":{"service_name":"pay-api"},"reason":"配置变更重启"}')])],
        [LLMStreamChunk(kind="content", text="已提交管理员审批。"), LLMStreamChunk(kind="done")],
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'hostops_apr.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, llm_client=llm, host_ops_executor=fake_exec)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add(User(username="dev_alice", display_name="Alice", auth_source="local", password_hash=hash_password("AlicePass123!"), role="operator", permissions=["host_ops:read", "host_ops:mutate"], is_active=True))
            sess.add(User(username="lead_approver", display_name="Lead", auth_source="local", password_hash=hash_password("LeadPass123!"), role="approver", permissions=["host_ops:approve"], is_active=True))
            sess.add(User(username="admin2", display_name="Admin2", auth_source="local", password_hash=hash_password("Admin2Pass123!"), role="admin", permissions=["*"], is_active=True))
            await sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as admin2_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as lead_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            await _login(admin2_c, "admin2", "Admin2Pass123!")
            h_alice = await _login(alice_c, "dev_alice", "AlicePass123!")
            h_lead = await _login(lead_c, "lead_approver", "LeadPass123!")

            # Setup bastion + trust + sync + pure CIDR/action scope
            await admin_c.put("/api/v2/settings/hosts/b1", headers=h_admin, json={"id": "b1", "name": "B1", "host": "10.20.0.2", "ssh_user": "opsadmin", "password": "pw", "roles": ["host_ops_bastion"]})
            await admin_c.post("/api/v2/settings/hosts/b1/trust-key", headers=h_admin, json={"fingerprint": "SHA256:fp1234567890"})
            assert (await admin_c.post("/api/v2/host-ops/bastions/b1/sync-catalog", headers=h_admin)).json()["synced_count"] == 4
            assert (await admin_c.put(
                "/api/v2/host-ops/scopes/alice_dev", headers=h_admin,
                json={"id": "alice_dev", "name": "Alice Dev", "bastion_host_id": "b1", "cidrs": ["10.20.20.0/24"], "allowed_actions": ["*"]},
            )).status_code == 200

            # 1. Auto-routed chat (explicit_domain=None) -> Coordinator prompt MUST contain dynamic check_jvm!
            r_auto = await alice_c.post("/api/v2/chat/stream", headers=h_alice, json={"message": "帮我看下 10.20.20.5 的 JVM 进程"})
            assert r_auto.status_code == 200 and "host_ops_result" in r_auto.text
            coord_user_prompt = llm.recorded_messages[0][1]["content"]
            assert "check_jvm" in coord_user_prompt
            assert fake_exec.calls[0]["action_id"] == "check_jvm"

            # 2. approval_mode="approval" -> non-admin legacy approver blocked (403); admin approves & executes!
            r_apr_chat = await alice_c.post("/api/v2/chat/stream", headers=h_alice, json={"message": "重启 10.20.20.5 上的 order-api", "explicit_domain": "host_ops"})
            assert r_apr_chat.status_code == 200 and "host_ops_preview" in r_apr_chat.text
            ops = (await alice_c.get("/api/v2/host-ops/operations")).json()
            op = ops[0]
            assert op["approval_id"]
            assert (await alice_c.post(f"/api/v2/host-ops/operations/{op['id']}/confirm", headers=h_alice, json={"expected_digest": op["preview_digest"]})).status_code == 409

            # Non-admin requester cannot self-approve/reject and sees can_review=False; legacy host_ops:approve also blocked (403)
            aprs_alice = (await alice_c.get("/api/v2/approvals?domain=host_ops")).json()
            assert len(aprs_alice) == 1 and aprs_alice[0]["can_review"] is False
            assert (await alice_c.post(f"/api/v2/approvals/{op['approval_id']}/approve", headers=h_alice, json={"expected_version": 1})).status_code == 403
            assert (await alice_c.post(f"/api/v2/approvals/{op['approval_id']}/reject", headers=h_alice, json={"expected_version": 1})).status_code == 403

            aprs_lead = (await lead_c.get("/api/v2/approvals?domain=host_ops")).json()
            assert all(item["can_review"] is False for item in aprs_lead)
            r_lead_try = await lead_c.post(
                f"/api/v2/approvals/{op['approval_id']}/approve", headers=h_lead,
                json={"expected_version": 1, "comment": "越权审批"},
            )
            assert r_lead_try.status_code == 403

            aprs = (await admin_c.get("/api/v2/approvals?domain=host_ops")).json()
            assert len(aprs) == 1 and aprs[0]["status"] == "pending" and aprs[0]["can_review"] is True
            r_approve = await admin_c.post(
                f"/api/v2/approvals/{aprs[0]['id']}/approve", headers=h_admin,
                json={"expected_version": aprs[0]["version"], "comment": "同意重启"},
            )
            assert r_approve.status_code == 200 and r_approve.json()["status"] == "applied"
            assert fake_exec.calls[-1]["action_id"] == "high_risk_restart"
            assert (await alice_c.get("/api/v2/host-ops/operations")).json()[0]["status"] == "completed"

            # 3. Admin initiates a host_ops mutation -> admin himself CAN approve it (can_review=True, applied)
            r_adm_chat = await admin_c.post("/api/v2/chat/stream", headers=h_admin, json={"message": "重启 10.20.20.5 上的 pay-api", "explicit_domain": "host_ops"})
            assert r_adm_chat.status_code == 200 and "host_ops_preview" in r_adm_chat.text
            adm_apr = (await admin_c.get("/api/v2/approvals?domain=host_ops&status=pending")).json()[0]
            assert adm_apr["requester"] == "admin" and adm_apr["can_review"] is True
            r_adm_self_ok = await admin_c.post(
                f"/api/v2/approvals/{adm_apr['id']}/approve", headers=h_admin,
                json={"expected_version": adm_apr["version"], "comment": "管理员自行审批通过"},
            )
            assert r_adm_self_ok.status_code == 200 and r_adm_self_ok.json()["status"] == "applied"
            assert fake_exec.calls[-1]["params"]["service_name"] == "pay-api"
