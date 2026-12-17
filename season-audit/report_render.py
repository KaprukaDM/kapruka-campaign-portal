"""Structured season-audit report -> clean Markdown (app view) and a Kapruka-designed HTML page (PDF).

The agent no longer writes free-form prose. It fills report.json (schema in app.build_brief), and the
layout below is fixed, so tables always render, text stays short, and every finding is an action card
with an owner, effort, impact and the exact steps. Long strings are trimmed here as a safety net.
"""
from __future__ import annotations
import html
from pathlib import Path

STATUS = {"good": ("Good", "#15803d", "#dcfce7"), "work": ("Needs work", "#b45309", "#fef3c7"),
          "blocked": ("Blocked", "#b91c1c", "#fee2e2")}
OWNER_COLOR = {"seo": "#5e3a8e", "web dev": "#0e7490", "content": "#be185d", "merchandising": "#b45309",
               "design": "#7c3aed", "ops": "#475569"}
LEVEL = {"s": "S", "m": "M", "l": "L", "low": "Low", "med": "Med", "medium": "Med", "high": "High"}


def esc(x) -> str:
    return html.escape("" if x is None else str(x))


def cut(x, n: int) -> str:
    s = " ".join(str(x or "").split())
    return s if len(s) <= n else s[: n - 1].rstrip() + "…"


def _status(s) -> str:
    s = str(s or "").lower()
    if s in ("good", "ok", "pass", "done"):
        return "good"
    if s in ("blocked", "could not check", "could_not_check", "error"):
        return "blocked"
    return "work"


# ------------------------------------------------------------------------------ normalise + validate
def normalize(r: dict) -> dict:
    for s in r.get("scorecard", []) or []:
        s["status"] = _status(s.get("status"))
    for i, a in enumerate(r.get("actions", []) or [], 1):
        a["effort"] = LEVEL.get(str(a.get("effort", "")).lower(), "M")
        a["impact"] = LEVEL.get(str(a.get("impact", "")).lower(), "Med")
        try:
            a["priority"] = int(str(a.get("priority", i)).lstrip("Pp"))
        except ValueError:
            a["priority"] = i
        if isinstance(a.get("steps"), str):
            a["steps"] = [a["steps"]]
    for k in ("seo_pages", "search_tests", "stock", "keywords", "music"):
        for row in r.get(k, []) or []:
            if "status" in row or "verdict" in row:
                row["_st"] = _status(row.get("status", row.get("verdict")))
    return r


def validate(r) -> list[str]:
    if not isinstance(r, dict):
        return ["report.json must be one JSON object."]
    errs = []
    if not str(r.get("headline", "")).strip():
        errs.append('"headline" is missing (one sentence verdict).')
    sc = r.get("scorecard")
    if not isinstance(sc, list) or not sc:
        errs.append('"scorecard" must be a non-empty list of {area, status, finding}.')
    else:
        for i, s in enumerate(sc):
            if not isinstance(s, dict) or not s.get("area") or not s.get("finding"):
                errs.append(f"scorecard[{i}] needs area and finding.")
    ac = r.get("actions")
    if not isinstance(ac, list) or not ac:
        errs.append('"actions" must be a non-empty list - the fixes, each {priority, title, why, steps[], owner, effort, impact}.')
    else:
        for i, a in enumerate(ac):
            if not isinstance(a, dict):
                errs.append(f"actions[{i}] must be an object."); continue
            for k in ("title", "why", "owner"):
                if not str(a.get(k, "")).strip():
                    errs.append(f'actions[{i}] is missing "{k}".')
            if not a.get("steps"):
                errs.append(f'actions[{i}] needs at least one concrete step in "steps".')
    for k in ("keywords", "seo_pages", "seo_profiles", "search_tests", "stock", "music", "could_not_check", "country_rankings", "profile_rankings", "content_ideas", "product_order"):
        if k in r and not isinstance(r[k], list):
            errs.append(f'"{k}" must be a list.')
    return errs


