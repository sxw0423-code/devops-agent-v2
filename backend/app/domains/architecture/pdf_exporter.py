"""Enterprise landscape-A4 PDF report exporter for Architecture Studio."""
from __future__ import annotations

import base64
from datetime import datetime
import io
from typing import Any
from xml.sax.saxutils import escape as xml_escape
from zoneinfo import ZoneInfo

from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import (
    Image as RLImage,
    PageBreak,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

from app.infra.scheduling import resolve_tz

from .excel_parser import (
    EXTERNAL_SHEET,
    HOST_SHEET,
    LB_SHEET,
    MIDDLEWARE_CATEGORIES,
    MIDDLEWARE_SHEETS,
    PVC_SHEET,
    SHEET_TEMPLATES,
    STORAGE_SHEET,
    project_sheet_rows,
)

_FONT = "STSong-Light"
pdfmetrics.registerFont(UnicodeCIDFont(_FONT))

_SH_TZ = resolve_tz("Asia/Shanghai")
_PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_MAX_PNG_BYTES = 15 * 1024 * 1024

PAGE_W, PAGE_H = landscape(A4)
MARGIN_X = 28.0
MARGIN_TOP = 50.0
MARGIN_BOTTOM = 34.0
CONTENT_W = PAGE_W - MARGIN_X * 2  # ~785.89pt

_NAVY = colors.HexColor("#00447c")
_TEAL = colors.HexColor("#007b84")
_SLATE_BG = colors.HexColor("#f4f7fa")
_ZEBRA_BG = colors.HexColor("#f8fafc")
_BORDER = colors.HexColor("#d7e1ec")
_TEXT_MAIN = colors.HexColor("#0f1c2e")
_TEXT_MUTED = colors.HexColor("#46576c")


def decode_topology_png(raw: str | None) -> bytes | None:
    """Validate and decode base64/data-URL topology PNG; raise ValueError on invalid input."""
    text = (raw or "").strip()
    if not text:
        return None
    if "," in text and text.lower().startswith("data:"):
        text = text.split(",", 1)[1].strip()
    try:
        data = base64.b64decode(text, validate=True)
    except Exception as exc:  # noqa: BLE001
        raise ValueError("拓扑图 PNG Base64 编码无效") from exc
    if len(data) > _MAX_PNG_BYTES:
        raise ValueError("拓扑图 PNG 超出 15MB 限制")
    if not data.startswith(_PNG_MAGIC):
        raise ValueError("拓扑图文件头非有效 PNG 格式")
    return data

def _build_styles() -> dict[str, ParagraphStyle]:
    base = getSampleStyleSheet()
    return {
        "sec_title": ParagraphStyle(
            "ArchSecTitle", parent=base["Normal"], fontName=_FONT, fontSize=12.5, leading=17,
            textColor=_NAVY, spaceAfter=4, wordWrap="CJK",
        ),
        "sec_sub": ParagraphStyle(
            "ArchSecSub", parent=base["Normal"], fontName=_FONT, fontSize=8.5, leading=12,
            textColor=_TEXT_MUTED, spaceAfter=6, wordWrap="CJK",
        ),
        "th": ParagraphStyle(
            "ArchTh", parent=base["Normal"], fontName=_FONT, fontSize=7.5, leading=10,
            textColor=colors.white, wordWrap="CJK",
        ),
        "td": ParagraphStyle(
            "ArchTd", parent=base["Normal"], fontName=_FONT, fontSize=7.2, leading=9.8,
            textColor=_TEXT_MAIN, wordWrap="CJK",
        ),
        "kpi_lbl": ParagraphStyle(
            "ArchKpiLbl", parent=base["Normal"], fontName=_FONT, fontSize=8, leading=10.5,
            textColor=_TEXT_MUTED, wordWrap="CJK",
        ),
        "kpi_val": ParagraphStyle(
            "ArchKpiVal", parent=base["Normal"], fontName=_FONT, fontSize=14, leading=18,
            textColor=_NAVY, wordWrap="CJK",
        ),
    }


def _cell_para(text: Any, style: ParagraphStyle) -> Paragraph:
    raw = "" if text is None else str(text).strip()
    if not raw:
        raw = "-"
    safe = xml_escape(raw).replace("\n", "<br/>")
    return Paragraph(safe, style)


_PDF_EXCLUDED_CN_HEADERS = frozenset({
    "配置项id",
    "所在配置项",
    "所在物理机",
    "集群",
    "所在集群",
    "创建时间",
})
_PDF_EXCLUDED_EN_KEYS = frozenset({
    "ciid",
    "belonghostname",
    "cluster",
    "gmtcreate",
    "createdate",
})


def _is_pdf_excluded_column(cn_header: str, en_key: str) -> bool:
    return (
        cn_header.strip().lower() in _PDF_EXCLUDED_CN_HEADERS
        or en_key.strip().lower() in _PDF_EXCLUDED_EN_KEYS
    )


def _col_weight(header: str) -> float:
    if any(k in header for k in ("访问地址", "对端IP", "镜像", "nfs目录")):
        return 2.6
    if any(k in header for k in ("主机名", "服务名称", "对端系统", "子系统", "系统名称", "主机名称")):
        return 1.65
    if any(k in header for k in ("ip", "IP", "部署架构", "套餐", "版本")):
        return 1.3
    if any(k in header for k in ("是否信创", "状态", "端口", "CPU", "APL", "APS")):
        return 0.75
    return 1.05


def _collect_sheet_sections(
    hosts: list[dict[str, Any]],
    middlewares: list[dict[str, Any]],
    storages: list[dict[str, Any]],
    externals: list[dict[str, Any]],
) -> list[tuple[str, str, list[str], list[list[str]]]]:
    vm_hosts = [h for h in hosts if (h.get("resource_type") or "vm") != "container"]
    ctr_hosts = [h for h in hosts if (h.get("resource_type") or "vm") == "container"]
    nfs_storages = [s for s in storages if (s.get("storage_type") or "nfs") != "pvc"]
    pvc_storages = [s for s in storages if (s.get("storage_type") or "nfs") == "pvc"]
    mw_by_type: dict[str, list[dict[str, Any]]] = {}
    for mw in middlewares:
        mw_by_type.setdefault(str(mw.get("mw_type") or ""), []).append(mw)

    sections: list[tuple[str, str, list[str], list[list[str]]]] = []
    sheet_titles = {
        HOST_SHEET: "虚拟机资源台账 (x86)",
        "配额": "容器资源台账 (配额)",
        STORAGE_SHEET: "NFS 共享存储台账 (nfs)",
        PVC_SHEET: "容器 PVC 存储台账 (pvc)",
        LB_SHEET: "容器负载均衡台账 (lb)",
        EXTERNAL_SHEET: "外部系统网络访问关系 (external)",
    }
    sheet_order = [HOST_SHEET, "配额", *MIDDLEWARE_SHEETS, STORAGE_SHEET, PVC_SHEET, EXTERNAL_SHEET]
    for sheet_name in sheet_order:
        cn_row, en_row = SHEET_TEMPLATES[sheet_name]
        raw_rows = [
            [str(cell or "").strip() for cell in row]
            for row in project_sheet_rows(
                sheet_name,
                en_row,
                vm_hosts=vm_hosts,
                ctr_hosts=ctr_hosts,
                mw_by_type=mw_by_type,
                nfs_storages=nfs_storages,
                pvc_storages=pvc_storages,
                externals=externals,
                for_pdf=True,
            )
        ]
        title = sheet_titles.get(sheet_name) or f"{MIDDLEWARE_CATEGORIES.get(sheet_name, ('', sheet_name))[1]} ({sheet_name})"
        if not raw_rows:
            continue
        keep_idx = [
            idx for idx in range(len(cn_row))
            if not _is_pdf_excluded_column(cn_row[idx], en_row[idx])
            and any(str(r[idx]).strip() for r in raw_rows)
        ]
        if not keep_idx:
            continue
        headers = [cn_row[i] for i in keep_idx]
        filtered_rows = [[str(r[i]).strip() for i in keep_idx] for r in raw_rows]
        sections.append((sheet_name, title, headers, filtered_rows))
    return sections

def _col_widths_for(
    headers: list[str],
    rows: list[list[str]],
    explicit_weights: list[float] | None = None,
) -> list[float]:
    if explicit_weights:
        weights = explicit_weights
    else:
        weights = []
        for idx, h in enumerate(headers):
            base = _col_weight(h)
            max_seg = max(
                [len(h), *(max((len(seg) for seg in str(r[idx]).splitlines()), default=1) for r in rows[:60])]
            )
            data_factor = min(3.2, max(0.75, max_seg / 8.0))
            weights.append(base * 0.55 + data_factor * 0.45)
    total_w = sum(weights) or 1.0
    return [CONTENT_W * w / total_w for w in weights]


def _make_styled_table(
    headers: list[str],
    rows: list[list[str]],
    styles: dict[str, ParagraphStyle],
    *,
    explicit_weights: list[float] | None = None,
) -> Table:
    col_widths = _col_widths_for(headers, rows, explicit_weights)
    dense = len(headers) >= 14
    th_style = ParagraphStyle("ArchThDense", parent=styles["th"], fontSize=6.8, leading=9.2) if dense else styles["th"]
    td_style = ParagraphStyle("ArchTdDense", parent=styles["td"], fontSize=6.4, leading=8.8) if dense else styles["td"]
    pad_x = 2.8 if dense else 4.0

    table_data: list[list[Any]] = [[_cell_para(h, th_style) for h in headers]]
    for row in rows:
        table_data.append([_cell_para(val, td_style) for val in row])

    tbl = Table(table_data, colWidths=col_widths, repeatRows=1, splitByRow=1)
    tbl.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), _NAVY),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, _ZEBRA_BG]),
        ("GRID", (0, 0), (-1, -1), 0.4, _BORDER),
        ("LINEBELOW", (0, 0), (-1, 0), 1.0, _TEAL),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), pad_x),
        ("RIGHTPADDING", (0, 0), (-1, -1), pad_x),
        ("TOPPADDING", (0, 0), (-1, 0), 4.5),
        ("BOTTOMPADDING", (0, 0), (-1, 0), 4.5),
        ("TOPPADDING", (0, 1), (-1, -1), 3.0),
        ("BOTTOMPADDING", (0, 1), (-1, -1), 3.0),
    ]))
    return tbl


