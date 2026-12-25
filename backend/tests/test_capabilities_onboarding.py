"""Tests for GET /api/v2/capabilities/overview and Coordinator converse self-intro."""
from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import httpx
import pytest

from app.agent_sdk.llm import LLMStreamChunk
from app.auth.permissions import DEFAULT_LDAP_PERMISSIONS
from app.config import Settings
from app.coordinator.orchestrator import AgentRegistry, Coordinator, DomainContext
from app.db.models import (
    ArchSystem,
    ChatMessage,
    ChatSession,
    ElastAlertRule,
    ElastAlertTarget,
    EsOpsPlaybook,
    HostOpsAction,
    HostOpsScope,
    ManagedHost,
    NginxInstance,
    OpsKnowledgeEntry,
    ImStatJob,
    User,
)
from app.infra.crypto import hash_password
from app.infra.redis_bus import RedisBus
from app.main import create_app
from tests.test_architecture_domain import _login


class _CaptureConverseLLM:
    def __init__(self) -> None:
        self.calls: list[list[dict[str, Any]]] = []

    async def stream_chat(
        self,
        *,
        profile: dict[str, Any],
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
    ) -> AsyncIterator[LLMStreamChunk]:
        self.calls.append(messages)
        if len(self.calls) == 1:
            yield LLMStreamChunk(
                kind="content",
                text=json.dumps({"mode": "converse", "reason": "platform_help", "dispatches": []}),
            )
            yield LLMStreamChunk(kind="done")
            return
        yield LLMStreamChunk(kind="content", text="你可以直接排查支付客诉或查看架构部署台。")
        yield LLMStreamChunk(kind="done")


@pytest.fixture
async def cap_env(tmp_path):
    settings = Settings(
        _env_file=None,
        APP_ENV="development",
        APP_DATA_DIR=tmp_path,
        APP_ADMIN_PASSWORD="Password123!",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'cap.db'}",
        REDIS_URL="",
    )
    app = create_app(settings=settings, start_schedulers=False)
    transport = httpx.ASGITransport(app=app)
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=transport, base_url="http://test") as anon,
        httpx.AsyncClient(transport=transport, base_url="http://test") as admin,
        httpx.AsyncClient(transport=transport, base_url="http://test") as newcomer,
    ):
        async with app.state.db.session_factory() as db:
            db.add_all([
                User(
                    username="newbie",
                    display_name="新同事",
                    permissions=list(DEFAULT_LDAP_PERMISSIONS),
                    password_hash=hash_password("Password123!"),
                ),
                ManagedHost(id="bastion-1", name="dev-bastion", host="10.0.0.1", ssh_user="opsadmin"),
                EsOpsPlaybook(
                    id="pb-pay",
                    name="支付客诉分诊",
                    business_system="支付网关",
                    enabled=True,
                    routing_profile={"param_specs": [{"key": "order_id", "label": "订单号"}]},
                ),
                ElastAlertTarget(id="tgt-1", name="prod-ea", gateway_url="http://127.0.0.1:9999"),
                ArchSystem(id="sys-1", code="pay", name="支付核心系统", owner_username="newbie"),
                ImStatJob(id="job-1", name="支付日报", system_name="支付核心", enabled=True),
            ])
            await db.flush()
            db.add_all([
                HostOpsAction(
                    id="bastion-1:disk_check",
                    action_id="disk_check",
                    bastion_host_id="bastion-1",
                    name="主机磁盘巡检",
                    mode="readonly",
                    enabled=True,
                ),
                HostOpsAction(
                    id="bastion-1:ntp_sync",
                    action_id="ntp_sync",
                    bastion_host_id="bastion-1",
                    name="NTP 同步",
                    mode="mutation",
                    enabled=True,
                ),
                HostOpsScope(id="scp-1", name="dev-net", bastion_host_id="bastion-1", cidrs=["10.1.0.0/24"], enabled=True),
                ElastAlertRule(
                    id="rule-secret-1",
                    target_id="tgt-1",
                    normalized_path="secret/rule.yaml",
                    rule_name="内部机密告警规则",
                    is_enabled=True,
                ),
                NginxInstance(
                    id="ngx-other",
                    name="他人私有网关",
                    bastion_host_id="bastion-1",
                    nodes=["10.1.0.9"],
                    owner_username="someone_else",
                ),
                NginxInstance(
                    id="ngx-mine",
                    name="我的测试网关",
                    bastion_host_id="bastion-1",
                    nodes=["10.1.0.8"],
                    owner_username="newbie",
                ),
                OpsKnowledgeEntry(
                    id="kn-1",
                    scope="global",
                    system_id=None,
                    category="troubleshooting",
                    title="支付超时排障手册",
                    content_md="先查 ELK 再查下游连接",
                    created_by="admin",
                    updated_by="admin",
                ),
            ])
            await db.commit()

        admin.headers.update(await _login(admin, "admin", "Password123!"))
        newcomer.headers.update(await _login(newcomer, "newbie", "Password123!"))
        yield anon, admin, newcomer, app


