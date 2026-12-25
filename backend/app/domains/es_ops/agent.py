"""ES Ops Specialist Agent (es_ops): Dual-Engine DAG Playbook + Autonomous ELK/MySQL Investigation."""
from __future__ import annotations

import json
import logging
import re
import secrets
from typing import Any, Literal

from pydantic import BaseModel, Field
from sqlalchemy import select

from app.agent_sdk.events import SSEEvent, card_event
from app.agent_sdk.runner import AgentSpec
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.db.models import Datasource, EsOpsKnowledge, EsOpsPlaybook
from app.domains.es_ops.builder_tools import build_playbook_builder_tools
from app.domains.es_ops.dag_engine import PlaybookGraph, run_dag
from app.domains.es_ops.guardrails import (
    ReadOnlyESClient,
    parse_time_window,
    run_mysql_readonly,
)
from app.domains.es_ops.profile_compiler import ensure_routing_profile
from app.domains.es_ops.triage_engine import run_triage
from app.domains.knowledge.search import rank
from app.domains.ops_graph.tools import OPS_GUIDANCE, internal_ops_tools
from app.infra.crypto import crypto_transform

logger = logging.getLogger("devops_agent_v2.es_ops")
_QMARK_OUTSIDE_QUOTES_RE = re.compile(r"'(?:[^']|'')*'|(\?)")

ES_OPS_SYSTEM_PROMPT = """你是「ES 运维智能体（es_ops）」，专精于：
A. 通过五阶段分诊引擎（必要参数校验 + 并发首跳只读探针 + 确定性 DAG 剧本）完成业务客诉取证；
B. 通过多轮渐进式对话，帮运维从零构建或增量迭代复杂 DAG 排查剧本（支持内联字典映射、SM3/Base64/字段比对、多值扇出、查询命中/未命中分流、条件分支与多出口结论）。

工作纪律：
1. 严禁编造集群名、索引名、字段名或日志内容；严禁在无依据时对生产 ES 盲扫。
2. **收到客诉原文、排查线索、裸编码/零散字段片段（哪怕未写明故障现象）或追问补充参数后，第一步必须直接调用 `triage_complaint`**（绝不要先反问「请问需要执行什么操作」；任意业务字段与多剧本撞车均由五阶段分诊结合剧本契约与首跳只读探针自动定位）：
   - 若返回 `need_input`，严格按 `required_rule` / `missing_param_groups` 告知所缺必要参数（若存在多组「或」关系，明确说明**任选其一即可，绝不要求全部提供**）；
   - 若返回 `failed`，直接如实汇报失败节点的真实错误原因（如数据源连接失败/查询报错），**绝不要把执行失败误说成缺少参数**；
   - 若返回 `ambiguous` / `probe_empty`，说明探针实测命中情况并引导确认候选卡片；说明探针或分诊回溯时间窗时**必须严格依据**返回的 `probe_default_hours` / `probe_time_window` 或 `extracted_entities.time_window`，严禁臆测或写死「默认只回溯 24 小时」；
   - 若返回 `unsupported_scenario`（无匹配剧本），绝不盲扫生产 ES：告知暂无匹配剧本，并主动提议「是否一起分步骤构建一个新的 DAG 排查剧本？」——先向运维确认业务系统、目标数据源/索引、锚点字段（如手机号/订单号/发票号及是否 SM3/Base64），再用 `list_datasources` / `inspect_index_mapping` 核实真实字段。
3. **多步渐进构建或修改复杂 DAG 剧本（不强求一轮全部生成）**：
   - 创建草稿：`create_playbook_draft`（默认停用草稿态，可携带 `intake_mappings` 内联字典）；
   - 增量搭积木：每轮围绕用户确认的 1~3 个步骤调用 `add_playbook_node` / `update_playbook_node` / `remove_playbook_node`（修改已有剧本前先调 `get_playbook_detail` 查看精确节点 ID 与现有连线）；
   - 支持所有复杂能力：全节点统一单出口，所有分支判断统一配置在连线上（`when="hit"|"miss"|"verify_pass"|"verify_fail"|"else"` 或自定义 `condition`）；支持 `query` 的 `extract`（`doc_field`/`regex`/`llm`）与 `multi_value`（`fanout`/`sql_in`）、`transform` 的 `assignments`（SM3/Base64）与 `verify_rules`，以及多出口 `llm` 结论（固定文案/纯变量插值优先配置 `output_mode="template"` 零延迟直出，需语义比对再配 `output_mode="llm"`）；
   - 边建边测：关键节点完成后可用 `test_playbook_draft`（单节点或整本）用真实只读库实测验证；
   - 每次修改完成后简明总结当前图结构，告知用户可在卡片上点击「在画布中打开」「启用发布」或直接继续对话追加下一步分支。
4. 若用户在下一轮明确指定了剧本 ID，调用 `triage_complaint(complaint_text=..., explicit_playbook_id=..., extra_inputs=...)`，其中 `complaint_text` 只填纯净的原始客诉正文，**不要把「请使用剧本『...』」或剧本名称本身拼进 `complaint_text`**。
5. **同会话多单隔离纪律**：用户在同一个会话中连续排查多个不同订单号/发票号/手机号时，每次调用 `triage_complaint` 只传**本轮最新提到的订单号/发票号与客诉描述**，严禁把历史轮次的旧订单号混入本轮参数，也严禁重查之前已经查完的旧单（仅当本轮是在确认上一轮候选剧本或补充上一轮缺失参数时，才沿用上一轮对应客诉）。
6. **精简结论输出纪律**：排查步骤、SQL 与日志轨迹已由顶部「查看详情」抽屉承载，对话正文只给最简明精准的最终结论（1~3 句话直给结果），严禁铺陈起因/过程/时间线，严禁附加泛泛的排查建议或客套话。"""


