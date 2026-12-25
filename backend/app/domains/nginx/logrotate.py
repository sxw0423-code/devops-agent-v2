"""Nginx logrotate path extraction and ownership-preserving config renderer."""
from __future__ import annotations

import posixpath
import re
from typing import Any

from app.domains.nginx.cst_engine import CstStmt, parse_nginx_cst

_SKIP_LOG_PREFIXES = ("syslog:", "stderr", "memory:", "/dev/")


def _infer_nginx_prefix(main_conf: str, prefix: str = "") -> str:
    if prefix.strip():
        return posixpath.normpath(prefix.strip())
    main_dir = posixpath.dirname(posixpath.normpath(main_conf or "/etc/nginx/nginx.conf"))
    if posixpath.basename(main_dir) in ("conf", "etc"):
        parent = posixpath.dirname(main_dir)
        if parent and parent != "/":
            return parent
    return main_dir or "/etc/nginx"


def _resolve_log_path(raw_path: str, base_prefix: str) -> str:
    p = raw_path.strip().strip("'\"")
    if p.startswith("/"):
        return posixpath.normpath(p)
    return posixpath.normpath(posixpath.join(base_prefix, p))


def extract_nginx_log_and_pid_paths(
    files: list[dict[str, Any]],
    main_conf: str,
    prefix: str = "",
) -> dict[str, Any]:
    base_prefix = _infer_nginx_prefix(main_conf, prefix)
    log_paths: list[str] = []
    seen_logs: set[str] = set()
    skipped_dynamic: list[str] = []
    pid_path = ""

    def _walk(stmts: list[CstStmt]) -> None:
        nonlocal pid_path
        for st in stmts:
            nm = st.name.lower()
            if nm == "pid" and st.args and not pid_path:
                pid_path = _resolve_log_path(st.args[0], base_prefix)
            elif nm in ("access_log", "error_log") and st.args:
                raw = st.args[0].strip().strip("'\"")
                low = raw.lower()
                if not raw or low == "off" or any(low.startswith(p) for p in _SKIP_LOG_PREFIXES):
                    continue
                if "$" in raw:
                    if raw not in skipped_dynamic:
                        skipped_dynamic.append(raw)
                    continue
                resolved = _resolve_log_path(raw, base_prefix)
                if resolved not in seen_logs:
                    seen_logs.add(resolved)
                    log_paths.append(resolved)
            if st.children:
                _walk(st.children)

    for f in files:
        _walk(parse_nginx_cst(str(f.get("content") or "")))

    return {
        "log_paths": log_paths,
        "skipped_dynamic": skipped_dynamic,
        "pid_path": pid_path,
        "base_prefix": base_prefix,
    }


def build_logrotate_path(instance_id: str, base_dir: str = "/etc/logrotate.d") -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", (instance_id or "").strip()).strip("-") or "instance"
    return posixpath.join(base_dir.rstrip("/") or "/etc/logrotate.d", f"devops-nginx-{slug[:48]}")


def render_logrotate_config(
    *,
    log_owners: list[dict[str, Any]],
    rotate_days: int = 14,
    compress: bool = True,
    dateext: bool = True,
    pid_path: str = "",
    nginx_bin: str = "",
    conf_path: str = "",
    nginx_prefix: str = "",
    exec_user: str = "root",
    exec_group: str = "root",
    instance_name: str = "",
) -> str:
    if not log_owners:
        raise ValueError("未从 nginx.conf 及 include 配置中解析到任何可切割的日志路径")
    days = max(1, min(365, int(rotate_days)))
    groups: dict[tuple[str, str, str], list[str]] = {}
    for item in log_owners:
        lp = str(item.get("path") or "").strip()
        if not lp:
            continue
        owner = str(item.get("owner") or exec_user or "root").strip()
        group = str(item.get("group") or exec_group or owner).strip()
        mode = str(item.get("mode") or "0640").strip()
        if not re.fullmatch(r"0[0-7]{3}", mode):
            mode = "0640"
        groups.setdefault((owner, group, mode), []).append(lp)

    if not groups:
        raise ValueError("未找到有效的日志路径与属主信息")

    if pid_path:
        reopen_line = f'if [ -f "{pid_path}" ]; then kill -USR1 "$(cat "{pid_path}")"; fi'
    elif nginx_bin and conf_path:
        clean_prefix = posixpath.normpath(nginx_prefix.strip()) if nginx_prefix.strip() else ""
        prefix_opt = f"-p {clean_prefix if clean_prefix == '/' else clean_prefix + '/'} " if clean_prefix else ""
        if exec_user and exec_user != "root":
            reopen_line = f"su - -s /bin/sh {exec_user} -c '{nginx_bin} {prefix_opt}-s reopen -c {conf_path}' >/dev/null 2>&1 || true"
        else:
            reopen_line = f"{nginx_bin} {prefix_opt}-s reopen -c {conf_path} >/dev/null 2>&1 || true"
    else:
        reopen_line = "true"

    header = [
        f"# Managed by DevOps Agent V2 ({instance_name or 'nginx'})",
        f"# Daily log rotation (keep {days} days), preserving original log file ownership & permissions",
        "",
    ]
    blocks: list[str] = []
    for (owner, group, mode), paths in groups.items():
        lines = list(paths)
        lines[-1] = lines[-1] + " {"
        lines.extend([
            "    daily",
            f"    rotate {days}",
            "    missingok",
            "    notifempty",
        ])
        if compress:
            lines.extend(["    compress", "    delaycompress"])
        if dateext:
            lines.extend(["    dateext", "    dateformat -%Y%m%d"])
        lines.extend([
            "    sharedscripts",
            f"    su {owner} {group}",
            f"    create {mode} {owner} {group}",
            "    postrotate",
            f"        {reopen_line}",
            "    endscript",
            "}",
        ])
        blocks.append("\n".join(lines))
    return "\n".join(header) + "\n\n".join(blocks) + "\n"
