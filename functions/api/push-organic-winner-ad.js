// functions/api/push-organic-winner-ad.js
// ============================================================================
//  PUSH ORGANIC WINNER → LIVE AD  (manual, one-click, from the admin dashboard)
//
//  Same job as scripts/weekly-organic-winners-to-ads.js (the Monday cron),
//  but for a single post on demand, triggered by either the "🚀 Push Now"
//  button in the "Queued for Weekly Ad Push" card (🏆 Winners only), or the
//  per-row "🚀 Push to Ads" button on the full Organic Social Performance
//  table (any synced post — no Winner requirement; a human explicitly
//  chose it). Runs server-side as a Cloudflare Pages Function — same infra
//  as functions/api/posting-calendar.js — so the Meta ads token never
//  touches the browser. The whole site (including /api/*) sits behind
//  functions/_middleware.js's Basic Auth, so this endpoint is not publicly
//  reachable.
//
//  WHY A SEPARATE COPY OF THE WINNER/SHEET-MATCH LOGIC:
//  This mirrors admin-dashboard.html's grouping/winner criteria AND
//  scripts/weekly-organic-winners-to-ads.js's sheet-matching/creative-build
//  logic. There's no shared build step in this project (plain <script> tags,
//  plain function files, no bundler) to import a common module across a
//  browser page, a Node script, and a Workers isolate — so all three copies
//  must be kept in sync by hand if the winner criteria or matching logic
//  ever changes.
//
//  ADVANTAGE OVER THE NODE SCRIPT: this endpoint reads the creative sheet
//  and downloads Drive images/videos using the SAME authenticated Google
//  token functions/api/posting-calendar.js already uses (GOOGLE_CLIENT_ID/
//  SECRET/REFRESH_TOKEN, scoped to spreadsheets + drive.readonly) — so,
//  unlike the Node script, it does NOT require the sheet or its Drive files
//  to be publicly link-shared.
//
//  VIDEO/REEL HANDLING: video winners are uploaded as native video ads
//  (/advideos), but this is a synchronous HTTP request with a real timeout,
//  so the wait for Meta to finish processing the video is capped short (see
//  waitForVideoReady). If it doesn't finish in time, this endpoint falls
//  back to the next option rather than hanging the click — the weekly cron
//  (scripts/weekly-organic-winners-to-ads.js), which has no such timeout,
//  will still pick the same video up cleanly on its own run.
//
//  Env vars required (Cloudflare Pages secrets — separate from the GitHub
//  Actions secrets used by the weekly cron; both must be set independently):
//    GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN
//                            — already configured for posting-calendar.js
//    CONTENT_SHEET_ID        — already configured; same creative sheet
//    META_ADS_ACCESS_TOKEN   — token with ads_management scope
//    META_AD_ACCOUNT_ID      — e.g. 'act_1234567890'
//    META_PAGE_ID            — Facebook Page ID
//    META_PAGE_ACCESS_TOKEN  — a PAGE access token (pages_read_engagement +
//                              instagram_basic). Effectively required: nearly
//                              every push builds its creative from the post's
//                              own media, and Meta will not let the ads/User
//                              token read the Page's own posts — it answers
//                              "(#10) … requires the 'pages_read_engagement'
//                              permission" for a FB post and "Unsupported get
//                              request" for an IG media id. Without it every
//                              push fails. GET reports this as `pageAccess`
//                              so the dashboard can warn before anyone clicks.
//  Optional:
//    META_IG_USER_ID         — Instagram Business Account ID (auto-discovered if unset)
//    TARGET_ADSET_ID         — fallback destination only. The dashboard now
//                              sends the ad set the user picked (see
//                              onRequestGet below); this is what's used when
//                              nothing was picked, e.g. the first load.
//                              Defaults to 52816670204854.
//    KAPRUKA_HOME_URL        — defaults to https://www.kapruka.com
//
//  GET on this same route lists the ad sets in the account that can actually
//  accept a new ad, so the dashboard can offer a destination picker instead
//  of everyone being stuck behind one hardcoded ID that expires monthly.
//
//  Ads are created with status ACTIVE — clicking "Push Now" spends the ad
//  set's budget immediately, same as the Monday cron, per the team's
//  explicit choice.
// ============================================================================

const CREATIVE_SHEET_GID = '275837150';
const GRAPH_VERSION = 'v21.0';

const SUPABASE_URL = 'https://ivllhheqqiseagmctfyp.supabase.co';
const SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml2bGxoaGVxcWlzZWFnbWN0ZnlwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njg1NzQzMzksImV4cCI6MjA4NDE1MDMzOX0.OnkYNACtdknKDY2KqLfiGN0ORXpKaW906fD0TtSJlIk';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// ── Supabase ─────────────────────────────────────────────────────────────
async function supabaseQuery(endpoint, method = 'GET', body = null, prefer = 'return=representation') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${endpoint}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json', Prefer: prefer,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error('Supabase error: ' + text);
  return text ? JSON.parse(text) : [];
}

// ── Google OAuth (same pattern as posting-calendar.js) ──────────────────
async function getGoogleAccessToken(env) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error('Google auth failed: ' + JSON.stringify(body));
  return body.access_token;
}

async function sheetsGetCsvRows(env, token) {
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${env.CONTENT_SHEET_ID}?fields=sheets.properties`;
  const metaRes = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
  const meta = await metaRes.json();
  if (!metaRes.ok) throw new Error('Sheets metadata read failed: ' + JSON.stringify(meta));
  const sheet = (meta.sheets || []).find(s => String(s.properties.sheetId) === CREATIVE_SHEET_GID);
  if (!sheet) throw new Error(`Could not find sheet tab with gid ${CREATIVE_SHEET_GID}`);
  const title = sheet.properties.title;

  const valuesUrl = `https://sheets.googleapis.com/v4/spreadsheets/${env.CONTENT_SHEET_ID}/values/${encodeURIComponent(title)}?valueRenderOption=UNFORMATTED_VALUE`;
  const valuesRes = await fetch(valuesUrl, { headers: { Authorization: 'Bearer ' + token } });
  const valuesBody = await valuesRes.json();
  if (!valuesRes.ok) throw new Error('Sheets read failed: ' + JSON.stringify(valuesBody));

  const rows = valuesBody.values || [];
  const header = (rows[0] || []).map(h => String(h).trim());
  return rows.slice(1).map(row => {
    const obj = {};
    header.forEach((h, i) => { obj[h] = row[i] !== undefined ? String(row[i]) : ''; });
    return obj;
  });
}

