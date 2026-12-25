"""End-to-end tests for 企业 IM business statistics domain (ES metrics + Gateway 企业 IM relay + scheduler)."""
from __future__ import annotations

from datetime import datetime
import json
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx
import pytest

from app.config import Settings
from app.db.models import Datasource, ElastAlertTarget, User
from app.auth.service import hash_password
from app.main import create_app


def _make_settings(tmp_path: Path, *, auth_disabled: bool = True) -> Settings:
    return Settings(
        app_env="development",
        app_auth_disabled=auth_disabled,
        app_secret_key="unit-test-secret-key-for-im-stats-2026",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'im_stats.db'}",
        redis_url="",
        app_data_dir=str(tmp_path / "data"),
    )


async def _seed_infra(app: Any) -> None:
    box = app.state.secret_box
    async with app.state.db.session_factory() as db:
        db.add(
            Datasource(
                id="es_main",
                name="主业务 ES 集群",
                kind="elasticsearch",
                endpoint="http://es-main.mock.local:9200",
                username="es_ro",
                encrypted_secret=box.encrypt("MainEsSecret999"),
                options={"verify_tls": False, "timeout": 15},
                enabled=True,
            )
        )
        db.add(
            Datasource(
                id="es_legacy",
                name="历史 ES 集群",
                kind="elasticsearch",
                endpoint="http://es-legacy.mock.local:9200",
                username="es_old",
                encrypted_secret=box.encrypt("LegacyEsSecret888"),
                options={"verify_tls": False, "timeout": 15},
                enabled=True,
            )
        )
        db.add(
            ElastAlertTarget(
                id="gw_prod",
                name="生产 ElastAlert 网关",
                env="prod",
                gateway_url="http://gw-prod.mock.local:9100",
                verify_tls=False,
                encrypted_token=box.encrypt("unit-test-gateway-token-123456"),
                status="online",
                enabled=True,
            )
        )
        await db.commit()


