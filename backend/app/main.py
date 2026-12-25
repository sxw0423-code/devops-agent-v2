"""Unified FastAPI entrypoint for DevOps Agent V2."""
from __future__ import annotations

import json
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles

from app.agent_sdk.llm import LLMClientProtocol, OpenAICompatClient
from app.approvals.api import recover_stale_approvals
from app.approvals.api import router as approvals_router
from app.auth.api import router as auth_router
from app.auth.service import CSRFMiddleware, bootstrap_admin
from app.config import Settings, get_settings
from app.coordinator.capabilities_api import router as capabilities_router
from app.coordinator.chat_api import router as chat_router
from app.coordinator.orchestrator import AgentRegistry, Coordinator
from app.coordinator.turn_manager import ChatTurnManager
from app.db.session import Database
from app.domains.architecture.api import router as architecture_router
from app.domains.architecture.collaboration import ArchitecturePresence
from app.domains.elastalert.agent import create_elastalert_agent
from app.domains.elastalert.api import router as elastalert_router
from app.domains.es_ops.agent import create_es_ops_agent
from app.domains.es_ops.api import recover_stale_v1_runs, shutdown_v1_tasks
from app.domains.es_ops.api import router as es_ops_router
from app.domains.es_ops.api import v1_router as es_ops_v1_router
from app.domains.host_ops.agent import create_host_ops_agent
from app.domains.host_ops.api import router as host_ops_router
from app.domains.host_ops.executor import SshHostOpsExecutor
from app.domains.knowledge.api import router as knowledge_router
from app.domains.nginx.agent import create_nginx_agent
from app.domains.nginx.api import router as nginx_router
from app.domains.im_stats.api import router as im_stats_router
from app.infra.crypto import SecretBox
from app.infra.redis_bus import RedisBus
from app.infra.settings_api import router as settings_router


class BasePathStripMiddleware:
    """Pure ASGI middleware allowing both prefix-preserving and prefix-stripping reverse proxies."""

    def __init__(self, app: Any, *, base_path: str) -> None:
        self.app = app
        self.base_path = base_path
        self._prefix = f"{base_path}/" if base_path else ""
        self._raw_base = base_path.encode("utf-8") if base_path else b""
        self._raw_prefix = self._prefix.encode("utf-8") if base_path else b""

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if self.base_path and scope.get("type") in {"http", "websocket"}:
            path = str(scope.get("path") or "")
            if path == self.base_path or path.startswith(self._prefix):
                new_path = path[len(self.base_path):] or "/"
                scope = dict(scope)
                scope["path"] = new_path
                raw_path = scope.get("raw_path")
                if isinstance(raw_path, (bytes, bytearray)):
                    if raw_path == self._raw_base or raw_path.startswith(self._raw_prefix):
                        scope["raw_path"] = bytes(raw_path[len(self._raw_base):]) or b"/"
        await self.app(scope, receive, send)


def _render_spa_html(index_path: Path, base_path: str) -> str:
    html = index_path.read_text(encoding="utf-8")
    if base_path:
        html = html.replace('src="/assets/', f'src="{base_path}/assets/')
        html = html.replace('href="/assets/', f'href="{base_path}/assets/')
    inject = f"<script>window.__BASE_PATH__={json.dumps(base_path)};</script></head>"
    if "</head>" in html:
        html = html.replace("</head>", inject, 1)
    return html


