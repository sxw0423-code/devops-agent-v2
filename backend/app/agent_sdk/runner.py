"""Native Async Agent Runner with budgets, loop guard, self-healing validation, and Redis cancel."""
from __future__ import annotations

import asyncio
import json
import time
from collections.abc import AsyncIterator, Callable
from contextlib import nullcontext
from dataclasses import dataclass, field
from typing import Any

from app.agent_sdk.events import SSEEvent, card_event
from app.agent_sdk.llm import (
    LLMClientProtocol,
    LLMStreamChunk,
    LLMToolCall,
    OpenAICompatClient,
    normalize_usage,
)
from app.agent_sdk.tools import ToolOutput, ToolSpec, call_signature_hash
from app.coordinator.context_facts import format_context_facts_prompt
from app.infra.crypto import redact_sensitive
from app.infra.redis_bus import RedisBus


@dataclass
class RunBudgets:
    max_steps: int = 10
    tool_timeout_seconds: int = 45
    turn_timeout_seconds: int = 180
    context_char_budget: int = 160_000
    max_total_tokens: int = 0


@dataclass
class AgentSpec:
    id: str
    label: str
    system_prompt: str
    tools: list[ToolSpec]
    default_profile: str = "reasoning"
    readonly_only: bool = False


@dataclass
class AgentRunResult:
    agent_id: str
    final_text: str = ""
    thoughts: str = ""
    tool_events: list[dict[str, Any]] = field(default_factory=list)
    cards: list[dict[str, Any]] = field(default_factory=list)
    status: str = "completed"  # completed | cancelled | budget_reached | needs_approval | error
    steps_used: int = 0
    usage: dict[str, int] = field(default_factory=dict)
    domain_status: dict[str, str] = field(default_factory=dict)

    def metrics(self, latency_ms: float) -> dict[str, Any]:
        metrics: dict[str, Any] = {"steps": self.steps_used, "latency_ms": latency_ms}
        if self.usage:
            metrics["usage"] = self.usage
        return metrics

    def add_usage(self, usage: dict[str, int]) -> None:
        for key, count in normalize_usage(usage).items():
            self.usage[key] = self.usage.get(key, 0) + count


@dataclass
class _MeteredLLM:
    """Count agent steps and nested triage/DAG calls against the same turn limit."""
    client: LLMClientProtocol
    result: AgentRunResult
    limit: int
    turn_tokens: Callable[[], int] | None

    def exhausted(self) -> bool:
        if self.limit <= 0:
            return False
        used = self.turn_tokens() if self.turn_tokens else self.result.usage.get("total_tokens", 0)
        return used >= self.limit

    async def stream_chat(self, **kwargs: Any) -> AsyncIterator[LLMStreamChunk]:
        if self.exhausted():
            yield LLMStreamChunk(kind="done", finish_reason="budget_reached")
            return
        async for chunk in self.client.stream_chat(**kwargs):
            if chunk.kind == "done":
                self.result.add_usage(chunk.usage)
            yield chunk


def _upsert_card(cards: list[dict[str, Any]], incoming: dict[str, Any]) -> None:
    if incoming.get("kind") == "timeline_evidence":
        cards[:] = [c for c in cards if c.get("kind") not in {"need_input", "playbook_select"}]
    payload = incoming.get("payload")
    run_id = str(payload.get("run_id") or "").strip() if isinstance(payload, dict) else ""
    if run_id:
        for idx, existing in enumerate(cards):
            ex_payload = existing.get("payload")
            if (
                existing.get("kind") == incoming.get("kind")
                and isinstance(ex_payload, dict)
                and str(ex_payload.get("run_id") or "").strip() == run_id
            ):
                cards[idx] = incoming
                return
    cards.append(incoming)


def _finalize_running_cards_on_error(cards: list[dict[str, Any]], call_id: str, error_text: str) -> list[dict[str, Any]]:
    """Convert any in-flight running cards for this tool call into failed state on timeout/error."""
    updated: list[dict[str, Any]] = []
    for idx, card in enumerate(cards):
        payload = card.get("payload")
        if (
            isinstance(payload, dict)
            and str(payload.get("run_id") or "").strip() == call_id
            and str(payload.get("status") or "") == "running"
        ):
            steps = []
            for st in (payload.get("steps") or []):
                if isinstance(st, dict) and st.get("status") == "running":
                    steps.append({**st, "status": "failed", "error": st.get("error") or error_text})
                else:
                    steps.append(st)
            new_card = {
                **card,
                "payload": {**payload, "status": "failed", "steps": steps, "error": error_text},
            }
            cards[idx] = new_card
            updated.append(new_card)
    return updated


