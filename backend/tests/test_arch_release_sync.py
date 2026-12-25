"""Tests for Release-plan sync and the standalone WPS fetcher client."""
from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
import hashlib
import io
import json
from pathlib import Path
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx
from openpyxl import Workbook
import pytest
from sqlalchemy import select

from app.agent_sdk.llm import LLMStreamChunk
from app.config import Settings
from app.db.models import ArchReleaseBatch, ArchReleaseTask, ArchSystem, User
from app.domains.architecture.release_plan_parser import compute_week_window, parse_release_dates, parse_release_workbook, split_owner_names
from app.domains.architecture.release_sync import should_trigger_release_sync
from app.domains.architecture.wps_fetcher import (
    WpsFetchConfig,
    WpsFetchError,
    WpsFetchResult,
    fetch_wps_workbook_async,
    probe_wps_fetcher_health,
)
from app.infra.crypto import hash_password
from app.main import create_app


def _build_release_xlsx(rows: list[list[Any]], *, merges: list[str] | None = None, sheet_name: str = "需求+版本计划") -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = sheet_name
    headers = [""] * 21
    headers[0] = "需求名称"
    headers[1] = "需求编号"
    headers[2] = "小组"
    headers[3] = "开发负责人"
    headers[4] = "需求状态"
    headers[14] = "系统名称"
    headers[15] = "变更摘要"
    headers[16] = "开发点"
    headers[17] = "版本状态"
    headers[18] = "涉及模块及DP"
    headers[20] = "发版时间"
    ws.append(headers)
    for r in rows:
        padded = list(r) + [""] * max(0, 21 - len(r))
        ws.append(padded[:21])
    for rng in merges or []:
        ws.merge_cells(rng)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _row(
    *,
    req_name: str = "新增主渠道App回调通道",
    req_code: str = "REQ-1001",
    owner: str = "张三",
    dev_owner: str = "忽略的开发负责人",
    req_status: str = "开发中",
    system_name: str = "订单中心系统",
    change_summary: str = "新增容器模块 ETICKET_GW 与 Redis 缓存集群对接",
    dev_points: str = "新增 DP_GW",
    version_status: str = "待发版",
    modules_dp: str = "ETICKET_GW / DP-01",
    release_date: Any = "2026-12-09",
) -> list[Any]:
    r = [""] * 21
    r[0] = req_name
    r[1] = req_code
    r[2] = owner
    r[3] = dev_owner
    r[4] = req_status
    r[14] = system_name
    r[15] = change_summary
    r[16] = dev_points
    r[17] = version_status
    r[18] = modules_dp
    r[20] = release_date
    return r


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict[str, str]:
    r = await client.post("/api/v2/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"x-csrf-token": r.json()["csrf_token"]}


def test_release_plan_parser_merged_cells_dates_and_aggregation() -> None:
    # Target week: 2026-12-07 (Mon) .. 2026-12-13 (Sun) -> 2026-W50
    win = compute_week_window(date(2026, 12, 9))
    assert win["week_key"] == "2026-W50"
    assert win["week_start"] == "2026-12-07"
    assert win["week_end"] == "2026-12-13"

    # Excel serial 46365 == 2026-12-09
    assert parse_release_dates(46365, reference_year=2026) == [date(2026, 12, 9)]
    assert parse_release_dates("12月7日~12月9日", reference_year=2026) == [date(2026, 12, 7), date(2026, 12, 8), date(2026, 12, 9)]
    assert split_owner_names("张三、李四 / 王五\n张三") == ["张三", "李四", "王五"]

    # Row 2 & Row 3 share merged cells on C (小组), O (system_name), U (release_date); D (开发负责人) must be ignored.
    r2 = _row(req_name="需求A", req_code="REQ-1", owner="张三、李四", dev_owner="不应取用的D列人员", system_name="核心交易系统", change_summary="新增网关节点", release_date=46365)
    r3 = _row(req_name="需求B", req_code="REQ-2", owner="", dev_owner="不应取用的D列人员2", system_name="", change_summary="新增 Redis 分片", release_date="")
    # Row 4: different date format M月D日 in same week, same system with extra whitespace;
    # req_status="已上线" must NOT exclude the row as long as version_status is active.
    r4 = _row(req_name="需求C", req_code="REQ-3", owner="王五", dev_owner="不应取用的D列人员3", req_status="已上线", system_name="  核心交易系统 ", change_summary="配置微调", release_date="2026/12/11")
    # Row 5: excluded status 已上线 -> ignored
    r5 = _row(req_name="已上线需求", req_code="REQ-4", system_name="核心交易系统", version_status="已上线", release_date="2026-12-08")
    # Row 6: next week -> ignored
    r6 = _row(req_name="下周需求", req_code="REQ-5", system_name="下周系统", release_date="2026-12-14")

    xlsx = _build_release_xlsx([r2, r3, r4, r5, r6], merges=["C2:C3", "O2:O3", "U2:U3"])
    parsed = parse_release_workbook(xlsx, target_date=date(2026, 12, 9))
    assert parsed["week_key"] == "2026-W50"
    assert parsed["skipped_excluded"] == 1
    assert len(parsed["systems"]) == 1
    sys_item = parsed["systems"][0]
    assert sys_item["excel_system_name"] == "核心交易系统"
    assert sys_item["owner_names"] == ["张三", "李四", "王五"]
    assert len(sys_item["items"]) == 3
    assert sys_item["release_date"] == "2026-12-09"
    assert len(sys_item["items_digest"]) == 64


@pytest.mark.asyncio
async def test_release_sync_settings_ldap_llm_and_full_api_loop(tmp_path: Path) -> None:
    sent_mails: list[dict[str, Any]] = []
    ldap_calls: list[tuple[str, str]] = []
    llm_mode = {"mode": "ok"}

    async def fake_sender(**kwargs: Any) -> None:
        sent_mails.append(kwargs)

    def fake_ldap_lookup(
        ldap_cfg: dict[str, Any], *, bind_username: str, bind_password: str, chinese_name: str, department_keyword: str = ""
    ) -> dict[str, Any]:
        ldap_calls.append((bind_username, bind_password))
        if chinese_name == "张三":
            cands = [
                {"name": "张三", "email": "zhangsan_other@example.com", "username": "zhangsan2", "department": "清算中心"},
                {"name": "张三", "email": "zhangsan@example.com", "username": "zhangsan", "department": "核心业务应用团队"},
            ]
            if department_keyword and "核心业务组" in department_keyword:
                return {"ok": True, "status": "matched", "match": cands[1], "candidates": [cands[1]], "detail": "ok"}
            return {"ok": False, "status": "ambiguous", "match": None, "candidates": cands, "detail": "同名多人"}
        if chinese_name == "李四":
            return {"ok": True, "status": "matched", "match": {"name": "李四", "email": "lisi@example.com", "username": "lisi", "department": "核心业务组"}, "candidates": [], "detail": "ok"}
        return {"ok": False, "status": "not_found", "match": None, "candidates": [], "detail": "not found"}

    class FakeLlm:
        async def stream_chat(self, *, profile: dict[str, Any], messages: list[dict[str, Any]], tools: Any = None):
            if llm_mode["mode"] == "fail":
                raise RuntimeError("llm outage")
            payload = {
                "change_summary": "新增主渠道App网关容器与 Redis 集群对接，影响应用与缓存层拓扑。",
                "impact_level": "high",
                "impact_reasons": ["新增容器模块 ETICKET_GW"],
                "suggested_checks": ["核对 Redis 连接线与节点"],
            }
            yield LLMStreamChunk(kind="content", text=f"```json\n{json.dumps(payload, ensure_ascii=False)}\n```")
            yield LLMStreamChunk(kind="done", finish_reason="stop")

    xlsx_bytes = _build_release_xlsx([
        _row(req_name="订单中心新增网关<script>", owner="张三", system_name="订单中心系统", release_date="2026-12-09"),
        _row(req_name="统一认证优化", owner="赵六", system_name="未建图系统", change_summary="新增内部组件", release_date="2026-12-10"),
        _row(req_name="未知邮箱系统改造", owner="王无邮箱", system_name="无邮箱系统", release_date="2026-12-11"),
    ])

    async def fake_wps_fetcher(fetch_cfg: WpsFetchConfig) -> WpsFetchResult:
        assert fetch_cfg.sso_password == "SsoSecretPass!99"
        return WpsFetchResult(content=xlsx_bytes, file_name="release_plan.xlsx", sha256="abc", size=len(xlsx_bytes), logged_in=True, steps_log=["ok"])

    cfg = Settings(
        app_env="development",
        app_auth_disabled=False,
        app_data_dir=tmp_path,
        app_secret_key="test-release-secret-key-2026-abcdef",
        app_public_url="https://ops.example.com/devops",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'release_sync.db'}",
        llm_fast_base_url="http://mock-llm.local/v1",
        llm_fast_model="qwen-fast",
    )
    app = create_app(
        settings=cfg,
        llm_client=FakeLlm(),
        mail_sender=fake_sender,
        arch_wps_fetcher=fake_wps_fetcher,
        arch_ldap_lookup=fake_ldap_lookup,
        start_schedulers=False,
    )
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="zhangsan", display_name="张三", auth_source="local", password_hash=hash_password("Password123!"), role="viewer", permissions=["arch:read"], is_active=True),
                User(username="other_viewer", display_name="旁路只读", auth_source="local", password_hash=hash_password("Password123!"), role="viewer", permissions=["arch:read"], is_active=True),
                User(username="zhao6", display_name="赵六", auth_source="local", password_hash=hash_password("Password123!"), role="viewer", permissions=["arch:read"], is_active=True),
            ])
            await sess.commit()

        t = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=t, base_url="http://test") as adm_c, \
                   httpx.AsyncClient(transport=t, base_url="http://test") as zs_c, \
                   httpx.AsyncClient(transport=t, base_url="http://test") as z6_c, \
                   httpx.AsyncClient(transport=t, base_url="http://test") as ov_c:
            h_adm = await _login(adm_c, cfg.app_admin_username, cfg.app_admin_password)
            h_zs = await _login(zs_c, "zhangsan", "Password123!")
            h_z6 = await _login(z6_c, "zhao6", "Password123!")
            h_ov = await _login(ov_c, "other_viewer", "Password123!")

            # 1. Settings RBAC + SecretBox encryption (never leaks plaintext)
            assert (await zs_c.get("/api/v2/settings/arch-release-sync")).status_code == 403
            r_put = await adm_c.put(
                "/api/v2/settings/arch-release-sync",
                headers=h_adm,
                json={
                    "enabled": True,
                    "wps_doc_url": "https://docs.example.com/weboffice/l/demo-release-plan",
                    "sso_username": "svc_release",
                    "sso_password": "SsoSecretPass!99",
                    "ldap_department_keyword": "核心业务组",
                    "owner_directory": [{"name": "赵六", "email": "zhaoliu_override@example.com", "username": "zhao6"}],
                    "admin_alert_emails": ["arch-admin@example.com"],
                },
            )
            assert r_put.status_code == 200, r_put.text
            assert r_put.json()["has_password"] is True
            assert "SsoSecretPass!99" not in r_put.text

            # Blank password update keeps existing secret
            r_put2 = await adm_c.put(
                "/api/v2/settings/arch-release-sync", headers=h_adm, json={"sso_password": "", "schedule_time": "08:30"}
            )
            assert r_put2.status_code == 200 and r_put2.json()["has_password"] is True

            # 2. Test LDAP endpoint (with & without disambiguation; fallback to SSO creds first)
            r_ldap_amb = await adm_c.post(
                "/api/v2/settings/arch-release-sync/test-ldap", headers=h_adm, json={"name": "张三", "department_keyword": ""}
            )
            assert r_ldap_amb.status_code == 200 and r_ldap_amb.json()["status"] == "ambiguous"
            assert ldap_calls[-1] == ("svc_release", "SsoSecretPass!99")

            # Independent LDAP credentials take precedence and never leak plaintext
            r_put_ldap = await adm_c.put(
                "/api/v2/settings/arch-release-sync",
                headers=h_adm,
                json={"ldap_bind_username": "ldap_reader", "ldap_bind_password": "LdapOnlyPass!88"},
            )
            assert r_put_ldap.status_code == 200
            assert r_put_ldap.json()["has_ldap_password"] is True
            assert "LdapOnlyPass!88" not in r_put_ldap.text

            r_ldap_ok = await adm_c.post(
                "/api/v2/settings/arch-release-sync/test-ldap", headers=h_adm, json={"name": "张三"}
            )
            assert ldap_calls[-1] == ("ldap_reader", "LdapOnlyPass!88")
            assert r_ldap_ok.status_code == 200 and r_ldap_ok.json()["match"]["email"] == "zhangsan@example.com"

            # 3. Test WPS fetch preview endpoint
            r_test = await adm_c.post("/api/v2/settings/arch-release-sync/test", headers=h_adm)
            assert r_test.status_code == 200 and r_test.json()["ok"] is True

            # 4. Pre-create existing ArchSystem for 订单中心系统
            r_sys = await adm_c.post(
                "/api/v2/architecture/systems", headers=h_adm, json={"code": "eticket", "name": "订单中心系统"}
            )
            assert r_sys.status_code == 200
            sys_id = r_sys.json()["id"]

            # 5. Dry-run upload does not persist tasks or send emails
            r_dry = await adm_c.post(
                "/api/v2/architecture/release-sync/upload",
                headers=h_adm,
                data={"dry_run": "true", "target_date": "2026-12-09", "send_mail": "true"},
                files={"file": ("release_plan.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_dry.status_code == 200 and r_dry.json()["dry_run"] is True and len(r_dry.json()["tasks"]) == 3
            assert len(sent_mails) == 0

            # 6. Live run via WPS fetcher -> sends 2 owner emails + 1 admin missing_email alert
            r_run = await adm_c.post(
                "/api/v2/architecture/release-sync/run",
                headers=h_adm,
                json={"dry_run": False, "target_date": "2026-12-09", "send_mail": True},
            )
            assert r_run.status_code == 200, r_run.text
            run_data = r_run.json()
            assert run_data["batch"]["status"] == "success"
            assert run_data["batch"]["mail_sent_count"] == 2
            assert len(sent_mails) == 3  # 2 owners + 1 admin alert for 王无邮箱

            # Verify HTML escaping & release-entry link
            et_mail = next(m for m in sent_mails if m["to_emails"] == ["zhangsan@example.com"])
            assert "/devops/architecture/release-entry?task_id=" in et_mail["html_body"]
            assert "<script>" not in et_mail["html_body"] and "&lt;script&gt;" in et_mail["html_body"]

            # 7. Idempotent re-run in same week does NOT resend already-sent owner emails; LLM fail-open works
            llm_mode["mode"] = "fail"
            sent_mails.clear()
            r_run2 = await adm_c.post(
                "/api/v2/architecture/release-sync/run",
                headers=h_adm,
                json={"dry_run": False, "target_date": "2026-12-09", "send_mail": True},
            )
            assert r_run2.status_code == 200
            assert r_run2.json()["batch"]["mail_sent_count"] == 0
            # Only admin missing-email alert fires for 王无邮箱 (whose mail_status != sent), owners not resent
            assert all(m["to_emails"] == ["arch-admin@example.com"] for m in sent_mails)

            # 8. Systems list exposes pending_release_count & latest_pending_release
            systems_list = (await zs_c.get("/api/v2/architecture/systems")).json()
            et_card = next(s for s in systems_list if s["id"] == sys_id)
            assert et_card["pending_release_count"] == 1
            assert et_card["latest_pending_release"]["llm_impact_level"] == "high"

            # 9. Decision #4 RBAC: unrelated arch:read viewer gets 403; task owner zhangsan (arch:read only) can confirm, edit & publish
            tasks = (await zs_c.get("/api/v2/architecture/release-tasks")).json()
            et_task = next(x for x in tasks if x["excel_system_name"] == "订单中心系统")
            assert tasks == [et_task]
            other_tasks = (await z6_c.get("/api/v2/architecture/release-tasks")).json()
            unmatched_task = next(x for x in other_tasks if x["excel_system_name"] == "未建图系统")
            base = "/api/v2/architecture"
            system_url = f"{base}/systems/{sys_id}"
            assert (await ov_c.get(f"{base}/release-tasks")).json() == []
            assert (await zs_c.get(f"{base}/release-tasks/{unmatched_task['id']}")).status_code == 403
            assert (await ov_c.get(f"{base}/release-tasks/{et_task['id']}")).status_code == 403
            for suffix in ("/canvas", "/versions", "/versions/1", "/diff?from_version=0&to_version=1", "/export"):
                assert (await ov_c.get(system_url + suffix)).status_code == 403, suffix
            assert (await ov_c.post(f"{system_url}/export-pdf", headers=h_ov, json={"canvas_nodes": []})).status_code == 403
            for key in ("visible_system_id", "owner_system_id"):
                assert (await ov_c.get(f"{base}/pool", params={key: sys_id})).status_code == 403
            refs = (await ov_c.get(f"{base}/systems/linkable")).json()
            ref = next(s for s in refs if s["id"] == sys_id)
            assert set(ref) == {"id", "code", "name", "aliases", "published_version"}
            services = (await ov_c.get(f"{system_url}/services")).json()
            assert services["system_id"] == sys_id
            assert set(services) == {"system_id", "system_code", "system_name", "source", "published_version", "services"}

            # A read-only system member can confirm but cannot bind unrelated tasks.
            async with app.state.db.session_factory() as db:
                member_system = ArchSystem(code="shared", name="协作系统", owner_username="admin", collaborators=["other_viewer"])
                db.add(member_system)
                await db.flush()
                shared_task = ArchReleaseTask(
                    matched_system_id=member_system.id, week_key="2026-W49", excel_system_name="协作系统",
                    normalized_system_name="协作系统", owner_usernames=["lisi"],
                )
                db.add(shared_task)
                await db.commit()
            shared = (await ov_c.get(f"{base}/release-tasks/{shared_task.id}")).json()
            assert shared["can_confirm"] and not shared["can_bind_or_create"]
            assert all(set(item) == {"id", "code", "name"} for item in shared["candidate_systems"])
            assert set(shared["task"]["matched_system"]) == {"id", "code", "name"}
            assert [row["id"] for row in (await ov_c.get(f"{base}/release-tasks")).json()] == [shared_task.id]

            assert (await ov_c.post(f"/api/v2/architecture/release-tasks/{et_task['id']}/confirm", headers=h_ov, json={"action": "in_update"})).status_code == 403
            assert (await ov_c.put(f"/api/v2/architecture/systems/{sys_id}/draft", headers=h_ov, json={"expected_draft_revision": 1, "graph": {"nodes": [], "edges": []}})).status_code == 403

            r_inupd = await zs_c.post(
                f"/api/v2/architecture/release-tasks/{et_task['id']}/confirm",
                headers=h_zs,
                json={"action": "in_update", "note": "马上补充网关节点"},
            )
            assert r_inupd.status_code == 200 and r_inupd.json()["status"] == "in_update"

            # Zhangsan saves draft and publishes -> auto-closes task to updated!
            r_save = await zs_c.put(
                f"/api/v2/architecture/systems/{sys_id}/draft",
                headers=h_zs,
                json={"expected_draft_revision": 1, "graph": {"nodes": [{"id": "n1", "type": "app", "position": {"x": 0, "y": 0}, "data": {"label": "GW"}}], "edges": []}},
            )
            assert r_save.status_code == 200
            r_pub = await zs_c.post(
                f"/api/v2/architecture/systems/{sys_id}/publish",
                headers=h_zs,
                json={"expected_draft_revision": 2, "summary": "补充网关"},
            )
            assert r_pub.status_code == 200
            assert et_task["id"] in r_pub.json()["closed_release_task_ids"]
            et_detail_after = (await zs_c.get(f"/api/v2/architecture/release-tasks/{et_task['id']}")).json()["task"]
            assert et_detail_after["status"] == "updated" and et_detail_after["published_version_no"] == 1
            systems_after = (await zs_c.get("/api/v2/architecture/systems")).json()
            assert next(s for s in systems_after if s["id"] == sys_id)["pending_release_count"] == 0

            # 10. Unmatched task: zhao6 (arch:read only, task owner via directory override) creates new system + confirms no change
            r_det = await z6_c.get(f"/api/v2/architecture/release-tasks/{unmatched_task['id']}")
            assert r_det.status_code == 200 and r_det.json()["can_bind_or_create"] is True
            r_create = await z6_c.post(
                f"/api/v2/architecture/release-tasks/{unmatched_task['id']}/bind-or-create",
                headers=h_z6,
                json={"action": "create", "code": "unmapped_sys", "name": "统一认证新系统"},
            )
            assert r_create.status_code == 200, r_create.text
            assert "未建图系统" in r_create.json()["task"]["matched_system"]["name"] or r_create.json()["task"]["matched_system"]["code"] == "unmapped_sys"
            r_no_chg = await z6_c.post(
                f"/api/v2/architecture/release-tasks/{unmatched_task['id']}/confirm",
                headers=h_z6,
                json={"action": "confirmed_no_change", "note": "仅代码优化"},
            )
            assert r_no_chg.status_code == 200 and r_no_chg.json()["status"] == "confirmed_no_change"

            # 11. Remind & batches endpoints
            sent_mails.clear()
            r_rem = await adm_c.post(f"/api/v2/architecture/release-tasks/{et_task['id']}/remind", headers=h_adm)
            assert r_rem.status_code == 200 and len(sent_mails) == 1
            batches = (await adm_c.get("/api/v2/architecture/release-sync/batches")).json()
            assert len(batches) >= 2

            # 12. Cleanup/delete release tasks & batches (RBAC + single + batch + delete_all + batch unlink)
            all_tasks = (await adm_c.get("/api/v2/architecture/release-tasks")).json()
            assert len(all_tasks) >= 2
            t_del = all_tasks[0]
            b_del = batches[0]

            # Non-arch:manage user is forbidden (403)
            assert (await zs_c.delete(f"/api/v2/architecture/release-tasks/{t_del['id']}", headers=h_zs)).status_code == 403
            assert (await zs_c.post("/api/v2/architecture/release-tasks/batch-delete", headers=h_zs, json={"task_ids": [t_del["id"]]})).status_code == 403
            assert (await zs_c.delete(f"/api/v2/architecture/release-sync/batches/{b_del['id']}", headers=h_zs)).status_code == 403

            # Empty batch-delete -> 422
            assert (await adm_c.post("/api/v2/architecture/release-tasks/batch-delete", headers=h_adm, json={"task_ids": [], "delete_all": False})).status_code == 422

            # Delete a batch: batch gone, remaining tasks preserved with batch_id=None
            r_bdel = await adm_c.delete(f"/api/v2/architecture/release-sync/batches/{b_del['id']}", headers=h_adm)
            assert r_bdel.status_code == 200 and r_bdel.json()["deleted"] == b_del["id"]
            assert (await adm_c.delete(f"/api/v2/architecture/release-sync/batches/{b_del['id']}", headers=h_adm)).status_code == 404
            tasks_after_bdel = (await adm_c.get("/api/v2/architecture/release-tasks")).json()
            assert len(tasks_after_bdel) == len(all_tasks)
            for tk in tasks_after_bdel:
                if tk["batch_id"] is not None:
                    assert tk["batch_id"] != b_del["id"]

            # Delete single task -> 200, second attempt -> 404
            r_tdel = await adm_c.delete(f"/api/v2/architecture/release-tasks/{t_del['id']}", headers=h_adm)
            assert r_tdel.status_code == 200 and r_tdel.json()["deleted"] == t_del["id"]
            assert (await adm_c.delete(f"/api/v2/architecture/release-tasks/{t_del['id']}", headers=h_adm)).status_code == 404

            # Batch-delete remaining tasks via delete_all=True
            r_all_del = await adm_c.post("/api/v2/architecture/release-tasks/batch-delete", headers=h_adm, json={"task_ids": [], "delete_all": True})
            assert r_all_del.status_code == 200 and r_all_del.json()["deleted_count"] == len(all_tasks) - 1
            assert (await adm_c.get("/api/v2/architecture/release-tasks")).json() == []


@pytest.mark.asyncio
async def test_release_sync_scheduler_and_failure_retry_cap(tmp_path: Path) -> None:
    tz = ZoneInfo("Asia/Shanghai")
    mon_0845 = datetime(2026, 12, 7, 8, 45, tzinfo=tz)
    assert should_trigger_release_sync({"enabled": True, "wps_doc_url": "http://wps.local/doc", "schedule_weekday": 0, "schedule_time": "08:30"}, now=mon_0845) == (True, "2026-W50")
    assert should_trigger_release_sync({"enabled": True, "wps_doc_url": "http://wps.local/doc", "schedule_weekday": 0, "schedule_time": "08:30"}, now=datetime(2026, 12, 7, 8, 29, tzinfo=tz))[0] is False

    sent_mails: list[dict[str, Any]] = []
    mode = {"fail": True}
    xlsx_bytes = _build_release_xlsx([_row(owner="张三", system_name="调度测试系统", release_date="2026-12-09")])

    async def fake_sender(**kwargs: Any) -> None:
        sent_mails.append(kwargs)

    async def fake_fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
        if mode["fail"]:
            raise WpsFetchError("captcha_detected", "SSO 触发图形验证码")
        return WpsFetchResult(content=xlsx_bytes, file_name="release_plan.xlsx", sha256="x", size=len(xlsx_bytes), logged_in=True)

    cfg = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-release-sched-secret-2026-xyz",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'sched.db'}",
    )
    app = create_app(settings=cfg, mail_sender=fake_sender, arch_wps_fetcher=fake_fetcher, start_schedulers=False)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            r = await client.put(
                "/api/v2/settings/arch-release-sync",
                json={
                    "enabled": True,
                    "wps_doc_url": "http://wps.local/l/123",
                    "sso_username": "svc",
                    "sso_password": "pwd",
                    "admin_alert_emails": ["admin@example.com"],
                    "owner_directory": [{"name": "张三", "email": "zs@example.com", "username": "zs"}],
                },
            )
            assert r.status_code == 200

        sched = app.state.arch_release_sync_scheduler
        for _ in range(3):
            res = await sched.tick_once(now=mon_0845)
            assert res["triggered"] is True and res["ok"] is False
        assert len(sent_mails) == 3  # Admin alerted on each failure

        # 4th attempt capped at max retries
        res4 = await sched.tick_once(now=mon_0845)
        assert res4["triggered"] is False and res4["reason"] == "max_retries_reached"

        # Reset by testing a later week where fetcher succeeds -> multi-worker second tick skips already_synced
        mode["fail"] = False
        next_mon = datetime(2026, 12, 14, 8, 45, tzinfo=tz)
        xlsx_w51 = _build_release_xlsx([_row(owner="张三", system_name="调度测试系统", release_date="2026-12-16")])
        xlsx_bytes = xlsx_w51  # update closure ref via new fetcher not needed if we swap on app.state

        async def ok_fetcher(_cfg: WpsFetchConfig) -> WpsFetchResult:
            async with app.state.db.session_factory() as other_worker:
                batches = await other_worker.scalars(select(ArchReleaseBatch.id).where(
                    ArchReleaseBatch.week_key == "2026-W51", ArchReleaseBatch.status == "running",
                ))
                assert batches.one() != active.id
            return WpsFetchResult(content=xlsx_w51, file_name="release_plan.xlsx", sha256="y", size=len(xlsx_w51), logged_in=True)

        app.state.arch_wps_fetcher = ok_fetcher
        async with app.state.db.session_factory() as db:
            active = ArchReleaseBatch(week_key="2026-W51", created_at=next_mon.astimezone(UTC))
            db.add(active)
            await db.commit()
            assert (await sched.tick_once(now=next_mon))["reason"] == "already_running"
            active.created_at -= timedelta(minutes=31)
            await db.commit()
        r_ok = await sched.tick_once(now=next_mon)
        async with app.state.db.session_factory() as db:
            stale = await db.get(ArchReleaseBatch, active.id)
            assert (stale.status, stale.error_code) == ("failed", "stale_running_recovered")
        assert r_ok["triggered"] is True and r_ok["ok"] is True
        r_dup = await sched.tick_once(now=next_mon)
        assert r_dup["triggered"] is False and r_dup["reason"] == "already_synced"


@pytest.mark.asyncio
async def test_wps_http_client_and_health_probe(tmp_path: Path) -> None:
    sample_xlsx = _build_release_xlsx([_row(owner="张三", system_name="HTTP客户端测试系统")])
    sample_sha = hashlib.sha256(sample_xlsx).hexdigest()
    secret_pwd = "SuperSecret!Pass"
    secret_tok = "SecretFetcherToken!2026"
    cfg_obj = WpsFetchConfig(
        doc_url="https://wps.example.com/weboffice/l/release-plan",
        sso_username="svc_user",
        sso_password=secret_pwd,
    )

    # 1. Unconfigured URL
    with pytest.raises(WpsFetchError) as exc_unconf:
        await fetch_wps_workbook_async(cfg_obj, fetcher_url="")
    assert exc_unconf.value.code == "fetcher_unconfigured"

    # 2. Success + header decoding
    seen_req: dict[str, Any] = {}

    def ok_handler(request: httpx.Request) -> httpx.Response:
        seen_req["url"] = str(request.url)
        seen_req["auth"] = request.headers.get("Authorization")
        seen_req["body"] = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            content=sample_xlsx,
            headers={
                "X-WPS-File-Name": quote("建行 发布计划.xlsx", safe=""),
                "X-WPS-SHA256": sample_sha,
                "X-WPS-Logged-In": "true",
                "X-WPS-Steps-Log": quote(json.dumps(["landed", "click:xy"], ensure_ascii=False), safe=""),
            },
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(ok_handler)) as client:
        res = await fetch_wps_workbook_async(
            cfg_obj, fetcher_url="http://wps-fetcher:8090/", fetcher_token=secret_tok, http_client=client
        )
    assert seen_req["url"] == "http://wps-fetcher:8090/v1/fetch"
    assert seen_req["auth"] == f"Bearer {secret_tok}"
    assert seen_req["body"]["sso_password"] == secret_pwd
    assert res.content == sample_xlsx
    assert res.file_name == "建行 发布计划.xlsx"
    assert res.sha256 == sample_sha
    assert res.logged_in is True
    assert res.steps_log == ["landed", "click:xy"]

    # 3. Checksum mismatch
    def bad_sha_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=sample_xlsx, headers={"X-WPS-SHA256": "0" * 64})

    async with httpx.AsyncClient(transport=httpx.MockTransport(bad_sha_handler)) as client:
        with pytest.raises(WpsFetchError) as exc_sha:
            await fetch_wps_workbook_async(cfg_obj, fetcher_url="http://wps-fetcher:8090", fetcher_token=secret_tok, http_client=client)
    assert exc_sha.value.code == "checksum_mismatch"

    # 4. 401 -> fetcher_auth_failed
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _r: httpx.Response(401))) as client:
        with pytest.raises(WpsFetchError) as exc_auth:
            await fetch_wps_workbook_async(cfg_obj, fetcher_url="http://wps-fetcher:8090", fetcher_token=secret_tok, http_client=client)
    assert exc_auth.value.code == "fetcher_auth_failed"

    # 5. 422 passthrough + password/token redaction
    def captcha_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            422,
            json={"ok": False, "error_code": "captcha_detected", "message": f"需要验证码 pwd={secret_pwd} tok={secret_tok}"},
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(captcha_handler)) as client:
        with pytest.raises(WpsFetchError) as exc_cap:
            await fetch_wps_workbook_async(cfg_obj, fetcher_url="http://wps-fetcher:8090", fetcher_token=secret_tok, http_client=client)
    assert exc_cap.value.code == "captcha_detected"
    assert secret_pwd not in str(exc_cap.value)
    assert secret_tok not in str(exc_cap.value)

    # 6. Timeout & ConnectError
    def timeout_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(timeout_handler)) as client:
        with pytest.raises(WpsFetchError) as exc_to:
            await fetch_wps_workbook_async(cfg_obj, fetcher_url="http://wps-fetcher:8090", fetcher_token=secret_tok, http_client=client)
    assert exc_to.value.code == "fetcher_timeout"

    def conn_err_handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    async with httpx.AsyncClient(transport=httpx.MockTransport(conn_err_handler)) as client:
        with pytest.raises(WpsFetchError) as exc_conn:
            await fetch_wps_workbook_async(cfg_obj, fetcher_url="http://wps-fetcher:8090", fetcher_token=secret_tok, http_client=client)
    assert exc_conn.value.code == "fetcher_unreachable"

    # 7. Health probe states (never leak internal URL or token)
    h_unconf = await probe_wps_fetcher_health(fetcher_url="")
    assert h_unconf["status"] == "unconfigured" and h_unconf["configured"] is False

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={"ok": True, "browser_ready": True}))
    ) as client:
        h_ready = await probe_wps_fetcher_health(fetcher_url="http://wps-fetcher.internal:8090", http_client=client)
    assert h_ready == {"configured": True, "reachable": True, "browser_ready": True, "status": "ready", "detail": "抓取服务就绪"}

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(lambda _r: httpx.Response(200, json={"ok": True, "browser_ready": False}))
    ) as client:
        h_deg = await probe_wps_fetcher_health(fetcher_url="http://wps-fetcher.internal:8090", http_client=client)
    assert h_deg["status"] == "degraded" and "wps-fetcher.internal" not in h_deg["detail"]

    async with httpx.AsyncClient(transport=httpx.MockTransport(conn_err_handler)) as client:
        h_unreach = await probe_wps_fetcher_health(fetcher_url="http://wps-fetcher.internal:8090", http_client=client)
    assert h_unreach["status"] == "unreachable" and "wps-fetcher.internal" not in h_unreach["detail"]

    # 8. GET /api/v2/settings/arch-release-sync exposes fetcher_status
    app_cfg = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-fetcher-status-secret-2026-ab",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'status.db'}",
    )
    app = create_app(settings=app_cfg, start_schedulers=False)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
            r_def = await c.get("/api/v2/settings/arch-release-sync")
            assert r_def.status_code == 200
            assert r_def.json()["fetcher_status"]["status"] == "unconfigured"

            async def stub_probe() -> dict[str, Any]:
                return {"configured": True, "reachable": True, "browser_ready": True, "status": "ready", "detail": "抓取服务就绪"}

            app.state.arch_wps_health_probe = stub_probe
            r_ok = await c.get("/api/v2/settings/arch-release-sync")
            assert r_ok.status_code == 200
            assert r_ok.json()["fetcher_status"]["status"] == "ready"


