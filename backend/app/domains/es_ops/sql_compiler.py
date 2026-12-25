"""V2 SQL template compiler: safe quoting, ES/MySQL parameterization, and MATCH/IN/LIKE guards."""
from __future__ import annotations

import re
from typing import Any

from app.domains.es_ops.expressions import TypedRunState, eval_expression

_NEVER_MATCH = "__never_match__"
_EXPR_INNER_RE = re.compile(r"\{\{\s*(.+?)\s*\}\}")
_SQL_IN_PIPE_RE = re.compile(r"\|\s*sql_in\s*$", re.IGNORECASE)
_SQL_MASTER_RE = re.compile(
    r"""(?P<limit_tok>\bLIMIT\s+\{\{\s*(?P<limit_expr>.+?)\s*\}\})"""
    r"""|(?P<in_tok>\bIN\s*\(\s*\{\{\s*(?P<in_expr>.+?)\s*\}\}\s*\))"""
    r"""|(?P<match_call>MATCH\s*\(\s*(?P<mfield>"[^"]+"|[A-Za-z0-9_@.-]+)\s*,\s*(?:(?P<msq>'(?:[^']|'')*')|(?P<mdq>"[^"]*")|(?P<mbare>\{\{\s*.+?\s*\}\}))(?P<mrest>\s*,[^)]*)?\))"""
    r"""|(?P<sqlit>'(?:[^']|'')*')"""
    r"""|(?P<bare_tok>\{\{\s*(?P<bare_expr>.+?)\s*\}\})""",
    re.IGNORECASE,
)


def _sql_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def _eval_sql_expr(expr: str, state: TypedRunState, *, dialect: str = "es") -> Any:
    key = expr.strip()
    if key == "time_start":
        return (state.env.get("start_local") if dialect == "mysql" else state.env.get("start_utc")) or ""
    if key == "time_end":
        return (state.env.get("end_local") if dialect == "mysql" else state.env.get("end_utc")) or ""
    return eval_expression(key, state)


def _to_scalar_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, list):
        return "" if not val else str(val[0])
    return str(val)


def strip_sql_string_literals(sql: str) -> str:
    """Replace single-quoted SQL string literals (including backslash escapes) with empty quotes."""
    return re.sub(r"'(?:\\.|[^'\\]|'')*'", "''", sql or "")


def normalize_es_sql_literals(sql: str, params: list[Any] | None = None) -> tuple[str, list[Any]]:
    """Fix misquoted MATCH(\"f\", \"lit\") and empty MATCH(\"f\", '') on raw ES SQL calls."""
    existing = list(params or [])
    out_params: list[Any] = []
    scanner = re.compile(
        r"""(?P<match_bad>MATCH\s*\(\s*(?P<mfield>"[^"]+"|[A-Za-z0-9_@.-]+)\s*,\s*(?:"(?P<mlit>[^"]*)"|'(?P<mempty>\s*)')(?P<mrest>\s*,[^)]*)?\))"""
        r"""|(?P<sqlit>'(?:[^']|'')*')"""
        r"""|(?P<qmark>\?)""",
        re.IGNORECASE,
    )
    pos = 0

    def _sub(m: re.Match[str]) -> str:
        nonlocal pos
        if m.group("match_bad") is not None:
            raw = m.group("mlit") if m.group("mlit") is not None else ""
            val = raw if raw.strip() else _NEVER_MATCH
            rest = m.group("mrest") or ""
            if existing:
                out_params.append(val)
                return f'MATCH({m.group("mfield")}, ?{rest})'
            return f'MATCH({m.group("mfield")}, {_sql_quote(val)}{rest})'
        if m.group("sqlit") is not None:
            return m.group("sqlit")
        if pos < len(existing):
            out_params.append(existing[pos])
            pos += 1
        return "?"

    normalized = scanner.sub(_sub, sql or "")
    if pos < len(existing):
        out_params.extend(existing[pos:])
    return normalized, out_params


