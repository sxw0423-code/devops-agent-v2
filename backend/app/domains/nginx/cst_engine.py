"""Lossless Nginx Concrete Syntax Tree (CST) parser, traffic topology builder, policy auditor, and span patcher."""
from __future__ import annotations

import difflib
import fnmatch
import hashlib
import posixpath
import re
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

FORBIDDEN_DIRECTIVES = frozenset({
    "user", "worker_processes", "worker_rlimit_nofile", "load_module", "pid",
    "perl_modules", "perl_require", "perl_set", "perl",
    "init_by_lua", "init_by_lua_block", "init_by_lua_file",
    "init_worker_by_lua", "init_worker_by_lua_block", "init_worker_by_lua_file",
    "content_by_lua", "content_by_lua_block", "content_by_lua_file",
    "access_by_lua", "access_by_lua_block", "access_by_lua_file",
    "rewrite_by_lua", "rewrite_by_lua_block", "rewrite_by_lua_file",
    "header_filter_by_lua", "body_filter_by_lua", "log_by_lua",
})

SENSITIVE_PATH_PARTS = (
    "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/passwd", "/proc/",
    "/root/.ssh", "/.ssh/", "id_rsa", "id_ed25519", "id_ecdsa", "runner.env",
)

PATH_DIRECTIVES = frozenset({
    "root", "alias", "include", "ssl_certificate", "ssl_certificate_key", "auth_basic_user_file",
    "access_log", "error_log", "client_body_temp_path", "proxy_temp_path",
    "fastcgi_temp_path", "uwsgi_temp_path", "scgi_temp_path",
})
_SAFE_TARGET_PATH_RE = re.compile(r"^/[A-Za-z0-9._/@+-]{1,511}$")
_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
_SAFE_ADDR_RE = re.compile(r"^[A-Za-z0-9._:-]{3,255}$")


@dataclass
class Token:
    kind: Literal["word", "lbrace", "rbrace", "semi"]
    value: str
    start: int
    end: int


@dataclass
class CstStmt:
    name: str
    args: list[str]
    start: int
    end: int
    body_start: int | None = None
    body_end: int | None = None
    children: list[CstStmt] = field(default_factory=list)


def tokenize_nginx(text: str) -> list[Token]:
    tokens: list[Token] = []
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]
        if ch.isspace():
            i += 1
            continue
        if ch == "#":
            while i < n and text[i] != "\n":
                i += 1
            continue
        if ch == "{":
            tokens.append(Token("lbrace", "{", i, i + 1))
            i += 1
            continue
        if ch == "}":
            tokens.append(Token("rbrace", "}", i, i + 1))
            i += 1
            continue
        if ch == ";":
            tokens.append(Token("semi", ";", i, i + 1))
            i += 1
            continue
        start = i
        if ch in ('"', "'"):
            q = ch
            i += 1
            buf: list[str] = []
            while i < n and text[i] != q:
                if text[i] == "\\" and i + 1 < n:
                    buf.append(text[i + 1])
                    i += 2
                else:
                    buf.append(text[i])
                    i += 1
            if i < n:
                i += 1
            tokens.append(Token("word", "".join(buf), start, i))
            continue
        while i < n and not text[i].isspace() and text[i] not in "{};#":
            if text[i] == "\\" and i + 1 < n:
                i += 2
            else:
                i += 1
        tokens.append(Token("word", text[start:i], start, i))
    return tokens
def parse_nginx_cst(text: str) -> list[CstStmt]:
    tokens = tokenize_nginx(text)
    pos = 0
    total = len(tokens)

    def _parse_block(stop_rbrace: bool) -> list[CstStmt]:
        nonlocal pos
        stmts: list[CstStmt] = []
        while pos < total:
            tk = tokens[pos]
            if tk.kind == "rbrace":
                if stop_rbrace:
                    pos += 1
                    return stmts
                pos += 1
                continue
            if tk.kind != "word":
                pos += 1
                continue
            start = tk.start
            words: list[Token] = []
            while pos < total and tokens[pos].kind == "word":
                words.append(tokens[pos])
                pos += 1
            if not words:
                continue
            name = words[0].value
            args = [w.value for w in words[1:]]
            if pos < total and tokens[pos].kind == "semi":
                end = tokens[pos].end
                pos += 1
                stmts.append(CstStmt(name=name, args=args, start=start, end=end))
            elif pos < total and tokens[pos].kind == "lbrace":
                b_start = tokens[pos].end
                pos += 1
                children = _parse_block(stop_rbrace=True)
                b_end = tokens[pos - 1].start if pos > 0 else len(text)
                end = tokens[pos - 1].end if pos > 0 else len(text)
                stmts.append(CstStmt(name=name, args=args, start=start, end=end, body_start=b_start, body_end=b_end, children=children))
            else:
                stmts.append(CstStmt(name=name, args=args, start=start, end=words[-1].end))
        return stmts

    return _parse_block(stop_rbrace=False)


def _walk_stmts(stmts: list[CstStmt]) -> list[CstStmt]:
    out: list[CstStmt] = []
    for s in stmts:
        out.append(s)
        if s.children:
            out.extend(_walk_stmts(s.children))
    return out


