#!/usr/bin/env python3
"""Out-of-stock audit for a season: which seasonal products shoppers keep landing on while sold out.

  python ../../tools/oos_audit.py halloween [--days 30] [--top 60] [--page URL] [--shots-dir screenshots] [--workers 3]

1. GA4  out_of_stock_view events for the season (30 days and 7 days) = demand that hit a sold-out page.
2. LIVE every product page is opened in a real Chrome (the Similar-products grid and Aloka card are drawn by
        JavaScript, so page HTML is not enough) and checked NOW: still sold out or restocked, the partner/brand,
        price, whether a "Similar products" grid is shown and how many items, and whether Aloka's
        "Find something similar" button is there. Pages are opened by product code (/buyonline/x/kid/<code>).
3. PAGE  where each sold-out product sits on the season landing page (a sold-out item high on the page wastes it).
Screenshots of the highest-demand sold-out products without a similar-products grid go to --shots-dir.
Prints JSON. Opens ~1 page per product, 3 at a time; 60 products take about 4 minutes.
"""
import argparse, json, os, re, subprocess, sys, tempfile, urllib.request

sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (loads .env, utf-8 stdout)

HERE = os.path.dirname(os.path.abspath(__file__))
UA = {"User-Agent": "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"}

PAGE_JS = """() => {
  const vis = e => { if (!e) return false; const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const meta = p => (document.querySelector('meta[property="' + p + '"]') || {}).content || '';
  const out = { brand: meta('product:brand'), price: meta('product:price:amount'), availability: meta('product:availability'),
                name: ((document.querySelector('h1') || {}).innerText || document.title || '').replace(/\\s+/g, ' ').trim().slice(0, 90) };
  const cart = document.querySelector('.divcart, [onclick*="submitCart"]');
  out.cart_visible = vis(cart);
  out.aloka_card = vis(document.querySelector('.aloka-oos'));
  // the "Similar products" grid: find its heading, then climb until the container holds product links
  const head = [...document.querySelectorAll('h1,h2,h3,h4,h5,div,span,p')].find(e => e.children.length < 3 && /^similar products$/i.test((e.innerText || '').trim()) && vis(e));
  out.similar_grid = false; out.similar_count = 0;
  if (head) {
    let n = head;
    for (let i = 0; i < 6 && n; i++, n = n.parentElement) {
      const hrefs = new Set([...n.querySelectorAll('a[href*="/buyonline/"]')].map(a => a.getAttribute('href')));
      if (hrefs.size >= 3) { out.similar_grid = true; out.similar_count = hrefs.size; break; }
    }
  }
  return out;
}"""


def ga4_rows(term, days, limit):
    out = subprocess.run([sys.executable, os.path.join(HERE, "ga4_oos.py"), term, "--days", str(days), "--limit", str(limit)],
                         capture_output=True, text=True, encoding="utf8", timeout=180).stdout
    return {r["product_code"]: r for r in json.loads(out)["rows"]}


# ----------------------------------------------------------------------------- worker: real-browser checks
def worker(codes_file, out_file, shots_dir, shot_codes):
    from playwright.sync_api import sync_playwright
    codes = json.load(open(codes_file, encoding="utf8"))
    res = {}
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        ctx = b.new_context(viewport={"width": 1280, "height": 900}, locale="en-US")
        for c in codes:
            pg = ctx.new_page()
            row = {"code": c, "error": None}
            try:
                pg.goto(f"https://www.kapruka.com/buyonline/x/kid/{c}", wait_until="load", timeout=60000)
                pg.wait_for_timeout(3500)
                if "security verification" in pg.inner_text("body")[:300].lower():
                    row["error"] = "blocked by Cloudflare bot check"
                else:
                    pg.evaluate("window.scrollTo(0, document.body.scrollHeight)")
                    pg.wait_for_timeout(2200)
                    row.update(pg.evaluate(PAGE_JS))
                    if c in shot_codes:
                        os.makedirs(shots_dir, exist_ok=True)
                        pg.evaluate("window.scrollTo(0, 0)")
                        pg.wait_for_timeout(500)
                        path = os.path.join(shots_dir, f"oos-{c}.png")
                        pg.screenshot(path=path, full_page=False)
                        row["shot"] = path
            except Exception as e:  # noqa: BLE001
                row["error"] = str(e)[:120]
            res[c] = row
            pg.close()
        b.close()
    json.dump(res, open(out_file, "w", encoding="utf8"), ensure_ascii=False)


