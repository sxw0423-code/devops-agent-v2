"""Batch actions on the global production pool, using an isolated SQLite database."""
import httpx
import pytest
from sqlalchemy import select

from app.config import Settings
from app.db.models import (
    ArchExternalSystem,
    ArchHost,
    ArchMiddleware,
    ArchStorage,
    ArchSystem,
    AuditLog,
    User,
)
from app.infra.crypto import hash_password
from app.main import create_app
from tests.test_architecture_domain import _login

POOL = "/api/v2/architecture/pool"


@pytest.fixture
async def pool(tmp_path):
    settings = Settings(
        _env_file=None, APP_ENV="development", APP_DATA_DIR=tmp_path, APP_ADMIN_PASSWORD="Password123!",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'pool.db'}", REDIS_URL="",
    )
    app = create_app(settings=settings, start_schedulers=False)
    transport = httpx.ASGITransport(app=app)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://test") as admin,
        httpx.AsyncClient(transport=transport, base_url="http://test") as editor,
    ):
        async with app.state.db.session_factory() as db:
            db.add_all([
                User(username="alice", permissions=["arch:read", "arch:edit"], password_hash=hash_password("Password123!")),
                ArchSystem(id="a", code="a", name="订单系统", owner_username="alice"),
                ArchSystem(id="b", code="b", name="支付系统", owner_username="bob", draft_graph={
                    "nodes": [{"id": "svc", "type": "service", "data": {"bound_host_ids": ["busy"]}}],
                    "edges": [],
                }),
                ArchSystem(id="c", code="c", name="账单系统", owner_username="carol"),
            ])
            await db.flush()
            db.add_all([
                ArchHost(id="busy", ciid="1", host_name="busy", owner_system_id="a", shared_system_ids=["b"]),
                ArchHost(id="free", ciid="2", host_name="free", owner_system_id="a"),
                ArchHost(id="public", ciid="3", host_name="public", owner_system_id="a", allocation_mode="shared"),
                ArchHost(id="other", ciid="4", host_name="private-vm", owner_system_id="b", shared_system_ids=["a"]),
                ArchHost(id="pod", ciid="5", host_name="pod", owner_system_id="a", resource_type="container"),
                ArchMiddleware(id="db", mw_type="mysql", name="db", owner_system_id="a"),
                ArchStorage(id="fs", nfs_direct_name="/data", owner_system_id="a"),
                ArchExternalSystem(id="peer", peer_system_name="外部系统", owner_system_id="a"),
            ])
            await db.commit()
        admin.headers.update(await _login(admin, "admin", "Password123!"))
        editor.headers.update(await _login(editor, "alice", "Password123!"))
        yield admin, editor, app.state.db.session_factory


async def test_batch_share_appends_targets_and_checks_each_owner(pool):
    _, editor, session = pool
    response = await editor.post(f"{POOL}/batch-share", json={
        "kind": "hosts", "asset_ids": ["busy", "free", "public", "other", "missing", "pod", "free"],
        "shared_system_ids": ["a", "c", "c"],
    })
    assert response.status_code == 200, response.text
    result = response.json()
    assert sorted(result["succeeded"]) == ["busy", "free", "public"]
    reasons = {item["id"]: item["reason"] for item in result["failed"]}
    assert set(reasons) == {"other", "missing", "pod"}
    assert all(reasons.values()) and "private-vm" not in response.text
    async with session() as db:
        assert sorted((await db.get(ArchHost, "busy")).shared_system_ids) == ["b", "c"]
        assert (await db.get(ArchHost, "free")).shared_system_ids == ["c"]
        assert (await db.get(ArchHost, "public")).allocation_mode == "shared"
        assert (await db.get(ArchHost, "other")).shared_system_ids == ["a"]
        assert (await db.get(ArchHost, "pod")).shared_system_ids == []
        logs = (await db.scalars(select(AuditLog).where(AuditLog.action == "arch.pool.share"))).all()
        assert all(log.actor == "alice" for log in logs)
        assert sorted(log.resource_id for log in logs) == sorted(result["succeeded"])
        assert next(log.detail["shared_system_ids"] for log in logs if log.resource_id == "busy") == ["b", "c"]


async def test_batch_delete_requires_admin_and_skips_referenced_or_wrong_kind(pool):
    admin, editor, session = pool
    payload = {"kind": "hosts", "asset_ids": ["free", "busy", "pod", "missing", "public", "free"]}
    assert (await editor.post(f"{POOL}/batch-delete", json=payload)).status_code == 403
    response = await admin.post(f"{POOL}/batch-delete", json=payload)
    assert response.status_code == 200, response.text
    result = response.json()
    assert sorted(result["succeeded"]) == ["free", "public"]
    reasons = {item["id"]: item["reason"] for item in result["failed"]}
    assert set(reasons) == {"busy", "pod", "missing"}
    assert "支付系统" in reasons["busy"]
    async with session() as db:
        assert set(await db.scalars(select(ArchHost.id))) == {"busy", "pod", "other"}
        logs = (await db.scalars(select(AuditLog).where(AuditLog.action == "arch.pool.delete"))).all()
        assert sorted(log.resource_id for log in logs) == ["free", "public"]
        assert all(log.actor == "admin" and log.detail["owner_system_id"] == "a" for log in logs)


