// portal-gate/gate.mjs
// Login gate for tools served from pricelens.lanka.info. IIS (web.config) sends
// /ashadi/, /sithiji/, /facebook/ and /posting/ here instead of straight to the
// app. A request passes only with a valid `pl_gate` cookie, which is issued after
// the portal (Cloudflare Pages) has checked the user's login and tool grant:
//
//   browser -> /ashadi/            no cookie -> 302 portal /api/tool-gate
//   portal  -> /__gate/accept?t=.. signed 90s token -> cookie set, 302 back
//   browser -> /ashadi/            cookie ok  -> proxied to the app on 127.0.0.1
//
// No dependencies; Node 18+. Config in .env next to this file (never committed).
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = { ...process.env };
try {
  for (const line of fs.readFileSync(path.join(here, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* .env optional if the variables are set another way */ }

const SECRET = env.GATE_SECRET;
if (!SECRET || SECRET.length < 32) { console.error('GATE_SECRET missing or too short'); process.exit(1); }
const PORT = Number(env.GATE_PORT || 5090);
const PORTAL = env.PORTAL_ORIGIN || 'https://kapruka-campaign-portal.pages.dev';
const COOKIE = 'pl_gate';
const COOKIE_SECONDS = 3600; // grants are re-checked against the portal at least hourly

// url prefix -> grant key (same as functions/_lib/gate.js) and the app's local port
const TOOLS = {
  ashadi:   { key: 'ashadi',       port: 5081 },
  sithiji:  { key: 'sithiji',      port: 5071 },
  facebook: { key: 'facebook-ads', port: 5082 },
  posting:  { key: 'posting',      port: 8099, headers: env.POSTING_KEY ? { 'x-social-token': env.POSTING_KEY } : {} },
};

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('base64url');

function sealed(payload) {
  const body = b64u(JSON.stringify(payload));
  return `${body}.${sign(body)}`;
}
function open(token) {
  if (typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i < 1) return null;
  const body = token.slice(0, i);
  const want = Buffer.from(sign(body));
  const got = Buffer.from(token.slice(i + 1));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return p && p.exp > Math.floor(Date.now() / 1000) ? p : null;
  } catch { return null; }
}
const cookieOf = (req, name) => {
  const m = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
};
const safeNext = (n) =>
  typeof n === 'string' && /^\/[A-Za-z0-9_-]/.test(n) && !n.includes('\\') && TOOLS[n.split(/[/?#]/)[1]] ? n : null;

function text(res, status, body, extra = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://gate');

  // ---- token hand-off from the portal
  if (u.pathname === '/__gate/accept') {
    const tok = open(u.searchParams.get('t'));
    const next = safeNext(u.searchParams.get('next'));
    if (!tok || tok.typ !== 'gate-token' || !next) return text(res, 400, 'Invalid or expired sign-in link. Open the tool from the portal again.');
    const cookie = sealed({ typ: 'gate', u: tok.u, uid: tok.uid, tools: tok.tools, exp: Math.floor(Date.now() / 1000) + COOKIE_SECONDS });
    res.writeHead(302, {
      Location: next,
      'Set-Cookie': `${COOKIE}=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_SECONDS}`,
      'Cache-Control': 'no-store',
    });
    return res.end();
  }

  const seg = u.pathname.split('/')[1];
  const tool = TOOLS[seg];
  if (!tool) return text(res, 404, 'Not found'); // also what the watchdog's GET / sees

  // ---- check the cookie
  const sess = open(cookieOf(req, COOKIE));
  if (!sess || sess.typ !== 'gate' || !Array.isArray(sess.tools) || !sess.tools.includes(tool.key)) {
    const nav = (req.method === 'GET' || req.method === 'HEAD') && !/^(empty|script|style|image|font)$/.test(req.headers['sec-fetch-dest'] || '');
    if (!nav) return text(res, 401, 'Not signed in. Reload the page.');
    const to = new URL('/api/tool-gate', PORTAL);
    to.searchParams.set('tool', tool.key);
    to.searchParams.set('next', u.pathname + u.search);
    // An HTML hop instead of a 302: IIS ARR rewrites an absolute Location header to
    // its own host, which would send the browser to pricelens instead of the portal.
    const dest = to.toString();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${dest.replace(/&/g, '&amp;')}">` +
      `<title>Signing in…</title><p style="font-family:sans-serif">Signing in with your portal account… ` +
      `<a href="${dest.replace(/&/g, '&amp;')}">continue</a></p><script>location.replace(${JSON.stringify(dest).replace(/</g, '\\u003c')})</script>`
    );
  }

  // ---- proxy to the app
  const headers = { ...req.headers, host: `localhost:${tool.port}`, ...(tool.headers || {}) };
  const rest = (req.headers.cookie || '').split(/;\s*/).filter((c) => c && !c.startsWith(`${COOKIE}=`) && !(tool.headers && c.startsWith('socialposter_key='))).join('; ');
  if (rest) headers.cookie = rest; else delete headers.cookie;
  const up = http.request(
    { host: '127.0.0.1', port: tool.port, method: req.method, path: u.pathname.slice(seg.length + 1) + u.search, headers },
    (ur) => {
      const h = { ...ur.headers };
      const cc = String(h['cache-control'] || '');
      // never let Cloudflare cache a gated response and serve it to someone without a cookie
      if (!/private|no-store/i.test(cc)) h['cache-control'] = cc ? `${cc}, private` : 'private, no-cache';
      res.writeHead(ur.statusCode, ur.statusMessage, h);
      ur.pipe(res);
    }
  );
  up.on('error', () => { if (!res.headersSent) text(res, 502, 'Tool is not responding.'); else res.destroy(); });
  req.on('aborted', () => up.destroy());
  req.pipe(up);
}).listen(PORT, '127.0.0.1', () => console.log(`portal-gate listening on 127.0.0.1:${PORT}`));
