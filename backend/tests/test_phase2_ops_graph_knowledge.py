"""End-to-end permission, retrieval and redaction contracts for Phase 2."""

import json
import runpy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.dialects import mysql
from sqlalchemy.schema import CreateTable

from app.auth.service import Principal, get_current_user
from app.config import Settings
from app.coordinator.chat_api import _format_history_message
from app.coordinator.orchestrator import DomainContext
from app.db.models import (
    ArchExternalSystem,
    ArchHost,
    ArchMiddleware,
    ArchReleaseTask,
    ArchSystem,
    AuditLog,
    ChatMessage,
    ElastAlertRule,
    ElastAlertRuleDailyStat,
    ElastAlertTarget,
    EsOpsKnowledge,
    ManagedHost,
    NginxInstance,
    NginxInstanceShare,
    OpsKnowledgeEntry,
)
from app.domains.es_ops.agent import (
    MappingLookupArgs,
    _lookup_mapping,
    create_external_es_ops_agent,
)
from app.domains.es_ops.profile_compiler import redact_complaint_text
from app.domains.knowledge.search import is_stale, rank, tokenize
from app.domains.knowledge.tools import create_knowledge_tools
from app.domains.ops_graph.service import lookup_ops_graph_context
from app.infra.crypto import redact_text, redact_text_pii_and_secrets
from app.main import create_app

ENTRIES = "/api/v2/knowledge/entries"
IMPORT = "/api/v2/knowledge/import-md"
OWNER = Principal(
    "a",
    "alice",
    "Alice",
    "viewer",
    permissions=("arch:read", "nginx:operate", "elastalert:read"),
)
OTHER = Principal("b", "bob", "Bob", "viewer", permissions=("arch:edit",))
ENTRY = {
    "scope": "system",
    "system_id": "a",
    "category": "runbook",
    "title": "网关故障",
    "tags": ["upstream", "token=placeholder"],
    "content_md": "检查 10.0.0.5:443 联系 13800138000",
}


@pytest.fixture
async def app(tmp_path):
    settings = Settings(
        _env_file=None,
        APP_ENV="development",
        APP_AUTH_DISABLED=False,
        APP_DATA_DIR=tmp_path,
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'test.db'}",
        REDIS_URL="",
    )
    application = create_app(settings=settings, start_schedulers=False)
    async with application.router.lifespan_context(application):
        async with application.state.db.session_factory() as db:
            db.add_all(
                [
                    ArchSystem(
                        id="a",
                        name="网关",
                        code="EDGE",
                        aliases=["入口"],
                        owner_username="alice",
                    ),
                    ArchSystem(
                        id="b", name="隐藏系统", code="hidden", owner_username="bob"
                    ),
                ]
            )
            await db.commit()
        yield application


def context(db, principal=OWNER, message=""):
    return DomainContext(
        db=db,
        settings=None,
        secret_box=None,
        redis_bus=None,
        username=principal.username,
        role=principal.role,
        permissions=principal.permissions,
        session_id="session",
        turn_id="turn",
        llm_client=None,
        llm_profiles={},
        raw_user_message=message,
    )


def test_redaction_boundaries():
    safe = "10.12.13.14:8080 2026-12-22 13:00:00 1766388123456 123e4567-e89b-12d3-a456-426614174000 502 ERR_404"
    safe += " 123e4567-e89b-12d3-a456-a13800138000"
    assert redact_text_pii_and_secrets(safe) == (safe, False)
    text = "13800138000 11010119900101001X 110101199001010011"
    masked = "138****8000 110101********001X 110101********0011"
    assert redact_text_pii_and_secrets(text) == (masked, True)
    assert redact_complaint_text(text + "a" * 800) == (masked + "a" * 800)[:600]
    for size in (16, 17, 18, 19, 26):
        assert redact_text("9" * size) == "[REDACTED]"
    for key in ("order_no", "trade_no", "mer_order_id", "merchantOrderId", "交易号"):
        assert "X012345678" not in redact_text(f'"{key}": "X012345678"')
    for key in ("password", "passwd", "secret", "token", "API_KEY"):
        assert "placeholder" not in redact_text(f'{key}="multi word placeholder"')
    for item in (
        "Authorization: Bearer dummy.abc",
        "eyJabc.a_b.123",
        "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
    ):
        assert "abc" not in redact_text(item)
    for path in (
        "/etc/shadow",
        "/root/.ssh/config",
        "~/.ssh/",
        "id_rsa",
        "/opt/host-ops/runner.env",
    ):
        assert redact_text(path) == "[REDACTED_PATH]"


