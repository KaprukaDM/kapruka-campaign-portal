#!/usr/bin/env python3
"""When did each seasonal product go out of stock? Daily GA4 visits to sold-out pages, per product.

  python ../../tools/oos_timeline.py halloween [--days 90]

GA4 only records a sold-out visit when a shopper opens the page, so the first day with visits is the day it was sold
out OR LATER (never earlier): "sold out on or before <date>". Products nobody visits can't be dated. A product that
was restocked and ran out again shows a gap; 'current_run_start' is the start of its latest unbroken stretch
(a gap of more than 3 days with no visits is treated as a break, so quiet days don't split a run).
Prints JSON: {"rows": [{code, name, first_date, last_date, current_run_start, days_with_visits, total, daily:{date:n}}]}.
"""
import argparse, datetime as dt, json, os, sys

sys.path.insert(0, os.path.dirname(__file__))
from _env import access_token, post_json

ap = argparse.ArgumentParser()
ap.add_argument("term")
ap.add_argument("--days", type=int, default=90)
a = ap.parse_args()

prop = os.environ.get("GA4_PROPERTY_ID") or sys.exit("GA4_PROPERTY_ID not set")
code_dim = os.environ.get("PRODUCT_CODE_API_NAME", "customEvent:custom_param1")
name_dim = os.environ.get("PRODUCT_NAME_API_NAME", "customEvent:custom_param2")
event = os.environ.get("OOS_EVENT_NAME", "out_of_stock_view")
tok = access_token("GA4")
body = {"dateRanges": [{"startDate": f"{a.days}daysAgo", "endDate": "today"}],
        "dimensions": [{"name": "date"}, {"name": code_dim}, {"name": name_dim}], "metrics": [{"name": "eventCount"}],
        "dimensionFilter": {"andGroup": {"expressions": [
            {"filter": {"fieldName": "eventName", "stringFilter": {"matchType": "EXACT", "value": event}}},
            {"filter": {"fieldName": name_dim, "stringFilter": {"matchType": "CONTAINS", "value": a.term, "caseSensitive": False}}}]}},
        "limit": 100000}
res = post_json(f"https://analyticsdata.googleapis.com/v1beta/properties/{prop}:runReport", body, tok)
by = {}
for r in res.get("rows", []):
    d, code, name = (v["value"] for v in r["dimensionValues"])
    day = f"{d[:4]}-{d[4:6]}-{d[6:]}"
    p = by.setdefault(code, {"code": code, "name": name, "daily": {}})
    p["daily"][day] = p["daily"].get(day, 0) + int(r["metricValues"][0]["value"])
rows = []
for p in by.values():
    days = sorted(p["daily"])
    start = days[-1]
    for prev, cur in zip(reversed(days[:-1]), reversed(days[1:])):
        if (dt.date.fromisoformat(cur) - dt.date.fromisoformat(prev)).days > 3:
            break
        start = prev
    rows.append({"code": p["code"], "name": p["name"], "first_date": days[0], "last_date": days[-1], "current_run_start": start,
                 "days_with_visits": len(days), "total": sum(p["daily"].values()), "daily": p["daily"]})
rows.sort(key=lambda r: -r["total"])
print(json.dumps({"term": a.term, "days": a.days, "window_start": (dt.date.today() - dt.timedelta(days=a.days)).isoformat(),
                  "today": dt.date.today().isoformat(), "rows": rows}, ensure_ascii=False))
