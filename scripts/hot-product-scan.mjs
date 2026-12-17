#!/usr/bin/env node
// ═══════════════════════════════════════════════════════════════
// HOT PRODUCT SCAN — finds candidate hot products on Daraz and queues them
// for approval.
//
// Runs on a schedule (.github/workflows/hot-product-scan.yml). Each run:
//   1. Picks a rotating slice of problem-oriented search keywords.
//   2. Reads Daraz search results (popular first, Rs 500–8,000, 4★+).
//   3. Drops anything already on the board, and obvious ordinary categories.
//   4. Scores the best candidates with the SAME evaluator the portal uses
//      (functions/_lib/hot-eval.mjs).
//   5. Saves them to hot_products: score 70+ → "review" queue (waiting for a
//      person to approve), lower → "not_hot". Nothing is ever approved here.
//
// Env:
//   OPENAI_API_KEY   required (unless --no-ai)
//   OPENAI_MODEL     optional, default gpt-4o
//   MAX_EVALS        max products to score per run (default 25) — caps AI cost
//   KEYWORDS_PER_RUN how many keywords to search per run (default 8)
//   DRY_RUN=1        or --dry-run: score and print, save nothing
//   --no-ai          just list the candidates (no AI call, no save)
//   --keywords "a,b" search these instead of the rotating set
// ═══════════════════════════════════════════════════════════════
import { evaluate, buildResult, REVIEW_THRESHOLD } from '../functions/_lib/hot-eval.mjs';
import { extractImage, extractPhones, fetchHtml, fetchHtmlViaReader } from '../functions/_lib/page-info.mjs';

const SUPABASE_URL = 'https://ivllhheqqiseagmctfyp.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml2bGxoaGVxcWlzZWFnbWN0ZnlwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njg1NzQzMzksImV4cCI6MjA4NDE1MDMzOX0.OnkYNACtdknKDY2KqLfiGN0ORXpKaW906fD0TtSJlIk';

const args = process.argv.slice(2);
const NO_AI = args.includes('--no-ai');
const DRY = NO_AI || args.includes('--dry-run') || ['1', 'true'].includes(String(process.env.DRY_RUN));
const kwArg = args.indexOf('--keywords') >= 0 ? args[args.indexOf('--keywords') + 1] : '';
const MAX_EVALS = parseInt(process.env.MAX_EVALS || '25', 10);
const KEYWORDS_PER_RUN = parseInt(process.env.KEYWORDS_PER_RUN || '8', 10);
const EVAL_CONCURRENCY = Math.max(1, parseInt(process.env.EVAL_CONCURRENCY || '1', 10));
const EVAL_DELAY_MS = Math.max(0, parseInt(process.env.EVAL_DELAY_MS || '5000', 10));
const PAGES_PER_KEYWORD = 2;
const MIN_PRICE = 500, MAX_PRICE = 8000, MIN_RATING = 4;

// Problem- and fun-oriented searches. Rotated through, a slice per run.
const KEYWORDS = [
  'rechargeable emergency light', 'portable power bank solar', 'mosquito killer lamp', 'portable water filter',
  'phone signal booster antenna', 'wifi security camera', 'portable gas stove', 'dehumidifier moisture absorber',
  'baby monitor safety', 'pet grooming gadget', 'car organizer gadget', 'neck fan portable',
  'mini sealing machine', 'foldable storage gadget', 'led gadget gift', 'magic toy kids',
  'educational toy kids stem', 'christmas gift gadget', 'umbrella automatic windproof', 'cable organizer desk',
  'electric scrubber cleaning', 'vacuum sealer food', 'smart watch fitness band', 'kitchen gadget peeler',
  'travel gadget luggage', 'elderly care gadget', 'night light motion sensor', 'portable blender bottle',
  'desk gadget stress relief', 'cricket game toy',
];

