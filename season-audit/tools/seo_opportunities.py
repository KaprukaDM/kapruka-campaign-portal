#!/usr/bin/env python3
"""SEO profile opportunities for a season, from four sources.

  python ../../tools/seo_opportunities.py "halloween" --words "spooky,trick or treat,mj thriller" [--top 25]

An "SEO profile" is a dedicated landing page like kapruka.com/find_online/halloween_mask for a
product group that exists on the site but has no page of its own. Candidates come from:
  1. gsc      - Search Console queries containing the season or a seasonal word
  2. ads      - Google Ads Keyword Planner ideas + monthly searches (skipped, with the
                reason, if the Ads credentials fail)
  3. product  - product names on the season page (frequent product words)
  4. word     - the seasonal words you / the agent supply (spooky, trick or treat, ...)

Each candidate is checked against the live site. kapruka.com answers HTTP 200 even for a page
that does not exist, so "exists" is judged by CONTENT: a real profile has its own H1 and no
noindex; a missing one returns the generic 'Online shopping in Sri Lanka' shell.

Prints JSON: {"sources": {...}, "opportunities": [...]} sorted by priority.
"""
import argparse, json, os, re, subprocess, sys, urllib.parse, urllib.request
from collections import Counter, defaultdict
from html.parser import HTMLParser

sys.path.insert(0, os.path.dirname(__file__))
import _env
from _env import access_token, post_json

ap = argparse.ArgumentParser()
ap.add_argument("season")
ap.add_argument("--words", default="", help="comma-separated seasonal words")
ap.add_argument("--page", default="", help="season page URL (default: kapruka.com/online/<season>)")
ap.add_argument("--top", type=int, default=25)
ap.add_argument("--days", type=int, default=90)
a = ap.parse_args()

SITE = "https://www.kapruka.com"
season = a.season.strip().lower()
page = a.page or f"{SITE}/online/{season.replace(' ', '_')}"
words = [w.strip().lower() for w in a.words.split(",") if w.strip()]
seeds = [season] + [w for w in words if w != season]

STOP = set("sri lanka lankan online in at for the a an of to and buy price prices shop shops near me kapruka "
           "best cheap new with from your by on delivery order".split())
UA = {"User-Agent": "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"}


def norm_tokens(phrase):
    toks = [t[:-1] if len(t) > 3 and t.endswith("s") and not t.endswith("ss") else t
            for t in re.findall(r"[a-z0-9]+", phrase.lower())]
    return [t for t in toks if t not in STOP]


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=45) as r:
        return r.read().decode("utf8", "replace")


# ---------------------------------------------------------------- 1. Search Console
def gsc(term):
    import datetime as dt
    site = os.environ.get("GSC_SITE_URL")
    end = dt.date.today() - dt.timedelta(days=3)
    start = end - dt.timedelta(days=a.days)
    body = {"startDate": start.isoformat(), "endDate": end.isoformat(), "dimensions": ["query"], "rowLimit": 100,
            "dimensionFilterGroups": [{"filters": [{"dimension": "query", "operator": "contains", "expression": term}]}]}
    url = f"https://www.googleapis.com/webmasters/v3/sites/{urllib.parse.quote(site, safe='')}/searchAnalytics/query"
    return post_json(url, body, TOK).get("rows", [])


gsc_rows, gsc_err = {}, None
try:
    TOK = access_token("GSC")
    for s in seeds:
        for r in gsc(s):
            gsc_rows[r["keys"][0]] = r
except BaseException as e:  # noqa: BLE001  (access_token sys.exits on missing creds)
    gsc_err = str(e) or "Search Console unavailable"

# ---------------------------------------------------------------- 2. Google Ads Keyword Planner
ads_ideas, ads_err = [], None
try:
    out = subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "ads_keywords.py"), *seeds, "--limit", "120"],
                         capture_output=True, text=True, encoding="utf8", timeout=150).stdout
    j = json.loads(out)
    if j.get("ok"):
        ads_ideas = j["ideas"]
    else:
        ads_err = j.get("error")
except Exception as e:  # noqa: BLE001
    ads_err = str(e)


# ---------------------------------------------------------------- 3. product names
class Products(HTMLParser):
    def __init__(s):
        super().__init__(convert_charrefs=True)
        s.names, s._href, s._buf = [], None, []

    def handle_starttag(self, t, at):
        at = dict(at)
        if t == "a" and "/buyonline/" in (at.get("href") or ""):
            self._href, self._buf = at["href"], []
        if self._href and t == "img" and at.get("alt"):
            self._buf.append(at["alt"])

    def handle_data(self, d):
        if self._href:
            self._buf.append(d)

    def handle_endtag(self, t):
        if t == "a" and self._href:
            name = " ".join(" ".join(self._buf).split())
            if len(name) > 6:
                self.names.append(name)
            self._href = None