def _qmark_to_mysql_ph(sql: str) -> str:
    return _QMARK_OUTSIDE_QUOTES_RE.sub(lambda m: "%s" if m.group(1) else m.group(0), sql)


async def build_query_executor(ctx: DomainContext):
    if getattr(ctx, "query_executor_override", None) is not None:
        return ctx.query_executor_override

    async def _exec(ds_id: str, mode: str, query_text: str, cfg: dict[str, Any]) -> list[dict[str, Any]]:
        ds = await ctx.db.get(Datasource, ds_id)
        if ds is None or not ds.enabled:
            raise ValueError(f"数据源 `{ds_id}` 不存在或未启用")
        secret = ctx.secret_box.decrypt(ds.encrypted_secret)
        opts = ds.options or {}
        max_rows = int(cfg.get("max_rows") or cfg.get("size") or 100)
        compiled_sql = str(cfg.get("_sql_compiled") or "").strip()
        sql_params = cfg.get("_sql_params")
        logger.debug(
            "[es_ops] execute query ds=%s kind=%s mode=%s max_rows=%d parameterized=%s",
            ds.id, ds.kind, mode, max_rows, bool(compiled_sql),
        )
        if ds.kind == "mysql" or mode == "mysql":
            exec_sql = compiled_sql or query_text
            if compiled_sql and mode != "mysql":
                exec_sql = _qmark_to_mysql_ph(compiled_sql)
            return await run_mysql_readonly(
                ds.endpoint, username=ds.username, secret=secret, sql=exec_sql,
                database=str(opts.get("database", "")), max_rows=max_rows,
                params=list(sql_params) if isinstance(sql_params, list) else None,
            )
        es = ReadOnlyESClient(
            ds.id, ds.endpoint, username=ds.username, secret=secret,
            verify_tls=bool(opts.get("verify_tls", True)),
            timeout=float(opts.get("timeout_seconds", 30)),
        )
        stripped = query_text.strip()
        # Auto-detect Kibana-style `GET/POST /index/_search\n{...}` or raw JSON ES DSL
        if mode == "es_dsl" or stripped.startswith("{") or stripped.upper().startswith(("GET ", "POST ")):
            dsl_index = str(cfg.get("index") or "*")
            dsl_text = stripped
            if stripped.upper().startswith(("GET ", "POST ")):
                first_ln, _, rest = stripped.partition("\n")
                parts = first_ln.split()
                if len(parts) >= 2:
                    path_seg = parts[1].strip("/").split("/")[0]
                    if path_seg and path_seg != "_search":
                        dsl_index = path_seg
                dsl_text = rest.strip() or "{}"
            body = json.loads(dsl_text) if isinstance(dsl_text, str) else dsl_text
            if isinstance(body, dict) and isinstance(body.get("index"), str):
                dsl_index = body.pop("index")
            return await es.run_dsl(dsl_index, body, max_rows=max_rows)
        return await es.run_sql(
            compiled_sql or query_text,
            max_rows=max_rows,
            params=list(sql_params) if isinstance(sql_params, list) else None,
        )

    return _exec


async def build_mapping_lookup(db: Any):
    """Build synchronous mapping_group lookup supporting both dict and V1 [{code, keyword}] list formats."""
    rows = (await db.execute(select(EsOpsKnowledge).where(EsOpsKnowledge.kind == "mapping_group"))).scalars().all()
    groups: dict[str, Any] = {}
    for r in rows:
        content = r.content if isinstance(r.content, dict) else {}
        entries = content.get("entries") if "entries" in content else (content.get("mappings") if "mappings" in content else content)
        if isinstance(entries, (dict, list)):
            groups[r.id] = entries
            groups[r.name] = entries

    def _lookup(group_name: str, text_val: str) -> str | list[str] | None:
        from app.domains.es_ops.dag_engine import match_inline_entries

        table = groups.get(group_name)
        if not table or not text_val:
            return None
        return match_inline_entries(table, text_val)

    return _lookup


