"""Centralized Pydantic v2 configuration for DevOps Agent V2."""
from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../deploy/.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    app_env: str = Field(default="development", alias="APP_ENV")
    app_log_level: str = Field(default="DEBUG", alias="APP_LOG_LEVEL")
    app_base_path: str = Field(default="", alias="APP_BASE_PATH")
    app_public_url: str = Field(default="", alias="APP_PUBLIC_URL")
    app_auth_disabled: bool = Field(default=False, alias="APP_AUTH_DISABLED")
    app_cookie_secure: bool = Field(default=False, alias="APP_COOKIE_SECURE")
    app_cors_origins: str = Field(default="", alias="APP_CORS_ORIGINS")
    app_data_dir: Path = Field(default=Path("./data"), alias="APP_DATA_DIR")
    app_secret_key: str = Field(default="", alias="APP_SECRET_KEY")

    # MySQL prod or SQLite local (empty => <APP_DATA_DIR>/devops_agent_v2.db)
    database_url: str = Field(
        default="",
        alias="DATABASE_URL",
    )
    redis_url: str = Field(default="", alias="REDIS_URL")

    # Bootstrap admin
    app_admin_username: str = Field(default="admin", alias="APP_ADMIN_USERNAME")
    app_admin_password: str = Field(default="admin123!", alias="APP_ADMIN_PASSWORD")

    # Dual-model LLM defaults
    llm_fast_base_url: str = Field(default="http://localhost:11434/v1", alias="LLM_FAST_BASE_URL")
    llm_fast_model: str = Field(default="deepseek-v4-flash-0731-w8a8", alias="LLM_FAST_MODEL")
    llm_fast_api_key: str = Field(default="", alias="LLM_FAST_API_KEY")
    llm_reasoning_base_url: str = Field(default="http://localhost:11434/v1", alias="LLM_REASONING_BASE_URL")
    llm_reasoning_model: str = Field(default="qwen3.8-27b", alias="LLM_REASONING_MODEL")
    llm_reasoning_api_key: str = Field(default="", alias="LLM_REASONING_API_KEY")

    # Agent budgets
    agent_max_total_tokens: int = Field(default=0, ge=0, alias="AGENT_MAX_TOTAL_TOKENS")
    agent_max_parallel_dispatches: int = Field(default=3, ge=1, alias="AGENT_MAX_PARALLEL_DISPATCHES")
    agent_max_steps: int = Field(default=10, ge=1, le=30, alias="AGENT_MAX_STEPS")
    agent_tool_timeout_seconds: int = Field(default=45, ge=5, le=300, alias="AGENT_TOOL_TIMEOUT_SECONDS")
    agent_turn_timeout_seconds: int = Field(default=180, ge=15, le=900, alias="AGENT_TURN_TIMEOUT_SECONDS")
    agent_context_char_budget: int = Field(default=160_000, ge=16_000, le=500_000, alias="AGENT_CONTEXT_CHAR_BUDGET")

    # LDAP defaults
    ldap_enabled: bool = Field(default=False, alias="LDAP_ENABLED")
    ldap_uri: str = Field(default="", alias="LDAP_URI")
    ldap_base_dn: str = Field(default="", alias="LDAP_BASE_DN")
    ldap_user_filter: str = Field(default="(uid={username})", alias="LDAP_USER_FILTER")
    ldap_bind_dn_template: str = Field(default="", alias="LDAP_BIND_DN_TEMPLATE")
    ldap_start_tls: bool = Field(default=False, alias="LDAP_START_TLS")
    ldap_allow_insecure: bool = Field(default=False, alias="LDAP_ALLOW_INSECURE")
    ldap_admin_users: str = Field(default="", alias="LDAP_ADMIN_USERS")

    # SMTP defaults (can be overridden in Settings Control Plane)
    smtp_host: str = Field(default="", alias="SMTP_HOST")
    smtp_port: int = Field(default=587, ge=1, le=65535, alias="SMTP_PORT")
    smtp_security: str = Field(default="starttls", alias="SMTP_SECURITY")  # starttls|ssl|none
    smtp_username: str = Field(default="", alias="SMTP_USERNAME")
    smtp_password: str = Field(default="", alias="SMTP_PASSWORD")
    smtp_from_email: str = Field(default="", alias="SMTP_FROM_EMAIL")
    smtp_from_name: str = Field(default="DevOps Agent V2", alias="SMTP_FROM_NAME")
    smtp_verify_tls: bool = Field(default=True, alias="SMTP_VERIFY_TLS")
    smtp_timeout_seconds: int = Field(default=15, ge=3, le=60, alias="SMTP_TIMEOUT_SECONDS")

    # Standalone WPS fetcher
    wps_fetcher_url: str = Field(default="", alias="WPS_FETCHER_URL")
    wps_fetcher_token: str = Field(default="", alias="WPS_FETCHER_TOKEN")
    wps_fetcher_timeout_seconds: int = Field(default=210, ge=30, le=360, alias="WPS_FETCHER_TIMEOUT_SECONDS")
    wps_fetcher_verify_tls: bool = Field(default=True, alias="WPS_FETCHER_VERIFY_TLS")

    def model_post_init(self, __context) -> None:  # noqa: ANN001
        if not self.database_url.strip():
            db_path = (self.app_data_dir / "devops_agent_v2.db").resolve()
            self.database_url = f"sqlite+aiosqlite:///{db_path}"

    @property
    def normalized_base_path(self) -> str:
        raw = (self.app_base_path or "").strip()
        if not raw or raw == "/":
            return ""
        cleaned = "/" + raw.strip("/")
        return "" if cleaned == "/" else cleaned

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.app_cors_origins.split(",") if o.strip() and o.strip() != "*"]

    def validate_production_invariants(self) -> None:
        if self.app_env.lower() == "production":
            if self.app_auth_disabled:
                raise RuntimeError("APP_AUTH_DISABLED=true is forbidden in production")
            if len(self.app_secret_key.strip()) < 24:
                raise RuntimeError("APP_SECRET_KEY (>= 24 chars) is required in production")


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.app_data_dir.mkdir(parents=True, exist_ok=True)
    return settings
