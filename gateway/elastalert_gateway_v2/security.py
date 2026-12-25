"""Gateway V2 security: 1-line shared-token HMAC anti-replay, path confinement, and YAML redaction."""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import re
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import yaml

IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network

_REL_PATH_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}\.ya?ml$")
_YAML_KEY_LINE_RE = re.compile(r'^(\s*(?:-\s+)?)([\'"]?)([A-Za-z0-9_.-]+)\2\s*:(?:\s|$)(.*)$')
_SECRET_KEY_RE = re.compile(
    r"(password|passwd|secret|token|api[_-]?key|private[_-]?key|smtp_auth|webhook|auth_header|credential)",
    re.IGNORECASE,
)


class GatewaySecurityError(PermissionError):
    def __init__(self, code: str, message: str, status_code: int = 403) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def parse_allowed_ips(entries: Iterable[str]) -> tuple[IPNetwork, ...]:
    """Parse comma-separated single IPs or CIDR ranges into immutable network objects."""
    networks: list[IPNetwork] = []
    for raw in entries:
        token = (raw or "").strip()
        if not token:
            continue
        try:
            net = ipaddress.ip_network(token, strict=False)
        except ValueError as exc:
            raise ValueError(f"GATEWAY_ALLOWED_IPS 包含无效 IP 或 CIDR 地址段: {token}") from exc
        networks.append(net)
    return tuple(networks)


def is_ip_allowed(client_ip: str, allowed_networks: tuple[IPNetwork, ...]) -> bool:
    """Return True if client_ip matches any allowed single IP or CIDR range (handles IPv4-mapped IPv6)."""
    if not allowed_networks:
        return True
    raw = (client_ip or "").strip()
    if not raw:
        return False
    try:
        addr = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return any(addr in net for net in allowed_networks)


def compute_request_signature(
    *, token: str, timestamp: str, nonce: str, method: str, path: str, body: bytes
) -> str:
    body_sha = hashlib.sha256(body).hexdigest()
    canonical = f"{timestamp}\n{nonce}\n{method.upper()}\n{path}\n{body_sha}".encode("utf-8")
    return hmac.new(token.encode("utf-8"), canonical, hashlib.sha256).hexdigest()


class NonceReplayCache:
    """In-memory bounded nonce cache preventing replay within the 5-minute window."""

    def __init__(self, ttl_seconds: int = 300, max_entries: int = 10_000) -> None:
        self.ttl_seconds = ttl_seconds
        self.max_entries = max_entries
        self._seen: dict[str, float] = {}

    def check_and_record(self, nonce: str, now: float | None = None) -> bool:
        cur = now if now is not None else time.time()
        if len(self._seen) >= self.max_entries:
            self._seen = {k: exp for k, exp in self._seen.items() if exp > cur}
            while len(self._seen) >= self.max_entries:
                oldest = next(iter(self._seen))
                self._seen.pop(oldest, None)
        exp = self._seen.get(nonce)
        if exp and exp > cur:
            return False
        self._seen[nonce] = cur + self.ttl_seconds
        return True


def verify_signed_request(
    *,
    token: str,
    timestamp: str,
    nonce: str,
    signature: str,
    method: str,
    path: str,
    body: bytes,
    replay_cache: NonceReplayCache,
    skew_seconds: int = 300,
) -> None:
    if not timestamp or not nonce or not signature or len(nonce) < 8 or len(nonce) > 128:
        raise GatewaySecurityError("auth_headers_missing", "缺少有效的网关签名请求头", 401)
    try:
        ts_val = int(timestamp)
    except ValueError as exc:
        raise GatewaySecurityError("auth_timestamp_invalid", "时间戳格式无效", 401) from exc
    now = time.time()
    if abs(now - ts_val) > skew_seconds:
        raise GatewaySecurityError("auth_timestamp_expired", "请求时间戳超出允许窗口（±5分钟）", 401)
    expected = compute_request_signature(
        token=token, timestamp=timestamp, nonce=nonce, method=method, path=path, body=body
    )
    if not hmac.compare_digest(expected, signature.strip().lower()):
        raise GatewaySecurityError("auth_signature_mismatch", "网关 Token 签名校验失败", 401)
    if not replay_cache.check_and_record(nonce, now=now):
        raise GatewaySecurityError("auth_replay_detected", "检测到重复请求 Nonce（已拦截重放）", 409)


