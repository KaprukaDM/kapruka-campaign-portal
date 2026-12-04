"""Kapruka-themed PDF of an audit run: report.md (with its screenshots) plus the
checked / not-checked log, rendered through headless Chrome."""
from __future__ import annotations
import html, subprocess, sys, tempfile
from pathlib import Path

import markdown

sys.path.insert(0, str(Path(__file__).resolve().parent / "tools"))
from screenshot import chrome  # noqa: E402

LOGO = Path(__file__).resolve().parents[1] / "kapruka_com_logo.jpg"

CSS = """
@page { size: A4; margin: 16mm 14mm 18mm; }
:root { --p:#422B73; --p2:#5e3a8e; --light:#f3eeff; --line:#e3dcf2; }
* { box-sizing:border-box; }
body { font:10.5pt/1.5 'Segoe UI',Arial,sans-serif; color:#1c1730; margin:0; }
.cover { background:var(--p); color:#fff; padding:36px 32px 30px; border-radius:10px; margin-bottom:22px; }
.cover .logo { background:#fff; display:inline-block; padding:8px 14px; border-radius:8px; margin-bottom:22px; }
.cover .logo img { height:34px; display:block; border:0; margin:0; border-radius:0; }
.cover h1 { margin:0 0 6px; font-size:26pt; letter-spacing:-.5px; color:#fff; }
.cover .sub { opacity:.85; font-size:11pt; }
.meta { display:flex; gap:10px; margin:14px 0 0; flex-wrap:wrap; }
.meta span { background:rgba(255,255,255,.14); border-radius:99px; padding:3px 12px; font-size:9pt; }
h1,h2,h3 { color:var(--p); page-break-after:avoid; }
h2 { border-bottom:2px solid var(--light); padding-bottom:4px; margin-top:26px; font-size:15pt; }
h3 { font-size:12pt; margin-top:18px; }
table { border-collapse:collapse; width:100%; margin:10px 0; font-size:9pt; }
th { background:var(--p); color:#fff; text-align:left; padding:6px 8px; }
td { border-bottom:1px solid var(--line); padding:5px 8px; vertical-align:top; }
tr:nth-child(even) td { background:#faf8ff; }
code { background:var(--light); padding:1px 5px; border-radius:4px; font-size:9pt; }
blockquote { border-left:4px solid var(--p2); background:var(--light); margin:10px 0; padding:6px 14px; }
img { max-width:100%; max-height:150mm; border:1px solid var(--line); border-radius:8px; display:block; margin:8px auto 2px; }
em { color:#6b6785; }
a { color:var(--p2); }
.log { page-break-before:always; }
.footer { margin-top:30px; color:#6b6785; font-size:8.5pt; border-top:1px solid var(--line); padding-top:8px; }
"""


def build_pdf(run_dir: Path, season: str, season_url: str, started: str, log_md: str) -> Path:
    report = run_dir / "report.md"

    def md(t: str) -> str:
        return markdown.markdown(t, extensions=["tables", "fenced_code", "sane_lists"])

    body = md(report.read_text(encoding="utf8")) if report.exists() else "<p><em>No report was written for this run.</em></p>"
    logo = f'<div class="logo"><img src="{LOGO.as_uri()}"></div>' if LOGO.exists() else ""
    page = f"""<!doctype html><html><head><meta charset="utf-8"><style>{CSS}</style></head><body>
<div class="cover">{logo}<h1>{html.escape(season)} Season Audit</h1>
<div class="sub">Website, SEO &amp; search readiness</div>
<div class="meta"><span>{html.escape(started)}</span><span>{html.escape(season_url)}</span></div></div>
{body}
<div class="log">{md(log_md)}</div>
<div class="footer">Kapruka.com &middot; Season Audit &middot; Internal use only</div>
</body></html>"""
    src = run_dir / "report.html"
    src.write_text(page, encoding="utf8")
    out = run_dir / "report.pdf"
    exe = chrome()
    if not exe:
        raise RuntimeError("Chrome/Edge not found for PDF rendering (set CHROME_PATH)")
    subprocess.run([exe, "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
                    "--virtual-time-budget=10000", f"--user-data-dir={tempfile.mkdtemp()}",
                    f"--print-to-pdf={out}", src.resolve().as_uri()], capture_output=True, timeout=180)
    if not out.exists():
        raise RuntimeError("PDF render failed")
    return out


def build_pdf_from_json(run_dir: Path, report: dict, season: str, season_url: str, started: str, coverage: dict | None = None) -> Path:
    """Kapruka-designed PDF from the structured report.json (scorecard, action cards, tables)."""
    import report_render
    page = report_render.to_html(report, run_dir, season, season_url, started, LOGO.as_uri() if LOGO.exists() else "", coverage)
    src = run_dir / "report.html"
    src.write_text(page, encoding="utf8")
    out = run_dir / "report.pdf"
    exe = chrome()
    if not exe:
        raise RuntimeError("Chrome/Edge not found for PDF rendering (set CHROME_PATH)")
    subprocess.run([exe, "--headless=new", "--disable-gpu", "--no-pdf-header-footer", "--virtual-time-budget=10000",
                    f"--user-data-dir={tempfile.mkdtemp()}", f"--print-to-pdf={out}", src.resolve().as_uri()],
                   capture_output=True, timeout=180)
    if not out.exists():
        raise RuntimeError("PDF render failed")
    return out