async def test_failed_wps_sync_rolls_back_tasks_before_recording_failure(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    from app.domains.architecture import release_sync

    cfg = Settings(APP_DATA_DIR=tmp_path, DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'batch.db'}", REDIS_URL="")
    app = create_app(settings=cfg, start_schedulers=False)
    data = _build_release_xlsx([_row(system_name="System A"), _row(system_name="System B")])
    fetch = AsyncMock(return_value=WpsFetchResult(content=data, file_name="test.xlsx", size=len(data), sha256="x", logged_in=True))
    owners = AsyncMock(side_effect=[{"usernames": ["new"], "emails": ["new@example.com"]}, RuntimeError("second system failed")])
    monkeypatch.setattr(release_sync, "resolve_owners_for_task", owners)
    notify = AsyncMock()
    monkeypatch.setattr(release_sync, "_send_task_mail_internal", notify)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as db:
            db.add(ArchSystem(id="a", name="System A", code="a", owner_username="editor"))
            await db.commit()
            result = await release_sync.run_release_sync_from_wps(
                db, source="wps_scheduled", triggered_by="scheduler", settings=cfg, secret_box=app.state.secret_box,
                wps_fetcher_fn=fetch, target_date="2026-12-09",
            )
            assert not result["ok"]
        async with app.state.db.session_factory() as db:
            assert (await db.execute(select(ArchReleaseBatch.status))).scalars().all() == ["failed"]
            assert (await db.execute(select(ArchReleaseTask))).scalars().all() == []
            assert (await db.get(ArchSystem, "a")).collaborators == []
        notify.assert_not_called()
