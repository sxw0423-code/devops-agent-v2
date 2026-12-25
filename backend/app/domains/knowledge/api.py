"""Authenticated knowledge library. Mutation CSRF checks are provided by get_current_user."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_current_user, get_db
from app.domains.architecture.service import can_edit_system
from app.domains.knowledge import service
from app.domains.knowledge.service import Category, EntryInput, Metadata, Scope
from app.infra.crypto import redact_text

router = APIRouter(prefix="/api/v2/knowledge", tags=["knowledge"])
Caller = Annotated[Principal, Depends(get_current_user)]
DB = Annotated[AsyncSession, Depends(get_db)]


@router.get("/entries")
async def list_entries(
    db: DB,
    principal: Caller,
    scope: Scope | None = None,
    system_id: str | None = None,
    category: Category | None = None,
    q: str = Query("", max_length=500),
    stale_only: bool = False,
):
    systems = await service.visible_systems(db, principal)
    items = await service.search_entries(
        db,
        principal,
        q,
        scope=scope,
        system_id=system_id,
        category=category,
        stale_only=stale_only,
        systems=systems,
    )
    return {
        "items": items,
        "systems": [
            {
                "id": s.id,
                "code": s.code,
                "name": s.name,
                "can_edit": can_edit_system(s, principal),
            }
            for s in systems.values()
        ],
        "can_manage_global": service.can_write(principal, "global", None),
    }


@router.get("/entries/{entry_id}")
async def get_entry(entry_id: str, db: DB, principal: Caller):
    row, editable = await service.get_entry(db, principal, entry_id)
    return service.serialize(row, can_edit=editable)


@router.post("/entries")
async def create_entry(data: EntryInput, db: DB, principal: Caller):
    return (await service.create_entries(db, principal, [data]))[0]


@router.put("/entries/{entry_id}")
async def update_entry(entry_id: str, data: EntryInput, db: DB, principal: Caller):
    return await service.change_entry(db, principal, entry_id, "update", data)


@router.delete("/entries/{entry_id}")
async def delete_entry(entry_id: str, db: DB, principal: Caller):
    return await service.change_entry(db, principal, entry_id, "delete")


@router.post("/entries/{entry_id}/verify")
async def verify_entry(entry_id: str, db: DB, principal: Caller):
    return await service.change_entry(db, principal, entry_id, "verify")


class MarkdownFile(BaseModel):
    filename: str = "导入知识.md"
    content: str


class MarkdownImport(Metadata):
    files: list[MarkdownFile] = Field(default_factory=list, max_length=20)
    filename: str = "导入知识.md"
    content: str | None = None


@router.post("/import-md")
async def import_markdown(data: MarkdownImport, db: DB, principal: Caller):
    files = list(data.files)
    if data.content is not None:
        files.append(MarkdownFile(filename=data.filename, content=data.content))
    if not files:
        raise HTTPException(422, "请选择文件或粘贴 Markdown")
    entries = []
    for file in files:
        filename = redact_text(file.filename).strip()
        for title, body in service.split_markdown(filename, file.content):
            if len(entries) >= 20:
                raise HTTPException(422, "每次最多导入 20 篇知识")
            entries.append(
                EntryInput(
                    title=title[:200],
                    content_md=body,
                    scope=data.scope,
                    category=data.category,
                    system_id=data.system_id,
                    tags=data.tags,
                    source="md_import",
                    source_ref=filename[:120],
                )
            )
    items = await service.create_entries(db, principal, entries, importing=True)
    return {"items": items, "count": len(items)}
