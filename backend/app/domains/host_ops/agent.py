"""HostOps Specialist Agent (host_ops): zero-enum declarative command-policy execution & drill-down."""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, Field

from app.agent_sdk.events import SSEEvent
from app.agent_sdk.runner import AgentSpec
from app.agent_sdk.tools import ToolCard, ToolOutput, ToolSpec
from app.coordinator.orchestrator import DomainContext
from app.domains.host_ops.executor import HostOpsExecutionError, SshHostOpsExecutor
from app.domains.host_ops.service import (
    create_mutation_preview,
    list_user_capabilities,
    run_readonly_action,
)
from app.domains.ops_graph.tools import OPS_GUIDANCE, internal_ops_tools

HOST_OPS_SYSTEM_PROMPT = """你是「主机自助运维专家（host_ops）」，基于统一的策略分级受控命令引擎为开发人员提供 dev 环境虚机自助排查、网络连通性诊断与低风险受控变更。

工作纪律（必须严格遵守）：
1. **先查能力再执行**：首次执行或不确定可用动作与参数格式时，必须先调 `list_host_ops_capabilities` 获取当前用户有权调用的动作列表、参数 Schema 与授权网段，严禁编造动作 ID 或目标 IP。
2. **只读自主多步钻取与网络对照**：对于磁盘爆满、服务异常、性能排查或网络连通性问题，优先组合多个只读原子动作层层钻取（例如磁盘：`df_local` → `du_top` → `find_large_files` / `lsof_deleted`；网络连通性：在多台源虚机上并发调用 `net_ping` / `net_tcp_check` / `net_traceroute` / `net_dns_lookup` 做多源对照，明确区分源端策略、中间防火墙拦截、目的服务拒连或 DNS 解析失败），所有只读动作均通过 `run_readonly_host_action` 执行。
3. **变更严禁直接执行**：任何 `mode="mutation"` 动作（如批量建应用用户、NTP 同步、`/etc/hosts` 配置、NFS 挂载等）一律只能调用 `preview_host_mutation` 生成预览并提交统一审批中心，仅允许管理员审批通过后生效，非管理员操作本人无权确认审批，严禁声称变更已直接生效。
4. **能力咨询与受控变更发起说明必须完整准确**：当用户询问主机运维支持哪些能力或如何发起受控变更时，先调用 `list_host_ops_capabilities`，必须将返回的**全部只读动作和全部受控变更动作完整列出，严禁省略或用“等”概括**；并明确告知真实发起方式——直接在当前「对话工作台」用自然语言给出目标虚机 IP、动作和参数即可，由 AI 校验并生成「主机变更确认」预览卡同时自动提交管理员审批，最后由管理员在「统一审批中心」（`/approvals`）审批生效（严禁编造“去统一审批中心选择类型新建/发起”等不存在的入口；若用户缺少 `host_ops:mutate` 权限，则明确提示联系平台管理员开通该权限）。
4. **`/etc/hosts` 冲突先查后问、NFS 一键挂载**：
   - 当用户需要配置 `/etc/hosts` 时，**必须先调用只读动作 `hosts_inspect`** 检查目标主机是否已存在相同主机名或 IP 映射。若存在已有配置，先向用户展示当前匹配条目并**明确询问选择「覆盖（`conflict_mode="replace"`）」还是「新增（`conflict_mode="append"`）」**，待用户确认后再调用 `preview_host_mutation(action_id="hosts_config", ...)` 展示真实文件 Diff 确认卡；若无冲突，则可直接调用 `preview_host_mutation(action_id="hosts_config", ...)` 生成 Diff 确认卡。
   - 当用户需要新增 NFS 挂载时，确认目标主机 IP、本地挂载路径（`mount_point`）与 NFS 源地址（`nfs_source`，如 `10.x.x.x:/share`），调用 `preview_host_mutation(action_id="nfs_mount", ...)` 生成包含创建目录、挂载、`/etc/fstab` Diff 与 `chmod 777` 的变更确认卡。
5. **安全红线透明说明**：若触发默认拒绝（目标 IP 未在 Scope 白名单、保留用户名、敏感路径或参数校验失败），如实向用户说明被拦截原因与建议处理方式，严禁尝试绕过。
6. **只给最终结论，严禁输出原始命令内容**：每次只读动作执行的完整命令与原始终端输出已自动收纳在页面顶部「查看详情」抽屉中；回复正文必须直接给出简洁、精准的最终排查结论（多主机对比时可用简明 Markdown 表格只呈现核心状态/关键数值，必要时附 1~2 条明确处置建议），严禁在正文中粘贴原始命令行、原始 stdout/日志原文，也不要铺陈排查过程与客套话，绝不编造未查到的事实。"""


class ListCapabilitiesArgs(BaseModel):
    pass


class RunReadonlyArgs(BaseModel):
    action_id: str = Field(min_length=1, max_length=64, description="已同步且启用的只读动作 ID")
    targets: list[str] = Field(min_length=1, max_length=50, description="目标主机 IPv4 列表")
    params: dict[str, Any] = Field(default_factory=dict, description="严格符合动作 params_schema 的参数字典")
    bastion_host_id: str | None = Field(default=None, description="可选：当多台运维机存在同名动作时指定运维机 ID")


class PreviewMutationArgs(BaseModel):
    action_id: str = Field(min_length=1, max_length=64, description="已同步且启用的变更动作 ID")
    targets: list[str] = Field(min_length=1, max_length=50, description="目标主机 IPv4 列表")
    params: dict[str, Any] = Field(default_factory=dict, description="严格符合动作 params_schema 的参数字典")
    reason: str = Field(default="", max_length=500, description="本次变更操作的事由说明")
    bastion_host_id: str | None = Field(default=None, description="可选：指定运维机 ID")



