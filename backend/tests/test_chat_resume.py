"""Tests for F5 refresh / SSE disconnect resilience and resumable chat streams."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path
import socket
from types import SimpleNamespace

import httpx
import uvicorn
from app.agent_sdk.llm import LLMStreamChunk
from app.config import Settings
from app.coordinator import turn_manager
from app.infra.redis_bus import RedisBus
from app.main import create_app


@asynccontextmanager
async def _run_uvicorn(app):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    port = sock.getsockname()[1]
    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error", lifespan="on")
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve(sockets=[sock]))
    try:
        while not server.started:
            await asyncio.sleep(0.01)
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await task
        sock.close()


class _SlowResumeLLM:
    def __init__(self, gate: asyncio.Event, started_first: asyncio.Event) -> None:
        self.gate = gate
        self.started_first = started_first

    async def stream_chat(self, **_kwargs):
        yield LLMStreamChunk(kind="content", text="第一段输出_")
        self.started_first.set()
        await asyncio.wait_for(self.gate.wait(), timeout=5.0)
        yield LLMStreamChunk(kind="content", text="续传完成内容")
        yield LLMStreamChunk(kind="done", finish_reason="stop")


async def test_chat_stream_survives_client_disconnect_and_resumes(tmp_path: Path) -> None:
    gate = asyncio.Event()
    started_first = asyncio.Event()
    cfg = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_secret_key="test-chat-resume-secret-key-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'resume.db'}",
    )
    app = create_app(settings=cfg, llm_client=_SlowResumeLLM(gate, started_first), start_schedulers=False)
    async with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=10.0) as client:
            # 1. Start stream and disconnect right after run.start + first chunk (simulates browser F5)
            session_id = ""
            turn_id = ""
            async with client.stream(
                "POST",
                "/api/v2/chat/stream",
                json={"message": "排查支付超时", "explicit_domain": "es_ops"},
            ) as resp:
                assert resp.status_code == 200
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    ev = json.loads(line[5:].strip())
                    if ev["type"] == "run.start":
                        session_id = ev["data"]["session_id"]
                        turn_id = ev["data"]["turn_id"]
                    elif ev["type"] == "message.delta" and "第一段输出_" in ev["data"].get("delta", ""):
                        break  # close stream abruptly like F5 reload

            await asyncio.wait_for(started_first.wait(), timeout=2.0)

            # 2. Simulate reloaded page querying GET /sessions/{id} while background turn is still running
            detail_mid = (await client.get(f"/api/v2/chat/sessions/{session_id}")).json()
            assert detail_mid["active_turn_id"] == turn_id
            asst_mid = [m for m in detail_mid["messages"] if m["role"] == "assistant"]
            assert len(asst_mid) == 1 and asst_mid[0]["status"] == "running"

            # 3. Release gate & reconnect to GET /sessions/{id}/stream
            gate.set()
            replayed_text = ""
            saw_done = False
            async with client.stream(
                "GET",
                f"/api/v2/chat/sessions/{session_id}/stream?turn_id={turn_id}",
            ) as r_res:
                assert r_res.status_code == 200
                async for line in r_res.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    ev = json.loads(line[5:].strip())
                    if ev["type"] == "message.delta":
                        replayed_text += ev["data"].get("delta", "")
                    elif ev["type"] == "run.done":
                        saw_done = True

            assert saw_done
            assert "第一段输出_" in replayed_text and "续传完成内容" in replayed_text

            # 4. After completion, active_turn_id clears and full message is persisted in DB
            detail_end = (await client.get(f"/api/v2/chat/sessions/{session_id}")).json()
            assert detail_end["active_turn_id"] is None
            asst_end = [m for m in detail_end["messages"] if m["role"] == "assistant"]
            assert len(asst_end) == 1 and asst_end[0]["status"] == "completed"
            assert "续传完成内容" in asst_end[0]["content"]


async def test_detached_turn_can_still_be_cancelled(tmp_path: Path) -> None:
    gate = asyncio.Event()
    started_first = asyncio.Event()
    cfg = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_secret_key="test-chat-cancel-secret-key-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'cancel.db'}",
    )
    app = create_app(settings=cfg, llm_client=_SlowResumeLLM(gate, started_first), start_schedulers=False)
    async with _run_uvicorn(app) as base_url:
        async with httpx.AsyncClient(base_url=base_url, timeout=10.0) as client:
            session_id, turn_id = "", ""
            async with client.stream(
                "POST",
                "/api/v2/chat/stream",
                json={"message": "查询日志", "explicit_domain": "es_ops"},
            ) as resp:
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    ev = json.loads(line[5:].strip())
                    if ev["type"] == "run.start":
                        session_id = ev["data"]["session_id"]
                        turn_id = ev["data"]["turn_id"]
                        break

            await asyncio.wait_for(started_first.wait(), timeout=2.0)
            r_cancel = await client.post(f"/api/v2/chat/cancel/{turn_id}")
            assert r_cancel.status_code == 200 and r_cancel.json()["ok"] is True
            gate.set()

            async with client.stream(
                "GET",
                f"/api/v2/chat/sessions/{session_id}/stream?turn_id={turn_id}",
            ) as r_res:
                events = [line async for line in r_res.aiter_lines() if line.startswith("data:")]
            last_ev = json.loads(events[-1][5:].strip())
            assert last_ev["type"] == "run.done"
            assert last_ev["data"]["status"] == "cancelled"
            detail = (await client.get(f"/api/v2/chat/sessions/{session_id}")).json()
            assert detail["active_turn_id"] is None
            assert detail["messages"][-1]["status"] == "cancelled"


async def test_remote_worker_follows_900s_turn_then_replays_for_600s(monkeypatch) -> None:
    now = 0
    monkeypatch.setattr(turn_manager, "time", SimpleNamespace(monotonic=lambda: now))
    values, expires = {}, {}

    class TimedRedis:
        async def setex(self, key, ttl, value):
            values[key], expires[key] = value, now + ttl

        async def get(self, key):
            return values.get(key) if now < expires.get(key, 0) else None

        async def exists(self, key):
            return await self.get(key) is not None

        async def rpush(self, key, value):
            values.setdefault(key, []).append(value)

        async def expire(self, key, ttl):
            expires[key] = now + ttl

        async def lrange(self, key, cursor, end):
            return (await self.get(key) or [])[cursor:]

        async def delete(self, key):
            values.pop(key, None)

        async def eval(self, script, count, key, expected):
            if await self.get(key) == expected:
                await self.delete(key)

    bus = RedisBus()
    bus._client = TimedRedis()
    owner, remote = turn_manager.ChatTurnManager(bus), turn_manager.ChatTurnManager(bus)
    gate = asyncio.Event()

    async def run(emit):
        await emit("run.start")
        await gate.wait()
        await emit("run.done")

    await owner.start_turn(session_id="s", turn_id="t", runner=run, turn_timeout_seconds=900)
    await asyncio.sleep(0)
    stream = remote.subscribe("t", keepalive_seconds=0)
    assert await anext(stream) == "run.start"
    assert await anext(stream) == ": keepalive\n\n"
    for now in (599, 600, 601, 900):
        assert await remote.get_active_turn_id("s") == "t"
        assert await remote.get_turn_session_id("t") == "s"
        assert await remote.has_turn_stream("t")
    gate.set()
    await owner._turns["t"].task
    assert [item async for item in stream] == ["run.done"]
    assert await remote.get_active_turn_id("s") is None
    now = 1499
    assert await remote.get_turn_session_id("t") == "s"
    assert [item async for item in remote.subscribe("t")] == ["run.start", "run.done"]
    now = 1500
    assert not await remote.has_turn_stream("t")
    assert await remote.get_turn_session_id("t") is None
