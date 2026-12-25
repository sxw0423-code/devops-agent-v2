"""Tests for V2 native ES /_sql execution, MATCH/LIKE/IN guards, time_source, and DEBUG logging."""
from __future__ import annotations

import json
import logging
from datetime import datetime

import httpx
import pytest

from app.domains.es_ops.dag_engine import DagNode, execute_single_node
from app.domains.es_ops.expressions import TypedRunState
from app.domains.es_ops.guardrails import ReadOnlyESClient
from app.domains.es_ops.sql_compiler import compile_sql_template


def test_compile_sql_template_handles_match_empty_like_empty_and_in():
    state = TypedRunState(
        vars={
            "entities": {"merchant_orderid": "ORD-001", "invoice": "", "catecode": "", "phone": "13800138000"},
            "logid": "",
            "log_logid": "L-SINGLE",
        },
        env={"start_utc": "2026-11-24T00:00:00Z", "end_utc": "2026-11-25T00:00:00Z"},
    )

    # 1. Playbook 2/3 OR MATCH with one missing entity -> missing becomes __never_match__
    sql_or = (
        'SELECT * FROM "ord-audit-mch*" '
        "WHERE (MATCH(\"message\", '{{ vars.entities.merchant_orderid }}') OR MATCH(\"message\", '{{ vars.entities.invoice }}')) "
        'AND "@timestamp" BETWEEN {{ env.start_utc }} AND {{ env.end_utc }} LIMIT 50'
    )
    r1, c1, p1 = compile_sql_template(sql_or, state)
    assert "MATCH(\"message\", 'ORD-001')" in r1
    assert "MATCH(\"message\", '__never_match__')" in r1
    assert p1 == ["ORD-001", "__never_match__", "2026-11-24T00:00:00Z", "2026-11-25T00:00:00Z"]
    assert c1.count("?") == 4

    # 2. Playbook 1: outside MATCH empty stays '' while inside MATCH empty becomes __never_match__
    sql_opt = 'SELECT logid FROM "ord_api_2026*" WHERE ({{ vars.entities.catecode }} = \'\' OR MATCH("message", {{ vars.entities.catecode }}))'
    r2, _, p2 = compile_sql_template(sql_opt, state)
    assert "('' = '' OR MATCH(\"message\", '__never_match__'))" in r2
    assert p2 == ["", "__never_match__"]

    # 3. Empty LIKE '%{{ vars.logid }}%' avoids full-table LIKE '%%'
    sql_like = 'SELECT * FROM "idx*" WHERE message LIKE \'%{{ vars.logid }}%\' AND status = \'{{ vars.logid }}\''
    r3, _, p3 = compile_sql_template(sql_like, state)
    assert "LIKE '%__never_match__%'" in r3
    assert "status = ''" in r3
    assert p3 == ["%__never_match__%", ""]

    # 4. Misquoted MATCH("message", "...") & scalar IN
    sql_dq = 'SELECT * FROM "idx*" WHERE MATCH("message", "send http request failed!") AND "logid" IN ({{ vars.log_logid }})'
    r4, _, p4 = compile_sql_template(sql_dq, state)
    assert "MATCH(\"message\", 'send http request failed!')" in r4
    assert "IN ('L-SINGLE')" in r4
    assert p4 == ["send http request failed!", "L-SINGLE"]