@dataclass
class _Call:
    tc: LLMToolCall
    tool: ToolSpec | None
    args: Any = None
    signature: str = ""
    error: str = ""
    summary: str = ""
    output: ToolOutput | None = None
    record: dict[str, Any] = field(default_factory=dict)
    trace_id: str = ""


def _prepare_call(tc: LLMToolCall, tools: dict[str, ToolSpec], seen: dict[str, int]) -> _Call:
    name = tc.name.strip()
    tool = tools.get(name)
    if tool is None:
        declared = ", ".join(tools) or "(none)"
        return _Call(tc, None, error=f"Unknown or disallowed tool '{name}'. Use only declared tools: [{declared}].",
                     summary="工具未授权")
    args, error = tool.parse_args(tc.arguments)
    if error or args is None:
        return _Call(tc, tool, error=error or "Invalid arguments", summary="参数校验失败（等待模型自愈）")
    sig = call_signature_hash(name, args.model_dump(mode="json"))
    seen[sig] = seen.get(sig, 0) + 1
    if seen[sig] > 2:
        return _Call(tc, tool, error="Loop detected: identical tool call repeated. Synthesize findings or choose another tool.",
                     summary="检测到重复调用已截断")
    return _Call(tc, tool, args, sig)


async def _execute_call(
    call: _Call, ctx: Any, parallel: bool, queue: asyncio.Queue[SSEEvent | None],
    turn_id: str, agent: str, timeout: int,
) -> None:
    started = time.perf_counter()
    tc = call.tc
    try:
        raw = json.loads(tc.arguments) if isinstance(tc.arguments, str) else tc.arguments
    except ValueError:
        raw = {"raw": str(tc.arguments)[:300]}
    # Draft Markdown may contain free-form secrets before the handler sanitizes the card.
    # Omit it from both SSE and persisted traces, leaving signed model replay intact.
    if tc.name.strip() == "draft_ops_knowledge":
        raw = {}
    info = {"call_id": call.trace_id, "name": tc.name.strip(), "arguments": redact_sensitive(raw)}
    await queue.put(SSEEvent(type="tool.call", turn_id=turn_id, agent=agent, data=info))
    cards: list[dict[str, Any]] = []

    async def forward(ev: SSEEvent) -> None:
        if not ev.turn_id:
            ev.turn_id = turn_id
        if not ev.agent or ev.agent == "coordinator":
            ev.agent = agent
        if ev.type == "artifact.card":
            _upsert_card(cards, ev.data)
        await queue.put(ev)

    if call.tool and not call.error:
        try:
            session = ctx.db_factory() if parallel else nullcontext()
            async with session as db:
                local = ctx.clone_for_task(db) if parallel else ctx
                prev_emit = getattr(local, "emit_event", None)
                prev_id = getattr(local, "current_tool_call_id", "")
                if hasattr(local, "emit_event"):
                    local.emit_event = forward
                if hasattr(local, "current_tool_call_id"):
                    local.current_tool_call_id = call.trace_id
                try:
                    call.output = await asyncio.wait_for(call.tool.handler(call.args, local), timeout=timeout)
                finally:
                    if hasattr(local, "emit_event"):
                        local.emit_event = prev_emit
                    if hasattr(local, "current_tool_call_id"):
                        local.current_tool_call_id = prev_id
            call.summary = call.output.summary or ("执行返回错误" if call.output.is_error else "执行成功")
            for card in call.output.cards:
                await forward(card_event(kind=card.kind, title=card.title, payload=card.payload, turn_id=turn_id, agent=agent))
        except TimeoutError:
            call.error, call.summary = f"Tool '{tc.name}' timed out after {timeout}s.", "工具执行超时"
        except Exception as exc:  # noqa: BLE001
            call.error = f"Tool error ({type(exc).__name__}): {str(exc)[:300]}"
            call.summary = f"异常: {type(exc).__name__}"
        if call.error:
            for card in _finalize_running_cards_on_error(cards, call.trace_id, call.error):
                await queue.put(SSEEvent(type="artifact.card", turn_id=turn_id, agent=agent, data=card))

    call.record = {
        **info, "ok": not call.error and call.output is not None and not call.output.is_error,
        "summary": call.summary, "latency_ms": round((time.perf_counter() - started) * 1000, 1),
    }
    if call.output and isinstance(call.output.data, dict) and call.tool and call.tool.access == "propose":
        approval_id = call.output.data.get("approval_id")
        if isinstance(approval_id, str):
            call.record["approval_id"] = approval_id
    await queue.put(SSEEvent(type="tool.result", turn_id=turn_id, agent=agent, data=call.record))