def validate_nginx_target_path(path: str, main_conf: str, include_patterns: list[str] | None = None) -> str:
    p = posixpath.normpath((path or "").strip())
    if not p or not _SAFE_TARGET_PATH_RE.fullmatch(p) or ".." in PurePosixPath(p).parts:
        raise ValueError(f"非法 Nginx 目标配置文件路径: {path!r}")
    if any(bad in p.lower() for bad in SENSITIVE_PATH_PARTS):
        raise PermissionError(f"安全红线：禁止写入敏感路径 `{p}`")
    norm_main = posixpath.normpath((main_conf or "").strip())
    if p == norm_main:
        return p
    if not p.endswith(".conf"):
        raise PermissionError(f"安全红线：Nginx 配置文件必须为 .conf 后缀: `{p}`")
    main_dir = posixpath.dirname(norm_main)
    allowed_dirs = [main_dir]
    for pat in include_patterns or []:
        raw_pat = str(pat or "").strip()
        if not raw_pat:
            continue
        base_pat = re.split(r"[*?[]", raw_pat, 1)[0].rstrip("/")
        if not base_pat:
            continue
        resolved = posixpath.normpath(base_pat if base_pat.startswith("/") else posixpath.join(main_dir, base_pat))
        if resolved.endswith(".conf"):
            resolved = posixpath.dirname(resolved)
        if resolved and resolved != "/" and ".." not in PurePosixPath(resolved).parts:
            allowed_dirs.append(resolved)
    for d in allowed_dirs:
        if p == d or p.startswith(d.rstrip("/") + "/"):
            return p
    raise PermissionError(f"安全红线：目标文件 `{p}` 超出 Nginx 配置目录边界")


def audit_nginx_snippet(snippet: str) -> None:
    """Static Policy-as-Code audit on any newly introduced or modified Nginx config snippet."""
    stmts = _walk_stmts(parse_nginx_cst(snippet))
    for st in stmts:
        low = st.name.lower()
        if low in FORBIDDEN_DIRECTIVES or "_by_lua" in low:
            raise PermissionError(f"安全红线：禁止修改或注入高危指令 `{st.name}`")
        if low in PATH_DIRECTIVES and st.args:
            val = st.args[0]
            val_low = val.lower()
            if ".." in PurePosixPath(val).parts or any(bad in val_low for bad in SENSITIVE_PATH_PARTS):
                raise PermissionError(f"安全红线：指令 `{st.name}` 包含非法或敏感路径 `{val}`")
            if low in {"include", "access_log", "error_log"} and any(val_low.endswith(ext) for ext in (".key", ".pem", ".p12", ".pfx", ".jks")):
                raise PermissionError(f"安全红线：指令 `{st.name}` 禁止引用密钥或证书文件 `{val}`")


def _parse_upstream_server(stmt: CstStmt, raw_text: str, fp: str = "") -> dict[str, Any]:
    addr = stmt.args[0] if stmt.args else ""
    weight = 1
    max_fails = 1
    fail_timeout = "10s"
    state = "active"
    for arg in stmt.args[1:]:
        if arg == "down":
            state = "down"
        elif arg == "backup" and state != "down":
            state = "backup"
        elif arg.startswith("weight="):
            try:
                weight = max(1, int(arg.split("=", 1)[1]))
            except ValueError:
                pass
        elif arg.startswith("max_fails="):
            try:
                max_fails = max(0, int(arg.split("=", 1)[1]))
            except ValueError:
                pass
        elif arg.startswith("fail_timeout="):
            fail_timeout = arg.split("=", 1)[1]
    return {
        "addr": addr, "weight": weight, "max_fails": max_fails, "fail_timeout": fail_timeout,
        "state": state, "start": stmt.start, "end": stmt.end, "raw": raw_text[stmt.start:stmt.end],
        "file_path": fp,
    }


def _match_include_paths(
    pattern: str, base_dir: str, cur_dir: str, all_paths: list[str], prefix: str = ""
) -> list[str]:
    pat = pattern.strip().strip("'\"")
    if not pat:
        return []
    if pat.startswith("/"):
        full_pat = posixpath.normpath(pat)
        return sorted(p for p in all_paths if fnmatch.fnmatchcase(p, full_pat))
    for root in (base_dir, cur_dir, prefix):
        if not root:
            continue
        cand = posixpath.normpath(posixpath.join(root, pat))
        hits = sorted(p for p in all_paths if fnmatch.fnmatchcase(p, cand))
        if hits:
            return hits
    return []


_PASS_DIRECTIVES = frozenset({"proxy_pass", "grpc_pass", "fastcgi_pass", "uwsgi_pass", "scgi_pass", "memcached_pass"})


