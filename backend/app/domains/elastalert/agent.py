"""ElastAlert Rule Engineer Specialist Agent (elastalert): 7 focused tools replacing V1's 1,887-LOC state machine."""
from __future__ import annotations

from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.agent_sdk.runner import AgentSpec
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.db.models import (
    Datasource,
    ElastAlertChannelTemplate,
    ElastAlertRule,
    ElastAlertTarget,
)
from app.domains.elastalert.chat_helpers import (
    preview_batch_rule_patch,
    search_rules_scored,
)
from app.domains.elastalert.rules_engine import PatchOp, simulate_rule_hits
from app.domains.elastalert.service import (
    create_rule_approval_proposal,
    preview_new_rule_change,
    preview_patch_rule_change,
)
from app.domains.elastalert.stats_service import build_daily_stats_overview
from app.domains.es_ops.guardrails import ReadOnlyESClient
from app.domains.ops_graph.tools import OPS_GUIDANCE, internal_ops_tools

ELASTALERT_SYSTEM_PROMPT = """你是「ElastAlert 规则工程师智能体（elastalert）」，专注 3 类对话框高频高价值场景：
1. **贴告警原文 / 模糊描述反查调优**：用户不需要记规则名或文件路径；收到告警标题/原文或模糊线索后，先调 `search_rules`（支持按中文告警标题 `alert_subject`、通知人 `notify_person`、团队 `team`、系统 `system`、索引与过滤词模糊打分检索）。
   - 若唯一高置信命中，直接调 `get_rule_detail` 并给出分析或 `preview_rule_patch` 保注释双 Diff 预览；
   - 若命中多条相似候选，直接展示 `rule_table` 候选卡供用户点选确认，绝不盲改错规则。
2. **批量查改与治理（人员交接 / 高频降噪）**：先用 `search_rules(notify_person=...)` 或 `get_daily_trigger_stats` 摸底范围，再调用 `preview_batch_rule_patch` 一次性生成最多 20 条保注释双 Diff 批量预览卡（支持替换/追加/移除通知人、按倍率或固定值调整 `num_events`），由用户在卡片上勾选并一键批量提交审批。
3. **模糊业务诉求边查 ES 边起草**：用户只说监控目标、还不确定日志字段或规则类型（`frequency`/`percentage_match`/`metric_aggregation`/`spike_aggregation`/`change`/`flatline`）时，先调 `search_rules` 获取可用 ES 集群与历史归属 → `inspect_es_index` 看真实字段与样例日志 → `simulate_rule_hits` 做 24h OA 只读回测评估风暴风险 → 推荐合适规则类型并调 `preview_new_rule` 出预览卡。

安全红线与硬约束：
- 绝不直接写入生产规则文件；任何新增、修改、删除都必须先预览再经统一审批中心由审批人审核后经 Gateway V2 落盘。
- **OA / 生产 ES 双平面红线**：绝不要把 OA ES 地址手写进 `rule_spec` 的 `es_host`！OA 侧只做只读 `inspect_es_index`/`simulate_rule_hits`；新建传 `cluster_id`（克隆可传 `clone_es_from_path` 让生产机 Gateway 本地复制）。
- 修改已有规则必须保注释受限 Patch（禁止触碰 `es_*`/`import`/密钥与 Alertmanager 固定协议字段；通知人路径 `/alertmanager_labels/notify`）。
- **极简结论输出（严禁粘贴原始 YAML / Diff / 原始日志）**：检索步骤与工具返回详情已收纳在顶部「查看详情」抽屉，Diff/批量变更细节已在卡片中展示；回复正文只直接给出最终结论与关键指标（1~4 句话或精简表格，明确命中结论、风险判定与下一步操作），严禁在正文中粘贴完整 YAML 源码、重复抄写整段 Diff、罗列工具调用过程或添加客套话。"""


