import asyncio

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.auth.service import Principal
from app.db.models import (
    ArchSystem,
    AuditLog,
    ChatMessage,
    ChatSession,
    OpsKnowledgeEntry,
)
from app.db.session import Database
from app.domains.knowledge.service import EntryInput, change_entry, create_entries

OWNER = Principal("a", "alice", "Alice", "operator", permissions=("es_ops:manage",))
ENTRY = EntryInput(
    title="核对后的标题",
    content_md="检查网关并联系 13800138000",
    tags=["网关"],
    category="runbook",
    source="chat_draft",
    source_ref="trn_1234567890123456",
)


@pytest.fixture
async def sessions(tmp_path):
    db = Database(f"sqlite+aiosqlite:///{tmp_path / 'draft.db'}")
    await db.init_schema()
    try:
        async with db.session_factory() as session:
            session.add(ChatSession(id="chat", owner_username=OWNER.username))
            await session.flush()
            session.add(
                ChatMessage(
                    id="msg",
                    session_id="chat",
                    role="assistant",
                    turn_id=ENTRY.source_ref,
                    cards=[
                        {"kind": "rule_table"},
                        {
                            "kind": "knowledge_draft",
                            "payload": {
                                "title": "草稿标题",
                                "source": ENTRY.source,
                                "source_ref": ENTRY.source_ref,
                            },
                        },
                    ],
                )
            )
            await session.commit()
        yield db.session_factory
    finally:
        await db.close()


async def test_confirm_once_and_restore_actual_fields(sessions):
    async def save(entry=ENTRY):
        async with sessions() as db:
            return (await create_entries(db, OWNER, [entry]))[0]

    other = EntryInput(**{**ENTRY.model_dump(), "title": "另一窗口修改"})
    first, second = await asyncio.gather(save(), save(other))
    assert first == second == await save() == await save(other)
    assert first["title"] in {ENTRY.title, other.title}
    async with sessions() as db:
        assert list(await db.scalars(select(OpsKnowledgeEntry.id))) == [first["id"]]
        assert list(await db.scalars(select(AuditLog.action))) == ["knowledge.create"]
        message = await db.get(ChatMessage, "msg")
        assert message.cards[0] == {"kind": "rule_table"}
        payload = message.cards[1]["payload"]
        assert payload["saved_entry_id"] == first["id"]
        assert payload["source_ref"] == first["source_ref"] == ENTRY.source_ref
        assert payload["title"] == first["title"]
        assert payload["category"] == ENTRY.category
        assert payload["tags"] == ENTRY.tags
        assert payload["content_md"] == "检查网关并联系 138****8000"
        await change_entry(db, OWNER, first["id"], "delete")
    with pytest.raises(HTTPException) as error:
        await save()
    assert error.value.status_code == 404


@pytest.mark.parametrize("status", ["running", "cancelled", "error", "interrupted"])
async def test_unfinished_draft_cannot_be_saved(sessions, status):
    async with sessions() as db:
        message = await db.get(ChatMessage, "msg")
        message.status = status
        await db.commit()
        with pytest.raises(HTTPException) as error:
            await create_entries(db, OWNER, [ENTRY])
        assert error.value.status_code == 404
        assert not await db.scalar(select(OpsKnowledgeEntry.id))
        assert "saved_entry_id" not in message.cards[1]["payload"]


async def test_failed_confirmation_keeps_pending_draft(sessions, monkeypatch):
    async def fail_commit(*args, **kwargs):
        raise RuntimeError("simulated commit failure")

    monkeypatch.setattr("app.domains.knowledge.service.record_audit", fail_commit)
    async with sessions() as db:
        with pytest.raises(RuntimeError, match="simulated"):
            await create_entries(db, OWNER, [ENTRY])
    async with sessions() as db:
        assert not await db.scalar(select(OpsKnowledgeEntry.id))
        message = await db.get(ChatMessage, "msg")
        assert "saved_entry_id" not in message.cards[1]["payload"]
        assert message.cards[1]["payload"]["title"] == "草稿标题"


async def test_confirm_uses_chat_owner_and_saved_scope(sessions):
    other = Principal("b", "bob", "Bob", "admin")
    async with sessions() as db:
        with pytest.raises(HTTPException) as error:
            await create_entries(db, other, [ENTRY])
        assert error.value.status_code == 404
        assert not await db.scalar(select(OpsKnowledgeEntry.id))
        db.add(ArchSystem(id="hidden", name="B", code="B", owner_username="bob"))
        await db.flush()
        db.add(
            OpsKnowledgeEntry(
                id="okn_legacy",
                **ENTRY.model_dump(exclude={"scope", "system_id"}),
                scope="system",
                system_id="hidden",
                created_by=OWNER.username,
                updated_by=other.username,
            )
        )
        await db.commit()
        with pytest.raises(HTTPException) as error:
            await create_entries(db, OWNER, [ENTRY])
        assert error.value.status_code == 403
        message = await db.get(ChatMessage, "msg")
        assert "saved_entry_id" not in message.cards[1]["payload"]
        admin = Principal("a", "alice", "Alice", "admin")
        result = await create_entries(db, admin, [ENTRY])
        assert result[0]["id"] == "okn_legacy"
        assert message.cards[1]["payload"]["saved_entry_id"] == "okn_legacy"
        assert not await db.scalar(select(AuditLog.action))