def build_dag_llm_executor(llm_client: Any, profiles: dict[str, dict[str, Any]]):
    async def _exec(sys_p: str, usr_p: str, prof_name: str) -> str:
        import asyncio

        primary = profiles.get(prof_name) or profiles.get("reasoning") or profiles.get("fast") or {}
        fallback = profiles.get("fast") or {}
        candidates = [primary]
        if fallback.get("base_url") and fallback.get("model") and fallback != primary:
            candidates.append(fallback)
        for idx, prof in enumerate(candidates):
            if not prof.get("base_url") or not prof.get("model"):
                continue
            for attempt in range(2):
                try:
                    buf = ""
                    async for ch in llm_client.stream_chat(
                        profile=prof,
                        messages=[{"role": "system", "content": sys_p}, {"role": "user", "content": usr_p}],
                    ):
                        if ch.kind == "content":
                            buf += ch.text
                    if buf.strip():
                        return buf.strip()
                    logger.warning("[es_ops] dag llm returned empty text model=%s attempt=%d", prof.get("model"), attempt + 1)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[es_ops] dag llm error model=%s attempt=%d: %s: %s", prof.get("model"), attempt + 1, type(exc).__name__, exc)
                if attempt == 0:
                    await asyncio.sleep(1.0)
            if idx == 0 and len(candidates) > 1:
                logger.warning("[es_ops] dag llm falling back from %s to %s", prof.get("model"), candidates[1].get("model"))
        return ""

    return _exec


class EmptyArgs(BaseModel):
    pass


class TimeParseArgs(BaseModel):
    text: str = Field(description="客诉原文或时间描述，如 '昨天14:20' 或 '近2小时'")
    default_hours: int = Field(default=24, ge=1, le=720)


class CryptoArgs(BaseModel):
    value: str = Field(min_length=1, max_length=8000)
    op: Literal["sm3", "md5", "sha256", "base64_encode", "base64_decode"]


class MappingLookupArgs(BaseModel):
    keyword: str = Field(min_length=1, max_length=200)
    group: str | None = None


class InspectIndexArgs(BaseModel):
    datasource_id: str = Field(min_length=1)
    index_pattern: str = Field(min_length=1, max_length=200)


class RunEsQueryArgs(BaseModel):
    datasource_id: str = Field(min_length=1)
    mode: Literal["es_sql", "es_dsl", "mysql"] = "es_sql"
    query: str = Field(min_length=1, max_length=8000, description="只读 ES SQL / MySQL SELECT 或 JSON DSL")
    index_pattern: str = Field(default="*", description="es_dsl 模式下目标索引模式")
    max_rows: int = Field(default=50, ge=1, le=200)


class RunPlaybookArgs(BaseModel):
    playbook_id: str = Field(min_length=1)
    complaint_text: str = Field(min_length=1, max_length=8000)
    extra_inputs: dict[str, Any] = Field(default_factory=dict)


class TriageComplaintArgs(BaseModel):
    complaint_text: str = Field(min_length=1, max_length=8000, description="客诉原文或包含补充参数的完整描述")
    extra_inputs: dict[str, Any] = Field(default_factory=dict, description="用户已补充的结构化字段，如 phone / order_id / activity_id")
    explicit_playbook_id: str | None = Field(default=None, description="用户明确指定或点击候选卡选定的剧本 ID")
    allow_first_hop_probe: bool = Field(default=True, description="多剧本撞车时是否执行并发只读首跳探针")
    probe_timeout_seconds: float = Field(default=30.0, ge=5.0, le=120.0)


async def _list_datasources(_: EmptyArgs, ctx: DomainContext) -> ToolOutput:
    rows = (await ctx.db.execute(select(Datasource).where(Datasource.enabled.is_(True), Datasource.kind.in_(["elasticsearch", "mysql"])))).scalars().all()
    items = [{"id": d.id, "name": d.name, "kind": d.kind, "endpoint": d.endpoint, "tags": (d.options or {}).get("tags", [])} for d in rows]
    return ToolOutput(data=items, summary=f"找到 {len(items)} 个可用 ES/MySQL 数据源")


async def _list_playbooks(_: EmptyArgs, ctx: DomainContext) -> ToolOutput:
    rows = (await ctx.db.execute(select(EsOpsPlaybook).where(EsOpsPlaybook.enabled.is_(True)))).scalars().all()
    items = []
    for p in rows:
        prof = ensure_routing_profile(p.graph or {}, p.routing_profile)
        items.append({
            "id": p.id, "name": p.name, "business_system": p.business_system or "",
            "description": p.description, "sample_complaints": (p.sample_complaints or [])[:2],
            "exclude_when": p.exclude_when or "", "tags": p.tags or [],
            "required_input_groups": prof.get("required_input_groups") or [],
            "probe_ready": bool((prof.get("entry_probe_plan") or {}).get("probe_ready")),
            "node_count": len((p.graph or {}).get("nodes") or []),
        })
    return ToolOutput(data=items, summary=f"共 {len(items)} 个已启用 ES 排查剧本")


