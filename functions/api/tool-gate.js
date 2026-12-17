// GET /api/tool-gate?tool=<key>&next=<path on pricelens.lanka.info>
// Single sign-on hop for the tools on pricelens.lanka.info (Ashadi, Sithiji,
// Facebook Ads Tool, Social Poster). The VPS gate (portal-gate/gate.mjs) sends
// anyone without a valid gate cookie here:
//   - not signed in to the portal -> login page, then straight back here
//   - signed in but no grant      -> 403 page
//   - signed in with the grant    -> bounced back to the tool with a signed,
//                                    90-second token; no second login.
// Listed in PUBLIC_PATHS in functions/_middleware.js because it answers a
// browser navigation itself (the middleware would return JSON 401 instead).
import { readSession } from '../_lib/auth.js';
import { sbSelect } from '../_lib/supabase-admin.js';
import { GATE_ORIGIN, GATE_TOOLS, signGateToken } from '../_lib/gate.js';

const page = (title, msg, status) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${title}</title><body style="font-family:system-ui,sans-serif;max-width:480px;margin:15vh auto;padding:0 20px;color:#222">` +
      `<h2>${title}</h2><p>${msg}</p><p><a href="/">Back to the portal</a></p></body>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );

export const onRequestGet = async ({ request, env }) => {
  const url = new URL(request.url);
  const tool = url.searchParams.get('tool') || '';
  const next = url.searchParams.get('next') || '';
  const prefix = GATE_TOOLS[tool];
  if (!prefix || !next.startsWith(prefix) || next.startsWith('//')) {
    return page('Unknown tool', 'That tool link is not valid.', 400);
  }
  if (!env.SESSION_SECRET || !env.GATE_SECRET) {
    return page('Not configured', 'The tool gate is not configured on the server.', 500);
  }

  const session = await readSession(request, env.SESSION_SECRET);
  if (!session) {
    const login = new URL('/login.html', url.origin);
    login.searchParams.set('next', url.pathname + url.search);
    return Response.redirect(login.toString(), 302);
  }

  // Which gate tools may this user open? admin/superadmin: all, same bypass as
  // unlock-tool.js. Everyone else needs an explicit grant, and must still be active.
  let allowed;
  try {
    const elevated = session.role === 'admin' || session.role === 'superadmin';
    const [userRows, grantRows] = await Promise.all([
      sbSelect(env, 'users', `id=eq.${session.uid}&select=active&limit=1`),
      elevated ? Promise.resolve(null) : sbSelect(env, 'user_tool_access', `user_id=eq.${session.uid}&select=tool_key`),
    ]);
    if (userRows[0] && userRows[0].active === false) {
      return page('Account disabled', 'Your portal account is switched off. Ask an admin.', 403);
    }
    allowed = elevated ? Object.keys(GATE_TOOLS) : grantRows.map((r) => r.tool_key).filter((k) => GATE_TOOLS[k]);
  } catch {
    return page('Try again', 'Could not check your access just now. Please retry in a moment.', 503);
  }

  if (!allowed.includes(tool)) {
    return page('No access', 'Your portal account has not been given this tool. Ask an admin to grant it in User Management.', 403);
  }

  const token = await signGateToken(
    { typ: 'gate-token', uid: session.uid, u: session.username, tools: allowed, exp: Math.floor(Date.now() / 1000) + 90 },
    env.GATE_SECRET
  );
  const dest = new URL('/__gate/accept', GATE_ORIGIN);
  dest.searchParams.set('t', token);
  dest.searchParams.set('next', next);
  return new Response(null, { status: 302, headers: { Location: dest.toString(), 'Cache-Control': 'no-store' } });
};
