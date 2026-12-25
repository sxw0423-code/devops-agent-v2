"""Async platform client for single-process ElastAlert Gateway V2 (1-line shared token HMAC)."""
from __future__ import annotations

import hashlib
import hmac
import json
import secrets
import time
from typing import Any

import httpx

from app.infra.audit import validate_outbound_url


class GatewayClientError(RuntimeError):
    def __init__(self, status_code: int, detail: str, code: str = "gateway_error") -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail
        self.code = code


class GatewayV2Client:
    """Signs every call transparently with HMAC-SHA256 derived from the target's single shared token."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        verify_tls: bool = True,
        timeout: float = 20.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.base_url = validate_outbound_url(base_url).rstrip("/")
        self.token = token.strip()
        if not self.token:
            raise GatewayClientError(400, "Gateway Token 未配置", "gateway_token_missing")
        self.verify_tls = verify_tls
        self.timeout = timeout
        self._transport = transport

    def _sign_headers(self, method: str, path: str, body: bytes) -> dict[str, str]:
        ts = str(int(time.time()))
        nonce = secrets.token_hex(12)
        body_sha = hashlib.sha256(body).hexdigest()
        canonical = f"{ts}\n{nonce}\n{method.upper()}\n{path}\n{body_sha}".encode("utf-8")
        sig = hmac.new(self.token.encode("utf-8"), canonical, hashlib.sha256).hexdigest()
        return {
            "Content-Type": "application/json",
            "x-gw-timestamp": ts,
            "x-gw-nonce": nonce,
            "x-gw-signature": sig,
        }

    async def _request(self, method: str, path: str, *, payload: dict[str, Any] | None = None, params: dict[str, str] | None = None) -> dict[str, Any]:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else b""
        headers = self._sign_headers(method, path, body)
        async with httpx.AsyncClient(verify=self.verify_tls, timeout=self.timeout, transport=self._transport) as client:
            resp = await client.request(method, f"{self.base_url}{path}", content=body if payload is not None else None, params=params, headers=headers)
        if resp.status_code >= 400:
            try:
                err = resp.json()
                raise GatewayClientError(resp.status_code, str(err.get("detail") or resp.text[:240]), str(err.get("code") or "gateway_error"))
            except GatewayClientError:
                raise
            except Exception as exc:
                raise GatewayClientError(resp.status_code, resp.text[:240] or f"HTTP {resp.status_code}") from exc
        return resp.json()

    async def health(self) -> dict[str, Any]:
        return await self._request("GET", "/v2/health")

    async def sync_inventory(self, cursor: str = "") -> dict[str, Any]:
        return await self._request("GET", "/v2/inventory/changes", params={"cursor": cursor} if cursor else None)

    async def get_daily_stats(self, *, days: int = 7, tz: str = "Asia/Shanghai") -> dict[str, Any]:
        return await self._request("GET", "/v2/stats/daily", params={"days": str(days), "tz": tz})

    async def get_rule_hourly_stats(self, *, rule_name: str, date: str, tz: str = "Asia/Shanghai") -> dict[str, Any]:
        return await self._request("GET", "/v2/stats/hourly", params={"rule_name": rule_name, "date": date, "tz": tz})

    async def validate(self, content: str) -> dict[str, Any]:
        return await self._request("POST", "/v2/validate", payload={"content": content})

    async def apply(
        self,
        *,
        action: str,
        relative_path: str,
        expected_sha256: str | None,
        content: str | None,
        requester: str,
        approver: str,
        approval_id: str,
        clone_es_from_path: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "action": action,
            "relative_path": relative_path,
            "expected_sha256": expected_sha256,
            "content": content,
            "requester": requester,
            "approver": approver,
            "approval_id": approval_id,
        }
        if clone_es_from_path:
            payload["clone_es_from_path"] = clone_es_from_path
        return await self._request("POST", "/v2/apply", payload=payload)

    async def rollback(self, *, parent_operation_id: str, actor: str) -> dict[str, Any]:
        return await self._request("POST", "/v2/rollback", payload={"parent_operation_id": parent_operation_id, "actor": actor})

    async def send_im_notify(
        self,
        *,
        notify: str,
        description: str,
        prepend_timestamp: bool = False,
    ) -> str:
        """Relay a plain 企业 IM notification through the gateway's /im/notify endpoint."""
        payload = {
            "notify": notify,
            "description": description,
            "prepend_timestamp": prepend_timestamp,
        }
        async with httpx.AsyncClient(
            verify=self.verify_tls,
            timeout=self.timeout,
            transport=self._transport,
        ) as client:
            resp = await client.post(f"{self.base_url}/im/notify", json=payload)
        if resp.status_code >= 400:
            try:
                err = resp.json()
                raise GatewayClientError(
                    resp.status_code,
                    str(err.get("detail") or resp.text[:240]),
                    str(err.get("code") or "im_notify_gateway_error"),
                )
            except GatewayClientError:
                raise
            except Exception as exc:
                raise GatewayClientError(
                    resp.status_code,
                    resp.text[:240] or f"HTTP {resp.status_code}",
                    "im_notify_gateway_error",
                ) from exc
        return resp.text
