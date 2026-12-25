"""发版计划 Excel release-plan parser (`需求+版本计划`) with merged-cell penetration and week filtering."""
from __future__ import annotations

from datetime import date, datetime, timedelta
import hashlib
import io
import json
import re
from typing import Any

from openpyxl import load_workbook

from app.infra.scheduling import resolve_tz

DEFAULT_SHEET_NAME = "需求+版本计划"
DEFAULT_EXCLUDED_STATUSES = ("已上线", "已终止", "已关闭")
_ZIP_MAGIC = b"PK\x03\x04"

# 0-based default Excel columns fallback indices:
# A(0)=需求名称, B(1)=需求编号, C(2)=小组, E(4)=需求状态, O(14)=系统名称,
# P(15)=变更摘要, Q(16)=开发点, R(17)=版本状态, S(18)=涉及模块及DP, U(20)=发版时间
_DEFAULT_COL_INDEX: dict[str, int] = {
    "req_name": 0,
    "req_code": 1,
    "owner": 2,
    "req_status": 4,
    "system_name": 14,
    "change_summary": 15,
    "dev_points": 16,
    "version_status": 17,
    "modules_dp": 18,
    "release_date": 20,
}

_HEADER_ALIASES: dict[str, tuple[str, ...]] = {
    "req_name": ("需求名称",),
    "req_code": ("需求编号",),
    "owner": ("小组",),
    "req_status": ("需求状态",),
    "system_name": ("系统名称", "应用系统", "涉及系统"),
    "change_summary": ("变更摘要", "变更内容"),
    "dev_points": ("开发点",),
    "version_status": ("版本状态", "发版状态"),
    "modules_dp": ("涉及模块及dp", "涉及模块", "dp"),
    "release_date": ("发版时间", "计划发版时间", "发版日期"),
}

_EXCEL_EPOCH = date(1899, 12, 30)
_FULL_DATE_RE = re.compile(r"(?<!\d)(\d{4})[年/.\-](\d{1,2})[月/.\-](\d{1,2})日?(?!\d)")
_SHORT_DATE_RE = re.compile(r"(?<!\d)(\d{1,2})[月/.](\d{1,2})日?(?!\d)")
_RANGE_SEP_RE = re.compile(r"\s*(?:~|～|至|到|\s-\s|(?<=\d)-(?=\d{1,2}(?:[月/.]|$)))\s*")


def normalize_system_name(name: str | None) -> str:
    """Trim and collapse all whitespace (including full-width spaces) for stable matching."""
    cleaned = re.sub(r"[\s\u3000]+", " ", str(name or "")).strip()
    return cleaned.casefold()


def compute_week_window(
    target_date: date | datetime | str | None = None,
    *,
    tz_name: str = "Asia/Shanghai",
) -> dict[str, Any]:
    """Return natural Monday..Sunday week bounds and ISO week_key in Asia/Shanghai."""
    tz = resolve_tz(tz_name)
    if target_date is None:
        base_d = datetime.now(tz).date()
    elif isinstance(target_date, datetime):
        base_d = (target_date.astimezone(tz) if target_date.tzinfo else target_date.replace(tzinfo=tz)).date()
    elif isinstance(target_date, date):
        base_d = target_date
    else:
        parsed = parse_release_dates(str(target_date), reference_year=datetime.now(tz).year)
        if not parsed:
            raise ValueError(f"无法解析目标日期: {target_date}")
        base_d = parsed[0]
    monday = base_d - timedelta(days=base_d.weekday())
    sunday = monday + timedelta(days=6)
    iso_year, iso_week, _ = monday.isocalendar()
    return {
        "week_key": f"{iso_year}-W{iso_week:02d}",
        "week_start": monday.isoformat(),
        "week_end": sunday.isoformat(),
        "start_date": monday,
        "end_date": sunday,
        "timezone": tz.key,
    }


