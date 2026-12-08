// GET /api/product-image?code=XXXX  ->  { image: "https://..." | null }
// Scrapes og:image server-side (no CORS, no flaky public proxies). Behind the
// site-wide login gate in _middleware.js. Cached at the edge for a day.
const BASE = 'https://www.kapruka.com/buyonline/-/kid/';
const OG = [
  /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i,
  /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i,
];

async function tryFetch(url, headers) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal, redirect: 'follow' });
    if (!r.ok) return null;
    const html = await r.text();
    for (const re of OG) { const m = html.match(re); if (m && m[1]) return m[1]; }
    return null;
  } catch (e) { return null; }
  finally { clearTimeout(t); }
}

export const onRequestGet = async ({ request }) => {
  const code = new URL(request.url).searchParams.get('code') || '';
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) {
    return new Response(JSON.stringify({ error: 'bad code' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
  }
  const page = BASE + encodeURIComponent(code);
  let image = await tryFetch(page, {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    'Accept': 'text/html',
  });
  if (!image) image = await tryFetch('https://r.jina.ai/' + page, { 'X-Return-Format': 'html' });

  return new Response(JSON.stringify({ image }), {
    headers: {
      'Content-Type': 'application/json',
      // only cache hits; misses retry soon
      'Cache-Control': image ? 'private, max-age=86400' : 'no-store',
    },
  });
};
