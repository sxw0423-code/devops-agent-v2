"""Exercise live draft updates with independent browser sessions over real local SSE."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import httpx

from app.auth.service import Principal
from app.config import Settings
from app.db.models import ArchSystem, User
from app.domains.architecture import collaboration
from app.infra.crypto import hash_password
from app.infra.redis_bus import RedisBus
from app.main import create_app
from tests.test_architecture_domain import _login
from tests.test_chat_resume import _run_uvicorn


async def _frames(response: httpx.Response):
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/event-stream")
    assert response.headers["x-accel-buffering"] == "no"
    async for line in response.aiter_lines():
        if line.startswith("data: "):
            yield json.loads(line[6:])


async def test_draft_stream_presence_reconnect_and_revocation(tmp_path):
    settings = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_ADMIN_PASSWORD="Password123!",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'live.db'}", REDIS_URL="",
    )
    app = create_app(settings=settings, start_schedulers=False)
    base = "/api/v2/architecture/systems/s"
    path = f"{base}/collaboration"
    async with (
        _run_uvicorn(app) as url,
        httpx.AsyncClient(base_url=url, timeout=4, trust_env=False) as owner,
        httpx.AsyncClient(base_url=url, timeout=4, trust_env=False) as editor,
    ):
        async with app.state.db.session_factory() as db:
            db.add_all([
                User(username="editor", display_name="小林", auth_source="local",
                     password_hash=hash_password("Password123!"), permissions=["arch:edit"], role="operator"),
                ArchSystem(id="s", code="s", name="S", owner_username="admin", collaborators=["editor"]),
                ArchSystem(id="t", code="t", name="T", owner_username="admin"),
            ])
            await db.commit()

        assert (await editor.get(path, params={"client_id": "b"})).status_code == 401
        owner_headers = await _login(owner, "admin", "Password123!")
        editor_headers = await _login(editor, "editor", "Password123!")
        state = {"client_id": "b", "cursor": {"x": -10, "y": 20}, "drag": {"id": "n", "x": 17, "y": 2}, "editing": "n"}
        assert (await editor.post(path, json=state)).status_code == 403
        other = "/api/v2/architecture/systems/t/collaboration"
        assert (await editor.get(other, params={"client_id": "b"})).status_code == 403
        assert (await editor.post(other, json=state, headers=editor_headers)).status_code == 403
        assert (await owner.post(other, json={"client_id": "c"}, headers=owner_headers)).status_code == 204

        async with owner.stream("GET", path, params={"client_id": "a"}) as stream:
            frames = _frames(stream)
            assert await anext(frames) == {"revision": 1, "peers": []}
            assert (await editor.post(path, json={**state, "username": "admin"}, headers=editor_headers)).status_code == 204
            frame = await anext(frames)
            assert frame == {"revision": 1, "peers": [{**state, "username": "editor", "display_name": "小林"}]}
            assert (await editor.post(path, json={"client_id": "b", "leave": True}, headers=editor_headers)).status_code == 204
            assert await anext(frames) == {"revision": 1, "peers": []}
            draft = {"expected_draft_revision": 1, "graph": {"nodes": [], "edges": []}}
            assert (await editor.put(f"{base}/draft", json=draft, headers=editor_headers)).status_code == 200
            assert await anext(frames) == {"revision": 2, "peers": []}

        # A change while disconnected is included in the very first replayed snapshot.
        draft["expected_draft_revision"] = 2
        assert (await owner.put(f"{base}/draft", json=draft, headers=owner_headers)).status_code == 200
        async with editor.stream("GET", path, params={"client_id": "b"}) as stream:
            frames = _frames(stream)
            assert await anext(frames) == {"revision": 3, "peers": []}
            assert (await owner.put(base, json={"collaborators": []}, headers=owner_headers)).status_code == 200
            assert await asyncio.wait_for(anext(frames, None), timeout=3) is None
        assert (await editor.get(path, params={"client_id": "b"})).status_code == 403


async def test_presence_expires_per_tab_and_cannot_remove_another_editor(monkeypatch):
    now = 10
    monkeypatch.setattr(collaboration, "time", SimpleNamespace(time=lambda: now))
    book = collaboration.ArchitecturePresence(RedisBus())
    actor = Principal(user_id="a", username="a", display_name="A", role="admin")
    other = Principal(user_id="b", username="b", display_name="B", role="admin")
    await book.update("s", actor, collaboration.PresenceUpdate(client_id="first"))
    await book.update("s", other, collaboration.PresenceUpdate(client_id="first", leave=True))
    now += 5
    await book.update("s", actor, collaboration.PresenceUpdate(client_id="second"))
    assert [p["client_id"] for p in await book.peers("s", actor, "second")] == ["first"]
    now += 10
    assert [p["client_id"] for p in await book.peers("s", other, "outside")] == ["second"]
    now += 5
    assert await book.peers("s", other, "outside") == []
