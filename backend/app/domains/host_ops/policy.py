"""HostOps IP/CIDR guardrails, Scope authorization arbitration, and dynamic param Schema validation."""
from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from pathlib import PurePosixPath
from typing import Any

from app.db.models import HostOpsScope

SAFE_PATH_RE = re.compile(r"^/[A-Za-z0-9._/@+-]{0,255}$")
DEFAULT_USERNAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,30}$")
_TOKEN_RE = re.compile(r"\{\{([A-Za-z0-9_:]+)\}\}")

SENSITIVE_PATH_PATTERNS = (
    "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/root/.ssh", "/.ssh/",
    "id_rsa", "id_ed25519", "id_ecdsa", ".pem", ".key", "runner.env",
)


def validate_safe_posix_path(
    raw: str | None,
    *,
    label: str = "路径",
    allow_empty: bool = False,
    sensitive_exc: type[Exception] = ValueError,
) -> str:
    p = (raw or "").strip()
    if not p:
        if allow_empty:
            return ""
        raise ValueError(f"非法{label}: {raw!r}")
    if any(c in p for c in ("\x00", "\n", "\r")):
        raise ValueError(f"{label}含非法控制字符")
    if not SAFE_PATH_RE.fullmatch(p) or ".." in PurePosixPath(p).parts:
        raise ValueError(f"{label}必须为安全绝对路径且不允许包含 ..")
    low = p.lower()
    if any(pat in low for pat in SENSITIVE_PATH_PATTERNS):
        raise sensitive_exc(f"安全红线：禁止访问敏感路径 {p}")
    return p

RESERVED_USERNAMES = frozenset({
    "root", "bin", "daemon", "adm", "lp", "sync", "shutdown", "halt", "mail",
    "operator", "games", "ftp", "nobody", "nfsnobody", "systemd-network",
    "systemd-resolve", "systemd-timesync", "systemd-coredump", "dbus", "polkitd",
    "sshd", "postfix", "chrony", "ntp", "ntpd", "mysql", "mariadb", "postgres",
    "postgresql", "redis", "nginx", "apache", "httpd", "www-data", "docker",
    "kube", "opsadmin", "admin", "administrator", "devops", "ansible", "netprobe",
    "wheel", "sudo", "sys", "tss", "rpc", "rpcuser", "saslauth", "avahi", "gdm",
    "qemu", "zabbix", "prometheus", "elasticsearch", "kibana", "logstash", "kafka",
    "tomcat", "oracle", "ubuntu", "centos", "ec2-user", "cloud-user", "guest",
})


def _is_forbidden_ip(ip: ipaddress.IPv4Address) -> bool:
    return bool(
        ip.is_loopback
        or ip.is_multicast
        or ip.is_link_local
        or ip.is_unspecified
        or ip.is_reserved
        or str(ip) == "255.255.255.255"
    )


def normalize_cidrs(cidrs: list[str], *, bastion_ip: str = "") -> list[str]:
    if not cidrs:
        raise ValueError("授权网段/IP 列表（cidrs）不能为空")
    out: list[str] = []
    seen: set[str] = set()
    b_ip = None
    if bastion_ip:
        try:
            b_ip = ipaddress.IPv4Address(bastion_ip.strip())
        except ValueError:
            b_ip = None
    for raw in cidrs:
        text = str(raw or "").strip()
        if not text:
            continue
        try:
            net = ipaddress.IPv4Network(text, strict=False)
        except ValueError as exc:
            raise ValueError(f"非法 IPv4 或 CIDR: {text}") from exc
        if net.prefixlen == 0 or net.prefixlen < 8:
            raise ValueError(f"禁止过于宽泛的网段（禁止 0.0.0.0/0 或小于 /8）: {text}")
        if _is_forbidden_ip(net.network_address) or _is_forbidden_ip(net.broadcast_address):
            raise ValueError(f"禁止包含回环/链路本地/多播/保留网段: {text}")
        if b_ip is not None and net.prefixlen == 32 and b_ip == net.network_address:
            raise ValueError(f"禁止将运维机自身 IP ({b_ip}) 纳管为目标主机")
        norm = str(net.network_address) if net.prefixlen == 32 else str(net)
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
    if not out:
        raise ValueError("授权网段/IP 列表不能为空")
    return out


def validate_target_ips(
    targets: list[str], *, max_targets: int, bastion_host: str = ""
) -> list[str]:
    if not targets:
        raise ValueError("目标主机 IP 列表不能为空")
    bastion_ip = bastion_host.strip()
    cleaned: list[str] = []
    seen: set[str] = set()
    for raw in targets:
        txt = str(raw or "").strip()
        try:
            ip = ipaddress.IPv4Address(txt)
        except ValueError as exc:
            raise ValueError(f"非法目标 IPv4 地址: {raw!r}") from exc
        ip_str = str(ip)
        if _is_forbidden_ip(ip):
            raise ValueError(f"安全拦截：禁止操作回环/多播/链路本地/广播或保留地址 {ip_str}")
        if bastion_ip and ip_str == bastion_ip:
            raise ValueError(f"安全拦截：禁止直接操作运维机自身 IP ({ip_str})")
        if ip_str not in seen:
            seen.add(ip_str)
            cleaned.append(ip_str)
    if len(cleaned) > max_targets:
        raise ValueError(f"目标主机数量 ({len(cleaned)}) 超出该动作上限 ({max_targets})")
    return cleaned


