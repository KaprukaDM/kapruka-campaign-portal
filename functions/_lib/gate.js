// functions/_lib/gate.js
// Tools that live on pricelens.lanka.info but are only reachable through the
// portal login. The portal mints a short-lived signed token (see
// functions/api/tool-gate.js); the gate service on the VPS (portal-gate/)
// verifies it with the same GATE_SECRET and sets its own cookie.

export const GATE_ORIGIN = 'https://pricelens.lanka.info';

// tool key (user_tool_access.tool_key) -> public path prefix on pricelens
export const GATE_TOOLS = {
  ashadi: '/ashadi/',
  sithiji: '/sithiji/',
  'facebook-ads': '/facebook/',
  posting: '/posting/',
};

const enc = new TextEncoder();

function b64url(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function signGateToken(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}