def _extract_directives_target(stmts: list[CstStmt]) -> tuple[str, str, list[str]]:
    target_type, target = "custom", "自定义指令"
    policies: list[str] = []
    has_proxy_connect = False
    connect_allow: list[str] = []
    connect_addr = ""
    fallback_target: tuple[str, str] | None = None

    for ch in stmts:
        cn = ch.name.lower()
        if cn in _PASS_DIRECTIVES and ch.args:
            val = ch.args[0]
            m = re.match(r"^(?:https?|grpcs?|fastcgi|uwsgi|scgi)://([A-Za-z0-9._-]+)(?:[:/].*)?$", val)
            if m:
                target_type, target = "upstream", m.group(1)
            elif re.fullmatch(r"[A-Za-z0-9._-]+", val):
                target_type, target = "upstream", val
            else:
                target_type, target = cn, val
        elif cn == "proxy_connect" and (not ch.args or ch.args[0].lower() != "off"):
            has_proxy_connect = True
        elif cn == "proxy_connect_allow" and ch.args:
            connect_allow.extend(ch.args)
        elif cn == "proxy_connect_address" and ch.args:
            connect_addr = ch.args[0]
        elif cn == "proxy_connect_connect_timeout" and ch.args:
            policies.append(f"隧道连超时 {ch.args[0]}")
        elif cn == "proxy_connect_read_timeout" and ch.args:
            policies.append(f"隧道读超时 {ch.args[0]}")
        elif cn == "proxy_connect_send_timeout" and ch.args:
            policies.append(f"隧道写超时 {ch.args[0]}")
        elif cn == "resolver" and ch.args:
            dns_list = [a for a in ch.args if not a.startswith("valid=") and not a.startswith("ipv6=") and a != "status_zone"]
            if dns_list:
                policies.append(f"DNS {', '.join(dns_list[:3])}")
        elif cn == "return" and ch.args:
            target_type, target = "return", " ".join(ch.args)
        elif cn in ("root", "alias") and ch.args:
            target_type, target = cn, ch.args[0]
        elif cn == "rewrite" and len(ch.args) >= 2 and fallback_target is None:
            fallback_target = ("rewrite", " ".join(ch.args[:3]))
        elif cn == "try_files" and ch.args and fallback_target is None:
            fallback_target = ("try_files", " ".join(ch.args[:3]))
        elif cn == "proxy_read_timeout" and ch.args:
            policies.append(f"读超时 {ch.args[0]}")
        elif cn == "proxy_connect_timeout" and ch.args:
            policies.append(f"连超时 {ch.args[0]}")
        elif cn == "limit_req" and ch.args:
            policies.append("限流 " + " ".join(ch.args[:2]))
        elif cn == "expires" and ch.args:
            policies.append(f"缓存 {ch.args[0]}")
        elif cn == "access_log" and ch.args and ch.args[0] == "off":
            policies.append("不记日志")

    if connect_allow:
        policies.insert(0, "允许端口 " + " ".join(connect_allow[:4]))
    if has_proxy_connect and target_type == "custom":
        target_type = "forward_proxy"
        if connect_addr:
            target = f"CONNECT → {connect_addr}"
        elif connect_allow:
            target = f"CONNECT 隧道 ({' '.join(connect_allow[:4])})"
        else:
            target = "CONNECT 正向代理"
    elif target_type == "custom" and fallback_target is not None:
        target_type, target = fallback_target
    return target_type, target, policies[:5]
def _extract_route_info(
    loc: CstStmt, raw: str, domain_name: str, listen: str, srv_idx: int, order: int, fp: str,
    expanded_children: list[CstStmt] | None = None,
) -> dict[str, Any]:
    if len(loc.args) >= 2 and loc.args[0] in ("=", "^~", "~", "~*"):
        mod, path = loc.args[0], loc.args[1]
    elif loc.args:
        mod, path = "prefix", loc.args[0]
    else:
        mod, path = "prefix", "/"
    target_type, target, policies = _extract_directives_target(expanded_children if expanded_children is not None else loc.children)
    block_id = f"location:{domain_name}:{listen}#{srv_idx}:{mod}:{path}"
    return {
        "id": hashlib.sha1(f"{fp}:{block_id}:{loc.start}".encode()).hexdigest()[:12],
        "block_id": block_id,
        "order": f"{order:02d}",
        "mod": mod,
        "path": path,
        "target_type": target_type,
        "target": target,
        "policies": policies,
        "snippet": raw[loc.start:loc.end].splitlines(),
        "file_path": fp,
        "span": [loc.start, loc.end],
    }


