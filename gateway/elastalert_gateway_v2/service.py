"""Gateway V2 core engine: incremental inventory, atomic CAS apply, backup ledger, and rollback."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from .config import GatewayConfig
from .security import (
    GatewaySecurityError,
    copy_es_header_from_source,
    redact_yaml_text,
    resolve_safe_rule_path,
    restore_redacted_secrets,
)
from .validator import validate_rule_in_subprocess


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _atomic_write(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ea_tmp_", dir=str(target.parent))
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _infer_identity_from_path(norm_path: str, meta: dict[str, Any]) -> tuple[str, str, str]:
    parts = norm_path.split("/")
    team = str(meta.get("team") or (parts[0] if len(parts) >= 3 else ""))
    system = str(meta.get("system") or (parts[1] if len(parts) >= 3 else (parts[0] if len(parts) == 2 else "")))
    module = str(meta.get("module") or Path(parts[-1]).stem)
    return team, system, module


class GatewayService:
    """Thread-safe single-process rule filesystem manager with CAS & atomic backup/rollback."""

    def __init__(self, config: GatewayConfig) -> None:
        self.config = config
        self._lock = threading.RLock()

    def scan_inventory(self, since_cursor: str = "") -> dict[str, Any]:
        """Return redacted rule inventory; if cursor matches current digest, returns empty delta."""
        root = self.config.rules_dir.resolve()
        items: list[dict[str, Any]] = []
        all_paths: list[str] = []
        since_ns = 0
        if since_cursor and since_cursor.isdigit():
            since_ns = int(since_cursor)
        max_mtime_ns = since_ns

        with self._lock:
            if root.exists():
                for path in sorted(root.rglob("*")):
                    if not path.is_file() or path.suffix.lower() not in {".yaml", ".yml"}:
                        continue
                    try:
                        rel = path.relative_to(root).as_posix()
                        norm, resolved = resolve_safe_rule_path(root, rel)
                    except GatewaySecurityError:
                        continue
                    all_paths.append(norm)
                    st = resolved.stat()
                    mtime_ns = int(st.st_mtime_ns)
                    if mtime_ns > max_mtime_ns:
                        max_mtime_ns = mtime_ns
                    if since_ns and mtime_ns <= since_ns:
                        continue
                    raw_bytes = resolved.read_bytes()
                    if len(raw_bytes) > self.config.max_file_bytes:
                        continue
                    text = raw_bytes.decode("utf-8", errors="replace")
                    redacted_yaml, meta = redact_yaml_text(text)
                    team, system, module = _infer_identity_from_path(norm, meta)
                    items.append({
                        "normalized_path": norm,
                        "sha256": _sha256_bytes(raw_bytes),
                        "team": team,
                        "system": system,
                        "module": module,
                        "rule_name": str(meta.get("name") or Path(norm).stem),
                        "rule_type": str(meta.get("type") or ""),
                        "index_pattern": str(meta.get("index") or ""),
                        "is_enabled": bool(meta.get("is_enabled", True)),
                        "redacted_yaml": redacted_yaml,
                        "parsed_meta": {
                            k: meta[k] for k in ("name", "type", "index", "is_enabled", "team", "system", "module", "timeframe", "num_events", "realert", "alert")
                            if k in meta
                        },
                    })

        return {
            "cursor": str(max_mtime_ns or int(time.time_ns())),
            "total_files": len(all_paths),
            "active_paths": all_paths,
            "changed_items": items,
        }


    def validate(self, content: str) -> dict[str, Any]:
        return validate_rule_in_subprocess(content, test_rule_bin=self.config.test_rule_bin)

    def apply_operation(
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
        if action not in {"create", "update", "delete"}:
            raise GatewaySecurityError("invalid_action", f"不支持的操作: {action}", 422)
        if not requester or not approver:
            raise GatewaySecurityError("missing_actor", "必须提供提案人与审批人标识", 422)
        if requester == approver and not self.config.allow_self_approval:
            raise GatewaySecurityError("self_approval_forbidden", "生产安全红线：禁止审批人审批自己的提案", 403)

        norm, target = resolve_safe_rule_path(self.config.rules_dir, relative_path)
        if action in {"create", "update"}:
            if not content:
                raise GatewaySecurityError("empty_content", "create/update 操作必须提供规则内容", 422)
            v = self.validate(content)
            if not v["ok"]:
                raise GatewaySecurityError("validation_failed", "；".join(v["errors"]), 422)

        op_id = f"gwop_{uuid.uuid4().hex[:16]}"
        with self._lock:
            existed = target.exists()
            pre_bytes = target.read_bytes() if existed else None
            pre_sha = _sha256_bytes(pre_bytes) if pre_bytes is not None else None

            if action == "create" and existed:
                raise GatewaySecurityError("cas_conflict", f"目标规则文件已存在: {norm}", 409)
            if action in {"update", "delete"}:
                if not existed:
                    raise GatewaySecurityError("rule_not_found", f"目标规则文件不存在: {norm}", 404)
                if not expected_sha256 or pre_sha != expected_sha256:
                    raise GatewaySecurityError("cas_conflict", "远端文件已被外部修改或缺少 expected_sha256（CAS 冲突），请先同步台账后重试", 409)

            new_bytes: bytes | None = None
            if action in {"create", "update"}:
                existing_text = pre_bytes.decode("utf-8", errors="replace") if pre_bytes is not None else None
                candidate_content = content or ""
                if action == "create" and clone_es_from_path:
                    _, src_file = resolve_safe_rule_path(self.config.rules_dir, clone_es_from_path)
                    if not src_file.exists():
                        raise GatewaySecurityError("clone_source_not_found", f"ES 连接克隆源规则不存在: {clone_es_from_path}", 404)
                    candidate_content = copy_es_header_from_source(candidate_content, src_file.read_text(encoding="utf-8", errors="replace"))
                final_content = restore_redacted_secrets(candidate_content, existing_text)
                new_bytes = final_content.encode("utf-8")

            # Publish the rollback record before replacing or deleting the only live copy.
            post_sha = _sha256_bytes(new_bytes) if new_bytes is not None else None
            ledger = {
                "operation_id": op_id,
                "approval_id": approval_id,
                "action": action,
                "normalized_path": norm,
                "requester": requester,
                "approver": approver,
                "pre_existed": existed,
                "pre_sha256": pre_sha,
                "post_sha256": post_sha,
                "pre_content_utf8": pre_bytes.decode("utf-8", errors="surrogateescape") if pre_bytes is not None else None,
                "applied_at": int(time.time()),
                "rolled_back": False,
            }
            ledger_path = self.config.backup_dir / f"{op_id}.json"
            _atomic_write(ledger_path, json.dumps(ledger).encode("utf-8"))
            try:
                if new_bytes is None:
                    target.unlink()
                else:
                    _atomic_write(target, new_bytes)
            except OSError:
                # Neither unlink nor atomic replacement took effect. Do not leave a false rollback entry.
                ledger_path.unlink(missing_ok=True)
                raise

        return {
            "ok": True,
            "operation_id": op_id,
            "action": action,
            "normalized_path": norm,
            "pre_sha256": pre_sha,
            "post_sha256": post_sha,
        }

    def rollback_operation(self, *, parent_operation_id: str, actor: str) -> dict[str, Any]:
        safe_op = parent_operation_id.strip()
        if not safe_op.startswith("gwop_") or "/" in safe_op or ".." in safe_op:
            raise GatewaySecurityError("invalid_operation_id", "非法 operation_id", 422)
        ledger_path = self.config.backup_dir / f"{safe_op}.json"
        if not ledger_path.exists():
            raise GatewaySecurityError("backup_not_found", f"未找到操作 {safe_op} 的回滚备份记录", 404)

        with self._lock:
            ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
            if ledger.get("rolled_back"):
                raise GatewaySecurityError("already_rolled_back", "该操作已完成回滚，禁止重复回滚", 409)
            norm, target = resolve_safe_rule_path(self.config.rules_dir, ledger["normalized_path"])
            cur_sha = _sha256_bytes(target.read_bytes()) if target.exists() else None
            if ledger.get("post_sha256") != cur_sha:
                raise GatewaySecurityError("rollback_cas_conflict", "文件在发布后又被改动，无法安全自动回滚", 409)

            if ledger["pre_existed"]:
                # Older ledgers replaced invalid UTF-8 bytes when recording the backup.
                pre_text = ledger.get("pre_content_utf8")
                original = pre_text.encode("utf-8", errors="surrogateescape") if isinstance(pre_text, str) else None
                if original is None or _sha256_bytes(original) != ledger.get("pre_sha256"):
                    raise GatewaySecurityError("backup_hash_mismatch", "回滚备份与原文件哈希不符，已保留当前规则，请核对备份", 409)
                _atomic_write(target, original)
            elif target.exists():
                target.unlink()

            result: dict[str, Any] = {
                "ok": True,
                "rolled_back_operation_id": safe_op,
                "normalized_path": norm,
                "restored_sha256": ledger.get("pre_sha256"),
            }
            ledger["rolled_back"] = True
            ledger["rolled_back_by"] = actor
            ledger["rolled_back_at"] = int(time.time())
            try:
                _atomic_write(ledger_path, json.dumps(ledger).encode("utf-8"))
            except OSError:
                result["warnings"] = ["规则已回滚，网关备份的回滚标记写入失败，请核对备份记录，勿重复回滚。"]
            return result