@pytest.mark.asyncio
async def test_es_native_sql_sets_leniency_closes_cursor_and_logs_debug(caplog):
    seen: list[tuple[str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        seen.append((request.method, request.url.path, body))
        if request.url.path == "/_sql":
            return httpx.Response(
                200,
                json={
                    "columns": [{"name": "logid", "type": "keyword"}, {"name": "message", "type": "text"}],
                    "rows": [["L-01", "ok"]],
                    "cursor": "cur-abc-123",
                },
            )
        if request.url.path == "/_sql/close":
            return httpx.Response(200, json={"succeeded": True})
        return httpx.Response(404)

    es = ReadOnlyESClient("es-native-1", "http://es.local:9200", transport=httpx.MockTransport(handler))
    caplog.set_level(logging.DEBUG, logger="devops_agent_v2.es")
    rows = await es.run_sql('SELECT * FROM "ord_api_2026*" WHERE MATCH("message", ?) LIMIT 10', max_rows=10, params=["B01"])
    assert rows == [{"logid": "L-01", "message": "ok"}]
    assert [p for _, p, _ in seen] == ["/_sql", "/_sql/close"]
    assert seen[0][2]["field_multi_value_leniency"] is True
    assert seen[0][2]["params"] == ["B01"]
    assert seen[1][2] == {"cursor": "cur-abc-123"}
    assert any(r.levelno == logging.DEBUG and "/_sql?format=json" in r.getMessage() for r in caplog.records)


@pytest.mark.asyncio
async def test_es_400_surfaces_reason_no_breaker_trip_and_time_source_7d():
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={"error": {"type": "verification_exception", "root_cause": [{"type": "verification_exception", "reason": "Unknown column [bad_col]"}]}},
        )

    es = ReadOnlyESClient("es-native-400", "http://es.local:9200", transport=httpx.MockTransport(handler))
    for _ in range(5):
        with pytest.raises(RuntimeError) as ei:
            await es.run_sql('SELECT bad_col FROM "idx*" LIMIT 5')
        assert "Unknown column [bad_col]" in str(ei.value)

    captured_params: list[list] = []

    async def capture_exec(ds_id, mode, sql, cfg):
        captured_params.append(list(cfg.get("_sql_params") or []))
        return await es.run_sql(cfg.get("_sql_compiled") or sql, params=cfg.get("_sql_params"))

    node = DagNode(
        id="q_7d",
        type="query",
        label="7天核验查询",
        config={
            "datasource": "es-native-400",
            "sql": 'SELECT * FROM "gsp_mgm_2026" WHERE MATCH("message", \'{{ vars.entities.order }}\') AND "@timestamp" BETWEEN {{ env.start_utc }} AND {{ env.end_utc }} LIMIT 3',
            "time_source": {"mode": "recent_days", "days": 7},
        },
    )
    st = TypedRunState(
        vars={"entities": {"order": "ORD77"}},
        env={"start_utc": "2020-01-01T00:00:00Z", "end_utc": "2020-01-02T00:00:00Z"},
    )
    tr = await execute_single_node(node, st, query_executor=capture_exec)
    assert tr.status == "failed"
    assert "Unknown column [bad_col]" in (tr.error or "")
    assert "MATCH(\"message\", 'ORD77')" in tr.query_echo
    start_dt = datetime.fromisoformat(captured_params[0][1].replace("Z", "+00:00"))
    end_dt = datetime.fromisoformat(captured_params[0][2].replace("Z", "+00:00"))
    delta_days = (end_dt - start_dt).total_seconds() / 86400
    assert 6.9 <= delta_days <= 7.1


@pytest.mark.asyncio
async def test_bracketed_complaint_extracts_phone_and_keeps_72h_window_when_no_date():
    from app.domains.es_ops.dag_engine import DagEdge, PlaybookGraph, run_dag
    from app.domains.es_ops.profile_compiler import extract_deterministic_entities

    text = (
        "客户诉求【解绑手机国补资格】；\n"
        "客户姓名【测试甲】；\n"
        "身份证号【310101199001011234】；\n"
        "涉及品类【手机】；\n"
        "【主渠道App】APP / 平台注册手机号：【13100001234】；"
    )
    ents = extract_deterministic_entities(text)
    assert ents["phone"] == "13100001234"
    assert ents["idCard"] == "310101199001011234"
    assert "eventDate" not in ents

    aliased = extract_deterministic_entities("无手机号正文", {"phone": "13900001111"})
    assert aliased["phone"] == "13900001111"

    seen_params: list[list] = []

    async def fake_exec(ds_id, mode, sql, cfg):
        seen_params.append(list(cfg.get("_sql_params") or []))
        return []

    graph = PlaybookGraph(
        nodes=[
            DagNode(
                id="extraction_1",
                type="intake",
                config={
                    "default_hours": 72,
                    "mappings": [{"source": "couponName", "target": "catecode", "entries": [{"code": "B01", "keyword": "手机"}]}],
                },
            ),
            DagNode(
                id="q1",
                type="query",
                config={
                    "datasource": "es1",
                    "sql": 'SELECT * FROM "ord_api_2026*" WHERE MATCH("message", {{ vars.entities.catecode }}) AND MATCH("message", {{ vars.entities.phone }}) AND "@timestamp" BETWEEN {{ env.start_utc }} AND {{ env.end_utc }} LIMIT 50',
                    "time_source": {"mode": "upstream_ref", "ref_key": "entities.eventDate", "window": "1d"},
                },
            ),
        ],
        edges=[DagEdge(id="e1", source="extraction_1", target="q1")],
    )
    res = await run_dag(graph, inputs={"complaint_text": text}, query_executor=fake_exec)
    assert res.status == "completed"
    assert seen_params[0][0] == "B01"
    assert seen_params[0][1] == "13100001234"
    t0 = datetime.fromisoformat(seen_params[0][2].replace("Z", "+00:00"))
    t1 = datetime.fromisoformat(seen_params[0][3].replace("Z", "+00:00"))
    assert 2.9 <= (t1 - t0).total_seconds() / 86400 <= 3.1


def test_schema_driven_grounding_rejects_hallucinations_without_enum_regex():
    from app.domains.es_ops.profile_compiler import (
        extract_slots_by_schema_fallback,
        filter_grounded_slots,
    )

    text = "（商户工单反馈）商户订单号【MCH20261125000105】，设备SN号：SN9A8B7C6D5E"
    # Grounding guard accepts real substrings for ANY arbitrary field key (e.g. sn) and drops fabricated values
    verified = filter_grounded_slots(
        {"sn": "SN9A8B7C6D5E", "merchant_orderid": "MCH20261125000105", "fake_field": "HALLUCINATED_999", "imei": "999999999999"},
        {"sn", "merchant_orderid", "imei"},
        text,
    )
    assert verified == {"sn": "SN9A8B7C6D5E", "merchant_orderid": "MCH20261125000105"}

    # Zero-enum offline fallback uses only schema-declared key/label
    fb = extract_slots_by_schema_fallback(
        text,
        [{"key": "merchant_orderid", "label": "商户订单号"}, {"key": "sn", "label": "设备SN号"}],
    )
    assert fb == {"merchant_orderid": "MCH20261125000105", "sn": "SN9A8B7C6D5E"}
