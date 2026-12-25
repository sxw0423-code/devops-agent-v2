"""Tests for architecture deployment domain: 17-sheet import, consumable pool, dual-mode canvas, versioning, diff, rollback, and RBAC."""
from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import httpx
from openpyxl import load_workbook

from app.config import Settings
from app.db.models import User
from app.domains.architecture.excel_parser import build_template_workbook, parse_workbook_bytes
from app.infra.crypto import hash_password
from app.main import create_app


def _build_synthetic_xlsx(
    *,
    hosts: list[dict[str, Any]] | None = None,
    mysql: list[dict[str, Any]] | None = None,
    redis: list[dict[str, Any]] | None = None,
    nfs: list[dict[str, Any]] | None = None,
) -> bytes:
    raw = build_template_workbook()
    wb = load_workbook(io.BytesIO(raw))
    if hosts is not None:
        ws = wb["x86"]
        for h in hosts:
            ws.append([
                h["ciid"], h["host_name"], h.get("is_xc", "是"), h.get("manage_ip", "10.99.1.1"),
                h["service_ip"], "", "", h.get("sub_system", "订单核心"), "CL-01", "",
                "测试业务系统", "pm-01", h.get("setmeal", "8C16G"), "测试中心", "一区",
                "appuser", "30G", "10G", "2026-01-01 00:00:00",
            ])
    if mysql is not None:
        ws = wb["mysql"]
        for db in mysql:
            ws.append([
                db["name"], "是", "测试中心", "一区", "张三", db.get("child", "订单库"),
                db["addr"], db.get("arch", '["主备"]'), '["4.0核16G"]', "kunpeng",
                db.get("size", "500"), "passing", '["2.7.1"]', '["2.7.1"]', '["2.2.5"]',
                "local:SSD", "测试业务系统", "2026-01-01 00:00:00",
            ])
    if redis is not None:
        ws = wb["redis"]
        for rd in redis:
            ws.append([
                rd["name"], "是", "测试中心", "一区", "张三", rd.get("child", "订单缓存"),
                rd["addr"], '["1主1从"]', '["16G"]', "kunpeng", "passing",
                '["3.4.2"]', '["3.4.1"]', '["3.2.0"]', "local:SSD", "测试业务系统", "2026-01-01 00:00:00",
            ])
    if nfs is not None:
        ws = wb["nfs"]
        for st in nfs:
            ws.append([
                "10.99.1.1,10.99.1.2", "10.88.1.1,10.88.1.2", "vm-01,vm-02",
                st["nfs_direct_name"], st.get("size", "50G"), "2G", st.get("local_dir", "/data/share"),
            ])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


