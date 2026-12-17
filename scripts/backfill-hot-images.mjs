#!/usr/bin/env node
// Fills in the product photo for Hot Products rows that have none.
//   node scripts/backfill-hot-images.mjs            -> To review, Hot, and scout ideas
//   node scripts/backfill-hot-images.mjs --all      -> every row without an image
//   node scripts/backfill-hot-images.mjs --dry-run  -> show what it would do
import fs from 'node:fs';
import { extractImage, fetchHtml, fetchHtmlViaReader } from '../functions/_lib/page-info.mjs';

const SUPABASE_URL = 'https://ivllhheqqiseagmctfyp.supabase.co';
const src = fs.readFileSync(new URL('./hot-product-scan.mjs', import.meta.url), 'utf8');
const KEY = src.match(/SUPABASE_KEY = '([^']+)'/)[1];
const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };
const ALL = process.argv.includes('--all');
const DRY = process.argv.includes('--dry-run');

const res = await fetch(`${SUPABASE_URL}/rest/v1/hot_products?select=id,hot_status,product_link,eval_summary&image_url=is.null&order=id`, { headers: H });
if (!res.ok) throw new Error(`Supabase read failed (${res.status}): ${await res.text()}`);
const rows = (await res.json()).filter(r => ALL || ['review', 'hot'].includes(r.hot_status) || /^Codex scout:/.test(r.eval_summary || ''));
console.log(`${rows.length} row(s) without an image`);

let fixed = 0;
for (const r of rows) {
  let img = extractImage(await fetchHtml(r.product_link), r.product_link);
  if (!img) img = extractImage(await fetchHtmlViaReader(r.product_link), r.product_link);
  if (!img) { console.log(`  none found  #${r.id} ${r.product_link.slice(0, 80)}`); continue; }
  if (!DRY) {
    const up = await fetch(`${SUPABASE_URL}/rest/v1/hot_products?id=eq.${r.id}&image_url=is.null`, { method: 'PATCH', headers: H, body: JSON.stringify({ image_url: img }) });
    if (!up.ok) { console.log(`  save failed #${r.id}: ${await up.text()}`); continue; }
  }
  fixed++;
  console.log(`  ${DRY ? 'would set' : 'set'}  #${r.id} ${img.slice(0, 80)}`);
}
console.log(`Done: ${fixed} of ${rows.length} got an image.`);
