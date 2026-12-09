// functions/_lib/hot-eval.mjs
// Shared by the evaluator API (functions/api/evaluate-hot-product.js) and the
// scheduled Daraz scanner (scripts/hot-product-scan.js), so a product gets the
// same score wherever it is judged. Plain ESM with no Cloudflare-only APIs.

// Weights add to 100. Keep in sync with HOT_CRITERIA in js/supabase-api.js.
export const WEIGHTS = { problem: 20, unique: 20, innovative: 15, wow: 20, novelty: 20, sourceable: 5 };
export const ORDINARY_CAP = 49;

export const SYSTEM_PROMPT = `You are the product evaluator for Kapruka, a Sri Lankan e-commerce and gifting platform. The team wants to hand-pick HOT products: items that are unique, innovative and solve a real problem. Ordinary, generic products are NOT hot.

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
- If sales count, rating or review figures are given, treat them as a demand signal only. Strong sales do not make an ordinary product unique.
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

export function slugName(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || new URL(url).hostname;
    return slug.replace(/[-_]/g, ' ').replace(/\.html?$/i, '').slice(0, 160);
  } catch { return url; }
}

function clamp10(n) {
  n = Number(n);
  if (!isFinite(n)) return 0;
  return Math.max(0, Math.min(10, Math.round(n * 10) / 10));
}

export function computeScore(scores, isOrdinary) {
  let total = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) total += (clamp10(scores[k]) / 10) * w;
  total = Math.round(total);
  return isOrdinary ? Math.min(total, ORDINARY_CAP) : total;
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function parseRetryAfter(headers) {
  const value = headers?.get?.('retry-after');
  if (!value) return 0;
  const seconds = Number(value);
  if (isFinite(seconds)) return Math.max(0, seconds * 1000);
  const dateMs = Date.parse(value);
  return isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}

function retryDelayMs(headers, attempt, baseDelayMs, maxDelayMs) {
  const retryAfter = parseRetryAfter(headers);
  if (retryAfter) return Math.min(retryAfter, maxDelayMs);
  const exponential = baseDelayMs * (2 ** attempt);
  const jitter = Math.floor(Math.random() * baseDelayMs);
  return Math.min(exponential + jitter, maxDelayMs);
}

function shouldRetryStatus(status) {
  return status === 429 || status === 408 || status >= 500;
}

function openAiErrorMessage(status, bodyText) {
  try {
    const body = JSON.parse(bodyText);
    return body.error?.message || JSON.stringify(body);
  } catch {
    return bodyText || `OpenAI request failed with status ${status}`;
  }
}

export async function evaluate(env, url, page, options = {}) {
  const maxRetries = Number.isFinite(Number(options.maxRetries)) ? Number(options.maxRetries) : 5;
  const baseDelayMs = Number.isFinite(Number(options.baseDelayMs)) ? Number(options.baseDelayMs) : 3000;
  const maxDelayMs = Number.isFinite(Number(options.maxDelayMs)) ? Number(options.maxDelayMs) : 60000;
  const userPayload = {
    url,
    name_from_url: slugName(url),
    page_read: page.ok,
    page_title: page.title || null,
    page_description: page.description || null,
    listed_price: page.price || null,
    page_text_excerpt: page.text || null,
  };
  const payload = JSON.stringify({
    model: env.OPENAI_MODEL || 'gpt-4o',
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(userPayload) },
    ],
    response_format: { type: 'json_object' },
    temperature: 0.2,
  });

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
        body: payload,
      });
      const bodyText = await res.text();
      if (!res.ok) {
        const message = openAiErrorMessage(res.status, bodyText);
        lastError = new Error(`OpenAI ${res.status}: ${message}`);
        if (attempt < maxRetries && shouldRetryStatus(res.status)) {
          await sleep(retryDelayMs(res.headers, attempt, baseDelayMs, maxDelayMs));
          continue;
        }
        throw lastError;
      }
      const body = JSON.parse(bodyText);
      const raw = body.choices?.[0]?.message?.content;
      if (!raw) throw new Error('No evaluation returned.');
      return JSON.parse(raw);
    } catch (e) {
      lastError = e;
      if (attempt < maxRetries && /fetch|network|timeout|temporar/i.test(String(e.message || e))) {
        await sleep(retryDelayMs(null, attempt, baseDelayMs, maxDelayMs));
        continue;
      }
      throw e;
    }
  }
  throw lastError || new Error('OpenAI evaluation failed.');
}


// Turns the raw model answer into the object the API and the scanner both use.
export function buildResult(url, page, ev) {
  const scores = {};
  for (const k of Object.keys(WEIGHTS)) scores[k] = clamp10(ev.scores?.[k]);
  const ordinary = !!ev.is_ordinary;
  const price = Number(ev.est_price_lkr);
  return {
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
  };
}

// Score at or above this goes to the review queue (client mirror: HOT_REVIEW_THRESHOLD).
export const REVIEW_THRESHOLD = 70;