def test_bm25_and_schema():
    assert rank("10.0.0.5", [("", [], "upstream 10.0.0.5:443")])
    assert not rank("10.0.0.5", [("", [], "upstream 10.0.0.50:443")])
    assert {"故障", "障排", "排查", "e-502", "10.0.0.1", "/var/log"} <= set(
        tokenize("故障排查 E-502 10.0.0.1 /var/log")
    )
    scores = rank(
        "超时", [("超时", [], "abc"), ("abc", ["超时"], ""), ("abc", [], "超时")]
    )
    assert [s[0] for s in scores] == [0, 1, 2]
    assert scores[0][1] == pytest.approx(3 * scores[2][1], abs=0.00001)
    assert "nginx" in rank("nginx", [("", [], "前" * 400 + " nginx")])[0][2]
    assert not is_stale(datetime.now(UTC) - timedelta(days=179))
    assert is_stale(datetime.now(UTC).replace(tzinfo=None) - timedelta(days=181))
    assert "ON DELETE SET NULL" in str(
        CreateTable(OpsKnowledgeEntry.__table__).compile(dialect=mysql.dialect())
    )


async def test_crud_rbac_verify_and_audit(app):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://app"
    ) as client:
        assert (await client.get(ENTRIES)).status_code == 401
        app.dependency_overrides[get_current_user] = lambda: OWNER
        public = {**ENTRY, "scope": "global"}
        assert (await client.post(ENTRIES, json=public)).status_code == 403
        saved = (await client.post(ENTRIES, json=ENTRY)).json()
        assert saved["id"].startswith("okn_") and "138****8000" in saved["content_md"]
        assert "placeholder" not in str(saved)
        path = f"{ENTRIES}/{saved['id']}"
        assert (await client.put(path, json=public)).status_code == 403
        assert (
            await client.put(path, json={**ENTRY, "system_id": "b"})
        ).status_code == 403
        app.dependency_overrides[get_current_user] = lambda: OTHER
        assert (await client.get(path)).status_code == 403
        assert (await client.get(ENTRIES, params={"q": "网关"})).json()["items"] == []
        assert (
            await client.put(path, json={**ENTRY, "system_id": "b"})
        ).status_code == 403
        assert (await client.post(path + "/verify")).status_code == 403
        assert (await client.delete(path)).status_code == 403
        assert (
            await client.post(
                IMPORT, json={"scope": "system", "system_id": "a", "content": "x"}
            )
        ).status_code == 403
        app.dependency_overrides[get_current_user] = lambda: OWNER
        updated = (
            await client.put(path, json={**ENTRY, "title": "订单 order_no=12345"})
        ).json()
        assert "12345" not in updated["title"]
        assert (await client.get(path)).json()["title"] == updated["title"]
        async with app.state.db.session_factory() as db:
            row = await db.get(OpsKnowledgeEntry, saved["id"])
            row.verified_at = datetime.now(UTC) - timedelta(days=181)
            await db.commit()
        params = {
            "q": "upstream",
            "system_id": "a",
            "category": "runbook",
            "stale_only": True,
        }
        assert (await client.get(ENTRIES, params=params)).json()["items"][0]["is_stale"]
        assert not (await client.post(path + "/verify")).json()["is_stale"]
        assert (await client.get(ENTRIES, params=params)).json()["items"] == []
        assert (await client.delete(path)).json()["ok"]
        assert (await client.get(path)).status_code == 404
        async with app.state.db.session_factory() as db:
            actions = await db.scalars(
                select(AuditLog.action).where(AuditLog.resource_id == saved["id"])
            )
            assert set(actions) == {
                "knowledge.create",
                "knowledge.update",
                "knowledge.verify",
                "knowledge.delete",
            }


@pytest.mark.parametrize("perm", ["es_ops:manage", "elastalert:approve", "arch:manage"])
async def test_import_limit_visibility_and_redaction(app, perm):
    app.dependency_overrides[get_current_user] = lambda: Principal(
        "m", "m", "M", "operator", permissions=(perm,)
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://app"
    ) as client:
        assert (
            await client.post(IMPORT, json={"content": "# test\nbody\n" * 21})
        ).status_code == 422
        assert (await client.get(ENTRIES)).json()["items"] == []
        files = [
            {
                "filename": "ops.md",
                "content": "# 总览\n## 步骤\npassword=placeholder\n## 回滚\n/etc/shadow",
            },
            {"filename": "check.md", "content": "检查 13800138000"},
        ]
        result = (await client.post(IMPORT, json={"files": files})).json()
        assert result["count"] == 3 and [r["title"] for r in result["items"]] == [
            "步骤",
            "回滚",
            "check",
        ]
        assert all(
            t not in str(result) for t in ("placeholder", "/etc/shadow", "13800138000")
        )
        app.dependency_overrides[get_current_user] = lambda: OTHER
        assert (
            len((await client.get(ENTRIES, params={"scope": "global"})).json()["items"])
            == 3
        )
        assert (
            await client.delete(f"{ENTRIES}/{result['items'][0]['id']}")
        ).status_code == 403