class SearchRulesArgs(BaseModel):
    query: str = Field(default="", description="告警原文、中文告警标题、关键字、索引、路径或规则名（支持多词模糊打分）")
    target_id: str | None = None
    rule_type: str | None = None
    notify_person: str | None = Field(default=None, description="按通知人账号精确筛选，如 ops_bob")
    team: str | None = Field(default=None, description="按所属团队筛选")
    system: str | None = Field(default=None, description="按 L2 系统筛选")


class PreviewBatchPatchArgs(BaseModel):
    patch_mode: Literal["replace_notify", "add_notify", "remove_notify", "scale_threshold"] = Field(
        description="replace_notify(通知人交接) / add_notify(追加通知人) / remove_notify(移除通知人) / scale_threshold(批量调整频次阈值)"
    )
    rule_ids: list[str] | None = Field(default=None, description="显式指定的规则 ID 列表（最多 20 条）")
    notify_contains: str | None = Field(default=None, description="筛选包含某通知人的规则")
    team: str | None = None
    system: str | None = None
    query: str = ""
    top_noisy_limit: int | None = Field(default=None, ge=1, le=20, description="按近 7 日触发数取最吵的前 N 条")
    old_person: str = Field(default="", description="replace_notify / remove_notify 时的原通知人")
    new_person: str = Field(default="", description="replace_notify / add_notify 时的新通知人")
    multiplier: float | None = Field(default=None, gt=0.1, le=20, description="scale_threshold 时的阈值倍率，如 2.0 表示翻倍")
    new_num_events: int | None = Field(default=None, ge=1, le=100_000, description="scale_threshold 时的统一目标阈值")


class DailyStatsArgs(BaseModel):
    target_id: str | None = Field(default=None, description="可选 Gateway 目标 ID")
    days: int = Field(default=7, ge=1, le=30, description="统计窗口天数（默认 7 天）")


class RuleIdArgs(BaseModel):
    rule_id: str = Field(min_length=1)


class InspectEsArgs(BaseModel):
    cluster_id: str = Field(min_length=1, description="平台统一数据源中的 ES ID")
    index_pattern: str = Field(min_length=1, max_length=200)


class SimulateHitsArgs(BaseModel):
    cluster_id: str = Field(min_length=1)
    index_pattern: str = Field(min_length=1, max_length=200)
    rule_filter: list[dict[str, Any]] | dict[str, Any] | None = None
    threshold: int = Field(default=1, ge=1, le=100_000)
    lookback_hours: int = Field(default=24, ge=1, le=168)
    timestamp_field: str = Field(default="@timestamp")


class PreviewNewRuleArgs(BaseModel):
    target_id: str = Field(min_length=1)
    relative_path: str = Field(min_length=3, max_length=255, description="相对路径，如 core/order/timeout.yaml")
    rule_spec: dict[str, Any] = Field(description="包含 name, type, index, num_events/threshold, timeframe, filter, alert_subject, notify, is_ump, is_im_notify, ump_app, team, system, module")
    channel_id: str | None = Field(default=None, description="可选告警渠道模板 ID")
    cluster_id: str | None = Field(default=None, description="已配置的 ES 集群 ID（决定生产 ES 去向与后续回测绑定）")
    clone_es_from_path: str | None = Field(default=None, description="克隆现网规则时可传源规则相对路径，由生产机 Gateway 本地复制 es_host/密码")


class PreviewPatchArgs(BaseModel):
    rule_id: str = Field(min_length=1)
    operations: list[PatchOp] = Field(min_length=1, max_length=16)


class ProposeChangeArgs(BaseModel):
    action: Literal["create", "update", "delete"]
    target_id: str = Field(min_length=1)
    relative_path: str = Field(min_length=3, max_length=255)
    preview_digest: str = Field(default="", description="来自 preview_new_rule / preview_rule_patch 的 digest（delete 可为空）")
    redacted_yaml: str | None = Field(default=None, description="预览返回的脱敏完整 YAML（delete 为 null）")
    expected_sha256: str | None = Field(default=None, description="update/delete 时的原文件 sha256")
    cluster_id: str = Field(default="", description="绑定的 ES 集群 ID")
    clone_es_from_path: str | None = Field(default=None, description="克隆新建时的源规则相对路径")
    reason: str = Field(min_length=2, max_length=500, description="本次变更事由")
    unified_diff: str = ""
    semantic_diff: list[dict[str, Any]] = Field(default_factory=list)


