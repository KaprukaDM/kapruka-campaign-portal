#!/usr/bin/env python3
"""Local mobile speed test in a real Chrome - the fallback when the PageSpeed Insights API has no key/quota.

  python ../../tools/pagespeed_local.py URL [--runs 3]

Loads the page like a mid-range phone on a slow connection (390x844 mobile emulation, Slow-4G network,
4x CPU slowdown - the same profile Lighthouse uses for mobile) and measures the Core Web Vitals from the
browser itself: LCP, CLS, FCP and an approximate Total Blocking Time. Takes the MEDIAN of several runs.

It is a lab measurement from this laptop, not Google's PageSpeed Insights: there is no 0-100 score and no
real-user (field) data, and numbers depend on this machine's connection. LCP/CLS pass marks are the same
(LCP < 2.5s, CLS < 0.1). Prints JSON in the same shape as pagespeed.py.
"""
import json, statistics, sys
from playwright.sync_api import sync_playwright

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

MOBILE_UA = ("Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) "
             "Chrome/124.0.0.0 Mobile Safari/537.36")
OBSERVE = """
(() => {
  window.__v = { lcp: 0, cls: 0, fcp: 0, tbt: 0 };
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__v.lcp = e.startTime; }).observe({type:'largest-contentful-paint', buffered:true}); } catch(e){}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__v.cls += e.value; }).observe({type:'layout-shift', buffered:true}); } catch(e){}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.name==='first-contentful-paint') window.__v.fcp = e.startTime; }).observe({type:'paint', buffered:true}); } catch(e){}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (e.startTime > (window.__v.fcp||0) && e.duration > 50) window.__v.tbt += e.duration - 50; }).observe({type:'longtask', buffered:true}); } catch(e){}
})();
"""


def one_run(browser, url):
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True,
                              has_touch=True, user_agent=MOBILE_UA, locale="en-US")
    pg = ctx.new_page()
    cdp = ctx.new_cdp_session(pg)
    cdp.send("Network.enable")
    cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 150,
             "downloadThroughput": int(1.6 * 1024 * 1024 / 8), "uploadThroughput": int(750 * 1024 / 8)})
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 4})
    pg.add_init_script(OBSERVE)
    try:
        pg.goto(url, wait_until="load", timeout=90000)
        pg.wait_for_timeout(6000)                       # let late LCP candidates and shifts settle
        blocked = "security verification" in (pg.inner_text("body")[:300].lower()) or "just a moment" in (pg.title() or "").lower()
        v = pg.evaluate("window.__v")
        return {"blocked": blocked, **v}
    finally:
        ctx.close()


def measure(url, runs=3):
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        rs = []
        for _ in range(runs):
            rs.append(one_run(b, url))
        b.close()
    if any(r["blocked"] for r in rs):
        return {"ok": False, "url": url, "error": "Cloudflare bot check blocked the automated browser - not a site result. Retry later."}
    med = lambda k: statistics.median(r[k] for r in rs)
    lcp, cls = med("lcp") / 1000, med("cls")
    return {"ok": True, "source": "local Chrome lab test (not PageSpeed Insights): mobile emulation, Slow 4G, 4x CPU slowdown, "
                                  f"median of {runs} runs", "url": url, "strategy": "mobile", "performance_score": None,
            "lcp_s": round(lcp, 2), "lcp_pass": lcp < 2.5, "cls": round(cls, 3), "cls_pass": cls < 0.1,
            "fcp_s": round(med("fcp") / 1000, 2), "tbt_ms": round(med("tbt")),
            "lcp_runs_s": [round(r["lcp"] / 1000, 2) for r in rs], "field_data": None}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("usage: pagespeed_local.py URL [--runs N]")
    n = int(sys.argv[sys.argv.index("--runs") + 1]) if "--runs" in sys.argv else 3
    print(json.dumps(measure(sys.argv[1], n), indent=1))
