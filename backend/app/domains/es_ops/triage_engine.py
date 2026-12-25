"""Unified 5-Stage ES Ops Triage Engine (shared by /api/v1/triage Machine API & Chat Console)."""
from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.llm import LLMClientProtocol
from app.db.models import EsOpsPlaybook, EsOpsTriageRun
from app.domains.es_ops.dag_engine import (
    LlmExecutorFn,
    PlaybookGraph,
    QueryExecutorFn,
    execute_probe_subgraph,
    match_inline_entries,
    resolve_entry_probe_default_hours,
    run_dag,
)
from app.domains.es_ops.guardrails import parse_time_window
from app.domains.es_ops.profile_compiler import (
    ENTITY_META,
    ensure_routing_profile,
    extract_deterministic_entities,
    extract_slots_by_schema_fallback,
    filter_grounded_slots,
    format_required_groups_text,
    infer_graph_slot_specs,
    redact_complaint_text,
    redact_entities,
)

_TOKEN_RE = re.compile(r"[\u4e00-\u9fa5]{2,8}|[A-Za-z0-9_.-]{2,32}")
_PHRASE_SPLIT_RE = re.compile(r"[\s,，。；;：:、/|（）()【】\[\]「」『』“”\"'\-—·&]+")
_CJK_STOP = {
    "用户", "昨天", "今天", "提示", "系统", "异常", "麻烦", "帮我", "一下", "排查", "客诉", "原文",
    "日志", "报错", "失败", "问题", "页面", "显示", "出现", "无法", "查询", "处理", "综合", "信息",
    "is", "to", "of", "in", "on", "or", "at", "by", "an", "as", "be", "do", "no", "ok", "we", "it",
}
_STRICT_UNIVERSAL_KEYS = {"phone", "id_card", "idCard"}


def _playbook_phrases(pb: EsOpsPlaybook) -> list[str]:
    """Extract clean phrases from playbook tags/name/system/description to search IN complaint text (avoids broken CJK slicing)."""
    phrases: list[str] = []
    seen: set[str] = set()
    raw_sources = [*(pb.tags or []), pb.business_system or "", pb.name or "", pb.description or ""]
    for src in raw_sources:
        for seg in _PHRASE_SPLIT_RE.split(str(src)):
            s = seg.strip().lower()
            if len(s) < 2 or s in _CJK_STOP:
                continue
            if len(s) <= 8 and s not in seen:
                seen.add(s)
                phrases.append(s)
    return phrases


from app.agent_sdk.llm import extract_json_object as _extract_json_obj


@dataclass
class EvaluatedCandidate:
    playbook: EsOpsPlaybook
    profile: dict[str, Any]
    bucket: str  # A_READY | B_MISSING | C_LOW
    score: int
    matched_reasons: list[str] = field(default_factory=list)
    missing_params: list[dict[str, str]] = field(default_factory=list)
    missing_param_groups: list[list[dict[str, str]]] = field(default_factory=list)
    excluded_hit: bool = False


def _evaluate_param_readiness_groups(
    profile: dict[str, Any], entities: dict[str, Any]
) -> tuple[bool, list[dict[str, str]], list[list[dict[str, str]]]]:
    """Evaluate OR-of-AND required_input_groups: any single satisfied group means ready=True."""
    groups: list[list[str]] = profile.get("required_input_groups") or []
    if not groups:
        return True, [], []
    present = {k for k, v in entities.items() if v not in (None, "", []) and k != "time_window"}
    raw_missing_groups: list[list[str]] = []
    for grp in groups:
        miss = [k for k in grp if k not in present]
        if not miss:
            return True, [], []
        raw_missing_groups.append(miss)

    raw_missing_groups.sort(key=len)
    specs = {s["key"]: s for s in (profile.get("param_specs") or []) if isinstance(s, dict) and s.get("key")}

    def _to_spec(k: str) -> dict[str, str]:
        if k in specs:
            return specs[k]
        meta = ENTITY_META.get(k) or {}
        return {"key": k, "label": str(meta.get("label") or k), "hint": str(meta.get("hint") or "")}

    missing_groups: list[list[dict[str, str]]] = [[_to_spec(k) for k in grp] for grp in raw_missing_groups]
    seen: set[str] = set()
    missing_flat: list[dict[str, str]] = []
    for grp in missing_groups:
        for sp in grp:
            if sp["key"] not in seen:
                seen.add(sp["key"])
                missing_flat.append(sp)
    return False, missing_flat, missing_groups