async def _parse_time(args: TimeParseArgs, _: DomainContext) -> ToolOutput:
    res = parse_time_window(args.text, default_hours=args.default_hours)
    return ToolOutput(data=res, summary=f"时间窗 {res['start_local']} ~ {res['end_local']} (UTC {res['start_utc']} ~ {res['end_utc']})")


async def _crypto(args: CryptoArgs, _: DomainContext) -> ToolOutput:
    out = crypto_transform(args.value, args.op)
    return ToolOutput(data={"op": args.op, "result": out}, summary=f"{args.op} 计算完成")


async def _lookup_mapping(args: MappingLookupArgs, ctx: DomainContext) -> ToolOutput:
    stmt = select(EsOpsKnowledge).where(
        EsOpsKnowledge.kind.in_(["mapping_group", "index_doc"])
    )
    rows = (await ctx.db.execute(stmt)).scalars().all()
    candidates = [r for r in rows if not args.group or args.group in (r.id, r.name)]
    ranked = rank(
        args.keyword,
        [(r.name, [], json.dumps(r.content, ensure_ascii=False)) for r in candidates],
    )
    hits = []
    for index, _, _ in ranked[:15]:
        r = candidates[index]
        hits.append({"id": r.id, "kind": r.kind, "name": r.name, "content": r.content})
    return ToolOutput(data=hits, summary=f"命中 {len(hits)} 条业务字典/索引知识")


async def _inspect_index(args: InspectIndexArgs, ctx: DomainContext) -> ToolOutput:
    ds = await ctx.db.get(Datasource, args.datasource_id)
    if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
        return ToolOutput(data={"error": f"ES 数据源 `{args.datasource_id}` 不存在或未启用"}, summary="数据源不可用", is_error=True)
    es = ReadOnlyESClient(ds.id, ds.endpoint, username=ds.username, secret=ctx.secret_box.decrypt(ds.encrypted_secret), verify_tls=bool((ds.options or {}).get("verify_tls", True)))
    info = await es.get_mapping(args.index_pattern)
    return ToolOutput(data=info, summary=f"索引 {args.index_pattern} 共 {len(info.get('fields', {}))} 个字段")


async def _run_query(args: RunEsQueryArgs, ctx: DomainContext) -> ToolOutput:
    executor = await build_query_executor(ctx)
    rows = await executor(args.datasource_id, args.mode, args.query, {"index": args.index_pattern, "max_rows": args.max_rows})
    return ToolOutput(data={"count": len(rows), "rows": rows[:args.max_rows]}, summary=f"{args.datasource_id} 命中 {len(rows)} 条记录")


def make_dag_progress_callback(
    ctx: DomainContext,
    *,
    run_id: str,
    plan_label_fn: Any,
    card_title_fn: Any,
    playbook_id_fn: Any,
    probe_resolved_fn: Any = None,
):
    async def _on_progress(snap: dict[str, Any]) -> None:
        running_nodes = snap.get("running_nodes") or []
        if running_nodes:
            labels = "、".join(str(n.get("label") or n.get("node_id") or "") for n in running_nodes[:2])
            await ctx.emit_progress(SSEEvent(
                type="plan.update",
                turn_id=ctx.turn_id,
                agent="es_ops",
                data={"label": plan_label_fn(labels)},
            ))
        payload: dict[str, Any] = {
            "run_id": run_id,
            "playbook_id": playbook_id_fn(),
            "status": "running",
            "total_ms": snap.get("total_ms", 0),
            "steps": snap.get("steps") or [],
            "vars": snap.get("vars") or {},
            "report": "",
        }
        if probe_resolved_fn is not None:
            payload["probe_resolved"] = bool(probe_resolved_fn())
        await ctx.emit_progress(card_event(
            kind="timeline_evidence",
            title=card_title_fn(),
            payload=payload,
            turn_id=ctx.turn_id,
            agent="es_ops",
        ))

    return _on_progress


