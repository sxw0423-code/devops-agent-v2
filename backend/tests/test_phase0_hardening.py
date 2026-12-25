"""Phase 0 regressions for expired sessions, worker coordination and recovery."""
from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from redis.exceptions import RedisError
from sqlalchemy import select

from app.approvals.api import recover_stale_approvals
from app.auth.service import SESSION_COOKIE, hash_token
from app.config import Settings
from app.coordinator.turn_manager import ChatTurnManager
from app.db.models import ApiKey, Approval, AuditLog, AuthSession, EsOpsTriageRun, User
from app.domains.es_ops.api import recover_stale_v1_runs
from app.infra.redis_bus import DELETE_IF_MATCH_LUA, RENEW_IF_MATCH_LUA, RedisBus
from app.main import create_app


@pytest.fixture
def app(tmp_path):
    settings = Settings(
        _env_file=None, APP_ENV="development", APP_DATA_DIR=tmp_path, APP_AUTH_DISABLED=False,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'phase0.db'}", REDIS_URL="",
    )
    return create_app(settings=settings, start_schedulers=False)


async def test_expired_cookie_is_deleted_and_returns_401(app):
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            user_id = await db.scalar(select(User.id))
            db.add(AuthSession(
                token_hash=hash_token("expired"), user_id=user_id, csrf_token="test",
                expires_at=datetime.now(UTC) - timedelta(minutes=1),
            ))
            await db.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            client.cookies.set(SESSION_COOKIE, "expired")
            assert (await client.get("/api/v2/auth/me")).status_code == 401
        async with app.state.db.session_factory() as db:
            assert await db.get(AuthSession, hash_token("expired")) is None


async def test_redis_unavailable_never_grants_local_lock(monkeypatch):
    bus = RedisBus("redis://example.invalid")
    client = AsyncMock()
    client.ping.side_effect = RedisError()
    client.set.side_effect = OSError()
    factory = Mock(return_value=client)
    monkeypatch.setattr("app.infra.redis_bus.aioredis.from_url", factory)
    await bus.start()
    assert bus._client is client
    assert not (await bus.health())["ok"]
    assert not await bus.try_acquire_lock("weekly", "one")
    assert not bus._dist_locks_local
    client.ping.side_effect = None
    assert (await bus.health())["ok"]
    await bus.close()
    factory.side_effect = ValueError()
    await bus.start()
    assert bus.mode == "redis" and not (await bus.health())["ok"]
    async with bus.hold_lock("weekly") as acquired:
        assert not acquired


async def test_lock_renews_and_releases_only_its_token_even_on_error():
    bus = RedisBus("redis://example.invalid")
    client = bus._client = AsyncMock()
    renewed = asyncio.Event()

    async def evaluate(script, *args):
        if script == RENEW_IF_MATCH_LUA:
            renewed.set()
        return 1

    client.eval.side_effect = evaluate
    with pytest.raises(RuntimeError, match="interrupted"):
        async with bus.hold_lock("weekly", ttl_seconds=60, renew_interval=0.01) as acquired:
            assert acquired
            await asyncio.wait_for(renewed.wait(), timeout=1)
            raise RuntimeError("interrupted")
    token = client.set.await_args.args[1]
    client.set.assert_awaited_once_with("lock:weekly", token, nx=True, ex=60)
    client.eval.assert_any_await(RENEW_IF_MATCH_LUA, 1, "lock:weekly", token, 60)
    client.eval.assert_awaited_with(DELETE_IF_MATCH_LUA, 1, "lock:weekly", token)


async def test_single_worker_lock():
    bus = RedisBus("")
    assert await bus.try_acquire_lock("k", "one")
    assert await bus.renew_lock("k", "one")
    assert not await bus.renew_lock("k", "two")
    await bus.release_lock("k", "two")
    assert not await bus.try_acquire_lock("k", "two")
    await bus.release_lock("k", "one")
    async with bus.hold_lock("k") as acquired:
        assert acquired
    assert not bus._dist_locks_local


async def test_remote_stream_resumes_from_cursor_and_ends_cleanly_on_outage(monkeypatch, caplog):
    bus = RedisBus("redis://example.invalid")
    client = bus._client = AsyncMock()
    manager = ChatTurnManager(bus)
    monkeypatch.setattr("app.coordinator.turn_manager.asyncio.sleep", AsyncMock())
    client.lrange.side_effect = [["start"], [], TimeoutError(), ["finish"], []]
    client.exists.side_effect = [RedisError("private-redis-data"), False, False]
    frames = [item async for item in manager.subscribe("t")]
    assert frames == ["start", ": keepalive\n\n", ": keepalive\n\n", "finish"]
    assert [call.args[1] for call in client.lrange.await_args_list] == [0, 1, 1, 1, 2]
    assert "private-redis-data" not in caplog.text

    client.lrange.side_effect = OSError()
    frames = [item async for item in manager.subscribe("t")]
    assert frames[:-1] == [": keepalive\n\n"] * 9
    event = json.loads(frames[-1].split("data: ")[1])
    assert event["type"] == "run.done" and event["turn_id"] == "t"
    assert event["data"]["status"] == "error" and "刷新页面" in event["data"]["error"]


