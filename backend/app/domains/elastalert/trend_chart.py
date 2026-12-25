"""PNG area line chart renderer for ElastAlert weekly email reports (Pillow + 5x7 bitmap digits)."""
from __future__ import annotations

import base64
import io
import math
from typing import Any

from PIL import Image, ImageDraw

# Compact 5x7 bitmap glyphs for crisp labels with zero OS font dependencies
_FONT_5X7: dict[str, tuple[str, ...]] = {
    "0": ("01110", "10001", "10011", "10101", "11001", "10001", "01110"),
    "1": ("00100", "01100", "00100", "00100", "00100", "00100", "01110"),
    "2": ("01110", "10001", "00001", "00110", "01000", "10000", "11111"),
    "3": ("11110", "00001", "00001", "01110", "00001", "00001", "11110"),
    "4": ("00010", "00110", "01010", "10010", "11111", "00010", "00010"),
    "5": ("11111", "10000", "11110", "00001", "00001", "10001", "01110"),
    "6": ("00110", "01000", "10000", "11110", "10001", "10001", "01110"),
    "7": ("11111", "00001", "00010", "00100", "01000", "01000", "01000"),
    "8": ("01110", "10001", "10001", "01110", "10001", "10001", "01110"),
    "9": ("01110", "10001", "10001", "01111", "00001", "00010", "01100"),
    "-": ("00000", "00000", "00000", "11111", "00000", "00000", "00000"),
    "/": ("00001", "00010", "00010", "00100", "01000", "01000", "10000"),
    ".": ("00000", "00000", "00000", "00000", "00000", "01100", "01100"),
    ",": ("00000", "00000", "00000", "00000", "00110", "00100", "01000"),
    " ": ("00000", "00000", "00000", "00000", "00000", "00000", "00000"),
}


