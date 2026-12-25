"""Sandboxed subprocess YAML & ElastAlert rule validator (single-process replacement for V1 dual-process)."""
from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

import yaml

ALLOWED_TYPES = {
    "any", "blacklist", "whitelist", "change", "frequency", "flatline",
    "spike", "cardinality", "metric_aggregation", "spike_aggregation",
    "percentage_match", "new_term",
}
_FORBIDDEN_KEYS = {"enhancements", "command", "pipe_match_json", "pipe_alert_text", "import"}
_SCRIPT_KEY_RE = re.compile(r"(?:^|_)scripts?(?:$|_)")


def _walk_forbidden(node: Any, path: str = "") -> list[str]:
    errors: list[str] = []
    if isinstance(node, dict):
        for k, v in node.items():
            kn = str(k).lower().replace("-", "_")
            if kn in _FORBIDDEN_KEYS or _SCRIPT_KEY_RE.search(kn):
                errors.append(f"禁止高危字段: {path}.{k}".lstrip("."))
            if not path and kn == "alert":
                alerts = v if isinstance(v, list) else [v]
                for item in alerts:
                    if isinstance(item, str) and (item.lower().strip() == "command" or "." in item):
                        errors.append(f"禁止危险告警插件: {item}")
            errors.extend(_walk_forbidden(v, f"{path}.{k}".lstrip(".")))
    elif isinstance(node, list):
        for i, item in enumerate(node):
            errors.extend(_walk_forbidden(item, f"{path}[{i}]"))
    return errors


def validate_yaml_rule_content(raw: str) -> dict[str, Any]:
    """Validate rule YAML syntax, required ElastAlert schema fields, and forbidden directives."""
    try:
        doc = yaml.safe_load(raw)
    except Exception as exc:  # noqa: BLE001
        return {"ok": False, "errors": [f"YAML 语法错误: {exc}"], "warnings": []}

    if not isinstance(doc, dict):
        return {"ok": False, "errors": ["规则根文档必须是 YAML 映射对象"], "warnings": []}

    errors: list[str] = []
    warnings: list[str] = []
    for req in ("name", "type", "index"):
        if not doc.get(req):
            errors.append(f"缺少必填字段: {req}")
    rtype = str(doc.get("type") or "").strip()
    if rtype and rtype not in ALLOWED_TYPES:
        errors.append(f"不支持的规则类型: {rtype}")
    if rtype == "frequency" and ("num_events" not in doc or "timeframe" not in doc):
        errors.append("frequency 类型规则必须包含 num_events 与 timeframe")
    if rtype == "flatline" and ("threshold" not in doc or "timeframe" not in doc):
        errors.append("flatline 类型规则必须包含 threshold 与 timeframe")
    if rtype == "spike" and ("spike_height" not in doc or "timeframe" not in doc):
        errors.append("spike 类型规则必须包含 spike_height 与 timeframe")
    if not doc.get("alert"):
        warnings.append("未配置 alert 告警渠道")
    errors.extend(_walk_forbidden(doc))
    return {"ok": len(errors) == 0, "errors": errors, "warnings": warnings}


def run_stdin_validator() -> int:
    """Entrypoint for isolated child-process validation (`--validate-stdin`)."""
    raw = sys.stdin.read()
    print(json.dumps(validate_yaml_rule_content(raw), ensure_ascii=False))
    return 0


def _validator_subprocess_cmd() -> list[str]:
    if getattr(sys, "frozen", False):
        return [sys.executable, "--validate-stdin"]
    return [sys.executable, str(Path(__file__).resolve()), "--validate-stdin"]


def validate_rule_in_subprocess(content: str, *, test_rule_bin: str = "", timeout_seconds: int = 10) -> dict[str, Any]:
    """Run rule schema & security checks inside an isolated child process with scrubbed env."""
    if len(content.encode("utf-8")) > 2_000_000:
        return {"ok": False, "errors": ["规则文件超过 2MB 上限"], "warnings": [], "engine": "size_guard"}

    try:
        proc = subprocess.run(
            _validator_subprocess_cmd(),
            input=content,
            text=True,
            encoding="utf-8",
            capture_output=True,
            timeout=timeout_seconds,
            env={"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"},
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "errors": [f"隔离校验子进程超时（>{timeout_seconds}s）"],
            "warnings": [],
            "engine": "subprocess_yaml",
        }
    except OSError as exc:
        return {
            "ok": False,
            "errors": [f"隔离校验子进程启动失败: {exc}"],
            "warnings": [],
            "engine": "subprocess_yaml",
        }

    if proc.returncode != 0 or not proc.stdout.strip():
        return {
            "ok": False,
            "errors": [f"隔离校验子进程异常退出: {(proc.stderr or '')[:240]}"],
            "warnings": [],
            "engine": "subprocess_yaml",
        }
    try:
        result = json.loads(proc.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError) as exc:
        return {
            "ok": False,
            "errors": [f"隔离校验子进程输出解析失败: {exc}"],
            "warnings": [],
            "engine": "subprocess_yaml",
        }
    result["engine"] = "subprocess_yaml"

    # Optional production elastalert-test-rule dry-run when binary is configured on target host
    if result["ok"] and test_rule_bin:
        with tempfile.NamedTemporaryFile("w", suffix=".yaml", delete=True, encoding="utf-8") as tmp:
            tmp.write(content)
            tmp.flush()
            try:
                dry = subprocess.run(
                    [test_rule_bin, "--schema-only", tmp.name],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    timeout=timeout_seconds,
                    env={"PATH": "/usr/local/bin:/usr/bin:/bin"},
                    check=False,
                )
            except subprocess.TimeoutExpired:
                result["ok"] = False
                result["errors"].append(f"elastalert-test-rule 校验超时（>{timeout_seconds}s）")
                return result
            except OSError as exc:
                result["ok"] = False
                result["errors"].append(f"elastalert-test-rule 执行失败: {exc}")
                return result
            if dry.returncode != 0:
                result["ok"] = False
                result["errors"].append(f"elastalert-test-rule 校验失败: {(dry.stderr or dry.stdout)[:300]}")
            else:
                result["engine"] = "subprocess_yaml+elastalert_test_rule"
    return result


if __name__ == "__main__":
    raise SystemExit(run_stdin_validator())
