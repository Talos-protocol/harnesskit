"""Logo and results chart for the README, light and dark, with text as outlines.

    python3 docs/assets/make_assets.py <fonts dir> docs/assets

Needs fonttools and the Geist 400 and 600 and Geist Mono 500 TTFs from Google Fonts, saved as
Geist_wght_400.ttf, Geist_wght_600.ttf and Geist_Mono_wght_500.ttf. The numbers come from
evals/experiments/results/engine5-summary.json.
"""

import sys
from pathlib import Path

from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

FONTS, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

_fonts = {}


def font(name):
    if name not in _fonts:
        _fonts[name] = TTFont(FONTS / f"{name}.ttf")
    return _fonts[name]


SANS, SEMI, MONO = "Geist_wght_400", "Geist_wght_600", "Geist_Mono_wght_500"


def text_width(s, name, size, track=0.0):
    f = font(name)
    upm = f["head"].unitsPerEm
    cmap, hmtx = f.getBestCmap(), f["hmtx"]
    w = sum(hmtx[cmap[ord(c)]][0] for c in s) * size / upm
    return w + track * size * (len(s) - 1)


def text(s, x, y, name, size, fill, anchor="start", track=0.0):
    """Text as one path; x, y is the baseline start (or middle/end)."""
    f = font(name)
    upm = f["head"].unitsPerEm
    cmap, hmtx, gs = f.getBestCmap(), f["hmtx"], f.getGlyphSet()
    w = text_width(s, name, size, track)
    if anchor == "middle":
        x -= w / 2
    elif anchor == "end":
        x -= w
    k = size / upm
    pen = SVGPathPen(gs, ntos=lambda v: (f"{v:.1f}".rstrip("0").rstrip(".") or "0"))
    cx = x
    for c in s:
        g = cmap[ord(c)]
        gs[g].draw(TransformPen(pen, (k, 0, 0, -k, cx, y)))
        cx += hmtx[g][0] * k + track * size
    return f'<path d="{pen.getCommands()}" fill="{fill}"/>'


THEMES = {
    "dark": {"fg": "#FAFAFA", "muted": "#A1A1AA", "subtle": "#85858F", "grid": "#262626", "axis": "#3A3A3F", "accent": "#86EFAC", "single": "#A1A1AA"},
    "light": {"fg": "#0A0A0A", "muted": "#52525B", "subtle": "#6B6B74", "grid": "#E4E4E7", "axis": "#CFCFD6", "accent": "#15803D", "single": "#52525B"},
}


def logo(theme):
    t = THEMES[theme]
    s = 72 / 24  # the site's 24-unit mark, drawn 72 px tall
    mark = (
        f'<g transform="translate(4 12) scale({s})" fill="none">'
        f'<path d="M1 7V1h6M17 1h6v6M23 17v6h-6M7 23H1v-6" stroke="{t["fg"]}" stroke-width="1.5"/>'
        f'<path d="M6.5 8l4 4-4 4" stroke="{t["fg"]}" stroke-width="1.75"/>'
        f'<rect x="12" y="14.75" width="5.5" height="1.75" fill="{t["accent"]}" stroke="none"/>'
        "</g>"
    )
    word = text("HarnessKit", 104, 70, SEMI, 56, t["fg"], track=-0.03)
    w = 104 + text_width("HarnessKit", SEMI, 56, -0.03) + 6
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w:.0f} 96" width="{w:.0f}" height="96" role="img" aria-label="HarnessKit"><title>HarnessKit</title>{mark}{word}</svg>\n'


# Rounds 2 to 5 on the same 74 tasks (evals/experiments/results/engine5-summary.json).
POINTS = [
    # name, values line, cost, resolved, kind, label placement (dx, dy, anchor)
    ("Haiku 5.5 alone", "44.0 of 74 · $0.007", 0.0070, 44.0, "single", (12, 4, "start")),
    ("Opus 5.5 alone", "60 of 74 · $0.149", 0.1491, 60.0, "single", (0, 26, "middle")),
    ("HarnessKit, fixed ladder", "61 of 74 · $0.145", 0.1445, 61.0, "hk", (0, -32, "middle")),
    ("HarnessKit conductor, round 4", "61 of 74 · $0.114", 0.1142, 61.0, "hk", (-13, -12, "end")),
    ("HarnessKit conductor, round 5", "59.3 of 74 · $0.103 · 3 runs", 0.1031, 59.33, "hk", (0, 44, "middle")),
]


