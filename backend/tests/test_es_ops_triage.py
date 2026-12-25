"""End-to-end tests for ES Ops Phase 1 + Phase 2: Routing Profile compiler, LLM field extraction, First-Hop Probe reuse, and /api/v1/triage."""
from __future__ import annotations

import asyncio
import base64
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk
from app.config import Settings
from app.domains.es_ops.dag_engine import DagEdge, DagNode, PlaybookGraph, run_dag
from app.domains.es_ops.profile_compiler import compile_routing_profile
from app.main import create_app


class StubLLM:
    def __init__(self, responses: list[str]) -> None:
        self._responses = list(responses)
        self.calls: list[list[dict[str, Any]]] = []

    async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools=None):
        self.calls.append(messages)
        text = self._responses.pop(0) if self._responses else '{"decision":"ambiguous","candidate_ids":[]}'
        yield LLMStreamChunk(kind="content", text=text)
        yield LLMStreamChunk(kind="done")


@pytest.mark.asyncio
async def test_profile_compiler_vars_entities_or_groups_and_llm_extract() -> None:
    graph = PlaybookGraph(
        nodes=[
            DagNode(id="ext", type="intake", label="解析", config={"default_hours": 24, "mappings": [{"source": "couponName", "target": "catecode", "group": "ord_cate"}]}),
            DagNode(
                id="q1", type="query", label="查首跳",
                config={
                    "datasource": "es1", "mode": "es_sql", "branch_on_hit": True,
                    "sql": "SELECT * FROM \"gsp*\" WHERE (MATCH(\"message\", '{{ vars.entities.merchant_orderid }}') OR MATCH(\"message\", '{{ vars.entities.invoice }}')) AND MATCH(\"message\", '{{ vars.entities.catecode }}')",
                    "extract": [
                        {"key": "logid", "field": "message", "method": "llm", "hint": "竖线第2位"},
                        {"key": "buyer_b64", "field": "message", "method": "llm", "hint": "购买人base64"},
                    ],
                },
            ),
            DagNode(id="dec", type="transform", label="解码", config={"assignments": {"buyer_plain": "{{ vars.buyer_b64 | base64_decode }}"}}),
            DagNode(id="rep", type="llm", label="结论", config={"user_prompt": "log={{ vars.logid }} buyer={{ vars.buyer_plain }}", "output_var": "conclusion"}),
        ],
        edges=[
            DagEdge(id="e1", source="ext", target="q1"),
            DagEdge(id="e2", source="q1", target="dec", source_handle="hit"),
            DagEdge(id="e3", source="dec", target="rep"),
        ],
    )
    prof = compile_routing_profile(graph)
    assert prof["entry_probe_plan"]["probe_ready"] is True
    assert prof["entry_probe_plan"]["node_ids"] == ["ext", "q1"]
    assert ["couponName", "merchant_orderid"] in prof["required_input_groups"]
    assert ["couponName", "invoice"] in prof["required_input_groups"]

    b64_name = base64.b64encode("张三".encode("utf-8")).decode("ascii")
    queries_seen: list[str] = []

    async def fake_query(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]):
        queries_seen.append(sql)
        return [{"message": f"2026|LOG998877|购买人姓名={b64_name}"}]

    async def fake_llm(sys_p: str, usr_p: str, prof_name: str) -> str:
        if "精准提取器" in sys_p:
            return f'{{"logid": "LOG998877", "buyer_b64": "{b64_name}"}}'
        return f"OK: {usr_p}"

    res = await run_dag(
        graph,
        inputs={"complaint_text": "用户买空调补贴发票号 INV2026001 核验失败"},
        query_executor=fake_query,
        llm_executor=fake_llm,
        mapping_lookup=lambda grp, txt: "CATE_AC" if grp == "ord_cate" and "空调" in txt else None,
    )
    assert res.status == "completed"
    assert "INV2026001" in queries_seen[0] and "CATE_AC" in queries_seen[0]
    assert res.state.vars["logid"] == "LOG998877"
    assert res.state.vars["buyer_plain"] == "张三"
    assert "LOG998877" in res.final_report and "张三" in res.final_report



def _mk_pb(pb_id: str, idx: str, key_expr: str = "{{ vars.entities.phone }}") -> dict[str, Any]:
    return {
        "id": pb_id,
        "name": f"以旧换新-{pb_id}",
        "business_system": "以旧换新",
        "description": f"以旧换新 {pb_id} 排查",
        "sample_complaints": ["以旧换新页面报错"],
        "probe_enabled": True,
        "tags": ["以旧换新"],
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 24}},
                {
                    "id": "q1", "type": "query", "label": f"查{idx}", "position": {"x": 200, "y": 0},
                    "config": {
                        "datasource": "es1", "index": idx, "mode": "es_sql", "branch_on_hit": True,
                        "sql": f'SELECT * FROM "{idx}" WHERE MATCH("message", \'{key_expr}\')',
                        "extract": [{"key": "logid", "field": "message", "method": "llm", "hint": "提取logid"}],
                    },
                },
                {"id": "rep", "type": "llm", "label": "结论", "position": {"x": 400, "y": 0}, "config": {"user_prompt": "hit={{ vars.logid }}", "output_var": "conclusion"}},
            ],
            "edges": [
                {"id": "e1", "source": "ext", "target": "q1", "source_handle": "default"},
                {"id": "e2", "source": "q1", "target": "rep", "source_handle": "hit"},
            ],
        },
    }