products, prod_err = [], None
try:
    p = Products(); p.feed(get(page))
    products = sorted(set(p.names))
except Exception as e:  # noqa: BLE001
    prod_err = str(e)
prod_tokens = [set(norm_tokens(n)) for n in products]
prod_freq = Counter(t for ts in prod_tokens for t in ts if len(t) > 2 and t != season)

# ---------------------------------------------------------------- candidate universe
cands = defaultdict(lambda: {"gsc_impr": 0, "gsc_clicks": 0, "gsc_pos": None, "volume": 0, "sources": set(), "examples": []})


def add(phrase, source, **kw):
    toks = norm_tokens(phrase)
    if not toks:
        return
    key = " ".join(sorted(set(toks)))
    c = cands[key]
    c["tokens"] = sorted(set(toks)); c["sources"].add(source)
    if len(c["examples"]) < 3 and phrase not in c["examples"]:
        c["examples"].append(phrase)
    if source == "gsc":
        c["gsc_impr"] += kw["impr"]; c["gsc_clicks"] += kw["clicks"]
        c["gsc_pos"] = kw["pos"] if c["gsc_pos"] is None else min(c["gsc_pos"], kw["pos"])
    if source == "ads":
        c["volume"] = max(c["volume"], kw["vol"])


for q, r in gsc_rows.items():
    add(q, "gsc", impr=r["impressions"], clicks=r["clicks"], pos=r["position"])
for i in ads_ideas:
    add(i["keyword"], "ads", vol=i["avg_monthly_searches"])
for w in words:
    add(w if season in w else f"{season} {w}", "word")
for tok, n in prod_freq.items():
    if n >= 2:
        add(f"{season} {tok}", "product")


# ---------------------------------------------------------------- is there already a profile page?
GENERIC_TITLES = {"online shopping in sri lanka", ""}


def profile_state(tokens):
    """Try the likely find_online slugs; return (url, 'exists'|'missing')."""
    base = [t for t in tokens]
    slugs = []
    if season.split()[0] not in " ".join(base):
        slugs.append("_".join([season.replace(" ", "_")] + base))
    slugs.append("_".join(base))
    for s in slugs:
        url = f"{SITE}/find_online/{s}"
        try:
            h = get(url)
        except Exception:  # noqa: BLE001
            continue
        title = (re.search(r"<title[^>]*>([^<]+)", h) or [None, ""])[1].strip().lower()
        has_h1 = bool(re.search(r"<h1[^>]*>\s*[^<\s]", h))
        noindex = bool(re.search(r'name="robots"[^>]*noindex', h, re.I))
        if title not in GENERIC_TITLES and has_h1 and not noindex:
            return url, "exists"
    return f"{SITE}/find_online/{slugs[0]}", "missing"


def n_products(tokens):
    need = set(t for t in tokens if t != season)
    return sum(1 for ts in prod_tokens if need and need <= ts) if need else len(products)


rows = []
for key, c in cands.items():
    c["demand"] = c["volume"] or c["gsc_impr"]
    c["n_products"] = n_products(c["tokens"])
    c["score"] = c["demand"] + (50 if "word" in c["sources"] else 0) + 5 * min(c["n_products"], 20)
ranked = sorted(cands.items(), key=lambda kv: -kv[1]["score"])[: a.top]

for key, c in ranked:
    url, state = profile_state(c["tokens"])
    if state == "missing":
        verdict = ("create_profile" if c["n_products"] >= 3 else
                   "needs_products" if c["demand"] else "low_value")
    else:
        verdict = "improve_ranking" if (c["gsc_pos"] or 0) > 10 else "covered"
    rows.append({"keyword": c["examples"][0], "verdict": verdict, "profile_url": url, "profile_exists": state == "exists",
                 "monthly_searches_ads": c["volume"] or None, "gsc_impressions": c["gsc_impr"], "gsc_clicks": c["gsc_clicks"],
                 "gsc_avg_position": round(c["gsc_pos"], 1) if c["gsc_pos"] else None, "matching_products": c["n_products"],
                 "sources": sorted(c["sources"]), "variants": c["examples"]})

order = {"create_profile": 0, "needs_products": 1, "improve_ranking": 2, "covered": 3, "low_value": 4}
rows.sort(key=lambda r: (order[r["verdict"]], -(r["monthly_searches_ads"] or r["gsc_impressions"])))
print(json.dumps({
    "season": season, "seasonal_words": words, "season_page": page,
    "sources": {"gsc": {"ok": gsc_err is None, "queries": len(gsc_rows), "error": gsc_err},
                "ads": {"ok": ads_err is None, "ideas": len(ads_ideas), "error": ads_err},
                "products": {"ok": prod_err is None, "found": len(products), "error": prod_err},
                "words": {"ok": bool(words), "count": len(words)}},
    "opportunities": rows}, indent=1, ensure_ascii=False))
