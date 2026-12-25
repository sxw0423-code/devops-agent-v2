"""External read-only ES Ops Agent chat engine for HiAgent / workflow HTTP callers."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import secrets
import time
from typing import Any

from pydantic import BaseModel, Field, field_validator
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.llm import extract_http_error_detail
from app.agent_sdk.runner import AgentRunResult, AgentRunner, RunBudgets
from app.coordinator.chat_api import _format_history_message
from app.coordinator.chat_history import build_llm_history, load_session_messages, next_message_seq
from app.coordinator.orchestrator import DomainContext
from app.db.models import ChatMessage, ChatSession
from app.domains.es_ops.agent import create_external_es_ops_agent
from app.infra.settings_store import load_agents_config, load_llm_profiles

logger = logging.getLogger("devops_agent_v2.es_ops.external")


def normalize_optional_str(v: Any) -> str | None:
    if v is None:
        return None
    s = str(v).strip()
    if not s or s.lower() in {"null", "none", "undefined"}:
        return None
    return s


def normalize_inputs_dict(v: Any) -> dict[str, Any]:
    if v is None or v == "":
        return {}
    if isinstance(v, str):
        s = v.strip()
        if not s or s.lower() in {"null", "none", "undefined"}:
            return {}
        try:
            parsed = json.loads(s)
            if isinstance(parsed, dict):
                v = parsed
            else:
                return {}
        except json.JSONDecodeError:
            return {}
    if not isinstance(v, dict):
        return {}
    out: dict[str, Any] = {}
    for k, val in v.items():
        ks = str(k).strip()
        if not ks or val is None:
            continue
        if isinstance(val, str):
            vs = val.strip()
            if not vs or vs.lower() in {"null", "none", "undefined"}:
                continue
            out[ks] = vs
        else:
            out[ks] = val
    return out


class ExternalEsOpsChatBody(BaseModel):
    message: str = Field(min_length=1, max_length=16_000, description="用户原始问题、客诉内容或补充参数")
    conversation_id: str | None = Field(default=None, max_length=128, description="上游会话 ID（传同一值自动延续多轮上下文；留空自动生成）")
    user_id: str | None = Field(default=None, max_length=128, description="可选终端用户标识，用于审计追踪")
    inputs: dict[str, Any] = Field(default_factory=dict, description="可选结构化补充参数（如 phone/order_id/invoice），支持 null 自动忽略")
    explicit_playbook_id: str | None = Field(default=None, max_length=80, description="可选显式指定排查剧本 ID")
    async_mode: bool = Field(default=False, description="是否异步执行；true 时立即返回 202 与 task_id，配合轮询接口取结果")
    include_details: bool = Field(default=False, description="是否返回 tool_events 与 cards 诊断明细（默认 false 保持响应精简）")
    timeout_seconds: float | None = Field(default=None, ge=10.0, le=300.0, description="可选单轮超时秒数上限")

    @field_validator("message", mode="before")
    @classmethod
    def _clean_message(cls, v: Any) -> str:
        s = str(v or "").strip()
        if not s:
            raise ValueError("message 不能为空")
        return s

    @field_validator("conversation_id", "user_id", "explicit_playbook_id", mode="before")
    @classmethod
    def _clean_opt_str(cls, v: Any) -> str | None:
        return normalize_optional_str(v)

    @field_validator("inputs", mode="before")
    @classmethod
    def _clean_inputs(cls, v: Any) -> dict[str, Any]:
        return normalize_inputs_dict(v)


def _external_session_id(api_key_id: str, conversation_id: str) -> str:
    digest = hashlib.sha256(f"{api_key_id}:{conversation_id}".encode("utf-8")).hexdigest()[:28]
    return f"ext_{digest}"


def _extract_triage_meta(cards: list[dict[str, Any]]) -> dict[str, Any]:
    """Extract normalized structured triage fields from emitted Agent cards."""
    meta: dict[str, Any] = {
        "triage_status": "none",
        "selected_playbook_id": "",
        "selected_playbook_name": "",
        "missing_param_groups": [],
        "required_rule": "",
        "candidates": [],
        "probe_resolved": False,
    }
    for c in cards or []:
        if not isinstance(c, dict):
            continue
        kind = str(c.get("kind") or "")
        payload = c.get("payload") if isinstance(c.get("payload"), dict) else {}
        if kind == "timeline_evidence":
            dag_st = str(payload.get("status") or "")
            meta["triage_status"] = "failed" if dag_st == "failed" else "resolved"
            meta["selected_playbook_id"] = str(payload.get("playbook_id") or "")
            title = str(c.get("title") or "")
            if "·" in title:
                meta["selected_playbook_name"] = title.split("·", 1)[1].split("（", 1)[0].strip()
            meta["probe_resolved"] = bool(payload.get("probe_resolved"))
            meta["missing_param_groups"] = []
            meta["required_rule"] = ""
            meta["candidates"] = []
        elif kind == "need_input":
            meta["triage_status"] = "need_input"
            meta["selected_playbook_id"] = str(payload.get("playbook_id") or "")
            meta["selected_playbook_name"] = str(payload.get("playbook_name") or "")
            meta["missing_param_groups"] = payload.get("missing_param_groups") or []
            meta["required_rule"] = str(payload.get("required_rule") or "")
        elif kind == "playbook_select":
            st = str(payload.get("status") or "ambiguous")
            meta["triage_status"] = st
            cands = payload.get("candidates") or []
            meta["candidates"] = [
                {
                    "playbook_id": str(it.get("playbook_id") or ""),
                    "name": str(it.get("name") or ""),
                    "business_system": str(it.get("business_system") or ""),
                    "probe_hit_count": int(it.get("probe_hit_count") or 0),
                    "probe_error_hit": bool(it.get("probe_error_hit")),
                    "required_rule": str(it.get("required_rule") or ""),
                }
                for it in cands[:6]
                if isinstance(it, dict)
            ]
    return meta


def build_external_chat_payload(
    *,
    task_id: str,
    status: str,
    conversation_id: str,
    answer: str = "",
    triage_meta: dict[str, Any] | None = None,
    error: str = "",
    total_ms: float = 0.0,
    steps_used: int = 0,
    include_details: bool = False,
    tool_events: list[dict[str, Any]] | None = None,
    cards: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    tm = triage_meta or {}
    out: dict[str, Any] = {
        "task_id": task_id,
        "status": status,
        "answer": answer,
        "conversation_id": conversation_id,
        "triage_status": str(tm.get("triage_status") or "none"),
        "selected_playbook_id": str(tm.get("selected_playbook_id") or ""),
        "selected_playbook_name": str(tm.get("selected_playbook_name") or ""),
        "probe_resolved": bool(tm.get("probe_resolved", False)),
        "missing_param_groups": tm.get("missing_param_groups") or [],
        "required_rule": str(tm.get("required_rule") or ""),
        "candidates": tm.get("candidates") or [],
        "error": error,
        "steps_used": steps_used,
        "total_ms": total_ms,
    }
    if include_details:
        out["tool_events"] = tool_events or []
        out["cards"] = cards or []
    return out


def _build_effective_message(body: ExternalEsOpsChatBody) -> str:
    msg = body.message
    if body.inputs:
        kv_text = json.dumps(body.inputs, ensure_ascii=False)
        msg = f"{msg}\n[结构化补充参数] {kv_text}"
    if body.explicit_playbook_id:
        return f"请使用剧本「{body.explicit_playbook_id}」(playbook_id={body.explicit_playbook_id})执行以下客诉排查：{msg}"
    return msg


async def run_external_es_ops_chat(
    *,
    db: AsyncSession,
    app_state: Any,
    api_key_id: str,
    api_key_name: str,
    body: ExternalEsOpsChatBody,
    task_id: str,
) -> dict[str, Any]:
    """Execute one turn of the hardened read-only ES Ops agent with persistent session memory."""
    started = time.perf_counter()
    conversation_id = body.conversation_id or f"conv_{secrets.token_hex(8)}"
    session_id = _external_session_id(api_key_id, conversation_id)
    owner = f"apikey:{api_key_id}"
    actor = f"apikey:{api_key_name}" + (f":{body.user_id}" if body.user_id else "")

    sess = await db.get(ChatSession, session_id)
    if sess is None:
        title = body.message.splitlines()[0][:48] or "HiAgent 会话"
        sess = ChatSession(id=session_id, owner_username=owner, title=title, active_domain="es_ops")
        db.add(sess)
        await db.commit()
        await db.refresh(sess)

    prev_msgs = await load_session_messages(db, session_id)
    history = build_llm_history(prev_msgs, format_message=_format_history_message, max_messages=14)

    effective_msg = _build_effective_message(body)
    turn_id = task_id
    base_seq = await next_message_seq(db, session_id)
    now = datetime.now(timezone.utc)
    user_msg = ChatMessage(
        session_id=session_id, turn_id=turn_id, seq=base_seq + 1,
        role="user", content=effective_msg, created_at=now,
    )
    asst_msg = ChatMessage(
        session_id=session_id, turn_id=turn_id, seq=base_seq + 2,
        role="assistant", content="", thoughts="", tool_events=[], cards=[],
        status="running", meta={"channel": "api_v1_chat"},
        created_at=now + timedelta(microseconds=1),
    )
    db.add(user_msg)
    db.add(asst_msg)
    await db.commit()
    await db.refresh(asst_msg)
    asst_msg_id = asst_msg.id

    llm_profiles = await load_llm_profiles(db, app_state.settings, app_state.secret_box)
    agents_config = await load_agents_config(db, app_state.settings)
    spec = create_external_es_ops_agent()
    profile = llm_profiles.get(spec.default_profile) or llm_profiles.get("reasoning") or llm_profiles.get("fast") or {}
    turn_timeout = int(body.timeout_seconds) if body.timeout_seconds else int(agents_config.get("turn_timeout_seconds", 180))
    budgets = RunBudgets(
        max_total_tokens=int(agents_config.get("max_total_tokens", 0)),
        max_steps=min(int(agents_config.get("max_steps", 10)), 8),
        tool_timeout_seconds=int(agents_config.get("tool_timeout_seconds", 45)),
        turn_timeout_seconds=turn_timeout,
        context_char_budget=int(agents_config.get("context_char_budget", 160_000)),
    )
    result = AgentRunResult(agent_id="es_ops")
    error_text = ""
    redis_bus = app_state.redis_bus
    try:
        ctx = DomainContext(
            db=db, settings=app_state.settings, secret_box=app_state.secret_box,
            redis_bus=redis_bus, username=actor, role="operator",
            session_id=session_id, turn_id=turn_id,
            llm_client=app_state.coordinator.llm_client, llm_profiles=llm_profiles,
            raw_user_message=effective_msg, permissions=("es_ops:use",),
            query_executor_override=getattr(app_state, "es_ops_query_executor", None),
        )
        runner = AgentRunner(llm_client=app_state.coordinator.llm_client)
        async for _ in runner.stream_agent(
            spec=spec, profile=profile, history=history, user_message=effective_msg,
            tool_ctx=ctx, turn_id=turn_id, redis_bus=redis_bus, budgets=budgets, result_out=result,
        ):
            pass
    except Exception as exc:  # noqa: BLE001
        logger.exception("External ES Ops chat %s failed (%s)", task_id, type(exc).__name__)
        result.status = "error"
        if type(exc).__name__ == "HTTPStatusError":
            keys = [str(p.get("api_key") or "") for p in llm_profiles.values() if isinstance(p, dict) and p.get("api_key")]
            detail = extract_http_error_detail(exc, secrets_to_scrub=keys)
            error_text = f"上游大模型调用失败: {detail or str(exc)[:200]}"
        else:
            error_text = f"{type(exc).__name__}: {str(exc)[:240]}"
    except BaseException:
        result.status = "cancelled"
        latency_ms = round((time.perf_counter() - started) * 1000, 1)
        db_factory = getattr(getattr(app_state, "db", None), "session_factory", None)
        if db_factory is not None:
            try:
                async with db_factory() as save_db:
                    row = await save_db.get(ChatMessage, asst_msg_id)
                    if row is not None:
                        row.status = "cancelled"
                        row.meta = {"channel": "api_v1_chat", **result.metrics(latency_ms)}
                        await save_db.commit()
            except Exception:  # noqa: BLE001
                logger.warning("Failed to mark cancelled assistant message %s", asst_msg_id)
        raise
    finally:
        redis_bus.clear_cancel_state(turn_id)

    latency_ms = round((time.perf_counter() - started) * 1000, 1)
    triage_meta = _extract_triage_meta(result.cards)
    if triage_meta["triage_status"] == "none" and any(e.get("name") == "triage_complaint" for e in result.tool_events):
        triage_meta["triage_status"] = "unsupported_scenario"
    final_status = "failed" if result.status == "error" else "completed"

    row = await db.get(ChatMessage, asst_msg_id)
    if row is None:
        row = ChatMessage(
            session_id=session_id, turn_id=turn_id, seq=base_seq + 2, role="assistant",
        )
        db.add(row)
    row.content = result.final_text
    row.thoughts = result.thoughts
    row.tool_events = result.tool_events
    row.cards = result.cards
    row.status = result.status
    row.meta = {"channel": "api_v1_chat", **result.metrics(latency_ms)}
    await db.commit()

    return build_external_chat_payload(
        task_id=task_id, status=final_status, conversation_id=conversation_id,
        answer=(result.final_text or "").strip(), triage_meta=triage_meta,
        error=error_text, total_ms=latency_ms, steps_used=result.steps_used,
        include_details=body.include_details, tool_events=result.tool_events, cards=result.cards,
    )