async def _login(client: httpx.AsyncClient, username: str, password: str) -> dict[str, str]:
    r = await client.post("/api/v2/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    return {"x-csrf-token": r.json()["csrf_token"]}


def test_17_sheet_parser_and_normalization() -> None:
    xlsx_bytes = _build_synthetic_xlsx(
        hosts=[{"ciid": "CI-1001", "host_name": "app-vm-01", "service_ip": "10.88.0.11"}],
        mysql=[{"name": "db001", "addr": '["10.88.1.10:3306","10.88.1.11:3306"]', "arch": '["主备"]'}],
        nfs=[{"nfs_direct_name": "10.88.9.1:/share_01"}],
    )
    parsed = parse_workbook_bytes(xlsx_bytes, "demo.xlsx")
    assert parsed.non_empty_sheets == ["x86", "mysql", "nfs"]
    assert parsed.hosts[0]["ciid"] == "CI-1001"
    assert parsed.middlewares[0]["endpoints"] == ["10.88.1.10:3306", "10.88.1.11:3306"]
    assert parsed.middlewares[0]["architecture"] == "主备"
    assert len(parsed.storages[0]["mount_hosts"]) == 2


async def test_architecture_full_lifecycle_and_rbac(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="alice", display_name="Alice", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="bob", display_name="Bob", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="viewer", display_name="Viewer", auth_source="local",
                     password_hash=hash_password("Password123!"), role="viewer",
                     permissions=["arch:read"], is_active=True),
            ])
            await sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as bob_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as viewer_c:
            h_alice = await _login(alice_c, "alice", "Password123!")
            h_bob = await _login(bob_c, "bob", "Password123!")
            h_viewer = await _login(viewer_c, "viewer", "Password123!")

            # 1. Viewer cannot create systems (403); Alice & Bob can create their own systems
            r_v = await viewer_c.post("/api/v2/architecture/systems", headers=h_viewer, json={"code": "v1", "name": "V"})
            assert r_v.status_code == 403
            r_sys1 = await alice_c.post("/api/v2/architecture/systems", headers=h_alice, json={"code": "eticket", "name": "订单中心"})
            assert r_sys1.status_code == 200, r_sys1.text
            sys1_id = r_sys1.json()["id"]
            r_sys2 = await bob_c.post("/api/v2/architecture/systems", headers=h_bob, json={"code": "loyalty", "name": "积分系统"})
            assert r_sys2.status_code == 200
            sys2_id = r_sys2.json()["id"]

            # 2. Bob cannot import into Alice's system until added as collaborator
            wb1 = _build_synthetic_xlsx(
                hosts=[
                    {"ciid": "CI-01", "host_name": "app-01", "service_ip": "10.88.1.1"},
                    {"ciid": "CI-02", "host_name": "app-02", "service_ip": "10.88.1.2"},
                ],
                mysql=[{"name": "db-01", "addr": '["10.88.2.1:3306"]'}],
                redis=[{"name": "rd-01", "addr": '["10.88.3.1:6379"]'}],
                nfs=[{"nfs_direct_name": "10.88.9.1:/share"}],
            )
            r_imp_deny = await bob_c.post(
                "/api/v2/architecture/import/preview",
                headers=h_bob,
                data={"system_id": sys1_id, "mode": "full_reconcile"},
                files={"file": ("res.xlsx", wb1, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_imp_deny.status_code == 403

            # 3. Alice previews and commits import
            r_prev = await alice_c.post(
                "/api/v2/architecture/import/preview",
                headers=h_alice,
                data={"system_id": sys1_id, "mode": "full_reconcile"},
                files={"file": ("res.xlsx", wb1, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev.status_code == 200, r_prev.text
            assert r_prev.json()["summary"] == {"created": 5, "updated": 0, "unchanged": 0, "missing_suspected": 0}

            r_comm = await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys1_id, "mode": "full_reconcile"},
                files={"file": ("res.xlsx", wb1, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_comm.status_code == 200

            pool = (await alice_c.get("/api/v2/architecture/pool")).json()
            assert pool["summary"]["host_total"] == 2 and pool["summary"]["host_available"] == 2
            h1, h2 = pool["hosts"][0]["id"], pool["hosts"][1]["id"]
            db1 = next(m["id"] for m in pool["middlewares"] if m["name"] == "db-01")
            rd1 = next(m["id"] for m in pool["middlewares"] if m["name"] == "rd-01")

            # 4. Alice saves draft (Service bound to h1, HostContainer using h2, db1 + rd1) & publishes v1
            graph_v1 = {
                "nodes": [
                    {"id": "dom-1", "type": "domain", "position": {"x": 200, "y": 20}, "data": {"label": "eticket.test.local", "domain": "eticket.test.local"}},
                    {"id": "svc-1", "type": "service", "position": {"x": 120, "y": 180}, "data": {"label": "订单服务", "bound_host_ids": [h1]}},
                    {"id": "hc-1", "type": "host_container", "position": {"x": 420, "y": 180}, "data": {"label": "混部宿主机", "host_id": h2, "services": [{"id": "s1", "name": "查询服务", "port": "8081"}]}},
                    {"id": "mw-db", "type": "middleware", "position": {"x": 120, "y": 360}, "data": {"label": "db-01", "middleware_id": db1}},
                    {"id": "mw-rd", "type": "middleware", "position": {"x": 420, "y": 360}, "data": {"label": "rd-01", "middleware_id": rd1}},
                ],
                "edges": [{"id": "e-1", "source": "dom-1", "target": "svc-1", "data": {"protocol": "HTTPS", "port": "443"}}],
            }
            r_stale = await alice_c.put(f"/api/v2/architecture/systems/{sys1_id}/draft", headers=h_alice, json={"expected_draft_revision": 99, "graph": graph_v1})
            assert r_stale.status_code == 409

            r_pub1 = await alice_c.post(
                f"/api/v2/architecture/systems/{sys1_id}/publish",
                headers=h_alice,
                json={"expected_draft_revision": 1, "summary": "初始化订单中心架构", "release_batch": "2026-W48", "graph": graph_v1},
            )
            assert r_pub1.status_code == 200, r_pub1.text
            assert r_pub1.json()["version"]["version_no"] == 1

            # 5. Pool now shows 0 available hosts; Bob cannot consume h1 or exclusive rd1
            pool_avail = (await alice_c.get("/api/v2/architecture/pool?allocation_state=available")).json()
            assert len(pool_avail["hosts"]) == 0
            r_bob_conflict = await bob_c.put(
                f"/api/v2/architecture/systems/{sys2_id}/draft",
                headers=h_bob,
                json={"expected_draft_revision": 1, "graph": {"nodes": [{"id": "b-svc", "type": "service", "position": {"x": 0, "y": 0}, "data": {"label": "B", "bound_host_ids": [h1]}}], "edges": []}},
            )
            assert r_bob_conflict.status_code == 409

            # Switch rd1 to shared so Bob can reference it (count = 2), then verify switching back to exclusive fails
            r_share = await alice_c.post(f"/api/v2/architecture/pool/middlewares/{rd1}/action", headers=h_alice, json={"action": "set_mode", "allocation_mode": "shared"})
            assert r_share.status_code == 200 and r_share.json()["allocation_mode"] == "shared"
            r_bob_ok = await bob_c.put(
                f"/api/v2/architecture/systems/{sys2_id}/draft",
                headers=h_bob,
                json={"expected_draft_revision": 1, "graph": {"nodes": [{"id": "b-rd", "type": "middleware", "position": {"x": 10, "y": 10}, "data": {"label": "rd-01", "middleware_id": rd1}}], "edges": []}},
            )
            assert r_bob_ok.status_code == 200
            r_unshare_fail = await alice_c.post(f"/api/v2/architecture/pool/middlewares/{rd1}/action", headers=h_alice, json={"action": "set_mode", "allocation_mode": "exclusive"})
            assert r_unshare_fail.status_code == 409

            # 6. Full reconcile upload: app-02 missing, app-01 upgraded to 16C32G, mysql sheet empty -> db-01 NOT flagged missing
            wb2 = _build_synthetic_xlsx(
                hosts=[{"ciid": "CI-01", "host_name": "app-01", "service_ip": "10.88.1.1", "setmeal": "16C32G"}],
            )
            r_comm2 = await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys1_id, "mode": "full_reconcile"},
                files={"file": ("res2.xlsx", wb2, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_comm2.status_code == 200
            assert r_comm2.json()["summary"]["updated"] == 1
            assert r_comm2.json()["summary"]["missing_suspected"] == 1

            canvas_after = (await alice_c.get(f"/api/v2/architecture/systems/{sys1_id}/canvas")).json()
            svc_node = next(n for n in canvas_after["draft_graph"]["nodes"] if n["id"] == "svc-1")
            hc_node = next(n for n in canvas_after["draft_graph"]["nodes"] if n["id"] == "hc-1")
            assert svc_node["position"] == {"x": 120, "y": 180}
            assert svc_node["data"]["resolved"]["hosts"][0]["setmeal"] == "16C32G"
            assert hc_node["data"]["resolved"]["has_missing"] is True

            # 7. Publish v2 (remove hc-1 -> returns h2 to pool), Diff v1 vs v2, Rollback to v1 -> v3
            graph_v2 = {
                "nodes": [n for n in graph_v1["nodes"] if n["id"] != "hc-1"] + [
                    {"id": "lb-1", "type": "load_balancer", "position": {"x": 200, "y": 100}, "data": {"label": "生产F5", "domain": "lb.test.local", "vip": "10.88.0.10"}},
                ],
                "edges": [{**graph_v1["edges"][0], "layoutRoute": {"sourceHandle": "right", "targetHandle": "left"}}],
            }
            r_pub2 = await alice_c.post(
                f"/api/v2/architecture/systems/{sys1_id}/publish",
                headers=h_alice,
                json={"expected_draft_revision": 2, "summary": "下线混部虚机并新增LB", "graph": graph_v2},
            )
            assert r_pub2.status_code == 200 and r_pub2.json()["version"]["version_no"] == 2

            diff_res = (await alice_c.get(f"/api/v2/architecture/systems/{sys1_id}/diff?from_version=1&to_version=2")).json()
            assert diff_res["diff"]["summary"]["nodes_added"] == 1
            assert diff_res["diff"]["summary"]["nodes_removed"] == 1
            assert diff_res["target_graph"]["edges"][0]["layoutRoute"] == graph_v2["edges"][0]["layoutRoute"]
            assert diff_res["diff"]["summary"]["edges_modified"] == 0

            # While h2 belongs to sys1 and is not shared, Bob cannot grab h2; Alice rollback to v1 succeeds and creates v3
            r_bob_grab = await bob_c.put(
                f"/api/v2/architecture/systems/{sys2_id}/draft",
                headers=h_bob,
                json={"expected_draft_revision": 2, "graph": {"nodes": [{"id": "b-grab", "type": "service", "position": {"x": 0, "y": 0}, "data": {"label": "Grab", "bound_host_ids": [h2]}}], "edges": []}},
            )
            assert r_bob_grab.status_code == 409

            for action, params in (("draft/discard", {}), ("rollback", {"target_version": 1})):
                stale = await alice_c.post(
                    f"/api/v2/architecture/systems/{sys1_id}/{action}", headers=h_alice,
                    json={**params, "expected_draft_revision": 2},
                )
                assert stale.status_code == 409
            r_rb_ok = await alice_c.post(
                f"/api/v2/architecture/systems/{sys1_id}/rollback", headers=h_alice,
                json={"target_version": 1, "summary": "恢复v1", "expected_draft_revision": 3},
            )
            assert r_rb_ok.status_code == 200 and r_rb_ok.json()["version"]["version_no"] == 3

            # 8. Template download & System export
            r_tpl = await alice_c.get("/api/v2/architecture/import/template")
            assert r_tpl.status_code == 200 and len(r_tpl.content) > 1000
            r_exp = await alice_c.get(f"/api/v2/architecture/systems/{sys1_id}/export")
            assert r_exp.status_code == 200 and len(r_exp.content) > 1000



def _build_synthetic_network_xlsx(rows: list[tuple[str, str, str, str]]) -> bytes:
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "Sheet1"
    ws.append(["源IP", "对端系统", "对端IP", "对端端口"])
    for r in rows:
        ws.append(list(r))
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


async def test_network_relations_import_peer_extraction_and_external_node(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_ext.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "netdemo", "name": "网络接入系统"})).json()["id"]

            # Import VM in 10.88.1.* subnet
            vm_xlsx = _build_synthetic_xlsx(hosts=[{"ciid": "CI-N1", "host_name": "app-01", "service_ip": "10.88.1.10"}])
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("vm.xlsx", vm_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200

            # Import network relations: outbound, inbound, merged peer, and an ambiguous all-local row
            net_xlsx = _build_synthetic_network_xlsx([
                ("10.88.1.*", "外部网关A", "10.200.1.10\n10.200.1.11", "8080"),
                ("10.210.5.9", "外部网关B", "10.88.1.10", "443"),
                ("10.88.1.*", "外部网关A", "10.200.1.12", "8081"),
                ("10.88.1.10", "外部网关A", "10.88.1.11", "8080"),
            ])
            r_prev = await c.post("/api/v2/architecture/import/preview", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("net.xlsx", net_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
            assert r_prev.status_code == 200 and r_prev.json()["summary"]["created"] == 2
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("net.xlsx", net_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200

            pool = (await c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            assert pool["summary"]["external_total"] == 2
            ext_a = next(e for e in pool["externals"] if e["peer_system_name"] == "外部网关A")
            ext_b = next(e for e in pool["externals"] if e["peer_system_name"] == "外部网关B")
            assert ext_a["peer_ips"] == ["10.200.1.10", "10.200.1.11", "10.200.1.12"]
            assert ext_a["peer_ports"] == ["8080", "8081"]
            assert ext_b["peer_ips"] == ["10.210.5.9"] and ext_b["direction"] == "upstream"

            # Bind ext_a onto canvas -> hydrated & removed from available externals
            r_draft = await c.put(f"/api/v2/architecture/systems/{sys_id}/draft", headers=h, json={
                "expected_draft_revision": 1,
                "graph": {"nodes": [{"id": "ext-1", "type": "external", "position": {"x": 50, "y": 50}, "data": {"label": "外部网关A", "external_id": ext_a["id"]}}], "edges": []},
            })
            assert r_draft.status_code == 200
            node_resolved = r_draft.json()["draft_graph"]["nodes"][0]["data"]["resolved"]["external"]
            assert node_resolved["peer_system_name"] == "外部网关A" and len(node_resolved["peer_ips"]) == 3
            avail = (await c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}&allocation_state=available")).json()
            assert len(avail["externals"]) == 1 and avail["externals"][0]["peer_system_name"] == "外部网关B"

            # Reconcile omitting 外部网关B -> flagged missing_suspected
            net2 = _build_synthetic_network_xlsx([("10.88.1.*", "外部网关A", "10.200.1.10", "8080")])
            r_c2 = await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("net2.xlsx", net2, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})
            assert r_c2.status_code == 200 and r_c2.json()["summary"]["missing_suspected"] == 1


async def test_export_architecture_pdf_non_empty_sheets_and_validation(tmp_path: Path) -> None:
    import base64
    from PIL import Image

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_pdf.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "pdfdemo", "name": "PDF导出验证系统"})).json()["id"]

            xlsx_bytes = _build_synthetic_xlsx(
                hosts=[{"ciid": "CI-P1", "host_name": "pdf-vm-01", "service_ip": "10.88.2.10"}],
                mysql=[{"name": "pdf-db-01", "addr": '["10.88.2.20:3306"]'}],
                nfs=[{"nfs_direct_name": "/nas/pdfdemo", "size": "200GB"}],
            )
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("res.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200

            net_xlsx = _build_synthetic_network_xlsx([("10.88.2.*", "统一支付网关", "10.220.1.8", "8443")])
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys_id, "mode": "full_reconcile"}, files={"file": ("net.xlsx", net_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200

            pool = (await c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            host_id = pool["hosts"][0]["id"]
            assert (await c.put(f"/api/v2/architecture/systems/{sys_id}/draft", headers=h, json={
                "expected_draft_revision": 1,
                "graph": {"nodes": [{"id": "svc-1", "type": "service", "position": {"x": 100, "y": 100}, "data": {"label": "核心交易服务", "description": "负责核心交易", "bound_host_ids": [host_id]}}], "edges": []},
            })).status_code == 200

            png_buf = io.BytesIO()
            Image.new("RGB", (320, 180), color=(244, 247, 250)).save(png_buf, format="PNG")
            png_data_url = "data:image/png;base64," + base64.b64encode(png_buf.getvalue()).decode("ascii")

            r_pdf = await c.post(
                f"/api/v2/architecture/systems/{sys_id}/export-pdf",
                headers=h,
                json={"view_mode": "draft", "topology_png_base64": png_data_url},
            )
            assert r_pdf.status_code == 200
            assert r_pdf.headers["content-type"] == "application/pdf"
            assert "pdfdemo-architecture-report.pdf" in r_pdf.headers["content-disposition"]
            assert r_pdf.content.startswith(b"%PDF-") and len(r_pdf.content) > 2000
            # Expect 6 pages: Overview/Topology + Service Mapping + x86 + mysql + nfs + external (empty mw sheets skipped)
            assert r_pdf.content.count(b"/Type /Page\n") + r_pdf.content.count(b"/Type /Page ") >= 6

            r_bad_png = await c.post(
                f"/api/v2/architecture/systems/{sys_id}/export-pdf",
                headers=h,
                json={"view_mode": "draft", "topology_png_base64": "data:image/png;base64,not-a-valid-png"},
            )
            assert r_bad_png.status_code == 422

            r_missing = await c.post(
                "/api/v2/architecture/systems/asys_not_exists/export-pdf",
                headers=h,
                json={"view_mode": "draft"},
            )
            assert r_missing.status_code == 404


def test_pdf_exporter_excludes_invalid_ledger_columns() -> None:
    from app.domains.architecture.pdf_exporter import _collect_sheet_sections

    sections = _collect_sheet_sections(
        hosts=[{
            "ciid": "CI-999",
            "host_name": "app-vm-01",
            "service_ip": "10.88.2.10",
            "cluster": "PROD-CLUSTER-A",
            "belong_host_name": "phys-node-08",
            "setmeal": "8C16G",
            "gmt_create": "2026-01-01 00:00:00",
        }],
        middlewares=[{
            "mw_type": "mysql",
            "name": "order-db",
            "endpoints": ["10.88.2.20:3306"],
            "gmt_create": "2026-01-02 12:00:00",
        }],
        storages=[],
        externals=[],
    )
    by_sheet = {sheet: (headers, rows) for sheet, _title, headers, rows in sections}
    host_headers, host_rows = by_sheet["x86"]
    for excluded in ("配置项id", "所在配置项", "所在物理机", "集群", "所在集群", "创建时间"):
        assert excluded not in host_headers
    assert "主机名" in host_headers and "业务ip" in host_headers and "套餐" in host_headers
    assert host_rows == [["app-vm-01", "10.88.2.10", "8C16G"]]

    mw_headers, mw_rows = by_sheet["mysql"]
    assert "创建时间" not in mw_headers
    assert "服务名称" in mw_headers and "访问地址" in mw_headers
    assert mw_rows == [["order-db", "10.88.2.20:3306"]]


async def test_same_system_resource_reuse_and_cross_system_isolation(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_reuse.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys1_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "lr1", "name": "多层复用系统"})).json()["id"]
            sys2_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "lr2", "name": "隔离对比系统"})).json()["id"]

            wb = _build_synthetic_xlsx(
                hosts=[{"ciid": "CI-LR1", "host_name": "lr-vm-01", "service_ip": "10.88.10.10", "setmeal": "8C32G20G"}],
                redis=[{"name": "lr-redis-01", "addr": '["10.88.10.20:6379"]'}],
                nfs=[{"nfs_direct_name": "10.88.10.30:/share_lr"}],
            )
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys1_id, "mode": "full_reconcile"}, files={"file": ("res.xlsx", wb, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200
            net_xlsx = _build_synthetic_network_xlsx([("10.88.10.*", "渠道对端网关", "10.230.1.9", "8443")])
            assert (await c.post("/api/v2/architecture/import/commit", headers=h, data={"system_id": sys1_id, "mode": "full_reconcile"}, files={"file": ("net.xlsx", net_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")})).status_code == 200

            pool = (await c.get(f"/api/v2/architecture/pool?owner_system_id={sys1_id}")).json()
            h1 = pool["hosts"][0]["id"]
            mw_id = pool["middlewares"][0]["id"]
            stg_id = pool["storages"][0]["id"]
            ext_id = pool["externals"][0]["id"]

            reuse_graph = {
                "nodes": [
                    {"id": "svc-a", "type": "service", "position": {"x": 50, "y": 50}, "data": {"label": "服务A", "bound_host_ids": [h1, h1]}},
                    {"id": "svc-b", "type": "service", "position": {"x": 350, "y": 50}, "data": {"label": "服务B", "bound_host_ids": [h1]}},
                    {"id": "ml-1", "type": "middleware_layer", "position": {"x": 0, "y": 160}, "data": {"label": "核心中间件层"}},
                    {"id": "ml-2", "type": "middleware_layer", "position": {"x": 460, "y": 160}, "data": {"label": "边缘中间件层"}},
                    {"id": "mw-a", "type": "middleware", "parentId": "ml-1", "position": {"x": 16, "y": 46}, "data": {"label": "lr-redis-01", "middleware_id": mw_id}},
                    {"id": "mw-b", "type": "middleware", "parentId": "ml-2", "position": {"x": 16, "y": 46}, "data": {"label": "lr-redis-01", "middleware_id": mw_id}},
                    {"id": "stg-a", "type": "storage", "parentId": "ml-1", "position": {"x": 204, "y": 46}, "data": {"label": "50G", "storage_id": stg_id}},
                    {"id": "stg-b", "type": "storage", "parentId": "ml-2", "position": {"x": 204, "y": 46}, "data": {"label": "50G", "storage_id": stg_id}},
                    {"id": "el-1", "type": "external_layer", "position": {"x": 0, "y": 320}, "data": {"label": "渠道外部层A"}},
                    {"id": "el-2", "type": "external_layer", "position": {"x": 460, "y": 320}, "data": {"label": "渠道外部层B"}},
                    {"id": "ext-a", "type": "external", "parentId": "el-1", "position": {"x": 16, "y": 46}, "data": {"label": "渠道对端网关", "external_id": ext_id}},
                    {"id": "ext-b", "type": "external", "parentId": "el-2", "position": {"x": 16, "y": 46}, "data": {"label": "渠道对端网关", "external_id": ext_id}},
                ],
                "edges": [],
            }
            r_draft = await c.put(f"/api/v2/architecture/systems/{sys1_id}/draft", headers=h, json={"expected_draft_revision": 1, "graph": reuse_graph})
            assert r_draft.status_code == 200, r_draft.text
            hydrated_nodes = {n["id"]: n for n in r_draft.json()["draft_graph"]["nodes"]}
            assert hydrated_nodes["svc-a"]["data"]["bound_host_ids"] == [h1]
            assert hydrated_nodes["mw-a"]["data"]["resolved"]["middleware"]["name"] == "lr-redis-01"
            assert hydrated_nodes["mw-b"]["data"]["resolved"]["middleware"]["name"] == "lr-redis-01"
            assert hydrated_nodes["stg-a"]["data"]["resolved"]["storage"]["id"] == stg_id
            assert hydrated_nodes["stg-b"]["data"]["resolved"]["storage"]["id"] == stg_id
            assert hydrated_nodes["ext-a"]["data"]["resolved"]["external"]["peer_system_name"] == "渠道对端网关"
            assert hydrated_nodes["ext-b"]["data"]["resolved"]["external"]["peer_system_name"] == "渠道对端网关"

            r_pub = await c.post(f"/api/v2/architecture/systems/{sys1_id}/publish", headers=h, json={"expected_draft_revision": 2, "summary": "验证同系统复用", "release_batch": "v1"})
            assert r_pub.status_code == 200, r_pub.text

            # Cross-system isolation still blocks sys2 from consuming sys1's exclusive host / middleware / storage / external
            for node_payload in (
                {"id": "x-host", "type": "service", "position": {"x": 0, "y": 0}, "data": {"label": "跨系统服务", "bound_host_ids": [h1]}},
                {"id": "x-mw", "type": "middleware", "position": {"x": 0, "y": 0}, "data": {"label": "lr-redis-01", "middleware_id": mw_id}},
                {"id": "x-stg", "type": "storage", "position": {"x": 0, "y": 0}, "data": {"label": "50G", "storage_id": stg_id}},
                {"id": "x-ext", "type": "external", "position": {"x": 0, "y": 0}, "data": {"label": "渠道对端网关", "external_id": ext_id}},
            ):
                r_cross = await c.put(
                    f"/api/v2/architecture/systems/{sys2_id}/draft",
                    headers=h,
                    json={"expected_draft_revision": 1, "graph": {"nodes": [node_payload], "edges": []}},
                )
                assert r_cross.status_code == 409, node_payload


async def test_architecture_import_long_fields_dedupe_and_corrupt_xlsx(tmp_path: Path) -> None:
    from sqlalchemy import Text as SaText
    from app.db.models import ArchHost, ArchMiddleware, ArchStorage

    assert isinstance(ArchHost.__table__.c.aps.type, SaText)
    assert isinstance(ArchHost.__table__.c.apl.type, SaText)
    assert isinstance(ArchMiddleware.__table__.c.version.type, SaText)
    assert isinstance(ArchStorage.__table__.c.local_dir.type, SaText)

    raw = build_template_workbook()
    wb = load_workbook(io.BytesIO(raw))
    long_aps = "10G /APS\n50G /APS/usr/upuseras/upjas-op-back/welcome-content/file\n100G /APS/data/archive"
    ws_x86 = wb["x86"]
    ws_x86.append(["CI-DUP-1", "vm-01", "是", "10.1.1.1", "10.2.1.1", "", "", "核心", "CL", "img", "sys", "pm", "8C16G", "上海", "一区", "u", "30G /APL", long_aps, "2026-01-01"])
    ws_x86.append(["CI-DUP-1", "vm-01-new", "是", "10.1.1.1", "10.2.1.1", "", "", "核心", "CL", "img", "sys", "pm", "16C32G", "上海", "一区", "u", "30G /APL", long_aps, "2026-01-01"])
    ws_nfs = wb["nfs"]
    ws_nfs.append(["10.1.1.1", "10.2.1.1", "vm-01", "10.9.9.1:/share_dup", "500G", "120G", "/APS/shared/path"])
    ws_nfs.append(["10.1.1.2", "10.2.1.2", "vm-02", "10.9.9.1:/share_dup", "500G", "120G", "/APS/shared/path"])
    buf = io.BytesIO()
    wb.save(buf)
    xlsx_bytes = buf.getvalue()

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_import_robust.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "rob1", "name": "健壮性测试"})).json()["id"]

            r_prev = await c.post(
                "/api/v2/architecture/import/preview",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("dup.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev.status_code == 200, r_prev.text
            assert r_prev.json()["summary"]["created"] == 2
            assert any("重复配置项 ID" in w for w in r_prev.json()["warnings"])
            assert any("合并挂载主机" in w for w in r_prev.json()["warnings"])

            r_commit = await c.post(
                "/api/v2/architecture/import/commit",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("dup.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_commit.status_code == 200, r_commit.text
            pool = (await c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            assert pool["hosts"][0]["aps"] == long_aps
            assert len(pool["storages"][0]["mount_hosts"]) == 2

            r_bad = await c.post(
                "/api/v2/architecture/import/preview",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("corrupt.xlsx", b"not-a-valid-zip-file", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_bad.status_code == 422
            assert "无法解析 Excel 文件" in r_bad.json()["detail"]


async def test_architecture_pool_pagination(tmp_path: Path):
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_pool_page.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "pg1", "name": "分页测试系统"})).json()["id"]

            for i in range(1, 6):
                r = await c.post(
                    "/api/v2/architecture/pool/hosts",
                    headers=h,
                    json={"ciid": f"CI-PG-{i:02d}", "host_name": f"vm-{i:02d}", "service_ip": f"10.88.1.{i}", "owner_system_id": sys_id},
                )
                assert r.status_code == 200
            for i in range(1, 4):
                r = await c.post(
                    "/api/v2/architecture/pool/middlewares",
                    headers=h,
                    json={"mw_type": "redis", "name": f"rd-{i:02d}", "endpoints": [f"10.88.2.{i}:6379"], "owner_system_id": sys_id},
                )
                assert r.status_code == 200

            # 1. Backward compatible unpaginated request
            full = (await c.get("/api/v2/architecture/pool")).json()
            assert len(full["hosts"]) == 5
            assert len(full["middlewares"]) == 3
            assert full["filtered_counts"] == {"hosts": 5, "containers": 0, "middlewares": 3, "storages": 0, "externals": 0}
            assert "pagination" not in full

            # 2. Paginated hosts page 1
            p1 = (await c.get("/api/v2/architecture/pool?kind=hosts&page=1&page_size=2")).json()
            assert [x["host_name"] for x in p1["hosts"]] == ["vm-01", "vm-02"]
            assert p1["middlewares"] == []
            assert p1["filtered_counts"] == {"hosts": 5, "containers": 0, "middlewares": 3, "storages": 0, "externals": 0}
            assert p1["pagination"] == {"kind": "hosts", "page": 1, "page_size": 2, "total": 5, "total_pages": 3}

            # 3. Out-of-range page safely clamps to last page
            p_last = (await c.get("/api/v2/architecture/pool?kind=hosts&page=99&page_size=2")).json()
            assert [x["host_name"] for x in p_last["hosts"]] == ["vm-05"]
            assert p_last["pagination"] == {"kind": "hosts", "page": 3, "page_size": 2, "total": 5, "total_pages": 3}

            # 4. Paginated middlewares with search filter
            mw_p = (await c.get("/api/v2/architecture/pool?kind=middlewares&q=rd-02&page=1&page_size=2")).json()
            assert [x["name"] for x in mw_p["middlewares"]] == ["rd-02"]
            assert mw_p["hosts"] == []
            assert mw_p["filtered_counts"]["middlewares"] == 1
            assert mw_p["pagination"] == {"kind": "middlewares", "page": 1, "page_size": 2, "total": 1, "total_pages": 1}


async def test_architecture_host_shared_exclusive_toggle(tmp_path: Path):
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_host_mode.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys1_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "hs1", "name": "系统一"})).json()["id"]
            sys2_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "hs2", "name": "系统二"})).json()["id"]

            r_h1 = await c.post(
                "/api/v2/architecture/pool/hosts",
                headers=h,
                json={"ciid": "CI-HS-01", "host_name": "vm-toggle-01", "service_ip": "10.88.5.1", "owner_system_id": sys1_id},
            )
            assert r_h1.status_code == 200 and r_h1.json()["allocation_mode"] == "exclusive"
            h1 = r_h1.json()["id"]

            r_h2 = await c.post(
                "/api/v2/architecture/pool/hosts",
                headers=h,
                json={"ciid": "CI-HS-02", "host_name": "vm-shared-init", "service_ip": "10.88.5.2", "owner_system_id": sys1_id, "allocation_mode": "shared"},
            )
            assert r_h2.status_code == 200 and r_h2.json()["allocation_mode"] == "shared"

            # System 1 binds h1; System 2 blocked while exclusive
            g1 = {"nodes": [{"id": "s1", "type": "service", "position": {"x": 0, "y": 0}, "data": {"label": "服务1", "bound_host_ids": [h1]}}], "edges": []}
            assert (await c.put(f"/api/v2/architecture/systems/{sys1_id}/draft", headers=h, json={"expected_draft_revision": 1, "graph": g1})).status_code == 200
            g2 = {"nodes": [{"id": "s2", "type": "service", "position": {"x": 0, "y": 0}, "data": {"label": "服务2", "bound_host_ids": [h1]}}], "edges": []}
            assert (await c.put(f"/api/v2/architecture/systems/{sys2_id}/draft", headers=h, json={"expected_draft_revision": 1, "graph": g2})).status_code == 409

            # Switch h1 to shared -> System 2 can now bind h1
            r_to_shared = await c.post(f"/api/v2/architecture/pool/hosts/{h1}/action", headers=h, json={"action": "set_mode", "allocation_mode": "shared"})
            assert r_to_shared.status_code == 200 and r_to_shared.json()["allocation_mode"] == "shared"
            r_s2_ok = await c.put(f"/api/v2/architecture/systems/{sys2_id}/draft", headers=h, json={"expected_draft_revision": 1, "graph": g2})
            assert r_s2_ok.status_code == 200

            pool = (await c.get("/api/v2/architecture/pool?allocation_state=allocated")).json()
            assert pool["summary"]["host_shared"] == 2
            assert pool["summary"]["host_available"] == 2
            h1_item = next(x for x in pool["hosts"] if x["id"] == h1)
            assert h1_item["allocation_mode"] == "shared" and h1_item["reference_count"] == 2
            assert {s["id"] for s in h1_item["allocated_systems"]} == {sys1_id, sys2_id}

            # Cannot switch back to exclusive while referenced by 2 systems
            r_back_fail = await c.post(f"/api/v2/architecture/pool/hosts/{h1}/action", headers=h, json={"action": "set_mode", "allocation_mode": "exclusive"})
            assert r_back_fail.status_code == 409

            # Remove h1 from system 2 -> switching back to exclusive succeeds
            assert (await c.put(f"/api/v2/architecture/systems/{sys2_id}/draft", headers=h, json={"expected_draft_revision": 2, "graph": {"nodes": [], "edges": []}})).status_code == 200
            r_back_ok = await c.post(f"/api/v2/architecture/pool/hosts/{h1}/action", headers=h, json={"action": "set_mode", "allocation_mode": "exclusive"})
            assert r_back_ok.status_code == 200 and r_back_ok.json()["allocation_mode"] == "exclusive"


def _build_synthetic_container_xlsx(
    *,
    quota_rows: list[list[Any]],
    lb_rows: list[list[Any]] | None = None,
    pvc_rows: list[list[Any]] | None = None,
) -> bytes:
    from openpyxl import Workbook
    wb = Workbook()
    ws_q = wb.active
    ws_q.title = "配额"
    ws_q.append(["业务系统", "业务中心", "服务名", "安全域", "cpu(C)", "内存(G)", "实例数(个)", "服务", "网络"])
    ws_q.append(["businessSystemName", "businessCenter", "applicationName", "securityDomain", "minCpu", "minMemory", "pods", "networkName", "ipInfo"])
    for r in quota_rows:
        ws_q.append(r)
    if lb_rows is not None:
        ws_lb = wb.create_sheet("lb")
        ws_lb.append(["业务系统", "业务中心", "LB端口数量(组)", "LB地址", "LB关联的服务", "LB关联的service"])
        ws_lb.append(["businessSystemName", "businessCenter", "lbPortNum", "lbIps", "applicationName", "svcPort"])
        for r in lb_rows:
            ws_lb.append(r)
    if pvc_rows is not None:
        ws_pvc = wb.create_sheet("pvc")
        ws_pvc.append(["业务系统", "业务中心", "pvc名称", "pvc大小", "pvc关联的服务"])
        ws_pvc.append(["businessSystemName", "businessCenter", "name", "capacitySize", "applicationName"])
        for r in pvc_rows:
            ws_pvc.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


async def test_container_ledger_import_separation_reconcile_and_export(tmp_path: Path):
    sys_code = "SC-SW-APS-AP1-受理场景侧营销系统-SMT"
    ctr_xlsx = _build_synthetic_container_xlsx(
        quota_rows=[
            [sys_code, sys_code, "smt-show", "APP", 4, 18, 2, "upkenet-fmncr", "19.17.112.68"],
            [sys_code, sys_code, "smt-show", "APP", 4, 18, 2, "upkenet-nlg3", "19.21.144.68"],
            [sys_code, sys_code, "smt-wg-out-int-ng", "DMZ", 2, 8, 2, "upkenet-fdl9", "19.48.53.14"],
            [sys_code, sys_code, "voucher-svc", "APP", 60, 660, 20, "upkenet-329s", "19.17.106.50"],
        ],
        lb_rows=[
            [sys_code, sys_code, 1, "19.16.69.14:20052,19.16.69.15:20052", "smt-gw-pe", 8080],
            [sys_code, sys_code, 1, "19.16.69.14:20053,19.16.69.15:20053", "", ""],
        ],
        pvc_rows=[
            [sys_code, sys_code, "smt-upkeshwg-1-nfs-pvc-01", "200Gi", "smt-bns-pe,smt-mgm-pe"],
            [sys_code, sys_code, "smt-upkeshwg-1-nfs-pvc-05", "200Gi", ""],
        ],
    )
    parsed = parse_workbook_bytes(ctr_xlsx, "容器资源台账.xlsx")
    assert set(parsed.non_empty_sheets) == {"container", "lb", "pvc"}
    assert len(parsed.hosts) == 4
    assert all(h["resource_type"] == "container" for h in parsed.hosts)
    assert parsed.hosts[0]["host_name"] == "smt-show"
    assert parsed.hosts[0]["service_ip"] == "19.17.112.68"
    assert parsed.hosts[0]["setmeal"] == "2C9G"
    assert parsed.hosts[0]["cluster"] == "upkenet-fmncr"
    assert parsed.hosts[0]["area_name"] == "APP"
    assert parsed.hosts[2]["setmeal"] == "1C4G"
    assert parsed.hosts[3]["setmeal"] == "3C33G"
    assert len(parsed.middlewares) == 2
    assert parsed.middlewares[0]["mw_type"] == "lb"
    assert parsed.middlewares[0]["name"] == "smt-gw-pe:20052"
    assert parsed.middlewares[0]["endpoints"] == ["19.16.69.14:20052", "19.16.69.15:20052"]
    assert parsed.middlewares[1]["name"] == "lb:19.16.69.14:20053"
    assert len(parsed.storages) == 2
    assert parsed.storages[0]["storage_type"] == "pvc"
    assert [m["host_name"] for m in parsed.storages[0]["mount_hosts"]] == ["smt-bns-pe", "smt-mgm-pe"]

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_ctr.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_id = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "smt", "name": "受理营销"})).json()["id"]

            # 1. Import traditional x86 VM + NFS first
            vm_xlsx = _build_synthetic_xlsx(
                hosts=[{"ciid": "CI-VM-1", "host_name": "smt-vm-01", "service_ip": "10.88.1.1"}],
                nfs=[{"nfs_direct_name": "10.88.9.1:/app_nfs"}],
            )
            assert (await c.post(
                "/api/v2/architecture/import/commit",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("vm.xlsx", vm_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )).status_code == 200

            # 2. Full-reconcile import container Excel -> VMs and NFS stay active (0 missing)
            r_prev1 = await c.post(
                "/api/v2/architecture/import/preview",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("ctr.xlsx", ctr_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev1.status_code == 200, r_prev1.text
            assert r_prev1.json()["summary"] == {"created": 8, "updated": 0, "unchanged": 0, "missing_suspected": 0}
            assert (await c.post(
                "/api/v2/architecture/import/commit",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("ctr.xlsx", ctr_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )).status_code == 200

            # 3. Re-importing identical container Excel reports 0 created / 0 updated / 8 unchanged
            r_prev2 = await c.post(
                "/api/v2/architecture/import/preview",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("ctr.xlsx", ctr_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev2.status_code == 200
            assert r_prev2.json()["summary"] == {"created": 0, "updated": 0, "unchanged": 8, "missing_suspected": 0}

            # 4. Pool separates VMs and containers cleanly
            pool = (await c.get("/api/v2/architecture/pool")).json()
            assert [x["host_name"] for x in pool["hosts"]] == ["smt-vm-01"]
            assert len(pool["containers"]) == 4
            assert pool["summary"]["host_total"] == 1
            assert pool["summary"]["container_total"] == 4
            assert pool["summary"]["container_available"] == 4

            ctr_page = (await c.get("/api/v2/architecture/pool?kind=containers&q=smt-show&page=1&page_size=10")).json()
            assert ctr_page["hosts"] == []
            assert len(ctr_page["containers"]) == 2
            assert all(x["host_name"] == "smt-show" and x["service_ip"] in ("19.17.112.68", "19.21.144.68") for x in ctr_page["containers"])

            # 5. Bind container pods to Service node, hydrate, toggle shared mode, and export Excel + PDF
            c1, c2 = ctr_page["containers"][0]["id"], ctr_page["containers"][1]["id"]
            g1 = {
                "nodes": [
                    {"id": "svc-ctr", "type": "service", "position": {"x": 100, "y": 100}, "data": {"label": "smt-show", "bound_host_ids": [c1, c2]}},
                ],
                "edges": [],
            }
            r_draft = await c.put(f"/api/v2/architecture/systems/{sys_id}/draft", headers=h, json={"expected_draft_revision": 1, "graph": g1})
            assert r_draft.status_code == 200, r_draft.text
            hydrated_hosts = r_draft.json()["draft_graph"]["nodes"][0]["data"]["resolved"]["hosts"]
            assert len(hydrated_hosts) == 2 and all(x["resource_type"] == "container" for x in hydrated_hosts)

            r_mode = await c.post(f"/api/v2/architecture/pool/hosts/{c1}/action", headers=h, json={"action": "set_mode", "allocation_mode": "shared"})
            assert r_mode.status_code == 200 and r_mode.json()["allocation_mode"] == "shared"

            # Removing 1 pod in container Excel marks only that container missing_suspected, leaving VM untouched
            ctr_reduced = _build_synthetic_container_xlsx(
                quota_rows=[
                    [sys_code, sys_code, "smt-show", "APP", 4, 18, 2, "upkenet-fmncr", "19.17.112.68"],
                    [sys_code, sys_code, "smt-wg-out-int-ng", "DMZ", 2, 8, 2, "upkenet-fdl9", "19.48.53.14"],
                    [sys_code, sys_code, "voucher-svc", "APP", 60, 660, 20, "upkenet-329s", "19.17.106.50"],
                ],
                lb_rows=[[sys_code, sys_code, 1, "19.16.69.14:20052,19.16.69.15:20052", "smt-gw-pe", 8080]],
                pvc_rows=[[sys_code, sys_code, "smt-upkeshwg-1-nfs-pvc-01", "200Gi", "smt-bns-pe,smt-mgm-pe"]],
            )
            r_prev3 = await c.post(
                "/api/v2/architecture/import/preview",
                headers=h,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("ctr2.xlsx", ctr_reduced, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_prev3.status_code == 200
            miss_hosts = r_prev3.json()["hosts"]["missing_suspected"]
            assert len(miss_hosts) == 1 and miss_hosts[0]["resource_type"] == "container" and miss_hosts[0]["service_ip"] == "19.21.144.68"

            # Export Excel round-trip & PDF
            r_exp = await c.get(f"/api/v2/architecture/systems/{sys_id}/export")
            assert r_exp.status_code == 200
            re_parsed = parse_workbook_bytes(r_exp.content, "exported.xlsx")
            assert any(x["resource_type"] == "vm" for x in re_parsed.hosts)
            assert any(x["resource_type"] == "container" for x in re_parsed.hosts)
            assert any(s["storage_type"] == "pvc" for s in re_parsed.storages)
            assert any(m["mw_type"] == "lb" for m in re_parsed.middlewares)

            r_pdf = await c.post(f"/api/v2/architecture/systems/{sys_id}/export-pdf", headers=h, json={"view_mode": "draft"})
            assert r_pdf.status_code == 200 and r_pdf.content.startswith(b"%PDF")


async def test_drdb_excel_import_and_pool_visibility_sharing(tmp_path: Path) -> None:
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    ws.title = "drdb"
    ws.append([
        "服务名称", "是否信创", "所属站点", "所属区域", "所属用户", "所属系统", "所属子系统",
        "drdb访问地址", "drdb部署架构", "drdb套餐", "CPU架构", "运行状态",
        "drdb版本号", "代理版本号", "SM版本", "创建时间",
    ])
    ws.append([
        "name", "isXc", "siteName", "areaName", "ownerName", "businessSystemName", "businessSubsystemName",
        "addressIp", "architecture", "setmeal", "cpuArchitecture", "status",
        "drdbMetadataVersions", "drdbProxyVersions", "drdbSMVersions", "createdate",
    ])
    ws.append([
        "orddb001", "", "华东数据中心A", "一区", "赵强", "订单中心服务ORD", "审核库",
        '[“19.205.67.72:53372”, “19.205.59.65:53372”]', '[“主备(4分片)”]', '[“16.0核64G”]',
        "kunpeng_kylin", "warning", '[“2.5.0”]', '[“2.5.0”]', '[“5.2.2”]', "2026-11-24 11:17:00",
    ])
    ws.append([
        "paydb001", "是", "华北数据中心B", "计算二区", "王明", "订单中心服务ORD", "订单联机库",
        '["19.93.173.161:50136","19.93.169.49:50136"]', '["主备(10分片)"]', '["16.0核64G"]',
        "kunpeng_upel", "passing", '["2.5.0"]', '["2.5.0"]', '["5.2.2"]', "2024-12-27 03:15:00",
    ])
    buf = io.BytesIO()
    wb.save(buf)
    drdb_xlsx = buf.getvalue()

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_share.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="alice", display_name="Alice", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="bob", display_name="Bob", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="carol", display_name="Carol", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
            ])
            await sess.commit()

        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as bob_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as carol_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            h_alice = await _login(alice_c, "alice", "Password123!")
            h_bob = await _login(bob_c, "bob", "Password123!")
            h_carol = await _login(carol_c, "carol", "Password123!")

            sys1_id = (await alice_c.post("/api/v2/architecture/systems", headers=h_alice, json={"code": "ord", "name": "订单中心ORD"})).json()["id"]
            sys2_id = (await bob_c.post("/api/v2/architecture/systems", headers=h_bob, json={"code": "pay", "name": "支付系统"})).json()["id"]
            sys3_id = (await carol_c.post("/api/v2/architecture/systems", headers=h_carol, json={"code": "risk", "name": "风控系统"})).json()["id"]

            r_imp = await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys1_id, "mode": "full_reconcile"},
                files={"file": ("drdb.xlsx", drdb_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_imp.status_code == 200, r_imp.text

            # 1. Verify drdb endpoints, architecture, and setmeal parsed cleanly (including Chinese quotes)
            alice_pool = (await alice_c.get("/api/v2/architecture/pool", headers=h_alice)).json()
            mws = {m["name"]: m for m in alice_pool["middlewares"]}
            assert mws["orddb001"]["endpoints"] == ["19.205.67.72:53372", "19.205.59.65:53372"]
            assert mws["orddb001"]["architecture"] == "主备(4分片)"
            assert mws["orddb001"]["setmeal"] == "16.0核64G"
            assert mws["orddb001"]["can_share"] is True
            assert mws["paydb001"]["endpoints"] == ["19.93.173.161:50136", "19.93.169.49:50136"]
            assert mws["paydb001"]["architecture"] == "主备(10分片)"
            assert mws["paydb001"]["setmeal"] == "16.0核64G"
            mw_id = mws["orddb001"]["id"]

            # 2. Visibility isolation: Bob cannot see Alice's drdb; Admin sees all
            bob_pool = (await bob_c.get("/api/v2/architecture/pool", headers=h_bob)).json()
            assert len(bob_pool["middlewares"]) == 0
            admin_pool = (await admin_c.get("/api/v2/architecture/pool", headers=h_admin)).json()
            assert len(admin_pool["middlewares"]) == 2

            # 3. Alice shares orddb001 specifically to sys2 (Bob)
            r_share = await alice_c.post(
                f"/api/v2/architecture/pool/middlewares/{mw_id}/action",
                headers=h_alice,
                json={"action": "set_share", "share_all": False, "shared_system_ids": [sys2_id]},
            )
            assert r_share.status_code == 200, r_share.text
            assert r_share.json()["shared_system_ids"] == [sys2_id]

            # Bob now sees it in both global pool and sys2 canvas pool, but cannot re-share (can_share=False, 403)
            bob_pool2 = (await bob_c.get("/api/v2/architecture/pool", headers=h_bob)).json()
            assert len(bob_pool2["middlewares"]) == 1 and bob_pool2["middlewares"][0]["can_share"] is False
            r_bob_reshare = await bob_c.post(
                f"/api/v2/architecture/pool/middlewares/{mw_id}/action",
                headers=h_bob,
                json={"action": "set_share", "share_all": False, "shared_system_ids": [sys2_id, sys3_id]},
            )
            assert r_bob_reshare.status_code == 403

            # Carol still cannot see it
            carol_pool = (await carol_c.get("/api/v2/architecture/pool", headers=h_carol)).json()
            assert len(carol_pool["middlewares"]) == 0

            # 4. Both Alice and Bob bind orddb001 into their canvases; unsharing sys2 is blocked (409)
            g_mw = {"nodes": [{"id": "n-mw", "type": "middleware", "position": {"x": 0, "y": 0}, "data": {"label": "orddb001", "middleware_id": mw_id}}], "edges": []}
            assert (await alice_c.put(f"/api/v2/architecture/systems/{sys1_id}/draft", headers=h_alice, json={"expected_draft_revision": 1, "graph": g_mw})).status_code == 200
            assert (await bob_c.put(f"/api/v2/architecture/systems/{sys2_id}/draft", headers=h_bob, json={"expected_draft_revision": 1, "graph": g_mw})).status_code == 200

            r_unshare_blocked = await alice_c.post(
                f"/api/v2/architecture/pool/middlewares/{mw_id}/action",
                headers=h_alice,
                json={"action": "set_share", "share_all": False, "shared_system_ids": []},
            )
            assert r_unshare_blocked.status_code == 409

            # Remove from sys2 canvas -> unshare succeeds
            assert (await bob_c.put(f"/api/v2/architecture/systems/{sys2_id}/draft", headers=h_bob, json={"expected_draft_revision": 2, "graph": {"nodes": [], "edges": []}})).status_code == 200
            r_unshare_ok = await alice_c.post(
                f"/api/v2/architecture/pool/middlewares/{mw_id}/action",
                headers=h_alice,
                json={"action": "set_share", "share_all": False, "shared_system_ids": []},
            )
            assert r_unshare_ok.status_code == 200 and r_unshare_ok.json()["shared_system_ids"] == []


async def test_linked_registered_system_services_hydration_and_validation(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_linked_sys.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            sys_a = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "ORDER", "name": "订单中心"})).json()["id"]
            sys_b = (await c.post("/api/v2/architecture/systems", headers=h, json={"code": "PAY", "name": "支付核心"})).json()["id"]

            assert (await c.get("/api/v2/architecture/systems/asys_not_found/services")).status_code == 404

            host_b = (await c.post(
                "/api/v2/architecture/pool/hosts",
                headers=h,
                json={"ciid": "CI-PAY-01", "host_name": "pay-vm-01", "service_ip": "10.66.1.8", "owner_system_id": sys_b},
            )).json()["id"]

            # 1. Before publish, /services falls back to draft_graph and returns only `service` nodes
            draft_b_v1 = {
                "nodes": [
                    {"id": "dom-1", "type": "domain", "position": {"x": 0, "y": 0}, "data": {"label": "pay.cup.local"}},
                    {"id": "svc-pay", "type": "service", "position": {"x": 0, "y": 100}, "data": {"label": "统一收单服务", "bound_host_ids": [host_b]}},
                    {"id": "svc-settle", "type": "service", "position": {"x": 200, "y": 100}, "data": {"label": "清分服务", "bound_host_ids": []}},
                ],
                "edges": [],
            }
            assert (await c.put(f"/api/v2/architecture/systems/{sys_b}/draft", headers=h, json={"expected_draft_revision": 1, "graph": draft_b_v1})).status_code == 200
            svcs_draft = (await c.get(f"/api/v2/architecture/systems/{sys_b}/services")).json()
            assert svcs_draft["source"] == "draft"
            assert [s["id"] for s in svcs_draft["services"]] == ["svc-settle", "svc-pay"]
            pay_svc = next(s for s in svcs_draft["services"] if s["id"] == "svc-pay")
            assert pay_svc["ips"] == ["10.66.1.8"]

            # 2. Publish sys_b v1, then add draft-only service -> /services prefers published v1
            r_pub1 = await c.post(f"/api/v2/architecture/systems/{sys_b}/publish", headers=h, json={"expected_draft_revision": 2, "summary": "v1"})
            assert r_pub1.status_code == 200
            rev_b = r_pub1.json()["canvas"]["system"]["draft_revision"]
            draft_b_dirty = {
                "nodes": draft_b_v1["nodes"] + [
                    {"id": "svc-unpub", "type": "service", "position": {"x": 400, "y": 100}, "data": {"label": "未发布实验服务", "bound_host_ids": []}},
                ],
                "edges": [],
            }
            r_dirty = await c.put(f"/api/v2/architecture/systems/{sys_b}/draft", headers=h, json={"expected_draft_revision": rev_b, "graph": draft_b_dirty})
            assert r_dirty.status_code == 200
            rev_b = r_dirty.json()["system"]["draft_revision"]
            svcs_pub = (await c.get(f"/api/v2/architecture/systems/{sys_b}/services")).json()
            assert svcs_pub["source"] == "published" and svcs_pub["published_version"] == 1
            assert {s["id"] for s in svcs_pub["services"]} == {"svc-pay", "svc-settle"}

            # 3. Validation blocks self-linking and nonexistent linked_system_id
            bad_self = {"nodes": [{"id": "ext-1", "type": "external", "position": {"x": 0, "y": 0}, "data": {"label": "自关联", "linked_system_id": sys_a}}], "edges": []}
            assert (await c.put(f"/api/v2/architecture/systems/{sys_a}/draft", headers=h, json={"expected_draft_revision": 1, "graph": bad_self})).status_code == 422
            bad_missing = {"nodes": [{"id": "ext-1", "type": "external", "position": {"x": 0, "y": 0}, "data": {"label": "幽灵", "linked_system_id": "asys_ghost"}}], "edges": []}
            assert (await c.put(f"/api/v2/architecture/systems/{sys_a}/draft", headers=h, json={"expected_draft_revision": 1, "graph": bad_missing})).status_code == 422

            # 4. Save valid link on sys_a and verify hydration on both draft & published views
            graph_a = {
                "nodes": [{
                    "id": "ext-pay",
                    "type": "external",
                    "position": {"x": 120, "y": 220},
                    "data": {
                        "label": "支付核心",
                        "linked_system_id": sys_b,
                        "linked_service_ids": ["svc-pay", "svc-pay", "svc-settle"],
                        "direction": "downstream",
                    },
                }],
                "edges": [],
            }
            r_save_a = await c.put(f"/api/v2/architecture/systems/{sys_a}/draft", headers=h, json={"expected_draft_revision": 1, "graph": graph_a})
            assert r_save_a.status_code == 200, r_save_a.text
            ext_node = r_save_a.json()["draft_graph"]["nodes"][0]
            assert ext_node["data"]["linked_service_ids"] == ["svc-pay", "svc-settle"]
            ls = ext_node["data"]["resolved"]["linked_system"]
            assert ls["code"] == "pay" and ls["source"] == "published" and ls["missing"] is False
            assert [s["label"] for s in ls["services"]] == ["统一收单服务", "清分服务"]
            assert ext_node["data"]["resolved"]["has_missing"] is False

            assert (await c.post(f"/api/v2/architecture/systems/{sys_a}/publish", headers=h, json={"expected_draft_revision": 2, "summary": "link pay"})).status_code == 200

            # 5. If sys_b publishes v2 removing `svc-settle`, sys_a's canvas marks that service missing live
            draft_b_v2 = {"nodes": [n for n in draft_b_v1["nodes"] if n["id"] != "svc-settle"], "edges": []}
            r_b2 = await c.put(f"/api/v2/architecture/systems/{sys_b}/draft", headers=h, json={"expected_draft_revision": rev_b, "graph": draft_b_v2})
            assert r_b2.status_code == 200
            assert (await c.post(f"/api/v2/architecture/systems/{sys_b}/publish", headers=h, json={"expected_draft_revision": r_b2.json()["system"]["draft_revision"], "summary": "drop settle"})).status_code == 200

            canvas_a = (await c.get(f"/api/v2/architecture/systems/{sys_a}/canvas")).json()
            for gkey in ("draft_graph", "published_graph"):
                res = canvas_a[gkey]["nodes"][0]["data"]["resolved"]
                assert res["has_missing"] is True
                svc_flags = {s["id"]: s["missing"] for s in res["linked_system"]["services"]}
                assert svc_flags == {"svc-pay": False, "svc-settle": True}


async def test_architecture_systems_list_visibility_and_linkable_catalog(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_vis.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(username="alice", display_name="Alice", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="bob", display_name="Bob", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
                User(username="carol", display_name="Carol", auth_source="local",
                     password_hash=hash_password("Password123!"), role="operator",
                     permissions=["arch:read", "arch:edit"], is_active=True),
            ])
            await sess.commit()

        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as bob_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as carol_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            h_alice = await _login(alice_c, "alice", "Password123!")
            h_bob = await _login(bob_c, "bob", "Password123!")
            h_carol = await _login(carol_c, "carol", "Password123!")

            s_alice = (await alice_c.post("/api/v2/architecture/systems", headers=h_alice, json={"code": "sa", "name": "Alice系统"})).json()["id"]
            s_bob = (await bob_c.post("/api/v2/architecture/systems", headers=h_bob, json={"code": "sb", "name": "Bob分享系统", "collaborators": ["alice"]})).json()["id"]
            s_carol = (await carol_c.post("/api/v2/architecture/systems", headers=h_carol, json={"code": "sc", "name": "Carol私有系统"})).json()["id"]

            # Non-admin sees only own + shared systems on /systems
            alice_visible = {s["id"] for s in (await alice_c.get("/api/v2/architecture/systems", headers=h_alice)).json()}
            assert alice_visible == {s_alice, s_bob}
            carol_visible = {s["id"] for s in (await carol_c.get("/api/v2/architecture/systems", headers=h_carol)).json()}
            assert carol_visible == {s_carol}

            # Admin sees all systems
            admin_visible = {s["id"] for s in (await admin_c.get("/api/v2/architecture/systems", headers=h_admin)).json()}
            assert admin_visible == {s_alice, s_bob, s_carol}

            # Linkable catalog returns all registered systems minimally for external linking
            linkable = (await alice_c.get("/api/v2/architecture/systems/linkable", headers=h_alice)).json()
            assert {s["id"] for s in linkable} == {s_alice, s_bob, s_carol}
            assert "collaborators" not in linkable[0]

            # A link grants a service reference, including when an admin publishes the source.
            systems = "/api/v2/architecture/systems"
            host = (await admin_c.post("/api/v2/architecture/pool/hosts", headers=h_admin, json={
                "ciid": "CI-PRIVATE", "host_name": "private", "service_ip": "10.66.1.8", "owner_system_id": s_carol,
            })).json()
            service = {
                "id": "svc", "type": "service", "position": {"x": 0, "y": 0},
                "data": {"label": "支付", "bound_host_ids": [host["id"]]},
            }
            external = {
                "id": "external", "type": "external", "position": {"x": 0, "y": 0},
                "data": {"label": "支付", "linked_system_id": s_carol, "linked_service_ids": ["svc"]},
            }
            for sid, node in ((s_carol, service), (s_alice, external)):
                res = await admin_c.post(f"{systems}/{sid}/publish", headers=h_admin, json={
                    "expected_draft_revision": 1, "graph": {"nodes": [node], "edges": []}, "summary": "发布",
                })
                assert res.status_code == 200, res.text
            refs = (await alice_c.get(f"{systems}/{s_carol}/services")).json()
            assert refs["services"] == [{"id": "svc", "label": "支付"}]
            detail = (await carol_c.get(f"{systems}/{s_carol}/services")).json()
            assert detail["services"][0]["ips"] == ["10.66.1.8"]
            for suffix in ("canvas", "versions/1", "diff?from_version=0&to_version=1"):
                res = await alice_c.get(f"{systems}/{s_alice}/{suffix}")
                assert res.status_code == 200 and "支付" in res.text
                assert "10.66.1.8" not in res.text and "bound_host_count" not in res.text
            assert "10.66.1.8" in (await admin_c.get(f"{systems}/{s_alice}/versions/1")).text


async def test_update_system_code_and_aliases(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_upd.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as c:
            h = await _login(c, "admin", "Password123!")
            r1 = await c.post(
                "/api/v2/architecture/systems",
                headers=h,
                json={"code": "ORDER_API", "name": "订单中心系统", "aliases": ["订单", " 订单 ", "order_sys"]},
            )
            assert r1.status_code == 200
            sys1 = r1.json()
            assert sys1["code"] == "order_api"
            assert sys1["aliases"] == ["订单", "order_sys"]

            r2 = await c.post("/api/v2/architecture/systems", headers=h, json={"code": "pay", "name": "支付系统"})
            assert r2.status_code == 200

            # Duplicate code -> 409
            r_dup = await c.put(f"/api/v2/architecture/systems/{sys1['id']}", headers=h, json={"code": "PAY"})
            assert r_dup.status_code == 409

            # Empty code -> 422
            r_empty = await c.put(f"/api/v2/architecture/systems/{sys1['id']}", headers=h, json={"code": "   "})
            assert r_empty.status_code == 422

            # Self code no-op + aliases update
            r_same = await c.put(
                f"/api/v2/architecture/systems/{sys1['id']}",
                headers=h,
                json={"code": "order_api", "aliases": ["订单中心", "ORDER_SYS", "order_sys"]},
            )
            assert r_same.status_code == 200
            assert r_same.json()["code"] == "order_api"
            assert r_same.json()["aliases"] == ["订单中心", "ORDER_SYS"]

            # Valid code change
            r_ok = await c.put(
                f"/api/v2/architecture/systems/{sys1['id']}",
                headers=h,
                json={"code": "ORDER_API_V2", "name": "订单中心二期", "aliases": ["订单二期"]},
            )
            assert r_ok.status_code == 200
            body = r_ok.json()
            assert body["code"] == "order_api_v2"
            assert body["name"] == "订单中心二期"
            assert body["aliases"] == ["订单二期"]






async def test_only_one_writer_can_save_the_same_draft_revision(tmp_path, monkeypatch):
    import asyncio

    from app.auth.service import Principal
    from app.db.models import ArchSystem
    from app.db.session import Database
    from app.domains.architecture import service

    db = Database(f"sqlite+aiosqlite:///{tmp_path / 'draft.db'}")
    await db.init_schema()
    actor = Principal(user_id="editor", username="editor", role="admin", display_name="Editor")
    try:
        async with db.session_factory() as session:
            session.add(ArchSystem(id="s", code="s", name="S", owner_username="editor"))
            await session.commit()

        # Both requests have read revision 1 before either is allowed to write.
        barrier = asyncio.Barrier(2)
        validate = service._validate_graph_allocations

        async def wait_after_validation(*args, **kwargs):
            await validate(*args, **kwargs)
            await barrier.wait()

        monkeypatch.setattr(service, "_validate_graph_allocations", wait_after_validation)

        async def save(label):
            async with db.session_factory() as session:
                graph = {"nodes": [{"id": label, "type": "service", "position": {"x": 0, "y": 0}, "data": {}}], "edges": []}
                try:
                    await service.save_draft(session, system_id="s", graph=graph, expected_draft_revision=1, principal=actor)
                    return label
                except service.ArchConflictError:
                    return None

        results = await asyncio.wait_for(asyncio.gather(save("a"), save("b")), timeout=10)
        assert results.count(None) == 1
        async with db.session_factory() as session:
            stored = await session.get(ArchSystem, "s")
            assert stored.draft_revision == 2
            assert stored.draft_graph["nodes"][0]["id"] == next(r for r in results if r)
    finally:
        await db.close()


async def test_pool_admin_delete_and_imported_external_edit_permissions(tmp_path: Path) -> None:
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path, APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'arch_del_ext.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="Password123!",
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with app.state.db.session_factory() as sess:
            sess.add_all([
                User(
                    username="alice", display_name="Alice", auth_source="local",
                    password_hash=hash_password("Password123!"), role="operator",
                    permissions=["arch:read", "arch:edit"], is_active=True,
                ),
                User(
                    username="collab_ro", display_name="CollabRead", auth_source="local",
                    password_hash=hash_password("Password123!"), role="viewer",
                    permissions=["arch:read"], is_active=True,
                ),
                User(
                    username="bob", display_name="Bob", auth_source="local",
                    password_hash=hash_password("Password123!"), role="operator",
                    permissions=["arch:read", "arch:edit"], is_active=True,
                ),
                User(
                    username="arch_mgr", display_name="ArchMgr", auth_source="local",
                    password_hash=hash_password("Password123!"), role="operator",
                    permissions=["arch:read", "arch:edit", "arch:manage"], is_active=True,
                ),
            ])
            await sess.commit()

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as admin_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as mgr_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as alice_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as collab_c, \
                   httpx.AsyncClient(transport=transport, base_url="http://test") as bob_c:
            h_admin = await _login(admin_c, "admin", "Password123!")
            h_mgr = await _login(mgr_c, "arch_mgr", "Password123!")
            h_alice = await _login(alice_c, "alice", "Password123!")
            h_collab = await _login(collab_c, "collab_ro", "Password123!")
            h_bob = await _login(bob_c, "bob", "Password123!")

            # Alice creates a system and adds collab_ro as collaborator
            r_sys = await alice_c.post(
                "/api/v2/architecture/systems",
                headers=h_alice,
                json={"code": "paycore", "name": "核心支付", "collaborators": ["collab_ro"]},
            )
            assert r_sys.status_code == 200, r_sys.text
            sys_id = r_sys.json()["id"]

            # Import VM, middleware, storage, and external systems into Alice's system
            wb = _build_synthetic_xlsx(
                hosts=[{"ciid": "CI-DEL-1", "host_name": "pay-vm-01", "service_ip": "10.88.1.10"}],
                mysql=[{"name": "pay-db-01", "addr": '["10.88.2.10:3306"]'}],
                nfs=[{"nfs_direct_name": "10.88.9.10:/pay_share"}],
            )
            assert (await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("base.xlsx", wb, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )).status_code == 200

            # Also create a container manually
            r_ctr = await alice_c.post(
                "/api/v2/architecture/pool/hosts",
                headers=h_alice,
                json={"resource_type": "container", "host_name": "pay-ctr-01", "service_ip": "19.17.1.10", "owner_system_id": sys_id},
            )
            assert r_ctr.status_code == 200, r_ctr.text
            ctr_id = r_ctr.json()["id"]

            net_xlsx = _build_synthetic_network_xlsx([
                ("10.88.1.*", "网联前置", "10.200.10.1\n10.200.10.2", "8443"),
                ("10.88.1.*", "人行清算", "10.200.20.1", "443"),
            ])
            assert (await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys_id, "mode": "full_reconcile"},
                files={"file": ("net.xlsx", net_xlsx, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )).status_code == 200

            # Pool flags check: alice sees can_delete=False, can_edit=True on externals; admin sees both True
            alice_pool = (await alice_c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            assert alice_pool["hosts"][0]["can_delete"] is False
            assert alice_pool["externals"][0]["can_delete"] is False
            assert alice_pool["externals"][0]["can_edit"] is True

            admin_pool = (await admin_c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            assert admin_pool["hosts"][0]["can_delete"] is True
            assert admin_pool["externals"][0]["can_delete"] is True
            assert admin_pool["externals"][0]["can_edit"] is True
            manager_pool = (await mgr_c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            for kind in ("hosts", "containers", "middlewares", "storages", "externals"):
                assert manager_pool[kind][0]["can_delete"] is False
                assert manager_pool[kind][0]["can_share"] is True

            host_id = admin_pool["hosts"][0]["id"]
            mw_id = admin_pool["middlewares"][0]["id"]
            stg_id = admin_pool["storages"][0]["id"]
            ext_a = next(e for e in admin_pool["externals"] if e["peer_system_name"] == "网联前置")
            ext_b = next(e for e in admin_pool["externals"] if e["peer_system_name"] == "人行清算")

            # Bind ext_a onto canvas to verify 409 protection on delete + hydration update on edit
            r_draft = await alice_c.put(
                f"/api/v2/architecture/systems/{sys_id}/draft",
                headers=h_alice,
                json={
                    "expected_draft_revision": 1,
                    "graph": {
                        "nodes": [
                            {"id": "ext-node-1", "type": "external", "position": {"x": 20, "y": 20}, "data": {"label": "网联前置", "external_id": ext_a["id"], "direction": "downstream"}},
                        ],
                        "edges": [],
                    },
                },
            )
            assert r_draft.status_code == 200

            # 1) Imported external edit: owner (alice), collaborator (collab_ro), and admin can edit; unrelated bob cannot (403)
            r_bob_ext = await bob_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_bob,
                json={"peer_system_name": "非法修改", "direction": "upstream", "peer_ips": ["1.1.1.1"], "peer_ports": ["80"]},
            )
            assert r_bob_ext.status_code == 403

            # Validation errors: empty name (422), invalid direction (422), duplicate peer name (409)
            assert (await alice_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_alice,
                json={"peer_system_name": "   "},
            )).status_code == 422
            assert (await alice_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_alice,
                json={"direction": "invalid_dir"},
            )).status_code == 422
            assert (await alice_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_alice,
                json={"peer_system_name": "人行清算"},
            )).status_code == 409

            # Owner edits name, direction, IPs, ports
            r_alice_ext = await alice_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_alice,
                json={
                    "peer_system_name": "网联清算前置-新",
                    "direction": "bidirectional",
                    "peer_ips": ["10.200.10.1", "10.200.10.3", "10.200.10.1"],
                    "peer_ports": ["8443", "9443"],
                },
            )
            assert r_alice_ext.status_code == 200, r_alice_ext.text
            upd_ext = r_alice_ext.json()
            assert upd_ext["peer_system_name"] == "网联清算前置-新"
            assert upd_ext["direction"] == "bidirectional"
            assert upd_ext["peer_ips"] == ["10.200.10.1", "10.200.10.3"]
            assert upd_ext["peer_ports"] == ["8443", "9443"]

            # Collaborator can also update IPs/ports
            r_collab_ext = await collab_c.put(
                f"/api/v2/architecture/pool/externals/{ext_a['id']}",
                headers=h_collab,
                json={
                    "peer_system_name": "网联清算前置-新",
                    "direction": "bidirectional",
                    "peer_ips": ["10.200.10.9"],
                    "peer_ports": ["18443"],
                },
            )
            assert r_collab_ext.status_code == 200, r_collab_ext.text

            # Canvas hydration reflects updated external info
            canvas = (await alice_c.get(f"/api/v2/architecture/systems/{sys_id}/canvas")).json()
            hydrated_ext = canvas["draft_graph"]["nodes"][0]["data"]["resolved"]["external"]
            assert hydrated_ext["peer_system_name"] == "网联清算前置-新"
            assert hydrated_ext["peer_ips"] == ["10.200.10.9"]
            assert hydrated_ext["peer_ports"] == ["18443"]

            # 2) Even arch:manage alone does not permit deleting pool assets.
            for del_path in (
                f"/api/v2/architecture/pool/hosts/{host_id}",
                f"/api/v2/architecture/pool/hosts/{ctr_id}",
                f"/api/v2/architecture/pool/middlewares/{mw_id}",
                f"/api/v2/architecture/pool/storages/{stg_id}",
                f"/api/v2/architecture/pool/externals/{ext_b['id']}",
            ):
                assert (await alice_c.delete(del_path, headers=h_alice)).status_code == 403
                assert (await collab_c.delete(del_path, headers=h_collab)).status_code == 403
                assert (await mgr_c.delete(del_path, headers=h_mgr)).status_code == 403

            assert (await mgr_c.post(
                "/api/v2/architecture/pool/batch-delete",
                headers=h_mgr, json={"kind": "containers", "asset_ids": [ctr_id]},
            )).status_code == 403

            # Referenced external returns 409 even for admin until removed from canvas
            assert (await admin_c.delete(f"/api/v2/architecture/pool/externals/{ext_a['id']}", headers=h_admin)).status_code == 409

            # Clear the reference so the administrator can delete all pool asset types.
            assert (await alice_c.put(
                f"/api/v2/architecture/systems/{sys_id}/draft",
                headers=h_alice,
                json={"expected_draft_revision": 2, "graph": {"nodes": [], "edges": []}},
            )).status_code == 200

            assert (await admin_c.delete(f"/api/v2/architecture/pool/hosts/{ctr_id}", headers=h_admin)).status_code == 200
            assert (await admin_c.delete(f"/api/v2/architecture/pool/hosts/{host_id}", headers=h_admin)).status_code == 200
            assert (await admin_c.delete(f"/api/v2/architecture/pool/middlewares/{mw_id}", headers=h_admin)).status_code == 200
            assert (await admin_c.delete(f"/api/v2/architecture/pool/storages/{stg_id}", headers=h_admin)).status_code == 200
            assert (await admin_c.delete(f"/api/v2/architecture/pool/externals/{ext_a['id']}", headers=h_admin)).status_code == 200
            assert (await admin_c.delete(f"/api/v2/architecture/pool/externals/{ext_b['id']}", headers=h_admin)).status_code == 200

            # Verify pool is empty and hard-deleted CIID can be re-imported
            empty_pool = (await admin_c.get(f"/api/v2/architecture/pool?owner_system_id={sys_id}")).json()
            assert empty_pool["summary"]["host_total"] == 0
            assert empty_pool["summary"]["container_total"] == 0
            assert empty_pool["summary"]["mw_total"] == 0
            assert empty_pool["summary"]["storage_total"] == 0
            assert empty_pool["summary"]["external_total"] == 0

            r_reimp = await alice_c.post(
                "/api/v2/architecture/import/commit",
                headers=h_alice,
                data={"system_id": sys_id, "mode": "upsert_only"},
                files={"file": ("reimp.xlsx", wb, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
            )
            assert r_reimp.status_code == 200 and r_reimp.json()["summary"]["created"] == 3
