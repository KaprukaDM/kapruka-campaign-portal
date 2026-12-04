#!/usr/bin/env python3
"""Top Search Console queries for a season, this year and last year.

  python tools/gsc_keywords.py "halloween" [--days 90] [--limit 40]

Prints JSON: {"this_year": [...], "last_year": [...]} with query, clicks,
impressions, ctr, position_90d_avg, position_last_7d (None = no impressions that week) and trend. 'last_year' is the same window one year earlier,
which is what shows what the season looked like last time.
"""
import argparse, datetime as dt, json, os, sys, urllib.parse
sys.path.insert(0, os.path.dirname(__file__))
from _env import access_token, post_json

ap = argparse.ArgumentParser()
ap.add_argument("term")
ap.add_argument("--days", type=int, default=90)
ap.add_argument("--limit", type=int, default=40)
a = ap.parse_args()

site = os.environ.get("GSC_SITE_URL") or sys.exit("GSC_SITE_URL not set")
tok = access_token("GSC")
end = dt.date.today() - dt.timedelta(days=3)   # GSC lags ~2-3 days
start = end - dt.timedelta(days=a.days)

def pull(s, e):
    body = {"startDate": s.isoformat(), "endDate": e.isoformat(), "dimensions": ["query"],
            "dimensionFilterGroups": [{"filters": [{"dimension": "query", "operator": "contains", "expression": a.term.lower()}]}],
            "rowLimit": a.limit}
    url = f"https://www.googleapis.com/webmasters/v3/sites/{urllib.parse.quote(site, safe='')}/searchAnalytics/query"
    rows = post_json(url, body, tok).get("rows", [])
    return [{"query": r["keys"][0], "clicks": r["clicks"], "impressions": r["impressions"],
             "ctr": round(r["ctr"], 4), "position": round(r["position"], 1)} for r in rows]

# Current position: the 90-day figure is an average over the whole window, so also pull the
# most recent 7 days (GSC data is ~3 days late) and report both, plus the direction of travel.
recent = {r["query"]: r["position"] for r in pull(end - dt.timedelta(days=6), end)}
this_year = pull(start, end)
for r in this_year:
    r["position_90d_avg"] = r.pop("position")
    r["position_last_7d"] = recent.get(r["query"])
    r["trend"] = (None if r["position_last_7d"] is None else
                  "improving" if r["position_last_7d"] < r["position_90d_avg"] - 0.5 else
                  "slipping" if r["position_last_7d"] > r["position_90d_avg"] + 0.5 else "steady")

ly = lambda d: d.replace(year=d.year - 1) if not (d.month == 2 and d.day == 29) else d.replace(year=d.year - 1, day=28)
print(json.dumps({"term": a.term, "window": [start.isoformat(), end.isoformat()],
                  "this_year": this_year, "last_year": pull(ly(start), ly(end))}, indent=1, ensure_ascii=False))
