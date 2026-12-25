"""Budget-safe, searchable, paginated projection of Nginx topology for LLM tool consumption."""
from __future__ import annotations

import json
from typing import Any

MAX_TOPOLOGY_MODEL_CHARS = 18_000
MAX_SINGLE_SNIPPET_CHARS = 12_000


def _json_len(obj: Any) -> int:
    return len(json.dumps(obj, ensure_ascii=False, default=str))


def _snippet_text(snippet: Any, max_chars: int = MAX_SINGLE_SNIPPET_CHARS) -> str:
    if isinstance(snippet, list):
        raw = "\n".join(str(ln) for ln in snippet)
    elif isinstance(snippet, str):
        raw = snippet
    else:
        raw = ""
    if len(raw) > max_chars:
        return raw[:max_chars] + f"\n... [snippet truncated {len(raw) - max_chars} chars]"
    return raw


def _compact_route(r: dict[str, Any], *, domain_file: str, include_snippets: bool) -> dict[str, Any]:
    item: dict[str, Any] = {
        "block_id": r.get("block_id", ""),
        "mod": r.get("mod", ""),
        "path": r.get("path", ""),
        "target_type": r.get("target_type", ""),
        "target": r.get("target", ""),
    }
    if r.get("policies"):
        item["policies"] = r["policies"]
    if r.get("file_path") and r["file_path"] != domain_file:
        item["file_path"] = r["file_path"]
    if include_snippets:
        item["snippet"] = _snippet_text(r.get("snippet"))
    return item


def _compact_domain_shell(d: dict[str, Any]) -> dict[str, Any]:
    item: dict[str, Any] = {
        "block_id": d.get("block_id", ""),
        "name": d.get("name", ""),
        "listen": d.get("listen", ""),
        "ssl": bool(d.get("ssl", False)),
        "file_path": d.get("file_path", ""),
        "routes": [],
    }
    all_names = d.get("all_names") or []
    if len(all_names) > 1 or (len(all_names) == 1 and all_names[0] != item["name"]):
        item["all_names"] = all_names
    return item


def _compact_upstream(
    name: str, u: dict[str, Any], *, references: dict[str, list[str]], include_snippets: bool
) -> dict[str, Any]:
    servers: list[dict[str, Any]] = []
    for s in (u.get("servers") or []):
        srv: dict[str, Any] = {"addr": s.get("addr", ""), "state": s.get("state", "active")}
        if s.get("weight", 1) != 1:
            srv["weight"] = s["weight"]
        if s.get("max_fails", 1) != 1:
            srv["max_fails"] = s["max_fails"]
        if s.get("fail_timeout") and s["fail_timeout"] != "10s":
            srv["fail_timeout"] = s["fail_timeout"]
        servers.append(srv)
    item: dict[str, Any] = {
        "block_id": u.get("block_id", f"upstream:{name}"),
        "strategy": u.get("strategy", "Round-Robin"),
        "file_path": u.get("file_path", ""),
        "servers": servers,
    }
    refs = references.get(name) or []
    if refs:
        item["referenced_by"] = refs[:10]
        if len(refs) > 10:
            item["referenced_by_total"] = len(refs)
    if include_snippets:
        item["snippet"] = _snippet_text(u.get("snippet"))
    return item


def _domain_haystack(d: dict[str, Any]) -> str:
    parts = [
        str(d.get("name") or ""),
        " ".join(str(x) for x in (d.get("all_names") or [])),
        str(d.get("listen") or ""),
        str(d.get("block_id") or ""),
        str(d.get("file_path") or ""),
    ]
    return " ".join(parts).lower()


def _route_haystack(d_hay: str, r: dict[str, Any]) -> str:
    parts = [
        d_hay,
        str(r.get("mod") or ""),
        str(r.get("path") or ""),
        str(r.get("target") or ""),
        str(r.get("target_type") or ""),
        str(r.get("block_id") or ""),
        str(r.get("file_path") or ""),
        " ".join(str(p) for p in (r.get("policies") or [])),
        _snippet_text(r.get("snippet"), max_chars=200_000),
    ]
    return " ".join(parts).lower()


