"""Comprehensive backend tests for Platform Core, Agent SDK, ES Ops DAG, V1 Importer, and Network."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.domains.es_ops.dag_engine import DagEdge, DagNode, PlaybookGraph, run_dag
from app.domains.es_ops.expressions import TypedRunState, eval_expression, render_template
from app.domains.es_ops.guardrails import GuardrailError, parse_time_window, validate_readonly_sql
from app.domains.es_ops.v1_importer import import_v1_playbook
from app.domains.host_ops.executor import SshHostOpsExecutor
from app.infra.crypto import SecretBox, crypto_transform, redact_sensitive, sm3_hex
from app.main import create_app


def test_sm3_official_vector_and_secret_box(tmp_path: Path) -> None:
    assert sm3_hex("abc") == "66c7f0f462eeedd9d1f2d46bdc10e4e24167c4875cf2f7a2297da02b8f4ba8e0"
    assert crypto_transform("aGVsbG8=", "base64_decode") == "hello"
    box = SecretBox.from_settings("unit-test-master-secret-key-2026", tmp_path)
    enc = box.encrypt("super-secret-password")
    assert enc.startswith("enc:v1:")
    assert box.decrypt(enc) == "super-secret-password"
    redacted = redact_sensitive({"es_password": "p1", "nested": {"api_key": "k2", "host": "10.0.0.1"}})
    assert redacted["es_password"] == "[REDACTED]"
    assert redacted["nested"]["api_key"] == "[REDACTED]"
    assert redacted["nested"]["host"] == "10.0.0.1"


def test_typed_run_state_and_pipe_expressions() -> None:
    state = TypedRunState(
        inputs={"phone": "13800138000"},
        nodes={
            "q1": {
                "rows": [
                    {"traceId": "t-1", "payload": "eyJvcmRlcklkIjoiT1JEMTIzIn0="},
                    {"traceId": "t-1", "payload": "eyJvcmRlcklkIjoiT1JEMTIzIn0="},
                    {"traceId": "t-2"},
                ]
            }
        },
        vars={"region": "prod"},
    )
    assert eval_expression("inputs.phone | sm3", state) == sm3_hex("13800138000")
    assert eval_expression("nodes.q1.rows.0.payload | base64_decode | json_get('orderId')", state) == "ORD123"
    assert eval_expression("nodes.q1.rows | pluck('traceId') | unique | join(',')", state) == "t-1,t-2"
    assert render_template("SELECT * WHERE trace='{{ nodes.q1.rows | pluck('traceId') | first }}'", state) == "SELECT * WHERE trace='t-1'"


def test_time_window_and_readonly_sql_guardrails() -> None:
    now = datetime(2026, 11, 24, 6, 0, 0, tzinfo=timezone.utc)  # 14:00 Asia/Shanghai
    tw = parse_time_window("用户2026-11-24 10:30:00领券失败", now=now)
    assert tw["source"] == "explicit_datetime"
    assert tw["start_utc"] == "2026-11-24T02:00:00Z"
    assert tw["end_utc"] == "2026-11-24T03:00:00Z"
    assert "LIMIT 100" in validate_readonly_sql("SELECT * FROM logs", max_rows=100)
    # String literals containing SQL keywords must not trigger false positives
    assert "create order; update user" in validate_readonly_sql('SELECT * FROM "idx*" WHERE MATCH("message", \'create order; update user\')')
    for bad in ("DELETE FROM logs", "SELECT 1; DROP TABLE users", "UPDATE orders SET a=1"):
        with pytest.raises(GuardrailError):
            validate_readonly_sql(bad)


async def test_v1_importer_lossless_folding_and_dag_execution() -> None:
    # 1. V1 import with SM3 + condition folding -> executable DAG
    v1_sample = {
        "playbook_id": "coupon_fail",
        "name": "领券失败客诉排查",
        "steps": [
            {"id": "s_intake", "name": "客诉解析", "type": "extraction", "depends_on": []},
            {"id": "s_hash", "name": "手机号SM3", "type": "sm3_hash", "depends_on": ["s_intake"], "sm3_hash": {"input_key": "phone", "output_key": "phone_sm3"}},
            {"id": "s_query", "name": "查网关日志", "type": "search", "depends_on": ["s_hash"], "query": {"cluster": "es_prod", "sql": "SELECT trace_id FROM gw WHERE phone='{phone_sm3}' AND ts>='{{time_start}}'"}, "outputs": [{"name": "trace_id"}], "bind": ["err"]},
            {"id": "s_branch", "name": "判断命中", "type": "condition", "depends_on": ["s_query"], "when": {"all": [{"key": "trace_id", "op": "exists"}]}},
            {"id": "s_report", "name": "结论", "type": "report", "depends_on": ["s_branch"]},
        ],
        "graph": {"edges": [{"source": "s_branch", "target": "s_report", "branch": "true"}]},
    }
    imported = import_v1_playbook(v1_sample)
    graph = PlaybookGraph.model_validate(imported["graph"])
    assert len(graph.nodes) == 4
    q_node = next(n for n in graph.nodes if n.id == "s_query")
    assert {o["name"] for o in q_node.config["outputs"]} == {"trace_id", "err"}
    assert any(e.source == "s_query" and e.target == "s_report" and e.condition for e in graph.edges)

    async def fake_query(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]) -> list[dict[str, Any]]:
        assert ds_id == "es_prod" and sm3_hex("13800138000") in sql
        return [{"trace_id": "tr-9981", "err": "COUPON_EXPIRED"}]

    res = await run_dag(graph, inputs={"complaint_text": "昨天领券失败", "phone": "13800138000"}, query_executor=fake_query)
    assert res.status == "completed" and res.state.vars["trace_id"] == "tr-9981"
    assert any(t.node_id == "s_report" and t.status == "completed" for t in res.traces)

    # 2. V1 importer auto-folds fanout -> query.multi_value and hit_count condition -> unified edge conditions
    v1_fold = {
        "playbook_id": "v1_fold_test",
        "name": "V1 自动折叠为4节点",
        "steps": [
            {"id": "q1", "name": "初查", "type": "search", "query": {"datasource": "es1", "index": "gw-*", "sql": "SELECT trace FROM gw"}, "outputs": [{"name": "trace"}]},
            {"id": "fo1", "name": "扇出", "type": "fanout", "depends_on": ["q1"], "fanout": {"input_key": "trace"}},
            {"id": "q2", "name": "细查", "type": "search", "depends_on": ["fo1"], "query": {"datasource": "es1", "index": "app-*", "sql": "SELECT msg FROM app WHERE trace='{trace}'"}},
            {"id": "c1", "name": "是否命中", "type": "condition", "depends_on": ["q2"], "when": {"all": [{"source": "step", "step_id": "q2", "metric": "hit_count", "op": "gt", "value": 0}]}},
            {"id": "r_hit", "name": "命中总结", "type": "llm", "depends_on": ["c1"], "llm": {"user_prompt": "命中"}},
            {"id": "r_miss", "name": "未命中兜底", "type": "llm", "depends_on": ["c1"], "llm": {"user_prompt": "未命中"}},
        ],
        "graph": {"edges": [{"source": "c1", "target": "r_hit", "branch": "true"}, {"source": "c1", "target": "r_miss", "branch": "false"}]},
    }
    imp = import_v1_playbook(v1_fold)
    assert {n["type"] for n in imp["graph"]["nodes"]} <= {"intake", "query", "transform", "llm"}
    q2 = next(n for n in imp["graph"]["nodes"] if n["id"] == "q2")
    assert q2["config"]["multi_value"]["mode"] == "fanout" and q2["config"]["multi_value"]["list_var"] == "trace"
    edges_map = {(e["source"], e["target"]): e for e in imp["graph"]["edges"]}
    assert edges_map[("q2", "r_hit")]["condition"]["all"][0]["op"] == "gt"
    assert edges_map[("q2", "r_miss")]["condition"]["all"][0]["op"] == "eq"

    # 3. Direct query hit/miss branching
    g_branch = PlaybookGraph(
        nodes=[
            DagNode(id="q1", type="query", label="查 ES", config={"datasource": "es1", "sql": "SELECT 1", "branch_on_hit": True, "outputs": [{"name": "traceId"}]}),
            DagNode(id="on_hit", type="transform", label="命中分支", config={"assignments": {"branch_res": "HIT:{{ vars.traceId }}"}}),
            DagNode(id="on_miss", type="transform", label="未命中分支", config={"assignments": {"branch_res": "MISS"}}),
        ],
        edges=[
            DagEdge(id="e_hit", source="q1", target="on_hit", source_handle="hit"),
            DagEdge(id="e_miss", source="q1", target="on_miss", source_handle="miss"),
        ],
    )
    async def exec_hit(ds, mode, sql, cfg):
        return [{"traceId": "TR-9988"}]
    async def exec_miss(ds, mode, sql, cfg):
        return []
    r_hit = await run_dag(g_branch, inputs={}, query_executor=exec_hit)
    assert r_hit.state.vars["branch_res"] == "HIT:TR-9988"
    assert next(t for t in r_hit.traces if t.node_id == "on_miss").status == "skipped"
    r_miss = await run_dag(g_branch, inputs={}, query_executor=exec_miss)
    assert r_miss.state.vars["branch_res"] == "MISS"
    assert next(t for t in r_miss.traces if t.node_id == "on_hit").status == "skipped"


class FakeLLMClient:
    """Deterministic multi-turn fake LLM exercising self-healing validation + tool calls."""

    def __init__(self, script: list[list[LLMStreamChunk]]) -> None:
        self._script = list(script)

    async def stream_chat(self, *, profile, messages, tools=None):  # noqa: ANN001
        chunks = self._script.pop(0) if self._script else [LLMStreamChunk(kind="content", text="done"), LLMStreamChunk(kind="done")]
        for ch in chunks:
            yield ch


class FakePlatformHostOpsExecutor(SshHostOpsExecutor):
    async def list_catalog(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        return {
            "ok": True,
            "schema_version": 1,
            "actions": [
                {
                    "id": "net_tcp_check",
                    "name": "网络 TCP 端口连通性检查",
                    "description": "多源检测 TCP 端口连通性",
                    "mode": "readonly",
                    "approval_mode": "none",
                    "runner": "cmd_policy",
                    "max_targets": 10,
                    "timeout_seconds": 15,
                    "params": [
                        {"key": "destination", "type": "string", "required": True},
                        {"key": "port", "type": "integer", "required": True, "min": 1, "max": 65535},
                    ],
                    "command_templates": ["timeout 4 telnet {{destination}} {{port}}"],
                }
            ],
        }

    async def execute_action(self, *, host_cfg, action_id, targets, params, timeout_seconds=30):  # noqa: ANN001
        return {
            "ok": True,
            "action_id": action_id,
            "duration_ms": 35,
            "total_targets": len(targets),
            "succeeded_targets": 1,
            "failed_targets": len(targets) - 1,
            "hosts": [
                {"host": ip, "ok": ip == "10.0.1.10", "duration_ms": 15, "summary": "connected" if ip == "10.0.1.10" else "timeout", "sections": {"OUTPUT": f"probe {params['destination']}:{params['port']}"}}
                for ip in targets
            ],
        }


async def test_full_api_auth_csrf_es_ops_and_host_ops_sse(tmp_path: Path) -> None:
    llm = FakeLLMClient([
        # Turn 1: intentional bad args (missing required targets) -> triggers self-healing retry!
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c1", name="run_readonly_host_action", arguments='{"action_id": "net_tcp_check", "targets": []}')])],
        # Turn 2: model self-heals with 2 sources -> emits host_ops_result card!
        [LLMStreamChunk(kind="thought", text="对比两台源主机定位故障段"), LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c2", name="run_readonly_host_action", arguments='{"action_id": "net_tcp_check", "targets": ["10.0.1.10", "10.0.2.10"], "params": {"destination": "10.9.9.9", "port": 8080}}')])],
        # Turn 3: final answer
        [LLMStreamChunk(kind="content", text="诊断完成：仅源主机 10.0.2.10 超时，疑似源端安全组限制。"), LLMStreamChunk(kind="done")],
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'test.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg, llm_client=llm, host_ops_executor=FakePlatformHostOpsExecutor())
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1. Login + CSRF check
            r = await client.post("/api/v2/auth/login", json={"username": "admin", "password": "Password123!"})
            assert r.status_code == 200
            csrf = r.json()["csrf_token"]
            # State-changing request without CSRF must be blocked (403)
            r_no_csrf = await client.put("/api/v2/settings/hosts/bastion_a", json={"id": "bastion_a", "name": "A", "host": "10.0.0.1"})
            assert r_no_csrf.status_code == 403
            headers = {"x-csrf-token": csrf}

            # 2. Register trusted HostOps bastion, sync catalog & authorize subnet scope
            res = await client.put("/api/v2/settings/hosts/bastion_a", headers=headers, json={"id": "bastion_a", "name": "Bastion A", "host": "10.0.0.2", "ssh_user": "opsadmin", "password": "pw", "roles": ["host_ops_bastion"], "zone": "dev"})
            assert res.status_code == 200
            assert (await client.post("/api/v2/settings/hosts/bastion_a/trust-key", headers=headers, json={"fingerprint": "SHA256:trustedfingerprint123"})).status_code == 200
            assert (await client.post("/api/v2/host-ops/bastions/bastion_a/sync-catalog", headers=headers)).status_code == 200
            assert (await client.put("/api/v2/host-ops/scopes/dev_probe", headers=headers, json={"id": "dev_probe", "name": "Dev Probe", "bastion_host_id": "bastion_a", "cidrs": ["10.0.1.10", "10.0.2.10"], "allowed_actions": ["*"]})).status_code == 200

            # 3. Stream HostOps Agent SSE (explicit_domain=host_ops) and verify self-healing + host_ops_result card
            sse = await client.post("/api/v2/chat/stream", headers=headers, json={"message": "对比 10.0.1.10 和 10.0.2.10 到 10.9.9.9:8080 连通性", "explicit_domain": "host_ops"})
            assert sse.status_code == 200
            body = sse.text
            assert "event: artifact.card" in body
            assert "host_ops_result" in body
            assert "10.0.1.10" in body
            assert "event: run.done" in body

            # 4. Create API key and call /api/v1/playbooks/{id}/run
            pb = PlaybookGraph(nodes=[DagNode(id="t1", type="transform", label="SM3", config={"assignments": {"h": "{{ inputs.phone | sm3 }}"}})])
            assert (await client.put("/api/v2/es-ops/playbooks/demo_pb", headers=headers, json={"id": "demo_pb", "name": "Demo", "graph": pb.model_dump()})).status_code == 200
            key_resp = await client.post("/api/v2/auth/api-keys", headers=headers, json={"name": "ci", "scopes": ["es_ops:run"]})
            raw_key = key_resp.json()["plaintext_key"]
            v1_resp = await client.post("/api/v1/playbooks/demo_pb/run", headers={"Authorization": f"Bearer {raw_key}"}, json={"inputs": {"phone": "13800138000"}})
            assert v1_resp.status_code == 200
            assert v1_resp.json()["vars"]["h"] == sm3_hex("13800138000")


async def test_dag_query_multivalue_edge_guards_and_auto_inference():
    seen: list[tuple[str, str]] = []

    async def fake_exec(ds, mode, sql, cfg):
        seen.append((mode, sql))
        if "IN (" in sql:
            return [{"trace_id": "T-100", "resp_code": "96", "_id": "hidden"}]
        if "MATCH" in sql:
            return [{"hit_sql": sql}]
        if mode == "es_dsl":
            return [{"dsl_ok": True}]
        return []

    g = PlaybookGraph(
        nodes=[
            # Zero-config: auto IN expansion + SQL escaping + auto column export (skipping internal _id)
            DagNode(id="q_in", type="query", label="自动 IN + 自动导出", config={"datasource": "es1", "sql": "SELECT trace_id, resp_code FROM logs WHERE id IN ({{ vars.ids }})"}),
            DagNode(id="err_branch", type="transform", label="96异常分支", config={"assignments": {"route": "downstream_err"}}),
            DagNode(id="ok_branch", type="transform", label="正常分支", config={"assignments": {"route": "ok"}}),
            # Auto concurrent fan-out on non-IN list placeholder
            DagNode(id="q_fan", type="query", label="自动并发扇出", config={"datasource": "es1", "sql": "SELECT msg FROM logs WHERE MATCH(msg, '{{ vars.ids }}')"}),
            # Auto es_dsl detection from leading '{'
            DagNode(id="q_dsl", type="query", label="自动 DSL", config={"datasource": "es1", "sql": '{"query": {"match_all": {}}}' }),
        ],
        edges=[
            DagEdge(id="e_err", source="q_in", target="err_branch", condition={"all": [{"left": "{{ vars.resp_code }}", "op": "contains", "right": "96"}]}),
            DagEdge(id="e_ok", source="q_in", target="ok_branch", condition={"all": [{"left": "{{ vars.resp_code }}", "op": "eq", "right": "00"}]}),
            DagEdge(id="e_fan", source="err_branch", target="q_fan"),
            DagEdge(id="e_dsl", source="q_fan", target="q_dsl"),
        ],
    )
    res = await run_dag(g, inputs={"ids": ["x1", "x'2"]}, query_executor=fake_exec)
    assert res.status == "completed"
    assert any(m == "es_sql" and "IN ('x1', 'x''2')" in s for m, s in seen)
    assert res.state.vars["trace_id"] == "T-100" and "_id" not in res.state.vars
    assert res.state.vars["route"] == "downstream_err"
    assert next(t for t in res.traces if t.node_id == "ok_branch").status == "skipped"
    assert next(t for t in res.traces if t.node_id == "q_fan").hit_count == 2
    assert any(m == "es_dsl" for m, _ in seen) and res.state.vars["dsl_ok"] is True



@pytest.fixture
def ldap_directory(monkeypatch):
    import ldap3

    directory = {
        "alice_ldap": {"displayName": "  张小艾  ", "cn": "张艾"},
        "boss_ldap": {"displayName": "boss_ldap", "cn": "王经理"},
        "carol_ldap": {"cn": "CAROL_LDAP"},
    }
    connection = ldap3.Connection

    def mock_connection(server, **kwargs):
        conn = connection(server, client_strategy=ldap3.MOCK_SYNC, **kwargs)
        for uid, attrs in directory.items():
            conn.strategy.add_entry(
                f"uid={uid},dc=example,dc=com",
                {"objectClass": "person", "userPassword": "ldap-pass", "sAMAccountName": uid, **attrs},
            )
        return conn

    monkeypatch.setattr(ldap3, "Connection", mock_connection)
    return directory


def test_ldap_name_lookup_fallbacks(ldap_directory, monkeypatch) -> None:
    from app.auth import service as auth_service

    cfg = {"uri": "ldaps://ldap.example:636", "bind_dn_template": "uid={username},dc=example,dc=com"}
    assert auth_service._ldap_bind_sync(cfg, "alice_ldap", "ldap-pass") == (True, "张小艾")
    assert auth_service._ldap_bind_sync(cfg, "alice_ldap", "ldap-pass", lookup_name=False) == (True, "")
    ldap_directory["carol_ldap"]["sAMAccountName"] = "alice_ldap"
    cfg["base_dn"] = "dc=example,dc=com"
    assert auth_service._ldap_bind_sync(cfg, "alice_ldap", "ldap-pass") == (True, "张小艾")
    assert auth_service._ldap_bind_sync({**cfg, "bind_dn_template": ""}, "alice_ldap", "ldap-pass") == (False, "")

    def unavailable(*args):
        raise TimeoutError

    monkeypatch.setattr(auth_service, "_ldap_display_name", unavailable)
    assert auth_service._ldap_bind_sync(cfg, "alice_ldap", "ldap-pass") == (True, "")
    assert auth_service._ldap_bind_sync(cfg, "alice_ldap", "wrong") == (False, "")


def test_ldap_upn_bind_requests_server_info_without_a_configured_search_root(monkeypatch) -> None:
    import ldap3

    from app.auth.service import _ldap_bind_sync

    connection = ldap3.Connection

    def upn_connection(server, user, **kwargs):
        assert user == "a@example.com"
        assert server.get_info == ldap3.ALL
        offline = ldap3.Server("offline.example", get_info=ldap3.OFFLINE_AD_2012_R2)
        server.attach_dsa_info(offline.info)
        server.attach_schema_info(offline.schema)
        # MOCK_SYNC requires a DN for password validation, unlike an AD UPN bind.
        dn = f"cn=account,{server.info.other['defaultNamingContext'][0]}"
        conn = connection(server, user=dn, client_strategy=ldap3.MOCK_SYNC, **kwargs)
        conn.strategy.add_entry(
            dn, {"objectClass": "person", "userPassword": "ldap-pass", "userPrincipalName": user, "displayName": "张艾"},
        )
        return conn

    monkeypatch.setattr(ldap3, "Connection", upn_connection)
    cfg = {"uri": "ldaps://ldap.example:636", "bind_dn_template": "{username}@example.com"}
    assert _ldap_bind_sync(cfg, "a", "ldap-pass") == (True, "张艾")
    assert _ldap_bind_sync(cfg, "a", "wrong") == (False, "")


def test_default_ldap_filter_only_uses_unique_ad_matches() -> None:
    import ldap3

    from app.auth.service import _ldap_display_name

    server = ldap3.Server("offline.example", get_info=ldap3.OFFLINE_AD_2012_R2)
    conn = ldap3.Connection(server, client_strategy=ldap3.MOCK_SYNC)
    assert conn.bind()
    root = server.info.other["defaultNamingContext"][0]
    cfg = {"base_dn": root, "user_filter": "(uid={username})"}
    conn.strategy.add_entry(
        f"cn=account,{root}",
        {"objectClass": "person", "sAMAccountName": "alice", "userPrincipalName": "a@example.com", "displayName": "张艾"},
    )
    assert _ldap_display_name(conn, cfg, "alice", "alice@example.com") == "张艾"
    assert _ldap_display_name(conn, {}, "a", "a@example.com") == "张艾"
    assert _ldap_display_name(conn, {}, "a@example.com", "a@example.com") == "张艾"
    assert _ldap_display_name(conn, {**cfg, "user_filter": "(mail={username})"}, "alice", "alice@example.com") == ""

    conn.strategy.add_entry(f"cn=second,{root}", {"objectClass": "person", "userPrincipalName": "alice@example.com"})
    assert _ldap_display_name(conn, cfg, "alice", "alice@example.com") == ""
    conn.strategy.add_entry(f"cn=primary,{root}", {"objectClass": "person", "uid": "alice", "displayName": "张一"})
    assert _ldap_display_name(conn, cfg, "alice", "alice@example.com") == ""
    # The bound DN takes precedence even if another entry owns the short uid.
    assert _ldap_display_name(conn, cfg, "alice", f"cn=account,{root}") == "张艾"
    assert _ldap_display_name(conn, {**cfg, "user_filter": "(&(cn=primary)(uid={username}))"}, "alice", f"cn=account,{root}") == ""
    conn.strategy.add_entry(f"cn=duplicate,{root}", {"objectClass": "person", "uid": "alice"})
    assert _ldap_display_name(conn, cfg, "alice", f"cn=account,{root}") == "张艾"

    ldap = ldap3.Connection(ldap3.Server("offline.example", get_info=ldap3.OFFLINE_SLAPD_2_4), client_strategy=ldap3.MOCK_SYNC)
    assert ldap.bind()
    ldap.strategy.add_entry(f"uid=alice,{root}", {"objectClass": "person", "displayName": "张一"})
    assert _ldap_display_name(ldap, cfg, "alice", "alice@example.com") == "张一"


async def test_app_base_path_and_ldap_permission_management(tmp_path: Path, ldap_directory) -> None:
    from app.auth.permissions import DEFAULT_LDAP_PERMISSIONS

    cfg = Settings(
        APP_ENV="development",
        APP_BASE_PATH="/ops-v2/",
        APP_DATA_DIR=tmp_path / "data",
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'bp.db'}",
        REDIS_URL="",
        APP_ADMIN_USERNAME="admin",
        APP_ADMIN_PASSWORD="AdminPassword123!",
        LDAP_ENABLED=True,
        LDAP_URI="ldaps://ldap.example:636",
        LDAP_BASE_DN="dc=example,dc=com",
        LDAP_USER_FILTER="(sAMAccountName={username})",
        LDAP_BIND_DN_TEMPLATE="uid={username},dc=example,dc=com",
        LDAP_ADMIN_USERS="boss_ldap",
    )
    app = create_app(settings=cfg)

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            # 1. Both prefixed and stripped healthz + SPA index.html injection work
            r_h1 = await c.get("/ops-v2/api/v2/healthz")
            r_h2 = await c.get("/api/v2/healthz")
            assert r_h1.status_code == 200 and r_h1.json()["base_path"] == "/ops-v2"
            assert r_h2.status_code == 200
            r_html = await c.get("/ops-v2/login")
            assert r_html.status_code == 200 and 'window.__BASE_PATH__="/ops-v2"' in r_html.text
            assert '"/ops-v2/assets/' in r_html.text

            # 2. Normal LDAP login gets DEFAULT_LDAP_PERMISSIONS; LDAP_ADMIN_USERS gets '*' admin permission
            r_op = await c.post("/ops-v2/api/v2/auth/login", json={"username": "alice_ldap", "password": "ldap-pass"})
            assert r_op.status_code == 200
            assert r_op.json()["user"]["permissions"] == DEFAULT_LDAP_PERMISSIONS
            assert r_op.json()["user"]["is_admin"] is False
            assert r_op.json()["user"]["display_name"] == "张小艾"
            assert (await c.get("/ops-v2/api/v2/auth/me")).json()["user"]["display_name"] == "张小艾"
            alice_id = r_op.json()["user"]["id"]
            await c.post("/ops-v2/api/v2/auth/logout", headers={"x-csrf-token": r_op.json()["csrf_token"]})

            r_boss = await c.post("/ops-v2/api/v2/auth/login", json={"username": "boss_ldap", "password": "ldap-pass"})
            assert r_boss.status_code == 200 and r_boss.json()["user"]["permissions"] == ["*"]
            assert r_boss.json()["user"]["is_admin"] is True
            assert r_boss.json()["user"]["display_name"] == "王经理"
            csrf = r_boss.json()["csrf_token"]
            users = (await c.get("/ops-v2/api/v2/auth/users", params={"q": "张小艾", "page": 1})).json()
            assert [(u["username"], u["display_name"]) for u in users["items"]] == [("alice_ldap", "张小艾")]
            bind_check = await c.post(
                "/ops-v2/api/v2/settings/ldap/test",
                headers={"x-csrf-token": csrf},
                json={
                    "uri": cfg.ldap_uri, "bind_dn_template": cfg.ldap_bind_dn_template,
                    "test_username": "boss_ldap", "test_password": "ldap-pass",
                },
            )
            assert bind_check.json() == {"ok": True}

            # 3. Admin grants '*' to existing LDAP user via PUT, and pre-authorizes new LDAP user with fine-grained permissions
            r_upd = await c.put(f"/ops-v2/api/v2/auth/users/{alice_id}", headers={"x-csrf-token": csrf}, json={"permissions": ["*"]})
            assert r_upd.status_code == 200 and r_upd.json()["user"]["permissions"] == ["*"]
            assert r_upd.json()["user"]["is_admin"] is True

            r_pre = await c.post(
                "/ops-v2/api/v2/auth/users",
                headers={"x-csrf-token": csrf},
                json={"username": "carol_ldap", "display_name": "Carol", "auth_source": "ldap", "permissions": ["elastalert:approve", "nginx:operate"]},
            )
            assert r_pre.status_code == 200 and r_pre.json()["auth_source"] == "ldap"
            assert r_pre.json()["permissions"] == ["elastalert:approve", "nginx:operate"]

            # Verify pre-authorized LDAP user keeps exact permissions upon first LDAP login
            r_carol = await c.post("/ops-v2/api/v2/auth/login", json={"username": "carol_ldap", "password": "ldap-pass"})
            assert r_carol.status_code == 200 and r_carol.json()["user"]["permissions"] == ["elastalert:approve", "nginx:operate"]
            assert r_carol.json()["user"]["display_name"] == "Carol"

            # Directory changes refresh the same account without resetting its explicit permissions.
            ldap_directory["alice_ldap"]["displayName"] = "张丽"
            credentials = {"username": "alice_ldap", "password": "ldap-pass"}
            assert (await c.post("/ops-v2/api/v2/auth/login", json={**credentials, "password": "wrong"})).status_code == 401
            updated = (await c.post("/ops-v2/api/v2/auth/login", json=credentials)).json()["user"]
            assert updated["id"] == alice_id and updated["display_name"] == "张丽"
            assert updated["permissions"] == ["*"]
            ldap_directory["carol_ldap"]["sAMAccountName"] = "alice_ldap"
            ldap_directory["alice_ldap"]["displayName"] = "重名"
            ambiguous = (await c.post("/ops-v2/api/v2/auth/login", json=credentials)).json()["user"]
            assert ambiguous["display_name"] == "张丽"

            ldap_directory["unnamed_ldap"] = {}
            unnamed = await c.post("/ops-v2/api/v2/auth/login", json={"username": "unnamed_ldap", "password": "ldap-pass"})
            assert unnamed.json()["user"]["display_name"] == "unnamed_ldap"
