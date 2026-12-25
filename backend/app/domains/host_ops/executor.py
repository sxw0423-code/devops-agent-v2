"""Paramiko SSH bastion executor for DevOps Agent V2 HostOps.

Security invariants:
- Strictly verifies host_key_trusted + SHA256 fingerprint before opening any channel.
- Outer command is a fixed non-shell invocation (`ssh -o BatchMode=yes ... root@localhost /usr/local/sbin/devops-host-ops`).
- Zero user/LLM input is ever interpolated into the command string; all inputs go over stdin JSON (<= 16 KiB).
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import re
from typing import Any

import paramiko

DEFAULT_WRAPPER_PATH = "/usr/local/sbin/devops-host-ops"
MAX_STDIN_BYTES = 16_384
MAX_STDOUT_BYTES = 262_144
MAX_NGINX_STDIN_BYTES = 524_288
MAX_NGINX_STDOUT_BYTES = 16_777_216
_SAFE_ABS_PATH_RE = re.compile(r"^/[A-Za-z0-9._/@+-]{1,255}$")


class HostOpsExecutionError(RuntimeError):
    def __init__(self, message: str, *, code: str = "execution_error") -> None:
        super().__init__(message)
        self.code = code


def _validate_safe_path(path: str, label: str) -> str:
    cleaned = (path or "").strip()
    if not cleaned or not _SAFE_ABS_PATH_RE.fullmatch(cleaned) or ".." in cleaned.split("/"):
        raise ValueError(f"非法的 {label} 路径")
    return cleaned


def build_outer_command(options: dict[str, Any] | None = None) -> str:
    opts = options if isinstance(options, dict) else {}
    wrapper = DEFAULT_WRAPPER_PATH
    if opts.get("wrapper_path"):
        wrapper = _validate_safe_path(str(opts["wrapper_path"]), "wrapper_path")
    parts = [
        "ssh",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "StrictHostKeyChecking=no",
        "-o", "LogLevel=ERROR",
    ]
    if opts.get("local_root_key_path"):
        key_path = _validate_safe_path(str(opts["local_root_key_path"]), "local_root_key_path")
        parts.extend(["-i", key_path])
    parts.extend(["root@localhost", wrapper])
    return " ".join(parts)


def inspect_ssh_host_key(host: str, port: int = 22, timeout: float = 5.0) -> dict[str, str]:
    transport: paramiko.Transport | None = None
    try:
        transport = paramiko.Transport((host, port))
        transport.start_client(timeout=timeout)
        key = transport.get_remote_server_key()
        digest = base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode().rstrip("=")
        return {"key_type": key.get_name(), "fingerprint": f"SHA256:{digest}"}
    finally:
        if transport is not None:
            transport.close()


def _load_pkey(private_key_pem: str, key_path: str) -> paramiko.PKey | None:
    if not private_key_pem.strip() and not key_path.strip():
        return None
    loaders = (paramiko.Ed25519Key, paramiko.RSAKey, paramiko.ECDSAKey)
    last_exc: Exception | None = None
    for cls in loaders:
        try:
            if private_key_pem.strip():
                return cls.from_private_key(io.StringIO(private_key_pem))
            if key_path.strip():
                return cls.from_private_key_file(key_path.strip())
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
    raise HostOpsExecutionError(
        f"无法加载运维机 SSH 私钥: {type(last_exc).__name__ if last_exc else 'invalid key'}",
        code="ssh_auth_error",
    )



class SshHostOpsExecutor:
    """Executes HostOps JSON requests against a verified bastion wrapper via Paramiko."""

    def __init__(self, connect_timeout: float = 8.0, default_cmd_timeout: float = 30.0) -> None:
        self.connect_timeout = connect_timeout
        self.default_cmd_timeout = default_cmd_timeout

    def _invoke_sync(
        self,
        *,
        host_cfg: dict[str, Any],
        payload: dict[str, Any],
        timeout_seconds: float,
    ) -> dict[str, Any]:
        if not host_cfg.get("host_key_trusted") or not host_cfg.get("host_key_fingerprint"):
            raise PermissionError("运维机 SSH 主机指纹尚未在设置中心信任")
        is_nginx = str(payload.get("action") or "").startswith("nginx_")
        stdin_limit = MAX_NGINX_STDIN_BYTES if is_nginx else MAX_STDIN_BYTES
        stdout_limit = MAX_NGINX_STDOUT_BYTES if is_nginx else MAX_STDOUT_BYTES
        stdin_bytes = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        if len(stdin_bytes) > stdin_limit:
            raise ValueError(f"HostOps 请求体超过上限 ({stdin_limit} bytes)")

        pkey = _load_pkey(str(host_cfg.get("private_key_pem") or ""), str(host_cfg.get("private_key_path") or ""))
        password = str(host_cfg.get("password") or "")
        if pkey is None and not password:
            raise HostOpsExecutionError("运维机未配置 SSH 私钥或口令", code="ssh_auth_missing")

        outer_cmd = build_outer_command(host_cfg.get("options"))
        transport: paramiko.Transport | None = None
        try:
            transport = paramiko.Transport((str(host_cfg["host"]), int(host_cfg.get("port", 22))))
            transport.start_client(timeout=self.connect_timeout)
            rkey = transport.get_remote_server_key()
            actual_fp = "SHA256:" + base64.b64encode(hashlib.sha256(rkey.asbytes()).digest()).decode().rstrip("=")
            if actual_fp != host_cfg["host_key_fingerprint"]:
                raise PermissionError(f"运维机 SSH 指纹不匹配（实测 {actual_fp}）")
            if pkey is not None:
                transport.auth_publickey(str(host_cfg["ssh_user"]), pkey)
            else:
                transport.auth_password(str(host_cfg["ssh_user"]), password)

            chan = transport.open_session(timeout=self.connect_timeout)
            chan.settimeout(max(5.0, float(timeout_seconds)))
            chan.exec_command(outer_cmd)
            chan.sendall(stdin_bytes)
            chan.shutdown_write()

            raw_stdout = chan.makefile("rb").read(stdout_limit + 1)
            if len(raw_stdout) > stdout_limit:
                limit_label = (
                    f"{stdout_limit // (1024 * 1024)} MiB"
                    if stdout_limit >= 1024 * 1024
                    else f"{stdout_limit // 1024} KiB"
                )
                raise HostOpsExecutionError(
                    f"运维机返回数据超过上限（{limit_label}），请拆分配置或缩小查询范围",
                    code="output_too_large",
                )
            stdout_raw = raw_stdout.decode("utf-8", errors="replace").strip()
            stderr_raw = chan.makefile_stderr("rb").read(16_384).decode("utf-8", errors="replace").strip()
            json_line = next((ln for ln in reversed(stdout_raw.splitlines()) if ln.strip().startswith("{")), "")
            if not json_line:
                detail = (stderr_raw or stdout_raw or "运维机包装器返回为空")[:400]
                raise HostOpsExecutionError(f"运维机返回非 JSON 响应: {detail}", code="invalid_wrapper_output")
            parsed = json.loads(json_line)
            if not isinstance(parsed, dict):
                raise HostOpsExecutionError("运维机响应格式非法", code="invalid_wrapper_output")
            return parsed
        except (PermissionError, ValueError, HostOpsExecutionError):
            raise
        except paramiko.AuthenticationException as exc:
            raise HostOpsExecutionError("运维机 SSH 认证失败，请核对私钥或口令", code="ssh_auth_failed") from exc
        except TimeoutError as exc:
            raise HostOpsExecutionError("运维机执行超时", code="timeout") from exc
        except Exception as exc:  # noqa: BLE001
            raise HostOpsExecutionError(f"运维机 SSH 通信失败: {type(exc).__name__}", code="ssh_error") from exc
        finally:
            if transport is not None:
                transport.close()

    async def health_check(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._invoke_sync, host_cfg=host_cfg, payload={"action": "health"}, timeout_seconds=15.0
        )

    async def list_catalog(self, host_cfg: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._invoke_sync, host_cfg=host_cfg, payload={"action": "list_catalog"}, timeout_seconds=15.0
        )

    async def execute_action(
        self,
        *,
        host_cfg: dict[str, Any],
        action_id: str,
        targets: list[str],
        params: dict[str, Any],
        timeout_seconds: int = 30,
        dry_run: bool = False,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"action": action_id, "targets": targets, "params": params}
        if dry_run:
            payload["dry_run"] = True
        total_timeout = min(180.0, max(15.0, float(timeout_seconds) + 15.0))
        return await asyncio.to_thread(
            self._invoke_sync, host_cfg=host_cfg, payload=payload, timeout_seconds=total_timeout
        )

    async def execute_nginx_action(
        self,
        *,
        host_cfg: dict[str, Any],
        action_id: str,
        targets: list[str],
        params: dict[str, Any],
        timeout_seconds: int = 45,
    ) -> dict[str, Any]:
        if action_id not in {
            "nginx_probe", "nginx_read_tree", "nginx_validate_stage", "nginx_apply", "nginx_rollback",
            "nginx_logrotate_inspect", "nginx_logrotate_validate", "nginx_logrotate_apply", "nginx_logrotate_rollback",
        }:
            raise ValueError(f"不支持的 Nginx 受控动作: {action_id}")
        payload = {"action": action_id, "targets": targets, "params": params}
        total_timeout = min(180.0, max(20.0, float(timeout_seconds) + 15.0))
        return await asyncio.to_thread(
            self._invoke_sync, host_cfg=host_cfg, payload=payload, timeout_seconds=total_timeout
        )
