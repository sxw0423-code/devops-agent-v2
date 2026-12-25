"""Release-plan sync: settings, 3-tier LDAP/directory owner lookup, LLM impact analysis, SMTP alerts & scheduler."""
from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime, time as dt_time, timedelta, timezone
import html
import json
import logging
import re
from typing import Any, Callable
from urllib.parse import quote

from sqlalchemy import delete, desc, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent_sdk.llm import complete_text_with_llm, extract_json_object
from app.auth.service import Principal, load_ldap_config
from app.db.models import ArchReleaseBatch, ArchReleaseTask, ArchSystem, SystemSetting
from app.domains.elastalert.weekly_report import normalize_platform_base_url, resolve_platform_base_url
from app.infra.audit import record_audit, validate_outbound_url
from app.infra.crypto import SecretBox
from app.infra.scheduling import PeriodicScheduler, check_scheduled_run_gate, is_within_schedule_window, resolve_tz, utcnow as _utcnow
from app.infra.mailer import load_smtp_config, normalize_email_list, sanitize_header_text, send_email_async
from app.infra.settings_store import load_llm_profiles

from .release_plan_parser import DEFAULT_EXCLUDED_STATUSES, DEFAULT_SHEET_NAME, compute_week_window, normalize_system_name, parse_release_workbook
from .service import can_view_system_in_list
from .wps_fetcher import WpsFetchConfig, WpsFetchError, WpsFetchResult, fetch_wps_workbook_async

logger = logging.getLogger("devops_agent_v2.architecture.release_sync")

RELEASE_SYNC_SETTING_KEY = "arch_release_sync"
RELEASE_SYNC_SECRET_KEY = "arch_release_sync_secret"
_TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
_CODE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,62}$")
_MAX_SCHEDULED_RETRIES = 3

DEFAULT_RELEASE_SYNC_CONFIG: dict[str, Any] = {
    "enabled": False,
    "wps_doc_url": "https://docs.example.com/weboffice/l/demo-release-plan",
    "sso_username": "",
    "export_steps": "xy:96,20>xy:115,149",
    "ignore_https_errors": True,
    "login_url_keywords": ["/account/login"],
    "username_selector": "",
    "password_selector": "",
    "submit_selector": "",
    "schedule_weekday": 0,  # 0=Monday .. 6=Sunday
    "schedule_time": "08:30",
    "timezone": "Asia/Shanghai",
    "platform_public_url": "",
    "sheet_name": DEFAULT_SHEET_NAME,
    "excluded_statuses": list(DEFAULT_EXCLUDED_STATUSES),
    "ldap_department_keyword": "",
    "ldap_bind_username": "",
    "owner_directory": [],  # [{"name": "...", "email": "...", "username": "..."}]
    "admin_alert_emails": [],
    "last_sync_at": "",
    "last_sync_status": "",
    "last_sync_error": "",
}


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _normalize_owner_directory(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        email = str(item.get("email") or "").strip()
        username = str(item.get("username") or "").strip()
        if not name:
            continue
        if email:
            email = normalize_email_list([email], field_name=f"通讯录({name})邮箱")[0]
        key = name.casefold()
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": name[:64], "email": email[:128], "username": username[:128]})
    return out


def normalize_release_sync_config(raw: dict[str, Any] | None) -> dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    wps_url = str(src.get("wps_doc_url") or DEFAULT_RELEASE_SYNC_CONFIG["wps_doc_url"]).strip()
    if wps_url:
        wps_url = validate_outbound_url(wps_url, allow_http=True)
    weekday = int(src.get("schedule_weekday", DEFAULT_RELEASE_SYNC_CONFIG["schedule_weekday"]))
    if weekday < 0 or weekday > 6:
        raise ValueError("schedule_weekday 必须为 0（周一）到 6（周日）")
    sched_time = str(src.get("schedule_time") or DEFAULT_RELEASE_SYNC_CONFIG["schedule_time"]).strip()
    if not _TIME_RE.match(sched_time):
        raise ValueError("schedule_time 必须为 HH:MM 格式（如 08:30）")
    tz_name = str(src.get("timezone") or "Asia/Shanghai").strip() or "Asia/Shanghai"
    resolve_tz(tz_name)
    platform_public_url = normalize_platform_base_url(src.get("platform_public_url"))
    raw_kw = src.get("login_url_keywords")
    login_kws = [str(k).strip() for k in raw_kw if str(k).strip()] if isinstance(raw_kw, list) else ["/account/login"]
    raw_excl = src.get("excluded_statuses")
    excluded = [str(s).strip() for s in raw_excl if str(s).strip()] if isinstance(raw_excl, list) else list(DEFAULT_EXCLUDED_STATUSES)
    return {
        "enabled": bool(src.get("enabled", False)),
        "wps_doc_url": wps_url,
        "sso_username": str(src.get("sso_username") or "").strip()[:128],
        "export_steps": str(src.get("export_steps") or DEFAULT_RELEASE_SYNC_CONFIG["export_steps"]).strip()[:512],
        "ignore_https_errors": bool(src.get("ignore_https_errors", True)),
        "login_url_keywords": login_kws or ["/account/login"],
        "username_selector": str(src.get("username_selector") or "").strip()[:256],
        "password_selector": str(src.get("password_selector") or "").strip()[:256],
        "submit_selector": str(src.get("submit_selector") or "").strip()[:256],
        "schedule_weekday": weekday,
        "schedule_time": sched_time,
        "timezone": tz_name,
        "platform_public_url": platform_public_url,
        "sheet_name": str(src.get("sheet_name") or DEFAULT_SHEET_NAME).strip()[:128] or DEFAULT_SHEET_NAME,
        "excluded_statuses": excluded,
        "ldap_department_keyword": str(src.get("ldap_department_keyword") or "").strip()[:128],
        "ldap_bind_username": str(src.get("ldap_bind_username") or "").strip()[:128],
        "owner_directory": _normalize_owner_directory(src.get("owner_directory")),
        "admin_alert_emails": normalize_email_list(src.get("admin_alert_emails") or [], field_name="管理员告警邮箱"),
        "last_sync_at": str(src.get("last_sync_at") or ""),
        "last_sync_status": str(src.get("last_sync_status") or ""),
        "last_sync_error": str(src.get("last_sync_error") or "")[:500],
    }


async def load_release_sync_config(
    db: AsyncSession, secret_box: SecretBox, *, include_secret: bool = False
) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == RELEASE_SYNC_SETTING_KEY))).scalar_one_or_none()
    sec_row = (await db.execute(select(SystemSetting).where(SystemSetting.key == RELEASE_SYNC_SECRET_KEY))).scalar_one_or_none()
    try:
        cfg = normalize_release_sync_config(row.value if row and isinstance(row.value, dict) else {})
    except ValueError:
        cfg = dict(DEFAULT_RELEASE_SYNC_CONFIG)
    enc_pwd = str((sec_row.value or {}).get("encrypted_sso_password") or "") if sec_row and isinstance(sec_row.value, dict) else ""
    enc_ldap_pwd = str((sec_row.value or {}).get("encrypted_ldap_bind_password") or "") if sec_row and isinstance(sec_row.value, dict) else ""
    cfg["has_password"] = bool(enc_pwd)
    cfg["has_ldap_password"] = bool(enc_ldap_pwd)
    if include_secret:
        cfg["sso_password"] = secret_box.decrypt(enc_pwd) if enc_pwd else ""
        cfg["ldap_bind_password"] = secret_box.decrypt(enc_ldap_pwd) if enc_ldap_pwd else ""
    return cfg


def public_release_sync_config(cfg: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in cfg.items() if k not in ("sso_password", "ldap_bind_password")}
    out["has_password"] = bool(cfg.get("has_password", False))
    out["has_ldap_password"] = bool(cfg.get("has_ldap_password", False))
    return out