def build_nginx_topology(files: list[dict[str, Any]], main_conf: str | None = None, prefix: str = "") -> dict[str, Any]:
    upstreams: dict[str, dict[str, Any]] = {}
    domains: list[dict[str, Any]] = []
    blocks: dict[str, dict[str, Any]] = {}
    references: dict[str, list[str]] = {}

    file_texts: dict[str, str] = {}
    parsed_files: dict[str, list[CstStmt]] = {}
    inferred_main = posixpath.normpath(main_conf) if main_conf else None
    for f in files:
        fp = posixpath.normpath(str(f["path"]))
        raw = str(f.get("content") or "")
        file_texts[fp] = raw
        parsed_files[fp] = parse_nginx_cst(raw)
        if inferred_main is None and f.get("is_main"):
            inferred_main = fp
    all_paths = list(file_texts.keys())
    if inferred_main is None and all_paths:
        inferred_main = all_paths[0]
    base_dir = posixpath.dirname(inferred_main) if inferred_main else "/"
    touched_files: set[str] = set()

    def _expand(stmts: list[CstStmt], fp: str, stack: set[str]) -> list[tuple[CstStmt, str]]:
        out: list[tuple[CstStmt, str]] = []
        cur_dir = posixpath.dirname(fp)
        for st in stmts:
            if st.name.lower() == "include" and st.args:
                for sub_fp in _match_include_paths(st.args[0], base_dir, cur_dir, all_paths, prefix):
                    if sub_fp not in stack:
                        touched_files.add(sub_fp)
                        out.extend(_expand(parsed_files[sub_fp], sub_fp, stack | {sub_fp}))
            else:
                out.append((st, fp))
        return out

    def _collect_locations(nodes: list[tuple[CstStmt, str]], stack: set[str]) -> list[tuple[CstStmt, str, list[CstStmt]]]:
        found: list[tuple[CstStmt, str, list[CstStmt]]] = []
        for ch, ch_fp in nodes:
            if ch.name.lower() == "location":
                loc_exp = _expand(ch.children, ch_fp, stack | {ch_fp})
                found.append((ch, ch_fp, [c for c, _ in loc_exp]))
                found.extend(_collect_locations(loc_exp, stack | {ch_fp}))
        return found

    def _resolver_label(stmts: list[CstStmt]) -> str:
        for ch in stmts:
            if ch.name.lower() == "resolver" and ch.args:
                dns_list = [a for a in ch.args if not a.startswith("valid=") and not a.startswith("ipv6=") and a != "status_zone"]
                if dns_list:
                    return f"DNS {', '.join(dns_list[:3])}"
        return ""

    def _scan(node_list: list[CstStmt], fp: str, protocol: str, stack: set[str], inherited_resolver: str = "") -> None:
        expanded = _expand(node_list, fp, stack)
        scope_resolver = _resolver_label([c for c, _ in expanded]) or inherited_resolver
        for st, st_fp in expanded:
            raw = file_texts[st_fp]
            nm = st.name.lower()
            if nm == "http":
                _scan(st.children, st_fp, "http", stack | {st_fp}, scope_resolver)
            elif nm == "stream":
                _scan(st.children, st_fp, "stream", stack | {st_fp}, scope_resolver)
            elif nm == "upstream" and st.args:
                uname = st.args[0]
                strategy = "Round-Robin"
                servers: list[dict[str, Any]] = []
                for ch, ch_fp in _expand(st.children, st_fp, stack | {st_fp}):
                    cn = ch.name.lower()
                    if cn in ("least_conn", "ip_hash", "hash", "random"):
                        strategy = cn
                    elif cn == "server" and ch.args:
                        servers.append(_parse_upstream_server(ch, file_texts[ch_fp], ch_fp))
                if strategy == "Round-Robin" and any(s["weight"] > 1 for s in servers):
                    strategy = "Weighted Round-Robin"
                bid = f"upstream:{uname}"
                upstreams[uname] = {
                    "name": uname, "block_id": bid, "strategy": strategy,
                    "servers": servers, "snippet": raw[st.start:st.end].splitlines(),
                    "file_path": st_fp, "span": [st.start, st.end],
                }
                blocks[bid] = {"kind": "upstream", "file_path": st_fp, "start": st.start, "end": st.end, "body_start": st.body_start, "body_end": st.body_end, "name": uname}
            elif nm == "server":
                exp = _expand(st.children, st_fp, stack | {st_fp})
                exp_stmts = [c for c, _ in exp]
                listens = [" ".join(ch.args) for ch in exp_stmts if ch.name.lower() == "listen" and ch.args]
                listen_str = listens[0] if listens else "80"
                port_m = re.search(r"(\d+)", listen_str)
                port_str = port_m.group(1) if port_m else listen_str
                is_ssl = any("ssl" in ln.lower() or "443" in ln for ln in listens)
                has_proxy_connect = any(
                    ch.name.lower() == "proxy_connect" and (not ch.args or ch.args[0].lower() != "off")
                    for ch in exp_stmts
                )
                snames = [a for ch in exp_stmts if ch.name.lower() == "server_name" for a in ch.args]
                if snames:
                    dname = snames[0]
                elif protocol == "stream":
                    dname = f"stream:{port_str}"
                elif has_proxy_connect:
                    dname = f"forward-proxy:{port_str}"
                else:
                    dname = "_"
                srv_idx = len(domains)
                s_bid = f"server:{dname}:{port_str}#{srv_idx}"
                server_resolver = _resolver_label(exp_stmts) or scope_resolver
                routes: list[dict[str, Any]] = []
                if has_proxy_connect:
                    pc_type, pc_target, pc_pol = _extract_directives_target(
                        [c for c in exp_stmts if c.name.lower() not in _PASS_DIRECTIVES and c.name.lower() != "return"]
                    )
                    if server_resolver and not any(p.startswith("DNS ") for p in pc_pol):
                        pc_pol = (pc_pol + [server_resolver])[:5]
                    pc_bid = f"location:{dname}:{port_str}#{srv_idx}:CONNECT:tunnel"
                    routes.append({
                        "id": hashlib.sha1(f"{st_fp}:{pc_bid}:{st.start}".encode()).hexdigest()[:12],
                        "block_id": pc_bid, "order": f"{len(routes) + 1:02d}", "mod": "CONNECT",
                        "path": "HTTPS 隧道", "target_type": pc_type, "target": pc_target,
                        "policies": pc_pol, "snippet": raw[st.start:st.end].splitlines(),
                        "file_path": st_fp, "span": [st.start, st.end],
                    })
                for loc, loc_fp, loc_children in _collect_locations(exp, stack | {st_fp}):
                    rinfo = _extract_route_info(loc, file_texts[loc_fp], dname, port_str, srv_idx, len(routes) + 1, loc_fp, loc_children)
                    if server_resolver and (has_proxy_connect or "$" in rinfo["target"]) and not any(p.startswith("DNS ") for p in rinfo["policies"]):
                        rinfo["policies"] = (rinfo["policies"] + [server_resolver])[:5]
                    routes.append(rinfo)
                    blocks[rinfo["block_id"]] = {"kind": "location", "file_path": loc_fp, "start": loc.start, "end": loc.end, "body_start": loc.body_start, "body_end": loc.body_end}
                if not routes:
                    t_type, t_val, t_pol = _extract_directives_target(exp_stmts)
                    if server_resolver and not any(p.startswith("DNS ") for p in t_pol):
                        t_pol = (t_pol + [server_resolver])[:5]
                    mod = "stream" if protocol == "stream" else "server"
                    rpath = f"TCP/UDP :{port_str}" if protocol == "stream" else "(server)"
                    r_bid = f"location:{dname}:{port_str}#{srv_idx}:{mod}:{rpath}"
                    routes.append({
                        "id": hashlib.sha1(f"{st_fp}:{r_bid}:{st.start}".encode()).hexdigest()[:12],
                        "block_id": r_bid, "order": "01", "mod": mod, "path": rpath,
                        "target_type": t_type, "target": t_val, "policies": t_pol,
                        "snippet": raw[st.start:st.end].splitlines(),
                        "file_path": st_fp, "span": [st.start, st.end],
                    })
                domains.append({
                    "id": f"dom_{srv_idx}", "block_id": s_bid, "name": dname,
                    "all_names": snames or [dname], "listen": port_str, "ssl": is_ssl,
                    "routes": routes, "file_path": st_fp, "span": [st.start, st.end],
                })
                blocks[s_bid] = {"kind": "server", "file_path": st_fp, "start": st.start, "end": st.end, "body_start": st.body_start, "body_end": st.body_end}

    if inferred_main and inferred_main in parsed_files:
        touched_files.add(inferred_main)
        _scan(parsed_files[inferred_main], inferred_main, "http", {inferred_main})
    for fp in all_paths:
        if fp not in touched_files:
            touched_files.add(fp)
            _scan(parsed_files[fp], fp, "http", {fp})

    for d in domains:
        for r in d["routes"]:
            if r["target_type"] == "upstream" and r["target"] in upstreams:
                references.setdefault(r["target"], []).append(f"{d['name']} {r['path']}")
            elif r["target_type"] == "upstream" and r["target"] not in upstreams:
                r["target_type"] = "proxy_pass"

    all_be = [s for u in upstreams.values() for s in u["servers"]]
    return {
        "domains": domains,
        "upstreams": upstreams,
        "references": references,
        "blocks": blocks,
        "summary": {
            "domain_count": len(domains),
            "route_count": sum(len(d["routes"]) for d in domains),
            "upstream_count": len(upstreams),
            "backend_total": len(all_be),
            "backend_active": sum(1 for s in all_be if s["state"] == "active"),
            "backend_down": sum(1 for s in all_be if s["state"] == "down"),
        },
    }
