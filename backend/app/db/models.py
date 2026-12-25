"""Normalized SQLAlchemy 2.0 ORM models for DevOps Agent V2 (MySQL 8 + SQLite)."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from .session import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uid(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


class User(Base):
    __tablename__ = "users"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("usr"))
    username: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String(128), default="")
    auth_source: Mapped[str] = mapped_column(String(24), default="local")  # local | ldap
    password_hash: Mapped[str] = mapped_column(String(255), default="")
    role: Mapped[str] = mapped_column(String(32), default="operator")  # compat derived from permissions
    permissions: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=None)
    onboarding_state: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True, default=None)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class AuthSession(Base):
    __tablename__ = "auth_sessions"

    token_hash: Mapped[str] = mapped_column(String(128), primary_key=True)
    csrf_token: Mapped[str] = mapped_column(String(128))
    user_id: Mapped[str] = mapped_column(String(40), ForeignKey("users.id", ondelete="CASCADE"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ApiKey(Base):
    __tablename__ = "api_keys"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("key"))
    name: Mapped[str] = mapped_column(String(128))
    key_prefix: Mapped[str] = mapped_column(String(24))
    key_hash: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    scopes: Mapped[list[str]] = mapped_column(JSON, default=list)  # e.g. ["es_ops:run", "playbook:<id>"]
    rate_limit_per_min: Mapped[int] = mapped_column(Integer, default=30)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[str] = mapped_column(String(128), default="admin")
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ChatSession(Base):
    __tablename__ = "chat_sessions"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("ses"))
    owner_username: Mapped[str] = mapped_column(String(128), index=True)
    title: Mapped[str] = mapped_column(String(255), default="新会话")
    active_domain: Mapped[str | None] = mapped_column(String(64), nullable=True)
    context_facts: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ChatMessage(Base):
    __tablename__ = "chat_messages"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("msg"))
    session_id: Mapped[str] = mapped_column(String(40), ForeignKey("chat_sessions.id", ondelete="CASCADE"), index=True)
    turn_id: Mapped[str] = mapped_column(String(40), index=True)
    seq: Mapped[int] = mapped_column(Integer, default=0, index=True)
    role: Mapped[str] = mapped_column(String(24))  # user | assistant
    content: Mapped[str] = mapped_column(Text, default="")
    thoughts: Mapped[str] = mapped_column(Text, default="")
    tool_events: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    cards: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String(32), default="completed")
    meta: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class Approval(Base):
    __tablename__ = "approvals"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("apr"))
    domain: Mapped[str] = mapped_column(String(32), index=True)  # elastalert | nginx | flamegraph
    action: Mapped[str] = mapped_column(String(32))  # create | update | delete | capture
    title: Mapped[str] = mapped_column(String(255))
    target_ref: Mapped[str] = mapped_column(String(255), default="")
    reason: Mapped[str] = mapped_column(Text, default="")
    status: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    requester: Mapped[str] = mapped_column(String(128), index=True)
    approver: Mapped[str | None] = mapped_column(String(128), nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1)  # CAS version
    preview_digest: Mapped[str] = mapped_column(String(128), default="")
    payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    diff_summary: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class AuditLog(Base):
    __tablename__ = "audit_logs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    actor: Mapped[str] = mapped_column(String(128), index=True)
    action: Mapped[str] = mapped_column(String(64), index=True)
    resource_type: Mapped[str] = mapped_column(String(64), index=True)
    resource_id: Mapped[str] = mapped_column(String(128), default="")
    status: Mapped[str] = mapped_column(String(32), default="ok")
    detail: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)


class SystemSetting(Base):
    __tablename__ = "system_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)  # llm | agents | ldap
    value: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    updated_by: Mapped[str] = mapped_column(String(128), default="system")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class Datasource(Base):
    """Unified infrastructure datasource (ES / MySQL / Prometheus) shared across domains."""
    __tablename__ = "datasources"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    kind: Mapped[str] = mapped_column(String(32), index=True)  # elasticsearch | mysql | prometheus
    endpoint: Mapped[str] = mapped_column(String(512))
    username: Mapped[str] = mapped_column(String(128), default="")
    encrypted_secret: Mapped[str] = mapped_column(Text, default="")
    options: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)  # verify_tls, database, timeout, tags
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ManagedHost(Base):
    """Unified SSH host inventory shared by Network / HostOps / Nginx / Flamegraph via roles tags."""
    __tablename__ = "managed_hosts"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    host: Mapped[str] = mapped_column(String(255), index=True)
    port: Mapped[int] = mapped_column(Integer, default=22)
    ssh_user: Mapped[str] = mapped_column(String(64), default="netprobe")
    encrypted_private_key: Mapped[str] = mapped_column(Text, default="")
    encrypted_password: Mapped[str] = mapped_column(Text, default="")
    private_key_path: Mapped[str] = mapped_column(String(512), default="")
    host_key_fingerprint: Mapped[str] = mapped_column(String(128), default="")
    host_key_trusted: Mapped[bool] = mapped_column(Boolean, default=False)
    roles: Mapped[list[str]] = mapped_column(JSON, default=list)  # ["host_ops_bastion", "nginx", "flamegraph"]
    cidr_tags: Mapped[list[str]] = mapped_column(JSON, default=list)  # subnets/zones for fuzzy source matching
    zone: Mapped[str] = mapped_column(String(64), default="")
    probe_version: Mapped[str] = mapped_column(String(16), default="unknown")  # v1 | v2 | unknown
    options: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)  # local_root_key_path, wrapper_path, catalog_synced_at
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class EsOpsPlaybook(Base):
    """ES Ops Single Graph IR DAG playbook (React Flow nodes + edges executed directly)."""
    __tablename__ = "es_ops_playbooks"

    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    name: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text, default="")
    business_system: Mapped[str] = mapped_column(String(128), default="", index=True)
    sample_complaints: Mapped[list[str]] = mapped_column(JSON, default=list)
    exclude_when: Mapped[str] = mapped_column(Text, default="")
    probe_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    routing_profile: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)
    version: Mapped[int] = mapped_column(Integer, default=1)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    graph: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)  # {nodes, edges, viewport, inputs, defaults}
    updated_by: Mapped[str] = mapped_column(String(128), default="admin")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class EsOpsTriageRun(Base):
    """Persisted triage execution record (PII-redacted) for /api/v1/triage polling & observation."""
    __tablename__ = "es_ops_triage_runs"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("trg"))
    channel: Mapped[str] = mapped_column(String(24), default="api_v1", index=True)  # api_v1 | chat | studio
    actor: Mapped[str] = mapped_column(String(128), default="system", index=True)
    status: Mapped[str] = mapped_column(String(32), default="running", index=True)
    mode: Mapped[str] = mapped_column(String(24), default="none")  # playbook | recipe_chain | none
    complaint_redacted: Mapped[str] = mapped_column(Text, default="")
    selected_playbook_id: Mapped[str | None] = mapped_column(String(80), nullable=True, index=True)
    probe_resolved: Mapped[bool] = mapped_column(Boolean, default=False)
    total_ms: Mapped[int] = mapped_column(Integer, default=0)
    result_payload: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class EsOpsKnowledge(Base):
    """ES Ops domain knowledge moved out of global Settings (indices, mappings, intake/report prompts)."""
    __tablename__ = "es_ops_knowledge"

    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    kind: Mapped[str] = mapped_column(String(32), index=True)  # index_doc | mapping_group | prompt_template
    name: Mapped[str] = mapped_column(String(200))
    content: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    updated_by: Mapped[str] = mapped_column(String(128), default="admin")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ElastAlertTarget(Base):
    """ElastAlert deployment target connected to a single-process Gateway V2 via 1-line shared token."""
    __tablename__ = "elastalert_targets"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    env: Mapped[str] = mapped_column(String(64), default="prod", index=True)
    gateway_url: Mapped[str] = mapped_column(String(512))
    verify_tls: Mapped[bool] = mapped_column(Boolean, default=True)
    encrypted_token: Mapped[str] = mapped_column(Text, default="")
    default_cluster_id: Mapped[str] = mapped_column(String(64), default="")
    status: Mapped[str] = mapped_column(String(32), default="unknown")  # online | offline | unknown
    last_cursor: Mapped[str] = mapped_column(String(64), default="")
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ElastAlertRule(Base):
    """Local searchable rule catalog synced incrementally from Gateway V2 (strictly redacted YAML)."""
    __tablename__ = "elastalert_rules"

    id: Mapped[str] = mapped_column(String(80), primary_key=True)
    target_id: Mapped[str] = mapped_column(String(64), ForeignKey("elastalert_targets.id", ondelete="CASCADE"), index=True)
    normalized_path: Mapped[str] = mapped_column(String(512), index=True)
    sha256: Mapped[str] = mapped_column(String(64), default="")
    team: Mapped[str] = mapped_column(String(128), default="", index=True)
    system: Mapped[str] = mapped_column(String(128), default="", index=True)
    module: Mapped[str] = mapped_column(String(128), default="")
    rule_name: Mapped[str] = mapped_column(String(255), default="", index=True)
    rule_type: Mapped[str] = mapped_column(String(64), default="")
    index_pattern: Mapped[str] = mapped_column(String(255), default="")
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    cluster_id: Mapped[str] = mapped_column(String(64), default="")
    redacted_yaml: Mapped[str] = mapped_column(Text, default="")
    parsed_meta: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    synced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ElastAlertChannelTemplate(Base):
    """Controlled alert channel templates (command/script/enhancements strictly forbidden)."""
    __tablename__ = "elastalert_channel_templates"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128))
    channel_type: Mapped[str] = mapped_column(String(64), default="alertmanager")  # alertmanager | email | webhook
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    updated_by: Mapped[str] = mapped_column(String(128), default="admin")
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)



class ElastAlertRuleDailyStat(Base):
    """Per-rule daily trigger statistics synced from Gateway V2's read-only writeback_index aggregation."""
    __tablename__ = "elastalert_rule_daily_stats"

    id: Mapped[str] = mapped_column(String(200), primary_key=True)  # sha256(target_id:rule_name:stat_date)[:32]
    target_id: Mapped[str] = mapped_column(String(64), ForeignKey("elastalert_targets.id", ondelete="CASCADE"), index=True)
    rule_name: Mapped[str] = mapped_column(String(255), index=True)
    stat_date: Mapped[str] = mapped_column(String(16), index=True)  # YYYY-MM-DD in Asia/Shanghai
    trigger_count: Mapped[int] = mapped_column(Integer, default=0)
    sent_count: Mapped[int] = mapped_column(Integer, default=0)
    error_count: Mapped[int] = mapped_column(Integer, default=0)
    last_triggered_at: Mapped[str] = mapped_column(String(64), default="")
    synced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)



