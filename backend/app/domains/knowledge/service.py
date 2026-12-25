"""Shared ACL, sanitization and ranking for the knowledge API and internal agents."""

from __future__ import annotations

import hashlib
import re
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints
from sqlalchemy import and_, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.auth.service import Principal
from app.db.models import ArchSystem, ChatMessage, ChatSession, OpsKnowledgeEntry
from app.domains.architecture.service import can_edit_system, can_view_system_in_list
from app.domains.knowledge.search import is_stale, rank
from app.infra.audit import record_audit
from app.infra.crypto import redact_text

Scope = Literal["global", "system"]
Category = Literal["troubleshooting", "runbook", "pitfall", "architecture", "faq"]
NonEmpty = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class Metadata(BaseModel):
    scope: Scope = "global"
    system_id: str | None = Field(default=None, max_length=40)
    category: Category = "troubleshooting"
    tags: list[Annotated[str, StringConstraints(max_length=80)]] = Field(
        default_factory=list, max_length=30
    )


class EntryInput(Metadata):
    title: NonEmpty = Field(max_length=200)
    content_md: NonEmpty
    source: Literal["manual", "md_import", "chat_draft"] = "manual"
    source_ref: str = Field(default="", max_length=120)


def clean_entry(data: EntryInput) -> dict:
    content = redact_text(data.content_md)
    if len(content.encode()) > 65535:  # MySQL TEXT is limited in bytes.
        raise HTTPException(422, "每篇 Markdown 正文不能超过 65535 字节")
    return {
        "scope": data.scope,
        "system_id": data.system_id if data.scope == "system" else None,
        "category": data.category,
        "tags": list(
            dict.fromkeys(redact_text(tag.strip()) for tag in data.tags if tag.strip())
        ),
        "title": redact_text(data.title)[:200],
        "content_md": content,
        "source": data.source,
        "source_ref": redact_text(data.source_ref)[:120],
    }


async def visible_systems(
    db: AsyncSession, principal: Principal
) -> dict[str, ArchSystem]:
    stmt = (
        select(ArchSystem)
        .options(
            load_only(
                ArchSystem.name,
                ArchSystem.code,
                ArchSystem.aliases,
                ArchSystem.owner_username,
                ArchSystem.collaborators,
            )
        )
        .order_by(ArchSystem.name)
    )
    return {
        s.id: s for s in await db.scalars(stmt) if can_view_system_in_list(s, principal)
    }


def can_write(principal: Principal, scope: str, system: ArchSystem | None) -> bool:
    if scope == "global":
        return principal.has_any_perm(
            "arch:manage", "es_ops:manage", "elastalert:approve"
        )
    return system is not None and can_edit_system(system, principal)


async def check_access(
    db: AsyncSession,
    principal: Principal,
    scope: str,
    system_id: str | None,
    *,
    write: bool,
) -> ArchSystem | None:
    if scope == "system" and not system_id:
        raise HTTPException(403, "请指定有权访问的业务系统")
    system = await db.get(ArchSystem, system_id) if scope == "system" else None
    if scope == "system" and (
        system is None or not can_view_system_in_list(system, principal)
    ):
        raise HTTPException(403, "无权访问该系统的知识")
    if write and not can_write(principal, scope, system):
        raise HTTPException(403, "无权维护该范围的知识")
    return system


def serialize(entry: OpsKnowledgeEntry, *, can_edit: bool, detail: bool = True) -> dict:
    result = {
        "id": entry.id,
        "scope": entry.scope,
        "system_id": entry.system_id,
        "category": entry.category,
        "title": entry.title,
        "tags": entry.tags,
        "source": entry.source,
        "source_ref": entry.source_ref,
        "created_by": entry.created_by,
        "updated_by": entry.updated_by,
        "is_stale": is_stale(entry.verified_at),
        "can_edit": can_edit,
    }
    for field in ("verified_at", "created_at", "updated_at"):
        stamp = getattr(entry, field)
        result[field] = (
            stamp if stamp.tzinfo else stamp.replace(tzinfo=UTC)
        ).isoformat()
    if detail:
        result["content_md"] = entry.content_md
    return result


