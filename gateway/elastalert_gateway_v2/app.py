"""Single-process ElastAlert Gateway V2 FastAPI HTTP server."""
from __future__ import annotations

import asyncio
import sys
from typing import Any, Literal

import uvicorn
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from .config import GatewayConfig
from .security import (
    GatewaySecurityError,
    NonceReplayCache,
    is_ip_allowed,
    parse_allowed_ips,
    verify_signed_request,
)
from .service import GatewayService
from .im_notify import (
    AlertmanagerDeliverRequest,
    ImNotifyClient,
    ImNotifyConfigError,
    ImNotifyDeliveryError,
    ImNotifyRequest,
)
from .writeback_stats import query_daily_writeback_stats, query_rule_hourly_writeback_stats, resolve_writeback_connection


class ValidateBody(BaseModel):
    content: str = Field(min_length=1, max_length=2_000_000)


class ApplyBody(BaseModel):
    action: Literal["create", "update", "delete"]
    relative_path: str = Field(min_length=3, max_length=260)
    expected_sha256: str | None = None
    content: str | None = Field(default=None, max_length=2_000_000)
    requester: str = Field(min_length=1, max_length=128)
    approver: str = Field(min_length=1, max_length=128)
    approval_id: str = Field(min_length=1, max_length=64)
    clone_es_from_path: str | None = Field(default=None, max_length=260)


class RollbackBody(BaseModel):
    parent_operation_id: str = Field(min_length=6, max_length=64)
    actor: str = Field(min_length=1, max_length=128)


def create_gateway_app(
    config: GatewayConfig | None = None,
    *,
    es_transport: Any = None,
    im_transport: Any = None,
    im_retry_backoff: float = 0.3,
) -> FastAPI:
    cfg = config or GatewayConfig.from_env()
    allowed_networks = parse_allowed_ips(cfg.allowed_ips)
    svc = GatewayService(cfg)
    im_notify_client = ImNotifyClient(cfg, transport=im_transport, retry_backoff_seconds=im_retry_backoff)
    replay = NonceReplayCache(ttl_seconds=300)
    gw_version = "2.0.5"
    app = FastAPI(title="ElastAlert Gateway V2", version=gw_version)

    async def _authorize(request: Request) -> bytes:
        if allowed_networks:
            client_ip = request.client.host if request.client else ""
            if not is_ip_allowed(client_ip, allowed_networks):
                raise GatewaySecurityError("ip_not_allowed", f"来源 IP 未在白名单中: {client_ip}", 403)
        raw_body = await request.body()
        verify_signed_request(
            token=cfg.token,
            timestamp=request.headers.get("x-gw-timestamp", ""),
            nonce=request.headers.get("x-gw-nonce", ""),
            signature=request.headers.get("x-gw-signature", ""),
            method=request.method,
            path=request.url.path,
            body=raw_body,
            replay_cache=replay,
        )
        return raw_body

    @app.exception_handler(GatewaySecurityError)
    async def _sec_err(_req: Request, exc: GatewaySecurityError):
        return JSONResponse(status_code=exc.status_code, content={"code": exc.code, "detail": exc.message})

    @app.get("/v2/health")
    async def health(request: Request):
        await _authorize(request)
        wb = resolve_writeback_connection(cfg)
        return {
            "ok": True,
            "version": gw_version,
            "rules_dir_exists": cfg.rules_dir.exists(),
            "has_test_rule_bin": bool(cfg.test_rule_bin),
            "writeback_configured": wb is not None,
            "writeback_index": wb.writeback_index if wb else "",
            "im_configured": im_notify_client.is_configured(),
        }

    @app.get("/v2/stats/daily")
    async def daily_stats(
        request: Request,
        days: int = Query(default=7, ge=1, le=30),
        tz: str = Query(default="Asia/Shanghai"),
    ):
        await _authorize(request)
        try:
            return await query_daily_writeback_stats(cfg, days=days, tz_name=tz, es_transport=es_transport)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=f"writeback_index 聚合查询失败: {type(exc).__name__}") from exc

    @app.get("/v2/stats/hourly")
    async def hourly_stats(
        request: Request,
        rule_name: str = Query(min_length=1, max_length=512),
        date: str = Query(pattern=r"^\d{4}-\d{2}-\d{2}$"),
        tz: str = Query(default="Asia/Shanghai"),
    ):
        await _authorize(request)
        try:
            return await query_rule_hourly_writeback_stats(cfg, rule_name=rule_name, date=date, tz_name=tz, es_transport=es_transport)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail=f"writeback_index 小时聚合失败: {str(exc)[:120]}") from exc
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=502, detail=f"writeback_index 小时聚合失败: {type(exc).__name__}") from exc

    @app.get("/v2/inventory/changes")
    async def inventory_changes(request: Request, cursor: str = Query(default="")):
        await _authorize(request)
        return await asyncio.to_thread(svc.scan_inventory, since_cursor=cursor)

    @app.post("/v2/validate")
    async def validate_rule(body: ValidateBody, request: Request):
        await _authorize(request)
        return await asyncio.to_thread(svc.validate, body.content)

    @app.post("/v2/apply")
    async def apply_rule(body: ApplyBody, request: Request):
        await _authorize(request)
        return await asyncio.to_thread(
            svc.apply_operation,
            action=body.action, relative_path=body.relative_path, expected_sha256=body.expected_sha256,
            content=body.content, requester=body.requester, approver=body.approver, approval_id=body.approval_id,
            clone_es_from_path=body.clone_es_from_path,
        )

    @app.post("/v2/rollback")
    async def rollback_rule(body: RollbackBody, request: Request):
        await _authorize(request)
        return await asyncio.to_thread(svc.rollback_operation, parent_operation_id=body.parent_operation_id, actor=body.actor)

    @app.post("/im/deliver", status_code=200)
    async def im_notify_deliver(body: AlertmanagerDeliverRequest):
        try:
            return await im_notify_client.deliver_alertmanager(body)
        except ImNotifyConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ImNotifyDeliveryError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @app.post("/im/notify", response_class=PlainTextResponse, status_code=200)
    async def im_notify_notify(body: ImNotifyRequest):
        try:
            return await im_notify_client.send_message(
                notify=body.notify,
                description=body.description,
                prepend_timestamp=body.prepend_timestamp,
            )
        except ImNotifyConfigError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ImNotifyDeliveryError as exc:
            raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    return app


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    if args and args[0] == "--validate-stdin":
        from .validator import run_stdin_validator

        raise SystemExit(run_stdin_validator())
    cfg = GatewayConfig.from_env()
    uvicorn.run(create_gateway_app(cfg), host=cfg.host, port=cfg.port)


if __name__ == "__main__":
    main()