# ------------------------------------------------------------------------------ Markdown (app view)
def to_markdown(r: dict, run_dir: Path) -> str:
    r = normalize(r)

    def shot(rel, cap):
        return f"\n![{cap}]({rel})\n" if rel and (run_dir / rel).exists() else ""

    def table(head, rows):
        if not rows:
            return ""
        out = ["| " + " | ".join(head) + " |", "|" + "|".join("---" for _ in head) + "|"]
        out += ["| " + " | ".join(str(c).replace("|", "/").replace("\n", " ") for c in row) + " |" for row in rows]
        return "\n".join(out) + "\n\n"

    sc = r.get("scorecard", [])
    n = {k: sum(s["status"] == k for s in sc) for k in STATUS}
    o = [f"# {r.get('season', '')} season audit\n", f"**{cut(r.get('headline'), 220)}**\n",
         f"{n['good']} good · {n['work']} need work · {n['blocked']} blocked\n", "## Scorecard\n",
         table(["Area", "Status", "Finding"], [[s["area"], STATUS[s["status"]][0], cut(s["finding"], 140)] for s in sc]),
         "## Do this week\n"]
    for a in sorted(r.get("actions", []), key=lambda x: x["priority"]):
        o.append(f"### P{a['priority']} · {cut(a['title'], 90)}\n\n{cut(a['why'], 220)}\n")
        o += [f"- [ ] {cut(s, 170)}" for s in a["steps"]]
        o.append(f"\n**Owner:** {a['owner']} · **Effort:** {a['effort']} · **Impact:** {a['impact']}"
                 + (f" · **Where:** {cut(a.get('where'), 120)}" if a.get("where") else "") + "\n")
        o.append(shot(a.get("shot"), a["title"]))
    if r.get("keywords"):
        o += ["## Keywords & rankings\n", table(
            ["Keyword", "Searches/mo", "Clicks", "Impr.", "Pos 90d", "Pos 7d", "Trend", "Google", "Bing", "Do"],
            [[k.get("keyword"), k.get("volume", "-"), k.get("clicks", ""), k.get("impressions", ""), k.get("pos_90d", ""), k.get("pos_7d", ""),
              k.get("trend", ""), k.get("live_rank", "-"), k.get("bing_rank", "-"), cut(k.get("do", ""), 70)] for k in r["keywords"]])]
        if r.get("ads_ideas"):
            o += ["## Other searches worth targeting (Sri Lanka)\n", table(["Search", "Searches/mo", "Do"],
                  [[k.get("keyword"), k.get("volume", ""), cut(k.get("do", ""), 90)] for k in r["ads_ideas"]])]
    if r.get("seo_pages"):
        o += ["## Season page SEO\n", table(["Page", "Title", "Meta", "Status", "Fix"],
              [[p.get("page"), p.get("title_len", ""), p.get("meta_len", ""), STATUS[p["_st"]][0] if "_st" in p else "", cut(p.get("fix", ""), 90)]
               for p in r["seo_pages"]])]
    if r.get("seo_profiles"):
        o += ["## SEO profile pages\n", table(["Page", "State", "Linked from season page", "Proposed title"],
              [[p.get("slug"), p.get("state"), "yes" if p.get("linked") else "no", cut(p.get("title", ""), 80)] for p in r["seo_profiles"]])]
    st = r.get("sales_trend")
    if isinstance(st, dict):
        o += [f"## Last Christmas sales trend\n", f"{st.get('total_units', 0):,} Christmas units across {st.get('products', 0)} products (units only; {st.get('excluded_units', 0):,} non-Christmas units excluded). {cut(st.get('note', ''), 120)}\n",
              table(["Theme", "Units", "Share"], [[t.get("theme"), f"{t.get('units', 0):,}", f"{t.get('share_pct', 0)}%"] for t in st.get("themes", [])]),
              table(["Period", "Units"], [[t.get("period"), f"{t.get('units', 0):,}"] for t in st.get("trend", [])]),
              table(["Top product", "Theme", "Units last Christmas", "Still live?"], [[p.get("name"), p.get("theme"), f"{p.get('units', 0):,}", p.get("status", "-")] for p in st.get("top_products", [])])]
        o += [f"- {cut(a, 160)}" for a in st.get("actions", [])] + [""]
    if r.get("product_order"):
        o += ["## Product order on sub-category pages\n", table(["Page", "First products", "Problem", "Fix"],
              [[p.get("page"), cut(", ".join(p.get("first_products", [])), 120), cut(p.get("problem", ""), 90), cut(p.get("fix", ""), 90)] for p in r["product_order"]])]
    pc = r.get("product_counts")
    if isinstance(pc, dict) and pc:
        o += [f"## Thin pages (under {pc.get('min', 8)} products)\n",
              f"{pc.get('pages_checked', 0)} pages checked: {pc.get('thin_count', len(pc.get('thin', [])))} under {pc.get('min', 8)} products, "
              f"{pc.get('empty_count', len(pc.get('empty', [])))} need a browser check, {pc.get('error_count', 0)} could not be read. {cut(pc.get('note', ''), 120)}\n"]
        if pc.get("thin"):
            o += [table(["Page", "Type", "Products", "Fix"], [[p.get("page"), p.get("kind", ""), p.get("products", ""), cut(p.get("fix", ""), 90)] for p in pc["thin"]])]
        if pc.get("empty"):
            o += ["Need a browser check (no product links in the served HTML): " + ", ".join(pc["empty"][:15]) + "\n"]
    if r.get("content_ideas"):
        o += ["## Top content ideas (from the data)\n", table(["#", "Format", "Hook", "Target", "Evidence", "Link to"],
              [[c.get("rank", ""), c.get("format", ""), cut(c.get("hook", ""), 70), cut(c.get("target", ""), 50), cut(c.get("evidence", ""), 80), cut(c.get("link_to", ""), 60)]
               for c in sorted(r["content_ideas"], key=lambda x: x.get("rank", 99))])]
    if r.get("profile_rankings"):
        o += ["## SEO profile rankings\n", table(["Profile", "Keyword", "Google", "Bing", "Page that ranks", "Note"],
              [[p.get("slug"), p.get("keyword", ""), p.get("google_rank", "-"), p.get("bing_rank", "-"), p.get("ranking_url", "-"), cut(p.get("note", ""), 80)]
               for p in r["profile_rankings"]])]
    if r.get("country_rankings"):
        o += ["## Rankings in other countries\n", table(["Keyword", "Country", "Rank", "Kapruka page", "Top result"],
              [[c.get("keyword"), c.get("country", ""), c.get("rank", "-"), c.get("url", "-"), c.get("competitor", "")] for c in r["country_rankings"]])]
    il = r.get("internal_links")
    if isinstance(il, dict):
        o += ["## Internal linking\n", f"{cut(il.get('summary'), 200)}\n"]
        if il.get("orphans"):
            o += ["**Pages nobody links to:**"] + [f"- {u}" for u in il["orphans"]] + [""]
        o += [table(["Add link from", "To", "Anchor text"], [[m.get("from"), m.get("to"), m.get("anchor", "")] for m in il.get("missing", [])])]
    if r.get("search_tests"):
        o += ["## Live search test\n", table(["Search", "Relevant results", "Verdict", "Note"],
              [[t.get("term"), f"{round(float(t.get('relevance', 0)) * 100)}%", STATUS[t["_st"]][0] if "_st" in t else "", cut(t.get("note", ""), 90)]
               for t in r["search_tests"]])]
        o += [shot(t.get("shot"), t.get("term")) for t in r["search_tests"] if t.get("shot") and t.get("_st") != "good"]
    if r.get("oos_recent"):
        lab = r.get("oos_labels", {})
        for grp, title in lab.get("groups", []):
            rows = [x for x in r["oos_recent"] if x.get("group") == grp]
            if rows:
                o += [f"## {title} ({len(rows)})\n", table(["Product", "Partner", lab.get("since", "Out since"), lab.get("visits", "Visits")],
                      [[x.get("product"), x.get("partner", ""), x.get("since", ""), x.get("visits", "")] for x in rows])]
    if r.get("stock") and not r.get("oos_recent"):
        rich = any("partner" in x for x in r["stock"])
        o += ["## Out-of-stock handling\n", table(
            ["Product", "Partner", "Status", "Similar items", "Views 30d", "Views 7d", "Page position"] if rich else ["Product", "Stock", "Similar items", "OOS views"],
            [[s.get("product"), s.get("partner", ""), s.get("state", "Sold out"), ("yes" if s.get("similar_items") else "NO") if s.get("state", "Sold out") == "Sold out" else "-",
              s.get("views", ""), s.get("views_7d", ""), s.get("page_position") or "-"] if rich else
             [s.get("product"), s.get("stock"), "yes" if s.get("similar_items") else "NO", s.get("views", "")] for s in r["stock"]])]
    if r.get("hygiene"):
        h = r["hygiene"]
        o += ["## Product hygiene (top 30)\n", f"Scanned by dashboard: **{h.get('scanned_in_dashboard', '?')}** · needs work: **{h.get('needs_work', '?')}**\n",
              table(["Product", "Issue"], [[p.get("name"), cut(p.get("issue"), 110)] for p in h.get("products", [])])]
    if r.get("category_order"):
        c = r["category_order"]
        o += ["## Category order\n", f"**Now:** {' → '.join(c.get('current', []))}\n\n**Recommended:** {' → '.join(c.get('recommended', []))}\n"]
    if r.get("music"):
        o += ["## Music\n", table(["Track", "Artist", "ISRC", "Status"],
              [[m.get("track"), m.get("artist"), m.get("isrc") or "-", m.get("status")] for m in r["music"]])]
    if r.get("copy_kit"):
        k = r["copy_kit"]
        o.append("## Copy & hashtags\n")
        for theme, words in (k.get("words") or {}).items():
            o.append(f"**{theme}:** {', '.join(words)}\n")
        if k.get("hooks"):
            o.append("**Hooks**\n\n" + "\n".join(f"- {h}" for h in k["hooks"]) + "\n")
        if k.get("ctas"):
            o.append("**Calls to action:** " + " · ".join(k["ctas"]) + "\n")
        for grp, tags in (k.get("hashtags") or {}).items():
            o.append(f"**{grp} hashtags:** {' '.join(tags)}\n")
        if k.get("product_captions"):
            o.append(table(["Product", "Caption", "Hashtags"], [[c.get("product"), cut(c.get("caption"), 140), " ".join(c.get("hashtags", []))]
                                                           for c in k["product_captions"]]))
    if r.get("could_not_check"):
        o += ["## Could not check\n", table(["Item", "Why", "How to fix"],
              [[c.get("item"), cut(c.get("why"), 110), cut(c.get("fix"), 110)] for c in r["could_not_check"]])]
    return "\n".join(x for x in o if x)