def _upstream_haystack(uname: str, u: dict[str, Any]) -> str:
    srv_txt = " ".join(
        f"{s.get('addr', '')} {s.get('state', '')} {s.get('raw', '')}"
        for s in (u.get("servers") or [])
    )
    parts = [
        uname,
        str(u.get("block_id") or ""),
        str(u.get("file_path") or ""),
        str(u.get("strategy") or ""),
        srv_txt,
        _snippet_text(u.get("snippet"), max_chars=200_000),
    ]
    return " ".join(parts).lower()


def _filter_by_block_id(
    domains: list[dict[str, Any]], upstreams: dict[str, dict[str, Any]], bid: str
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    def _match(target: str, exact: bool) -> bool:
        return target == bid if exact else (bid.lower() in target.lower())

    for exact in (True, False):
        m_ups = {k: v for k, v in upstreams.items() if _match(str(v.get("block_id") or f"upstream:{k}"), exact)}
        m_doms: list[dict[str, Any]] = []
        for d in domains:
            if _match(str(d.get("block_id") or ""), exact):
                m_doms.append(d)
                continue
            hit_routes = [
                r for r in (d.get("routes") or [])
                if _match(str(r.get("block_id") or ""), exact)
                or (r.get("target_type") == "upstream" and r.get("target") in m_ups)
            ]
            if hit_routes:
                m_doms.append({**d, "routes": hit_routes})
        if m_ups or m_doms:
            for d in m_doms:
                for r in (d.get("routes") or []):
                    if r.get("target_type") == "upstream" and r.get("target") in upstreams:
                        m_ups[r["target"]] = upstreams[r["target"]]
            return m_doms, m_ups
    return [], {}


def _filter_by_query(
    domains: list[dict[str, Any]],
    upstreams: dict[str, dict[str, Any]],
    files: list[str],
    query: str,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], list[str]]:
    tokens = [t for t in query.strip().lower().split() if t]
    if not tokens:
        return domains, upstreams, files
    m_ups: dict[str, dict[str, Any]] = {}
    for uname, u in upstreams.items():
        hay = _upstream_haystack(uname, u)
        if all(tok in hay for tok in tokens):
            m_ups[uname] = u
    m_doms: list[dict[str, Any]] = []
    for d in domains:
        d_hay = _domain_haystack(d)
        d_match = all(tok in d_hay for tok in tokens)
        routes = list(d.get("routes") or [])
        kept_routes = [
            r for r in routes
            if d_match
            or all(tok in _route_haystack(d_hay, r) for tok in tokens)
            or (r.get("target_type") == "upstream" and r.get("target") in m_ups)
        ]
        if kept_routes or (d_match and not routes):
            m_doms.append({**d, "routes": kept_routes})
    for d in m_doms:
        for r in (d.get("routes") or []):
            if r.get("target_type") == "upstream" and r.get("target") in upstreams:
                m_ups[r["target"]] = upstreams[r["target"]]
    m_files = [fp for fp in files if all(tok in fp.lower() for tok in tokens)]
    return m_doms, m_ups, m_files


def _slice_domains_by_routes(
    domains: list[dict[str, Any]], *, offset: int, limit: int, include_snippets: bool
) -> tuple[list[dict[str, Any]], int, bool]:
    """Paginate domains by flattened route count so even a single server with hundreds of locations paginates cleanly."""
    sliced: list[dict[str, Any]] = []
    skipped = 0
    taken = 0
    has_more = False
    for d in domains:
        routes = list(d.get("routes") or [])
        if not routes:
            if skipped < offset:
                skipped += 1
                continue
            if taken >= limit:
                has_more = True
                break
            sliced.append(_compact_domain_shell(d))
            taken += 1
            continue
        if skipped + len(routes) <= offset:
            skipped += len(routes)
            continue
        start = max(0, offset - skipped)
        skipped = offset
        remain = limit - taken
        if remain <= 0:
            has_more = True
            break
        chunk = routes[start : start + remain]
        if start + remain < len(routes):
            has_more = True
        dom_file = str(d.get("file_path") or "")
        shell = _compact_domain_shell(d)
        shell["routes"] = [_compact_route(r, domain_file=dom_file, include_snippets=include_snippets) for r in chunk]
        sliced.append(shell)
        taken += len(chunk)
    return sliced, taken, has_more