def resolve_safe_rule_path(rules_root: Path, relative_path: str) -> tuple[str, Path]:
    """Normalize relative YAML path and guarantee it cannot escape rules_root (incl. symlinks)."""
    norm = (relative_path or "").strip().replace("\\", "/").lstrip("/")
    if not norm or ".." in norm.split("/") or not _REL_PATH_RE.fullmatch(norm):
        raise GatewaySecurityError("invalid_rule_path", f"非法规则相对路径: {relative_path}", 422)
    root_real = rules_root.resolve()
    target = (root_real / norm).resolve()
    try:
        target.relative_to(root_real)
    except ValueError as exc:
        raise GatewaySecurityError("path_escape_blocked", "禁止越权访问规则目录之外的路径", 403) from exc
    # Also ensure no existing parent segment is a symlink pointing outside rules_root
    cur = root_real
    for seg in norm.split("/")[:-1]:
        cur = cur / seg
        if cur.is_symlink():
            try:
                cur.resolve().relative_to(root_real)
            except ValueError as exc:
                raise GatewaySecurityError("symlink_escape_blocked", "禁止经由符号链接逃逸规则目录", 403) from exc
    return norm, target


def redact_yaml_text(raw_yaml: str) -> tuple[str, dict[str, Any]]:
    """Return redacted YAML text and safe parsed metadata without leaking passwords/tokens."""
    redacted_lines: list[str] = []
    for line in raw_yaml.splitlines():
        if not line.lstrip().startswith("#"):
            m = _YAML_KEY_LINE_RE.match(line)
            if m and _SECRET_KEY_RE.search(m.group(3)):
                prefix, quote, key_part = m.group(1), m.group(2), m.group(3)
                redacted_lines.append(f'{prefix}{quote}{key_part}{quote}: "[REDACTED]"')
                continue
        redacted_lines.append(line)
    redacted_text = "\n".join(redacted_lines) + ("\n" if raw_yaml.endswith("\n") else "")
    try:
        parsed = yaml.safe_load(redacted_text)
    except yaml.YAMLError:
        parsed = None
    meta = parsed if isinstance(parsed, dict) else {}
    return redacted_text, meta


def restore_redacted_secrets(incoming_yaml: str, existing_yaml: str | None) -> str:
    """On update, restore [REDACTED] secret placeholders from existing on-disk YAML so real passwords stay local."""
    existing_map: dict[tuple[str, str], list[str]] = {}
    if existing_yaml:
        for line in existing_yaml.splitlines():
            if not line.lstrip().startswith("#"):
                m = _YAML_KEY_LINE_RE.match(line)
                if m and _SECRET_KEY_RE.search(m.group(3)):
                    existing_map.setdefault((m.group(1), m.group(3)), []).append(line)

    out_lines: list[str] = []
    for line in incoming_yaml.splitlines():
        if not line.lstrip().startswith("#"):
            m = _YAML_KEY_LINE_RE.match(line)
            if m and _SECRET_KEY_RE.search(m.group(3)):
                prefix, key_part, raw_v = m.group(1), m.group(3), m.group(4)
                val_clean = raw_v.strip().strip('"').strip("'")
                if val_clean == "[REDACTED]":
                    candidates = existing_map.get((prefix, key_part))
                    if not candidates:
                        raise GatewaySecurityError(
                            "unresolved_redacted_secret",
                            f"字段 `{key_part}` 含有未还原的脱敏占位符 [REDACTED]，请绑定 ES 集群或保留原主机凭据",
                            422,
                        )
                    orig = candidates.pop(0) if len(candidates) > 1 else candidates[0]
                    out_lines.append(orig)
                    continue
        out_lines.append(line)
    return "\n".join(out_lines) + ("\n" if incoming_yaml.endswith("\n") else "")


_ES_CONN_KEYS = {"es_host", "es_port", "use_ssl", "verify_certs", "es_username", "es_password"}


def copy_es_header_from_source(incoming_yaml: str, source_yaml: str) -> str:
    """Copy production es_* connection lines locally from an existing on-host rule onto a newly created/cloned rule."""
    header_lines: list[str] = []
    for line in source_yaml.splitlines():
        if ":" in line and not line.lstrip().startswith("#"):
            k = line.split(":", 1)[0].strip().strip('"').strip("'")
            if k in _ES_CONN_KEYS:
                header_lines.append(line)
    if not header_lines:
        return incoming_yaml
    stripped_incoming = [
        line for line in incoming_yaml.splitlines()
        if not (":" in line and not line.lstrip().startswith("#") and line.split(":", 1)[0].strip().strip('"').strip("'") in _ES_CONN_KEYS)
    ]
    merged = header_lines + stripped_incoming
    return "\n".join(merged) + ("\n" if incoming_yaml.endswith("\n") else "")
