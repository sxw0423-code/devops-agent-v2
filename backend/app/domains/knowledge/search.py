"""In-memory BM25 over a caller-visible corpus. No shared index or external tokenizer."""

from __future__ import annotations

import math
import re
from collections import Counter
from datetime import UTC, datetime, timedelta

_WORD = re.compile(r"[\u3400-\u9fff]+|/?[a-zA-Z0-9_]+(?:[./-][a-zA-Z0-9_]+)*")


def tokenize(text: str) -> list[str]:
    tokens = []
    for token in _WORD.findall(text.casefold()):
        tokens.append(token)
        if token[0] >= "\u3400":
            if len(token) > 2:
                tokens.extend(token[i : i + 2] for i in range(len(token) - 1))
        elif not re.fullmatch(r"\d+(?:\.\d+){3}", token):
            parts = re.split(r"[./_-]+", token)
            if len(parts) > 1:
                tokens.extend(p for p in parts if p)
    return tokens


def rank(
    query: str, documents: list[tuple[str, list[str], str]]
) -> list[tuple[int, float, str]]:
    """Return (input index, score, excerpt) ordered by relevance, preserving ties."""
    terms = set(tokenize(query))
    if not terms:
        return (
            []
            if query.strip()
            else [(i, 0.0, text[:180]) for i, (_, _, text) in enumerate(documents)]
        )

    frequencies = Counter()
    rows = []
    total_length = 0
    for title, tags, content in documents:
        heading = tokenize(" ".join([title, *tags]))
        body = tokenize(content)
        length = len(heading) + len(body)
        total_length += length
        head_hits = Counter(t for t in heading if t in terms)
        body_hits = Counter(t for t in body if t in terms)
        frequencies.update(head_hits.keys() | body_hits.keys())
        rows.append((length, head_hits, body_hits))

    avg_length = total_length / max(len(rows), 1) or 1
    idf = {
        t: math.log1p((len(rows) - n + 0.5) / (n + 0.5)) for t, n in frequencies.items()
    }
    results = []
    for i, (length, head_hits, body_hits) in enumerate(rows):
        norm = 1.2 * (0.25 + 0.75 * length / avg_length)
        score = sum(
            weight * idf[term] * count * 2.2 / (count + norm)
            for weight, hits in ((3, head_hits), (1, body_hits))
            for term, count in hits.items()
        )
        if score:
            text = documents[i][2]
            folded = text.casefold()
            pos = min((folded.find(t) for t in body_hits), default=0)
            start = max(0, pos - 48)
            results.append(
                (i, round(score, 6), ("…" if start else "") + text[start : start + 180])
            )
    return sorted(results, key=lambda item: -item[1])


def is_stale(verified_at: datetime) -> bool:
    if verified_at.tzinfo is None:  # SQLite and MySQL both return naive UTC timestamps.
        verified_at = verified_at.replace(tzinfo=UTC)
    return datetime.now(UTC) - verified_at > timedelta(days=180)