// Obvious ordinary categories: skipped before spending any AI.
const ORDINARY = /\b(dress|shirt|t-shirt|saree|blouse|bra|panty|wig|earrings?|necklace|bracelet|ring|perfume|lipstick|serum|cream|shampoo|socks|slippers?|sandals|shoes|phone case|screen protector|sticker|hair clip|scrunchie)\b/i;

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'application/json, text/javascript, */*; q=0.1',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.daraz.lk/',
};

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const num = (v) => { const n = parseFloat(String(v ?? '').replace(/[^\d.]/g, '')); return isFinite(n) ? n : 0; };
function soldCount(raw) {            // "1.2K sold" -> 1200
  const s = String(raw ?? '').toLowerCase();
  const n = num(s);
  return /k/.test(s) ? Math.round(n * 1000) : Math.round(n);
}
const itemIdOf = (url) => (String(url).match(/-i(\d{6,})/) || [])[1] || null;
function cleanUrl(href) {
  let u = String(href || '');
  if (u.startsWith('//')) u = 'https:' + u;
  return u.split('?')[0].split('#')[0];
}
function mondayStr() {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + (d.getDay() === 0 ? -6 : 1 - d.getDay()));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Daraz lists the same product many times under different titles. Compare the
// meaningful words of two titles so we only score one of each look-alike.
const STOP = new Set(['the','and','for','with','new','free','shipping','fast','usb','led','pcs','pc','set','rechargeable','portable','mini','high','quality','best','sale','of','in','to','a','2024','2025','2026']);
const words = (t) => new Set(String(t).toLowerCase().replace(/head ?light|head ?lamp|flash ?light|torch|lantern/g, 'lamp').replace(/fans/g, 'fan').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)).slice(0, 12));
function similar(a, b) {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  let inter = 0; A.forEach(w => { if (B.has(w)) inter++; });
  return inter / Math.min(A.size, B.size) >= 0.6;
}

function pickKeywords() {
  if (kwArg) return kwArg.split(',').map(s => s.trim()).filter(Boolean);
  const day = Math.floor(Date.now() / 86400000);
  const start = (day * KEYWORDS_PER_RUN) % KEYWORDS.length;
  return Array.from({ length: Math.min(KEYWORDS_PER_RUN, KEYWORDS.length) }, (_, i) => KEYWORDS[(start + i) % KEYWORDS.length]);
}

// ── Daraz ────────────────────────────────────────────────────
async function fetchPage(keyword, page) {
  const url = 'https://www.daraz.lk/catalog/?ajax=true&sort=popularity' +
    `&page=${page}&price=${MIN_PRICE}-${MAX_PRICE}&rating=${MIN_RATING}&q=${encodeURIComponent(keyword)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: HEADERS });
      const text = await res.text();
      return JSON.parse(text);
    } catch { await sleep(1500 + Math.random() * 1500); }
  }
  return null;
}

function parseItems(data, keyword) {
  const items = data?.mods?.listItems || [];
  const out = [];
  for (const x of items) {
    const name = String(x.name || '').trim();
    const url = cleanUrl(x.itemUrl || x.productUrl);
    const id = itemIdOf(url) || String(x.itemId || '');
    const price = num(x.price ?? x.priceShow);
    if (!name || !url || !id || price < MIN_PRICE || price > MAX_PRICE) continue;
    const rating = num(x.ratingScore);
    if (rating && rating < MIN_RATING) continue;
    const sold = soldCount(x.itemSoldCntShow);
    const reviews = Math.round(num(x.review));
    if (sold < 10 && reviews < 3) continue;               // some demand signal
    if (ORDINARY.test(name)) continue;
    let image = String(x.image || '');
    if (image.startsWith('//')) image = 'https:' + image;
    out.push({ id, name, url, price, rating, sold, reviews, image, keyword,
               location: String(x.location || ''), seller: String(x.sellerName || '') });
  }
  return out;
}

// ── Supabase ─────────────────────────────────────────────────
const sbHeaders = { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json' };

async function existingItemIds() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/hot_products?select=product_link&limit=5000`, { headers: sbHeaders });
  if (!res.ok) throw new Error(`Supabase read failed (${res.status}): ${await res.text()}`);
  return new Set((await res.json()).map(r => itemIdOf(r.product_link)).filter(Boolean));
}