async def _run_playbook_tool(args: RunPlaybookArgs, ctx: DomainContext) -> ToolOutput:
    pb = await ctx.db.get(EsOpsPlaybook, args.playbook_id)
    if pb is None or not pb.enabled:
        return ToolOutput(data={"error": f"剧本 `{args.playbook_id}` 不存在或未启用"}, summary="剧本不可用", is_error=True)
    graph = PlaybookGraph.model_validate(pb.graph or {})
    executor = await build_query_executor(ctx)
    mapping_lookup = await build_mapping_lookup(ctx.db)
    llm_exec = build_dag_llm_executor(ctx.llm_client, ctx.llm_profiles)
    run_id = getattr(ctx, "current_tool_call_id", "") or f"run_{secrets.token_hex(4)}"
    _on_dag_progress = make_dag_progress_callback(
        ctx,
        run_id=run_id,
        plan_label_fn=lambda labels: f"《{pb.name}》· 正在执行：{labels}",
        card_title_fn=lambda: f"ES 排查剧本执行 · {pb.name}",
        playbook_id_fn=lambda: pb.id,
        probe_resolved_fn=lambda: False,
    )

    res = await run_dag(
        graph,
        inputs={"complaint_text": args.complaint_text, **args.extra_inputs},
        query_executor=executor,
        llm_executor=llm_exec,
        mapping_lookup=mapping_lookup,
        cancel_check=lambda: ctx.redis_bus.is_cancelled(ctx.turn_id),
        on_progress=_on_dag_progress,
    )
    card = ToolCard(
        kind="timeline_evidence",
        title=f"ES 排查剧本执行 · {pb.name}",
        payload={"run_id": run_id, "playbook_id": pb.id, "status": res.status, "total_ms": res.total_ms, "steps": res.timeline, "vars": res.state.vars, "report": res.final_report},
    )
    direct_reply = (res.final_report or "").strip() if res.status == "completed" else ""
    return ToolOutput(
        data={"status": res.status, "vars": res.state.vars, "steps": res.timeline, "report": res.final_report},
        summary=f"剧本 `{pb.name}` 执行{res.status}（{len(res.traces)} 节点，{res.total_ms}ms）",
        cards=[card],
        is_error=res.status == "failed",
        direct_reply=direct_reply or None,
    )


_SELECT_WRAPPER_RE = re.compile(
    r"^\s*请使用剧本「[^」]*」\(playbook_id=([a-zA-Z0-9_-]+)\)\s*执行以下客诉排查[：:]\s*([\s\S]*)$"
)
_NEED_INPUT_WRAPPER_RE = re.compile(
    r"^\s*补充必要参数[（(](.*?)[）)][，,]\s*请继续使用剧本「[^」]*」\(playbook_id=([a-zA-Z0-9_-]+)\)\s*排查原客诉[：:]\s*([\s\S]*)$"
)
_PAIR_KV_RE = re.compile(r"\(([a-zA-Z_][a-zA-Z0-9_]*)\)\s*=\s*([^，,\n]+)")
_ANCHOR_TOKEN_RE = re.compile(r"(?<![A-Za-z0-9])[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])")


def _extract_anchor_tokens(text: str) -> list[str]:
    """Extract zero-enum high-signal business identifier tokens (e.g. invoice/order/phone/trace IDs)."""
    tokens: list[str] = []
    for tok in _ANCHOR_TOKEN_RE.findall(text or ""):
        if sum(ch.isdigit() for ch in tok) >= 4 and tok not in tokens:
            tokens.append(tok)
    return tokens


def _strip_control_wrapper(text: str) -> tuple[str, dict[str, str], str | None, bool]:
    """Strip frontend PlaybookSelectCard / NeedInputCard control prefixes so playbook titles never pollute complaint_text."""
    raw = (text or "").strip()
    m_sel = _SELECT_WRAPPER_RE.match(raw)
    if m_sel:
        return m_sel.group(2).strip(), {}, m_sel.group(1).strip(), True
    m_need = _NEED_INPUT_WRAPPER_RE.match(raw)
    if m_need:
        parsed_kv = {km.group(1).strip(): km.group(2).strip() for km in _PAIR_KV_RE.finditer(m_need.group(1)) if km.group(2).strip()}
        return m_need.group(3).strip(), parsed_kv, m_need.group(2).strip(), True
    return raw, {}, None, False


