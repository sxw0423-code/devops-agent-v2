"""Backend single-source form schema derivation from redacted ElastAlert YAML."""
from __future__ import annotations

from typing import Any

import yaml

RULE_TYPES = [
    "any", "frequency", "flatline", "spike", "spike_aggregation", "change", "blacklist",
    "whitelist", "cardinality", "metric_aggregation", "percentage_match", "new_term",
]

FIELD_DEFS: dict[str, dict[str, Any]] = {
    "name": {"section": "basic", "label": "规则名称", "widget": "text", "help": "告警规则唯一标识名"},
    "type": {"section": "basic", "label": "规则类型", "widget": "select", "options": RULE_TYPES, "help": "决定 ElastAlert 触发检测方式"},
    "index": {"section": "basic", "label": "监控索引", "widget": "text", "help": "支持通配符，如 pay-prod-*"},
    "is_enabled": {"section": "basic", "label": "是否启用", "widget": "boolean", "help": "控制规则是否生效"},
    "timestamp_field": {"section": "basic", "label": "时间字段", "widget": "text"},
    "env": {"section": "identity", "label": "所属环境", "widget": "text"},
    "team": {"section": "identity", "label": "所属团队", "widget": "text"},
    "system": {"section": "identity", "label": "所属系统", "widget": "text"},
    "module": {"section": "identity", "label": "所属模块", "widget": "text"},
    "num_events": {"section": "detection", "label": "触发事件数阈值", "widget": "number", "help": "时间窗口内达到此条数即触发"},
    "threshold": {"section": "detection", "label": "基础阈值", "widget": "number"},
    "max_threshold": {"section": "detection", "label": "上限阈值", "widget": "number"},
    "min_threshold": {"section": "detection", "label": "下限阈值", "widget": "number"},
    "threshold_cur": {"section": "detection", "label": "当前窗口最小基线", "widget": "number"},
    "spike_height": {"section": "detection", "label": "突增倍数", "widget": "number"},
    "spike_type": {"section": "detection", "label": "突增方向", "widget": "select", "options": ["up", "down", "both"]},
    "metric_agg_key": {"section": "detection", "label": "聚合指标字段", "widget": "text"},
    "metric_agg_type": {"section": "detection", "label": "聚合计算方式", "widget": "select", "options": ["avg", "sum", "min", "max", "cardinality", "percentiles"]},
    "min_percentage": {"section": "detection", "label": "最小占比阈值 (%)", "widget": "number"},
    "max_percentage": {"section": "detection", "label": "最大占比阈值 (%)", "widget": "number"},
    "min_denominator": {"section": "detection", "label": "分母最小样本数", "widget": "number"},
    "min_doc_count": {"section": "detection", "label": "最小文档数", "widget": "number"},
    "timeframe": {"section": "detection", "label": "统计时间窗", "widget": "json", "help": "如 {\"minutes\": 5}"},
    "buffer_time": {"section": "detection", "label": "缓冲查询窗", "widget": "json", "help": "如 {\"minutes\": 5}"},
    "bucket_interval": {"section": "detection", "label": "分桶时间间隔", "widget": "json"},
    "sync_bucket_interval": {"section": "detection", "label": "对齐自然时间分桶", "widget": "boolean"},
    "realert": {"section": "detection", "label": "告警静默间隔", "widget": "json", "help": "如 {\"minutes\": 15}"},
    "aggregation": {"section": "detection", "label": "告警合并窗口", "widget": "json"},
    "use_count_query": {"section": "detection", "label": "启用计数查询优化", "widget": "boolean"},
    "use_terms_query": {"section": "detection", "label": "启用 Terms 聚合优化", "widget": "boolean"},
    "query_key": {"section": "detection", "label": "分组字段", "widget": "text"},
    "compare_key": {"section": "detection", "label": "变更对比字段", "widget": "text"},
    "ignore_null": {"section": "detection", "label": "忽略空值", "widget": "boolean"},
    "include": {"section": "detection", "label": "附加返回字段", "widget": "json"},
    "filter": {"section": "detection", "label": "ES 过滤条件", "widget": "json", "wide": True, "help": "Elasticsearch bool/query_string/term 过滤列表"},
    "match_bucket_filter": {"section": "detection", "label": "分子命中过滤条件", "widget": "json", "wide": True},
    "alert": {"section": "alerting", "label": "告警渠道", "widget": "json"},
    "alertmanager_hosts": {"section": "alerting", "label": "Alertmanager 地址", "widget": "json"},
    "alertmanager_api_version": {"section": "alerting", "label": "Alertmanager API 版本", "widget": "text"},
    "alertmanager_alertname": {"section": "alerting", "label": "Alertmanager 告警名", "widget": "text"},
    "alertmanager_labels": {"section": "alerting", "label": "Alertmanager 标签", "widget": "json", "wide": True},
    "alertmanager_annotations": {"section": "alerting", "label": "Alertmanager 注解", "widget": "json", "wide": True},
    "alert_subject": {"section": "alerting", "label": "告警标题", "widget": "text", "wide": True},
    "alert_text_type": {"section": "alerting", "label": "正文渲染模式", "widget": "text"},
    "alert_text": {"section": "alerting", "label": "告警正文模板", "widget": "textarea", "wide": True},
    "alert_text_kw": {"section": "alerting", "label": "正文模板命名参数", "widget": "json", "wide": True},
    "alert_text_args": {"section": "alerting", "label": "正文模板位置参数", "widget": "json"},
}

