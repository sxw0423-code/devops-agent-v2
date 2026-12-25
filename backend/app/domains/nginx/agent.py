"""Nginx V2 Specialist Agent: 5 orthogonal tools (list / probe-register / inspect topology / CST draft / propose)."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from app.agent_sdk.runner import AgentSpec
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.domains.host_ops.executor import HostOpsExecutionError, SshHostOpsExecutor
from app.domains.nginx.cst_engine import NginxChangeOp
from app.domains.nginx.service import (
    draft_nginx_change,
    draft_nginx_logrotate,
    fetch_live_topology,
    list_visible_instances,
    probe_and_register_instance,
    propose_nginx_approval,
    refresh_instance_probe,
)
from app.domains.nginx.topology_view import format_topology_for_agent
from app.domains.ops_graph.tools import OPS_GUIDANCE, internal_ops_tools

NGINX_SYSTEM_PROMPT = """你是「Nginx 配置运维专家（nginx）」，基于无损 CST 语法树与影子目录 `nginx -t` 为用户提供 Nginx 实例对话录入、实时流量拓扑检视、受控配置变更与 logrotate 每日日志切割。

工作纪律（必须严格遵守）：
1. **先查可见实例**：不确定实例 ID 时，先调 `list_my_nginx_instances` 获取当前用户有权访问的实例列表（用户级隔离，严禁编造实例 ID 或 IP）。
2. **对话录入新实例**：用户提供 IP（支持单机或多台主备）与 `nginx.conf` 路径要求录入实例时，直接调 `probe_register_nginx` 通过运维机探测基础信息（版本、二进制、运行用户与语法健康度）并纳管，归属当前用户为 Owner。
3. **先实时查拓扑再起草变更（防截断按需下钻）**：做任何配置修改或排查前，先调 `inspect_nginx_topology` 拉取线上最新站点、路由、Upstream 与 `block_id`，绝不盲猜现网配置。
   - 默认返回**紧凑结构视图**（不含冗长配置原文 `snippet`）；若已知域名、端口、路径、upstream、后端 IP、文件名或指令关键字，**务必直接传 `query` 精准过滤**（自动双向关联路由与上游）。
   - 若返回 `view.truncated=true`，请继续用 `query`、`section`（`domains`/`upstreams`/`files`）或 `offset`/`limit` 分页补查，绝不凭被裁剪的列表下“不存在”的结论。
   - 需要查看某个块的完整配置原文（如核对超时/Header 或起草 `patch_block`）时，传该块的 `block_id`（自动附带完整 `snippet`）或配合窄范围 `query` 开启 `include_snippets=true`。