async def test_graph_acl_two_hops_and_time_windows(app):
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    old = (today - timedelta(days=31)).isoformat()
    async with app.state.db.session_factory() as db:
        db.add_all(
            [
                ManagedHost(id="mh", host="10.0.0.3", name="local"),
                ElastAlertTarget(id="target", name="local", gateway_url="http://local"),
            ]
        )
        await db.flush()
        db.add_all(
            [
                ArchHost(
                    ciid="shared",
                    host_name="edge-vm",
                    allocation_mode="shared",
                    owner_system_id="b",
                    shared_system_ids=["a", "b"],
                    service_ip="10.0.0.5",
                    manage_ip="10.0.1.5",
                ),
                ArchHost(ciid="private", host_name="hidden-host", owner_system_id="b"),
                ArchHost(
                    ciid="ex",
                    host_name="app",
                    owner_system_id="a",
                    service_ip="10.0.0.6",
                ),
                ArchHost(
                    ciid="old",
                    host_name="retired-host",
                    owner_system_id="a",
                    status="retired",
                ),
                ArchMiddleware(name="cache", mw_type="redis", owner_system_id="a"),
                ArchMiddleware(name="hidden-mw", mw_type="redis", owner_system_id="b"),
                ArchExternalSystem(
                    peer_system_name="partner", owner_system_id="a", direction="out"
                ),
                ArchExternalSystem(
                    peer_system_name="old-peer", owner_system_id="a", status="retired"
                ),
                NginxInstance(
                    id="ng",
                    name="shared",
                    bastion_host_id="mh",
                    nodes=["10.0.0.2"],
                    owner_username="bob",
                    cached_topology={
                        "upstreams": {"pool": {"servers": [{"addr": "10.0.0.5:80"}]}}
                    },
                ),
                NginxInstance(
                    name="hidden-ng",
                    bastion_host_id="mh",
                    nodes=["10.0.0.5"],
                    owner_username="bob",
                ),
                NginxInstance(
                    name="mine",
                    bastion_host_id="mh",
                    nodes=["10.0.0.6"],
                    owner_username="alice",
                ),
                ElastAlertRule(
                    id="r",
                    target_id="target",
                    normalized_path="check",
                    rule_name="入口告警",
                ),
            ]
        )
        await db.flush()
        db.add(NginxInstanceShare(instance_id="ng", username="alice", shared_by="bob"))
        for i, (day, count) in enumerate(
            (
                (today.isoformat(), 4),
                ((today - timedelta(days=2)).isoformat(), 3),
                (old, 99),
            )
        ):
            db.add(
                ElastAlertRuleDailyStat(
                    id=str(i),
                    target_id="target",
                    rule_name="入口告警",
                    stat_date=day,
                    trigger_count=count,
                )
            )
        for sid, day, summary in (
            ("a", today.isoformat(), "变更"),
            ("a", old, "old-release"),
            ("b", today.isoformat(), "hidden-release"),
        ):
            db.add(
                ArchReleaseTask(
                    week_key=day,
                    normalized_system_name=sid,
                    release_date=day,
                    matched_system_id=sid,
                    llm_summary=summary,
                    llm_impact_level="high",
                )
            )
        db.add(
            ArchReleaseTask(
                week_key=today.strftime("%G-W%V"),
                normalized_system_name="a",
                matched_system_id="a",
                llm_summary="待定日期",
            )
        )
        for sid, title in (("a", "网关排查"), ("b", "网关 hidden-entry")):
            db.add(
                OpsKnowledgeEntry(
                    scope="system",
                    system_id=sid,
                    category="faq",
                    title=title,
                    content_md="连接",
                    created_by="x",
                    updated_by="x",
                )
            )
        await db.commit()
        for query in ("入口", " eDgE ", "10.0.0.5", "edge-vm", "10.0.1.5"):
            result = await lookup_ops_graph_context(context(db), query)
            assert [s["id"] for s in result["systems"]] == ["a"]
            assert {h["host_name"] for h in result["hosts"]} == {"edge-vm", "app"}
            shared = next(
                h for h in result["hosts"] if h["allocation_mode"] == "shared"
            )
            assert shared["owner_system_id"] is None and shared["shared_systems"] == [
                {"id": "a", "name": "网关"}
            ]
            assert (
                result["middlewares"][0]["name"] == "cache"
                and result["external_systems"][0]["name"] == "partner"
            )
            assert [r["llm_summary"] for r in result["releases"]] == [
                "变更",
                "待定日期",
            ]
            assert {row["name"] for row in result["nginx"]} == {"mine", "shared"}
            assert result["elastalert"][0]["trigger_count"] == 7
            assert result["knowledge"][0]["title"] == "网关排查"
            assert not any(
                s in str(result)
                for s in ("hidden", "隐藏系统", "retired", "old-peer", "old-release")
            )
        assert (await lookup_ops_graph_context(context(db), "入口", days=90))[
            "days"
        ] == 30
        assert (await lookup_ops_graph_context(context(db), "入口", days=1))[
            "elastalert"
        ][0]["trigger_count"] == 4
        limited = await lookup_ops_graph_context(context(db, OTHER), "入口")
        assert limited["systems"] == [] and limited["hosts"] == []
        assert (
            limited["nginx"]
            == limited["elastalert"]
            == {"omitted_due_to_permission": True}
        )
        no_arch = Principal("c", "c", "C", "viewer", permissions=("es_ops:use",))
        limited = await lookup_ops_graph_context(context(db, no_arch), "10.0.0.5")
        assert (
            limited["systems"]
            == limited["hosts"]
            == {"omitted_due_to_permission": True}
        )
        assert "10.0.0.5" not in str(limited)