def _extract_service_rows(
    canvas_nodes: list[dict[str, Any]] | None,
    host_by_id: dict[str, dict[str, Any]],
) -> list[list[str]]:
    rows: list[list[str]] = []
    for node in canvas_nodes or []:
        ntype = str(node.get("type") or "")
        data = node.get("data") or {}
        if ntype == "service":
            resolved_hosts = (data.get("resolved") or {}).get("hosts") or []
            if not resolved_hosts:
                resolved_hosts = [host_by_id[str(hid)] for hid in (data.get("bound_host_ids") or []) if str(hid) in host_by_id]
            host_lines = "\n".join(
                f"{h.get('host_name', '')} ({h.get('service_ip') or '-'})" for h in resolved_hosts
            )
            rows.append([
                str(data.get("label") or "未命名服务"),
                str(data.get("description") or "").strip() or "-",
                f"{len(resolved_hosts)} 个" if resolved_hosts else "0 个",
                host_lines or "-",
            ])
        elif ntype == "host_container":
            h = (data.get("resolved") or {}).get("host") or host_by_id.get(str(data.get("host_id") or ""))
            svcs = ", ".join(str(s.get("name") or "") for s in (data.get("services") or []) if s.get("name"))
            prefix = "容器实例" if (h and h.get("resource_type") == "container") else "混部主机"
            rows.append([
                f"{prefix}: {h.get('host_name', data.get('label', '宿主机')) if h else data.get('label', '宿主机')}",
                svcs or "-",
                "1 个" if (h and h.get("resource_type") == "container") else "1 台",
                f"{h.get('host_name', '')} ({h.get('service_ip') or '-'})" if h else "-",
            ])
    return rows


