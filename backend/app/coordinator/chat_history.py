"""Authoritative per-session ChatMessage ordering, sequencing, and LLM history hygiene."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from datetime import datetime, timezone

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ChatMessage


def _ts_key(dt: datetime | None) -> float:
    if dt is None:
        return 0.0
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc).timestamp()
    return dt.astimezone(timezone.utc).timestamp()


async def next_message_seq(db: AsyncSession, session_id: str) -> int:
    """Return a strictly monotonic base sequence for the next turn in a session."""
    max_seq, count = (
        await db.execute(
            select(
                func.coalesce(func.max(ChatMessage.seq), 0),
                func.count(ChatMessage.id),
            ).where(ChatMessage.session_id == session_id)
        )
    ).one()
    return max(int(max_seq or 0), int(count or 0))


def _ordered_turns(rows: Sequence[ChatMessage]) -> list[list[ChatMessage]]:
    """Deterministically order session messages by turn, guaranteeing user precedes assistant.

    Handles both new messages (with monotonic `seq > 0`) and legacy rows (`seq == 0`)
    stored on MySQL second-precision DATETIME columns where user & assistant share the
    exact same `created_at` and random UUID primary keys previously inverted their order.
    """
    groups: dict[str, list[ChatMessage]] = {}
    for m in rows:
        key = (m.turn_id or "").strip() or str(m.id or "")
        groups.setdefault(key, []).append(m)

    ordered_groups: list[tuple[tuple[int, int, float, str], list[ChatMessage]]] = []
    for grp in groups.values():
        grp.sort(
            key=lambda m: (
                0 if m.role == "user" else 1,
                int(getattr(m, "seq", 0) or 0),
                _ts_key(m.created_at),
                str(m.id or ""),
            )
        )
        seqs = [int(getattr(m, "seq", 0) or 0) for m in grp]
        has_seq = all(s > 0 for s in seqs)
        group_key = (
            1 if has_seq else 0,
            min(seqs) if has_seq else 0,
            min(_ts_key(m.created_at) for m in grp),
            min(str(m.id or "") for m in grp),
        )
        ordered_groups.append((group_key, grp))

    ordered_groups.sort(key=lambda item: item[0])
    return [grp for _, grp in ordered_groups]


def order_chat_messages(rows: Sequence[ChatMessage]) -> list[ChatMessage]:
    return [m for turn in _ordered_turns(rows) for m in turn]


async def load_session_messages(db: AsyncSession, session_id: str) -> Sequence[ChatMessage]:
    return (await db.execute(select(ChatMessage).where(ChatMessage.session_id == session_id))).scalars().all()


def build_llm_history(
    msgs: Sequence[ChatMessage],
    *,
    format_message: Callable[[ChatMessage], dict[str, str]],
    max_messages: int = 14,
) -> list[dict[str, str]]:
    """Build strictly alternating completed (user, assistant) history pairs for LLM input.

    - Re-orders messages deterministically so legacy inverted rows never leak dangling user turns.
    - Drops in-flight (`running` with empty content) or incomplete turns as a whole pair so
      a previous unfinished user message never concatenates with the current user turn.
    - Truncates on complete turn boundaries so history never begins with an orphan assistant message.
    """
    max_pairs = max(1, max_messages // 2)
    pairs: list[tuple[dict[str, str], dict[str, str]]] = []
    for grp in reversed(_ordered_turns(msgs)):
        user_msg = next((m for m in grp if m.role == "user"), None)
        asst_msg = next((m for m in grp if m.role == "assistant"), None)
        if user_msg is None or asst_msg is None:
            continue
        if asst_msg.status == "running" and not (asst_msg.content or "").strip():
            continue
        u_fmt = format_message(user_msg)
        a_fmt = format_message(asst_msg)
        if not (u_fmt.get("content") or "").strip() or not (a_fmt.get("content") or "").strip():
            continue
        pairs.append((u_fmt, a_fmt))
        if len(pairs) == max_pairs:
            break
    return [message for pair in reversed(pairs) for message in pair]