async def _triage_complaint_tool(args: TriageComplaintArgs, ctx: DomainContext) -> ToolOutput:
    from app.domains.es_ops.profile_compiler import extract_deterministic_entities

    executor = await build_query_executor(ctx)
    mapping_lookup = await build_mapping_lookup(ctx.db)
    llm_exec = build_dag_llm_executor(ctx.llm_client, ctx.llm_profiles)

    merged_inputs = dict(args.extra_inputs or {})
    explicit_pb = args.explicit_playbook_id
    complaint_text, arg_kv, arg_pb, _ = _strip_control_wrapper(args.complaint_text)
    for k, v in arg_kv.items():
        merged_inputs.setdefault(k, v)
    if not explicit_pb and arg_pb:
        explicit_pb = arg_pb

    if ctx.raw_user_message:
        raw_clean, raw_kv, raw_pb, raw_wrapped = _strip_control_wrapper(ctx.raw_user_message)
        for k, v in raw_kv.items():
            merged_inputs.setdefault(k, v)
        if not explicit_pb and raw_pb:
            explicit_pb = raw_pb
        if raw_clean and raw_clean not in complaint_text:
            raw_ents = extract_deterministic_entities(raw_clean)
            arg_ents = extract_deterministic_entities(complaint_text, merged_inputs)
            for k, v in raw_ents.items():
                if k != "time_window" and v and not arg_ents.get(k):
                    merged_inputs[k] = v
            if raw_wrapped:
                # Frontend card sent an explicit confirmation/supplement wrapper; prefer its clean inner complaint text.
                if not complaint_text or len(complaint_text) < len(raw_clean):
                    complaint_text = raw_clean
            elif not explicit_pb and len(complaint_text) < len(raw_clean):
                # Only preserve verbatim tokens on fresh complaint turns (never pollute with playbook confirmation replies).
                complaint_text = f"{complaint_text}\n{raw_clean}" if complaint_text else raw_clean

    run_id = getattr(ctx, "current_tool_call_id", "") or f"run_{secrets.token_hex(4)}"
    active_pb: dict[str, Any] = {"playbook_id": "", "playbook_name": "", "probe_resolved": False}

    async def _on_triage_stage(stage: str, detail: dict[str, Any]) -> None:
        label = str(detail.get("label") or "").strip()
        if label:
            await ctx.emit_progress(SSEEvent(
                type="plan.update",
                turn_id=ctx.turn_id,
                agent="es_ops",
                data={"label": label},
            ))
        if stage == "running_playbook":
            active_pb["playbook_id"] = str(detail.get("playbook_id") or "")
            active_pb["playbook_name"] = str(detail.get("playbook_name") or "")
            active_pb["probe_resolved"] = bool(detail.get("probe_resolved"))
            probe_tag = "（首跳探针自动锁定并复用缓存）" if active_pb["probe_resolved"] else ""
            await ctx.emit_progress(card_event(
                kind="timeline_evidence",
                title=f"ES 排查剧本执行 · {active_pb['playbook_name']}{probe_tag}",
                payload={
                    "run_id": run_id,
                    "playbook_id": active_pb["playbook_id"],
                    "status": "running",
                    "total_ms": 0,
                    "steps": [],
                    "vars": {},
                    "report": "",
                    "probe_resolved": active_pb["probe_resolved"],
                },
                turn_id=ctx.turn_id,
                agent="es_ops",
            ))

    _on_triage_dag_progress = make_dag_progress_callback(
        ctx,
        run_id=run_id,
        plan_label_fn=lambda labels: f"《{active_pb['playbook_name'] or active_pb['playbook_id'] or 'ES 排查剧本'}》· 正在执行：{labels}",
        card_title_fn=lambda: (
            f"ES 排查剧本执行 · {active_pb['playbook_name'] or active_pb['playbook_id'] or 'ES 排查剧本'}"
            f"{'（首跳探针自动锁定并复用缓存）' if active_pb['probe_resolved'] else ''}"
        ),
        playbook_id_fn=lambda: active_pb["playbook_id"],
        probe_resolved_fn=lambda: active_pb["probe_resolved"],
    )

    res = await run_triage(
        ctx.db,
        complaint_text=complaint_text,
        inputs=merged_inputs,
        query_executor=executor,
        llm_client=ctx.llm_client,
        fast_profile=ctx.llm_profiles.get("fast"),
        llm_executor=llm_exec,
        mapping_lookup=mapping_lookup,
        explicit_playbook_id=explicit_pb,
        allow_first_hop_probe=args.allow_first_hop_probe,
        probe_timeout_seconds=args.probe_timeout_seconds,
        channel="chat",
        actor=ctx.username,
        persist_run=True,
        cancel_check=lambda: ctx.redis_bus.is_cancelled(ctx.turn_id),
        on_stage=_on_triage_stage,
        on_dag_progress=_on_triage_dag_progress,
    )
    st = res["status"]
    sel = res.get("selected_playbook") or {}
    cards: list[ToolCard] = []
    if st in {"resolved", "failed"} and sel:
        probe_tag = "（首跳探针自动锁定并复用缓存）" if res.get("probe_resolved") else ""
        cards.append(ToolCard(
            kind="timeline_evidence",
            title=f"ES 排查剧本执行 · {sel.get('name', '')}{probe_tag}",
            payload={
                "run_id": run_id,
                "playbook_id": sel.get("id"), "status": res.get("dag_status") or st,
                "total_ms": res.get("total_ms"), "steps": res.get("timeline") or [],
                "vars": res.get("vars") or {}, "report": res.get("report") or "",
                "probe_resolved": bool(res.get("probe_resolved")),
                "reused_probe_nodes": res.get("reused_probe_nodes") or [],
            },
        ))
        if st == "failed":
            failed_steps = [
                f"{s.get('node_id')}: {s.get('error')}"
                for s in (res.get("timeline") or [])
                if isinstance(s, dict) and s.get("status") == "failed" and s.get("error")
            ]
            err_hint = f"，失败原因：{'；'.join(failed_steps[:2])}" if failed_steps else ""
            summary = f"命中剧本 `{sel.get('name')}`{probe_tag}，执行失败（{res.get('total_ms')}ms）{err_hint}"
        else:
            summary = f"命中剧本 `{sel.get('name')}`{probe_tag}，执行 {st}（{res.get('total_ms')}ms）"
    elif st == "need_input" and sel:
        miss_groups = res.get("missing_param_groups") or []
        req_rule = str(res.get("required_rule") or "")
        cards.append(ToolCard(
            kind="need_input",
            title=f"需要补充必要参数 · {sel.get('name', '')}",
            payload={
                "playbook_id": sel.get("id"), "playbook_name": sel.get("name"),
                "business_system": sel.get("business_system") or "",
                "match_reason": res.get("match_reason") or "",
                "missing_params": res.get("missing_params") or [],
                "missing_param_groups": miss_groups,
                "required_rule": req_rule,
                "complaint_text": complaint_text,
            },
        ))
        if len(miss_groups) > 1:
            miss_desc = " 或 ".join(
                " + ".join(m.get("label") or m.get("key") for m in grp) for grp in miss_groups if grp
            )
            summary = f"已匹配剧本 `{sel.get('name')}`，缺少必要参数（满足任意一组即可）：{miss_desc}"
        else:
            miss_names = "、".join(m.get("label") or m.get("key") for m in (res.get("missing_params") or []))
            summary = f"已匹配剧本 `{sel.get('name')}`，缺少必要参数：{miss_names}"
    elif st in {"ambiguous", "probe_empty"}:
        cards.append(ToolCard(
            kind="playbook_select",
            title="请确认排查剧本（含首跳只读探针实测结果）" if st == "ambiguous" else "首跳探针均未命中日志，请确认剧本或调整时间窗",
            payload={
                "status": st,
                "reason": res.get("match_reason") or "",
                "complaint_text": complaint_text,
                "candidates": res.get("candidates") or [],
            },
        ))
        summary = f"分诊状态 {st}：共 {len(res.get('candidates') or [])} 个候选剧本待确认"
    else:
        summary = f"未匹配到已发布剧本（{res.get('match_reason') or '无高匹配剧本'}）"

    suppress_direct_reply = False
    if st == "resolved" and ctx.raw_user_message:
        raw_clean_chk, _, _, raw_wrapped_chk = _strip_control_wrapper(ctx.raw_user_message)
        if not raw_wrapped_chk and raw_clean_chk:
            raw_anchors = _extract_anchor_tokens(raw_clean_chk)
            if raw_anchors:
                used_blob = f"{complaint_text}\n{json.dumps(merged_inputs, ensure_ascii=False)}\n{json.dumps(res.get('vars') or {}, ensure_ascii=False)}"
                if any(tok not in used_blob for tok in raw_anchors):
                    suppress_direct_reply = True
    direct_reply = "" if suppress_direct_reply else (str(res.get("report") or "").strip() if st == "resolved" else "")
    return ToolOutput(
        data=res,
        summary=summary,
        cards=cards,
        is_error=(st == "failed"),
        direct_reply=direct_reply or None,
    )


