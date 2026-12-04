#!/usr/bin/env python3
"""Fetch a page and print its SEO-relevant structure as JSON (stdlib only).

  python tools/fetch_page.py URL [--links]

Output: status, final_url, title, meta_description, canonical, robots, h1[], h2[],
first_text (first ~600 chars of visible body text, i.e. what sits at the top of
the page), og:image, JSON-LD types, and (with --links) every internal link with
its anchor text, which is how the agent finds sub-category pages.
"""
import json, re, sys, urllib.request
sys.stdout.reconfigure(encoding="utf-8")
from html.parser import HTMLParser
from urllib.parse import urljoin, urlparse

UA = "Mozilla/5.0 (compatible; KaprukaSeasonAudit/1.0)"

class P(HTMLParser):
    def __init__(s):
        super().__init__(convert_charrefs=True)
        s.title = ""; s.meta = {}; s.canonical = None; s.h = {"h1": [], "h2": []}
        s.links = []; s.text = []; s.ld = []; s._in = None; s._buf = []; s._skip = 0; s._a = None
    def handle_starttag(self, t, a):
        a = dict(a)
        if t in ("script", "style", "noscript"):
            self._skip += 1
            if t == "script" and "ld+json" in (a.get("type") or ""): self._in = "ld"; self._buf = []
        elif t == "meta":
            k = a.get("name") or a.get("property")
            if k: self.meta[k.lower()] = a.get("content", "")
        elif t == "link" and a.get("rel") == "canonical": self.canonical = a.get("href")
        elif t in ("title", "h1", "h2"): self._in = t; self._buf = []
        elif t == "a" and a.get("href"): self._a = [a["href"], []]
    def handle_endtag(self, t):
        if t in ("script", "style", "noscript"):
            self._skip = max(0, self._skip - 1)
            if t == "script" and self._in == "ld":
                self.ld.append("".join(self._buf)); self._in = None
        elif t == self._in:
            s = " ".join("".join(self._buf).split())
            if t == "title":
                if s and not self.title: self.title = s
            elif s: self.h[t].append(s)
            self._in = None
        elif t == "a" and self._a:
            self.links.append((self._a[0], " ".join("".join(self._a[1]).split()))); self._a = None
    def handle_data(self, d):
        if self._in: self._buf.append(d)
        if self._a is not None and not self._skip: self._a[1].append(d)
        if not self._skip and d.strip(): self.text.append(d.strip())

url = sys.argv[1]
req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en"})
with urllib.request.urlopen(req, timeout=45) as r:
    html = r.read().decode("utf8", "replace"); status = r.status; final = r.geturl()
p = P(); p.feed(html)
ld_types = []
for blob in p.ld:
    try:
        j = json.loads(blob)
        for o in (j if isinstance(j, list) else [j]): ld_types.append(o.get("@type"))
    except Exception: pass
out = {
    "status": status, "final_url": final, "title": p.title, "title_len": len(p.title),
    "meta_description": p.meta.get("description", ""), "meta_description_len": len(p.meta.get("description", "")),
    "canonical": p.canonical, "robots": p.meta.get("robots"), "h1": p.h["h1"], "h2": p.h["h2"][:15],
    "og_image": p.meta.get("og:image"), "jsonld_types": ld_types,
    "first_text": " ".join(p.text)[:600],
}
if "--links" in sys.argv:
    host = urlparse(final).netloc; seen = {}
    for href, txt in p.links:
        u = urljoin(final, href).split("#")[0]
        if urlparse(u).netloc == host and u not in seen: seen[u] = txt
    out["internal_links"] = [{"url": u, "text": t} for u, t in seen.items()][:300]
print(json.dumps(out, indent=1, ensure_ascii=False))