def _pack_domains(domains: list[dict[str, Any]], budget: int) -> tuple[list[dict[str, Any]], int, bool]:
    packed: list[dict[str, Any]] = []
    used = 2  # "[]"
    route_cnt = 0
    truncated = False
    for d in domains:
        full_cost = _json_len(d) + 2
        if used + full_cost <= budget:
            packed.append(d)
            used += full_cost
            route_cnt += len(d.get("routes") or [])
            continue
        routes = list(d.get("routes") or [])
        shell = {k: v for k, v in d.items() if k != "routes"}
        shell["routes"] = []
        shell_cost = _json_len(shell) + 32  # reserve for omitted_routes field
        if used + shell_cost >= budget or not routes:
            truncated = True
            break
        kept: list[dict[str, Any]] = []
        cur = used + shell_cost
        for r in routes:
            rc = _json_len(r) + 2
            if cur + rc > budget:
                break
            kept.append(r)
            cur += rc
        if kept:
            shell["routes"] = kept
            shell["omitted_routes"] = len(routes) - len(kept)
            packed.append(shell)
            used = cur
            route_cnt += len(kept)
        truncated = True
        break
    return packed, route_cnt, truncated


def _pack_upstreams(items: list[tuple[str, dict[str, Any]]], budget: int) -> tuple[dict[str, dict[str, Any]], bool]:
    packed: dict[str, dict[str, Any]] = {}
    used = 2  # "{}"
    truncated = False
    for k, v in items:
        cost = _json_len(k) + _json_len(v) + 4
        if used + cost > budget:
            truncated = True
            break
        packed[k] = v
        used += cost
    return packed, truncated


