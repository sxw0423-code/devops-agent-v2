"""Fine-grained domain permission registry (`*` = full admin access)."""
from __future__ import annotations

from typing import Any

ALL_PERMISSION = "*"

PERMISSION_GROUPS: list[dict[str, Any]] = [
    {
        "domain": "es_ops",
        "label": "ES 日志排查",
        "items": [
            {"code": "es_ops:use", "label": "对话排查与客诉诊断"},
            {"code": "es_ops:manage", "label": "剧本与知识库编辑"},
        ],
    },
    {
        "domain": "host_ops",
        "label": "主机自助运维",
        "items": [
            {"code": "host_ops:read", "label": "巡检与网络只读诊断"},
            {"code": "host_ops:mutate", "label": "发起受控主机变更（须管理员审批）"},
        ],
    },
    {
        "domain": "elastalert",
        "label": "ElastAlert 告警",
        "items": [
            {"code": "elastalert:read", "label": "查看告警规则与统计"},
            {"code": "elastalert:propose", "label": "起草与修改告警提案"},
            {"code": "elastalert:approve", "label": "审批与回滚告警规则"},
        ],
    },
    {
        "domain": "nginx",
        "label": "Nginx 配置运维",
        "items": [
            {"code": "nginx:instance", "label": "对话录入与管理自己实例（含审批）"},
            {"code": "nginx:operate", "label": "查看与发起获分享实例变更"},
        ],
    },
    {
        "domain": "architecture",
        "label": "系统架构部署",
        "items": [
            {"code": "arch:read", "label": "查看架构部署图、资源池与版本历史"},
            {"code": "arch:edit", "label": "维护所负责系统的架构图与资源导入"},
            {"code": "arch:manage", "label": "全局管理所有业务系统与资产池"},
        ],
    },
    {
        "domain": "im_stats",
        "label": "企业 IM业务统计",
        "items": [
            {"code": "im_stats:read", "label": "查看统计任务、试算预览与推送历史"},
            {"code": "im_stats:manage", "label": "维护统计关键字、导入模板与手工推送"},
        ],
    },
]

ALL_KNOWN_PERMISSIONS: frozenset[str] = frozenset(
    item["code"] for group in PERMISSION_GROUPS for item in group["items"]
)

DEPRECATED_PERMISSIONS: frozenset[str] = frozenset({"host_ops:approve"})

DEFAULT_LDAP_PERMISSIONS: list[str] = [
    "es_ops:use",
    "host_ops:read",
    "nginx:operate",
    "arch:read",
    "im_stats:read",
]

DOMAIN_ACCESS_PERMS: dict[str, tuple[str, ...]] = {
    "es_ops": ("es_ops:use", "es_ops:manage"),
    "host_ops": ("host_ops:read", "host_ops:mutate"),
    "elastalert": ("elastalert:read", "elastalert:propose", "elastalert:approve"),
    "nginx": ("nginx:instance", "nginx:operate"),
    "architecture": ("arch:read", "arch:edit", "arch:manage"),
    "im_stats": ("im_stats:read", "im_stats:manage"),
}

LEGACY_ROLE_PERMS: dict[str, list[str]] = {
    "admin": [ALL_PERMISSION],
    "approver": sorted(ALL_KNOWN_PERMISSIONS),
    "operator": [
        "es_ops:use", "es_ops:manage",
        "host_ops:read", "host_ops:mutate",
        "elastalert:read", "elastalert:propose",
        "nginx:instance", "nginx:operate",
        "arch:read", "arch:edit",
        "im_stats:read", "im_stats:manage",
    ],
    "viewer": ["es_ops:use", "host_ops:read", "elastalert:read", "nginx:operate", "arch:read", "im_stats:read"],
}


def normalize_permissions(
    raw: list[str] | None,
    *,
    fallback_role: str | None = None,
    strict: bool = False,
) -> list[str]:
    if raw is None:
        return list(LEGACY_ROLE_PERMS.get((fallback_role or "").strip().lower(), []))
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        code = str(item or "").strip()
        if not code:
            continue
        if code == ALL_PERMISSION:
            return [ALL_PERMISSION]
        if code in DEPRECATED_PERMISSIONS:
            continue
        if code not in ALL_KNOWN_PERMISSIONS:
            if strict:
                raise ValueError(f"未知权限码: {code}")
            continue
        if code not in seen:
            seen.add(code)
            cleaned.append(code)
    return cleaned


def derive_compat_role(perms: list[str]) -> str:
    if ALL_PERMISSION in perms:
        return "admin"
    if any(p.endswith(":approve") for p in perms):
        return "approver"
    if any(p in perms for p in ("es_ops:manage", "host_ops:mutate", "elastalert:propose", "nginx:instance", "nginx:operate", "arch:edit", "arch:manage", "im_stats:manage")):
        return "operator"
    return "viewer"