def evaluate_playbook_buckets(
    playbooks: list[EsOpsPlaybook],
    complaint_text: str,
    entities: dict[str, Any],
    *,
    system_hint: str = "",
) -> list[EvaluatedCandidate]:
    """Stage 2: Deterministic required-parameter readiness + lexical/system/sample/index scoring."""
    ql = (complaint_text or "").lower()
    sys_hint_l = (system_hint or str(entities.get("business_system") or "")).strip().lower()
    raw_toks = [t.lower() for t in _TOKEN_RE.findall(complaint_text or "") if t.lower() not in _CJK_STOP]
    err_code = str(entities.get("error_code") or "").strip().lower()
    out: list[EvaluatedCandidate] = []

    for pb in playbooks:
        if not pb.enabled:
            continue
        prof = ensure_routing_profile(pb.graph or {}, pb.routing_profile)
        ready, missing, missing_groups = _evaluate_param_readiness_groups(prof, entities)
        score = 0
        reasons: list[str] = []
        bsys = (pb.business_system or "").strip().lower()
        name_l = (pb.name or "").lower()
        desc_l = (pb.description or "").lower()
        tags_l = " ".join(str(t).lower() for t in (pb.tags or []))
        samples_l = " ".join(str(s).lower() for s in (pb.sample_complaints or []))
        hints = prof.get("indexed_hints") or {}
        idx_blob = " ".join(str(x).lower() for x in [*(hints.get("indices") or []), *(hints.get("literals") or [])])

        if pb.id.lower() in ql or (name_l and name_l in ql):
            score += 120
            reasons.append("显式提及剧本名称/ID")
        if bsys and (bsys in ql or (sys_hint_l and (bsys in sys_hint_l or sys_hint_l in bsys))):
            score += 50
            reasons.append(f"业务系统命中({pb.business_system})")
        if err_code and (err_code in desc_l or err_code in samples_l or err_code in idx_blob):
            score += 55
            reasons.append(f"错误码命中({entities.get('error_code')})")

        tok_hits = 0
        matched_phrases: set[str] = set()
        for ph in _playbook_phrases(pb):
            if ph in ql and ph not in matched_phrases:
                matched_phrases.add(ph)
                score += 18 if ph in tags_l else 14
                tok_hits += 1
        for tok in raw_toks:
            if tok in matched_phrases:
                continue
            if tok in name_l or tok in tags_l:
                score += 20
                tok_hits += 1
            elif tok in desc_l or tok in samples_l:
                score += 14
                tok_hits += 1
            elif tok in idx_blob:
                score += 18
                tok_hits += 1
        if tok_hits:
            reasons.append(f"特征词命中×{tok_hits}")

        # Required parameter readiness & partial overlap bonus
        req_groups = prof.get("required_input_groups") or []
        present_keys = {k for k, v in entities.items() if v not in (None, "", []) and k != "time_window"}
        if ready and req_groups:
            score += 30
            reasons.append("必要参数齐备")
        elif not ready:
            best_overlap = max((len(set(g) & present_keys) for g in req_groups), default=0)
            if best_overlap > 0:
                score += best_overlap * 12
            if len(missing_groups) > 1:
                miss_desc = " 或 ".join("+".join(m["label"] for m in grp) for grp in missing_groups)
            else:
                miss_desc = ",".join(m["label"] for m in missing)
            reasons.append(f"缺必要参数({miss_desc})")

        # Soft check exclude_when keywords
        excl_hit = False
        excl = (pb.exclude_when or "").strip().lower()
        if excl:
            for et in _TOKEN_RE.findall(excl):
                if et not in _CJK_STOP and len(et) >= 2 and et in ql and et not in name_l:
                    score -= 35
                    excl_hit = True
                    reasons.append(f"命中排除线索({et})")
                    break

        bucket = "A_READY" if ready else "B_MISSING"
        if score <= 0 and not (ready and len(playbooks) <= 3):
            bucket = "C_LOW"
        out.append(EvaluatedCandidate(pb, prof, bucket, score, reasons, missing, missing_groups, excl_hit))

    out.sort(key=lambda c: (0 if c.bucket == "A_READY" else (1 if c.bucket == "B_MISSING" else 2), -c.score))
    return out


_CLASSIFY_PROMPT = """你是 ES 运维剧本路由器与槽位绑定器（剧本契约驱动，无字段枚举）。
请对照「用户原文」「已预抽取实体」与「候选剧本目录（每个剧本给出 required_input_groups、required_rule 与 param_specs 入参契约）」，严格输出 JSON：
{
  "decision": "select|ambiguous|missing_input|none",
  "playbook_id": "仅 select/missing_input 时填主选剧本 ID",
  "reason": "简短中文原因",
  "candidates": [
    {"playbook_id": "剧本ID", "extracted_inputs": {"该剧本所需字段key": "从原文原样提取的值"}}
  ]
}
核心规则（严禁编造参数）：
1. **必填参数组语义（极其重要）**：`required_input_groups` 是二维数组，**外层数组为「或（OR）」关系、内层数组为「且（AND）」关系**——只要满足**任意一组**即视为必填参数齐备！例如 `[["merchant_orderid"], ["invoice"]]` 表示原文中只要提供了商户订单号 **或** 发票号其中任意一个就已满足执行条件，**绝不要要求两者同时提供，也绝不要因未提供另一项而判 missing_input 或在 reason 中说缺少另一项**。
2. 按每个候选剧本自己的 required_input_groups / param_specs，从原文中提取已出现的参数值填入 extracted_inputs；每个值必须是用户原文中真实出现的子串，原文没有则不填（留 {}）。
3. 若唯一剧本高置信匹配：原文已满足任意一组必填入参 -> decision="select"；所有组均未满足 -> decision="missing_input"；candidates 放该剧本 1 项。
4. 若 2~4 个剧本都合理（例如用户仅贴了一串无上下文的裸编码/编号，或未说清具体业务环节），将这 2~4 个候选放入 candidates，并为**每个候选各自尝试绑定**原文中的对应编码写入其 extracted_inputs，设 decision="ambiguous"，交给后端并发首跳只读探针查真实 ES 日志自动锁定。
5. 仅当用户输入与所有候选剧本明显无关时 -> decision="none", candidates=[]。只输出严格 JSON。"""


