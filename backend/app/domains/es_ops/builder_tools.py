"""Agent ToolSpecs for multi-step conversational complex DAG playbook building."""
from __future__ import annotations

import secrets
from typing import Any, Callable, Literal

from pydantic import BaseModel, Field

from app.agent_sdk.events import SSEEvent, card_event
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.db.models import EsOpsPlaybook
from app.domains.es_ops.dag_engine import PlaybookGraph, TypedRunState, execute_single_node, resolve_graph_default_hours, run_dag
from app.domains.es_ops.guardrails import parse_time_window
from app.domains.es_ops.playbook_builder import (
    add_playbook_node_op,
    build_draft_card_payload,
    create_playbook_draft_op,
    remove_playbook_node_op,
    update_playbook_node_op,
)


class GetPlaybookDetailArgs(BaseModel):
    playbook_id: str = Field(min_length=1, description="要查看完整节点与连线配置的剧本 ID")


class CreatePlaybookDraftArgs(BaseModel):
    playbook_id: str | None = Field(default=None, description="可选英文/下划线 ID，如 coupon_fail_es；不填自动生成")
    name: str = Field(min_length=2, max_length=128, description="剧本中文名称")
    business_system: str = Field(default="", description="所属业务系统名称，用于多剧本分诊区分")
    description: str = Field(default="", description="剧本适用场景说明")
    tags: list[str] = Field(default_factory=list)
    sample_complaints: list[str] = Field(default_factory=list, description="1~3 条典型脱敏客诉例句")
    exclude_when: str = Field(default="", description="负向排除边界说明（不属于本剧本的场景）")
    default_hours: int = Field(default=24, ge=1, le=720, description="客诉未提时间时的默认回溯小时数")
    intake_mappings: list[dict[str, Any]] = Field(
        default_factory=list,
        description="入口内联字典映射，每项如 {target:'entities.catecode', source:'inputs.complaint_text', entries:[{code:'A01', keyword:'电视', aliases:['彩电']}]}",
    )
    extra_hint: str = Field(default="", description="可选客诉解析补充提示")


class EdgeConnectSpec(BaseModel):
    source: str = Field(min_length=1, description="上游节点 ID")
    when: Literal["always", "hit", "miss", "verify_pass", "verify_fail", "else"] = Field(
        default="always",
        description="统一连线流转预设：always(无条件)、hit(上游查询命中 count>0)、miss(未命中 count==0)、verify_pass(核验通过)、verify_fail(核验不通过)、else(其余情况兜底)",
    )
    label: str = Field(default="", description="连线中文标签")
    condition: dict[str, Any] | None = Field(default=None, description="自定义连线条件 {all?:[{left,op,right}], any?:[{left,op,right}]}，当需要按响应码/客诉关键词等自定义分流时填写")


class AddPlaybookNodeArgs(BaseModel):
    playbook_id: str = Field(min_length=1)
    node_id: str = Field(min_length=1, max_length=64, description="唯一英文节点 ID，如 query_1 / transform_sm3 / verify_1 / llm_miss")
    node_type: Literal["query", "transform", "llm"] = Field(description="节点类型（全节点统一单出口，分支判断全部配在连线上）")
    label: str = Field(min_length=1, max_length=128, description="画布展示中文标题")
    config: dict[str, Any] = Field(
        default_factory=dict,
        description=(
            "节点配置：query={datasource,mode,sql,max_rows,extract:[{key,field,method:'doc_field'|'regex'|'llm',pattern?,instruction?}],multi_value?:{list_var,item_var,mode:'fanout'|'sql_in'}}; "
            "transform={assignments?:{k:'{{ ... | sm3 }}'}, verify_rules?:[{label,left,op,right}]}; "
            "llm={output_mode?:'template'|'llm', system_prompt?, user_prompt?, profile?:'fast'|'reasoning'}"
        ),
    )
    connect_from: list[EdgeConnectSpec] = Field(default_factory=list, description="从哪些上游节点连入本节点（含连线条件或预设 when）")


class UpdatePlaybookNodeArgs(BaseModel):
    playbook_id: str = Field(min_length=1)
    node_id: str | None = Field(default=None, description="要修改的节点 ID；仅改边或元信息时可省略")
    label: str | None = None
    config_patch: dict[str, Any] | None = Field(default=None, description="合并更新节点 config 的字段")
    replace_config: dict[str, Any] | None = Field(default=None, description="整体替换节点 config")
    add_edges: list[dict[str, Any]] = Field(default_factory=list, description="新增连线 [{source,target,when?,label?,condition?}]")
    remove_edge_ids: list[str] = Field(default_factory=list, description="要删除的连线 ID 列表")
    metadata_patch: dict[str, Any] | None = Field(default=None, description="更新剧本元信息 name/business_system/description/sample_complaints/exclude_when/tags")