async function downloadDriveFile(token, fileId) {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!res.ok) throw new Error(`Drive download failed for ${fileId}: ${res.status} ${await res.text()}`);
  return res.arrayBuffer();
}

// ── Grouping + winner scoring — MUST mirror admin-dashboard.html exactly ──
const SUM_KEYS = ['impressions', 'reach', 'engaged_users', 'reactions_total', 'comments_count', 'shares_count'];

function groupKeyOf(p) {
  const day = p.created_time ? new Date(p.created_time).toISOString().slice(0, 10) : 'unknown';
  return `${(p.message || '').trim()}|${day}`;
}

function groupPosts(posts) {
  const groups = new Map();
  for (const p of posts) {
    const key = groupKeyOf(p);
    if (!groups.has(key)) {
      groups.set(key, {
        key, platforms: [], fbPostId: null, igPostId: null,
        message: p.message, permalink_url: p.permalink_url, created_time: p.created_time,
        impressions: null, reach: null, engaged_users: null, reactions_total: null, comments_count: null, shares_count: null,
      });
    }
    const g = groups.get(key);
    g.platforms.push(p.platform);
    if (p.platform === 'facebook') g.fbPostId = p.post_id;
    if (p.platform === 'instagram') g.igPostId = p.post_id;
    if (p.created_time && (!g.created_time || p.created_time < g.created_time)) g.created_time = p.created_time;
    if (!g.permalink_url && p.permalink_url) g.permalink_url = p.permalink_url;
    for (const k of SUM_KEYS) {
      if (p[k] !== null && p[k] !== undefined && !Number.isNaN(Number(p[k]))) g[k] = (g[k] || 0) + Number(p[k]);
    }
  }
  return Array.from(groups.values());
}

