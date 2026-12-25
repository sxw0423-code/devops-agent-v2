"""Regression tests for ChatMessage ordering, MySQL same-second inversion recovery, and /api/v1/es-ops/chat context hygiene."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from sqlalchemy import text

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.coordinator.chat_api import _format_history_message
from app.coordinator.chat_history import build_llm_history, order_chat_messages
from app.db.models import ChatMessage, ChatSession
from app.db.session import Database
from app.main import create_app


class _CapturingLLM:
    def __init__(self, turns: list[tuple[str, list[LLMToolCall]]]) -> None:
        self._turns = list(turns)
        self.seen_messages: list[list[dict[str, Any]]] = []

    async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools=None):
        self.seen_messages.append([dict(m) for m in messages])
        text_out, calls = self._turns.pop(0) if self._turns else ("已完成", [])
        if text_out:
            yield LLMStreamChunk(kind="content", text=text_out)
        yield LLMStreamChunk(kind="done", tool_calls=calls)


def _invoice_playbook() -> dict[str, Any]:
    return {
        "id": "pb_invoice",
        "name": "以旧换新管理台解密发票一致性排查",
        "business_system": "以旧换新",
        "description": "按发票号查收货人、支付人、开票人姓名一致性",
        "sample_complaints": ["管理台解密，发票号：26642000000446849296"],
        "probe_enabled": True,
        "tags": ["管理台解密", "发票号"],
        "enabled": True,
        "graph": {
            "schema_version": 2,
            "nodes": [
                {"id": "ext", "type": "intake", "label": "解析", "position": {"x": 0, "y": 0}, "config": {"default_hours": 24}},
                {
                    "id": "q1", "type": "query", "label": "查发票日志", "position": {"x": 200, "y": 0},
                    "config": {
                        "datasource": "es1", "index": "ord_inv*", "mode": "es_sql",
                        "sql": 'SELECT * FROM "ord_inv*" WHERE MATCH("message", \'{{ vars.entities.invoice }}\')',
                        "extract": [{"key": "conclusion_msg", "field": "message", "method": "doc_field"}],
                    },
                },
                {
                    "id": "rep", "type": "llm", "label": "结论", "position": {"x": 400, "y": 0},
                    "config": {"output_mode": "template", "template": "{{ vars.conclusion_msg }}", "output_var": "conclusion"},
                },
            ],
            "edges": [
                {"id": "e1", "source": "ext", "target": "q1", "source_handle": "default"},
                {"id": "e2", "source": "q1", "target": "rep", "source_handle": "hit"},
            ],
        },
    }


def test_order_and_build_llm_history_recovers_legacy_same_second_inversion() -> None:
    t1 = datetime(2026, 12, 7, 11, 50, 0, tzinfo=timezone.utc)
    t2 = datetime(2026, 12, 7, 11, 51, 0, tzinfo=timezone.utc)
    t3 = datetime(2026, 12, 7, 11, 52, 0, tzinfo=timezone.utc)

    # Simulate legacy MySQL DATETIME(0) rows (seq=0) where turn 2 assistant id sorts BEFORE user id!
    rows = [
        ChatMessage(id="msg_1000", session_id="s1", turn_id="trn_1", seq=0, role="user", content="发票号：2664001", created_at=t1),
        ChatMessage(id="msg_1001", session_id="s1", turn_id="trn_1", seq=0, role="assistant", content="结论1", created_at=t1),
        ChatMessage(id="msg_0001", session_id="s1", turn_id="trn_2", seq=0, role="assistant", content="结论2", created_at=t2),
        ChatMessage(id="msg_ffff", session_id="s1", turn_id="trn_2", seq=0, role="user", content="发票号：2664002", created_at=t2),
        # Also include an in-flight running turn 3 whose user must NOT leak into LLM history
        ChatMessage(id="msg_3000", session_id="s1", turn_id="trn_3", seq=5, role="user", content="发票号：2664003", created_at=t3),
        ChatMessage(id="msg_3001", session_id="s1", turn_id="trn_3", seq=6, role="assistant", content="", status="running", created_at=t3),
    ]

    ordered = order_chat_messages(rows)
    assert [(m.turn_id, m.role) for m in ordered] == [
        ("trn_1", "user"),
        ("trn_1", "assistant"),
        ("trn_2", "user"),
        ("trn_2", "assistant"),
        ("trn_3", "user"),
        ("trn_3", "assistant"),
    ]

    hist = build_llm_history(rows, format_message=_format_history_message, max_messages=14)
    assert hist == [
        {"role": "user", "content": "发票号：2664001"},
        {"role": "assistant", "content": "结论1"},
        {"role": "user", "content": "发票号：2664002"},
        {"role": "assistant", "content": "结论2"},
    ]

    # Window truncation must always keep complete pairs starting with user
    hist_small = build_llm_history(rows, format_message=_format_history_message, max_messages=3)
    assert hist_small == [
        {"role": "user", "content": "发票号：2664002"},
        {"role": "assistant", "content": "结论2"},
    ]


def test_long_history_only_formats_the_last_complete_pairs() -> None:
    rows = [
        ChatMessage(id=str(i), turn_id=str(i // 2), seq=i + 1, role="assistant" if i % 2 else "user", content=str(i))
        for i in range(2000)
    ]
    calls = []

    def fmt(m: ChatMessage) -> dict[str, str]:
        calls.append(m.id)
        return _format_history_message(m)

    result = build_llm_history(rows[::-1], format_message=fmt)
    assert [item["content"] for item in result] == [str(i) for i in range(1986, 2000)]
    assert len(calls) == 14


async def test_web_chat_explicit_long_messages_and_cross_domain_synthesis(tmp_path: Path, monkeypatch) -> None:
    plan = json.dumps({"mode": "cross_domain_readonly", "dispatches": [
        {"domain": "es_ops", "goal": "日志"}, {"domain": "host_ops", "goal": "主机"},
    ]})
    llm = _CapturingLLM([("ok", [])] * 3 + [(plan, []), ("日志证据", []), ("主机证据", []), ("联合结论", [])])
    cfg = Settings(
        APP_ENV="development", APP_AUTH_DISABLED=True, APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'turns.db'}", REDIS_URL="",
        AGENT_CONTEXT_CHAR_BUDGET=42_000,
    )
    app = create_app(settings=cfg, llm_client=llm, start_schedulers=False)
    runner = app.state.coordinator.runner
    stream = runner.stream_agent
    budgets = {}

    async def capture_budget(**kwargs):
        budgets[kwargs["spec"].id] = kwargs["budgets"].context_char_budget
        async for event in stream(**kwargs):
            yield event

    monkeypatch.setattr(runner, "stream_agent", capture_budget)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c,
    ):
        for length in (2000, 2001, 16000):
            body = {"message": "长" * length, "explicit_domain": "es_ops"}
            response = await c.post("/api/v2/chat/stream", json=body)
            assert response.status_code == 200
            assert llm.seen_messages[-1][-1]["content"] == body["message"]
        assert (await c.post("/api/v2/chat/stream", json={"message": "长" * 16001})).status_code == 422
        budgets.clear()
        response = await c.post("/api/v2/chat/stream", json={"message": "联合排查"})
        assert budgets == {"es_ops": 42_000, "host_ops": 42_000, "coordinator": 42_000}
        events = [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]
        assert events[-1]["data"]["status"] == "completed"
        assert "联合结论" in response.text
        final_prompt = llm.seen_messages[-1][-1]["content"]
        assert "日志证据" in final_prompt and "主机证据" in final_prompt


@pytest.mark.asyncio
async def test_web_chat_session_recovers_inverted_legacy_turn_and_keeps_strict_context(tmp_path: Path) -> None:
    llm = _CapturingLLM([("第3笔正常回复", [])])
    cfg = Settings(
        APP_ENV="development",
        APP_AUTH_DISABLED=True,
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'web_order.db'}",
        REDIS_URL="",
    )
    app = create_app(settings=cfg, llm_client=llm, start_schedulers=False)

    async with app.router.lifespan_context(app):
        # Seed a legacy session where turn 2 has identical created_at and asst.id < user.id
        t1 = datetime(2026, 12, 7, 11, 50, 0, tzinfo=timezone.utc)
        t2 = t1 + timedelta(seconds=60)
        async with app.state.db.session_factory() as db:
            db.add(ChatSession(id="ses_legacy", owner_username="admin", title="发票排查", active_domain="es_ops"))
            await db.flush()
            db.add_all([
                ChatMessage(id="msg_a1", session_id="ses_legacy", turn_id="trn_1", seq=0, role="user", content="发票号：26642000000446849296", created_at=t1),
                ChatMessage(id="msg_b1", session_id="ses_legacy", turn_id="trn_1", seq=0, role="assistant", content="杜爱芳与杜艾芳不一致", created_at=t1),
                ChatMessage(id="msg_0001", session_id="ses_legacy", turn_id="trn_2", seq=0, role="assistant", content="张磊与郭丽微不一致", created_at=t2),
                ChatMessage(id="msg_ffff", session_id="ses_legacy", turn_id="trn_2", seq=0, role="user", content="管理台解密，发票号：26642000000364653826", created_at=t2),
            ])
            await db.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            detail_before = (await c.get("/api/v2/chat/sessions/ses_legacy")).json()
            assert [(m["turn_id"], m["role"]) for m in detail_before["messages"]] == [
                ("trn_1", "user"),
                ("trn_1", "assistant"),
                ("trn_2", "user"),
                ("trn_2", "assistant"),
            ]

            # Turn 3 must receive strictly alternating history without dangling user2 before user3
            async with c.stream(
                "POST",
                "/api/v2/chat/stream",
                json={"session_id": "ses_legacy", "message": "管理台解密，发票号：26642000000409414291", "explicit_domain": "es_ops"},
            ) as resp:
                assert resp.status_code == 200
                _ = await resp.aread()

            assert len(llm.seen_messages) == 1
            roles_and_contents = [(m["role"], m["content"]) for m in llm.seen_messages[0] if m["role"] != "system"]
            assert roles_and_contents == [
                ("user", "发票号：26642000000446849296"),
                ("assistant", "杜爱芳与杜艾芳不一致"),
                ("user", "管理台解密，发票号：26642000000364653826"),
                ("assistant", "张磊与郭丽微不一致"),
                ("user", "管理台解密，发票号：26642000000409414291"),
            ]

            detail_after = (await c.get("/api/v2/chat/sessions/ses_legacy")).json()
            assert [m["role"] for m in detail_after["messages"]] == [
                "user", "assistant", "user", "assistant", "user", "assistant",
            ]


@pytest.mark.asyncio
async def test_external_es_ops_chat_seq_ordering_and_stale_entity_direct_reply_guard(tmp_path: Path) -> None:
    # Turn 1 & Turn 2 succeed via direct_reply.
    # Turn 3 simulates an LLM that mistakenly calls triage_complaint with stale invoice 2664...826 FIRST;
    # the direct_reply guard must suppress short-circuiting so the LLM proceeds to query the actual 3rd invoice!
    inv1 = "26642000000446849296"
    inv2 = "26642000000364653826"
    inv3 = "26642000000409414291"
    llm = _CapturingLLM([
        # Turn 1
        ("", [LLMToolCall(id="tc1", name="triage_complaint", arguments=json.dumps({"complaint_text": f"发票号：{inv1}", "explicit_playbook_id": "pb_invoice"}))]),
        # Turn 2
        ("", [LLMToolCall(id="tc2", name="triage_complaint", arguments=json.dumps({"complaint_text": f"管理台解密，发票号：{inv2}", "explicit_playbook_id": "pb_invoice"}))]),
        # Turn 3 step 1: stale invoice (must NOT short-circuit direct_reply!)
        ("", [LLMToolCall(id="tc3_stale", name="triage_complaint", arguments=json.dumps({"complaint_text": f"管理台解密，发票号：{inv2}", "explicit_playbook_id": "pb_invoice"}))]),
        # Turn 3 step 2: actual 3rd invoice (matches raw_user_message -> direct_reply returns 3rd invoice!)
        ("", [LLMToolCall(id="tc3_real", name="triage_complaint", arguments=json.dumps({"complaint_text": f"管理台解密，发票号：{inv3}", "explicit_playbook_id": "pb_invoice"}))]),
    ])
    cfg = Settings(
        APP_ENV="development",
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'ext_order.db'}",
        REDIS_URL="",
        APP_ADMIN_USERNAME="admin",
        APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm, start_schedulers=False)

    async def fake_es(ds_id: str, mode: str, sql: str, node_cfg: dict[str, Any]):
        params_blob = json.dumps(node_cfg.get("_sql_params") or []) + sql
        if inv1 in params_blob:
            return [{"message": "收货人杜爱芳与开票人杜艾芳不一致"}]
        if inv2 in params_blob:
            return [{"message": "收货人张磊与开票人郭丽微不一致"}]
        if inv3 in params_blob:
            return [{"message": "收货人杨小学与开票人王金平不一致"}]
        return []

    app.state.es_ops_query_executor = fake_es

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/es-ops/playbooks/pb_invoice", headers=ah, json=_invoice_playbook())).status_code == 200
            ak = (await c.post("/api/v2/auth/api-keys", headers=ah, json={"name": "hiagent_inv", "scopes": ["es_ops:chat"]})).json()["plaintext_key"]
            kh = {"X-API-Key": ak}

            r1 = (await c.post("/api/v1/es-ops/chat", headers=kh, json={"conversation_id": "conv_inv", "message": f"发票号：{inv1}"})).json()
            assert "杜爱芳" in r1["answer"]

            r2 = (await c.post("/api/v1/es-ops/chat", headers=kh, json={"conversation_id": "conv_inv", "message": f"管理台解密，发票号：{inv2}"})).json()
            assert "张磊" in r2["answer"]

            # Turn 3: verify history was strictly alternating AND API response includes 3rd invoice result
            r3 = (await c.post("/api/v1/es-ops/chat", headers=kh, json={"conversation_id": "conv_inv", "message": f"管理台解密，发票号：{inv3}"})).json()
            assert r3["status"] == "completed" and r3["triage_status"] == "resolved"
            assert "杨小学" in r3["answer"] and "王金平" in r3["answer"]

            # Check initial messages sent to LLM on Turn 3 step 1
            turn3_step1_msgs = [m for m in llm.seen_messages[2] if m["role"] != "system"]
            assert [m["role"] for m in turn3_step1_msgs] == ["user", "assistant", "user", "assistant", "user"]


@pytest.mark.asyncio
async def test_additive_migration_adds_chat_messages_seq_column(tmp_path: Path) -> None:
    db_file = tmp_path / "legacy_schema.db"
    db = Database(f"sqlite+aiosqlite:///{db_file}")
    async with db.engine.begin() as conn:
        await conn.execute(text(
            "CREATE TABLE chat_messages ("
            "id VARCHAR(40) PRIMARY KEY, session_id VARCHAR(40), turn_id VARCHAR(40), "
            "role VARCHAR(24), content TEXT, thoughts TEXT, tool_events JSON, cards JSON, "
            "status VARCHAR(32), meta JSON, created_at DATETIME)"
        ))
    await db.init_schema()
    async with db.engine.begin() as conn:
        cols = {row[1] for row in (await conn.execute(text("PRAGMA table_info(chat_messages)"))).fetchall()}
    assert "seq" in cols
    await db.close()