def _configure_logging(level_name: str = "DEBUG") -> None:
    level = getattr(logging, (level_name or "DEBUG").strip().upper(), logging.DEBUG)
    fmt = logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
    for name in ("devops_agent_v2", "app"):
        lg = logging.getLogger(name)
        lg.setLevel(level)
        if not lg.handlers:
            handler = logging.StreamHandler()
            handler.setFormatter(fmt)
            lg.addHandler(handler)
            lg.propagate = False
        else:
            for h in lg.handlers:
                h.setLevel(level)
    for noisy in ("httpcore", "httpx", "aiosqlite", "aiomysql", "multipart"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    logging.getLogger("devops_agent_v2").info("Logging initialized at level=%s", logging.getLevelName(level))


def create_app(
    *,
    settings: Settings | None = None,
    llm_client: LLMClientProtocol | None = None,
    host_ops_executor: SshHostOpsExecutor | None = None,
    elastalert_gateway_transport: Any = None,
    elastalert_es_transport: Any = None,
    mail_sender: Any = None,
    arch_wps_fetcher: Any = None,
    arch_ldap_lookup: Any = None,
    start_schedulers: bool = True,
) -> FastAPI:
    cfg = settings or get_settings()
    _configure_logging(cfg.app_log_level)
    cfg.validate_production_invariants()
    db = Database(cfg.database_url)
    redis_bus = RedisBus(cfg.redis_url)
    secret_box = SecretBox.from_settings(cfg.app_secret_key, cfg.app_data_dir)
    h_executor = host_ops_executor or SshHostOpsExecutor()

    registry = AgentRegistry()
    registry.register(create_es_ops_agent())
    registry.register(create_host_ops_agent(host_ops_executor=h_executor))
    registry.register(create_nginx_agent(host_ops_executor=h_executor))
    registry.register(
        create_elastalert_agent(
            gateway_transport=elastalert_gateway_transport,
            es_transport=elastalert_es_transport,
        )
    )
    coordinator = Coordinator(registry=registry, llm_client=llm_client or OpenAICompatClient())

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await db.init_schema()
        await redis_bus.start()
        async with db.session_factory() as sess:
            await bootstrap_admin(sess, cfg)
            await recover_stale_approvals(sess)
            await recover_stale_v1_runs(sess)
            try:
                from sqlalchemy import select

                from app.db.models import ElastAlertRule
                from app.domains.elastalert.sentence_helper import summarize_rule_doc

                yamls = (await sess.execute(select(ElastAlertRule.redacted_yaml))).scalars().all()
                for y in yamls:
                    if y:
                        summarize_rule_doc(y, include_parsed_doc=False)
            except Exception:  # noqa: BLE001
                pass
        if start_schedulers:
            app.state.weekly_report_scheduler.start()
            app.state.im_stats_scheduler.start()
            app.state.arch_release_sync_scheduler.start()
        yield
        await app.state.arch_release_sync_scheduler.stop()
        await app.state.im_stats_scheduler.stop()
        await app.state.weekly_report_scheduler.stop()
        await shutdown_v1_tasks()
        await app.state.turn_manager.shutdown()
        await redis_bus.close()
        await db.close()

    from app.domains.architecture.release_sync import ArchReleaseSyncScheduler
    from app.domains.elastalert.weekly_report import WeeklyReportScheduler
    from app.domains.im_stats.service import IMStatsScheduler

    app = FastAPI(title="DevOps Agent V2", version="2.0.0-m2", lifespan=lifespan)
    app.state.settings = cfg
    app.state.db = db
    app.state.redis_bus = redis_bus
    app.state.arch_presence = ArchitecturePresence(redis_bus)
    app.state.turn_manager = ChatTurnManager(redis_bus=redis_bus)
    app.state.secret_box = secret_box
    app.state.registry = registry
    app.state.coordinator = coordinator
    app.state.host_ops_executor = h_executor
    app.state.elastalert_gateway_transport = elastalert_gateway_transport
    app.state.elastalert_es_transport = elastalert_es_transport
    app.state.mail_sender = mail_sender
    app.state.arch_wps_fetcher = arch_wps_fetcher
    app.state.arch_ldap_lookup = arch_ldap_lookup
    app.state.weekly_report_scheduler = WeeklyReportScheduler(app)
    app.state.im_stats_scheduler = IMStatsScheduler(app)
    app.state.arch_release_sync_scheduler = ArchReleaseSyncScheduler(app)

    base_path = cfg.normalized_base_path

    app.add_middleware(CSRFMiddleware)
    if cfg.cors_origin_list:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=cfg.cors_origin_list,
            allow_credentials=True,
            allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
            allow_headers=["*"],
        )
    if base_path:
        app.add_middleware(BasePathStripMiddleware, base_path=base_path)

    @app.get("/api/v2/healthz")
    async def healthz() -> dict[str, Any]:
        return {"status": "ok", "version": "2.0.1", "base_path": base_path, "agents": [s.id for s in registry.all()]}

    for router in (
        auth_router,
        settings_router,
        capabilities_router,
        chat_router,
        es_ops_router,
        es_ops_v1_router,
        host_ops_router,
        nginx_router,
        elastalert_router,
        approvals_router,
        architecture_router,
        knowledge_router,
        im_stats_router,
    ):
        app.include_router(router)

    dist_dir = Path(__file__).resolve().parents[2] / "frontend" / "dist"
    if dist_dir.exists() and (dist_dir / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=dist_dir / "assets"), name="assets")

        @app.get("/{full_path:path}")
        async def spa_fallback(full_path: str):
            if full_path.startswith("api/"):
                raise HTTPException(status_code=404, detail="Not Found")
            candidate = (dist_dir / full_path).resolve()
            if full_path and candidate.is_file() and candidate.is_relative_to(dist_dir.resolve()):
                return FileResponse(candidate)
            return HTMLResponse(
                _render_spa_html(dist_dir / "index.html", base_path),
                headers={"Cache-Control": "no-cache"},
            )

    return app


app = create_app()
