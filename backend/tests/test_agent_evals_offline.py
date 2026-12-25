import pytest

from evals.checkers import CONFIG, grade
from evals.harness import CASES, run_case


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["id"])
async def test_agent_eval(case, tmp_path):
    result = grade(case, await run_case(case, tmp_path))
    assert float(result["passed"]) >= CONFIG["offline"]["min_pass_rate"], result["failure_reason"]


def test_facts_and_history_only_keep_bounded_structured_references():
    import json

    from app.coordinator.chat_api import _format_history_message
    from app.coordinator.context_facts import (
        extract_turn_facts,
        format_context_facts_prompt,
    )
    from app.db.models import ChatMessage

    hosts = [f"10.0.0.{i}" for i in range(10)]
    entries = [{"rule_id": f"ear_{i}", "approval_id": f"apr_{i}", "relative_path": f"rule/{i}.yaml"}
               for i in range(10)]
    cards = [
        {"kind": "host_ops_result", "payload": {"action_name": "检查磁盘", "targets": hosts,
         "succeeded_targets": 9, "total_targets": 10, "stdout": "sensitive"}},
        {"kind": "host_ops_preview", "payload": {"id": "hop_1", "approval_id": "apr_x", "targets": hosts}},
        {"kind": "batch_diff_proposal", "payload": {"items": entries}},
        {"kind": "need_input", "payload": {"playbook_id": "pb_new", "complaint_text": "sensitive"}},
    ]
    history = _format_history_message(ChatMessage(role="assistant", content="排查", cards=cards))
    assert set(history) == {"role", "content"}
    for token in ("检查磁盘", hosts[-1], "成功=9", "失败=1", "hop_1", "apr_x", "rule/9.yaml", "apr_9"):
        assert token in history["content"]
    assert "sensitive" not in history["content"]
    existing = {"complaint": "sensitive", "domain_status": {"nginx": "sensitive"},
                "hosts": ["not-an-ip"], "rule_ids": ["13800138000"], "playbook_ids": ["pb_new", "pb_old"]}
    facts = extract_turn_facts(
        existing, agent_id="host_ops", cards=cards, status="completed",
        tool_events=[{"arguments": {"instance_id": f"ngx_{i}", "extra_inputs": {"order": "sensitive"}},
                      "summary": "sensitive"} for i in range(6)],
    )
    assert facts["hosts"] == hosts[-8:]
    assert facts["rule_ids"] == [f"ear_{i}" for i in range(4, 10)]
    assert facts["approval_ids"] == [f"apr_{i}" for i in range(4, 10)]
    assert facts["nginx_instance_ids"] == [f"ngx_{i}" for i in range(2, 6)]
    assert facts["playbook_ids"] == ["pb_old", "pb_new"]
    assert "sensitive" not in json.dumps(facts)
    assert format_context_facts_prompt({"complaint": "sensitive"}) == ""
    for key in ("rule_ids", "approval_ids", "nginx_instance_ids", "playbook_ids"):
        facts[key] = [f"id_{'x' * 70}{i}" for i in range(8)]
    for limit in (300, 1200, 5000):
        prompt = format_context_facts_prompt(facts, max_chars=limit)
        assert len(prompt) <= min(limit, 1200) and json.loads(prompt)["last_domain"] == "host_ops"


