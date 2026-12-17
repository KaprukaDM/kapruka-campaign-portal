#!/usr/bin/env python3
"""
Kapruka Season Audit - backend.

A small web UI that hands a season audit to the Claude Code CLI. You give it a
season name and the season page link; the backend launches `claude -p` headless
with a detailed audit brief and a few helper tools (tools/*.py: Search Console,
GA4 out-of-stock events, PageSpeed, page fetch), streams what the agent is doing
to the browser, and serves the finished report.md.

Each run lives in runs/<id>/ (brief, raw CLI log, report.md), so reports persist.

Run:  uvicorn app:app --port 8096
"""
from __future__ import annotations
import asyncio, json, os, re, shutil, subprocess, threading, time, uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse, PlainTextResponse
from pydantic import BaseModel

ROOT = Path(__file__).resolve().parent
RUNS = ROOT / "runs"
RUNS.mkdir(exist_ok=True)
CLAUDE = shutil.which("claude")
MODEL = os.environ.get("SEASON_AUDIT_MODEL", "")        # blank = CLI default
MAX_MINUTES = int(os.environ.get("SEASON_AUDIT_MAX_MINUTES", "40"))

# What the agent may do. No file edits outside its run folder (acceptEdits is
# scoped to cwd), shell limited to the helper tools + python, plus the web.
ALLOWED_TOOLS = ",".join([
    "Read", "Write", "Glob", "Grep", "WebFetch", "WebSearch",
    "Bash(python ../../tools/*)", "Bash(python -c *)", "Bash(mkdir *)",
    "mcp__claude-in-chrome__*",          # real browser for click-through / above-the-fold, when connected
])

app = FastAPI(title="Kapruka Season Audit")
RUN_STATE: dict[str, dict] = {}


# ---------------------------------------------------------------------------------------------
# This app starts Claude Code with shell access ON THIS MACHINE. The audit UI is also hosted at
# https://pricelens.lanka.info/season/ and talks to this runner on 127.0.0.1, so:
#   * only that origin (and the runner's own pages) may call it - any other website that tries is
#     rejected before anything runs, even for 'simple' POSTs that skip the CORS preflight;
#   * the Host header must be localhost / 127.0.0.1 (blocks DNS-rebinding);
#   * run it bound to 127.0.0.1 only (start-season-audit.bat does).
# Chrome also requires the Private-Network-Access header when a public page reaches a local server.
# ---------------------------------------------------------------------------------------------
PORT = int(os.environ.get("SEASON_AUDIT_PORT", "8096"))
ALLOWED_ORIGINS = {"https://pricelens.lanka.info", f"http://localhost:{PORT}", f"http://127.0.0.1:{PORT}",
                   *[o.strip() for o in os.environ.get("SEASON_AUDIT_ORIGINS", "").split(",") if o.strip()]}
ALLOWED_HOSTS = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}


@app.middleware("http")
async def local_runner_guard(request, call_next):
    if request.headers.get("host", "").lower() not in ALLOWED_HOSTS:
        return JSONResponse({"detail": "This runner only answers on localhost."}, status_code=403)
    origin = request.headers.get("origin")
    if origin and origin not in ALLOWED_ORIGINS:
        return JSONResponse({"detail": "Origin not allowed."}, status_code=403)
    cors = {}
    if origin:
        cors = {"Access-Control-Allow-Origin": origin, "Vary": "Origin",
                "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "Content-Type",
                "Access-Control-Allow-Private-Network": "true", "Access-Control-Max-Age": "600"}
    if request.method == "OPTIONS":
        return Response(status_code=204, headers=cors)
    resp = await call_next(request)
    resp.headers.update(cors)
    return resp


@app.get("/api/health")
def health():
    """The hosted page pings this to know the local runner is up."""
    return {"ok": True, "runner": "local", "claude_cli": bool(CLAUDE), "port": PORT}


# ---------------------------------------------------------------------------------------------
# Season-link pre-flight. kapruka.com answers HTTP 200 with the HOMEPAGE for an event page that does not exist
# (e.g. /online/avurudu), so a wrong link would silently audit the homepage. Check the page before spending 30 minutes.
# ---------------------------------------------------------------------------------------------
GENERIC_TITLES = ("kapruka.com | sri lanka online shopping site", "online shopping in sri lanka")
SEASON_ALIASES = {"avurudu": ["avurudu", "avurudhu", "new year", "newyear", "sinhala", "tamil"],
                  "deepavali": ["deepavali", "diwali"], "diwali": ["deepavali", "diwali"], "vesak": ["vesak", "wesak", "poson"],
                  "ramazan": ["ramazan", "ramadan", "eid"], "ramadan": ["ramazan", "ramadan", "eid"],
                  "christmas": ["christmas", "xmas"], "xmas": ["christmas", "xmas"], "black friday": ["black friday", "blackfriday"],
                  "valentine": ["valentine"], "new year": ["new year", "newyear"]}


def _season_terms(season: str) -> set:
    s = season.lower().replace("'", "").replace("\u2019", "")
    terms = {w for w in re.findall(r"[a-z0-9]+", s) if len(w) >= 4}
    terms |= {w.rstrip("s") for w in terms}
    for key, al in SEASON_ALIASES.items():
        if key in s:
            terms |= set(al)
    return terms


def check_season_link(season: str, url: str) -> dict:
    """{level: ok|warn|block, message, title}. 'block' = definitely not a season page; 'warn' = could not confirm."""
    import urllib.request as ur
    try:
        req = ur.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"})
        with ur.urlopen(req, timeout=25) as r:
            final, html_ = r.geturl(), r.read(400000).decode("utf8", "replace")
    except Exception as e:  # noqa: BLE001
        return {"level": "warn", "title": "", "message": f"Could not open that link to check it ({str(e)[:80]})."}
    m = re.search(r"<title[^>]*>([^<]+)", html_)
    title = " ".join((m.group(1) if m else "").split())
    h1 = " ".join(re.sub(r"<[^>]+>", " ", (re.search(r"<h1[^>]*>(.*?)</h1>", html_, re.S) or [0, ""])[1]).split())
    low = (title + " " + h1 + " " + final).lower()
    noindex = bool(re.search(r'name="robots"[^>]*noindex', html_, re.I))
    if not title or title.lower().startswith(GENERIC_TITLES) or noindex:
        return {"level": "block", "title": title,
                "message": f"That link opens Kapruka's generic page, not a {season} page (the site shows its homepage for addresses it doesn't have). "
                           "Open the season page in your browser and paste its real address."}
    if not any(t in low for t in _season_terms(season)):
        return {"level": "warn", "title": title,
                "message": f"The page title (\"{title[:70]}\") doesn't mention {season}. Check it's the right page."}
    return {"level": "ok", "title": title, "message": f"Looks right: \"{title[:70]}\""}


class RunRequest(BaseModel):
    season: str            # e.g. "Halloween"
    season_url: str        # the season landing page to audit
    words: str = ""        # optional seasonal words, comma separated (spooky, trick or treat, ...)
    force: bool = False    # start even though the link check could not confirm it is this season's page
    site: str = "https://www.kapruka.com"