def create_es_ops_agent() -> AgentSpec:
    return AgentSpec(
        id="es_ops",
        label="ES 运维智能体",
        system_prompt=ES_OPS_SYSTEM_PROMPT + OPS_GUIDANCE,
        default_profile="reasoning",
        tools=[
            ToolSpec("triage_complaint", "统一五阶段客诉分诊与排查（自动实体抽取、必要参数分档、撞车并发30s首跳只读探针消歧与结果复用、执行胜出 DAG 剧本）", TriageComplaintArgs, _triage_complaint_tool, "read", parallel_safe=True, may_reply_directly=True),
            ToolSpec("list_datasources", "列出所有已启用的 ES 与只读 MySQL 数据源", EmptyArgs, _list_datasources, "read", parallel_safe=True),
            ToolSpec("list_playbooks", "列出已启用的 ES 排查 DAG 剧本（含业务系统、自动编译必要入参与探针就绪状态）", EmptyArgs, _list_playbooks, "read", parallel_safe=True),
            ToolSpec("parse_time_window", "将客诉中的上海时区时间词或日期精确转换为 UTC(ES) 和本地时间(MySQL)", TimeParseArgs, _parse_time, "read", parallel_safe=True),
            ToolSpec("crypto_transform", "确定性计算 SM3/MD5/SHA256 哈希或 Base64 编解码", CryptoArgs, _crypto, "read", parallel_safe=True),
            ToolSpec("lookup_business_mapping", "检索 ES 索引文档说明与业务错误码/字段映射字典", MappingLookupArgs, _lookup_mapping, "read", parallel_safe=True),
            ToolSpec("inspect_index_mapping", "查看目标 ES 索引的真实字段 Mapping 与样例日志", InspectIndexArgs, _inspect_index, "read", parallel_safe=True),
            ToolSpec("run_playbook", "执行指定的已发布 ES 排查 DAG 剧本", RunPlaybookArgs, _run_playbook_tool, "read", parallel_safe=True, may_reply_directly=True),
            ToolSpec("run_es_query", "在受控只读护栏下执行 ES SQL / ES DSL / MySQL SELECT 查询", RunEsQueryArgs, _run_query, "read", parallel_safe=True),
            *build_playbook_builder_tools(build_query_executor, build_mapping_lookup, build_dag_llm_executor),
            *internal_ops_tools(),
        ],
    )


