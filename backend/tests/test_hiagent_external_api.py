"""End-to-end tests for HiAgent / Workflow HTTP external ES Ops APIs (/api/v1/es-ops/chat, /api/v1/triage, /api/v1/playbooks)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.domains.es_ops.agent import create_external_es_ops_agent
from app.main import create_app


class ScriptedLLM:
    """Stub LLM supporting both tool-call turns and plain-text turns."""

    def __init__(self, turns: list[tuple[str, list[LLMToolCall]]]) -> None:
        self._turns = list(turns)
        self.seen_messages: list[list[dict[str, Any]]] = []

    async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools=None):
        self.seen_messages.append(messages)
        text, calls = self._turns.pop(0) if self._turns else ("默认回复", [])
        if text:
            yield LLMStreamChunk(kind="content", text=text)
        yield LLMStreamChunk(kind="done", tool_calls=calls)


def _sample_playbook(pb_id: str = "pb_subsidy") -> dict[str, Any]:
    return {
        "id": pb_id,
        "name": "以旧换新核销排查",
        "business_system": "以旧换新",
        "description": "核销失败日志排查",
        "sample_complaints": ["以旧换新核销失败"],
        "probe_enabled": True,
        "tags": ["以旧换新", "核销"],
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 24}},
                {
                    "id": "q1", "type": "query", "label": "查核销日志", "position": {"x": 200, "y": 0},
                    "config": {
                        "datasource": "es1", "index": "ord_redeem*", "mode": "es_sql",
                        "sql": 'SELECT * FROM "ord_redeem*" WHERE MATCH("message", \'{{ vars.entities.phone }}\')',
                        "extract": [{"key": "err_msg", "field": "message", "method": "doc_field"}],
                    },
                },
                {
                    "id": "rep", "type": "llm", "label": "结论", "position": {"x": 400, "y": 0},
                    "config": {"output_mode": "template", "template": "核销失败原因：{{ vars.err_msg }}", "output_var": "conclusion"},
                },
            ],
            "edges": [
                {"id": "e1", "source": "ext", "target": "q1", "source_handle": "default"},
                {"id": "e2", "source": "q1", "target": "rep", "source_handle": "hit"},
            ],
        },
    }


def test_external_agent_security_boundary() -> None:
    spec = create_external_es_ops_agent()
    names = {t.name for t in spec.tools}
    assert spec.readonly_only is True
    assert "triage_complaint" in names and "list_playbooks" in names
    # Mutation / playbook builder / raw blind ES query tools must be strictly absent
    forbidden = {"create_playbook_draft", "add_playbook_node", "update_playbook_node", "remove_playbook_node", "run_es_query", "inspect_index_mapping", "list_datasources"}
    assert names.isdisjoint(forbidden)


@pytest.mark.asyncio
async def test_hiagent_multiturn_chat_and_playbooks_catalog(tmp_path: Path) -> None:
    # Turn 1: Agent calls triage_complaint -> need_input -> Agent replies naturally asking for phone
    # Turn 2: Agent sees Turn 1 history + phone -> calls triage_complaint -> resolved (direct_reply, zero extra LLM call!)
    llm = ScriptedLLM([
        ("", [LLMToolCall(id="tc1", name="triage_complaint", arguments=json.dumps({"complaint_text": "以旧换新核销失败"}))]),
        ('{"decision":"missing_input","playbook_id":"pb_subsidy","reason":"缺手机号","candidates":[{"playbook_id":"pb_subsidy","extracted_inputs":{}}]}', []),
        ("请补充用户手机号，我将为您查询以旧换新核销日志。", []),
        ("", [LLMToolCall(id="tc2", name="triage_complaint", arguments=json.dumps({"complaint_text": "以旧换新核销失败", "extra_inputs": {"phone": "13800138000"}, "explicit_playbook_id": "pb_subsidy"}))]),
    ])
    cfg = Settings(
        APP_ENV="development", APP_BASE_PATH="/ops-v2", APP_DATA_DIR=tmp_path / "data",
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'hiagent.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm)

    async def fake_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        return [{"message": "ERR_COUPON_EXPIRED 券已过期"}]

    app.state.es_ops_query_executor = fake_es

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_subsidy", headers=ah, json=_sample_playbook())).status_code == 200
            ak1 = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "hiagent_wf", "scopes": ["es_ops:chat"]})).json()["plaintext_key"]
            ak2 = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "other_bot", "scopes": ["es_ops:chat"]})).json()["plaintext_key"]

            # X-API-Key auth works on /api/v1/playbooks
            r_pb = await c.get("/api/v1/playbooks", headers={"X-API-Key": ak1})
            assert r_pb.status_code == 200
            assert r_pb.json()["count"] == 1 and r_pb.json()["playbooks"][0]["id"] == "pb_subsidy"

            # Turn 1: missing phone -> natural LLM answer + structured need_input + null inputs tolerated
            r1 = await c.post(
                "/api/v1/es-ops/chat",
                headers={"X-API-Key": ak1},
                json={"message": "以旧换新核销失败", "conversation_id": "hi_conv_001", "inputs": None, "explicit_playbook_id": ""},
            )
            assert r1.status_code == 200
            d1 = r1.json()
            assert d1["status"] == "completed" and d1["triage_status"] == "need_input"
            assert d1["conversation_id"] == "hi_conv_001"
            assert "手机号" in d1["answer"] and d1["error"] == ""
            assert "tool_events" not in d1

            # Turn 2: same conversation_id carries Turn 1 history, resolves directly via direct_reply
            r2 = await c.post(
                "/api/v1/es-ops/chat",
                headers={"Authorization": f"Bearer {ak1}"},
                json={"message": "13800138000", "conversation_id": "hi_conv_001"},
            )
            assert r2.status_code == 200
            d2 = r2.json()
            assert d2["status"] == "completed" and d2["triage_status"] == "resolved"
            assert d2["selected_playbook_id"] == "pb_subsidy"
            assert "ERR_COUPON_EXPIRED" in d2["answer"]
            # Verify Turn 2 LLM received Turn 1 history in messages
            assert any("以旧换新核销失败" in str(m.get("content") or "") for m in llm.seen_messages[-1])

            # Async mode + base_path in poll_url + cross-API-key isolation
            llm._turns.append(("", [LLMToolCall(id="tc3", name="triage_complaint", arguments=json.dumps({"complaint_text": "以旧换新核销失败 13800138000", "explicit_playbook_id": "pb_subsidy"}))]))
            r_async = await c.post(
                "/api/v1/es-ops/chat",
                headers={"Authorization": f"Bearer {ak1}"},
                json={"message": "再查一次 13800138000", "conversation_id": "hi_conv_002", "async_mode": True},
            )
            assert r_async.status_code == 202
            body_a = r_async.json()
            assert body_a["poll_url"].startswith("/ops-v2/api/v1/es-ops/chat/")
            tid = body_a["task_id"]
            # Another API key cannot read ak1's task
            assert (await c.get(f"/api/v1/es-ops/chat/{tid}", headers={"Authorization": f"Bearer {ak2}"})).status_code == 404
            for _ in range(30):
                await asyncio.sleep(0.05)
                polled = (await c.get(f"/api/v1/es-ops/chat/{tid}", headers={"Authorization": f"Bearer {ak1}"})).json()
                if polled["status"] != "running":
                    break
            assert polled["status"] == "completed" and "ERR_COUPON_EXPIRED" in polled["answer"]


@pytest.mark.asyncio
async def test_triage_v1_null_tolerance_compact_and_async_error_recovery(tmp_path: Path) -> None:
    llm = ScriptedLLM([
        ('{"decision":"select","playbook_id":"pb_subsidy","reason":"匹配核销","candidates":[{"playbook_id":"pb_subsidy","extracted_inputs":{}}]}', []),
    ])
    cfg = Settings(
        APP_ENV="development", APP_BASE_PATH="/ops", APP_DATA_DIR=tmp_path / "data",
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'triage_hardened.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm)

    async def fake_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        return [{"message": "ERR_OK_99"}]

    app.state.es_ops_query_executor = fake_es

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_subsidy", headers=ah, json=_sample_playbook())).status_code == 200
            ak = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "wf_triage", "scopes": ["es_ops:triage"]})).json()["plaintext_key"]
            kh = {"X-API-Key": ak}

            # 1. Null inputs + empty explicit_playbook_id + include_traces=False
            r1 = await c.post(
                "/api/v1/triage",
                headers=kh,
                json={"complaint_text": "以旧换新核销失败 13800138000", "inputs": None, "explicit_playbook_id": "", "include_traces": False},
            )
            assert r1.status_code == 200
            d1 = r1.json()
            assert d1["status"] == "resolved"
            assert d1["selected_playbook_id"] == "pb_subsidy"
            assert d1["selected_playbook_name"] == "以旧换新核销排查"
            assert d1["error"] == "" and "ERR_OK_99" in d1["report"]
            assert "traces" not in d1 and "timeline" not in d1

            # 2. Async background crash -> must transition to failed with error (never stuck in running)
            async def broken_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
                raise RuntimeError("ES cluster unreachable")

            app.state.es_ops_query_executor = broken_es
            r_bg = await c.post(
                "/api/v1/triage",
                headers=kh,
                json={"complaint_text": "以旧换新核销失败 13800138000", "explicit_playbook_id": "pb_subsidy", "async_mode": True},
            )
            assert r_bg.status_code == 202
            assert r_bg.json()["poll_url"].startswith("/ops/api/v1/triage/")
            run_id = r_bg.json()["triage_run_id"]
            for _ in range(30):
                await asyncio.sleep(0.05)
                polled = (await c.get(f"/api/v1/triage/{run_id}", headers=kh)).json()
                if polled["status"] != "running":
                    break
            assert polled["status"] == "failed"
            assert "ES cluster unreachable" in polled["error"]