class HostOpsAction(Base):
    """Declarative HostOps command-policy action synced from a bastion's catalog.yaml/json."""
    __tablename__ = "host_ops_actions"

    id: Mapped[str] = mapped_column(String(128), primary_key=True)  # f"{bastion_host_id}:{action_id}"
    action_id: Mapped[str] = mapped_column(String(64), index=True)
    bastion_host_id: Mapped[str] = mapped_column(String(64), ForeignKey("managed_hosts.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(Text, default="")
    mode: Mapped[str] = mapped_column(String(16), default="readonly")  # readonly | mutation
    approval_mode: Mapped[str] = mapped_column(String(16), default="none")  # none | confirm | approval
    runner: Mapped[str] = mapped_column(String(32), default="cmd_policy")
    max_targets: Mapped[int] = mapped_column(Integer, default=10)
    timeout_seconds: Mapped[int] = mapped_column(Integer, default=20)
    params_schema: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    command_templates: Mapped[list[str]] = mapped_column(JSON, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    synced_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class HostOpsScope(Base):
    """Streamlined dev IP/CIDR allowlist scope authorizing HostOps actions (no env classification)."""
    __tablename__ = "host_ops_scopes"

    id: Mapped[str] = mapped_column(String(64), primary_key=True, default=lambda: _uid("scp"))
    name: Mapped[str] = mapped_column(String(128))
    bastion_host_id: Mapped[str] = mapped_column(String(64), ForeignKey("managed_hosts.id", ondelete="CASCADE"), index=True)
    cidrs: Mapped[list[str]] = mapped_column(JSON, default=list)
    allowed_actions: Mapped[list[str]] = mapped_column(JSON, default=lambda: ["*"])
    allowed_roles: Mapped[list[str]] = mapped_column(JSON, default=lambda: ["operator", "approver", "admin"])
    allowed_users: Mapped[list[str]] = mapped_column(JSON, default=list)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    updated_by: Mapped[str] = mapped_column(String(128), default="admin")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class HostOpsOperation(Base):
    """Persisted HostOps mutation preview & execution record (multi-worker safe with CAS + TTL)."""
    __tablename__ = "host_ops_operations"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("hop"))
    bastion_host_id: Mapped[str] = mapped_column(String(64), index=True)
    action_id: Mapped[str] = mapped_column(String(64), index=True)
    action_name: Mapped[str] = mapped_column(String(128), default="")
    title: Mapped[str] = mapped_column(String(255), default="")
    summary: Mapped[str] = mapped_column(Text, default="")
    targets: Mapped[list[str]] = mapped_column(JSON, default=list)
    params: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    command_previews: Mapped[list[str]] = mapped_column(JSON, default=list)
    requested_by: Mapped[str] = mapped_column(String(128), index=True)
    session_id: Mapped[str] = mapped_column(String(64), default="")
    preview_digest: Mapped[str] = mapped_column(String(128), default="")
    approval_id: Mapped[str | None] = mapped_column(String(40), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(24), default="pending", index=True)  # pending|executing|completed|failed|cancelled|expired
    version: Mapped[int] = mapped_column(Integer, default=1)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    error_detail: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class NginxInstance(Base):
    """Registered logical Nginx instance (1..N homogeneous node IPs) with owner-scoped ACL."""
    __tablename__ = "nginx_instances"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("ngx"))
    name: Mapped[str] = mapped_column(String(128))
    bastion_host_id: Mapped[str] = mapped_column(String(64), ForeignKey("managed_hosts.id", ondelete="CASCADE"), index=True)
    nodes: Mapped[list[str]] = mapped_column(JSON, default=list)  # [ip1, ip2, ...]
    conf_path: Mapped[str] = mapped_column(String(512), default="/etc/nginx/nginx.conf")
    owner_username: Mapped[str] = mapped_column(String(128), index=True)
    probe_meta: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)  # version, nginx_bin, run_user, include_patterns, reload_mode, syntax_ok
    cached_topology: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True, default=None)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class NginxInstanceShare(Base):
    """Explicit user sharing record for a NginxInstance (viewer+propose only; cannot approve/delete)."""
    __tablename__ = "nginx_instance_shares"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("ngs"))
    instance_id: Mapped[str] = mapped_column(String(40), ForeignKey("nginx_instances.id", ondelete="CASCADE"), index=True)
    username: Mapped[str] = mapped_column(String(128), index=True)
    shared_by: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)


