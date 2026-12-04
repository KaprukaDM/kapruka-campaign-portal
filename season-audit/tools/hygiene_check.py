#!/usr/bin/env python3
"""Hygiene audit of a season page's top products, using the Page Hygiene dashboard API.

  python ../../tools/hygiene_check.py SEASON_PAGE_URL --season halloween [--top 30]
  python ../../tools/hygiene_check.py --urls-file urls.txt --season halloween

For each of the first N products on the season page (in page order):
  1. DASHBOARD  looks the product up in https://pricelens.lanka.info/hygiene/ (its JSON API) and
                reports the dashboard's own flags + reasons (the dashboard's daily scan is the
                authority: blurry photos, cut-off names, thin/illegible descriptions, heading vs
                description mismatch, out-of-stock-but-visited).
  2. MEASURED   the dashboard only scans a subset of the catalogue and has not reached most seasonal
                products, so every product page is ALSO measured here with the same criteria that
                can be computed from the page: image count, photo resolution, description length,
                wall-of-text blocks, name completeness, stock, and season relevance.
  3. SCAN NOW   any product the dashboard has never scanned is sent to its own "Check a page now" endpoint
                (POST /hygiene/api/check-url, ~13s each, 3 at a time) so the dashboard's full verdict - including
                the checks that cannot be computed from HTML - is available for ALL the products, not only the
                few it happened to scan on its daily run. Use --no-scan to skip this (read-only mode).
                NOTE: those scans are saved in the dashboard as "manual check" rows (that is what the button does).
Prints JSON. 'ai_checks_pending' marks products whose heading/description checks are still waiting because
the dashboard has no AI key configured on its server.
"""
import argparse, io, json, os, re, sys, time, urllib.request
from html.parser import HTMLParser
from urllib.parse import urljoin

sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (utf-8 stdout)

ap = argparse.ArgumentParser()
ap.add_argument("page", nargs="?", help="season page URL")
ap.add_argument("--urls-file")
ap.add_argument("--season", default="")
ap.add_argument("--top", type=int, default=30)
ap.add_argument("--no-scan", action="store_true", help="do not ask the dashboard to scan unseen products")
a = ap.parse_args()

UA = {"User-Agent": "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"}
HYG = os.environ.get("HYGIENE_URL", "https://pricelens.lanka.info/hygiene")
MIN_IMAGES, MIN_DESC_WORDS, MAX_BLOCK, MIN_PX = 2, 25, 900, 700   # the image CDN never serves more than 700px


def get(url, binary=False, timeout=45):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        data = r.read()
    return data if binary else data.decode("utf8", "replace")


def code(u):
    m = re.search(r"/kid/([^/?#]+)", u)
    return m.group(1).lower() if m else u.rstrip("/").rsplit("/", 1)[-1].lower()


# ---------------------------------------------------------------- 1. top products on the season page
if a.urls_file:
    urls = [l.strip() for l in open(a.urls_file, encoding="utf8") if l.strip()]
else:
    if not a.page:
        sys.exit("give a season page URL or --urls-file")
    html = get(a.page)
    seen, urls = set(), []
    for href in re.findall(r'href="([^"]*?/buyonline/[^"]+)"', html):
        u = urljoin(a.page, href).split("#")[0]
        if u not in seen:
            seen.add(u); urls.append(u)
urls = urls[: a.top]

# ---------------------------------------------------------------- 2. dashboard data (one call)
dash, flag_defs, dash_err = {}, {}, None
try:
    data = json.loads(get(f"{HYG}/api/products?only_flagged=false", timeout=60))
    flag_defs = json.loads(get(f"{HYG}/api/flags"))
    dash = {code(i["url"]): i for i in data.get("items", [])}
    dash_total = data.get("total_scanned")
except Exception as e:  # noqa: BLE001
    dash_err = f"hygiene API unreachable: {e}"
    dash_total = None


