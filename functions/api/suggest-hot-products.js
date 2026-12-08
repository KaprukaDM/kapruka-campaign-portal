// functions/api/suggest-hot-products.js
// ============================================================================
//  HOT PRODUCT IDEAS
//
//  POST { have: [names already on the board], liked: [names the team approved],
//         avoid: [names the team rejected], focus: "optional theme, e.g. Christmas" }
//  → { ideas: [ { name, why_hot, problem, search_query, est_price_lkr,
//                 sourcing_hint, score_guess } ] }
//
//  These are IDEAS to go and look for, not verified listings. They come from the
//  model's general knowledge, not live market data, and have no product link.
//  The team finds a real listing, pastes it on the board, and the evaluator
//  then scores the real page.
//
//  Env: OPENAI_API_KEY, optional OPENAI_MODEL (default 'gpt-4o')
// ============================================================================

const SYSTEM_PROMPT = `You suggest HOT product ideas for Kapruka, a Sri Lankan e-commerce and gifting platform. A hot product is unique, innovative and solves a real problem for people in Sri Lanka. Ordinary products are never hot.

Rules for every idea:
- Practical to find: sold on global marketplaces (Daraz, AliExpress, Amazon) or by Pettah traders and local importers, so the team can source it in Sri Lanka.
- Retail price under LKR 8,000 unless the team's focus says otherwise.
- A specific product type a buyer can search for (for example "4G Yagi antenna", not "electronics").
- Solves a concrete local problem: power cuts, water supply, heat, humidity and mould, monsoon, weak mobile signal, home security, mosquitoes, small apartments, elderly care, babies and kids, pets, commuting, cooking with gas shortages, gifting to family abroad.
- NOT regulated or risky: no drones, bulk batteries, medical devices that claim to treat disease, weapons, or fragile oversized goods.
- Do not repeat anything in "have". Avoid anything similar to "avoid". Lean toward the style of "liked".
- Be honest. You do not have live sales data; do not claim a product is trending right now.

Return ONE JSON object: {"ideas":[{"name": string, "why_hot": string, "problem": string, "search_query": string, "est_price_lkr": number, "sourcing_hint": string, "score_guess": number}]}
- why_hot: one sentence on what makes it unique or innovative (under 25 words).
- problem: the specific problem it solves (under 15 words).
- search_query: 2-5 words to type into Daraz or Google.
- score_guess: your honest 0-100 guess of how hot it is. Most ideas should land 60-90; do not inflate.
Give exactly the number of ideas requested.`;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

const list = (a, n) => (Array.isArray(a) ? a : []).map(s => String(s).slice(0, 90)).slice(0, n);

export async function onRequestPost(context) {
  const { env, request } = context;
  try {
    if (!env.OPENAI_API_KEY) return json({ error: 'Server is missing the OPENAI_API_KEY secret.' }, 500);
    let body = {};
    try { body = await request.json(); } catch { /* defaults below */ }

    const count = Math.max(3, Math.min(12, parseInt(body.count, 10) || 8));
    const payload = {
      count,
      focus: String(body.focus || '').slice(0, 120) || null,
      have: list(body.have, 150),
      liked: list(body.liked, 25),
      avoid: list(body.avoid, 40),
    };

    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.OPENAI_MODEL || 'gpt-4o',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.8,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || JSON.stringify(data));
    const parsed = JSON.parse(data.choices?.[0]?.message?.content || '{}');
    if (!Array.isArray(parsed.ideas) || !parsed.ideas.length) throw new Error('No ideas returned.');

    const ideas = parsed.ideas.slice(0, count).map(i => {
      const price = Number(i.est_price_lkr);
      const guess = Number(i.score_guess);
      return {
        name: String(i.name || '').slice(0, 120),
        why_hot: String(i.why_hot || '').slice(0, 250),
        problem: String(i.problem || '').slice(0, 160),
        search_query: String(i.search_query || i.name || '').slice(0, 80),
        est_price_lkr: isFinite(price) && price > 0 ? Math.round(price) : null,
        sourcing_hint: String(i.sourcing_hint || '').slice(0, 140),
        score_guess: isFinite(guess) ? Math.max(0, Math.min(100, Math.round(guess))) : null,
      };
    }).filter(i => i.name);

    return json({ ok: true, ideas });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