class _Canvas:
    def __init__(self, width: int, height: int, bg: tuple[int, int, int] = (255, 255, 255)) -> None:
        self.w = width
        self.h = height
        self.img = Image.new("RGBA", (width, height), (*bg, 255))
        self.draw = ImageDraw.Draw(self.img, "RGBA")

    def hline(self, x0: int, x1: int, y: int, color: tuple[int, int, int], alpha: float = 1.0) -> None:
        self.draw.line([(x0, y), (x1, y)], fill=(*color, int(255 * max(0.0, min(1.0, alpha)))), width=1)

    def draw_aa_line(
        self, x0: float, y0: float, x1: float, y1: float, color: tuple[int, int, int], radius: float = 1.25
    ) -> None:
        self.draw.line([(x0, y0), (x1, y1)], fill=(*color, 255), width=max(1, int(round(radius * 2))))

    def draw_aa_circle(self, cx: float, cy: float, radius: float, color: tuple[int, int, int]) -> None:
        self.draw.ellipse([(cx - radius, cy - radius), (cx + radius, cy + radius)], fill=(*color, 255))

    def draw_text(
        self,
        text: str,
        x: int,
        y: int,
        color: tuple[int, int, int],
        *,
        scale: int = 2,
        align: str = "left",
    ) -> None:
        s = str(text or "")
        if not s:
            return
        char_w = 5 * scale
        gap = scale
        total_w = len(s) * (char_w + gap) - gap
        cx = x if align == "left" else (x - total_w if align == "right" else x - total_w // 2)
        fill = (*color, 255)
        for ch in s:
            glyph = _FONT_5X7.get(ch)
            if glyph:
                for row_i, row in enumerate(glyph):
                    for col_i, bit in enumerate(row):
                        if bit == "1":
                            px0, py0 = cx + col_i * scale, y + row_i * scale
                            self.draw.rectangle([px0, py0, px0 + scale - 1, py0 + scale - 1], fill=fill)
            cx += char_w + gap

    def to_png_bytes(self) -> bytes:
        buf = io.BytesIO()
        self.img.convert("RGB").save(buf, format="PNG", optimize=True)
        return buf.getvalue()


def _nice_ceil(val: int) -> int:
    if val <= 0:
        return 4
    exp = 10 ** max(0, int(math.floor(math.log10(val))))
    for mult in (1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10):
        cand = int(math.ceil(mult * exp))
        if cand >= val and cand % 4 == 0:
            return cand
        if cand >= val and cand >= 4:
            return int(math.ceil(cand / 4) * 4)
    return int(math.ceil(val / 4) * 4)


def _text_width(text: str, scale: int = 2) -> int:
    s = str(text or "")
    if not s:
        return 0
    return len(s) * (5 * scale + scale) - scale


def _fmt_int(val: int) -> str:
    return f"{int(val):,}"


def render_daily_trend_png(
    daily_trend: list[dict[str, Any]],
    *,
    width: int = 680,
    height: int = 230,
) -> bytes:
    """Render a crisp area line chart PNG of daily sent alert counts."""
    canvas = _Canvas(width, height, bg=(255, 255, 255))
    items = list(daily_trend or [])
    values = [max(0, int(d.get("sent", 0))) for d in items]
    max_raw = max(values, default=0)
    y_max = _nice_ceil(max_raw)

    pad_r, pad_t, pad_b = 30, 32, 36
    pad_l = max(58, _text_width(_fmt_int(y_max), scale=2) + 18)
    plot_w = width - pad_l - pad_r
    plot_h = height - pad_t - pad_b
    bottom_y = pad_t + plot_h

    # Horizontal gridlines & Y-axis ticks (4 intervals)
    grid_color = (226, 232, 240)
    axis_color = (148, 163, 184)
    tick_text_color = (100, 116, 139)
    for step in range(5):
        frac = step / 4.0
        gy = int(round(bottom_y - frac * plot_h))
        canvas.hline(pad_l, pad_l + plot_w, gy, axis_color if step == 0 else grid_color, 1.0)
        tick_val = int(round(y_max * frac))
        canvas.draw_text(_fmt_int(tick_val), pad_l - 10, gy - 7, tick_text_color, scale=2, align="right")

    if not items:
        return canvas.to_png_bytes()

    n = len(items)
    inner_x = 36.0
    usable_w = max(1.0, plot_w - 2 * inner_x)
    pts: list[tuple[float, float, int, str]] = []
    for idx, d in enumerate(items):
        px = pad_l + (plot_w * 0.5 if n == 1 else inner_x + (usable_w * idx) / (n - 1))
        val = max(0, int(d.get("sent", 0)))
        py = bottom_y - (val / y_max) * plot_h
        label = str(d.get("date") or "")[-5:]  # MM-DD
        pts.append((px, py, val, label))

    # Soft blue area fill under the polyline
    fill_color = (37, 99, 235)
    if len(pts) >= 2:
        poly = [(pts[0][0], bottom_y), *[(p[0], p[1]) for p in pts], (pts[-1][0], bottom_y)]
        canvas.draw.polygon(poly, fill=(*fill_color, 34))

    # Anti-aliased line segments
    line_color = (37, 99, 235)
    for seg in range(len(pts) - 1):
        canvas.draw_aa_line(pts[seg][0], pts[seg][1], pts[seg + 1][0], pts[seg + 1][1], line_color, radius=1.35)

    # Data nodes, exact integer labels, and MM-DD X-axis labels
    val_color = (30, 64, 175)
    date_color = (71, 85, 105)
    max_val_w = max((_text_width(_fmt_int(v), scale=2) for v in values), default=0)
    step_px = (usable_w / (n - 1)) if n > 1 else float(plot_w)
    val_scale = 1 if (n > 1 and max_val_w > step_px - 4) else 2
    val_y_offset = 15 if val_scale == 1 else 22
    for px, py, val, label in pts:
        canvas.draw_aa_circle(px, py, 5.2, (255, 255, 255))
        canvas.draw_aa_circle(px, py, 3.6, line_color)
        val_txt = _fmt_int(val)
        half_w = _text_width(val_txt, scale=val_scale) // 2
        lbl_x = max(6 + half_w, min(width - 6 - half_w, int(round(px))))
        lbl_y = max(4, int(round(py)) - val_y_offset)
        canvas.draw_text(val_txt, lbl_x, lbl_y, val_color, scale=val_scale, align="center")
        canvas.draw_text(label, int(round(px)), bottom_y + 12, date_color, scale=2, align="center")

    return canvas.to_png_bytes()


def render_daily_trend_data_uri(daily_trend: list[dict[str, Any]], *, width: int = 680, height: int = 230) -> str:
    png = render_daily_trend_png(daily_trend, width=width, height=height)
    return "data:image/png;base64," + base64.b64encode(png).decode("ascii")