# ------------------------------------------------------------------------------ HTML (PDF)
CSS = """
@page { size: A4; margin: 14mm 13mm 16mm; }
:root { --p:#422B73; --p2:#5e3a8e; --soft:#f3eeff; --line:#e6e0f3; --ink:#1c1730; --mut:#6b6785; --gold:#FFC400; }
* { box-sizing:border-box; }
body { font:9.6pt/1.4 'Segoe UI',Arial,sans-serif; color:var(--ink); margin:0; }
h1,h2,h3 { margin:0; color:var(--p); }
.cover { background:linear-gradient(135deg,#422B73,#2f1d57); color:#fff; border-radius:12px; padding:24px 28px 22px; }
.cover .logo { background:#fff; display:inline-block; border-radius:9px; padding:6px 10px; margin-bottom:16px; }
.cover .logo img { height:30px; display:block; }
.cover h1 { color:#fff; font-size:25pt; letter-spacing:-.4px; }
.cover .sub { opacity:.8; margin-top:2px; }
.chips { display:flex; gap:8px; margin-top:12px; flex-wrap:wrap; }
.chips span { background:rgba(255,255,255,.15); border-radius:99px; padding:2px 11px; font-size:8.5pt; }
.verdict { margin:14px 0 4px; padding:12px 16px; border-left:5px solid var(--gold); background:var(--soft); border-radius:0 10px 10px 0; font-size:11pt; font-weight:600; }
.tally { display:flex; gap:10px; margin:10px 0 14px; }
.tally div { flex:1; border-radius:10px; padding:8px 12px; text-align:center; }
.tally b { font-size:18pt; display:block; line-height:1.1; } .tally small { font-size:8pt; text-transform:uppercase; letter-spacing:.5px; }
h2 { font-size:13.5pt; margin:20px 0 8px; padding-bottom:4px; border-bottom:2px solid var(--soft); page-break-after:avoid; }
table { width:100%; border-collapse:collapse; font-size:8.6pt; }
th { background:var(--p); color:#fff; text-align:left; padding:5px 7px; font-weight:600; }
td { padding:5px 7px; border-bottom:1px solid var(--line); vertical-align:top; }
tr { page-break-inside:avoid; } tr:nth-child(even) td { background:#faf8ff; }
.pill { display:inline-block; border-radius:99px; padding:1px 9px; font-size:7.8pt; font-weight:700; white-space:nowrap; }
.num { text-align:right; white-space:nowrap; }
.card { border:1px solid var(--line); border-radius:12px; margin:0 0 10px; padding:11px 14px; page-break-inside:avoid; display:flex; gap:12px; }
.card .pri { flex:none; width:34px; height:34px; border-radius:9px; background:var(--p); color:#fff; font-weight:800; display:grid; place-items:center; font-size:10pt; }
.card.p1 .pri { background:#b91c1c; } .card.p2 .pri { background:#b45309; }
.card .body { flex:1; min-width:0; } .card h3 { font-size:11pt; color:var(--ink); }
.why { color:var(--mut); margin:2px 0 6px; }
.steps { margin:0 0 7px; padding:0; list-style:none; } .steps li { padding-left:18px; position:relative; margin:2px 0; }
.steps li::before { content:'☐'; position:absolute; left:0; color:var(--p2); }
.meta span { display:inline-block; border-radius:6px; padding:1px 8px; margin-right:6px; font-size:7.8pt; font-weight:700; }
.where { color:var(--mut); font-size:8pt; margin-top:5px; word-break:break-all; }
.card img { width:150px; height:34mm; object-fit:cover; object-position:top; border:1px solid var(--line); border-radius:8px; align-self:flex-start; }
.two { display:flex; gap:14px; } .two > div { flex:1; }
.kv { background:var(--soft); border-radius:10px; padding:8px 12px; margin-bottom:8px; }
.kv b { color:var(--p2); } .kv.arrow { font-size:9pt; }
.tags span { display:inline-block; background:var(--soft); color:var(--p2); border-radius:6px; padding:1px 7px; margin:2px 3px 2px 0; font-size:8.4pt; }
.thumbs { display:flex; gap:8px; flex-wrap:wrap; margin-top:8px; } .thumbs figure { margin:0; width:31%; } .thumbs img { width:100%; height:46mm; object-fit:cover; object-position:top; border:1px solid var(--line); border-radius:8px; }
.thumbs figcaption { font-size:7.8pt; color:var(--mut); margin-top:2px; }
.footer { margin-top:20px; color:var(--mut); font-size:8pt; border-top:1px solid var(--line); padding-top:6px; }
"""