async def save_release_sync_config(
    db: AsyncSession, secret_box: SecretBox, raw: dict[str, Any], *, updated_by: str
) -> dict[str, Any]:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == RELEASE_SYNC_SETTING_KEY))).scalar_one_or_none()
    prev_val = row.value if row and isinstance(row.value, dict) else {}
    merged = {
        **prev_val,
        **{k: v for k, v in raw.items() if k not in ("sso_password", "clear_password", "ldap_bind_password", "clear_ldap_password")},
        "last_sync_at": prev_val.get("last_sync_at", ""),
        "last_sync_status": prev_val.get("last_sync_status", ""),
        "last_sync_error": prev_val.get("last_sync_error", ""),
    }
    cfg = normalize_release_sync_config(merged)
    if row is None:
        db.add(SystemSetting(key=RELEASE_SYNC_SETTING_KEY, value=cfg, updated_by=updated_by))
    else:
        row.value = cfg
        row.updated_by = updated_by

    sec_row = (await db.execute(select(SystemSetting).where(SystemSetting.key == RELEASE_SYNC_SECRET_KEY))).scalar_one_or_none()
    sec_dict = sec_row.value if sec_row and isinstance(sec_row.value, dict) else {}
    prev_enc = str(sec_dict.get("encrypted_sso_password") or "")
    prev_ldap_enc = str(sec_dict.get("encrypted_ldap_bind_password") or "")
    new_pwd = raw.get("sso_password")
    if raw.get("clear_password"):
        enc_pwd = ""
    elif isinstance(new_pwd, str) and new_pwd != "":
        enc_pwd = secret_box.encrypt(new_pwd)
    else:
        enc_pwd = prev_enc
    new_ldap_pwd = raw.get("ldap_bind_password")
    if raw.get("clear_ldap_password"):
        enc_ldap_pwd = ""
    elif isinstance(new_ldap_pwd, str) and new_ldap_pwd != "":
        enc_ldap_pwd = secret_box.encrypt(new_ldap_pwd)
    else:
        enc_ldap_pwd = prev_ldap_enc
    new_sec_val = {"encrypted_sso_password": enc_pwd, "encrypted_ldap_bind_password": enc_ldap_pwd}
    if sec_row is None:
        db.add(SystemSetting(key=RELEASE_SYNC_SECRET_KEY, value=new_sec_val, updated_by=updated_by))
    else:
        sec_row.value = new_sec_val
        sec_row.updated_by = updated_by
    await db.commit()
    await record_audit(
        db, actor=updated_by, action="arch.release_sync.config", resource_type="setting",
        resource_id=RELEASE_SYNC_SETTING_KEY, detail={"enabled": cfg["enabled"], "schedule_weekday": cfg["schedule_weekday"], "schedule_time": cfg["schedule_time"]},
    )
    return public_release_sync_config({**cfg, "has_password": bool(enc_pwd), "has_ldap_password": bool(enc_ldap_pwd)})


async def _update_sync_runtime_status(db: AsyncSession, *, status: str, error: str = "") -> None:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == RELEASE_SYNC_SETTING_KEY))).scalar_one_or_none()
    base = dict(row.value) if row and isinstance(row.value, dict) else dict(DEFAULT_RELEASE_SYNC_CONFIG)
    base["last_sync_at"] = _utcnow().isoformat()
    base["last_sync_status"] = status
    base["last_sync_error"] = error[:500]
    if row is None:
        db.add(SystemSetting(key=RELEASE_SYNC_SETTING_KEY, value=base, updated_by="scheduler"))
    else:
        row.value = base
        row.updated_by = "scheduler"


def lookup_owner_in_ldap_sync(
    ldap_cfg: dict[str, Any],
    *,
    bind_username: str,
    bind_password: str,
    chinese_name: str,
    department_keyword: str = "",
) -> dict[str, Any]:
    """Query LDAP by Chinese displayName/cn and optionally disambiguate via department keyword."""
    import ldap3
    from ldap3.utils.conv import escape_filter_chars

    name = str(chinese_name or "").strip()
    if not name:
        return {"ok": False, "status": "invalid", "match": None, "candidates": [], "detail": "姓名不能为空"}
    uri = str(ldap_cfg.get("uri") or "").strip()
    base_dn = str(ldap_cfg.get("base_dn") or "").strip()
    template = str(ldap_cfg.get("bind_dn_template") or "").strip()
    if not uri or not base_dn or not template:
        return {"ok": False, "status": "unconfigured", "match": None, "candidates": [], "detail": "LDAP uri/base_dn/bind_dn_template 未配置完整"}
    if not bind_username or not bind_password:
        return {"ok": False, "status": "unconfigured", "match": None, "candidates": [], "detail": "缺少用于查询 LDAP 的账号或密码"}
    if uri.startswith("ldap://") and not ldap_cfg.get("allow_insecure") and not ldap_cfg.get("start_tls"):
        return {"ok": False, "status": "unconfigured", "match": None, "candidates": [], "detail": "明文 ldap:// 未开启 start_tls 或 allow_insecure"}

    bind_dn = template.replace("{username}", ldap3.utils.dn.escape_rdn(bind_username))
    server = ldap3.Server(uri, connect_timeout=5)
    conn = ldap3.Connection(server, user=bind_dn, password=bind_password, auto_bind=False)
    try:
        conn.open()
        if ldap_cfg.get("start_tls"):
            conn.start_tls()
        if not conn.bind():
            return {"ok": False, "status": "error", "match": None, "candidates": [], "detail": "LDAP bind 鉴权失败"}
        escaped = escape_filter_chars(name)
        flt = f"(|(displayName={escaped})(cn={escaped}))"
        conn.search(
            search_base=base_dn,
            search_filter=flt,
            attributes=["mail", "sAMAccountName", "uid", "displayName", "cn", "department"],
            size_limit=20,
        )
        candidates: list[dict[str, str]] = []
        for entry in conn.entries:
            def _first(attr: str) -> str:
                try:
                    v = getattr(entry, attr).value
                except Exception:  # noqa: BLE001
                    return ""
                if isinstance(v, list):
                    return str(v[0] or "").strip() if v else ""
                return str(v or "").strip()

            candidates.append({
                "name": _first("displayName") or _first("cn") or name,
                "email": _first("mail"),
                "username": _first("sAMAccountName") or _first("uid"),
                "department": _first("department"),
            })
        if not candidates:
            return {"ok": False, "status": "not_found", "match": None, "candidates": [], "detail": f"LDAP 未找到姓名: {name}"}
        picked = candidates
        if len(candidates) > 1 and department_keyword.strip():
            kw = department_keyword.strip().casefold()
            filtered = [c for c in candidates if kw in (c.get("department") or "").casefold()]
            if filtered:
                picked = filtered
        if len(picked) > 1:
            return {"ok": False, "status": "ambiguous", "match": None, "candidates": picked, "detail": f"LDAP 命中 {len(picked)} 个同名人员，请配置部门关键字或通讯录覆盖"}
        hit = picked[0]
        if not hit.get("email"):
            return {"ok": False, "status": "not_found", "match": hit, "candidates": picked, "detail": f"LDAP 命中账号但缺少 mail 属性: {name}"}
        return {"ok": True, "status": "matched", "match": hit, "candidates": picked, "detail": "LDAP 查询命中"}
    except Exception as exc:  # noqa: BLE001
        msg = f"{type(exc).__name__}: {str(exc)[:160]}"
        if bind_password:
            msg = msg.replace(bind_password, "***")
        return {"ok": False, "status": "error", "match": None, "candidates": [], "detail": msg}
    finally:
        try:
            conn.unbind()
        except Exception:  # noqa: BLE001
            pass


