"""ES Ops Machine API (/api/v1) and shared runtime/task helpers."""
from __future__ import annotations

import asyncio
import logging
import secrets
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import get_db, require_api_key
from app.coordinator.orchestrator import DomainContext
from app.db.models import ApiKey, EsOpsPlaybook, EsOpsTriageRun
from app.domains.es_ops.agent import build_dag_llm_executor, build_mapping_lookup, build_query_executor
from app.domains.es_ops.dag_engine import PlaybookGraph, run_dag
from app.domains.es_ops.external_chat import (
    ExternalEsOpsChatBody,
    build_external_chat_payload,
    normalize_inputs_dict,
    normalize_optional_str,
    run_external_es_ops_chat,
)
from app.domains.es_ops.profile_compiler import (
    ensure_routing_profile,
    format_required_groups_text,
    redact_complaint_text,
)
from app.domains.es_ops.triage_engine import run_triage
from app.infra.audit import record_audit
from app.infra.settings_store import load_llm_profiles

logger = logging.getLogger("devops_agent_v2.es_ops.v1_api")
v1_router = APIRouter(prefix="/api/v1", tags=["machine-api-v1"])
_BG_TASKS: set[asyncio.Task[Any]] = set()
_BG_SEM = asyncio.Semaphore(16)
_V1_STALE_AFTER_SECONDS = 600


def _spawn_bg_task(coro: Any) -> asyncio.Task[Any]:
    async def _bounded() -> Any:
        async with _BG_SEM:
            return await coro

    task = asyncio.create_task(_bounded())
    _BG_TASKS.add(task)
    task.add_done_callback(_BG_TASKS.discard)
    return task


async def shutdown_v1_tasks() -> None:
    tasks = list(_BG_TASKS)
    for t in tasks:
        t.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


async def _build_es_ops_runtime(
    db: AsyncSession,
    app_state: Any,
    *,
    username: str,
    role: str,
    turn_id: str,
    profiles: dict[str, dict[str, Any]] | None = None,
    override_qexec: Any = None,
) -> tuple[DomainContext, dict[str, dict[str, Any]], Any, Any, Any]:
    prof = profiles if profiles is not None else await load_llm_profiles(db, app_state.settings, app_state.secret_box)
    ctx = DomainContext(
        db=db, settings=app_state.settings, secret_box=app_state.secret_box,
        redis_bus=app_state.redis_bus, username=username, role=role,
        session_id="", turn_id=turn_id, llm_client=app_state.coordinator.llm_client, llm_profiles=prof,
    )
    qexec = override_qexec or getattr(app_state, "es_ops_query_executor", None) or await build_query_executor(ctx)
    llm_exec = build_dag_llm_executor(ctx.llm_client, prof)
    mapping_lookup = await build_mapping_lookup(db)
    return ctx, prof, qexec, llm_exec, mapping_lookup


class PlaybookRunBody(BaseModel):
    complaint_text: str = Field(default="", max_length=16_000, description="客诉原文")
    inputs: dict[str, Any] = Field(default_factory=dict, description="结构化入参字典（传 null 自动视为空对象）")
    graph: PlaybookGraph | None = None

    @field_validator("inputs", mode="before")
    @classmethod
    def _clean_inputs(cls, v: Any) -> dict[str, Any]:
        return normalize_inputs_dict(v)


class TriageRequestBody(BaseModel):
    complaint_text: str = Field(min_length=1, max_length=16_000, description="客诉原文或排查线索")
    inputs: dict[str, Any] = Field(default_factory=dict, description="可选结构化参数字典（支持 null 自动忽略）")
    explicit_playbook_id: str | None = Field(default=None, description="可选显式指定排查剧本 ID（空串自动忽略）")
    allow_first_hop_probe: bool = Field(default=True, description="多剧本撞车时是否执行并发首跳只读探针消歧")
    probe_timeout_seconds: float = Field(default=30.0, ge=5.0, le=120.0, description="首跳只读探针超时秒数")
    prefer_error_probe: bool = Field(default=True, description="多剧本探针均有命中时优先选择含异常日志的剧本")
    async_mode: bool = Field(default=False, description="是否异步执行；true 返回 202 与 triage_run_id 供轮询")
    dry_run_routing_only: bool = Field(default=False, description="仅演练路由不实际执行 DAG")
    include_traces: bool = Field(default=True, description="是否返回节点 traces/timeline 诊断明细；HiAgent 可设 false 瘦身")

    @field_validator("complaint_text", mode="before")
    @classmethod
    def _clean_complaint(cls, v: Any) -> str:
        s = str(v or "").strip()
        if not s:
            raise ValueError("complaint_text 不能为空")
        return s

    @field_validator("inputs", mode="before")
    @classmethod
    def _clean_inputs(cls, v: Any) -> dict[str, Any]:
        return normalize_inputs_dict(v)

    @field_validator("explicit_playbook_id", mode="before")
    @classmethod
    def _clean_pb_id(cls, v: Any) -> str | None:
        return normalize_optional_str(v)


