#!/usr/bin/env python3
"""Mobile PageSpeed Insights for one URL: score, LCP, CLS, INP/TBT vs targets.

  python tools/pagespeed.py https://www.kapruka.com/shops/halloween
"""
import json, os, sys, urllib.error, urllib.parse, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (loads .env)

if len(sys.argv) < 2:
    sys.exit("usage: pagespeed.py URL")
q = {"url": sys.argv[1], "strategy": "mobile", "category": "performance"}
if os.environ.get("PAGESPEED_API_KEY"):
    q["key"] = os.environ["PAGESPEED_API_KEY"]
try:
    with urllib.request.urlopen("https://www.googleapis.com/pagespeedonline/v5/runPagespeed?" + urllib.parse.urlencode(q), timeout=120) as r:
        d = json.load(r)
except urllib.error.HTTPError as e:
    why = ("quota exhausted - add PAGESPEED_API_KEY to .env (free key from Google Cloud, PageSpeed Insights API)"
           if e.code == 429 else f"HTTP {e.code}")
    # No key / quota: measure in a real mobile Chrome on this laptop instead, so the audit still gets LCP and CLS.
    try:
        import pagespeed_local
        res = pagespeed_local.measure(sys.argv[1], 3)
        res["pagespeed_insights_error"] = why
        print(json.dumps(res, indent=1)); sys.exit(0)
    except SystemExit:
        raise
    except Exception as ex:  # noqa: BLE001
        print(json.dumps({"ok": False, "url": sys.argv[1], "error": why + f"; local fallback failed: {str(ex)[:120]}"})); sys.exit(0)
au = d["lighthouseResult"]["audits"]
lcp = au["largest-contentful-paint"]["numericValue"] / 1000
cls = au["cumulative-layout-shift"]["numericValue"]
print(json.dumps({
    "url": sys.argv[1], "strategy": "mobile",
    "performance_score": round(d["lighthouseResult"]["categories"]["performance"]["score"] * 100),
    "lcp_s": round(lcp, 2), "lcp_pass": lcp < 2.5,
    "cls": round(cls, 3), "cls_pass": cls < 0.1,
    "tbt_ms": round(au["total-blocking-time"]["numericValue"]),
    "field_data": d.get("loadingExperience", {}).get("overall_category"),
}, indent=1))