def build_brief(season: str, season_url: str, site: str, words: str = "") -> str:
    from datetime import date as _d
    _today = _d.today()
    _ly = _today.year - 1 if _today.month >= 6 else _today.year - 2  # last Christmas's year
    sales_start, sales_end = f"{_ly}-11-15", f"{_ly + 1}-01-05"
    return f"""You are the Kapruka season-audit agent. Audit how ready {site} is for the **{season}** season and
write the result to `report.json` in the current directory (use the Write tool; format at the end). Be factual: every finding must
cite what you actually saw (URL, the text, the number). If you could not check something, say so - never guess.

Season: {season}
Season page: {season_url}
Seasonal words from the team: {words.strip() or '(none given - derive 8-10 of the strongest from your research)'}

## Helper tools (run from this directory with Bash; they read credentials from the portal .env)
- `python ../../tools/fetch_page.py URL [--links]`  -> title, meta description, H1/H2, canonical, JSON-LD, first text on page, and with --links every internal link (use it to find the sub-category pages).
- `python ../../tools/gsc_keywords.py "{season.lower()}" --days 90`  -> top Search Console queries for the season this year (90-day avg position, last-7-days position, trend) AND the same window last year.
- `python ../../tools/ads_keywords.py SEED [SEED ...]` -> Google Ads Keyword Planner monthly searches (seeds: the season + the team's seasonal words).
- `python ../../tools/rank_check.py KEYWORD [KEYWORD ...] [--engine google|bing] [--country lk us uk au ca ae in] [--domain kapruka] [--url-contains find_online/xyz]` -> live rank of kapruka.com. Default Google, Sri Lanka. `--engine bing` = Bing. `--country` = Google in other countries (1 SerpAPI credit per keyword per country). `--url-contains` = rank of one specific page (an SEO profile). `--domain kapruka` matches any Kapruka domain/host.
- `python ../../tools/product_count.py SEASON_URL [--min 8]` -> product count per category / sub-category / SEO profile page, with the thin pages (fewer than 8) listed fewest first.
- `python ../../tools/internal_links.py SEASON_URL [--profiles URL ...]` -> internal-link map of the season page, its sub-category pages and SEO profile pages: who links to whom, inbound counts, orphans, anchor texts, country-storefront copies.
- `python ../../tools/ga4_oos.py "{season.lower()}" --days 30`  -> seasonal products with out-of-stock page views in GA4.
- `python ../../tools/pagespeed.py URL`  -> mobile PageSpeed (score, LCP, CLS). If Google's PageSpeed API has no key/quota the tool automatically falls back to a local mobile-Chrome lab test (Slow 4G, 4x CPU) and returns LCP/CLS/FCP/TBT with a `source` field - report those numbers and state which source was used (the local test has no 0-100 score). Only say "could not check" if it returns {{"ok": false}}.
- `python ../../tools/hygiene_check.py SEASON_PAGE_URL --season NAME --top 30`  -> full hygiene audit (dashboard API lookup + scans unseen products through the dashboard + page measurements; ~3 min, use a long timeout). `hygiene_lookup.py URL ...` looks up specific products in the dashboard only.
- `python ../../tools/screenshot.py URL screenshots/NAME.png --mode mobile|desktop [--full]`  -> headless-Chrome screenshot (above the fold by default).
Use the browser tools (mcp__claude-in-chrome__*) for things that need real rendering or clicking; if they are not
available, fall back to fetch_page.py / WebFetch and say that you did.

## What to audit

### 1. Music & reusable content
Find the top {season}-season music tracks people use for short-form video (Reels/TikTok/Shorts) and give each
track's ISRC code so it can be licensed/used correctly. Use WebSearch (MusicBrainz, Spotify/Apple metadata, label
pages). Table: track, artist, ISRC, source link, confidence. If you cannot verify an ISRC, mark it "unverified" -
do not invent codes.

### 2. Top keywords (season-based)
- Run gsc_keywords.py: top {season} queries this year and last year. (A season with little history may return few or no rows: say so, then rely on the Google Ads ideas and the team's seasonal words.) Table with clicks, impressions, CTR, position, and what changed vs last year.
- Google Ads Keyword Planner: run `python ../../tools/ads_keywords.py "{season.lower()}" <seasonal words...>`. It returns average monthly searches for Sri Lanka. If it prints {{"ok": false, "error": ...}}, report exactly that error under "Google Ads: not pulled (<error>)" and carry on - never invent volumes.
- Current position: the keyword table MUST have these columns for every keyword: clicks, impressions, **position (90-day avg)**, **position (last 7 days)** and trend (all from gsc_keywords.py), plus **live Google rank** from `python ../../tools/rank_check.py "<keyword>" ...` for the top 10-15 keywords (google.lk, Sri Lanka). If rank_check reports an error (e.g. 429 = SerpAPI credits used up), say so and use the Search Console position only.
- End with a ranked "top 15 {season} keywords to target" list combining the above.

### 2b. Copywriting words & hashtags (check id: copy_hashtags)
Produce a ready-to-use language kit for {season} content, written for Kapruka's content team (friendly, playful, Sri Lanka). Ground it in evidence, not memory:
use the Search Console / Keyword Planner queries from section 2, the product names you saw on the season page, the team's seasonal words, and WebSearch for current {season} slang and hashtags. Put it in report.json under `copy_kit` (words by theme, hooks, ctas, hashtags by group, product_captions) and use it to inform the actions:
- **Copywriting words** grouped by theme (mood, characters/symbols, playful puns, treats/food, costume & party, gifting angle). 8-15 words each.
- **Hooks & caption lines** - 10-12 short lines, including pun-style lines for the season's key words (every one of the team's seasonal words listed at the top must appear somewhere (in hooks, hashtags or the word table)).
- **Calls to action** - 6-8.
- **Search-friendly phrases** - the real queries from section 2 (with their impressions), for use in captions, product titles and page text.
- **Hashtags** in four groups: core season, products & gifting, Sri Lanka & brand (always include #Kapruka), interaction/engagement - 20-30 in total, plus a rule of thumb (e.g. 5-10 per post, a mix of each group).
- **Caption pack for the top 5 products** on the season page: one caption + 5 hashtags each, naming the real product.
Rules: never state hashtag post counts or popularity unless a source you opened says so - otherwise mark them "popularity unverified".
Only recommend promoting products that were in stock when you looked. If the season involves a song or other licensed media, add a one-line licensing reminder.
Update checks.json for copy_hashtags like any other check.

### 2c. Bing rankings (check id: kw_bing)
Run `python ../../tools/rank_check.py --engine bing "<keyword>" ...` for the same top 10-15 keywords as the Google table. Add `bing_rank` to each keyword row
and say how Bing compares with Google (which keywords rank on one but not the other). If it errors (credits, key), say so; never guess a rank.

### 2d. Rankings in other countries (check id: kw_countries)
Kapruka serves diaspora shoppers, and the site has country storefronts (e.g. /au/, /uk/, /uae/, /ca/ copies of the season page). Using rank_check.py with
`--country us uk au ca ae` (and `--domain kapruka` so any Kapruka domain counts) check 5-6 gifting keywords for the season (e.g. "{season.lower()} gifts to sri lanka",
"send {season.lower()} cake to sri lanka"): is any Kapruka page ranking in those countries, which URL/host ranks (the .com page or the country storefront copy),
and who outranks it. Report as `country_rankings` (keyword, country, rank, url, top competitor). Also report which country storefront URLs of the season page exist
(from internal_links.py `country_versions_linked`) and whether each has its own title/meta (fetch_page.py) or duplicates the main page. Flag duplicates/missing hreflang.

### 2e. SEO profile rankings on Google (check id: seo_profile_rank)
For every SEO profile page that EXISTS (find_online/... pages from section 4e, and the season's find_online page) run
`python ../../tools/rank_check.py "<the profile's target keyword>" --url-contains <the profile slug>` (Google, Sri Lanka). Report the rank of THAT page,
not of any kapruka.com page: if a different Kapruka page ranks instead, give its URL (`other_kapruka_urls`) - that is a cannibalisation finding. Also run
Bing for the 3 most important profiles. Report as `profile_rankings` (slug, keyword, google_rank, bing_rank, ranking_url, note).

### 2f. Top content ideas from the data (check id: content_ideas)
Turn the evidence you already gathered into content to make next, ranked by likely engagement. Use ONLY data you pulled in this audit:
- Search Console queries with impressions but low CTR or weak position (sections 2, 2c): a post or reel answering that query beats a generic one.
- Google Ads monthly searches (section 2) for queries Kapruka does not rank for: gaps worth a video or post.
- Live rank and country results (2d, 2e): pages that rank on Bing but not Google, or in other countries, are worth a social push.
- Products that were in stock and sell in the GA4 / OOS data: show them, not sold-out items.
- Search tests (section 4f): searches that return zero or weak results are a content gap; a post can cover them.
Focus on social media image content first. Give 8-10 ideas. Each: the format (static image post, carousel, story, reel cover, or a product image set; a page or FAQ only if the data says so), the image concept (what is shown, text on the image, product named), the hook/caption line, the target query or product, the evidence (a number and its source), and which page it should link to.
Rank by evidence strength, not by guess. Say "no data" for any idea you could not back with a number. Store as `content_ideas` in report.json.
Update checks.json for content_ideas like any other check.

### 2g. Last Christmas sales trend by product and theme (check id: sales_trend)
Only for the Christmas season; for any other season mark this check not_checked with reason "Christmas only".
Run from this folder:
`python ../../tools/ninja_christmas_sales.py --start {sales_start} --end {sales_end}` (pulls Ninja's Special Sales Monitor day by day, a few minutes; use a long timeout), then
`python ../../tools/christmas_sales_report.py ../../reports/christmas-sales-{sales_start}_{sales_end}` (filters to Christmas products, groups them into themes, builds the trend).
Read the generated `christmas_report.json` and report: total Christmas units and product count; the theme split (Cakes, Chocolates, Hampers, Home & decor, Toys, Cards, etc.);
the trend by period (early season, ramp-up, 15-21 Dec, 22-25 Dec, after Christmas) and the share of units sold 22-25 Dec; the top 10 products with their themes.
Then check which of last Christmas's top sellers are still live: `python ../../tools/ninja_live_check.py ../../reports/christmas-sales-{sales_start}_{sales_end}` (pulls the last 30 days of sales for the top 100 and writes live_check.json with a "flagged" list of up to 50 products that sold well last Christmas but are sold out or not selling now).
Flag the products in live_check.json "flagged" (aim for 30-50; if fewer, say why). In report.json sales_trend.top_products, list every flagged product with its status: "sold out" (sold recently, stock 0 on the last sale) or "no recent sales" (not available right now). Do not list selling products there. Say in the note how many were flagged out of the pool, and that the stock signal comes from Ninja's sales report and is not a live page check; "no recent sales" may be delisted or off-season and needs a check of the product page on kapruka.com.
Then, as its own check (check id: not_seen_year), find last Christmas's products NOT seen this year: `python ../../tools/ninja_live_check.py ../../reports/christmas-sales-{sales_start}_{sales_end} --since {_ly + 1}-01-01` (pulls every day of this year so far for all last-Christmas products; a few minutes, use a long timeout) writes not_seen_since.json. Report how many products sold last Christmas and how many have had no sales this year, the top 15 of those by last-Christmas units (name, theme, units), and that each needs a product-page check on kapruka.com before it is treated as delisted.
Say plainly that the figures are units only (Ninja gives no selling price), that names are truncated, and how many units were excluded as non-Christmas. Then turn the trend into
checklist actions: which themes to push earlier (before 15 Dec), which to stock deeper, and which top products to feature on the season page. Report as `sales_trend` in report.json.
If the pull fails (login or Ninja unreachable), say so and mark the check not_checked with the error.

### 3. App & mobile experience
- Does the app/mobile site change its logo for the season? Check the site header logo on mobile width and desktop (browser tool if available). Report what the logo currently is and recommend a seasonal variant.

### 4. Season page audit ({season_url})
a. Fetch the season page and every sub-page under it (use --links, follow the season's sub-categories). For EACH page report: H1, title tag, meta description, lengths, and a verdict on whether they are SEO-optimised (contain the season + product keyword, right length, unique, not duplicated across pages).
b. Top-of-fold analysis: what a visitor sees first on the season page on mobile and desktop (banner, headline, best-sellers). Is the season immediately obvious?
c. Click "All Items" and every sub-category in the left list. On each, is the top of the page content consistent with the category (heading, intro text, first products), or does it show the same generic block / unrelated items?
d. Category order by relevance: are the categories ordered by relevance to {season}? e.g. for Halloween, "Speciality Gifts" should sit above "Greeting Cards" or "Chocolates". Give the current order, a recommended order and why.
e. Missing SEO profiles: an SEO profile is a dedicated landing page like `www.kapruka.com/find_online/halloween_mask` for a product group that exists in a category but has no page of its own. Look through the season products and categories (e.g. under Speciality Gifts: masks, costumes, decorations...) and, for each product group without a dedicated find_online page, list it with the proposed URL slug, title tag and meta description. Check whether the proposed slug already exists before listing it as missing.
f. Live search test: the site search box is client-side JavaScript (it posts to fastsearch.kapruka.com/multi_search), so DO NOT guess search URLs - they return an unrelated page. Run `python ../../tools/search_test.py search-tests "<keyword>" "<keyword>" ...` with the top season keywords (section 2) plus the team's seasonal words. It drives a real Chrome, types each term, records the suggestion dropdown, presses Enter, reads the results and saves screenshots (search-tests/NN-suggest.png, NN-results.png) plus results.json. Judge each term: are suggestions shown and relevant? Are the first results relevant? Zero results or low relevance = a search gap; list them with the screenshot, and say which season keywords have no matching products/pages.
g. Out-of-stock handling: run ga4_oos.py for the season's out-of-stock products, open a few of those product pages and confirm "Similar items" appear. Also confirm the Similar Items block is visible on in-stock season product pages.
h. Tabs experience: verify product and category tab/filter/sort controls work (click them; results change correctly; mobile too if possible).
i. Hygiene audit of the top 30 products: run `python ../../tools/hygiene_check.py {season_url} --season {season.lower()} --top 30` - it takes about 3 minutes, so run it with a Bash timeout of 600000 (or in the background and wait). It uses the Page Hygiene dashboard's API (https://pricelens.lanka.info/hygiene/ - NEVER read that page as HTML, it is a JavaScript shell): products the dashboard already scanned get its saved flags, and every product it has NOT scanned is sent to the dashboard's own check-url endpoint so it returns its verdict for all 30 (these appear in the dashboard as "manual check" rows - mention that once). It also measures each page itself: photo count, description length, wall-of-text blocks, name completeness, stock, and whether the product is about {season}. Report: dashboard flags + reasons per product, `dashboard.scanned_now` vs `already_scanned`, products that need work and why, `flag_counts`, the `image_size_note` once as a site-wide finding, and - if `dashboard.ai_note` is set - say that the dashboard's AI checks (heading vs description, garbled text) are waiting on an AI key that is not configured on the dashboard server, and list the products marked `ai_checks_pending` for a manual look. Open the `first_image` of suspicious products and judge blur yourself.
j. Technical: run pagespeed.py on the season page and 2 sub-pages. Targets: LCP < 2.5s, CLS < 0.1 on mobile. Report pass/fail.

k. Internal linking (check id: internal_links): run `python ../../tools/internal_links.py {season_url}` (add `--profiles` URLs for SEO profiles it did not find).
Report: (1) does the season page link to every sub-category and every SEO profile; (2) do category pages link to each other and back to the season page; (3) which SEO
profiles have NO inbound link from a category page or the season page (orphans) - these cannot rank; (4) anchor texts: keyword-rich or generic ("click here", "view all");
(5) does each category page link to the SEO profiles that belong to it (e.g. Speciality Gifts -> christmas masks/decorations profiles), and do profiles link back to their
category and the season page; (6) number of inbound links per page, lowest first. If the menu is JavaScript-built the tool will under-report: confirm in the browser
and say so. Give concrete fixes: "add link from <page> to <page> with anchor '<text>'". Report as `internal_links` in report.json.

l. Product order on key sub-category pages (check id: subcat_order): for the season's key sub-categories (the 5-6 that matter most for {season}, from section 4c and the
category list) open each one on mobile and desktop and read the first 12 products in order. Judge whether the order makes sense for a shopper: best sellers / in-stock / on-season
items first, not out-of-stock or unrelated items at the top; sensible grouping (e.g. one product type not split across the page); price order only if the category is about price;
no duplicates in the first screen; the right number of products above the fold. Give the current first 5 products, the problem, and the proposed order (or sort option, e.g.
"Best sellers" / "New" default) with a reason. Report as `product_order` in report.json. Use screenshot.py for each page you judge (shot field).

m. Thin pages: categories, sub-categories and SEO profiles with fewer than 8 products (check id: product_count): run `python ../../tools/product_count.py {season_url} --min 8`
(it finds the season's sub-category pages and find_online profiles the same way internal_links.py does, then counts the distinct product links on each; it waits and retries when
the site answers 429, takes a few minutes). Report as `product_counts` in report.json: how many pages were checked, how many are under 8, and every thin page (url, kind, product count,
fewest first) with a fix: "add products", "merge into <page>" or "do not link until it has 8+ products". List pages with status "empty" separately and say they need a browser check
(the grid may be built by JavaScript); list pages with status "error" with the reason. Say the count is of the first page load only. If the tool cannot read the pages at all (429 or a block),
mark the check not_checked with that exact reason; never estimate counts.

## Screenshots - IMPORTANT
The report becomes a PDF with its screenshots, so evidence must be visual. Take screenshots with screenshot.py into
`screenshots/` (season page mobile + desktop above the fold, the top of each sub-category, a search results page, an OOS
product page, any problem page). Reference them from report.json (the `shot` fields) by relative path, e.g. "screenshots/season-mobile.png". Only reference files that exist.

## Progress log (checks.json) - IMPORTANT
Keep `checks.json` in this directory up to date AS YOU GO (rewrite it after finishing each section, not only at the end,
because the run may be stopped at any time). It is a JSON list with one object per check, using exactly these ids:
{", ".join(c[0] for c in CHECKS)}
Each object: {{"id": "...", "status": "in_progress" | "checked" | "partial" | "not_checked", "evidence": "what you saw, 1 line",
"reason": "why it was not / only partly checked"}}. Use "checked" only when you really performed the check.
The portal shows these live to the team ("auditing now" / "up next"), so BEFORE you start each check write it as
"in_progress", and update it to its final status the moment you finish. Do one check at a time, in the order listed.

## Report format - report.json (IMPORTANT: the reader is a busy marketing manager)
Do NOT write prose paragraphs or a report.md. Write ONE JSON file, `report.json`, in this exact shape. The portal turns it into
the PDF with a fixed layout, so keep every text field SHORT (limits below) and make every fix concrete. Write it when all checks
are done (or as many as you could do), and say DONE.
{{
  "season": "Halloween",
  "headline": "one sentence, max 25 words: overall verdict + the single most important fix",
  "scorecard": [ {{"area": "Season page SEO", "status": "good|work|blocked", "finding": "max 15 words, with a number"}} ],
        // one row per audit area (8-14 rows). "blocked" = could not check (broken login, quota, no browser)
  "actions": [ {{
      "priority": 1,                      // 1 = do first. 5-9 actions, best first
      "title": "max 8 words, starts with a verb",
      "why": "max 25 words: the evidence, with numbers",
      "steps": ["max 18 words each - a concrete step someone can do today", "1-4 steps"],
      "owner": "SEO | Web dev | Content | Merchandising | Design | Ops",
      "effort": "S|M|L", "impact": "High|Med|Low",
      "where": "the exact URL(s) / page / product names this applies to",
      "shot": "screenshots/xxx.png  (optional, must exist)" }} ],
  "keywords": [ {{"keyword":"", "clicks":0, "impressions":0, "pos_90d":0.0, "pos_7d":0.0, "trend":"improving|steady|slipping",
                 "live_rank":"#5 or -", "bing_rank":"#7 or -", "do":"max 10 words"}} ],                          // top 10-15
  "seo_pages": [ {{"page":"/online/halloween", "title_len":51, "meta_len":153, "status":"good|work", "fix":"max 12 words"}} ],
  "seo_profiles": [ {{"slug":"find_online/halloween_mask", "state":"exists|missing", "linked": true,
                     "title":"ready-to-paste title tag (missing only)", "meta":"ready-to-paste meta description (missing only)"}} ],
  "search_tests": [ {{"term":"", "relevance":0.0, "verdict":"good|work", "note":"max 12 words", "shot":"search-tests/07-results.png"}} ],
  "stock": [ {{"product":"", "stock":"OOS|In stock", "similar_items": true, "views": 0}} ],
  "hygiene": {{"scanned_in_dashboard":"0/30", "needs_work":13, "note":"max 30 words, incl. the site-wide image-size finding",
              "products":[ {{"name":"", "issue":"max 12 words"}} ]}},
  "category_order": {{"current":["..."], "recommended":["..."]}},
  "music": [ {{"track":"", "artist":"", "isrc":"or null", "status":"verified|unverified"}} ],
  "copy_kit": {{"words":{{"Mood":["..."]}}, "hooks":["..."], "ctas":["..."], "hashtags":{{"Core":["#..."]}},
               "product_captions":[{{"product":"", "caption":"", "hashtags":["#..."]}}]}},
  "country_rankings": [ {{"keyword":"", "country":"us|uk|au|ca|ae", "rank":"#12 or -", "url":"ranking Kapruka URL or -", "competitor":"top result domain"}} ],
  "profile_rankings": [ {{"slug":"find_online/christmas_cake", "keyword":"", "google_rank":"#4 or -", "bing_rank":"#6 or -", "ranking_url":"URL that actually ranks", "note":"max 12 words"}} ],
  "internal_links": {{"summary":"max 25 words with numbers", "orphans":["url"], "missing":[ {{"from":"url", "to":"url", "anchor":"suggested anchor text"}} ],
                    "generic_anchors":0, "lowest_inbound":[ {{"page":"url", "inbound":0}} ]}},
  "product_counts": {{"min":8, "pages_checked":0, "thin_count":0, "empty_count":0, "error_count":0, "thin":[ {{"page":"url", "kind":"category|profile", "products":0, "fix":"max 15 words"}} ], "empty":["url"], "note":"max 20 words"}},
  "product_order": [ {{"page":"url", "first_products":["first 5 product names"], "problem":"max 15 words", "fix":"max 15 words - proposed order or sort option", "shot":"screenshots/xxx.png or null"}} ],
  "sales_trend": {{"total_units":0, "products":0, "excluded_units":0, "themes":[{{"theme":"", "units":0, "share_pct":0.0}}],
                  "trend":[{{"period":"", "units":0}}], "top_products":[{{"name":"", "theme":"", "units":0, "status":"selling|sold out|no recent sales"}}], "live_summary":{{"selling":0, "sold out":0, "no recent sales":0}}, "actions":["max 20 words each, 2-4 items"], "note":"units only, names truncated"}},
  "not_seen_this_year": {{"last_christmas_products":0, "not_seen_since":0, "since":"YYYY-01-01", "top":[{{"name":"", "theme":"", "units_last_christmas":0}}], "note":"max 25 words: needs a kapruka.com page check before treated as delisted"}},
  "content_ideas": [ {{"rank":1, "format":"image post|carousel|story|reel cover|product image set|page|faq", "image":"max 15 words: what is shown and text on it", "hook":"max 12 words", "target":"query or product", "evidence":"number + source", "link_to":"URL"}} ],
  "could_not_check": [ {{"item":"", "why":"max 15 words", "fix":"max 15 words - what to do so it works next time"}} ]
}}
Rules: every string is plain text (no markdown, no tables, no pipes). Numbers go in numeric fields. An action must be something a
named owner can do - never "consider" or "review". Order `actions` by impact x ease. Every blocked/missing item from the audit
appears in `could_not_check` with its fix. Omit a section's key if you did not check it. The file must be valid JSON.
"""