class NginxChangeOp(BaseModel):
    model_config = ConfigDict(extra="forbid")

    op: Literal[
        "upstream_add_server",
        "upstream_update_server",
        "upstream_remove_server",
        "create_upstream",
        "delete_upstream",
        "create_site",
        "upsert_location",
        "delete_location",
        "patch_block",
    ]
    upstream_name: str = ""
    addr: str = ""
    weight: int | None = Field(default=None, ge=1, le=1000)
    max_fails: int | None = Field(default=None, ge=0, le=100)
    fail_timeout: str | None = None
    backup: bool | None = None
    down: bool | None = None
    strategy: str = ""
    servers: list[dict[str, Any]] = Field(default_factory=list)
    server_name: str = ""
    listen: str = "80"
    ssl: bool = False
    modifier: str = "^~"
    path: str = ""
    directives_block: str = ""
    locations: list[dict[str, Any]] = Field(default_factory=list)
    block_id: str = ""
    new_block_text: str = ""
    target_file: str = ""


def _fmt_server_line(addr: str, *, weight: int | None = None, max_fails: int | None = None, fail_timeout: str | None = None, backup: bool = False, down: bool = False) -> str:
    if not _SAFE_ADDR_RE.fullmatch(addr.strip()):
        raise ValueError(f"非法后端地址: {addr}")
    parts = ["server", addr.strip()]
    if weight is not None and weight != 1:
        parts.append(f"weight={weight}")
    if max_fails is not None and max_fails != 1:
        parts.append(f"max_fails={max_fails}")
    if fail_timeout:
        if not re.fullmatch(r"^\d+[smhd]?$", fail_timeout.strip()):
            raise ValueError(f"非法 fail_timeout: {fail_timeout}")
        parts.append(f"fail_timeout={fail_timeout.strip()}")
    if backup:
        parts.append("backup")
    if down:
        parts.append("down")
    return " ".join(parts) + ";"