async def search_entries(
    db: AsyncSession,
    principal: Principal,
    query: str,
    *,
    scope: Scope | None = None,
    system_id: str | None = None,
    category: Category | None = None,
    stale_only: bool = False,
    systems: dict[str, ArchSystem] | None = None,
    limit: int | None = None,
) -> list[dict]:
    if systems is None:
        systems = await visible_systems(db, principal)
    stmt = select(OpsKnowledgeEntry).where(
        or_(
            OpsKnowledgeEntry.scope == "global",
            and_(
                OpsKnowledgeEntry.scope == "system",
                OpsKnowledgeEntry.system_id.in_(systems.keys()),
            ),
        )
    )
    if system_id:
        stmt = stmt.where(OpsKnowledgeEntry.system_id == system_id)
    if scope:
        stmt = stmt.where(OpsKnowledgeEntry.scope == scope)
    if category:
        stmt = stmt.where(OpsKnowledgeEntry.category == category)
    rows = [
        r
        for r in await db.scalars(stmt.order_by(OpsKnowledgeEntry.updated_at.desc()))
        if not stale_only or is_stale(r.verified_at)
    ]
    hits = rank(query, [(row.title, row.tags, row.content_md) for row in rows])
    results = []
    for i, score, snippet in hits[:limit]:
        row = rows[i]
        system = systems.get(row.system_id)
        item = serialize(
            row, can_edit=can_write(principal, row.scope, system), detail=False
        )
        results.append(
            {
                **item,
                "system_name": system.name if system else None,
                "score": score,
                "snippet": snippet,
            }
        )
    return results


def summaries(items: list[dict]) -> list[dict]:
    fields = (
        "id",
        "title",
        "scope",
        "system_id",
        "system_name",
        "category",
        "score",
        "snippet",
        "is_stale",
    )
    return [{key: item[key] for key in fields} for item in items]


async def _saved_draft(
    db: AsyncSession, principal: Principal, ref: str, saved_id: str | None = None
) -> OpsKnowledgeEntry | None:
    # Older entries used random IDs and only carried the originating turn.
    stmt = select(OpsKnowledgeEntry).where(
        OpsKnowledgeEntry.source == "chat_draft",
        OpsKnowledgeEntry.source_ref == ref,
        OpsKnowledgeEntry.created_by == principal.username,
    )
    if saved_id:
        stmt = stmt.where(OpsKnowledgeEntry.id == saved_id).with_for_update()
    saved = await db.scalar(stmt.order_by(OpsKnowledgeEntry.created_at).limit(1))
    if saved:
        await check_access(db, principal, saved.scope, saved.system_id, write=True)
    elif saved_id:
        raise HTTPException(404, "原知识条目已不存在")
    return saved


async def _confirm_draft(
    db: AsyncSession, principal: Principal, ref: str, row: OpsKnowledgeEntry
) -> OpsKnowledgeEntry | None:
    message = await db.scalar(
        select(ChatMessage)
        .where(
            ChatMessage.turn_id == ref,
            ChatMessage.role == "assistant",
            ChatMessage.status == "completed",
            ChatMessage.session_id == ChatSession.id,
            ChatSession.owner_username == principal.username,
        )
        .options(load_only(ChatMessage.cards))
        .with_for_update()
    )
    cards = list(message.cards or []) if message else []
    for i, card in enumerate(cards):
        if not isinstance(card, dict) or card.get("kind") != "knowledge_draft":
            continue
        payload = card.get("payload")
        if isinstance(payload, dict) and payload.get("source_ref") == ref:
            break
    else:
        raise HTTPException(404, "未找到该会话的知识草稿")

    saved = await _saved_draft(db, principal, ref, payload.get("saved_entry_id"))
    if saved and payload.get("saved_entry_id"):
        return saved
    if not saved:
        # The primary key also serializes duplicate submissions on SQLite,
        # where SELECT FOR UPDATE has no effect.
        row.id = "okn_" + hashlib.sha256(ref.encode()).hexdigest()[:32]
        row.source_ref = ref
    entry = saved or row
    cards[i] = {
        **card,
        "payload": {
            **payload,
            "title": entry.title,
            "content_md": entry.content_md,
            "scope": entry.scope,
            "system_id": entry.system_id,
            "category": entry.category,
            "tags": entry.tags,
            "saved_entry_id": entry.id,
        },
    }
    message.cards = cards
    if saved:
        await db.commit()
    return saved


