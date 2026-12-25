"""Chat Sessions CRUD, SSE Streaming Endpoint, and Redis Turn Cancellation API."""
from __future__ import annotations

import asyncio
import logging
import secrets
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.events import SSEEvent
from app.agent_sdk.llm import extract_http_error_detail
from app.agent_sdk.runner import AgentRunResult
from app.auth.service import Principal, get_current_user, get_db
from app.coordinator.capabilities_service import (
    mark_user_guide_step_by_username,
    record_user_chat_turn,
    snapshot_user_onboarding_floor,
)
from app.coordinator.chat_history import (
    build_llm_history,
    load_session_messages,
    next_message_seq,
    order_chat_messages,
)
from app.coordinator.context_facts import extract_turn_facts
from app.coordinator.orchestrator import DomainContext
from app.db.models import ChatMessage, ChatSession
from app.domains.knowledge import chat as knowledge
from app.domains.knowledge.service import EntryInput
from app.domains.knowledge.tools import requests_draft
from app.infra.crypto import redact_text
from app.infra.settings_store import load_agents_config, load_llm_profiles

logger = logging.getLogger("devops_agent_v2.chat")
router = APIRouter(prefix="/api/v2/chat", tags=["chat"])
_SSE_KEEPALIVE_SECONDS = 10.0


class SessionCreate(BaseModel):
    title: str = Field(default="新会话", max_length=255)
    active_domain: str | None = None


class ChatStreamRequest(BaseModel):
    session_id: str | None = None
    message: str = Field(min_length=1, max_length=16_000)
    explicit_domain: str | None = None
    knowledge_draft: EntryInput | None = None


@router.get("/sessions")
async def list_sessions(principal: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)):
    rows = (
        await db.execute(
            select(ChatSession)
            .where(ChatSession.owner_username == principal.username)
            .order_by(ChatSession.updated_at.desc())
            .limit(50)
        )
    ).scalars().all()
    return [
        {
            "id": s.id, "title": s.title, "active_domain": s.active_domain,
            "created_at": s.created_at.isoformat(), "updated_at": s.updated_at.isoformat(),
        }
        for s in rows
    ]


