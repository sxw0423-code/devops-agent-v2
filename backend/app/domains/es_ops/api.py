"""ES Ops REST APIs: Playbook DAG Studio, Import, Manual Run, and Triage Simulation."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_db, require_admin, require_perm
from app.db.models import Datasource, EsOpsPlaybook
from app.domains.es_ops.dag_engine import PlaybookGraph, run_dag, validate_graph
from app.domains.es_ops.guardrails import ReadOnlyESClient
from app.domains.es_ops.playbook_builder import assert_valid_handles
from app.domains.es_ops.profile_compiler import compile_routing_profile, ensure_routing_profile
from app.domains.es_ops.triage_engine import run_triage
from app.domains.es_ops.v1_api import (
    PlaybookRunBody,
    TriageRequestBody,
    _build_es_ops_runtime,
    recover_stale_v1_runs,
    shutdown_v1_tasks,
    v1_router,
)
from app.domains.es_ops.v1_importer import import_v1_playbook
from app.infra.audit import record_audit

router = APIRouter(prefix="/api/v2/es-ops", tags=["es_ops"])

__all__ = ["router", "v1_router", "recover_stale_v1_runs", "shutdown_v1_tasks"]


class PlaybookUpsert(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{1,78}$")
    expected_version: int | None = Field(default=None, ge=1, description="新建时省略，更新时传入编辑前的版本号")
    name: str = Field(min_length=1, max_length=200)
    description: str = ""
    business_system: str = Field(default="", max_length=128)
    sample_complaints: list[str] = Field(default_factory=list)
    exclude_when: str = ""
    probe_enabled: bool = True
    tags: list[str] = Field(default_factory=list)
    enabled: bool = True
    graph: PlaybookGraph


def _pb_dict(pb: EsOpsPlaybook) -> dict[str, Any]:
    graph_data = pb.graph or {"schema_version": 2, "nodes": [], "edges": []}
    rprof = ensure_routing_profile(graph_data, pb.routing_profile)
    return {
        "id": pb.id, "name": pb.name, "description": pb.description,
        "business_system": pb.business_system or "",
        "sample_complaints": pb.sample_complaints or [],
        "exclude_when": pb.exclude_when or "",
        "probe_enabled": bool(pb.probe_enabled if pb.probe_enabled is not None else True),
        "routing_profile": rprof,
        "tags": pb.tags or [],
        "version": pb.version, "enabled": pb.enabled, "graph": graph_data,
        "updated_by": pb.updated_by, "updated_at": pb.updated_at.isoformat() if pb.updated_at else None,
    }


@router.get("/playbooks")
async def list_playbooks(_: Principal = Depends(require_perm("es_ops:use", "es_ops:manage")), db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(EsOpsPlaybook).order_by(EsOpsPlaybook.updated_at.desc()))).scalars().all()
    return [_pb_dict(p) for p in rows]


@router.get("/playbooks/{pb_id}")
async def get_playbook(pb_id: str, _: Principal = Depends(require_perm("es_ops:use", "es_ops:manage")), db: AsyncSession = Depends(get_db)):
    pb = await db.get(EsOpsPlaybook, pb_id)
    if pb is None:
        raise HTTPException(status_code=404, detail="剧本不存在")
    return _pb_dict(pb)


async def _update_playbook(db: AsyncSession, pb_id: str, expected_version: int, **values: Any) -> EsOpsPlaybook:
    result = await db.execute(
        update(EsOpsPlaybook)
        .where(EsOpsPlaybook.id == pb_id, EsOpsPlaybook.version == expected_version)
        .values(**values, version=expected_version + 1)
    )
    if result.rowcount != 1:
        await db.rollback()
        raise HTTPException(status_code=409, detail="剧本已被修改或删除，请刷新后重试")
    return (await db.execute(select(EsOpsPlaybook).where(EsOpsPlaybook.id == pb_id))).scalar_one()


@router.put("/playbooks/{pb_id}")
async def upsert_playbook(
    pb_id: str, body: PlaybookUpsert, principal: Principal = Depends(require_perm("es_ops:manage")), db: AsyncSession = Depends(get_db)
):
    if body.id != pb_id:
        raise HTTPException(status_code=422, detail="路径 ID 与请求体不一致")
    issues = validate_graph(body.graph) + assert_valid_handles(body.graph)
    if issues:
        raise HTTPException(status_code=422, detail="；".join(issues))
    values = body.model_dump(exclude={"id", "expected_version"})
    values.update(
        name=body.name.strip(), business_system=body.business_system.strip(), exclude_when=body.exclude_when.strip(),
        sample_complaints=[s.strip() for s in body.sample_complaints if s.strip()][:8],
        routing_profile=compile_routing_profile(body.graph), updated_by=principal.username,
    )
    if body.expected_version is None:
        pb = EsOpsPlaybook(id=pb_id, **values)
        db.add(pb)
        try:
            await db.flush()
        except IntegrityError as exc:
            await db.rollback()
            if await db.get(EsOpsPlaybook, pb_id) is None:
                raise
            raise HTTPException(status_code=409, detail="剧本 ID 已存在，请更换 ID 或打开已有剧本编辑") from exc
    else:
        pb = await _update_playbook(db, pb_id, body.expected_version, **values)
    saved = _pb_dict(pb)
    await db.commit()
    await record_audit(db, actor=principal.username, action="upsert_playbook", resource_type="es_ops_playbook", resource_id=pb_id, detail={"version": saved["version"]})
    return saved


class ToggleEnabledBody(BaseModel):
    enabled: bool


@router.post("/playbooks/{pb_id}/toggle-enabled")
async def toggle_playbook_enabled(
    pb_id: str,
    body: ToggleEnabledBody,
    principal: Principal = Depends(require_perm("es_ops:manage")),
    db: AsyncSession = Depends(get_db),
):
    pb = await db.get(EsOpsPlaybook, pb_id)
    if pb is None:
        raise HTTPException(status_code=404, detail="剧本不存在")
    graph = PlaybookGraph.model_validate(pb.graph or {})
    if body.enabled:
        issues = validate_graph(graph) + assert_valid_handles(graph)
        if not graph.nodes:
            issues.append("空画布无法启用")
        if issues:
            raise HTTPException(status_code=422, detail="；".join(issues))
    pb = await _update_playbook(
        db, pb_id, pb.version, enabled=body.enabled,
        routing_profile=compile_routing_profile(graph), updated_by=principal.username,
    )
    saved = _pb_dict(pb)
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="toggle_playbook_enabled",
        resource_type="es_ops_playbook", resource_id=pb_id, detail={"enabled": body.enabled},
    )
    return saved


@router.delete("/playbooks/{pb_id}")
async def delete_playbook(
    pb_id: str, principal: Principal = Depends(require_perm("es_ops:manage")), db: AsyncSession = Depends(get_db)
):
    pb = await db.get(EsOpsPlaybook, pb_id)
    if pb is None:
        raise HTTPException(status_code=404, detail="剧本不存在")
    await db.delete(pb)
    await db.commit()
    await record_audit(db, actor=principal.username, action="delete_playbook", resource_type="es_ops_playbook", resource_id=pb_id)
    return {"ok": True}


class UnifiedImportBody(BaseModel):
    payload: Any = Field(description="V1 或 V2 单个剧本对象、剧本数组，或 {playbooks: [...]}")
    datasource_override: str = Field(default="", max_length=128)


@router.post("/playbooks/import")
async def import_playbooks_unified(
    body: UnifiedImportBody,
    principal: Principal = Depends(require_perm("es_ops:manage")),
    db: AsyncSession = Depends(get_db),
):
    raw = body.payload
    if isinstance(raw, dict) and isinstance(raw.get("playbooks"), list):
        raw_items = raw["playbooks"]
    elif isinstance(raw, list):
        raw_items = raw
    elif isinstance(raw, dict):
        raw_items = [raw]
    else:
        raise HTTPException(status_code=422, detail="无效的剧本 JSON：请提供单个剧本对象或剧本数组")
    if not raw_items or len(raw_items) > 100:
        raise HTTPException(status_code=422, detail="单次导入需包含 1~100 个剧本")

    ds_override = body.datasource_override.strip()
    imported: list[dict[str, Any]] = []

    for idx, item in enumerate(raw_items, start=1):
        if not isinstance(item, dict):
            raise HTTPException(status_code=422, detail=f"第 {idx} 项不是有效的 JSON 对象")
        if isinstance(item.get("graph"), dict) and isinstance(item["graph"].get("nodes"), list):
            detected = "v2"
            pb_id = str(item.get("id") or item.get("playbook_id") or "").strip()
            name = str(item.get("name") or pb_id).strip()
            if not pb_id:
                raise HTTPException(status_code=422, detail=f"第 {idx} 个 V2 剧本缺少 id")
            graph = PlaybookGraph.model_validate(item["graph"])
            meta = {
                "name": name, "description": str(item.get("description") or ""),
                "business_system": str(item.get("business_system") or "").strip(),
                "sample_complaints": [str(s).strip() for s in (item.get("sample_complaints") or []) if str(s).strip()][:8],
                "exclude_when": str(item.get("exclude_when") or "").strip(),
                "probe_enabled": bool(item.get("probe_enabled", True)),
                "tags": [str(t).strip() for t in (item.get("tags") or []) if str(t).strip()],
                "enabled": bool(item.get("enabled", True)),
            }
        elif isinstance(item.get("steps"), list):
            detected = "v1"
            conv = import_v1_playbook(item)
            pb_id = conv["id"]
            graph = PlaybookGraph.model_validate(conv["graph"])
            meta = {
                "name": conv["name"], "description": conv["description"],
                "business_system": conv.get("business_system", ""),
                "sample_complaints": conv.get("sample_complaints", []),
                "exclude_when": conv.get("exclude_when", ""),
                "probe_enabled": bool(conv.get("probe_enabled", True)),
                "tags": conv.get("tags", []),
                "enabled": bool(conv.get("enabled", True)),
            }
        else:
            raise HTTPException(status_code=422, detail=f"第 {idx} 项无法识别为 V1(steps) 或 V2(graph.nodes) 剧本")

        if ds_override:
            for nd in graph.nodes:
                if nd.type == "query":
                    nd.config = {**(nd.config or {}), "datasource": ds_override}

        issues = validate_graph(graph) + assert_valid_handles(graph)
        if issues:
            raise HTTPException(status_code=422, detail=f"剧本 `{pb_id}` 校验失败：{'；'.join(issues)}")
        compiled = compile_routing_profile(graph)
        existing = await db.get(EsOpsPlaybook, pb_id)
        if existing is None:
            existing = EsOpsPlaybook(id=pb_id, routing_profile=compiled, graph=graph.model_dump(), updated_by=principal.username, **meta)
            db.add(existing)
        else:
            for k, v in meta.items():
                setattr(existing, k, v)
            existing.graph = graph.model_dump()
            existing.routing_profile = compiled
            existing.version += 1
            existing.updated_by = principal.username
        await db.flush()
        imported.append({"id": pb_id, "name": existing.name, "version": existing.version, "detected_format": detected, "node_count": len(graph.nodes)})

    await db.commit()
    await record_audit(
        db, actor=principal.username, action="import_playbooks",
        resource_type="es_ops_playbook", resource_id=",".join(x["id"] for x in imported)[:120],
        detail={"count": len(imported), "datasource_override": ds_override},
    )
    return {"count": len(imported), "imported": imported}


@router.post("/playbooks/{pb_id}/run")
async def run_playbook_endpoint(
    pb_id: str,
    body: PlaybookRunBody,
    request: Request,
    principal: Principal = Depends(require_perm("es_ops:use", "es_ops:manage")),
    db: AsyncSession = Depends(get_db),
):
    if body.graph is not None and not principal.has_any_perm("es_ops:manage"):
        raise HTTPException(status_code=403, detail="自定义图试跑需要 es_ops:manage 权限")
    pb = await db.get(EsOpsPlaybook, pb_id)
    if pb is None:
        raise HTTPException(status_code=404, detail="剧本不存在")
    _, _, query_exec, llm_exec, mapping_lookup = await _build_es_ops_runtime(
        db, request.app.state, username=principal.username, role=principal.role, turn_id="manual",
    )
    graph = body.graph if body.graph is not None else PlaybookGraph.model_validate(pb.graph or {})
    try:
        res = await run_dag(
            graph, inputs={"complaint_text": body.complaint_text, **body.inputs},
            query_executor=query_exec, llm_executor=llm_exec, mapping_lookup=mapping_lookup,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {
        "status": res.status, "total_ms": res.total_ms, "final_report": res.final_report,
        "vars": res.state.vars, "nodes": res.state.nodes, "traces": [t.to_dict() for t in res.traces],
    }


@router.post("/datasources/{ds_id}/test")
async def test_es_datasource(ds_id: str, request: Request, _: Principal = Depends(require_admin()), db: AsyncSession = Depends(get_db)):
    ds = await db.get(Datasource, ds_id)
    if ds is None:
        raise HTTPException(status_code=404, detail="数据源不存在")
    if ds.kind == "elasticsearch":
        es = ReadOnlyESClient(ds.id, ds.endpoint, username=ds.username, secret=request.app.state.secret_box.decrypt(ds.encrypted_secret), verify_tls=bool((ds.options or {}).get("verify_tls", True)))
        try:
            return await es.ping()
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "detail": f"{type(exc).__name__}: {str(exc)[:180]}"}
    return {"ok": True, "detail": f"{ds.kind} 配置已保存"}


@router.post("/triage/simulate")
async def simulate_triage_endpoint(
    body: TriageRequestBody,
    request: Request,
    principal: Principal = Depends(require_perm("es_ops:use", "es_ops:manage")),
    db: AsyncSession = Depends(get_db),
):
    ctx, profiles, qexec, llm_exec, mapping_lookup = await _build_es_ops_runtime(
        db, request.app.state, username=principal.username, role=principal.role, turn_id="studio_sim",
    )
    return await run_triage(
        db, complaint_text=body.complaint_text, inputs=body.inputs, query_executor=qexec,
        llm_client=ctx.llm_client, fast_profile=profiles.get("fast"), llm_executor=llm_exec,
        mapping_lookup=mapping_lookup,
        explicit_playbook_id=body.explicit_playbook_id, allow_first_hop_probe=body.allow_first_hop_probe,
        probe_timeout_seconds=body.probe_timeout_seconds, prefer_error_probe=body.prefer_error_probe,
        dry_run_routing_only=body.dry_run_routing_only, channel="studio", actor=principal.username, persist_run=False,
    )