async def test_batch_actions_support_containers_middleware_storage_and_external_systems(pool):
    admin, editor, _ = pool
    for kind, asset_id in [("containers", "pod"), ("middlewares", "db"), ("storages", "fs"), ("externals", "peer")]:
        payload = {"kind": kind, "asset_ids": [asset_id]}
        share = await editor.post(f"{POOL}/batch-share", json={**payload, "share_all": True})
        assert share.status_code == 200, share.text
        assert share.json()["succeeded"] == [asset_id]
        item = (await admin.get(POOL)).json()[kind][0]
        assert item["allocation_mode"] == "shared" and item["shared_system_ids"] == []
        deleted = await admin.post(f"{POOL}/batch-delete", json=payload)
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["succeeded"] == [asset_id]
        assert (await admin.get(POOL)).json()[kind] == []


async def test_shared_external_can_be_used_but_not_reshared_or_deleted_while_in_use(pool):
    admin, editor, session = pool
    # Alice owns system a, but deleting it would cascade to the peer resource.
    assert (await editor.delete("/api/v2/architecture/systems/a")).status_code == 403
    async with session() as db:
        db.add(ArchExternalSystem(id="gateway", peer_system_name="外部网关", owner_system_id="b"))
        await db.commit()
    draft = "/api/v2/architecture/systems/a/draft"
    external = f"{POOL}/externals/gateway"
    batch = {"kind": "externals", "asset_ids": ["gateway"]}
    graph = {"nodes": [{
        "id": "n1", "type": "external", "position": {"x": 0, "y": 0}, "data": {"external_id": "gateway"},
    }], "edges": []}
    payload = {"expected_draft_revision": 1, "graph": graph}
    assert (await editor.put(draft, json=payload)).status_code == 409
    assert [e["id"] for e in (await editor.get(POOL)).json()["externals"]] == ["peer"]

    share = await admin.post(f"{external}/action", json={"action": "set_share", "shared_system_ids": ["a"]})
    assert share.status_code == 200, share.text
    assert share.json()["shared_system_ids"] == ["a"]
    for path in [POOL, f"{POOL}?visible_system_id=a"]:
        items = {e["id"]: e for e in (await editor.get(path)).json()["externals"]}
        assert items["peer"]["can_share"] is True
        assert items["gateway"]["can_share"] is False and items["gateway"]["can_edit"] is False
    save = await editor.put(draft, json=payload)
    assert save.status_code == 200, save.text
    assert save.json()["draft_graph"]["nodes"][0]["data"]["resolved"]["external"]["peer_system_name"] == "外部网关"

    assert (await editor.post(f"{external}/action", json={"action": "set_share", "share_all": True})).status_code == 403
    denied = (await editor.post(f"{POOL}/batch-share", json={**batch, "share_all": True})).json()
    assert denied["succeeded"] == [] and denied["failed"][0]["id"] == "gateway"
    added = await admin.post(f"{POOL}/batch-share", json={
        "kind": "externals", "asset_ids": ["gateway", "peer"], "shared_system_ids": ["c"],
    })
    assert sorted(added.json()["succeeded"]) == ["gateway", "peer"]
    unshare = {"action": "set_share", "shared_system_ids": ["c"]}
    assert (await admin.post(f"{external}/action", json=unshare)).status_code == 409
    assert (await admin.delete(external)).status_code == 409
    blocked = (await admin.post(f"{POOL}/batch-delete", json=batch)).json()
    assert blocked["succeeded"] == [] and blocked["failed"][0]["id"] == "gateway"
    assert (await admin.delete("/api/v2/architecture/systems/b")).status_code == 409
    async with session() as db:
        assert (await db.get(ArchExternalSystem, "gateway")).shared_system_ids == ["a", "c"]
        assert (await db.get(ArchExternalSystem, "peer")).shared_system_ids == ["c"]
        assert await db.get(ArchSystem, "b") is not None

    empty = {"expected_draft_revision": 2, "graph": {"nodes": [], "edges": []}}
    assert (await editor.put(draft, json=empty)).status_code == 200
    assert (await admin.post(f"{external}/action", json=unshare)).status_code == 200
    assert [e["id"] for e in (await editor.get(POOL)).json()["externals"]] == ["peer"]
    assert (await admin.delete("/api/v2/architecture/systems/b")).status_code == 200


async def test_invalid_batch_preserves_assets_and_share_scope(pool):
    admin, editor, session = pool
    for targets in [[], ["c", "unknown"]]:
        response = await editor.post(f"{POOL}/batch-share", json={
            "kind": "hosts", "asset_ids": ["free", "busy"], "shared_system_ids": targets,
        })
        assert response.status_code == 422
    for ids in [[], ["free", " "], ["free", *map(str, range(200))]]:
        response = await admin.post(f"{POOL}/batch-delete", json={"kind": "hosts", "asset_ids": ids})
        assert response.status_code == 422
    async with session() as db:
        assert (await db.get(ArchHost, "free")).shared_system_ids == []
        assert (await db.get(ArchHost, "busy")).shared_system_ids == ["b"]
        assert not await db.scalar(select(AuditLog.id).where(AuditLog.action.like("arch.pool.%")))
