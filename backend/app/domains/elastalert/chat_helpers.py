"""Chat-oriented ElastAlert helpers: fuzzy alert-text lookup & batch comment-preserving patch preview."""
from __future__ import annotations

import asyncio
import re
from typing import Any

import httpx
import yaml
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import ElastAlertRule
from app.domains.elastalert.rules_engine import PatchOp
from app.domains.elastalert.sentence_helper import summarize_rule_doc
from app.domains.elastalert.service import preview_patch_rule_change
from app.domains.elastalert.stats_service import load_daily_stats_index

_QUOTE_RE = re.compile(r"[「『“\"【\[]([^」』”\"】\]]{2,80})[」』”\"】\]]")
_SPLIT_RE = re.compile(r"[\s,，。；;：:、/|（）()【】\[\]「」『』“”\"'!?！？]+")
_STOPWORDS = {
    "告警", "规则", "通知", "通知人", "触发", "一下", "帮我", "查看", "查询", "查找",
    "找出", "找到", "搜索", "关键字", "关键词", "包含", "含有", "监控", "配置",
    "反查", "修改", "调整", "阈值", "最近", "太吵", "太吵了", "收到", "对应", "这条",
    "那个", "所有", "全部", "名下", "负责", "的", "了", "把", "和", "与", "并", "请",
}


def _extract_tokens(query: str) -> tuple[list[str], list[str]]:
    quoted = [m.group(1).strip().lower() for m in _QUOTE_RE.finditer(query) if m.group(1).strip()]
    raw_tokens = [t.strip().lower() for t in _SPLIT_RE.split(query) if len(t.strip()) >= 2]
    filtered = [t for t in raw_tokens if t not in _STOPWORDS]
    tokens = filtered if filtered else raw_tokens
    # Preserve order while deduplicating
    seen: set[str] = set()
    uniq_tokens: list[str] = []
    for t in tokens:
        if t not in seen:
            seen.add(t)
            uniq_tokens.append(t)
    return quoted, uniq_tokens


def score_rule_match(
    r: ElastAlertRule,
    summary: dict[str, Any],
    *,
    query: str = "",
    notify_person: str | None = None,
    team: str | None = None,
    system: str | None = None,
) -> int:
    """Return >0 match score for a rule, or 0 if excluded. Supports pasted alert notifications."""
    notify_list: list[str] = [str(x).strip() for x in (summary.get("notify") or []) if str(x).strip()]
    notify_lower = [x.lower() for x in notify_list]
    if notify_person:
        np = notify_person.strip().lower()
        if np and not any(np == x or np in x for x in notify_lower):
            return 0
    if team and team.strip().lower() not in (r.team or "").lower():
        return 0
    if system and system.strip().lower() not in (r.system or "").lower():
        return 0

    q = (query or "").strip()
    if not q:
        return 1

    ql = q.lower()
    subject = str(summary.get("alert_subject") or "").lower()
    path = (r.normalized_path or "").lower()
    rname = (r.rule_name or "").lower()
    idx = (r.index_pattern or "").lower()
    notify_blob = " ".join(notify_lower)
    org_blob = f"{r.team} {r.system} {r.module}".lower()
    pdoc = summary.get("parsed_doc") if isinstance(summary.get("parsed_doc"), dict) else {}
    raw_flt = yaml.safe_dump(
        {"f": pdoc.get("filter"), "m": pdoc.get("match_bucket_filter")},
        allow_unicode=True,
    ) if (pdoc.get("filter") or pdoc.get("match_bucket_filter")) else ""
    filt = f"{summary.get('filter_preview') or ''} {summary.get('trigger_summary') or ''} {raw_flt}".lower()

    score = 0
    if subject and (subject in ql or ql in subject):
        score += 120
    if rname and (rname in ql or ql in rname):
        score += 90
    if path and ql in path:
        score += 80
    if idx and (idx.rstrip("*") in ql or ql in idx):
        score += 60

    quoted, tokens = _extract_tokens(q)
    for phrase in quoted:
        if subject and (phrase in subject or subject in phrase):
            score += 100
        elif phrase in filt:
            score += 95
        elif phrase in rname or phrase in path or phrase in idx:
            score += 65
        elif phrase in org_blob or phrase in notify_blob:
            score += 45

    token_hits = 0
    for tok in tokens:
        matched_tok = False
        if tok in subject:
            score += 32
            matched_tok = True
        if tok in rname or tok in path:
            score += 24
            matched_tok = True
        if tok in idx:
            score += 24
            matched_tok = True
        if tok in notify_blob:
            score += 22
            matched_tok = True
        if tok in org_blob:
            score += 18
            matched_tok = True
        if tok in filt:
            score += 14
            matched_tok = True
        if matched_tok:
            token_hits += 1

    # Bonus when every meaningful token matches
    if tokens and token_hits == len(tokens):
        score += 35
    return score


