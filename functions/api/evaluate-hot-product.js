// functions/api/evaluate-hot-product.js
// ============================================================================
//  HOT PRODUCT EVALUATOR
//
//  POST { url } → reads the product page, asks the model to score it on five
//  criteria (0–10 each), and returns a 0–100 "hotness" score plus a one-line
//  reason per criterion.
//
//  "Hot" = unique, innovative, problem-solving. Ordinary products must score low,
//  so the prompt is deliberately harsh and the score is capped at 49 when the
//  model flags the product as ordinary.
//
//  Runs server-side as a Cloudflare Pages Function (OpenAI key stays off the
//  browser). Sits behind functions/_middleware.js's session gate.
//
//  Env: OPENAI_API_KEY (same secret as generate-headlines.js)
//       OPENAI_MODEL   (optional, defaults to 'gpt-4o')
// ============================================================================

import { evaluate, buildResult, slugName } from '../_lib/hot-eval.mjs';
import { extractImage, fetchHtmlViaReader } from '../_lib/page-info.mjs';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}

// Best-effort read of the product page. Never throws: a blocked or missing page
// just means the evaluator works from the URL name alone (confidence "low").
async function readPage(url) {
  const out = { ok: false, title: '', description: '', image: '', price: '', text: '' };
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return out;
    if (/(tiktok|instagram|pinterest|pin\.it|facebook|youtube)/i.test(u.hostname)) return out;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36' },
    });
    clearTimeout(timer);
    if (!res.ok) {        // blocked page: the text stays unread, but try for a photo
      out.image = extractImage(await fetchHtmlViaReader(url), url);
      return out;
    }
    const html = (await res.text()).slice(0, 600000);
    const meta = (re) => { const m = html.match(re); return m ? decodeEntities(m[1]).trim() : ''; };
    out.title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim().slice(0, 200);
    out.description = meta(/property=["']og:description["'][^>]*content=["']([^"']+)/i)
      || meta(/content=["']([^"']+)["'][^>]*property=["']og:description/i)
      || meta(/name=["']description["'][^>]*content=["']([^"']+)/i);
    out.image = extractImage(html, res.url || url)
      || extractImage(await fetchHtmlViaReader(url), url);
    out.price = meta(/"pdt_price"\s*:\s*"([^"]+)"/)
      || meta(/product:price:amount["']?\s+content=["']([^"']+)/i)
      || meta(/"price"\s*:\s*"?([\d.,]+)/);
    out.text = decodeEntities(
      html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
    ).replace(/\s+/g, ' ').trim().slice(0, 1500);
    out.ok = !!(out.title || out.description);
  } catch { /* leave out.ok = false */ }
  return out;
}

export async function onRequestPost(context) {
  const { env, request } = context;
  try {
    if (!env.OPENAI_API_KEY) return json({ error: 'Server is missing the OPENAI_API_KEY secret.' }, 500);
    let body = {};
    try { body = await request.json(); } catch { /* handled below */ }
    const url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return json({ error: 'A product link (http/https) is required.' }, 400);

    const page = await readPage(url);
    const ev = await evaluate(env, url, page);
    return json({ ok: true, ...buildResult(url, page, ev) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