async function saveRow(row) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/hot_products`, {
    method: 'POST', headers: { ...sbHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`Supabase insert failed (${res.status}): ${await res.text()}`);
}

// ── Main ─────────────────────────────────────────────────────
async function main() {
  const keywords = pickKeywords();
  console.log(`Hot product scan · ${DRY ? 'DRY RUN' : 'LIVE'} · keywords: ${keywords.join(' | ')}`);
  if (!NO_AI && !process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is not set.');

  const have = await existingItemIds();
  console.log(`Already on the board: ${have.size} Daraz products`);

  // 1. Search
  const byKeyword = new Map();
  let pagesOk = 0, pagesTried = 0;
  for (const kw of keywords) {
    const found = [];
    for (let p = 1; p <= PAGES_PER_KEYWORD; p++) {
      pagesTried++;
      const data = await fetchPage(kw, p);
      if (data?.mods) { pagesOk++; found.push(...parseItems(data, kw)); }
      await sleep(800 + Math.random() * 700);
    }
    byKeyword.set(kw, found);
    console.log(`  ${kw}: ${found.length} usable`);
  }
  if (pagesOk === 0) throw new Error('Daraz returned no readable results (likely blocking this IP). Nothing scanned.');

  // 2. Dedupe, then round-robin across keywords so one theme can't take every slot.
  const seen = new Set(have);
  const queues = [...byKeyword.values()].map(list =>
    list.filter(c => !seen.has(c.id)).sort((a, b) => (Math.log(b.sold + 1) * (b.rating || 4)) - (Math.log(a.sold + 1) * (a.rating || 4))));
  const picked = [];
  while (picked.length < MAX_EVALS && queues.some(q => q.length)) {
    for (const q of queues) {
      while (q.length && seen.has(q[0].id)) q.shift();
      if (q.length && picked.length < MAX_EVALS) {
        const c = q.shift(); seen.add(c.id);
        if (!picked.some(p => similar(p.name, c.name))) picked.push(c);
      }
    }
  }
  console.log(`New candidates to score: ${picked.length}`);

  if (NO_AI) {
    picked.forEach(c => console.log(`  ${c.name} | LKR ${c.price} | Sold: ${c.sold} | Rating: ${c.rating} | ${c.url}`));
    return;
  }

  // 3. Score at a controlled pace and save.
  const env = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENAI_MODEL: process.env.OPENAI_MODEL };
  const stats = { review: 0, not_hot: 0, failed: 0 };
  let consecutiveFails = 0;
  const queue = [...picked];
  const week = mondayStr();
  console.log(`Scoring with ${EVAL_CONCURRENCY} worker(s), ${EVAL_DELAY_MS}ms delay, max ${MAX_EVALS} evals`);

  const worker = async () => {
    while (queue.length && consecutiveFails < 3) {
      const c = queue.shift();
      try {
        const page = { ok: true, title: c.name, description: '', price: `Rs. ${c.price}`, image: c.image,
          text: `Daraz listing found by searching "${c.keyword}". Sold: ${c.sold}. Rating: ${c.rating} from ${c.reviews} reviews. Seller location: ${c.location || 'unknown'}.` };
        const r = buildResult(c.url, page, await evaluate(env, c.url, page));
        const status = r.score >= REVIEW_THRESHOLD ? 'review' : 'not_hot';
        const row = {
          week_start: week, product_link: c.url, listed: false, kapruka_link: null,
          hot_status: status, suggested_title: c.name, suggested_price: c.price, image_url: c.image || null,
          eval_score: r.score, eval_scores: r.scores, eval_reasons: r.reasons, eval_summary: r.summary,
          eval_ordinary: r.ordinary, eval_overridden: false, sourcing_hint: r.sourcing_hint,
          evaluated_at: new Date().toISOString(), source: 'daraz_scan',
          source_meta: { sold: c.sold, rating: c.rating, reviews: c.reviews, keyword: c.keyword, location: c.location },
        };
        if (!DRY) await saveRow(row);
        stats[status]++; consecutiveFails = 0;
        console.log(`  ${String(r.score).padStart(3)}  ${status.padEnd(7)}  ${c.name.slice(0, 64)}`);
      } catch (e) {
        stats.failed++; consecutiveFails++;
        console.warn(`  FAILED ${c.name.slice(0, 50)}: ${e.message}`);
      }
      if (queue.length && EVAL_DELAY_MS) await sleep(EVAL_DELAY_MS + Math.floor(Math.random() * 1000));
    }
  };
  await Promise.all(Array.from({ length: EVAL_CONCURRENCY }, () => worker()));

  console.log(`Done${DRY ? ' (dry run, nothing saved)' : ''}: ${stats.review} to review, ${stats.not_hot} not hot, ${stats.failed} failed.`);
  if (consecutiveFails >= 3) throw new Error('Stopped early: 3 failures in a row (check OPENAI_API_KEY and the SQL migration).');
}

async function importScoutFindings() {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 65536) throw new Error('Scout input is too large.');
  }
  const parsed = JSON.parse(input.replace(/^\uFEFF/, ''));
  // Accepts a bare array of findings, or { findings: [...], partners: [...] }.
  const findings = Array.isArray(parsed) ? parsed : (parsed.findings || []);
  const partners = Array.isArray(parsed) ? [] : (parsed.partners || []);
  if (!Array.isArray(findings) || !Array.isArray(partners) || findings.length > 30 || partners.length > 30
      || findings.length + partners.length < 1) {
    throw new Error('Expected a JSON array of 1 to 30 findings, or an object with findings and partners arrays.');
  }
  const keyFor = (link) => {
    const u = new URL(link);
    const host = u.hostname.replace(/^www\./, '');
    const id = host === 'daraz.lk' && itemIdOf(u.pathname);
    return id ? `daraz:${id}` : host + u.pathname.replace(/\/$/, '') + u.search;
  };
  const rows = findings.map(({ title, url, price_lkr, reason }) => {
    const link = new URL(url);
    if (!['http:', 'https:'].includes(link.protocol) || link.username || link.password || !String(title || '').trim()) {
      throw new Error('Each finding must have a title and an HTTP(S) product link.');
    }
    link.hash = '';
    return {
      week_start: mondayStr(), product_link: link.href, listed: false, hot_status: 'new',
      suggested_title: String(title).trim().slice(0, 160),
      suggested_price: Number.isFinite(price_lkr) && price_lkr > 0 ? price_lkr : null,
      eval_summary: `Codex scout: ${String(reason || '').trim()}`.slice(0, 300),
    };
  });
  const seen = new Set();
  for (let offset = 0; ; offset += 500) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/hot_products?select=product_link&order=id&limit=500&offset=${offset}`, { headers: sbHeaders });
    if (!res.ok) throw new Error(`Supabase read failed (${res.status}): ${await res.text()}`);
    const page = await res.json();
    for (const row of page) {
      try { seen.add(keyFor(row.product_link)); } catch { /* Ignore invalid legacy links. */ }
    }
    if (page.length < 500) break;
  }
  let added = 0, withImage = 0;
  for (const row of rows) {
    const key = keyFor(row.product_link);
    if (seen.has(key)) continue;
    // Fetch the product photo now so the card has one from the start.
    let image = extractImage(await fetchHtml(row.product_link), row.product_link);
    if (!image) image = extractImage(await fetchHtmlViaReader(row.product_link), row.product_link);
    if (image) { row.image_url = image; withImage++; }
    await saveRow(row);
    added++;
    seen.add(key);
    console.log(`Added to Ideas: ${row.suggested_title}${image ? '' : ' (no image found)'}`);
  }
  console.log(`Scout import: ${added} added (${withImage} with an image), ${rows.length - added} already on the board or duplicated.`);
  if (partners.length) await importPartnerLeads(partners);
}