def _summarise(evt: dict) -> list[dict]:
    """Turn one stream-json line from the CLI into small UI events."""
    out = []
    t = evt.get("type")
    if t == "assistant":
        for b in evt.get("message", {}).get("content", []):
            if b.get("type") == "text" and b.get("text", "").strip():
                out.append({"kind": "say", "text": b["text"].strip()})
            elif b.get("type") == "tool_use":
                inp = b.get("input", {})
                detail = inp.get("command") or inp.get("url") or inp.get("query") or inp.get("file_path") or ""
                out.append({"kind": "tool", "text": f"{b.get('name')}  {str(detail)[:160]}"})
    elif t == "result":
        out.append({"kind": "result", "text": str(evt.get("result", ""))[:400],
                    "error": bool(evt.get("is_error"))})
    return out


def _has_report(rdir: Path) -> bool:
    return (rdir / "report.json").exists() or (rdir / "report.md").exists()


def _load_report(rdir: Path):
    """(report_dict | None, [validation errors]). Missing report.json -> (None, [])."""
    f = rdir / "report.json"
    if not f.exists():
        return None, []
    try:
        data = json.loads(f.read_text(encoding="utf8"))
    except ValueError as e:
        return None, [f"report.json is not valid JSON: {e}"]
    import report_render
    data = report_render.normalize(data) if isinstance(data, dict) else data
    return data, report_render.validate(data)


