"""Single-process ElastAlert Gateway V2 configuration (1-line shared token, zero keypair files)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


def _env_opt_bool(name: str) -> bool | None:
    raw = os.getenv(name, "").strip().lower()
    if not raw:
        return None
    return raw in {"1", "true", "yes", "on"}


def _env_int(name: str, default: int, *, min_value: int, max_value: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return max(min_value, min(max_value, val))


def _env_float(name: str, default: float, *, min_value: float, max_value: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    return max(min_value, min(max_value, val))


@dataclass
class GatewayConfig:
    token: str
    rules_dir: Path
    backup_dir: Path
    host: str = "0.0.0.0"
    port: int = 9100
    allowed_ips: set[str] = field(default_factory=set)
    test_rule_bin: str = ""
    allow_self_approval: bool = False
    max_file_bytes: int = 2_000_000
    # Plan A: Zero-intrusion ElastAlert writeback_index daily trigger stats
    elastalert_config: Path | None = None
    writeback_es_url: str = ""
    writeback_index: str = ""
    writeback_es_username: str = ""
    writeback_es_password: str = ""
    writeback_verify_certs: bool | None = None
    # 企业 IM alert relay (Alertmanager /im/deliver & generic /im/notify)
    im_webhook_url: str = ""
    im_api_key: str = ""
    im_proxy: str = ""
    im_msg_type: str = "1"
    im_verify_tls: bool = True
    im_timeout_seconds: float = 10.0
    im_max_retries: int = 2
    im_timezone: str = "Asia/Shanghai"

    @classmethod
    def from_env(cls) -> "GatewayConfig":
        token = os.getenv("GATEWAY_TOKEN", "").strip()
        if len(token) < 16:
            raise RuntimeError("GATEWAY_TOKEN (>= 16 chars) must be set before starting elastalert-gateway-v2")
        rules_dir = Path(os.getenv("GATEWAY_RULES_DIR", "./rules")).resolve()
        backup_dir = Path(os.getenv("GATEWAY_BACKUP_DIR", "./backups")).resolve()
        rules_dir.mkdir(parents=True, exist_ok=True)
        backup_dir.mkdir(parents=True, exist_ok=True)
        raw_ips = os.getenv("GATEWAY_ALLOWED_IPS", "")
        allowed = {ip.strip() for ip in raw_ips.split(",") if ip.strip()}
        raw_ea_cfg = os.getenv("GATEWAY_ELASTALERT_CONFIG", "").strip()
        return cls(
            token=token,
            rules_dir=rules_dir,
            backup_dir=backup_dir,
            host=os.getenv("GATEWAY_HOST", "0.0.0.0").strip() or "0.0.0.0",
            port=int(os.getenv("GATEWAY_PORT", "9100").strip()),
            allowed_ips=allowed,
            test_rule_bin=os.getenv("GATEWAY_TEST_RULE_BIN", "").strip(),
            allow_self_approval=_env_bool("GATEWAY_ALLOW_SELF_APPROVAL", False),
            elastalert_config=Path(raw_ea_cfg).resolve() if raw_ea_cfg else None,
            writeback_es_url=os.getenv("GATEWAY_WRITEBACK_ES_URL", "").strip(),
            writeback_index=os.getenv("GATEWAY_WRITEBACK_INDEX", "").strip(),
            writeback_es_username=os.getenv("GATEWAY_WRITEBACK_ES_USERNAME", "").strip(),
            writeback_es_password=os.getenv("GATEWAY_WRITEBACK_ES_PASSWORD", ""),
            writeback_verify_certs=_env_opt_bool("GATEWAY_WRITEBACK_VERIFY_CERTS"),
            im_webhook_url=os.getenv("GATEWAY_IM_WEBHOOK_URL", "").strip(),
            im_api_key=os.getenv("GATEWAY_IM_API_KEY", "").strip(),
            im_proxy=os.getenv("GATEWAY_IM_PROXY", "").strip(),
            im_msg_type=os.getenv("GATEWAY_IM_MSG_TYPE", "1").strip() or "1",
            im_verify_tls=_env_bool("GATEWAY_IM_VERIFY_TLS", True),
            im_timeout_seconds=_env_float(
                "GATEWAY_IM_TIMEOUT_SECONDS", 10.0, min_value=1.0, max_value=60.0
            ),
            im_max_retries=_env_int(
                "GATEWAY_IM_MAX_RETRIES", 2, min_value=0, max_value=5
            ),
            im_timezone=os.getenv("GATEWAY_IM_TIMEZONE", "Asia/Shanghai").strip()
            or "Asia/Shanghai",
        )
