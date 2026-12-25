"""Live capability catalog, permission-scoped asset overview, and AI self-intro context."""
from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.approvals.api import can_view_approval
from app.auth.service import Principal
from app.db.models import (
    Approval,
    ChatMessage,
    ChatSession,
    ElastAlertRule,
    ElastAlertTarget,
    EsOpsPlaybook,
    HostOpsAction,
    HostOpsScope,
    OpsKnowledgeEntry,
    ImStatJob,
    User,
)
from app.domains.knowledge.service import visible_systems
from app.domains.nginx.service import list_visible_instances

CONTACT_ADMIN_HINT = "请联系平台管理员开通对应权限"
EXPLORE_GRADUATION_TURNS = 10
REQUIRED_GUIDE_STEPS: tuple[str, ...] = ("try_chat", "visit_capabilities", "open_workspace")

PLATFORM_GUARDRAILS: list[dict[str, str]] = [
    {
        "id": "readonly_data",
        "title": "日志与业务库严格只读",
        "desc": "ES 与业务 MySQL 仅允许只读查询，自动限行且禁止任何写入或 DDL。",
    },
    {
        "id": "approval_diff",
        "title": "生产变更强审批留痕",
        "desc": "告警规则与 UPNGX 经 Diff 审批落盘并支持一键回滚；主机受控变更支持审批前预览与取消，执行后保留逐机审计回执。",
    },
    {
        "id": "host_fence",
        "title": "主机白名单默认拒绝",
        "desc": "虚机巡检与网络诊断仅在已授权网段围栏与能力目录内安全执行。",
    },
]

