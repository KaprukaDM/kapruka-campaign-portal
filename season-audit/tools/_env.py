"""Tiny stdlib-only helpers shared by the audit tools the Claude agent calls."""
import json, os, sys, urllib.parse, urllib.request
sys.stdout.reconfigure(encoding="utf-8")
from pathlib import Path

# Credentials live in the portal's existing .env (one level above this app).
for p in (Path(__file__).resolve().parents[2] / ".env", Path(__file__).resolve().parents[1] / ".env"):
    if p.exists():
        for line in p.read_text(encoding="utf8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                # The portal .env is the source of truth: it OVERRIDES variables already in the shell/process, because a
                # stale export in ~/.bashrc or an IDE once kept an expired Google Ads token alive and beat the fresh one here.
                os.environ[k.strip()] = v.strip().strip('"').strip("'")


def post_form(url, data):
    req = urllib.request.Request(url, urllib.parse.urlencode(data).encode(), method="POST")
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def post_json(url, body, token):
    req = urllib.request.Request(
        url, json.dumps(body).encode(), method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=90) as r:
        return json.load(r)


def access_token(prefix):
    """prefix: 'GSC' or 'GA4'. Falls back to the shared GOOGLE_CLIENT_* pair."""
    cid = os.environ.get(f"{prefix}_CLIENT_ID") or os.environ.get("GOOGLE_CLIENT_ID")
    sec = os.environ.get(f"{prefix}_CLIENT_SECRET") or os.environ.get("GOOGLE_CLIENT_SECRET")
    rt = os.environ.get(f"{prefix}_REFRESH_TOKEN")
    if not (cid and sec and rt):
        sys.exit(f"missing {prefix} credentials in .env")
    return post_form("https://oauth2.googleapis.com/token", {
        "client_id": cid, "client_secret": sec, "refresh_token": rt, "grant_type": "refresh_token"})["access_token"]