async def test_cancelled_dispatch_stops_peers_and_closes_sessions():
    import asyncio
    from contextlib import asynccontextmanager

    from app.agent_sdk.events import SSEEvent
    from app.agent_sdk.runner import AgentRunResult, AgentSpec
    from app.coordinator.orchestrator import AgentRegistry, Coordinator, DomainContext
    from app.infra.redis_bus import RedisBus
    from evals.harness import Recorder

    registry = AgentRegistry()
    for name in ("host_ops", "es_ops", "nginx"):
        registry.register(AgentSpec(name, name, name, []))
    llm = Recorder(False)
    llm.begin({"plan": ["host_ops", "es_ops", "nginx"], "script": {}})
    coordinator = Coordinator(registry, llm)
    peer = asyncio.Event()
    opened, closed = [], []

    @asynccontextmanager
    async def sessions():
        db = object()
        opened.append(db)
        try:
            yield db
        finally:
            closed.append(db)

    async def stream(*, result_out, tool_ctx, **kwargs):
        assert tool_ctx.db in opened and tool_ctx.emit_event is None and not tool_ctx.current_tool_call_id
        if result_out.agent_id == "host_ops":
            await peer.wait()
            result_out.status = "cancelled"
        elif result_out.agent_id == "es_ops":
            peer.set()
            yield SSEEvent(type="thought.delta", data={"delta": "progress"})
            await asyncio.Event().wait()
        else:
            pytest.fail("pending dispatch or synthesis ran after cancellation")

    coordinator.runner.stream_agent = stream
    ctx = DomainContext(None, None, None, RedisBus(), "eval", "admin", "s", "t", llm,
                        {"fast": {}, "reasoning": {}}, db_factory=sessions, current_tool_call_id="parent")
    out = AgentRunResult("coordinator")
    async with asyncio.timeout(2):
        events = [ev async for ev in coordinator.run_turn(
            ctx=ctx, user_message="test", history=[], agents_config={"max_parallel_dispatches": 2}, result_out=out,
        )]
    assert out.status == "cancelled" and ctx.current_tool_call_id == "parent"
    assert len(opened) == 2 and set(opened) == set(closed)
    assert any(e.type == "thought.delta" for e in events)


async def test_nested_model_usage_stops_next_step_and_duplicate_calls_stay_serial():
    from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
    from app.agent_sdk.runner import AgentRunner, AgentRunResult, AgentSpec, RunBudgets
    from app.agent_sdk.tools import ToolOutput, ToolSpec
    from app.coordinator.orchestrator import DomainContext
    from app.domains.es_ops.agent import EmptyArgs
    from app.infra.redis_bus import RedisBus

    class NestedLLM:
        calls = 0

        async def stream_chat(self, **kwargs):
            self.calls += 1
            assert self.calls <= 2
            calls = [LLMToolCall("a", "read", "{}"), LLMToolCall("b", "read", "{ }")] if self.calls == 1 else []
            yield LLMStreamChunk(kind="done", usage={"total_tokens": 5}, tool_calls=calls)

    llm = NestedLLM()
    seen = []

    async def read(_, ctx):
        seen.append(ctx.current_tool_call_id)
        async for _ in ctx.llm_client.stream_chat(profile={}, messages=[]):
            pass
        return ToolOutput({"ok": True})

    ctx = DomainContext(None, None, None, RedisBus(), "eval", "admin", "s", "t", llm, {},
                        db_factory=lambda: pytest.fail("duplicate calls must use the original DB"))
    spec = AgentSpec("test", "test", "test", [ToolSpec("read", "read", EmptyArgs, read, parallel_safe=True)])
    out = AgentRunResult("test")
    events = [ev async for ev in AgentRunner(llm).stream_agent(
        spec=spec, profile={}, history=[], user_message="test", tool_ctx=ctx, turn_id="t", redis_bus=ctx.redis_bus,
        budgets=RunBudgets(max_total_tokens=10), result_out=out,
    )]
    assert llm.calls == 2 and seen == ["a", "b"]
    assert out.status == "budget_reached" and out.usage == {"total_tokens": 10}
    assert "Token" in events[-1].data["delta"]


async def test_budget_settings_survive_legacy_form_submissions(tmp_path):
    import httpx

    from app.config import Settings
    from app.main import create_app

    cfg = Settings(
        _env_file=None, APP_ENV="development", APP_AUTH_DISABLED=True, APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'settings.db'}", REDIS_URL="",
        AGENT_MAX_TOTAL_TOKENS=400, AGENT_MAX_PARALLEL_DISPATCHES=1,
    )
    app = create_app(settings=cfg, start_schedulers=False)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as client,
    ):
        url = "/api/v2/settings/agents"
        for data, expected in [
            ({"max_steps": 5}, (400, 1)),
            ({"max_total_tokens": 0, "max_parallel_dispatches": 2}, (0, 2)),
            ({"max_steps": 8}, (0, 2)),
        ]:
            response = await client.put(url, json=data)
            response.raise_for_status()
            saved = (await client.get(url)).json()
            assert (saved["max_total_tokens"], saved["max_parallel_dispatches"]) == expected