async def test_ldap_owner_lookup(
    db: AsyncSession,
    *,
    settings: Any,
    secret_box: SecretBox,
    name: str,
    department_keyword: str | None = None,
    ldap_lookup_fn: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    cfg = await load_release_sync_config(db, secret_box, include_secret=True)
    ldap_cfg = await load_ldap_config(db, settings)
    bind_user = str(cfg.get("ldap_bind_username") or cfg.get("sso_username") or "").strip()
    bind_pwd = str(cfg.get("ldap_bind_password") or cfg.get("sso_password") or "")
    dept_kw = cfg.get("ldap_department_keyword", "") if department_keyword is None else department_keyword
    fn = ldap_lookup_fn or lookup_owner_in_ldap_sync
    return await asyncio.to_thread(
        fn, ldap_cfg, bind_username=bind_user, bind_password=bind_pwd, chinese_name=name, department_keyword=dept_kw
    )


async def resolve_owners_for_task(
    db: AsyncSession,
    *,
    owner_names: list[str],
    cfg: dict[str, Any],
    settings: Any,
    ldap_lookup_fn: Callable[..., dict[str, Any]] | None = None,
    ldap_cfg: dict[str, Any] | None = None,
    ldap_cache: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """3-tier resolution: 1) owner_directory override -> 2) LDAP lookup -> 3) missing list."""
    dir_map = {str(item.get("name") or "").strip().casefold(): item for item in (cfg.get("owner_directory") or []) if item.get("name")}
    resolved_ldap_cfg = ldap_cfg if ldap_cfg is not None else await load_ldap_config(db, settings)
    bind_user = str(cfg.get("ldap_bind_username") or cfg.get("sso_username") or "").strip()
    bind_pwd = str(cfg.get("ldap_bind_password") or cfg.get("sso_password") or "")
    dept_kw = str(cfg.get("ldap_department_keyword") or "").strip()
    fn = ldap_lookup_fn or lookup_owner_in_ldap_sync

    emails: list[str] = []
    usernames: list[str] = []
    missing: list[str] = []
    seen_e: set[str] = set()
    seen_u: set[str] = set()

    def _add(email: str, uname: str) -> None:
        if email and email.casefold() not in seen_e:
            seen_e.add(email.casefold())
            emails.append(email)
        if uname and uname.casefold() not in seen_u:
            seen_u.add(uname.casefold())
            usernames.append(uname)

    for raw_name in owner_names:
        key = raw_name.strip().casefold()
        if not key:
            continue
        ov = dir_map.get(key)
        if ov and ov.get("email"):
            _add(str(ov["email"]).strip(), str(ov.get("username") or "").strip())
            continue
        if ldap_cache is not None and key in ldap_cache:
            res = ldap_cache[key]
        else:
            res = await asyncio.to_thread(
                fn, resolved_ldap_cfg, bind_username=bind_user, bind_password=bind_pwd, chinese_name=raw_name, department_keyword=dept_kw
            )
            if ldap_cache is not None:
                ldap_cache[key] = res
        hit = res.get("match") if res.get("ok") else None
        if isinstance(hit, dict) and hit.get("email"):
            _add(str(hit["email"]).strip(), str(hit.get("username") or (ov or {}).get("username") or "").strip())
        else:
            if ov and ov.get("username"):
                _add("", str(ov["username"]).strip())
            missing.append(raw_name)
    return {"emails": emails, "usernames": usernames, "missing": missing}


def _fallback_llm_analysis(items: list[dict[str, Any]], *, reason: str = "待人工评估") -> dict[str, Any]:
    parts: list[str] = []
    for it in items:
        txt = str(it.get("change_summary") or it.get("req_name") or "").strip()
        if txt and txt not in parts:
            parts.append(txt)
    joined = "；".join(parts)[:200] or "本周存在发版计划，请开发负责人确认是否影响部署拓扑。"
    return {
        "change_summary": joined,
        "impact_level": "unknown",
        "impact_reasons": [reason],
        "suggested_checks": ["核对本周新增/调整的应用节点、端口或中间件依赖"],
    }


def _strip_json_fence(raw: str) -> str:
    s = raw.strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s, flags=re.IGNORECASE)
        s = re.sub(r"\s*```$", "", s)
    return s.strip()


async def analyze_release_changes_with_llm(
    *,
    system_name: str,
    items: list[dict[str, Any]],
    llm_client: Any,
    db: AsyncSession,
    settings: Any,
    secret_box: SecretBox,
    llm_profiles: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Summarize P/Q/S/A fields into structured JSON via platform LLM; always fail-open."""
    if llm_client is None:
        return _fallback_llm_analysis(items)
    try:
        profiles = llm_profiles if llm_profiles is not None else await load_llm_profiles(db, settings, secret_box)
        chosen = next(
            (profiles[k] for k in ("fast", "reasoning") if isinstance(profiles.get(k), dict) and profiles[k].get("base_url") and profiles[k].get("model")),
            None,
        )
        if not chosen:
            return _fallback_llm_analysis(items)
        run_profile = {**chosen, "temperature": 0.1, "timeout_seconds": min(int(chosen.get("timeout_seconds") or 30), 20)}
        compact_items = [
            {
                "req_name": it.get("req_name", ""),
                "change_summary": it.get("change_summary", ""),
                "dev_points": it.get("dev_points", ""),
                "modules_dp": it.get("modules_dp", ""),
                "release_date": it.get("release_date", ""),
            }
            for it in items[:20]
        ]
        messages = [
            {
                "role": "system",
                "content": (
                    "你是资深生产架构师。请根据某业务系统本周 发版变更明细 JSON，判断变更内容及对生产部署架构拓扑的影响。\n"
                    "只输出严格 JSON（不要 markdown 说明），格式：\n"
                    '{"change_summary":"100~200字中文变更总结","impact_level":"high|medium|low",'
                    '"impact_reasons":["架构影响点1"],"suggested_checks":["核对建议1"]}\n'
                    "规则：若涉及新增容器/应用模块/DP/端口/中间件/外部系统/跨区部署，impact_level 判为 high 或 medium；仅纯文案或内部缺陷修复判 low。"
                ),
            },
            {"role": "user", "content": json.dumps({"system_name": system_name, "items": compact_items}, ensure_ascii=False)},
        ]
        raw_text = await complete_text_with_llm(llm_client, run_profile, messages, timeout_seconds=22.0)
        parsed = extract_json_object(_strip_json_fence(raw_text))
        if not isinstance(parsed, dict):
            return _fallback_llm_analysis(items)
        lvl = str(parsed.get("impact_level") or "unknown").strip().lower()
        if lvl not in {"high", "medium", "low"}:
            lvl = "unknown"
        summary = str(parsed.get("change_summary") or "").strip()[:500]
        if not summary:
            return _fallback_llm_analysis(items)
        reasons = [str(x).strip()[:160] for x in (parsed.get("impact_reasons") or []) if str(x).strip()][:6]
        checks = [str(x).strip()[:160] for x in (parsed.get("suggested_checks") or []) if str(x).strip()][:6]
        return {"change_summary": summary, "impact_level": lvl, "impact_reasons": reasons, "suggested_checks": checks}
    except Exception as exc:  # noqa: BLE001
        logger.info("Release LLM analysis failed-open: %s", type(exc).__name__)
        return _fallback_llm_analysis(items)


async def match_arch_system(
    db: AsyncSession,
    *,
    excel_system_name: str,
    existing_system_id: str | None = None,
    systems: list[ArchSystem] | None = None,
) -> tuple[ArchSystem | None, list[ArchSystem]]:
    all_systems = list(systems) if systems is not None else list((await db.execute(select(ArchSystem).order_by(ArchSystem.name.asc()))).scalars().all())
    if existing_system_id:
        hit = next((s for s in all_systems if s.id == existing_system_id), None)
        if hit is not None:
            return hit, all_systems
    norm = normalize_system_name(excel_system_name)
    if not norm:
        return None, all_systems
    for s in all_systems:
        if normalize_system_name(s.name) == norm or normalize_system_name(s.code) == norm:
            return s, all_systems
    for s in all_systems:
        for alias in s.aliases or []:
            if normalize_system_name(alias) == norm:
                return s, all_systems
    return None, all_systems


def build_release_entry_url(base_url: str, task_id: str) -> str:
    prefix = (base_url or "").rstrip("/")
    return f"{prefix}/architecture/release-entry?task_id={quote(str(task_id), safe='')}"


_IMPACT_LABEL = {"high": "高影响（需重点核对拓扑）", "medium": "中影响（建议核对节点/依赖）", "low": "低影响（常规确认）", "unknown": "待人工评估"}


def render_release_task_email(task: ArchReleaseTask, *, entry_url: str, matched_system: ArchSystem | None) -> tuple[str, str, str]:
    impact_txt = _IMPACT_LABEL.get(task.llm_impact_level, "待人工评估")
    subject = sanitize_header_text(f"[部署架构确认] {task.excel_system_name} 本周发版（{task.release_date or task.week_key}）")
    items = task.raw_items_json or []
    req_lines_txt = "\n".join(
        f"  - [{it.get('req_code') or '-'}] {it.get('req_name') or ''}（模块/DP: {it.get('modules_dp') or '未填'}）"
        for it in items[:15]
    )
    reasons_html = "".join(f"<li>{html.escape(str(r))}</li>" for r in (task.llm_reasons_json or []))
    checks_html = "".join(f"<li>{html.escape(str(c))}</li>" for c in (task.llm_suggested_checks_json or []))
    req_rows_html = "".join(
        f"<tr><td style='padding:6px 8px;border:1px solid #e2e8f0'>{html.escape(str(it.get('req_code') or '-'))}</td>"
        f"<td style='padding:6px 8px;border:1px solid #e2e8f0'>{html.escape(str(it.get('req_name') or ''))}</td>"
        f"<td style='padding:6px 8px;border:1px solid #e2e8f0'>{html.escape(str(it.get('modules_dp') or '-'))}</td>"
        f"<td style='padding:6px 8px;border:1px solid #e2e8f0'>{html.escape(str(it.get('release_date') or ''))}</td></tr>"
        for it in items[:15]
    )
    sys_hint = f"已匹配架构系统：{matched_system.name}（{matched_system.code}）" if matched_system else "尚未在架构部署台建立或关联拓扑图，请点击下方链接创建或关联"
    text_body = (
        f"系统：{task.excel_system_name}\n"
        f"周次：{task.week_key} | 计划发版日：{task.release_date}\n"
        f"开发负责人：{', '.join(task.owner_names or [])}\n"
        f"拓扑状态：{sys_hint}\n"
        f"架构影响评估：{impact_txt}\n"
        f"变更摘要：{task.llm_summary}\n"
        f"涉及需求：\n{req_lines_txt}\n\n"
        f"请打开链接确认是否需要更新生产部署拓扑图：\n{entry_url}\n"
    )
    html_body = (
        "<div style='font-family:-apple-system,BlinkMacSystemFont,sans-serif;max-width:720px;margin:0 auto;padding:20px;color:#0f172a'>"
        f"<h2 style='margin:0 0 12px'>本周发版部署架构确认提醒 — {html.escape(task.excel_system_name)}</h2>"
        f"<p style='color:#475569;margin:0 0 16px'>周期：<b>{html.escape(task.week_key)}</b> · 计划发版日期：<b>{html.escape(task.release_date)}</b> · 影响评估：<b>{html.escape(impact_txt)}</b></p>"
        f"<div style='background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 14px;margin-bottom:14px'>"
        f"<div><b>开发负责人：</b>{html.escape(', '.join(task.owner_names or []) or '-')}</div>"
        f"<div style='margin-top:4px'><b>拓扑匹配状态：</b>{html.escape(sys_hint)}</div>"
        f"<div style='margin-top:8px'><b>变更内容分析：</b><br/>{html.escape(task.llm_summary)}</div>"
        f"{f'<ul style=\"margin:8px 0 0 18px\">{reasons_html}</ul>' if reasons_html else ''}"
        f"{f'<div style=\"margin-top:8px\"><b>核对建议：</b><ul style=\"margin:4px 0 0 18px\">{checks_html}</ul></div>' if checks_html else ''}"
        "</div>"
        "<table style='width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px'>"
        "<thead><tr style='background:#f1f5f9'><th style='padding:6px 8px;border:1px solid #e2e8f0;text-align:left'>需求编号</th>"
        "<th style='padding:6px 8px;border:1px solid #e2e8f0;text-align:left'>需求名称</th>"
        "<th style='padding:6px 8px;border:1px solid #e2e8f0;text-align:left'>涉及模块及DP</th>"
        "<th style='padding:6px 8px;border:1px solid #e2e8f0;text-align:left'>发版时间</th></tr></thead>"
        f"<tbody>{req_rows_html}</tbody></table>"
        f"<p><a href='{html.escape(entry_url, quote=True)}' style='display:inline-block;background:#0284c7;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600'>前往确认 / 更新部署拓扑图</a></p>"
        f"<p style='font-size:12px;color:#64748b'>直达链接：{html.escape(entry_url)}</p>"
        "</div>"
    )
    return subject, html_body, text_body


async def send_admin_alert_email(
    db: AsyncSession,
    *,
    settings: Any,
    secret_box: SecretBox,
    cfg: dict[str, Any],
    subject: str,
    detail: str,
    custom_sender: Callable[..., Any] | None = None,
) -> bool:
    recipients = normalize_email_list(cfg.get("admin_alert_emails") or [], field_name="管理员告警邮箱")
    if not recipients:
        return False
    smtp_cfg = await load_smtp_config(db, settings, secret_box)
    if not smtp_cfg.get("configured") and custom_sender is None:
        return False
    try:
        await send_email_async(
            smtp_cfg,
            to_emails=recipients,
            subject=sanitize_header_text(subject, max_len=200),
            text_body=detail,
            html_body=f"<div style='font-family:sans-serif;padding:16px'><h3>{html.escape(subject)}</h3><pre style='white-space:pre-wrap'>{html.escape(detail)}</pre></div>",
            custom_sender=custom_sender,
        )
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("Admin alert email failed: %s", type(exc).__name__)
        return False


def is_task_owner(task: ArchReleaseTask, principal: Principal | None) -> bool:
    if principal is None:
        return False
    uname = principal.username.strip().casefold()
    dname = principal.display_name.strip().casefold()
    if uname and uname in {str(x).strip().casefold() for x in (task.owner_usernames or [])}:
        return True
    owner_set = {str(x).strip().casefold() for x in (task.owner_names or [])}
    return bool((uname and uname in owner_set) or (dname and dname in owner_set))


def can_view_release_task(task: ArchReleaseTask, *, system: ArchSystem | None, principal: Principal) -> bool:
    return (
        principal.is_admin or "arch:manage" in principal.permissions
        or is_task_owner(task, principal)
        or (system is not None and can_view_system_in_list(system, principal))
    )


def serialize_release_task(
    task: ArchReleaseTask,
    *,
    system: ArchSystem | None = None,
    principal: Principal | None = None,
) -> dict[str, Any]:
    return {
        "id": task.id,
        "batch_id": task.batch_id,
        "week_key": task.week_key,
        "excel_system_name": task.excel_system_name,
        "normalized_system_name": task.normalized_system_name,
        "matched_system_id": task.matched_system_id,
        "matched_system": {
            "id": system.id,
            "code": system.code,
            "name": system.name,
            "published_version": system.published_version,
        } if system else None,
        "match_source": task.match_source,
        "release_date": task.release_date,
        "owner_names": list(task.owner_names or []),
        "owner_emails": list(task.owner_emails or []),
        "owner_usernames": list(task.owner_usernames or []),
        "raw_items": list(task.raw_items_json or []),
        "item_count": len(task.raw_items_json or []),
        "llm_summary": task.llm_summary,
        "llm_impact_level": task.llm_impact_level,
        "llm_reasons": list(task.llm_reasons_json or []),
        "llm_suggested_checks": list(task.llm_suggested_checks_json or []),
        "status": task.status,
        "mail_status": task.mail_status,
        "mail_sent_at": task.mail_sent_at.isoformat() if task.mail_sent_at else "",
        "mail_error": task.mail_error,
        "confirmed_by": task.confirmed_by,
        "confirmed_at": task.confirmed_at.isoformat() if task.confirmed_at else "",
        "confirm_note": task.confirm_note,
        "published_version_no": task.published_version_no,
        "is_task_owner": is_task_owner(task, principal),
        "created_at": task.created_at.isoformat() if task.created_at else "",
        "updated_at": task.updated_at.isoformat() if task.updated_at else "",
    }


def serialize_release_batch(b: ArchReleaseBatch) -> dict[str, Any]:
    return {
        "id": b.id,
        "week_key": b.week_key,
        "week_start": b.week_start,
        "week_end": b.week_end,
        "source": b.source,
        "file_name": b.file_name,
        "file_sha256": b.file_sha256,
        "sheet_name": b.sheet_name,
        "total_rows": b.total_rows,
        "matched_system_count": b.matched_system_count,
        "mail_sent_count": b.mail_sent_count,
        "status": b.status,
        "error_code": b.error_code,
        "error_message": b.error_message,
        "triggered_by": b.triggered_by,
        "created_at": b.created_at.isoformat() if b.created_at else "",
        "finished_at": b.finished_at.isoformat() if b.finished_at else "",
    }


async def _send_task_mail_internal(
    db: AsyncSession,
    *,
    task: ArchReleaseTask,
    matched_system: ArchSystem | None,
    cfg: dict[str, Any],
    settings: Any,
    secret_box: SecretBox,
    custom_sender: Callable[..., Any] | None = None,
    fallback_base_url: str | None = None,
    force: bool = False,
) -> bool:
    if not force and task.mail_status == "sent":
        return False
    emails = [e for e in (task.owner_emails or []) if str(e).strip()]
    if not emails:
        task.mail_status = "missing_email"
        task.mail_error = "未能解析出开发负责人邮箱"
        await send_admin_alert_email(
            db, settings=settings, secret_box=secret_box, cfg=cfg,
            subject=f"[发版同步告警] 系统 {task.excel_system_name} 缺少开发负责人邮箱",
            detail=f"周次：{task.week_key}\n系统：{task.excel_system_name}\nExcel 负责人：{', '.join(task.owner_names or [])}\n请在设置中心通讯录补齐邮箱映射。",
            custom_sender=custom_sender,
        )
        return False
    smtp_cfg = await load_smtp_config(db, settings, secret_box)
    if not smtp_cfg.get("configured") and custom_sender is None:
        task.mail_status = "failed"
        task.mail_error = "尚未配置 SMTP 发信服务器"
        return False
    base_url = resolve_platform_base_url(
        config_url=cfg.get("platform_public_url"), settings=settings, fallback_base_url=fallback_base_url
    )
    entry_url = build_release_entry_url(base_url, task.id)
    subject, html_body, text_body = render_release_task_email(task, entry_url=entry_url, matched_system=matched_system)
    try:
        await send_email_async(
            smtp_cfg, to_emails=emails, subject=subject, html_body=html_body, text_body=text_body, custom_sender=custom_sender
        )
        task.mail_status = "sent"
        task.mail_sent_at = _utcnow()
        task.mail_error = ""
        return True
    except Exception as exc:  # noqa: BLE001
        task.mail_status = "failed"
        task.mail_error = str(exc)[:300]
        return False


def _add_collaborators_if_missing(sys_obj: ArchSystem | None, usernames: list[str]) -> None:
    if sys_obj is None or not usernames:
        return
    collabs = list(sys_obj.collaborators or [])
    seen = {c.casefold() for c in collabs}
    owner_cf = (sys_obj.owner_username or "").casefold()
    changed = False
    for u in usernames:
        clean = str(u).strip()
        if clean and clean.casefold() != owner_cf and clean.casefold() not in seen:
            collabs.append(clean)
            seen.add(clean.casefold())
            changed = True
    if changed:
        sys_obj.collaborators = collabs


async def run_release_sync_from_bytes(
    db: AsyncSession,
    *,
    content: bytes,
    file_name: str,
    source: str,
    scheduled_batch: ArchReleaseBatch | None = None,
    triggered_by: str,
    settings: Any,
    secret_box: SecretBox,
    llm_client: Any = None,
    custom_sender: Callable[..., Any] | None = None,
    ldap_lookup_fn: Callable[..., dict[str, Any]] | None = None,
    target_date: date | str | None = None,
    dry_run: bool = False,
    send_mail: bool = True,
    fallback_base_url: str | None = None,
) -> dict[str, Any]:
    cfg = await load_release_sync_config(db, secret_box, include_secret=True)
    parsed = parse_release_workbook(
        content,
        sheet_name=cfg["sheet_name"],
        target_date=target_date,
        excluded_statuses=cfg["excluded_statuses"],
        tz_name=cfg["timezone"],
    )
    all_systems = list((await db.execute(select(ArchSystem).order_by(ArchSystem.name.asc()))).scalars().all())
    ldap_cfg = await load_ldap_config(db, settings)
    ldap_cache: dict[str, dict[str, Any]] = {}
    llm_profiles = await load_llm_profiles(db, settings, secret_box) if llm_client is not None else None
    if dry_run:
        preview_tasks: list[dict[str, Any]] = []
        for entry in parsed["systems"]:
            matched_sys, _ = await match_arch_system(db, excel_system_name=entry["excel_system_name"], systems=all_systems)
            owners = await resolve_owners_for_task(
                db, owner_names=entry["owner_names"], cfg=cfg, settings=settings,
                ldap_lookup_fn=ldap_lookup_fn, ldap_cfg=ldap_cfg, ldap_cache=ldap_cache,
            )
            llm_res = await analyze_release_changes_with_llm(
                system_name=entry["excel_system_name"], items=entry["items"], llm_client=llm_client,
                db=db, settings=settings, secret_box=secret_box, llm_profiles=llm_profiles,
            )
            preview_tasks.append({
                "excel_system_name": entry["excel_system_name"],
                "release_date": entry["release_date"],
                "matched_system": {"id": matched_sys.id, "code": matched_sys.code, "name": matched_sys.name} if matched_sys else None,
                "owner_names": entry["owner_names"],
                "owner_emails": owners["emails"],
                "owner_usernames": owners["usernames"],
                "missing_owners": owners["missing"],
                "item_count": len(entry["items"]),
                "llm_summary": llm_res["change_summary"],
                "llm_impact_level": llm_res["impact_level"],
            })
        return {"ok": True, "dry_run": True, **{k: v for k, v in parsed.items() if k != "systems"}, "tasks": preview_tasks}

    batch = scheduled_batch or ArchReleaseBatch(
        week_key=parsed["week_key"], week_start=parsed["week_start"], week_end=parsed["week_end"],
        source=source, status="running", triggered_by=triggered_by,
    )
    batch.file_name = file_name[:255]
    batch.file_sha256 = parsed["file_sha256"]
    batch.sheet_name = parsed["sheet_name"]
    batch.total_rows = parsed["total_rows"]
    db.add(batch)
    await db.flush()

    matched_cnt = 0
    sent_cnt = 0
    prepared: list[tuple[ArchReleaseTask, ArchSystem | None]] = []
    for entry in parsed["systems"]:
        existing = (
            await db.execute(
                select(ArchReleaseTask).where(
                    ArchReleaseTask.week_key == parsed["week_key"],
                    ArchReleaseTask.normalized_system_name == entry["normalized_system_name"],
                )
            )
        ).scalar_one_or_none()

        matched_sys, _ = await match_arch_system(
            db, excel_system_name=entry["excel_system_name"],
            existing_system_id=existing.matched_system_id if existing else None,
            systems=all_systems,
        )
        if matched_sys is not None:
            matched_cnt += 1

        owners = await resolve_owners_for_task(
            db, owner_names=entry["owner_names"], cfg=cfg, settings=settings,
            ldap_lookup_fn=ldap_lookup_fn, ldap_cfg=ldap_cfg, ldap_cache=ldap_cache,
        )
        _add_collaborators_if_missing(matched_sys, owners["usernames"])

        reuse_llm = bool(existing and existing.items_digest == entry["items_digest"] and existing.llm_summary)
        llm_res = {
            "change_summary": existing.llm_summary,
            "impact_level": existing.llm_impact_level,
            "impact_reasons": existing.llm_reasons_json or [],
            "suggested_checks": existing.llm_suggested_checks_json or [],
        } if reuse_llm else await analyze_release_changes_with_llm(
            system_name=entry["excel_system_name"], items=entry["items"], llm_client=llm_client,
            db=db, settings=settings, secret_box=secret_box, llm_profiles=llm_profiles,
        )

        if existing is None:
            task = ArchReleaseTask(
                batch_id=batch.id, week_key=parsed["week_key"], excel_system_name=entry["excel_system_name"],
                normalized_system_name=entry["normalized_system_name"],
                matched_system_id=matched_sys.id if matched_sys else None,
                match_source="auto" if matched_sys else "",
                release_date=entry["release_date"], owner_names=entry["owner_names"],
                owner_emails=owners["emails"], owner_usernames=owners["usernames"],
                raw_items_json=entry["items"], items_digest=entry["items_digest"],
                llm_summary=llm_res["change_summary"], llm_impact_level=llm_res["impact_level"],
                llm_reasons_json=llm_res["impact_reasons"], llm_suggested_checks_json=llm_res["suggested_checks"],
                status="pending", mail_status="pending" if send_mail else "skipped",
            )
            db.add(task)
            await db.flush()
        else:
            task = existing
            task.batch_id = batch.id
            task.excel_system_name = entry["excel_system_name"]
            if matched_sys is not None and not task.matched_system_id:
                task.matched_system_id = matched_sys.id
                task.match_source = "auto"
            task.release_date = entry["release_date"]
            task.owner_names = entry["owner_names"]
            if owners["emails"]:
                task.owner_emails = owners["emails"]
            if owners["usernames"]:
                task.owner_usernames = owners["usernames"]
            task.raw_items_json = entry["items"]
            task.items_digest = entry["items_digest"]
            task.llm_summary = llm_res["change_summary"]
            task.llm_impact_level = llm_res["impact_level"]
            task.llm_reasons_json = llm_res["impact_reasons"]
            task.llm_suggested_checks_json = llm_res["suggested_checks"]

        prepared.append((task, matched_sys))

    # Resolve and validate the entire workbook before sending any notifications.
    await db.flush()
    task_results = []
    for task, matched_sys in prepared:
        if send_mail and task.status in ("pending", "in_update"):
            if await _send_task_mail_internal(
                db, task=task, matched_system=matched_sys, cfg=cfg, settings=settings,
                secret_box=secret_box, custom_sender=custom_sender, fallback_base_url=fallback_base_url,
            ):
                sent_cnt += 1
        task_results.append(serialize_release_task(task, system=matched_sys))

    batch.matched_system_count = matched_cnt
    batch.mail_sent_count = sent_cnt
    batch.status = "success"
    batch.finished_at = _utcnow()
    # record_audit commits the batch, its tasks and runtime status together.
    await _update_sync_runtime_status(db, status="success", error="")
    await record_audit(
        db, actor=triggered_by, action="arch.release_sync.run", resource_type="arch_release_batch",
        resource_id=batch.id, detail={"source": source, "week_key": batch.week_key, "tasks": len(task_results), "mail_sent": sent_cnt},
    )
    return {"ok": True, "dry_run": False, "batch": serialize_release_batch(batch), "tasks": task_results}


async def _fetch_workbook(
    cfg: dict[str, Any], settings: Any, wps_fetcher_fn: Callable[..., Any] | None,
) -> WpsFetchResult:
    fetch_cfg = WpsFetchConfig(
        doc_url=cfg["wps_doc_url"],
        sso_username=cfg["sso_username"],
        sso_password=str(cfg.get("sso_password") or ""),
        export_steps=cfg["export_steps"],
        ignore_https_errors=cfg["ignore_https_errors"],
        login_url_keywords=tuple(cfg.get("login_url_keywords") or ["/account/login"]),
        username_selector=cfg.get("username_selector", ""),
        password_selector=cfg.get("password_selector", ""),
        submit_selector=cfg.get("submit_selector", ""),
    )
    if wps_fetcher_fn is not None:
        return await wps_fetcher_fn(fetch_cfg)
    return await fetch_wps_workbook_async(
        fetch_cfg,
        fetcher_url=str(getattr(settings, "wps_fetcher_url", "") or ""),
        fetcher_token=str(getattr(settings, "wps_fetcher_token", "") or ""),
        request_timeout_seconds=int(getattr(settings, "wps_fetcher_timeout_seconds", 210) or 210),
        verify_tls=bool(getattr(settings, "wps_fetcher_verify_tls", True)),
    )


async def run_release_sync_from_wps(
    db: AsyncSession,
    *,
    source: str,
    triggered_by: str,
    settings: Any,
    secret_box: SecretBox,
    llm_client: Any = None,
    custom_sender: Callable[..., Any] | None = None,
    wps_fetcher_fn: Callable[..., Any] | None = None,
    ldap_lookup_fn: Callable[..., dict[str, Any]] | None = None,
    target_date: date | str | None = None,
    dry_run: bool = False,
    send_mail: bool = True,
    fallback_base_url: str | None = None,
) -> dict[str, Any]:
    cfg = await load_release_sync_config(db, secret_box, include_secret=True)
    win = compute_week_window(target_date, tz_name=cfg["timezone"])
    scheduled_batch = None
    if source == "wps_scheduled" and not dry_run:
        # Make the running marker visible to other workers before WPS/LLM/SMTP.
        # Workbook changes remain in a separate, rollbackable transaction.
        scheduled_batch = ArchReleaseBatch(
            week_key=win["week_key"], week_start=win["week_start"], week_end=win["week_end"],
            source=source, sheet_name=cfg["sheet_name"], status="running", triggered_by=triggered_by,
        )
        db.add(scheduled_batch)
        await db.commit()
    try:
        res = await _fetch_workbook(cfg, settings, wps_fetcher_fn)
        return await run_release_sync_from_bytes(
            db,
            scheduled_batch=scheduled_batch,
            content=res.content,
            file_name=res.file_name,
            source=source,
            triggered_by=triggered_by,
            settings=settings,
            secret_box=secret_box,
            llm_client=llm_client,
            custom_sender=custom_sender,
            ldap_lookup_fn=ldap_lookup_fn,
            target_date=target_date,
            dry_run=dry_run,
            send_mail=send_mail,
            fallback_base_url=fallback_base_url,
        )
    except Exception as exc:  # noqa: BLE001
        await db.rollback()
        err_code = exc.code if isinstance(exc, WpsFetchError) else type(exc).__name__
        err_msg = str(exc)
        if cfg.get("sso_password"):
            err_msg = err_msg.replace(str(cfg["sso_password"]), "***")
        err_msg = err_msg[:500]
        if not dry_run:
            batch = scheduled_batch or ArchReleaseBatch(
                week_key=win["week_key"], week_start=win["week_start"], week_end=win["week_end"],
                source=source, sheet_name=cfg["sheet_name"], triggered_by=triggered_by,
            )
            batch.status = "failed"
            batch.error_code = err_code[:64]
            batch.error_message = err_msg
            batch.finished_at = _utcnow()
            db.add(batch)
            await _update_sync_runtime_status(db, status="failed", error=err_msg)
            await db.commit()
            await send_admin_alert_email(
                db, settings=settings, secret_box=secret_box, cfg=cfg,
                subject=f"[发版同步失败告警] {win['week_key']} ({err_code})",
                detail=f"自动拉取/解析 发版计划文档失败，请登录设置中心排查或使用手工上传应急补跑。\n错误代码：{err_code}\n详情：{err_msg}",
                custom_sender=custom_sender,
            )
            return {"ok": False, "batch": serialize_release_batch(batch), "error_code": err_code, "error": err_msg}
        raise


async def test_wps_fetch_and_preview(
    db: AsyncSession,
    *,
    settings: Any,
    secret_box: SecretBox,
    wps_fetcher_fn: Callable[..., Any] | None = None,
) -> dict[str, Any]:
    cfg = await load_release_sync_config(db, secret_box, include_secret=True)
    res = await _fetch_workbook(cfg, settings, wps_fetcher_fn)
    parsed = parse_release_workbook(
        res.content, sheet_name=cfg["sheet_name"], excluded_statuses=cfg["excluded_statuses"], tz_name=cfg["timezone"]
    )
    return {
        "ok": True,
        "file_name": res.file_name,
        "file_sha256": res.sha256,
        "size": res.size,
        "logged_in": res.logged_in,
        "steps_log": res.steps_log,
        "sheet_name": parsed["sheet_name"],
        "week_key": parsed["week_key"],
        "week_start": parsed["week_start"],
        "week_end": parsed["week_end"],
        "total_rows": parsed["total_rows"],
        "matched_rows": parsed["matched_rows"],
        "system_count": len(parsed["systems"]),
        "systems_preview": [
            {"excel_system_name": s["excel_system_name"], "release_date": s["release_date"], "owner_names": s["owner_names"], "item_count": len(s["items"])}
            for s in parsed["systems"][:20]
        ],
    }


async def list_release_tasks(
    db: AsyncSession,
    *,
    week_key: str | None = None,
    status: str | None = None,
    system_id: str | None = None,
    unmatched_only: bool = False,
    principal: Principal | None = None,
) -> list[dict[str, Any]]:
    stmt = select(ArchReleaseTask).order_by(desc(ArchReleaseTask.week_key), ArchReleaseTask.release_date.asc(), ArchReleaseTask.excel_system_name.asc())
    if week_key:
        stmt = stmt.where(ArchReleaseTask.week_key == week_key.strip())
    if status:
        stmt = stmt.where(ArchReleaseTask.status == status.strip())
    if system_id:
        stmt = stmt.where(ArchReleaseTask.matched_system_id == system_id.strip())
    if unmatched_only:
        stmt = stmt.where(ArchReleaseTask.matched_system_id.is_(None))
    tasks = (await db.execute(stmt)).scalars().all()
    sys_ids = {t.matched_system_id for t in tasks if t.matched_system_id}
    sys_map: dict[str, ArchSystem] = {}
    if sys_ids:
        rows = (await db.execute(select(ArchSystem).where(ArchSystem.id.in_(sys_ids)))).scalars().all()
        sys_map = {s.id: s for s in rows}
    result = []
    for task in tasks:
        system = sys_map.get(task.matched_system_id or "")
        if principal is None or can_view_release_task(task, system=system, principal=principal):
            result.append(serialize_release_task(task, system=system, principal=principal))
    return result


async def get_release_task_detail(db: AsyncSession, *, task_id: str, principal: Principal) -> dict[str, Any]:
    task = (await db.execute(select(ArchReleaseTask).where(ArchReleaseTask.id == task_id))).scalar_one_or_none()
    if task is None:
        raise LookupError(f"发版确认任务不存在: {task_id}")
    matched_sys, all_systems = await match_arch_system(
        db, excel_system_name=task.excel_system_name, existing_system_id=task.matched_system_id
    )
    if not can_view_release_task(task, system=matched_sys, principal=principal):
        raise PermissionError("无权查看该发版确认任务")
    if matched_sys is not None and task.matched_system_id != matched_sys.id:
        task.matched_system_id = matched_sys.id
        task.match_source = task.match_source or "auto"
        await db.commit()
    owner_flag = is_task_owner(task, principal)
    can_manage = principal.is_admin or "arch:manage" in principal.permissions
    can_bind = can_manage or ("arch:edit" in principal.permissions) or owner_flag
    can_confirm = can_manage or owner_flag or (
        matched_sys is not None and (principal.username == matched_sys.owner_username or principal.username in (matched_sys.collaborators or []))
    )
    detail = serialize_release_task(task, system=matched_sys, principal=principal)
    if not can_bind and detail["matched_system"]:
        detail["matched_system"].pop("published_version", None)
    return {
        "task": detail,
        "can_bind_or_create": can_bind,
        "can_confirm": can_confirm,
        "candidate_systems": [
            {
                "id": s.id, "code": s.code, "name": s.name,
                **({"aliases": list(s.aliases or []), "published_version": s.published_version} if can_bind else {}),
            }
            for s in all_systems
        ],
    }


async def bind_or_create_system_for_task(
    db: AsyncSession,
    *,
    task_id: str,
    action: str,
    system_id: str | None = None,
    code: str | None = None,
    name: str | None = None,
    description: str = "",
    principal: Principal,
) -> dict[str, Any]:
    task = (await db.execute(select(ArchReleaseTask).where(ArchReleaseTask.id == task_id))).scalar_one_or_none()
    if task is None:
        raise LookupError(f"发版确认任务不存在: {task_id}")
    if not (principal.is_admin or principal.has_any_perm("arch:edit", "arch:manage") or is_task_owner(task, principal)):
        raise PermissionError("仅发版负责人、架构编辑或管理员可创建/关联系统")

    if action == "create":
        clean_code = str(code or "").strip().lower()
        clean_name = str(name or task.excel_system_name).strip()
        if not _CODE_RE.match(clean_code):
            raise ValueError("系统编码需为 2~63 位小写字母/数字/短横线/下划线（以字母或数字开头）")
        if not clean_name:
            raise ValueError("系统名称不能为空")
        dup = (await db.execute(select(ArchSystem).where(ArchSystem.code == clean_code))).scalar_one_or_none()
        if dup is not None:
            raise ValueError(f"系统编码已存在: {clean_code}")
        aliases = [task.excel_system_name] if normalize_system_name(clean_name) != normalize_system_name(task.excel_system_name) else []
        collabs = [u for u in (task.owner_usernames or []) if u and u.casefold() != principal.username.casefold()]
        sys_obj = ArchSystem(
            code=clean_code, name=clean_name, description=description.strip(),
            owner_username=principal.username, collaborators=collabs, aliases=aliases,
            draft_graph={"nodes": [], "edges": []},
        )
        db.add(sys_obj)
        await db.flush()
        task.matched_system_id = sys_obj.id
        task.match_source = "created"
        await db.commit()
        await record_audit(
            db, actor=principal.username, action="arch.release_task.create_system",
            resource_type="arch_release_task", resource_id=task.id, detail={"system_id": sys_obj.id, "code": clean_code},
        )
    elif action == "bind":
        sys_obj = (await db.execute(select(ArchSystem).where(ArchSystem.id == str(system_id or "").strip()))).scalar_one_or_none()
        if sys_obj is None:
            raise LookupError("目标业务系统不存在")
        is_sys_member = (
            principal.is_admin
            or "arch:manage" in principal.permissions
            or principal.username == sys_obj.owner_username
            or principal.username in (sys_obj.collaborators or [])
        )
        if not is_sys_member:
            raise PermissionError("安全红线：无权将发版任务绑定到非本人维护的既有业务系统")
        aliases = list(sys_obj.aliases or [])
        if normalize_system_name(sys_obj.name) != task.normalized_system_name and not any(
            normalize_system_name(a) == task.normalized_system_name for a in aliases
        ):
            aliases.append(task.excel_system_name)
            sys_obj.aliases = aliases
        if is_task_owner(task, principal):
            _add_collaborators_if_missing(sys_obj, [principal.username])
        _add_collaborators_if_missing(sys_obj, list(task.owner_usernames or []))
        task.matched_system_id = sys_obj.id
        task.match_source = "bound"
        await db.commit()
        await record_audit(
            db, actor=principal.username, action="arch.release_task.bind_system",
            resource_type="arch_release_task", resource_id=task.id, detail={"system_id": sys_obj.id, "alias": task.excel_system_name},
        )
    else:
        raise ValueError("action 必须为 create 或 bind")
    return await get_release_task_detail(db, task_id=task.id, principal=principal)


async def confirm_release_task(
    db: AsyncSession,
    *,
    task_id: str,
    action: str,
    note: str = "",
    principal: Principal,
) -> dict[str, Any]:
    if action not in ("in_update", "confirmed_no_change"):
        raise ValueError("action 必须为 in_update 或 confirmed_no_change")
    task = (await db.execute(select(ArchReleaseTask).where(ArchReleaseTask.id == task_id))).scalar_one_or_none()
    if task is None:
        raise LookupError(f"发版确认任务不存在: {task_id}")
    sys_obj = None
    if task.matched_system_id:
        sys_obj = (await db.execute(select(ArchSystem).where(ArchSystem.id == task.matched_system_id))).scalar_one_or_none()
    is_member = sys_obj is not None and (principal.username == sys_obj.owner_username or principal.username in (sys_obj.collaborators or []))
    if not (principal.is_admin or "arch:manage" in principal.permissions or is_task_owner(task, principal) or is_member):
        raise PermissionError("仅发版负责人、系统维护者或管理员可确认此发版任务")

    if action == "in_update":
        if is_task_owner(task, principal) and sys_obj is not None:
            _add_collaborators_if_missing(sys_obj, [principal.username])
        task.status = "in_update"
        task.confirm_note = note.strip()[:500]
    else:
        task.status = "confirmed_no_change"
        task.confirmed_by = principal.username
        task.confirmed_at = _utcnow()
        task.confirm_note = note.strip()[:500]
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="arch.release_task.confirm",
        resource_type="arch_release_task", resource_id=task.id, detail={"action": action, "status": task.status},
    )
    return serialize_release_task(task, system=sys_obj, principal=principal)


async def remind_release_task(
    db: AsyncSession,
    *,
    task_id: str,
    settings: Any,
    secret_box: SecretBox,
    custom_sender: Callable[..., Any] | None = None,
    fallback_base_url: str | None = None,
    principal: Principal,
) -> dict[str, Any]:
    task = (await db.execute(select(ArchReleaseTask).where(ArchReleaseTask.id == task_id))).scalar_one_or_none()
    if task is None:
        raise LookupError(f"发版确认任务不存在: {task_id}")
    cfg = await load_release_sync_config(db, secret_box, include_secret=True)
    sys_obj = None
    if task.matched_system_id:
        sys_obj = (await db.execute(select(ArchSystem).where(ArchSystem.id == task.matched_system_id))).scalar_one_or_none()
    sent = await _send_task_mail_internal(
        db, task=task, matched_system=sys_obj, cfg=cfg, settings=settings,
        secret_box=secret_box, custom_sender=custom_sender, fallback_base_url=fallback_base_url, force=True,
    )
    await db.commit()
    await record_audit(
        db, actor=principal.username, action="arch.release_task.remind",
        resource_type="arch_release_task", resource_id=task.id, detail={"sent": sent, "mail_status": task.mail_status},
    )
    return {"ok": sent, "task": serialize_release_task(task, system=sys_obj, principal=principal)}


async def list_release_batches(db: AsyncSession, *, limit: int = 20) -> list[dict[str, Any]]:
    rows = (
        await db.execute(select(ArchReleaseBatch).order_by(desc(ArchReleaseBatch.created_at)).limit(max(1, min(limit, 100))))
    ).scalars().all()
    return [serialize_release_batch(b) for b in rows]


async def delete_release_task(
    db: AsyncSession,
    *,
    task_id: str,
    principal: Principal,
) -> dict[str, Any]:
    task = (await db.execute(select(ArchReleaseTask).where(ArchReleaseTask.id == task_id))).scalar_one_or_none()
    if task is None:
        raise LookupError(f"发版确认任务不存在: {task_id}")
    week_key = task.week_key
    sys_name = task.excel_system_name
    await db.delete(task)
    await db.commit()
    await record_audit(
        db,
        actor=principal.username,
        action="arch.release_task.delete",
        resource_type="arch_release_task",
        resource_id=task_id,
        detail={"week_key": week_key, "excel_system_name": sys_name},
    )
    return {"deleted": task_id}


async def batch_delete_release_tasks(
    db: AsyncSession,
    *,
    task_ids: list[str] | None = None,
    delete_all: bool = False,
    principal: Principal,
) -> dict[str, Any]:
    ids = [str(s or "").strip() for s in (task_ids or []) if str(s or "").strip()]
    if not delete_all and not ids:
        raise ValueError("请指定要删除的任务 ID 或选择清空全部")
    stmt = select(ArchReleaseTask.id) if delete_all else select(ArchReleaseTask.id).where(ArchReleaseTask.id.in_(ids))
    deleted_ids = list((await db.execute(stmt)).scalars().all())
    if deleted_ids:
        await db.execute(delete(ArchReleaseTask).where(ArchReleaseTask.id.in_(deleted_ids)))
        await db.commit()
    await record_audit(
        db,
        actor=principal.username,
        action="arch.release_task.batch_delete",
        resource_type="arch_release_task",
        resource_id="batch",
        detail={"delete_all": bool(delete_all), "deleted_count": len(deleted_ids), "deleted_ids": deleted_ids[:50]},
    )
    return {"deleted_count": len(deleted_ids), "deleted_ids": deleted_ids}


async def delete_release_batch(
    db: AsyncSession,
    *,
    batch_id: str,
    principal: Principal,
) -> dict[str, Any]:
    batch = (await db.execute(select(ArchReleaseBatch).where(ArchReleaseBatch.id == batch_id))).scalar_one_or_none()
    if batch is None:
        raise LookupError(f"同步批次不存在: {batch_id}")
    detail = {"week_key": batch.week_key, "source": batch.source, "file_name": batch.file_name}
    await db.execute(update(ArchReleaseTask).where(ArchReleaseTask.batch_id == batch_id).values(batch_id=None))
    await db.delete(batch)
    await db.commit()
    await record_audit(
        db,
        actor=principal.username,
        action="arch.release_batch.delete",
        resource_type="arch_release_batch",
        resource_id=batch_id,
        detail=detail,
    )
    return {"deleted": batch_id}


def should_trigger_release_sync(cfg: dict[str, Any], now: datetime | None = None) -> tuple[bool, str]:
    if not cfg.get("enabled") or not str(cfg.get("wps_doc_url") or "").strip():
        return False, ""
    tz_name = str(cfg.get("timezone") or "Asia/Shanghai")
    due, cur = is_within_schedule_window(
        tz_name=tz_name,
        weekdays=(int(cfg.get("schedule_weekday", 0)),),
        schedule_time=str(cfg.get("schedule_time") or "08:30"),
        window_hours=6,
        now=now,
    )
    if not due:
        return False, ""
    win = compute_week_window(cur.date(), tz_name=resolve_tz(tz_name).key)
    return True, win["week_key"]


class ArchReleaseSyncScheduler(PeriodicScheduler):
    task_name = "arch-release-sync-scheduler"

    async def tick_once(self, *, now: datetime | None = None) -> dict[str, Any]:
        db_mgr = self.app.state.db
        redis_bus = self.app.state.redis_bus
        async with db_mgr.session_factory() as sess:
            cfg = await load_release_sync_config(sess, self.app.state.secret_box, include_secret=False)
            due, week_key = should_trigger_release_sync(cfg, now=now)
            if not due:
                return {"triggered": False, "reason": "not_due"}

        lock_key = f"arch_release_sync:{week_key}"
        async with redis_bus.hold_lock(lock_key, ttl_seconds=600, renew_interval=60.0) as acquired:
            if not acquired:
                return {"triggered": False, "reason": "lock_busy", "week_key": week_key}
            async with db_mgr.session_factory() as sess:
                current = now.astimezone(UTC) if now else _utcnow()
                scope = (ArchReleaseBatch.week_key == week_key, ArchReleaseBatch.source == "wps_scheduled")
                blocked = await check_scheduled_run_gate(
                    sess, ArchReleaseBatch, scope, now=now,
                    done_statuses=("success", "partial"),
                    stale_values={"error_code": "stale_running_recovered"},
                    done_reason="already_synced",
                    max_retries=_MAX_SCHEDULED_RETRIES,
                )
                if blocked:
                    return {"triggered": False, "reason": blocked, "week_key": week_key}

                res = await run_release_sync_from_wps(
                    sess,
                    source="wps_scheduled",
                    triggered_by="scheduler",
                    settings=self.app.state.settings,
                    secret_box=self.app.state.secret_box,
                    llm_client=getattr(self.app.state.coordinator, "llm_client", None),
                    custom_sender=getattr(self.app.state, "mail_sender", None),
                    wps_fetcher_fn=getattr(self.app.state, "arch_wps_fetcher", None),
                    ldap_lookup_fn=getattr(self.app.state, "arch_ldap_lookup", None),
                    target_date=current.astimezone(resolve_tz(cfg["timezone"])).date(),
                )
                return {"triggered": True, **res}
