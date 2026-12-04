#!/usr/bin/env python3
"""Screenshot a URL with headless Chrome (no extra packages).

  python ../../tools/screenshot.py URL screenshots/NAME.png [--mode mobile|desktop] [--full]

mobile = 390x844 phone viewport + mobile user agent; desktop = 1440x900.
Default is the above-the-fold viewport; --full captures a tall page (3600px).
Prints the saved path. Save into ./screenshots/ so the PDF picks them up.
"""
import argparse, os, shutil, subprocess, sys, tempfile
from pathlib import Path

CANDIDATES = [r"C:\Program Files\Google\Chrome\Application\chrome.exe",
              r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
              r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
              r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"]
MOBILE_UA = ("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
             "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1")


def chrome():
    return os.environ.get("CHROME_PATH") or next((c for c in CANDIDATES if Path(c).exists()), None) or shutil.which("chrome")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("out")
    ap.add_argument("--mode", default="desktop", choices=["mobile", "desktop"])
    ap.add_argument("--full", action="store_true")
    a = ap.parse_args()
    exe = chrome() or sys.exit("Chrome/Edge not found (set CHROME_PATH)")
    w, h = (390, 844) if a.mode == "mobile" else (1440, 900)
    if a.full:
        h = 3600
    out = Path(a.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [exe, "--headless=new", "--disable-gpu", "--hide-scrollbars", f"--window-size={w},{h}",
           f"--screenshot={out}", "--virtual-time-budget=12000", f"--user-data-dir={tempfile.mkdtemp()}"]
    if a.mode == "mobile":
        cmd.append(f"--user-agent={MOBILE_UA}")
    subprocess.run(cmd + [a.url], capture_output=True, timeout=120)
    print(out if out.exists() else sys.exit("screenshot failed"))