class RemovePlaybookNodeArgs(BaseModel):
    playbook_id: str = Field(min_length=1)
    node_id: str = Field(min_length=1)


class TestPlaybookDraftArgs(BaseModel):
    playbook_id: str = Field(min_length=1, description="要试跑验证的草稿或剧本 ID")
    complaint_text: str = Field(min_length=1, max_length=8000, description="用于实测的客诉样例文本")
    extra_inputs: dict[str, Any] = Field(default_factory=dict, description="附加结构化入参")
    node_id: str | None = Field(default=None, description="若指定，仅单步调试该节点；不填则执行整条草稿 DAG")
    mock_vars: dict[str, Any] = Field(default_factory=dict, description="单节点调试时的模拟 vars")
    mock_nodes: dict[str, dict[str, Any]] = Field(default_factory=dict, description="单节点调试时的模拟上游节点输出")


def _draft_output(pb: EsOpsPlaybook, summary: str) -> ToolOutput:
    payload = build_draft_card_payload(pb, summary)
    card = ToolCard(kind="playbook_draft", title=f"DAG 剧本草稿 · {pb.name} (v{pb.version})", payload=payload)
    return ToolOutput(data=payload, summary=summary, cards=[card])


def build_playbook_builder_tools(
    query_executor_factory: Callable[[DomainContext], Any],
    mapping_lookup_factory: Callable[[Any], Any],
    llm_executor_factory: Callable[[Any, dict[str, dict[str, Any]]], Any],
) -> list[ToolSpec]:
    async def _get_detail(args: GetPlaybookDetailArgs, ctx: DomainContext) -> ToolOutput:
        pb = await ctx.db.get(EsOpsPlaybook, args.playbook_id)
        if pb is None:
            return ToolOutput(data={"error": f"剧本 `{args.playbook_id}` 不存在"}, summary="剧本不存在", is_error=True)
        return ToolOutput(
            data={
                "playbook_id": pb.id, "name": pb.name, "business_system": pb.business_system or "",
                "description": pb.description or "", "enabled": bool(pb.enabled), "version": pb.version,
                "sample_complaints": pb.sample_complaints or [], "exclude_when": pb.exclude_when or "",
                "graph": pb.graph or {}, "routing_profile": pb.routing_profile or {},
            },
            summary=f"已加载剧本 `{pb.name}` (v{pb.version}，{len((pb.graph or {}).get('nodes') or [])} 节点)",
        )

    def _deny_without_manage(ctx: DomainContext) -> ToolOutput | None:
        if ctx.has_perm("es_ops:manage"):
            return None
        return ToolOutput(data={"error": "缺少 es_ops:manage 权限，无法创建或修改排查剧本"}, summary="权限不足（需 es_ops:manage）", is_error=True)

    async def _create(args: CreatePlaybookDraftArgs, ctx: DomainContext) -> ToolOutput:
        if denied := _deny_without_manage(ctx):
            return denied
        pb, summary = await create_playbook_draft_op(
            ctx.db,
            playbook_id=args.playbook_id, name=args.name, business_system=args.business_system,
            description=args.description, tags=args.tags, sample_complaints=args.sample_complaints,
            exclude_when=args.exclude_when, default_hours=args.default_hours,
            intake_mappings=args.intake_mappings, extra_hint=args.extra_hint, actor=ctx.username,
        )
        return _draft_output(pb, summary)

    async def _add_node(args: AddPlaybookNodeArgs, ctx: DomainContext) -> ToolOutput:
        if denied := _deny_without_manage(ctx):
            return denied
        try:
            pb, summary = await add_playbook_node_op(
                ctx.db,
                playbook_id=args.playbook_id, node_id=args.node_id, node_type=args.node_type,
                label=args.label, config=args.config,
                connect_from=[c.model_dump() for c in args.connect_from], actor=ctx.username,
            )
            return _draft_output(pb, summary)
        except ValueError as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"添加节点失败：{exc}", is_error=True)

    async def _update_node(args: UpdatePlaybookNodeArgs, ctx: DomainContext) -> ToolOutput:
        if denied := _deny_without_manage(ctx):
            return denied
        try:
            pb, summary = await update_playbook_node_op(
                ctx.db,
                playbook_id=args.playbook_id, node_id=args.node_id, label=args.label,
                config_patch=args.config_patch, replace_config=args.replace_config,
                add_edges=args.add_edges, remove_edge_ids=args.remove_edge_ids,
                metadata_patch=args.metadata_patch, actor=ctx.username,
            )
            return _draft_output(pb, summary)
        except ValueError as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"更新节点失败：{exc}", is_error=True)

    async def _remove_node(args: RemovePlaybookNodeArgs, ctx: DomainContext) -> ToolOutput:
        if denied := _deny_without_manage(ctx):
            return denied
        try:
            pb, summary = await remove_playbook_node_op(ctx.db, playbook_id=args.playbook_id, node_id=args.node_id, actor=ctx.username)
            return _draft_output(pb, summary)
        except ValueError as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"删除节点失败：{exc}", is_error=True)

    async def _test_draft(args: TestPlaybookDraftArgs, ctx: DomainContext) -> ToolOutput:
        pb = await ctx.db.get(EsOpsPlaybook, args.playbook_id)
        if pb is None:
            return ToolOutput(data={"error": f"剧本 `{args.playbook_id}` 不存在"}, summary="剧本不存在", is_error=True)
        graph = PlaybookGraph.model_validate(pb.graph or {})
        executor = await query_executor_factory(ctx)
        mapping_lookup = await mapping_lookup_factory(ctx.db)
        llm_exec = llm_executor_factory(ctx.llm_client, ctx.llm_profiles)
        if args.node_id:
            node = next((n for n in graph.nodes if n.id == args.node_id), None)
            if node is None:
                return ToolOutput(data={"error": f"节点 `{args.node_id}` 不存在"}, summary="节点不存在", is_error=True)
            tw = parse_time_window(args.complaint_text, default_hours=resolve_graph_default_hours(graph))
            state = TypedRunState(
                inputs={"complaint_text": args.complaint_text, **args.extra_inputs},
                nodes=args.mock_nodes, vars=args.mock_vars, env=tw,
            )
            trace = await execute_single_node(node, state, query_executor=executor, llm_executor=llm_exec, mapping_lookup=mapping_lookup)
            return ToolOutput(
                data={"node_id": node.id, "trace": trace.to_dict(), "vars": state.vars},
                summary=f"单节点 `{node.id}` 试跑 {trace.status}（命中 {trace.hit_count} 条，{trace.latency_ms}ms）",
                is_error=(trace.status == "failed"),
            )
        run_id = getattr(ctx, "current_tool_call_id", "") or f"run_{secrets.token_hex(4)}"
        from app.domains.es_ops.agent import make_dag_progress_callback

        _on_draft_progress = make_dag_progress_callback(
            ctx,
            run_id=run_id,
            plan_label_fn=lambda labels: f"草稿试跑《{pb.name}》· 正在执行：{labels}",
            card_title_fn=lambda: f"剧本草稿试跑 · {pb.name} (v{pb.version})",
            playbook_id_fn=lambda: pb.id,
        )

        res = await run_dag(
            graph, inputs={"complaint_text": args.complaint_text, **args.extra_inputs},
            query_executor=executor, llm_executor=llm_exec, mapping_lookup=mapping_lookup,
            cancel_check=lambda: ctx.redis_bus.is_cancelled(ctx.turn_id),
            on_progress=_on_draft_progress,
        )
        card = ToolCard(
            kind="timeline_evidence",
            title=f"剧本草稿试跑 · {pb.name} (v{pb.version})",
            payload={"run_id": run_id, "playbook_id": pb.id, "status": res.status, "total_ms": res.total_ms, "steps": res.timeline, "vars": res.state.vars, "report": res.final_report},
        )
        return ToolOutput(
            data={"status": res.status, "total_ms": res.total_ms, "vars": res.state.vars, "steps": res.timeline, "report": res.final_report},
            summary=f"剧本草稿 `{pb.name}` 试跑 {res.status}（{len(res.traces)} 节点，{res.total_ms}ms）",
            cards=[card],
            is_error=(res.status == "failed"),
        )

    return [
        ToolSpec("get_playbook_detail", "读取指定剧本或草稿的完整节点、连线与配置，便于基于现有结构增量迭代", GetPlaybookDetailArgs, _get_detail, "read"),
        ToolSpec("create_playbook_draft", "创建新的 DAG 剧本草稿（默认停用草稿态，含入口解析节点与可选内联字典映射）", CreatePlaybookDraftArgs, _create, "read"),
        ToolSpec("add_playbook_node", "向剧本草稿增量添加一个节点（query/transform/branch/llm）并连线，支持命中/未命中分流、SM3/Base64/校验与多值扇出", AddPlaybookNodeArgs, _add_node, "read"),
        ToolSpec("update_playbook_node", "增量修改已有节点的配置/标题、增删连线或更新剧本元信息（业务系统、例句、排除边界）", UpdatePlaybookNodeArgs, _update_node, "read"),
        ToolSpec("remove_playbook_node", "从剧本草稿中删除指定节点及其关联连线", RemovePlaybookNodeArgs, _remove_node, "read"),
        ToolSpec("test_playbook_draft", "用真实只读数据源试跑草稿的单个节点或整条 DAG（无需先启用）", TestPlaybookDraftArgs, _test_draft, "read"),
    ]