def scan_now(u):
    """Ask the dashboard to fetch + check this page now. Returns (code, item | None, error | None)."""
    req = urllib.request.Request(f"{HYG}/api/check-url", data=json.dumps({"url": u}).encode(), method="POST",
                                 headers={**UA, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            return code(u), json.loads(r.read().decode("utf8", "replace")), None
    except Exception as e:  # noqa: BLE001
        return code(u), None, str(e)[:100]


fresh, scan_errors = {}, []
if not a.no_scan and dash_err is None:
    todo = [u for u in urls if code(u) not in dash]
    if todo:
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=3) as ex:
            for c, item, err in ex.map(scan_now, todo):
                if item:
                    fresh[c] = item
                else:
                    scan_errors.append(f"{c}: {err}")


def dash_flags(item):
    fl = item.get("flags") or []
    if isinstance(fl, str):
        try: fl = json.loads(fl.replace("'", '"'))
        except ValueError: fl = [fl]
    rs = item.get("flag_reasons") or {}
    return [{"flag": f, "label": flag_defs.get(f, {}).get("label", f),
             "reason": rs.get(f) if isinstance(rs, dict) else None} for f in fl]


# ---------------------------------------------------------------- 3. measure the page
class Desc(HTMLParser):
    """Text blocks inside <div class="detailDescription">, split on <p>/<br>/<li>."""
    def __init__(s):
        super().__init__(convert_charrefs=True); s.depth = 0; s.blocks = [""]; s.on = False
    def handle_starttag(self, t, at):
        at = dict(at)
        if t == "div" and "detailDescription" in (at.get("class") or ""):
            s_on = True; self.on = True; self.depth = 1; return
        if self.on:
            if t == "div": self.depth += 1
            if t in ("p", "br", "li", "tr", "h1", "h2", "h3", "h4"): self.blocks.append("")
    def handle_endtag(self, t):
        if self.on and t == "div":
            self.depth -= 1
            if self.depth == 0: self.on = False
    def handle_data(self, d):
        if self.on and d.strip(): self.blocks[-1] += " " + d.strip()


def measure(url, season):
    out = {"url": url, "name": None, "images": 0, "first_image": None, "first_image_px": None, "desc_words": 0,
           "longest_block_chars": 0, "availability": None, "season_relevant": None, "measured_flags": [], "error": None}
    try:
        h = get(url)
    except Exception as e:  # noqa: BLE001
        out["error"] = str(e)[:120]; return out
    m = re.search(r"<h1[^>]*>(.*?)</h1>", h, re.S)
    out["name"] = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", m.group(1))).strip() if m else None
    # Gallery size, by the two ways the site publishes product photos:
    #   partner products  .../<code>_1.jpg, _2.jpg ...   (raw files on partnercentral)
    #   Kapruka's own     width=64 thumbnail strip on static2/www (distinct file names)
    imgs = sorted(set(re.findall(r"https?://partnercentral\.kapruka\.com/[^\"' )]+?_\d+\.(?:jpg|jpeg|png|webp)", h)))
    thumbs = {u.split("?")[0].rsplit("/", 1)[-1].lower()
              for u in re.findall(r'https?://[^"\' )]*?width=64[^"\' )]*?\.(?:jpg|jpeg|png|webp)', h, re.I)
              if "/shops/" in u}
    out["images"] = max(len(imgs), len(thumbs))
    out["first_image"] = imgs[0] if imgs else (re.search(r'property="og:image" content="([^"]+)"', h) or [None, None])[1]
    if out["first_image"]:
        try:
            from PIL import Image
            im = Image.open(io.BytesIO(get(out["first_image"], binary=True, timeout=30)))
            out["first_image_px"] = f"{im.width}x{im.height}"
            if min(im.size) < MIN_PX:
                out["measured_flags"].append({"flag": "low_resolution", "reason": f"main photo is {im.width}x{im.height}, under {MIN_PX}px"})
        except Exception:  # noqa: BLE001
            pass
    d = Desc(); d.feed(h)
    blocks = [b.strip() for b in d.blocks if b.strip()]
    text = " ".join(blocks)
    out["desc_words"] = len(text.split())
    out["longest_block_chars"] = max((len(b) for b in blocks), default=0)
    av = re.search(r'product:availability" content="([^"]+)"', h)
    out["availability"] = av.group(1) if av else None
    nm = (out["name"] or "")
    out["season_relevant"] = bool(season and re.search(re.escape(season), nm + " " + text, re.I))
    f = out["measured_flags"]
    if not nm or len(nm) < 8 or re.search(r"\b(for|with|and|of|the|a)\s*$", nm, re.I):
        f.append({"flag": "name_incomplete", "reason": f"name looks cut off or empty: {nm!r}"})
    if out["images"] < MIN_IMAGES:
        f.append({"flag": "single_image", "reason": f"{out['images']} product photo(s); shoppers expect {MIN_IMAGES}+"})
    if out["desc_words"] < MIN_DESC_WORDS:
        f.append({"flag": "thin_description", "reason": f"only {out['desc_words']} words of description"})
    if out["longest_block_chars"] > MAX_BLOCK:
        f.append({"flag": "description_wall_of_text", "reason": f"one unbroken block of {out['longest_block_chars']} characters"})
    if out["availability"] and "in stock" not in out["availability"].lower():
        f.append({"flag": "out_of_stock", "reason": f"availability: {out['availability']}"})
    if season and not out["season_relevant"]:
        f.append({"flag": "not_season_relevant", "reason": f"name/description never mention '{season}'"})
    return out


rows = []
for pos, u in enumerate(urls, 1):
    m = measure(u, a.season)
    di = dash.get(code(u)) or fresh.get(code(u))
    m.update(position=pos, in_dashboard=bool(dash.get(code(u))), scanned_now=code(u) in fresh,
             dashboard_flags=dash_flags(di) if di else [], dashboard_checked=(di or {}).get("batch_date"),
             ai_checks_pending=bool((di or {}).get("needs_manual_review")))
    # The dashboard's own photo count is the authority when it has one: page-reading undercounts on custom-gift pages
    # (e.g. a mug with 1 real photo reads as 0). Recompute the single-photo flag from it.
    if di and di.get("image_count") is not None:
        m["images_own_count"], m["images"] = m["images"], int(di["image_count"])
        m["measured_flags"] = [f for f in m["measured_flags"] if f["flag"] != "single_image"]
        if m["images"] < MIN_IMAGES:
            m["measured_flags"].append({"flag": "single_image", "reason": f"{m['images']} product photo(s) per the dashboard; shoppers expect {MIN_IMAGES}+"})
    m["verdict"] = ("needs_work" if (m["dashboard_flags"] or m["measured_flags"]) else "ok") if not m["error"] else "could_not_load"
    rows.append(m)
    time.sleep(0.4)

flag_counts = {}
for r in rows:
    for f in r["dashboard_flags"] + r["measured_flags"]:
        flag_counts[f["flag"]] = flag_counts.get(f["flag"], 0) + 1
sizes = {r["first_image_px"] for r in rows if r["first_image_px"]}
image_note = (f"Every main photo is served at {sizes.pop()} - the image CDN returns nothing larger even when asked, so the 800x800 minimum "
              "in the season checklist cannot be met on any product. This is one site-wide finding, not a per-product flag."
              if len(sizes) == 1 else None)
print(json.dumps({
    "season": a.season, "image_size_note": image_note, "checked": len(rows), "dashboard": {"reachable": dash_err is None, "error": dash_err, "total_scanned": dash_total,
        "already_scanned": sum(r["in_dashboard"] for r in rows), "scanned_now": sum(r["scanned_now"] for r in rows),
        "not_scanned": sum(not r["in_dashboard"] and not r["scanned_now"] for r in rows), "scan_errors": scan_errors,
        "ai_checks_pending": sum(r["ai_checks_pending"] for r in rows),
        "ai_note": ("Heading-vs-description and garbled-text checks wait on an AI key that is not set on the dashboard server; "
                    "those products are marked ai_checks_pending.") if any(r["ai_checks_pending"] for r in rows) else None},
    "needs_work": sum(r["verdict"] == "needs_work" for r in rows), "ok": sum(r["verdict"] == "ok" for r in rows),
    "flag_counts": dict(sorted(flag_counts.items(), key=lambda kv: -kv[1])),
    "limits": "Products the dashboard had not scanned were scanned now through its own check-url endpoint. Where ai_checks_pending is true "
              "the AI-based checks (heading vs description, garbled text) did not run - look at those products yourself.",
    "products": rows}, indent=1, ensure_ascii=False))
