"""Bounded, caller-scoped associations over local inventory and cached state."""

from __future__ import annotations

import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import load_only

from app.coordinator.orchestrator import DomainContext
from app.db.models import (
    ArchExternalSystem,
    ArchHost,
    ArchMiddleware,
    ArchReleaseTask,
    ArchSystem,
    ElastAlertRule,
    ElastAlertRuleDailyStat,
    NginxInstance,
)
from app.domains.architecture.release_plan_parser import normalize_system_name
from app.domains.architecture.release_sync import can_view_release_task
from app.domains.architecture.service import (
    _asset_visible_to_principal,
    can_edit_system,
)
from app.domains.knowledge.service import search_entries, summaries, visible_systems
from app.domains.nginx.service import list_visible_instances
from app.infra.crypto import redact_sensitive, redact_text

_IPV4 = re.compile(r"(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])")
_OMITTED = {"omitted_due_to_permission": True}


def _names(system: ArchSystem) -> list[str]:
    return [
        normalize_system_name(n)
        for n in [system.code, system.name, *(system.aliases or [])]
        if n
    ]


def _links(asset, systems: dict[str, ArchSystem]) -> set[str]:
    return systems.keys() & {asset.owner_system_id, *(asset.shared_system_ids or [])}


async def _architecture(
    ctx: DomainContext,
    systems: dict[str, ArchSystem],
    terms: set[str],
    ips: set[str],
    start: date,
    today: date,
) -> dict:
    principal = ctx.principal
    editable = {sid for sid, s in systems.items() if can_edit_system(s, principal)}
    matched = {
        sid
        for sid, s in systems.items()
        if any(
            name == term
            or (len(name) > 1 and name in term and not _IPV4.fullmatch(term))
            for name in _names(s)
            for term in terms
        )
    }
    hosts = []
    direct = set()
    stmt = (
        select(ArchHost)
        .where(ArchHost.status != "retired")
        .options(
            load_only(
                ArchHost.host_name,
                ArchHost.service_ip,
                ArchHost.manage_ip,
                ArchHost.allocation_mode,
                ArchHost.owner_system_id,
                ArchHost.shared_system_ids,
            )
        )
        .order_by(ArchHost.host_name)
    )
    for host in await ctx.db.scalars(stmt):
        if not _asset_visible_to_principal(
            host, principal=principal, editable_system_ids=editable
        ):
            continue
        hosts.append(host)
        if (
            ips.intersection((host.service_ip, host.manage_ip))
            or normalize_system_name(host.host_name) in terms
        ):
            direct.add(host.id)
            matched.update(_links(host, systems))

    # Expand only direct hits. A second-hop shared host must not pull in its neighbours.
    selected = sorted(
        (s for s in systems.values() if s.id in matched),
        key=lambda s: not terms.intersection(_names(s)),
    )[:6]
    matched = {s.id for s in selected}
    result = {
        "systems": [
            {
                "id": s.id,
                "code": s.code,
                "name": redact_text(s.name),
                "aliases": [redact_text(a)[:80] for a in (s.aliases or [])[:5]],
            }
            for s in selected
        ],
        "hosts": [],
        "middlewares": [],
        "external_systems": [],
        "releases": [],
    }
    for host in sorted(hosts, key=lambda h: h.id not in direct):
        if host.id not in direct and not _links(host, systems).intersection(matched):
            continue
        shared = [
            systems[sid] for sid in (host.shared_system_ids or []) if sid in systems
        ][:6]
        result["hosts"].append(
            {
                "id": host.id,
                "host_name": redact_text(host.host_name),
                "service_ip": host.service_ip,
                "manage_ip": host.manage_ip,
                "allocation_mode": host.allocation_mode,
                "owner_system_id": host.owner_system_id
                if host.owner_system_id in systems
                else None,
                "shared_systems": [
                    {"id": s.id, "name": redact_text(s.name)} for s in shared
                ],
            }
        )
        ips.update(ip for ip in (host.service_ip, host.manage_ip) if ip)
        if len(result["hosts"]) == 16:
            break

    if matched:
        for model, key in (
            (ArchMiddleware, "middlewares"),
            (ArchExternalSystem, "external_systems"),
        ):
            fields = (
                (model.name, model.mw_type)
                if model is ArchMiddleware
                else (model.peer_system_name, model.direction)
            )
            assets = (
                select(model)
                .where(model.status != "retired")
                .options(
                    load_only(model.owner_system_id, model.shared_system_ids, *fields)
                )
                .order_by(model.id)
            )
            for asset in await ctx.db.scalars(assets):
                links = _links(asset, systems) & matched
                if not links:
                    continue
                item = {"id": asset.id, "system_ids": sorted(links)}
                if model is ArchMiddleware:
                    item.update(name=redact_text(asset.name), mw_type=asset.mw_type)
                else:
                    item.update(
                        name=redact_text(asset.peer_system_name),
                        direction=asset.direction,
                    )
                result[key].append(item)
                if len(result[key]) == 10:
                    break

        task = ArchReleaseTask
        # Weekly tasks may not yet have an exact release date.
        stmt = (
            select(task)
            .where(
                task.matched_system_id.in_(matched),
                or_(
                    task.release_date.between(start.isoformat(), today.isoformat()),
                    and_(
                        task.release_date == "",
                        task.week_key.between(
                            start.strftime("%G-W%V"), today.strftime("%G-W%V")
                        ),
                    ),
                ),
            )
            .order_by(task.release_date.desc())
        )
        for row in await ctx.db.scalars(stmt):
            if not can_view_release_task(
                row, system=systems[row.matched_system_id], principal=principal
            ):
                continue
            result["releases"].append(
                {
                    "id": row.id,
                    "system_id": row.matched_system_id,
                    "week_key": row.week_key,
                    "release_date": row.release_date,
                    "llm_impact_level": row.llm_impact_level,
                    "llm_summary": redact_text(row.llm_summary)[:240],
                    "status": row.status,
                }
            )
            if len(result["releases"]) == 8:
                break
    for s in selected:
        terms.update(_names(s)[:7])
    return result