@pytest.mark.asyncio
async def test_playbook_create_and_versioned_save(tmp_path: Path) -> None:
    app = create_app(settings=Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_AUTH_DISABLED=True,
        APP_SECRET_KEY="test-secret-key-at-least-24-chars", REDIS_URL="",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'playbooks.db'}",
    ))
    path = "/api/v2/es-ops/playbooks/demo"
    original = {**_mk_pb("demo", "mock*"), "enabled": False}
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            assert (await c.put(path, json=original)).json()["version"] == 1
            assert (await c.put(path, json={**original, "enabled": True})).status_code == 409
            assert (await c.get(path)).json()["enabled"] is False
            changed = {**original, "expected_version": 1}
            saves = await asyncio.gather(*(c.put(path, json={**changed, "name": name}) for name in ("甲", "乙")))
            assert sorted(r.status_code for r in saves) == [200, 409]
            saved = next(r.json() for r in saves if r.status_code == 200)
            assert saved["version"] == 2
            assert (await c.get(path)).json()["name"] == saved["name"]
            assert (await c.post(f"{path}/toggle-enabled", json={"enabled": False})).json()["version"] == 3
            assert (await c.put(path, json={**original, "expected_version": 2})).status_code == 409
            assert (await c.delete(path)).status_code == 200
            assert (await c.put(path, json={**original, "expected_version": 3})).status_code == 409
            assert (await c.get(path)).status_code == 404


@pytest.mark.asyncio
async def test_machine_v1_triage_probe_disambiguation_reuse_and_async_poll(tmp_path: Path) -> None:
    llm = StubLLM([
        '{"decision":"ambiguous","candidate_ids":["pb_claim","pb_redeem"],"reason":"同系统均需手机号"}',
        '{"logid":"L_REDEEM_01"}',
        "核销失败结论：L_REDEEM_01",
        '{"decision":"ambiguous","candidate_ids":["pb_claim","pb_redeem"],"reason":"同系统均需手机号"}',
        '{"logid":"L_REDEEM_02"}',
        "异步核销结论：L_REDEEM_02",
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'triage.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm)

    query_counts: dict[str, int] = {"ord_claim*": 0, "ord_redeem*": 0}

    async def fake_es_exec(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        if "ord_claim*" in sql:
            query_counts["ord_claim*"] += 1
            return []
        if "ord_redeem*" in sql:
            query_counts["ord_redeem*"] += 1
            return [{"level": "ERROR", "message": "2026|L_REDEEM_01|ERROR redeem failed"}]
        return []

    app.state.es_ops_query_executor = fake_es_exec

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_claim", headers=ah, json=_mk_pb("pb_claim", "ord_claim*"))).status_code == 200
            assert (await c.put("/api/v2/es-ops/playbooks/pb_redeem", headers=ah, json=_mk_pb("pb_redeem", "ord_redeem*"))).status_code == 200
            ak = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "ticket_bot", "scopes": ["es_ops:triage"]})).json()["plaintext_key"]
            kh = {"Authorization": f"Bearer {ak}"}

            # 1. Missing required phone -> need_input without touching ES
            r_miss = await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "用户以旧换新-pb_claim 页面报错"})
            assert r_miss.status_code == 200
            dm = r_miss.json()
            assert dm["status"] == "need_input" and dm["missing_params"][0]["key"] == "phone"
            assert query_counts["ord_claim*"] == 0 and query_counts["ord_redeem*"] == 0

            # 2. Collision -> concurrent First-Hop Probe picks pb_redeem AND reuses precomputed_nodes (ES queried ONCE!)
            r_ok = await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "用户 13800138000 昨天在以旧换新页面用不了", "probe_timeout_seconds": 30})
            assert r_ok.status_code == 200
            d = r_ok.json()
            assert d["status"] == "resolved" and d["probe_resolved"] is True
            assert d["selected_playbook"]["id"] == "pb_redeem"
            assert "q1" in d["reused_probe_nodes"]
            assert d["vars"]["logid"] == "L_REDEEM_01"
            assert query_counts["ord_claim*"] == 1 and query_counts["ord_redeem*"] == 1

            # 3. Async mode returns 202 and completes cleanly on GET /api/v1/triage/{run_id}
            r_async = await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "用户 13800138000 以旧换新报错", "async_mode": True})
            assert r_async.status_code == 202
            run_id = r_async.json()["triage_run_id"]
            for _ in range(20):
                await asyncio.sleep(0.05)
                polled = (await c.get(f"/api/v1/triage/{run_id}", headers=kh)).json()
                if polled["status"] != "running":
                    break
            assert polled["status"] == "resolved" and polled["selected_playbook"]["id"] == "pb_redeem"



@pytest.mark.asyncio
async def test_v1_list_mapping_group_single_and_multi_category_lookup(tmp_path: Path) -> None:
    from app.db.models import EsOpsKnowledge
    from app.db.session import Database
    from app.domains.es_ops.agent import build_mapping_lookup

    dbm = Database(f"sqlite+aiosqlite:///{tmp_path / 'mg.db'}")
    await dbm.init_schema()
    async with dbm.session_factory() as db:
        db.add(EsOpsKnowledge(
            id="ord_api_catecode", kind="mapping_group", name="商品品类映射",
            content={
                "description": "以旧换新品类编码",
                "entries": [
                    {"code": "A01", "keyword": "电视机"},
                    {"code": "A02", "keyword": "电冰箱"},
                    {"code": "A04", "keyword": "空调"},
                    {"code": "B01", "keyword": "手机"},
                ],
            },
        ))
        await db.commit()
        lookup = await build_mapping_lookup(db)
        assert lookup("ord_api_catecode", "用户买空调补贴领券失败") == "A04"
        assert lookup("ord_api_catecode", "用户买电视机和空调补贴失败") == ["A01", "A04"]
        assert lookup("ord_api_catecode", "无关客诉") is None

        # Verify V2 query node multi_value fanout on dotted vars path 'entities.catecode'
        fan_graph = PlaybookGraph(
            nodes=[
                DagNode(id="ext", type="intake", label="解析", config={"default_hours": 24, "mappings": [{"source": "couponName", "target": "catecode", "group": "ord_api_catecode"}]}),
                DagNode(
                    id="q1", type="query", label="多品类扇出",
                    config={
                        "datasource": "es1", "mode": "es_sql",
                        "sql": "SELECT * FROM \"ord_api_2026*\" WHERE MATCH(\"message\", '{{ vars.entities.catecode }}')",
                        "multi_value": {"mode": "fanout", "list_var": "entities.catecode", "max_items": 20},
                    },
                ),
            ],
            edges=[DagEdge(id="e1", source="ext", target="q1")],
        )
        seen_sqls: list[str] = []

        async def _fan_exec(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]):
            seen_sqls.append(sql)
            return [{"message": f"hit {sql}"}]

        res = await run_dag(fan_graph, inputs={"complaint_text": "用户买电视机和空调补贴失败"}, query_executor=_fan_exec, mapping_lookup=lookup)
        assert res.status == "completed" and len(seen_sqls) == 2
        assert any("'A01'" in s for s in seen_sqls) and any("'A04'" in s for s in seen_sqls)
    await dbm.close()



