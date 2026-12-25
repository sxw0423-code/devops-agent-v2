"""Unit tests for OpenAI-compatible streaming thought_signature replay and HTTP error reporting."""
from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from pydantic import BaseModel

from app.agent_sdk.llm import OpenAICompatClient, extract_http_error_detail
from app.agent_sdk.runner import AgentRunner, AgentRunResult, AgentSpec
from app.agent_sdk.tools import ToolOutput, ToolSpec
from app.infra.redis_bus import RedisBus


class _PingArgs(BaseModel):
    host: str


async def _ping_handler(args: _PingArgs, _ctx: Any) -> ToolOutput:
    return ToolOutput(data={"host": args.host, "ok": True}, summary=f"ping {args.host} ok")


async def test_gemini_thought_signature_and_parallel_calls_without_index() -> None:
    captured_bodies: list[dict[str, Any]] = []
    sig = "EpMGCpAGAWkUfRPvhQoviEOSCycnid9ItvDUn=="

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_bodies.append(body)
        if len(captured_bodies) == 1:
            # Gemini OpenAI-compat SSE: omits tool_call index and attaches extra_content.google.thought_signature
            chunk = {
                "choices": [{
                    "index": 0,
                    "delta": {
                        "role": "assistant",
                        "tool_calls": [
                            {
                                "id": "call_a",
                                "type": "function",
                                "function": {"name": "ping", "arguments": '{"host":"a.example"}'},
                                "extra_content": {"google": {"thought_signature": sig}},
                            },
                            {
                                "id": "call_b",
                                "type": "function",
                                "function": {"name": "ping", "arguments": '{"host":"b.example"}'},
                            },
                        ],
                    },
                }]
            }
            sse = f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n"
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode("utf-8"))

        # Step 2: verify assistant tool_calls replay extra_content on call_a and keep call_b distinct
        assistant_msg = next(m for m in body["messages"] if m.get("role") == "assistant")
        tcs = assistant_msg["tool_calls"]
        assert len(tcs) == 2
        assert tcs[0]["id"] == "call_a"
        assert tcs[0]["function"]["name"] == "ping"
        assert tcs[0]["extra_content"] == {"google": {"thought_signature": sig}}
        assert tcs[1]["id"] == "call_b"
        assert "extra_content" not in tcs[1]

        done_chunk = {"choices": [{"index": 0, "delta": {"content": "all pings ok"}, "finish_reason": "stop"}]}
        sse = f"data: {json.dumps(done_chunk)}\n\ndata: [DONE]\n\n"
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode("utf-8"))

    client = OpenAICompatClient(transport=httpx.MockTransport(handler))
    runner = AgentRunner(llm_client=client)
    spec = AgentSpec(
        id="net",
        label="Net",
        system_prompt="test",
        tools=[ToolSpec("ping", "ping host", _PingArgs, _ping_handler, "read")],
    )
    out = AgentRunResult(agent_id="net")
    profile = {"base_url": "https://generativelanguage.googleapis.com/v1beta/openai", "model": "gemini-3.1-pro-preview", "api_key": "k"}
    events = [
        ev
        async for ev in runner.stream_agent(
            spec=spec, profile=profile, history=[], user_message="ping both",
            tool_ctx=None, turn_id="trn_test", redis_bus=RedisBus(""), result_out=out,
        )
    ]
    assert len(captured_bodies) == 2
    assert out.status == "completed"
    assert out.final_text == "all pings ok"
    assert len(out.tool_events) == 2
    assert any(ev.type == "message.delta" for ev in events)