class ReportDispatchLog(Base):
    """Persisted dispatch audit & multi-worker idempotency log for scheduled/manual email reports."""
    __tablename__ = "report_dispatch_logs"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("rdl"))
    report_type: Mapped[str] = mapped_column(String(64), index=True)  # e.g. elastalert_weekly
    period_key: Mapped[str] = mapped_column(String(64), index=True)  # e.g. 2026-W47
    dedup_key: Mapped[str | None] = mapped_column(String(128), nullable=True, unique=True)
    trigger_mode: Mapped[str] = mapped_column(String(24), default="scheduled")  # scheduled|manual|test
    triggered_by: Mapped[str] = mapped_column(String(128), default="scheduler")
    recipients: Mapped[list[str]] = mapped_column(JSON, default=list)
    cc: Mapped[list[str]] = mapped_column(JSON, default=list)
    subject: Mapped[str] = mapped_column(String(255), default="")
    status: Mapped[str] = mapped_column(String(24), default="running", index=True)  # running|sent|failed|skipped
    summary: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    error_detail: Mapped[str] = mapped_column(Text, default="")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ArchSystem(Base):
    """Business system owning one production deployment architecture diagram."""
    __tablename__ = "arch_systems"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("asys"))
    code: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(128))
    description: Mapped[str] = mapped_column(Text, default="")
    owner_username: Mapped[str] = mapped_column(String(128), index=True)
    collaborators: Mapped[list[str]] = mapped_column(JSON, default=list)
    aliases: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)  # 发版计划 Excel 曾用名/别名
    draft_graph: Mapped[dict[str, Any]] = mapped_column(JSON, default=lambda: {"nodes": [], "edges": []})
    draft_revision: Mapped[int] = mapped_column(Integer, default=1)
    published_version: Mapped[int] = mapped_column(Integer, default=0)
    has_unpublished_changes: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class OpsKnowledgeEntry(Base):
    __tablename__ = "ops_knowledge_entries"

    id: Mapped[str] = mapped_column(
        String(40), primary_key=True, default=lambda: _uid("okn")
    )
    scope: Mapped[str] = mapped_column(String(16), index=True)
    system_id: Mapped[str | None] = mapped_column(
        ForeignKey("arch_systems.id", ondelete="SET NULL"), index=True
    )
    category: Mapped[str] = mapped_column(String(32), index=True)
    title: Mapped[str] = mapped_column(String(200))
    content_md: Mapped[str] = mapped_column(Text)
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)
    source: Mapped[str] = mapped_column(String(24), default="manual")
    source_ref: Mapped[str] = mapped_column(String(120), default="")
    created_by: Mapped[str] = mapped_column(String(128))
    updated_by: Mapped[str] = mapped_column(String(128))
    verified_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow
    )