@pytest.mark.asyncio
async def test_multistep_conversational_complex_dag_builder_and_toggle(tmp_path: Path) -> None:
    from app.domains.es_ops.playbook_builder import (
        add_playbook_node_op,
        build_draft_card_payload,
        create_playbook_draft_op,
        remove_playbook_node_op,
        update_playbook_node_op,
    )

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'builder.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            # Step 1: Create draft with inline dictionary mappings
            pb, msg1 = await create_playbook_draft_op(
                db,
                playbook_id="gov_coupon_complex",
                name="订单异常复杂排查",
                business_system="以旧换新",
                description="手机号+品类多值查询，命中走核验分流，未命中直接出未命中结论",
                intake_mappings=[{
                    "target": "entities.catecode",
                    "source": "inputs.complaint_text",
                    "entries": [
                        {"code": "A02", "keyword": "电冰箱", "aliases": ["冰箱"]},
                        {"code": "B01", "keyword": "手机"},
                    ],
                }],
                actor="admin",
            )
            assert pb.enabled is False and pb.version == 1 and "intake_1" in msg1

            # Step 2: Add SM3 transform + ES query (initially default edge -> llm_hit)
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="hash_phone", node_type="transform", label="手机号 SM3",
                config={"assignments": {"phone_sm3": "{{ inputs.phone | sm3 }}"}},
                connect_from=[{"source": "intake_1"}], actor="admin",
            )
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="query_1", node_type="query", label="查主网关日志",
                config={
                    "datasource": "es1", "mode": "es_sql",
                    "sql": "SELECT message, logid FROM \"ord_api_2026*\" WHERE phone='{{ vars.phone_sm3 }}' AND cate='{{ vars.entities.catecode }}'",
                    "multi_value": {"mode": "fanout", "list_var": "entities.catecode", "max_items": 10},
                    "extract": [{"key": "logid", "field": "logid", "method": "doc_field"}],
                },
                connect_from=[{"source": "hash_phone"}], actor="admin",
            )
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="verify_1", node_type="transform", label="比对领券人与支付人",
                config={"verify_rules": [{"name": "姓名一致", "left": "{{ vars.a }}", "op": "eq", "right": "{{ vars.b }}"}]},
                connect_from=[{"source": "query_1"}], actor="admin",
            )
            # Step 3: Later turn adds miss branch -> auto-upgrades prior unconditional edge to hit condition!
            pb, msg_miss = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="llm_miss", node_type="llm", label="未命中结论",
                config={"prompt": "告知未命中网关日志", "output_var": "conclusion"},
                connect_from=[{"source": "query_1", "when": "miss"}], actor="admin",
            )
            assert "补全为「命中" in msg_miss
            # Step 4: Add pass/fail conclusions off verify_1 using unified when shorthand
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="llm_pass", node_type="llm", label="一致结论",
                config={"output_var": "conclusion"},
                connect_from=[{"source": "verify_1", "when": "verify_pass"}], actor="admin",
            )
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="llm_fail", node_type="llm", label="不一致结论",
                config={"output_var": "conclusion"},
                connect_from=[{"source": "verify_1", "when": "verify_fail"}], actor="admin",
            )
            # Step 5: Incremental update & remove
            pb, _ = await update_playbook_node_op(
                db, playbook_id=pb.id, node_id="llm_fail", label="实名不一致根因结论",
                metadata_patch={"sample_complaints": ["买冰箱领券失败 13800138000"]}, actor="admin",
            )
            pb, _ = await add_playbook_node_op(
                db, playbook_id=pb.id, node_id="tmp_node", node_type="llm", label="临时",
                connect_from=[{"source": "llm_pass"}], actor="admin",
            )
            pb, _ = await remove_playbook_node_op(db, playbook_id=pb.id, node_id="tmp_node", actor="admin")

            card = build_draft_card_payload(pb, "done")
            assert card["node_count"] == 7 and card["edge_count"] == 6
            assert ["phone"] in card["required_input_groups"] or any("phone" in g for g in card["required_input_groups"])
            edges = pb.graph["edges"]
            assert all(e["source_handle"] == "default" for e in edges)
            assert any(e["source"] == "query_1" and e["target"] == "verify_1" and e["condition"]["all"][0]["op"] == "gt" for e in edges)
            assert any(e["source"] == "query_1" and e["target"] == "llm_miss" and e["condition"]["all"][0]["op"] == "eq" for e in edges)
            assert any(e["source"] == "verify_1" and e["target"] == "llm_fail" and e["condition"]["all"][0]["right"] == "False" for e in edges)

        # Step 6: Publish via REST toggle-enabled endpoint
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            h = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            r = await c.post(f"/api/v2/es-ops/playbooks/{pb.id}/toggle-enabled", headers=h, json={"enabled": True})
            assert r.status_code == 200 and r.json()["enabled"] is True


