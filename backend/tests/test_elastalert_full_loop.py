"""End-to-end tests for ElastAlert V2: AST patcher, 24h ES simulation, Rule Engineer Agent, and Gateway V2 approval/rollback loop."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "gateway"))
from elastalert_gateway_v2.app import create_gateway_app  # noqa: E402
from elastalert_gateway_v2.config import GatewayConfig  # noqa: E402

from app.agent_sdk.llm import LLMStreamChunk, LLMToolCall
from app.config import Settings
from app.domains.elastalert.rules_engine import PatchOp, apply_restricted_patch, simulate_rule_hits
from app.main import create_app

GW_TOKEN = "shared-prod-gateway-token-2026-secure"

SEED_RULE = """# 生产核心注释：支付网关超时告警（切勿删除）
es_host: 10.0.1.8
es_port: 9200
es_password: InitialDiskPassword
name: pay_gw_timeout
type: frequency
index: pay-prod-*
num_events: 5
timeframe:
  minutes: 5
team: 支付团队
system: 交易核心
alert:
  - alertmanager
"""


def test_comment_preserving_yaml_ast_patch_and_secret_guard() -> None:
    res = apply_restricted_patch(
        SEED_RULE,
        [
            PatchOp(op="test", path="/num_events", value=5),
            PatchOp(op="replace", path="/num_events", value=12),
            PatchOp(op="add", path="/realert", value={"minutes": 15}),
        ],
        path_label="pay/core/timeout.yaml",
    )
    patched = res["patched_yaml"]
    assert "# 生产核心注释：支付网关超时告警（切勿删除）" in patched
    assert "num_events: 12" in patched
    assert "realert:" in patched
    assert "-num_events: 5" in res["unified_diff"]
    assert "+num_events: 12" in res["unified_diff"]
    assert len(res["semantic_diff"]) == 2

    # Protected root fields & secret keys strictly forbidden
    for bad_path in ("/es_password", "/es_host", "/import", "/enhancements"):
        with pytest.raises(PermissionError):
            apply_restricted_patch(SEED_RULE, [PatchOp(op="replace", path=bad_path, value="hacked")])

    # Replacing empty/null scalar and long nested strings (>80 chars with spaces) must produce valid YAML
    import yaml
    from app.domains.elastalert.rules_engine import validate_channel_config

    for empty_src in ("name: a\nteam:\nsystem: b\n", "name: a\nteam: \nsystem: b\n"):
        patched_empty = apply_restricted_patch(empty_src, [PatchOp(op="replace", path="/team", value="核心业务组")])
        assert yaml.safe_load(patched_empty["patched_yaml"])["team"] == "核心业务组"

    long_notify = "alice_ops_01,bob_ops_02,charlie_ops_03,david_ops_04,eric_ops_05,frank_ops_06 extra_person_07"
    nested_src = "name: a\nalertmanager_labels:\n  notify: alice\n  source: ELK\n"
    patched_long = apply_restricted_patch(nested_src, [PatchOp(op="replace", path="/alertmanager_labels/notify", value=long_notify)])
    assert yaml.safe_load(patched_long["patched_yaml"])["alertmanager_labels"]["notify"] == long_notify

    # Channel config validator allows description but still blocks script directives
    validate_channel_config({"alert": ["alertmanager"], "alertmanager_annotations": {"description": "中文描述"}})
    with pytest.raises(ValueError):
        validate_channel_config({"painless_script": "evil"})


async def test_es_24h_hit_simulation_risk_grades() -> None:
    def _mock_es(counts: list[int]) -> httpx.MockTransport:
        buckets = [{"key_as_string": f"2026-11-24T{i:02d}:00:00Z", "doc_count": c} for i, c in enumerate(counts)]
        total = sum(counts)
        return httpx.MockTransport(
            lambda req: httpx.Response(200, json={"hits": {"total": {"value": total}, "hits": [{"_source": {"message": "OrderTimeout"}}]}, "aggregations": {"per_hour": {"buckets": buckets}}})
        )

    r_zero = await simulate_rule_hits(endpoint="http://es:9200", username="", secret="", verify_tls=False, index_pattern="pay-*", rule_filter=None, threshold=5, transport=_mock_es([0] * 24))
    assert r_zero["risk_level"] == "zero_hits"

    r_storm = await simulate_rule_hits(endpoint="http://es:9200", username="", secret="", verify_tls=False, index_pattern="pay-*", rule_filter=None, threshold=5, transport=_mock_es([20] * 24))
    assert r_storm["risk_level"] == "storm_risk"

    r_ok = await simulate_rule_hits(endpoint="http://es:9200", username="", secret="", verify_tls=False, index_pattern="pay-*", rule_filter=None, threshold=5, transport=_mock_es([0] * 22 + [6, 7]))
    assert r_ok["risk_level"] == "healthy" and r_ok["estimated_alerts"] == 2


class _ScriptedLLM:
    def __init__(self, turns: list[list[LLMStreamChunk]]) -> None:
        self._turns = list(turns)

    async def stream_chat(self, *, profile, messages, tools=None):  # noqa: ANN001
        chunks = self._turns.pop(0) if self._turns else [LLMStreamChunk(kind="content", text="ok"), LLMStreamChunk(kind="done")]
        for ch in chunks:
            yield ch


@pytest.mark.parametrize("followup_failure", [None, "inventory", "audit", "ledger", "ledger+inventory"])
async def test_platform_gateway_v2_full_approval_apply_rollback_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, followup_failure: str | None,
) -> None:
    gw_rules = tmp_path / "gw_rules"
    gw_backups = tmp_path / "gw_backups"
    (gw_rules / "pay" / "core").mkdir(parents=True)
    gw_backups.mkdir(parents=True)
    rule_file = gw_rules / "pay" / "core" / "timeout.yaml"
    rule_file.write_text(SEED_RULE, encoding="utf-8")

    gw_app = create_gateway_app(GatewayConfig(token=GW_TOKEN, rules_dir=gw_rules, backup_dir=gw_backups, allow_self_approval=False))
    gw_transport = httpx.ASGITransport(app=gw_app)
    es_transport = httpx.MockTransport(
        lambda req: httpx.Response(200, json={"hits": {"total": {"value": 12}, "hits": []}, "aggregations": {"per_hour": {"buckets": [{"key_as_string": "2026-11-24T10:00:00Z", "doc_count": 12}]}}})
    )

    llm = _ScriptedLLM([
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="t1", name="search_rules", arguments='{"query":"timeout"}')])],
        [LLMStreamChunk(kind="content", text="已检索到 pay/core/timeout.yaml 规则。"), LLMStreamChunk(kind="done")],
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "app_data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'm2.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm, elastalert_gateway_transport=gw_transport, elastalert_es_transport=es_transport)

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://app") as admin_c, httpx.AsyncClient(transport=transport, base_url="http://app") as bob_c:
            # 1. Admin logs in & creates second approver user 'bob'
            r_login = await admin_c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})
            assert r_login.status_code == 200
            ah = {"x-csrf-token": r_login.json()["csrf_token"]}
            assert (await admin_c.post("/api/v2/auth/users", headers=ah, json={"username": "bob", "display_name": "Bob Approver", "password": "BobPassword123!", "permissions": ["elastalert:read", "elastalert:propose", "elastalert:approve"]})).status_code == 200
            r_bob = await bob_c.post("/api/v2/auth/login", json={"username": "bob", "password": "BobPassword123!"})
            bh = {"x-csrf-token": r_bob.json()["csrf_token"]}

            # 2. Configure shared ES cluster + ElastAlert Target (1-line token!) + Sync inventory
            assert (await admin_c.put("/api/v2/settings/datasources/es_pay", headers=ah, json={"id": "es_pay", "name": "支付ES", "kind": "elasticsearch", "endpoint": "https://es-pay.internal:9200", "username": "ea_svc", "secret": "MaterializedProdPwd999"})).status_code == 200
            assert (await admin_c.put("/api/v2/elastalert/targets/prod_ea", headers=ah, json={"id": "prod_ea", "name": "生产告警集群", "env": "prod", "gateway_url": "http://gw.internal:9100", "token": GW_TOKEN, "default_cluster_id": "es_pay"})).status_code == 200
            r_sync = await admin_c.post("/api/v2/elastalert/targets/prod_ea/sync", headers=ah)
            assert r_sync.status_code == 200 and r_sync.json()["upserted"] == 1

            rules = (await admin_c.get("/api/v2/elastalert/rules")).json()
            assert len(rules) == 1
            rule_id = rules[0]["id"]
            detail = (await admin_c.get(f"/api/v2/elastalert/rules/{rule_id}")).json()
            assert "InitialDiskPassword" not in detail["redacted_yaml"]
            assert len(detail["form_schema"]["fields"]) >= 6

            # 3. 24h ES simulation + comment-preserving preview-patch + propose
            sim = (await admin_c.post(f"/api/v2/elastalert/rules/{rule_id}/simulate", headers=ah, json={"lookback_hours": 24})).json()
            assert sim["total_hits"] == 12
            prev = (await admin_c.post(f"/api/v2/elastalert/rules/{rule_id}/preview-patch", headers=ah, json={"operations": [{"op": "replace", "path": "/num_events", "value": 8}]})).json()
            assert prev["validation"]["ok"] is True
            prop = (await admin_c.post("/api/v2/elastalert/rules/propose", headers=ah, json={
                "action": "update", "target_id": "prod_ea", "relative_path": "pay/core/timeout.yaml",
                "redacted_yaml": prev["redacted_yaml"], "preview_digest": prev["preview_digest"],
                "expected_sha256": prev["expected_sha256"], "cluster_id": "es_pay",
                "reason": "降低误报调高阈值到 8", "unified_diff": prev["unified_diff"],
                "semantic_diff": prev["semantic_diff"], "simulation": sim,
            })).json()
            apr_id = prop["approval_id"]

            # 4. Self-approval by admin MUST be rejected (403)
            assert (await admin_c.post(f"/api/v2/approvals/{apr_id}/approve", headers=ah, json={"expected_version": 1})).status_code == 403

            async def fail_followup(*args, **kwargs):
                raise TimeoutError("internal-only failure details")

            if followup_failure in ("inventory", "ledger+inventory"):
                monkeypatch.setattr("app.domains.elastalert.service.sync_target_inventory", fail_followup)
            if followup_failure == "audit":
                monkeypatch.setattr("app.approvals.api.record_audit", fail_followup)

            async def check_receipt(response: httpx.Response) -> None:
                receipt = response.json()
                saved = (await bob_c.get(f"/api/v2/approvals/{apr_id}")).json()
                assert saved["status"] == receipt["status"]
                assert saved["result"] == receipt["result"]
                assert saved["result"]["operation_id"]
                warnings = saved["result"].get("warnings") or []
                expected = []
                if receipt["status"] == "rolled_back" and followup_failure in ("ledger", "ledger+inventory"):
                    expected.append("回滚标记")
                if followup_failure in ("inventory", "ledger+inventory"):
                    expected.append("台账同步失败")
                if followup_failure == "audit":
                    expected.append("审计记录写入失败")
                assert len(warnings) == len(expected)
                assert all(any(part in w for w in warnings) for part in expected)
                assert "internal-only" not in response.text

            # 5. Bob approves -> Gateway V2 preserves original production es_host & disk password (NEVER overwrites with OA endpoint!)
            r_app = await bob_c.post(f"/api/v2/approvals/{apr_id}/approve", headers=bh, json={"expected_version": 1, "comment": "核验通过"})
            assert r_app.status_code == 200 and r_app.json()["status"] == "applied"
            await check_receipt(r_app)
            disk_after = rule_file.read_text(encoding="utf-8")
            assert "# 生产核心注释：支付网关超时告警（切勿删除）" in disk_after
            assert "num_events: 8" in disk_after
            assert "10.0.1.8" in disk_after and "InitialDiskPassword" in disk_after
            assert "es-pay.internal" not in disk_after and "MaterializedProdPwd999" not in disk_after

            # 5b. Create a cloned rule with clone_es_from_path -> Gateway locally copies prod es_host/password without OA exposure!
            p_new = (await admin_c.post("/api/v2/elastalert/rules/preview-new", headers=ah, json={
                "target_id": "prod_ea", "relative_path": "pay/core/timeout_clone.yaml",
                "rule_spec": {"name": "timeout_clone", "type": "frequency", "index": "pay-prod-*", "num_events": 3, "timeframe": {"minutes": 5}, "notify": "ops1"},
            })).json()
            assert p_new["validation"]["ok"] is True
            prop_c = (await admin_c.post("/api/v2/elastalert/rules/propose", headers=ah, json={
                "action": "create", "target_id": "prod_ea", "relative_path": "pay/core/timeout_clone.yaml",
                "redacted_yaml": p_new["redacted_yaml"], "preview_digest": p_new["preview_digest"],
                "clone_es_from_path": "pay/core/timeout.yaml", "reason": "按句克隆验证生产 ES 头本地复制",
            })).json()
            r_cl = await bob_c.post(f"/api/v2/approvals/{prop_c['approval_id']}/approve", headers=bh, json={"expected_version": 1})
            assert r_cl.status_code == 200 and r_cl.json()["status"] == "applied"
            clone_disk = (gw_rules / "pay" / "core" / "timeout_clone.yaml").read_text(encoding="utf-8")
            assert "10.0.1.8" in clone_disk and "InitialDiskPassword" in clone_disk and "es-pay.internal" not in clone_disk

            # 6. Bob triggers 1-Click Rollback -> exact original file restored!
            if followup_failure in ("ledger", "ledger+inventory"):
                from elastalert_gateway_v2 import service as gateway_service

                write = gateway_service._atomic_write

                def fail_mark(target: Path, data: bytes) -> None:
                    if target.parent == gw_backups:
                        raise OSError("internal-only ledger failure")
                    write(target, data)

                monkeypatch.setattr(gateway_service, "_atomic_write", fail_mark)
            r_rb = await bob_c.post(f"/api/v2/approvals/{apr_id}/rollback", headers=bh, json={"expected_version": r_app.json()["version"], "comment": "验证回滚"})
            assert r_rb.status_code == 200 and r_rb.json()["status"] == "rolled_back"
            await check_receipt(r_rb)
            assert r_rb.json()["result"]["rollback"]["rolled_back_operation_id"] == r_app.json()["result"]["operation_id"]
            if followup_failure == "ledger+inventory":
                assert r_rb.json()["result"]["apply_warnings"] == r_app.json()["result"]["warnings"]
            assert "num_events: 5" in rule_file.read_text(encoding="utf-8")

            # 7. Rule Engineer Agent SSE emits rule_table card
            sse = await admin_c.post("/api/v2/chat/stream", headers=ah, json={"message": "查一下 timeout 告警规则", "explicit_domain": "elastalert"})
            assert sse.status_code == 200 and "rule_table" in sse.text


def test_production_canonical_yaml_layout_and_notify_pointer_patch():
    import yaml
    from app.domains.elastalert.form_schema import derive_form_schema
    from app.domains.elastalert.rules_engine import render_new_rule_yaml

    res = render_new_rule_yaml(
        {
            "name": "ord-order-fail",
            "type": "frequency",
            "index": "ord-prod-*",
            "num_events": 3,
            "timeframe": {"minutes": 5},
            "filter": [{"query": {"query_string": {"query": 'message: "ORDER_FAIL"'}}}],
            "alert_subject": "生成支付订单失败",
            "notify": "zhangsan,lisi",
            "team": "核心业务组",
            "system": "ORD",
            "module": "ORDER-SVC",
        },
        baseline_alertmanager={"alertmanager_hosts": ["http://am.internal:9093"]},
    )
    doc = yaml.safe_load(res["redacted_yaml"])
    expected_order = [
        "name", "type", "index", "use_count_query", "num_events", "timeframe", "timestamp_field",
        "filter", "alert", "alertmanager_hosts", "alertmanager_api_version", "alertmanager_alertname",
        "alertmanager_annotations", "alertmanager_labels", "alert_subject", "alert_text_type",
        "alert_text", "alert_text_kw", "team", "env", "system", "module",
    ]
    assert list(doc.keys()) == expected_order
    assert doc["alertmanager_api_version"] == "v2"
    assert doc["alertmanager_annotations"] == {"severity": "notice"}
    assert doc["alertmanager_labels"] == {"source": "ELK日志监控", "notify": "zhangsan,lisi"}
    assert doc["env"] == "生产环境"

    schema = derive_form_schema(res["redacted_yaml"])
    field_keys = {f["key"] for f in schema["fields"]}
    for invariant in ("alert", "alertmanager_hosts", "alertmanager_api_version", "alertmanager_annotations", "alert_text_type", "alert_text_kw", "timestamp_field"):
        assert invariant not in field_keys
    notify_field = next(f for f in schema["fields"] if f["key"] == "notify")
    assert notify_field["pointer"] == "/alertmanager_labels/notify"
    assert notify_field["value"] == "zhangsan,lisi"
    assert schema["protocol_summary"]["api_version"] == "v2"

    patched = apply_restricted_patch(
        res["redacted_yaml"],
        [PatchOp(op="replace", path="/alertmanager_labels/notify", value="zhangsan,wangwu")],
        path_label="core/order/ord-order-fail.yaml",
    )
    pdoc = yaml.safe_load(patched["patched_yaml"])
    assert pdoc["alertmanager_labels"] == {"source": "ELK日志监控", "notify": "zhangsan,wangwu"}


@pytest.mark.asyncio
async def test_rule_summarizer_and_filter_synthesizer():
    from app.agent_sdk.llm import LLMStreamChunk
    from app.domains.elastalert.sentence_helper import summarize_rule_doc, synthesize_filter_from_logs, synthesize_rule_hybrid

    # 1. frequency / percentage_match / change summaries & high_sensitivity flag
    freq_s = summarize_rule_doc("""name: ord-pay-fail