def chart(theme):
    t = THEMES[theme]
    W, H = 780, 430
    x0, x1, y0, y1 = 78, 760, 40, 360
    xmax, ylo, yhi = 0.18, 40, 64
    sx = lambda v: x0 + v / xmax * (x1 - x0)
    sy = lambda v: y1 - (v - ylo) / (yhi - ylo) * (y1 - y0)
    out = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" aria-label="Tasks resolved against cost per task on 74 public-benchmark tasks"><title>Tasks resolved against cost per task, 74 tasks</title>']
    for v in range(40, 65, 4):
        out.append(f'<line x1="{x0}" x2="{x1}" y1="{sy(v):.1f}" y2="{sy(v):.1f}" stroke="{t["grid"]}" stroke-width="1"/>')
        out.append(text(str(v), x0 - 10, sy(v) + 4, MONO, 11, t["subtle"], "end"))
    for v in (0, 0.03, 0.06, 0.09, 0.12, 0.15, 0.18):
        out.append(f'<line x1="{sx(v):.1f}" x2="{sx(v):.1f}" y1="{y0}" y2="{y1}" stroke="{t["grid"]}" stroke-width="1"/>')
        out.append(text(f"${v:.2f}", sx(v), y1 + 20, MONO, 11, t["subtle"], "middle"))
    out.append(f'<line x1="{x0}" x2="{x1}" y1="{y1}" y2="{y1}" stroke="{t["axis"]}" stroke-width="1"/>')
    out.append(text("Cost per task (USD, list-price equivalent)", (x0 + x1) / 2, y1 + 46, SANS, 13, t["muted"], "middle"))
    out.append(f'<g transform="translate(24 {(y0 + y1) / 2}) rotate(-90)">{text("Tasks resolved, of 74", 0, 0, SANS, 13, t["muted"], "middle")}</g>')
    out.append(text("Up and to the left is better", x0 + 12, y0 + 20, SANS, 12, t["subtle"]))
    # round 5: the three runs' spread
    out.append(f'<line x1="{sx(0.088):.1f}" x2="{sx(0.1189):.1f}" y1="{sy(59.33):.1f}" y2="{sy(59.33):.1f}" stroke="{t["accent"]}" stroke-width="2" stroke-linecap="round"/>')
    out.append(f'<line x1="{sx(0.1031):.1f}" x2="{sx(0.1031):.1f}" y1="{sy(58):.1f}" y2="{sy(60):.1f}" stroke="{t["accent"]}" stroke-width="2" stroke-linecap="round"/>')
    bg = "#0D1117" if theme == "dark" else "#FFFFFF"
    for name, vals, cost, k, kind, (dx, dy, anchor) in POINTS:
        x, y = sx(cost), sy(k)
        col = t["accent"] if kind == "hk" else t["single"]
        if kind == "hk":
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="6.5" fill="{col}" stroke="{bg}" stroke-width="2"/>')
        else:
            out.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="5.5" fill="{bg}" stroke="{col}" stroke-width="2"/>')
        out.append(text(name, x + dx, y + dy, SEMI if kind == "hk" else SANS, 12.5, t["fg"], anchor))
        out.append(text(vals, x + dx, y + dy + 16, MONO, 10.5, t["muted"], anchor))
    out.append("</svg>\n")
    return "".join(out)


for theme in THEMES:
    (OUT / f"logo-{theme}.svg").write_text(logo(theme))
    (OUT / f"results-{theme}.svg").write_text(chart(theme))
print(sorted(p.name for p in OUT.iterdir()))