@pytest.mark.asyncio
async def test_unified_single_exit_three_way_edge_routing_with_else() -> None:
    g = PlaybookGraph(
        nodes=[
            DagNode(id="q1", type="query", label="查首跳", config={"datasource": "es1", "sql": "SELECT message FROM idx"}),
            DagNode(id="r_miss", type="llm", label="未命中", config={"user_prompt": "MISS"}),
            DagNode(id="r_buyer", type="llm", label="购买方", config={"user_prompt": "BUYER"}),
            DagNode(id="r_else", type="llm", label="其余兜底", config={"user_prompt": "ELSE"}),
        ],
        edges=[
            DagEdge(id="e1", source="q1", target="r_miss", condition={"all": [{"left": "{{ nodes.q1.count }}", "op": "eq", "right": 0}], "any": []}),
            DagEdge(id="e2", source="q1", target="r_buyer", condition={"all": [{"left": "{{ nodes.q1.count }}", "op": "gt", "right": 0}], "any": [{"left": "{{ inputs.complaint_text }}", "op": "contains", "right": "购买方"}]}),
            DagEdge(id="e3", source="q1", target="r_else", condition={"else": True}),
        ],
    )
    async def echo_llm(_s: str, u: str, _p: str) -> str:
        return u

    r1 = await run_dag(g, inputs={"complaint_text": "任意客诉"}, query_executor=lambda *_: asyncio.sleep(0, result=[]), llm_executor=echo_llm)
    assert r1.final_report == "MISS"
    r2 = await run_dag(g, inputs={"complaint_text": "发票购买方不一致"}, query_executor=lambda *_: asyncio.sleep(0, result=[{"message": "ok"}]), llm_executor=echo_llm)
    assert r2.final_report == "BUYER"
    r3 = await run_dag(g, inputs={"complaint_text": "收货人与支付人不一致"}, query_executor=lambda *_: asyncio.sleep(0, result=[{"message": "ok"}]), llm_executor=echo_llm)
    assert r3.final_report == "ELSE"



@pytest.mark.asyncio
async def test_unified_v1_v2_batch_import_with_datasource_override(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'imp.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg)
    v2_item = {
        "id": "pb_v2_export",
        "name": "V2 导出剧本",
        "business_system": "以旧换新",
        "description": "测试导入",
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "intake_1", "type": "intake", "label": "解析", "position": {"x": 80, "y": 80}, "config": {"default_hours": 24}},
                {"id": "q1", "type": "query", "label": "查日志", "position": {"x": 380, "y": 80}, "config": {"datasource": "ops-es7", "sql": "SELECT message FROM idx WHERE phone='{{ inputs.phone }}'"}},
            ],
            "edges": [{"id": "e1", "source": "intake_1", "target": "q1", "source_handle": "default"}],
        },
    }
    v1_item = {
        "playbook_id": "pb_v1_legacy",
        "name": "V1 老剧本",
        "steps": [
            {"id": "q1", "name": "查旧日志", "type": "search", "query": {"datasource": "old-es", "index": "old-*", "sql": "SELECT msg FROM old"}},
        ],
    }
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            h = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            r = await c.post(
                "/api/v2/es-ops/playbooks/import",
                headers=h,
                json={"payload": [v2_item, v1_item], "datasource_override": "prod-es-cluster"},
            )
            assert r.status_code == 200
            data = r.json()
            assert data["count"] == 2
            fmts = {x["id"]: x["detected_format"] for x in data["imported"]}
            assert fmts == {"pb_v2_export": "v2", "pb_v1_legacy": "v1"}

            pb2 = (await c.get("/api/v2/es-ops/playbooks/pb_v2_export")).json()
            q_node = next(n for n in pb2["graph"]["nodes"] if n["type"] == "query")
            assert q_node["config"]["datasource"] == "prod-es-cluster"
            pb1 = (await c.get("/api/v2/es-ops/playbooks/pb_v1_legacy")).json()
            assert pb1["graph"]["nodes"][0]["config"]["datasource"] == "prod-es-cluster"


