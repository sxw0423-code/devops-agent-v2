"""Async OpenAI-compatible LLM client with dual-model profile and streaming tool_calls support."""
from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, Protocol

import httpx

from app.infra.audit import validate_outbound_url

logger = logging.getLogger("devops_agent_v2.llm")
_STREAM_OPTIONS_UNSUPPORTED: set[tuple[str, str]] = set()


def extract_json_object(text: str) -> dict[str, Any] | None:
    m = re.search(r"\{[\s\S]*\}", (text or "").strip())
    if not m:
        return None
    try:
        obj = json.loads(m.group(0))
        return obj if isinstance(obj, dict) else None
    except json.JSONDecodeError:
        return None


async def complete_text_with_llm(
    llm_client: Any,
    profile: dict[str, Any],
    messages: list[dict[str, Any]],
    *,
    timeout_seconds: float = 22.0,
) -> str:
    parts: list[str] = []

    async def _consume() -> None:
        async for chunk in llm_client.stream_chat(profile=profile, messages=messages, tools=None):
            if getattr(chunk, "kind", None) == "content" and getattr(chunk, "text", None):
                parts.append(str(chunk.text))

    await asyncio.wait_for(_consume(), timeout=timeout_seconds)
    return "".join(parts)


def normalize_usage(raw: dict[str, Any]) -> dict[str, int]:
    usage = {
        k: raw[k] for k in ("prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens")
        if type(raw.get(k)) is int and raw[k] >= 0
    }
    details = raw.get("prompt_tokens_details")
    cached = details.get("cached_tokens") if isinstance(details, dict) else None
    if cached is None:
        cached = raw.get("prompt_cache_hit_tokens")
    if type(cached) is int and cached >= 0:
        usage["cached_tokens"] = cached
    if "prompt_tokens" in usage and "completion_tokens" in usage:
        usage.setdefault("total_tokens", usage["prompt_tokens"] + usage["completion_tokens"])
    return usage

_TOKEN_SCRUB_RE = re.compile(
    r"(Bearer\s+[A-Za-z0-9._\-+/=]{8,}|AIza[0-9A-Za-z_\-]{20,}|sk-[A-Za-z0-9_\-]{16,})",
    re.IGNORECASE,
)


def _merge_extra_content(dst: dict[str, Any], src: dict[str, Any]) -> dict[str, Any]:
    merged = dict(dst)
    for k, v in src.items():
        if isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = _merge_extra_content(merged[k], v)
        else:
            merged[k] = v
    return merged


def _is_complete_json(text: str) -> bool:
    s = text.strip()
    if not s:
        return False
    try:
        json.loads(s)
        return True
    except json.JSONDecodeError:
        return False


def _merge_tool_name(existing: str, incoming: str) -> tuple[str, bool]:
    """Merge streaming function.name across incremental, cumulative, and full-repeat SSE servers."""
    if not incoming:
        return existing, False
    if not existing:
        return incoming, False
    ex_s, in_s = existing.strip(), incoming.strip()
    if ex_s and in_s == ex_s and len(ex_s) >= 2:
        return existing, True
    if len(ex_s) >= 3 and in_s.startswith(ex_s):
        return incoming, True
    return existing + incoming, False


def _merge_tool_arguments(existing: str, incoming: str, *, name_repeated: bool) -> str:
    """Merge streaming function.arguments without corrupting JSON on full-snapshot repeat chunks."""
    if not incoming:
        return existing
    if not existing:
        return incoming
    if name_repeated:
        if incoming == existing and _is_complete_json(existing):
            return existing
        if not _is_complete_json(existing) and incoming.startswith(existing) and _is_complete_json(incoming):
            return incoming
    return existing + incoming


def extract_http_error_detail(
    exc: httpx.HTTPStatusError,
    *,
    secrets_to_scrub: list[str] | None = None,
    max_len: int = 240,
) -> str:
    """Safely extract and sanitize concise upstream error text from an HTTPStatusError."""
    resp = getattr(exc, "response", None)
    if resp is None:
        return ""
    try:
        raw_bytes = resp.content
    except httpx.ResponseNotRead:
        return ""
    raw = raw_bytes.decode("utf-8", errors="replace").strip()
    detail = ""
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list) and parsed:
                parsed = parsed[0]
            if isinstance(parsed, dict):
                err_obj = parsed.get("error")
                if isinstance(err_obj, dict):
                    detail = str(err_obj.get("message") or err_obj.get("detail") or "")
                elif isinstance(err_obj, str):
                    detail = err_obj
                else:
                    detail = str(parsed.get("message") or parsed.get("detail") or "")
        except json.JSONDecodeError:
            detail = raw
    detail = " ".join((detail or raw).split())
    detail = _TOKEN_SCRUB_RE.sub("[REDACTED]", detail)
    for sec in secrets_to_scrub or ():
        if sec and len(sec) >= 6:
            detail = detail.replace(sec, "[REDACTED]")
    if len(detail) > max_len:
        detail = detail[: max_len - 3] + "..."
    return detail


@dataclass
class LLMToolCall:
    id: str
    name: str
    arguments: str
    extra_content: dict[str, Any] | None = None


@dataclass
class LLMStreamChunk:
    kind: str  # "thought" | "content" | "done"
    text: str = ""
    tool_calls: list[LLMToolCall] = field(default_factory=list)
    finish_reason: str = ""
    usage: dict[str, int] = field(default_factory=dict)