def scope_allows_action(scope: HostOpsScope, action_id: str) -> bool:
    allowed = [str(a).strip() for a in (scope.allowed_actions or []) if str(a).strip()]
    return "*" in allowed or action_id in allowed


def scope_contains_ip(scope: HostOpsScope, ip_str: str) -> bool:
    ip = ipaddress.IPv4Address(ip_str)
    for cidr in (scope.cidrs or []):
        try:
            if ip in ipaddress.IPv4Network(str(cidr).strip(), strict=False):
                return True
        except ValueError:
            continue
    return False


def authorize_targets(
    *,
    scopes: list[HostOpsScope],
    bastion_host_id: str,
    targets: list[str],
    action_id: str,
) -> list[str]:
    """Scope 只校验启用状态、运维机、动作和目标网段。主体权限由 host_ops:read、
    host_ops:mutate、管理员权限和审批流程控制。"""
    eligible = [
        s for s in scopes
        if s.enabled and s.bastion_host_id == bastion_host_id
        and scope_allows_action(s, action_id)
    ]
    matched_scope_ids: set[str] = set()
    denied: list[str] = []
    for ip in targets:
        hit = next((s for s in eligible if scope_contains_ip(s, ip)), None)
        if hit is None:
            denied.append(ip)
        else:
            matched_scope_ids.add(hit.id)
    if denied:
        raise PermissionError(
            f"默认拒绝：目标 IP {', '.join(denied)} 未在您有权执行 `{action_id}` 的自助运维授权范围（Scope）内"
        )
    return sorted(matched_scope_ids)


def validate_action_params(raw_params: dict[str, Any] | None, schema: list[dict[str, Any]]) -> dict[str, Any]:
    params = raw_params or {}
    if not isinstance(params, dict):
        raise ValueError("params 必须为 JSON 对象")
    by_key = {str(p.get("key") or ""): p for p in (schema or []) if p.get("key")}
    for k in params:
        if k not in by_key:
            raise ValueError(f"未声明的非法参数: {k}")

    validated: dict[str, Any] = {}
    for p in (schema or []):
        k = str(p.get("key") or "")
        if not k:
            continue
        val = params.get(k)
        if val is None or val == "":
            if p.get("default") is not None:
                val = p["default"]
            elif p.get("required"):
                raise ValueError(f"缺少必填参数: {p.get('label') or k} ({k})")
            else:
                continue
        ptype = str(p.get("type") or "string")
        if ptype == "integer":
            if isinstance(val, bool) or not isinstance(val, int):
                raise ValueError(f"参数 {k} 必须为整数")
            if p.get("min") is not None and val < int(p["min"]):
                raise ValueError(f"参数 {k} 不能小于 {p['min']}")
            if p.get("max") is not None and val > int(p["max"]):
                raise ValueError(f"参数 {k} 不能大于 {p['max']}")
            validated[k] = val
        elif ptype == "path":
            if not isinstance(val, str):
                raise ValueError(f"参数 {k} 含非法控制字符")
            val = validate_safe_posix_path(val, label=f"参数 {k}")
            prefixes = p.get("allowed_prefixes")
            if isinstance(prefixes, list) and prefixes:
                if not any(val == str(pref).rstrip("/") or val.startswith(str(pref)) for pref in prefixes):
                    raise ValueError(f"参数 {k} 必须位于允许路径前缀内: {', '.join(map(str, prefixes))}")
            validated[k] = val
        elif ptype == "username":
            if not isinstance(val, str) or any(c in val for c in ("\x00", "\n", "\r")):
                raise ValueError(f"参数 {k} 用户名格式非法")
            pat = re.compile(str(p.get("pattern") or DEFAULT_USERNAME_RE.pattern))
            if not pat.fullmatch(val):
                raise ValueError(f"参数 {k} 不符合应用用户名规范")
            if val.lower() in RESERVED_USERNAMES:
                raise ValueError(f"安全拦截：禁止操作系统保留用户名 `{val}`")
            validated[k] = val
        else:
            if not isinstance(val, str) or any(c in val for c in ("\x00", "\n", "\r")):
                raise ValueError(f"参数 {k} 必须为单行字符串")
            if p.get("enum") and val not in p["enum"]:
                raise ValueError(f"参数 {k} 仅允许取值: {', '.join(map(str, p['enum']))}")
            if p.get("pattern") and not re.fullmatch(str(p["pattern"]), val):
                raise ValueError(f"参数 {k} 不符合格式要求")
            validated[k] = val
    return validated


def render_command_previews(templates: list[str], params: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for tpl in templates or []:
        def _sub(match: re.Match[str]) -> str:
            ref = match.group(1)
            if ref.startswith("ENV:"):
                return f"[运维机密文:{ref[4:]}]"
            return str(params.get(ref, match.group(0)))

        out.append(_TOKEN_RE.sub(_sub, str(tpl)))
    return out


def compute_preview_digest(
    *,
    bastion_host_id: str,
    action_id: str,
    targets: list[str],
    params: dict[str, Any],
    requested_by: str,
) -> str:
    canonical = json.dumps(
        {
            "bastion_host_id": bastion_host_id,
            "action_id": action_id,
            "targets": targets,
            "params": params,
            "requested_by": requested_by,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]
