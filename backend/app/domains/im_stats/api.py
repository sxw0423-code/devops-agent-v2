"""REST API for 企业 IM business statistics workspace (/api/v2/im-stats/*)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import desc, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_db, require_perm
from app.db.models import Datasource, ElastAlertTarget, ReportDispatchLog, ImStatJob
from app.domains.elastalert.gateway_client import GatewayClientError
from app.domains.im_stats.engine import execute_job_metrics
from app.domains.im_stats.presets import list_preset_summaries
from app.domains.im_stats.service import (
    REPORT_TYPE_PREFIX,
    dispatch_stat_job,
    import_preset_jobs,
    load_es_connections,
    normalize_job_payload,
    preview_stat_job,
    serialize_job,
    serialize_log,
)
from app.infra.audit import record_audit

router = APIRouter(prefix="/api/v2/im-stats", tags=["im_stats"])


class ImStatJobBody(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    system_name: str = Field(default="", max_length=128)
    description: str = ""
    title_template: str = "【{name}】{date}数据统计"
    enabled: bool = False
    schedule_time: str = "08:00"
    schedule_weekdays: list[int] = Field(default_factory=lambda: [0, 1, 2, 3, 4, 5, 6])
    timezone: str = "Asia/Shanghai"
    time_range: str = "yesterday"
    default_datasource_id: str = ""
    gateway_target_id: str = ""
    receivers: list[str] | str = Field(default_factory=list)
    format_style: str = "standard"
    prepend_timestamp: bool = False
    metrics: list[dict[str, Any]] = Field(default_factory=list)


class PreviewBody(BaseModel):
    time_range: str | None = None
    target_date: str | None = None


class RunJobBody(BaseModel):
    override_receivers: list[str] | str | None = None
    time_range: str | None = None
    target_date: str | None = None


class ImportPresetsBody(BaseModel):
    preset_keys: list[str] = Field(min_length=1)
    default_datasource_id: str = ""
    secondary_datasource_id: str = ""
    gateway_target_id: str = ""
    receivers: list[str] | str = Field(default_factory=list)
    overwrite_existing: bool = False


async def _name_maps(db: AsyncSession) -> tuple[dict[str, str], dict[str, str]]:
    ds_rows = (
        await db.execute(select(Datasource.id, Datasource.name).where(Datasource.kind == "elasticsearch"))
    ).all()
    gw_rows = (await db.execute(select(ElastAlertTarget.id, ElastAlertTarget.name))).all()
    return {r[0]: r[1] for r in ds_rows}, {r[0]: r[1] for r in gw_rows}


@router.get("/meta")
async def get_meta(
    _: Principal = Depends(require_perm("im_stats:read")),
    db: AsyncSession = Depends(get_db),
):
    ds_rows = (
        await db.execute(
            select(Datasource)
            .where(Datasource.kind == "elasticsearch", Datasource.enabled.is_(True))
            .order_by(Datasource.name)
        )
    ).scalars().all()
    gw_rows = (
        await db.execute(
            select(ElastAlertTarget)
            .where(ElastAlertTarget.enabled.is_(True))
            .order_by(ElastAlertTarget.name)
        )
    ).scalars().all()
    return {
        "datasources": [
            {"id": d.id, "name": d.name, "endpoint": d.endpoint, "enabled": d.enabled}
            for d in ds_rows
        ],
        "gateway_targets": [
            {"id": g.id, "name": g.name, "env": g.env, "status": g.status, "enabled": g.enabled}
            for g in gw_rows
        ],
        "presets": list_preset_summaries(),
    }


@router.get("/jobs")
async def list_jobs(
    _: Principal = Depends(require_perm("im_stats:read")),
    db: AsyncSession = Depends(get_db),
):
    jobs = (await db.execute(select(ImStatJob).order_by(ImStatJob.created_at, ImStatJob.name))).scalars().all()
    ds_map, gw_map = await _name_maps(db)
    report_types = [f"{REPORT_TYPE_PREFIX}{j.id}" for j in jobs]
    latest_by_type: dict[str, ReportDispatchLog] = {}
    if report_types:
        logs = (
            await db.execute(
                select(ReportDispatchLog)
                .where(ReportDispatchLog.report_type.in_(report_types))
                .order_by(desc(ReportDispatchLog.created_at), desc(ReportDispatchLog.id))
            )
        ).scalars().all()
        for lg in logs:
            if lg.report_type not in latest_by_type:
                latest_by_type[lg.report_type] = lg
    return [
        serialize_job(
            j,
            last_log=latest_by_type.get(f"{REPORT_TYPE_PREFIX}{j.id}"),
            ds_name_map=ds_map,
            gw_name_map=gw_map,
        )
        for j in jobs
    ]


@router.post("/jobs")
async def create_job(
    body: ImStatJobBody,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        data = normalize_job_payload(body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    dup = (await db.execute(select(ImStatJob).where(ImStatJob.name == data["name"]))).scalar_one_or_none()
    if dup is not None:
        raise HTTPException(status_code=409, detail=f"统计任务名称 `{data['name']}` 已存在")
    job = ImStatJob(**data, created_by=user.username, updated_by=user.username)
    db.add(job)
    await db.commit()
    await db.refresh(job)
    await record_audit(
        db,
        actor=user.username,
        action="create_im_notify_stat_job",
        resource_type="im_notify_stat_job",
        resource_id=job.id,
        detail={"name": job.name, "metric_count": len(job.metrics or [])},
    )
    ds_map, gw_map = await _name_maps(db)
    return serialize_job(job, ds_name_map=ds_map, gw_name_map=gw_map)


@router.put("/jobs/{job_id}")
async def update_job(
    job_id: str,
    body: ImStatJobBody,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    job = await db.get(ImStatJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="统计任务不存在")
    try:
        data = normalize_job_payload(body.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if data["name"] != job.name:
        dup = (await db.execute(select(ImStatJob).where(ImStatJob.name == data["name"]))).scalar_one_or_none()
        if dup is not None:
            raise HTTPException(status_code=409, detail=f"统计任务名称 `{data['name']}` 已存在")
    for k, v in data.items():
        setattr(job, k, v)
    job.updated_by = user.username
    await db.commit()
    await db.refresh(job)
    await record_audit(
        db,
        actor=user.username,
        action="update_im_notify_stat_job",
        resource_type="im_notify_stat_job",
        resource_id=job.id,
        detail={"name": job.name, "enabled": job.enabled, "metric_count": len(job.metrics or [])},
    )
    ds_map, gw_map = await _name_maps(db)
    return serialize_job(job, ds_name_map=ds_map, gw_name_map=gw_map)


@router.delete("/jobs/{job_id}")
async def delete_job(
    job_id: str,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    job = await db.get(ImStatJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="统计任务不存在")
    name = job.name
    await db.delete(job)
    await db.commit()
    await record_audit(
        db,
        actor=user.username,
        action="delete_im_notify_stat_job",
        resource_type="im_notify_stat_job",
        resource_id=job_id,
        detail={"name": name},
    )
    return {"ok": True, "id": job_id}


@router.post("/jobs/{job_id}/preview")
async def preview_job_endpoint(
    job_id: str,
    body: PreviewBody,
    request: Request,
    _: Principal = Depends(require_perm("im_stats:read")),
    db: AsyncSession = Depends(get_db),
):
    job = await db.get(ImStatJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="统计任务不存在")
    try:
        return await preview_stat_job(
            db,
            job,
            secret_box=request.app.state.secret_box,
            time_range=body.time_range,
            target_date=body.target_date,
            es_transport=request.app.state.elastalert_es_transport,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/jobs/{job_id}/run")
async def run_job_endpoint(
    job_id: str,
    body: RunJobBody,
    request: Request,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    job = await db.get(ImStatJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="统计任务不存在")
    try:
        return await dispatch_stat_job(
            db,
            job,
            secret_box=request.app.state.secret_box,
            trigger_mode="manual",
            triggered_by=user.username,
            override_receivers=body.override_receivers,
            time_range=body.time_range,
            target_date=body.target_date,
            es_transport=request.app.state.elastalert_es_transport,
            gateway_transport=request.app.state.elastalert_gateway_transport,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except GatewayClientError as exc:
        raise HTTPException(status_code=502, detail=f"企业 IM Gateway 推送失败: {exc.detail}") from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"企业 IM推送失败: {type(exc).__name__}: {str(exc)[:180]}") from exc


@router.post("/jobs/run-all")
async def run_all_enabled_jobs(
    request: Request,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    jobs = (
        await db.execute(select(ImStatJob).where(ImStatJob.enabled.is_(True)).order_by(ImStatJob.name))
    ).scalars().all()
    results: list[dict[str, Any]] = []
    for job in jobs:
        try:
            res = await dispatch_stat_job(
                db,
                job,
                secret_box=request.app.state.secret_box,
                trigger_mode="manual",
                triggered_by=user.username,
                es_transport=request.app.state.elastalert_es_transport,
                gateway_transport=request.app.state.elastalert_gateway_transport,
            )
            results.append({"job_id": job.id, "job_name": job.name, "ok": True, "log_id": res["log"]["id"]})
        except Exception as exc:  # noqa: BLE001
            results.append({"job_id": job.id, "job_name": job.name, "ok": False, "error": str(exc)[:240]})
    return {
        "total": len(results),
        "succeeded": sum(1 for r in results if r["ok"]),
        "failed": sum(1 for r in results if not r["ok"]),
        "items": results,
    }


@router.post("/presets/import")
async def import_presets_endpoint(
    body: ImportPresetsBody,
    user: Principal = Depends(require_perm("im_stats:manage")),
    db: AsyncSession = Depends(get_db),
):
    try:
        return await import_preset_jobs(
            db,
            preset_keys=body.preset_keys,
            default_datasource_id=body.default_datasource_id,
            secondary_datasource_id=body.secondary_datasource_id,
            gateway_target_id=body.gateway_target_id,
            receivers=body.receivers,
            overwrite_existing=body.overwrite_existing,
            actor=user.username,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/logs")
async def list_dispatch_logs(
    job_id: str = Query(default=""),
    limit: int = Query(default=30, ge=1, le=100),
    _: Principal = Depends(require_perm("im_stats:read")),
    db: AsyncSession = Depends(get_db),
):
    stmt = select(ReportDispatchLog)
    if job_id.strip():
        stmt = stmt.where(ReportDispatchLog.report_type == f"{REPORT_TYPE_PREFIX}{job_id.strip()}")
    else:
        stmt = stmt.where(ReportDispatchLog.report_type.like(f"{REPORT_TYPE_PREFIX}%"))
    rows = (
        await db.execute(
            stmt.order_by(desc(ReportDispatchLog.created_at), desc(ReportDispatchLog.id)).limit(limit)
        )
    ).scalars().all()
    return [serialize_log(r) for r in rows]