SECTIONS = [
    {"id": "basic", "title": "基础定义"},
    {"id": "detection", "title": "检测条件与阈值"},
    {"id": "alerting", "title": "告警通知"},
    {"id": "identity", "title": "归属标签"},
]

_HIDDEN_PROTECTED = {"es_host", "es_port", "es_username", "es_password", "use_ssl", "verify_certs", "import"}
# Globally invariant Alertmanager API / protocol parameters (managed uniformly, hidden from business form)
_HIDDEN_INVARIANT_PROTOCOL = {
    "timestamp_field",
    "alert",
    "alertmanager_hosts",
    "alertmanager_api_version",
    "alertmanager_annotations",
    "alertmanager_labels",
    "alert_text_type",
    "alert_text_kw",
}


def derive_form_schema(redacted_yaml: str) -> dict[str, Any]:
    doc = yaml.safe_load(redacted_yaml) if redacted_yaml else {}
    if not isinstance(doc, dict):
        doc = {}
    fields: list[dict[str, Any]] = []
    seen: set[str] = set()
    for key, val in doc.items():
        if key in _HIDDEN_PROTECTED or key in _HIDDEN_INVARIANT_PROTOCOL:
            continue
        seen.add(key)
        meta = FIELD_DEFS.get(key)
        if meta:
            fields.append({"key": key, "pointer": f"/{key}", "value": val, **meta})
        else:
            widget = "boolean" if isinstance(val, bool) else ("number" if isinstance(val, (int, float)) else ("json" if isinstance(val, (dict, list)) else "text"))
            fields.append({"key": key, "pointer": f"/{key}", "section": "detection", "label": key, "widget": widget, "value": val})

    # Lift business-varying alertmanager_labels (notify & UMP linkage) while keeping source invariant
    am_labels = doc.get("alertmanager_labels") if isinstance(doc.get("alertmanager_labels"), dict) else {}
    if "alertmanager_labels" in doc or "notify" not in seen:
        fields.append({
            "key": "notify",
            "pointer": "/alertmanager_labels/notify",
            "section": "alerting",
            "label": "告警通知接收人",
            "widget": "text",
            "wide": True,
            "help": "逗号分隔的接收账号，如 zhangsan,lisi（精准 Patch /alertmanager_labels/notify，不改动固定协议字段）",
            "value": str(am_labels.get("notify") or ""),
            "exists_in_doc": "notify" in am_labels,
        })
        seen.add("notify")
    is_ump_val = str(am_labels.get("is_ump") or "").strip().upper() == "Y"
    is_im_notify_val = str(am_labels.get("is_im_notify") or "").strip().upper() == "Y"
    ump_app_val = str(am_labels.get("app") or "").strip()
    fields.extend([
        {
            "key": "is_ump",
            "pointer": "/alertmanager_labels/is_ump",
            "section": "alerting",
            "label": "支持 UMP 告警接入",
            "widget": "boolean",
            "help": "开启后在 alertmanager_labels 中写入 is_ump: \"Y\"",
            "value": is_ump_val,
            "exists_in_doc": "is_ump" in am_labels,
        },
        {
            "key": "is_im_notify",
            "pointer": "/alertmanager_labels/is_im_notify",
            "section": "alerting",
            "label": "同步推送 企业 IM",
            "widget": "boolean",
            "help": "开启后在 alertmanager_labels 中写入 is_im_notify: \"Y\"",
            "value": is_im_notify_val,
            "exists_in_doc": "is_im_notify" in am_labels,
        },
        {
            "key": "ump_app",
            "pointer": "/alertmanager_labels/app",
            "section": "alerting",
            "label": "UMP 应用编码",
            "widget": "text",
            "help": "对应 alertmanager_labels.app（如 order_api、pay_gw、billing_svc）",
            "value": ump_app_val,
            "exists_in_doc": "app" in am_labels,
        },
    ])

    for core_key in ("name", "type", "index", "team", "system", "module"):
        if core_key not in seen:
            fields.append({"key": core_key, "pointer": f"/{core_key}", "value": doc.get(core_key, ""), **FIELD_DEFS[core_key]})

    hosts = doc.get("alertmanager_hosts")
    protocol_summary = {
        "alert": doc.get("alert") or ["alertmanager"],
        "api_version": str(doc.get("alertmanager_api_version") or "v2"),
        "severity": str((doc.get("alertmanager_annotations") or {}).get("severity", "notice")) if isinstance(doc.get("alertmanager_annotations"), dict) else "notice",
        "source": str(am_labels.get("source") or "ELK日志监控"),
        "hosts_count": len(hosts) if isinstance(hosts, list) else (1 if hosts else 0),
        "timestamp_field": str(doc.get("timestamp_field") or "@timestamp"),
        "alert_text_type": str(doc.get("alert_text_type") or "alert_text_only"),
        "is_ump": is_ump_val,
        "is_im_notify": is_im_notify_val,
        "ump_app": ump_app_val,
    }
    return {"sections": SECTIONS, "fields": fields, "protocol_summary": protocol_summary}
