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

// Weights add to 100. Keep in sync with HOT_CRITERIA in js/supabase-api.js.
const WEIGHTS = { problem: 20, unique: 20, innovative: 15, wow: 20, novelty: 20, sourceable: 5 };
const ORDINARY_CAP = 49;

const SYSTEM_PROMPT = `You are the product evaluator for Kapruka, a Sri Lankan e-commerce and gifting platform. The team wants to hand-pick HOT products: items that are unique, innovative and solve a real problem. Ordinary, generic products are NOT hot.

Score the product 0-10 on each criterion. Be harsh: most products on Daraz-style marketplaces are ordinary and should score 2-4. A score of 7+ is rare, 9+ is exceptional.

Criteria:
- unique: Hard to find in Sri Lankan shops. 0-3 = sold everywhere; 7+ = almost nobody sells it here.
- problem: Solves a real, common pain for people in Sri Lanka (power cuts, water, heat, humidity, weak signal, security, health, kids, elderly, small homes). Decoration, fashion and "nice to have" items score low.
- innovative: A new idea, mechanism or technology versus the usual version of this product.
- wow: Easy to show in a 15-second video so people say "I need this".
- novelty: A fun, surprising or exciting product people want to try or give as a gift, even if it solves no pressing problem (cricket game, VR viewer, LED gadget, party item). 0-3 = dull, purely functional or a boring staple; 7+ = people would say "that's cool" and gift it.
- sourceable: Can realistically be sourced in Sri Lanka (Pettah traders, local importer or dealer, or local maker) and sold at a fair price. Restricted or regulated items (batteries in bulk, drones, medical devices, weapons) and fragile or oversized goods score low.

Also set is_ordinary = true when this is a generic product with neither a real use nor any fun factor (phone cases, ordinary watches, hair accessories, perfumes, books, plain bags, plain containers, standard clothes, basic toys, skincare, generic gadgets) with nothing that sets it apart.

Rules:
- Judge only what the page text and URL tell you. Do not invent features.
- If the page could not be read or the link is a social post (TikTok, Instagram, Pinterest), set confidence to "low" and score conservatively from the product name alone.
- reasons: one short sentence per criterion (under 18 words), specific to this product.
- summary: one sentence verdict a busy manager can read in 3 seconds.
- sourcing_hint: where it would likely be sourced in Sri Lanka, e.g. "Pettah electronics traders", "Local importer", "Local maker". Never claim stock is confirmed.
- est_price_lkr: your best estimate of the retail price in LKR as a number, or null if unknown. Use the listed price when given.

Respond as ONE JSON object with exactly these keys:
{"product_name": string, "is_ordinary": boolean, "confidence": "high"|"low",
 "scores": {"unique": n, "problem": n, "innovative": n, "wow": n, "novelty": n, "sourceable": n},
 "reasons": {"unique": s, "problem": s, "innovative": s, "wow": s, "novelty": s, "sourceable": s},
 "summary": string, "sourcing_hint": string, "est_price_lkr": number|null}`;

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

function slugName(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || new URL(url).hostname;
    return slug.replace(/[-_]/g, ' ').replace(/\.html?$/i, '').slice(0, 160);
  } catch { return url; }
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
    if (!res.ok) return out;
    const html = (await res.text()).slice(0, 600000);
    const meta = (re) => { const m = html.match(re); return m ? decodeEntities(m[1]).trim() : ''; };
    out.title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim().slice(0, 200);
    out.description = meta(/property=["']og:description["'][^>]*content=["']([^"']+)/i)
      || meta(/content=["']([^"']+)["'][^>]*property=["']og:description/i)
      || meta(/name=["']description["'][^>]*content=["']([^"']+)/i);
    out.image = meta(/property=["']og:image["'][^>]*content=["']([^"']+)/i)
      || meta(/content=["']([^"']+)["'][^>]*property=["']og:image/i);
    if (out.image.startsWith('//')) out.image = 'https:' + out.image;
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

function clamp10(n) {
  n = Number(n);
  if (!isFinite(n)) return 0;
  return Math.max(0, Math.min(10, Math.round(n * 10) / 10));
}

function computeScore(scores, isOrdinary) {
  let total = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) total += (clamp10(scores[k]) / 10) * w;
  total = Math.round(total);
  return isOrdinary ? Math.min(total, ORDINARY_CAP) : total;
}

async function evaluate(env, url, page) {
  const userPayload = {
    url,
    name_from_url: slugName(url),
    page_read: page.ok,
    page_title: page.title || null,
    page_description: page.description || null,
    listed_price: page.price || null,
    page_text_excerpt: page.text || null,
  };
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || 'gpt-4o',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(userPayload) },
      ],
      response_format: { type: 'json_object' },
      temperature: 0.2,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error?.message || JSON.stringify(body));
  const raw = body.choices?.[0]?.message?.content;
  if (!raw) throw new Error('No evaluation returned.');
  return JSON.parse(raw);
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

    const scores = {};
    for (const k of Object.keys(WEIGHTS)) scores[k] = clamp10(ev.scores?.[k]);
    const ordinary = !!ev.is_ordinary;
    const price = Number(ev.est_price_lkr);

    return json({
      ok: true,
      product_name: String(ev.product_name || page.title || slugName(url)).slice(0, 160),
      image_url: page.image || null,
      score: computeScore(scores, ordinary),
      scores,
      reasons: ev.reasons || {},
      summary: String(ev.summary || '').slice(0, 300),
      ordinary,
      confidence: page.ok && ev.confidence !== 'low' ? 'high' : 'low',
      sourcing_hint: String(ev.sourcing_hint || '').slice(0, 160),
      est_price_lkr: isFinite(price) && price > 0 ? Math.round(price) : null,
      weights: WEIGHTS,
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
