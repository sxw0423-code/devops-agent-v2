"""Settings store helpers: dual-model LLM profiles, Agent budgets, and secret handling."""
from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings
from app.db.models import SystemSetting
from app.infra.crypto import SecretBox

DEFAULT_AGENTS_CONFIG: dict[str, Any] = {
    "cross_domain_readonly": True,
    "max_steps": 10,
    "max_total_tokens": 0,
    "max_parallel_dispatches": 3,
    "tool_timeout_seconds": 45,
    "turn_timeout_seconds": 180,
    "context_char_budget": 160_000,
    "domains": {
        "es_ops": {"enabled": True, "profile": "reasoning", "label": "ES 运维智能体"},
        "host_ops": {"enabled": True, "profile": "fast", "label": "主机自助运维"},
        "elastalert": {"enabled": True, "profile": "reasoning", "label": "ElastAlert 规则运维"},
        "nginx": {"enabled": True, "profile": "reasoning", "label": "Nginx 配置运维"},
    },
}


async def load_llm_profiles(db: AsyncSession, settings: Settings, box: SecretBox) -> dict[str, dict[str, Any]]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "llm"))).scalar_one_or_none()
    stored = row.value if row and isinstance(row.value, dict) else {}

    def _resolve(name: str, env_url: str, env_model: str, env_key: str) -> dict[str, Any]:
        item = stored.get(name, {}) if isinstance(stored.get(name), dict) else {}
        enc_key = item.get("encrypted_api_key", "")
        api_key = box.decrypt(enc_key) if enc_key else env_key
        return {
            "base_url": (item.get("base_url") or env_url).strip().rstrip("/"),
            "model": (item.get("model") or env_model).strip(),
            "api_key": api_key,
            "has_api_key": bool(api_key),
            "temperature": float(item.get("temperature", 0.1)),
            "timeout_seconds": int(item.get("timeout_seconds", 60)),
        }

    return {
        "fast": _resolve("fast", settings.llm_fast_base_url, settings.llm_fast_model, settings.llm_fast_api_key),
        "reasoning": _resolve(
            "reasoning", settings.llm_reasoning_base_url, settings.llm_reasoning_model, settings.llm_reasoning_api_key
        ),
    }


def public_llm_profiles(profiles: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    return {
        k: {
            "base_url": v["base_url"],
            "model": v["model"],
            "has_api_key": v["has_api_key"],
            "temperature": v["temperature"],
            "timeout_seconds": v["timeout_seconds"],
        }
        for k, v in profiles.items()
    }


async def load_agents_config(db: AsyncSession, settings: Settings) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "agents"))).scalar_one_or_none()
    stored = row.value if row and isinstance(row.value, dict) else {}
    merged = {
        "cross_domain_readonly": stored.get("cross_domain_readonly", DEFAULT_AGENTS_CONFIG["cross_domain_readonly"]),
        "max_total_tokens": int(stored.get("max_total_tokens", settings.agent_max_total_tokens)),
        "max_parallel_dispatches": int(stored.get("max_parallel_dispatches", settings.agent_max_parallel_dispatches)),
        "max_steps": int(stored.get("max_steps", settings.agent_max_steps)),
        "tool_timeout_seconds": int(stored.get("tool_timeout_seconds", settings.agent_tool_timeout_seconds)),
        "turn_timeout_seconds": int(stored.get("turn_timeout_seconds", settings.agent_turn_timeout_seconds)),
        "context_char_budget": int(stored.get("context_char_budget", settings.agent_context_char_budget)),
        "domains": {},
    }
    stored_domains = stored.get("domains", {}) if isinstance(stored.get("domains"), dict) else {}
    for key, defaults in DEFAULT_AGENTS_CONFIG["domains"].items():
        cur = stored_domains.get(key, {}) if isinstance(stored_domains.get(key), dict) else {}
        merged["domains"][key] = {**defaults, **cur}
    return merged