def _parse_single_date_token(token: str, *, reference_year: int) -> date | None:
    s = token.strip()
    if not s:
        return None
    m = _FULL_DATE_RE.search(s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            return date(y, mo, d)
        except ValueError:
            return None
    m2 = _SHORT_DATE_RE.search(s)
    if m2:
        mo, d = int(m2.group(1)), int(m2.group(2))
        try:
            return date(reference_year, mo, d)
        except ValueError:
            return None
    return None


def parse_release_dates(val: Any, *, reference_year: int) -> list[date]:
    """Parse Excel serials, datetime objects, formatted dates, or date ranges into sorted unique dates."""
    if val is None or isinstance(val, bool):
        return []
    if isinstance(val, datetime):
        return [val.date()]
    if isinstance(val, date):
        return [val]
    if isinstance(val, (int, float)):
        serial = int(val)
        if 20000 <= serial <= 80000:
            return [_EXCEL_EPOCH + timedelta(days=serial)]
        if 20000101 <= serial <= 20991231:
            s = str(serial)
            try:
                return [date(int(s[:4]), int(s[4:6]), int(s[6:8]))]
            except ValueError:
                return []
        return []

    raw = str(val).strip()
    if not raw:
        return []
    if re.fullmatch(r"\d{5}(?:\.0+)?", raw):
        serial = int(float(raw))
        if 20000 <= serial <= 80000:
            return [_EXCEL_EPOCH + timedelta(days=serial)]

    out: list[date] = []
    for chunk in re.split(r"[\r\n,;，；、]+", raw):
        part = chunk.strip()
        if not part:
            continue
        bounds = _RANGE_SEP_RE.split(part)
        if len(bounds) == 2:
            d1 = _parse_single_date_token(bounds[0], reference_year=reference_year)
            ref2 = d1.year if d1 else reference_year
            d2 = _parse_single_date_token(bounds[1], reference_year=ref2)
            if d1 and d2 and d1 <= d2 and (d2 - d1).days <= 31:
                cur = d1
                while cur <= d2:
                    out.append(cur)
                    cur += timedelta(days=1)
                continue
        for m in _FULL_DATE_RE.finditer(part):
            try:
                out.append(date(int(m.group(1)), int(m.group(2)), int(m.group(3))))
            except ValueError:
                pass
        stripped = _FULL_DATE_RE.sub(" ", part)
        for m in _SHORT_DATE_RE.finditer(stripped):
            try:
                out.append(date(reference_year, int(m.group(1)), int(m.group(2))))
            except ValueError:
                pass
    return sorted(set(out))


def split_owner_names(raw: Any) -> list[str]:
    if raw is None:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for tok in re.split(r"[、/,，;；\s\r\n]+", str(raw)):
        name = tok.strip()
        if not name or name in ("-", "--", "无", "待定", "N/A"):
            continue
        key = name.casefold()
        if key not in seen:
            seen.add(key)
            out.append(name)
    return out


def _cell_str(val: Any) -> str:
    if val is None:
        return ""
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d")
    if isinstance(val, date):
        return val.isoformat()
    return str(val).strip()


def _detect_header_and_cols(grid: list[list[Any]]) -> tuple[int, dict[str, int]]:
    header_row_idx = -1
    best_hits = 0
    for r_idx in range(min(len(grid), 10)):
        row_texts = [_cell_str(v).lower() for v in grid[r_idx]]
        hits = 0
        for aliases in _HEADER_ALIASES.values():
            if any(any(a in cell for a in aliases) for cell in row_texts):
                hits += 1
        if hits >= 3 and hits > best_hits:
            best_hits = hits
            header_row_idx = r_idx

    cols = dict(_DEFAULT_COL_INDEX)
    if header_row_idx < 0:
        return 0, cols

    hdr = [_cell_str(v).lower() for v in grid[header_row_idx]]
    for field, aliases in _HEADER_ALIASES.items():
        def_idx = _DEFAULT_COL_INDEX[field]
        if def_idx < len(hdr) and any(a in hdr[def_idx] for a in aliases):
            cols[field] = def_idx
            continue
        for c_idx, cell_txt in enumerate(hdr):
            if any(cell_txt == a for a in aliases):
                cols[field] = c_idx
                break
        else:
            for c_idx, cell_txt in enumerate(hdr):
                if any(a in cell_txt for a in aliases):
                    cols[field] = c_idx
                    break
    return header_row_idx + 1, cols


def _build_dense_grid(ws: Any) -> list[list[Any]]:
    max_r = max(ws.max_row or 0, 1)
    max_c = max(ws.max_column or 0, 21)
    grid: list[list[Any]] = []
    for row in ws.iter_rows(min_row=1, max_row=max_r, min_col=1, max_col=max_c, values_only=True):
        grid.append(list(row))
    # Penetrate merged cells so offset lookups across C / O / P / U never read None inside merged spans.
    for rng in ws.merged_cells.ranges:
        top_val = grid[rng.min_row - 1][rng.min_col - 1]
        if top_val is None:
            continue
        for r in range(rng.min_row - 1, min(rng.max_row, len(grid))):
            for c in range(rng.min_col - 1, min(rng.max_col, len(grid[r]))):
                if grid[r][c] is None:
                    grid[r][c] = top_val
    return grid


def parse_release_workbook(
    content: bytes,
    *,
    sheet_name: str = DEFAULT_SHEET_NAME,
    target_date: date | datetime | str | None = None,
    excluded_statuses: list[str] | tuple[str, ...] | None = None,
    tz_name: str = "Asia/Shanghai",
) -> dict[str, Any]:
    """Parse release-plan `.xlsx` bytes and group current-week release items by normalized O-column system name."""
    if not content or not content.startswith(_ZIP_MAGIC):
        raise ValueError("文件不是合法的 .xlsx 工作簿（ZIP 魔数校验失败）")
    file_sha256 = hashlib.sha256(content).hexdigest()
    wb = load_workbook(io.BytesIO(content), data_only=True)
    try:
        target_ws = None
        wanted = (sheet_name or DEFAULT_SHEET_NAME).strip()
        if wanted in wb.sheetnames:
            target_ws = wb[wanted]
        else:
            for sname in wb.sheetnames:
                if sname.strip() == wanted:
                    target_ws = wb[sname]
                    break
        if target_ws is None:
            raise ValueError(f"工作簿缺少目标 Sheet「{wanted}」（实际包含：{', '.join(wb.sheetnames)}）")

        grid = _build_dense_grid(target_ws)
        start_row, cols = _detect_header_and_cols(grid)
    finally:
        wb.close()

    win = compute_week_window(target_date, tz_name=tz_name)
    start_d: date = win["start_date"]
    end_d: date = win["end_date"]
    excl_set = {str(s).strip().casefold() for s in (excluded_statuses if excluded_statuses is not None else DEFAULT_EXCLUDED_STATUSES) if str(s).strip()}

    def _pick(row: list[Any], field: str) -> Any:
        idx = cols[field]
        return row[idx] if idx < len(row) else None

    grouped: dict[str, dict[str, Any]] = {}
    scanned_rows = 0
    matched_rows = 0
    skipped_excluded = 0

    for r_idx in range(start_row, len(grid)):
        row = grid[r_idx]
        if not any(v is not None and str(v).strip() for v in row):
            continue
        scanned_rows += 1
        raw_dates = parse_release_dates(_pick(row, "release_date"), reference_year=start_d.year)
        week_dates = [d for d in raw_dates if start_d <= d <= end_d]
        if not week_dates:
            continue

        ver_status = _cell_str(_pick(row, "version_status"))
        if ver_status.casefold() in excl_set:
            skipped_excluded += 1
            continue

        sys_raw = re.sub(r"[\s\u3000]+", " ", _cell_str(_pick(row, "system_name"))).strip()
        if not sys_raw:
            continue
        norm_sys = normalize_system_name(sys_raw)
        owners = split_owner_names(_pick(row, "owner"))
        matched_rows += 1
        item = {
            "row_no": r_idx + 1,
            "req_name": _cell_str(_pick(row, "req_name")),
            "req_code": _cell_str(_pick(row, "req_code")),
            "owner_names": owners,
            "system_name": sys_raw,
            "change_summary": _cell_str(_pick(row, "change_summary")),
            "dev_points": _cell_str(_pick(row, "dev_points")),
            "version_status": ver_status,
            "modules_dp": _cell_str(_pick(row, "modules_dp")),
            "release_date": min(week_dates).isoformat(),
        }
        bucket = grouped.get(norm_sys)
        if bucket is None:
            grouped[norm_sys] = {
                "excel_system_name": sys_raw,
                "normalized_system_name": norm_sys,
                "release_date": item["release_date"],
                "owner_names": list(owners),
                "items": [item],
            }
        else:
            if item["release_date"] < bucket["release_date"]:
                bucket["release_date"] = item["release_date"]
            seen_o = {o.casefold() for o in bucket["owner_names"]}
            for o in owners:
                if o.casefold() not in seen_o:
                    seen_o.add(o.casefold())
                    bucket["owner_names"].append(o)
            bucket["items"].append(item)

    systems_out: list[dict[str, Any]] = []
    for bucket in grouped.values():
        canonical = json.dumps(bucket["items"], ensure_ascii=False, sort_keys=True)
        bucket["items_digest"] = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        systems_out.append(bucket)
    systems_out.sort(key=lambda x: (x["release_date"], x["normalized_system_name"]))

    return {
        "file_sha256": file_sha256,
        "sheet_name": target_ws.title,
        "week_key": win["week_key"],
        "week_start": win["week_start"],
        "week_end": win["week_end"],
        "total_rows": scanned_rows,
        "matched_rows": matched_rows,
        "skipped_excluded": skipped_excluded,
        "systems": systems_out,
    }
