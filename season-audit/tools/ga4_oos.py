#!/usr/bin/env python3
"""Out-of-stock page views in GA4 (event out_of_stock_view) for a season.

  python tools/ga4_oos.py "halloween" [--days 30] [--limit 30]

Same event / custom dimensions the oos-dashboard uses. Prints JSON rows of
product code, product name and event count, filtered to names containing the term.
"""
import argparse, json, os, sys
sys.path.insert(0, os.path.dirname(__file__))
from _env import access_token, post_json

ap = argparse.ArgumentParser()
ap.add_argument("term")
ap.add_argument("--days", type=int, default=30)
ap.add_argument("--limit", type=int, default=30)
a = ap.parse_args()

prop = os.environ.get("GA4_PROPERTY_ID") or sys.exit("GA4_PROPERTY_ID not set")
code_dim = os.environ.get("PRODUCT_CODE_API_NAME", "customEvent:custom_param1")
name_dim = os.environ.get("PRODUCT_NAME_API_NAME", "customEvent:custom_param2")
event = os.environ.get("OOS_EVENT_NAME", "out_of_stock_view")
body = {
    "dateRanges": [{"startDate": f"{a.days}daysAgo", "endDate": "today"}],
    "dimensions": [{"name": code_dim}, {"name": name_dim}],
    "metrics": [{"name": "eventCount"}],
    "dimensionFilter": {"andGroup": {"expressions": [
        {"filter": {"fieldName": "eventName", "stringFilter": {"matchType": "EXACT", "value": event}}},
        {"filter": {"fieldName": name_dim, "stringFilter": {"matchType": "CONTAINS", "value": a.term, "caseSensitive": False}}}]}},
    "orderBys": [{"metric": {"metricName": "eventCount"}, "desc": True}],
    "limit": a.limit,
}
res = post_json(f"https://analyticsdata.googleapis.com/v1beta/properties/{prop}:runReport", body,
                access_token("GA4"))
rows = [{"product_code": r["dimensionValues"][0]["value"], "product_name": r["dimensionValues"][1]["value"],
         "oos_views": int(r["metricValues"][0]["value"])} for r in res.get("rows", [])]
print(json.dumps({"term": a.term, "event": event, "days": a.days, "rows": rows}, indent=1, ensure_ascii=False))