// Websites the scout discovered, saved with their address and a contact number
// so the team can approach them as partners. A missing number is looked up on
// the site's own pages; one that cannot be found is left blank, never guessed.
const MARKETPLACES = /(^|\.)(daraz\.lk|amazon\.|ebay\.|aliexpress\.|alibaba\.|temu\.|etsy\.|facebook\.|instagram\.|tiktok\.|pinterest\.|youtube\.|google\.)/i;

async function importPartnerLeads(partners) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/scout_partner_leads?select=site_host&limit=5000`, { headers: sbHeaders });
  if (!res.ok) {
    console.log(`Partner leads NOT saved: the scout_partner_leads table is missing or unreadable (${res.status}). Run sql/scout_partner_leads.sql in Supabase once, then re-run the import for these sites.`);
    return;
  }
  const have = new Set((await res.json()).map(r => r.site_host));
  let added = 0, dup = 0, skipped = 0;
  for (const p of partners) {
    let site;
    try { site = new URL(p.site_url || p.url); } catch { skipped++; console.log(`Skipped a partner with no valid site address: ${p.business_name || ''}`); continue; }
    const host = site.hostname.replace(/^www\./, '').toLowerCase();
    if (!['http:', 'https:'].includes(site.protocol) || MARKETPLACES.test(host)) { skipped++; console.log(`Skipped (marketplace or invalid): ${host}`); continue; }
    if (have.has(host)) { dup++; continue; }
    let phone = String(p.contact_phone || '').trim();
    let email = String(p.contact_email || '').trim();
    if (!phone) {
      for (const path of ['', '/contact', '/contact-us', '/pages/contact', '/pages/contact-us', '/about-us']) {
        const html = await fetchHtml(site.origin + path, { timeoutMs: 8000 });
        const found = html ? extractPhones(html)[0] : '';
        if (found) { phone = found; break; }
      }
    }
    const row = {
      site_host: host, site_url: site.origin,
      business_name: String(p.business_name || host).trim().slice(0, 120),
      contact_phone: phone || null, contact_email: email || null,
      notes: String(p.notes || '').trim().slice(0, 300) || null,
    };
    const ins = await fetch(`${SUPABASE_URL}/rest/v1/scout_partner_leads`, {
      method: 'POST', headers: { ...sbHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(row),
    });
    if (!ins.ok) { console.log(`Partner lead failed for ${host} (${ins.status}): ${await ins.text()}`); continue; }
    have.add(host); added++;
    console.log(`Partner lead added: ${host}${phone ? ' · ' + phone : ' · no phone found'}`);
  }
  console.log(`Partner leads: ${added} added, ${dup} already saved, ${skipped} skipped.`);
}

const run = args.includes('--import-scout') ? importScoutFindings : main;
run().catch(e => { console.error('Scan failed:', e.message); process.exit(1); });