def _allowed_slot_keys(c: EvaluatedCandidate) -> set[str]:
    keys: set[str] = set(ENTITY_META.keys()) | {"customerName"}
    for grp in c.profile.get("required_input_groups") or []:
        keys.update(str(k) for k in grp if k)
    for sp in c.profile.get("param_specs") or []:
        if isinstance(sp, dict) and sp.get("key"):
            keys.add(str(sp["key"]))
    try:
        graph = PlaybookGraph.model_validate(c.playbook.graph or {})
        for sp in infer_graph_slot_specs(graph):
            if sp.get("key"):
                keys.add(str(sp["key"]))
    except Exception:  # noqa: BLE001
        pass
    return keys


def _select_llm_pool(candidates: list[EvaluatedCandidate]) -> list[EvaluatedCandidate]:
    """Send all enabled playbooks when catalog <= 20 (zero recall loss for bare unknown tokens)."""
    ranked = sorted(candidates, key=lambda c: c.score, reverse=True)
    if len(ranked) <= 20:
        return ranked
    pool = list(ranked[:12])
    seen = {c.playbook.id for c in pool}
    for c in ranked[12:]:
        if len(pool) >= 15:
            break
        req_groups = c.profile.get("required_input_groups") or []
        probe_ready = bool(c.playbook.probe_enabled and (c.profile.get("entry_probe_plan") or {}).get("probe_ready"))
        if probe_ready and any(len(g) == 1 for g in req_groups) and c.playbook.id not in seen:
            pool.append(c)
            seen.add(c.playbook.id)
    return pool


def _parse_joint_candidates(
    parsed: dict[str, Any],
    by_id: dict[str, EvaluatedCandidate],
    complaint_text: str,
    explicit_inputs: dict[str, Any] | None,
) -> tuple[list[str], dict[str, dict[str, Any]]]:
    """Parse both new `candidates: [{playbook_id, extracted_inputs}]` and legacy `playbook_id`/`candidate_ids`."""
    ordered_ids: list[str] = []
    bound_map: dict[str, dict[str, Any]] = {}
    raw_cands = parsed.get("candidates")
    if isinstance(raw_cands, list):
        for item in raw_cands:
            if not isinstance(item, dict):
                continue
            pid = str(item.get("playbook_id") or "").strip()
            if pid not in by_id:
                continue
            if pid not in ordered_ids:
                ordered_ids.append(pid)
            allowed = _allowed_slot_keys(by_id[pid])
            verified = filter_grounded_slots(item.get("extracted_inputs"), allowed, complaint_text, explicit_inputs)
            if verified:
                bound_map[pid] = verified
    for pid_raw in [parsed.get("playbook_id"), *(parsed.get("candidate_ids") or [])]:
        pid = str(pid_raw or "").strip()
        if pid and pid in by_id and pid not in ordered_ids:
            ordered_ids.append(pid)
    return ordered_ids[:4], bound_map