FIX_PROMPT = ("Your report.json failed validation. Fix these problems and rewrite the whole file (valid JSON, exactly the structure in "
              "your brief), then say DONE:\n- ")


RESUME_PROMPT = (
    "The connection to the API dropped mid-run. Continue the audit exactly where you left off. First read checks.json: "
    "do NOT redo any check marked checked; carry on with any in_progress check and then the remaining ones, in order. "
    "Keep updating checks.json as you go, reference screenshots from report.json, write report.json (the structured format in your brief) when finished, and say DONE."
)
TRANSIENT = ("api error", "connection", "stalled", "overloaded", "timed out", "econnreset", "rate limit")
MAX_RETRIES = 3


def _session_id(rdir: Path):
    """Claude CLI session id of this run (needed to resume the same conversation)."""
    try:
        for line in (rdir / "cli.jsonl").read_text(encoding="utf8", errors="replace").splitlines():
            if '"session_id"' in line:
                return json.loads(line).get("session_id")
    except (OSError, ValueError):
        pass
    return None


def _one_pass(run_id: str, prompt: str, resume_sid, append: bool) -> dict:
    """One CLI invocation. Returns {returncode, error_text, timed_out}."""
    st = RUN_STATE[run_id]
    rdir = RUNS / run_id
    cmd = [CLAUDE, "-p", "--output-format", "stream-json", "--verbose",
           "--permission-mode", "acceptEdits", "--allowedTools", ALLOWED_TOOLS]
    if resume_sid:
        cmd += ["--resume", resume_sid]
    if MODEL:
        cmd += ["--model", MODEL]
    res = {"returncode": None, "error_text": "", "timed_out": False}
    with open(rdir / "cli.jsonl", "a" if append else "w", encoding="utf8") as log:
        proc = subprocess.Popen(
            cmd, cwd=rdir, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf8", env={**os.environ, "PYTHONIOENCODING": "utf-8"})
        st["proc"] = proc
        proc.stdin.write(prompt)
        proc.stdin.close()

        def _timeout():
            res["timed_out"] = True
            _kill_tree(proc)

        timer = threading.Timer(MAX_MINUTES * 60, _timeout)
        timer.start()
        for line in proc.stdout:
            log.write(line)
            log.flush()
            try:
                evt = json.loads(line)
                st["events"].extend(_summarise(evt))
                if evt.get("type") == "result" and evt.get("is_error"):
                    res["error_text"] = str(evt.get("result", ""))
            except ValueError:
                if line.strip():
                    st["events"].append({"kind": "log", "text": line.strip()[:300]})
        proc.wait()
        timer.cancel()
        res["returncode"] = proc.returncode
    return res


def _run_agent(run_id: str, resume: bool = False):
    st = RUN_STATE[run_id]
    rdir = RUNS / run_id
    try:
        if resume:
            sid = _session_id(rdir)
            if not sid:
                raise RuntimeError("no saved Claude session for this run, so it cannot be resumed")
            prompt, append = RESUME_PROMPT, True
        else:
            sid, prompt, append = None, (rdir / "brief.md").read_text(encoding="utf8"), False
        attempt = 0
        while True:
            res = _one_pass(run_id, prompt, sid, append)
            if st.get("stopped") or res["timed_out"]:
                break
            if _has_report(rdir):
                _, rep_errs = _load_report(rdir)
                if not rep_errs or attempt >= MAX_RETRIES or not _session_id(rdir):
                    break
                attempt += 1
                st["events"].append({"kind": "say", "text": f"report.json needs fixing ({len(rep_errs)} problem(s)) - asking the agent to correct it "
                                                             f"(attempt {attempt}/{MAX_RETRIES})..."})
                sid, prompt, append = _session_id(rdir), FIX_PROMPT + "\n- ".join(rep_errs[:12]), True
                continue
            transient = any(k in res["error_text"].lower() for k in TRANSIENT) or (
                not res["error_text"] and res["returncode"] not in (0, None))
            sid = _session_id(rdir)
            if not transient or attempt >= MAX_RETRIES or not sid:
                break
            attempt += 1
            st["events"].append({"kind": "say", "text": f"Connection dropped ({res['error_text'][:80] or 'process ended'}). "
                                                         f"Resuming the same session - attempt {attempt}/{MAX_RETRIES}..."})
            time.sleep(15 * attempt)
            prompt, append = RESUME_PROMPT, True
        ok = _has_report(rdir) and res["returncode"] == 0
        st["status"] = "done" if ok else "failed"
        if not ok:
            why = ("stopped by user" if st.get("stopped") else "timed out" if res["timed_out"] else
                   res["error_text"][:160] or f"exit code {res['returncode']}, no report written")
            st["events"].append({"kind": "result", "text": f"Run failed: {why}. You can resume it from the Past runs list.", "error": True})
    except Exception as e:  # noqa: BLE001
        st["status"] = "failed"
        st["events"].append({"kind": "result", "text": f"Could not run Claude CLI: {e}", "error": True})
    finally:
        try:
            (rdir / "audit-log.md").write_text(build_log(run_id), encoding="utf8")
            if _has_report(rdir):
                st["events"].append({"kind": "say", "text": "Building the Kapruka PDF..."})
                make_run_pdf(run_id)
                st["events"].append({"kind": "say", "text": "PDF ready."})
        except Exception as e:  # noqa: BLE001
            st["events"].append({"kind": "result", "text": f"PDF not built: {e}", "error": True})
        (rdir / "meta.json").write_text(json.dumps({k: v for k, v in st.items() if k not in ("proc", "events")}), encoding="utf8")


def make_run_pdf(run_id: str) -> Path:
    from make_pdf import build_pdf, build_pdf_from_json
    import report_render
    rdir = RUNS / run_id
    st = RUN_STATE.get(run_id) or (json.loads((rdir / "meta.json").read_text(encoding="utf8"))
                                   if (rdir / "meta.json").exists() else {})
    rep, errs = _load_report(rdir)
    if rep is not None and not errs:        # structured report: designed PDF + clean markdown for the app view
        (rdir / "report.md").write_text(report_render.to_markdown(rep, rdir), encoding="utf8")
        return build_pdf_from_json(rdir, rep, st.get("season", ""), st.get("season_url", ""), st.get("started", ""),
                                   build_log(run_id, groups_only=True))
    return build_pdf(rdir, st.get("season", ""), st.get("season_url", ""), st.get("started", ""), build_log(run_id, for_pdf=True))


def _kill_tree(proc):
    """proc.kill() only ends the claude.CMD wrapper on Windows and leaves the
    real agent running, so end the whole tree."""
    if os.name == "nt":
        subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True)
    else:
        proc.kill()