def _approval(status, age):
    return Approval(
        id=status, domain="nginx", title="test", action="update", requester="admin",
        status=status, updated_at=datetime.now(UTC) - timedelta(minutes=age),
        result={"operation_id": "original"}, version=4,
    )


async def test_approval_reads_recover_once_with_audit_and_preserve_live_claims(app):
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            db.add(AuthSession(
                token_hash=hash_token("active"), user_id=await db.scalar(select(User.id)),
                csrf_token="test", expires_at=datetime.now(UTC) + timedelta(minutes=20),
            ))
            db.add_all([_approval("applying", 11), _approval("rolling_back", 11), _approval("pending", 60)])
            fresh = _approval("applying", 9)
            fresh.id = "fresh"
            db.add(fresh)
            await db.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            client.cookies.set(SESSION_COOKIE, "active")
            url = "/api/v2/approvals"
            detail = (await client.get(f"{url}/applying")).json()
            assert detail["status"] == "failed" and detail["version"] == 5
            assert detail["result"]["operation_id"] == "original"
            assert detail["result"]["recovered_from_status"] == "applying"
            assert "核实目标端" in detail["result"]["error"]
            rows = {item["id"]: item for item in (await client.get(url)).json()}
            assert rows["rolling_back"]["status"] == "failed"
            assert rows["rolling_back"]["result"]["recovered_from_status"] == "rolling_back"
            assert rows["fresh"]["status"] == "applying" and rows["pending"]["status"] == "pending"
        async with app.state.db.session_factory() as db:
            assert await recover_stale_approvals(db) == 0
            audits = await db.scalars(select(AuditLog.resource_id).where(AuditLog.action == "recover_stale_approval"))
            assert sorted(audits) == ["applying", "rolling_back"]


@pytest.mark.parametrize(("channel", "route"), [("api_v1", "triage"), ("api_v1_chat", "es-ops/chat")])
async def test_v1_poll_preserves_flat_response_and_key_isolation(app, channel, route):
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            for key in ("owner", "other"):
                db.add(ApiKey(id=key, name=key, key_prefix=key, key_hash=hash_token(key), scopes=["es_ops:run"]))
            for key, age in (("stale", 11), ("fresh", 9)):
                payload = {"report": ""} if channel == "api_v1" else {"answer": "", "conversation_id": "conv"}
                db.add(EsOpsTriageRun(
                    id=key, channel=channel, updated_at=datetime.now(UTC) - timedelta(minutes=age),
                    result_payload={**payload, "status": "running", "_api_key_id": "owner"},
                ))
            await db.commit()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            url = f"/api/v1/{route}"
            assert (await client.get(f"{url}/stale", headers={"X-API-Key": "other"})).status_code == 404
            client.headers["X-API-Key"] = "owner"
            assert (await client.get(f"{url}/fresh")).json()["status"] == "running"
            data = (await client.get(f"{url}/stale")).json()
            assert data["status"] == "failed" and "超时" in data["error"]
            assert "_api_key_id" not in data
            if channel == "api_v1":
                assert data["triage_run_id"] == "stale" and data["report"] == ""
            else:
                assert data["task_id"] == "stale" and data["conversation_id"] == "conv"
            assert (await client.get(f"{url}/stale", headers={"X-API-Key": "other"})).status_code == 404
        async with app.state.db.session_factory() as db:
            assert await recover_stale_v1_runs(db) == 0
            assert (await db.get(EsOpsTriageRun, "stale")).result_payload["_api_key_id"] == "owner"


async def test_startup_recovery_skips_fresh_and_internal_runs(app):
    await app.state.db.init_schema()
    async with app.state.db.session_factory() as db:
        stale = datetime.now(UTC) - timedelta(minutes=11)
        db.add_all([_approval("applying", 11), _approval("rolling_back", 9)])
        for channel in ("api_v1", "api_v1_chat", "studio"):
            db.add(EsOpsTriageRun(id=channel, channel=channel, updated_at=stale))
        await db.commit()
    async with app.router.lifespan_context(app), app.state.db.session_factory() as db:
        assert (await db.get(Approval, "applying")).status == "failed"
        assert (await db.get(Approval, "rolling_back")).status == "rolling_back"
        for channel in ("api_v1", "api_v1_chat"):
            assert (await db.get(EsOpsTriageRun, channel)).status == "failed"
        assert (await db.get(EsOpsTriageRun, "studio")).status == "running"


async def test_workers_racing_to_recover_only_claim_each_row_once(app):
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            db.add(_approval("rolling_back", 11))
            db.add(EsOpsTriageRun(id="run", channel="api_v1", updated_at=datetime.now(UTC) - timedelta(minutes=11)))
            await db.commit()

        async with app.state.db.session_factory() as first, app.state.db.session_factory() as second:
            for recover in (recover_stale_approvals, recover_stale_v1_runs):
                counts = await asyncio.gather(recover(first), recover(second))
                assert sorted(counts) == [0, 1]
        async with app.state.db.session_factory() as db:
            assert (await db.get(Approval, "rolling_back")).version == 5
            actions = await db.scalars(select(AuditLog.action).where(AuditLog.resource_id == "rolling_back"))
            assert actions.all() == ["recover_stale_approval"]
