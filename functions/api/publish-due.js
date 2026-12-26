// The portal's own publisher (replaces the Apps Script for Facebook + Instagram).
// publisher-cron/ calls POST every 5 minutes with the x-publish-key header.
// GET is a dry run: what is due now, and what is missing. Nothing is written.
//
// Cloudflare secrets:
//   PUBLISH_KEY      shared with the cron worker
//   PUBLISH_ENABLED  "true" to really post. Leave unset while the Apps Script
//                    trigger is still running, or posts go out twice.
//   META_PAGES       {"Kapruka":{"pageId":"..","instagramId":"..","token":".."}, ...}

import { readSession } from '../_lib/auth.js';
import { publishFacebook, publishInstagram, directUrl } from '../_lib/meta-publish.js';
import { writeHashtags } from '../_lib/auto-schedule.js';
import { getAccessToken, sheetsGet, sheetsUpdate } from './posting-calendar.js';

const RANGE = 'Content Approval List!A2:R';
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);
const LK_MS = 330 * 60000;
const WINDOW_MS = 6 * 3600000; // older than this is never posted automatically
const MAX_TRIES = 3;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

// Rows due now. Column J: blank = new, "Retry IG 1" = only those still owed.
export function duePosts(rows, now) {
  return rows.map(r => {
    const serial = r[6];
    if (String(r[7] || '').trim() !== 'Approved' || typeof serial !== 'number' || serial % 1 === 0) return null;
    if (String(r[1] || '').trim() === 'TikTok') return null;
    const toMs = v => EXCEL_EPOCH_MS + Math.round(v * 86400) * 1000 - LK_MS;
    // Column G is Facebook's time; column R, when set, is Instagram's.
    const times = { FB: toMs(serial), IG: toMs(typeof r[17] === 'number' ? r[17] : serial) };
    const note = String(r[9] || '').trim();
    const retry = note.match(/^Retry ((?:FB|IG|\+)+) (\d)/);
    if (note && !retry) return null; // claimed, failed for good, or left by the old script
    const owed = retry ? retry[1].split('+') : ['FB', 'IG'];
    const ready = owed.filter(n => times[n] <= now && now - times[n] <= WINDOW_MS);
    if (!ready.length) return null;
    return {
      contentId: String(r[0] || '').trim(),
      platform: String(r[1] || '').trim() || 'Meta',
      urls: String(r[3] || '').split(',').map(u => u.trim()).filter(Boolean).map(directUrl),
      isVideo: String(r[2] || '').trim() === 'Video',
      text: String(r[4] || ''),
      page: String(r[5] || '').trim(),
      owed: ready,
      later: owed.filter(n => times[n] > now),
      tries: retry ? Number(retry[2]) : 0,
    };
  }).filter(p => p && p.contentId && p.urls.length);
}

async function caption(env, text) {
  const linked = text.replace(/https?:\/\/(www\.)?kapruka\.com\/\S+/i, url => {
    const medium = url.split('?')[0].replace(/\/$/, '').split('/').pop();
    return `${url}${url.includes('?') ? '&' : '?'}utm_source=fb&utm_medium=${medium}`;
  });
  if ((linked.match(/#[\p{L}\p{N}_]+/gu) || []).length >= 3) return linked;
  const tags = await writeHashtags(env, linked, []);
  return tags ? `${linked}\n\n${tags}` : linked;
}

// The row can move while we publish, so find it by Content ID each time.
async function writeRow(env, token, contentId, status, note) {
  const rows = await sheetsGet(env, token, RANGE);
  const i = rows.findIndex(r => String(r[0] || '').trim() === contentId);
  if (i === -1) return;
  if (status) await sheetsUpdate(env, token, `Content Approval List!H${i + 2}`, [status]);
  await sheetsUpdate(env, token, `Content Approval List!J${i + 2}`, [note]);
}

export async function publishOne(env, token, post, page, sleep) {
  await writeRow(env, token, post.contentId, null, 'Publishing from portal');
  const text = await caption(env, post.text);
  const args = { page, urls: post.urls, isVideo: post.isVideo, caption: text, sleep };
  const done = [], failed = [];
  for (const [name, publish] of [['FB', publishFacebook], ['IG', publishInstagram]]) {
    if (!post.owed.includes(name) || (name === 'IG' && !page.instagramId)) continue;
    try { done.push(`${name}:${await publish(args)}`); }
    catch (e) { failed.push({ name, error: e.message }); }
  }
  let status = null, note;
  const later = page.instagramId ? post.later : post.later.filter(n => n !== 'IG');
  if (failed.length) {
    const owed = [...failed.map(f => f.name), ...later].join('+');
    const tries = post.tries + 1;
    note = `${tries < MAX_TRIES ? `Retry ${owed} ${tries}` : `Failed ${owed}`}: ${failed[0].error}`.slice(0, 300);
  } else if (later.length) {
    note = `Retry ${later.join('+')} 0: ${done.join(' ')} posted, waiting for its own time`;
  } else if (post.platform === 'Both') {
    note = 'Facebook and Instagram posted. TikTok is not posted by the portal.';
  } else {
    status = 'Posted';
    note = done.join(' ');
  }
  await writeRow(env, token, post.contentId, status, note);
  return { contentId: post.contentId, done, failed };
}

export async function onRequest({ request, env }) {
  const keyed = !!env.PUBLISH_KEY && request.headers.get('x-publish-key') === env.PUBLISH_KEY;
  const signedIn = request.method === 'GET' && env.SESSION_SECRET
    && await readSession(request, env.SESSION_SECRET);
  if (!keyed && !signedIn) return json({ error: 'Not allowed' }, 401);
  if (request.method !== 'GET' && request.method !== 'POST') return json({ error: 'Use GET or POST' }, 405);

  try {
    const pages = JSON.parse(env.META_PAGES || '{}');
    const enabled = env.PUBLISH_ENABLED === 'true';
    const token = await getAccessToken(env);
    const due = duePosts(await sheetsGet(env, token, RANGE), Date.now());

    if (request.method === 'GET' || !enabled) {
      return json({
        enabled, pagesConfigured: Object.keys(pages),
        due: due.map(p => ({ contentId: p.contentId, page: p.page, ready: !!pages[p.page] })),
      });
    }
    // One post per run keeps a run inside Cloudflare's limits.
    const post = due.find(p => pages[p.page]);
    if (!post) return json({ enabled, published: null, waitingForToken: due.map(p => p.page) });
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    return json({ enabled, published: await publishOne(env, token, post, pages[post.page], sleep) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
