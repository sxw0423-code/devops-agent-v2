"""Unified V2 SSE event protocol and declarative rich card schemas."""
from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, Field

from app.agent_sdk.llm import normalize_usage
from app.infra.crypto import redact_sensitive

SSEEventType = Literal[
    "run.start",
    "plan.update",
    "thought.delta",
    "tool.call",
    "tool.result",
    "message.delta",
    "artifact.card",
    "run.done",
]

CardKind = Literal[
    "knowledge_draft",
    "timeline_evidence",
    "diff_proposal",
    "batch_diff_proposal",
    "playbook_select",
    "need_input",
    "playbook_draft",
    "nginx_probe_result",
    "nginx_change_preview",
    "rule_table",
    "host_ops_result",
    "host_ops_preview",
]


class SSEEvent(BaseModel):
    type: SSEEventType
    turn_id: str = ""
    agent: str = "coordinator"
    data: dict[str, Any] = Field(default_factory=dict)

    def to_wire(self) -> str:
        data = redact_sensitive(self.data)
        # The generic secret filter matches "token". Only restore numeric usage counters.
        if self.type == "run.done" and isinstance(self.data.get("usage"), dict):
            data["usage"] = normalize_usage(self.data["usage"])
        payload = {
            "type": self.type,
            "turn_id": self.turn_id,
            "agent": self.agent,
            "data": data,
        }
        return f"event: {self.type}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"


def card_event(
    *,
    kind: CardKind,
    title: str,
    payload: dict[str, Any],
    turn_id: str = "",
    agent: str = "coordinator",
    schema_version: int = 1,
) -> SSEEvent:
    return SSEEvent(
        type="artifact.card",
        turn_id=turn_id,
        agent=agent,
        data={
            "kind": kind,
            "schema_version": schema_version,
            "title": title,
            "payload": payload,
        },
    )