async def search_rules_scored(
    db: AsyncSession,
    *,
    query: str = "",
    target_id: str | None = None,
    rule_type: str | None = None,
    notify_person: str | None = None,
    team: str | None = None,
    system: str | None = None,
    limit: int = 30,
) -> tuple[list[dict[str, Any]], int]:
    _, stat_map, _ = await load_daily_stats_index(db, target_id=target_id, days=7)
    stmt = select(ElastAlertRule).order_by(ElastAlertRule.normalized_path)
    if target_id:
        stmt = stmt.where(ElastAlertRule.target_id == target_id)
    if rule_type:
        stmt = stmt.where(ElastAlertRule.rule_type == rule_type)
    rows = (await db.execute(stmt)).scalars().all()

    scored: list[dict[str, Any]] = []
    need_doc = bool((query or "").strip())
    for r in rows:
        summary = summarize_rule_doc(r.redacted_yaml, include_parsed_doc=need_doc)
        sc = score_rule_match(
            r, summary, query=query, notify_person=notify_person, team=team, system=system,
        )
        if sc <= 0:
            continue
        st = stat_map.get((r.target_id, r.rule_name)) or {}
        scored.append({
            "id": r.id,
            "target_id": r.target_id,
            "path": r.normalized_path,
            "name": r.rule_name,
            "alert_subject": summary["alert_subject"] or r.rule_name,
            "type": r.rule_type,
            "index": r.index_pattern,
            "team": r.team,
            "system": r.system,
            "module": r.module,
            "notify": summary["notify"],
            "trigger_summary": summary["trigger_summary"],
            "filter_preview": summary["filter_preview"],
            "enabled": r.is_enabled,
            "sha256": r.sha256,
            "yesterday_triggers": int(st.get("yesterday", 0)),
            "total_7d_triggers": int(st.get("total_7d", 0)),
            "match_score": sc,
        })

    scored.sort(
        key=lambda x: (x["match_score"], x["total_7d_triggers"], x["yesterday_triggers"]),
        reverse=True,
    )
    return scored[:limit], len(scored)


def _parse_notify_str(doc: dict[str, Any]) -> tuple[list[str], bool]:
    labels = doc.get("alertmanager_labels")
    has_labels = isinstance(labels, dict)
    raw = labels.get("notify") if has_labels else None
    if isinstance(raw, list):
        people = [str(x).strip() for x in raw if str(x).strip()]
    else:
        people = [p.strip() for p in re.split(r"[,，;\s]+", str(raw or "")) if p.strip()]
    return people, has_labels and ("notify" in labels)


