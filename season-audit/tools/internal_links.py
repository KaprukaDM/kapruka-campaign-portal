#!/usr/bin/env python3
"""Internal-linking audit for a season's category pages and SEO profile pages (stdlib only).

  python ../../tools/internal_links.py SEASON_URL [--profiles URL ...] [--max-pages 40]

Fetches the season page, finds its sub-category pages (links under the same path) and the SEO profile pages
(`/find_online/<season>...` links, plus any given with --profiles), then fetches each and records which of these
pages link to which. Output JSON:
  pages[]   url, kind (season|category|profile), outbound_to_set (urls of other audited pages it links to),
            inbound_count (how many audited pages link to it), inbound_from[], generic_anchor_links
  orphans   audited pages with 0 inbound links from the other audited pages (nobody links to them)
  not_linked_from_season   category/profile pages the season page does not link to
  profiles_without_category_link  profiles that no category page links to
  anchors   anchor texts used to link to each page (so you can judge keyword-rich vs "click here"/"view all")
Only checks links present in the served HTML. If the page builds its menu with JavaScript those links will not
show here: say so and confirm in the browser.
"""
import json, re, sys, urllib.request
from urllib.parse import urljoin, urlparse
from html.parser import HTMLParser

sys.stdout.reconfigure(encoding="utf-8")
UA = "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"
GENERIC = {"click here", "here", "view all", "view more", "read more", "more", "shop now", "see all", "link", "all"}


class L(HTMLParser):
    def __init__(s):
        super().__init__(convert_charrefs=True); s.links = []; s._a = None; s._skip = 0
    def handle_starttag(s, t, a):
        a = dict(a)
        if t in ("script", "style"): s._skip += 1
        elif t == "a" and a.get("href"): s._a = [a["href"], []]
    def handle_endtag(s, t):
        if t in ("script", "style"): s._skip = max(0, s._skip - 1)
        elif t == "a" and s._a:
            s.links.append((s._a[0], " ".join("".join(s._a[1]).split()))); s._a = None
    def handle_data(s, d):
        if s._a is not None and not s._skip: s._a[1].append(d)


def norm(u):
    p = urlparse(u)
    return f"{p.scheme}://{p.netloc.lower().removeprefix('www.')}{p.path.rstrip('/')}".lower()


def get_links(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en"})
    with urllib.request.urlopen(req, timeout=45) as r:
        html = r.read().decode("utf8", "replace"); final = r.geturl()
    p = L(); p.feed(html)
    out = []
    for href, txt in p.links:
        u = urljoin(final, href).split("#")[0].split("?")[0]
        if urlparse(u).scheme in ("http", "https"):
            out.append((u, txt))
    return out


args = sys.argv[1:]
if not args:
    sys.exit("usage: internal_links.py SEASON_URL [--profiles URL ...] [--max-pages N]")
season_url = args[0]
profiles_given, max_pages = [], 40
i = 1
while i < len(args):
    if args[i] == "--profiles":
        i += 1
        while i < len(args) and not args[i].startswith("--"):
            profiles_given.append(args[i]); i += 1
    elif args[i] == "--max-pages":
        max_pages = int(args[i + 1]); i += 2
    else:
        i += 1

host = urlparse(season_url).netloc.lower().removeprefix("www.")
slug = urlparse(season_url).path.rstrip("/").split("/")[-1].lower()
base_path = urlparse(season_url).path.rstrip("/").lower()

kind, urls = {norm(season_url): "season"}, {norm(season_url): season_url}
country_versions = {}
season_links = get_links(season_url)
for u, _ in season_links:
    n = norm(u); p = urlparse(u)
    if p.netloc.lower().removeprefix("www.") != host or n in kind:
        continue
    path = p.path.lower()
    if re.match(r"^/(lk|au|uk|uae|ca|us|in)/", path):
        country_versions[n] = u; continue   # country storefront copy of a page, not a category
    if "/find_online/" in path and slug in path:
        kind[n] = "profile"; urls[n] = u
    elif path.startswith(base_path + "/") or (slug and f"/{slug}" in path and "/online/" in path):
        kind[n] = "category"; urls[n] = u
for u in profiles_given:
    n = norm(u)
    if n not in kind:
        kind[n] = "profile"; urls[n] = u

order = list(kind)[: max_pages]
outbound, anchors, errors = {}, {n: [] for n in order}, {}
for n in order:
    try:
        links = season_links if n == norm(season_url) else get_links(urls[n])
    except Exception as e:  # noqa: BLE001
        errors[n] = str(e)[:100]; outbound[n] = []; continue
    seen = {}
    for u, txt in links:
        m = norm(u)
        if m in kind and m != n:
            seen.setdefault(m, txt)
    outbound[n] = seen
    for m, txt in seen.items():
        if m in anchors:
            anchors[m].append({"from": urls[n], "anchor": txt})

pages = []
for n in order:
    inb = [a["from"] for a in anchors[n]]
    gen = [a for a in anchors[n] if a["anchor"].lower() in GENERIC or not a["anchor"]]
    pages.append({"url": urls[n], "kind": kind[n], "fetch_error": errors.get(n),
                  "outbound_to_set": [urls[m] for m in outbound[n]],
                  "inbound_count": len(inb), "inbound_from": inb,
                  "generic_anchor_links": len(gen)})
by = {p["url"]: p for p in pages}
sn = norm(season_url)
out = {
    "season_url": season_url, "audited_pages": len(pages),
    "pages": pages,
    "orphans": [p["url"] for p in pages if p["inbound_count"] == 0 and p["kind"] != "season"],
    "not_linked_from_season": [urls[n] for n in order if kind[n] != "season" and n not in outbound.get(sn, {})],
    "profiles_without_category_link": [
        urls[n] for n in order if kind[n] == "profile"
        and not any(by[a["from"]]["kind"] == "category" for a in anchors[n])],
    "country_versions_linked": list(country_versions.values()),
    "anchors": {urls[n]: [a["anchor"] for a in anchors[n]][:8] for n in order},
    "note": "Links are read from the served HTML only; JavaScript-built menus will not appear.",
}
print(json.dumps(out, indent=1, ensure_ascii=False))