def _normalize_triage_response(res: dict[str, Any], *, include_traces: bool = True) -> dict[str, Any]:
    """Guarantee flat, never-missing keys for workflow HTTP callers while preserving backwards compatibility."""
    out = dict(res)
    sel = out.get("selected_playbook") if isinstance(out.get("selected_playbook"), dict) else {}
    out.setdefault("report", "")
    out["selected_playbook_id"] = str(sel.get("id") or out.get("selected_playbook_id") or "")
    out["selected_playbook_name"] = str(sel.get("name") or out.get("selected_playbook_name") or "")
    err = str(out.get("error") or "")
    if not err and out.get("status") == "failed":
        failed_steps = [
            f"{s.get('node_id')}: {s.get('error')}"
            for s in (out.get("timeline") or [])
            if isinstance(s, dict) and s.get("status") == "failed" and s.get("error")
        ]
        err = "；".join(failed_steps[:3])
    out["error"] = err
    if not include_traces:
        out.pop("traces", None)
        out.pop("timeline", None)
        out.pop("vars", None)
    return out


@v1_router.post("/playbooks/{pb_id}/run")
async def machine_run_playbook(
    pb_id: str, body: PlaybookRunBody, request: Request, api_key: ApiKey = Depends(require_api_key), db: AsyncSession = Depends(get_db)
):
    allowed_scopes = set(api_key.scopes or [])
    if "es_ops:run" not in allowed_scopes and f"playbook:{pb_id}" not in allowed_scopes and "*" not in allowed_scopes:
        raise HTTPException(status_code=403, detail="当前 API Key 无权执行此剧本")
    pb = await db.get(EsOpsPlaybook, pb_id)
    if pb is None or not pb.enabled:
        raise HTTPException(status_code=404, detail="剧本不存在或未启用")
    _, _, qexec, llm_exec, mapping_lookup = await _build_es_ops_runtime(
        db, request.app.state, username=f"apikey:{api_key.name}", role="operator", turn_id="api_v1",
    )
    res = await run_dag(
        PlaybookGraph.model_validate(pb.graph or {}),
        inputs={"complaint_text": body.complaint_text, **body.inputs},
        query_executor=qexec, llm_executor=llm_exec, mapping_lookup=mapping_lookup,
    )
    await record_audit(db, actor=f"apikey:{api_key.name}", action="v1_run_playbook", resource_type="es_ops_playbook", resource_id=pb_id, status=res.status)
    return {"playbook_id": pb_id, "status": res.status, "total_ms": res.total_ms, "final_report": res.final_report, "vars": res.state.vars, "traces": [t.to_dict() for t in res.traces]}