def _compute_rule_batch_ops(
    doc: dict[str, Any],
    *,
    patch_mode: str,
    old_person: str = "",
    new_person: str = "",
    multiplier: float | None = None,
    new_num_events: int | None = None,
) -> tuple[list[PatchOp] | None, str, str, str]:
    """Return (ops, before_summary, after_summary, skip_reason)."""
    people, has_notify_key = _parse_notify_str(doc)
    old_p = old_person.strip()
    new_p = new_person.strip()

    if patch_mode == "replace_notify":
        if not old_p or not new_p:
            return None, "", "", "缺少待替换的旧通知人或新通知人"
        if not any(p.lower() == old_p.lower() for p in people):
            return None, ",".join(people), "", f"通知人中不含 `{old_p}`"
        updated: list[str] = []
        for p in people:
            cand = new_p if p.lower() == old_p.lower() else p
            if cand and not any(x.lower() == cand.lower() for x in updated):
                updated.append(cand)
        before_s, after_s = ",".join(people), ",".join(updated)
        op_type = "replace" if has_notify_key else "add"
        return [PatchOp(op=op_type, path="/alertmanager_labels/notify", value=after_s)], f"notify: {before_s}", f"notify: {after_s}", ""

    if patch_mode == "add_notify":
        if not new_p:
            return None, "", "", "缺少要新增的通知人"
        if any(p.lower() == new_p.lower() for p in people):
            return None, ",".join(people), "", f"已包含通知人 `{new_p}`"
        updated = [*people, new_p]
        before_s, after_s = ",".join(people) or "(空)", ",".join(updated)
        op_type = "replace" if has_notify_key else "add"
        return [PatchOp(op=op_type, path="/alertmanager_labels/notify", value=after_s)], f"notify: {before_s}", f"notify: {after_s}", ""

    if patch_mode == "remove_notify":
        if not old_p:
            return None, "", "", "缺少要移除的通知人"
        if not any(p.lower() == old_p.lower() for p in people):
            return None, ",".join(people), "", f"通知人中不含 `{old_p}`"
        updated = [p for p in people if p.lower() != old_p.lower()]
        if not updated:
            return None, ",".join(people), "", "移除后通知人将为空，已跳过以免规则失联"
        before_s, after_s = ",".join(people), ",".join(updated)
        return [PatchOp(op="replace", path="/alertmanager_labels/notify", value=after_s)], f"notify: {before_s}", f"notify: {after_s}", ""

    if patch_mode == "scale_threshold":
        cur = doc.get("num_events")
        if cur is None or not isinstance(cur, (int, float)):
            return None, "", "", f"规则类型 `{doc.get('type', '')}` 无 num_events 频次阈值，已跳过"
        cur_int = int(cur)
        if new_num_events is not None:
            nxt = max(1, int(new_num_events))
        elif multiplier is not None and multiplier > 0:
            nxt = max(1, int(round(cur_int * float(multiplier))))
        else:
            return None, "", "", "请提供 multiplier 或 new_num_events"
        if nxt == cur_int:
            return None, f"num_events={cur_int}", "", f"阈值已是 {cur_int}，无需变更"
        return [PatchOp(op="replace", path="/num_events", value=nxt)], f"num_events: {cur_int}", f"num_events: {nxt}", ""

    return None, "", "", f"不支持的批量修改模式 `{patch_mode}`"