def _pick_target_file(main_conf: str, include_patterns: list[str], slug: str, explicit: str = "") -> str:
    if explicit.strip():
        return validate_nginx_target_path(explicit.strip(), main_conf, include_patterns)
    main_dir = PurePosixPath(main_conf).parent
    for pat in include_patterns or []:
        if "*.conf" in pat:
            p_dir = pat.split("*.conf", 1)[0].rstrip("/")
            base = PurePosixPath(p_dir) if p_dir.startswith("/") else (main_dir / p_dir)
            safe_slug = re.sub(r"[^A-Za-z0-9._-]+", "-", slug).strip("-") or "site"
            return str(base / f"{safe_slug}.conf")
    return main_conf


def _insert_into_http_or_eof(raw: str, block_text: str) -> str:
    stmts = parse_nginx_cst(raw)
    http_blk = next((s for s in stmts if s.name.lower() == "http" and s.body_end is not None), None)
    if http_blk is not None and http_blk.body_end is not None:
        indented = "\n".join("    " + ln if ln.strip() else "" for ln in block_text.strip().splitlines())
        return raw[:http_blk.body_end].rstrip() + "\n\n" + indented + "\n" + raw[http_blk.body_end:]
    return raw.rstrip() + "\n\n" + block_text.strip() + "\n"


def _compute_preview_digest(file_writes: list[dict[str, str]], file_deletes: list[str], expected_hashes: dict[str, str | None]) -> str:
    import json

    blob = json.dumps({"writes": file_writes, "deletes": sorted(file_deletes), "expected": expected_hashes}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:32]