@pytest.mark.asyncio
async def test_zero_enum_custom_sn_playbook_slot_binding_and_per_candidate_probe(tmp_path: Path) -> None:
    """Brand-new custom field (`sn`, ZERO backend regexes) works across:
    1) `重复 sn 号 9A8B7C6D5E4F`,
    2) bare opaque `9A8B7C6D5E4F` disambiguated via Per-Candidate First-Hop Probe,
    3) synonym `设备串码 AB-2026-9981`,
    4) missing SN + hallucinated LLM output rejected by grounding guard -> need_input.
    """
    llm = StubLLM([
        # 1) Explicit "重复 sn 号 9A8B7C6D5E4F" -> select dup_sn with grounded sn
        '{"decision":"select","playbook_id":"dup_sn","reason":"重复SN查询","candidates":[{"playbook_id":"dup_sn","extracted_inputs":{"sn":"9A8B7C6D5E4F"}}]}',
        '{"logid":"SN_LOG_01"}',
        "重复SN结论：9A8B7C6D5E4F 已被占用",
        # 2) Bare opaque "9A8B7C6D5E4F" -> ambiguous with per-candidate slot bindings -> probe locks dup_sn!
        '{"decision":"ambiguous","reason":"裸编码多剧本候选","candidates":[{"playbook_id":"dup_sn","extracted_inputs":{"sn":"9A8B7C6D5E4F"}},{"playbook_id":"pb_order","extracted_inputs":{"merchant_orderid":"9A8B7C6D5E4F"}}]}',
        '{"logid":"SN_LOG_02"}',
        "探针自动锁定SN结论：SN_LOG_02",
        # 3) Synonym phrasing "设备串码 AB-2026-9981 提示已占用"
        '{"decision":"select","playbook_id":"dup_sn","reason":"设备串码即SN","candidates":[{"playbook_id":"dup_sn","extracted_inputs":{"sn":"AB-2026-9981"}}]}',
        '{"logid":"SN_LOG_03"}',
        "串码结论：AB-2026-9981",
        # 4) Missing SN where LLM hallucinates a fake SN -> grounding guard strips it -> need_input!
        '{"decision":"select","playbook_id":"dup_sn","reason":"查重复SN","candidates":[{"playbook_id":"dup_sn","extracted_inputs":{"sn":"HALLUCINATED_SN"}}]}',
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'sn.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm)

    async def fake_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        if "ord_sn*" in sql and ("9A8B7C6D5E4F" in sql or "AB-2026-9981" in sql):
            return [{"message": "2026|SN_LOG|ERROR duplicate sn"}]
        return []

    app.state.es_ops_query_executor = fake_es
    pb_sn = _mk_pb("dup_sn", "ord_sn*", "{{ vars.entities.sn }}")
    pb_sn["name"] = "重复 SN 查询"
    pb_sn["description"] = "根据设备 SN 号排查是否重复使用"
    pb_order = _mk_pb("pb_order", "ord_order*", "{{ vars.entities.merchant_orderid }}")
    pb_order["name"] = "商户订单核验"

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/dup_sn", headers=ah, json=pb_sn)).status_code == 200
            assert (await c.put("/api/v2/es-ops/playbooks/pb_order", headers=ah, json=pb_order)).status_code == 200
            ak = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "sn_bot", "scopes": ["es_ops:triage"]})).json()["plaintext_key"]
            kh = {"Authorization": f"Bearer {ak}"}

            r1 = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "重复 sn 号 9A8B7C6D5E4F"})).json()
            assert r1["status"] == "resolved" and r1["selected_playbook"]["id"] == "dup_sn" and r1["vars"]["entities"]["sn"] == "9A8B7C6D5E4F"

            r2 = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "9A8B7C6D5E4F"})).json()
            assert r2["status"] == "resolved" and r2["probe_resolved"] is True and r2["selected_playbook"]["id"] == "dup_sn"

            r3 = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "设备串码 AB-2026-9981 提示已占用"})).json()
            assert r3["status"] == "resolved" and r3["vars"]["entities"]["sn"] == "AB-2026-9981"

            r4 = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "查一下重复 sn 号"})).json()
            assert r4["status"] == "need_input" and r4["missing_params"][0]["key"] == "sn"



@pytest.mark.asyncio
async def test_v2_conclusion_template_mode_and_agent_direct_reply(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from app.agent_sdk.llm import LLMToolCall

    class ScriptedAgentLLM:
        def __init__(self) -> None:
            self.calls = 0

        async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools=None):
            self.calls += 1
            if tools:
                yield LLMStreamChunk(
                    kind="done",
                    tool_calls=[
                        LLMToolCall(
                            id="call_triage",
                            name="triage_complaint",
                            arguments='{"complaint_text":"商户订单号 MCH20261125000101 核验姓名","explicit_playbook_id":"pb_tpl","extra_inputs":{"merchant_orderid":"MCH20261125000101"}}',
                        )
                    ],
                )
                return
            yield LLMStreamChunk(kind="content", text="SHOULD_NOT_BE_CALLED_OUTER_REWRITE")
            yield LLMStreamChunk(kind="done")

    # 1. Pure DAG test: output_mode='template' never invokes llm_executor
    llm_called = False

    async def fail_if_called(sys_p: str, usr_p: str, prof: str) -> str:
        nonlocal llm_called
        llm_called = True
        return "unexpected"

    tpl_graph = PlaybookGraph(
        nodes=[
            DagNode(id="ext", type="intake", label="解析", config={"default_hours": 24}),
            DagNode(
                id="q1", type="query", label="查日志",
                config={
                    "datasource": "es1", "mode": "es_sql",
                    "sql": 'SELECT invoice_nm, sender_nm FROM "ord*" WHERE order_no=\'{{ vars.entities.merchant_orderid }}\'',
                },
            ),
            DagNode(
                id="rep", type="llm", label="模板结论",
                config={
                    "output_mode": "template",
                    "user_prompt": "经查，支付人（{{ vars.invoice_nm }}）与领券人（{{ vars.sender_nm }}）一致。",
                    "output_var": "conclusion",
                },
            ),
        ],
        edges=[DagEdge(id="e1", source="ext", target="q1"), DagEdge(id="e2", source="q1", target="rep")],
    )

    async def fake_q(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]):
        return [{"invoice_nm": "张三", "sender_nm": "张三"}]

    dag_res = await run_dag(
        tpl_graph,
        inputs={"complaint_text": "商户订单号 MCH20261125000101", "merchant_orderid": "MCH20261125000101"},
        query_executor=fake_q,
        llm_executor=fail_if_called,
    )
    assert dag_res.status == "completed"
    assert not llm_called
    assert dag_res.final_report == "经查，支付人（张三）与领券人（张三）一致。"

    # 2. Chat SSE test: resolved playbook direct_reply skips outer LLM rewrite completely
    async def fake_builder(ctx: Any):
        return fake_q

    monkeypatch.setattr("app.domains.es_ops.agent.build_query_executor", fake_builder)
    scripted = ScriptedAgentLLM()
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'direct.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=scripted)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_tpl", headers=ah, json={"id": "pb_tpl", "name": "模板直出剧本", "enabled": True, "graph": tpl_graph.model_dump()})).status_code == 200
            sse = await c.post("/api/v2/chat/stream", headers=ah, json={"message": "商户订单号 MCH20261125000101 核验姓名", "explicit_domain": "es_ops"})
            assert sse.status_code == 200
            assert "经查，支付人（张三）与领券人（张三）一致。" in sse.text
            assert "SHOULD_NOT_BE_CALLED_OUTER_REWRITE" not in sse.text
            assert scripted.calls == 1