@router.post("/sessions")
async def create_session(
    body: SessionCreate, principal: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    sess = ChatSession(owner_username=principal.username, title=body.title.strip() or "新会话", active_domain=body.active_domain)
    db.add(sess)
    await db.commit()
    await db.refresh(sess)
    return {"id": sess.id, "title": sess.title, "active_domain": sess.active_domain}


@router.get("/sessions/{session_id}")
async def get_session_detail(
    session_id: str,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    sess = await db.get(ChatSession, session_id)
    if sess is None or sess.owner_username != principal.username:
        raise HTTPException(status_code=404, detail="会话不存在")
    active_turn_id = await request.app.state.turn_manager.get_active_turn_id(session_id)
    msgs = order_chat_messages(await load_session_messages(db, session_id))
    return {
        "session": {"id": sess.id, "title": sess.title, "active_domain": sess.active_domain},
        "active_turn_id": active_turn_id,
        "messages": [
            {
                "id": m.id, "turn_id": m.turn_id, "role": m.role, "content": m.content,
                "thoughts": m.thoughts, "tool_events": m.tool_events, "cards": m.cards,
                "status": "interrupted" if (m.role == "assistant" and m.status == "running" and m.turn_id != active_turn_id) else m.status,
                "meta": m.meta, "created_at": m.created_at.isoformat(),
            }
            for m in msgs
        ],
    }


@router.get("/sessions/{session_id}/stream")
async def resume_session_stream(
    session_id: str,
    request: Request,
    turn_id: str | None = None,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    sess = await db.get(ChatSession, session_id)
    if sess is None or sess.owner_username != principal.username:
        raise HTTPException(status_code=404, detail="会话不存在")
    turn_manager = request.app.state.turn_manager
    req_turn = (turn_id or "").strip()
    if req_turn:
        owner_sid = await turn_manager.get_turn_session_id(req_turn)
        if owner_sid is not None and owner_sid != session_id:
            raise HTTPException(status_code=404, detail="对话轮次不存在")
        if owner_sid is None:
            msg_hit = (
                await db.execute(
                    select(ChatMessage.id).where(ChatMessage.session_id == session_id, ChatMessage.turn_id == req_turn).limit(1)
                )
            ).scalar_one_or_none()
            if msg_hit is None:
                raise HTTPException(status_code=404, detail="对话轮次不存在")
    target_turn = req_turn or await turn_manager.get_active_turn_id(session_id)
    if target_turn and await turn_manager.has_turn_stream(target_turn):
        return StreamingResponse(
            turn_manager.subscribe(
                target_turn,
                keepalive_seconds=_SSE_KEEPALIVE_SECONDS,
                is_disconnected=request.is_disconnected,
            ),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    async def empty_done():
        yield SSEEvent(
            type="run.done",
            turn_id=target_turn or "",
            agent=sess.active_domain or "coordinator",
            data={"status": "completed", "session_id": session_id},
        ).to_wire()

    return StreamingResponse(
        empty_done(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.delete("/sessions/{session_id}")
async def delete_session(
    session_id: str, principal: Principal = Depends(get_current_user), db: AsyncSession = Depends(get_db)
):
    sess = await db.get(ChatSession, session_id)
    if sess is None or sess.owner_username != principal.username:
        raise HTTPException(status_code=404, detail="会话不存在")
    await snapshot_user_onboarding_floor(db, principal.username)
    await db.delete(sess)
    await db.commit()
    return {"ok": True}


@router.post("/cancel/{turn_id}")
async def cancel_turn(
    turn_id: str,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    sid = await request.app.state.turn_manager.get_turn_session_id(turn_id)
    if sid is None:
        sid = (
            await db.execute(select(ChatMessage.session_id).where(ChatMessage.turn_id == turn_id).limit(1))
        ).scalar_one_or_none()
    if sid is None:
        raise HTTPException(status_code=404, detail="对话轮次不存在")
    sess = await db.get(ChatSession, sid)
    if sess is None or (not principal.is_admin and sess.owner_username != principal.username):
        raise HTTPException(status_code=404, detail="对话轮次不存在")
    await request.app.state.redis_bus.request_cancel(turn_id)
    return {"ok": True, "turn_id": turn_id}


def _format_history_message(m: ChatMessage, saved_ids: dict[str, str] | None = None) -> dict[str, str]:
    text = m.content or ""
    if m.role == "assistant" and text == knowledge.CONFIRM:
        text = "已说明文字回复不会保存知识，实际状态以原卡片为准。"
    if m.role == "assistant" and isinstance(m.cards, list) and m.cards:
        refs: list[str] = []
        for c in m.cards:
            if not isinstance(c, dict):
                continue
            kind = c.get("kind")
            payload = c.get("payload") if isinstance(c.get("payload"), dict) else {}
            if kind == "rule_table":
                for idx, it in enumerate((payload.get("items") or [])[:8], start=1):
                    if isinstance(it, dict) and it.get("id"):
                        refs.append(
                            f"#{idx} rule_id={it['id']} | 标题={it.get('alert_subject') or it.get('name') or ''} | path={it.get('path') or ''}"
                        )
            elif kind == "diff_proposal" and (payload.get("rule_id") or payload.get("relative_path")):
                refs.append(
                    f"preview rule_id={payload.get('rule_id') or ''} | path={payload.get('relative_path') or ''} | action={payload.get('action') or ''}"
                )
            elif kind == "batch_diff_proposal":
                for item in (payload.get("items") or [])[:20]:
                    if isinstance(item, dict):
                        refs.append(
                            f"batch path={item.get('relative_path') or item.get('path') or ''} | "
                            f"approval_id={item.get('approval_id') or payload.get('approval_id') or ''}"
                        )
            elif kind in ("host_ops_result", "host_ops_preview"):
                targets = ",".join(ip for ip in (payload.get("targets") or [])[:50] if isinstance(ip, str))
                if kind == "host_ops_result":
                    ok = payload.get("succeeded_targets", 0)
                    total = payload.get("total_targets", len(payload.get("targets") or []))
                    failed = payload.get("failed_targets", total - ok if isinstance(total, int) and isinstance(ok, int) else "?")
                    refs.append(
                        f"host_ops_result 动作={payload.get('action_name') or payload.get('action_id')} | "
                        f"targets={targets} | 成功={ok} | 失败={failed}"
                    )
                else:
                    refs.append(
                        f"host_ops_preview operation_id={payload.get('operation_id') or payload.get('id') or ''} | "
                        f"approval_id={payload.get('approval_id') or ''} | targets={targets}"
                    )
            elif kind == "playbook_select":
                for idx, it in enumerate((payload.get("candidates") or [])[:4], start=1):
                    if isinstance(it, dict) and it.get("playbook_id"):
                        refs.append(
                            f"#{idx} playbook_id={it['playbook_id']} | 名称={it.get('name') or ''} | 探针命中={it.get('probe_hit_count', '-')}"
                        )
            elif kind == "need_input" and payload.get("playbook_id"):
                miss = ",".join(str(m.get("key") or "") for m in (payload.get("missing_params") or []) if isinstance(m, dict))
                refs.append(
                    f"need_input playbook_id={payload.get('playbook_id')} | 缺参={miss}"
                )
            elif kind == "knowledge_draft":
                if m.status and m.status != "completed":
                    continue
                saved = payload.get("saved_entry_id") or (saved_ids or {}).get(m.turn_id)
                state = "已入库，无需再次确认" if saved else "待确认，仅可点击卡片按钮入库"
                if saved or "入库" in text:
                    text = "知识已入库。" if saved else knowledge.INTRO
                refs.append(
                    redact_text(
                        f"knowledge_draft {state} | 标题={payload.get('title', '')} | 范围={payload.get('scope', '')} "
                        f"| 分类={payload.get('category', '')}"
                    )[:300]
                )
            elif kind == "playbook_draft" and payload.get("playbook_id"):
                nd_list = ",".join(f"{n.get('id')}({n.get('type')})" for n in (payload.get("nodes") or []) if isinstance(n, dict))
                refs.append(
                    f"playbook_draft playbook_id={payload.get('playbook_id')} | 名称={payload.get('name') or ''} | v{payload.get('version', 1)} | 已有节点=[{nd_list}]"
                )
            elif kind == "nginx_probe_result" and payload.get("id"):
                refs.append(
                    f"nginx_instance id={payload.get('id')} | 名称={payload.get('name') or ''} | nodes={payload.get('nodes') or []}"
                )
            elif kind == "nginx_change_preview" and payload.get("instance_id"):
                refs.append(
                    f"nginx_preview instance_id={payload.get('instance_id')} | digest={payload.get('preview_digest') or ''}"
                )
        if refs:
            text = f"{text}\n\n[上轮展示卡片实体引用]\n" + "\n".join(refs)
    return {"role": m.role, "content": text}


def _format_stream_error(exc: Exception, llm_profiles: dict[str, Any]) -> str:
    exc_name = type(exc).__name__
    ep = (llm_profiles.get("reasoning") or llm_profiles.get("fast") or {}).get("base_url") or ""
    if exc_name in {"ConnectError", "ConnectTimeout"}:
        return f"大模型服务无法连接（当前模型地址 `{ep}` 未启动或网络不可达）：请前往「设置中心 → 双模型与编排预算」配置可用的 OpenAI 兼容模型地址与 API Key。"
    if "Timeout" in exc_name:
        return f"大模型服务响应超时（`{ep}`），请检查模型接口状态或适当调大超时预算。"
    if exc_name == "HTTPStatusError":
        code = getattr(getattr(exc, "response", None), "status_code", "")
        configured_keys = [
            str(p.get("api_key") or "")
            for p in llm_profiles.values()
            if isinstance(p, dict) and p.get("api_key")
        ]
        detail = extract_http_error_detail(exc, secrets_to_scrub=configured_keys)
        if code in {401, 403, 404}:
            suffix = f"（上游返回：{detail}）" if detail else ""
            return f"大模型接口返回 HTTP {code}，请前往「设置中心 → 双模型与编排预算」核对模型名称、地址与 API Key。{suffix}"
        detail_part = f"：{detail}" if detail else ""
        return f"大模型接口返回 HTTP {code}{detail_part}。请核对模型请求兼容参数，或前往「设置中心 → 双模型与编排预算」检查模型配置。"
    return f"执行异常 ({exc_name}): {str(exc)[:260]}"


@router.post("/stream")
async def stream_chat(
    body: ChatStreamRequest,
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
):
    if body.session_id:
        sess = await db.get(ChatSession, body.session_id)
        if sess is None or sess.owner_username != principal.username:
            raise HTTPException(status_code=404, detail="会话不存在")
    else:
        title = body.message.strip().splitlines()[0][:48] or "新会话"
        sess = ChatSession(owner_username=principal.username, title=title, active_domain=body.explicit_domain)
        db.add(sess)
        await db.commit()
        await db.refresh(sess)

    prev_msgs = order_chat_messages(await load_session_messages(db, sess.id))
    saved_ids = await knowledge.legacy_saved_ids(db, prev_msgs, principal.username)
    history = build_llm_history(
        prev_msgs, format_message=lambda m: _format_history_message(m, saved_ids), max_messages=14
    )
    reply, revision = knowledge.followup(prev_msgs, body.message, body.knowledge_draft, saved_ids)
    drafting = bool(revision) or (not reply and requests_draft(body.message))

    turn_id = f"trn_{secrets.token_hex(8)}"
    base_seq = await next_message_seq(db, sess.id)
    now = datetime.now(timezone.utc)
    user_msg = ChatMessage(
        session_id=sess.id, turn_id=turn_id, seq=base_seq + 1, role="user",
        content=body.message, created_at=now,
    )
    asst_msg = ChatMessage(
        session_id=sess.id, turn_id=turn_id, seq=base_seq + 2, role="assistant",
        content="", thoughts="", tool_events=[], cards=[], status="running",
        meta={"agent_id": body.explicit_domain or "coordinator"},
        created_at=now + timedelta(microseconds=1),
    )
    await record_user_chat_turn(db, principal.username)
    db.add(user_msg)
    db.add(asst_msg)
    if sess.title == "新会话":
        sess.title = body.message.strip().splitlines()[0][:48] or "新会话"
    await db.commit()
    await db.refresh(asst_msg)
    asst_msg_id = asst_msg.id

    llm_profiles = await load_llm_profiles(db, request.app.state.settings, request.app.state.secret_box)
    agents_config = await load_agents_config(db, request.app.state.settings)
    session_id = sess.id
    settings_obj = request.app.state.settings
    secret_box = request.app.state.secret_box
    coordinator = request.app.state.coordinator
    redis_bus = request.app.state.redis_bus
    turn_manager = request.app.state.turn_manager
    db_factory = request.app.state.db.session_factory
    active_domain, context_facts = sess.active_domain, sess.context_facts or {}
    raw_message = body.message
    explicit_domain = body.explicit_domain
    username, role, permissions = principal.username, principal.role, principal.permissions

    async def _run_turn(emit) -> None:
        started = time.perf_counter()
        result = AgentRunResult(agent_id=explicit_domain or "coordinator")
        await emit(SSEEvent(
            type="run.start", turn_id=turn_id, agent="coordinator",
            data={"session_id": session_id, "turn_id": turn_id, "explicit_domain": explicit_domain},
        ).to_wire())
        try:
            if reply:
                result.agent_id = explicit_domain or active_domain or "coordinator"
                result.final_text = reply
                await emit(SSEEvent(type="message.delta", turn_id=turn_id, data={"delta": reply}).to_wire())
                return
            async with db_factory() as run_db:
                ctx = DomainContext(
                    db=run_db, settings=settings_obj, secret_box=secret_box,
                    redis_bus=redis_bus, username=username, role=role,
                    session_id=session_id, turn_id=turn_id,
                    llm_client=coordinator.llm_client, llm_profiles=llm_profiles,
                    raw_user_message=raw_message, permissions=permissions,
                    knowledge_draft=revision,
                    db_factory=db_factory, active_domain=active_domain, context_facts=context_facts,
                )
                domain = explicit_domain
                if revision and not domain and active_domain and coordinator.registry.get(active_domain):
                    domain = active_domain
                async for ev in coordinator.run_turn(
                    ctx=ctx, user_message=knowledge.revision_prompt(raw_message, revision) if revision else raw_message,
                    history=history, agents_config=agents_config, explicit_domain=domain, result_out=result,
                ):
                    if drafting:
                        # Deliver the explanation and card together after the turn is durable.
                        if ev.type == "message.delta" or (ev.type == "artifact.card" and ev.data.get("kind") == "knowledge_draft"):
                            continue
                        if ev.type == "plan.update":
                            ev.data["label"] = "正在更新知识草稿…" if revision else "正在整理知识草稿…"
                    await emit(ev.to_wire())
        except asyncio.CancelledError:
            result.status = "cancelled"
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("Chat turn %s failed (%s)", turn_id, type(exc).__name__)
            result.status = "error"
            err_msg = _format_stream_error(exc, llm_profiles)
            if drafting:
                result.final_text = err_msg
            else:
                result.final_text += f"\n\n{err_msg}"
                await emit(SSEEvent(type="message.delta", turn_id=turn_id, agent=result.agent_id, data={"delta": f"\n\n{err_msg}"}).to_wire())
        finally:
            redis_bus.clear_cancel_state(turn_id)
            latency_ms = round((time.perf_counter() - started) * 1000, 1)
            meta = result.metrics(latency_ms)
            try:
                async with db_factory() as save_db:
                    s_row = await save_db.get(ChatSession, session_id)
                    if s_row is not None:
                        draft_card = None
                        if drafting:
                            draft_card = await knowledge.finish_turn(save_db, session_id, result, revision)
                        row = await save_db.get(ChatMessage, asst_msg_id)
                        if row is None:
                            row = ChatMessage(session_id=session_id, turn_id=turn_id, role="assistant")
                            save_db.add(row)
                        row.content = result.final_text
                        row.thoughts = result.thoughts
                        row.tool_events = result.tool_events
                        row.cards = result.cards
                        row.status = result.status
                        row.meta = {"agent_id": result.agent_id, **meta}
                        s_row.active_domain = result.agent_id
                        s_row.context_facts = extract_turn_facts(
                            s_row.context_facts or {}, agent_id=result.agent_id, cards=result.cards,
                            tool_events=result.tool_events, status=result.status, domain_status=result.domain_status,
                        )
                        if result.status == "completed":
                            await mark_user_guide_step_by_username(save_db, username, "try_chat")
                        await save_db.commit()
                        if drafting:
                            if result.final_text:
                                await emit(SSEEvent(type="message.delta", turn_id=turn_id, agent=result.agent_id,
                                                    data={"delta": result.final_text}).to_wire())
                            if draft_card:
                                await emit(SSEEvent(type="artifact.card", turn_id=turn_id, agent=result.agent_id,
                                                    data=draft_card).to_wire())
            finally:
                await emit(SSEEvent(
                    type="run.done", turn_id=turn_id, agent=result.agent_id,
                    data={"status": result.status, "session_id": session_id, **meta},
                ).to_wire())

    await turn_manager.start_turn(
        session_id=session_id, turn_id=turn_id, runner=_run_turn,
        turn_timeout_seconds=agents_config["turn_timeout_seconds"],
    )
    return StreamingResponse(
        turn_manager.subscribe(turn_id, keepalive_seconds=_SSE_KEEPALIVE_SECONDS, is_disconnected=request.is_disconnected),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