class LLMClientProtocol(Protocol):
    def stream_chat(
        self,
        *,
        profile: dict[str, Any],
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator[LLMStreamChunk]: ...


class OpenAICompatClient:
    """Streams OpenAI-compatible /chat/completions including reasoning_content and tool_calls."""

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._transport = transport

    async def stream_chat(
        self,
        *,
        profile: dict[str, Any],
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator[LLMStreamChunk]:
        base_url = validate_outbound_url(str(profile["base_url"])).rstrip("/")
        headers = {"Content-Type": "application/json"}
        api_key = str(profile.get("api_key") or "")
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        body: dict[str, Any] = {
            "model": profile["model"],
            "messages": messages,
            "temperature": float(profile.get("temperature", 0.1)),
            "stream": True,
        }
        if tools:
            body["tools"] = tools
            body["tool_choice"] = "auto"
        key = (base_url, str(profile["model"]))
        if key not in _STREAM_OPTIONS_UNSUPPORTED:
            body["stream_options"] = {"include_usage": True}

        timeout = httpx.Timeout(float(profile.get("timeout_seconds", 60)), connect=10.0)
        tool_acc: dict[int, dict[str, Any]] = {}
        id_to_idx: dict[str, int] = {}
        raw_idx_to_idx: dict[int, int] = {}
        finish_reason = ""
        usage: dict[str, int] = {}

        retried_transport = False
        while True:
            emitted = False
            try:
                async with httpx.AsyncClient(timeout=timeout, transport=self._transport) as client:
                    async with client.stream("POST", f"{base_url}/chat/completions", headers=headers, json=body) as resp:
                        if resp.status_code == 400 and not emitted and "stream_options" in body:
                            _STREAM_OPTIONS_UNSUPPORTED.add(key)
                            del body["stream_options"]
                            continue
                        if resp.status_code >= 400:
                            await resp.aread()
                            try:
                                resp.raise_for_status()
                            except httpx.HTTPStatusError as exc:
                                detail = extract_http_error_detail(exc, secrets_to_scrub=[api_key])
                                logger.warning(
                                    "LLM HTTP %s for model=%s: %s",
                                    resp.status_code,
                                    profile.get("model"),
                                    detail or "<empty>",
                                )
                                raise
                        async for line in resp.aiter_lines():
                            if not line or not line.startswith("data:"):
                                continue
                            raw = line[5:].strip()
                            if raw == "[DONE]":
                                break
                            try:
                                chunk = json.loads(raw)
                            except json.JSONDecodeError:
                                continue
                            if isinstance(chunk.get("usage"), dict):
                                usage.update(normalize_usage(chunk["usage"]))
                            choices = chunk.get("choices") or []
                            if not choices:
                                continue
                            choice = choices[0]
                            if choice.get("finish_reason"):
                                finish_reason = str(choice["finish_reason"])
                            delta = choice.get("delta") or {}
                            reasoning = delta.get("reasoning_content") or delta.get("reasoning") or ""
                            if reasoning:
                                emitted = True
                                yield LLMStreamChunk(kind="thought", text=str(reasoning))
                            content = delta.get("content") or ""
                            if content:
                                emitted = True
                                yield LLMStreamChunk(kind="content", text=str(content))
                            for pos, tc in enumerate(delta.get("tool_calls") or []):
                                emitted = True
                                tc_id = str(tc.get("id") or "")
                                raw_idx = tc.get("index")
                                if tc_id and tc_id in id_to_idx:
                                    idx = id_to_idx[tc_id]
                                elif raw_idx is not None:
                                    raw_i = int(raw_idx)
                                    cand = raw_idx_to_idx.get(raw_i, raw_i)
                                    existing_slot = tool_acc.get(cand)
                                    if existing_slot is not None and tc_id and existing_slot["id"] and existing_slot["id"] != tc_id:
                                        idx = max(tool_acc.keys(), default=-1) + 1
                                    else:
                                        idx = cand
                                    raw_idx_to_idx[raw_i] = idx
                                elif tc_id:
                                    idx = max(tool_acc.keys(), default=-1) + 1
                                else:
                                    idx = pos
                                if tc_id:
                                    id_to_idx[tc_id] = idx
                                slot = tool_acc.setdefault(idx, {"id": "", "name": "", "arguments": "", "extra_content": None})
                                if tc_id:
                                    slot["id"] = tc_id
                                if isinstance(tc.get("extra_content"), dict):
                                    slot["extra_content"] = _merge_extra_content(slot["extra_content"] or {}, tc["extra_content"])
                                fn = tc.get("function") or {}
                                name_repeated = False
                                if fn.get("name"):
                                    slot["name"], name_repeated = _merge_tool_name(slot["name"], str(fn["name"]))
                                if fn.get("arguments"):
                                    slot["arguments"] = _merge_tool_arguments(
                                        slot["arguments"], str(fn["arguments"]), name_repeated=name_repeated
                                    )
                break
            except (httpx.ReadError, httpx.RemoteProtocolError, httpx.ConnectError):
                if not retried_transport and not emitted:
                    retried_transport = True
                    usage.clear()
                    finish_reason = ""
                    tool_acc.clear()
                    id_to_idx.clear()
                    raw_idx_to_idx.clear()
                    continue
                raise

        calls = [
            LLMToolCall(
                id=slot["id"] or f"call_{i}",
                name=slot["name"].strip(),
                arguments=slot["arguments"] or "{}",
                extra_content=slot["extra_content"],
            )
            for i, (_, slot) in enumerate(sorted(tool_acc.items()))
            if slot["name"].strip()
        ]
        yield LLMStreamChunk(kind="done", tool_calls=calls, finish_reason=finish_reason, usage=usage)
