"""Tests for fine-grained permissions, simplified HostOpsScope, Nginx CST engine, and Nginx V2 ACL/approval/rollback loop."""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.config import Settings
from app.db.models import Approval, User
from app.domains.host_ops.executor import SshHostOpsExecutor
from app.domains.nginx.cst_engine import (
    NginxChangeOp,
    apply_nginx_operations,
    audit_nginx_snippet,
    build_nginx_topology,
)
from app.infra.crypto import hash_password
from app.main import create_app

SAMPLE_MAIN_CONF = """# Managed by DevOps
http {
    include /etc/nginx/conf.d/*.conf;
}
"""

SAMPLE_SITE_CONF = """# Payment Gateway Upstream - DO NOT DELETE COMMENT
upstream pay_api {
    server 10.20.10.21:8080 weight=60; # primary node
    server 10.20.10.22:8080 weight=40; # canary node
}

server {
    listen 443 ssl;
    server_name pay.example.local;

    # Core checkout route
    location /api/pay {
        proxy_pass http://pay_api;
    }
}
"""


def _sha(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


class FakeNginxExecutor(SshHostOpsExecutor):
    def __init__(self) -> None:
        super().__init__()
        self.files: dict[str, str] = {
            "/etc/nginx/nginx.conf": SAMPLE_MAIN_CONF,
            "/etc/nginx/conf.d/pay.conf": SAMPLE_SITE_CONF,
        }
        self.backups: dict[str, dict[str, str]] = {}
        self.calls: list[dict[str, Any]] = []
        self.probe_version: str = "nginx/1.24.0"
        self.probe_syntax_ok: bool = True
        self.probe_syntax_output: str = "syntax is ok"
        self.probe_fail_host: str | None = None

    async def health_check(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        return {"ok": True, "status": "ok", "checks": {"python_version": "3.11"}}

    async def list_catalog(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        return {"ok": True, "schema_version": 1, "actions": []}

    async def execute_nginx_action(
        self, *, host_cfg: dict[str, Any], action_id: str, targets: list[str], params: dict[str, Any], timeout_seconds: int = 45
    ) -> dict[str, Any]:
        self.calls.append({"action_id": action_id, "targets": list(targets), "params": dict(params)})
        if action_id == "nginx_probe":
            hosts_payload = []
            for ip in targets:
                if self.probe_fail_host and ip == self.probe_fail_host:
                    hosts_payload.append({"host": ip, "ok": False, "error": "connection timed out"})
                else:
                    hosts_payload.append({
                        "host": ip, "ok": True, "nginx_bin": "/usr/sbin/nginx", "version": self.probe_version,
                        "run_user": "nginx", "include_patterns": ["/etc/nginx/conf.d/*.conf"],
                        "reload_mode": "systemctl", "syntax_ok": self.probe_syntax_ok, "syntax_output": self.probe_syntax_output,
                    })
            return {"ok": all(h["ok"] for h in hosts_payload), "hosts": hosts_payload}
        if action_id == "nginx_read_tree":
            files_list = [{"path": p, "sha256": _sha(c), "content": c} for p, c in sorted(self.files.items())]
            return {"ok": True, "hosts": [{"host": ip, "ok": True, "files": files_list} for ip in targets]}
        if action_id == "nginx_validate_stage":
            return {"ok": True, "hosts": [{"host": ip, "ok": True, "output": "nginx: configuration file test is successful"} for ip in targets]}
        if action_id == "nginx_apply":
            op_id = str(params.get("op_id") or "op")
            expected = params.get("expected_hashes") or {}
            for p, exp_sha in expected.items():
                cur = self.files.get(p)
                if cur is not None and _sha(cur) != exp_sha:
                    return {"ok": False, "hosts": [{"host": targets[0], "ok": False, "error": f"CAS mismatch on {p}"}]}
            self.backups[op_id] = dict(self.files)
            for item in (params.get("file_writes") or []):
                self.files[item["path"]] = item["content"]
            for p in (params.get("file_deletes") or []):
                self.files.pop(p, None)
            return {
                "ok": True,
                "hosts": [{"host": ip, "ok": True, "backup_dir": f"/var/backups/devops-nginx/{op_id}", "reload": "ok"} for ip in targets],
            }
        if action_id == "nginx_rollback":
            op_id = str(params.get("backup_id") or params.get("op_id") or "op")
            snap = self.backups.get(op_id)
            if snap is None:
                return {"ok": False, "hosts": [{"host": targets[0], "ok": False, "error": "backup not found"}]}
            self.files = dict(snap)
            return {"ok": True, "hosts": [{"host": ip, "ok": True, "restored": True} for ip in targets]}
        raise AssertionError(f"Unexpected nginx action {action_id}")


def test_nginx_cst_engine_preserves_comments_and_enforces_guardrails() -> None:
    files = [
        {"path": "/etc/nginx/nginx.conf", "sha256": _sha(SAMPLE_MAIN_CONF), "content": SAMPLE_MAIN_CONF},
        {"path": "/etc/nginx/conf.d/pay.conf", "sha256": _sha(SAMPLE_SITE_CONF), "content": SAMPLE_SITE_CONF},
    ]
    topo = build_nginx_topology(files)
    assert topo["summary"]["domain_count"] == 1
    assert topo["summary"]["upstream_count"] == 1
    assert topo["upstreams"]["pay_api"]["servers"][0]["weight"] == 60

    # 1. Comment-preserving weight update + add server
    res = apply_nginx_operations(
        files=files,
        main_conf="/etc/nginx/nginx.conf",
        include_patterns=["/etc/nginx/conf.d/*.conf"],
        operations=[
            NginxChangeOp(op="upstream_update_server", upstream_name="pay_api", addr="10.20.10.21:8080", weight=80, down=False),
            NginxChangeOp(op="upstream_add_server", upstream_name="pay_api", addr="10.20.10.23:8080", weight=20),
        ],
    )
    writes_map = {w["path"]: w["content"] for w in res["file_writes"]}
    new_pay = writes_map["/etc/nginx/conf.d/pay.conf"]
    assert "# Payment Gateway Upstream - DO NOT DELETE COMMENT" in new_pay
    assert "# primary node" in new_pay
    assert "# Core checkout route" in new_pay
    assert "server 10.20.10.21:8080 weight=80;" in new_pay
    assert "server 10.20.10.23:8080 weight=20;" in new_pay
    assert res["blast_radius"]["risk_level"] in ("L1", "L2")

    # 2. Zero-active upstream triggers L3 warning
    zero_res = apply_nginx_operations(
        files=files,
        main_conf="/etc/nginx/nginx.conf",
        include_patterns=["/etc/nginx/conf.d/*.conf"],
        operations=[
            NginxChangeOp(op="upstream_update_server", upstream_name="pay_api", addr="10.20.10.21:8080", down=True),
            NginxChangeOp(op="upstream_update_server", upstream_name="pay_api", addr="10.20.10.22:8080", down=True),
        ],
    )
    assert zero_res["blast_radius"]["risk_level"] == "L3"
    assert any("无活跃" in w and "502" in w for w in zero_res["blast_radius"]["warnings"])

    # 2b. create_site writes a new file into conf.d/*.conf
    site_res = apply_nginx_operations(
        files=files, main_conf="/etc/nginx/nginx.conf", include_patterns=["/etc/nginx/conf.d/*.conf"],
        operations=[NginxChangeOp(op="create_site", server_name="orders.example.local", listen="80", locations=[{"path": "/", "directives_block": "proxy_pass http://pay_api;"}])],
    )
    assert any(w["path"].startswith("/etc/nginx/conf.d/") and w["path"].endswith(".conf") for w in site_res["file_writes"])
    assert any("proxy_pass http://pay_api;" in w["content"] for w in site_res["file_writes"])

    # 3. Deleting a referenced upstream is blocked
    with pytest.raises(ValueError, match="引用"):
        apply_nginx_operations(
            files=files, main_conf="/etc/nginx/nginx.conf", include_patterns=["/etc/nginx/conf.d/*.conf"],
            operations=[NginxChangeOp(op="delete_upstream", upstream_name="pay_api")],
        )

    # 4. Policy-as-Code blocks forbidden directives and path traversal
    with pytest.raises(PermissionError, match="load_module"):
        audit_nginx_snippet("load_module modules/evil.so;")
    with pytest.raises(PermissionError, match="content_by_lua"):
        audit_nginx_snippet("location /x { content_by_lua_block { ngx.say('hi') } }")
    with pytest.raises(PermissionError, match="非法目录穿越|敏感路径"):
        audit_nginx_snippet("location /s { alias /etc/../etc/shadow; }")


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict[str, str]:
    r = await client.post("/api/v2/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"x-csrf-token": r.json()["csrf_token"]}


async def test_fine_grained_permissions_ldap_defaults_and_approval_isolation(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'perms.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, host_ops_executor=FakeNginxExecutor())
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as ea_apr_c:
            h_admin = await _login(admin_c, "admin", "Password123!")

            # 1. Permission catalog & LDAP default permissions
            cat = (await admin_c.get("/api/v2/auth/permissions/catalog")).json()
            assert cat["all_permission"] == "*"
            assert any(g["domain"] == "nginx" for g in cat["groups"])
            host_ops_group = next(g for g in cat["groups"] if g["domain"] == "host_ops")
            assert [it["code"] for it in host_ops_group["items"]] == ["host_ops:read", "host_ops:mutate"]

            r_ldap = await admin_c.put(
                "/api/v2/auth/ldap-default-permissions",
                headers=h_admin,
                json={"permissions": ["es_ops:use", "nginx:instance", "nginx:operate"]},
            )
            assert r_ldap.status_code == 200, r_ldap.text
            assert r_ldap.json()["permissions"] == ["es_ops:use", "nginx:instance", "nginx:operate"]

            # 2. Last-admin guard: removing '*' from sole admin returns 409
            users = (await admin_c.get("/api/v2/auth/users")).json()
            admin_id = next(u["id"] for u in users if u["username"] == "admin")
            r_demote = await admin_c.put(
                f"/api/v2/auth/users/{admin_id}",
                headers=h_admin,
                json={"permissions": ["es_ops:use"]},
            )
            assert r_demote.status_code == 409

            # 3. Create users with fine-grained permissions
            r_u1 = await admin_c.post("/api/v2/auth/users", headers=h_admin, json={
                "username": "alice", "display_name": "Alice", "password": "Password123!",
                "permissions": ["es_ops:use"],
            })
            assert r_u1.status_code == 200 and r_u1.json()["permissions"] == ["es_ops:use"]
            r_u2 = await admin_c.post("/api/v2/auth/users", headers=h_admin, json={
                "username": "ea_approver", "display_name": "EA Approver", "password": "Password123!",
                "permissions": ["elastalert:approve", "host_ops:approve"],
            })
            assert r_u2.status_code == 200
            assert r_u2.json()["permissions"] == ["elastalert:approve"]

            h_alice = await _login(alice_c, "alice", "Password123!")
            h_ea = await _login(ea_apr_c, "ea_approver", "Password123!")

            # 4. Alice (only es_ops:triage) cannot access nginx API
            assert (await alice_c.get("/api/v2/nginx/instances")).status_code == 403

            # 5. Per-domain approval isolation: elastalert:approve cannot approve host_ops approval
            async with app.state.db.session_factory() as sess:
                apr = Approval(
                    domain="host_ops", action="execute", title="HostOps Op",
                    target_ref="10.20.10.11", reason="test", status="pending",
                    requester="alice", payload={}, diff_summary={},
                )
                sess.add(apr)
                await sess.commit()
                await sess.refresh(apr)
                apr_id = apr.id

            # ea_approver should not see or approve host_ops approval
            r_list = await ea_apr_c.get("/api/v2/approvals")
            assert all(item["id"] != apr_id for item in r_list.json())
            r_try = await ea_apr_c.post(
                f"/api/v2/approvals/{apr_id}/approve",
                headers=h_ea,
                json={"expected_version": 1, "comment": "cross-domain"},
            )
            assert r_try.status_code == 403
            assert h_alice["x-csrf-token"]


async def test_nginx_v2_acl_sharing_self_approve_and_rollback_loop(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    fake_exec = FakeNginxExecutor()
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'nginx.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, host_ops_executor=fake_exec)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="owner_a", display_name="Owner A", auth_source="local", password_hash=hash_password("PassA123!"),
                     role="operator", permissions=["nginx:instance", "nginx:operate"], is_active=True),
                User(username="collab_b", display_name="Collab B", auth_source="local", password_hash=hash_password("PassB123!"),
                     role="operator", permissions=["nginx:operate"], is_active=True),
                User(username="outsider_c", display_name="Outsider C", auth_source="local", password_hash=hash_password("PassC123!"),
                     role="operator", permissions=["nginx:instance", "nginx:operate"], is_active=True),
            ])
            await sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as a_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as b_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as c_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            h_a = await _login(a_c, "owner_a", "PassA123!")
            h_b = await _login(b_c, "collab_b", "PassB123!")
            h_c = await _login(c_c, "outsider_c", "PassC123!")

            # 1. Setup bastion + simplified HostOpsScope (no allowed_roles / allowed_users!)
            r_host = await admin_c.put("/api/v2/settings/hosts/ng_bastion", headers=h_admin, json={
                "id": "ng_bastion", "name": "Nginx Bastion", "host": "10.20.0.2", "port": 22, "username": "opsadmin",
                "auth_type": "password", "password": "BastionSecret123", "roles": ["host_ops_bastion"], "enabled": True,
            })
            assert r_host.status_code == 200, r_host.text
            # Mark bastion host key trusted directly in DB (same pattern as host_ops tests)
            from app.db.models import ManagedHost
            async with app.state.db.session_factory() as sess:
                mh = await sess.get(ManagedHost, "ng_bastion")
                assert mh is not None
                mh.host_key_trusted = True
                mh.host_key_fingerprint = "SHA256:testfp"
                await sess.commit()

            r_scope = await admin_c.put("/api/v2/host-ops/scopes/pay_dev", headers=h_admin, json={
                "id": "pay_dev", "name": "Pay Dev CIDR", "bastion_host_id": "ng_bastion",
                "cidrs": ["10.20.10.0/24"], "allowed_actions": ["*"], "enabled": True,
            })
            assert r_scope.status_code == 200, r_scope.text

            # 2. CIDR fence blocks out-of-scope registration; in-scope succeeds for owner_a
            r_deny = await a_c.post("/api/v2/nginx/instances", headers=h_a, json={
                "name": "Bad IP", "nodes": ["10.99.99.9"], "conf_path": "/etc/nginx/nginx.conf",
            })
            assert r_deny.status_code == 403

            r_reg = await a_c.post("/api/v2/nginx/instances", headers=h_a, json={
                "name": "Pay Gateway", "nodes": ["10.20.10.11", "10.20.10.12"], "conf_path": "/etc/nginx/nginx.conf",
            })
            assert r_reg.status_code == 200, r_reg.text
            inst_id = r_reg.json()["id"]
            assert r_reg.json()["is_owner"] is True and r_reg.json()["can_approve"] is True

            # Anti-hijack: outsider_c cannot re-register same (bastion, ip, conf_path)
            r_dup = await c_c.post("/api/v2/nginx/instances", headers=h_c, json={
                "name": "Hijack", "nodes": ["10.20.10.11"], "conf_path": "/etc/nginx/nginx.conf",
            })
            assert r_dup.status_code == 422

            # 3. Strict user-level isolation: collab_b & outsider_c see nothing; admin sees all
            assert (await b_c.get("/api/v2/nginx/instances")).json() == []
            assert (await c_c.get(f"/api/v2/nginx/instances/{inst_id}/topology")).status_code == 403
            assert len((await admin_c.get("/api/v2/nginx/instances")).json()) == 1

            # 4. Flat sharing: owner_a shares with collab_b; collab_b cannot re-share or delete
            r_sh = await a_c.post(f"/api/v2/nginx/instances/{inst_id}/shares", headers=h_a, json={"username": "collab_b"})
            assert r_sh.status_code == 200 and "collab_b" in r_sh.json()["shared_users"]
            assert (await b_c.post(f"/api/v2/nginx/instances/{inst_id}/shares", headers=h_b, json={"username": "outsider_c"})).status_code == 403
            assert (await b_c.delete(f"/api/v2/nginx/instances/{inst_id}", headers=h_b)).status_code == 403

            # 5. Topology caching + ?refresh=true refreshes both probe_meta and live tree + /probe endpoint
            read_cnt_before = sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_read_tree")
            probe_cnt_before = sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_probe")
            r_topo = await b_c.get(f"/api/v2/nginx/instances/{inst_id}/topology")
            assert r_topo.status_code == 200 and r_topo.json()["summary"]["domain_count"] == 1
            assert r_topo.json()["cached"] is False
            assert sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_read_tree") == read_cnt_before + 1
            assert sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_probe") == probe_cnt_before

            r_topo_cached = await b_c.get(f"/api/v2/nginx/instances/{inst_id}/topology")
            assert r_topo_cached.status_code == 200 and r_topo_cached.json()["cached"] is True
            assert sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_read_tree") == read_cnt_before + 1

            # Simulate syntax warning & version update on nodes, then ?refresh=true must refresh probe_meta
            fake_exec.probe_version = "nginx/1.26.1"
            fake_exec.probe_syntax_ok = False
            fake_exec.probe_syntax_output = "nginx: [emerg] unknown directive"
            r_topo_refresh = await b_c.get(f"/api/v2/nginx/instances/{inst_id}/topology?refresh=true")
            assert r_topo_refresh.status_code == 200 and r_topo_refresh.json()["cached"] is False
            assert sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_read_tree") == read_cnt_before + 2
            assert sum(1 for c in fake_exec.calls if c["action_id"] == "nginx_probe") == probe_cnt_before + 1
            assert r_topo_refresh.json()["instance"]["probe_meta"]["version"] == "nginx/1.26.1"
            assert r_topo_refresh.json()["instance"]["probe_meta"]["syntax_ok"] is False
            assert "unknown directive" in r_topo_refresh.json()["instance"]["probe_meta"]["syntax_output"]

            # Re-probe endpoint: outsider blocked (403); partial host failure returns 502; fix recovers syntax_ok=True and invalidates cache
            assert (await c_c.post(f"/api/v2/nginx/instances/{inst_id}/probe", headers=h_c)).status_code == 403
            fake_exec.probe_fail_host = "10.20.10.12"
            r_probe_fail = await b_c.post(f"/api/v2/nginx/instances/{inst_id}/probe", headers=h_b)
            assert r_probe_fail.status_code == 502 and "10.20.10.12" in r_probe_fail.text

            fake_exec.probe_fail_host = None
            fake_exec.probe_syntax_ok = True
            fake_exec.probe_syntax_output = "syntax is ok"
            r_probe_ok = await b_c.post(f"/api/v2/nginx/instances/{inst_id}/probe", headers=h_b)
            assert r_probe_ok.status_code == 200, r_probe_ok.text
            assert r_probe_ok.json()["probe_meta"]["syntax_ok"] is True
            assert r_probe_ok.json()["probe_meta"]["version"] == "nginx/1.26.1"
            # Probe invalidates topology cache so next GET /topology fetches live tree
            r_topo_after_probe = await b_c.get(f"/api/v2/nginx/instances/{inst_id}/topology")
            assert r_topo_after_probe.status_code == 200 and r_topo_after_probe.json()["cached"] is False
            assert r_topo_after_probe.json()["instance"]["probe_meta"]["syntax_ok"] is True

            r_draft_b = await b_c.post(f"/api/v2/nginx/instances/{inst_id}/draft", headers=h_b, json={
                "reason": "调权至 80",
                "operations": [{"op": "upstream_update_server", "upstream_name": "pay_api", "addr": "10.20.10.21:8080", "weight": 80}],
            })
            assert r_draft_b.status_code == 200, r_draft_b.text
            draft_b = r_draft_b.json()
            assert draft_b["can_self_approve"] is False

            r_prop_b = await b_c.post(f"/api/v2/nginx/instances/{inst_id}/propose", headers=h_b, json={
                "draft": draft_b, "reason": "协作者提单调权至 80",
            })
            assert r_prop_b.status_code == 200, r_prop_b.text
            apr_b = r_prop_b.json()

            # collab_b cannot self-approve
            apr_b_id = apr_b["approval_id"]
            assert (await b_c.post(f"/api/v2/approvals/{apr_b_id}/approve", headers=h_b, json={"expected_version": 1})).status_code == 403

            # owner_a approves collab_b's proposal -> applied on both nodes
            r_app_b = await a_c.post(f"/api/v2/approvals/{apr_b_id}/approve", headers=h_a, json={"expected_version": 1})
            assert r_app_b.status_code == 200, r_app_b.text
            assert r_app_b.json()["status"] == "applied"
            assert "server 10.20.10.21:8080 weight=80;" in fake_exec.files["/etc/nginx/conf.d/pay.conf"]
            # Apply invalidates cached topology so next read pulls fresh live config
            r_topo_post_apply = await a_c.get(f"/api/v2/nginx/instances/{inst_id}/topology")
            assert r_topo_post_apply.status_code == 200 and r_topo_post_apply.json()["cached"] is False
            assert r_topo_post_apply.json()["upstreams"]["pay_api"]["servers"][0]["weight"] == 80

            # owner_a rolls back -> restored to weight=60
            published_hash = _sha(fake_exec.files["/etc/nginx/conf.d/pay.conf"])
            async def partial_rollback(*, targets, **kwargs):
                return {"ok": False, "hosts": [
                    {"host": targets[0], "ok": True}, {"host": targets[1], "ok": False, "error": "CAS conflict"},
                ]}

            with monkeypatch.context() as scoped:
                scoped.setattr(fake_exec, "execute_nginx_action", partial_rollback)
                failed = await a_c.post(f"/api/v2/approvals/{apr_b_id}/rollback", headers=h_a, json={"expected_version": r_app_b.json()["version"]})
            assert failed.status_code == 422 and "仅部分回滚成功" in failed.text
            saved = (await a_c.get(f"/api/v2/approvals/{apr_b_id}")).json()
            assert saved["status"] == "applied" and saved["result"]["backup_id"] == r_app_b.json()["result"]["backup_id"]
            assert saved["result"]["rollback_attempt"]["completed_hosts"] == ["10.20.10.11"]
            assert saved["result"]["rollback_attempt"]["failed_hosts"] == ["10.20.10.12"]
            r_rb = await a_c.post(f"/api/v2/approvals/{apr_b_id}/rollback", headers=h_a, json={"expected_version": saved["version"]})
            assert r_rb.status_code == 200, r_rb.text
            assert "rollback_attempt" not in r_rb.json()["result"]
            assert fake_exec.calls[-1]["params"]["expected_post_hashes"]["/etc/nginx/conf.d/pay.conf"] == published_hash
            assert r_rb.json()["status"] == "rolled_back"
            assert "server 10.20.10.21:8080 weight=60;" in fake_exec.files["/etc/nginx/conf.d/pay.conf"]

            # 6. Owner self-approve on own Nginx instance succeeds!
            r_draft_a = await a_c.post(f"/api/v2/nginx/instances/{inst_id}/draft", headers=h_a, json={
                "reason": "Owner 自审加节点",
                "operations": [{"op": "upstream_add_server", "upstream_name": "pay_api", "addr": "10.20.10.25:8080", "weight": 30}],
            })
            assert r_draft_a.status_code == 200 and r_draft_a.json()["can_self_approve"] is True
            r_prop_a = await a_c.post(f"/api/v2/nginx/instances/{inst_id}/propose", headers=h_a, json={
                "draft": r_draft_a.json(), "reason": "Owner 自审加节点",
            })
            apr_a_id = r_prop_a.json()["approval_id"]
            r_self = await a_c.post(f"/api/v2/approvals/{apr_a_id}/approve", headers=h_a, json={"expected_version": 1})
            assert r_self.status_code == 200, r_self.text
            assert r_self.json()["status"] == "applied"
            assert "10.20.10.25:8080 weight=30;" in fake_exec.files["/etc/nginx/conf.d/pay.conf"]
            assert h_c["x-csrf-token"]


def test_nginx_universal_include_expansion_stream_and_cross_file_patch() -> None:
    files = [
        {
            "path": "/etc/nginx/nginx.conf",
            "is_main": True,
            "content": (
                "http { include vhosts/*.conf; }\n"
                "stream { include stream.d/*.conf; }\n"
            ),
        },
        {
            "path": "/etc/nginx/vhosts/shop.conf",
            "content": (
                "upstream shop_be {\n"
                "    include ../backends/shop_nodes.conf;\n"
                "}\n"
                "server {\n"
                "    listen 443 ssl;\n"
                "    server_name shop.example.com;\n"
                "    include locations/shop_*.conf;\n"
                "}\n"
                "server {\n"
                "    listen 80;\n"
                "    server_name shop.example.com;\n"
                "    return 301 https://$host$request_uri;\n"
                "}\n"
            ),
        },
        {
            "path": "/etc/nginx/backends/shop_nodes.conf",
            "content": "server 10.1.0.10:8080 weight=60;\nserver 10.1.0.11:8080 weight=40;\n",
        },
        {
            "path": "/etc/nginx/locations/shop_api.conf",
            "content": (
                "location ^~ /api/ {\n"
                "    include snippets/proxy_common.conf;\n"
                "    proxy_pass http://shop_be;\n"
                "    location = /api/health {\n"
                "        return 200 \"ok\";\n"
                "    }\n"
                "}\n"
            ),
        },
        {
            "path": "/etc/nginx/snippets/proxy_common.conf",
            "content": "proxy_read_timeout 45s;\n",
        },
        {
            "path": "/etc/nginx/stream.d/mysql.conf",
            "content": (
                "upstream db_pool { server 10.2.0.20:3306; }\n"
                "server { listen 3306; proxy_pass db_pool; }\n"
            ),
        },
    ]

    topo = build_nginx_topology(files, main_conf="/etc/nginx/nginx.conf")
    assert "shop_be" in topo["upstreams"] and len(topo["upstreams"]["shop_be"]["servers"]) == 2
    assert topo["upstreams"]["shop_be"]["servers"][0]["file_path"] == "/etc/nginx/backends/shop_nodes.conf"
    assert "db_pool" in topo["upstreams"] and len(topo["upstreams"]["db_pool"]["servers"]) == 1

    # Expect 3 servers: 443 shop (2 routes incl. nested location), 80 shop (server-level 301), 3306 stream
    assert len(topo["domains"]) == 3
    d_ssl = next(d for d in topo["domains"] if d["listen"] == "443")
    assert [r["path"] for r in d_ssl["routes"]] == ["/api/", "/api/health"]
    assert d_ssl["routes"][0]["file_path"] == "/etc/nginx/locations/shop_api.conf"
    assert d_ssl["routes"][0]["target_type"] == "upstream" and d_ssl["routes"][0]["target"] == "shop_be"
    assert any("45s" in p for p in d_ssl["routes"][0]["policies"])

    d_redirect = next(d for d in topo["domains"] if d["listen"] == "80")
    assert len(d_redirect["routes"]) == 1 and d_redirect["routes"][0]["target_type"] == "return"

    d_stream = next(d for d in topo["domains"] if d["listen"] == "3306")
    assert d_stream["routes"][0]["mod"] == "stream"
    assert d_stream["routes"][0]["target_type"] == "upstream" and d_stream["routes"][0]["target"] == "db_pool"

    # Patching an included upstream server and included location MUST write their respective sub-files!
    res = apply_nginx_operations(
        files=files,
        main_conf="/etc/nginx/nginx.conf",
        include_patterns=["vhosts/*.conf"],
        operations=[
            NginxChangeOp(op="upstream_update_server", upstream_name="shop_be", addr="10.1.0.10:8080", down=True),
            NginxChangeOp(op="upsert_location", server_name="shop.example.com", listen="443", modifier="=", path="/api/health", directives_block='return 200 "healthy";'),
        ],
    )
    written = {w["path"]: w["content"] for w in res["file_writes"]}
    assert "/etc/nginx/backends/shop_nodes.conf" in written
    assert "server 10.1.0.10:8080 weight=60 down;" in written["/etc/nginx/backends/shop_nodes.conf"]
    assert "/etc/nginx/locations/shop_api.conf" in written
    assert 'return 200 "healthy";' in written["/etc/nginx/locations/shop_api.conf"]
    assert "/etc/nginx/vhosts/shop.conf" not in written


def test_nginx_forward_proxy_connect_resolver_and_generic_pass() -> None:
    files = [
        {
            "path": "/etc/nginx/nginx.conf",
            "is_main": True,
            "content": (
                "http {\n"
                "    resolver 10.0.0.53 10.0.0.54 valid=300s ipv6=off;\n"
                "    include conf.d/*.conf;\n"
                "}\n"
            ),
        },
        {
            "path": "/etc/nginx/conf.d/proxy.conf",
            "content": (
                "server {\n"
                "    listen 3128;\n"
                "    proxy_connect;\n"
                "    proxy_connect_allow 443 563;\n"
                "    proxy_connect_connect_timeout 10s;\n"
                "    proxy_connect_read_timeout 15s;\n"
                "    location / {\n"
                "        proxy_pass http://$http_host$request_uri;\n"
                "    }\n"
                "}\n"
                "server {\n"
                "    listen 8443;\n"
                "    resolver 8.8.8.8 valid=60s;\n"
                "    proxy_connect;\n"
                "    proxy_connect_allow all;\n"
                "}\n"
                "upstream grpc_be { server 10.3.0.10:50051; }\n"
                "server {\n"
                "    listen 50051;\n"
                "    server_name grpc.internal;\n"
                "    location / {\n"
                "        grpc_pass grpc://grpc_be;\n"
                "    }\n"
                "}\n"
            ),
        },
    ]
    topo = build_nginx_topology(files, main_conf="/etc/nginx/nginx.conf")
    assert len(topo["domains"]) == 3

    d_3128 = next(d for d in topo["domains"] if d["listen"] == "3128")
    assert d_3128["name"] == "forward-proxy:3128"
    assert len(d_3128["routes"]) == 2
    r_conn, r_http = d_3128["routes"]
    assert r_conn["mod"] == "CONNECT" and r_conn["target_type"] == "forward_proxy"
    assert "443 563" in r_conn["target"]
    assert "允许端口 443 563" in r_conn["policies"]
    assert "DNS 10.0.0.53, 10.0.0.54" in r_conn["policies"]
    assert r_http["target_type"] == "proxy_pass" and "$http_host" in r_http["target"]
    assert "DNS 10.0.0.53, 10.0.0.54" in r_http["policies"]

    d_8443 = next(d for d in topo["domains"] if d["listen"] == "8443")
    assert d_8443["name"] == "forward-proxy:8443"
    assert len(d_8443["routes"]) == 1
    assert d_8443["routes"][0]["target_type"] == "forward_proxy"
    assert "DNS 8.8.8.8" in d_8443["routes"][0]["policies"]

    d_grpc = next(d for d in topo["domains"] if d["name"] == "grpc.internal")
    assert d_grpc["routes"][0]["target_type"] == "upstream" and d_grpc["routes"][0]["target"] == "grpc_be"


def test_nginx_logrotate_extraction_and_ownership_preserving_render() -> None:
    from app.domains.nginx.logrotate import extract_nginx_log_and_pid_paths, render_logrotate_config

    files = [
        {
            "path": "/opt/app/nginx/conf/nginx.conf",
            "is_main": True,
            "content": (
                "pid logs/nginx.pid;\n"
                "error_log logs/error.log warn;\n"
                "http {\n"
                "    access_log logs/access.log main;\n"
                "    access_log off;\n"
                "    access_log syslog:server=127.0.0.1:514;\n"
                "    access_log /var/log/nginx/$host.log;\n"
                "}\n"
            ),
        },
        {
            "path": "/opt/app/nginx/conf/conf.d/app.conf",
            "content": "server { listen 80; access_log /data/logs/app_access.log; }\n",
        },
    ]
    ext = extract_nginx_log_and_pid_paths(files, "/opt/app/nginx/conf/nginx.conf")
    assert ext["pid_path"] == "/opt/app/nginx/logs/nginx.pid"
    assert ext["log_paths"] == [
        "/opt/app/nginx/logs/error.log",
        "/opt/app/nginx/logs/access.log",
        "/data/logs/app_access.log",
    ]
    assert ext["skipped_dynamic"] == ["/var/log/nginx/$host.log"]

    rendered = render_logrotate_config(
        log_owners=[
            {"path": "/opt/app/nginx/logs/error.log", "owner": "appuser", "group": "appgrp", "mode": "0640"},
            {"path": "/opt/app/nginx/logs/access.log", "owner": "appuser", "group": "appgrp", "mode": "0640"},
            {"path": "/data/logs/app_access.log", "owner": "nginx", "group": "nginx", "mode": "0644"},
        ],
        rotate_days=14,
        pid_path=ext["pid_path"],
        nginx_bin="/opt/app/nginx/sbin/nginx",
        conf_path="/opt/app/nginx/conf/nginx.conf",
        exec_user="appuser",
        exec_group="appgrp",
        instance_name="订单网关",
    )
    assert "daily" in rendered and "rotate 14" in rendered
    assert "su appuser appgrp" in rendered and "create 0640 appuser appgrp" in rendered
    assert "su nginx nginx" in rendered and "create 0644 nginx nginx" in rendered
    assert 'kill -USR1 "$(cat "/opt/app/nginx/logs/nginx.pid")"' in rendered

    # Fallback reopen without pid_path MUST carry -p <prefix>/ when nginx_prefix is set
    rendered_reopen = render_logrotate_config(
        log_owners=[{"path": "/APS/usr/ttsappas/ttsp_web_ng/logs/access.log", "owner": "ttsappas", "group": "ttsappas", "mode": "0640"}],
        rotate_days=7,
        pid_path="",
        nginx_bin="/APS/usr/ttsappas/ttsp_web_ng/sbin/nginx",
        conf_path="/APS/usr/ttsappas/ttsp_web_ng/conf/nginx.conf",
        nginx_prefix="/APS/usr/ttsappas/ttsp_web_ng",
        exec_user="ttsappas",
        exec_group="ttsappas",
        instance_name="ttsp_web_ng",
    )
    assert "-p /APS/usr/ttsappas/ttsp_web_ng/ -s reopen -c /APS/usr/ttsappas/ttsp_web_ng/conf/nginx.conf" in rendered_reopen

    from app.domains.nginx.service import _validate_optional_prefix
    assert _validate_optional_prefix("/APS/usr/ttsappas/ttsp_web_ng/") == "/APS/usr/ttsappas/ttsp_web_ng"
    assert _validate_optional_prefix("") == ""
    with pytest.raises(ValueError):
        _validate_optional_prefix("/APS/../etc")
    with pytest.raises(PermissionError):
        _validate_optional_prefix("/root/.ssh")


@pytest.mark.asyncio
async def test_pending_approvals_badge_scoped_by_permission_and_delete_rbac(tmp_path: Path) -> None:
    from app.db.models import Approval

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'apr_scope.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with (
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as adm_c,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as alice_c,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as bob_c,
            httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as charlie_c,
        ):
            h_adm = await _login(adm_c, "admin", "Password123!")
            for uname, perms in (
                ("alice", ["nginx:instance"]),
                ("bob", ["nginx:operate"]),
                ("charlie", ["es_ops:use"]),
            ):
                r_u = await adm_c.post("/api/v2/auth/users", headers=h_adm, json={
                    "username": uname, "display_name": uname, "password": "Password123!", "role": "operator", "permissions": perms,
                })
                assert r_u.status_code == 200, r_u.text

            h_alice = await _login(alice_c, "alice", "Password123!")
            h_bob = await _login(bob_c, "bob", "Password123!")
            h_charlie = await _login(charlie_c, "charlie", "Password123!")

            async with app.state.db.session_factory() as db:
                db.add_all([
                    Approval(
                        id="apr_ngx_1", domain="nginx", action="update", title="调整订单网关权重",
                        target_ref="ngx_1", reason="灰度切流", status="pending", requester="alice",
                        payload={"owner_username": "alice", "shared_users": ["bob"]},
                        diff_summary={}, preview_digest="d1",
                    ),
                    Approval(
                        id="apr_ea_1", domain="elastalert", action="update", title="调整超时告警阈值",
                        target_ref="pay/timeout.yaml", reason="降噪", status="pending", requester="admin",
                        payload={}, diff_summary={}, preview_digest="d2",
                    ),
                    Approval(
                        id="apr_busy_1", domain="elastalert", action="update", title="执行中的审批单",
                        target_ref="pay/busy.yaml", reason="测试", status="applying", requester="admin",
                        payload={}, diff_summary={}, preview_digest="d3",
                    ),
                ])
                await db.commit()

            # 1. Pending badge count MUST strictly match each user's visible pending approvals
            assert (await adm_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 2
            assert (await alice_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 1
            assert (await bob_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 1
            # Charlie has NO permission for nginx or elastalert -> sees 0 records AND 0 pending badge!
            assert (await charlie_c.get("/api/v2/approvals")).json() == []
            assert (await charlie_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 0

            # 2. Delete RBAC: invisible -> 404, viewer-only -> 403, applying -> 409, owner/requester/admin -> 200
            assert (await charlie_c.delete("/api/v2/approvals/apr_ngx_1", headers=h_charlie)).status_code == 404
            assert (await bob_c.delete("/api/v2/approvals/apr_ngx_1", headers=h_bob)).status_code == 403
            assert (await adm_c.delete("/api/v2/approvals/apr_busy_1", headers=h_adm)).status_code == 409

            r_del_alice = await alice_c.delete("/api/v2/approvals/apr_ngx_1", headers=h_alice)
            assert r_del_alice.status_code == 200 and r_del_alice.json()["deleted"] is True
            assert (await alice_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 0
            assert (await bob_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 0

            r_del_adm = await adm_c.delete("/api/v2/approvals/apr_ea_1", headers=h_adm)
            assert r_del_adm.status_code == 200
            assert (await adm_c.get("/api/v2/settings/health")).json()["counts"]["pending_approvals"] == 0


async def test_users_list_pagination_and_filters(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_AUTH_DISABLED=True, APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'users_page.db'}", REDIS_URL="",
        APP_SECRET_KEY="test-secret-key-for-users-pagination-1234",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            for i in range(1, 13):
                src = "ldap" if i % 2 == 0 else "local"
                r = await client.post("/api/v2/auth/users", json={
                    "username": f"ops_user_{i:02d}",
                    "display_name": f"运维成员 {i:02d}",
                    "password": "StrongPassword123!" if src == "local" else "",
                    "auth_source": src,
                    "is_active": i != 12,
                    "permissions": ["es_ops:use"],
                })
                assert r.status_code == 200, r.text

            legacy_data = (await client.get("/api/v2/auth/users")).json()
            assert isinstance(legacy_data, list) and len(legacy_data) >= 12

            p1 = (await client.get("/api/v2/auth/users?page=1&page_size=5")).json()
            p2 = (await client.get("/api/v2/auth/users?page=2&page_size=5")).json()
            assert p1["page"] == 1 and p1["page_size"] == 5 and p1["total"] == len(legacy_data)
            assert len(p1["items"]) == 5 and len(p2["items"]) == 5 and p1["total_pages"] >= 3
            assert {u["id"] for u in p1["items"]}.isdisjoint({u["id"] for u in p2["items"]})

            ldap_inactive = (await client.get("/api/v2/auth/users?page=1&page_size=10&auth_source=ldap&status=inactive")).json()
            assert ldap_inactive["total"] == 1 and ldap_inactive["items"][0]["username"] == "ops_user_12"

            searched = (await client.get("/api/v2/auth/users?page=1&page_size=10&q=ops_user_07")).json()
            assert searched["total"] == 1 and searched["items"][0]["username"] == "ops_user_07"


def _build_large_nginx_topo(num_upstreams: int = 80, single_server_routes: int = 120) -> dict[str, Any]:
    up_blocks = []
    loc_blocks = []
    for i in range(num_upstreams):
        up_blocks.append(
            f"upstream svc_pool_{i:03d} {{\n"
            f"    # Upstream comment padding line for svc_pool_{i:03d} {'x' * 80}\n"
            f"    server 10.88.{i // 20}.{10 + (i % 20)}:8080 weight=5;\n"
            f"    server 10.88.{i // 20}.{50 + (i % 20)}:8080 backup;\n"
            f"}}\n"
        )
    for j in range(single_server_routes):
        up_name = f"svc_pool_{j % num_upstreams:03d}"
        extra = "proxy_read_timeout 180s;\n        proxy_set_header X-Trace-Special enabled;" if j == 77 else "proxy_read_timeout 30s;"
        loc_blocks.append(
            f"    location ^~ /api/svc_{j:03d}/ {{\n"
            f"        # Route comment padding for route {j:03d} {'y' * 120}\n"
            f"        {extra}\n"
            f"        proxy_pass http://{up_name};\n"
            f"    }}\n"
        )
    conf = (
        "http {\n"
        + "\n".join(up_blocks)
        + "\nserver {\n"
        + "    listen 8443 ssl;\n"
        + "    server_name gateway.example.local alias-gw.internal;\n"
        + "".join(loc_blocks)
        + "}\n}\n"
    )
    files = [{"path": "/etc/nginx/nginx.conf", "sha256": _sha(conf), "content": conf, "is_main": True}]
    topo = build_nginx_topology(files, main_conf="/etc/nginx/nginx.conf")
    return {
        "instance": {
            "id": "ngx_large_1", "name": "核心网关", "nodes": ["10.1.1.1"],
            "conf_path": "/etc/nginx/nginx.conf", "probe_meta": {"version": "nginx/1.24.0", "syntax_ok": True},
        },
        "domains": topo["domains"],
        "upstreams": topo["upstreams"],
        "references": topo["references"],
        "summary": topo["summary"],
        "file_count": 1,
        "truncated": False,
        "included_files": ["/etc/nginx/nginx.conf"],
        "warnings": [],
        "cached": False,
        "fetched_at": "2026-12-09T09:00:00+00:00",
    }


def test_nginx_topology_agent_view_never_truncates_mid_json_and_supports_drilldown() -> None:
    import json
    from app.agent_sdk.tools import ToolOutput
    from app.domains.nginx.topology_view import MAX_TOPOLOGY_MODEL_CHARS, format_topology_for_agent

    raw_topo = _build_large_nginx_topo(num_upstreams=80, single_server_routes=120)
    assert len(json.dumps(raw_topo, ensure_ascii=False)) > 50_000

    # 1. Default overview fits safely under 24k ToolOutput cap, stays valid JSON, and preserves BOTH domains & upstreams
    overview = format_topology_for_agent(raw_topo)
    model_text = ToolOutput(data=overview).as_model_text(max_chars=24_000)
    assert "...[truncated" not in model_text
    assert len(model_text) <= MAX_TOPOLOGY_MODEL_CHARS
    parsed = json.loads(model_text)
    assert parsed["view"]["truncated"] is True
    assert parsed["view"]["next_step_hint"]
    assert parsed["domains"] and parsed["upstreams"]
    assert "snippet" not in parsed["domains"][0]["routes"][0]
    assert "snippet" not in next(iter(parsed["upstreams"].values()))

    # 2. Bi-directional query by backend IP returns matched upstream AND only referencing routes
    by_ip = format_topology_for_agent(raw_topo, query="10.88.2.25")  # svc_pool_055 -> i=55: 55//20=2, 10+(55%20)=25
    assert list(by_ip["upstreams"].keys()) == ["svc_pool_055"]
    matched_paths = [r["path"] for d in by_ip["domains"] for r in d["routes"]]
    assert matched_paths == ["/api/svc_055/"]
    assert by_ip["view"]["truncated"] is False

    # 3. Query by snippet directive (e.g. X-Trace-Special) finds exact route and pulls referenced upstream
    by_directive = format_topology_for_agent(raw_topo, query="X-Trace-Special")
    assert [r["path"] for d in by_directive["domains"] for r in d["routes"]] == ["/api/svc_077/"]
    assert "svc_pool_077" in by_directive["upstreams"]

    # 4. Query by secondary server_name alias matches site
    by_alias = format_topology_for_agent(raw_topo, query="alias-gw.internal")
    assert by_alias["view"]["matched_domains"] == 1
    assert by_alias["view"]["matched_routes"] == 120

    # 5. block_id drill-down automatically includes full snippet for route AND linked upstream
    bid = by_directive["domains"][0]["routes"][0]["block_id"]
    drill = format_topology_for_agent(raw_topo, block_id=bid)
    assert drill["view"]["include_snippets"] is True
    assert "proxy_read_timeout 180s;" in drill["domains"][0]["routes"][0]["snippet"]
    assert "upstream svc_pool_077" in drill["upstreams"]["svc_pool_077"]["snippet"]

    # 6. Flattened route pagination works even inside a single server with 120 routes
    p1 = format_topology_for_agent(raw_topo, section="domains", offset=0, limit=30)
    p2 = format_topology_for_agent(raw_topo, section="domains", offset=30, limit=30)
    p1_paths = [r["path"] for d in p1["domains"] for r in d["routes"]]
    p2_paths = [r["path"] for d in p2["domains"] for r in d["routes"]]
    assert len(p1_paths) == 30 and len(p2_paths) == 30
    assert set(p1_paths).isdisjoint(set(p2_paths))
    assert p1_paths[0] == "/api/svc_000/" and p2_paths[0] == "/api/svc_030/"

    # 7. Files section pagination
    fview = format_topology_for_agent(raw_topo, section="files", query="nginx.conf")
    assert fview["included_files"] == ["/etc/nginx/nginx.conf"]
    assert fview["view"]["truncated"] is False


def test_ssh_executor_nginx_stdout_limit_and_overflow_error(monkeypatch: pytest.MonkeyPatch) -> None:
    import base64
    import io
    from app.domains.host_ops import executor as ex_mod

    assert ex_mod.MAX_NGINX_STDOUT_BYTES == 16_777_216
    monkeypatch.setattr(ex_mod, "MAX_NGINX_STDOUT_BYTES", 64)

    class _FakeKey:
        def asbytes(self) -> bytes:
            return b"fake-key-bytes"

    class _FakeChan:
        def settimeout(self, _t: float) -> None:
            pass

        def exec_command(self, _cmd: str) -> None:
            pass

        def sendall(self, _data: bytes) -> None:
            pass

        def shutdown_write(self) -> None:
            pass

        def makefile(self, _mode: str) -> io.BytesIO:
            return io.BytesIO(b"{" + b"a" * 100 + b"}")

        def makefile_stderr(self, _mode: str) -> io.BytesIO:
            return io.BytesIO(b"")

    class _FakeTransport:
        def __init__(self, _addr: tuple[str, int]) -> None:
            pass

        def start_client(self, timeout: float = 5.0) -> None:
            pass

        def get_remote_server_key(self) -> _FakeKey:
            return _FakeKey()

        def auth_password(self, _u: str, _p: str) -> None:
            pass

        def open_session(self, timeout: float = 5.0) -> _FakeChan:
            return _FakeChan()

        def close(self) -> None:
            pass

    monkeypatch.setattr(ex_mod.paramiko, "Transport", _FakeTransport)
    fp = "SHA256:" + base64.b64encode(hashlib.sha256(b"fake-key-bytes").digest()).decode().rstrip("=")
    exe = SshHostOpsExecutor()
    with pytest.raises(ex_mod.HostOpsExecutionError) as exc_info:
        exe._invoke_sync(
            host_cfg={
                "host": "10.0.0.1", "port": 22, "ssh_user": "opsadmin", "password": "pw",
                "host_key_trusted": True, "host_key_fingerprint": fp,
            },
            payload={"action": "nginx_read_tree", "targets": ["10.0.0.2"], "params": {}},
            timeout_seconds=10.0,
        )
    assert exc_info.value.code == "output_too_large"
