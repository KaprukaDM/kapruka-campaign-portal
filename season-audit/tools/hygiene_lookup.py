#!/usr/bin/env python3
"""Look products up in the Page Hygiene dashboard (https://pricelens.lanka.info/hygiene/).

  python ../../tools/hygiene_lookup.py URL [URL ...]
  python ../../tools/hygiene_lookup.py --file urls.txt

The dashboard page is a JavaScript shell ("loading...") - fetching its HTML shows no data.
The data lives in its JSON API, which this reads. Products are matched on the product code
at the end of the URL (.../kid/<code>). Prints JSON:
  found:     product is in the dashboard -> its flags (with the reason text), image count,
             availability, traffic, and whether someone already marked the flag done
  not_found: the dashboard has no record of that product (it scans a subset of the
             catalogue, so absence is NOT evidence the page is clean)
"""
import argparse, json, os, re, sys, urllib.request

sys.path.insert(0, os.path.dirname(__file__))
import _env  # noqa: F401  (utf-8 stdout)

BASE = os.environ.get("HYGIENE_URL", "https://pricelens.lanka.info/hygiene")

ap = argparse.ArgumentParser()
ap.add_argument("urls", nargs="*")
ap.add_argument("--file")
a = ap.parse_args()
urls = list(a.urls)
if a.file:
    urls += [l.strip() for l in open(a.file, encoding="utf8") if l.strip()]
if not urls:
    sys.exit("give at least one product URL")


def code(u):
    m = re.search(r"/kid/([^/?#]+)", u)
    return m.group(1).lower() if m else u.rstrip("/").rsplit("/", 1)[-1].lower()


def get(path):
    req = urllib.request.Request(BASE + path, headers={"User-Agent": "Mozilla/5.0 (KaprukaSeasonAudit)"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


try:
    data = get("/api/products?only_flagged=false")
    flags = get("/api/flags")
except Exception as e:  # noqa: BLE001
    print(json.dumps({"ok": False, "error": f"hygiene API unreachable: {e}"})); sys.exit(0)

by_code = {code(i["url"]): i for i in data.get("items", [])}
found, missing = [], []
for u in urls:
    i = by_code.get(code(u))
    if not i:
        missing.append(u); continue
    fl = i.get("flags") or []
    if isinstance(fl, str):
        try: fl = json.loads(fl.replace("'", '"'))
        except ValueError: fl = [fl]
    reasons = i.get("flag_reasons") or {}
    found.append({"url": u, "title": i.get("title"), "category": i.get("category"), "availability": i.get("availability"),
                  "image_count": i.get("image_count"), "low_res_images": i.get("low_res_count"),
                  "views": i.get("views"), "important": i.get("important"),
                  "flags": [{"flag": f, "label": flags.get(f, {}).get("label", f),
                             "reason": (reasons.get(f) if isinstance(reasons, dict) else None)} for f in fl],
                  "checklist": i.get("checklist"), "batch_date": i.get("batch_date")})
print(json.dumps({"ok": True, "dashboard_products": len(by_code), "total_scanned": data.get("total_scanned"),
                  "asked": len(urls), "found": found, "not_found": missing}, indent=1, ensure_ascii=False))