@v1_router.post("/triage", summary="日志运维五阶段自动客诉分诊（支持同步/异步）")
async def machine_triage_endpoint(
    body: TriageRequestBody,
    request: Request,
    api_key: ApiKey = Depends(require_api_key),
    db: AsyncSession = Depends(get_db),
):
    allowed_scopes = set(api_key.scopes or [])
    if not ({"es_ops:triage", "es_ops:run", "*"} & allowed_scopes):
        raise HTTPException(status_code=403, detail="当前 API Key 无权调用自动分诊接口（需 es_ops:triage 或 es_ops:run）")
    actor = f"apikey:{api_key.name}"
    key_id = str(api_key.id)
    profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    base_path = request.app.state.settings.normalized_base_path

    if body.async_mode:
        rec = EsOpsTriageRun(
            channel="api_v1", actor=actor, status="running", mode="none",
            complaint_redacted=redact_complaint_text(body.complaint_text),
            result_payload={"status": "running", "report": "", "selected_playbook_id": "", "selected_playbook_name": "", "error": "", "_api_key_id": key_id},
        )
        db.add(rec)
        await db.commit()
        await db.refresh(rec)
        run_id = rec.id
        db_factory = request.app.state.db.session_factory
        override_qexec = getattr(request.app.state, "es_ops_query_executor", None)
        bg_timeout = max(float(request.app.state.settings.agent_turn_timeout_seconds), body.probe_timeout_seconds + 60.0)

        async def _bg() -> None:
            status_for_audit = "failed"
            try:
                async with db_factory() as bg_db:
                    ctx, _, qexec, llm_exec, mapping_lookup = await _build_es_ops_runtime(
                        bg_db, request.app.state, username=actor, role="operator", turn_id=run_id,
                        profiles=profiles, override_qexec=override_qexec,
                    )
                    res = await asyncio.wait_for(
                        run_triage(
                            bg_db, complaint_text=body.complaint_text, inputs=body.inputs, query_executor=qexec,
                            llm_client=ctx.llm_client, fast_profile=profiles.get("fast"), llm_executor=llm_exec,
                            mapping_lookup=mapping_lookup,
                            explicit_playbook_id=body.explicit_playbook_id, allow_first_hop_probe=body.allow_first_hop_probe,
                            probe_timeout_seconds=body.probe_timeout_seconds, prefer_error_probe=body.prefer_error_probe,
                            dry_run_routing_only=body.dry_run_routing_only, channel="api_v1", actor=actor,
                            persist_run=True, existing_run_id=run_id,
                        ),
                        timeout=bg_timeout,
                    )
                    status_for_audit = str(res.get("status") or "ok")
                    await record_audit(bg_db, actor=actor, action="v1_triage_async", resource_type="es_ops_triage", resource_id=run_id, status=status_for_audit)
            except Exception as exc:  # noqa: BLE001
                err_msg = f"后台分诊超时（>{int(bg_timeout)}s）" if isinstance(exc, asyncio.TimeoutError) else f"{type(exc).__name__}: {str(exc)[:240]}"
                logger.exception("Async triage %s failed: %s", run_id, err_msg)
                async with db_factory() as err_db:
                    row = await err_db.get(EsOpsTriageRun, run_id)
                    if row is not None:
                        row.status = "failed"
                        row.result_payload = {**_normalize_triage_response({"status": "failed", "error": err_msg}), "_api_key_id": key_id}
                        await err_db.commit()
                    await record_audit(err_db, actor=actor, action="v1_triage_async", resource_type="es_ops_triage", resource_id=run_id, status="failed", detail={"error": err_msg})

        _spawn_bg_task(_bg())
        return JSONResponse(status_code=202, content={"triage_run_id": run_id, "status": "running", "poll_url": f"{base_path}/api/v1/triage/{run_id}"})

    try:
        ctx, _, qexec, llm_exec, mapping_lookup = await _build_es_ops_runtime(
            db, request.app.state, username=actor, role="operator", turn_id="api_v1_triage", profiles=profiles,
        )
        res = await run_triage(
            db, complaint_text=body.complaint_text, inputs=body.inputs, query_executor=qexec,
            llm_client=ctx.llm_client, fast_profile=profiles.get("fast"), llm_executor=llm_exec,
            mapping_lookup=mapping_lookup,
            explicit_playbook_id=body.explicit_playbook_id, allow_first_hop_probe=body.allow_first_hop_probe,
            probe_timeout_seconds=body.probe_timeout_seconds, prefer_error_probe=body.prefer_error_probe,
            dry_run_routing_only=body.dry_run_routing_only, channel="api_v1", actor=actor, persist_run=True,
        )
    except Exception as exc:  # noqa: BLE001
        err_msg = f"{type(exc).__name__}: {str(exc)[:240]}"
        logger.exception("Sync triage failed: %s", err_msg)
        return JSONResponse(status_code=500, content=_normalize_triage_response({"status": "failed", "error": err_msg}, include_traces=body.include_traces))
    triage_run_id = str(res.get("triage_run_id") or "")
    if triage_run_id:
        run_row = await db.get(EsOpsTriageRun, triage_run_id)
        if run_row is not None:
            run_row.result_payload = {**(run_row.result_payload or {}), "_api_key_id": key_id}
            await db.commit()
    await record_audit(db, actor=actor, action="v1_triage", resource_type="es_ops_triage", resource_id=triage_run_id, status=str(res.get("status") or "ok"))
    return _normalize_triage_response(res, include_traces=body.include_traces)