def create_elastalert_agent(
    *,
    gateway_transport: httpx.AsyncBaseTransport | None = None,
    es_transport: httpx.AsyncBaseTransport | None = None,
) -> AgentSpec:
    async def _search_rules(args: SearchRulesArgs, ctx: DomainContext) -> ToolOutput:
        targets = (await ctx.db.execute(select(ElastAlertTarget).where(ElastAlertTarget.enabled.is_(True)))).scalars().all()
        channels = (await ctx.db.execute(select(ElastAlertChannelTemplate).where(ElastAlertChannelTemplate.enabled.is_(True)))).scalars().all()
        es_rows = (await ctx.db.execute(select(Datasource).where(Datasource.kind == "elasticsearch", Datasource.enabled.is_(True)).order_by(Datasource.name))).scalars().all()
        matched, total_matched = await search_rules_scored(
            ctx.db,
            query=args.query,
            target_id=args.target_id,
            rule_type=args.rule_type,
            notify_person=args.notify_person,
            team=args.team,
            system=args.system,
            limit=30,
        )
        es_clusters = [
            {
                "id": d.id,
                "name": d.name,
                "has_prod_es_endpoint": bool((d.options or {}).get("prod_es_endpoint")),
                "prod_es_mode": "explicit_prod_host" if (d.options or {}).get("prod_es_endpoint") else "inherit_global_config",
            }
            for d in es_rows
        ]
        cards = [
            ToolCard(
                kind="rule_table",
                title=f"ElastAlert 规则候选（命中 {total_matched} 条）",
                payload={"items": matched[:15], "total": total_matched},
            )
        ] if matched else []
        return ToolOutput(
            data={
                "rules": matched,
                "total_rules": total_matched,
                "targets": [{"id": t.id, "name": t.name, "env": t.env, "default_cluster_id": t.default_cluster_id} for t in targets],
                "es_clusters": es_clusters,
                "channels": [{"id": c.id, "name": c.name, "type": c.channel_type} for c in channels],
            },
            summary=f"台账命中 {total_matched} 条规则（{len(targets)} 个目标，{len(es_clusters)} 个 ES 集群）",
            cards=cards,
        )

    async def _get_daily_stats(args: DailyStatsArgs, ctx: DomainContext) -> ToolOutput:
        ov = await build_daily_stats_overview(ctx.db, target_id=args.target_id, days=args.days)
        return ToolOutput(
            data=ov,
            summary=f"近 {args.days} 日总触发 {ov['window_triggers']} 次（昨日 {ov['yesterday_triggers']} / 今日 {ov['today_triggers']}，活跃 {ov['active_rules_count']} 条，休眠 {ov['silent_rules_count']} 条）",
        )

    async def _get_detail(args: RuleIdArgs, ctx: DomainContext) -> ToolOutput:
        r = await ctx.db.get(ElastAlertRule, args.rule_id)
        if r is None:
            return ToolOutput(data={"error": f"规则 `{args.rule_id}` 不存在"}, summary="规则不存在", is_error=True)
        return ToolOutput(
            data={
                "id": r.id, "target_id": r.target_id, "normalized_path": r.normalized_path, "sha256": r.sha256,
                "team": r.team, "system": r.system, "cluster_id": r.cluster_id,
                "redacted_yaml": r.redacted_yaml, "parsed_meta": r.parsed_meta,
            },
            summary=f"已读取规则 {r.normalized_path}",
        )

    async def _inspect_es(args: InspectEsArgs, ctx: DomainContext) -> ToolOutput:
        ds = await ctx.db.get(Datasource, args.cluster_id)
        if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
            return ToolOutput(data={"error": f"ES 数据源 `{args.cluster_id}` 不可用"}, summary="数据源不可用", is_error=True)
        es = ReadOnlyESClient(ds.id, ds.endpoint, username=ds.username, secret=ctx.secret_box.decrypt(ds.encrypted_secret), verify_tls=bool((ds.options or {}).get("verify_tls", True)))
        info = await es.get_mapping(args.index_pattern)
        return ToolOutput(data=info, summary=f"索引 {args.index_pattern} 含 {len(info.get('fields', {}))} 个字段")

    async def _simulate(args: SimulateHitsArgs, ctx: DomainContext) -> ToolOutput:
        ds = await ctx.db.get(Datasource, args.cluster_id)
        if ds is None or ds.kind != "elasticsearch" or not ds.enabled:
            return ToolOutput(data={"error": f"ES 数据源 `{args.cluster_id}` 不可用"}, summary="数据源不可用", is_error=True)
        res = await simulate_rule_hits(
            endpoint=ds.endpoint, username=ds.username, secret=ctx.secret_box.decrypt(ds.encrypted_secret),
            verify_tls=bool((ds.options or {}).get("verify_tls", True)),
            index_pattern=args.index_pattern, rule_filter=args.rule_filter,
            threshold=args.threshold, lookback_hours=args.lookback_hours,
            timestamp_field=args.timestamp_field, transport=es_transport,
        )
        return ToolOutput(data=res, summary=f"回测 {args.lookback_hours}h：{res['risk_level']}（命中 {res['total_hits']} / 预估触发 {res['estimated_alerts']} 次）")

    async def _preview_new(args: PreviewNewRuleArgs, ctx: DomainContext) -> ToolOutput:
        res = await preview_new_rule_change(
            ctx.db, target_id=args.target_id, relative_path=args.relative_path,
            rule_spec=args.rule_spec, channel_id=args.channel_id,
            cluster_id=args.cluster_id, clone_es_from_path=args.clone_es_from_path,
            secret_box=ctx.secret_box, transport=gateway_transport,
        )
        card_payload = {**res, "clone_es_from_path": args.clone_es_from_path}
        card = ToolCard(kind="diff_proposal", title=f"新建规则预览 · {res['relative_path']}", payload=card_payload)
        ok = bool((res.get("validation") or {}).get("ok"))
        return ToolOutput(data=card_payload, summary=f"新规则预览{'校验通过' if ok else '存在校验问题'}（{(res.get('es_routing') or {}).get('label', '')}）", cards=[card], is_error=not ok)

    async def _preview_patch(args: PreviewPatchArgs, ctx: DomainContext) -> ToolOutput:
        res = await preview_patch_rule_change(
            ctx.db, rule_id=args.rule_id, operations=args.operations,
            secret_box=ctx.secret_box, transport=gateway_transport,
        )
        card = ToolCard(kind="diff_proposal", title=f"规则 Patch 双 Diff 预览 · {res['relative_path']}", payload=res)
        ok = bool((res.get("validation") or {}).get("ok"))
        return ToolOutput(data=res, summary=f"保注释 Patch 预览{'校验通过' if ok else '存在校验问题'}", cards=[card], is_error=not ok)

    async def _preview_batch_patch(args: PreviewBatchPatchArgs, ctx: DomainContext) -> ToolOutput:
        res = await preview_batch_rule_patch(
            ctx.db,
            patch_mode=args.patch_mode,
            rule_ids=args.rule_ids,
            notify_contains=args.notify_contains,
            team=args.team,
            system=args.system,
            query=args.query,
            top_noisy_limit=args.top_noisy_limit,
            old_person=args.old_person,
            new_person=args.new_person,
            multiplier=args.multiplier,
            new_num_events=args.new_num_events,
            secret_box=ctx.secret_box,
            transport=gateway_transport,
        )
        card = ToolCard(
            kind="batch_diff_proposal",
            title=f"批量规则保注释 Patch 预览 · {res['mode_label']}",
            payload=res,
        )
        skipped_note = f"，跳过 {res['skipped_count']} 条" if res["skipped_count"] else ""
        summary = f"批量预览完成：匹配 {res['total_matched']} 条，通过校验 {res['valid_count']} 条{skipped_note}"
        return ToolOutput(data=res, summary=summary, cards=[card], is_error=res["valid_count"] == 0)

    async def _propose(args: ProposeChangeArgs, ctx: DomainContext) -> ToolOutput:
        apr = await create_rule_approval_proposal(
            ctx.db, action=args.action, target_id=args.target_id, relative_path=args.relative_path,
            redacted_yaml=args.redacted_yaml, preview_digest=args.preview_digest,
            expected_sha256=args.expected_sha256, cluster_id=args.cluster_id,
            clone_es_from_path=args.clone_es_from_path, reason=args.reason,
            requester=ctx.username, unified_diff=args.unified_diff, semantic_diff=args.semantic_diff,
        )
        card = ToolCard(
            kind="diff_proposal",
            title=f"已提交统一审批 · {apr.id}",
            payload={
                "approval_id": apr.id, "status": apr.status, "action": apr.action,
                "relative_path": args.relative_path, "unified_diff": args.unified_diff,
                "semantic_diff": args.semantic_diff, "reason": apr.reason,
            },
        )
        return ToolOutput(data={"approval_id": apr.id, "status": apr.status, "title": apr.title}, summary=f"已创建审批单 {apr.id}，待审批人审核执行", cards=[card])

    return AgentSpec(
        id="elastalert",
        label="ElastAlert 规则运维",
        system_prompt=ELASTALERT_SYSTEM_PROMPT + OPS_GUIDANCE,
        default_profile="reasoning",
        tools=[
            ToolSpec("search_rules", "按中文告警标题/通知人/团队/系统/索引/关键字模糊打分检索规则台账（含7日触发数与中文触发摘要），同时返回可用目标 Gateway、ES 集群列表与渠道模板", SearchRulesArgs, _search_rules, "read", parallel_safe=True),
            ToolSpec("get_daily_trigger_stats", "查看生产 writeback_index 聚合的每日告警触发总览、Top 高频规则（含中文标题/阈值/通知人）、零触发休眠数与报错统计", DailyStatsArgs, _get_daily_stats, "read", parallel_safe=True),
            ToolSpec("get_rule_detail", "查看指定规则的脱敏 YAML 源码与元信息", RuleIdArgs, _get_detail, "read", parallel_safe=True),
            ToolSpec("inspect_es_index", "核实目标 ES 集群上的真实索引字段 Mapping 与样例日志（OA只读）", InspectEsArgs, _inspect_es, "read", parallel_safe=True),
            ToolSpec("simulate_rule_hits", "只读回测规则过去 24h 在 ES 上的真实命中频次并评估告警风暴风险（OA只读）", SimulateHitsArgs, _simulate, "read", parallel_safe=True),
            ToolSpec("preview_new_rule", "渲染 22 键生产格式新规则 YAML 并调用 Gateway V2 干跑校验，产出 preview_digest 与生产 ES 去向", PreviewNewRuleArgs, _preview_new, "read"),
            ToolSpec("preview_rule_patch", "对单条已有规则执行保注释受限 YAML AST Patch，输出语义与文本双 Diff 预览", PreviewPatchArgs, _preview_patch, "read"),
            ToolSpec("preview_batch_rule_patch", "对最多 20 条匹配规则批量生成保注释 Patch 预览卡（支持通知人交接替换/追加/移除、按倍率或固定值调整频次阈值）", PreviewBatchPatchArgs, _preview_batch_patch, "read"),
            ToolSpec("propose_rule_change", "提交单条新建/修改/删除规则提案进入统一审批中心（绝不直接写生产文件）", ProposeChangeArgs, _propose, "propose"),
            *internal_ops_tools(),
        ],
    )