class _ReportCanvas(rl_canvas.Canvas):
    def __init__(self, *args: Any, header_title: str = "", header_meta: str = "", **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self._header_title = header_title
        self._header_meta = header_meta
        self._saved_page_states: list[dict[str, Any]] = []

    def showPage(self) -> None:  # noqa: N802
        self._saved_page_states.append(dict(self.__dict__))
        self._startPage()

    def save(self) -> None:
        total = len(self._saved_page_states)
        for idx, state in enumerate(self._saved_page_states, start=1):
            self.__dict__.update(state)
            self._draw_chrome(idx, total)
            super().showPage()
        super().save()

    def _draw_chrome(self, page_no: int, total_pages: int) -> None:
        self.saveState()
        self.setFillColor(_NAVY)
        self.rect(MARGIN_X, PAGE_H - 32, 4, 14, stroke=0, fill=1)
        self.setFont(_FONT, 9.5)
        self.setFillColor(_TEXT_MAIN)
        self.drawString(MARGIN_X + 10, PAGE_H - 29, self._header_title)
        self.setFont(_FONT, 8)
        self.setFillColor(_TEXT_MUTED)
        self.drawRightString(PAGE_W - MARGIN_X, PAGE_H - 28, self._header_meta)
        self.setStrokeColor(_BORDER)
        self.setLineWidth(0.6)
        self.line(MARGIN_X, PAGE_H - 38, PAGE_W - MARGIN_X, PAGE_H - 38)
        self.line(MARGIN_X, 24, PAGE_W - MARGIN_X, 24)
        self.setFont(_FONT, 7.5)
        self.drawString(MARGIN_X, 13, "统一运维智能体 V2 | 架构部署与资产台账报告")
        self.drawRightString(PAGE_W - MARGIN_X, 13, f"第 {page_no} 页 / 共 {total_pages} 页")
        self.restoreState()

def _build_kpi_bar(
    hosts_count: int,
    containers_count: int,
    mw_count: int,
    mw_cat_count: int,
    stg_count: int,
    ext_count: int,
    styles: dict[str, ParagraphStyle],
) -> Table:
    cards = [
        ("虚拟机 (x86)", f"{hosts_count} 台"),
        *(
            [("容器实例 (配额)", f"{containers_count} 个")]
            if containers_count > 0
            else []
        ),
        (f"中间件 ({mw_cat_count} 类)", f"{mw_count} 套"),
        ("共享/容器存储", f"{stg_count} 个"),
        ("外部系统", f"{ext_count} 个"),
    ]
    cells = [[
        [Paragraph(xml_escape(lbl), styles["kpi_lbl"]), Paragraph(xml_escape(val), styles["kpi_val"])]
        for lbl, val in cards
    ]]
    tbl = Table(cells, colWidths=[CONTENT_W / float(len(cards))] * len(cards))
    tbl.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), _SLATE_BG),
        ("BOX", (0, 0), (-1, -1), 0.7, _BORDER),
        ("INNERGRID", (0, 0), (-1, -1), 0.7, _BORDER),
        ("LEFTPADDING", (0, 0), (-1, -1), 10),
        ("RIGHTPADDING", (0, 0), (-1, -1), 10),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
    ]))
    return tbl


