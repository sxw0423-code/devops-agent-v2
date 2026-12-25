"""Bounded session references. Never persist free text from a tool, user or model here."""
from __future__ import annotations

import json
import re
from ipaddress import ip_address
from typing import Any

from app.infra.crypto import redact_sensitive

_LIMITS = {"hosts": 8, "rule_ids": 6, "nginx_instance_ids": 4, "playbook_ids": 4, "approval_ids": 6}
_DOMAINS = ("elastalert", "host_ops", "nginx", "es_ops", "coordinator")
_STATUSES = {"completed", "needs_approval", "cancelled", "budget_reached", "error"}
_ID = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,79}")


def _items(value: Any) -> list:
    return value if isinstance(value, list) else []


def _remember(facts: dict, key: str, value: Any) -> None:
    if not isinstance(value, str):
        return
    if key == "hosts":
        try:
            if "%" in value:
                return
            value = str(ip_address(value))
        except ValueError:
            return
    elif not _ID.fullmatch(value) or re.search(r"\d{11}", value):
        return
    recent = facts.setdefault(key, [])
    if value in recent:
        recent.remove(value)
    recent.append(value)
    del recent[:-_LIMITS[key]]


def _clean(existing: dict) -> dict:
    facts = {}
    if not isinstance(existing, dict):
        return facts
    if existing.get("last_domain") in _DOMAINS:
        facts["last_domain"] = existing["last_domain"]
    for key in _LIMITS:
        for value in _items(existing.get(key)):
            _remember(facts, key, value)
    summaries = existing.get("domain_status")
    if isinstance(summaries, dict):
        for domain in _DOMAINS:
            status = summaries.get(domain)
            if isinstance(status, str) and status in _STATUSES:
                facts.setdefault("domain_status", {})[domain] = status
    return facts


def extract_turn_facts(
    existing: dict[str, Any], *, agent_id: str, cards: list[dict[str, Any]],
    tool_events: list[dict[str, Any]], status: str, domain_status: dict[str, str] | None = None,
) -> dict[str, Any]:
    facts = _clean(existing)
    for domain, state in (domain_status or {}).items():
        if domain in _DOMAINS and state in _STATUSES:
            facts.setdefault("domain_status", {})[domain] = state
    if agent_id in _DOMAINS:
        facts["last_domain"] = agent_id
        if status in _STATUSES:
            facts.setdefault("domain_status", {})[agent_id] = status

    def collect(ref: dict) -> None:
        for key, field in (("rule_ids", "rule_id"), ("nginx_instance_ids", "instance_id"),
                           ("playbook_ids", "playbook_id"), ("playbook_ids", "explicit_playbook_id"),
                           ("approval_ids", "approval_id")):
            _remember(facts, key, ref.get(field))
        for key in ("rule_ids", "approval_ids"):
            for value in _items(ref.get(key)):
                _remember(facts, key, value)
        for host in _items(ref.get("targets")) + _items(ref.get("nodes")):
            _remember(facts, "hosts", host)

    for event in tool_events:
        if not isinstance(event, dict) or event.get("ok") is False:
            continue
        if isinstance(event.get("arguments"), dict):
            collect(event["arguments"])
        _remember(facts, "approval_ids", event.get("approval_id"))
    for card in cards:
        if not isinstance(card, dict) or not isinstance(card.get("payload"), dict):
            continue
        payload = card["payload"]
        collect(payload)
        kind = card.get("kind")
        if kind == "nginx_probe_result":
            _remember(facts, "nginx_instance_ids", payload.get("id"))
        elif kind in ("rule_table", "batch_diff_proposal", "playbook_select"):
            for item in _items(payload.get("items")) + _items(payload.get("candidates")):
                if isinstance(item, dict):
                    collect(item)
                    if kind == "rule_table":
                        _remember(facts, "rule_ids", item.get("id"))
    return redact_sensitive(facts)


def format_context_facts_prompt(facts: dict[str, Any], *, max_chars: int = 1200) -> str:
    """Keep complete JSON and drop oldest references first if identifiers are long."""
    clean = redact_sensitive(_clean(facts))
    while clean:
        text = json.dumps(clean, ensure_ascii=False, separators=(",", ":"))
        if len(text) <= min(max_chars, 1200):
            return text
        lists = [key for key in _LIMITS if key in clean]
        if not lists:
            break
        key = max(lists, key=lambda k: len(clean[k]))
        clean[key].pop(0)
        if not clean[key]:
            del clean[key]
    return ""
