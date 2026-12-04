#!/usr/bin/env python3
"""Mint a fresh Google Ads refresh token (run this yourself - it opens a Google sign-in).

  python tools/ads_auth.py            # prints the new token
  python tools/ads_auth.py --write    # also updates GOOGLE_ADS_REFRESH_TOKEN in the portal .env

Why: the current token is rejected by Google with 'invalid_grant', so Keyword Planner can't be queried.
Sign in with the Google account that has access to the Google Ads account, and approve the Google Ads scope.

Needs, in .env: GOOGLE_ADS_CLIENT_ID and GOOGLE_ADS_CLIENT_SECRET. If Google says redirect_uri_mismatch,
add  http://localhost:8085/  (with the trailing slash) as an authorised redirect URI on that OAuth client.

Tip - tokens die after 7 days when the OAuth consent screen is in 'Testing' mode. Set it to
'In production' (Google Auth Platform > Audience) so this token lasts.
"""
import http.server, os, re, sys, threading, urllib.parse, webbrowser
from pathlib import Path

sys.path.insert(0, os.path.dirname(__file__))
import _env

cid, sec = os.environ.get("GOOGLE_ADS_CLIENT_ID"), os.environ.get("GOOGLE_ADS_CLIENT_SECRET")
if not (cid and sec):
    sys.exit("GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET missing from .env")
# Must match a redirect URI already allowed on the OAuth client EXACTLY (this one is: http://localhost:8085/).
PORT = int(os.environ.get("ADS_AUTH_PORT", "8085"))
REDIRECT = f"http://localhost:{PORT}/"
code_box = {}


class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        code_box["code"] = (q.get("code") or [None])[0]
        code_box["error"] = (q.get("error") or [None])[0]
        self.send_response(200); self.send_header("Content-Type", "text/html"); self.end_headers()
        self.wfile.write(b"<h2>Done - you can close this tab and go back to the terminal.</h2>")
        threading.Thread(target=self.server.shutdown, daemon=True).start()

    def log_message(self, *a):
        pass


url = "https://accounts.google.com/o/oauth2/v2/auth?" + urllib.parse.urlencode({
    "client_id": cid, "redirect_uri": REDIRECT, "response_type": "code", "access_type": "offline",
    "prompt": "consent", "scope": "https://www.googleapis.com/auth/adwords"})
print("Opening Google sign-in in your browser...\nIf it doesn't open, paste this URL:\n" + url + "\n")
webbrowser.open(url)
srv = http.server.HTTPServer(("localhost", PORT), H)
srv.serve_forever()

if not code_box.get("code"):
    sys.exit(f"No authorisation code received ({code_box.get('error')}).")
res = _env.post_form("https://oauth2.googleapis.com/token", {
    "code": code_box["code"], "client_id": cid, "client_secret": sec,
    "redirect_uri": REDIRECT, "grant_type": "authorization_code"})
rt = res.get("refresh_token")
if not rt:
    sys.exit(f"Google returned no refresh token: {res}")
print("New refresh token:\n" + rt + "\n")
if "--write" in sys.argv:
    env = Path(__file__).resolve().parents[2] / ".env"
    txt = env.read_text(encoding="utf8")
    new, n = re.subn(r"(?m)^GOOGLE_ADS_REFRESH_TOKEN=.*$", f"GOOGLE_ADS_REFRESH_TOKEN={rt}", txt)
    env.write_text(new if n else txt + f"\nGOOGLE_ADS_REFRESH_TOKEN={rt}\n", encoding="utf8")
    print(f"Updated {env}")
