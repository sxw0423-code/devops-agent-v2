"""Zero-dependency Chrome DevTools Protocol client (stdlib only) for one-shot headless Chromium runs.

Ported from the validated PoC (`scripts/wps_poc/cdp_client.py`) and hardened for in-container use:
loopback-only WebSocket, bounded event buffer, and no secret ever written to logs or exceptions.
"""
from __future__ import annotations

import base64
import json
import os
import secrets
import shutil
import socket
import struct
import time
import urllib.request
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

KEEP_EVENT_MARKERS = ('"Network.requestWillBeSent"', '"Network.responseReceived"', '"Page.downloadWillBegin"')


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def find_browser_executable(custom_path: str = "") -> str:
    """Locate Chromium / Chrome (container: apt `chromium`; local dev: macOS Chrome)."""
    if custom_path:
        if Path(custom_path).exists():
            return custom_path
        raise FileNotFoundError("配置的浏览器路径不存在")
    env_path = os.environ.get("WPS_FETCHER_BROWSER_PATH", "").strip()
    if env_path and Path(env_path).exists():
        return env_path
    names = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"]
    candidates = [shutil.which(n) or "" for n in names]
    candidates += [
        "/usr/bin/chromium",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for cand in candidates:
        if cand and Path(cand).exists():
            return cand
    raise FileNotFoundError("未找到 Chromium/Chrome 可执行文件（容器镜像需安装 chromium）")


def wait_for_cdp_ws(port: int, timeout_sec: float = 20.0) -> str:
    """Poll http://127.0.0.1:<port>/json until a page target WebSocket URL appears."""
    deadline = time.time() + timeout_sec
    url = f"http://127.0.0.1:{port}/json"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    last_err = ""
    while time.time() < deadline:
        try:
            with opener.open(url, timeout=2.0) as resp:
                targets = json.loads(resp.read().decode("utf-8"))
            for t in targets:
                if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                    return str(t["webSocketDebuggerUrl"])
        except Exception as exc:  # noqa: BLE001
            last_err = type(exc).__name__
        time.sleep(0.25)
    raise TimeoutError(f"CDP endpoint did not respond on 127.0.0.1:{port} ({last_err})")


class _WsConn:
    """Minimal RFC 6455 client for loopback CDP (text/ping/close frames)."""

    def __init__(self, ws_url: str, timeout: float = 30.0) -> None:
        parts = urlsplit(ws_url)
        host = parts.hostname or "127.0.0.1"
        if host not in ("127.0.0.1", "localhost"):
            raise ConnectionError("CDP WebSocket must be loopback-only")
        port = parts.port or 80
        path = parts.path + (f"?{parts.query}" if parts.query else "")
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.settimeout(timeout)
        key = base64.b64encode(secrets.token_bytes(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        )
        self.sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise ConnectionError("WebSocket handshake closed unexpectedly")
            buf += chunk
        header_end = buf.index(b"\r\n\r\n") + 4
        if b"101" not in buf[:header_end].split(b"\r\n", 1)[0]:
            raise ConnectionError("WebSocket upgrade failed")
        self._buf = bytearray(buf[header_end:])
        self._pos = 0

    @staticmethod
    def _xor_mask(data: bytes, mask: bytes) -> bytes:
        n = len(data)
        if not n:
            return b""
        full_mask = (mask * ((n // 4) + 1))[:n]
        return (int.from_bytes(data, "big") ^ int.from_bytes(full_mask, "big")).to_bytes(n, "big")

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) - self._pos < n:
            if self._pos > 0:
                del self._buf[: self._pos]
                self._pos = 0
            need = n - len(self._buf)
            chunk = self.sock.recv(min(max(16384, need), 131072))
            if not chunk:
                raise ConnectionError("WebSocket closed by browser")
            self._buf.extend(chunk)
        start = self._pos
        self._pos += n
        out = bytes(self._buf[start : self._pos])
        if self._pos >= 65536 and self._pos == len(self._buf):
            self._buf.clear()
            self._pos = 0
        return out

    def send_text(self, text: str) -> None:
        payload = text.encode("utf-8")
        mask = secrets.token_bytes(4)
        header = bytearray([0x81])
        length = len(payload)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        self.sock.sendall(bytes(header) + self._xor_mask(payload, mask))

    def recv_text(self, timeout: float | None = None) -> str | None:
        if timeout is not None:
            self.sock.settimeout(timeout)
        fragments: list[bytes] = []
        while True:
            try:
                b1, b2 = self._read_exact(2)
            except (socket.timeout, TimeoutError):
                return None
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                (length,) = struct.unpack("!H", self._read_exact(2))
            elif length == 127:
                (length,) = struct.unpack("!Q", self._read_exact(8))
            mask = self._read_exact(4) if masked else b""
            data = self._read_exact(length)
            if masked:
                data = self._xor_mask(data, mask)
            if opcode == 0x8:
                raise ConnectionError("Browser closed WebSocket")
            if opcode == 0x9:
                self._send_pong(data)
                continue
            if opcode in (0x1, 0x0):
                fragments.append(data)
                if fin:
                    return b"".join(fragments).decode("utf-8", errors="replace")

    def _send_pong(self, data: bytes) -> None:
        mask = secrets.token_bytes(4)
        hdr = bytes([0x8A, 0x80 | len(data)]) + mask
        self.sock.sendall(hdr + self._xor_mask(data, mask))

    def close(self) -> None:
        try:
            self.sock.close()
        except Exception:  # noqa: BLE001
            pass


def _compact_event(msg: dict[str, Any]) -> dict[str, Any] | None:
    """Keep only lightweight fields needed for download capture (never headers with cookies)."""
    method = msg.get("method")
    p = msg.get("params") or {}
    if method == "Network.requestWillBeSent":
        req = p.get("request") or {}
        return {"method": method, "params": {"requestId": p.get("requestId", ""), "request": {"url": req.get("url", "")}}}
    if method == "Network.responseReceived":
        resp = p.get("response") or {}
        hdrs = resp.get("headers") or {}
        disp = hdrs.get("content-disposition") or hdrs.get("Content-Disposition") or ""
        return {
            "method": method,
            "params": {
                "requestId": p.get("requestId", ""),
                "type": p.get("type", ""),
                "response": {
                    "url": resp.get("url", ""),
                    "status": resp.get("status", 0),
                    "mimeType": resp.get("mimeType", ""),
                    "headers": {"content-disposition": disp} if disp else {},
                },
            },
        }
    if method == "Page.downloadWillBegin":
        return {"method": method, "params": {"url": p.get("url", ""), "suggestedFilename": p.get("suggestedFilename", "")}}
    return None


class CdpSession:
    """Synchronous CDP JSON-RPC session with low-memory event filtering."""

    def __init__(self, ws_url: str, max_events: int = 400) -> None:
        self._ws = _WsConn(ws_url)
        self._next_id = 0
        self._max_events = max_events
        self.events: list[dict[str, Any]] = []

    def _record_raw_event(self, raw: str) -> None:
        if not any(m in raw for m in KEEP_EVENT_MARKERS):
            return
        compact = _compact_event(json.loads(raw))
        if compact is None:
            return
        if len(self.events) >= self._max_events:
            del self.events[: self._max_events // 4]
        self.events.append(compact)

    def send(self, method: str, params: dict[str, Any] | None = None, timeout: float = 30.0) -> dict[str, Any]:
        self._next_id += 1
        call_id = self._next_id
        payload: dict[str, Any] = {"id": call_id, "method": method}
        if params:
            payload["params"] = params
        self._ws.send_text(json.dumps(payload))
        id_marker = f'"id":{call_id}'
        deadline = time.time() + timeout
        while time.time() < deadline:
            rem = max(0.05, deadline - time.time())
            raw = self._ws.recv_text(timeout=min(rem, 1.0))
            if raw is None:
                continue
            if id_marker in raw or '"id": ' in raw[:24]:
                msg = json.loads(raw)
                if msg.get("id") == call_id:
                    if "error" in msg:
                        err = msg.get("error") or {}
                        raise RuntimeError(f"CDP {method} failed: {str(err.get('message', ''))[:160]}")
                    return msg.get("result", {})
                if "method" in msg:
                    self._record_raw_event(raw)
            else:
                self._record_raw_event(raw)
        raise TimeoutError(f"CDP {method} timed out after {timeout}s")

    def drain_events(self, duration_sec: float = 0.5) -> list[dict[str, Any]]:
        deadline = time.time() + duration_sec
        while time.time() < deadline:
            raw = self._ws.recv_text(timeout=min(0.2, max(0.02, deadline - time.time())))
            if raw is None:
                continue
            self._record_raw_event(raw)
        out = list(self.events)
        self.events.clear()
        return out

    def eval_js(self, expression: str, *, await_promise: bool = False, timeout: float = 30.0) -> Any:
        res = self.send(
            "Runtime.evaluate",
            {"expression": expression, "returnByValue": True, "awaitPromise": await_promise},
            timeout=timeout,
        )
        if "exceptionDetails" in res:
            raise RuntimeError("JS evaluation raised an exception")
        return res.get("result", {}).get("value")

    def close(self) -> None:
        self._ws.close()