// ── Sheet matching ────────────────────────────────────────────────────────
function normalizeText(text) {
  return (text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fuzzyMatch(a, b) {
  const na = normalizeText(a), nb = normalizeText(b);
  if (!na || !nb) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const wa = new Set(na.split(' ')), wb = new Set(nb.split(' '));
  const intersection = [...wa].filter(w => wb.has(w)).length;
  // Jaccard (intersection / union), not intersection / min(sizeA, sizeB) —
  // see scripts/weekly-organic-winners-to-ads.js's fuzzyMatch for the two
  // live false-positive matches (a short post caption matching an
  // unrelated sheet row, and a short/placeholder sheet row matching an
  // unrelated post) that this fixes.
  const union = new Set([...wa, ...wb]).size;
  return intersection / union >= 0.6;
}

function extractCtaLink(primaryText) {
  const matches = (primaryText || '').match(/https?:\/\/[^\s)]+/g);
  if (!matches || matches.length === 0) return null;
  return matches[matches.length - 1].replace(/[.,;]+$/, '');
}

// utm_medium for every pushed ad: the product code when the link is a product
// page (/kid/<code>), else the category slug (last path segment of a
// /online/... page), else the first path segment, else "organic_winner".
// An existing utm_medium on the link is left alone.
function utmMediumFor(link) {
  try {
    const u = new URL(link);
    const parts = u.pathname.split('/').filter(Boolean);
    const kid = parts.indexOf('kid');
    if (kid !== -1 && parts[kid + 1]) return parts[kid + 1].toLowerCase();
    const slug = parts[parts.length - 1];
    if (slug && !/^(online|buyonline|uk|au|ca)$/i.test(slug)) return slug.toLowerCase();
  } catch (e) { /* fall through */ }
  return 'organic_winner';
}

function withUtmMedium(link) {
  try {
    const u = new URL(link);
    if (!u.searchParams.has('utm_medium')) u.searchParams.set('utm_medium', utmMediumFor(link));
    return u.toString();
  } catch (e) {
    return link;
  }
}

function extractDriveFileId(driveUrl) {
  const m = (driveUrl || '').match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || (driveUrl || '').match(/[?&]id=([a-zA-Z0-9_-]+)/);
  return m ? m[1] : null;
}

// ── Meta Graph API helpers ───────────────────────────────────────────────
// Meta's top-level error.message is often useless on its own ("Invalid
// parameter") — the real reason lives in error_user_title/error_user_msg,
// error_subcode and error_data.blame_field_specs. Dropping those is what
// turned a week of failed pushes into an unreadable "Invalid parameter"
// under every row in the dashboard's queue.
function formatGraphError(method, path, error) {
  const parts = [error.message || 'Unknown Graph API error'];
  if (error.error_user_title) parts.push(error.error_user_title);
  if (error.error_user_msg) parts.push(error.error_user_msg);
  const codes = [
    error.code !== undefined ? `code ${error.code}` : null,
    error.error_subcode !== undefined ? `subcode ${error.error_subcode}` : null,
  ].filter(Boolean);
  if (codes.length) parts.push(`(${codes.join(', ')})`);
  const blame = error.error_data?.blame_field_specs;
  if (blame) parts.push(`blame_field_specs: ${JSON.stringify(blame)}`);
  return `${method} ${path}: ${parts.join(' — ')}`;
}

// The raw error object is kept on the thrown Error (.graph) as well as being
// formatted into the message: callers need the numeric code to tell "this
// token may not read that object" (recoverable only by fixing a secret) apart
// from "there is nothing there" (genuinely fall back to the next creative
// source). Matching on message text alone would break the moment Meta
// rewords a string.
function graphError(method, path, error) {
  const err = new Error(formatGraphError(method, path, error));
  err.graph = error;
  return err;
}

// Meta code 100 / subcode 3858793: "<xx> is not a valid value for language codes".
function isLanguageCodeError(e) {
  const g = e?.graph;
  return !!g && (g.error_subcode === 3858793 || /not a valid value for language codes/i.test(g.error_user_msg || g.message || ''));
}

// Creates an image-ad creative, retrying when Meta rejects it with the
// "<xx> is not a valid value for language codes" error. Meta infers that code
// itself (we never send one), so the retries remove what it can infer from:
// first its automatic creative enhancements/translations, then any non-Latin
// characters in the caption. Only fires on that exact error.
async function graphPostImageCreative(env, path, payload, notes = []) {
  try {
    return await graphPost(env, path, payload);
  } catch (e) {
    if (!isLanguageCodeError(e)) throw e;
    notes.push(`Meta rejected the creative's language detection (${e.message}) — retried with auto-enhancements off.`);
  }
  const optedOut = {
    ...payload,
    degrees_of_freedom_spec: { creative_features_spec: { standard_enhancements: { enroll_status: 'OPT_OUT' } } },
  };
  try {
    return await graphPost(env, path, optedOut);
  } catch (e) {
    if (!isLanguageCodeError(e)) throw e;
    notes.push('Still rejected — retried with the caption reduced to plain Latin text.');
  }
  const linkData = optedOut.object_story_spec?.link_data;
  const plain = linkData
    ? { ...optedOut, object_story_spec: { ...optedOut.object_story_spec, link_data: { ...linkData, message: (linkData.message || '').replace(/[^\x20-\x7E\n]/g, '').replace(/[ \t]{2,}/g, ' ').trim() } } }
    : optedOut;
  return graphPost(env, path, plain);
}

// Meta's "you are not allowed to read this object" family. (#10) is the
// Pages permission error, and code 100 / subcode 33 is the "Unsupported get
// request… does not exist, cannot be loaded due to missing permissions"
// shape returned for an Instagram media id read with the wrong token. Both
// mean the TOKEN is wrong, not the post.
function isPermissionDeniedError(e) {
  const g = e?.graph;
  if (!g) return false;
  return g.code === 10 || g.code === 200 || g.code === 190 || (g.code === 100 && g.error_subcode === 33);
}

async function graphGet(env, path, params, token = env.META_ADS_ACCESS_TOKEN) {
  const url = new URL(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`);
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  url.searchParams.set('access_token', token);
  const res = await fetch(url);
  const body = await res.json();
  if (body.error) throw graphError('GET', path, body.error);
  return body;
}

async function graphPost(env, path, payload) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, access_token: env.META_ADS_ACCESS_TOKEN }),
  });
  const body = await res.json();
  if (body.error) throw graphError('POST', path, body.error);
  return body;
}

// ── Active-ad cap (max 5 ACTIVE ads per ad set at any time) ────────────────
// Same constant and same check as scripts/weekly-organic-winners-to-ads.js
// and scripts/rotate-active-ads.js — keep all three in sync if this ever
// changes. A manual "Push Now" click checks the live count at push time so
// it can go straight to ACTIVE when a slot is actually free, rather than
// always creating PAUSED and waiting for the next 3-hourly rotation run.
const MAX_ACTIVE_ADS_PER_ADSET = 5;

async function countActiveAds(env, adsetId) {
  const res = await graphGet(env, `${adsetId}/ads`, { fields: 'id', effective_status: '["ACTIVE"]', limit: 500 });
  return (res.data || []).length;
}

// ── Page-scoped read access ──────────────────────────────────────────────
// Almost every push builds its creative from the post's OWN media, and
// reading a Page/IG post's media REQUIRES a Page-scoped token. Confirmed
// live on 2026-09-13 against this account: the ads (User) token returns
// "(#10) … requires the 'pages_read_engagement' permission" for a Facebook
// post and "Unsupported get request" for an Instagram media id, while
// META_PAGE_ACCESS_TOKEN reads both fine. So when META_PAGE_ACCESS_TOKEN is
// missing or stale, EVERY push fails — previously with a message blaming the
// post ("Post not owned by ad's Page") instead of the token.
const PAGE_TOKEN_FIX =
  'Set META_PAGE_ACCESS_TOKEN (a Page access token for this Facebook Page, with '
  + 'pages_read_engagement + instagram_basic) in Cloudflare Pages → Settings → '
  + 'Environment variables, then retry.';

function pageScopedTokenFor(env) {
  return env.META_PAGE_ACCESS_TOKEN || env.META_ADS_ACCESS_TOKEN;
}

// Cheap, read-only: /me with a Page token returns the Page itself, with a
// User token it returns the person. That one call says whether post reads
// will work before anything is uploaded or spent.
async function checkPageReadAccess(env) {
  if (!env.META_PAGE_ACCESS_TOKEN) {
    return {
      ok: false,
      reason: 'META_PAGE_ACCESS_TOKEN is not configured, so post media is being read with the ads token — '
        + 'which Meta does not allow for a Page\'s own posts. Every push will fail until it is set. ' + PAGE_TOKEN_FIX,
    };
  }
  try {
    const me = await graphGet(env, 'me', { fields: 'id,name' }, env.META_PAGE_ACCESS_TOKEN);
    if (String(me.id) !== String(env.META_PAGE_ID)) {
      return {
        ok: false,
        reason: `META_PAGE_ACCESS_TOKEN belongs to "${me.name}" (${me.id}), not Page ${env.META_PAGE_ID} — `
          + 'it looks like a user/ads token rather than a Page token, so post media cannot be read. ' + PAGE_TOKEN_FIX,
      };
    }
    return { ok: true, reason: null };
  } catch (e) {
    return { ok: false, reason: `META_PAGE_ACCESS_TOKEN was rejected by Meta (${e.message}). ` + PAGE_TOKEN_FIX };
  }
}

// ── Where new ads actually go ────────────────────────────────────────────
// The old default ad set (52816670204854) was a lifetime-budget ad set with
// a fixed 30-day flight that ended 2026-09-03. Meta refuses to add an ad to
// an ad set whose end_time has passed — confirmed live, subcode 3858750,
// "Ad set {id} expired on Sep 3, 2026" — and that campaign has exactly one
// ad set, so there was no sibling to fall back to and every single "Push
// Now" click died here before any creative was even built.
//
// The underlying defect was never that one ID: it's that the destination was
// only changeable by editing code or a Cloudflare secret, so it rots the day
// any flighted ad set ends. The dashboard now sends the ad set a human
// picked (listAdSetsThatCanAcceptAds below backs that picker) and this
// resolver is only the fallback for when nothing was picked.
// Mirrors resolveTargetAdSetId() in scripts/weekly-organic-winners-to-ads.js
// — no shared module exists across a Workers isolate and a Node script, so
// the two copies must be kept in sync by hand.
const ADSET_RESOLVE_FIELDS =
  'id,name,status,effective_status,start_time,end_time,is_dynamic_creative,'
  + 'optimization_goal,billing_event,destination_type,daily_budget,lifetime_budget';
const DEAD_STATUSES = ['DELETED', 'ARCHIVED'];

// An ad set can accept an ad while still being paused (or sitting in a paused
// campaign) — the ad is created fine, it just doesn't deliver until someone
// switches it on. That distinction matters to whoever is clicking Push, so
// it's reported separately from "can this take an ad at all".
function adSetWillDeliver(adset) {
  return (adset.effective_status || adset.status) === 'ACTIVE';
}

// Every ad set in the account that Meta would accept a new ad into, newest
// flight first. Powers the dashboard's destination picker.
async function listAdSetsThatCanAcceptAds(env) {
  const res = await graphGet(env, `${env.META_AD_ACCOUNT_ID}/adsets`, {
    fields: `${ADSET_RESOLVE_FIELDS},campaign{id,name,objective,effective_status}`,
    limit: 500,
  });
  return (res.data || [])
    .filter(a => !adSetRejectionReason(a))
    .sort((a, b) => new Date(b.start_time || 0) - new Date(a.start_time || 0))
    .map(a => ({
      id: a.id,
      name: a.name,
      campaignName: a.campaign?.name || '',
      objective: a.campaign?.objective || '',
      effectiveStatus: a.effective_status || a.status,
      endTime: a.end_time || null,
      willDeliver: adSetWillDeliver(a),
    }));
}

// Why this ad set can't take a new ad, or null if it can. PAUSED is fine —
// Meta accepts new ads into a paused ad set, they just don't deliver until
// someone switches it back on.
function adSetRejectionReason(adset, now = Date.now()) {
  const status = adset.effective_status || adset.status;
  if (DEAD_STATUSES.includes(status)) return `is ${status}`;
  if (adset.end_time && new Date(adset.end_time).getTime() <= now) {
    return `finished its flight on ${adset.end_time} (Meta rejects new ads in an ended ad set)`;
  }
  return null;
}

async function resolveTargetAdSetId(env, configuredId) {
  const configured = await graphGet(env, configuredId, {
    fields: `${ADSET_RESOLVE_FIELDS},campaign{id,name}`,
  });

  const reason = adSetRejectionReason(configured);
  if (!reason) return configured.id;

  const campaign = configured.campaign;
  console.warn(`Ad set ${configured.id} ("${configured.name}") ${reason}.`);
  if (!campaign?.id) {
    throw new Error(`The target ad set ${configured.id} ${reason}, and its campaign couldn't be read to find a replacement. Point TARGET_ADSET_ID at a live ad set in Cloudflare Pages settings.`);
  }

  const siblings = await graphGet(env, `${campaign.id}/adsets`, { fields: ADSET_RESOLVE_FIELDS, limit: 100 });
  const usable = (siblings.data || [])
    .filter(a => !adSetRejectionReason(a))
    .sort((a, b) => new Date(b.start_time || 0) - new Date(a.start_time || 0));

  if (!usable.length) {
    // Nothing in this campaign can take an ad. Don't silently spend budget in
    // some unrelated campaign — point at the dashboard's own picker instead,
    // and name a few valid destinations so the message is actionable even if
    // the picker failed to load.
    let elsewhere = '';
    try {
      const live = await listAdSetsThatCanAcceptAds(env);
      elsewhere = live.length
        ? ` Pick one from the "Push into" dropdown above this table — e.g. ${live.slice(0, 3).map(a => `${a.id} "${a.name}"`).join('; ')}.`
        : ' No ad set anywhere in this ad account can currently accept new ads.';
    } catch (e) { /* the primary message is already actionable without this */ }
    throw new Error(
      `The default ad set "${configured.name}" ${reason}, and campaign "${campaign.name}" has no other ad set that can accept new ads.`
      + elsewhere
    );
  }

  console.warn(`Falling back to the newest live ad set in the same campaign: ${usable[0].id} ("${usable[0].name}").`);
  return usable[0].id;
}

async function findInstagramAccountId(env) {
  // Guard against the easy copy-paste mistake of setting META_IG_USER_ID to
  // the Facebook Page ID instead of the actual IG business account ID —
  // that produces exactly "Param instagram_actor_id must be a valid
  // Instagram account id" on every ad, since a Page ID isn't a valid IG ID.
  if (env.META_IG_USER_ID && env.META_IG_USER_ID !== env.META_PAGE_ID) return env.META_IG_USER_ID;
  // META_ADS_ACCESS_TOKEN (ads/User-type token) can't see page-scoped fields
  // like instagram_business_account — the call succeeds but the field is
  // silently absent, not an error. A real Page token is required.
  const pageScopedToken = env.META_PAGE_ACCESS_TOKEN || env.META_ADS_ACCESS_TOKEN;
  const data = await graphGet(env, env.META_PAGE_ID, { fields: 'instagram_business_account' }, pageScopedToken);
  return data.instagram_business_account?.id || null;
}

async function uploadAdImage(env, imageBytes, filename) {
  const form = new FormData();
  form.append('access_token', env.META_ADS_ACCESS_TOKEN);
  form.append(filename, new Blob([imageBytes]), filename);
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${env.META_AD_ACCOUNT_ID}/adimages`, { method: 'POST', body: form });
  const body = await res.json();
  if (body.error) throw new Error(`adimages upload: ${body.error.message}`);
  const entry = Object.values(body.images || {})[0];
  if (!entry?.hash) throw new Error('adimages upload: no hash returned');
  return entry.hash;
}

async function uploadAdVideo(env, videoBytes, filename) {
  const form = new FormData();
  form.append('access_token', env.META_ADS_ACCESS_TOKEN);
  form.append('source', new Blob([videoBytes]), filename);
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${env.META_AD_ACCOUNT_ID}/advideos`, { method: 'POST', body: form });
  const body = await res.json();
  if (body.error) throw new Error(`advideos upload: ${body.error.message}`);
  if (!body.id) throw new Error('advideos upload: no video id returned');
  return body.id;
}