@pytest.mark.asyncio
async def test_im_stats_presets_preview_gateway_relay_and_scheduler(tmp_path: Path) -> None:
    es_hits: list[tuple[str, str]] = []
    gw_pushes: list[dict[str, Any]] = []

    def _mock_es(req: httpx.Request) -> httpx.Response:
        host = req.url.host or ""
        path = req.url.path
        es_hits.append((host, path))
        body = json.loads(req.content.decode("utf-8")) if req.content else {}

        if path.endswith("/_count"):
            if "archive-svc" in path:
                assert host == "es-legacy.mock.local"
                return httpx.Response(200, json={"count": 321})
            return httpx.Response(200, json={"count": 1200})

        # Simulate ES6 rejecting calendar_interval on verify-svc index and falling back to interval
        aggs = body.get("aggs") or {}
        if "by_second" in aggs:
            dh = aggs["by_second"]["date_histogram"]
            if "verify-svc" in path and "calendar_interval" in dh:
                return httpx.Response(400, json={"error": {"type": "parsing_exception", "reason": "unknown calendar_interval"}})
            return httpx.Response(
                200,
                json={
                    "aggregations": {
                        "max_tps": {"value": 45, "keys": ["2026-12-06T10:15:30.000+08:00"]},
                    }
                },
            )
        if "total" in aggs and "success" in aggs:
            return httpx.Response(
                200,
                json={"aggregations": {"total": {"value": 200}, "success": {"count": {"value": 197}}}},
            )
        if "dim_0" in aggs:
            return httpx.Response(
                200,
                json={
                    "aggregations": {
                        "dim_0": {"buckets": [{"key": "主渠道App", "doc_count": 880}]},
                        "dim_1": {"buckets": [{"key": "示范商户A", "doc_count": 420}]},
                    }
                },
            )
        return httpx.Response(200, json={"aggregations": {}})

    def _mock_gw(req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/im/notify"
        payload = json.loads(req.content.decode("utf-8"))
        gw_pushes.append(payload)
        return httpx.Response(200, text='{"code":"0","msg":"发送成功"}')

    app = create_app(
        settings=_make_settings(tmp_path),
        elastalert_es_transport=httpx.MockTransport(_mock_es),
        elastalert_gateway_transport=httpx.MockTransport(_mock_gw),
        start_schedulers=False,
    )
    await app.state.db.init_schema()
    await _seed_infra(app)

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as client:
        # 1. Meta exposes sanitized datasources, gateways & built-in presets (zero credentials)
        meta = (await client.get("/api/v2/im-stats/meta")).json()
        assert len(meta["datasources"]) == 2
        assert len(meta["gateway_targets"]) == 1
        assert len(meta["presets"]) >= 5
        assert "MainEsSecret999" not in json.dumps(meta)

        # 2. Import 3 diverse presets: grouped_compact, grouped_numbered (dual ES), dimension
        imp = await client.post(
            "/api/v2/im-stats/presets/import",
            json={
                "preset_keys": ["exec_summary", "promo_campaign", "promo_dimension"],
                "default_datasource_id": "es_main",
                "secondary_datasource_id": "es_legacy",
                "gateway_target_id": "gw_prod",
                "receivers": "ops_a, ops_b",
            },
        )
        assert imp.status_code == 200, imp.text
        assert set(imp.json()["created"]) == {"订单中心", "营销活动", "营销活动维度"}

        jobs = (await client.get("/api/v2/im-stats/jobs")).json()
        by_name = {j["name"]: j for j in jobs}
        promo_campaign_job = by_name["营销活动"]
        dim_job = by_name["营销活动维度"]
        # Secondary cluster wired automatically on 归档同步
        bsbt_metrics = [m for m in promo_campaign_job["metrics"] if "归档同步" in m["group"]]
        assert bsbt_metrics and all(m["datasource_id"] == "es_legacy" for m in bsbt_metrics)

        # 3. Preview dual-cluster numbered report + dimension report
        prev_promo_campaign = await client.post(
            f"/api/v2/im-stats/jobs/{promo_campaign_job['id']}/preview",
            json={"target_date": "2026-12-06"},
        )
        assert prev_promo_campaign.status_code == 200, prev_promo_campaign.text
        pdata = prev_promo_campaign.json()
        assert pdata["error_count"] == 0
        assert "【营销活动统计】2026-12-06数据统计" in pdata["rendered_text"]
        assert "3、归档同步" in pdata["rendered_text"]
        assert "账单归档: 321 成功率:98.50% TPS:45 10:15:30" in pdata["rendered_text"]
        assert any(host == "es-legacy.mock.local" for host, _ in es_hits)

        prev_dim = await client.post(
            f"/api/v2/im-stats/jobs/{dim_job['id']}/preview",
            json={"target_date": "2026-12-06"},
        )
        assert prev_dim.status_code == 200
        assert "按渠道维度\n主渠道App\n报名:880" in prev_dim.json()["rendered_text"]
        assert "-示范商户A\n报名:420" in prev_dim.json()["rendered_text"]

        # 4. Manual dispatch relays via Gateway /im/notify with prepend_timestamp=False
        run_r = await client.post(
            f"/api/v2/im-stats/jobs/{promo_campaign_job['id']}/run",
            json={"override_receivers": "test_ops", "target_date": "2026-12-06"},
        )
        assert run_r.status_code == 200, run_r.text
        assert len(gw_pushes) == 1
        assert gw_pushes[0]["notify"] == "test_ops"
        assert gw_pushes[0]["prepend_timestamp"] is False
        assert gw_pushes[0]["description"].startswith("【营销活动统计】2026-12-06数据统计")

        # 5. Enable schedule & set system_name on 营销活动 and verify idempotent scheduler tick_once
        upd_payload = {
            **promo_campaign_job,
            "system_name": "营销活动系统",
            "title_template": "【{system_name}·{name}】{date}数据统计",
            "enabled": True,
            "schedule_time": "08:00",
        }
        r_upd = await client.put(f"/api/v2/im-stats/jobs/{promo_campaign_job['id']}", json=upd_payload)
        assert r_upd.status_code == 200, r_upd.text
        assert r_upd.json()["system_name"] == "营销活动系统"

        prev_sys = await client.post(
            f"/api/v2/im-stats/jobs/{promo_campaign_job['id']}/preview",
            json={"target_date": "2026-12-06"},
        )
        assert prev_sys.status_code == 200
        assert "【营销活动系统·营销活动】2026-12-06数据统计" in prev_sys.json()["rendered_text"]

        tz = ZoneInfo("Asia/Shanghai")
        tick_time = datetime(2026, 12, 7, 8, 5, tzinfo=tz)
        res1 = await app.state.im_stats_scheduler.tick_once(now=tick_time)
        assert res1["triggered_count"] == 1
        assert len(gw_pushes) == 2
        assert gw_pushes[1]["notify"] == "ops_a,ops_b"

        # Second tick in same period must be skipped (idempotent)
        res2 = await app.state.im_stats_scheduler.tick_once(now=tick_time)
        assert res2["triggered_count"] == 0
        assert len(gw_pushes) == 2

        # 6. Logs endpoint returns both manual & scheduled records
        logs = (await client.get(f"/api/v2/im-stats/logs?job_id={promo_campaign_job['id']}")).json()
        assert len(logs) == 2
        assert {lg["trigger_mode"] for lg in logs} == {"manual", "scheduled"}

    await app.state.db.close()


@pytest.mark.asyncio
async def test_im_stats_rbac_and_validation_guards(tmp_path: Path) -> None:
    app = create_app(settings=_make_settings(tmp_path, auth_disabled=False), start_schedulers=False)
    await app.state.db.init_schema()
    async with app.state.db.session_factory() as db:
        db.add(
            User(
                username="viewer1",
                display_name="Viewer",
                password_hash=hash_password("ViewerPass123!"),
                role="viewer",
                permissions=["im_stats:read"],
                auth_source="local",
                is_active=True,
            )
        )
        db.add(
            User(
                username="mgr1",
                display_name="Manager",
                password_hash=hash_password("MgrPass123!"),
                role="operator",
                permissions=["im_stats:read", "im_stats:manage"],
                auth_source="local",
                is_active=True,
            )
        )
        await db.commit()

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as client:
        # Unauthenticated blocked
        assert (await client.get("/api/v2/im-stats/jobs")).status_code == 401

        # Viewer can read meta/jobs, blocked from creating
        login_v = await client.post("/api/v2/auth/login", json={"username": "viewer1", "password": "ViewerPass123!"})
        csrf_v = login_v.json()["csrf_token"]
        assert (await client.get("/api/v2/im-stats/meta")).status_code == 200
        r_forbid = await client.post(
            "/api/v2/im-stats/jobs",
            headers={"x-csrf-token": csrf_v},
            json={"name": "test", "metrics": [{"name": "m1", "index": "app-*", "query": "message: ok"}]},
        )
        assert r_forbid.status_code == 403

        # Manager hits 422 on unsafe ES index path injection
        login_m = await client.post("/api/v2/auth/login", json={"username": "mgr1", "password": "MgrPass123!"})
        csrf_m = login_m.json()["csrf_token"]
        r_bad_idx = await client.post(
            "/api/v2/im-stats/jobs",
            headers={"x-csrf-token": csrf_m},
            json={"name": "bad", "metrics": [{"name": "m1", "index": "../_cluster", "query": "message: ok"}]},
        )
        assert r_bad_idx.status_code == 422

    await app.state.db.close()


async def test_scheduler_isolates_bad_targets_and_caps_retries(tmp_path, monkeypatch):
    from unittest.mock import AsyncMock

    from sqlalchemy import select

    from app.db.models import ReportDispatchLog, ImStatJob
    from app.domains.im_stats import service

    cfg = Settings(APP_DATA_DIR=tmp_path, DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'jobs.db'}", REDIS_URL="")
    app = create_app(settings=cfg, start_schedulers=False)
    notify = AsyncMock(return_value={"ok": True})
    monkeypatch.setattr(service, "preview_stat_job", AsyncMock(return_value={
        "rendered_text": "ok", "metric_count": 1, "error_count": 0, "date_label": "today",
    }))
    monkeypatch.setattr(service, "build_gateway_client", lambda *args, **kwargs: type("Gateway", (), {"send_im_notify": notify})())
    async with app.router.lifespan_context(app):
        await _seed_infra(app)
        async with app.state.db.session_factory() as db:
            for target in ("missing", "gw_prod"):
                db.add(ImStatJob(id=target, name=target, enabled=True, gateway_target_id=target, receivers=["test"]))
            await db.commit()
        scheduler = app.state.im_stats_scheduler
        now = datetime(2026, 12, 7, 8, 5, tzinfo=ZoneInfo("Asia/Shanghai"))
        results = [await scheduler.tick_once(now=now) for _ in range(4)]
        assert [r["triggered_count"] for r in results] == [2, 1, 1, 0]
        notify.assert_awaited_once()
        async with app.state.db.session_factory() as db:
            states = (await db.execute(select(ReportDispatchLog.status))).scalars().all()
            assert sorted(states) == ["failed", "failed", "failed", "sent"]