async def test_stream_http_400_reads_error_body_and_redacts_secrets() -> None:
    secret_key = "my-super-secret-api-key-99999"

    def handler(_request: httpx.Request) -> httpx.Response:
        err_payload = [{
            "error": {
                "code": 400,
                "message": f"Invalid request with Bearer secretToken123456 and {secret_key}",
                "status": "INVALID_ARGUMENT",
            }
        }]
        return httpx.Response(400, json=err_payload)

    client = OpenAICompatClient(transport=httpx.MockTransport(handler))
    profile = {"base_url": "https://generativelanguage.googleapis.com/v1beta/openai", "model": "gemini-3.1-pro-preview", "api_key": secret_key}

    with pytest.raises(httpx.HTTPStatusError) as exc_info:
        async for _ in client.stream_chat(profile=profile, messages=[{"role": "user", "content": "hi"}]):
            pass

    detail = extract_http_error_detail(exc_info.value, secrets_to_scrub=[secret_key])
    assert "Invalid request" in detail
    assert secret_key not in detail
    assert "secretToken123456" not in detail
    assert "[REDACTED]" in detail


async def test_chat_stream_surfaces_sanitized_http_400_detail(tmp_path) -> None:  # noqa: ANN001
    from app.config import Settings
    from app.main import create_app

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(400, json={"error": {"message": "Unsupported parameter foo_bar"}})

    cfg = Settings(
        APP_ENV="development",
        APP_DATA_DIR=tmp_path,
        APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'err400.db'}",
        REDIS_URL="",
        APP_ADMIN_USERNAME="admin",
        APP_ADMIN_PASSWORD="Password123!",
        LLM_FAST_BASE_URL="https://example.invalid/v1",
        LLM_FAST_MODEL="demo-fast",
        LLM_REASONING_BASE_URL="https://example.invalid/v1",
        LLM_REASONING_MODEL="demo-reason",
    )
    app = create_app(settings=cfg, llm_client=OpenAICompatClient(transport=httpx.MockTransport(handler)))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            r = await client.post("/api/v2/auth/login", json={"username": "admin", "password": "Password123!"})
            assert r.status_code == 200
            csrf = r.json()["csrf_token"]
            sse = await client.post(
                "/api/v2/chat/stream",
                headers={"x-csrf-token": csrf},
                json={"message": "hello", "explicit_domain": "host_ops"},
            )
            assert sse.status_code == 200
            assert "HTTP 400" in sse.text
            assert "Unsupported parameter foo_bar" in sse.text


async def test_stream_deduplicates_repeated_tool_name_and_snapshot_args() -> None:
    chunks = [
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "list_host_ops_capabilities", "arguments": ""}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "list_host_ops_capabilities", "arguments": "{}"}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_1", "function": {"name": "list_host_ops_capabilities", "arguments": "{}"}}]}}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
    ]
    sse = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"

    client = OpenAICompatClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode()))
    )
    profile = {"base_url": "https://example.invalid/v1", "model": "demo-fast", "api_key": "k"}
    done_chunks = [c async for c in client.stream_chat(profile=profile, messages=[{"role": "user", "content": "hi"}]) if c.kind == "done"]
    assert len(done_chunks) == 1
    assert len(done_chunks[0].tool_calls) == 1
    assert done_chunks[0].tool_calls[0].name == "list_host_ops_capabilities"
    assert done_chunks[0].tool_calls[0].arguments == "{}"


async def test_stream_incremental_name_and_reused_index_with_distinct_ids() -> None:
    chunks = [
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_a", "function": {"name": "run_", "arguments": ""}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"name": "action ", "arguments": '{"x":'}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"arguments": '1}'}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_b", "function": {"name": "ping", "arguments": '{"host":'}}]}}]},
        {"choices": [{"index": 0, "delta": {"tool_calls": [{"index": 0, "function": {"name": "ping", "arguments": '"1.1.1.1"}'}}]}}]},
        {"choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]},
    ]
    sse = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"

    client = OpenAICompatClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode()))
    )
    profile = {"base_url": "https://example.invalid/v1", "model": "demo-fast", "api_key": "k"}
    done_chunks = [c async for c in client.stream_chat(profile=profile, messages=[{"role": "user", "content": "hi"}]) if c.kind == "done"]
    calls = done_chunks[0].tool_calls
    assert [(c.id, c.name, c.arguments) for c in calls] == [
        ("call_a", "run_action", '{"x":1}'),
        ("call_b", "ping", '{"host":"1.1.1.1"}'),
    ]