async def recover_stale_v1_runs(
    db: AsyncSession, *, stale_after_seconds: int = _V1_STALE_AFTER_SECONDS, run_id: str | None = None,
) -> int:
    now = datetime.now(UTC)
    cutoff = now - timedelta(seconds=stale_after_seconds)
    stmt = select(EsOpsTriageRun.id, EsOpsTriageRun.channel, EsOpsTriageRun.result_payload).where(
        EsOpsTriageRun.channel.in_(("api_v1", "api_v1_chat")),
        EsOpsTriageRun.status == "running", EsOpsTriageRun.updated_at <= cutoff,
    )
    if run_id is not None:
        stmt = stmt.where(EsOpsTriageRun.id == run_id)
    rows = (await db.execute(stmt)).all()
    recovered = 0
    for row in rows:
        payload = {
            **(row.result_payload or {}), "status": "failed",
            "error": "异步任务执行进程异常中断或超时（>10分钟），请核实执行结果",
        }
        changed = await db.execute(
            update(EsOpsTriageRun).where(
                EsOpsTriageRun.id == row.id, EsOpsTriageRun.channel == row.channel,
                EsOpsTriageRun.status == "running", EsOpsTriageRun.updated_at <= cutoff,
            ).values(status="failed", result_payload=payload, updated_at=now)
            .execution_options(synchronize_session=False)
        )
        if changed.rowcount == 1:
            recovered += 1
    if rows:
        await db.commit()
    return recovered


async def _poll_v1_payload(db: AsyncSession, rec: EsOpsTriageRun) -> dict[str, Any]:
    if rec.status == "running":
        updated = rec.updated_at if rec.updated_at.tzinfo else rec.updated_at.replace(tzinfo=UTC)
        if updated <= datetime.now(UTC) - timedelta(seconds=_V1_STALE_AFTER_SECONDS):
            await recover_stale_v1_runs(db, run_id=rec.id)
            await db.refresh(rec)
    stored = dict(rec.result_payload or {})
    stored.pop("_api_key_id", None)
    return stored


@v1_router.get("/triage/{run_id}", summary="轮询异步客诉分诊结果")
async def get_machine_triage_run(
    run_id: str,
    include_traces: bool = True,
    api_key: ApiKey = Depends(require_api_key),
    db: AsyncSession = Depends(get_db),
):
    allowed_scopes = set(api_key.scopes or [])
    if not ({"es_ops:triage", "es_ops:run", "*"} & allowed_scopes):
        raise HTTPException(status_code=403, detail="当前 API Key 无权查询分诊任务")
    rec = await db.get(EsOpsTriageRun, run_id)
    if rec is None or rec.channel != "api_v1":
        raise HTTPException(status_code=404, detail="分诊任务不存在")
    owner_key_id = (rec.result_payload or {}).get("_api_key_id")
    if owner_key_id != str(api_key.id):
        raise HTTPException(status_code=404, detail="分诊任务不存在")
    stored = await _poll_v1_payload(db, rec)
    merged = {"triage_run_id": rec.id, "status": rec.status, "mode": rec.mode, "total_ms": rec.total_ms, **stored}
    return _normalize_triage_response(merged, include_traces=include_traces)


@v1_router.get("/playbooks", summary="列出已启用的日志排查剧本目录与入参契约")
async def machine_list_playbooks(
    api_key: ApiKey = Depends(require_api_key),
    db: AsyncSession = Depends(get_db),
):
    allowed_scopes = set(api_key.scopes or [])
    if not ({"es_ops:chat", "es_ops:triage", "es_ops:run", "*"} & allowed_scopes):
        raise HTTPException(status_code=403, detail="当前 API Key 无权查询剧本目录")
    rows = (await db.execute(select(EsOpsPlaybook).where(EsOpsPlaybook.enabled.is_(True)).order_by(EsOpsPlaybook.updated_at.desc()))).scalars().all()
    items = []
    for p in rows:
        prof = ensure_routing_profile(p.graph or {}, p.routing_profile)
        req_groups = prof.get("required_input_groups") or []
        param_specs = prof.get("param_specs") or []
        items.append({
            "id": p.id, "name": p.name, "business_system": p.business_system or "",
            "description": p.description or "", "tags": p.tags or [],
            "required_input_groups": req_groups,
            "required_rule": format_required_groups_text(req_groups, param_specs),
            "probe_ready": bool(p.probe_enabled and (prof.get("entry_probe_plan") or {}).get("probe_ready")),
        })
    return {"count": len(items), "playbooks": items}