def format_topology_for_agent(
    topo: dict[str, Any],
    *,
    query: str = "",
    block_id: str = "",
    section: str = "all",
    include_snippets: bool = False,
    offset: int = 0,
    limit: int = 50,
    max_chars: int = MAX_TOPOLOGY_MODEL_CHARS,
) -> dict[str, Any]:
    all_domains = list(topo.get("domains") or [])
    all_upstreams = dict(topo.get("upstreams") or {})
    references = dict(topo.get("references") or {})
    all_files = list(topo.get("included_files") or [])

    bid = block_id.strip()
    q = query.strip()
    eff_snippets = True if bid else bool(include_snippets)

    if bid:
        f_doms, f_ups = _filter_by_block_id(all_domains, all_upstreams, bid)
        f_files = [fp for fp in all_files if bid.lower() in fp.lower()]
    elif q:
        f_doms, f_ups, f_files = _filter_by_query(all_domains, all_upstreams, all_files, q)
    else:
        f_doms, f_ups, f_files = all_domains, all_upstreams, all_files

    inst = topo.get("instance") if isinstance(topo.get("instance"), dict) else {}
    meta = inst.get("probe_meta") if isinstance(inst.get("probe_meta"), dict) else {}
    out: dict[str, Any] = {
        "instance": {
            "id": inst.get("id", ""),
            "name": inst.get("name", ""),
            "nodes": inst.get("nodes") or [],
            "conf_path": inst.get("conf_path", ""),
            "version": meta.get("version", ""),
            "syntax_ok": meta.get("syntax_ok"),
            "file_count": topo.get("file_count", len(all_files)),
            "tree_truncated": bool(topo.get("truncated", False)),
            "cached": bool(topo.get("cached", False)),
            "fetched_at": topo.get("fetched_at"),
        },
        "summary": topo.get("summary") or {},
    }
    if meta.get("syntax_ok") is False and meta.get("syntax_output"):
        out["instance"]["syntax_output"] = str(meta["syntax_output"])[:400]
    if topo.get("warnings"):
        out["warnings"] = list(topo["warnings"])[:10]

    total_m_doms = len(f_doms)
    total_m_routes = sum(len(d.get("routes") or []) for d in f_doms)
    total_m_ups = len(f_ups)
    avail = max(2000, max_chars - _json_len(out) - 700)

    ret_doms: list[dict[str, Any]] = []
    ret_routes = 0
    ret_ups: dict[str, dict[str, Any]] = {}
    ret_files: list[str] = []
    was_truncated = False

    if section == "files":
        page_files = f_files[offset : offset + limit]
        used = 2
        for fp in page_files:
            cost = _json_len(fp) + 2
            if used + cost > avail:
                was_truncated = True
                break
            ret_files.append(fp)
            used += cost
        out["included_files"] = ret_files
        if offset > 0 or offset + len(ret_files) < len(f_files):
            was_truncated = True
    else:
        want_doms = section in ("all", "domains")
        want_ups = section in ("all", "upstreams")
        cand_doms: list[dict[str, Any]] = []
        dom_more = False
        if want_doms:
            cand_doms, _, dom_more = _slice_domains_by_routes(
                f_doms, offset=offset, limit=limit, include_snippets=eff_snippets
            )
        cand_ups: list[tuple[str, dict[str, Any]]] = []
        up_more = False
        if want_ups:
            up_items = list(f_ups.items())
            up_slice = up_items[offset : offset + limit]
            up_more = offset + len(up_slice) < len(up_items)
            cand_ups = [
                (k, _compact_upstream(k, v, references=references, include_snippets=eff_snippets))
                for k, v in up_slice
            ]

        dom_need = _json_len(cand_doms) if want_doms else 0
        up_need = _json_len(dict(cand_ups)) if want_ups else 0
        if want_doms and want_ups:
            if dom_need + up_need <= avail:
                dom_budget, up_budget = dom_need + 64, up_need + 64
            else:
                up_budget = min(up_need + 64, int(avail * 0.4))
                dom_budget = avail - up_budget
                if dom_need + 64 < dom_budget:
                    up_budget += dom_budget - (dom_need + 64)
                    dom_budget = dom_need + 64
        elif want_doms:
            dom_budget, up_budget = avail, 0
        else:
            dom_budget, up_budget = 0, avail

        dom_b_trunc = False
        up_b_trunc = False
        if want_doms:
            ret_doms, ret_routes, dom_b_trunc = _pack_domains(cand_doms, dom_budget)
            out["domains"] = ret_doms
        if want_ups:
            ret_ups, up_b_trunc = _pack_upstreams(cand_ups, up_budget)
            out["upstreams"] = ret_ups

        was_truncated = bool(
            dom_b_trunc
            or up_b_trunc
            or dom_more
            or up_more
            or (offset > 0 and ((want_doms and total_m_routes > 0) or (want_ups and total_m_ups > 0)))
        )

    view: dict[str, Any] = {
        "query": q,
        "block_id": bid,
        "section": section,
        "include_snippets": eff_snippets,
        "offset": offset,
        "limit": limit,
        "matched_domains": total_m_doms,
        "matched_routes": total_m_routes,
        "matched_upstreams": total_m_ups,
        "returned_domains": len(ret_doms),
        "returned_routes": ret_routes,
        "returned_upstreams": len(ret_ups),
        "truncated": was_truncated,
    }
    if section == "files":
        view["matched_files"] = len(f_files)
        view["returned_files"] = len(ret_files)
    if was_truncated:
        view["next_step_hint"] = (
            "结果已按字符预算或分页裁剪。请传入 query（支持域名/端口/路径/上游/后端IP/配置关键字）缩小范围，"
            "或用 section='domains'|'upstreams'|'files' 配合 offset/limit 翻页，或传 block_id 查看单块完整配置原文。"
        )
    out["view"] = view

    # Final defensive guard against ever exceeding max_chars
    while _json_len(out) > max_chars:
        if out.get("domains") and len(out["domains"]) > 1:
            removed = out["domains"].pop()
            view["returned_domains"] -= 1
            view["returned_routes"] -= len(removed.get("routes") or [])
            view["truncated"] = True
        elif out.get("domains") and len(out["domains"][0].get("routes") or []) > 1:
            out["domains"][0]["routes"].pop()
            out["domains"][0]["omitted_routes"] = int(out["domains"][0].get("omitted_routes") or 0) + 1
            view["returned_routes"] -= 1
            view["truncated"] = True
        elif out.get("upstreams") and len(out["upstreams"]) > 1:
            last_k = next(reversed(out["upstreams"]))
            del out["upstreams"][last_k]
            view["returned_upstreams"] -= 1
            view["truncated"] = True
        else:
            break
    return out
