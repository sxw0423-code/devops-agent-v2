"""Async SQLAlchemy 2.0 session & engine factory (MySQL 8 prod / SQLite local)."""
from __future__ import annotations

import time
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from sqlalchemy import event, text
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    pass


class Database:
    def __init__(self, database_url: str) -> None:
        self.database_url = database_url
        self._ensure_sqlite_dir(database_url)
        connect_args: dict[str, Any] = {}
        kwargs: dict[str, Any] = {"pool_pre_ping": True, "pool_recycle": 600}
        if database_url.startswith("sqlite"):
            connect_args["check_same_thread"] = False
            kwargs.pop("pool_pre_ping", None)
            kwargs.pop("pool_recycle", None)
        self.engine: AsyncEngine = create_async_engine(
            database_url, connect_args=connect_args, **kwargs
        )
        if database_url.startswith("sqlite"):
            @event.listens_for(self.engine.sync_engine, "connect")
            def _set_sqlite_pragma(dbapi_conn, _conn_record):  # noqa: ANN001, ANN202
                cursor = dbapi_conn.cursor()
                cursor.execute("PRAGMA journal_mode=WAL;")
                cursor.execute("PRAGMA foreign_keys=ON;")
                cursor.close()

        self.session_factory = async_sessionmaker(
            self.engine, class_=AsyncSession, expire_on_commit=False
        )

    @staticmethod
    def _ensure_sqlite_dir(url: str) -> None:
        if "sqlite" not in url or ":memory:" in url:
            return
        idx = url.find("///")
        if idx == -1:
            return
        raw_path = url[idx + 3 :].split("?", 1)[0]
        if raw_path:
            Path(raw_path).parent.mkdir(parents=True, exist_ok=True)

    @property
    def dialect(self) -> str:
        return "mysql" if "mysql" in self.database_url else "sqlite"

    async def init_schema(self) -> None:
        from . import models  # noqa: F401

        async with self.engine.begin() as conn:
            locked = False
            if self.dialect == "mysql":
                res = await conn.execute(text("SELECT GET_LOCK('devops_agent_v2_boot', 30)"))
                locked = bool(res.scalar())
            try:
                await conn.run_sync(Base.metadata.create_all)
                await conn.run_sync(self._apply_additive_migrations)
            finally:
                if locked:
                    try:
                        await conn.execute(text("SELECT RELEASE_LOCK('devops_agent_v2_boot')"))
                    except Exception:  # noqa: BLE001
                        pass

    @staticmethod
    def _apply_additive_migrations(sync_conn: Any) -> None:
        from sqlalchemy import inspect as sa_inspect

        insp = sa_inspect(sync_conn)
        tables = set(insp.get_table_names())
        is_mysql = sync_conn.dialect.name == "mysql"
        if "es_ops_playbooks" in tables:
            existing = {col["name"] for col in insp.get_columns("es_ops_playbooks")}
            additions = [
                ("business_system", "VARCHAR(128) DEFAULT ''"),
                ("sample_complaints", "JSON NULL" if is_mysql else "JSON DEFAULT '[]'"),
                ("exclude_when", "TEXT NULL" if is_mysql else "TEXT DEFAULT ''"),
                ("probe_enabled", "BOOLEAN DEFAULT 1"),
                ("routing_profile", "JSON NULL" if is_mysql else "JSON DEFAULT '{}'"),
            ]
            for col_name, col_ddl in additions:
                if col_name not in existing:
                    sync_conn.execute(text(f"ALTER TABLE es_ops_playbooks ADD COLUMN {col_name} {col_ddl}"))
        if "managed_hosts" in tables:
            existing = {col["name"] for col in insp.get_columns("managed_hosts")}
            host_additions = [
                ("encrypted_password", "TEXT NULL" if is_mysql else "TEXT DEFAULT ''"),
                ("options", "JSON NULL" if is_mysql else "JSON DEFAULT '{}'"),
            ]
            for col_name, col_ddl in host_additions:
                if col_name not in existing:
                    sync_conn.execute(text(f"ALTER TABLE managed_hosts ADD COLUMN {col_name} {col_ddl}"))
        if "elastalert_targets" in tables:
            existing = {col["name"] for col in insp.get_columns("elastalert_targets")}
            if "verify_tls" not in existing:
                sync_conn.execute(text("ALTER TABLE elastalert_targets ADD COLUMN verify_tls BOOLEAN DEFAULT 1"))
        if "users" in tables:
            existing = {col["name"] for col in insp.get_columns("users")}
            if "permissions" not in existing:
                sync_conn.execute(text("ALTER TABLE users ADD COLUMN permissions JSON NULL"))
            if "onboarding_state" not in existing:
                sync_conn.execute(text("ALTER TABLE users ADD COLUMN onboarding_state JSON NULL"))
        if "nginx_instances" in tables:
            existing = {col["name"] for col in insp.get_columns("nginx_instances")}
            if "cached_topology" not in existing:
                sync_conn.execute(text("ALTER TABLE nginx_instances ADD COLUMN cached_topology JSON NULL"))
        if "chat_messages" in tables:
            existing = {col["name"] for col in insp.get_columns("chat_messages")}
            if "seq" not in existing:
                sync_conn.execute(text("ALTER TABLE chat_messages ADD COLUMN seq INTEGER NOT NULL DEFAULT 0"))
        if "arch_systems" in tables:
            existing = {col["name"] for col in insp.get_columns("arch_systems")}
            if "aliases" not in existing:
                alias_ddl = "JSON NULL" if is_mysql else "JSON DEFAULT '[]'"
                sync_conn.execute(text(f"ALTER TABLE arch_systems ADD COLUMN aliases {alias_ddl}"))
        if "im_stat_jobs" in tables:
            existing = {col["name"] for col in insp.get_columns("im_stat_jobs")}
            if "system_name" not in existing:
                sync_conn.execute(text("ALTER TABLE im_stat_jobs ADD COLUMN system_name VARCHAR(128) DEFAULT ''"))
        if "arch_hosts" in tables:
            existing = {col["name"] for col in insp.get_columns("arch_hosts")}
            if "resource_type" not in existing:
                sync_conn.execute(text("ALTER TABLE arch_hosts ADD COLUMN resource_type VARCHAR(16) NOT NULL DEFAULT 'vm'"))
        share_ddl = "JSON NULL" if is_mysql else "JSON DEFAULT '[]'"
        for tbl_name in ("arch_hosts", "arch_middlewares", "arch_storages", "arch_external_systems"):
            if tbl_name in tables:
                existing = {col["name"] for col in insp.get_columns(tbl_name)}
                if tbl_name == "arch_external_systems" and "allocation_mode" not in existing:
                    sync_conn.execute(text("ALTER TABLE arch_external_systems ADD COLUMN allocation_mode VARCHAR(16) NOT NULL DEFAULT 'exclusive'"))
                if "shared_system_ids" not in existing:
                    sync_conn.execute(text(f"ALTER TABLE {tbl_name} ADD COLUMN shared_system_ids {share_ddl}"))
        if is_mysql:
            widen_specs: dict[str, list[tuple[str, int | None, str]]] = {
                "arch_hosts": [
                    ("manage_ipv6", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("service_ipv6", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("is_xc", 32, "VARCHAR(32) NOT NULL DEFAULT ''"),
                    ("sub_system_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("cluster", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("images", None, "TEXT NULL"),
                    ("raw_system_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("belong_host_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("setmeal", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("site_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("area_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("app_user", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("apl", None, "TEXT NULL"),
                    ("aps", None, "TEXT NULL"),
                ],
                "arch_middlewares": [
                    ("architecture", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("setmeal", None, "TEXT NULL"),
                    ("cpu_arch", 128, "VARCHAR(128) NOT NULL DEFAULT ''"),
                    ("version", None, "TEXT NULL"),
                    ("disk_size_gb", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("disk_type", 128, "VARCHAR(128) NOT NULL DEFAULT ''"),
                    ("is_xc", 32, "VARCHAR(32) NOT NULL DEFAULT ''"),
                    ("site_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("area_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("owner_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("raw_system_name", 255, "VARCHAR(255) NOT NULL DEFAULT ''"),
                    ("health_status", 64, "VARCHAR(64) NOT NULL DEFAULT ''"),
                ],
                "arch_storages": [
                    ("local_dir", None, "TEXT NULL"),
                    ("nfs_size", 128, "VARCHAR(128) NOT NULL DEFAULT ''"),
                    ("nfs_data_size", 128, "VARCHAR(128) NOT NULL DEFAULT ''"),
                ],
            }
            for tbl_name, cols in widen_specs.items():
                if tbl_name not in tables:
                    continue
                col_map = {col["name"]: col for col in insp.get_columns(tbl_name)}
                for col_name, min_len, col_ddl in cols:
                    col_info = col_map.get(col_name)
                    if not col_info:
                        continue
                    col_type = col_info["type"]
                    type_name = type(col_type).__name__.upper()
                    cur_len = getattr(col_type, "length", None)
                    is_text_like = "TEXT" in type_name
                    needs_alter = (min_len is None and not is_text_like) or (
                        min_len is not None and not is_text_like and (cur_len or 0) < min_len
                    )
                    if needs_alter:
                        sync_conn.execute(text(f"ALTER TABLE {tbl_name} MODIFY COLUMN {col_name} {col_ddl}"))

    async def close(self) -> None:
        await self.engine.dispose()

    async def session(self) -> AsyncIterator[AsyncSession]:
        async with self.session_factory() as sess:
            yield sess

    async def health(self) -> dict[str, Any]:
        started = time.perf_counter()
        try:
            async with self.session_factory() as sess:
                await sess.execute(text("SELECT 1"))
            return {
                "ok": True,
                "dialect": self.dialect,
                "latency_ms": round((time.perf_counter() - started) * 1000, 1),
            }
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "dialect": self.dialect, "detail": type(exc).__name__}
