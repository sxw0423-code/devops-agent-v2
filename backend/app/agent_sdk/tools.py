"""Declarative Pydantic v2 Tool specification and registry with self-healing validation."""
from __future__ import annotations

import hashlib
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, ValidationError

from app.agent_sdk.events import CardKind


@dataclass
class ToolCard:
    kind: CardKind
    title: str
    payload: dict[str, Any]


@dataclass
class ToolOutput:
    data: Any
    summary: str = ""
    cards: list[ToolCard] = field(default_factory=list)
    is_error: bool = False
    direct_reply: str | None = None

    def as_model_text(self, max_chars: int = 24_000) -> str:
        raw = self.data if isinstance(self.data, str) else json.dumps(self.data, ensure_ascii=False, default=str)
        if len(raw) > max_chars:
            return raw[:max_chars] + f"\n...[truncated {len(raw) - max_chars} chars]"
        return raw


ToolHandler = Callable[[BaseModel, Any], Awaitable[ToolOutput]]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    description: str
    args_model: type[BaseModel]
    handler: ToolHandler
    access: Literal["read", "propose"] = "read"
    parallel_safe: bool = False
    may_reply_directly: bool = False

    def to_openai_schema(self) -> dict[str, Any]:
        schema = self.args_model.model_json_schema()
        schema.pop("title", None)
        return {
            "type": "function",
            "function": {
                "name": self.name,
                "description": self.description,
                "parameters": schema,
            },
        }

    def parse_args(self, raw_args: str | dict[str, Any]) -> tuple[BaseModel | None, str | None]:
        try:
            payload = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
            if not isinstance(payload, dict):
                return None, "Tool arguments must be a JSON object."
            return self.args_model.model_validate(payload), None
        except json.JSONDecodeError as exc:
            return None, f"Invalid JSON arguments: {exc.msg}. Fix the JSON syntax and retry."
        except ValidationError as exc:
            errs = "; ".join(f"{'.'.join(str(x) for x in e['loc'])}: {e['msg']}" for e in exc.errors()[:5])
            return None, f"Argument validation failed ({errs}). Please correct the parameters and retry."


def call_signature_hash(name: str, args: dict[str, Any] | str) -> str:
    canonical = args if isinstance(args, str) else json.dumps(args, sort_keys=True, ensure_ascii=False, default=str)
    return hashlib.sha256(f"{name}:{canonical}".encode("utf-8")).hexdigest()[:24]