// A Pages Function has a request lifetime, unlike the cron script — so this
// polls for a much shorter budget. If the video isn't done processing in
// time, the caller treats it the same as "couldn't build a video creative"
// and falls back to the next option (reused-post) rather than blocking the
// click. The upload itself already happened and keeps processing on Meta's
// side either way; it's just not used for this particular push.
async function waitForVideoReady(env, videoId, timeoutMs = 25000, intervalMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const data = await graphGet(env, videoId, { fields: 'status' });
    const status = data.status?.video_status;
    if (status === 'ready') return true;
    if (status === 'error') throw new Error(`Meta rejected the uploaded video: ${JSON.stringify(data.status)}`);
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

async function buildVideoData(env, videoBytes, namePrefix, ctaLink, providedThumbnailUrl) {
  const videoId = await uploadAdVideo(env, videoBytes, `${namePrefix}.mp4`);
  const ready = await waitForVideoReady(env, videoId);
  if (!ready) throw new Error(`video ${videoId} is still processing — it'll be usable shortly, but not within this request`);

  let imageHash = null;
  if (providedThumbnailUrl) {
    try {
      const thumbRes = await fetch(providedThumbnailUrl);
      if (thumbRes.ok) imageHash = await uploadAdImage(env, await thumbRes.arrayBuffer(), `${namePrefix}_thumb.jpg`);
    } catch (e) { /* fall through to Meta-generated thumbnail below */ }
  }
  if (!imageHash) {
    const thumbs = await graphGet(env, `${videoId}/thumbnails`, {});
    const picked = thumbs.data?.find(t => t.is_preferred) || thumbs.data?.[0];
    if (picked?.uri) {
      const thumbRes = await fetch(picked.uri);
      if (thumbRes.ok) imageHash = await uploadAdImage(env, await thumbRes.arrayBuffer(), `${namePrefix}_autothumb.jpg`);
    }
  }
  if (!imageHash) throw new Error('could not obtain a thumbnail image for the video ad');

  return { video_id: videoId, image_hash: imageHash, call_to_action: { type: 'SHOP_NOW', value: { link: ctaLink } } };
}

// ── Creative builders ─────────────────────────────────────────────────────
async function buildCreativeFromSheetRow(env, googleToken, row, igUserId, notes = []) {
  const mediaType = (row['Image or Video'] || '').trim().toLowerCase();
  const driveFileId = extractDriveFileId(row['URL']);
  if (!driveFileId) {
    notes.push(`Creative sheet row ${row['Content ID'] || '(no Content ID)'} matched this caption but has no usable Drive file in its URL column.`);
    return null;
  }

  const homeUrl = env.KAPRUKA_HOME_URL || 'https://www.kapruka.com';
  const ctaLink = withUtmMedium(extractCtaLink(row['Primary Text']) || homeUrl);
  const message = (row['Primary Text'] || '').trim();

  if (mediaType === 'video') {
    const videoBytes = await downloadDriveFile(googleToken, driveFileId);
    let videoData;
    try {
      videoData = await buildVideoData(env, videoBytes, driveFileId, ctaLink, null);
    } catch (e) {
      console.warn('Sheet video upload/processing did not finish in time, falling back:', e.message);
      notes.push(`Creative-sheet video could not be turned into an ad in time: ${e.message}`);
      return null;
    }
    let creative;
    try {
      creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (sheet video) - ${row['Content ID'] || driveFileId}`,
        object_story_spec: { page_id: env.META_PAGE_ID, ...(igUserId ? { instagram_actor_id: igUserId } : {}), video_data: { ...videoData, message } },
      });
    } catch (e) {
      if (igUserId && /instagram_actor_id/i.test(e.message)) {
        creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
          name: `Organic Winner (sheet video, FB-only) - ${row['Content ID'] || driveFileId}`,
          object_story_spec: { page_id: env.META_PAGE_ID, video_data: { ...videoData, message } },
        });
      } else if (isLanguageCodeError(e)) {
        notes.push(`Meta rejected the video's language metadata (${e.message}) — built an image ad from its thumbnail instead.`);
        creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
          name: `Organic Winner (sheet video thumbnail) - ${row['Content ID'] || driveFileId}`,
          object_story_spec: {
            page_id: env.META_PAGE_ID,
            link_data: { message, link: ctaLink, image_hash: videoData.image_hash, call_to_action: videoData.call_to_action },
          },
        });
      } else {
        throw e;
      }
    }
    return { source: 'sheet_match_video', contentId: row['Content ID'] || null, ctaLink, message, creativeId: creative.id };
  }

  const imageBytes = await downloadDriveFile(googleToken, driveFileId);
  const hash = await uploadAdImage(env, imageBytes, `${driveFileId}.jpg`);

  const linkData = {
    message, link: ctaLink, image_hash: hash,
    call_to_action: { type: 'SHOP_NOW', value: { link: ctaLink } },
  };

  let creative;
  try {
    creative = await graphPostImageCreative(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
      name: `Organic Winner (sheet) - ${row['Content ID'] || driveFileId}`,
      object_story_spec: { page_id: env.META_PAGE_ID, ...(igUserId ? { instagram_actor_id: igUserId } : {}), link_data: linkData },
    }, notes);
  } catch (e) {
    // The ad account not being connected to the IG account in Business
    // Manager (a config issue, not something code can fix) shows up as this
    // exact error — fall back to Facebook-only rather than losing the whole ad.
    if (igUserId && /instagram_actor_id/i.test(e.message)) {
      creative = await graphPostImageCreative(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (sheet, FB-only) - ${row['Content ID'] || driveFileId}`,
        object_story_spec: { page_id: env.META_PAGE_ID, link_data: linkData },
      }, notes);
    } else {
      throw e;
    }
  }

  return { source: 'sheet_match', contentId: row['Content ID'] || null, ctaLink, message, creativeId: creative.id };
}

async function fetchPostMediaInfo(env, postId, isIg, pageScopedToken) {
  if (isIg) {
    const media = await graphGet(env, postId, { fields: 'media_url,thumbnail_url,media_type,media_product_type' }, pageScopedToken);
    const isVideo = media.media_type === 'VIDEO' || media.media_product_type === 'REELS';
    return {
      isVideo,
      imageUrl: media.media_url || media.thumbnail_url || null,
      videoUrl: isVideo ? (media.media_url || null) : null,
      thumbnailUrl: media.thumbnail_url || null,
      videoUrlError: null,
    };
  }
  const post = await graphGet(env, postId, { fields: 'full_picture,attachments{media_type,target}' }, pageScopedToken);
  const attachment = post.attachments?.data?.[0];
  const isVideo = attachment?.media_type === 'video';
  let videoUrl = null, videoUrlError = null, thumbnailUrl = post.full_picture || null;
  if (isVideo && attachment?.target?.id) {
    try {
      const video = await graphGet(env, attachment.target.id, { fields: 'source,picture' }, pageScopedToken);
      videoUrl = video.source || null;
      thumbnailUrl = video.picture || thumbnailUrl;
    } catch (e) {
      // Still falls back, but the reason travels with it instead of being
      // dropped — a dropped reason here is what made every failed push
      // report the wrong cause.
      videoUrlError = e.message;
    }
  }
  return { isVideo, imageUrl: post.full_picture || null, videoUrl, thumbnailUrl, videoUrlError };
}

// Rebuilds a fresh ad (image link_data, or native video_data for
// video/Reels) from the post's OWN media, instead of reusing the post as an
// object (object_story_id / source_instagram_media_id) — that reuse path
// requires the ad account to be formally assigned the Page as a Business
// Manager asset, which isn't set up on this account (confirmed live:
// /act_.../promote_pages returns empty, and object_story_id fails with
// "Post not owned by ad's Page"). Creating brand-new content that merely
// references the Page works under a much looser permission level — this
// reproduces that same working shape instead of failing.
//
// Video path has a short processing-wait budget (see waitForVideoReady) —
// if a video doesn't finish in time within this request, this bails to the
// next fallback rather than hanging the "Push Now" click. The weekly cron
// (scripts/weekly-organic-winners-to-ads.js) has no such constraint and will
// pick up the same video cleanly on its own run.
async function buildCreativeFromLivePost(env, group, igUserId, notes = []) {
  const postId = group.fbPostId || group.igPostId;
  if (!postId) {
    notes.push('The post group has no Facebook or Instagram post id to read media from.');
    return null;
  }
  const isIg = !group.fbPostId && !!group.igPostId;
  const ctaLink = withUtmMedium(extractCtaLink(group.message) || env.KAPRUKA_HOME_URL || 'https://www.kapruka.com');
  const message = (group.message || '').slice(0, 600);
  const safeName = postId.replace(/[^a-zA-Z0-9]/g, '_');
  const pageScopedToken = pageScopedTokenFor(env);
  const usingAdsTokenToReadPage = !env.META_PAGE_ACCESS_TOKEN;

  let info;
  try {
    info = await fetchPostMediaInfo(env, postId, isIg, pageScopedToken);
  } catch (e) {
    // A permission failure here is a broken secret, not a property of this
    // post — every other push would hit it too. Returning null used to send
    // it down the reused-post path, which fails on this ad account with
    // "Post not owned by ad's Page": the wrong cause, on every row. Stop and
    // name the real problem instead.
    if (isPermissionDeniedError(e)) {
      throw new Error(
        `Meta refused to read ${isIg ? 'Instagram media' : 'Facebook post'} ${postId}, which the ad creative is built from: ${e.message} — `
        + (usingAdsTokenToReadPage
          ? 'META_PAGE_ACCESS_TOKEN is not configured, so this fell back to the ads token, which Meta does not accept for a Page\'s own posts. ' + PAGE_TOKEN_FIX
          : 'META_PAGE_ACCESS_TOKEN looks expired or is missing pages_read_engagement / instagram_basic. ' + PAGE_TOKEN_FIX)
      );
    }
    notes.push(`Reading the post's own media failed: ${e.message}`);
    return null;
  }

  if (info.isVideo) {
    if (!info.videoUrl) {
      notes.push(`The post is a video but its source URL could not be read${info.videoUrlError ? ` (${info.videoUrlError})` : ''}.`);
      return null;
    }
    const videoRes = await fetch(info.videoUrl);
    if (!videoRes.ok) {
      notes.push(`Downloading the post's video failed with HTTP ${videoRes.status}.`);
      return null;
    }
    const videoBytes = await videoRes.arrayBuffer();

    let videoData;
    try {
      videoData = await buildVideoData(env, videoBytes, safeName, ctaLink, info.thumbnailUrl);
    } catch (e) {
      console.warn('Live video upload/processing did not finish in time, falling back:', e.message);
      notes.push(`Native video ad could not be built: ${e.message}`);
      return null;
    }

    let creative;
    try {
      creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (live video) - ${postId}`,
        object_story_spec: { page_id: env.META_PAGE_ID, ...(igUserId ? { instagram_actor_id: igUserId } : {}), video_data: { ...videoData, message } },
      });
    } catch (e) {
      if (igUserId && /instagram_actor_id/i.test(e.message)) {
        creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
          name: `Organic Winner (live video, FB-only) - ${postId}`,
          object_story_spec: { page_id: env.META_PAGE_ID, video_data: { ...videoData, message } },
        });
      } else if (isLanguageCodeError(e)) {
        // Meta rejected the video's language metadata (e.g. "wy is not a valid
        // value for language codes"). Nothing in our payload sets a language —
        // it's read off the uploaded video — so retry as an image ad built from
        // the video's thumbnail rather than failing the whole push.
        notes.push(`Meta rejected the video's language metadata (${e.message}) — built an image ad from its thumbnail instead.`);
        creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
          name: `Organic Winner (live video thumbnail) - ${postId}`,
          object_story_spec: {
            page_id: env.META_PAGE_ID,
            link_data: { message, link: ctaLink, image_hash: videoData.image_hash, call_to_action: videoData.call_to_action },
          },
        });
      } else {
        throw e;
      }
    }

    return { source: 'live_video', ctaLink, message, creativeId: creative.id };
  }

  if (!info.imageUrl) {
    notes.push('The post has no image Meta will return a URL for, so no creative could be built from it.');
    return null;
  }

  const imageRes = await fetch(info.imageUrl);
  if (!imageRes.ok) {
    notes.push(`Downloading the post's image failed with HTTP ${imageRes.status}.`);
    return null;
  }
  const imageBytes = await imageRes.arrayBuffer();
  const hash = await uploadAdImage(env, imageBytes, `${safeName}.jpg`);

  const linkData = {
    message, link: ctaLink, image_hash: hash,
    call_to_action: { type: 'SHOP_NOW', value: { link: ctaLink } },
  };

  let creative;
  try {
    creative = await graphPostImageCreative(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
      name: `Organic Winner (live image) - ${postId}`,
      object_story_spec: { page_id: env.META_PAGE_ID, ...(igUserId ? { instagram_actor_id: igUserId } : {}), link_data: linkData },
    }, notes);
  } catch (e) {
    if (igUserId && /instagram_actor_id/i.test(e.message)) {
      creative = await graphPostImageCreative(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (live image, FB-only) - ${postId}`,
        object_story_spec: { page_id: env.META_PAGE_ID, link_data: linkData },
      }, notes);
    } else {
      throw e;
    }
  }

  return { source: 'live_post_image', ctaLink, message, creativeId: creative.id };
}

// Last-resort fallback: reuse the post as an ad object directly. Requires
// the ad account to be formally assigned the Page/IG account as Business
// Manager assets — currently NOT set up (see note above), so this will keep
// failing until that's fixed on Meta's side. Kept as a fallback rather than
// removed so it starts working automatically once the Business Manager
// connection is actually in place, without a code change.
async function buildCreativeFromExistingPost(env, group, igUserId, notes = []) {
  const ctaLink = withUtmMedium(env.KAPRUKA_HOME_URL || 'https://www.kapruka.com');
  // Why we got all the way down here. Without this the last-resort failure
  // ("Post not owned by ad's Page") was the ONLY thing the dashboard showed,
  // which pointed at the post rather than at whatever actually went wrong
  // two fallbacks earlier.
  const because = notes.length ? ` Earlier creative attempts failed first: ${notes.join(' ')}` : '';

  try {
    if (group.fbPostId) {
      // group.fbPostId already comes from the Graph API in composite
      // "{page_id}_{post_id}" form — prepending META_PAGE_ID again here
      // produced a doubled, invalid ID and every reused-FB-post push failed
      // with "(#100) Invalid post_id parameter".
      const creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (reused FB post) - ${group.fbPostId}`,
        object_story_id: group.fbPostId,
        call_to_action: { type: 'SHOP_NOW', value: { link: ctaLink } },
      });
      return { source: 'reused_post', ctaLink, creativeId: creative.id };
    }

    if (group.igPostId && igUserId) {
      const creative = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/adcreatives`, {
        name: `Organic Winner (reused IG post) - ${group.igPostId}`,
        object_id: env.META_PAGE_ID,
        instagram_actor_id: igUserId,
        source_instagram_media_id: group.igPostId,
        call_to_action: { type: 'SHOP_NOW', value: { link: ctaLink } },
      });
      return { source: 'reused_post', ctaLink, creativeId: creative.id };
    }
  } catch (e) {
    // Re-thrown, never swallowed — just with the preceding failures attached
    // so the dashboard shows the cause instead of only the symptom.
    throw new Error(`${e.message}${because}`);
  }

  throw new Error(`Group has neither an FB post_id nor a usable IG post_id.${because}`);
}

// ── Main handlers ────────────────────────────────────────────────────────
function missingSecret(env) {
  for (const required of ['META_ADS_ACCESS_TOKEN', 'META_AD_ACCOUNT_ID', 'META_PAGE_ID']) {
    if (!env[required]) return `Server is missing the ${required} secret — ask an admin to configure it in Cloudflare Pages settings.`;
  }
  return null;
}

// GET /api/push-organic-winner-ad — destinations for the dashboard's picker.
// Read-only: lists the ad sets Meta would accept a new ad into, and flags the
// configured default so the UI can preselect it when it's still valid.
export async function onRequestGet(context) {
  const { env } = context;
  try {
    const missing = missingSecret(env);
    if (missing) return json({ error: missing }, 500);

    const defaultAdSetId = env.TARGET_ADSET_ID || '52816670204854';
    // Both up front: a valid destination is useless if post media can't be
    // read, and that used to only be discoverable by clicking Push and
    // reading a message that blamed the post.
    const [adSets, pageAccess] = await Promise.all([
      listAdSetsThatCanAcceptAds(env),
      checkPageReadAccess(env),
    ]);
    return json({
      ok: true,
      defaultAdSetId,
      defaultIsUsable: adSets.some(a => a.id === defaultAdSetId),
      adSets,
      pageAccess,
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

export async function onRequestPost(context) {
  const { env, request } = context;
  try {
    const { group_key, adset_id: requestedAdSetId } = await request.json();
    if (!group_key) return json({ error: 'group_key is required' }, 400);

    const missing = missingSecret(env);
    if (missing) return json({ error: missing }, 500);

    // An existing row with no ad_id is a "skipped" marker (written by the
    // dashboard's Remove button), not a real push — that shouldn't block a
    // deliberate push, it should be overwritten (see the PATCH-vs-POST
    // choice below). Only an existing row that actually has an ad_id means
    // this post genuinely already has a live ad.
    const existingRows = await supabaseQuery(`organic_winner_ad_pushes?group_key=eq.${encodeURIComponent(group_key)}&select=id,ad_id`);
    const realPush = existingRows.find(r => r.ad_id);
    if (realPush) return json({ error: 'This post has already been pushed to an ad.', adId: realPush.ad_id }, 409);
    const skippedRowId = existingRows.find(r => !r.ad_id)?.id || null;

    // Matches the dashboard's Organic Social Performance / Queued-for-Ads
    // scope exactly — bounded by post count, not a date cutoff, so a post
    // the dashboard is showing (however old) never 404s here just because
    // it fell outside a fixed day window.
    const posts = await supabaseQuery('facebook_post_performance?order=created_time.desc&limit=100');
    const grouped = groupPosts(posts);
    const group = grouped.find(g => g.key === group_key);
    if (!group) return json({ error: 'That post was not found in the last 100 synced posts — it may have aged out. Refresh the dashboard and retry.' }, 404);
    // No isWinner() gate here on purpose: this endpoint also backs the
    // per-row "Push to Ads" button on the full Organic Social Performance
    // table, which is deliberately available for ANY synced post, not just
    // ones the 🏆 Winner heuristic flagged. The winner check still decides
    // what's auto-queued/auto-run by the Monday cron — it just isn't a
    // gate on a human's explicit one-off click here.

    // Resolve the destination ad set BEFORE building any creative: an ended
    // ad set rejects every ad identically, and there's no point spending 25s
    // uploading a video to Meta only to be told "Invalid parameter" after.
    //
    // An explicitly picked ad set is never silently swapped for another one —
    // that's someone choosing where real budget goes. If their choice can't
    // take an ad, say so and stop.
    let adsetId;
    if (requestedAdSetId) {
      const chosen = await graphGet(env, String(requestedAdSetId), { fields: `${ADSET_RESOLVE_FIELDS},campaign{id,name}` });
      const chosenReason = adSetRejectionReason(chosen);
      if (chosenReason) {
        return json({ error: `The ad set you picked, "${chosen.name}" (${chosen.id}), ${chosenReason}. Pick a different destination in the "Push into" dropdown.` }, 400);
      }
      adsetId = chosen.id;
    } else {
      adsetId = await resolveTargetAdSetId(env, env.TARGET_ADSET_ID || '52816670204854');
    }
    // Google is only needed to read the creative sheet and pull its Drive
    // files. Losing it must degrade to building the ad from the post's own
    // media, not abort the push — but it's reported back in `warnings` rather
    // than swallowed, so a broken refresh token is still visible instead of
    // quietly downgrading every ad's creative forever.
    const warnings = [];
    let googleToken = null;
    try {
      googleToken = await getGoogleAccessToken(env);
    } catch (e) {
      console.warn('Google auth failed, falling back to the post\'s own media:', e.message);
      warnings.push(`Creative sheet unavailable (${e.message}) — built the ad from the post's own media instead.`);
    }

    const [sheetRows, igUserId] = await Promise.all([
      googleToken
        ? sheetsGetCsvRows(env, googleToken).catch(e => {
            console.warn('Sheet read failed, falling back to the post\'s own media:', e.message);
            warnings.push(`Creative sheet read failed (${e.message}) — built the ad from the post's own media instead.`);
            return [];
          })
        : Promise.resolve([]),
      findInstagramAccountId(env),
    ]);

    // Each builder appends why it couldn't produce a creative, so if the
    // chain ends in the last-resort path its error carries the real cause
    // rather than only its own symptom.
    const notes = [];
    const sheetMatch = sheetRows.find(row => row['Primary Text'] && fuzzyMatch(row['Primary Text'], group.message));
    let built = sheetMatch ? await buildCreativeFromSheetRow(env, googleToken, sheetMatch, igUserId, notes) : null;
    // A sheet match that produced nothing (no Drive file on the row, or a
    // video that didn't finish processing in time) must still fall through to
    // the post's own media. It used to skip straight past this to
    // buildCreativeFromExistingPost, which is the one path known NOT to work
    // on this ad account — so "we found your caption in the sheet" made a
    // push strictly more likely to fail than not finding it at all.
    if (!built) built = await buildCreativeFromLivePost(env, group, igUserId, notes);
    if (!built) built = await buildCreativeFromExistingPost(env, group, igUserId, notes);

    // Checked right before creating the ad, not left to the next 3-hourly
    // rotation run — if this ad set already has 5 active ads, create this
    // one PAUSED and let scripts/rotate-active-ads.js activate it once a
    // slot frees up; otherwise it can start delivering immediately.
    let adStatus = 'ACTIVE';
    try {
      const activeCount = await countActiveAds(env, adsetId);
      if (activeCount >= MAX_ACTIVE_ADS_PER_ADSET) adStatus = 'PAUSED';
    } catch (e) {
      console.warn(`Could not check active-ad count for ${adsetId} (${e.message}) — creating ACTIVE as before, uncapped for this one push.`);
    }
    if (adStatus === 'PAUSED') {
      warnings.push(`This ad set already has ${MAX_ACTIVE_ADS_PER_ADSET} active ads — the new ad was created PAUSED and will be activated automatically once a slot frees up (checked every 3 hours).`);
    }

    const ad = await graphPost(env, `${env.META_AD_ACCOUNT_ID}/ads`, {
      name: `Organic Winner - ${group.key.slice(0, 60)}`,
      adset_id: adsetId,
      creative: { creative_id: built.creativeId },
      status: adStatus,
    });

    const pushRecord = {
      group_key: group.key,
      platforms: group.platforms.join(','),
      message_excerpt: (group.message || '').slice(0, 200),
      creative_source: built.source,
      matched_content_id: built.contentId || null,
      cta_link: built.ctaLink,
      ad_id: ad.id,
      adset_id: adsetId,
      status: 'pushed',
    };
    if (skippedRowId) {
      // return=minimal masks a real failure mode here: Supabase's anon-key
      // RLS policy on this table allows INSERT/SELECT but not UPDATE — a
      // PATCH against a row it can't touch returns 200 with zero rows
      // affected, not an error. Confirmed live: an earlier "skipped" row
      // silently kept its old values despite this exact PATCH reporting
      // success. return=representation lets us actually detect that.
      const updated = await supabaseQuery(`organic_winner_ad_pushes?id=eq.${skippedRowId}`, 'PATCH', pushRecord, 'return=representation');
      if (!updated.length) {
        throw new Error(`The ad (${ad.id}) was created successfully, but overwriting the earlier "skipped" tracking row failed silently (likely an RLS policy blocking UPDATE for the anon key) — ask an admin to add an UPDATE policy for the anon role on organic_winner_ad_pushes, or manually fix row id ${skippedRowId} in the Supabase table editor so it isn't re-pushed as a duplicate later.`);
      }
    } else {
      await supabaseQuery('organic_winner_ad_pushes', 'POST', pushRecord, 'return=minimal');
    }

    return json({ ok: true, adId: ad.id, adSetId: adsetId, source: built.source, ctaLink: built.ctaLink, warnings });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