def _apply_one_op(
    contents: dict[str, str],
    main_conf: str,
    include_patterns: list[str],
    op: NginxChangeOp,
) -> dict[str, Any]:
    files_list = [{"path": k, "content": v} for k, v in contents.items()]
    topo = build_nginx_topology(files_list, main_conf=main_conf)

    if op.op in ("upstream_add_server", "upstream_update_server", "upstream_remove_server", "delete_upstream"):
        up = topo["upstreams"].get(op.upstream_name.strip())
        if up is None:
            raise ValueError(f"未找到 upstream `{op.upstream_name}`")
        fp = up["file_path"]
        raw = contents[fp]
        blk = topo["blocks"][up["block_id"]]
        refs = topo["references"].get(up["name"], [])
        if op.op == "delete_upstream":
            if refs:
                raise ValueError(f"安全拦截：upstream `{up['name']}` 仍被路由引用（{', '.join(refs[:3])}），不可删除")
            contents[fp] = (raw[:blk["start"]].rstrip() + "\n\n" + raw[blk["end"]:].lstrip()).strip() + "\n"
            return {"op": op.op, "target": up["name"], "file": fp, "summary": f"删除 upstream {up['name']}", "affected_routes": refs, "risk": "L3"}
        if op.op == "upstream_add_server":
            if any(s["addr"] == op.addr.strip() for s in up["servers"]):
                raise ValueError(f"upstream `{up['name']}` 已存在节点 `{op.addr}`")
            line = "    " + _fmt_server_line(op.addr, weight=op.weight, max_fails=op.max_fails, fail_timeout=op.fail_timeout, backup=bool(op.backup), down=bool(op.down))
            ins_at = blk["body_end"]
            contents[fp] = raw[:ins_at].rstrip() + "\n" + line + "\n" + raw[ins_at:]
            return {"op": op.op, "target": up["name"], "file": fp, "summary": f"upstream {up['name']} 新增节点 {op.addr.strip()}", "affected_routes": refs, "risk": "L1"}
        srv = next((s for s in up["servers"] if s["addr"] == op.addr.strip()), None)
        if srv is None:
            raise ValueError(f"upstream `{up['name']}` 中未找到节点 `{op.addr}`")
        srv_fp = srv.get("file_path") or fp
        srv_raw = contents[srv_fp]
        if op.op == "upstream_remove_server":
            line_s = srv_raw.rfind("\n", 0, srv["start"]) + 1
            line_e = srv_raw.find("\n", srv["end"])
            line_e = len(srv_raw) if line_e == -1 else line_e + 1
            contents[srv_fp] = srv_raw[:line_s] + srv_raw[line_e:]
            active_left = sum(1 for s in up["servers"] if s["addr"] != srv["addr"] and s["state"] == "active")
            return {"op": op.op, "target": up["name"], "file": srv_fp, "summary": f"upstream {up['name']} 移除节点 {srv['addr']}", "affected_routes": refs, "risk": "L3" if active_left == 0 else "L2", "zero_active": active_left == 0}
        new_w = op.weight if op.weight is not None else srv["weight"]
        new_mf = op.max_fails if op.max_fails is not None else srv["max_fails"]
        new_ft = op.fail_timeout if op.fail_timeout is not None else (srv["fail_timeout"] if "fail_timeout=" in srv["raw"] else None)
        new_bk = op.backup if op.backup is not None else (srv["state"] == "backup")
        new_dn = op.down if op.down is not None else (srv["state"] == "down")
        repl = _fmt_server_line(srv["addr"], weight=new_w, max_fails=new_mf, fail_timeout=new_ft, backup=new_bk, down=new_dn)
        contents[srv_fp] = srv_raw[:srv["start"]] + repl + srv_raw[srv["end"]:]
        active_left = sum(1 for s in up["servers"] if ((not new_dn and not new_bk) if s["addr"] == srv["addr"] else s["state"] == "active"))
        return {"op": op.op, "target": up["name"], "file": srv_fp, "summary": f"upstream {up['name']} 调整节点 {srv['addr']} ({'down' if new_dn else ('backup' if new_bk else f'w={new_w}')})", "affected_routes": refs, "risk": "L3" if active_left == 0 else "L2", "zero_active": active_left == 0}

    if op.op == "create_upstream":
        if not _SAFE_NAME_RE.fullmatch(op.upstream_name.strip()):
            raise ValueError(f"非法 upstream 名称: {op.upstream_name}")
        if op.upstream_name.strip() in topo["upstreams"]:
            raise ValueError(f"upstream `{op.upstream_name}` 已存在")
        if not op.servers:
            raise ValueError("create_upstream 至少需要 1 个后端 server")
        lines = [f"upstream {op.upstream_name.strip()} {{"]
        if op.strategy.strip() in ("least_conn", "ip_hash"):
            lines.append(f"    {op.strategy.strip()};")
        for s in op.servers:
            lines.append("    " + _fmt_server_line(str(s.get("addr") or ""), weight=s.get("weight"), max_fails=s.get("max_fails"), fail_timeout=s.get("fail_timeout"), backup=bool(s.get("backup")), down=bool(s.get("down"))))
        lines.append("}")
        blk_txt = "\n".join(lines)
        audit_nginx_snippet(blk_txt)
        fp = _pick_target_file(main_conf, include_patterns, f"upstream-{op.upstream_name}", op.target_file)
        contents[fp] = _insert_into_http_or_eof(contents[fp], blk_txt) if fp in contents else (blk_txt + "\n")
        return {"op": op.op, "target": op.upstream_name, "file": fp, "summary": f"新建 upstream {op.upstream_name}（{len(op.servers)} 节点）", "affected_routes": [], "risk": "L1"}
    if op.op == "create_site":
        if not op.server_name.strip():
            raise ValueError("create_site 必须提供 server_name")
        listen_dir = f"listen {op.listen.strip()}{' ssl' if op.ssl and 'ssl' not in op.listen else ''};"
        loc_blocks: list[str] = []
        for lc in (op.locations or [{"modifier": "^~", "path": "/", "directives_block": "return 200 \"ok\\n\";"}]):
            mod = str(lc.get("modifier") or "").strip()
            p = str(lc.get("path") or "/").strip()
            body = str(lc.get("directives_block") or "").strip()
            hdr = f"location {mod} {p} {{" if mod and mod != "prefix" else f"location {p} {{"
            ind_body = "\n".join("        " + ln for ln in body.splitlines() if ln.strip())
            loc_blocks.append(f"    {hdr}\n{ind_body}\n    }}")
        srv_txt = f"server {{\n    {listen_dir}\n    server_name {op.server_name.strip()};\n\n" + "\n\n".join(loc_blocks) + "\n}"
        audit_nginx_snippet(srv_txt)
        fp = _pick_target_file(main_conf, include_patterns, op.server_name.strip().split()[0], op.target_file)
        contents[fp] = _insert_into_http_or_eof(contents[fp], srv_txt) if fp in contents else (srv_txt + "\n")
        return {"op": op.op, "target": op.server_name.strip(), "file": fp, "summary": f"新增站点 {op.server_name.strip()} (:{op.listen})", "affected_routes": [op.server_name.strip()], "risk": "L1"}

    if op.op in ("upsert_location", "delete_location"):
        dom = next((d for d in topo["domains"] if op.server_name.strip() in d["all_names"] and (not op.listen or d["listen"] == op.listen.strip())), None)
        if dom is None:
            dom = next((d for d in topo["domains"] if op.server_name.strip() in d["all_names"]), None)
        if dom is None:
            raise ValueError(f"未找到站点 `{op.server_name}`")
        fp = dom["file_path"]
        raw = contents[fp]
        mod_norm = op.modifier.strip() or "prefix"
        existing = next((r for r in dom["routes"] if r["path"] == op.path.strip() and r["mod"] == mod_norm), None)
        if op.op == "delete_location":
            if existing is None:
                raise ValueError(f"站点 `{dom['name']}` 下未找到路由 `{mod_norm} {op.path}`")
            loc_fp = existing.get("file_path") or fp
            loc_raw = contents[loc_fp]
            s0, s1 = existing["span"]
            contents[loc_fp] = (loc_raw[:s0].rstrip() + "\n" + loc_raw[s1:].lstrip())
            return {"op": op.op, "target": f"{dom['name']} {op.path}", "file": loc_fp, "summary": f"删除路由 {dom['name']} {mod_norm} {op.path}", "affected_routes": [f"{dom['name']} {op.path}"], "risk": "L3"}
        hdr = f"location {mod_norm} {op.path.strip()} {{" if mod_norm != "prefix" else f"location {op.path.strip()} {{"
        ind_body = "\n".join("        " + ln.strip() for ln in op.directives_block.splitlines() if ln.strip())
        loc_txt = f"    {hdr}\n{ind_body}\n    }}"
        audit_nginx_snippet(loc_txt)
        if existing is not None:
            loc_fp = existing.get("file_path") or fp
            loc_raw = contents[loc_fp]
            s0, s1 = existing["span"]
            contents[loc_fp] = loc_raw[:s0] + loc_txt.lstrip() + loc_raw[s1:]
            return {"op": op.op, "target": f"{dom['name']} {op.path}", "file": loc_fp, "summary": f"修改路由 {dom['name']} {mod_norm} {op.path}", "affected_routes": [f"{dom['name']} {op.path}"], "risk": "L2"}
        srv_blk = topo["blocks"][dom["block_id"]]
        ins_at = srv_blk["body_end"]
        contents[fp] = raw[:ins_at].rstrip() + "\n\n" + loc_txt + "\n" + raw[ins_at:]
        return {"op": op.op, "target": f"{dom['name']} {op.path}", "file": fp, "summary": f"新增路由 {dom['name']} {mod_norm} {op.path}", "affected_routes": [f"{dom['name']} {op.path}"], "risk": "L1"}

    if op.op == "patch_block":
        blk = topo["blocks"].get(op.block_id.strip())
        if blk is None:
            raise ValueError(f"未找到可修改的块 `{op.block_id}`")
        audit_nginx_snippet(op.new_block_text)
        fp = blk["file_path"]
        raw = contents[fp]
        contents[fp] = raw[:blk["start"]] + op.new_block_text.strip() + raw[blk["end"]:]
        return {"op": op.op, "target": op.block_id, "file": fp, "summary": f"受控局部修改块 {op.block_id}", "affected_routes": [op.block_id], "risk": "L2"}

    raise ValueError(f"不支持的操作类型: {op.op}")