class ArchHost(Base):
    """Production VM/host asset imported from CMDB x86 sheet or added manually."""
    __tablename__ = "arch_hosts"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("ahst"))
    ciid: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    resource_type: Mapped[str] = mapped_column(String(16), default="vm", index=True)
    host_name: Mapped[str] = mapped_column(String(128), index=True)
    manage_ip: Mapped[str] = mapped_column(String(64), default="")
    service_ip: Mapped[str] = mapped_column(String(64), default="", index=True)
    manage_ipv6: Mapped[str] = mapped_column(String(255), default="")
    service_ipv6: Mapped[str] = mapped_column(String(255), default="")
    is_xc: Mapped[str] = mapped_column(String(32), default="")
    sub_system_name: Mapped[str] = mapped_column(String(255), default="")
    cluster: Mapped[str] = mapped_column(String(255), default="")
    images: Mapped[str] = mapped_column(Text, default="")
    raw_system_name: Mapped[str] = mapped_column(String(255), default="")
    belong_host_name: Mapped[str] = mapped_column(String(255), default="")
    setmeal: Mapped[str] = mapped_column(String(255), default="")
    site_name: Mapped[str] = mapped_column(String(255), default="")
    area_name: Mapped[str] = mapped_column(String(255), default="")
    app_user: Mapped[str] = mapped_column(String(255), default="")
    apl: Mapped[str] = mapped_column(Text, default="")
    aps: Mapped[str] = mapped_column(Text, default="")
    gmt_create: Mapped[str] = mapped_column(String(64), default="")
    owner_system_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="SET NULL"), nullable=True, index=True)
    allocation_mode: Mapped[str] = mapped_column(String(16), default="exclusive")
    shared_system_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    extra_attrs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ArchMiddleware(Base):
    """Logical middleware cluster asset imported from 15 CMDB middleware sheets."""
    __tablename__ = "arch_middlewares"
    __table_args__ = (UniqueConstraint("mw_type", "name", name="uq_arch_mw_type_name"),)

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("amw"))
    mw_type: Mapped[str] = mapped_column(String(32), index=True)
    name: Mapped[str] = mapped_column(String(128), index=True)
    display_name: Mapped[str] = mapped_column(String(255), default="")
    endpoints: Mapped[list[str]] = mapped_column(JSON, default=list)
    endpoints_v6: Mapped[list[str]] = mapped_column(JSON, default=list)
    architecture: Mapped[str] = mapped_column(String(255), default="")
    setmeal: Mapped[str] = mapped_column(Text, default="")
    cpu_arch: Mapped[str] = mapped_column(String(128), default="")
    version: Mapped[str] = mapped_column(Text, default="")
    disk_size_gb: Mapped[str] = mapped_column(String(255), default="")
    disk_type: Mapped[str] = mapped_column(String(128), default="")
    is_xc: Mapped[str] = mapped_column(String(32), default="")
    site_name: Mapped[str] = mapped_column(String(255), default="")
    area_name: Mapped[str] = mapped_column(String(255), default="")
    owner_name: Mapped[str] = mapped_column(String(255), default="")
    child_system_name: Mapped[str] = mapped_column(String(255), default="")
    raw_system_name: Mapped[str] = mapped_column(String(255), default="")
    health_status: Mapped[str] = mapped_column(String(64), default="")
    gmt_create: Mapped[str] = mapped_column(String(64), default="")
    owner_system_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="SET NULL"), nullable=True, index=True)
    allocation_mode: Mapped[str] = mapped_column(String(16), default="exclusive")
    shared_system_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    extra_attrs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ArchStorage(Base):
    """Shared NFS/storage asset imported from CMDB nfs sheet."""
    __tablename__ = "arch_storages"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("astg"))
    storage_type: Mapped[str] = mapped_column(String(24), default="nfs")
    nfs_direct_name: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    local_dir: Mapped[str] = mapped_column(Text, default="")
    nfs_size: Mapped[str] = mapped_column(String(128), default="")
    nfs_data_size: Mapped[str] = mapped_column(String(128), default="")
    mount_hosts: Mapped[list[dict[str, str]]] = mapped_column(JSON, default=list)
    owner_system_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="SET NULL"), nullable=True, index=True)
    allocation_mode: Mapped[str] = mapped_column(String(16), default="exclusive")
    shared_system_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    extra_attrs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ArchDiagramVersion(Base):
    """Immutable published deployment diagram version snapshot."""
    __tablename__ = "arch_diagram_versions"
    __table_args__ = (UniqueConstraint("system_id", "version_no", name="uq_arch_sys_version"),)

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("aver"))
    system_id: Mapped[str] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="CASCADE"), index=True)
    version_no: Mapped[int] = mapped_column(Integer)
    release_batch: Mapped[str] = mapped_column(String(64), default="")
    summary: Mapped[str] = mapped_column(Text, default="")
    snapshot_graph: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    diff_summary: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    published_by: Mapped[str] = mapped_column(String(128))
    published_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)


