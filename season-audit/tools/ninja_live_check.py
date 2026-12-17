#!/usr/bin/env python3
"""Is last Christmas's product still selling? Checks Ninja's daily sales.

  python tools/ninja_live_check.py reports/christmas-sales-2025-11-15_2026-01-05                 # last 30 days, top 50
  python tools/ninja_live_check.py reports/christmas-sales-2025-11-15_2026-01-05 --since 2026-01-01  # every
                                                       # Christmas product from last season, sold since this date

Default mode: pulls the last N days (up to yesterday) for last Christmas's top sellers and writes live_check.json.
--since mode: pulls every day from --since to yesterday for ALL last-Christmas Christmas products and writes
  not_seen_since.json: the products that sold last Christmas but have NO sales since --since. These are the
  candidates that may be delisted or no longer stocked.
Uses the same login and parser as ninja_christmas_sales.py. No credentials are printed.

Note: Ninja only lists products that sold on a day, so "not seen" is a signal to check the product page on
kapruka.com, not proof the product is removed.
"""
import argparse, json, re, sys, time
from collections import defaultdict
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "oos-dashboard" / "tools"))
import ninja_sync as ns  # noqa: E402

XMAS = re.compile(r"\b(x-?mas|christmas|santa|reindeer|nativity|advent|snowman|noel|yule|mistletoe|festive|"
                  r"stocking|candy cane|gingerbread|bethlehem|kriss|kris kringle)\b", re.I)

ap = argparse.ArgumentParser()
ap.add_argument("folder")
ap.add_argument("--days", type=int, default=30)
ap.add_argument("--top", type=int, default=100, help="candidate pool: last Christmas's top sellers to test")
ap.add_argument("--flag", type=int, default=50, help="how many not-selling products to flag (sold well last Christmas, sold out or no recent sales)")
ap.add_argument("--since", default="", help="YYYY-MM-DD: check every last-Christmas product for sales since this date")
a = ap.parse_args()
folder = Path(a.folder)
yesterday = date.today() - timedelta(days=1)
cfg = ns.load_config()


def pull(codes, start, end):
    seen = defaultdict(lambda: {"sold": 0.0, "days": set(), "last": None, "stock": None})
    d = start
    while d <= end:
        try:
            rows = ns.fetch_day(cfg, d)
        except SystemExit as x:
            print(f"{d}: FAILED {x}", flush=True); rows = []
        for r in rows:
            if r["code"] in codes:
                s = seen[r["code"]]
                s["sold"] += float(r["qty"] or 0); s["days"].add(str(d)); s["last"] = str(d)
                s["stock"] = float(r["stock"] or 0)
        d += timedelta(days=1)
    return seen


if a.since:
    # every Christmas product from last season (from the daily pull), with its units
    daily = json.loads((folder / "daily.json").read_text(encoding="utf8"))
    last = defaultdict(lambda: {"name": "", "units": 0.0})
    for r in daily:
        if XMAS.search(r["name"] or "") or XMAS.search(r["code"] or ""):
            last[r["code"]]["name"] = r["name"]; last[r["code"]]["units"] += float(r["qty"] or 0)
    start = date.fromisoformat(a.since)
    seen = pull(set(last), start, yesterday)
    not_seen = sorted([{"code": c, "name": v["name"], "units_last_christmas": v["units"]}
                       for c, v in last.items() if c not in seen], key=lambda x: -x["units_last_christmas"])
    res = {"since": a.since, "through": str(yesterday), "last_christmas_products": len(last),
           "seen_since": len(seen), "not_seen_since": len(not_seen), "not_seen": not_seen}
    (folder / "not_seen_since.json").write_text(json.dumps(res, ensure_ascii=False, indent=1), encoding="utf8")
    print(f"last-Christmas products {len(last)} | sold since {a.since}: {len(seen)} | not seen: {len(not_seen)} -> {folder / 'not_seen_since.json'}")
else:
    rep = json.loads((folder / "christmas_report.json").read_text(encoding="utf8"))
    top = {p["code"]: p for p in rep.get("top_products", [])[: a.top]}
    start = yesterday - timedelta(days=a.days - 1)
    seen = pull(set(top), start, yesterday)
    out = []
    for c, p in top.items():
        s = seen.get(c)
        if not s:
            status = "no recent sales"
        elif (s["stock"] or 0) > 0:
            status = "selling"
        else:
            status = "sold out"
        out.append({"code": c, "name": p["name"], "theme": p["theme"], "units_last_christmas": p["units"],
                    "sold_recently": s["sold"] if s else 0.0, "days_sold_recently": len(s["days"]) if s else 0,
                    "last_sold": s["last"] if s else None, "stock_last": s["stock"] if s else None, "status": status})
    summary = {st: sum(1 for x in out if x["status"] == st) for st in ("selling", "sold out", "no recent sales")}
    # flagged = sold well last Christmas but sold out or not selling now (ranked by last-Christmas units)
    flagged = [x for x in out if x["status"] != "selling"][: a.flag]
    (folder / "live_check.json").write_text(json.dumps({"window": [str(start), str(yesterday)], "summary": summary,
                                                        "pool": len(out), "flagged_count": len(flagged),
                                                        "flagged": flagged, "products": out},
                                                       ensure_ascii=False, indent=1), encoding="utf8")
    print(json.dumps(summary), f"| flagged {len(flagged)} of {len(out)}", "->", folder / "live_check.json")