class AgentRunner:
    def __init__(self, llm_client: LLMClientProtocol | None = None) -> None:
        self.llm_client = llm_client or OpenAICompatClient()

    async def stream_agent(
        self,
        *,
        spec: AgentSpec,
        profile: dict[str, Any],
        history: list[dict[str, Any]],
        user_message: str,
        tool_ctx: Any,
        turn_id: str,
        redis_bus: RedisBus,
        budgets: RunBudgets | None = None,
        result_out: AgentRunResult | None = None,
        turn_tokens: Callable[[], int] | None = None,
        dispatch_index: int | None = None,
    ) -> AsyncIterator[SSEEvent]:
        budget = budgets or RunBudgets()
        out = result_out if result_out is not None else AgentRunResult(agent_id=spec.id)
        llm = _MeteredLLM(self.llm_client, out, budget.max_total_tokens, turn_tokens)
        if spec.tools and getattr(tool_ctx, "llm_client", None) is self.llm_client and hasattr(tool_ctx, "clone_for_task"):
            tool_ctx = tool_ctx.clone_for_task(tool_ctx.db)
            tool_ctx.llm_client = llm
        allowed_tools = [t for t in spec.tools if (not spec.readonly_only or t.access == "read")]
        tool_map = {t.name: t for t in allowed_tools}
        tool_schemas = [t.to_openai_schema() for t in allowed_tools] or None

        messages: list[dict[str, Any]] = [{"role": "system", "content": spec.system_prompt}]
        hist_window: list[dict[str, str]] = [
            {"role": item["role"], "content": str(item["content"])[:4000]}
            for item in history[-12:]
            if item.get("role") in {"user", "assistant"} and item.get("content")
        ]
        while hist_window and hist_window[0]["role"] != "user":
            hist_window.pop(0)
        messages.extend(hist_window)
        prefix = "\n\n[会话实体线索，仅供指代消解] "
        facts = format_context_facts_prompt(getattr(tool_ctx, "context_facts", {}), max_chars=1200 - len(prefix))
        messages.append({"role": "user", "content": user_message + (prefix + facts if facts else "")})

        started_at = time.perf_counter()
        seen_signatures: dict[str, int] = {}
        char_used = sum(len(str(m.get("content", ""))) for m in messages)
        proposal_emitted = False

        def token_limit_event() -> SSEEvent:
            out.status = "budget_reached"
            note = f"\n\n[已达到本轮 Token 预算上限（{budget.max_total_tokens}），已停止后续推理。]"
            out.final_text += note
            return SSEEvent(type="message.delta", turn_id=turn_id, agent=spec.id, data={"delta": note})

        for step in range(1, budget.max_steps + 1):
            if await redis_bus.is_cancelled(turn_id):
                out.status = "cancelled"
                return
            if llm.exhausted():
                yield token_limit_event()
                return
            if (time.perf_counter() - started_at) > budget.turn_timeout_seconds:
                out.status = "budget_reached"
                yield SSEEvent(type="message.delta", turn_id=turn_id, agent=spec.id, data={"delta": "\n\n[已达到本轮最大耗时预算，以上为当前已收集证据。]"})
                out.final_text += "\n\n[已达到本轮最大耗时预算，以上为当前已收集证据。]"
                return

            out.steps_used += 1
            yield SSEEvent(
                type="plan.update", turn_id=turn_id, agent=spec.id,
                data={"step": step, "max_steps": budget.max_steps, "label": f"{spec.label} · 推理步骤 {step}"},
            )
            step_content = ""
            tool_calls: list[LLMToolCall] = []
            async for chunk in llm.stream_chat(profile=profile, messages=messages, tools=tool_schemas):
                if await redis_bus.is_cancelled(turn_id):
                    out.status = "cancelled"
                    return
                if chunk.kind == "thought" and chunk.text:
                    out.thoughts += chunk.text
                    yield SSEEvent(type="thought.delta", turn_id=turn_id, agent=spec.id, data={"delta": chunk.text})
                elif chunk.kind == "content" and chunk.text:
                    step_content += chunk.text
                    out.final_text += chunk.text
                    yield SSEEvent(type="message.delta", turn_id=turn_id, agent=spec.id, data={"delta": chunk.text})
                elif chunk.kind == "done":
                    if chunk.finish_reason == "budget_reached":
                        yield token_limit_event()
                        return
                    tool_calls = chunk.tool_calls

            if not tool_calls:
                out.status = "needs_approval" if proposal_emitted else "completed"
                return

            serialized_calls: list[dict[str, Any]] = []
            for tc in tool_calls:
                item: dict[str, Any] = {
                    "id": tc.id,
                    "type": "function",
                    "function": {"name": tc.name, "arguments": tc.arguments},
                }
                if tc.extra_content:
                    item["extra_content"] = tc.extra_content
                serialized_calls.append(item)
            messages.append({
                "role": "assistant",
                "content": step_content or None,
                "tool_calls": serialized_calls,
            })

            direct_reply_text: str | None = None
            calls = [_prepare_call(tc, tool_map, seen_signatures) for tc in tool_calls]
            # Gateways may reuse "call_0" across experts. Scope UI progress only,
            # keeping the original ids and signatures in the model transcript.
            for call in calls:
                call.trace_id = call.tc.id if dispatch_index is None else f"{dispatch_index}:{step}:{call.tc.id}"
            parallel = (
                len(calls) > 1 and getattr(tool_ctx, "db_factory", None) is not None
                and all(c.tool and c.tool.parallel_safe is True and c.tool.access == "read"
                        and not c.tool.may_reply_directly and not c.error for c in calls)
                and len({c.signature for c in calls}) == len(calls)
                and len({c.tc.id for c in calls}) == len(calls)
            )
            for batch in ([calls] if parallel else [[c] for c in calls]):
                if await redis_bus.is_cancelled(turn_id):
                    out.status = "cancelled"
                    return
                queue: asyncio.Queue[SSEEvent | None] = asyncio.Queue()
                tasks = [
                    asyncio.create_task(_execute_call(
                        c, tool_ctx, parallel, queue, turn_id, spec.id, budget.tool_timeout_seconds,
                    )) for c in batch
                ]
                for task in tasks:
                    task.add_done_callback(lambda _, q=queue: q.put_nowait(None))
                try:
                    pending = len(tasks)
                    while pending:
                        if await redis_bus.is_cancelled(turn_id):
                            out.status = "cancelled"
                            for c in batch:
                                for card in _finalize_running_cards_on_error(out.cards, c.trace_id, "操作已取消"):
                                    yield SSEEvent(type="artifact.card", turn_id=turn_id, agent=spec.id, data=card)
                            return
                        try:
                            ev = await asyncio.wait_for(queue.get(), timeout=0.5)
                        except TimeoutError:
                            continue
                        if ev is None:
                            pending -= 1
                            continue
                        if ev.type == "artifact.card":
                            _upsert_card(out.cards, ev.data)
                        yield ev
                    for task in tasks:
                        task.result()
                finally:
                    for task in tasks:
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)

                # SSE follows completion order. The next model request must follow declaration order.
                for c in batch:
                    out.tool_events.append(c.record)
                    if c.record["ok"] and c.tool and c.tool.access == "propose":
                        proposal_emitted = True
                    if c.record["ok"] and c.output and c.output.direct_reply:
                        direct_reply_text = c.output.direct_reply.strip()
                    result_text = c.error
                    if not result_text and c.output is not None:
                        limit = max(4000, min(24_000, budget.context_char_budget - char_used))
                        result_text = c.output.as_model_text(max_chars=limit)
                    char_used += len(result_text)
                    messages.append({"role": "tool", "tool_call_id": c.tc.id, "content": result_text})

            if direct_reply_text and len(tool_calls) == 1:
                prefix = "\n\n" if out.final_text.strip() else ""
                delta = f"{prefix}{direct_reply_text}"
                out.final_text += delta
                yield SSEEvent(type="message.delta", turn_id=turn_id, agent=spec.id, data={"delta": delta})
                out.status = "needs_approval" if proposal_emitted else "completed"
                return

        out.status = "budget_reached"
        note = "\n\n[已达到最大推理步数上限，请根据以上已采集的证据继续追问或细化条件。]"
        out.final_text += note
        yield SSEEvent(type="message.delta", turn_id=turn_id, agent=spec.id, data={"delta": note})
