"""Transient editing presence. Only committed database revisions advance the shared draft."""
from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, FiniteFloat
from redis.exceptions import RedisError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.auth.service import Principal, get_current_user, get_db, require_perm
from app.db.models import ArchSystem
from app.infra.redis_bus import RedisBus

from .service import can_edit_system

router = APIRouter()
_ARCH_USER = Depends(require_perm("arch:read", "arch:edit", "arch:manage"))
_DB = Depends(get_db)
_TTL = 15  # three missed heartbeats
_REVISION_INTERVAL = 0.8


class Cursor(BaseModel):
    x: FiniteFloat
    y: FiniteFloat


class Drag(Cursor):
    id: str = Field(min_length=1, max_length=256)


class PresenceUpdate(BaseModel):
    client_id: str = Field(min_length=1, max_length=96)
    cursor: Cursor | None = None
    drag: Drag | None = None
    editing: str | None = Field(default=None, max_length=256)
    leave: bool = False


class ArchitecturePresence:
    def __init__(self, bus: RedisBus) -> None:
        self.bus = bus
        self.local: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}

    def _prune(self, now: float) -> None:
        for key in [key for key, (expiry, _) in self.local.items() if expiry <= now]:
            del self.local[key]

    async def update(self, system_id: str, actor: Principal, body: PresenceUpdate) -> None:
        member = f"{actor.user_id}:{body.client_id}"
        peer = body.model_dump(exclude={"leave"})
        peer.update(username=actor.username, display_name=actor.display_name)
        now = time.time()
        client = self.bus._client
        if client is None:
            self._prune(now)
            if body.leave:
                self.local.pop((system_id, member), None)
            else:
                self.local[system_id, member] = (now + _TTL, peer)
            return

        # Independent TTLs keep a disconnected tab from staying online while others edit.
        room = f"arch:presence:{system_id}"
        key = f"{room}:{member}"
        pipe = client.pipeline()
        if body.leave:
            pipe.zrem(room, member)
            pipe.delete(key)
        else:
            pipe.zremrangebyscore(room, "-inf", now)
            pipe.zadd(room, {member: now + _TTL})
            pipe.expire(room, _TTL)
            pipe.set(key, json.dumps(peer, ensure_ascii=False), ex=_TTL)
        await pipe.execute()

    async def peers(self, system_id: str, actor: Principal, client_id: str) -> list[dict[str, Any]]:
        own = f"{actor.user_id}:{client_id}"
        client = self.bus._client
        if client is None:
            self._prune(time.time())
            return [peer for (sid, member), (_, peer) in self.local.items() if sid == system_id and member != own]

        room = f"arch:presence:{system_id}"
        members = await client.zrange(room, 0, -1)
        keys = [f"{room}:{member}" for member in sorted(members) if member != own]
        if not keys:
            return []
        return [json.loads(value) for value in await client.mget(keys) if value]


async def _revision(db: AsyncSession, system_id: str, actor: Principal) -> int:
    system = await db.get(ArchSystem, system_id, options=[
        load_only(ArchSystem.owner_username, ArchSystem.collaborators, ArchSystem.draft_revision),
    ])
    if system is None:
        raise HTTPException(status_code=404, detail="业务系统不存在")
    if not can_edit_system(system, actor):
        raise HTTPException(status_code=403, detail="无权协同编辑此业务系统")
    return system.draft_revision


@router.post("/systems/{system_id}/collaboration", status_code=204)
async def update_presence(
    request: Request,
    system_id: str,
    body: PresenceUpdate,
    principal: Principal = _ARCH_USER,
    db: AsyncSession = _DB,
) -> Response:
    await _revision(db, system_id, principal)
    await db.close()
    try:
        await request.app.state.arch_presence.update(system_id, principal, body)
    except RedisError as exc:
        raise HTTPException(status_code=503, detail="协同连接暂不可用") from exc
    return Response(status_code=204)


@router.get("/systems/{system_id}/collaboration")
async def watch_draft(
    request: Request,
    system_id: str,
    client_id: str = Query(min_length=1, max_length=96),
    principal: Principal = _ARCH_USER,
    db: AsyncSession = _DB,
) -> StreamingResponse:
    initial = await _revision(db, system_id, principal)
    await db.close()  # Never keep a transaction checked out for the lifetime of an SSE connection.

    async def events() -> AsyncIterator[str]:
        revision = initial
        previous = None
        next_check = time.monotonic() + _REVISION_INTERVAL
        heartbeat = 0.0
        while not await request.is_disconnected():
            now = time.monotonic()
            if now >= next_check:
                # Revalidate the session and membership, including during long-idle streams.
                async with request.app.state.db.session_factory() as session:
                    try:
                        actor = await get_current_user(request, session)
                        revision = await _revision(session, system_id, actor)
                    except HTTPException:
                        return
                next_check = now + _REVISION_INTERVAL
            try:
                peers = await request.app.state.arch_presence.peers(system_id, principal, client_id)
            except RedisError:
                return  # A reconnect always starts with the latest complete snapshot.
            snapshot = {"revision": revision, "peers": peers}
            if snapshot != previous or now >= heartbeat:
                yield f"data: {json.dumps(snapshot, ensure_ascii=False)}\n\n"
                previous = snapshot
                heartbeat = now + 5
            await asyncio.sleep(0.1)

    return StreamingResponse(
        events(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )
