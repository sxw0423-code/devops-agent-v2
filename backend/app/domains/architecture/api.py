"""REST API for architecture deployment systems, consumable pool, Excel import, and versioning."""
from __future__ import annotations

import logging
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.exc import DataError, IntegrityError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_db, require_admin, require_perm
from app.infra.mailer import extract_request_base_url

from .collaboration import router as collaboration_router
from .excel_parser import build_template_workbook, export_system_workbook
from .pdf_exporter import build_architecture_pdf, decode_topology_png
from .release_sync import (
    batch_delete_release_tasks,
    bind_or_create_system_for_task,
    confirm_release_task,
    delete_release_batch,
    delete_release_task,
    get_release_task_detail,
    list_release_batches,
    list_release_tasks,
    remind_release_task,
    run_release_sync_from_bytes,
    run_release_sync_from_wps,
)
from .service import (
    ArchConflictError,
    ArchNotFoundError,
    batch_pool_assets,
    commit_import,
    create_system,
    delete_pool_asset,
    delete_system,
    diff_versions,
    discard_draft,
    export_system_assets,
    get_system_canvas,
    get_version,
    list_linkable_systems,
    list_pool,
    list_system_services,
    list_systems,
    list_versions,
    mutate_asset_action,
    preview_import,
    publish_version,
    rollback_version,
    save_draft,
    update_system,
    upsert_manual_external,
    upsert_manual_host,
    upsert_manual_middleware,
    upsert_manual_storage,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v2/architecture", tags=["architecture"])
router.include_router(collaboration_router)


def _handle_err(exc: Exception) -> HTTPException:
    if isinstance(exc, PermissionError):
        return HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, (ArchNotFoundError, LookupError)):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, ArchConflictError):
        return HTTPException(status_code=409, detail=str(exc))
    return HTTPException(status_code=422, detail=str(exc))


class CreateSystemBody(BaseModel):
    code: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=128)
    description: str = Field(default="", max_length=2000)
    collaborators: list[str] = Field(default_factory=list)
    aliases: list[str] = Field(default_factory=list)


class UpdateSystemBody(BaseModel):
    code: str | None = Field(default=None, max_length=64)
    name: str | None = Field(default=None, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    owner_username: str | None = Field(default=None, max_length=128)
    collaborators: list[str] | None = None
    aliases: list[str] | None = None


class DraftRevisionBody(BaseModel):
    expected_draft_revision: int = Field(ge=1)


class SaveDraftBody(DraftRevisionBody):
    graph: dict[str, Any]


class PublishBody(DraftRevisionBody):
    summary: str = Field(default="", max_length=1000)
    release_batch: str = Field(default="", max_length=64)
    graph: dict[str, Any] | None = None


class RollbackBody(BaseModel):
    target_version: int = Field(ge=1)
    expected_draft_revision: int | None = Field(default=None, ge=1)
    summary: str = Field(default="", max_length=1000)


class AssetActionBody(BaseModel):
    action: str = Field(pattern="^(retire|restore|set_mode|set_share)$")
    allocation_mode: str | None = None
    share_all: bool | None = None
    shared_system_ids: list[str] | None = None


class PoolBatchBody(BaseModel):
    kind: Literal["hosts", "containers", "middlewares", "storages", "externals"]
    asset_ids: list[str] = Field(min_length=1, max_length=200)


class PoolBatchShareBody(PoolBatchBody):
    share_all: bool = False
    shared_system_ids: list[str] = Field(default_factory=list)


@router.get("/systems")
async def api_list_systems(
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    return await list_systems(db, principal)


@router.get("/systems/linkable")
async def api_list_linkable_systems(
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    return await list_linkable_systems(db, principal)


@router.post("/systems")
async def api_create_system(
    body: CreateSystemBody,
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await create_system(
            db, code=body.code, name=body.name, description=body.description,
            collaborators=body.collaborators, aliases=body.aliases, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.put("/systems/{system_id}")
async def api_update_system(
    system_id: str,
    body: UpdateSystemBody,
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await update_system(
            db, system_id=system_id, code=body.code, name=body.name, description=body.description,
            owner_username=body.owner_username, collaborators=body.collaborators, aliases=body.aliases, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.delete("/systems/{system_id}")
async def api_delete_system(
    system_id: str,
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await delete_system(db, system_id=system_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/systems/{system_id}/canvas")
async def api_get_canvas(
    system_id: str,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await get_system_canvas(db, system_id=system_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/systems/{system_id}/services")
async def api_list_system_services(
    system_id: str,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await list_system_services(db, system_id=system_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.put("/systems/{system_id}/draft")
async def api_save_draft(
    system_id: str,
    body: SaveDraftBody,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await save_draft(
            db, system_id=system_id, graph=body.graph,
            expected_draft_revision=body.expected_draft_revision, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/systems/{system_id}/draft/discard")
async def api_discard_draft(
    system_id: str,
    body: DraftRevisionBody | None = None,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await discard_draft(
            db, system_id=system_id, principal=principal,
            expected_draft_revision=body.expected_draft_revision if body else None,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/systems/{system_id}/publish")
async def api_publish(
    system_id: str,
    body: PublishBody,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await publish_version(
            db, system_id=system_id, expected_draft_revision=body.expected_draft_revision,
            summary=body.summary, release_batch=body.release_batch, graph=body.graph, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/systems/{system_id}/versions")
async def api_list_versions(
    system_id: str,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await list_versions(db, system_id=system_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/systems/{system_id}/versions/{version_no}")
async def api_get_version(
    system_id: str,
    version_no: int,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await get_version(db, system_id=system_id, principal=principal, version_no=version_no)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/systems/{system_id}/diff")
async def api_diff_versions(
    system_id: str,
    from_version: int = Query(ge=0),
    to_version: int = Query(ge=0),
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await diff_versions(db, system_id=system_id, principal=principal, from_version=from_version, to_version=to_version)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/systems/{system_id}/rollback")
async def api_rollback(
    system_id: str,
    body: RollbackBody,
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await rollback_version(
            db, system_id=system_id, target_version=body.target_version, summary=body.summary, principal=principal,
            expected_draft_revision=body.expected_draft_revision,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/pool")
async def api_list_pool(
    owner_system_id: str | None = None,
    allocation_state: str = "all",
    q: str = "",
    kind: Literal["hosts", "containers", "middlewares", "storages", "externals"] | None = Query(default=None),
    page: int | None = Query(default=None, ge=1),
    page_size: int | None = Query(default=None, ge=1, le=200),
    visible_system_id: str | None = None,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await list_pool(
            db,
            owner_system_id=owner_system_id,
            allocation_state=allocation_state,
            q=q,
            kind=kind,
            page=page,
            page_size=page_size,
            visible_system_id=visible_system_id,
            principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/pool/batch-delete")
async def api_batch_delete_pool_assets(
    body: PoolBatchBody,
    principal: Annotated[Principal, Depends(require_admin())],
    db: Annotated[AsyncSession, Depends(get_db)],
):
    try:
        return await batch_pool_assets(db, action="delete", principal=principal, **body.model_dump())
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/pool/batch-share")
async def api_batch_share_pool_assets(
    body: PoolBatchShareBody,
    principal: Annotated[Principal, Depends(require_perm("arch:edit", "arch:manage"))],
    db: Annotated[AsyncSession, Depends(get_db)],
):
    try:
        return await batch_pool_assets(db, action="share", principal=principal, **body.model_dump())
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


_POOL_KIND_MAP: dict[str, str] = {
    "hosts": "host",
    "middlewares": "middleware",
    "storages": "storage",
    "externals": "external",
}


@router.post("/pool/hosts")
async def api_create_host(
    body: dict[str, Any],
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await upsert_manual_host(db, payload=body, host_id=None, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/pool/middlewares")
async def api_create_mw(
    body: dict[str, Any],
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await upsert_manual_middleware(db, payload=body, mw_id=None, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/pool/storages")
async def api_create_storage(
    body: dict[str, Any],
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await upsert_manual_storage(db, payload=body, storage_id=None, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.put("/pool/externals/{ext_id}")
async def api_update_external(
    ext_id: str,
    body: dict[str, Any],
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await upsert_manual_external(db, payload=body, ext_id=ext_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/pool/{kind}/{asset_id}/action")
async def api_pool_asset_action(
    kind: Literal["hosts", "middlewares", "storages", "externals"],
    asset_id: str,
    body: AssetActionBody,
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await mutate_asset_action(
            db,
            kind=_POOL_KIND_MAP[kind],
            asset_id=asset_id,
            action=body.action,
            allocation_mode=body.allocation_mode,
            share_all=body.share_all,
            shared_system_ids=body.shared_system_ids,
            principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.delete("/pool/{kind}/{asset_id}")
async def api_delete_pool_asset(
    kind: Literal["hosts", "middlewares", "storages", "externals"],
    asset_id: str,
    principal: Principal = Depends(require_admin()),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await delete_pool_asset(db, kind=_POOL_KIND_MAP[kind], asset_id=asset_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc


def _handle_db_import_err(exc: SQLAlchemyError) -> HTTPException:
    logger.exception("Architecture import database error")
    if isinstance(exc, DataError):
        return HTTPException(status_code=422, detail="台账字段内容超出数据库长度限制或格式异常，请检查导入文件")
    if isinstance(exc, IntegrityError):
        return HTTPException(status_code=409, detail="台账存在唯一标识冲突（重复配置项 ID、服务名或存储路径），请检查导入文件")
    return HTTPException(status_code=500, detail="导入台账落库失败，请稍后重试或联系管理员查看服务端日志")


@router.post("/import/preview")
async def api_import_preview(
    file: UploadFile = File(...),
    system_id: str = Form(...),
    mode: str = Form("full_reconcile"),
    csv_sheet_type: str | None = Form(default=None),
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        content = await file.read()
        return await preview_import(
            db, content=content, filename=file.filename or "upload.xlsx",
            system_id=system_id, mode=mode, csv_sheet_type=csv_sheet_type, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc
    except SQLAlchemyError as exc:
        await db.rollback()
        raise _handle_db_import_err(exc) from exc


@router.post("/import/commit")
async def api_import_commit(
    file: UploadFile = File(...),
    system_id: str = Form(...),
    mode: str = Form("full_reconcile"),
    csv_sheet_type: str | None = Form(default=None),
    principal: Principal = Depends(require_perm("arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        content = await file.read()
        return await commit_import(
            db, content=content, filename=file.filename or "upload.xlsx",
            system_id=system_id, mode=mode, csv_sheet_type=csv_sheet_type, principal=principal,
        )
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc
    except SQLAlchemyError as exc:
        await db.rollback()
        raise _handle_db_import_err(exc) from exc


@router.get("/import/template")
async def api_download_template(
    _principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
):
    data = build_template_workbook()
    fname = "architecture-resource-template-17sheets.xlsx"
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{fname}"'},
    )


class ExportPdfBody(BaseModel):
    view_mode: Literal["draft", "published"] = "draft"
    version_no: int | None = None
    topology_png_base64: str | None = None
    canvas_nodes: list[dict[str, Any]] | None = None


@router.get("/systems/{system_id}/export")
async def api_export_system(
    system_id: str,
    principal: Annotated[Principal, Depends(require_perm("arch:read", "arch:edit", "arch:manage"))],
    db: Annotated[AsyncSession, Depends(get_db)],
):
    try:
        sys_obj, hosts, mws, stgs, exts = await export_system_assets(db, system_id=system_id, principal=principal)
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc
    data = export_system_workbook(hosts, mws, stgs, exts)
    utf8_name = quote(f"{sys_obj.code}-resources.xlsx")
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{sys_obj.code}-resources.xlsx"; filename*=UTF-8\'\'{utf8_name}'},
    )


@router.post("/systems/{system_id}/export-pdf")
async def api_export_system_pdf(
    system_id: str,
    body: ExportPdfBody,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        sys_obj, hosts, mws, stgs, exts = await export_system_assets(db, system_id=system_id, principal=principal)
        topo_png = decode_topology_png(body.topology_png_base64)
        nodes = body.canvas_nodes
        if nodes is None:
            canvas_payload = await get_system_canvas(db, system_id=system_id, principal=principal)
            graph = canvas_payload.get("published_graph") if body.view_mode == "published" else canvas_payload.get("draft_graph")
            nodes = list((graph or {}).get("nodes") or [])
    except (ValueError, PermissionError) as exc:
        raise _handle_err(exc) from exc

    if body.view_mode == "published" and body.version_no:
        view_label = f"已发布版本 v{body.version_no}"
    elif body.view_mode == "published":
        view_label = "已发布视图"
    else:
        view_label = "工作草稿"

    pdf_bytes = build_architecture_pdf(
        system_name=sys_obj.name,
        system_code=sys_obj.code,
        view_label=view_label,
        hosts=hosts,
        middlewares=mws,
        storages=stgs,
        externals=exts,
        topology_png=topo_png,
        canvas_nodes=nodes,
    )
    utf8_name = quote(f"{sys_obj.code}-architecture-report.pdf")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{sys_obj.code}-architecture-report.pdf"; filename*=UTF-8\'\'{utf8_name}'},
    )


class ReleaseSyncRunBody(BaseModel):
    dry_run: bool = False
    target_date: str | None = None
    send_mail: bool = True


class BindOrCreateTaskBody(BaseModel):
    action: Literal["create", "bind"]
    system_id: str | None = None
    code: str | None = None
    name: str | None = None
    description: str = Field(default="", max_length=2000)


class ConfirmReleaseTaskBody(BaseModel):
    action: Literal["in_update", "confirmed_no_change"]
    note: str = Field(default="", max_length=500)


class BatchDeleteReleaseTasksBody(BaseModel):
    task_ids: list[str] = Field(default_factory=list)
    delete_all: bool = False


@router.post("/release-sync/run")
async def api_run_release_sync(
    body: ReleaseSyncRunBody,
    request: Request,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await run_release_sync_from_wps(
            db,
            source="wps_manual_trigger",
            triggered_by=principal.username,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
            llm_client=getattr(request.app.state.coordinator, "llm_client", None),
            custom_sender=getattr(request.app.state, "mail_sender", None),
            wps_fetcher_fn=getattr(request.app.state, "arch_wps_fetcher", None),
            ldap_lookup_fn=getattr(request.app.state, "arch_ldap_lookup", None),
            target_date=body.target_date,
            dry_run=body.dry_run,
            send_mail=body.send_mail,
            fallback_base_url=extract_request_base_url(request),
        )
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/release-sync/upload")
async def api_upload_release_sync(
    request: Request,
    file: UploadFile = File(...),
    dry_run: bool = Form(default=False),
    target_date: str | None = Form(default=None),
    send_mail: bool = Form(default=True),
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    raw = await file.read()
    if len(raw) > 30 * 1024 * 1024:
        raise HTTPException(status_code=422, detail="上传文件不能超过 30 MB")
    try:
        return await run_release_sync_from_bytes(
            db,
            content=raw,
            file_name=file.filename or "release_plan.xlsx",
            source="manual_upload",
            triggered_by=principal.username,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
            llm_client=getattr(request.app.state.coordinator, "llm_client", None),
            custom_sender=getattr(request.app.state, "mail_sender", None),
            ldap_lookup_fn=getattr(request.app.state, "arch_ldap_lookup", None),
            target_date=target_date,
            dry_run=dry_run,
            send_mail=send_mail,
            fallback_base_url=extract_request_base_url(request),
        )
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/release-sync/batches")
async def api_list_release_batches(
    limit: int = Query(default=20, ge=1, le=100),
    _principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    return await list_release_batches(db, limit=limit)


@router.delete("/release-sync/batches/{batch_id}")
async def api_delete_release_batch(
    batch_id: str,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await delete_release_batch(db, batch_id=batch_id, principal=principal)
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/release-tasks")
async def api_list_release_tasks(
    week_key: str | None = Query(default=None),
    status: str | None = Query(default=None),
    system_id: str | None = Query(default=None),
    unmatched_only: bool = Query(default=False),
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    return await list_release_tasks(
        db, week_key=week_key, status=status, system_id=system_id, unmatched_only=unmatched_only, principal=principal
    )


@router.post("/release-tasks/batch-delete")
async def api_batch_delete_release_tasks(
    body: BatchDeleteReleaseTasksBody,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await batch_delete_release_tasks(
            db, task_ids=body.task_ids, delete_all=body.delete_all, principal=principal
        )
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.delete("/release-tasks/{task_id}")
async def api_delete_release_task(
    task_id: str,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await delete_release_task(db, task_id=task_id, principal=principal)
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.get("/release-tasks/{task_id}")
async def api_get_release_task(
    task_id: str,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await get_release_task_detail(db, task_id=task_id, principal=principal)
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/release-tasks/{task_id}/bind-or-create")
async def api_bind_or_create_task(
    task_id: str,
    body: BindOrCreateTaskBody,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await bind_or_create_system_for_task(
            db,
            task_id=task_id,
            action=body.action,
            system_id=body.system_id,
            code=body.code,
            name=body.name,
            description=body.description,
            principal=principal,
        )
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/release-tasks/{task_id}/confirm")
async def api_confirm_release_task(
    task_id: str,
    body: ConfirmReleaseTaskBody,
    principal: Principal = Depends(require_perm("arch:read", "arch:edit", "arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await confirm_release_task(db, task_id=task_id, action=body.action, note=body.note, principal=principal)
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc


@router.post("/release-tasks/{task_id}/remind")
async def api_remind_release_task(
    task_id: str,
    request: Request,
    principal: Principal = Depends(require_perm("arch:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await remind_release_task(
            db,
            task_id=task_id,
            settings=request.app.state.settings,
            secret_box=request.app.state.secret_box,
            custom_sender=getattr(request.app.state, "mail_sender", None),
            fallback_base_url=extract_request_base_url(request),
            principal=principal,
        )
    except (ValueError, LookupError, PermissionError) as exc:
        raise _handle_err(exc) from exc