ES_OPS_EXTERNAL_SYSTEM_PROMPT = """你是对外开放的「日志运维智能体（es_ops）」，专精于基于已发布 DAG 排查剧本完成业务客诉日志取证与多轮追问。

严格工作纪律：
1. 严禁编造任何日志、订单号、错误码或排查结论；仅允许使用已发布的排查剧本与只读工具，不支持创建或修改剧本，也不支持无剧本盲扫生产库。
2. 收到用户客诉、线索、零散编号或补充参数后，第一步必须直接调用 `triage_complaint`：
   - 若返回 `need_input`：严格依据 `required_rule` / `missing_param_groups` 告知用户还缺哪些参数；存在多组「或」关系时务必明确说明**任选其一即可**，绝不要求全部提供；
   - 若返回 `ambiguous` / `probe_empty`：简明列出候选剧本名称（及探针命中数）请用户确认目标场景，或建议补充更具体的业务系统/时间范围；若需说明探针回溯时间窗，**必须严格依据**返回的 `probe_default_hours` / `probe_time_window` 或 `extracted_entities.time_window`，严禁臆测或写死「默认只回溯 24 小时」；
   - 若返回 `unsupported_scenario`：如实告知当前暂无已发布的对应排查剧本，建议联系运维团队补充接入；
   - 若返回 `failed`：如实说明失败节点的真实原因（如数据源连接异常/查询报错），绝不误报成缺少参数。
3. 多轮上下文纪律：
   - 若本轮用户在补充上一轮缺少的参数或确认候选剧本，结合上轮原客诉调用 `triage_complaint`（指定 `explicit_playbook_id` 并在 `extra_inputs` 传入补充字段，勿把剧本名拼进 `complaint_text`）；
   - 若本轮用户提出全新的订单号/发票号/手机号排查，仅传本轮最新信息，严禁混入之前已排查完毕的旧单号。
4. 回复风格：直给最终结论或清晰追问（1~4 句话），简洁专业，不提及内部画布/前端卡片/抽屉等 Web 界面元素。"""


def create_external_es_ops_agent() -> AgentSpec:
    """Hardened read-only ES Ops agent for external machine callers (e.g. HiAgent workflows)."""
    return AgentSpec(
        id="es_ops",
        label="日志运维智能体（对外只读）",
        system_prompt=ES_OPS_EXTERNAL_SYSTEM_PROMPT,
        default_profile="reasoning",
        readonly_only=True,
        tools=[
            ToolSpec("triage_complaint", "统一五阶段客诉分诊与排查（自动实体抽取、必要参数分档、撞车并发首跳只读探针消歧与结果复用、执行胜出 DAG 剧本）", TriageComplaintArgs, _triage_complaint_tool, "read", parallel_safe=True, may_reply_directly=True),
            ToolSpec("list_playbooks", "列出已启用的 ES 排查 DAG 剧本（含业务系统、必要入参与探针就绪状态）", EmptyArgs, _list_playbooks, "read", parallel_safe=True),
            ToolSpec("run_playbook", "执行指定的已发布 ES 排查 DAG 剧本", RunPlaybookArgs, _run_playbook_tool, "read", parallel_safe=True, may_reply_directly=True),
            ToolSpec("parse_time_window", "将客诉中的上海时区时间词或日期精确转换为 UTC(ES) 和本地时间(MySQL)", TimeParseArgs, _parse_time, "read", parallel_safe=True),
            ToolSpec("crypto_transform", "确定性计算 SM3/MD5/SHA256 哈希或 Base64 编解码", CryptoArgs, _crypto, "read", parallel_safe=True),
            ToolSpec("lookup_business_mapping", "检索业务错误码与字段映射字典", MappingLookupArgs, _lookup_mapping, "read", parallel_safe=True),
        ],
    )