class ArchExternalSystem(Base):
    """External peer system imported from network access relations (peer IPs exclude local VM subnet)."""
    __tablename__ = "arch_external_systems"
    __table_args__ = (UniqueConstraint("owner_system_id", "peer_system_name", name="uq_arch_ext_sys_peer"),)

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("aext"))
    owner_system_id: Mapped[str] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="CASCADE"), index=True)
    peer_system_name: Mapped[str] = mapped_column(String(255), index=True)
    direction: Mapped[str] = mapped_column(String(24), default="downstream")
    peer_ips: Mapped[list[str]] = mapped_column(JSON, default=list)
    peer_ports: Mapped[list[str]] = mapped_column(JSON, default=list)
    allocation_mode: Mapped[str] = mapped_column(String(16), default="exclusive")
    shared_system_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    status: Mapped[str] = mapped_column(String(24), default="active", index=True)
    extra_attrs: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ImStatJob(Base):
    """Scheduled/manual ES business metrics statistics job relayed to 企业 IM via ElastAlert Gateway V2."""
    __tablename__ = "im_stat_jobs"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("usj"))
    name: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    system_name: Mapped[str] = mapped_column(String(128), default="", index=True)
    description: Mapped[str] = mapped_column(Text, default="")
    title_template: Mapped[str] = mapped_column(String(255), default="【{name}】{date}数据统计")
    enabled: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    schedule_time: Mapped[str] = mapped_column(String(16), default="08:00")
    schedule_weekdays: Mapped[list[int]] = mapped_column(JSON, default=lambda: [0, 1, 2, 3, 4, 5, 6])
    timezone: Mapped[str] = mapped_column(String(64), default="Asia/Shanghai")
    time_range: Mapped[str] = mapped_column(String(24), default="yesterday")  # yesterday|today|last_1h
    default_datasource_id: Mapped[str] = mapped_column(String(64), default="")
    gateway_target_id: Mapped[str] = mapped_column(String(64), default="")
    receivers: Mapped[list[str]] = mapped_column(JSON, default=list)
    format_style: Mapped[str] = mapped_column(String(32), default="standard")
    prepend_timestamp: Mapped[bool] = mapped_column(Boolean, default=False)
    metrics: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    created_by: Mapped[str] = mapped_column(String(128), default="system")
    updated_by: Mapped[str] = mapped_column(String(128), default="system")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)