async def create_entries(
    db: AsyncSession,
    principal: Principal,
    entries: list[EntryInput],
    *,
    importing=False,
):
    # Validate the entire batch before the single audit commit.
    for scope, system_id in {(e.scope, e.system_id) for e in entries}:
        await check_access(db, principal, scope, system_id, write=True)
    rows = [
        OpsKnowledgeEntry(
            **clean_entry(entry),
            created_by=principal.username,
            updated_by=principal.username,
        )
        for entry in entries
    ]
    draft = len(rows) == 1 and rows[0].source == "chat_draft"
    if draft:
        saved = await _confirm_draft(db, principal, entries[0].source_ref, rows[0])
        if saved:
            return [serialize(saved, can_edit=True)]
    db.add_all(rows)
    try:
        await db.flush()
    except IntegrityError:
        if not draft:
            raise
        await db.rollback()
        saved = await _saved_draft(db, principal, entries[0].source_ref)
        if not saved:
            raise
        return [serialize(saved, can_edit=True)]
    await record_audit(
        db,
        actor=principal.username,
        action="knowledge.import" if importing else "knowledge.create",
        resource_type="ops_knowledge",
        resource_id=rows[0].id,
        detail={"entry_ids": [r.id for r in rows]},
    )
    return [serialize(row, can_edit=True) for row in rows]


async def get_entry(
    db: AsyncSession, principal: Principal, entry_id: str, *, write: bool = False
):
    row = await db.get(OpsKnowledgeEntry, entry_id)
    if row is None:
        raise HTTPException(404, "知识条目不存在")
    system = await check_access(db, principal, row.scope, row.system_id, write=write)
    return row, can_write(principal, row.scope, system)


async def change_entry(
    db: AsyncSession,
    principal: Principal,
    entry_id: str,
    action: Literal["update", "verify", "delete"],
    data: EntryInput | None = None,
) -> dict:
    row, _ = await get_entry(db, principal, entry_id, write=True)
    if action == "delete":
        await db.delete(row)
    else:
        if action == "update":
            assert data is not None
            await check_access(db, principal, data.scope, data.system_id, write=True)
            for key, value in clean_entry(data).items():
                if key not in ("source", "source_ref"):
                    setattr(row, key, value)
        else:
            row.verified_at = datetime.now(UTC)
        row.updated_by = principal.username
    await record_audit(
        db,
        actor=principal.username,
        action=f"knowledge.{action}",
        resource_type="ops_knowledge",
        resource_id=entry_id,
    )
    return {"ok": True} if action == "delete" else serialize(row, can_edit=True)


def split_markdown(filename: str, content: str) -> list[tuple[str, str]]:
    """Split on level 2 headings (otherwise level 1), keeping prefaces and fenced code."""
    text = redact_text(content).strip()
    if not text:
        raise HTTPException(422, "Markdown 内容不能为空")
    headings = []
    fence = ""
    for match in re.finditer(r"^(#{1,2}[ \t]+.+|~{3,}.*|`{3,}.*)$", text, re.MULTILINE):
        line = match[0]
        if line.startswith("#"):
            if not fence and len(line.split(maxsplit=1)) == 2:
                level, title = line.split(maxsplit=1)
                headings.append((len(level), title.strip(), match.start(), match.end()))
        elif not fence or line[0] == fence:
            fence = "" if fence else line[0]
    sections = [h for h in headings if h[0] == 2] or headings
    if not sections:
        return [(filename.removesuffix(".md") or "导入知识", text)]
    result = []
    for i, (_, title, start, end) in enumerate(sections):
        stop = sections[i + 1][2] if i + 1 < len(sections) else len(text)
        prefix = text[:start] if i == 0 else ""
        result.append((title, (prefix + text[end:stop]).strip() or title))
    return result
