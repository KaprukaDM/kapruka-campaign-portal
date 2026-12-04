#!/usr/bin/env python3
"""Google Ads Keyword Planner ideas + monthly search volume for Sri Lanka.

  python ../../tools/ads_keywords.py "halloween" "spooky" "trick or treat" [--limit 80]

Seeds are the season name plus any seasonal words. Prints JSON:
{"ok": true, "ideas": [{"keyword", "avg_monthly_searches", "competition", "low_bid", "high_bid"}]}
On failure prints {"ok": false, "error": "..."} and exits 0, so the caller can report
'Google Ads: not pulled (<reason>)' instead of crashing.
"""
import argparse, json, os, sys, urllib.error, urllib.parse, urllib.request
sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (loads .env, utf-8 stdout)

ap = argparse.ArgumentParser()
ap.add_argument("seeds", nargs="+")
ap.add_argument("--limit", type=int, default=80)
a = ap.parse_args()
E = os.environ.get
SL_GEO, EN_LANG = "geoTargetConstants/2144", "languageConstants/1000"   # Sri Lanka, English
# Google retires each API version about a year after release (v19-v21 already return 404). Try the newest first and
# fall through on 404, so a new version works automatically and a retired one can't break the tool.
VERSIONS = [v for v in [E("GOOGLE_ADS_API_VERSION")] + [f"v{n}" for n in range(30, 21, -1)] if v]


def fail(msg):
    print(json.dumps({"ok": False, "error": msg})); sys.exit(0)


need = ["GOOGLE_ADS_DEVELOPER_TOKEN", "GOOGLE_ADS_CLIENT_ID", "GOOGLE_ADS_CLIENT_SECRET",
        "GOOGLE_ADS_REFRESH_TOKEN", "GOOGLE_ADS_CUSTOMER_ID"]
missing = [k for k in need if not E(k)]
if missing:
    fail("missing in .env: " + ", ".join(missing))
try:
    tok = _env.post_form("https://oauth2.googleapis.com/token", {
        "client_id": E("GOOGLE_ADS_CLIENT_ID"), "client_secret": E("GOOGLE_ADS_CLIENT_SECRET"),
        "refresh_token": E("GOOGLE_ADS_REFRESH_TOKEN"), "grant_type": "refresh_token"})["access_token"]
except Exception as e:  # noqa: BLE001
    fail(f"OAuth token refresh failed: {e}")

cid = E("GOOGLE_ADS_CUSTOMER_ID").replace("-", "")
headers = {"Authorization": f"Bearer {tok}", "developer-token": E("GOOGLE_ADS_DEVELOPER_TOKEN"),
           "Content-Type": "application/json"}
if E("GOOGLE_ADS_LOGIN_CUSTOMER_ID"):
    headers["login-customer-id"] = E("GOOGLE_ADS_LOGIN_CUSTOMER_ID").replace("-", "")
body = {"keywordSeed": {"keywords": a.seeds}, "geoTargetConstants": [SL_GEO], "language": EN_LANG,
        "keywordPlanNetwork": "GOOGLE_SEARCH", "includeAdultKeywords": False, "pageSize": a.limit}

last = ""
for v in VERSIONS:
    req = urllib.request.Request(f"https://googleads.googleapis.com/{v}/customers/{cid}:generateKeywordIdeas",
                                 json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            res = json.load(r)
        ideas = []
        for x in res.get("results", []):
            m = x.get("keywordIdeaMetrics", {})
            ideas.append({"keyword": x.get("text"), "avg_monthly_searches": int(m.get("avgMonthlySearches", 0) or 0),
                          "competition": m.get("competition"),
                          "low_bid": round(int(m.get("lowTopOfPageBidMicros", 0) or 0) / 1e6, 2),
                          "high_bid": round(int(m.get("highTopOfPageBidMicros", 0) or 0) / 1e6, 2)})
        ideas.sort(key=lambda i: -i["avg_monthly_searches"])
        print(json.dumps({"ok": True, "api_version": v, "seeds": a.seeds, "ideas": ideas[:a.limit]}, ensure_ascii=False, indent=1))
        sys.exit(0)
    except urllib.error.HTTPError as e:
        last = f"{v}: HTTP {e.code} {e.read().decode('utf8', 'replace')[:400]}"
        if e.code != 404:      # 404 = that API version is retired; any other error is real, stop
            break
    except Exception as e:  # noqa: BLE001
        last = f"{v}: {e}"; break
fail(last)