@pytest.mark.asyncio
async def test_or_required_input_groups_either_order_or_invoice_suffices(tmp_path: Path) -> None:
    """When required_input_groups is [['merchant_orderid'], ['invoice']], providing EITHER one suffices."""
    or_sql = (
        'SELECT * FROM "ord-audit-mch*"\n'
        "WHERE (MATCH(\"message\", '{{ vars.entities.merchant_orderid }}', 'operator=and')\n"
        "   OR MATCH(\"message\", '{{ vars.entities.invoice }}', 'operator=and'))\n"
        'AND "@timestamp" BETWEEN {{ env.start_utc }} AND {{ env.end_utc }} LIMIT 5'
    )
    or_pb = {
        "id": "pb_or_verify",
        "name": "以旧换新核验二选一",
        "business_system": "以旧换新线下核验",
        "description": "订单号或发票号任意一个即可排查",
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 24}},
                {"id": "q1", "type": "query", "label": "查日志", "position": {"x": 200, "y": 0}, "config": {"datasource": "es1", "mode": "es_sql", "sql": or_sql}},
                {"id": "rep", "type": "llm", "label": "结论", "position": {"x": 400, "y": 0}, "config": {"output_mode": "template", "user_prompt": "命中 {{ nodes.q1.count }} 条", "output_var": "conclusion"}},
            ],
            "edges": [
                {"id": "e1", "source": "ext", "target": "q1", "source_handle": "default"},
                {"id": "e2", "source": "q1", "target": "rep", "source_handle": "default"},
            ],
        },
    }
    llm = StubLLM([
        # Case 1 & 2 skip intake LLM completely because one OR group is already satisfied (0 wasted LLM calls!)
        # Case 3: LLM omits extracted_inputs when neither order nor invoice is given
        '{"decision":"missing_input","playbook_id":"pb_or_verify","reason":"缺少订单号或发票号","candidates":[{"playbook_id":"pb_or_verify","extracted_inputs":{}}]}',
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'or_groups.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm)

    async def fake_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        return [{"message": f"hit:{sql[:40]}"}]

    app.state.es_ops_query_executor = fake_es
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            saved = (await c.put("/api/v2/es-ops/playbooks/pb_or_verify", headers=ah, json=or_pb)).json()
            assert saved["routing_profile"]["required_input_groups"] == [["merchant_orderid"], ["invoice"]]
            ak = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "or_bot", "scopes": ["es_ops:triage"]})).json()["plaintext_key"]
            kh = {"Authorization": f"Bearer {ak}"}

            # 1) Explicit playbook with ONLY invoice (2nd OR group!) -> resolves with 0 intake LLM calls
            r_inv = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "发票号码 INV20260099 线下核验不一致", "explicit_playbook_id": "pb_or_verify"})).json()
            assert r_inv["status"] == "resolved" and r_inv["extracted_entities"]["invoice"] == "INV20260099"
            assert len(llm.calls) == 0

            # 2) Explicit playbook with ONLY order alias ("订单号") -> resolves with 0 intake LLM calls
            r_ord = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "订单号 MCH20260088 线下核验不一致", "explicit_playbook_id": "pb_or_verify"})).json()
            assert r_ord["status"] == "resolved" and r_ord["extracted_entities"]["merchant_orderid"] == "MCH20260088"
            assert len(llm.calls) == 0

            # 3) Neither provided -> need_input with BOTH OR groups in missing_param_groups
            r_none = (await c.post("/api/v1/triage", headers=kh, json={"complaint_text": "线下核验提示三方姓名不一致"})).json()
            assert r_none["status"] == "need_input"
            assert [[m["key"] for m in grp] for grp in r_none["missing_param_groups"]] == [["merchant_orderid"], ["invoice"]]
            assert "任意一组" in r_none["required_rule"]


