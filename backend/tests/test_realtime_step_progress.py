"""Tests for real-time tool progress streaming and per-step DAG timeline updates."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel

from app.agent_sdk.events import SSEEvent, card_event
from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.agent_sdk.runner import AgentRunner, AgentRunResult, AgentSpec, RunBudgets
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.domains.es_ops.dag_engine import DagEdge, DagNode, PlaybookGraph, run_dag
from app.infra.redis_bus import RedisBus


class _OneShotToolLLM:
    def __init__(self, tool_name: str, call_id: str = "call_live_1") -> None:
        self.tool_name = tool_name
        self.call_id = call_id
        self.turns = 0

    async def stream_chat(self, **_kwargs):
        self.turns += 1
        if self.turns == 1:
            yield LLMStreamChunk(
                kind="done",
                tool_calls=[LLMToolCall(id=self.call_id, name=self.tool_name, arguments="{}")],
                finish_reason="tool_calls",
            )
            return
        yield LLMStreamChunk(kind="content", text="排查完成。")
        yield LLMStreamChunk(kind="done", finish_reason="stop")


class _EmptyArgs(BaseModel):
    pass


@dataclass
class _ProgressCtx:
    emit_event: Any = None
    current_tool_call_id: str = ""

    async def emit_progress(self, ev: SSEEvent) -> None:
        if self.emit_event is not None:
            await self.emit_event(ev)


async def test_runner_streams_tool_progress_before_tool_finishes_and_upserts_card() -> None:
    gate = asyncio.Event()

    async def _slow_playbook_tool(_args: _EmptyArgs, ctx: _ProgressCtx) -> ToolOutput:
        rid = ctx.current_tool_call_id
        await ctx.emit_progress(SSEEvent(type="plan.update", data={"label": "《测试剧本》· 正在执行：步骤1"}))
        await ctx.emit_progress(card_event(
            kind="timeline_evidence",
            title="ES 排查剧本执行 · 测试剧本",
            payload={
                "run_id": rid,
                "playbook_id": "pb_live",
                "status": "running",
                "total_ms": 10,
                "steps": [{"node_id": "n1", "label": "步骤1", "type": "query", "status": "running", "latency_ms": 0, "hit_count": 0, "query": "", "error": ""}],
                "vars": {},
            },
        ))
        await asyncio.wait_for(gate.wait(), timeout=3.0)
        final_card = ToolCard(
            kind="timeline_evidence",
            title="ES 排查剧本执行 · 测试剧本",
            payload={
                "run_id": rid,
                "playbook_id": "pb_live",
                "status": "completed",
                "total_ms": 120,
                "steps": [{"node_id": "n1", "label": "步骤1", "type": "query", "status": "completed", "latency_ms": 120, "hit_count": 2, "query": "SELECT 1", "error": ""}],
                "vars": {"logid": "L001"},
            },
        )
        return ToolOutput(data={"ok": True}, summary="完成", cards=[final_card])

    spec = AgentSpec(
        id="es_ops",
        label="ES 运维",
        system_prompt="test",
        tools=[ToolSpec("run_live_pb", "run live", _EmptyArgs, _slow_playbook_tool, "read")],
    )
    runner = AgentRunner(llm_client=_OneShotToolLLM("run_live_pb", call_id="call_pb_1"))
    ctx = _ProgressCtx()
    out = AgentRunResult(agent_id="es_ops")
    seen: list[SSEEvent] = []

    async for ev in runner.stream_agent(
        spec=spec,
        profile={},
        history=[],
        user_message="查日志",
        tool_ctx=ctx,
        turn_id="trn_live_1",
        redis_bus=RedisBus(),
        budgets=RunBudgets(max_steps=4, tool_timeout_seconds=10),
        result_out=out,
    ):
        seen.append(ev)
        # Verify the running card arrives BEFORE tool finishes, then release gate!
        if ev.type == "artifact.card" and ev.data.get("payload", {}).get("status") == "running":
            assert not any(e.type == "tool.result" for e in seen)
            gate.set()

    card_events = [e for e in seen if e.type == "artifact.card"]
    assert len(card_events) == 2
    assert card_events[0].data["payload"]["status"] == "running"
    assert card_events[1].data["payload"]["status"] == "completed"
    # Persisted out.cards must contain only the final upserted card (no duplicates)
    assert len(out.cards) == 1
    assert out.cards[0]["payload"]["status"] == "completed"
    assert out.cards[0]["payload"]["run_id"] == "call_pb_1"


async def test_cancelling_a_quiet_tool_stops_it_and_finalizes_its_card() -> None:
    bus = RedisBus()
    stopped = asyncio.Event()
    out = AgentRunResult(agent_id="es_ops")

    async def wait_tool(_args: _EmptyArgs, ctx: _ProgressCtx) -> ToolOutput:
        try:
            await ctx.emit_progress(card_event(
                kind="timeline_evidence", title="查询中",
                payload={"run_id": ctx.current_tool_call_id, "status": "running"},
            ))
            await asyncio.sleep(5)
            raise AssertionError("the tool should have been cancelled")
        finally:
            stopped.set()

    spec = AgentSpec("es_ops", "ES", "test", [ToolSpec("wait", "wait", _EmptyArgs, wait_tool)])
    runner = AgentRunner(_OneShotToolLLM("wait"))
    async for ev in runner.stream_agent(
        spec=spec, profile={}, history=[], user_message="test", tool_ctx=_ProgressCtx(),
        turn_id="slow", redis_bus=bus, result_out=out,
    ):
        if ev.type == "artifact.card" and ev.data["payload"]["status"] == "running":
            await bus.request_cancel("slow")
    assert stopped.is_set()
    assert out.status == "cancelled"
    assert out.cards[0]["payload"]["status"] == "failed"
    assert out.cards[0]["payload"]["error"] == "操作已取消"


async def test_runner_converts_running_card_to_failed_on_tool_error() -> None:
    async def _failing_tool(_args: _EmptyArgs, ctx: _ProgressCtx) -> ToolOutput:
        rid = ctx.current_tool_call_id
        await ctx.emit_progress(card_event(
            kind="timeline_evidence",
            title="ES 排查剧本执行 · 失败剧本",
            payload={
                "run_id": rid,
                "playbook_id": "pb_fail",
                "status": "running",
                "steps": [{"node_id": "n1", "label": "ES查询", "type": "query", "status": "running", "latency_ms": 0, "hit_count": 0, "query": "", "error": ""}],
            },
        ))
        raise RuntimeError("es connection broken")

    spec = AgentSpec(
        id="es_ops",
        label="ES 运维",
        system_prompt="test",
        tools=[ToolSpec("fail_pb", "fail", _EmptyArgs, _failing_tool, "read")],
    )
    runner = AgentRunner(llm_client=_OneShotToolLLM("fail_pb", call_id="call_fail_1"))
    out = AgentRunResult(agent_id="es_ops")
    events: list[SSEEvent] = []
    async for ev in runner.stream_agent(
        spec=spec,
        profile={},
        history=[],
        user_message="查日志",
        tool_ctx=_ProgressCtx(),
        turn_id="trn_fail_1",
        redis_bus=RedisBus(),
        result_out=out,
    ):
        events.append(ev)

    assert len(out.cards) == 1
    assert out.cards[0]["payload"]["status"] == "failed"
    assert out.cards[0]["payload"]["steps"][0]["status"] == "failed"
    assert any(
        e.type == "artifact.card" and e.data.get("payload", {}).get("status") == "failed"
        for e in events
    )


async def test_run_dag_emits_step_by_step_progress_snapshots() -> None:
    graph = PlaybookGraph(
        nodes=[
            DagNode(id="n1", type="intake", label="客诉解析", config={}),
            DagNode(
                id="n2",
                type="query",
                label="查询主日志",
                config={
                    "datasource_id": "es_main",
                    "mode": "es_sql",
                    "query": "SELECT logid FROM \"idx*\" WHERE phone = '{{phone}}'",
                    "extract": [{"var": "logid", "path": "logid"}],
                },
            ),
        ],
        edges=[DagEdge(id="e1", source="n1", target="n2", source_handle="default")],
    )

    async def _query_exec(_ds: str, _mode: str, _q: str, _opts: dict[str, Any]) -> list[dict[str, Any]]:
        await asyncio.sleep(0.01)
        return [{"logid": "LOG_LIVE_99"}]

    snapshots: list[dict[str, Any]] = []

    async def _on_progress(snap: dict[str, Any]) -> None:
        snapshots.append(snap)

    res = await run_dag(
        graph,
        inputs={"complaint_text": "手机号 13800010002 下单失败", "phone": "13800010002"},
        query_executor=_query_exec,
        on_progress=_on_progress,
    )
    assert res.status == "completed"
    # Expect: n1 start -> n1 done -> n2 start -> n2 done
    assert len(snapshots) == 4
    assert snapshots[0]["phase"] == "node_start"
    assert snapshots[0]["steps"][0]["node_id"] == "n1"
    assert snapshots[0]["steps"][0]["status"] == "running"
    assert snapshots[1]["phase"] == "node_done"
    assert snapshots[1]["steps"][0]["status"] == "completed"
    assert snapshots[2]["phase"] == "node_start"
    assert snapshots[2]["steps"][1]["node_id"] == "n2"
    assert snapshots[2]["steps"][1]["status"] == "running"
    assert snapshots[3]["phase"] == "node_done"
    assert snapshots[3]["steps"][1]["status"] == "completed"
    assert snapshots[3]["steps"][1]["hit_count"] == 1
    assert snapshots[3]["vars"].get("logid") == "LOG_LIVE_99"