def _backend_ips(snapshot: dict) -> set[str]:
    upstreams = snapshot.get("upstreams") or {}
    groups = upstreams.values() if isinstance(upstreams, dict) else upstreams
    addresses = [
        server.get("addr", "") for g in groups for server in g.get("servers", [])
    ]
    addresses.extend(
        route.get("target", "")
        for d in snapshot.get("domains", [])
        for route in d.get("routes", [])
    )
    return {ip for address in addresses for ip in _IPV4.findall(address)}


async def _nginx(ctx: DomainContext, ips: set[str]) -> list[dict]:
    if not ips:
        return []
    visible = await list_visible_instances(
        ctx.db, username=ctx.username, is_admin=ctx.is_admin
    )
    cached = dict(
        (
            await ctx.db.execute(
                select(NginxInstance.id, NginxInstance.cached_topology).where(
                    NginxInstance.id.in_([i["id"] for i in visible])
                )
            )
        ).all()
    )
    hits = []
    for inst in visible:
        nodes = ips.intersection(inst["nodes"])
        backends = ips.intersection(_backend_ips(cached.get(inst["id"]) or {}))
        if nodes or backends:
            hits.append(
                {
                    "id": inst["id"],
                    "name": redact_text(inst["name"]),
                    "node_ips": sorted(nodes)[:6],
                    "backend_ips": sorted(backends)[:6],
                }
            )
            if len(hits) == 8:
                break
    return hits


async def _alerts(
    ctx: DomainContext, terms: set[str], start: date, today: date
) -> list[dict]:
    rule, stat = ElastAlertRule, ElastAlertRuleDailyStat
    count = func.coalesce(func.sum(stat.trigger_count), 0)
    stmt = (
        select(rule.id, rule.rule_name, rule.system, count)
        .outerjoin(
            stat,
            and_(
                rule.target_id == stat.target_id,
                rule.rule_name == stat.rule_name,
                stat.stat_date.between(start.isoformat(), today.isoformat()),
            ),
        )
        .where(
            or_(
                *(
                    field.icontains(term, autoescape=True)
                    for term in terms
                    if term
                    for field in (
                        rule.system,
                        rule.rule_name,
                        rule.module,
                        rule.normalized_path,
                    )
                )
            )
        )
        .group_by(rule.id, rule.rule_name, rule.system)
        .order_by(count.desc(), rule.id)
        .limit(10)
    )
    return [
        {
            "id": rid,
            "rule_name": redact_text(name),
            "system": redact_text(system),
            "trigger_count": int(total),
        }
        for rid, name, system, total in await ctx.db.execute(stmt)
    ]


async def lookup_ops_graph_context(
    ctx: DomainContext,
    query: str,
    *,
    ip: str = "",
    system_name: str = "",
    days: int = 7,
) -> dict:
    terms = {
        norm
        for t in (query, system_name, ip)
        if t.strip() and (norm := normalize_system_name(t))
    }
    if not terms:
        raise ValueError("请输入系统、主机、IP 或规则关键词")
    ips = set(_IPV4.findall(" ".join(terms)))
    days = max(1, min(days, 30))
    today = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    start = today - timedelta(days=days - 1)
    systems = await visible_systems(ctx.db, ctx.principal)
    if ctx.can_access_domain("architecture"):
        result = await _architecture(ctx, systems, terms, ips, start, today)
    else:
        result = {
            key: _OMITTED
            for key in (
                "systems",
                "hosts",
                "middlewares",
                "external_systems",
                "releases",
            )
        }
    result["days"] = days
    result["nginx"] = (
        await _nginx(ctx, ips) if ctx.can_access_domain("nginx") else _OMITTED
    )
    result["elastalert"] = (
        await _alerts(ctx, terms, start, today)
        if ctx.can_access_domain("elastalert")
        else _OMITTED
    )
    result["knowledge"] = summaries(
        await search_entries(
            ctx.db,
            ctx.principal,
            " ".join(sorted(terms)),
            systems=systems,
            limit=3,
        )
    )
    return redact_sensitive(result)