# Every check the brief asks for. The agent reports a status per id in
# checks.json; any id it never reported is logged as NOT CHECKED, so a stopped
# or crashed run still produces an honest "what was / wasn't covered" list.
CHECKS = [
    ("music", "Music & reusable content (top season tracks + ISRC)"),
    ("kw_gsc", "Top keywords - Search Console, this year vs last year"),
    ("kw_ads", "Top keywords - Google Ads"),
    ("copy_hashtags", "Copywriting words & hashtags for the season"),
    ("kw_bing", "Keyword rankings on Bing"),
    ("content_ideas", "Top content ideas to create, from the audit data"),
    ("sales_trend", "Last Christmas sales trend by product and theme (Christmas only)"),
    ("not_seen_year", "Last Christmas products not sold this year (not seen since 1 Jan)"),
    ("kw_countries", "Rankings in other countries (US/UK/AU/CA/UAE) + country storefronts"),
    ("app_logo", "App / mobile logo changes with the season"),
    ("page_seo", "Season page + sub-pages: H1 and meta description SEO"),
    ("fold", "Top-of-fold analysis (mobile + desktop)"),
    ("subcat_top", "Click All Items + every sub-category: top-of-page content consistent"),
    ("subcat_order", "Products on key sub-category pages arranged well (order, best sellers, in stock first)"),
    ("cat_order", "Category order by season relevance"),
    ("seo_profiles", "Missing SEO profile pages (find_online/...)"),
    ("seo_profile_rank", "SEO profile pages: Google + Bing rank of each page"),
    ("internal_links", "Internal linking: season page, category pages, SEO profiles"),
    ("product_count", "Thin pages: categories, sub-categories and SEO profiles with fewer than 8 products"),
    ("search_live", "Live search test of top season keywords"),
    ("search_suggest", "Search suggestions appear and are relevant"),
    ("oos_ga4", "GA4 out-of-stock events for season products"),
    ("oos_similar", "Similar items shown on OOS pages"),
    ("similar_instock", "Similar items visible on in-stock season product pages"),
    ("tabs", "Tabs / filter / sort experience"),
    ("hygiene30", "Hygiene audit of top 30 products"),
    ("pagespeed", "PageSpeed: LCP < 2.5s, CLS < 0.1 on mobile"),
]