def build_architecture_pdf(
    *,
    system_name: str,
    system_code: str,
    view_label: str,
    hosts: list[dict[str, Any]],
    middlewares: list[dict[str, Any]],
    storages: list[dict[str, Any]],
    externals: list[dict[str, Any]],
    topology_png: bytes | None = None,
    canvas_nodes: list[dict[str, Any]] | None = None,
) -> bytes:
    """Render topology overview + non-empty Excel sheets into a landscape A4 PDF."""
    styles = _build_styles()
    sections = _collect_sheet_sections(hosts, middlewares, storages, externals)
    mw_types = {str(m.get("mw_type") or "") for m in middlewares if m.get("mw_type")}
    exported_at = datetime.now(_SH_TZ).strftime("%Y-%m-%d %H:%M %Z")

    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf, pagesize=landscape(A4), leftMargin=MARGIN_X, rightMargin=MARGIN_X,
        topMargin=MARGIN_TOP, bottomMargin=MARGIN_BOTTOM,
        title=f"{system_name} ({system_code}) 架构部署与资产台账",
    )
    vm_count = sum(1 for h in hosts if (h.get("resource_type") or "vm") != "container")
    ctr_count = sum(1 for h in hosts if (h.get("resource_type") or "vm") == "container")
    story: list[Any] = [
        Paragraph(f"1. 部署拓扑总览（{xml_escape(view_label)}）", styles["sec_title"]),
        _build_kpi_bar(vm_count, ctr_count, len(middlewares), len(mw_types), len(storages), len(externals), styles),
        Spacer(1, 6),
        Paragraph(
            "包含有数据台账分页：" + ("、".join(f"{name} ({len(rows)}条)" for name, _, _, rows in sections) if sections else "暂无非空资产分页"),
            styles["sec_sub"],
        ),
    ]

    if topology_png:
        with PILImage.open(io.BytesIO(topology_png)) as im:
            pw, ph = max(1, im.width), max(1, im.height)
        max_w, max_h = CONTENT_W - 12, 365.0
        scale = min(max_w / pw, max_h / ph)
        img_flow = RLImage(io.BytesIO(topology_png), width=pw * scale, height=ph * scale)
        img_box = Table([[img_flow]], colWidths=[CONTENT_W])
        img_box.setStyle(TableStyle([
            ("ALIGN", (0, 0), (-1, -1), "CENTER"),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("BACKGROUND", (0, 0), (-1, -1), _SLATE_BG),
            ("BOX", (0, 0), (-1, -1), 0.7, _BORDER),
            ("TOPPADDING", (0, 0), (-1, -1), 6),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
        ]))
        story.append(img_box)
    else:
        story.append(Paragraph("（当前未传入拓扑画布快照图片，以下为完整资产台账分页。）", styles["sec_sub"]))

    host_by_id = {str(h.get("id") or ""): h for h in hosts if h.get("id")}
    svc_rows = _extract_service_rows(canvas_nodes, host_by_id)
    if svc_rows:
        story.append(PageBreak())
        story.append(Paragraph(f"2. 画布应用服务与虚机绑定一览（共 {len(svc_rows)} 个节点）", styles["sec_title"]))
        story.append(Paragraph("对应拓扑图中各应用服务节点的服务说明与底层绑定虚机 IP 列表。", styles["sec_sub"]))
        story.append(_make_styled_table(
            ["应用服务 / 容器", "服务说明", "虚机数", "绑定虚机与业务 IP"],
            svc_rows, styles, explicit_weights=[1.6, 2.2, 0.7, 3.0],
        ))

    sec_offset = 3 if svc_rows else 2
    for idx, (_sheet, title, headers, rows) in enumerate(sections):
        story.append(PageBreak())
        story.append(Paragraph(f"{sec_offset + idx}. {xml_escape(title)}（共 {len(rows)} 条）", styles["sec_title"]))
        story.append(_make_styled_table(headers, rows, styles))

    doc.build(
        story,
        canvasmaker=lambda *a, **kw: _ReportCanvas(
            *a,
            header_title=f"{system_name} ({system_code}) | 架构部署与资产台账报告",
            header_meta=f"{view_label} | 导出于 {exported_at}",
            **kw,
        ),
    )
    return buf.getvalue()