@pytest.mark.asyncio
async def test_control_wrapper_title_does_not_pollute_complaint_branching(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Clicking PlaybookSelectCard/NeedInputCard with '购买方' in playbook title must NEVER trigger buyerName branch."""
    from app.agent_sdk.llm import LLMToolCall
    from app.domains.es_ops.agent import _strip_control_wrapper

    clean, kv, pb_id, wrapped = _strip_control_wrapper(
        "补充必要参数（发票号 / 发票代码(invoice)=INV999），请继续使用剧本「以旧换新核验（发票购买方不一致）」(playbook_id=pb_x) 排查原客诉：核验失败"
    )
    assert wrapped is True and pb_id == "pb_x" and kv == {"invoice": "INV999"} and clean == "核验失败"

    branch_pb = {
        "id": "pb_branch_clean",
        "name": "以旧换新核验问题（支付人/领券人/收货人 & 发票购买方不一致）综合排查",
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 24, "required_input_groups": [["merchant_orderid"], ["invoice"]]}},
                {"id": "q1", "type": "query", "label": "首跳", "position": {"x": 200, "y": 0}, "config": {"datasource": "es1", "mode": "es_sql", "sql": "SELECT logid FROM \"gsp*\" WHERE MATCH(\"message\", '{{ vars.entities.merchant_orderid }}') OR MATCH(\"message\", '{{ vars.entities.invoice }}')"}},
                {"id": "rep_buyer", "type": "llm", "label": "购买方分支", "position": {"x": 400, "y": 0}, "config": {"output_mode": "template", "user_prompt": "BUYER_BRANCH", "output_var": "conclusion"}},
                {"id": "rep_three", "type": "llm", "label": "三方分支", "position": {"x": 400, "y": 150}, "config": {"output_mode": "template", "user_prompt": "THREE_NAME_BRANCH", "output_var": "conclusion"}},
            ],
            "edges": [
                {"id": "e1", "source": "ext", "target": "q1", "source_handle": "default"},
                {"id": "e2", "source": "q1", "target": "rep_buyer", "source_handle": "default", "condition": {"all": [{"left": "{{ nodes.q1.count }}", "op": "gt", "right": 0}], "any": [{"left": "{{ inputs.complaint_text }}", "op": "contains", "right": "购买方"}]}},
                {"id": "e3", "source": "q1", "target": "rep_three", "source_handle": "default", "condition": {"else": True}},
            ],
        },
    }

    class ClickConfirmLLM:
        async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools=None):
            if tools:
                yield LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(
                    id="c1", name="triage_complaint",
                    arguments='{"complaint_text":"商户订单号=MCH202611250099","explicit_playbook_id":"pb_branch_clean"}',
                )])
                return
            yield LLMStreamChunk(kind="content", text="fallback")
            yield LLMStreamChunk(kind="done")

    async def fake_builder(ctx: Any):
        async def _q(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]):
            return [{"logid": "L100"}]
        return _q

    monkeypatch.setattr("app.domains.es_ops.agent.build_query_executor", fake_builder)
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'branch_clean.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=ClickConfirmLLM())
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_branch_clean", headers=ah, json=branch_pb)).status_code == 200
            wrapped_msg = "请使用剧本「以旧换新核验问题（支付人/领券人/收货人 & 发票购买方不一致）综合排查」(playbook_id=pb_branch_clean) 执行以下客诉排查：商户订单号=MCH202611250099"
            sse = await c.post("/api/v2/chat/stream", headers=ah, json={"message": wrapped_msg, "explicit_domain": "es_ops"})
            assert sse.status_code == 200
            assert "THREE_NAME_BRANCH" in sse.text
            assert "BUYER_BRANCH" not in sse.text


@pytest.mark.asyncio
async def test_first_hop_probe_honors_intake_default_hours() -> None:
    from datetime import datetime
    from app.domains.es_ops.dag_engine import execute_probe_subgraph

    # Case 1: intake node connected upstream with default_hours=72
    graph_connected = PlaybookGraph(
        nodes=[
            DagNode(id="ext", type="intake", label="客诉解析", config={"default_hours": 72}),
            DagNode(
                id="q1",
                type="query",
                label="首跳查询",
                config={
                    "datasource": "es1",
                    "mode": "es_sql",
                    "sql": "SELECT * FROM \"biz-*\" WHERE \"@timestamp\" >= '{{ env.start_utc }}' AND \"@timestamp\" <= '{{ env.end_utc }}' AND MATCH(\"message\", '{{ vars.entities.phone }}')",
                },
            ),
        ],
        edges=[DagEdge(id="e1", source="ext", target="q1")],
    )
    prof1 = compile_routing_profile(graph_connected)
    assert prof1["entry_probe_plan"]["probe_ready"] is True
    assert prof1["entry_probe_plan"]["default_hours"] == 72

    seen_sql: list[str] = []

    async def fake_exec(ds_id: str, mode: str, sql: str, cfg: dict[str, Any]):
        seen_sql.append(sql)
        return [{"message": "ok"}]

    res1 = await execute_probe_subgraph(
        graph_connected,
        prof1["entry_probe_plan"],
        inputs={"complaint_text": "用户 13800138000 核销报错", "phone": "13800138000"},
        query_executor=fake_exec,
    )
    assert res1["ok"] is True and res1["default_hours"] == 72
    start_dt1 = datetime.fromisoformat(res1["time_window"]["start_utc"].replace("Z", "+00:00"))
    end_dt1 = datetime.fromisoformat(res1["time_window"]["end_utc"].replace("Z", "+00:00"))
    assert round((end_dt1 - start_dt1).total_seconds() / 3600) == 72
    assert res1["time_window"]["start_utc"] in seen_sql[-1]

    # Case 2: detached intake node (not in probe chain node_ids) with default_hours=168
    # + upstream_ref with smaller fallback window (48h) must NOT shrink 168h down to 48h
    graph_detached = PlaybookGraph(
        nodes=[
            DagNode(id="ext", type="intake", label="客诉解析", config={"default_hours": 168}),
            DagNode(
                id="q1",
                type="query",
                label="独立首跳查询",
                config={
                    "datasource": "es1",
                    "mode": "es_sql",
                    "time_source": {"mode": "upstream_ref", "ref_key": "missing_ts", "window": "48h"},
                    "sql": "SELECT * FROM \"biz-*\" WHERE \"@timestamp\" >= '{{ env.start_utc }}' AND \"@timestamp\" <= '{{ env.end_utc }}' AND MATCH(\"message\", '{{ inputs.phone }}')",
                },
            ),
        ],
        edges=[],
    )
    prof2 = compile_routing_profile(graph_detached)
    assert prof2["entry_probe_plan"]["probe_ready"] is True
    assert prof2["entry_probe_plan"]["node_ids"] == ["q1"]
    assert prof2["entry_probe_plan"]["default_hours"] == 168

    res2 = await execute_probe_subgraph(
        graph_detached,
        prof2["entry_probe_plan"],
        inputs={"complaint_text": "用户 13800138000 核销报错", "phone": "13800138000"},
        query_executor=fake_exec,
    )
    assert res2["ok"] is True and res2["default_hours"] == 168
    start_dt2 = datetime.fromisoformat(res2["time_window"]["start_utc"].replace("Z", "+00:00"))
    end_dt2 = datetime.fromisoformat(res2["time_window"]["end_utc"].replace("Z", "+00:00"))
    assert round((end_dt2 - start_dt2).total_seconds() / 3600) == 168
    assert res2["time_window"]["start_utc"] in seen_sql[-1]


@pytest.mark.asyncio
async def test_probe_empty_and_triage_report_actual_lookback_hours(tmp_path: Path) -> None:
    """Verify probe_empty, legacy routing_profile upgrade, resolved, and need_input report actual lookback hours."""
    from datetime import datetime
    from app.db.models import EsOpsPlaybook
    from app.domains.es_ops.profile_compiler import ensure_routing_profile
    from app.domains.es_ops.triage_engine import run_triage

    # 1) Legacy routing_profile without entry_probe_plan.default_hours must auto-recompile
    legacy_graph = {
        "schema_version": 2,
        "nodes": [
            {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 72}},
            {"id": "q1", "type": "query", "label": "查日志", "position": {"x": 200, "y": 0}, "config": {"datasource": "es1", "mode": "es_sql", "sql": 'SELECT * FROM "biz*" WHERE MATCH("message", \'{{ vars.entities.phone }}\')'}},
        ],
        "edges": [{"id": "e1", "source": "ext", "target": "q1"}],
    }
    legacy_prof = {
        "required_input_groups": [["phone"]],
        "param_specs": [{"key": "phone", "label": "手机号", "hint": ""}],
        "entry_probe_plan": {"probe_ready": True, "node_ids": ["ext", "q1"], "first_query_node_id": "q1", "datasource_id": "es1"},
    }
    upgraded = ensure_routing_profile(legacy_graph, legacy_prof)
    assert upgraded["entry_probe_plan"]["default_hours"] == 72

    def _hours_span(tw: dict[str, Any]) -> int:
        s_dt = datetime.fromisoformat(str(tw["start_utc"]).replace("Z", "+00:00"))
        e_dt = datetime.fromisoformat(str(tw["end_utc"]).replace("Z", "+00:00"))
        return round((e_dt - s_dt).total_seconds() / 3600)

    pb_72 = _mk_pb("pb_72h", "idx_72*")
    pb_72["graph"]["nodes"][0]["config"]["default_hours"] = 72

    pb_72_b = _mk_pb("pb_72h_b", "idx_72b*")
    pb_72_b["graph"]["nodes"][0]["config"]["default_hours"] = 72

    pb_168 = _mk_pb("pb_168h", "idx_168*")
    pb_168["graph"]["nodes"][0]["config"]["default_hours"] = 72
    pb_168["graph"]["nodes"][1]["config"]["time_source"] = {"mode": "recent_days", "days": 7}

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'probe_hours.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg)

    async def empty_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        return []

    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            for item in (pb_72, pb_168):
                db.add(EsOpsPlaybook(
                    id=item["id"], name=item["name"], business_system=item["business_system"],
                    description=item["description"], sample_complaints=item["sample_complaints"],
                    probe_enabled=True, tags=item["tags"], enabled=True, graph=item["graph"],
                    routing_profile=compile_routing_profile(PlaybookGraph.model_validate(item["graph"])),
                ))
            await db.commit()

            # Case A: 72h vs 168h (7d recent_days), both probe empty
            llm_mixed = StubLLM(['{"decision":"ambiguous","candidate_ids":["pb_72h","pb_168h"],"reason":"均匹配"}'])
            res_mixed = await run_triage(
                db, complaint_text="用户 13800138000 以旧换新页面报错", query_executor=empty_es,
                llm_client=llm_mixed, fast_profile={"base_url": "http://mock", "model": "fast"},
                persist_run=False,
            )
            assert res_mixed["status"] == "probe_empty"
            by_id = {c["playbook_id"]: c for c in res_mixed["candidates"]}
            assert by_id["pb_72h"]["probe_default_hours"] == 72
            assert by_id["pb_168h"]["probe_default_hours"] == 168
            for cid in ("pb_72h", "pb_168h"):
                ptw = by_id[cid]["probe_time_window"]
                assert all(ptw.get(k) for k in ("start_utc", "end_utc", "start_local", "end_local"))
            tw_mixed = res_mixed["extracted_entities"]["time_window"]
            assert tw_mixed["default_hours"] == "168"
            assert _hours_span(tw_mixed) == 168
            assert tw_mixed["per_candidate_hours"] == {"pb_72h": 72, "pb_168h": 168}
            assert ("72/168 小时" in res_mixed["match_reason"] or "168/72 小时" in res_mixed["match_reason"])
            assert "24" not in res_mixed["match_reason"]

            # Case C: need_input & resolved with explicit 72h playbook
            res_need = await run_triage(
                db, complaint_text="以旧换新页面报错", query_executor=empty_es,
                explicit_playbook_id="pb_72h", persist_run=False,
            )
            assert res_need["status"] == "need_input"
            assert res_need["extracted_entities"]["time_window"]["default_hours"] == "72"
            assert _hours_span(res_need["extracted_entities"]["time_window"]) == 72

            res_ok = await run_triage(
                db, complaint_text="用户 13800138000 以旧换新页面报错", query_executor=empty_es,
                explicit_playbook_id="pb_72h", persist_run=False,
            )
            assert res_ok["status"] == "resolved"
            assert res_ok["extracted_entities"]["time_window"]["default_hours"] == "72"
            assert _hours_span(res_ok["extracted_entities"]["time_window"]) == 72

            # Case B: both candidates 72h -> match_reason reports 默认回溯 72 小时
            await db.delete(await db.get(EsOpsPlaybook, "pb_168h"))
            db.add(EsOpsPlaybook(
                id=pb_72_b["id"], name=pb_72_b["name"], business_system=pb_72_b["business_system"],
                description=pb_72_b["description"], sample_complaints=pb_72_b["sample_complaints"],
                probe_enabled=True, tags=pb_72_b["tags"], enabled=True, graph=pb_72_b["graph"],
                routing_profile=compile_routing_profile(PlaybookGraph.model_validate(pb_72_b["graph"])),
            ))
            await db.commit()
            llm_72 = StubLLM(['{"decision":"ambiguous","candidate_ids":["pb_72h","pb_72h_b"],"reason":"均匹配"}'])
            res_72 = await run_triage(
                db, complaint_text="用户 13800138000 以旧换新页面报错", query_executor=empty_es,
                llm_client=llm_72, fast_profile={"base_url": "http://mock", "model": "fast"},
                persist_run=False,
            )
            assert res_72["status"] == "probe_empty"
            assert res_72["extracted_entities"]["time_window"]["default_hours"] == "72"
            assert _hours_span(res_72["extracted_entities"]["time_window"]) == 72
            assert "默认回溯 72 小时" in res_72["match_reason"]
