#!/usr/bin/env python3
"""Pull last Christmas's daily product sales from Ninja's Special Sales Monitor and save them for analysis.

  python tools/ninja_christmas_sales.py --start 2025-11-15 --end 2026-01-05

Reuses the login and parser from oos-dashboard/tools/ninja_sync.py (its .env.ninja holds NINJA_USER/NINJA_PASS;
nothing is copied or printed). Writes, in season-audit/reports/christmas-sales-<start>_<end>/:
  daily.json      one row per product per day: date, code, name, qty, stock
  totals.json     units per day (the trend line)
Analysis (Christmas filter, themes, trends) is done by tools/christmas_sales_report.py.
"""
import argparse, json, sys, time
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(ROOT / "oos-dashboard" / "tools"))
import ninja_sync as ns  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--start", required=True)
ap.add_argument("--end", required=True)
a = ap.parse_args()
s, e = date.fromisoformat(a.start), date.fromisoformat(a.end)
out = HERE.parent / "reports" / f"christmas-sales-{s}_{e}"
out.mkdir(parents=True, exist_ok=True)

cfg = ns.load_config()
daily, totals = [], []
d = s
while d <= e:
    t0 = time.time()
    try:
        rows = ns.fetch_day(cfg, d)
    except SystemExit as x:  # ninja_sync exits on hard failure
        print(f"{d}: FAILED {x}", flush=True); rows = None
    if rows is not None:
        for r in rows:
            daily.append({"date": str(d), "code": r["code"], "name": r["name"], "qty": r["qty"], "stock": r["stock"]})
        totals.append({"date": str(d), "units": sum(r["qty"] for r in rows), "products": len(rows)})
        print(f"{d}: {len(rows)} products, {sum(r['qty'] for r in rows):.0f} units ({time.time()-t0:.0f}s)", flush=True)
    d += timedelta(days=1)
    (out / "daily.json").write_text(json.dumps(daily, ensure_ascii=False), encoding="utf8")
    (out / "totals.json").write_text(json.dumps(totals, ensure_ascii=False, indent=1), encoding="utf8")
print("DONE", out, flush=True)