# How the UI groups the checks (order matters - it is the order they are shown in).
CHECK_GROUPS = [
    ("Keywords & content", ["music", "kw_gsc", "kw_ads", "kw_bing", "kw_countries", "copy_hashtags", "content_ideas", "sales_trend", "not_seen_year"]),
    ("Season page", ["app_logo", "page_seo", "fold", "subcat_top", "subcat_order", "cat_order", "seo_profiles", "seo_profile_rank", "internal_links", "product_count"]),
    ("Search", ["search_live", "search_suggest"]),
    ("Stock & similar items", ["oos_ga4", "oos_similar", "similar_instock"]),
    ("Experience & quality", ["tabs", "hygiene30", "pagespeed"]),
]
GROUP_OF = {cid: g for g, ids in CHECK_GROUPS for cid in ids}


def build_log(run_id: str, for_pdf: bool = False, groups_only: bool = False):
    """audit-log.md: what was checked, partially checked, not checked, plus the
    trail of everything the agent actually ran. Works on finished, failed or
    stopped runs."""
    rdir = RUNS / run_id
    st = RUN_STATE.get(run_id) or (json.loads((rdir / "meta.json").read_text(encoding="utf8"))
                                   if (rdir / "meta.json").exists() else {})
    reported = {}
    cj = rdir / "checks.json"
    if cj.exists():
        try:
            for c in json.loads(cj.read_text(encoding="utf8")):
                reported[c.get("id")] = c
        except ValueError:
            pass
    # Evidence from the CLI log: a tool that ran means data was pulled even if the
    # agent never got to write checks.json. Only ever "partial" - pulling the data
    # is not the same as having analysed it.
    # Only commands the agent actually executed count - NOT the whole log, which
    # also contains the brief text it read (that names every tool).
    ran = ""
    if (rdir / "cli.jsonl").exists():
        for line in (rdir / "cli.jsonl").read_text(encoding="utf8", errors="replace").splitlines():
            try:
                evt = json.loads(line)
            except ValueError:
                continue
            if evt.get("type") == "assistant":
                for b in evt.get("message", {}).get("content", []):
                    if b.get("type") == "tool_use" and b.get("name") == "Bash":
                        ran += (b.get("input", {}).get("command") or "") + "\n"
    for cid, tool in {"kw_gsc": "gsc_keywords.py", "oos_ga4": "ga4_oos.py",
                      "pagespeed": "pagespeed.py", "page_seo": "fetch_page.py"}.items():
        if cid not in reported and f"tools/{tool}" in ran:
            reported[cid] = {"id": cid, "status": "partial",
                             "evidence": f"{tool} ran and returned data, but the run ended before it was analysed"}
    groups = {"checked": [], "partial": [], "not_checked": []}
    for cid, label in CHECKS:
        c = dict(reported.get(cid, {}))
        if c.get("status") == "in_progress":          # run ended while this one was underway
            c["status"], c["evidence"] = "partial", c.get("evidence") or "was in progress when the run ended"
        status = c.get("status") if c.get("status") in groups else "not_checked"
        groups[status].append((label, c.get("evidence") or c.get("reason") or
                               ("never reached - run ended before this check" if cid not in reported else "")))
    trail = []
    lg = rdir / "cli.jsonl"
    if lg.exists():
        for line in lg.read_text(encoding="utf8", errors="replace").splitlines():
            try:
                evt = json.loads(line)
            except ValueError:
                continue
            if evt.get("type") == "assistant":
                for b in evt.get("message", {}).get("content", []):
                    if b.get("type") == "tool_use":
                        i = b.get("input", {})
                        trail.append(f"- {b.get('name')}: {str(i.get('command') or i.get('url') or i.get('query') or i.get('file_path') or '')[:200]}")
    if groups_only:
        return {"Checked": [l for l, _ in groups["checked"]], "Partly checked": [l for l, _ in groups["partial"]],
                "Not checked": [l for l, _ in groups["not_checked"]]}
    if for_pdf:
        # Clean version for the PDF: coverage only, no run ids or raw action trail.
        out = ["## Audit coverage", ""]
        for k in ("checked", "partial", "not_checked"):
            out.append(f"### {({'checked': 'Checked', 'partial': 'Partly checked', 'not_checked': 'Not checked'})[k]} ({len(groups[k])})")
            out += [f"- **{l}**" + (f" - {n}" if n else "") for l, n in groups[k]] or ["- none"]
            out.append("")
        return "\n".join(out) + "\n"
    out = [f"# Audit log - {st.get('season', '')} ({run_id})",
           f"- Season page: {st.get('season_url', '')}", f"- Started: {st.get('started', '')}",
           f"- Status: {st.get('status', '')}{' (stopped by user)' if st.get('stopped') else ''}",
           f"- Report written: {'yes' if _has_report(rdir) else 'no'}", ""]
    titles = {"checked": "Checked", "partial": "Partly checked", "not_checked": "Not checked"}
    for k in ("checked", "partial", "not_checked"):
        out.append(f"## {titles[k]} ({len(groups[k])})")
        out += [f"- {l}" + (f" - {n}" if n else "") for l, n in groups[k]] or ["- none"]
        out.append("")
    out += [f"## Everything the agent ran ({len(trail)} actions)"] + (trail or ["- nothing recorded"])
    return "\n".join(out) + "\n"


