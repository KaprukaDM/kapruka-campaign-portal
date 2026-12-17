# portal-gate

Login gate for the tools on pricelens.lanka.info that must only open for signed-in portal users:
Ashadi (`/ashadi/`), Sithiji (`/sithiji/`), Facebook Ads Tool (`/facebook/`), Social Poster (`/posting/`).

Source backup: the running copy is `C:\apps\portal-gate` on the VPS (port 5090, loopback only), listed in
`C:\apps\restart-apps.ps1` so the watchdog keeps it up. IIS `web.config` sends the four paths (and `/__gate/*`)
here; the gate proxies to the real apps (5081, 5071, 5082, 8099) only after a valid `pl_gate` cookie.

Flow: no cookie -> portal `/api/tool-gate` (login if needed, then grant check) -> signed 90s token ->
`/__gate/accept` sets the 1-hour cookie. Already signed in to the portal = no second login.

Config: `.env` on the VPS only (`GATE_SECRET` must equal the Pages secret `GATE_SECRET`, `POSTING_KEY` is
injected for Social Poster so users never need the `?key=`). Grants: User Management -> tool keys
`ashadi`, `sithiji`, `facebook-ads`, `posting` (admin/superadmin see all).

Rollback: restore `C:\apps\kapruka-campaign-portal\web.config.bak-gate-20261217`.