def compile_sql_template(
    raw_sql: str,
    state: TypedRunState,
    *,
    dialect: str = "es",
    max_in_values: int = 100,
) -> tuple[str, str, list[Any]]:
    """Compile V2 SQL template into (human_readable_sql, parameterized_sql, params).

    Handles all production ES SQL patterns cleanly:
    - Bare `{{ vars.x }}` / `{{ env.start_utc }}` / `{{ time_start }}`
    - Single-quoted `'{{ vars.x }}'` and `LIKE '%{{ vars.logid }}%'`
    - Misquoted `MATCH("field", "literal")` and empty `MATCH("field", {{ missing }})` -> `__never_match__`
    - `IN ({{ vars.ids }})` for both lists and single scalars
    - `LIMIT {{ n }}` as bounded integer literal
    """
    ph = "%s" if dialect == "mysql" else "?"
    params: list[Any] = []
    rendered_parts: list[str] = []
    compiled_parts: list[str] = []
    last = 0

    def _interp_inner(text: str) -> tuple[str, bool]:
        any_nonempty = False

        def _rep(mm: re.Match[str]) -> str:
            nonlocal any_nonempty
            val = _to_scalar_str(_eval_sql_expr(mm.group(1), state, dialect=dialect))
            if val.strip():
                any_nonempty = True
            return val

        return _EXPR_INNER_RE.sub(_rep, text), any_nonempty

    for m in _SQL_MASTER_RE.finditer(raw_sql or ""):
        chunk = raw_sql[last : m.start()]
        rendered_parts.append(chunk)
        compiled_parts.append(chunk)
        last = m.end()

        if m.group("limit_tok") is not None:
            raw_lim = _eval_sql_expr(m.group("limit_expr"), state, dialect=dialect)
            try:
                lim = max(1, min(1000, int(raw_lim)))
            except (TypeError, ValueError):
                lim = 50
            tok = f"LIMIT {lim}"
            rendered_parts.append(tok)
            compiled_parts.append(tok)
        elif m.group("in_tok") is not None:
            expr = _SQL_IN_PIPE_RE.sub("", m.group("in_expr")).strip()
            val = _eval_sql_expr(expr, state, dialect=dialect)
            if isinstance(val, list):
                items = [_to_scalar_str(x) for x in val[:max_in_values] if _to_scalar_str(x)]
            else:
                s = _to_scalar_str(val)
                items = [s] if s else []
            if not items:
                items = [_NEVER_MATCH]
            rendered_parts.append("IN (" + ", ".join(_sql_quote(v) for v in items) + ")")
            compiled_parts.append("IN (" + ", ".join(ph for _ in items) + ")")
            params.extend(items)
        elif m.group("match_call") is not None:
            field = m.group("mfield")
            rest = m.group("mrest") or ""
            if m.group("msq") is not None:
                lit = m.group("msq")
                inner = lit[1:-1].replace("''", "'")
                if not _EXPR_INNER_RE.search(inner) and inner.strip():
                    rendered_parts.append(m.group("match_call"))
                    compiled_parts.append(m.group("match_call"))
                    continue
                resolved, _ = _interp_inner(inner) if _EXPR_INNER_RE.search(inner) else (inner, bool(inner.strip()))
            elif m.group("mdq") is not None:
                inner = m.group("mdq")[1:-1]
                resolved, _ = _interp_inner(inner) if _EXPR_INNER_RE.search(inner) else (inner, bool(inner.strip()))
            else:
                expr = _EXPR_INNER_RE.match(m.group("mbare") or "")
                resolved = _to_scalar_str(_eval_sql_expr(expr.group(1), state, dialect=dialect)) if expr else ""
            safe_val = resolved if resolved.strip() else _NEVER_MATCH
            rendered_parts.append(f"MATCH({field}, {_sql_quote(safe_val)}{rest})")
            compiled_parts.append(f"MATCH({field}, {ph}{rest})")
            params.append(safe_val)
        elif m.group("sqlit") is not None:
            literal = m.group("sqlit")
            inner = literal[1:-1]
            if not _EXPR_INNER_RE.search(inner):
                rendered_parts.append(literal)
                compiled_parts.append(literal)
            else:
                raw_inner = inner.replace("''", "'")
                resolved, any_nonempty = _interp_inner(raw_inner)
                if not any_nonempty and ("%" in raw_inner or "_" in raw_inner) and resolved.strip("%_") == "":
                    resolved = f"%{_NEVER_MATCH}%"
                rendered_parts.append(_sql_quote(resolved))
                compiled_parts.append(ph)
                params.append(resolved)
        else:
            val_str = _to_scalar_str(_eval_sql_expr(m.group("bare_expr"), state, dialect=dialect))
            rendered_parts.append(_sql_quote(val_str))
            compiled_parts.append(ph)
            params.append(val_str)

    tail = (raw_sql or "")[last:]
    rendered_parts.append(tail)
    compiled_parts.append(tail)
    return "".join(rendered_parts), "".join(compiled_parts), params
