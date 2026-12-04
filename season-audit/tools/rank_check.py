#!/usr/bin/env python3
"""Live search ranking of kapruka.com for keywords, via SerpAPI (Google or Bing, any country).

  python ../../tools/rank_check.py "halloween costumes sri lanka" "halloween mask" [--domain kapruka.com] [--pages 2]
  python ../../tools/rank_check.py "christmas cake" --engine bing                  # Bing, Sri Lanka
  python ../../tools/rank_check.py "christmas gifts sri lanka" --country us uk au ca ae in   # other countries, Google
  python ../../tools/rank_check.py "christmas cake" --url-contains find_online/christmas_cake # rank of a specific page (SEO profile)

--engine google (default, google.lk style local domain) | bing
--country  one or more of lk us uk au ca ae in sg de (default lk). One SerpAPI search per keyword x country x page.
--domain   substring matched against each result link (default kapruka.com). Use `--domain kapruka` to catch any
           Kapruka domain (kapruka.co.uk, kapruka.com.au ...); the matched host is reported in `host`.
--url-contains  only count a result whose link also contains this text, so you get the rank of one page
           (e.g. an SEO profile `find_online/christmas_cake`), not of "any kapruka.com page".
Costs one SerpAPI credit per keyword per country per page: pass the top ~10-15 keywords, few countries.
Prints JSON rows: keyword, engine, country, position (organic rank, None = not in the first N results), url, host,
title, top 3 competitors, and `other_kapruka_urls` (further Kapruka pages seen in the same results).
"""
import argparse, json, os, sys, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (loads .env, utf-8 stdout)

# country -> (google domain, gl, SerpAPI location, bing cc)
COUNTRIES = {
    "lk": ("google.lk", "lk", "Sri Lanka", "LK"),
    "us": ("google.com", "us", "United States", "US"),
    "uk": ("google.co.uk", "uk", "United Kingdom", "GB"),
    "au": ("google.com.au", "au", "Australia", "AU"),
    "ca": ("google.ca", "ca", "Canada", "CA"),
    "ae": ("google.ae", "ae", "United Arab Emirates", "AE"),
    "in": ("google.co.in", "in", "India", "IN"),
    "sg": ("google.com.sg", "sg", "Singapore", "SG"),
    "de": ("google.de", "de", "Germany", "DE"),
}

ap = argparse.ArgumentParser()
ap.add_argument("keywords", nargs="+")
ap.add_argument("--domain", default="kapruka.com")
ap.add_argument("--pages", type=int, default=2, help="10 results per page")
ap.add_argument("--engine", choices=["google", "bing"], default="google")
ap.add_argument("--country", nargs="+", default=["lk"], choices=sorted(COUNTRIES))
ap.add_argument("--url-contains", default="")
a = ap.parse_args()
key = os.environ.get("SERPAPI_KEY") or sys.exit(json.dumps({"ok": False, "error": "SERPAPI_KEY not set in .env"}))


def hit_ok(link):
    link = link or ""
    return a.domain in link and a.url_contains in link


def params(kw, cc, page):
    gdom, gl, loc, bcc = COUNTRIES[cc]
    if a.engine == "bing":
        return {"engine": "bing", "q": kw, "cc": bcc, "count": 10, "first": page * 10 + 1, "api_key": key}
    return {"engine": "google", "q": kw, "google_domain": gdom, "gl": gl, "hl": "en", "location": loc,
            "num": 10, "start": page * 10, "api_key": key}


rows = []
for cc in a.country:
    for kw in a.keywords:
        row = {"keyword": kw, "engine": a.engine, "country": cc, "position": None, "url": None, "host": None,
               "title": None, "top_competitors": [], "other_kapruka_urls": []}
        try:
            for page in range(a.pages):
                with urllib.request.urlopen("https://serpapi.com/search.json?" + urllib.parse.urlencode(params(kw, cc, page)), timeout=90) as r:
                    res = json.load(r)
                org = res.get("organic_results", [])
                if page == 0:
                    row["top_competitors"] = [(o.get("displayed_link") or o.get("link", ""))[:50] for o in org[:3]]
                for i, o in enumerate(org):
                    link = o.get("link") or ""
                    if not hit_ok(link):
                        continue
                    pos = o.get("position") or (page * 10 + i + 1)
                    if row["position"] is None:
                        row.update(position=pos, url=link, host=urllib.parse.urlparse(link).netloc, title=o.get("title"))
                    elif link != row["url"] and len(row["other_kapruka_urls"]) < 3:
                        row["other_kapruka_urls"].append({"position": pos, "url": link})
                if row["position"] is not None or not org:
                    break  # found on this page (saves credits) or no more results
        except Exception as e:  # noqa: BLE001
            row["error"] = str(e)[:160]
        rows.append(row)
print(json.dumps({"ok": True, "domain": a.domain, "engine": a.engine, "countries": a.country, "rows": rows}, indent=1, ensure_ascii=False))
