"""Built-in generic business metric presets for IM daily statistics (zero credentials / zero receivers)."""
from __future__ import annotations

from copy import deepcopy
from typing import Any


def _m(
    name: str,
    index: str,
    query: str,
    *,
    group: str = "",
    success_codes: list[str] | None = None,
    success_field: str = "resp_code.keyword",
    uses_secondary_cluster: bool = False,
) -> dict[str, Any]:
    return {
        "name": name,
        "group": group,
        "datasource_id": "",
        "index": index,
        "query": query,
        "metric_type": "standard",
        "calc_tps": True,
        "success_mode": "terms" if success_codes else "none",
        "success_field": success_field if success_codes else "",
        "success_codes": list(success_codes or []),
        "success_query": "",
        "agg_fields": [],
        "agg_size": 100,
        "agg_label": "数量",
        "enabled": True,
        "uses_secondary_cluster": uses_secondary_cluster,
    }


PRESET_TEMPLATES: list[dict[str, Any]] = [
    {
        "key": "exec_summary",
        "name": "订单中心",
        "description": "综合统计核心交易、权益订单、会员积分与优惠券发放量及峰值 TPS",
        "title_template": "【订单中心】{date}数据统计",
        "format_style": "grouped_compact",
        "schedule_time": "08:00",
        "metrics": [
            _m("支付订单数量", "order-api*", 'message: "orderPaySuccess" AND "OrderController"', group="核心交易"),
            _m("标准订单数量", "ticket-api*", 'message: "orderSubscribe success"', group="业务订单"),
            _m("权益包订单数量", "ticket-api*", 'message: "packageSubscribe success"', group="业务订单"),
            _m("新会员开通数量", "member-api*", 'message: "memberAccountCreate"', group="会员积分"),
            _m("积分兑换数量", "points-api*", 'message: "pointsExchangeSuccess"', group="会员积分"),
            _m("每日签到数", "points-api*", 'message: "userCheckInRequest"', group="会员积分"),
            _m("发券数量", "coupon-svc*", 'message: "coupon_issue_service"', group="优惠券"),
            _m("渠道领券数量", "coupon-svc*", 'message: "channelCouponApply start"', group="优惠券"),
        ],
    },
    {
        "key": "promo_campaign",
        "name": "营销活动",
        "description": "活动识别/核验、报名抽奖、结算归档（支持副 ES 集群）及凭证识别日统计",
        "title_template": "【营销活动统计】{date}数据统计",
        "format_style": "grouped_numbered",
        "schedule_time": "08:00",
        "metrics": [
            _m("凭证识别", "promo-core", 'message: "ocr_identify_done" AND "resp_code"', group="1、凭证", success_codes=["0000"], success_field="resp_code.keyword"),
            _m("活动报名", "promo-core", 'message: "register_submit_resp"', group="1、凭证", success_codes=["0000"], success_field="resp_code.keyword"),
            _m("资格核验", "verify-svc", 'message: "eligibility_check_resp"', group="1、凭证", success_codes=["0000"], success_field="verify_code.keyword"),
            _m("渠道报名", "promo-gw", 'message: "campaign.user.sign" AND "resp_code"', group="2、活动网关", success_codes=["0000"], success_field="resp_code.keyword"),
            _m("延迟发奖", "promo-gw", 'message: "campaign.reward.notify" AND "resp_code"', group="2、活动网关", success_codes=["0000"], success_field="resp_code.keyword"),
            _m("账单归档", "archive-svc", 'message: "write_archive_order_log" AND "return_msg"', group="3、归档同步", success_codes=["SUCCESS"], success_field="return_msg.keyword", uses_secondary_cluster=True),
            _m("抽奖归档", "archive-svc", 'message: "write_archive_draw_log" AND "return_msg"', group="3、归档同步", success_codes=["SUCCESS"], success_field="return_msg.keyword", uses_secondary_cluster=True),
            _m("附件上传", "media-svc", 'message: "upload_file_received"', group="4、附件处理"),
            _m("用户访问", "media-svc", 'message: "user_login_request"', group="4、附件处理"),
        ],
    },
    {
        "key": "promo_dimension",
        "name": "营销活动维度",
        "description": "按渠道与商户维度 TopN 聚合统计营销活动报名量",
        "title_template": "【营销活动维度统计】{date}数据统计",
        "format_style": "dimension",
        "schedule_time": "08:05",
        "metrics": [
            {
                "name": "渠道与商户维度",
                "group": "",
                "datasource_id": "",
                "index": "promo-gw",
                "query": 'message: "campaign.user.sign" AND "resp_code"',
                "metric_type": "dimension",
                "calc_tps": False,
                "success_mode": "none",
                "success_field": "",
                "success_codes": [],
                "success_query": "",
                "agg_fields": [
                    {"field": "channel_name.keyword", "label": "按渠道维度", "prefix": "", "item_label": "报名"},
                    {"field": "merchant_group.keyword", "label": "按商户维度", "prefix": "-", "item_label": "报名"},
                ],
                "agg_size": 100,
                "agg_label": "报名",
                "enabled": True,
                "uses_secondary_cluster": False,
            }
        ],
    },
    {
        "key": "points_center",
        "name": "积分中心",
        "description": "积分网关总体 TPS、资格达标、签到/补签、日历查询与领奖统计",
        "title_template": "【积分中心】{date}数据统计",
        "format_style": "standard",
        "schedule_time": "08:00",
        "metrics": [
            _m("总体TPS", "points-gw", 'message: "gateway_response"'),
            _m("资格达标", "points-rule", 'message: "eligibility_granted"'),
            _m("签到成功", "points-act", 'message: "checkin_success"'),
            _m("补签成功", "points-act", 'message: "checkin_makeup"'),
            _m("领奖", "points-gw", 'message: "gateway_response" AND "/api/points/reward"'),
        ],
    },
    {
        "key": "service_ops",
        "name": "服务巡检",
        "description": "工单巡检总 TPS 及工单领取、提交、初审、复审与接口成功率统计",
        "title_template": "【服务巡检】{date}数据统计",
        "format_style": "standard",
        "schedule_time": "08:00",
        "metrics": [
            _m("总体TPS", "ops-survey-gw", 'message: "gateway_request" AND "/api/survey"'),
            _m("工单领取", "ops-survey-app", 'message: "ticket_claim"', success_codes=["0"], success_field="result.keyword"),
            _m("工单提交", "ops-survey-app", 'message: "ticket_submit"', success_codes=["0"], success_field="result.keyword"),
            _m("初审通过", "ops-survey-app", 'message: "ticket_audit_pass"', success_codes=["0"], success_field="result.keyword"),
            _m("工单复审", "ops-survey-gw", 'message: "gateway_request" AND "/api/survey/review"', success_codes=["0"], success_field="result.keyword"),
        ],
    },
]


def list_preset_summaries() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for p in PRESET_TEMPLATES:
        metrics = p.get("metrics") or []
        out.append(
            {
                "key": p["key"],
                "name": p["name"],
                "description": p["description"],
                "format_style": p["format_style"],
                "metric_count": len(metrics),
                "has_secondary_cluster": any(bool(m.get("uses_secondary_cluster")) for m in metrics),
            }
        )
    return out


def get_preset_by_key(key: str) -> dict[str, Any] | None:
    for p in PRESET_TEMPLATES:
        if p["key"] == key:
            return deepcopy(p)
    return None
