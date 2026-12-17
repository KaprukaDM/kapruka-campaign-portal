#!/usr/bin/env python3
"""Christmas product and theme sales trend from the daily Ninja pull (ninja_christmas_sales.py).

  python tools/christmas_sales_report.py reports/christmas-sales-2025-11-15_2026-01-05

Christmas filter: a product counts as a Christmas product only if its name or code matches a festive term
(christmas, xmas, santa, reindeer, nativity, advent, snowman, ...). Anything that does not match is left out and
counted in `excluded`, so you can see what was dropped. Themes come from the product code prefix (cake, flowers,
grocery...) and the name keywords. Writes christmas_report.json and christmas_report.md next to the input.
"""
import json, re, sys
from collections import defaultdict
from datetime import date
from pathlib import Path

folder = Path(sys.argv[1])
daily = json.loads((folder / "daily.json").read_text(encoding="utf8"))
totals = json.loads((folder / "totals.json").read_text(encoding="utf8"))

XMAS = re.compile(r"\b(x-?mas|christmas|santa|reindeer|nativity|advent|snowman|noel|yule|mistletoe|festive|"
                  r"stocking|candy cane|gingerbread|bethlehem|kriss|kris kringle)\b", re.I)

# theme by name keyword first (more specific), then by code prefix
THEMES = [
    ("Cakes", r"\bcakes?\b|\bcupcake|\bgateau|\bpastry|\bpastries|\bbrownies?\b"),
    ("Chocolates & sweets", r"chocolate|\bsweet|candy|toffee|truffle|lindt|ferrero|biscuit|cookies?\b"),
    ("Hampers & food", r"hamp|grocer|food|snack|nuts?\b|dates|gourmet|wine|liquor|drink|tea\b|coffee"),
    ("Flowers & plants", r"flower|bouquet|rose|orchid|plant|roses|lily"),
    ("Toys & kids", r"\btoy|teddy|teddies|plush|doll|kids|lego|puzzle|game"),
    ("Fashion & beauty", r"shirt|dress|top\b|cloth|saree|sari|shoe|perfume|cosmetic|beauty|lipstick|bag\b|wallet|watch|jewel|ring\b|necklace|earring"),
    ("Home & decor", r"decor|candle|lamp|light|mug|cushion|home|kitchen|tree|ornament|bauble|frame|vase|bedding|towel"),
    ("Greeting cards & stationery", r"card|greeting|stationery|wrap|ribbon"),
    ("Personalised gifts", r"personali[sz]ed|custom|engrav|photo"),
    ("Gift vouchers & services", r"voucher|gift card|service"),
]
CODE_THEMES = [("cake", "Cakes"), ("cakewe", "Cakes"), ("grocery", "Hampers & food"), ("flower", "Flowers & plants"),
               ("toy", "Toys & kids"), ("cloth", "Fashion & beauty"), ("fashion", "Fashion & beauty"),
               ("home", "Home & decor"), ("gift", "Personalised gifts"), ("voucher", "Gift vouchers & services")]


def theme(name, code):
    for t, pat in THEMES:
        if re.search(pat, name, re.I):
            return t
    c = (code or "").lower()
    for pre, t in CODE_THEMES:
        if c.startswith(pre):
            return t
    return "Other"


def week_label(d):
    if d < date(2025, 12, 1):
        return "1. 15 Nov - 30 Nov (early season)"
    if d < date(2025, 12, 15):
        return "2. 1 Dec - 14 Dec (ramp-up)"
    if d < date(2025, 12, 22):
        return "3. 15 Dec - 21 Dec"
    if d <= date(2025, 12, 25):
        return "4. 22 Dec - 25 Dec (Christmas)"
    return "5. 26 Dec - 5 Jan (after Christmas)"


prod = {}                       # code -> aggregate (Christmas products only)
excluded = defaultdict(int)     # non-Christmas units dropped
week_theme = defaultdict(lambda: defaultdict(float))
day_xmas = defaultdict(float)
day_all = defaultdict(float)
for r in daily:
    d = date.fromisoformat(r["date"])
    qty = float(r["qty"] or 0)
    day_all[r["date"]] += qty
    if not XMAS.search(r["name"] or "") and not XMAS.search(r["code"] or ""):
        excluded["units"] += qty
        excluded["rows"] += 1
        continue
    th = theme(r["name"] or "", r["code"])
    p = prod.setdefault(r["code"], {"code": r["code"], "name": r["name"], "theme": th, "units": 0.0,
                                    "days_sold": set(), "first": r["date"], "last": r["date"], "stock_end": 0.0})
    p["units"] += qty
    p["days_sold"].add(r["date"])
    p["last"] = max(p["last"], r["date"])
    p["stock_end"] = float(r["stock"] or 0)
    day_xmas[r["date"]] += qty
    week_theme[week_label(d)][th] += qty

tot_x = sum(p["units"] for p in prod.values())
themes = defaultdict(float)
for p in prod.values():
    themes[p["theme"]] += p["units"]

top = sorted(prod.values(), key=lambda p: -p["units"])
report = {
    "period": [min(day_all), max(day_all)],
    "christmas_units": tot_x,
    "christmas_products": len(prod),
    "excluded_non_christmas_units": excluded["units"],
    "excluded_rows": excluded["rows"],
    "themes": sorted([{"theme": t, "units": u, "share_pct": round(100 * u / tot_x, 1) if tot_x else 0}
                      for t, u in themes.items()], key=lambda x: -x["units"]),
    "trend_by_week": {w: {"total": sum(v.values()), "themes": dict(sorted(v.items(), key=lambda x: -x[1]))}
                      for w, v in sorted(week_theme.items())},
    "daily_christmas_units": [{"date": d, "units": day_xmas.get(d, 0.0), "all_units": day_all[d]} for d in sorted(day_all)],
    "top_products": [{"rank": i + 1, "code": p["code"], "name": p["name"], "theme": p["theme"], "units": p["units"],
                      "days_sold": len(p["days_sold"]), "first_sold": p["first"], "last_sold": p["last"]}
                     for i, p in enumerate(top[:100])],
    "note": "Names are truncated by Ninja (..). Christmas = name/code matches a festive term; check the list before acting.",
}
(folder / "christmas_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf8")

md = [f"# Christmas sales - {report['period'][0]} to {report['period'][1]}\n",
      f"Christmas units: **{tot_x:,.0f}** across **{len(prod)}** products. Excluded non-Christmas units: {excluded['units']:,.0f}.\n",
      "## Themes\n", "| Theme | Units | Share |", "|---|---:|---:|"]
md += [f"| {t['theme']} | {t['units']:,.0f} | {t['share_pct']}% |" for t in report["themes"]]
md += ["\n## Trend by period (units by theme)\n"]
for w, v in report["trend_by_week"].items():
    top3 = ", ".join(f"{k} {x:,.0f}" for k, x in list(v["themes"].items())[:3])
    md.append(f"- **{w}**: {v['total']:,.0f} units - {top3}")
md += ["\n## Top 25 Christmas products\n", "| # | Product | Theme | Units | Days sold |", "|---|---|---|---:|---:|"]
md += [f"| {p['rank']} | {p['name']} | {p['theme']} | {p['units']:,.0f} | {p['days_sold']} |" for p in report["top_products"][:25]]
(folder / "christmas_report.md").write_text("\n".join(md) + "\n", encoding="utf8")
print(f"Christmas units {tot_x:,.0f} | products {len(prod)} | excluded {excluded['units']:,.0f}")
print("wrote", folder / "christmas_report.md")