def create_host_ops_agent(host_ops_executor: SshHostOpsExecutor | None = None) -> AgentSpec:
    executor = host_ops_executor or SshHostOpsExecutor()

    async def _list_capabilities(_args: ListCapabilitiesArgs, ctx: DomainContext) -> ToolOutput:
        caps = await list_user_capabilities(ctx.db)
        can_read = ctx.has_perm("host_ops:read")
        can_mutate = ctx.has_perm("host_ops:mutate")
        caps["actions"] = [
            a for a in caps["actions"]
            if (a.get("mode") == "readonly" and can_read) or (a.get("mode") == "mutation" and can_mutate)
        ]
        act_cnt = len(caps["actions"])
        scp_cnt = len(caps["scopes"])
        return ToolOutput(
            data=caps,
            summary=f"当前用户可用 {act_cnt} 项主机运维能力，命中 {scp_cnt} 条授权范围（Scope）",
        )

    async def _run_readonly(args: RunReadonlyArgs, ctx: DomainContext) -> ToolOutput:
        if not ctx.has_perm("host_ops:read"):
            return ToolOutput(data={"error": "缺少 host_ops:read 权限，无法执行主机只读巡检"}, summary="缺少只读权限", is_error=True)
        if not await ctx.redis_bus.allow_rate(f"hostops_ro:{ctx.username}", limit=30, window_seconds=60):
            return ToolOutput(data={"error": "只读巡检调用频次超限，请稍后再试"}, summary="触发限流", is_error=True)
        await ctx.emit_progress(SSEEvent(
            type="plan.update",
            turn_id=ctx.turn_id,
            agent="host_ops",
            data={"label": f"主机巡检 · 正在执行 {args.action_id}（{len(args.targets)} 台目标）"},
        ))
        try:
            res = await run_readonly_action(
                ctx.db,
                action_id=args.action_id,
                targets=args.targets,
                params=args.params,
                bastion_host_id=args.bastion_host_id,
                username=ctx.username,
                secret_box=ctx.secret_box,
                executor=executor,
            )
        except (ValueError, PermissionError, HostOpsExecutionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"执行被拦截或失败：{str(exc)[:120]}", is_error=True)

        succeeded = int(res.get("succeeded_targets") or 0)
        total = int(res.get("total_targets") or len(res.get("targets") or []))
        card = ToolCard(
            kind="host_ops_result",
            title=f"{res.get('action_name') or args.action_id}（{succeeded}/{total} 台成功）",
            payload=res,
        )
        return ToolOutput(
            data=res,
            summary=f"{res.get('action_name') or args.action_id} 完成：{succeeded}/{total} 台成功（{res.get('duration_ms', 0)}ms）",
            cards=[card],
        )

    async def _preview_mutation(args: PreviewMutationArgs, ctx: DomainContext) -> ToolOutput:
        if not ctx.has_perm("host_ops:mutate"):
            return ToolOutput(data={"error": "缺少 host_ops:mutate 权限，无法发起主机变更"}, summary="缺少变更权限", is_error=True)
        if not await ctx.redis_bus.allow_rate(f"hostops_prev:{ctx.username}", limit=20, window_seconds=60):
            return ToolOutput(data={"error": "变更预览频次超限，请稍后再试"}, summary="触发限流", is_error=True)
        try:
            op = await create_mutation_preview(
                ctx.db,
                action_id=args.action_id,
                targets=args.targets,
                params=args.params,
                reason=args.reason,
                bastion_host_id=args.bastion_host_id,
                username=ctx.username,
                role=ctx.role,
                session_id=ctx.session_id,
                secret_box=ctx.secret_box,
                executor=executor,
            )
        except (ValueError, PermissionError) as exc:
            return ToolOutput(data={"error": str(exc)}, summary=f"预览校验未通过：{str(exc)[:120]}", is_error=True)

        card = ToolCard(
            kind="host_ops_preview",
            title=f"主机变更确认 · {op['title']}",
            payload=op,
        )
        summary = (
            f"已提交管理员审批单 {op['approval_id']}，待管理员在统一审批中心审批后执行（非管理员操作本人无权确认审批）"
        )
        return ToolOutput(data=op, summary=summary, cards=[card])

    return AgentSpec(
        id="host_ops",
        label="主机自助运维",
        system_prompt=HOST_OPS_SYSTEM_PROMPT + OPS_GUIDANCE,
        default_profile="fast",
        readonly_only=False,
        tools=[
            ToolSpec(
                "list_host_ops_capabilities",
                "列出当前用户有权调用的已同步主机运维能力（动作 ID、只读/变更模式、参数 Schema、命令模板与授权 IP 网段）",
                ListCapabilitiesArgs,
                _list_capabilities,
                "read",
                parallel_safe=True,
            ),
            ToolSpec(
                "run_readonly_host_action",
                "执行单个只读主机运维动作（支持多台目标 IP，严禁用于变更动作；复合问题可连续调用多个原子只读动作层层钻取）",
                RunReadonlyArgs,
                _run_readonly,
                "read",
                parallel_safe=True,
            ),
            ToolSpec(
                "preview_host_mutation",
                "为受控主机变更动作校验范围与参数，生成预览并提交管理员审批（绝不直接执行变更，须由管理员在统一审批中心审批后生效）",
                PreviewMutationArgs,
                _preview_mutation,
                "propose",
            ),
            *internal_ops_tools(),
        ],
    )
