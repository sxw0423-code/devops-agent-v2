"""Tests for shared SMTP mailer and ElastAlert weekly email report (aggregation, HTML escaping, idempotent scheduler)."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

from app.config import Settings
from app.db.models import ElastAlertRule, ElastAlertRuleDailyStat, ElastAlertTarget, ReportDispatchLog
from app.domains.elastalert.weekly_report import (
    REPORT_TYPE,
    compute_last_full_week,
    compute_next_run_iso,
    should_trigger_scheduled_run,
)
from app.main import create_app


def test_compute_last_full_week_and_schedule_window() -> None:
    tz = ZoneInfo("Asia/Shanghai")
    # 2026-11-30 is Monday
    mon_morning = datetime(2026, 11, 30, 9, 5, tzinfo=tz)
    win = compute_last_full_week(now=mon_morning, tz_name="Asia/Shanghai")
    assert win["start_date"] == "2026-11-23"
    assert win["end_date"] == "2026-11-29"
    assert win["prev_start_date"] == "2026-11-16"
    assert win["prev_end_date"] == "2026-11-22"
    assert win["period_key"] == "2026-W48"
    assert "2026-11-30" not in win["week_dates"]

    cfg = {
        "enabled": True,
        "weekday": 0,
        "send_time": "09:00",
        "timezone": "Asia/Shanghai",
        "recipients": ["ops@example.com"],
    }
    due, pkey = should_trigger_scheduled_run(cfg, now=mon_morning)
    assert due is True and pkey == "2026-W48"

    # Before 09:00 -> not due
    assert should_trigger_scheduled_run(cfg, now=datetime(2026, 11, 30, 8, 59, tzinfo=tz))[0] is False
    # After 6h grace window -> not due
    assert should_trigger_scheduled_run(cfg, now=datetime(2026, 11, 30, 15, 1, tzinfo=tz))[0] is False
    # Tuesday -> not due
    assert should_trigger_scheduled_run(cfg, now=datetime(2026, 12, 1, 9, 5, tzinfo=tz))[0] is False

    next_iso = compute_next_run_iso(cfg, now=mon_morning)
    assert next_iso is not None and next_iso.startswith("2026-12-07T09:00:00")


@pytest.mark.asyncio
async def test_smtp_settings_and_test_email_redaction(tmp_path: Path) -> None:
    sent_mails: list[dict[str, Any]] = []

    def fake_sender(**kwargs: Any) -> None:
        sent_mails.append(kwargs)

    settings = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-secret-key-for-weekly-report-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'smtp.db'}",
    )
    app = create_app(settings=settings, mail_sender=fake_sender, start_schedulers=False)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            r0 = await client.get("/api/v2/settings/smtp")
            assert r0.status_code == 200
            assert r0.json()["configured"] is False
            assert "password" not in r0.json()

            # Invalid from_email rejected
            bad = await client.put("/api/v2/settings/smtp", json={"host": "smtp.internal", "from_email": "not-an-email"})
            assert bad.status_code == 422

            # Save encrypted SMTP config
            r1 = await client.put(
                "/api/v2/settings/smtp",
                json={
                    "host": "smtp.internal.local",
                    "port": 587,
                    "security": "starttls",
                    "username": "ops-bot@example.com",
                    "password": "SuperSecretSmtpPassword!",
                    "from_email": "ops-bot@example.com",
                    "from_name": "Ops Weekly Bot",
                },
            )
            assert r1.status_code == 200
            body = r1.json()
            assert body["configured"] is True
            assert body["has_password"] is True
            assert "SuperSecretSmtpPassword!" not in str(body)

            # Test mail dispatch
            r2 = await client.post("/api/v2/settings/smtp/test", json={"to_email": "alice@example.com"})
            assert r2.status_code == 200
            assert len(sent_mails) == 1
            assert sent_mails[0]["to_emails"] == ["alice@example.com"]
            assert sent_mails[0]["cfg"]["password"] == "SuperSecretSmtpPassword!"


@pytest.mark.asyncio
async def test_weekly_report_preview_send_and_multiworker_idempotency(tmp_path: Path) -> None:
    sent_mails: list[dict[str, Any]] = []

    async def fake_sender(**kwargs: Any) -> None:
        sent_mails.append(kwargs)

    settings = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-secret-key-for-weekly-report-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'weekly.db'}",
    )
    app = create_app(settings=settings, mail_sender=fake_sender, start_schedulers=False)
    tz = ZoneInfo("Asia/Shanghai")
    # Pick current real week so /preview matches seeded stats; also test scheduler with deterministic Monday
    now_win = compute_last_full_week(tz_name="Asia/Shanghai")

    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add(ElastAlertTarget(id="prod-ea", name="生产主告警集群", env="prod", gateway_url="http://127.0.0.1:19100", encrypted_token=""))
            await sess.flush()
            sess.add(ElastAlertRule(
                id="r1", target_id="prod-ea", normalized_path="pay/timeout.yaml", sha256="a1",
                team="支付团队", system="交易核心", module="gateway", rule_name="pay_timeout",
                rule_type="frequency", index_pattern="pay-*",
                redacted_yaml="name: pay_timeout\nalert_subject: '<script>alert(1)</script>支付超时'\nalertmanager_labels:\n  notify: alice,bob\n",
            ))
            sess.add(ElastAlertRule(
                id="r2", target_id="prod-ea", normalized_path="order/idle.yaml", sha256="a2",
                team="订单团队", system="订单中心", module="api", rule_name="order_idle",
                rule_type="frequency", index_pattern="order-*",
                redacted_yaml="name: order_idle\nalertmanager_labels:\n  notify: bob,carol\n",
            ))
            # Seed last week & previous week stats
            sess.add(ElastAlertRuleDailyStat(
                id="s1", target_id="prod-ea", rule_name="pay_timeout", stat_date=now_win["week_dates"][0],
                trigger_count=15, sent_count=12, error_count=2,
            ))
            sess.add(ElastAlertRuleDailyStat(
                id="s2", target_id="prod-ea", rule_name="pay_timeout", stat_date=now_win["week_dates"][3],
                trigger_count=10, sent_count=8, error_count=0,
            ))
            sess.add(ElastAlertRuleDailyStat(
                id="s0", target_id="prod-ea", rule_name="pay_timeout", stat_date=now_win["prev_week_dates"][0],
                trigger_count=10, sent_count=10, error_count=0,
            ))
            await sess.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            # Configure SMTP + weekly report
            await client.put("/api/v2/settings/smtp", json={
                "host": "smtp.internal.local", "port": 587, "security": "starttls",
                "from_email": "ops@example.com",
            })
            # Enabling scheduled report without recipients must be rejected (422)
            bad_cfg = await client.put("/api/v2/elastalert/weekly-report/config", json={
                "enabled": True, "recipients": [], "cc": ["lead@example.com"],
                "sync_before_send": False, "include_ai_summary": False,
            })
            assert bad_cfg.status_code == 422

            # Reject invalid platform_base_url (XSS/non-http scheme)
            bad_url = await client.put("/api/v2/elastalert/weekly-report/config", json={
                "enabled": False, "recipients": ["team-a@example.com"],
                "platform_base_url": "javascript:alert(1)",
            })
            assert bad_url.status_code == 422

            # Deduplicates case-insensitive recipients when saving valid config
            cfg_res = await client.put("/api/v2/elastalert/weekly-report/config", json={
                "enabled": True, "weekday": 0, "send_time": "09:00", "timezone": "Asia/Shanghai",
                "recipients": ["team-a@example.com", "team-b@example.com", "TEAM-A@example.com"],
                "cc": ["lead@example.com"],
                "platform_base_url": "https://ops.example.com/devops/",
                "sync_before_send": False, "include_ai_summary": False,
            })
            assert cfg_res.status_code == 200
            assert cfg_res.json()["smtp_configured"] is True
            assert cfg_res.json()["config"]["recipients"] == ["team-a@example.com", "team-b@example.com"]
            assert cfg_res.json()["config"]["platform_base_url"] == "https://ops.example.com/devops"

            # Preview checks aggregation + HTML escaping + system breakdown + rule deep-link + no daily table
            prev = await client.post("/api/v2/elastalert/weekly-report/preview", json={"sync_before_send": False})
            assert prev.status_code == 200
            pdata = prev.json()
            assert pdata["report"]["total_sent"] == 20
            assert pdata["report"]["prev_total_sent"] == 10
            assert pdata["report"]["sent_wow_pct"] == 100.0
            assert pdata["report"]["total_errors"] == 2
            assert pdata["report"]["active_rules_count"] == 1
            assert pdata["report"]["silent_rules_count"] == 1
            assert "by_team" not in pdata["report"]
            assert pdata["report"]["by_system"][0]["system"] == "交易核心"
            assert pdata["report"]["by_system"][0]["sent_count"] == 20
            assert pdata["report"]["top_rules"][0]["rule_id"] == "r1"
            assert pdata["report"]["top_rules"][0]["rule_url"] == "https://ops.example.com/devops/elastalert?rule=r1"
            assert "<script>alert(1)</script>" not in pdata["html"]
            assert "&lt;script&gt;alert(1)&lt;/script&gt;" in pdata["html"]
            assert "发送异常规则" not in pdata["html"]
            assert "发送失败数" not in pdata["html"]
            assert "失败数" not in pdata["html"]
            assert "按团队分布汇总" not in pdata["html"]
            assert "按系统分布汇总" in pdata["html"]
            assert "<th align='right' style='padding:6px 10px'>发送</th>" not in pdata["html"]
            assert "<th align='right' style='padding:6px 10px'>触发</th>" not in pdata["html"]
            assert "href='https://ops.example.com/devops/elastalert?rule=r1'" in pdata["html"]
            assert "按系统分布汇总：" in pdata["text"]
            assert "https://ops.example.com/devops/elastalert?rule=r1" in pdata["text"]
            assert "异常" not in pdata["subject"]
            assert "data:image/png;base64," in pdata["html"]

            # Test send delivers only to specified test recipient without CC
            test_res = await client.post("/api/v2/elastalert/weekly-report/send-now", json={
                "recipients": ["qa@example.com"], "is_test": True,
                "sync_before_send": False, "include_ai_summary": False,
            })
            assert test_res.status_code == 200 and test_res.json()["log"]["trigger_mode"] == "test"
            assert sent_mails[-1]["to_emails"] == ["qa@example.com"] and sent_mails[-1]["cc_emails"] == []

            # Manual send-now (passes saved recipients + CC + CID line chart PNG inline image)
            send_res = await client.post("/api/v2/elastalert/weekly-report/send-now", json={"sync_before_send": False, "include_ai_summary": False})
            assert send_res.status_code == 200
            assert send_res.json()["log"]["status"] == "sent" and send_res.json()["log"]["trigger_mode"] == "manual"
            assert sent_mails[-1]["to_emails"] == ["team-a@example.com", "team-b@example.com"]
            assert sent_mails[-1]["cc_emails"] == ["lead@example.com"]
            assert "cid:weekly_trend_chart" in sent_mails[-1]["html_body"]
            assert "weekly_trend_chart" in (sent_mails[-1].get("inline_images") or {})

            # Scheduled multi-worker race simulation on Monday 09:05 -> only 1 scheduled email sent
            mon_now = datetime(2026, 11, 30, 9, 5, tzinfo=tz)
            period = compute_last_full_week(mon_now)["period_key"]
            async with app.state.db.session_factory() as db:
                running = ReportDispatchLog(
                    report_type=REPORT_TYPE, period_key=period, dedup_key=f"{REPORT_TYPE}:{period}",
                    created_at=mon_now.astimezone(UTC),
                )
                db.add(running)
                await db.commit()
                assert (await app.state.weekly_report_scheduler.tick_once(now=mon_now))["reason"] == "already_running"
                running.created_at -= timedelta(minutes=31)
                await db.commit()
            r_a, r_b = await asyncio.gather(
                app.state.weekly_report_scheduler.tick_once(now=mon_now),
                app.state.weekly_report_scheduler.tick_once(now=mon_now),
            )
            assert sum(1 for r in (r_a, r_b) if r.get("triggered")) == 1
            # Third tick same Monday morning -> skipped as already_sent
            r_c = await app.state.weekly_report_scheduler.tick_once(now=mon_now)
            assert r_c["triggered"] is False
            assert r_c["reason"] == "already_sent"
            assert len(sent_mails) == 3  # 1 test + 1 manual + 1 scheduled

            logs_res = await client.get("/api/v2/elastalert/weekly-report/logs")
            assert logs_res.status_code == 200
            assert len(logs_res.json()) == 4
            async with app.state.db.session_factory() as db:
                stale = await db.get(ReportDispatchLog, running.id)
                assert stale.status == "failed" and stale.dedup_key is None

            # Send 5 more manual reports -> total 7 dispatches, pruned to newest 5 in DB & API
            for idx in range(5):
                extra = await client.post("/api/v2/elastalert/weekly-report/send-now", json={"recipients": [f"u{idx}@example.com"]})
                assert extra.status_code == 200
            logs_after = await client.get("/api/v2/elastalert/weekly-report/logs")
            assert logs_after.status_code == 200
            rows = logs_after.json()
            assert len(rows) == 5
            assert rows[0]["recipients"] == ["u4@example.com"]
            from sqlalchemy import func, select
            async with app.state.db.session_factory() as sess:
                total_in_db = (await sess.execute(select(func.count(ReportDispatchLog.id)))).scalar_one()
            assert total_in_db == 5


def test_build_email_message_sets_rfc5322_headers() -> None:
    from app.domains.elastalert.trend_chart import render_daily_trend_png
    from app.infra.mailer import build_email_message

    png = render_daily_trend_png([
        {"date": "2026-11-23", "sent": 12},
        {"date": "2026-11-24", "sent": 25},
        {"date": "2026-11-25", "sent": 8},
    ])
    assert png.startswith(b"\x89PNG\r\n\x1a\n")

    msg = build_email_message(
        from_email="123456@qq.com",
        from_name="DevOps Agent",
        to_emails=["123456@qq.com"],
        cc_emails=["lead@example.com"],
        subject="Test Subject",
        html_body="<p>hello <img src='cid:weekly_trend_chart'></p>",
        text_body="hello",
        inline_images={"weekly_trend_chart": (png, "image/png")},
    )
    assert msg["Date"]
    assert msg["Message-ID"] and msg["Message-ID"].endswith("@qq.com>")
    assert "123456@qq.com" in msg["From"]
    assert msg["To"] == "123456@qq.com"
    assert msg["Cc"] == "lead@example.com"
    assert msg["Subject"] == "Test Subject"
    raw = msg.as_bytes()
    assert b"Content-ID: <weekly_trend_chart>" in raw
    payloads = msg.get_payload()
    assert isinstance(payloads, list) and len(payloads) == 2
    assert payloads[0].get_content_type() == "text/plain"
    assert payloads[1].get_content_type() == "multipart/related"


@pytest.mark.asyncio
async def test_weekly_report_ai_summary_preview_send_and_fallbacks(tmp_path: Path) -> None:
    from app.agent_sdk.llm import LLMStreamChunk

    calls: list[dict[str, Any]] = []
    sent_mails: list[dict[str, Any]] = []

    class StrictMockLLM:
        async def stream_chat(
            self,
            *,
            profile: dict[str, Any],
            messages: list[dict[str, Any]],
            tools: list[dict[str, Any]] | None = None,
        ):
            calls.append({"profile": dict(profile), "messages": messages, "tools": tools})
            yield LLMStreamChunk(kind="thought", text="内部推理不应出现在点评中")
            yield LLMStreamChunk(kind="content", text="上周共发送 12 条告警，")
            yield LLMStreamChunk(kind="content", text="建议优先收敛 <pay_timeout> 规则阈值。")
            yield LLMStreamChunk(kind="done", finish_reason="stop")

    async def fake_sender(**kwargs: Any) -> None:
        sent_mails.append(kwargs)

    # 1. Reasoning-only fallback + strict stream_chat signature + HTML/text rendering
    settings = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-secret-key-for-weekly-report-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'weekly_ai.db'}",
        llm_fast_base_url="",
        llm_fast_model="",
        llm_reasoning_base_url="http://llm.local/v1",
        llm_reasoning_model="reasoning-v1",
    )
    app = create_app(settings=settings, llm_client=StrictMockLLM(), mail_sender=fake_sender, start_schedulers=False)
    now_win = compute_last_full_week(tz_name="Asia/Shanghai")

    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add(ElastAlertTarget(id="ea-ai", name="主集群", env="prod", gateway_url="http://127.0.0.1:19100", encrypted_token=""))
            await sess.flush()
            sess.add(ElastAlertRuleDailyStat(
                id="st-ai", target_id="ea-ai", rule_name="pay_timeout", stat_date=now_win["week_dates"][0],
                trigger_count=15, sent_count=12, error_count=0,
            ))
            await sess.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            await client.put("/api/v2/settings/smtp", json={
                "host": "smtp.internal.local", "port": 587, "security": "starttls", "from_email": "ops@example.com",
            })
            prev = await client.post("/api/v2/elastalert/weekly-report/preview", json={
                "sync_before_send": False, "include_ai_summary": True,
            })
            assert prev.status_code == 200
            body = prev.json()
            assert len(calls) == 1
            assert calls[0]["profile"]["model"] == "reasoning-v1"
            assert body["report"]["ai_summary"] == "上周共发送 12 条告警，建议优先收敛 <pay_timeout> 规则阈值。"
            assert body["report"]["ai_summary_note"] == ""
            assert "内部推理" not in body["report"]["ai_summary"]
            assert "AI 周报点评：" in body["html"]
            assert "&lt;pay_timeout&gt;" in body["html"]
            assert "智能点评：上周共发送 12 条告警" in body["text"]

            # send-now with include_ai_summary=True embeds AI summary into sent mail
            sent = await client.post("/api/v2/elastalert/weekly-report/send-now", json={
                "recipients": ["ops@example.com"], "sync_before_send": False, "include_ai_summary": True,
            })
            assert sent.status_code == 200
            assert "AI 周报点评：" in sent_mails[-1]["html_body"]
            assert "智能点评：" in sent_mails[-1]["text_body"]

    # 2. Unconfigured LLM returns readable ai_summary_note without failing preview
    empty_settings = Settings(
        app_env="development",
        app_auth_disabled=True,
        app_data_dir=tmp_path,
        app_secret_key="test-secret-key-for-weekly-report-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'weekly_ai_empty.db'}",
        llm_fast_base_url="",
        llm_fast_model="",
        llm_reasoning_base_url="",
        llm_reasoning_model="",
    )
    app_empty = create_app(settings=empty_settings, llm_client=StrictMockLLM(), start_schedulers=False)
    async with app_empty.router.lifespan_context(app_empty):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app_empty), base_url="http://test") as client:
            prev_empty = await client.post("/api/v2/elastalert/weekly-report/preview", json={
                "sync_before_send": False, "include_ai_summary": True,
            })
            assert prev_empty.status_code == 200
            rep = prev_empty.json()["report"]
            assert rep["ai_summary"] == ""
            assert "未配置可用 LLM 模型" in rep["ai_summary_note"]


def test_weekly_report_thousand_separators(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.domains.elastalert import trend_chart
    from app.domains.elastalert.weekly_report import (
        build_weekly_subject,
        render_weekly_report_html,
        render_weekly_report_text,
    )

    report: dict[str, Any] = {
        "period_key": "2026-W48",
        "timezone": "Asia/Shanghai",
        "start_date": "2026-11-23",
        "end_date": "2026-11-29",
        "target_names": ["生产集群"],
        "total_sent": 12345,
        "prev_total_sent": 900,
        "sent_wow_pct": 1271.7,
        "total_triggers": 23456,
        "prev_total_triggers": 1000,
        "triggers_wow_pct": 2245.6,
        "total_errors": 0,
        "total_rules": 1500,
        "active_rules_count": 1020,
        "silent_rules_count": 480,
        "daily_trend": [
            {"date": "2026-11-23", "weekday": "周一", "sent": 1500, "triggers": 2500, "errors": 0},
            {"date": "2026-11-24", "weekday": "周二", "sent": 10845, "triggers": 20956, "errors": 0},
        ],
        "top_rules": [
            {
                "rule_id": "r1",
                "rule_url": "https://ops.example.com/elastalert?rule=r1",
                "rule_name": "pay_timeout",
                "alert_subject": "支付超时",
                "system": "交易核心",
                "sent_count": 10234,
                "share_pct": 82.9,
                "wow_pct": 1150.2,
            }
        ],
        "by_system": [
            {
                "system": "交易核心",
                "active_rules": 1020,
                "sent_count": 12345,
                "share_pct": 100.0,
            }
        ],
        "sync_warnings": [],
        "ai_summary": "",
    }

    subject = build_weekly_subject(report)
    assert "共发送 12,345 条" in subject

    text_body = render_weekly_report_text(report)
    assert "上周发送总数：12,345（较上上周 +1,271.7%）" in text_body
    assert "上周触发总数：23,456（较上上周 +2,245.6%）" in text_body
    assert "活跃/总规则：1,020 / 1,500（静默 480 条）" in text_body
    assert "发送 1,500 / 触发 2,500" in text_body
    assert "发送 10,845 / 触发 20,956" in text_body
    assert "发送 10,234 (82.9%)" in text_body
    assert "活跃规则 1,020 条，发送 12,345 (100.0%)" in text_body

    html_body = render_weekly_report_html(report)
    assert ">12,345<" in html_body
    assert ">23,456<" in html_body
    assert ">1,020 / 1,500<" in html_body
    assert ">10,234<" in html_body
    assert ">1,020<" in html_body
    assert "12,345 (100.0%)" in html_body
    assert "较上上周 +1,271.7%" in html_body
    assert "较上上周 +1,150.2%" in html_body

    drawn: list[str] = []
    orig_draw_text = trend_chart._Canvas.draw_text

    def spy_draw_text(self: Any, text: str, *args: Any, **kwargs: Any) -> None:
        drawn.append(str(text))
        orig_draw_text(self, text, *args, **kwargs)

    monkeypatch.setattr(trend_chart._Canvas, "draw_text", spy_draw_text)
    png = trend_chart.render_daily_trend_png(report["daily_trend"])
    assert png.startswith(b"\x89PNG\r\n\x1a\n")
    assert "1,500" in drawn
    assert "10,845" in drawn
    assert "12,000" in drawn
