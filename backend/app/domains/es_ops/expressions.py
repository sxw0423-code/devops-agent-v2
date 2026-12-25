"""Typed Scoped RunState (inputs/nodes/vars/env) and unified {{ expr | pipe }} evaluator."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any

from app.infra.crypto import crypto_transform

_EXPR_RE = re.compile(r"\{\{\s*(.+?)\s*\}\}")
_CALL_RE = re.compile(r"^([a-zA-Z_][a-zA-Z0-9_]*)(?:\((.*)\))?$")


@dataclass
class TypedRunState:
    """Two-layer strongly typed workflow state replacing V1's flat list[str] blackboard."""

    inputs: dict[str, Any] = field(default_factory=dict)
    nodes: dict[str, dict[str, Any]] = field(default_factory=dict)
    vars: dict[str, Any] = field(default_factory=dict)
    env: dict[str, Any] = field(default_factory=dict)

    def set_node_output(self, node_id: str, outputs: dict[str, Any]) -> None:
        self.nodes[node_id] = dict(outputs)

    def set_var(self, key: str, value: Any) -> None:
        self.vars[key] = value

    def resolve_path(self, path: str) -> Any:
        parts = [p for p in path.strip().split(".") if p]
        if not parts:
            return None
        root_map: dict[str, Any] = {
            "inputs": self.inputs,
            "nodes": self.nodes,
            "vars": self.vars,
            "env": self.env,
        }
        cur: Any = root_map.get(parts[0])
        rest = parts[1:]
        if cur is None and parts[0] in self.vars:
            cur = self.vars[parts[0]]
        elif cur is None and parts[0] in self.inputs:
            cur = self.inputs[parts[0]]
        for seg in rest:
            if cur is None:
                return None
            if isinstance(cur, dict):
                cur = cur.get(seg)
            elif isinstance(cur, list) and seg.isdigit():
                idx = int(seg)
                cur = cur[idx] if 0 <= idx < len(cur) else None
            else:
                return None
        return cur


def _parse_pipe_args(raw_args: str | None) -> list[str]:
    if not raw_args or not raw_args.strip():
        return []
    args: list[str] = []
    cur: list[str] = []
    quote: str | None = None
    for ch in raw_args:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
        elif ch in ("'", '"'):
            quote = ch
        elif ch == ",":
            args.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    args.append("".join(cur).strip())
    return args


def _apply_pipe(value: Any, stage: str) -> Any:
    m = _CALL_RE.match(stage.strip())
    if not m:
        raise ValueError(f"非法管道语法: {stage}")
    fn, args = m.group(1).lower(), _parse_pipe_args(m.group(2))

    if fn in {"sm3", "md5", "sha256", "base64_encode", "base64_decode"}:
        if value is None:
            return None
        if isinstance(value, list):
            return [crypto_transform(str(x), fn) for x in value]
        return crypto_transform(str(value), fn)
    if fn == "first":
        return value[0] if isinstance(value, list) and value else value
    if fn == "last":
        return value[-1] if isinstance(value, list) and value else value
    if fn == "count":
        return len(value) if isinstance(value, (list, dict, str)) else (0 if value is None else 1)
    if fn == "unique":
        if not isinstance(value, list):
            return value
        seen: set[str] = set()
        out = []
        for item in value:
            k = json.dumps(item, sort_keys=True, ensure_ascii=False, default=str)
            if k not in seen:
                seen.add(k)
                out.append(item)
        return out
    if fn == "pluck":
        key = args[0] if args else ""
        if not isinstance(value, list) or not key:
            return []
        return [item.get(key) for item in value if isinstance(item, dict) and key in item]
    if fn == "join":
        sep = args[0] if args else ","
        return sep.join(str(x) for x in value) if isinstance(value, list) else ("" if value is None else str(value))
    if fn == "sql_in":
        items = value if isinstance(value, list) else ([value] if value not in (None, "") else [])
        escaped = ["'" + str(x).replace("'", "''") + "'" for x in items[:100]]
        return ", ".join(escaped) if escaped else "''"
    if fn == "json_get":
        path = args[0] if args else ""
        obj = json.loads(value) if isinstance(value, str) else value
        for seg in path.split("."):
            if not seg:
                continue
            if isinstance(obj, dict):
                obj = obj.get(seg)
            elif isinstance(obj, list) and seg.isdigit():
                idx = int(seg)
                obj = obj[idx] if 0 <= idx < len(obj) else None
            else:
                return None
        return obj
    if fn == "regex":
        pat = args[0] if args else ""
        grp = int(args[1]) if len(args) > 1 and args[1].isdigit() else 1
        found = re.search(pat, "" if value is None else str(value))
        return found.group(grp) if found and grp <= (found.lastindex or 0) else (found.group(0) if found else None)
    if fn == "lower":
        return "" if value is None else str(value).lower()
    if fn == "upper":
        return "" if value is None else str(value).upper()
    if fn == "trim":
        return "" if value is None else str(value).strip()
    if fn == "default":
        fallback = args[0] if args else ""
        return fallback if value in (None, "", []) else value
    raise ValueError(f"不支持的管道函数: {fn}")


def eval_expression(expr: str, state: TypedRunState) -> Any:
    stages = [s.strip() for s in expr.split("|") if s.strip()]
    if not stages:
        return None
    val = state.resolve_path(stages[0])
    for pipe in stages[1:]:
        val = _apply_pipe(val, pipe)
    return val


def render_template(template: Any, state: TypedRunState) -> Any:
    if not isinstance(template, str):
        return template
    stripped = template.strip()
    full = _EXPR_RE.fullmatch(stripped)
    if full:
        return eval_expression(full.group(1), state)

    def _replace(match: re.Match[str]) -> str:
        val = eval_expression(match.group(1), state)
        if val is None:
            return ""
        if isinstance(val, (dict, list)):
            return json.dumps(val, ensure_ascii=False, default=str)
        return str(val)

    return _EXPR_RE.sub(_replace, template)


def extract_refs(text: str | None) -> list[str]:
    if not text:
        return []
    return [m.group(1).split("|", 1)[0].strip() for m in _EXPR_RE.finditer(text)]