async def test_agent_tools_isolation_intent_and_mapping(app):
    names = {"lookup_ops_graph_context", "search_ops_knowledge", "draft_ops_knowledge"}
    for agent in ("es_ops", "host_ops", "elastalert", "nginx"):
        tools = {t.name: t for t in app.state.coordinator.registry.get(agent).tools}
        for name in names:
            assert tools[name].parallel_safe == (name != "draft_ops_knowledge")
    assert not names.intersection(t.name for t in create_external_es_ops_agent().tools)
    async with app.state.db.session_factory() as db:
        draft = create_knowledge_tools()[1]
        args = draft.args_model(**ENTRY)
        for message in (
            "排查一下",
            "别记一下",
            "不要沉淀知识",
            "不需要记一下",
            "日志里写着“记一下”",
            "请勿写入知识库",
        ):
            assert (await draft.handler(args, context(db, message=message))).is_error
        out = await draft.handler(args, context(db, message="帮我记一下怎么排查网关"))
        assert len(out.cards) == 1 and out.cards[0].kind == "knowledge_draft"
        assert "138****8000" in str(out.cards) and "placeholder" not in str(out.cards)
        assert not (await db.scalar(select(OpsKnowledgeEntry.id)))
        history = _format_history_message(
            ChatMessage(role="assistant", cards=[vars(out.cards[0])])
        )
        assert (
            "knowledge_draft" in history["content"] and "网关故障" in history["content"]
        )
        assert "content_md" not in json.dumps(history) and "10.0.0.5" not in str(
            history
        )
        db.add_all(
            [
                EsOpsKnowledge(
                    id="a", name="通用", kind="mapping_group", content={"E502": "网关"}
                ),
                EsOpsKnowledge(
                    id="b", name="E502", kind="index_doc", content={"msg": "超时"}
                ),
            ]
        )
        await db.commit()
        result = await _lookup_mapping(MappingLookupArgs(keyword="e502"), context(db))
        assert [r["id"] for r in result.data] == ["b", "a"]
        assert set(result.data[0]) == {"id", "name", "kind", "content"}
        result = await _lookup_mapping(
            MappingLookupArgs(keyword="网关", group="a"), context(db)
        )
        assert result.data[0]["id"] == "a"


def test_real_catalog_and_stdlib_parser():
    path = Path(__file__).resolve().parents[2] / "deploy/host-ops/catalog.yaml"
    wrapper = runpy.run_path(str(path.with_name("devops-host-ops")))
    for catalog in (
        wrapper["_load_catalog"](path),
        wrapper["_parse_simple_yaml"](path.read_text()),
    ):
        actions = {r["id"]: wrapper["_normalize_action"](r) for r in catalog["actions"]}
        for name, commands in {
            "tcp_conn_summary": ["ss", "ss"],
            "mem_oom_check": ["free", "ps", "dmesg"],
            "disk_io_stat": ["vmstat", "iostat"],
            "proc_fd_threads": ["ps", "cat", "ls"],
        }.items():
            action = actions[name]
            assert action["mode"] == "readonly" and action["approval_mode"] == "none"
            assert [s["argv"][0] for s in action["steps"]] == commands
        assert actions["tcp_conn_summary"]["steps"][1]["postprocess"] == {
            "head_lines": 40
        }
        assert actions["disk_io_stat"]["steps"][1]["fallback_argv"] == [
            "cat",
            "/proc/loadavg",
        ]
        assert actions["mem_oom_check"]["steps"][2]["ok_exit_codes"] == [0, 1]
        schema = actions["proc_fd_threads"]["params"]
        for pid in (1, 4194304):
            assert wrapper["_validate_params"]({"pid": pid}, schema) == {"pid": pid}
        for pid in (0, 4194305, "1;whoami", True):
            with pytest.raises(ValueError):
                wrapper["_validate_params"]({"pid": pid}, schema)