async def test_capabilities_overview_auth_isolation_and_onboarding(cap_env):
    anon, admin, newcomer, app = cap_env

    unauth = await anon.get("/api/v2/capabilities/overview")
    assert unauth.status_code == 401

    resp = await newcomer.get("/api/v2/capabilities/overview")
    assert resp.status_code == 200
    body = resp.json()
    assert body["onboarding"] == {
        "is_first_time": True,
        "show_quick_guide": True,
        "show_explore_cards": True,
        "total_turns": 0,
        "explore_graduation_turns": 10,
        "completed_guide_steps": [],
        "all_guide_steps_completed": False,
        "quick_guide_dismissed": False,
        "explore_graduated": False,
        "session_count": 0,
        "used_domains": [],
    }
    assert len(body["guardrails"]) == 3
    assert len(body["quick_try_prompts"]) >= 3

    mods = {m["id"]: m for m in body["modules"]}
    assert mods["es_ops"]["accessible"] is True
    assert mods["es_ops"]["stats"]["primary_count"] == 1
    assert mods["es_ops"]["samples"][0]["label"] == "支付客诉分诊"

    assert mods["host_ops"]["accessible"] is True
    assert mods["host_ops"]["access_summary"] == "仅只读巡检（无变更权）"
    assert mods["host_ops"]["stats"]["primary_count"] == 2
    assert {s["label"] for s in mods["host_ops"]["samples"]} == {"主机磁盘巡检", "NTP 同步"}
    assert any(
        s["label"] == "NTP 同步" and s.get("kind") == "mutation" and s.get("action_access") == "no_permission"
        for s in mods["host_ops"]["samples"]
    )
    assert not any(p.get("readonly") is False for p in mods["host_ops"]["prompts"])

    # Nginx strict owner/share isolation: newbie only sees own instance, never nodes IP
    assert mods["nginx"]["accessible"] is True
    assert mods["nginx"]["stats"]["primary_count"] == 1
    assert [s["label"] for s in mods["nginx"]["samples"]] == ["我的测试网关"]
    assert "10.1.0.8" not in json.dumps(mods["nginx"], ensure_ascii=False)

    # Unpermitted ElastAlert: locked with zero leaked counts or names
    ea = mods["elastalert"]
    assert ea["accessible"] is False
    assert ea["access_level"] == "none"
    assert ea["stats"] is None
    assert ea["samples"] == []
    assert ea["prompts"] == []
    assert ea["required_permissions"] == ["elastalert:read"]
    assert ea["contact_hint"] == "请联系平台管理员开通对应权限"
    assert "内部机密告警规则" not in json.dumps(body, ensure_ascii=False)

    # Admin sees elastalert unlocked with real counts and HostOps controlled-mutation prompts
    admin_resp = await admin.get("/api/v2/capabilities/overview")
    assert admin_resp.status_code == 200
    admin_mods = {m["id"]: m for m in admin_resp.json()["modules"]}
    assert admin_mods["elastalert"]["accessible"] is True
    assert admin_mods["elastalert"]["access_summary"] == "查看 / 起草提案 / 审批回滚"
    assert admin_mods["elastalert"]["stats"]["primary_count"] == 1
    assert admin_mods["host_ops"]["access_summary"] == "只读巡检 + 可发起变更"
    assert any(
        s["label"] == "NTP 同步" and s.get("action_access") == "approval_ready"
        for s in admin_mods["host_ops"]["samples"]
    )
    assert any(p["label"] == "发起批量建用户（需审批）" and p["readonly"] is False for p in admin_mods["host_ops"]["prompts"])

    # Cannot dismiss quick guide before all 3 steps are clicked
    blocked_dismiss = await newcomer.post("/api/v2/capabilities/onboarding/dismiss-guide")
    assert blocked_dismiss.status_code == 400

    # Complete steps 1 & 2 -> still blocked until step 3 is clicked
    s1 = await newcomer.post("/api/v2/capabilities/onboarding/complete-step", json={"step": "try_chat"})
    assert s1.status_code == 200
    assert s1.json()["completed_guide_steps"] == ["try_chat"]
    assert s1.json()["all_guide_steps_completed"] is False
    assert s1.json()["show_quick_guide"] is True

    s2 = await newcomer.post("/api/v2/capabilities/onboarding/complete-step", json={"step": "visit_capabilities"})
    assert s2.status_code == 200
    assert s2.json()["completed_guide_steps"] == ["try_chat", "visit_capabilities"]
    assert (await newcomer.post("/api/v2/capabilities/onboarding/dismiss-guide")).status_code == 400

    # Complete step 3 -> now dismissal succeeds and stays permanently hidden even with 0 sessions
    s3 = await newcomer.post("/api/v2/capabilities/onboarding/complete-step", json={"step": "open_workspace"})
    assert s3.status_code == 200
    assert s3.json()["all_guide_steps_completed"] is True
    assert s3.json()["show_quick_guide"] is True

    dismiss_resp = await newcomer.post("/api/v2/capabilities/onboarding/dismiss-guide")
    assert dismiss_resp.status_code == 200
    assert dismiss_resp.json()["show_quick_guide"] is False
    assert dismiss_resp.json()["quick_guide_dismissed"] is True
    assert dismiss_resp.json()["show_explore_cards"] is True

    # 10 user turns still keep explore cards visible; deleting all sessions never resets count or resurfaces quick guide
    async with app.state.db.session_factory() as db:
        sess = ChatSession(id="ses-10", owner_username="newbie", title="十轮排查", active_domain="es_ops")
        db.add(sess)
        await db.flush()
        for idx in range(10):
            db.add(ChatMessage(session_id="ses-10", turn_id=f"t{idx}", seq=idx + 1, role="user", content=f"q{idx}"))
        await db.commit()

    ten_turns = (await newcomer.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert ten_turns["total_turns"] == 10
    assert ten_turns["show_quick_guide"] is False
    assert ten_turns["show_explore_cards"] is True

    # Delete the only session: monotonic floor preserves total_turns=10 and keeps quick guide permanently hidden
    del_resp = await newcomer.delete("/api/v2/chat/sessions/ses-10")
    assert del_resp.status_code == 200
    after_wipe = (await newcomer.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert after_wipe["session_count"] == 0
    assert after_wipe["total_turns"] == 10
    assert after_wipe["show_quick_guide"] is False
    assert after_wipe["show_explore_cards"] is True

    # 11th turn (> 10) permanently graduates explore cards even if history is deleted afterwards
    from app.coordinator.capabilities_service import record_user_chat_turn

    async with app.state.db.session_factory() as db:
        sess2 = ChatSession(id="ses-11", owner_username="newbie", title="第十一轮", active_domain="es_ops")
        db.add(sess2)
        await db.flush()
        await record_user_chat_turn(db, "newbie")
        db.add(ChatMessage(session_id="ses-11", turn_id="t11", seq=1, role="user", content="q11"))
        await db.commit()

    eleven_turns = (await newcomer.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert eleven_turns["total_turns"] == 11
    assert eleven_turns["explore_graduated"] is True
    assert eleven_turns["show_explore_cards"] is False
    assert eleven_turns["show_quick_guide"] is False

    assert (await newcomer.delete("/api/v2/chat/sessions/ses-11")).status_code == 200
    after_wipe_veteran = (await newcomer.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert after_wipe_veteran["session_count"] == 0
    assert after_wipe_veteran["total_turns"] == 11
    assert after_wipe_veteran["show_quick_guide"] is False
    assert after_wipe_veteran["show_explore_cards"] is False

    # Pre-upgrade veteran user (>10 historical user turns, onboarding_state=None) hides both immediately & after delete
    async with app.state.db.session_factory() as db:
        vet_sess = ChatSession(id="ses-vet", owner_username="admin", title="老用户历史", active_domain="es_ops")
        db.add(vet_sess)
        await db.flush()
        for idx in range(12):
            db.add(ChatMessage(session_id="ses-vet", turn_id=f"vt{idx}", seq=idx + 1, role="user", content=f"v{idx}"))
        await db.commit()

    vet_before = (await admin.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert vet_before["total_turns"] == 12
    assert vet_before["show_quick_guide"] is False
    assert vet_before["show_explore_cards"] is False
    assert (await admin.delete("/api/v2/chat/sessions/ses-vet")).status_code == 200
    vet_after = (await admin.get("/api/v2/capabilities/overview")).json()["onboarding"]
    assert vet_after["total_turns"] == 12
    assert vet_after["show_quick_guide"] is False
    assert vet_after["show_explore_cards"] is False


async def test_coordinator_converse_injects_scoped_capabilities(cap_env):
    _, _, _, app = cap_env
    fake_llm = _CaptureConverseLLM()
    coord = Coordinator(registry=AgentRegistry(), llm_client=fake_llm)

    async with app.state.db.session_factory() as db:
        ctx = DomainContext(
            db=db,
            settings=app.state.settings,
            secret_box=app.state.secret_box,
            redis_bus=RedisBus(""),
            username="newbie",
            role="operator",
            session_id="ses_test",
            turn_id="turn_test",
            llm_client=fake_llm,
            llm_profiles={"fast": {"model": "fast"}, "reasoning": {"model": "reason"}},
            permissions=tuple(DEFAULT_LDAP_PERMISSIONS),
        )
        events = [
            ev
            async for ev in coord.run_turn(
                ctx=ctx,
                user_message="你能帮我干什么？",
                history=[],
                agents_config={"domains": {}},
            )
        ]

    assert any(ev.type == "message.delta" for ev in events)
    assert len(fake_llm.calls) == 2
    sys_prompt = fake_llm.calls[1][0]["content"]
    assert "支付客诉分诊" in sys_prompt
    assert "主机磁盘巡检" in sys_prompt
    assert "NTP 同步" in sys_prompt
    assert "独立可视化工作台" in sys_prompt
    assert "对话 + 独立工作台双入口" in sys_prompt
    assert "可视化浏览与拖拽绘制业务系统拓扑图" in sys_prompt
    assert "在线试算预览统计报表效果" in sys_prompt
    assert "严禁省略" in sys_prompt
    assert "绝对没有“新建/发起变更”按钮" in sys_prompt
    assert "告警规则治理" in sys_prompt
    assert "elastalert:read" in sys_prompt
    assert "内部机密告警规则" not in sys_prompt
    assert "他人私有网关" not in sys_prompt