def _pill(st, label=None):
    lab, fg, bg = STATUS[st]
    return f'<span class="pill" style="color:{fg};background:{bg}">{label or lab}</span>'


def _img(run_dir: Path, rel, extra=""):
    return f'<img src="{esc(rel)}" {extra}>' if rel and (run_dir / rel).exists() else ""


def _tbl(head, rows, num_cols=()):
    if not rows:
        return ""
    th = "".join(f"<th>{esc(h)}</th>" for h in head)
    body = "".join("<tr>" + "".join(
        f'<td class="{"num" if i in num_cols else ""}">{c if isinstance(c, _Raw) else esc(c)}</td>' for i, c in enumerate(row)) + "</tr>" for row in rows)
    return f"<table><tr>{th}</tr>{body}</table>"


class _Raw(str):
    """HTML that is already escaped/trusted."""


def to_html(r: dict, run_dir: Path, season: str, url: str, started: str, logo_uri: str, coverage: dict | None = None) -> str:
    r = normalize(r)
    sc = r.get("scorecard", [])
    n = {k: sum(s["status"] == k for s in sc) for k in STATUS}
    out = [f"""<div class="cover">{f'<div class="logo"><img src="{logo_uri}"></div>' if logo_uri else ''}
      <h1>{esc(r.get('title') or (season + ' Season Audit'))}</h1><div class="sub">{esc(r.get('subtitle') or 'Website, SEO & search readiness')}</div>
      <div class="chips"><span>{esc(started)}</span><span>{esc(url)}</span></div></div>
      <div class="verdict">{esc(cut(r.get('headline'), 230))}</div>
      <div class="tally">{''.join(f'<div style="background:{STATUS[k][2]};color:{STATUS[k][1]}"><b>{n[k]}</b><small>{STATUS[k][0]}</small></div>' for k in STATUS)}</div>"""]

    out.append("<h2>Scorecard</h2>" + _tbl(["Area", "Status", "Finding"],
               [[s["area"], _Raw(_pill(s["status"])), cut(s["finding"], 130)] for s in sc]))

    out.append("<h2>Do this week</h2>")
    for a in sorted(r.get("actions", []), key=lambda x: x["priority"]):
        oc = OWNER_COLOR.get(str(a["owner"]).lower().split("+")[0].strip(), "#475569")
        steps = "".join(f"<li>{esc(cut(s, 170))}</li>" for s in a["steps"][:4])
        shot = _img(run_dir, a.get("shot"))
        out.append(f"""<div class="card p{min(a['priority'], 3)}"><div class="pri">P{a['priority']}</div><div class="body">
          <h3>{esc(cut(a['title'], 90))}</h3><div class="why">{esc(cut(a['why'], 210))}</div><ul class="steps">{steps}</ul>
          <div class="meta"><span style="background:{oc}1a;color:{oc}">{esc(a['owner'])}</span>
          <span style="background:#eef2ff;color:#4338ca">Effort {esc(a['effort'])}</span>
          <span style="background:#ecfdf5;color:#047857">Impact {esc(a['impact'])}</span></div>
          {f'<div class="where">{esc(cut(a.get("where"), 140))}</div>' if a.get('where') else ''}</div>{shot}</div>""")

    if r.get("keywords"):
        out.append("<h2>Keywords &amp; rankings</h2>" + _tbl(
            ["Keyword", "Searches/mo", "Clicks", "Impr.", "Pos 90d", "Pos 7d", "Trend", "Google", "Bing", "Do"],
            [[k.get("keyword"), k.get("volume", "–"), k.get("clicks", ""), k.get("impressions", ""), k.get("pos_90d", ""), k.get("pos_7d", ""),
              k.get("trend", ""), k.get("live_rank", "–"), k.get("bing_rank", "–"), cut(k.get("do", ""), 60)] for k in r["keywords"]], num_cols=(1, 2, 3, 4, 5))
            + '<div class="why">Searches/mo = Google Ads Keyword Planner average, Sri Lanka, English. "–" = Google has no figure.</div>')
        if r.get("ads_ideas"):
            out.append("<h2>Other searches worth targeting (Sri Lanka)</h2>" + _tbl(["Search", "Searches/mo", "Do"],
                       [[k.get("keyword"), k.get("volume", ""), cut(k.get("do", ""), 90)] for k in r["ads_ideas"]], num_cols=(1,)))
    if r.get("seo_pages"):
        out.append("<h2>Season page SEO</h2>" + _tbl(["Page", "Title", "Meta", "Status", "Fix"],
                   [[p.get("page"), p.get("title_len", ""), p.get("meta_len", ""), _Raw(_pill(p["_st"])) if "_st" in p else "", cut(p.get("fix", ""), 80)]
                    for p in r["seo_pages"]], num_cols=(1, 2)) + '<div class="why">Targets: title ≤ 60 characters, meta description ≤ 155.</div>')
    if r.get("seo_profiles"):
        ex = [p for p in r["seo_profiles"] if p.get("state") == "exists"]
        ms = [p for p in r["seo_profiles"] if p.get("state") != "exists"]
        out.append("<h2>SEO profile pages</h2>")
        if ex:
            out.append(_tbl(["Existing page", "Linked from season page"], [[p.get("slug"), _Raw(_pill("good", "Linked") if p.get("linked") else _pill("work", "Not linked"))] for p in ex]))
        if ms:
            out.append('<div class="why" style="margin-top:8px">Missing pages — copy the title and meta straight in:</div>' + _tbl(
                ["Create", "Title tag", "Meta description"], [[p.get("slug"), p.get("title", ""), p.get("meta", "")] for p in ms]))
    st = r.get("sales_trend")
    if isinstance(st, dict):
        out.append("<h2>Last Christmas sales trend</h2>" + f'<div class="why">{st.get("total_units", 0):,} Christmas units across {st.get("products", 0)} products (units only; {st.get("excluded_units", 0):,} non-Christmas excluded). {esc(cut(st.get("note", ""), 120))}</div>')
        out.append(_tbl(["Theme", "Units", "Share"], [[t.get("theme"), f"{t.get('units', 0):,}", f"{t.get('share_pct', 0)}%"] for t in st.get("themes", [])], num_cols=(1, 2)))
        out.append(_tbl(["Period", "Units"], [[t.get("period"), f"{t.get('units', 0):,}"] for t in st.get("trend", [])], num_cols=(1,)))
        out.append(_tbl(["Top product", "Theme", "Units last Christmas", "Still live?"], [[p.get("name"), p.get("theme"), f"{p.get('units', 0):,}", p.get("status", "-")] for p in st.get("top_products", [])], num_cols=(2,)))
        out.append("<ul>" + "".join(f"<li>{esc(cut(a, 160))}</li>" for a in st.get("actions", [])) + "</ul>")
    if r.get("product_order"):
        out.append("<h2>Product order on sub-category pages</h2>" + _tbl(["Page", "First products", "Problem", "Fix"],
                   [[p.get("page"), cut(", ".join(p.get("first_products", [])), 120), cut(p.get("problem", ""), 90), cut(p.get("fix", ""), 90)] for p in r["product_order"]]))
    pc = r.get("product_counts")
    if isinstance(pc, dict) and pc:
        out.append(f"<h2>Thin pages (under {pc.get('min', 8)} products)</h2>" + f'<div class="why">{pc.get("pages_checked", 0)} pages checked: '
                   f'{pc.get("thin_count", len(pc.get("thin", [])))} under {pc.get("min", 8)} products, {pc.get("empty_count", len(pc.get("empty", [])))} need a browser check, '
                   f'{pc.get("error_count", 0)} could not be read. {esc(cut(pc.get("note", ""), 120))}</div>')
        if pc.get("thin"):
            out.append(_tbl(["Page", "Type", "Products", "Fix"], [[p.get("page"), p.get("kind", ""), p.get("products", ""), cut(p.get("fix", ""), 90)] for p in pc["thin"]], num_cols=(2,)))
        if pc.get("empty"):
            out.append('<div class="why">Need a browser check (no product links in the served HTML): ' + esc(", ".join(pc["empty"][:15])) + "</div>")
    if r.get("content_ideas"):
        out.append("<h2>Top content ideas (from the data)</h2>" + _tbl(["#", "Format", "Hook", "Target", "Evidence", "Link to"],
                   [[c.get("rank", ""), c.get("format", ""), cut(c.get("hook", ""), 70), cut(c.get("target", ""), 50), cut(c.get("evidence", ""), 80), cut(c.get("link_to", ""), 60)]
                    for c in sorted(r["content_ideas"], key=lambda x: x.get("rank", 99))]))
    if r.get("profile_rankings"):
        out.append("<h2>SEO profile rankings</h2>" + _tbl(["Profile", "Keyword", "Google", "Bing", "Page that ranks", "Note"],
                   [[p.get("slug"), p.get("keyword", ""), p.get("google_rank", "–"), p.get("bing_rank", "–"), p.get("ranking_url", "–"), cut(p.get("note", ""), 80)]
                    for p in r["profile_rankings"]]))
    if r.get("country_rankings"):
        out.append("<h2>Rankings in other countries</h2>" + _tbl(["Keyword", "Country", "Rank", "Kapruka page", "Top result"],
                   [[c.get("keyword"), str(c.get("country", "")).upper(), c.get("rank", "–"), c.get("url", "–"), c.get("competitor", "")] for c in r["country_rankings"]]))
    il = r.get("internal_links")
    if isinstance(il, dict):
        out.append("<h2>Internal linking</h2>" + f'<div class="why">{esc(cut(il.get("summary"), 220))}</div>')
        if il.get("orphans"):
            out.append(_tbl(["Pages nobody links to"], [[u] for u in il["orphans"]]))
        if il.get("missing"):
            out.append(_tbl(["Add link from", "To", "Anchor text"], [[m.get("from"), m.get("to"), m.get("anchor", "")] for m in il["missing"]]))
    if r.get("search_tests"):
        out.append("<h2>Live search test</h2>" + _tbl(["Search", "Relevant", "Verdict", "Note"],
                   [[t.get("term"), f"{round(float(t.get('relevance', 0)) * 100)}%", _Raw(_pill(t["_st"])) if "_st" in t else "", cut(t.get("note", ""), 90)]
                    for t in r["search_tests"]], num_cols=(1,)))
        th = "".join(f'<figure>{_img(run_dir, t.get("shot"))}<figcaption>“{esc(t.get("term"))}”</figcaption></figure>'
                     for t in r["search_tests"] if t.get("shot") and t.get("_st") != "good" and (run_dir / t["shot"]).exists())
        if th:
            out.append(f'<div class="thumbs">{th}</div>')
    if r.get("oos_recent"):
        lab = r.get("oos_labels", {})
        sim2 = lambda x: _Raw(_pill("good", "Shown") if x.get("similar_items") else _pill("work", "Missing"))
        for grp, title in lab.get("groups", []):
            rows = [x for x in r["oos_recent"] if x.get("group") == grp]
            if not rows:
                continue
            show_sim = grp not in ("back", "gone")
            head = ["Product", "Partner", lab.get("since", "Out since"), lab.get("visits", "Visits")] + (["Similar items"] if show_sim else [])
            body = [[cut(x.get("product"), 44), x.get("partner", ""), x.get("since", ""), x.get("visits", "")] + ([sim2(x)] if show_sim else []) for x in rows]
            out.append(f"<h2>{esc(title)} ({len(rows)})</h2>" + _tbl(head, body, num_cols=(3,)) + (f'<div class="why">{esc(lab.get("note"))}</div>' if lab.get("note") and grp == lab["groups"][0][0] else ""))
    if r.get("stock") and not r.get("oos_recent"):
        rich = any("partner" in x for x in r["stock"])
        sim = lambda x: _Raw(_pill("good", "Shown") if x.get("similar_items") else _pill("work", "Missing"))
        if rich:
            out.append("<h2>Sold-out products shoppers keep landing on</h2>" + _tbl(
                ["Product", "Partner", "Status", "Similar items", "Views 30d", "7d", "On page"],
                [[cut(x.get("product"), 40), x.get("partner", ""),
                  _Raw(_pill({"Sold out": "work", "Back in stock": "good"}.get(x.get("state"), "blocked"), x.get("state") or "")) if x.get("state") else "",
                  sim(x) if x.get("state", "Sold out") == "Sold out" else "–", x.get("views", ""), x.get("views_7d", ""), x.get("page_position") or "–"] for x in r["stock"]],
                num_cols=(4, 5, 6)) + '<div class="why">Views = visits to the sold-out product page (GA4). On page = position on the season page, if it is still listed there.</div>')
        else:
            out.append("<h2>Out-of-stock handling</h2>" + _tbl(["Product", "Stock", "Similar items", "OOS views"],
                       [[x.get("product"), x.get("stock"), sim(x), x.get("views", "")] for x in r["stock"]], num_cols=(3,)))
    if r.get("hygiene"):
        h = r["hygiene"]
        out.append(f"<h2>Product hygiene — top 30</h2><div class='kv'>In the hygiene dashboard: <b>{esc(h.get('scanned_in_dashboard', '?'))}</b> &nbsp;·&nbsp; "
                   f"need work: <b>{esc(h.get('needs_work', '?'))}</b>"
                   + (f"<br>{esc(cut(h.get('note'), 230))}" if h.get("note") else "") + "</div>"
                   + _tbl(["Product", "Issue"], [[p.get("name"), cut(p.get("issue"), 100)] for p in h.get("products", [])]))
    if r.get("category_order"):
        c = r["category_order"]
        out.append("<h2>Category order</h2><div class='kv arrow'><b>Now</b> &nbsp;" + " → ".join(map(esc, c.get("current", []))) +
                   "</div><div class='kv arrow'><b>Recommended</b> &nbsp;" + " → ".join(map(esc, c.get("recommended", []))) + "</div>")
    if r.get("music"):
        out.append("<h2>Music &amp; reusable audio</h2>" + _tbl(["Track", "Artist", "ISRC", "Status"],
                   [[m.get("track"), m.get("artist"), m.get("isrc") or "—", _Raw(_pill("good", "Verified") if str(m.get("status")).lower().startswith("verif") else _pill("work", "Unverified"))]
                    for m in r["music"]]))
    if r.get("copy_kit"):
        k = r["copy_kit"]
        out.append("<h2>Copywriting &amp; hashtags</h2>")
        for theme, words in (k.get("words") or {}).items():
            out.append(f"<div class='tags'><b>{esc(theme)}</b> " + "".join(f"<span>{esc(w)}</span>" for w in words) + "</div>")
        if k.get("hooks"):
            out.append("<div class='kv'><b>Hooks</b><br>" + "<br>".join("• " + esc(h) for h in k["hooks"]) + "</div>")
        if k.get("ctas"):
            out.append("<div class='tags'><b>Calls to action</b> " + "".join(f"<span>{esc(c)}</span>" for c in k["ctas"]) + "</div>")
        for grp, tags in (k.get("hashtags") or {}).items():
            out.append(f"<div class='tags'><b>{esc(grp)}</b> " + "".join(f"<span>{esc(t)}</span>" for t in tags) + "</div>")
        if k.get("product_captions"):
            out.append(_tbl(["Product", "Caption", "Hashtags"], [[c.get("product"), cut(c.get("caption"), 140), " ".join(c.get("hashtags", []))] for c in k["product_captions"]]))
    if r.get("could_not_check"):
        out.append("<h2>Could not check — and how to fix it</h2>" + _tbl(["Item", "Why", "How to fix"],
                   [[c.get("item"), cut(c.get("why"), 100), cut(c.get("fix"), 110)] for c in r["could_not_check"]]))
    if coverage:
        out.append("<h2>Audit coverage</h2><div class='two'>" + "".join(
            f"<div class='kv'><b>{esc(t)} ({len(v)})</b><br>" + ("<br>".join("• " + esc(x) for x in v) or "–") + "</div>"
            for t, v in coverage.items()) + "</div>")
    out.append('<div class="footer">Kapruka.com · Season Audit · Internal use only</div>')
    return f'<!doctype html><html><head><meta charset="utf-8"><style>{CSS}</style></head><body>{"".join(out)}</body></html>'