@app.get("/api/check-link")
def api_check_link(season: str, url: str):
    """The form calls this so people see straight away whether the link is a real season page."""
    return check_season_link(season.strip(), url.strip())


@app.post("/api/runs")
def start_run(req: RunRequest):
    if not CLAUDE:
        raise HTTPException(500, "The 'claude' CLI was not found on PATH. Install Claude Code and log in first.")
    if not req.season.strip() or not req.season_url.startswith("http"):
        raise HTTPException(400, "Season name and a full season page link (https://...) are required.")
    chk = check_season_link(req.season.strip(), req.season_url.strip())
    if chk["level"] == "block":
        raise HTTPException(400, chk["message"])                      # a homepage/generic page is never audited
    if chk["level"] == "warn" and not req.force:
        raise HTTPException(409, chk["message"] + " Press Start audit again to run it anyway.")
    run_id = time.strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]
    rdir = RUNS / run_id
    rdir.mkdir(parents=True)
    (rdir / "brief.md").write_text(build_brief(req.season.strip(), req.season_url.strip(), req.site, req.words), encoding="utf8")
    RUN_STATE[run_id] = {"id": run_id, "season": req.season.strip(), "season_url": req.season_url.strip(),
                         "started": time.strftime("%Y-%m-%d %H:%M:%S"), "status": "running", "events": []}
    (rdir / "meta.json").write_text(json.dumps({k: v for k, v in RUN_STATE[run_id].items() if k != "events"}), encoding="utf8")
    threading.Thread(target=_run_agent, args=(run_id,), daemon=True).start()
    return {"id": run_id}