class ArchReleaseBatch(Base):
    """One Release-plan sync run (scheduled WPS pull, manual trigger, or emergency upload)."""
    __tablename__ = "arch_release_batches"

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("arb"))
    week_key: Mapped[str] = mapped_column(String(16), index=True)  # e.g. 2026-W49
    week_start: Mapped[str] = mapped_column(String(16), default="")  # YYYY-MM-DD (Asia/Shanghai)
    week_end: Mapped[str] = mapped_column(String(16), default="")
    source: Mapped[str] = mapped_column(String(32), default="wps_scheduled", index=True)  # wps_scheduled|wps_manual_trigger|manual_upload
    file_name: Mapped[str] = mapped_column(String(255), default="")
    file_sha256: Mapped[str] = mapped_column(String(64), default="")
    sheet_name: Mapped[str] = mapped_column(String(128), default="")
    total_rows: Mapped[int] = mapped_column(Integer, default=0)
    matched_system_count: Mapped[int] = mapped_column(Integer, default=0)
    mail_sent_count: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(String(24), default="running", index=True)  # running|success|partial|failed
    error_code: Mapped[str] = mapped_column(String(64), default="")
    error_message: Mapped[str] = mapped_column(Text, default="")
    triggered_by: Mapped[str] = mapped_column(String(128), default="scheduler")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, index=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class ArchReleaseTask(Base):
    """System-level weekly release confirmation task (one per week_key + normalized system name)."""
    __tablename__ = "arch_release_tasks"
    __table_args__ = (UniqueConstraint("week_key", "normalized_system_name", name="uq_arch_release_week_sys"),)

    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: _uid("art"))
    batch_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("arch_release_batches.id", ondelete="SET NULL"), nullable=True, index=True)
    week_key: Mapped[str] = mapped_column(String(16), index=True)
    excel_system_name: Mapped[str] = mapped_column(String(255), default="")
    normalized_system_name: Mapped[str] = mapped_column(String(255), index=True)
    matched_system_id: Mapped[str | None] = mapped_column(String(40), ForeignKey("arch_systems.id", ondelete="SET NULL"), nullable=True, index=True)
    match_source: Mapped[str] = mapped_column(String(24), default="")  # auto|created|bound
    release_date: Mapped[str] = mapped_column(String(16), default="")  # YYYY-MM-DD
    owner_names: Mapped[list[str]] = mapped_column(JSON, default=list)
    owner_emails: Mapped[list[str]] = mapped_column(JSON, default=list)
    owner_usernames: Mapped[list[str]] = mapped_column(JSON, default=list)
    raw_items_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    items_digest: Mapped[str] = mapped_column(String(64), default="")
    llm_summary: Mapped[str] = mapped_column(Text, default="")
    llm_impact_level: Mapped[str] = mapped_column(String(16), default="unknown")  # high|medium|low|unknown
    llm_reasons_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    llm_suggested_checks_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    status: Mapped[str] = mapped_column(String(24), default="pending", index=True)  # pending|in_update|updated|confirmed_no_change
    mail_status: Mapped[str] = mapped_column(String(24), default="pending")  # pending|sent|failed|missing_email|skipped
    mail_sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    mail_error: Mapped[str] = mapped_column(Text, default="")
    confirmed_by: Mapped[str] = mapped_column(String(128), default="")
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    confirm_note: Mapped[str] = mapped_column(Text, default="")
    published_version_no: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, onupdate=_utcnow)