_MODULE_SPECS: list[dict[str, Any]] = [
    {
        "id": "es_ops",
        "domain": "es_ops",
        "name": "ES 客诉日志排查",
        "subtitle": "粘贴客诉原文或单号，自动匹配剧本检索 ELK/MySQL 定位根因",
        "tier": "everyday",
        "mode": "chat",
        "route": "/",
        "route_label": "去对话排查",
        "safety_tag": "严格只读",
        "required_permissions": ["es_ops:use"],
        "write_permissions": ["es_ops:manage"],
        "highlights": [
            "自动提取手机号、订单号、发票号与发生时间",
            "按已发布排查剧本自动串联只读查询，不盲扫生产索引",
            "输出时间线证据链与清晰排障结论",
        ],
    },
    {
        "id": "host_ops",
        "domain": "host_ops",
        "name": "主机巡检与受控变更",
        "subtitle": "在对话中只读巡检虚机状态与网络连通性，或发起批量建用户、NTP 同步、配置 /etc/hosts、NFS 挂载等受控审批变更",
        "tier": "everyday",
        "mode": "chat",
        "route": "/",
        "route_label": "去对话运维",
        "safety_tag": "只读免审 · 变更需管理员审批",
        "required_permissions": ["host_ops:read"],
        "write_permissions": ["host_ops:mutate"],
        "highlights": [
            "只读巡检（免审批）：CPU/内存/磁盘大文件、未释放句柄、日志查看、端口监听与多源网络诊断",
            "受控变更（需 host_ops:mutate + 管理员审批）：批量建应用用户、NTP 同步、/etc/hosts 配置、NFS 挂载等",
            "发起方式：直接在「对话工作台」说明目标 IP、动作与参数，AI 生成预览卡并自动提交审批单，由管理员在统一审批中心审批执行",
        ],
    },
    {
        "id": "architecture",
        "domain": "architecture",
        "name": "系统架构部署台",
        "subtitle": "【独立可视化工作台】查看与多人协同绘制业务系统架构拓扑图、管理生产资源池及追踪 发版变更",
        "tier": "everyday",
        "mode": "workspace",
        "route": "/architecture",
        "route_label": "打开架构部署台",
        "safety_tag": "可视化拓扑 · 版本可追溯",
        "required_permissions": ["arch:read"],
        "write_permissions": ["arch:edit", "arch:manage"],
        "highlights": [
            "可视化浏览与拖拽绘制业务系统拓扑图（主机/容器、中间件、存储、外部调用链与自动布局）",
            "管理全局生产资源池，支持 CMDB Excel 台账批量导入、资源共享与导出 PDF 架构图",
            "支持多人实时协同编辑、架构版本历史 Diff 对比，以及联动每周 发版计划确认架构变更",
        ],
    },
    {
        "id": "im_stats",
        "domain": "im_stats",
        "name": "数据日报（企业 IM统计）",
        "subtitle": "【独立可视化工作台】可视化配置 ES 业务关键字统计任务，支持在线试算预览与定时推送 企业 IM",
        "tier": "everyday",
        "mode": "workspace",
        "route": "/im-stats",
        "route_label": "打开数据日报",
        "safety_tag": "只读试算 · 定时推送",
        "required_permissions": ["im_stats:read"],
        "write_permissions": ["im_stats:manage"],
        "highlights": [
            "可视化查看与管理业务统计任务、指标口径、推送周期及历史推送记录",
            "支持在线试算预览统计报表效果，无需手工写 ES 聚合查询语句",
            "支持导入预置业务模板、手工触发推送及按工作日定时经 Gateway 推送至 企业 IM",
        ],
    },
    {
        "id": "knowledge",
        "domain": None,
        "name": "运维知识库",
        "subtitle": "集中沉淀排障手册、常见踩坑与 FAQ，对话排障时 AI 自动检索引用",
        "tier": "everyday",
        "mode": "hybrid",
        "route": "/knowledge",
        "route_label": "打开知识库",
        "safety_tag": "全员可读",
        "required_permissions": [],
        "write_permissions": ["arch:manage", "es_ops:manage", "elastalert:approve"],
        "highlights": [
            "按全局或业务系统分类检索排障 Runbook、架构说明与踩坑记录",
            "支持导入 Markdown 文档，或在排查对话结束后一键沉淀为知识草稿",
            "自动提醒长期未核验的过期词条，保持知识新鲜准确",
        ],
    },
    {
        "id": "es_ops_dag",
        "domain": "es_ops",
        "name": "DAG 排查剧本画布",
        "subtitle": "可视化编排多步 ES/MySQL 排查流程、条件分支与状态码字典",
        "tier": "advanced",
        "mode": "workspace",
        "route": "/es-ops",
        "route_label": "打开 DAG 画布",
        "safety_tag": "只读编排",
        "required_permissions": ["es_ops:use"],
        "write_permissions": ["es_ops:manage"],
        "highlights": [
            "用拖拽画布把资深运维的排障套路固化为可复用剧本",
            "支持入参抽取、循环查询、条件分支与内联码表映射",
            "也可以直接在对话工作台里让 AI 辅助起草剧本草稿",
        ],
    },
    {
        "id": "elastalert",
        "domain": "elastalert",
        "name": "告警规则治理（ElastAlert）",
        "subtitle": "【工作台 + 对话双入口】可视化浏览/检索告警规则、24h ES 回放模拟、告警趋势与周报、句子构建及保注释调优",
        "tier": "advanced",
        "mode": "hybrid",
        "route": "/elastalert",
        "route_label": "打开告警规则台",
        "safety_tag": "保注释 Diff · 审批落盘",
        "required_permissions": ["elastalert:read"],
        "write_permissions": ["elastalert:propose", "elastalert:approve"],
        "highlights": [
            "独立工作台（左侧「告警规则」）：按团队/系统筛选规则、看小时/7日触发趋势图、执行 24h ES 回放模拟、可视化句子构建与预览/发送告警周报",
            "对话工作台 / 规则页 AI 抽屉：粘贴吵闹的告警原文反查规则、给出降噪调优方案、批量交接通知人或边查 ES 边起草新规则",
            "所有改动生成保注释双 Diff 预览，提交至统一审批中心经审批通过后由 Gateway 安全落盘并支持一键回滚",
        ],
    },
    {
        "id": "nginx",
        "domain": "nginx",
        "name": "UPNGX 配置与拓扑管理",
        "subtitle": "【工作台 + 对话双入口】查看 Nginx 实时流量拓扑与配置，支持对话录入实例及无损修改路由/Upstream 权重",
        "tier": "advanced",
        "mode": "hybrid",
        "route": "/nginx",
        "route_label": "打开 UPNGX 管理",
        "safety_tag": "Owner 隔离 · 审批回滚",
        "required_permissions": ["nginx:operate", "nginx:instance"],
        "write_permissions": ["nginx:instance", "nginx:operate"],
        "highlights": [
            "独立工作台（左侧「UPNGX 管理」）：查看个人及获分享的实例列表、实时 Server/Location/Upstream 流量拓扑与实例分享管理",
            "对话工作台 / 实例页 AI 抽屉：对话探测录入新实例，或用自然语言发起 Upstream 调权/摘流、新增站点与路由变更",
            "变更经无损 CST 改写与 nginx -t 预检后提交审批，由实例负责人或管理员在统一审批中心审批生效并支持备份回滚",
        ],
    },
    {
        "id": "approvals",
        "domain": None,
        "name": "统一审批中心",
        "subtitle": "集中审阅、批准、驳回与一键回滚已提交的告警规则、UPNGX 与受控主机变更提案（变更须在对话或对应工作台发起，不在此新建）",
        "tier": "advanced",
        "mode": "workspace",
        "route": "/approvals",
        "route_label": "打开审批中心",
        "safety_tag": "CAS 防并发 · 可回滚",
        "required_permissions": [],
        "write_permissions": ["elastalert:approve", "nginx:instance"],
        "highlights": [
            "仅负责审阅/批准/驳回/回滚已提交提案（无新建表单；受控变更请从对话工作台或对应模块发起）",
            "内置 CAS 版本校验与完整 Diff 摘要，防止多人并发覆盖线上配置",
            "已生效的告警规则与 UPNGX 变更支持按备份一键回滚并记录审计日志",
        ],
    },
]


def _access_summary(principal: Principal, spec: dict[str, Any], accessible: bool) -> str:
    if not accessible:
        return "未开通（需联系管理员）"
    mid = spec["id"]
    if mid == "es_ops":
        return "只读排查 + 剧本维护" if principal.has_perm("es_ops:manage") else "只读排查"
    if mid == "host_ops":
        return "只读巡检 + 可发起变更" if principal.has_perm("host_ops:mutate") else "仅只读巡检（无变更权）"
    if mid == "architecture":
        if principal.has_perm("arch:manage"):
            return "全局架构管理"
        return "查看 + 维护所负责系统" if principal.has_perm("arch:edit") else "只读查看"
    if mid == "im_stats":
        return "查看 + 维护与推送" if principal.has_perm("im_stats:manage") else "只读查看与试算"
    if mid == "knowledge":
        if principal.has_any_perm("arch:manage", "es_ops:manage", "elastalert:approve"):
            return "查阅 + 全局/系统维护"
        return "查阅 + 所负责系统维护"
    if mid == "es_ops_dag":
        return "查看 + 编排发布剧本" if principal.has_perm("es_ops:manage") else "只读查看剧本"
    if mid == "elastalert":
        parts: list[str] = ["查看"]
        if principal.has_perm("elastalert:propose"):
            parts.append("起草提案")
        if principal.has_perm("elastalert:approve"):
            parts.append("审批回滚")
        return " / ".join(parts)
    if mid == "nginx":
        if principal.is_admin:
            return "全实例查看 / 变更 / 审批"
        return "录入管理自有实例 + 审批" if principal.has_perm("nginx:instance") else "查看与发起获分享变更"
    if mid == "approvals":
        if principal.is_admin or principal.has_any_perm("elastalert:approve", "nginx:instance"):
            return "审阅 / 审批 / 回滚"
        return "查看本人相关审批"
    return "可用"