@v1_router.post("/es-ops/chat", summary="对外日志运维智能体对话接口（只读安全裁剪，支持多轮与同步/异步）")
async def machine_es_ops_chat(
    body: ExternalEsOpsChatBody,
    request: Request,
    api_key: ApiKey = Depends(require_api_key),
    db: AsyncSession = Depends(get_db),
):
    allowed_scopes = set(api_key.scopes or [])
    if not ({"es_ops:chat", "es_ops:triage", "es_ops:run", "*"} & allowed_scopes):
        raise HTTPException(status_code=403, detail="当前 API Key 无权调用日志运维智能体对话接口（需 es_ops:chat / es_ops:triage / es_ops:run）")
    key_id = str(api_key.id)
    key_name = str(api_key.name)
    actor = f"apikey:{key_name}"
    task_id = f"cht_{secrets.token_hex(12)}"
    conversation_id = body.conversation_id or f"conv_{secrets.token_hex(8)}"
    body_eff = body.model_copy(update={"conversation_id": conversation_id})
    base_path = request.app.state.settings.normalized_base_path

    if body.async_mode:
        init_payload = build_external_chat_payload(task_id=task_id, status="running", conversation_id=conversation_id)
        rec = EsOpsTriageRun(
            id=task_id, channel="api_v1_chat", actor=actor, status="running", mode="agent",
            complaint_redacted=redact_complaint_text(body.message),
            result_payload={**init_payload, "_api_key_id": key_id},
        )
        db.add(rec)
        await db.commit()
        db_factory = request.app.state.db.session_factory
        bg_timeout = float(body.timeout_seconds or request.app.state.settings.agent_turn_timeout_seconds) + 15.0

        async def _bg_chat() -> None:
            try:
                async with db_factory() as bg_db:
                    out = await asyncio.wait_for(
                        run_external_es_ops_chat(
                            db=bg_db, app_state=request.app.state,
                            api_key_id=key_id, api_key_name=key_name,
                            body=body_eff, task_id=task_id,
                        ),
                        timeout=bg_timeout,
                    )
                    row = await bg_db.get(EsOpsTriageRun, task_id)
                    if row is not None:
                        row.status = out["status"]
                        row.selected_playbook_id = out.get("selected_playbook_id") or None
                        row.probe_resolved = bool(out.get("probe_resolved"))
                        row.total_ms = int(out.get("total_ms") or 0)
                        row.result_payload = {**out, "_api_key_id": key_id}
                        await bg_db.commit()
                    await record_audit(bg_db, actor=actor, action="v1_es_ops_chat_async", resource_type="es_ops_chat", resource_id=task_id, status=out["status"])
            except Exception as exc:  # noqa: BLE001
                err_msg = f"智能体对话超时（>{int(bg_timeout)}s）" if isinstance(exc, asyncio.TimeoutError) else f"{type(exc).__name__}: {str(exc)[:240]}"
                logger.exception("Async external chat %s failed: %s", task_id, err_msg)
                async with db_factory() as err_db:
                    fail_payload = build_external_chat_payload(task_id=task_id, status="failed", conversation_id=conversation_id, error=err_msg)
                    row = await err_db.get(EsOpsTriageRun, task_id)
                    if row is not None:
                        row.status = "failed"
                        row.result_payload = {**fail_payload, "_api_key_id": key_id}
                        await err_db.commit()
                    await record_audit(err_db, actor=actor, action="v1_es_ops_chat_async", resource_type="es_ops_chat", resource_id=task_id, status="failed", detail={"error": err_msg})

        _spawn_bg_task(_bg_chat())
        return JSONResponse(status_code=202, content={"task_id": task_id, "status": "running", "conversation_id": conversation_id, "poll_url": f"{base_path}/api/v1/es-ops/chat/{task_id}"})

    out = await run_external_es_ops_chat(
        db=db, app_state=request.app.state,
        api_key_id=key_id, api_key_name=key_name,
        body=body_eff, task_id=task_id,
    )
    await record_audit(db, actor=actor, action="v1_es_ops_chat", resource_type="es_ops_chat", resource_id=task_id, status=out["status"], detail={"triage_status": out["triage_status"], "playbook_id": out["selected_playbook_id"]})
    return out


@v1_router.get("/es-ops/chat/{task_id}", summary="轮询对外日志运维智能体异步对话结果")
async def get_machine_es_ops_chat(
    task_id: str,
    include_details: bool = False,
    api_key: ApiKey = Depends(require_api_key),
    db: AsyncSession = Depends(get_db),
):
    allowed_scopes = set(api_key.scopes or [])
    if not ({"es_ops:chat", "es_ops:triage", "es_ops:run", "*"} & allowed_scopes):
        raise HTTPException(status_code=403, detail="当前 API Key 无权查询智能体对话任务")
    rec = await db.get(EsOpsTriageRun, task_id)
    if rec is None or rec.channel != "api_v1_chat":
        raise HTTPException(status_code=404, detail="对话任务不存在")
    owner_key_id = (rec.result_payload or {}).get("_api_key_id")
    if owner_key_id and owner_key_id != api_key.id:
        raise HTTPException(status_code=404, detail="对话任务不存在")
    stored = await _poll_v1_payload(db, rec)
    if not include_details:
        stored.pop("tool_events", None)
        stored.pop("cards", None)
    stored.setdefault("task_id", rec.id)
    stored["status"] = rec.status
    return stored