def season_page_positions(url):
    try:
        html = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=45).read().decode("utf8", "replace")
    except Exception:  # noqa: BLE001
        return {}, 0
    seen, order = set(), []
    for href in re.findall(r'href="([^"]*?/buyonline/[^"]+)"', html):
        m = re.search(r"/kid/([^/?#]+)", href)
        if m and m.group(1).lower() not in seen:
            seen.add(m.group(1).lower()); order.append(m.group(1).lower())
    return {c: i + 1 for i, c in enumerate(order)}, len(order)


if __name__ == "__main__":
    if "--worker" in sys.argv:
        i = sys.argv.index("--worker")
        worker(sys.argv[i + 1], sys.argv[i + 2], sys.argv[i + 3], set(json.loads(sys.argv[i + 4])))
        sys.exit(0)

    ap = argparse.ArgumentParser()
    ap.add_argument("season")
    ap.add_argument("--days", type=int, default=30)
    ap.add_argument("--top", type=int, default=60)
    ap.add_argument("--page", default="")
    ap.add_argument("--shots-dir", default="screenshots")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--codes", default="", help="comma-separated product codes: check only these (e.g. the ones that reported sold out yesterday)")
    a = ap.parse_args()
    term = a.season.lower()

    long_rows, week_rows = ga4_rows(term, a.days, 400), ga4_rows(term, 7, 400)
    prods = []
    for c, r in long_rows.items():
        prods.append({"code": c, "ga4_name": r["product_name"], "views_30d": r["oos_views"], "views_7d": week_rows.get(c, {}).get("oos_views", 0)})
    prods.sort(key=lambda x: -x["views_30d"])
    total_30, total_7 = sum(p["views_30d"] for p in prods), sum(p["views_7d"] for p in prods)
    if a.codes:
        want = {c.strip() for c in a.codes.split(",") if c.strip()}
        prods = [p for p in prods if p["code"] in want]
    check = prods[: a.top]

    tmp = tempfile.mkdtemp()
    n = max(1, min(a.workers, len(check)))
    slices = [[p["code"] for p in check[i::n]] for i in range(n)]
    shot_candidates = [p["code"] for p in check[:12]]               # screenshots only for the highest-demand ones
    procs = []
    for i, sl in enumerate(slices):
        cf, of = os.path.join(tmp, f"codes{i}.json"), os.path.join(tmp, f"out{i}.json")
        json.dump(sl, open(cf, "w", encoding="utf8"))
        procs.append((subprocess.Popen([sys.executable, os.path.abspath(__file__), "--worker", cf, of, a.shots_dir, json.dumps(shot_candidates)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL), of))
    live = {}
    for pr, of in procs:
        pr.wait()
        if os.path.exists(of):
            live.update(json.load(open(of, encoding="utf8")))

    page_url = a.page or f"https://www.kapruka.com/online/{term.replace(' ', '_')}"
    pos, page_total = season_page_positions(page_url)
    rows = []
    for p in check:
        L = live.get(p["code"], {})
        removed = str(L.get("name", "")).lower().startswith("404")          # page no longer exists
        still_oos = None if L.get("error") else (False if removed else (not L.get("cart_visible")))
        rows.append({**p, "name": L.get("name") or p["ga4_name"], "partner": L.get("brand") or "", "price": L.get("price") or "",
                     "sold_out_now": still_oos, "similar_grid": L.get("similar_grid"), "similar_count": L.get("similar_count"),
                     "aloka_card": L.get("aloka_card"), "removed": removed, "shot": L.get("shot"), "error": L.get("error"),
                     "season_page_position": pos.get(p["code"].lower()), "url": f"https://www.kapruka.com/buyonline/x/kid/{p['code']}"})

    oos_now = [r for r in rows if r["sold_out_now"]]
    by_partner = {}
    for r in oos_now:
        d = by_partner.setdefault(r["partner"] or "Kapruka / other", {"products": 0, "views_30d": 0, "no_similar_grid": 0})
        d["products"] += 1; d["views_30d"] += r["views_30d"]; d["no_similar_grid"] += (not r["similar_grid"])
    print(json.dumps({
        "season": term, "ga4_days": a.days, "ga4_products_with_oos_views": len(prods), "checked": len(rows),
        "oos_views_30d_all": total_30, "oos_views_7d_all": total_7,
        "sold_out_now": len(oos_now), "removed_pages": sum(1 for r in rows if r["removed"]),
        "restocked": sum(1 for r in rows if r["sold_out_now"] is False and not r["removed"]), "could_not_check": sum(1 for r in rows if r["sold_out_now"] is None),
        "sold_out_no_similar_grid": sum(1 for r in oos_now if not r["similar_grid"]),
        "sold_out_on_season_page": sum(1 for r in oos_now if r["season_page_position"]),
        "season_page": {"url": page_url, "products_listed": page_total}, "by_partner": by_partner, "products": rows}, indent=1, ensure_ascii=False))