4. **保注释局部手术 + 严禁直接写盘**：使用 `draft_nginx_change` 提交结构化操作（如 `upstream_update_server`/`upstream_add_server`/`create_site`/`upsert_location`/`patch_block`），由后端完成保注释 CST 手术、安全策略审计、影响半径计算与影子目录 `nginx -t` 预检，生成内联预览卡；严禁声称变更已直接生效。
5. **日志每日切割（logrotate）**：用户要求配置 Nginx 日志每日切割/轮转时，直接调用 `draft_nginx_logrotate`（默认保留 14 天），后端会自动从 `nginx.conf` 与 `include` 提取所有日志路径及真实属主，生成保持原属主权限的 `logrotate` 配置并做 `logrotate -d` 预检，输出审批确认卡。
6. **极简结论输出**：预览 Diff 与探测细节已在卡片中呈现，正文只用 1~3 句话精准给出结论、影响面与下一步操作（Owner/管理员可直接在卡片自审滚动生效，被分享协作者点击提交审批待 Owner 或管理员审核），严禁粘贴大段原始 conf 或客套话。"""


class EmptyArgs(BaseModel):
    pass


class ProbeRegisterArgs(BaseModel):
    name: str = Field(default="", max_length=128, description="实例名称，如 订单核心网关-dev")
    nodes: list[str] = Field(min_length=1, max_length=10, description="目标主机 IPv4 列表（单机传 1 个，主备可传多个）")
    conf_path: str = Field(default="/etc/nginx/nginx.conf", min_length=3, max_length=512, description="nginx.conf 绝对路径")
    bastion_host_id: str | None = Field(default=None, description="可选：指定运维机 ID，留空则自动匹配覆盖网段的运维机")


class RefreshProbeArgs(BaseModel):
    instance_id: str = Field(min_length=1, max_length=64, description="Nginx 实例 ID")


class InspectTopologyArgs(BaseModel):
    instance_id: str = Field(min_length=1, max_length=64, description="Nginx 实例 ID")
    query: str = Field(
        default="",
        max_length=128,
        description="可选关键字（空格分隔多词 AND 匹配）：支持按域名/别名、端口、路由路径、upstream、后端 IP、文件名或配置指令原文过滤，并自动双向关联路由与上游",
    )
    block_id: str = Field(
        default="",
        max_length=256,
        description="可选块 ID（如 location:... / server:... / upstream:...），精确下钻查看该块完整配置原文 snippet 与关联拓扑",
    )
    section: Literal["all", "domains", "upstreams", "files"] = Field(
        default="all",
        description="返回分区：all(默认，站点路由+上游)、domains(仅站点路由)、upstreams(仅上游)、files(已加载配置文件列表)",
    )
    include_snippets: bool = Field(
        default=False,
        description="是否返回完整配置原文 snippet；默认 false（紧凑视图防截断），传入 block_id 时自动开启",
    )
    offset: int = Field(default=0, ge=0, description="分页起始偏移（按路由/上游/文件条目计数），默认 0")
    limit: int = Field(default=50, ge=1, le=200, description="单次返回条数上限，默认 50，最大 200")
    refresh: bool = Field(default=False, description="是否跳过缓存强制实时拉取线上最新配置，默认 false")


class DraftChangeArgs(BaseModel):
    instance_id: str = Field(min_length=1, max_length=64, description="Nginx 实例 ID")
    operations: list[NginxChangeOp] = Field(min_length=1, max_length=16, description="声明式 CST 变更操作列表")
    reason: str = Field(default="", max_length=500, description="本次变更事由说明")


class DraftLogrotateArgs(BaseModel):
    instance_id: str = Field(min_length=1, max_length=64, description="Nginx 实例 ID")
    rotate_days: int = Field(default=14, ge=1, le=365, description="每日切割日志保留天数，默认 14 天")
    compress: bool = Field(default=True, description="是否开启 gzip 延迟压缩，默认开启")
    dateext: bool = Field(default=True, description="是否使用日期后缀，默认开启")
    reason: str = Field(default="", max_length=500, description="本次配置事由说明")


class ProposeApprovalArgs(BaseModel):
    instance_id: str = Field(min_length=1, max_length=64)
    draft: dict[str, Any] = Field(description="来自 draft_nginx_change 返回的完整变更草案对象")
    reason: str = Field(default="", max_length=500)
def create_nginx_agent(host_ops_executor: SshHostOpsExecutor | None = None) -> AgentSpec:
    executor = host_ops_executor or SshHostOpsExecutor()

    async def _list_instances(_args: EmptyArgs, ctx: DomainContext) -> ToolOutput:
        items = await list_visible_instances(ctx.db, username=ctx.username, is_admin=ctx.is_admin)
        return ToolOutput(data={"instances": items}, summary=f"当前用户可见 {len(items)} 个 Nginx 实例")

    async def _probe_register(args: ProbeRegisterArgs, ctx: DomainContext) -> ToolOutput:
        if not ctx.has_perm("nginx:instance"):
            return ToolOutput(data={"error": "缺少 nginx:instance 权限，无法录入新 Nginx 实例"}, summary="缺少录入权限", is_error=True)
        try:
            inst = await probe_and_register_instance(
                ctx.db, name=args.name, nodes=args.nodes, conf_path=args.conf_path,
                bastion_host_id=args.bastion_host_id, username=ctx.username,
                is_admin=ctx.is_admin, secret_box=ctx.secret_box, executor=executor,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"录入探测失败：{str(exc)[:120]}", is_error=True)
        card = ToolCard(kind="nginx_probe_result", title=f"Nginx 实例已纳管 · {inst['name']}", payload=inst)
        return ToolOutput(data=inst, summary=f"已探测并录入实例 {inst['name']} ({inst['id']})", cards=[card])

    async def _refresh_probe(args: RefreshProbeArgs, ctx: DomainContext) -> ToolOutput:
        try:
            inst = await refresh_instance_probe(
                ctx.db, instance_id=args.instance_id, username=ctx.username,
                is_admin=ctx.is_admin, secret_box=ctx.secret_box, executor=executor,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"重新探测失败：{str(exc)[:120]}", is_error=True)
        meta = inst.get("probe_meta") or {}
        st = "正常" if meta.get("syntax_ok") is not False else "语法告警"
        card = ToolCard(kind="nginx_probe_result", title=f"Nginx 实例重新探测 · {inst['name']}", payload=inst)
        return ToolOutput(data=inst, summary=f"已重新探测 {inst['name']}（{meta.get('version') or 'unknown'}，状态：{st}）", cards=[card])

    async def _inspect_topology(args: InspectTopologyArgs, ctx: DomainContext) -> ToolOutput:
        try:
            topo = await fetch_live_topology(
                ctx.db, instance_id=args.instance_id, username=ctx.username,
                is_admin=ctx.is_admin, secret_box=ctx.secret_box, executor=executor,
                refresh=args.refresh,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"拓扑读取失败：{str(exc)[:120]}", is_error=True)
        projected = format_topology_for_agent(
            topo,
            query=args.query,
            block_id=args.block_id,
            section=args.section,
            include_snippets=args.include_snippets,
            offset=args.offset,
            limit=args.limit,
        )
        s = topo["summary"]
        v = projected["view"]
        if v["truncated"] or v["query"] or v["block_id"] or args.section != "all":
            extra = "，仍有更多条目可继续下钻" if v["truncated"] else ""
            summary = (
                f"已拉取配置（总计 {s['domain_count']} 站点 / {s['route_count']} 路由 / {s['upstream_count']} 上游；"
                f"返回 {v['returned_domains']} 站点 / {v['returned_routes']} 路由 / {v['returned_upstreams']} 上游{extra}）"
            )
        else:
            summary = f"已实时拉取配置：{s['domain_count']} 站点 / {s['route_count']} 路由 / {s['upstream_count']} 上游"
        return ToolOutput(data=projected, summary=summary)

    async def _draft_change(args: DraftChangeArgs, ctx: DomainContext) -> ToolOutput:
        if not ctx.has_perm("nginx:operate") and not ctx.has_perm("nginx:instance"):
            return ToolOutput(data={"error": "缺少 Nginx 操作权限"}, summary="缺少操作权限", is_error=True)
        try:
            draft = await draft_nginx_change(
                ctx.db, instance_id=args.instance_id, operations=args.operations, reason=args.reason,
                username=ctx.username, is_admin=ctx.is_admin, secret_box=ctx.secret_box, executor=executor,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"变更预检未通过：{str(exc)[:140]}", is_error=True)
        card = ToolCard(kind="nginx_change_preview", title=f"Nginx 变更确认 · {draft['instance_name']}", payload=draft)
        risk = (draft.get("blast_radius") or {}).get("risk_level", "L2")
        return ToolOutput(data=draft, summary=f"影子 nginx -t 通过（{risk}），已生成保注释双 Diff 预览卡", cards=[card])

    async def _draft_logrotate(args: DraftLogrotateArgs, ctx: DomainContext) -> ToolOutput:
        if not ctx.has_perm("nginx:operate") and not ctx.has_perm("nginx:instance"):
            return ToolOutput(data={"error": "缺少 Nginx 操作权限"}, summary="缺少操作权限", is_error=True)
        try:
            draft = await draft_nginx_logrotate(
                ctx.db, instance_id=args.instance_id, rotate_days=args.rotate_days,
                compress=args.compress, dateext=args.dateext, reason=args.reason,
                username=ctx.username, is_admin=ctx.is_admin, secret_box=ctx.secret_box, executor=executor,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"logrotate 预检未通过：{str(exc)[:140]}", is_error=True)
        card = ToolCard(kind="nginx_change_preview", title=f"Nginx 日志切割确认 · {draft['instance_name']}", payload=draft)
        cnt = len((draft.get("blast_radius") or {}).get("affected_routes") or [])
        return ToolOutput(data=draft, summary=f"logrotate -d 预检通过（{cnt} 条日志，保留 {args.rotate_days} 天，保持原属主），已生成预览确认卡", cards=[card])

    async def _propose(args: ProposeApprovalArgs, ctx: DomainContext) -> ToolOutput:
        try:
            res = await propose_nginx_approval(
                ctx.db, instance_id=args.instance_id, draft=args.draft, reason=args.reason,
                username=ctx.username, is_admin=ctx.is_admin, secret_box=ctx.secret_box,
            )
        except (ValueError, PermissionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"提交审批失败：{str(exc)[:120]}", is_error=True)
        return ToolOutput(data=res, summary=f"已提交审批单 {res['approval_id']}（状态 {res['status']}）")

    return AgentSpec(
        id="nginx",
        label="Nginx 配置运维",
        system_prompt=NGINX_SYSTEM_PROMPT + OPS_GUIDANCE,
        default_profile="reasoning",
        readonly_only=False,
        tools=[
            ToolSpec("list_my_nginx_instances", "列出当前用户有权访问的 Nginx 实例列表（含 ID、节点 IP、Owner、基础探测信息）", EmptyArgs, _list_instances, "read", parallel_safe=True),
            ToolSpec("probe_register_nginx", "通过 host_ops 运维机探测目标 IP 的 Nginx 基础元数据并录入为当前用户负责的实例", ProbeRegisterArgs, _probe_register, "propose"),
            ToolSpec("refresh_nginx_probe", "对已纳管的 Nginx 实例重新探测运行环境、版本、nginx -t 语法状态并清除旧拓扑缓存", RefreshProbeArgs, _refresh_probe, "read"),
            ToolSpec("inspect_nginx_topology", "实时拉取并检索指定 Nginx 实例的站点、路由、Upstream 与 block_id（默认紧凑视图防截断，支持 query 双向检索、block_id 原文下钻与分页）", InspectTopologyArgs, _inspect_topology, "read", parallel_safe=True),
            ToolSpec("draft_nginx_change", "基于无损 CST 局部修改 Nginx 配置，执行策略审计、影响半径分析与影子 nginx -t，并生成双 Diff 预览确认卡", DraftChangeArgs, _draft_change, "propose"),
            ToolSpec("draft_nginx_logrotate", "从 nginx.conf 及 include 自动提取日志路径与真实属主，生成保持原属主权限的 logrotate 每日切割配置（默认保留 14 天）并执行 logrotate -d 预检", DraftLogrotateArgs, _draft_logrotate, "propose"),
            ToolSpec("propose_nginx_approval", "将通过预检的 Nginx 变更草案提交至统一审批中心（Owner 或管理员可自审落盘，被分享人待 Owner/管理员审批）", ProposeApprovalArgs, _propose, "propose"),
            *internal_ops_tools(),
        ],
    )