@app.post("/api/runs/{run_id}/resume")
def resume_run(run_id: str):
    """Continue a failed / interrupted run in its own Claude session, from checks.json."""
    rdir = RUNS / run_id
    if ".." in run_id or not rdir.is_dir():
        raise HTTPException(404, "Unknown run")
    st = RUN_STATE.get(run_id)
    if st and st.get("status") == "running":
        raise HTTPException(409, "Already running")
    if not CLAUDE:
        raise HTTPException(500, "The 'claude' CLI was not found on PATH.")
    if not _session_id(rdir):
        raise HTTPException(400, "This run has no saved Claude session, so it cannot be resumed. Start a new run.")
    meta = json.loads((rdir / "meta.json").read_text(encoding="utf8")) if (rdir / "meta.json").exists() else {"id": run_id}
    RUN_STATE[run_id] = {**meta, "status": "running", "stopped": False, "events": [],
                         "resumed": int(meta.get("resumed", 0)) + 1}
    threading.Thread(target=_run_agent, args=(run_id, True), daemon=True).start()
    return {"id": run_id}


RUN_ID_RE = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{4}$")


@app.delete("/api/runs/{run_id}")
def delete_run(run_id: str):
    """Permanently delete a run's folder (brief, log, report, screenshots, PDF). Refuses a running audit."""
    rdir = (RUNS / run_id).resolve()
    if not RUN_ID_RE.match(run_id) or rdir.parent != RUNS.resolve() or not rdir.is_dir():
        raise HTTPException(404, "Unknown run")
    st = RUN_STATE.get(run_id)
    if st and st.get("status") == "running":
        raise HTTPException(409, "This run is still running - stop it first, then delete it.")
    shutil.rmtree(rdir)
    RUN_STATE.pop(run_id, None)
    return {"deleted": run_id}


def _progress(rdir: Path) -> dict:
    """{done, partial, total} from checks.json, for the runs list."""
    done = partial = 0
    try:
        for c in json.loads((rdir / "checks.json").read_text(encoding="utf8")):
            done += c.get("status") == "checked"
            partial += c.get("status") == "partial"
    except (OSError, ValueError):
        pass
    return {"done": done, "partial": partial, "total": len(CHECKS)}


@app.get("/api/checks")
def all_checks():
    """The planned checks, grouped - shown on the start screen so people know what an audit covers."""
    by_id = dict(CHECKS)
    return [{"group": g, "checks": [{"id": i, "label": by_id[i]} for i in ids]} for g, ids in CHECK_GROUPS]


@app.get("/kapruka-logo.jpg")
def logo():
    return FileResponse(ROOT.parent / "kapruka_com_logo.jpg", media_type="image/jpeg")


@app.get("/api/runs")
def list_runs():
    rows = []
    for d in sorted(RUNS.iterdir(), reverse=True):
        st = RUN_STATE.get(d.name)
        if st:
            rows.append({**{k: v for k, v in st.items() if k not in ("proc", "events")}, "progress": _progress(d)})
        elif (d / "meta.json").exists():
            m = json.loads((d / "meta.json").read_text(encoding="utf8"))
            if m.get("status") == "running":
                m["status"] = "interrupted"      # server stopped mid-run; partial work is still on disk
            m["progress"] = _progress(d)
            rows.append(m)
    return rows


@app.get("/api/runs/{run_id}/stream")
async def stream(run_id: str):
    st = RUN_STATE.get(run_id)
    if not st:
        raise HTTPException(404, "Unknown or finished-before-restart run")

    async def gen():
        i = 0
        while True:
            while i < len(st["events"]):
                yield f"data: {json.dumps(st['events'][i])}\n\n"; i += 1
            if st["status"] != "running":
                yield f"event: end\ndata: {json.dumps({'status': st['status']})}\n\n"; return
            await asyncio.sleep(1)
    return StreamingResponse(gen(), media_type="text/event-stream")


@app.post("/api/runs/{run_id}/stop")
def stop(run_id: str):
    st = RUN_STATE.get(run_id)
    if not st or "proc" not in st:
        raise HTTPException(404, "Not running")
    _kill_tree(st["proc"])
    st["stopped"] = True
    return {"ok": True}


@app.get("/api/runs/{run_id}/report", response_class=PlainTextResponse)
def report(run_id: str):
    rdir = RUNS / run_id
    if ".." in run_id or not _has_report(rdir):
        raise HTTPException(404, "No report yet")
    if (rdir / "report.json").exists() and not (rdir / "report.md").exists():
        rep, errs = _load_report(rdir)
        if rep is not None and not errs:
            import report_render
            (rdir / "report.md").write_text(report_render.to_markdown(rep, rdir), encoding="utf8")
    p = rdir / "report.md"
    if not p.exists():
        raise HTTPException(404, "No readable report yet")
    return p.read_text(encoding="utf8")


@app.get("/api/runs/{run_id}/checks")
def run_checks(run_id: str):
    """Live checkpoint list: every planned check with its state, in order.
    state: done | partial | now | next | skipped (run over, never reached)."""
    rdir = RUNS / run_id
    if ".." in run_id or not rdir.is_dir():
        raise HTTPException(404, "Unknown run")
    st = RUN_STATE.get(run_id) or {}
    running = st.get("status") == "running"
    reported = {}
    try:
        for c in json.loads((rdir / "checks.json").read_text(encoding="utf8")):
            reported[c.get("id")] = c
    except (OSError, ValueError):
        pass
    out = []
    for cid, label in CHECKS:
        c = reported.get(cid, {})
        s = c.get("status")
        state = {"in_progress": "now", "checked": "done", "partial": "partial"}.get(s)
        if not state:
            state = "next" if running else "skipped"
        elif state == "now" and not running:
            state = "partial"
        out.append({"id": cid, "label": label, "group": GROUP_OF.get(cid, ""), "state": state,
                    "note": c.get("evidence") or c.get("reason") or ""})
    return {"running": running, "checks": out,
            "screenshots": sorted(p.name for p in (rdir / "screenshots").glob("*.png")) if (rdir / "screenshots").exists() else []}


@app.get("/api/runs/{run_id}/pdf")
def run_pdf(run_id: str, rebuild: bool = False):
    rdir = RUNS / run_id
    if ".." in run_id or not _has_report(rdir):
        raise HTTPException(404, "No report to build a PDF from yet")
    pdf = rdir / "report.pdf"
    if rebuild or not pdf.exists():
        try:
            make_run_pdf(run_id)
        except Exception as e:  # noqa: BLE001
            raise HTTPException(500, f"PDF failed: {e}")
    return FileResponse(pdf, media_type="application/pdf", filename=f"season-audit-{run_id}.pdf")


@app.get("/api/runs/{run_id}/screenshots/{name}")
def run_shot(run_id: str, name: str):
    p = RUNS / run_id / "screenshots" / name
    if ".." in run_id + name or not p.exists():
        raise HTTPException(404)
    return FileResponse(p)


@app.get("/api/runs/{run_id}/log", response_class=PlainTextResponse)
def run_log(run_id: str):
    if ".." in run_id or not (RUNS / run_id).is_dir():
        raise HTTPException(404, "Unknown run")
    text = build_log(run_id)                      # rebuilt on demand so stopped runs are current
    (RUNS / run_id / "audit-log.md").write_text(text, encoding="utf8")
    return text


@app.get("/")
def index():
    return FileResponse(ROOT / "static" / "index.html")