def _access_level(principal: Principal, spec: dict[str, Any]) -> tuple[bool, str, list[str], str]:
    domain = spec["domain"]
    accessible = True if domain is None else principal.can_access_domain(domain)
    summary = _access_summary(principal, spec, accessible)
    if not accessible:
        return False, "none", [], summary
    if principal.is_admin:
        return True, "admin", ["*"], summary
    req = list(spec.get("required_permissions") or [])
    write_perms = list(spec.get("write_permissions") or [])
    granted = [p for p in dict.fromkeys(req + write_perms) if principal.has_perm(p)]
    if any(principal.has_perm(p) for p in write_perms):
        return True, "write", granted, summary
    return True, "readonly", granted, summary


async def _count_existing_user_turns(db: AsyncSession, username: str) -> int:
    cnt = (
        await db.execute(
            select(func.count(ChatMessage.id))
            .join(ChatSession, ChatMessage.session_id == ChatSession.id)
            .where(ChatSession.owner_username == username, ChatMessage.role == "user")
        )
    ).scalar_one()
    return int(cnt or 0)


async def _load_user_row(db: AsyncSession, username: str) -> User | None:
    return (await db.execute(select(User).where(User.username == username))).scalar_one_or_none()


def _normalize_guide_steps(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    seen = {str(s).strip() for s in raw if str(s).strip() in REQUIRED_GUIDE_STEPS}
    return [s for s in REQUIRED_GUIDE_STEPS if s in seen]


def _merge_onboarding_dict(
    prev: dict[str, Any] | None,
    *,
    total_turns: int,
    add_step: str | None = None,
    dismiss_guide: bool = False,
) -> dict[str, Any]:
    base = prev if isinstance(prev, dict) else {}
    recorded = int(base.get("total_turns") or 0)
    effective_turns = max(recorded, total_turns)
    steps = _normalize_guide_steps(base.get("completed_guide_steps"))
    if add_step in REQUIRED_GUIDE_STEPS and add_step not in steps:
        steps = [s for s in REQUIRED_GUIDE_STEPS if s in set(steps) | {add_step}]
    explore_graduated = bool(base.get("explore_graduated")) or effective_turns > EXPLORE_GRADUATION_TURNS
    quick_dismissed = bool(base.get("quick_guide_dismissed")) or dismiss_guide or explore_graduated
    return {
        "total_turns": effective_turns,
        "completed_guide_steps": steps,
        "quick_guide_dismissed": quick_dismissed,
        "explore_graduated": explore_graduated,
    }


async def record_user_chat_turn(db: AsyncSession, username: str) -> None:
    """Atomically bump a user's monotonic turn counter before inserting the new user message."""
    user = await _load_user_row(db, username)
    if user is None:
        return
    existing_turns = await _count_existing_user_turns(db, username)
    base = user.onboarding_state if isinstance(user.onboarding_state, dict) else {}
    recorded = int(base.get("total_turns") or 0)
    next_turns = max(recorded, existing_turns) + 1
    user.onboarding_state = _merge_onboarding_dict(base, total_turns=next_turns)


async def snapshot_user_onboarding_floor(db: AsyncSession, username: str) -> None:
    """Persist current turn floor before deleting a session so deleting history never resets onboarding."""
    user = await _load_user_row(db, username)
    if user is None:
        return
    existing_turns = await _count_existing_user_turns(db, username)
    base = user.onboarding_state if isinstance(user.onboarding_state, dict) else {}
    merged = _merge_onboarding_dict(base, total_turns=existing_turns)
    if merged != base:
        user.onboarding_state = merged


async def mark_user_guide_step_by_username(db: AsyncSession, username: str, step: str) -> None:
    """Record a completed onboarding guide step without committing (for embedding in caller transactions)."""
    if step not in REQUIRED_GUIDE_STEPS:
        return
    user = await _load_user_row(db, username)
    if user is None:
        return
    existing_turns = await _count_existing_user_turns(db, username)
    base = user.onboarding_state if isinstance(user.onboarding_state, dict) else {}
    merged = _merge_onboarding_dict(base, total_turns=existing_turns, add_step=step)
    if merged != base:
        user.onboarding_state = merged


async def complete_user_guide_step(db: AsyncSession, principal: Principal, step: str) -> dict[str, Any]:
    """Record completion of one quick-onboarding step for this user."""
    if step not in REQUIRED_GUIDE_STEPS:
        raise HTTPException(status_code=422, detail=f"无效的上手步骤：{step}")
    await mark_user_guide_step_by_username(db, principal.username, step)
    await db.commit()
    return await _load_onboarding_state(db, principal)


async def dismiss_user_quick_guide(db: AsyncSession, principal: Principal) -> dict[str, Any]:
    """Permanently mark the quick onboarding strip dismissed once all 3 steps have been clicked."""
    user = await _load_user_row(db, principal.username)
    if user is not None:
        existing_turns = await _count_existing_user_turns(db, principal.username)
        base = user.onboarding_state if isinstance(user.onboarding_state, dict) else {}
        current = _merge_onboarding_dict(base, total_turns=existing_turns)
        missing = [s for s in REQUIRED_GUIDE_STEPS if s not in current["completed_guide_steps"]]
        if missing and not current["explore_graduated"]:
            raise HTTPException(status_code=400, detail="请先点击体验全部 3 步快速上手后再关闭提示")
        user.onboarding_state = _merge_onboarding_dict(base, total_turns=existing_turns, dismiss_guide=True)
        await db.commit()
    return await _load_onboarding_state(db, principal)


async def _load_onboarding_state(db: AsyncSession, principal: Principal) -> dict[str, Any]:
    rows = (
        await db.execute(
            select(ChatSession.active_domain).where(ChatSession.owner_username == principal.username)
        )
    ).all()
    session_count = len(rows)
    used_domains = sorted({str(r[0]) for r in rows if r[0] and str(r[0]) != "coordinator"})
    existing_turns = await _count_existing_user_turns(db, principal.username)
    user = await _load_user_row(db, principal.username)
    merged = _merge_onboarding_dict(
        user.onboarding_state if user is not None else None,
        total_turns=existing_turns,
    )
    completed_steps = merged["completed_guide_steps"]
    all_done = len(completed_steps) == len(REQUIRED_GUIDE_STEPS)
    show_quick_guide = not merged["quick_guide_dismissed"]
    show_explore_cards = not merged["explore_graduated"]
    return {
        "is_first_time": show_quick_guide,
        "show_quick_guide": show_quick_guide,
        "show_explore_cards": show_explore_cards,
        "total_turns": merged["total_turns"],
        "explore_graduation_turns": EXPLORE_GRADUATION_TURNS,
        "completed_guide_steps": completed_steps,
        "all_guide_steps_completed": all_done,
        "quick_guide_dismissed": merged["quick_guide_dismissed"],
        "explore_graduated": merged["explore_graduated"],
        "session_count": session_count,
        "used_domains": used_domains,
    }


async def _load_domain_live_data(
    db: AsyncSession,
    principal: Principal,
    accessible_ids: set[str],
    agents_config: dict[str, Any] | None = None,
) -> dict[str, dict[str, Any]]:
    domain_cfgs = (agents_config or {}).get("domains") or {}
    live: dict[str, dict[str, Any]] = {}

    if "es_ops" in accessible_ids:
        pbs = (
            await db.execute(
                select(EsOpsPlaybook)
                .where(EsOpsPlaybook.enabled.is_(True))
                .order_by(EsOpsPlaybook.updated_at.desc())
            )
        ).scalars().all()
        samples = []
        for pb in pbs:
            prof = pb.routing_profile if isinstance(pb.routing_profile, dict) else {}
            param_labels = [
                str(p.get("label") or p.get("key"))
                for p in (prof.get("param_specs") or [])
                if isinstance(p, dict) and (p.get("label") or p.get("key"))
            ]
            meta = " · ".join(x for x in [pb.business_system or "", "、".join(param_labels)] if x)
            samples.append({"label": pb.name, "meta": meta or "已发布剧本", "route": None})
        es_enabled = domain_cfgs.get("es_ops", {}).get("enabled", True)
        prompts = [
            {
                "label": "看看当前有哪些排查剧本",
                "prompt": "完整列出我当前可用的所有 ES 客诉排查剧本（不要省略），以及各自需要提供哪些输入信息。",
                "auto_send": True,
                "readonly": True,
            },
            {
                "label": "客诉日志排查模板",
                "prompt": "客诉原文：<粘贴客诉原文，含手机号/订单号/发票号与大概时间>，请检索 ELK 日志定位根因。",
                "auto_send": False,
                "readonly": True,
            },
        ] if es_enabled else []
        live["es_ops"] = {
            "stats": {
                "primary_label": "已发布排查剧本",
                "primary_count": len(pbs),
                "details": ["对话自动匹配剧本"] if es_enabled else ["对话智能体当前已停用"],
            },
            "samples": samples,
            "prompts": prompts,
        }
        live["es_ops_dag"] = {
            "stats": {
                "primary_label": "已发布剧本",
                "primary_count": len(pbs),
                "details": ["可视化拖拽编排与节点调试"],
            },
            "samples": [{"label": s["label"], "meta": s["meta"], "route": "/es-ops"} for s in samples],
            "prompts": [
                {
                    "label": "用对话辅助起草新剧本",
                    "prompt": "我想为 <业务系统名称> 新建一条 ES 客诉排查剧本，主要按 <订单号/手机号> 查 <索引或日志特征>，请帮我一起梳理流程。",
                    "auto_send": False,
                    "readonly": True,
                }
            ] if (es_enabled and principal.has_perm("es_ops:manage")) else [],
        }

    if "host_ops" in accessible_ids:
        acts = (
            await db.execute(select(HostOpsAction).where(HostOpsAction.enabled.is_(True)))
        ).scalars().all()
        seen_ro: dict[str, dict[str, Any]] = {}
        seen_mut: dict[str, dict[str, Any]] = {}
        for act in acts:
            params = [
                f"{p.get('label') or p.get('key')}({p.get('key')})"
                for p in (act.params_schema or [])
                if isinstance(p, dict) and p.get("key")
            ]
            entry = {
                "action_id": act.action_id,
                "name": act.name,
                "description": (act.description or "").strip(),
                "params": params,
            }
            if act.mode == "readonly":
                seen_ro.setdefault(act.action_id, entry)
            else:
                seen_mut.setdefault(act.action_id, entry)
        scope_count = (
            await db.execute(select(func.count(HostOpsScope.id)).where(HostOpsScope.enabled.is_(True)))
        ).scalar_one()
        host_enabled = domain_cfgs.get("host_ops", {}).get("enabled", True)
        can_mutate = principal.has_perm("host_ops:mutate")
        mut_meta = "受控变更 · 需管理员审批" if can_mutate else "受控变更 · 需开通 host_ops:mutate"
        host_samples = [
            {
                "label": item["name"],
                "meta": "只读免审",
                "route": None,
                "kind": "readonly",
                "action_access": "readonly",
                "action_id": aid,
                "description": item["description"],
                "params": item["params"],
            }
            for aid, item in seen_ro.items()
        ] + [
            {
                "label": item["name"],
                "meta": mut_meta,
                "route": None,
                "kind": "mutation",
                "action_access": "approval_ready" if can_mutate else "no_permission",
                "action_id": aid,
                "description": item["description"],
                "params": item["params"],
            }
            for aid, item in seen_mut.items()
        ]
        host_prompts: list[dict[str, Any]] = []
        if host_enabled:
            host_prompts.extend([
                {
                    "label": "查看全部主机巡检与受控变更能力",
                    "prompt": "完整列出当前主机运维全部的只读巡检和受控变更动作（不要省略），并说明如何发起受控变更操作。",
                    "auto_send": True,
                    "readonly": True,
                },
                {
                    "label": "虚机磁盘爆满定位模板",
                    "prompt": "请帮我排查虚机 <目标IP> 的主机状态与磁盘占用，定位最满分区的大目录、大文件或已删除未释放句柄。",
                    "auto_send": False,
                    "readonly": True,
                },
                {
                    "label": "网络连通性排查模板",
                    "prompt": "请对比虚机 <源IP1, 源IP2> 到 <目标IP:端口> 的网络连通性（ping / TCP 端口 / traceroute），定位拦截位置。",
                    "auto_send": False,
                    "readonly": True,
                },
            ])
            if can_mutate:
                host_prompts.extend([
                    {
                        "label": "发起批量建用户（需审批）",
                        "prompt": "请帮我在虚机 <目标IP> 上批量创建应用用户 <应用用户名>，生成变更预览并提交管理员审批。",
                        "auto_send": False,
                        "readonly": False,
                    },
                    {
                        "label": "发起配置 /etc/hosts（需审批）",
                        "prompt": "请先检查虚机 <目标IP> 的 /etc/hosts 现有映射，再帮我配置映射 <映射IP> <主机名>，生成 Diff 预览并提交管理员审批。",
                        "auto_send": False,
                        "readonly": False,
                    },
                    {
                        "label": "发起 NFS 挂载（需审批）",
                        "prompt": "请帮我在虚机 <目标IP> 上新增 NFS 挂载，本地挂载路径 <本地路径>，NFS 源地址 <NFS源IP:/共享路径>，生成预览并提交管理员审批。",
                        "auto_send": False,
                        "readonly": False,
                    },
                    {
                        "label": "发起 NTP 时间同步（需审批）",
                        "prompt": "请帮我对虚机 <目标IP> 发起 NTP 时间同步校准，生成受控变更预览并提交管理员审批。",
                        "auto_send": False,
                        "readonly": False,
                    },
                ])
        host_details = [
            f"只读巡检 {len(seen_ro)} 项",
            f"受控变更(需审批) {len(seen_mut)} 项",
            f"授权网段组 {scope_count} 个",
        ]
        if not can_mutate:
            host_details.append("发起受控变更需联系管理员开通 host_ops:mutate")
        live["host_ops"] = {
            "stats": {
                "primary_label": "已同步运维动作",
                "primary_count": len(seen_ro) + len(seen_mut),
                "details": host_details,
            },
            "samples": host_samples,
            "prompts": host_prompts,
        }

    vis_sys_map = await visible_systems(db, principal)
    vis_sys_list = list(vis_sys_map.values())

    if "architecture" in accessible_ids:
        live["architecture"] = {
            "stats": {
                "primary_label": "可见业务系统",
                "primary_count": len(vis_sys_list),
                "details": ["支持拓扑协同与 发版同步"],
            },
            "samples": [
                {"label": s.name, "meta": s.code, "route": f"/architecture/{s.id}"}
                for s in vis_sys_list
            ],
            "prompts": [],
        }

    if "im_stats" in accessible_ids:
        jobs = (
            await db.execute(select(ImStatJob).order_by(ImStatJob.updated_at.desc()))
        ).scalars().all()
        enabled_jobs = [j for j in jobs if j.enabled]
        live["im_stats"] = {
            "stats": {
                "primary_label": "已启用日报任务",
                "primary_count": len(enabled_jobs),
                "details": [f"共配置 {len(jobs)} 个统计任务"],
            },
            "samples": [
                {"label": j.name, "meta": j.system_name or ("已启用" if j.enabled else "草稿"), "route": "/im-stats"}
                for j in jobs
            ],
            "prompts": [],
        }

    if "knowledge" in accessible_ids:
        vis_ids = list(vis_sys_map.keys())
        cond = (
            or_(OpsKnowledgeEntry.scope == "global", OpsKnowledgeEntry.system_id.in_(vis_ids))
            if vis_ids
            else OpsKnowledgeEntry.scope == "global"
        )
        kn_total = (await db.execute(select(func.count(OpsKnowledgeEntry.id)).where(cond))).scalar_one()
        kn_recent = (
            await db.execute(
                select(OpsKnowledgeEntry)
                .where(cond)
                .options(load_only(OpsKnowledgeEntry.id, OpsKnowledgeEntry.title, OpsKnowledgeEntry.category))
                .order_by(OpsKnowledgeEntry.updated_at.desc())
                .limit(30)
            )
        ).scalars().all()
        live["knowledge"] = {
            "stats": {
                "primary_label": "可查阅知识词条",
                "primary_count": kn_total,
                "details": ["对话排障可自动检索引用"],
            },
            "samples": [
                {"label": k.title, "meta": k.category, "route": "/knowledge"}
                for k in kn_recent
            ],
            "prompts": [
                {
                    "label": "从知识库检索排障经验",
                    "prompt": "帮我从运维知识库里检索一下近期沉淀的常见故障排查经验和操作手册。",
                    "auto_send": True,
                    "readonly": True,
                }
            ],
        }

    if "elastalert" in accessible_ids:
        rule_total = (await db.execute(select(func.count(ElastAlertRule.id)))).scalar_one()
        rule_enabled = (
            await db.execute(select(func.count(ElastAlertRule.id)).where(ElastAlertRule.is_enabled.is_(True)))
        ).scalar_one()
        target_total = (await db.execute(select(func.count(ElastAlertTarget.id)))).scalar_one()
        ea_enabled = domain_cfgs.get("elastalert", {}).get("enabled", True)
        live["elastalert"] = {
            "stats": {
                "primary_label": "已同步告警规则",
                "primary_count": rule_total,
                "details": [f"启用中 {rule_enabled} 条", f"监控目标 {target_total} 个"],
            },
            "samples": [],
            "prompts": [
                {
                    "label": "贴告警原文反查调优模板",
                    "prompt": "收到一条告警通知「<粘贴告警标题或原文>」，最近太吵了，请反查对应规则、看近 7 天触发情况，并给出降噪调整建议与保注释 Diff。",
                    "auto_send": False,
                    "readonly": True,
                },
                {
                    "label": "批量交接告警通知人模板",
                    "prompt": "请帮我列出 <原通知人> 名下所有告警规则，并生成把通知人替换为 <新通知人> 的批量保注释修改预览。",
                    "auto_send": False,
                    "readonly": True,
                },
            ] if ea_enabled else [],
        }

    if "nginx" in accessible_ids:
        vis_ngx = await list_visible_instances(db, username=principal.username, is_admin=principal.is_admin)
        ngx_enabled = domain_cfgs.get("nginx", {}).get("enabled", True)
        live["nginx"] = {
            "stats": {
                "primary_label": "可见 UPNGX 实例",
                "primary_count": len(vis_ngx),
                "details": ["按负责人/显式分享隔离"],
            },
            "samples": [
                {"label": str(it["name"]), "meta": "我的实例" if it.get("is_owner") else "获分享", "route": f"/nginx/{it['id']}"}
                for it in vis_ngx
            ],
            "prompts": [
                {
                    "label": "对话探测录入新实例模板",
                    "prompt": "请帮我探测并录入 Nginx 实例 <节点IP>，主配置路径 /etc/nginx/nginx.conf，备注为 <环境与用途>。",
                    "auto_send": False,
                    "readonly": True,
                }
            ] if (ngx_enabled and principal.has_perm("nginx:instance")) else [],
        }

    if "approvals" in accessible_ids:
        pending_rows = (
            await db.execute(
                select(Approval)
                .where(Approval.status == "pending")
                .options(load_only(Approval.id, Approval.domain, Approval.requester, Approval.payload))
            )
        ).scalars().all()
        pending_count = sum(1 for r in pending_rows if can_view_approval(principal, r))
        live["approvals"] = {
            "stats": {
                "primary_label": "当前待处理审批",
                "primary_count": pending_count,
                "details": ["含提案审阅与一键回滚记录"],
            },
            "samples": [],
            "prompts": [],
        }

    return live


def _build_quick_try_prompts(modules: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id = {m["id"]: m for m in modules}
    items: list[dict[str, Any]] = [
        {
            "id": "try_my_capabilities",
            "title": "看看我能用哪些功能与剧本",
            "desc": "完整盘点当前账号可用模块、全部剧本与主机巡检/受控变更能力",
            "prompt": "完整列出我当前账号可以使用的所有运维模块、全部已发布排查剧本和全部主机运维能力（含只读巡检与受控变更，不要省略），并说明如何发起受控变更操作。",
            "badge": "零门槛 · 安全只读",
            "auto_send": True,
            "module_id": "overview",
        }
    ]
    es = by_id.get("es_ops")
    if es and es["accessible"]:
        pb_cnt = int((es.get("stats") or {}).get("primary_count") or 0)
        sample_names = [s["label"] for s in (es.get("samples") or [])[:2]]
        desc = f"已发布 {pb_cnt} 个剧本" + (f"（如 {'、'.join(sample_names)}）" if sample_names else "，列出各自所需单号与参数")
        items.append({
            "id": "try_es_playbooks",
            "title": "查看已发布的客诉排查剧本",
            "desc": desc,
            "prompt": "完整列出我当前可用的所有 ES 客诉排查剧本（不要省略），以及各自需要提供哪些输入信息。",
            "badge": "安全只读 · 一键试问",
            "auto_send": True,
            "module_id": "es_ops",
        })
    ho = by_id.get("host_ops")
    if ho and ho["accessible"]:
        all_samples = ho.get("samples") or []
        ro_cnt = sum(1 for s in all_samples if s.get("kind") != "mutation")
        mut_cnt = sum(1 for s in all_samples if s.get("kind") == "mutation")
        items.append({
            "id": "try_host_ops_catalog",
            "title": "看看主机运维全部巡检与受控变更",
            "desc": f"已同步 {ro_cnt} 项只读巡检与 {mut_cnt} 项受控变更（需审批），点此看全量清单与发起方式",
            "prompt": "完整列出当前主机运维全部的只读巡检和受控变更能力（不要省略），并说明如何发起受控变更操作？",
            "badge": "安全只读 · 一键试问",
            "auto_send": True,
            "module_id": "host_ops",
        })
    kn = by_id.get("knowledge")
    if kn and kn["accessible"]:
        kn_cnt = int((kn.get("stats") or {}).get("primary_count") or 0)
        items.append({
            "id": "try_knowledge_search",
            "title": "检索知识库里的排障经验",
            "desc": f"当前可查阅 {kn_cnt} 篇运维知识词条，对话中可随时搜索或沉淀草稿",
            "prompt": "帮我从运维知识库里检索一下近期沉淀的常见故障排查经验和操作手册。",
            "badge": "安全只读 · 一键试问",
            "auto_send": True,
            "module_id": "knowledge",
        })
    return items[:4]


async def build_capabilities_overview(
    db: AsyncSession,
    principal: Principal,
    agents_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    access_map: dict[str, tuple[bool, str, list[str], str]] = {}
    accessible_ids: set[str] = set()
    for spec in _MODULE_SPECS:
        ok, level, granted, summary = _access_level(principal, spec)
        access_map[spec["id"]] = (ok, level, granted, summary)
        if ok:
            accessible_ids.add(spec["id"])

    onboarding = await _load_onboarding_state(db, principal)
    live = await _load_domain_live_data(db, principal, accessible_ids, agents_config=agents_config)

    modules: list[dict[str, Any]] = []
    for spec in _MODULE_SPECS:
        mid = spec["id"]
        ok, level, granted, summary = access_map[mid]
        live_part = live.get(mid, {}) if ok else {}
        modules.append({
            "id": mid,
            "domain": spec["domain"],
            "name": spec["name"],
            "subtitle": spec["subtitle"],
            "tier": spec["tier"],
            "mode": spec["mode"],
            "route": spec["route"],
            "route_label": spec["route_label"],
            "safety_tag": spec["safety_tag"],
            "accessible": ok,
            "access_level": level,
            "access_summary": summary,
            "granted_permissions": granted if ok else [],
            "required_permissions": list(spec["required_permissions"]),
            "contact_hint": CONTACT_ADMIN_HINT,
            "highlights": list(spec["highlights"]),
            "stats": live_part.get("stats") if ok else None,
            "samples": live_part.get("samples", []) if ok else [],
            "prompts": live_part.get("prompts", []) if ok else [],
        })

    return {
        "onboarding": onboarding,
        "guardrails": PLATFORM_GUARDRAILS,
        "quick_try_prompts": _build_quick_try_prompts(modules),
        "modules": modules,
    }


async def build_converse_capability_context(
    db: Any,
    principal: Principal,
    agents_config: dict[str, Any] | None = None,
) -> str:
    """Build a compact, permission-scoped live capability digest for Coordinator converse mode."""
    if db is None or not hasattr(db, "execute"):
        accessible = [
            f"- {s['name']}（入口：{s['route']}）：{s['subtitle']}"
            for s in _MODULE_SPECS
            if s["domain"] is None or principal.can_access_domain(s["domain"])
        ]
        locked = [
            f"- {s['name']}（需权限：{', '.join(s['required_permissions']) or '管理员分配'}）"
            for s in _MODULE_SPECS
            if s["domain"] is not None and not principal.can_access_domain(s["domain"])
        ]
        parts = ["【当前账号已开通能力】\n" + ("\n".join(accessible) or "- 基础工作台")]
        if locked:
            parts.append("【当前账号暂未开通能力（切勿透露业务数据，仅提示联系平台管理员开通）】\n" + "\n".join(locked))
        return "\n\n".join(parts)

    try:
        overview = await build_capabilities_overview(db, principal, agents_config=agents_config)
    except Exception:  # noqa: BLE001
        return ""

    mode_labels = {
        "chat": "对话式能力（在「对话工作台」直接使用）",
        "workspace": "独立可视化工作台（非对话式，从左侧菜单进入独立页面使用）",
        "hybrid": "对话 + 独立工作台双入口（既可在左侧工作台可视化操作，也可在对话/抽屉中由 AI 辅助）",
    }
    grouped_unlocked: dict[str, list[str]] = {"chat": [], "hybrid": [], "workspace": []}
    locked_lines: list[str] = []
    for mod in overview["modules"]:
        if mod["accessible"]:
            st = mod.get("stats") or {}
            stat_txt = f"{st.get('primary_label')}：{st.get('primary_count')}" if st else ""
            perm_txt = f"当前权限：{', '.join(mod.get('granted_permissions') or []) or mod.get('access_level')}"
            header = f"- 【{mod['name']}】[入口 {mod['route']} | {mod['safety_tag']} | {perm_txt}]：{mod['subtitle']}"
            if stat_txt:
                header += f"（{stat_txt}）"
            mod_lines = [header]
            highlights = mod.get("highlights") or []
            if highlights:
                mod_lines.append("  * 核心功能清单：" + "；".join(highlights))
            samples = mod.get("samples") or []
            if mod["id"] == "host_ops":
                ro_items = [s for s in samples if s.get("kind") != "mutation"]
                mut_items = [s for s in samples if s.get("kind") == "mutation"]
                if ro_items:
                    ro_str = "；".join(
                        f"{s['label']}({s.get('action_id') or ''})"
                        + (f"[参数: {', '.join(s.get('params') or [])}]" if s.get("params") else "")
                        for s in ro_items
                    )
                    mod_lines.append(f"  * 全部只读巡检/网络诊断动作（共 {len(ro_items)} 项，免审批）：{ro_str}")
                if mut_items:
                    can_mut = principal.has_perm("host_ops:mutate")
                    mut_perm_note = "已具备 host_ops:mutate 权限可直接发起" if can_mut else "当前账号暂缺 host_ops:mutate 权限，需联系平台管理员开通后方可发起"
                    mut_str = "；".join(
                        f"{s['label']}({s.get('action_id') or ''})"
                        + (f"[参数: {', '.join(s.get('params') or [])}]" if s.get("params") else "")
                        for s in mut_items
                    )
                    mod_lines.append(f"  * 全部受控变更/需审批动作（共 {len(mut_items)} 项，{mut_perm_note}）：{mut_str}")
            elif samples:
                sample_str = "；".join(
                    f"{s['label']}" + (f"({s['meta']})" if s.get("meta") else "")
                    for s in samples
                )
                mod_lines.append(f"  * 全部已就绪条目（共 {len(samples)} 项）：{sample_str}")
            bucket = mod.get("mode") if mod.get("mode") in grouped_unlocked else "workspace"
            grouped_unlocked[bucket].append("\n".join(mod_lines))
        else:
            perms = ", ".join(mod.get("required_permissions") or []) or "管理员分配"
            mode_note = mode_labels.get(mod.get("mode", "workspace"), "")
            highlights = mod.get("highlights") or []
            hl_txt = f"；主要功能：{'；'.join(highlights)}" if highlights else ""
            locked_lines.append(f"- 【{mod['name']}】[{mode_note}] {mod['subtitle']}{hl_txt}（需开通权限：{perms}，{CONTACT_ADMIN_HINT}）")

    lines = [
        "【平台定位说明】本平台不止是聊天机器人，而是由「对话工作台」+「左侧多个独立可视化专精工作台（系统架构拓扑图、数据日报、DAG 画布、告警规则工作台、UPNGX 流量拓扑、运维知识库、统一审批中心）」共同组成。很多核心能力需直接点击左侧对应工作台页面可视化操作，并非全是对话式能力。",
        "",
        "【当前用户已开通的真实平台能力与全量已就绪资产（回答能力介绍时必须按以下三类完整列出，严禁省略或合并为“等”）】",
    ]
    for bucket_key in ("chat", "hybrid", "workspace"):
        if grouped_unlocked[bucket_key]:
            lines.append(f"\n### {mode_labels[bucket_key]}")
            lines.append("\n".join(grouped_unlocked[bucket_key]))
    if locked_lines:
        lines.extend([
            "",
            "【平台支持但当前用户暂未开通的模块（需完整说明功能定位与联系平台管理员开通，严禁编造或透露业务数量）】",
            "\n".join(locked_lines),
        ])
    lines.extend([
        "",
        "【真实受控变更发起方式（必须严格照此回答，严禁编造不存在的页面、按钮或表单）】",
        "1. 主机受控变更（HostOps，需 host_ops:mutate 权限）：唯一发起方式是直接在「对话工作台」（/）用自然语言说明目标虚机 IP、要执行的受控变更动作（如批量建应用用户、NTP 时间同步、配置 /etc/hosts、新增 NFS 挂载）和所需参数。AI 会先校验白名单网段与参数（配置 /etc/hosts 前会先只读检查冲突），随后在对话中生成「主机变更确认」预览卡片（含命令预览/Diff，5 分钟有效）并自动提交管理员审批单；必须由平台管理员前往「统一审批中心」（/approvals）审批通过后才会执行（非管理员本人无权自审，可在卡片上点击「取消」）。",
        "2. 告警规则变更（ElastAlert，需 elastalert:propose 权限）：在「对话工作台」（/）或「告警规则」工作台（/elastalert）的表单/AI 抽屉起草或修改，系统生成保注释双 Diff 预览并提交审批提案，由具备 elastalert:approve 权限的审批人（不可自审）在「统一审批中心」（/approvals）审批通过后经 Gateway 落盘，并支持一键回滚。",
        "3. UPNGX 配置变更（Nginx，需 nginx:instance 或获分享 + nginx:operate 权限）：在「对话工作台」（/）或「UPNGX 管理」实例详情页（/nginx/:id）的 AI 抽屉发起，经无损改写与 nginx -t 预检后提交审批，由实例 Owner 或管理员在「统一审批中心」（/approvals）审批生效并支持一键回滚。",
        "4. 特别红线：「统一审批中心」（/approvals）只有审阅、批准、驳回、删除和一键回滚已有提案的功能，**绝对没有“新建/发起变更”按钮，也不能在统一审批中心选择变更类型来发起受控操作**！严禁引导用户去统一审批中心发起操作。",
        "",
        "【平台安全护栏与能力广场】",
        "- ES 与业务 MySQL 严格只读；告警/UPNGX/受控主机变更必经 Diff 预览、审批与可回滚；主机操作受白名单网段围栏限制。",
        "- 也可引导用户前往左侧「能力广场」（/capabilities）查看全部模块与一键试问。",
    ])
    return "\n".join(lines)