async def _classify_candidates_narrow(
    *,
    complaint_text: str,
    entities: dict[str, Any],
    candidates: list[EvaluatedCandidate],
    llm_client: LLMClientProtocol | None,
    llm_profile: dict[str, Any] | None,
    explicit_inputs: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Stage 3: Schema-driven Joint Routing + Grounded Slot Binding (with deterministic offline fallback)."""
    if not candidates:
        return {"decision": "none", "playbook_id": None, "candidate_ids": [], "bound_inputs": {}, "reason": "暂无已启用剧本"}

    by_id = {c.playbook.id: c for c in candidates}
    by_score = sorted(candidates, key=lambda c: c.score, reverse=True)
    top1 = by_score[0]
    top2 = by_score[1] if len(by_score) > 1 else None
    has_llm = bool(llm_client and llm_profile and llm_profile.get("base_url") and llm_profile.get("model"))

    # Fast deterministic shortcut ONLY when user explicitly named a playbook AND either it's already A_READY
    # or its missing params are purely strict universal formats (phone/id_card) already checked deterministically.
    if top1.score >= 120 and (top2 is None or top1.score - top2.score >= 30):
        miss_keys = {m["key"] for m in top1.missing_params}
        if top1.bucket == "A_READY" or (miss_keys and miss_keys.issubset(_STRICT_UNIVERSAL_KEYS)):
            dec = "select" if top1.bucket == "A_READY" else "missing_input"
            return {"decision": dec, "playbook_id": top1.playbook.id, "candidate_ids": [top1.playbook.id], "bound_inputs": {}, "reason": "；".join(top1.matched_reasons[:3])}

    if has_llm:
        llm_pool = _select_llm_pool(candidates)
        compact_cands = [
            {
                "id": c.playbook.id,
                "name": c.playbook.name,
                "business_system": c.playbook.business_system,
                "description": (c.playbook.description or "")[:180],
                "samples": (c.playbook.sample_complaints or [])[:2],
                "exclude_when": (c.playbook.exclude_when or "")[:120],
                "required_input_groups": c.profile.get("required_input_groups") or [],
                "required_rule": format_required_groups_text(
                    c.profile.get("required_input_groups") or [], c.profile.get("param_specs") or []
                ),
                "param_specs": c.profile.get("param_specs") or [],
                "probe_ready": bool(c.playbook.probe_enabled and (c.profile.get("entry_probe_plan") or {}).get("probe_ready")),
            }
            for c in llm_pool
        ]
        user_payload = json.dumps(
            {
                "complaint": (complaint_text or "")[:4000],
                "pre_extracted": {k: v for k, v in entities.items() if k != "time_window"},
                "candidates": compact_cands,
            },
            ensure_ascii=False,
        )
        try:
            buf = ""
            async for chunk in llm_client.stream_chat(  # type: ignore[union-attr]
                profile=llm_profile,  # type: ignore[arg-type]
                messages=[{"role": "system", "content": _CLASSIFY_PROMPT}, {"role": "user", "content": user_payload}],
            ):
                if chunk.kind == "content":
                    buf += chunk.text
            parsed = _extract_json_obj(buf)
            if parsed and parsed.get("decision") in {"select", "ambiguous", "missing_input", "none"}:
                cids, bound_map = _parse_joint_candidates(parsed, by_id, complaint_text, explicit_inputs)
                reason = str(parsed.get("reason") or "模型识别")
                if parsed["decision"] == "none" or not cids:
                    return {"decision": "none", "playbook_id": None, "candidate_ids": [], "bound_inputs": {}, "reason": reason}
                if parsed["decision"] in {"select", "missing_input"}:
                    pid = cids[0]
                    return {"decision": parsed["decision"], "playbook_id": pid, "candidate_ids": [pid], "bound_inputs": bound_map, "reason": reason}
                if len(cids) == 1:
                    return {"decision": "select", "playbook_id": cids[0], "candidate_ids": cids, "bound_inputs": bound_map, "reason": reason}
                return {"decision": "ambiguous", "playbook_id": None, "candidate_ids": cids, "bound_inputs": bound_map, "reason": reason}
        except Exception:  # noqa: BLE001
            pass

    # Offline / no-LLM deterministic fallback
    viable = [c for c in by_score if c.bucket in {"A_READY", "B_MISSING"} and c.score > 0][:8]
    if not viable:
        return {"decision": "none", "playbook_id": None, "candidate_ids": [], "bound_inputs": {}, "reason": "未命中匹配的已发布剧本"}
    vtop1 = viable[0]
    vtop2 = viable[1] if len(viable) > 1 else None
    if len(viable) == 1 and vtop1.score >= 35:
        dec = "select" if vtop1.bucket == "A_READY" else "missing_input"
        return {"decision": dec, "playbook_id": vtop1.playbook.id, "candidate_ids": [vtop1.playbook.id], "bound_inputs": {}, "reason": "；".join(vtop1.matched_reasons[:3])}
    if vtop2 is not None and vtop1.score >= 55 and (vtop1.score - vtop2.score) >= 30 and not vtop1.excluded_hit:
        dec = "select" if vtop1.bucket == "A_READY" else "missing_input"
        return {"decision": dec, "playbook_id": vtop1.playbook.id, "candidate_ids": [vtop1.playbook.id], "bound_inputs": {}, "reason": "；".join(vtop1.matched_reasons[:3])}
    close_ready = [c.playbook.id for c in viable if c.bucket == "A_READY" and c.score >= vtop1.score - 20][:4]
    if len(close_ready) >= 2:
        return {"decision": "ambiguous", "playbook_id": None, "candidate_ids": close_ready, "bound_inputs": {}, "reason": "多个剧本分值接近，需首跳探针或确认"}
    dec = "select" if vtop1.bucket == "A_READY" else "missing_input"
    return {"decision": dec, "playbook_id": vtop1.playbook.id, "candidate_ids": [vtop1.playbook.id], "bound_inputs": {}, "reason": "；".join(vtop1.matched_reasons[:3])}


def _candidate_summary_dict(
    c: EvaluatedCandidate,
    probe: dict[str, Any] | None = None,
    bound_entities: dict[str, Any] | None = None,
) -> dict[str, Any]:
    bucket = c.bucket
    missing_params = c.missing_params
    missing_groups = c.missing_param_groups
    reasons = list(c.matched_reasons)
    if bound_entities is not None:
        is_ready, m_flat, m_groups = _evaluate_param_readiness_groups(c.profile, bound_entities)
        if is_ready:
            bucket = "A_READY"
            missing_params = []
            missing_groups = []
            reasons = [r for r in reasons if not r.startswith("缺必要参数")]
            if "必要参数齐备" not in reasons:
                reasons.append("必要参数齐备")
        else:
            missing_params = m_flat
            missing_groups = m_groups
    req_groups = c.profile.get("required_input_groups") or []
    param_specs = c.profile.get("param_specs") or []
    ep = c.profile.get("entry_probe_plan") or {}
    plan_hours = int(ep.get("default_hours") or 24)
    out = {
        "playbook_id": c.playbook.id,
        "name": c.playbook.name,
        "business_system": c.playbook.business_system,
        "description": (c.playbook.description or "")[:160],
        "bucket": bucket,
        "score": c.score,
        "matched_reasons": reasons,
        "missing_params": missing_params,
        "missing_param_groups": missing_groups,
        "required_input_groups": req_groups,
        "required_rule": format_required_groups_text(req_groups, param_specs),
        "required_params": param_specs,
        "probe_enabled": bool(c.playbook.probe_enabled),
        "probe_ready": bool(ep.get("probe_ready")),
        "default_hours": plan_hours,
    }
    if probe is not None:
        out.update({
            "probe_ok": bool(probe.get("ok")),
            "probe_hit_count": int(probe.get("hit_count") or 0),
            "probe_error_hit": bool(probe.get("error_hit")),
            "sample_snippet": str(probe.get("sample_snippet") or ""),
            "probe_latency_ms": float(probe.get("latency_ms") or 0.0),
            "probe_default_hours": int(probe.get("default_hours") or plan_hours),
            "probe_time_window": probe.get("time_window") or {},
            "probe_error": str(probe.get("error") or ""),
        })
    return out


async def _run_first_hop_probes(
    candidates: list[EvaluatedCandidate],
    *,
    inputs: dict[str, Any],
    candidate_inputs: dict[str, dict[str, Any]] | None = None,
    query_executor: QueryExecutorFn,
    mapping_lookup: Any = None,
    probe_timeout_seconds: float = 30.0,
    prefer_error_probe: bool = True,
) -> tuple[str, EvaluatedCandidate | None, dict[str, dict[str, Any]], list[dict[str, Any]]]:
    """Stage 4: Concurrently probe 2..4 colliding READY playbooks using each candidate's own bound inputs."""
    cand_map = candidate_inputs or {}
    probeable = [
        c for c in candidates[:4]
        if _evaluate_param_readiness_groups(c.profile, cand_map.get(c.playbook.id, inputs))[0]
        and c.playbook.probe_enabled
        and (c.profile.get("entry_probe_plan") or {}).get("probe_ready")
    ]
    if len(probeable) < 2:
        return "ambiguous", None, {}, [_candidate_summary_dict(c, bound_entities=cand_map.get(c.playbook.id)) for c in candidates[:4]]

    async def _probe_one(c: EvaluatedCandidate) -> tuple[EvaluatedCandidate, dict[str, Any]]:
        graph = PlaybookGraph.model_validate(c.playbook.graph or {})
        c_inputs = cand_map.get(c.playbook.id, inputs)
        res = await execute_probe_subgraph(
            graph,
            c.profile["entry_probe_plan"],
            inputs=c_inputs,
            query_executor=query_executor,
            mapping_lookup=mapping_lookup,
            max_rows=20,
            timeout_seconds=probe_timeout_seconds,
        )
        return c, res

    results = await asyncio.gather(*(_probe_one(c) for c in probeable))
    enriched = [_candidate_summary_dict(c, r, bound_entities=cand_map.get(c.playbook.id)) for c, r in results]
    enriched.sort(key=lambda x: (1 if x.get("probe_error_hit") else 0, int(x.get("probe_hit_count") or 0), int(x.get("score") or 0)), reverse=True)

    hits = [(c, r) for c, r in results if r.get("ok") and int(r.get("hit_count") or 0) > 0]
    if len(hits) == 1:
        win_c, win_r = hits[0]
        return "resolved_by_probe", win_c, win_r.get("precomputed_nodes") or {}, enriched

    if len(hits) > 1 and prefer_error_probe:
        err_hits = [(c, r) for c, r in hits if r.get("error_hit")]
        if len(err_hits) == 1:
            win_c, win_r = err_hits[0]
            return "resolved_by_error_probe", win_c, win_r.get("precomputed_nodes") or {}, enriched
        return "ambiguous", None, {}, enriched

    if len(hits) > 1:
        return "ambiguous", None, {}, enriched

    # All probes ran cleanly with 0 hits (or errored)
    any_ok = any(r.get("ok") for _, r in results)
    return ("probe_empty" if any_ok else "ambiguous"), None, {}, enriched


async def run_triage(
    db: AsyncSession,
    *,
    complaint_text: str,
    inputs: dict[str, Any] | None = None,
    query_executor: QueryExecutorFn,
    llm_client: LLMClientProtocol | None = None,
    fast_profile: dict[str, Any] | None = None,
    llm_executor: LlmExecutorFn | None = None,
    mapping_lookup: Any = None,
    explicit_playbook_id: str | None = None,
    allow_first_hop_probe: bool = True,
    probe_timeout_seconds: float = 30.0,
    prefer_error_probe: bool = True,
    dry_run_routing_only: bool = False,
    channel: str = "api_v1",
    actor: str = "system",
    persist_run: bool = True,
    existing_run_id: str | None = None,
    cancel_check: Any = None,
    on_stage: Callable[[str, dict[str, Any]], Awaitable[None]] | None = None,
    on_dag_progress: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> dict[str, Any]:
    """Unified EsOpsTriageEngine driving both /api/v1/triage and Chat Console."""
    started = time.perf_counter()

    async def _emit_stage(stage: str, detail: dict[str, Any]) -> None:
        if on_stage is not None:
            try:
                await on_stage(stage, detail)
            except Exception:  # noqa: BLE001
                pass
    entities = extract_deterministic_entities(complaint_text, inputs)
    playbooks = (await db.execute(select(EsOpsPlaybook).where(EsOpsPlaybook.enabled.is_(True)))).scalars().all()

    # Enrich entities via inline node mappings first, then fallback to legacy mapping_group table
    for pb in playbooks:
        for nd in (pb.graph or {}).get("nodes") or []:
            if isinstance(nd, dict) and nd.get("type") == "intake":
                for mp in (nd.get("config") or {}).get("mappings") or []:
                    grp = str(mp.get("group") or "").strip()
                    src = str(mp.get("source") or "").strip()
                    tgt = str(mp.get("target") or "").strip()
                    if not tgt or tgt in entities:
                        continue
                    src_text = str(entities.get(src) or complaint_text)
                    val = match_inline_entries(mp.get("entries"), src_text) if mp.get("entries") else None
                    if val is None and grp:
                        if mapping_lookup is None:
                            from app.domains.es_ops.agent import build_mapping_lookup
                            mapping_lookup = await build_mapping_lookup(db)
                        val = mapping_lookup(grp, src_text)
                    if val is not None:
                        entities[tgt] = val
                        if src and src not in entities:
                            entities[src] = val if isinstance(val, str) else ",".join(val)

    run_inputs = {"complaint_text": complaint_text, **{k: v for k, v in entities.items() if k != "time_window"}}
    evaluated = evaluate_playbook_buckets(playbooks, complaint_text, entities)
    eval_by_id = {c.playbook.id: c for c in evaluated}

    probe_resolved = False
    winning_precomputed: dict[str, dict[str, Any]] = {}
    selected: EvaluatedCandidate | None = None
    selected_run_inputs: dict[str, Any] = run_inputs
    final_status = "unsupported_scenario"
    final_mode = "none"
    match_reason = ""
    candidates_out: list[dict[str, Any]] = [_candidate_summary_dict(c) for c in evaluated[:6]]
    missing_params: list[dict[str, str]] = []
    missing_param_groups: list[list[dict[str, str]]] = []
    required_rule = ""

    def _resolve_cand_inputs(
        cand: EvaluatedCandidate, bound: dict[str, Any] | None = None
    ) -> tuple[dict[str, Any], dict[str, Any], bool, list[dict[str, str]], list[list[dict[str, str]]]]:
        merged = {**entities, **(bound or {})}
        for k, v in (inputs or {}).items():
            if v not in (None, "", []):
                merged[str(k)] = v
        # Zero-enum offline schema fallback across ALL unsatisfied OR groups
        ready_now, miss_now, miss_groups = _evaluate_param_readiness_groups(cand.profile, merged)
        if not ready_now and miss_now:
            fb = extract_slots_by_schema_fallback(complaint_text, miss_now)
            for k, v in fb.items():
                if k not in merged:
                    merged[k] = v
            ready_now, miss_now, miss_groups = _evaluate_param_readiness_groups(cand.profile, merged)
        c_run = {"complaint_text": complaint_text, **{k: v for k, v in merged.items() if k != "time_window"}}
        return merged, c_run, ready_now, miss_now, miss_groups

    if explicit_playbook_id and explicit_playbook_id in eval_by_id:
        cand = eval_by_id[explicit_playbook_id]
        extra_bound: dict[str, Any] = {}
        _, _, r0, m0, _ = _resolve_cand_inputs(cand)
        if not r0 and m0 and llm_executor is not None:
            from app.domains.es_ops.profile_compiler import extract_slots_with_llm

            extra_bound = await extract_slots_with_llm(complaint_text, m0, llm_executor, inputs)
        merged_e, c_run, is_ready, c_miss, c_miss_groups = _resolve_cand_inputs(cand, extra_bound)
        selected = cand
        candidates_out = [_candidate_summary_dict(cand, bound_entities=merged_e)] + [
            _candidate_summary_dict(c) for c in evaluated[:5] if c.playbook.id != cand.playbook.id
        ]
        if not is_ready:
            final_status, missing_params, missing_param_groups = "need_input", c_miss, c_miss_groups
            required_rule = format_required_groups_text(c_miss_groups)
            match_reason = "显式指定剧本但缺少必要参数"
        else:
            entities, selected_run_inputs = merged_e, c_run
            final_status, match_reason = "resolved", "显式指定剧本"
    else:
        await _emit_stage("classifying", {"label": "ES 客诉分诊 · 正在匹配排查剧本"})
        cls = await _classify_candidates_narrow(
            complaint_text=complaint_text, entities=entities, candidates=evaluated,
            llm_client=llm_client, llm_profile=fast_profile, explicit_inputs=inputs,
        )
        match_reason = cls.get("reason") or ""
        dec = cls["decision"]
        bound_map: dict[str, dict[str, Any]] = cls.get("bound_inputs") or {}
        if dec in {"select", "missing_input"} and cls["playbook_id"] in eval_by_id:
            cand = eval_by_id[cls["playbook_id"]]
            merged_e, c_run, is_ready, c_miss, c_miss_groups = _resolve_cand_inputs(cand, bound_map.get(cand.playbook.id))
            selected = cand
            candidates_out = [_candidate_summary_dict(cand, bound_entities=merged_e)] + [
                _candidate_summary_dict(c) for c in evaluated[:5] if c.playbook.id != cand.playbook.id
            ]
            if is_ready:
                entities, selected_run_inputs, final_status = merged_e, c_run, "resolved"
            else:
                final_status, missing_params, missing_param_groups = "need_input", c_miss, c_miss_groups
                required_rule = format_required_groups_text(c_miss_groups)
        elif dec == "ambiguous":
            amb_cands = [eval_by_id[cid] for cid in cls["candidate_ids"] if cid in eval_by_id]
            cand_inputs_map: dict[str, dict[str, Any]] = {}
            cand_entities_map: dict[str, dict[str, Any]] = {}
            ready_amb: list[EvaluatedCandidate] = []
            for ac in amb_cands:
                me, cr, ok_r, _, _ = _resolve_cand_inputs(ac, bound_map.get(ac.playbook.id))
                cand_entities_map[ac.playbook.id] = me
                cand_inputs_map[ac.playbook.id] = cr
                if ok_r:
                    ready_amb.append(ac)
            if allow_first_hop_probe and not dry_run_routing_only and len(ready_amb) >= 2:
                await _emit_stage(
                    "probing",
                    {
                        "candidate_count": len(ready_amb),
                        "label": f"ES 客诉分诊 · 正在执行首跳只读探针（{len(ready_amb)} 个候选）",
                    },
                )
                p_status, win_c, win_precomp, enriched = await _run_first_hop_probes(
                    ready_amb, inputs=run_inputs, candidate_inputs=cand_inputs_map,
                    query_executor=query_executor, mapping_lookup=mapping_lookup,
                    probe_timeout_seconds=probe_timeout_seconds, prefer_error_probe=prefer_error_probe,
                )
                candidates_out = enriched
                if win_c is not None:
                    selected, winning_precomputed, probe_resolved = win_c, win_precomp, True
                    entities = cand_entities_map.get(win_c.playbook.id, entities)
                    selected_run_inputs = cand_inputs_map.get(win_c.playbook.id, run_inputs)
                    final_status = "resolved"
                    match_reason = "首跳只读探针命中唯一异常日志自动锁定" if p_status == "resolved_by_error_probe" else "首跳只读探针命中唯一日志自动锁定"
                else:
                    final_status = p_status
                    for me in cand_entities_map.values():
                        for ek, ev in me.items():
                            if ek != "time_window" and ev not in (None, "", []) and ek not in entities:
                                entities[ek] = ev
                    if any(not item.get("probe_ok") for item in enriched):
                        match_reason = "多个候选剧本均已满足入参条件，但首跳探针执行失败，请检查数据源或手动选择目标剧本"
                    elif p_status == "probe_empty":
                        tw_src = (entities.get("time_window") or {}).get("source") if isinstance(entities.get("time_window"), dict) else ""
                        hours_list: list[int] = []
                        for item in enriched:
                            h = int(item.get("probe_default_hours") or 0)
                            if h > 0 and h not in hours_list:
                                hours_list.append(h)
                        if tw_src == "default" and len(hours_list) == 1:
                            match_reason = f"多个候选剧本均已满足入参条件，首跳探针（默认回溯 {hours_list[0]} 小时）均未命中日志，请确认目标剧本或补充更早的发生时间"
                        elif tw_src == "default" and len(hours_list) > 1:
                            hours_desc = "/".join(str(h) for h in hours_list)
                            match_reason = f"多个候选剧本均已满足入参条件，首跳探针（按各剧本配置默认回溯 {hours_desc} 小时）均未命中日志，请确认目标剧本或补充更早的发生时间"
                        else:
                            match_reason = "多个候选剧本均已满足入参条件，首跳探针均未命中日志，请确认目标剧本或调整时间窗"
                    else:
                        match_reason = "多个候选剧本均已满足入参条件且首跳探针均有命中，请确认具体排查剧本"
            elif len(ready_amb) == 1 and not dry_run_routing_only:
                selected = ready_amb[0]
                entities = cand_entities_map[selected.playbook.id]
                selected_run_inputs = cand_inputs_map[selected.playbook.id]
                candidates_out = [_candidate_summary_dict(c, bound_entities=cand_entities_map.get(c.playbook.id)) for c in amb_cands]
                final_status = "resolved"
            else:
                candidates_out = [_candidate_summary_dict(c, bound_entities=cand_entities_map.get(c.playbook.id)) for c in amb_cands]
                final_status = "ambiguous"
        else:
            final_status = "unsupported_scenario"

    dag_payload: dict[str, Any] = {}
    dag_res = None
    if final_status == "resolved" and selected is not None and not dry_run_routing_only:
        final_mode = "playbook"
        await _emit_stage(
            "running_playbook",
            {
                "playbook_id": selected.playbook.id,
                "playbook_name": selected.playbook.name,
                "probe_resolved": probe_resolved,
                "label": f"正在执行剧本《{selected.playbook.name}》",
            },
        )
        graph = PlaybookGraph.model_validate(selected.playbook.graph or {})
        dag_res = await run_dag(
            graph, inputs=selected_run_inputs, query_executor=query_executor,
            llm_executor=llm_executor, mapping_lookup=mapping_lookup, cancel_check=cancel_check,
            precomputed_nodes=winning_precomputed,
            on_progress=on_dag_progress,
        )
        final_status = "resolved" if dag_res.status == "completed" else "failed"
        dag_payload = {
            "dag_status": dag_res.status,
            "report": dag_res.final_report,
            "vars": dag_res.state.vars,
            "timeline": dag_res.timeline,
            "traces": [t.to_dict() for t in dag_res.traces],
            "reused_probe_nodes": list(winning_precomputed.keys()),
        }

    if isinstance(entities.get("time_window"), dict) and entities["time_window"].get("source") == "default":
        if selected is not None:
            if dag_res is not None:
                q_tw = next(
                    (
                        t.inputs.get("time_window")
                        for t in dag_res.traces
                        if t.node_type == "query" and t.status == "completed" and isinstance(t.inputs, dict)
                        and isinstance(t.inputs.get("time_window"), dict) and t.inputs["time_window"].get("start_utc")
                    ),
                    None,
                )
                if isinstance(q_tw, dict):
                    entities["time_window"] = {
                        k: str(q_tw.get(k) or dag_res.state.env.get(k) or "")
                        for k in ("start_utc", "end_utc", "start_local", "end_local", "source", "default_hours")
                    }
                else:
                    entities["time_window"] = {
                        k: str(dag_res.state.env.get(k) or "")
                        for k in ("start_utc", "end_utc", "start_local", "end_local", "source", "default_hours")
                    }
            else:
                sel_hours = int(
                    (selected.profile.get("entry_probe_plan") or {}).get("default_hours")
                    or resolve_entry_probe_default_hours(PlaybookGraph.model_validate(selected.playbook.graph or {}))
                )
                tw_sel = parse_time_window(complaint_text, default_hours=sel_hours)
                tw_sel["default_hours"] = str(sel_hours)
                entities["time_window"] = tw_sel
        else:
            probed_items = [it for it in candidates_out if it.get("probe_default_hours")]
            if probed_items:
                widest = max(probed_items, key=lambda it: int(it.get("probe_default_hours") or 0))
                max_h = int(widest.get("probe_default_hours") or 24)
                ptw = widest.get("probe_time_window")
                if isinstance(ptw, dict) and ptw.get("start_utc") and ptw.get("start_local"):
                    tw_probe = dict(ptw)
                else:
                    tw_probe = parse_time_window(complaint_text, default_hours=max_h)
                tw_probe["default_hours"] = str(max_h)
                distinct_h = {int(it.get("probe_default_hours") or 24) for it in probed_items}
                if len(distinct_h) > 1:
                    tw_probe["per_candidate_hours"] = {
                        str(it["playbook_id"]): int(it.get("probe_default_hours") or 24)
                        for it in probed_items
                        if it.get("playbook_id")
                    }
                entities["time_window"] = tw_probe
            elif candidates_out:
                max_h = max(int(it.get("default_hours") or 24) for it in candidates_out)
                if max_h != 24:
                    tw_cand = parse_time_window(complaint_text, default_hours=max_h)
                    tw_cand["default_hours"] = str(max_h)
                    entities["time_window"] = tw_cand

    total_ms = round((time.perf_counter() - started) * 1000, 1)
    out: dict[str, Any] = {
        "status": final_status,
        "mode": final_mode,
        "extracted_entities": redact_entities(entities),
        "match_reason": match_reason,
        "probe_resolved": probe_resolved,
        "selected_playbook": (
            {
                "id": selected.playbook.id,
                "name": selected.playbook.name,
                "business_system": selected.playbook.business_system,
                "match_reason": match_reason,
                "probe_resolved": probe_resolved,
            }
            if selected is not None else None
        ),
        "missing_params": missing_params,
        "missing_param_groups": missing_param_groups,
        "required_rule": required_rule,
        "candidates": candidates_out,
        "total_ms": total_ms,
        **dag_payload,
    }

    if persist_run:
        redacted_txt = redact_complaint_text(complaint_text)
        rec = await db.get(EsOpsTriageRun, existing_run_id) if existing_run_id else None
        if rec is None:
            rec = EsOpsTriageRun(
                id=existing_run_id or None,
                channel=channel, actor=actor, status=final_status, mode=final_mode,
                complaint_redacted=redacted_txt,
                selected_playbook_id=selected.playbook.id if selected else None,
                probe_resolved=probe_resolved, total_ms=int(total_ms), result_payload=out,
            )
            db.add(rec)
        else:
            prev_key_id = (rec.result_payload or {}).get("_api_key_id") if isinstance(rec.result_payload, dict) else None
            rec.status, rec.mode = final_status, final_mode
            rec.complaint_redacted = redacted_txt
            rec.selected_playbook_id = selected.playbook.id if selected else None
            rec.probe_resolved = probe_resolved
            rec.total_ms = int(total_ms)
            rec.result_payload = {**out, "_api_key_id": prev_key_id} if prev_key_id else out
        await db.commit()
        await db.refresh(rec)
        out["triage_run_id"] = rec.id
    return out
