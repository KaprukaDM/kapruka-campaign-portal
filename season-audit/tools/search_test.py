#!/usr/bin/env python3
"""Live search test on kapruka.com with a real (headless) Chrome, via Playwright.

  python ../../tools/search_test.py OUTDIR "halloween costumes sri lanka" "halloween mask" ...

The site search box is client-side JS (it posts to fastsearch.kapruka.com/multi_search), so it can only
be tested in a real browser. For each term this types it character by character (like a shopper),
records the suggestion dropdown, presses Enter, reads the results page, and screenshots both.
Writes OUTDIR/results.json and OUTDIR/<n>-suggest.png / <n>-results.png.

Relevance = share of the first 12 result names containing a word from the query (plus the season word
when the query has none). It is a screening number, not a verdict: a human/agent still reads the lists.
"""
import json, re, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
terms = sys.argv[2:]
STOP = {"sri", "lanka", "in", "for", "the", "a", "of", "buy", "online", "and", "to"}


def words(t):
    return [w for w in re.findall(r"[a-z0-9]+", t.lower()) if w not in STOP]


def stem(w):
    return w[:-1] if len(w) > 3 and w.endswith("s") else w


results = []
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=True)
    ctx = b.new_context(viewport={"width": 1440, "height": 900}, locale="en-US")
    for n, term in enumerate(terms, 1):
        pg = ctx.new_page()
        search_resp = []

        def on_resp(r):
            if "fastsearch.kapruka.com/multi_search" in r.url:
                try:
                    search_resp.append(r.json())
                except Exception:  # noqa: BLE001
                    pass
        pg.on("response", on_resp)
        row = {"term": term, "suggestions": [], "suggestion_hits": None, "results_url": None, "result_names": [],
               "relevance": None, "notes": []}
        try:
            pg.goto("https://www.kapruka.com/", wait_until="domcontentloaded", timeout=60000)
            pg.wait_for_timeout(2500)
            box = pg.locator("#search-input")
            box.click()
            box.press_sequentially(term, delay=90)
            pg.wait_for_timeout(2500)
            pg.screenshot(path=str(out / f"{n:02d}-suggest.png"))
            # suggestion names straight from the search API response the dropdown rendered from
            names = []
            for resp in search_resp[-3:]:
                for res in resp.get("results", []):
                    for h in res.get("hits", []):
                        d = h.get("document", {})
                        nm = d.get("name") or d.get("title") or d.get("category") or d.get("text")
                        if nm:
                            names.append(str(nm))
                    row["suggestion_hits"] = (row["suggestion_hits"] or 0) + int(res.get("found", 0) or 0)
            row["suggestions"] = list(dict.fromkeys(names))[:12]
            if not row["suggestions"]:
                row["notes"].append("no suggestions returned by the dropdown")
            box.press("Enter")
            pg.wait_for_load_state("domcontentloaded", timeout=30000)
            pg.wait_for_timeout(5000)
            row["results_url"] = pg.url
            pg.screenshot(path=str(out / f"{n:02d}-results.png"))
            title = (pg.title() or "").lower()
            if "just a moment" in title or "security verification" in pg.inner_text("body")[:400].lower():
                # Cloudflare bot check, not a site result. Never counted as a search gap and not bypassed.
                row["blocked"] = True
                row["notes"].append("BLOCKED by Cloudflare bot check - result not tested (retry later / slower)")
                results.append(row); pg.close(); pg.wait_for_timeout(8000); continue
            names = pg.evaluate("""() => { const seen=new Set(), out=[];
                document.querySelectorAll('a[href*="/buyonline/"]').forEach(a => {
                  const t=(a.innerText||a.getAttribute('title')||a.querySelector('img')?.alt||'').trim();
                  if (t.length>6 && !seen.has(t)) { seen.add(t); out.push(t); } });
                return out.slice(0,40); }""")
            row["result_names"] = names
            qw = [stem(w) for w in words(term)] or ["halloween"]
            top = names[:12]
            hit = [n_ for n_ in top if any(w in stem_text for w in qw for stem_text in [re.sub(r"[^a-z0-9 ]", "", n_.lower())])]
            row["relevance"] = round(len(hit) / len(top), 2) if top else 0.0
            if not names:
                row["notes"].append("results page showed no products")
        except Exception as e:  # noqa: BLE001
            row["notes"].append(f"error: {str(e)[:160]}")
        results.append(row)
        pg.close()
        ctx.pages and None
        __import__("time").sleep(6)      # pace the searches like a person, not a burst
    b.close()
(out / "results.json").write_text(json.dumps(results, indent=1, ensure_ascii=False), encoding="utf8")
print(json.dumps([{"term": r["term"], "n_suggestions": len(r["suggestions"]), "n_results": len(r["result_names"]),
                   "relevance": r["relevance"], "notes": r["notes"]} for r in results], indent=1, ensure_ascii=False))