type: frequency
index: ord-prod-*
num_events: 1
timeframe:
  minutes: 1
filter:
  - query:
      query_string:
        query: 'message: "生成支付订单失败"'
alert_subject: 生成支付订单失败
alertmanager_labels:
  source: ELK日志监控
  notify: zhangsan,lisi
""")
    assert freq_s["alert_subject"] == "生成支付订单失败" and freq_s["notify"] == ["zhangsan", "lisi"]
    assert "1分钟" in freq_s["trigger_summary"] and "high_sensitivity" in freq_s["health_flags"]

    pct_s = summarize_rule_doc("""name: verify-check-succper
type: percentage_match
index: verify-svc
buffer_time: {minutes: 5}
min_percentage: 80
filter:
  - query: {query_string: {query: 'message: "get from respCdVerify"'}}
match_bucket_filter:
  - term: {resp_code.keyword: "0000"}
""")
    assert "< 80%" in pct_s["trigger_summary"] and "resp_code.keyword:0000" in pct_s["trigger_summary"]

    chg_s = summarize_rule_doc("""name: cdh-hbck-fail
type: change
index: hbs-monitoring
timeframe: {minutes: 10}
compare_key: Status.keyword
query_key: host.keyword
""")
    assert "Status.keyword 值变更" in chg_s["trigger_summary"] and "host.keyword" in chg_s["filter_preview"]

    # 2. Positive/negative log diff + NL intent slots + Chinese quoted keyword & wildcard ownership
    syn = synthesize_filter_from_logs(
        positive_log="2026-11-24 ERROR [pay-svc] 生成支付订单失败: TimeoutException downstream 504",
        negative_log="2026-11-24 INFO [pay-svc] 生成支付订单失败后重试成功 retry_ok",
        intent="5分钟内出现3次支付订单失败告警",
    )
    assert syn["positive_matched"] is True and syn["negative_excluded"] is True
    assert syn["suggested_num_events"] == 3 and syn["suggested_timeframe_minutes"] == 5

    hints = [
        {"index": "verify-svc", "dir": "core/billing", "team": "通用受理", "system": "账单服务", "module": "OPS"},
        {"index": "order-api*", "dir": "core/order", "team": "核心业务组", "system": "订单中心服务", "module": "核心平台"},
    ]
    r_nl = synthesize_filter_from_logs(intent="监控 verify-svc 索引，10分钟内出现5次连接池耗尽通知 zhangsan,lisi", catalog_hints=hints)
    assert r_nl["suggested_index"] == "verify-svc" and r_nl["suggested_notify"] == "zhangsan,lisi"
    assert r_nl["query_string"] == 'message: "连接池耗尽"' and r_nl["suggested_relative_path"].startswith("core/billing/")

    r_pct = synthesize_filter_from_logs(intent="监控 promo_campaign 索引 OCR调用成功率低于80%告警", catalog_hints=hints)
    assert r_pct["rule_type"] == "percentage_match" and r_pct["suggested_threshold_key"] == "min_percentage" and r_pct["suggested_threshold"] == 80

    r_real = synthesize_filter_from_logs(
        intent='监控 order-api-2026索引，关键字 “send requesyt failed ” 5 分钟内累计 3 次就通知 ops_alice，ops_bob，发送告警“中央平台请求超时”，所属团队/系统（核心业务组/订单中心/order-api-2026 ）',
        catalog_hints=hints,
    )
    assert r_real["suggested_index"] == "order-api-2026" and r_real["query_string"] == 'message: "send requesyt failed"'
    assert r_real["suggested_notify"] == "ops_alice,ops_bob" and r_real["suggested_subject"] == "中央平台请求超时"
    assert r_real["suggested_team"] == "核心业务组" and r_real["suggested_system"] == "订单中心服务"
    assert r_real["suggested_module"] == "order-api-2026" and r_real["suggested_relative_path"].startswith("core/order/")

    # 3. Hybrid LLM-first path uses configured LLM and validates samples deterministically
    class FakeLLM:
        async def stream_chat(self, *, profile, messages, tools=None):
            yield LLMStreamChunk(kind="content", text='{"rule_type":"frequency","query_string":"message: \\"respCd=ERR0013\\"","matched_terms":["respCd=ERR0013"],"excluded_terms":[],"suggested_index":"verify-svc","suggested_notify":"alice","suggested_subject":"上游通道超时告警","suggested_name":"verify-bank-timeout","suggested_threshold":5,"suggested_threshold_key":"num_events","suggested_timeframe_unit":"minutes","suggested_timeframe_value":3}')
            yield LLMStreamChunk(kind="done")

    r_llm = await synthesize_rule_hybrid(
        positive_log="2026-11-24 ERROR respCd=ERR0013 upstream timeout",
        intent="3分钟超过5次通知alice",
        catalog_hints=hints,
        llm_profile={"base_url": "https://llm.example/v1", "model": "qwen-test", "api_key": "k"},
        llm_client=FakeLLM(),
    )
    assert r_llm["engine"] == "llm:qwen-test" and r_llm["suggested_index"] == "verify-svc" and r_llm["positive_matched"] is True



@pytest.mark.asyncio
async def test_create_rule_es_cluster_probe_and_dual_plane_routing(tmp_path: Path) -> None:
    gw_rules = tmp_path / "gw_rules"
    gw_backups = tmp_path / "gw_backups"
    gw_rules.mkdir()
    gw_backups.mkdir()
    gw_app = create_gateway_app(GatewayConfig(token=GW_TOKEN, rules_dir=gw_rules, backup_dir=gw_backups, allow_self_approval=False))
    gw_transport = httpx.ASGITransport(app=gw_app)

    seen_es_reqs: list[tuple[str, dict]] = []

    def _mock_es(req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content.decode("utf-8")) if req.content else {}
        seen_es_reqs.append((str(req.url), body))
        return httpx.Response(200, json={
            "hits": {
                "total": {"value": 9},
                "hits": [{"_index": "logs-2026.11.24", "_source": {"message": "连接池耗尽", "api_key": "SHOULD_STRIP"}}],
            },
            "aggregations": {"per_hour": {"buckets": [{"key_as_string": "2026-11-24T10:00:00Z", "doc_count": 9}]}},
        })

    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "app_data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'probe.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, elastalert_gateway_transport=gw_transport, elastalert_es_transport=httpx.MockTransport(_mock_es))

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as admin_c, httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as bob_c:
            r_login = await admin_c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})
            ah = {"x-csrf-token": r_login.json()["csrf_token"]}
            assert (await admin_c.post("/api/v2/auth/users", headers=ah, json={"username": "bob", "display_name": "Bob", "password": "BobPassword123!", "permissions": ["elastalert:read", "elastalert:propose", "elastalert:approve"]})).status_code == 200
            bh = {"x-csrf-token": (await bob_c.post("/api/v2/auth/login", json={"username": "bob", "password": "BobPassword123!"})).json()["csrf_token"]}

            # Configure dual-plane ES cluster (OA endpoint vs explicit prod_es_endpoint)
            assert (await admin_c.put("/api/v2/settings/datasources/es_dual", headers=ah, json={
                "id": "es_dual", "name": "双平面业务ES", "kind": "elasticsearch",
                "endpoint": "https://es-prod.example:9200", "username": "ea_svc", "secret": "ProdSecret123",
                "options": {"verify_tls": True, "prod_es_endpoint": "https://10.99.88.77:9200"},
            })).status_code == 200
            assert (await admin_c.put("/api/v2/elastalert/targets/ea_t1", headers=ah, json={
                "id": "ea_t1", "name": "生产EA", "env": "prod", "gateway_url": "http://gw.internal:9100", "token": GW_TOKEN,
            })).status_code == 200

            # 1. Probe hits via OA endpoint & verify legacy {"query": {"query_string": ...}} is unwrapped
            probe_r = await admin_c.post("/api/v2/elastalert/rules/probe-hits", headers=ah, json={
                "cluster_id": "es_dual", "index_pattern": "logs*",
                "filter": [{"query": {"query_string": {"query": 'message: "连接池耗尽"'}}}], "lookback_hours": 24,
            })
            assert probe_r.status_code == 200
            pdata = probe_r.json()
            assert pdata["total_hits"] == 9 and pdata["matched_indices"] == ["logs-2026.11.24"]
            assert pdata["prod_es_mode"] == "explicit_prod_host"
            assert "api_key" not in pdata["samples"][0]
            assert seen_es_reqs[0][0].startswith("https://es-prod.example:9200/logs*/_search")
            assert "query_string" in seen_es_reqs[0][1]["query"]["bool"]["filter"][1]

            # 2. Preview-new exposes exact production ES routing & approve writes prod_es_endpoint (NOT OA!) and persists cluster_id
            prev_r = await admin_c.post("/api/v2/elastalert/rules/preview-new", headers=ah, json={
                "target_id": "ea_t1", "relative_path": "core/logs-pool.yaml", "cluster_id": "es_dual",
                "rule_spec": {"name": "logs-pool", "type": "frequency", "index": "logs*", "num_events": 5, "timeframe": {"minutes": 10}, "filter": [{"query": {"query_string": {"query": 'message: "连接池耗尽"'}}}], "notify": "alice"},
            })
            assert prev_r.status_code == 200
            pv = prev_r.json()
            assert pv["es_routing"]["mode"] == "explicit_prod_host" and pv["es_routing"]["prod_host"] == "10.99.88.77"

            prop = (await admin_c.post("/api/v2/elastalert/rules/propose", headers=ah, json={
                "action": "create", "target_id": "ea_t1", "relative_path": "core/logs-pool.yaml",
                "redacted_yaml": pv["redacted_yaml"], "preview_digest": pv["preview_digest"],
                "cluster_id": "es_dual", "reason": "新建双平面规则",
            })).json()
            assert (await bob_c.post(f"/api/v2/approvals/{prop['approval_id']}/approve", headers=bh, json={"comment": "lgtm", "expected_version": 1})).status_code == 200
            disk_yaml = (gw_rules / "core" / "logs-pool.yaml").read_text(encoding="utf-8")
            assert "10.99.88.77" in disk_yaml and "es-prod.example" not in disk_yaml
            synced = (await admin_c.get("/api/v2/elastalert/rules")).json()
            assert synced[0]["cluster_id"] == "es_dual" and synced[0]["cluster_name"] == "双平面业务ES"

            # 3. One-line NL intent extracts configured cluster display name cleanly without polluting query_string
            syn_r = await admin_c.post("/api/v2/elastalert/rules/synthesize-filter", headers=ah, json={
                "intent": "在 双平面业务ES 集群监控 verify-svc 索引，10分钟内出现5次连接池耗尽通知 zhangsan,lisi",
            })
            assert syn_r.status_code == 200
            sd = syn_r.json()
            assert sd["suggested_cluster_id"] == "es_dual" and sd["suggested_cluster_name"] == "双平面业务ES"
            assert sd["suggested_index"] == "verify-svc" and sd["query_string"] == 'message: "连接池耗尽"'
            assert sd["suggested_notify"] == "zhangsan,lisi"

            # 4. PATCH /rules/{id}/cluster updates OA simulation binding without mutating production YAML
            assert (await admin_c.patch(f"/api/v2/elastalert/rules/{synced[0]['id']}/cluster", headers=ah, json={"cluster_id": "es_dual"})).status_code == 200



@pytest.mark.asyncio
async def test_platform_daily_trigger_stats_sync_and_rule_enrichment(tmp_path: Path) -> None:
    from datetime import datetime, timedelta
    from zoneinfo import ZoneInfo

    gw_rules = tmp_path / "gw_rules"
    gw_backups = tmp_path / "gw_backups"
    (gw_rules / "pay").mkdir(parents=True)
    gw_backups.mkdir()
    (gw_rules / "pay" / "timeout.yaml").write_text(SEED_RULE, encoding="utf-8")
    (gw_rules / "pay" / "silent.yaml").write_text(SEED_RULE.replace("pay_gw_timeout", "pay_gw_silent"), encoding="utf-8")
    ea_cfg = tmp_path / "ea_config.yaml"
    ea_cfg.write_text("es_host: 10.77.1.2\nes_port: 9200\nwriteback_index: elastalert_status\n", encoding="utf-8")

    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    yest = (today - timedelta(days=1)).isoformat()
    today_s = today.isoformat()

    def _mock_wb(req: httpx.Request) -> httpx.Response:
        url = str(req.url)
        if "_error/_search" in url:
            return httpx.Response(404, json={"error": "index_not_found"})
        body = json.loads(req.content.decode("utf-8")) if req.content else {}
        if "by_hour" in (body.get("aggs") or {}):
            return httpx.Response(200, json={
                "hits": {"total": {"value": 5}},
                "aggregations": {
                    "by_hour": {
                        "buckets": [
                            {"key_as_string": f"{yest}T10", "doc_count": 2, "sent": {"doc_count": 2}},
                            {"key_as_string": f"{yest}T15", "doc_count": 3, "sent": {"doc_count": 3}},
                        ]
                    }
                },
            })
        return httpx.Response(200, json={
            "hits": {"total": {"value": 8}},
            "aggregations": {
                "by_rule": {
                    "buckets": [{
                        "key": "pay_gw_timeout",
                        "doc_count": 8,
                        "total_sent": {"doc_count": 8},
                        "last_triggered": {"value_as_string": f"{today_s}T08:00:00+08:00"},
                        "by_day": {"buckets": [
                            {"key_as_string": yest, "doc_count": 5, "sent": {"doc_count": 5}},
                            {"key_as_string": today_s, "doc_count": 3, "sent": {"doc_count": 3}},
                        ]},
                    }]
                }
            },
        })

    gw_app = create_gateway_app(
        GatewayConfig(token=GW_TOKEN, rules_dir=gw_rules, backup_dir=gw_backups, elastalert_config=ea_cfg),
        es_transport=httpx.MockTransport(_mock_wb),
    )
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "app_data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'stats.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, elastalert_gateway_transport=httpx.ASGITransport(app=gw_app))

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/elastalert/targets/ea_s", headers=ah, json={"id": "ea_s", "name": "生产EA", "env": "prod", "gateway_url": "http://gw:9100", "token": GW_TOKEN})).status_code == 200
            assert (await c.post("/api/v2/elastalert/targets/ea_s/sync", headers=ah)).status_code == 200

            sync_st = (await c.post("/api/v2/elastalert/stats/sync?days=7", headers=ah)).json()
            assert sync_st["any_available"] is True and sync_st["synced_rules"] == 1

            ov = (await c.get("/api/v2/elastalert/stats/daily?days=7")).json()
            assert ov["has_data"] is True and ov["yesterday_triggers"] == 5 and ov["today_triggers"] == 3
            assert ov["active_rules_count"] == 1 and ov["silent_rules_count"] == 1

            rules = (await c.get("/api/v2/elastalert/rules")).json()
            by_name = {r["rule_name"]: r for r in rules}
            assert by_name["pay_gw_timeout"]["stats"]["yesterday"] == 5 and by_name["pay_gw_timeout"]["stats"]["total_7d"] == 8
            assert by_name["pay_gw_silent"]["stats"]["total_7d"] == 0

            hr = await c.get(f"/api/v2/elastalert/rules/{by_name['pay_gw_timeout']['id']}/stats/hourly", params={"date": yest})
            assert hr.status_code == 200, hr.text
            hd = hr.json()
            assert hd["available"] is True and hd["total"] == 5 and hd["peak_hour"] == "15:00" and len(hd["hours"]) == 24

            # Verify Gateway 404 / 502 errors are gracefully translated instead of raising NameError 500
            def _mock_gw_404(_req: httpx.Request) -> httpx.Response:
                return httpx.Response(404, json={"detail": "Not Found"})

            app.state.elastalert_gateway_transport = httpx.MockTransport(_mock_gw_404)
            hr_404 = await c.get(f"/api/v2/elastalert/rules/{by_name['pay_gw_timeout']['id']}/stats/hourly", params={"date": yest})
            assert hr_404.status_code == 200, hr_404.text
            assert hr_404.json()["available"] is False
            assert hr_404.json()["reason"] == "gateway_hourly_not_supported"

            def _mock_gw_502(_req: httpx.Request) -> httpx.Response:
                return httpx.Response(502, json={"detail": "writeback_index 小时聚合失败: ES 400 (rule_name/interval: parsing_exception)"})

            app.state.elastalert_gateway_transport = httpx.MockTransport(_mock_gw_502)
            hr_502 = await c.get(f"/api/v2/elastalert/rules/{by_name['pay_gw_timeout']['id']}/stats/hourly", params={"date": yest})
            assert hr_502.status_code == 200, hr_502.text
            assert hr_502.json()["available"] is False
            assert hr_502.json()["reason"] == "gateway_error_502"
            assert "parsing_exception" in hr_502.json()["detail"]


@pytest.mark.asyncio
async def test_chat_elastalert_agent_dual_plane_create_preview_and_daily_stats(tmp_path: Path) -> None:
    gw_rules = tmp_path / "gw_rules"
    gw_backups = tmp_path / "gw_backups"
    gw_rules.mkdir()
    gw_backups.mkdir()
    gw_app = create_gateway_app(GatewayConfig(token=GW_TOKEN, rules_dir=gw_rules, backup_dir=gw_backups, allow_self_approval=False))

    llm = _ScriptedLLM([
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c1", name="search_rules", arguments='{"query":"ord"}')])],
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(id="c2", name="get_daily_trigger_stats", arguments='{"days":7}')])],
        [LLMStreamChunk(kind="done", tool_calls=[LLMToolCall(
            id="c3", name="preview_new_rule",
            arguments=json.dumps({
                "target_id": "ea_chat",
                "relative_path": "core/order/order-api-timeout.yaml",
                "cluster_id": "es_pay",
                "rule_spec": {
                    "name": "order-api-timeout", "type": "frequency", "index": "order-api-2026",
                    "num_events": 3, "timeframe": {"minutes": 5},
                    "filter": [{"query": {"query_string": {"query": 'message: "send request failed"'}}}],
                    "alert_subject": "中央平台请求超时", "notify": "ops_alice,ops_bob",
                    "team": "核心业务组", "system": "订单中心服务", "module": "order-api-2026",
                },
            }, ensure_ascii=False),
        )])],
        [LLMStreamChunk(kind="content", text="已完成台账检索与干跑预检，请点击下方预览卡片的「确认提交审批」按钮。"), LLMStreamChunk(kind="done")],
    ])
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "app_data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'chat_ea.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, llm_client=llm, elastalert_gateway_transport=httpx.ASGITransport(app=gw_app))

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/settings/datasources/es_pay", headers=ah, json={
                "id": "es_pay", "name": "支付专享ES集群", "kind": "elasticsearch",
                "endpoint": "https://es-pay.example:9200", "username": "ea_svc", "secret": "ProdPwd123",
                "options": {"verify_tls": True, "prod_es_endpoint": "https://10.66.77.88:9200"},
            })).status_code == 200
            assert (await c.put("/api/v2/elastalert/targets/ea_chat", headers=ah, json={
                "id": "ea_chat", "name": "生产EA", "env": "prod", "gateway_url": "http://gw:9100", "token": GW_TOKEN,
            })).status_code == 200

            r_sse = await c.post("/api/v2/chat/stream", headers=ah, json={
                "message": "在 支付专享ES集群 新建 order-api-2026 超时告警规则",
                "explicit_domain": "elastalert",
            })
            assert r_sse.status_code == 200
            body = r_sse.text
            assert "es_clusters" in body or "1 个 ES 集群" in body
            assert "10.66.77.88:9200" in body
            assert "preview_digest" in body and "diff_proposal" in body



@pytest.mark.asyncio
async def test_chat_fuzzy_alert_lookup_and_batch_patch_propose(tmp_path: Path) -> None:
    from app.domains.elastalert.chat_helpers import preview_batch_rule_patch, search_rules_scored

    gw_rules = tmp_path / "gw_rules"
    gw_backups = tmp_path / "gw_backups"
    (gw_rules / "core" / "order").mkdir(parents=True)
    gw_backups.mkdir()
    (gw_rules / "core" / "order" / "timeout.yaml").write_text(
        "# 生产保留注释A\nname: order_timeout_01\ntype: frequency\nindex: order-api*\nnum_events: 3\n"
        "timeframe:\n  minutes: 5\nalert_subject: 中央平台请求超时\nteam: 核心业务组\nsystem: 订单中心\n"
        "alertmanager_labels:\n  notify: ops_bob,ops_alice\nfilter:\n  - query:\n      query_string:\n        query: 'message: \"send request failed\"'\n",
        encoding="utf-8",
    )
    (gw_rules / "core" / "order" / "flatline.yaml").write_text(
        "# 生产保留注释B\nname: order_flatline_02\ntype: flatline\nindex: order-api*\nthreshold: 1\n"
        "timeframe:\n  minutes: 10\nalert_subject: 订单中心日志中断告警\nteam: 核心业务组\nsystem: 订单中心\n"
        "alertmanager_labels:\n  notify: ops_bob\n",
        encoding="utf-8",
    )
    gw_app = create_gateway_app(GatewayConfig(token=GW_TOKEN, rules_dir=gw_rules, backup_dir=gw_backups, allow_self_approval=False))
    gw_transport = httpx.ASGITransport(app=gw_app)
    cfg = Settings(
        APP_ENV="development", APP_DATA_DIR=tmp_path / "app_data", APP_SECRET_KEY="test-secret-key-at-least-24-chars",
        DATABASE_URL=f"sqlite+aiosqlite:///{tmp_path / 'batch_ea.db'}", REDIS_URL="",
        APP_ADMIN_USERNAME="admin", APP_ADMIN_PASSWORD="AdminPassword123!",
    )
    app = create_app(settings=cfg, elastalert_gateway_transport=gw_transport)

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://app") as c:
            ah = {"x-csrf-token": (await c.post("/api/v2/auth/login", json={"username": "admin", "password": "AdminPassword123!"})).json()["csrf_token"]}
            assert (await c.put("/api/v2/elastalert/targets/ea_b1", headers=ah, json={
                "id": "ea_b1", "name": "生产EA", "env": "prod", "gateway_url": "http://gw:9100", "token": GW_TOKEN,
            })).status_code == 200
            assert (await c.post("/api/v2/elastalert/targets/ea_b1/sync", headers=ah)).status_code == 200

            async with app.state.db.session_factory() as db:
                # 1. Paste raw alert notification text without knowing rule name
                hits, total = await search_rules_scored(db, query="收到一条告警「中央平台请求超时」，最近太吵了")
                assert total >= 1 and hits[0]["alert_subject"] == "中央平台请求超时" and "ops_bob" in hits[0]["notify"]
                # 2. Multi-word fuzzy match across system + keyword & quoted filter keyword lookup
                hits2, _ = await search_rules_scored(db, query="订单中心 超时")
                assert hits2 and hits2[0]["path"] == "core/order/timeout.yaml"
                hits_kw, _ = await search_rules_scored(db, query='找出关键字“send request failed”的告警规则')
                assert hits_kw and hits_kw[0]["path"] == "core/order/timeout.yaml" and hits_kw[0]["match_score"] >= 95
                # 3. Batch replace_notify preserves comments on both rules
                b_rep = await preview_batch_rule_patch(
                    db, patch_mode="replace_notify", notify_contains="ops_bob",
                    old_person="ops_bob", new_person="zhangsan",
                    secret_box=app.state.secret_box, transport=gw_transport,
                )
                assert b_rep["valid_count"] == 2 and b_rep["skipped_count"] == 0
                assert all("# 生产保留注释" in it["redacted_yaml"] and "zhangsan" in it["redacted_yaml"] for it in b_rep["items"])
                # 4. remove_notify skips sole-recipient rule safely
                b_rm = await preview_batch_rule_patch(
                    db, patch_mode="remove_notify", notify_contains="ops_bob",
                    old_person="ops_bob", secret_box=app.state.secret_box, transport=gw_transport,
                )
                assert b_rm["valid_count"] == 1 and b_rm["skipped_count"] == 1
                assert "为空" in b_rm["skipped"][0]["reason"]
                # 5. scale_threshold updates num_events and safely skips flatline
                b_sc = await preview_batch_rule_patch(
                    db, patch_mode="scale_threshold", system="订单中心", multiplier=2.0,
                    secret_box=app.state.secret_box, transport=gw_transport,
                )
                assert b_sc["valid_count"] == 1 and b_sc["skipped_count"] == 1
                assert "num_events: 6" in b_sc["items"][0]["redacted_yaml"]

            # 6. REST batch-propose creates pending approvals in Unified Approvals
            r_bp = await c.post("/api/v2/elastalert/rules/batch-propose", headers=ah, json={
                "reason": "人员交接：ops_bob → zhangsan",
                "items": [{
                    "target_id": it["target_id"], "relative_path": it["relative_path"],
                    "redacted_yaml": it["redacted_yaml"], "preview_digest": it["preview_digest"],
                    "expected_sha256": it["expected_sha256"], "unified_diff": it["unified_diff"],
                    "semantic_diff": it["semantic_diff"],
                } for it in b_rep["items"]],
            })
            assert r_bp.status_code == 200 and r_bp.json()["created_count"] == 2


def test_elastalert_ump_render_patch_schema_and_intent():
    from app.domains.elastalert.form_schema import derive_form_schema
    from app.domains.elastalert.rules_engine import PatchOp, apply_restricted_patch, render_new_rule_yaml
    from app.domains.elastalert.sentence_helper import summarize_rule_doc, synthesize_filter_from_logs

    # 1. render_new_rule_yaml with & without UMP
    res_off = render_new_rule_yaml({"name": "no-ump-rule", "type": "frequency", "index": "pay-*", "num_events": 3, "timeframe": {"minutes": 5}, "notify": "alice"})
    assert "is_ump" not in res_off["redacted_yaml"]
    assert "is_im_notify" not in res_off["redacted_yaml"]

    res_on = render_new_rule_yaml({
        "name": "ump-rule", "type": "frequency", "index": "order_api-*", "num_events": 5, "timeframe": {"minutes": 5},
        "notify": "alice", "is_ump": True, "is_im_notify": True, "ump_app": "order_api",
    })
    assert "is_ump: Y" in res_on["redacted_yaml"] or "is_ump: 'Y'" in res_on["redacted_yaml"]
    assert "is_im_notify:" in res_on["redacted_yaml"] and "app: order_api" in res_on["redacted_yaml"]

    # 2. summarize_rule_doc & derive_form_schema extract UMP metadata
    summ = summarize_rule_doc(res_on["redacted_yaml"])
    assert summ["is_ump"] is True and summ["is_im_notify"] is True and summ["ump_app"] == "order_api"
    schema = derive_form_schema(res_on["redacted_yaml"])
    keys = {f["key"]: f for f in schema["fields"]}
    assert keys["is_ump"]["value"] is True and keys["is_im_notify"]["value"] is True and keys["ump_app"]["value"] == "order_api"
    assert schema["protocol_summary"]["is_ump"] is True and schema["protocol_summary"]["ump_app"] == "order_api"

    # 3. apply_restricted_patch preserves comments while toggling UMP on CRLF YAML
    crlf_src = (
        "# prod rule comment\r\n"
        "name: test-crlf\r\ntype: frequency\r\nindex: order_api-*\r\nnum_events: 5\r\ntimeframe:\r\n  minutes: 5\r\n"
        "alertmanager_labels:\r\n  source: \"ELK日志监控\"\r\n  notify: \"alice\"\r\n"
    )
    added = apply_restricted_patch(crlf_src, [
        PatchOp(op="add", path="/alertmanager_labels/is_ump", value="Y"),
        PatchOp(op="add", path="/alertmanager_labels/is_im_notify", value="Y"),
        PatchOp(op="add", path="/alertmanager_labels/app", value="order_api"),
    ])
    assert "# prod rule comment" in added["patched_yaml"]
    assert summarize_rule_doc(added["patched_yaml"])["is_ump"] is True
    assert summarize_rule_doc(added["patched_yaml"])["ump_app"] == "order_api"

    removed = apply_restricted_patch(added["patched_yaml"], [
        PatchOp(op="remove", path="/alertmanager_labels/is_ump"),
        PatchOp(op="remove", path="/alertmanager_labels/is_im_notify"),
        PatchOp(op="remove", path="/alertmanager_labels/app"),
    ])
    assert summarize_rule_doc(removed["patched_yaml"])["is_ump"] is False
    assert summarize_rule_doc(removed["patched_yaml"])["notify"] == ["alice"]

    # 4. Intent slot parser detects UMP + app code
    synth = synthesize_filter_from_logs(intent="监控 order_api-* 索引 5分钟内 timeout 超过5次 接入UMP app=order_api 通知 alice")
    assert synth["suggested_is_ump"] is True and synth["suggested_is_im_notify"] is True and synth["suggested_ump_app"] == "order_api"
