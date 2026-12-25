"""Detached chat turn execution manager & resumable SSE stream buffer."""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from typing import AsyncIterator, Awaitable, Callable

from redis.exceptions import RedisError

from app.agent_sdk.events import SSEEvent
from app.infra.redis_bus import DELETE_IF_MATCH_LUA, RedisBus

logger = logging.getLogger("devops_agent_v2.chat_turns")
_REPLAY_TTL_SECONDS = 600


@dataclass
class _TurnRecord:
    turn_id: str
    session_id: str
    events: list[str] = field(default_factory=list)
    done: bool = False
    finished_at: float = 0.0
    task: asyncio.Task[None] | None = None
    waiters: set[asyncio.Event] = field(default_factory=set)


class ChatTurnManager:
    """Runs chat turns detached from client SSE sockets so F5 reloads can reconnect."""

    def __init__(self, redis_bus: RedisBus) -> None:
        self._redis_bus = redis_bus
        self._turns: dict[str, _TurnRecord] = {}
        self._active_by_session: dict[str, str] = {}

    def _prune_expired(self) -> None:
        cutoff = time.monotonic() - _REPLAY_TTL_SECONDS
        expired = [tid for tid, rec in self._turns.items() if rec.done and rec.finished_at < cutoff]
        for tid in expired:
            self._turns.pop(tid, None)

    def _wake_all(self, rec: _TurnRecord) -> None:
        for ev in list(rec.waiters):
            ev.set()

    async def start_turn(
        self,
        *,
        session_id: str,
        turn_id: str,
        runner: Callable[[Callable[[str], Awaitable[None]]], Awaitable[None]],
        turn_timeout_seconds: int,
    ) -> None:
        self._prune_expired()
        rec = _TurnRecord(turn_id=turn_id, session_id=session_id)
        self._turns[turn_id] = rec
        self._active_by_session[session_id] = turn_id

        # The replay window starts after completion, even for a long, quiet tool call.
        active_ttl = turn_timeout_seconds + _REPLAY_TTL_SECONDS
        active_key = f"chat:active_turn:{session_id}"
        session_key = f"chat:turn_session:{turn_id}"
        events_key = f"chat:turn_events:{turn_id}"
        client = self._redis_bus._client
        if client is not None:
            try:
                await client.setex(session_key, active_ttl, session_id)
                await client.setex(f"chat:turn_open:{turn_id}", active_ttl, "1")
                await client.setex(active_key, active_ttl, turn_id)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis start_turn failed for %s: %s", turn_id, exc)

        async def emit(wire: str) -> None:
            rec.events.append(wire)
            self._wake_all(rec)
            c = self._redis_bus._client
            if c is not None:
                try:
                    await c.rpush(events_key, wire)
                    await c.expire(events_key, active_ttl)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("Redis rpush event failed for %s: %s", turn_id, exc)
        async def _run() -> None:
            try:
                await runner(emit)
            finally:
                rec.done = True
                rec.finished_at = time.monotonic()
                if self._active_by_session.get(session_id) == turn_id:
                    self._active_by_session.pop(session_id, None)
                c = self._redis_bus._client
                if c is not None:
                    try:
                        await c.expire(events_key, _REPLAY_TTL_SECONDS)
                        await c.expire(session_key, _REPLAY_TTL_SECONDS)
                        await c.delete(f"chat:turn_open:{turn_id}")
                        await c.eval(DELETE_IF_MATCH_LUA, 1, active_key, turn_id)
                    except Exception as exc:  # noqa: BLE001
                        logger.warning("Redis finish_turn failed for %s: %s", turn_id, exc)
                self._wake_all(rec)

        rec.task = asyncio.create_task(_run())

    async def get_active_turn_id(self, session_id: str) -> str | None:
        local_tid = self._active_by_session.get(session_id)
        if local_tid:
            rec = self._turns.get(local_tid)
            if rec and not rec.done:
                return local_tid
        c = self._redis_bus._client
        if c is not None:
            try:
                val = await c.get(f"chat:active_turn:{session_id}")
                if val:
                    return str(val)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Redis get_active_turn_id failed for %s: %s", session_id, exc)
        return None

    async def get_turn_session_id(self, turn_id: str) -> str | None:
        rec = self._turns.get(turn_id)
        if rec is not None:
            return rec.session_id
        c = self._redis_bus._client
        if c is not None:
            try:
                val = await c.get(f"chat:turn_session:{turn_id}")
                return str(val) if val else None
            except Exception:  # noqa: BLE001
                return None
        return None

    async def has_turn_stream(self, turn_id: str) -> bool:
        if turn_id in self._turns:
            return True
        c = self._redis_bus._client
        if c is not None:
            try:
                return bool(
                    await c.exists(f"chat:turn_events:{turn_id}")
                    or await c.exists(f"chat:turn_open:{turn_id}")
                )
            except Exception:  # noqa: BLE001
                return False
        return False

    async def subscribe(
        self,
        turn_id: str,
        *,
        keepalive_seconds: float = 10.0,
        is_disconnected: Callable[[], Awaitable[bool]] | None = None,
    ) -> AsyncIterator[str]:
        rec = self._turns.get(turn_id)
        if rec is not None:
            waiter = asyncio.Event()
            rec.waiters.add(waiter)
            cursor = 0
            try:
                while True:
                    while cursor < len(rec.events):
                        yield rec.events[cursor]
                        cursor += 1
                    if rec.done:
                        break
                    waiter.clear()
                    if cursor < len(rec.events) or rec.done:
                        continue
                    try:
                        await asyncio.wait_for(waiter.wait(), timeout=keepalive_seconds)
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
            finally:
                rec.waiters.discard(waiter)
            return

        c = self._redis_bus._client
        if c is None:
            return
        cursor = 0
        last_emit = time.monotonic()
        failures = 0
        ekey, okey = f"chat:turn_events:{turn_id}", f"chat:turn_open:{turn_id}"
        while True:
            if is_disconnected is not None and await is_disconnected():
                break
            try:
                items = await c.lrange(ekey, cursor, -1)
                for item in items:
                    yield str(item)
                    cursor += 1
                    last_emit = time.monotonic()
                if not await c.exists(okey):
                    # The final event may have arrived between LRANGE and the close.
                    for item in await c.lrange(ekey, cursor, -1):
                        yield str(item)
                    break
                failures = 0
            except (RedisError, OSError, TimeoutError) as exc:
                failures += 1
                logger.warning("Redis stream poll failed (%d/10): %s", failures, type(exc).__name__)
                if failures >= 10:
                    yield SSEEvent(
                        type="run.done", turn_id=turn_id,
                        data={"status": "error", "error": "流式通道暂时中断，请刷新页面查看最新结果"},
                    ).to_wire()
                    return
                yield ": keepalive\n\n"
                await asyncio.sleep(0.5)
                continue
            if (time.monotonic() - last_emit) >= keepalive_seconds:
                yield ": keepalive\n\n"
                last_emit = time.monotonic()
            await asyncio.sleep(0.25)

    async def shutdown(self) -> None:
        tasks = [rec.task for rec in self._turns.values() if rec.task and not rec.task.done()]
        for t in tasks:
            t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