async def preview_batch_rule_patch(
    db: AsyncSession,
    *,
    patch_mode: str,
    rule_ids: list[str] | None = None,
    notify_contains: str | None = None,
    team: str | None = None,
    system: str | None = None,
    query: str = "",
    top_noisy_limit: int | None = None,
    old_person: str = "",
    new_person: str = "",
    multiplier: float | None = None,
    new_num_events: int | None = None,
    max_rules: int = 20,
    secret_box: Any,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Generate comment-preserving AST patch previews for up to 20 matched rules."""
    cap = min(max(int(max_rules or 20), 1), 20)
    _, stat_map, _ = await load_daily_stats_index(db, days=7)
    target_rules: list[ElastAlertRule] = []

    if rule_ids:
        wanted_ids = list(dict.fromkeys(rule_ids[:cap]))
    else:
        matched, _ = await search_rules_scored(
            db, query=query, notify_person=notify_contains, team=team, system=system, limit=200,
        )
        if top_noisy_limit and top_noisy_limit > 0:
            matched.sort(key=lambda x: (x["total_7d_triggers"], x["yesterday_triggers"]), reverse=True)
            matched = [m for m in matched if m["total_7d_triggers"] > 0][: min(int(top_noisy_limit), cap)]
        else:
            matched = matched[:cap]
        wanted_ids = [item["id"] for item in matched]

    if wanted_ids:
        loaded = {
            rec.id: rec
            for rec in (await db.execute(select(ElastAlertRule).where(ElastAlertRule.id.in_(wanted_ids)))).scalars().all()
        }
        target_rules = [loaded[rid] for rid in wanted_ids if rid in loaded]

    items: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    candidates: list[tuple[ElastAlertRule, dict[str, Any], list[PatchOp], str, str]] = []
    for r in target_rules:
        summary = summarize_rule_doc(r.redacted_yaml, include_parsed_doc=True)
        doc = summary.get("parsed_doc")
        if not isinstance(doc, dict) or not doc:
            skipped.append({"rule_id": r.id, "relative_path": r.normalized_path, "alert_subject": summary["alert_subject"] or r.rule_name, "reason": "YAML 解析失败"})
            continue
        ops, before_s, after_s, skip_reason = _compute_rule_batch_ops(
            doc, patch_mode=patch_mode, old_person=old_person, new_person=new_person,
            multiplier=multiplier, new_num_events=new_num_events,
        )
        if not ops:
            skipped.append({"rule_id": r.id, "relative_path": r.normalized_path, "alert_subject": summary["alert_subject"] or r.rule_name, "reason": skip_reason})
            continue
        candidates.append((r, summary, ops, before_s, after_s))

    sem = asyncio.Semaphore(5)

    async def _preview_one(entry: tuple[ElastAlertRule, dict[str, Any], list[PatchOp], str, str]) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
        r, summary, ops, before_s, after_s = entry
        async with sem:
            try:
                prev = await preview_patch_rule_change(db, rule_id=r.id, operations=ops, secret_box=secret_box, transport=transport)
                st = stat_map.get((r.target_id, r.rule_name)) or {}
                return (
                    {
                        **prev,
                        "alert_subject": summary["alert_subject"] or r.rule_name,
                        "team": r.team,
                        "system": r.system,
                        "before_summary": before_s,
                        "after_summary": after_s,
                        "total_7d_triggers": int(st.get("total_7d", 0)),
                    },
                    None,
                )
            except Exception as exc:  # noqa: BLE001
                return (
                    None,
                    {"rule_id": r.id, "relative_path": r.normalized_path, "alert_subject": summary["alert_subject"] or r.rule_name, "reason": f"预览校验失败: {str(exc)[:120]}"},
                )

    for ok_item, skip_item in await asyncio.gather(*(_preview_one(c) for c in candidates)):
        if ok_item is not None:
            items.append(ok_item)
        elif skip_item is not None:
            skipped.append(skip_item)

    valid_count = sum(1 for it in items if bool((it.get("validation") or {}).get("ok")))
    mode_labels = {
        "replace_notify": f"通知人交接（{old_person} → {new_person}）",
        "add_notify": f"批量追加通知人（+{new_person}）",
        "remove_notify": f"批量移除通知人（-{old_person}）",
        "scale_threshold": f"批量降噪调整阈值（{f'×{multiplier}' if multiplier else f'→ {new_num_events}'}）",
    }
    return {
        "patch_mode": patch_mode,
        "mode_label": mode_labels.get(patch_mode, patch_mode),
        "total_matched": len(target_rules),
        "applicable_count": len(items),
        "valid_count": valid_count,
        "skipped_count": len(skipped),
        "items": items,
        "skipped": skipped,
    }