def apply_nginx_operations(
    *,
    files: list[dict[str, Any]],
    main_conf: str,
    include_patterns: list[str],
    operations: list[NginxChangeOp],
) -> dict[str, Any]:
    if not operations:
        raise ValueError("operations 不能为空")
    orig_map = {str(f["path"]): str(f.get("content") or "") for f in files}
    orig_sha = {str(f["path"]): str(f.get("sha256") or hashlib.sha256(str(f.get("content") or "").encode("utf-8")).hexdigest()) for f in files}
    work = dict(orig_map)

    semantic_diff: list[dict[str, Any]] = []
    affected_routes: list[str] = []
    warnings: list[str] = []
    risk_rank = {"L1": 1, "L2": 2, "L3": 3}
    top_risk = "L1"

    for op in operations:
        info = _apply_one_op(work, main_conf, include_patterns, op)
        semantic_diff.append({"op": info["op"], "path": info["target"], "after": info["summary"]})
        affected_routes.extend(info.get("affected_routes") or [])
        if info.get("zero_active"):
            warnings.append(f"高危预警：upstream `{info['target']}` 变更后已无活跃（active）主节点，可能导致 502！")
        r = info.get("risk", "L2")
        if risk_rank.get(r, 2) > risk_rank[top_risk]:
            top_risk = r

    file_writes: list[dict[str, str]] = []
    expected_hashes: dict[str, str | None] = {}
    diffs: list[str] = []
    for fp, new_txt in work.items():
        old_txt = orig_map.get(fp)
        if old_txt == new_txt:
            continue
        if fp == main_conf and risk_rank[top_risk] < 2:
            top_risk = "L2"
        file_writes.append({"path": fp, "content": new_txt})
        expected_hashes[fp] = orig_sha.get(fp)  # None if newly created file
        diff_lines = list(difflib.unified_diff(
            (old_txt or "").splitlines(), new_txt.splitlines(),
            fromfile=f"a{fp}" if old_txt is not None else "/dev/null",
            tofile=f"b{fp}", lineterm="",
        ))
        if diff_lines:
            diffs.append("\n".join(diff_lines))

    if not file_writes:
        raise ValueError("本次操作未产生任何配置内容变化")

    digest = _compute_preview_digest(file_writes, [], expected_hashes)
    return {
        "file_writes": file_writes,
        "file_deletes": [],
        "expected_hashes": expected_hashes,
        "preview_digest": digest,
        "unified_diff": "\n\n".join(diffs),
        "semantic_diff": semantic_diff,
        "blast_radius": {
            "affected_routes": sorted(set(affected_routes)),
            "warnings": warnings,
            "risk_level": top_risk,
        },
    }
