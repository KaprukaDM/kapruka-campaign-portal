// ═══════════════════════════════════════════════════════════════
// SUPABASE API CLIENT - KAPRUKA CAMPAIGN PORTAL (v2 UNIFIED SYNC)
// Campaign bookings ↔ Studio calendar live status sync
// ═══════════════════════════════════════════════════════════════

window.SUPABASE_URL = 'https://ivllhheqqiseagmctfyp.supabase.co';
window.SUPABASE_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Iml2bGxoaGVxcWlzZWFnbWN0ZnlwIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njg1NzQzMzksImV4cCI6MjA4NDE1MDMzOX0.OnkYNACtdknKDY2KqLfiGN0ORXpKaW906fD0TtSJlIk';

const SUPABASE_URL = window.SUPABASE_URL;
const SUPABASE_KEY = window.SUPABASE_KEY;

// ADMIN_PASSWORD / SUPERADMIN_PASSWORD and verifySuperAdminPassword() /
// verifyAdminPassword() (further down this file) are DEAD CODE as of the
// per-user login system (functions/api/login.js + admin-dashboard.html's new
// /api/me-driven DOMContentLoaded handler). Left in place rather than
// deleted blind from a file this large — safe to remove in a follow-up pass.
// HEAD_APPROVAL_PASSWORD is UNRELATED and still live (department-head status
// approvals elsewhere in this file) — do not touch it.
const ADMIN_PASSWORD = 'Kapruka2026!Admin';
const HEAD_APPROVAL_PASSWORD = '207';
const SUPERADMIN_PASSWORD = 'Superadmin';

function verifySuperAdminPassword(password) {
  return password === SUPERADMIN_PASSWORD;
}

// ═══════════════════════════════════════════════════════════════
// UNIFIED STATUS LIST (shared by campaign requests & studio)
// ═══════════════════════════════════════════════════════════════
const VALID_STATUSES = [
  'Received',
  'Working',
  'Submitted for Review',
  'Rejected by Head',
  'Resubmitted for Review',
  'Approved',
  'Approved by DM',
  'Rejected by DM',
  'Hold',
  'Posted',
  'Rejected'
];

const STUDIO_STATUSES = ['Received', 'Working', 'Submitted for Review', 'Approved', 'Rejected by Head', 'Hold', 'Posted'];

// ═══════════════════════════════════════════════════════════════
// STUDIO CALENDAR PRIORITY + LABELS
// ═══════════════════════════════════════════════════════════════
// studio_calendar.priority is the calendar's existing priority field and
// only ever holds one of these two values (see the Extra Content form and
// the priority badge in admin-dashboard.html).
const STUDIO_PRIORITIES = ['High', 'Low'];
const STUDIO_PRIORITY_HIGH = 'High';

// Campaign booking slots (campaign-booking.html → request_log → studio_calendar)
// are paid/committed promotions with a fixed go-live date, so they are ALWAYS
// high priority and always carry the "Promotion Time Sensitive" label.
const CAMPAIGN_BOOKING_SOURCE = 'campaign_booking';
const LABEL_PROMOTION_TIME_SENSITIVE = 'Promotion Time Sensitive';

function isCampaignBookingSlot(row) {
  return !!row && row.source_type === CAMPAIGN_BOOKING_SOURCE;
}

// Priority a slot should be RENDERED with. Campaign bookings are forced to
// High even if an older row in the DB still says Low/null, so the calendar is
// consistent immediately without waiting on the backfill.
function getStudioSlotPriority(row) {
  if (isCampaignBookingSlot(row)) return STUDIO_PRIORITY_HIGH;
  return row && row.priority ? row.priority : null;
}

// Sort weight for a slot's priority — higher sorts first. Anything that
// orders slots by importance should key off this rather than comparing the
// raw string, so campaign bookings stay on top wherever it's used.
function studioPriorityRank(row) {
  return getStudioSlotPriority(row) === STUDIO_PRIORITY_HIGH ? 1 : 0;
}

// Labels are derived from the slot's source rather than stored in their own
// column — studio_calendar has no labels/tags column, and source_type is
// already the authoritative "what kind of slot is this" field, so deriving
// keeps one source of truth and covers every existing row with no migration.
function getStudioSlotLabels(row) {
  const labels = [];
  if (isCampaignBookingSlot(row)) labels.push(LABEL_PROMOTION_TIME_SENSITIVE);
  const fixed = getFixedWeeklySlotType(row);
  if (fixed) labels.push(fixed.name);
  return labels;
}

// ═══════════════════════════════════════════════════════════════
// FIXED WEEKLY CONTENT SLOTS (hard-coded quota)
// ═══════════════════════════════════════════════════════════════
// Two content types have to be produced EVERY week no matter what else is
// booked, so they are hard-coded here instead of relying on someone
// remembering to add them:
//   • App Promotion      — once a week  (Wednesday)
//   • Corporate Content  — once a week  (Friday)
// Every day carries DAILY_POSTS_PER_DAY (2, or 3 in season) posts; on those two weekdays one
// of the 3 is the fixed type. category_slots (content-calendar booking) is
// generated from the same table via fixedWeeklyCategoryForSlot(), so the
// booking front-end and the Studio calendar cannot disagree.
//
// They are NOT extra studio_calendar rows: nothing is inserted, so there is
// no migration, no duplicate-row risk on re-render, and no cleanup if the
// quota changes. The calendar derives them at render time and matches them
// against the REAL content that already exists for that week by keyword
// (`match` below). So a week counts as covered as soon as content whose
// details/page say "app promotion" / "LinkedIn" exists for it — on any day of
// that week, created from anywhere (extra content, campaign booking, content
// calendar). Unfilled days render as a placeholder that opens the Add Extra
// Content form pre-filled for that type.
//
// To change the cadence, edit perWeek/days here — nothing else needs touching.
// Normal days hold 2 posts; days inside a seasonal theme (theme_config.is_seasonal)
// hold up to 3. Used by BOTH the booking page and the Studio calendar.
const DAILY_POSTS_PER_DAY = 2;
const SEASONAL_POSTS_PER_DAY = 3;

// Peak-season date ranges that carry a set number of posts per day, beating
// both numbers above. Inclusive YYYY-MM-DD bounds. The matching
// category_slots rows (slot_number up to `cap`) must exist in Supabase for the
// booking page to offer them; generateCategorySlots() creates them at this
// size when a month is refreshed from the admin side.
const DAILY_POST_CAP_OVERRIDES = [
  // Christmas 2026 ramp-up
  { start: '2026-12-06', end: '2026-12-10', cap: 3 },
  { start: '2026-12-11', end: '2026-12-12', cap: 4 },  // +1: 11 & 12 were full
  { start: '2026-12-13', end: '2026-12-13', cap: 5 },  // +1: 13 was full
  { start: '2026-12-14', end: '2026-12-19', cap: 4 },
  { start: '2026-12-20', end: '2026-12-24', cap: 5 },
];

function dailyPostCapOverride(date) {
  const o = DAILY_POST_CAP_OVERRIDES.find(r => date >= r.start && date <= r.end);
  return o ? o.cap : null;
}

// themes: theme_config rows (any that overlap the date). Seasonal if any
// seasonal theme covers the date. A DAILY_POST_CAP_OVERRIDES range wins.
function dailyPostCap(date, themes) {
  const override = dailyPostCapOverride(date);
  if (override !== null) return override;
  const seasonal = (themes || []).some(t => t.is_seasonal && t.start_date <= date && t.end_date >= date);
  return seasonal ? SEASONAL_POSTS_PER_DAY : DAILY_POSTS_PER_DAY;
}

const FIXED_WEEKLY_SLOT_TYPES = [
  {
    key: 'app_promotion',
    name: 'App Promotion',
    emoji: '📱',
    perWeek: 1,
    days: [3],               // JS getDay(): Wed
    tag: '[App Promotion]',
    // category_slots.category written for this type's slot on its day — it
    // must itself satisfy `match` so a booking of that slot counts as covered.
    slotCategory: 'App Promotion',
    match: /\bapp\s*(promo|promotion|promotions|download|downloads|install|installs)\b|\bmobile\s*app\b|\bapp\s*campaign\b/i,
    cssClass: 'fixed-app-promotion',
    defaults: {
      department: 'Digital Marketing',
      page_name: 'Kapruka FB',
      format: 'Video',
      priority: 'High'
    }
  },
  {
    key: 'corporate',
    name: 'Corporate Content',
    emoji: '💼',
    perWeek: 1,
    days: [5],               // JS getDay(): Fri
    tag: '[Corporate]',
    slotCategory: 'Corporate',
    match: /\bcorporate\b|\blinked\s*-?\s*in\b/i,
    cssClass: 'fixed-corporate',
    defaults: {
      department: 'Corporate Marketing',
      page_name: 'Kapruka FB',
      format: 'Post',
      priority: 'Low'
    }
  }
];

// category_slots.category forced by the fixed weekly rule for this date's
// slot, or null when it is a normal slot. Slot 1 carries the fixed type.
// Dates where the fixed weekly rule is switched off, so slot 1 stays open.
const FIXED_WEEKLY_EXEMPT_DATES = [
  '2026-12-11',   // Fri: open slot instead of Corporate (Christmas run-up)
];

function fixedWeeklyCategoryForSlot(dateStr, slotNum) {
  if (Number(slotNum) !== 1) return null;
  if (FIXED_WEEKLY_EXEMPT_DATES.includes(dateStr)) return null;
  const day = new Date(`${dateStr}T00:00:00`).getDay();
  const def = FIXED_WEEKLY_SLOT_TYPES.find(d => d.days.includes(day));
  return def ? def.slotCategory : null;
}


// Text a fixed-slot keyword is matched against. Deliberately narrow: only
// human-written descriptive fields, so an unrelated product code or a
// person's name can never accidentally satisfy a weekly quota.
function fixedSlotHaystack(row) {
  if (!row) return '';
  return [row.content_details, row.notes, row.format, row.page_name, row.campaign_name]
    .filter(Boolean).join(' | ');
}

// Which fixed weekly type (if any) an existing slot counts towards.
function getFixedWeeklySlotType(row) {
  if (!row) return null;
  const haystack = fixedSlotHaystack(row);
  if (!haystack) return null;
  return FIXED_WEEKLY_SLOT_TYPES.find(def => def.match.test(haystack)) || null;
}

function getFixedWeeklySlotTypeByKey(key) {
  return FIXED_WEEKLY_SLOT_TYPES.find(def => def.key === key) || null;
}

// Local (not UTC) YYYY-MM-DD — the calendar grid builds its date strings from
// local date parts, so "today" has to be computed the same way or the two
// disagree either side of midnight UTC.
function localDateString(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Monday-start week key for a YYYY-MM-DD date. The calendar grid is
// Monday-first, so weeks are counted the same way the team reads them.
function fixedSlotWeekStart(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return localDateString(d);
}

/**
 * Works out which fixed weekly slots are still missing for a displayed month.
 *
 * @param {number} year
 * @param {number} month            1-12
 * @param {Array}  rows             studio_calendar rows. Pass a range PADDED by
 *                                  a week either side of the month so content
 *                                  sitting in the other half of an edge week
 *                                  still counts (see getStudioCalendarForRange).
 * @param {string} [todayStr]       override for tests
 * @returns {{ byDate: Object, weeks: Array }}
 *   byDate[dateStr] = [{ def, state }]  placeholders to render on that day
 *                                       state: 'due' (today/future) | 'missed'
 *   weeks = per-week coverage, oldest first, for the summary strip
 */
function buildFixedWeeklySlotPlan(year, month, rows, todayStr = localDateString()) {
  const byDate = {};
  const weeks = new Map();
  const daysInMonth = new Date(year, month, 0).getDate();

  // Real content, bucketed by week + fixed type.
  const filled = new Map(); // `${weekStart}|${key}` -> count
  (rows || []).forEach(row => {
    if (!row || !row.date) return;
    const def = getFixedWeeklySlotType(row);
    if (!def) return;
    const mapKey = `${fixedSlotWeekStart(row.date)}|${def.key}`;
    filled.set(mapKey, (filled.get(mapKey) || 0) + 1);
  });

  // Candidate days inside the displayed month, per week + type.
  const candidates = new Map(); // `${weekStart}|${key}` -> [dateStr]
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month - 1, day);
    const dateStr = localDateString(date);
    const weekStart = fixedSlotWeekStart(dateStr);
    if (!weeks.has(weekStart)) weeks.set(weekStart, { weekStart, types: [] });
    FIXED_WEEKLY_SLOT_TYPES.forEach(def => {
      if (!def.days.includes(date.getDay())) return;
      const mapKey = `${weekStart}|${def.key}`;
      if (!candidates.has(mapKey)) candidates.set(mapKey, []);
      candidates.get(mapKey).push(dateStr);
    });
  }

  weeks.forEach(week => {
    FIXED_WEEKLY_SLOT_TYPES.forEach(def => {
      const mapKey = `${week.weekStart}|${def.key}`;
      const dates = candidates.get(mapKey) || [];
      const done = filled.get(mapKey) || 0;
      // Only ask for what can still be shown inside this month's cells: an
      // edge week whose Tuesday belongs to the previous month is that month's
      // problem, not this one's.
      const required = Math.min(def.perWeek, dates.length);
      const missing = Math.max(0, required - done);
      week.types.push({ key: def.key, name: def.name, emoji: def.emoji, done, required, missing });
      // Leave the EARLIEST days filled-looking and place the placeholders on
      // the remaining ones, so a week with 1 of 2 done flags the later day.
      dates.slice(required - missing).forEach(dateStr => {
        if (!byDate[dateStr]) byDate[dateStr] = [];
        byDate[dateStr].push({ def, state: dateStr < todayStr ? 'missed' : 'due' });
      });
    });
  });

  return {
    byDate,
    weeks: Array.from(weeks.values()).sort((a, b) => a.weekStart.localeCompare(b.weekStart))
  };
}

// ═══════════════════════════════════════════════════════════════
// SEASONAL THEME CONTENT SLOTS (hard-coded, once per seasonal theme)
// ═══════════════════════════════════════════════════════════════
// Every theme flagged is_seasonal must carry these four content types, once
// each, somewhere inside its date range. Same approach as the fixed weekly
// slots above: nothing is inserted into studio_calendar — the calendar derives
// the placeholders at render time and closes one as soon as real content
// matching the type's keyword exists on a day inside the theme window.
//   • New Arrivals       — opens the season
//   • Gift Ideas        — "{Seasonal} Gift Ideas"
//   • Poll / Quiz       — interactive engagement post
//   • Tag a Friend      — "Tag a Friend – {Seasonal} Edition"
// The four are spread one per day, in this order, across the run-up to the
// occasion (see seasonalPlacementWindow): never all on one day, and for a
// long season like Christmas (6-25 Dec) all of them land before the big day.
const SEASONAL_THEME_CONTENT_TYPES = [
  {
    key: 'new_arrivals',
    name: 'New Arrivals',
    emoji: '🆕',
    tag: '[New Arrivals]',
    title: s => `New Arrivals for ${s}`,
    match: /\bnew\s*arrivals?\b/i,
    cssClass: 'seasonal-new-arrivals',
    defaults: { department: 'Kapruka Product', page_name: 'Kapruka FB', format: 'Carousel', priority: 'High' }
  },
  {
    key: 'gift_ideas',
    name: 'Gift Ideas',
    emoji: '🎁',
    tag: '[Gift Ideas]',
    title: s => `${s} Gift Ideas`,
    match: /\bgift\s*ideas?\b/i,
    cssClass: 'seasonal-gift-ideas',
    defaults: { department: 'Digital Marketing', page_name: 'Kapruka FB', format: 'Carousel', priority: 'High' }
  },
  {
    key: 'poll_quiz',
    name: 'Poll / Quiz',
    emoji: '📊',
    tag: '[Poll Quiz]',
    title: s => `${s} Poll / Quiz`,
    match: /\b(poll|quiz)\b/i,
    cssClass: 'seasonal-poll-quiz',
    defaults: { department: 'Digital Marketing', page_name: 'Kapruka FB', format: 'Post', priority: 'Low' }
  },
  {
    key: 'tag_a_friend',
    name: 'Tag a Friend',
    emoji: '🏷️',
    tag: '[Tag a Friend]',
    title: s => `Tag a Friend – ${s} Edition`,
    match: /\btag\s*a\s*friend\b/i,
    cssClass: 'seasonal-tag-a-friend',
    defaults: { department: 'Digital Marketing', page_name: 'Kapruka FB', format: 'Post', priority: 'Low' }
  }
];

function getSeasonalContentTypeByKey(key) {
  return SEASONAL_THEME_CONTENT_TYPES.find(def => def.key === key) || null;
}

// Days the four seasonal content types are spread over for one theme.
// Normally the theme's own dates. A theme shorter than four days (most
// occasions are a single day) is stretched BACK so it ends on the occasion
// and starts enough days earlier to give each type its own day: the posts
// lead up to the occasion instead of stacking on it. Type i sits at
// first + floor(i * days / 4), so with Christmas 6-25 Dec they fall on
// 6, 11, 16 and 21 Dec. Content anywhere in the window counts as covering it.
function seasonalPlacementWindow(theme) {
  const n = SEASONAL_THEME_CONTENT_TYPES.length;
  const end = new Date(`${theme.end_date}T00:00:00`);
  let start = new Date(`${theme.start_date}T00:00:00`);
  const minStart = new Date(end);
  minStart.setDate(minStart.getDate() - (n - 1));
  if (minStart < start) start = minStart;
  const days = Math.round((end - start) / 86400000) + 1;
  return {
    first: localDateString(start),
    last: theme.end_date,
    dateFor(i) {
      const d = new Date(start);
      d.setDate(d.getDate() + Math.floor(i * days / n));
      return localDateString(d);
    }
  };
}

/**
 * Which seasonal-theme content slots are still missing for a displayed month.
 *
 * @param {Array}  themes   theme_config rows overlapping the month (non-seasonal ones are ignored)
 * @param {Array}  rows     studio_calendar rows (padded range, see buildFixedWeeklySlotPlan)
 * @param {string} monthFirst / monthLast  YYYY-MM-DD bounds of the displayed month
 * @returns {{ byDate: Object, themes: Array }}
 *   byDate[dateStr] = [{ def, theme, state }]  placeholders to render ('due' | 'missed')
 *   themes = per-theme coverage for the summary strip
 */
function buildSeasonalThemeSlotPlan(themes, rows, monthFirst, monthLast, todayStr = localDateString()) {
  const byDate = {};
  const out = [];

  (themes || []).filter(t => t && t.is_seasonal).forEach(theme => {
    const win = seasonalPlacementWindow(theme);
    const themeRows = (rows || []).filter(r => r && r.date >= win.first && r.date <= win.last);

    const types = SEASONAL_THEME_CONTENT_TYPES.map((def, i) => {
      const done = themeRows.some(r => def.match.test(fixedSlotHaystack(r))) ? 1 : 0;
      const dateStr = win.dateFor(i);
      const missing = done ? 0 : 1;
      // Only placeholder what can be drawn in this month's cells.
      if (missing && dateStr >= monthFirst && dateStr <= monthLast) {
        if (!byDate[dateStr]) byDate[dateStr] = [];
        byDate[dateStr].push({ def, theme, state: dateStr < todayStr ? 'missed' : 'due' });
      }
      return { key: def.key, name: def.name, emoji: def.emoji, done, missing, date: dateStr };
    });

    out.push({ theme, types });
  });

  return { byDate, themes: out };
}

// ── AUTO-QUEUE FOR THE WEEKLY AD PUSH ──────────────────────────────────
// Posted campaign content that is BOTH high priority and time sensitive is
// queued for the weekly ad push automatically — no manual "add to queue"
// step. Like the labels above, this is DERIVED from state that already
// exists (studio_calendar.priority + source_type + studio_status) rather
// than written to a new queue table, which is what makes it inherently
// idempotent: re-saving or re-posting the same slot can't create a second
// queue entry, because there is no insert to duplicate. The queue card
// de-dupes further on the keys below.
const AD_QUEUE_POSTED_STATUS = 'Posted';

// Stable identity for an auto-queued slot inside organic_winner_ad_pushes
// (the same table the push endpoint and Monday cron check). Namespaced so it
// can never collide with a facebook_post_performance "caption|date" key.
const CAMPAIGN_QUEUE_KEY_PREFIX = 'campaign_slot:';

function campaignQueueKey(row) {
  return `${CAMPAIGN_QUEUE_KEY_PREFIX}${row.id}`;
}

// "Time sensitive" is not its own column — it's the Promotion Time Sensitive
// label, derived from source_type by getStudioSlotLabels(). Keying off the
// label (not source_type directly) means anything that earns the label in
// future is auto-queued too, with no change here.
function isTimeSensitiveSlot(row) {
  return getStudioSlotLabels(row).includes(LABEL_PROMOTION_TIME_SENSITIVE);
}

// studio_status is the studio calendar's live state; approval_status is the
// mirrored value written by the request_log sync. Either landing on Posted
// counts as published. Prefix match so a future "Posted (late)"-style value
// still registers, same as functions/api/posting-calendar.js does.
function isStudioSlotPosted(row) {
  const status = (row && (row.studio_status || row.approval_status)) || '';
  return status.indexOf(AD_QUEUE_POSTED_STATUS) === 0;
}

function qualifiesForAutoAdQueue(row) {
  return isStudioSlotPosted(row)
    && getStudioSlotPriority(row) === STUDIO_PRIORITY_HIGH
    && isTimeSensitiveSlot(row);
}

// How far back the auto-queue looks. An ad can only be built from a post
// that's still in facebook_post_performance (the sync keeps roughly the last
// few weeks at current posting volume), so queueing a promotion from months
// ago would only ever produce a row nobody can push. 30 days comfortably
// covers the syncable window without dredging up the whole backlog.
const AUTO_QUEUE_LOOKBACK_DAYS = 30;

function autoQueueCutoffDate() {
  const d = new Date();
  d.setDate(d.getDate() - AUTO_QUEUE_LOOKBACK_DAYS);
  return d.toISOString().split('T')[0];
}

/**
 * Every studio slot that should currently be sitting in the Weekly Ad Push
 * queue because it was posted while high priority + time sensitive.
 * Newest first. Never throws — the queue card must still render its organic
 * winners if this lookup fails.
 */
async function getAutoQueuedAdSlots(limit = 40) {
  try {
    const rows = await supabaseQuery(
      `studio_calendar?studio_status=eq.${AD_QUEUE_POSTED_STATUS}` +
      `&date=gte.${autoQueueCutoffDate()}` +
      '&select=id,date,source_type,priority,studio_status,approval_status,page_name,content_details,format,product_code,reference_links' +
      '&order=date.desc,id.desc&limit=300'
    );
    const candidates = rows.filter(qualifiesForAutoAdQueue);
    if (!candidates.length) return [];
    // An ad is built FROM a live post — a slot that only claims to be Posted
    // has no live post to boost, so queueing it just produces a push that
    // fails at Meta. Require the same evidence the calendar badge requires.
    const verified = await getVerifiedPostedSlotIds(candidates.map(r => r.id));
    return candidates.filter(r => verified.has(r.id)).slice(0, limit);
  } catch (error) {
    console.error('getAutoQueuedAdSlots error:', error);
    return [];
  }
}

/**
 * The live post URL for a slot, if whoever marked it Posted typed one in.
 * studio_calendar has no post_link column — the modal's "Posted link" field
 * is only persisted inside the studio_activity_log detail text ("Marked as
 * Posted — <url>"), so that's where this reads it from. Returns
 * { [slot_id]: url } for the slots that have one; slots without a link are
 * simply absent.
 */
async function getPostedLinksForSlots(slotIds) {
  const ids = (slotIds || []).filter(Boolean);
  if (!ids.length) return {};
  try {
    const rows = await supabaseQuery(
      `studio_activity_log?slot_id=in.(${ids.join(',')})&select=slot_id,detail,created_at&order=created_at.asc`
    );
    const links = {};
    rows.forEach(r => {
      const detail = r.detail || '';
      if (!/Marked as Posted/i.test(detail)) return;
      const match = detail.match(/https?:\/\/[^\s)]+/);
      if (match) links[r.slot_id] = match[0];
    });
    return links;
  } catch (error) {
    console.warn('getPostedLinksForSlots failed (non-fatal):', error.message);
    return {};
  }
}

// ═══════════════════════════════════════════════════════════════
// POSTED VERIFICATION — "Posted" has to mean actually published
// ═══════════════════════════════════════════════════════════════
//
// WHO OWNS WHAT (source of truth, decided deliberately — see
// functions/api/studio-posted-sync.js for the sheet side):
//
//   studio_calendar  owns the WORKFLOW status (Received → Working →
//                    Submitted → Approved → Good to Go → Scheduled).
//                    Every page in this portal reads it, so it stays
//                    authoritative for everything except one fact.
//
//   Google Sheet     owns the single fact "this actually went live".
//   ("Content         The Content.gs bot is the thing that publishes, and
//    Approval List")  it writes STATUS="Posted…" on the sheet row AFTER a
//                    successful publish. Nothing in Supabase ever observes
//                    a real publish, so Supabase cannot be trusted for it.
//
// Therefore studio_status='Posted' is a DERIVED value, never a free choice:
// it is either reconciled in from the sheet, or set by hand with a link to
// the live post attached. A Posted row with no evidence is not treated as
// posted anywhere in the UI — it reads as "Pending verification".
//
// One exception, and only one: rows scheduled before evidence was collected
// at all (POSTED_EVIDENCE_SINCE, below). Nothing could have proved those,
// so demanding proof from them flags history instead of problems.
//
// Evidence is stored in studio_activity_log (event_type='posted_verified'),
// NOT in a new column — studio_calendar has no post_link/posted_date column
// (checked against the live schema), and this repo has no migration tool, so
// requiring one would have meant blocking on a manual SQL change. The log
// table already exists, is already append-only, and is already where the
// modal's posted link ends up today.
const POSTED_VERIFIED_EVENT = 'posted_verified';
const STUDIO_STATUS_POSTED = 'Posted';

// ── LEGACY POSTS: the window where no proof could ever have existed ────
//
// The rule above is right going forward but was being applied backwards in
// time, which is the bug. Evidence only began to exist on 2026-09-16, the
// first time the sheet reconciler ran, and the furthest back it can reach is
// the oldest row the posting sheet still holds — slot date 2026-08-13
// (measured against the live DB: the earliest slot carrying a
// `posted_verified` record is dated 2026-08-13). Everything scheduled before
// that was published by people and bots that recorded nothing anywhere, so
// no amount of syncing will ever produce proof for it.
//
// Measured on the live DB when this was written: 626 rows say Posted, 137
// carry evidence, and 486 of the remaining 489 are dated before the cutover.
// Those 486 were reading "Pending verification" permanently, with no action
// available to clear them — nobody is going to hunt down 486 permalinks from
// eight months ago. A warning nobody can act on is not a warning, it is
// noise that hides the three rows that genuinely need looking at.
//
// So: absence of evidence only counts against a row if evidence was being
// collected for that row's date. Before the cutover, "a human marked it
// Posted" is accepted as the state (route taken deliberately — see the
// comment in isUnverifiedPosted). From the cutover onwards nothing changes:
// the modal still refuses Posted without a valid permalink and the
// reconciler still confirms from the sheet, so a missing record there is a
// real signal and still reads "Pending verification".
const POSTED_EVIDENCE_SINCE = '2026-08-13';

/**
 * The slot's scheduled date, as YYYY-MM-DD. `studio_slot_date` is what the
 * content-calendar and ad-requests loaders carry across (their own rows have
 * their own unrelated date columns); `date` is what a raw studio_calendar row
 * uses. Returns null when neither is present, which makes the row ineligible
 * for the legacy allowance — unknown date means it is judged on evidence.
 */
function studioSlotDate(row) {
  if (!row) return null;
  const raw = row.studio_slot_date || row.date || null;
  return raw ? String(raw).slice(0, 10) : null;
}

/**
 * True for a Posted row scheduled before anything captured proof. Note this
 * also excludes future-dated rows by construction: a slot dated after the
 * cutover — including one dated next week — never gets the allowance and has
 * to show real evidence.
 */
function isLegacyPosted(row) {
  const d = studioSlotDate(row);
  return !!d && d < POSTED_EVIDENCE_SINCE;
}
// What an unverified Posted row reads as instead of "Posted". It is still
// stored as Posted in the DB (nothing is rewritten) — this is the label the
// user actually sees, so the value stops claiming something it can't back up.
const STUDIO_LABEL_UNVERIFIED = 'Pending verification';

// Shapes that count as real proof a post is live. Anything that isn't a
// resolvable pointer to a specific published post is rejected — "non-empty"
// is not validation. Measured against the live DB when this was written: 489
// rows said Posted and NOT ONE of them had a usable post link anywhere. The
// old modal did have a "Post Link / URL" box, but studio_calendar has no
// post_link column, so whatever was typed there was silently dropped on save
// — which is why "Posted" carried no information at all beyond the word.
const POST_EVIDENCE_PATTERNS = [
  // facebook.com/<page>/posts/<id>, /videos/<id>, /reel/<id>, /photos/...
  /^https?:\/\/(www\.|m\.|web\.)?facebook\.com\/[^\/\s]+\/(posts|videos|photos|reel)\/[A-Za-z0-9._-]+/i,
  // facebook.com/reel/<id>, /share/p/<token>, /share/v/<token>
  /^https?:\/\/(www\.|m\.|web\.)?facebook\.com\/(reel|share\/p|share\/v|share\/r)\/[A-Za-z0-9._-]+/i,
  // permalink.php?story_fbid=…&id=…  /  photo.php?fbid=…  /  photo/?fbid=…
  /^https?:\/\/(www\.|m\.|web\.)?facebook\.com\/(permalink\.php|photo\.php|photo\/|story\.php|watch\/?)\?.*\b(story_fbid|fbid|v)=\d+/i,
  // fb.watch short links
  /^https?:\/\/fb\.watch\/[A-Za-z0-9._-]+/i,
  // instagram.com/p|reel|tv/<shortcode>
  /^https?:\/\/(www\.)?instagram\.com\/(p|reel|reels|tv)\/[A-Za-z0-9._-]+/i,
  // Raw Graph API post id — "<pageId>_<postId>", what the bot itself records
  /^\d{6,}_\d{6,}$/
];

/**
 * Validates a piece of "this is live" evidence. Returns
 * { ok, value, reason } — `reason` is a human-readable rejection message
 * suitable for showing straight to the user.
 */
function parsePostEvidence(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) {
    return { ok: false, value: '', reason: 'A link to the live post is required before this can be marked Posted.' };
  }
  if (POST_EVIDENCE_PATTERNS.some(re => re.test(value))) {
    return { ok: true, value, reason: '' };
  }
  return {
    ok: false,
    value,
    reason: 'That is not a link to a specific published post. Paste the permalink of the live post ' +
            '(e.g. facebook.com/…/posts/… , facebook.com/reel/… , instagram.com/p/… ) or the Graph post id ' +
            '(123456789_987654321). A page/profile link, a Drive link or free text is not proof it went out.'
  };
}

/**
 * Every slot that has real evidence of being published, out of the ones asked
 * about, mapped to WHEN that evidence was recorded. Two things count:
 *   1. a `posted_verified` activity-log entry (written by the sheet
 *      reconciler, or by a hand-entry that passed parsePostEvidence), and
 *   2. a legacy "Marked as Posted — <url>" entry whose URL still validates —
 *      those were real evidence before this event type existed, so they are
 *      honoured rather than thrown away.
 *
 * Returns Map<slotId, { at, actor, detail }>:
 *   at     the FIRST evidence record's created_at — i.e. the earliest moment
 *          this system could show the post was live. This is a
 *          confirmed-posted timestamp, NOT the publish instant: nothing in
 *          this portal observes a publish (see the header comment above), and
 *          there is no posted_at column anywhere to read one from. The sheet
 *          reconciler runs on a schedule, so `at` is the publish time rounded
 *          up to the next sync. Earliest record is used precisely to keep
 *          that gap as small as the data allows.
 *   actor  who/what recorded it ('Sheet Sync (auto)' for the reconciler).
 *
 * Never throws: the calendar must still render if the log table is
 * unreachable (it just shows everything as unverified, which is the safe
 * direction to fail in).
 */
// Only these rows can ever prove a post went live, so the filter is pushed
// to the server rather than pulling the whole log down and sieving it here.
// That matters: PostgREST caps every response at 1000 rows no matter what
// `limit` says (verified against this project — `limit=5000` returns exactly
// 1000). Fetching a month's raw log and filtering client-side would silently
// drop evidence past row 1000 and quietly relabel genuinely-posted slots as
// unverified. Pagination below covers the case where even the filtered set
// grows past the cap.
const POSTED_EVIDENCE_FILTER =
  `or=(event_type.eq.${POSTED_VERIFIED_EVENT},detail.ilike.*Marked as Posted*)`;
const SUPABASE_PAGE_SIZE = 1000;

async function getPostedEvidenceBySlot(slotIds) {
  const ids = [...new Set((slotIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  const evidence = new Map();
  // First record per slot wins — rows come back id.asc, so the earliest
  // confirmation is kept and later re-syncs of the same slot don't push the
  // posted date forward.
  const keep = (r) => {
    if (evidence.has(r.slot_id)) return;
    evidence.set(r.slot_id, { at: r.created_at || null, actor: r.actor || null, detail: r.detail || '' });
  };
  const consider = (r) => {
    if (r.event_type === POSTED_VERIFIED_EVENT) { keep(r); return; }
    const detail = r.detail || '';
    if (!/Marked as Posted/i.test(detail)) return;
    const match = detail.match(/https?:\/\/[^\s)]+/);
    if (match && parsePostEvidence(match[0]).ok) keep(r);
  };
  try {
    // Chunked by slot id (the id list rides in the URL, so it can't be
    // unbounded) and paged within each chunk (the row cap above).
    for (let i = 0; i < ids.length; i += 150) {
      const chunk = ids.slice(i, i + 150);
      for (let offset = 0; ; offset += SUPABASE_PAGE_SIZE) {
        const rows = await supabaseQuery(
          `studio_activity_log?slot_id=in.(${chunk.join(',')})&${POSTED_EVIDENCE_FILTER}` +
          `&select=slot_id,event_type,detail,actor,created_at&order=id.asc` +
          `&limit=${SUPABASE_PAGE_SIZE}&offset=${offset}`
        );
        rows.forEach(consider);
        if (rows.length < SUPABASE_PAGE_SIZE) break;
      }
    }
    return evidence;
  } catch (error) {
    console.warn('getPostedEvidenceBySlot failed (non-fatal, treating all as unverified):', error.message);
    return new Map();
  }
}

/**
 * The ids only — kept as its own function because the admin Studio tab asks
 * exactly this question and only needs membership.
 */
async function getVerifiedPostedSlotIds(slotIds) {
  return new Set((await getPostedEvidenceBySlot(slotIds)).keys());
}

/**
 * True when the row claims Posted, nothing backs that claim up, AND it is
 * recent enough that something should have. Three ways to read as Posted:
 *
 *   1. an evidence record in the activity log (the normal path),
 *   2. a legacy row from before evidence was collected at all — "marked
 *      Posted" is accepted as the state for those, because the alternative
 *      is an amber badge on 486 genuinely-published items that can never be
 *      cleared by anyone, and
 *   3. nothing else.
 *
 * The warning is kept for exactly the rows it can still mean something for:
 * scheduled on or after the cutover, no evidence — i.e. the posting sheet
 * had its chance to confirm them and didn't, so they may really still be
 * sitting in the schedule.
 */
function isUnverifiedPosted(row, verifiedIds) {
  if (!row || row.studio_status !== STUDIO_STATUS_POSTED) return false;
  if (verifiedIds && verifiedIds.has(row.id)) return false;
  return !isLegacyPosted(row);
}

/**
 * The label a Posted row should actually be shown with. Verified rows read
 * "Posted"; unverified ones read "Pending verification" so the badge never
 * claims a publish nobody can prove.
 */
function studioPostedLabel(row, verifiedIds) {
  return isUnverifiedPosted(row, verifiedIds) ? STUDIO_LABEL_UNVERIFIED : STUDIO_STATUS_POSTED;
}

// ── SHARED BADGE FOR "CLAIMS POSTED, CAN'T PROVE IT" ───────────────────
// The Studio tab isn't the only place a Posted badge is drawn: the content
// calendar and the ad-requests board render the SAME studio_status, so
// gating only the admin grid would just move the false claim to a page the
// same people also read. These two helpers exist so all three pages show
// one answer instead of three.
//
// Colours match .status-unverified / .badge-unverified in admin-dashboard.
const STUDIO_UNVERIFIED_BADGE = {
  label: STUDIO_LABEL_UNVERIFIED,
  cls: 'unverified',
  icon: '⏳',
  bg: '#FFE0B2',
  col: '#E65100',
  title: 'Marked Posted but no live post link or sheet confirmation is attached — treat as not yet published.'
};

/**
 * True for a row that has been through annotatePostedVerification() (or any
 * loader that sets `posted_verified`) and claims Posted without proof.
 * Anything not explicitly verified counts as unverified — failing towards
 * "we can't prove it" is the only safe direction for this particular flag.
 */
function isUnverifiedPostedRow(row) {
  return !!row && row.studio_status === STUDIO_STATUS_POSTED && row.posted_verified !== true;
}

/**
 * Stamps `posted_verified` (true/false, or null when the row isn't Posted at
 * all) onto each row, so a page can render the right badge without every
 * call site knowing how evidence is stored.
 *
 * Also stamps the posted timestamp, for pages that show a "Posted date"
 * field:
 *   posted_at          ISO string from the slot's first posted-evidence log
 *                      record, or null when there is none (unverified rows,
 *                      and legacy rows that pre-date evidence collection —
 *                      no proof means no date, never a guessed one).
 *   posted_confirmed_by  the actor on that record.
 * posted_at is the time the publish was CONFIRMED (sheet reconciler run or
 * hand-entry), not the publish instant — nothing in this portal observes a
 * publish and studio_calendar has no posted_at column. Call sites must label
 * it as such rather than presenting it as the exact moment it went live.
 *
 * `slotIdOf(row)` must return the studio_calendar.id for that row — NOT the
 * page's own row id. content_calendar/ad_requests rows carry their own ids
 * and the evidence log keys off the studio slot, so the two must not be
 * confused; a wrong id here would silently "verify" the wrong slot.
 *
 * Only Posted rows are looked up, which keeps this to one small extra query.
 */
async function annotatePostedVerification(rows, slotIdOf) {
  const list = rows || [];
  const clear = (r) => {
    r.posted_verified = null;
    r.posted_evidence_kind = null;
    r.posted_at = null;
    r.posted_confirmed_by = null;
  };
  const posted = list.filter(r => r && r.studio_status === STUDIO_STATUS_POSTED);
  if (!posted.length) {
    list.forEach(r => { if (r) clear(r); });
    return list;
  }
  // getPostedEvidenceBySlot never throws — on failure it returns an empty
  // map, i.e. everything reads as unverified, which is the safe direction.
  const evidence = await getPostedEvidenceBySlot(posted.map(slotIdOf));
  list.forEach(r => {
    if (!r) return;
    if (r.studio_status !== STUDIO_STATUS_POSTED) {
      clear(r);
      return;
    }
    const slotId = slotIdOf(r);
    const proof = slotId != null ? evidence.get(slotId) : null;
    if (proof) {
      r.posted_verified = true;
      r.posted_evidence_kind = 'log';       // a real record points at the post
      r.posted_at = proof.at || null;
      r.posted_confirmed_by = proof.actor || null;
    } else if (isLegacyPosted(r)) {
      // Pre-dates evidence collection entirely — accepted as posted rather
      // than flagged forever. See POSTED_EVIDENCE_SINCE above. No record
      // exists, so there is no date to show and none is invented.
      r.posted_verified = true;
      r.posted_evidence_kind = 'legacy';
      r.posted_at = null;
      r.posted_confirmed_by = null;
    } else {
      r.posted_verified = false;
      r.posted_evidence_kind = null;
      r.posted_at = null;
      r.posted_confirmed_by = null;
    }
  });
  return list;
}

/**
 * Records proof that a slot went live. Idempotent enough for repeated syncs:
 * callers pass alreadyVerified to skip slots that already have a record.
 */
async function recordPostedVerification(slotId, evidence, actor) {
  await logStudioActivity(
    slotId,
    POSTED_VERIFIED_EVENT,
    `Verified posted — ${evidence}`,
    actor || 'System'
  );
}

/**
 * One-shot repair for campaign booking slots created before high priority
 * became the default. Safe to call repeatedly: it only touches rows that are
 * not already High, and never throws (a failure here must not block the
 * calendar from loading).
 */
async function backfillCampaignBookingPriority() {
  const filter = `source_type=eq.${CAMPAIGN_BOOKING_SOURCE}&or=(priority.is.null,priority.neq.${STUDIO_PRIORITY_HIGH})`;
  try {
    const stale = await supabaseQuery(`studio_calendar?${filter}&select=id`);
    if (!stale.length) return { updated: 0 };
    await supabaseQuery(`studio_calendar?${filter}`, 'PATCH', { priority: STUDIO_PRIORITY_HIGH });
    console.log(`[studio] Backfilled ${stale.length} campaign booking slot(s) to High priority`);
    return { updated: stale.length };
  } catch (error) {
    console.warn('backfillCampaignBookingPriority failed (non-fatal):', error.message);
    return { updated: 0, error: error.message };
  }
}

// Pages available for selection when booking/assigning content.
const PAGE_OPTIONS = ['Kapruka FB', 'Global Shop'];

// Weekday auto-schedule for prefilled EMPTY lead-form slots. Intentionally
// empty: we no longer prefill page slots on any specific day. Pages are chosen
// per booking (see PAGE_OPTIONS); the calendar only shows real content
// (content-calendar posts, extra content, and booked lead-form items).
const PAGE_SCHEDULE = {};

// ═══════════════════════════════════════════════════════════════
// HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════

async function supabaseQuery(endpoint, method = 'GET', body = null) {
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': 'return=representation'
  };
  const options = { method, headers };
  if (body) options.body = JSON.stringify(body);

  const response = await fetch(`${SUPABASE_URL}/rest/v1/${endpoint}`, options);
  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`API Error: ${response.statusText} - ${errorText}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : [];
}

function getCurrentMonth() {
  const now = new Date();
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return `${months[now.getMonth()]} ${now.getFullYear()}`;
}

function generateId(prefix) {
  return `${prefix}-${Date.now()}`;
}

function getDayName(dayNumber) {
  const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  return days[dayNumber];
}

/**
 * Returns the earliest selectable go-live date (today + 5 days).
 * Days 0–4 from today are blocked for preparation time.
 */
function getMinGoLiveDate() {
  const d = new Date();
  d.setDate(d.getDate() + 5);
  return d.toISOString().split('T')[0];
}

// ═══════════════════════════════════════════════════════════════
// SLOT AVAILABILITY
// ═══════════════════════════════════════════════════════════════

async function getAvailableSlotsForPage(pageName) {
  try {
    // Pages are no longer tied to a specific weekday — offer the next 2 weeks
    // (any day) with a fixed number of slots per day.
    const slotsPerDay = 3;

    const availableDates = [];
    const today = new Date();
    for (let i = 0; i < 14; i++) {
      const checkDate = new Date(today);
      checkDate.setDate(today.getDate() + i);
      availableDates.push(checkDate.toISOString().split('T')[0]);
    }

    const todayStr = today.toISOString().split('T')[0];
    const bookedFromProducts = await supabaseQuery(
      `product_suggestions?assigned_page=eq.${encodeURIComponent(pageName)}&status=eq.Approved&slot_date=gte.${todayStr}`
    );
    const bookedFromStudio = await supabaseQuery(
      `studio_calendar?page_name=eq.${encodeURIComponent(pageName)}&booking_status=eq.booked&date=gte.${todayStr}`
    );

    const slots = [];
    for (const date of availableDates) {
      for (let slotNum = 1; slotNum <= slotsPerDay; slotNum++) {
        const isBooked = bookedFromProducts.some(s => s.slot_date === date && s.slot_number === slotNum)
          || bookedFromStudio.some(s => s.date === date && s.slot_number === slotNum);
        slots.push({ date, slotNumber: slotNum, available: !isBooked, pageName });
      }
    }
    return slots;
  } catch (error) {
    console.error('getAvailableSlotsForPage error:', error);
    throw error;
  }
}

async function bookProductSlot(productId, slotDate, slotNumber, pageName) {
  try {
    const existing = await supabaseQuery(
      `product_suggestions?slot_date=eq.${slotDate}&slot_number=eq.${slotNumber}&assigned_page=eq.${encodeURIComponent(pageName)}&status=eq.Approved`
    );
    if (existing.length > 0) throw new Error('This slot is already booked');
    await supabaseQuery(`product_suggestions?id=eq.${productId}`, 'PATCH', {
      slot_date: slotDate,
      slot_number: slotNumber,
      slot_day_name: getDayName(new Date(slotDate).getDay())
    });
    return { success: true };
  } catch (error) {
    console.error('bookProductSlot error:', error);
    throw error;
  }
}

// ═══════════════════════════════════════════════════════════════
// STUDIO CALENDAR CORE
// ═══════════════════════════════════════════════════════════════

// Hard cap: the Studio calendar holds at most 2 posts on a normal day (3 in a
// seasonal theme) on any given date. Empty placeholder slots don't count. Throws when the day is
// full. Callers that insert a source row first (content_calendar, extra_content,
// request_log, ad_requests) call this BEFORE the insert so nothing is orphaned;
// upsertStudioCalendarEntry calls it again as the final backstop.
async function assertStudioDayHasRoom(date, ignoreStudioId = null) {
  if (!date) return;
  const rows = await supabaseQuery(
    `studio_calendar?date=eq.${date}&select=id,booking_status`
  );
  // Filtered here, not in the query: PostgREST's neq drops NULL rows.
  const count = rows.filter(r => r.id !== ignoreStudioId && r.booking_status !== 'empty').length;
  const themes = await supabaseQuery(`theme_config?start_date=lte.${date}&end_date=gte.${date}`);
  const cap = dailyPostCap(date, themes);
  if (count >= cap) {
    throw new Error(
      `${date} already has ${cap} posts (the daily maximum${cap === DAILY_POSTS_PER_DAY ? '; more are only allowed during a season' : ''}). Please pick another date.`
    );
  }
}

// Corporate content goes out ONCE a week (Mon-Sun). Throws when `entry` is
// corporate content (matched like the fixed weekly slot, so promo picks that
// carry the [Corporate] tag count too) and another corporate post already sits
// in that week. Called with the same entry the Studio row is built from, before
// any insert, so nothing is orphaned.
async function assertStudioWeekHasCorporateRoom(entry, ignoreStudioId = null) {
  if (!entry || !entry.date) return;
  const corp = getFixedWeeklySlotTypeByKey('corporate');
  const text = fixedSlotHaystack(entry);
  if (!corp || !corp.match.test(text)) return;
  const weekStart = fixedSlotWeekStart(entry.date);
  const d = new Date(`${weekStart}T00:00:00`); d.setDate(d.getDate() + 6);
  const weekEnd = localDateString(d);
  const rows = await supabaseQuery(
    `studio_calendar?date=gte.${weekStart}&date=lte.${weekEnd}` +
    `&select=id,date,booking_status,content_details,notes,format,page_name,campaign_name`
  );
  const clash = rows.find(r => r.id !== ignoreStudioId && r.booking_status !== 'empty' && corp.match.test(fixedSlotHaystack(r)));
  if (clash) {
    throw new Error(
      `The week of ${weekStart} already has its corporate post (${clash.date}). Corporate content is limited to one per week.`
    );
  }
}

// Every Studio post body ends with the brand block and never carries the
// promo-planning lines (Hook / Why promote / Evidence). Applied in one place
// (every row written to studio_calendar) and idempotent.
const STUDIO_BRAND_LINES = [
  'Ensure the logo is not placed too far down. Keep it within a maximum of 110px from the top.',
  "Strictly follow Kapruka's brand guidelines.",
  'Ensure the product looks exactly the same as the original in the post, without any changes.',
  'Maintain a 100px margin on all sides (top, bottom, left, and right).'
];
function normalizeStudioContent(text, bookingStatus) {
  const nl = String.fromCharCode(10);
  const kept = String(text || '').split(/\r?\n/)
    .filter(l => !/^\s*(Hook|Why promote|Evidence)\s*:/i.test(l));
  const body = kept.join(nl).replace(/\n{3,}/g, nl + nl).trim();
  if (bookingStatus === 'empty' || !body) return body;
  if (body.includes(STUDIO_BRAND_LINES[3])) return body;     // already has the block
  return body + nl + nl + STUDIO_BRAND_LINES.join(nl);
}

async function upsertStudioCalendarEntry(entry) {
  const payload = {
    date: entry.date,
    department: entry.department || null,
    source_type: entry.source_type,
    source_id: entry.source_id || null,
    page_name: entry.page_name || null,
    format: entry.format || null,
    content_details: normalizeStudioContent(entry.content_details, entry.booking_status),
    reference_links: entry.reference_links || '',
    slot_number: entry.slot_number || null,
    slot_type: entry.slot_type || 'content_calendar',
    booking_status: entry.booking_status || 'booked',
    studio_status: 'Received',
    approval_status: 'Received',
    booking_note: entry.booking_note || null
  };

  // Only set product_code when the caller passes the key, so an edit that has
  // no product field (Extra Content edits) cannot wipe a code a promo
  // suggestion stored. Callers that pass null still clear it, as before.
  if (entry.product_code !== undefined) payload.product_code = entry.product_code || null;

  // Only touch priority when explicitly provided, so unrelated re-upserts
  // (e.g. content edits) don't wipe an existing High/Low label.
  if (entry.priority !== undefined) payload.priority = entry.priority;

  // Campaign booking slots are always high priority — enforced here so every
  // path that writes one (initial submit, status sync, future callers) lands
  // on the same value instead of each caller remembering to pass it.
  if (isCampaignBookingSlot(entry)) payload.priority = STUDIO_PRIORITY_HIGH;

  if (entry.source_id) {
    const existing = await supabaseQuery(
      `studio_calendar?source_type=eq.${encodeURIComponent(entry.source_type)}&source_id=eq.${entry.source_id}`
    );
    if (existing.length > 0) {
      const id = existing[0].id;
      // Moving a post to another date must respect that date's cap too.
      if (existing[0].date !== entry.date) {
        await assertStudioDayHasRoom(entry.date, id);
        await assertStudioWeekHasCorporateRoom(entry, id);
      }
      await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', payload);
      return id;
    }
  }

  await assertStudioDayHasRoom(entry.date);
  await assertStudioWeekHasCorporateRoom(entry);
  const result = await supabaseQuery('studio_calendar', 'POST', payload);
  const newId = result[0].id;
  const label = entry.content_details || entry.page_name || entry.product_code || entry.slot_type || 'slot';
  await logStudioActivity(newId, 'created', `Slot created — ${label}`, entry.department || 'System');
  return newId;
}

async function getStudioCalendarForMonth(year, month) {
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
  return await supabaseQuery(
    `studio_calendar?date=gte.${startDate}&date=lte.${endDate}&order=date.asc,slot_number.asc`
  );
}

// Any date range (inclusive). Used by the studio calendar to fetch the month
// PLUS a week either side, so the fixed weekly slot check can see content that
// falls in the other half of a week straddling the month boundary.
async function getStudioCalendarForRange(startDate, endDate) {
  return await supabaseQuery(
    `studio_calendar?date=gte.${startDate}&date=lte.${endDate}&order=date.asc,slot_number.asc`
  );
}

async function getStudioCalendarForDate(date) {
  return await supabaseQuery(
    `studio_calendar?date=eq.${date}&order=slot_type.asc,slot_number.asc,created_at.asc`
  );
}

async function getStudioCalendarItem(id) {
  const rows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  return rows.length ? rows[0] : null;
}

// ── STUDIO ACTIVITY LOG (audit trail) ──────────────────────────────
// Append-only history for a slot. Never throws — logging must not break the
// action it records (e.g. if the studio_activity_log table isn't created yet).
async function logStudioActivity(slotId, eventType, detail, actor) {
  if (!slotId) return;
  try {
    await supabaseQuery('studio_activity_log', 'POST', {
      slot_id: slotId,
      event_type: eventType,
      detail: detail || null,
      actor: actor || 'System'
    });
  } catch (e) {
    console.warn('activity log skipped:', e.message);
  }
}

async function getStudioActivityLog(slotId) {
  try {
    return await supabaseQuery(`studio_activity_log?slot_id=eq.${slotId}&order=created_at.asc,id.asc`);
  } catch (e) {
    return [];
  }
}

// ── STUDIO BRAND GUIDELINES CHECKLIST ──────────────────────────────
// Shared by both the Head of Studio review and the Digital Marketing
// review — same items, saved against the same studio_calendar.id under a
// different `stage` so each review's history is kept separately but lines
// up on the same post. Informational only: it never blocks approve/reject,
// it just gives reviewers a structured guideline check and pre-fills the
// rejection reason with whatever failed.
const CHECKLIST_ITEMS = [
  { key: 'product_info',   label: 'Product name, quantity and price are shown' },
  { key: 'brand_colors',   label: 'Uses Kapruka brand colors' },
  { key: 'logo_placement', label: 'If a second logo is present, Kapruka logo stays top-left/top-right (not beside it) and the 2nd logo is inside the content' },
  { key: 'no_repeat_idea', label: 'No repeated idea/concept from previous posts' },
  { key: 'logo_clearspace',label: 'Clear space maintained around the Kapruka logo',
    note: 'Always maintain clear space around the Kapruka logo to keep it visible, clean, and easy to recognize. ' +
          '• To ensure adequate breathing space, maintain a clear space equal to the logo\'s height (1x) on all sides. ' +
          '• No text, graphics, images, borders, or other design elements should enter this clear space. ' +
          '• The logo should always be placed in a clean and uncluttered area to protect its visibility and brand impact.' },
  { key: 'logo_top_110',   label: 'Logo placed within 110px from the top (when on top)' },
  { key: 'fair_margins',   label: 'Fair margins maintained' },
  { key: 'consistency',    label: 'Consistent with other Kapruka content' },
  { key: 'empty_space',    label: '25–30% of canvas left as intentional empty space' }
];

async function getLatestChecklist(slotId, stage) {
  try {
    const rows = await supabaseQuery(`studio_checklist_results?slot_id=eq.${slotId}&stage=eq.${stage}&order=created_at.desc&limit=1`);
    return rows.length ? rows[0] : null;
  } catch (e) {
    return null;
  }
}

async function saveChecklistResults(slotId, stage, results, reviewer) {
  const passedCount = results.filter(r => r.passed).length;
  const failedCount = results.length - passedCount;

  await supabaseQuery('studio_checklist_results', 'POST', {
    slot_id: slotId,
    stage,
    results,
    passed_count: passedCount,
    failed_count: failedCount,
    reviewer: reviewer || null
  });

  const stageLabel = stage === 'head' ? 'Head of Studio' : 'Digital Marketing';
  const summary = failedCount === 0
    ? `${stageLabel} checklist: all ${results.length} guideline checks passed`
    : `${stageLabel} checklist: ${passedCount}/${results.length} passed. Failed:\n` +
      results.filter(r => !r.passed).map(r => `  - ${r.label}`).join('\n');

  await logStudioActivity(slotId, 'checklist_reviewed', summary, reviewer || stageLabel);

  return { success: true, passedCount, failedCount };
}

// Password-protected inline edit of the content description shown on the admin
// studio calendar. For extra_content the description maps 1:1, so mirror it back
// to the source row; content_calendar's content_details is a composed string, so
// we only update the studio_calendar copy there.
const CONTENT_EDIT_PASSWORD = 'daraz';

async function updateSlotContentDetails(id, contentDetails, password) {
  if (password !== CONTENT_EDIT_PASSWORD) throw new Error('Incorrect password');
  const rows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  const slot = rows.length ? rows[0] : null;

  contentDetails = normalizeStudioContent(contentDetails, slot && slot.booking_status);
  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', {
    content_details: contentDetails,
    updated_at: new Date().toISOString()
  });

  if (slot && slot.source_id && slot.source_type === 'extra_content') {
    await supabaseQuery(`extra_content?id=eq.${slot.source_id}`, 'PATCH', { content_details: contentDetails });
  }

  const oldText = (slot && slot.content_details) || '(empty)';
  await logStudioActivity(id, 'content_edited', `Content description edited\n  From: ${oldText}\n  To: ${contentDetails}`, 'Admin');
  return { success: true };
}

// Password-protected edit of a slot's reference link(s). Same password and
// audit trail as the content edit; an empty value clears the link.
async function updateSlotReferenceLinks(id, referenceLinks, password) {
  if (password !== CONTENT_EDIT_PASSWORD) throw new Error('Incorrect password');
  const rows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  const slot = rows.length ? rows[0] : null;
  const value = String(referenceLinks || '').trim();

  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', {
    reference_links: value,
    updated_at: new Date().toISOString()
  });

  if (slot && slot.source_id && slot.source_type === 'extra_content') {
    await supabaseQuery(`extra_content?id=eq.${slot.source_id}`, 'PATCH', { reference_links: value });
  }

  const oldLinks = (slot && slot.reference_links) || '(empty)';
  await logStudioActivity(id, 'reference_link_edited', `Reference link edited\n  From: ${oldLinks}\n  To: ${value || '(empty)'}`, 'Admin');
  return { success: true };
}

// Password-protected permanent removal of a studio calendar slot. Mirrors the
// content-edit password so admins don't need a second credential. If the slot
// came from 'extra_content' (the only source table that exists solely for the
// calendar), that row is removed too so it doesn't linger elsewhere; other
// source types (content_calendar, product_suggestion, campaign_booking) keep
// their original approval-trail record and only lose their calendar entry.
async function deleteStudioSlot(id, password) {
  if (password !== CONTENT_EDIT_PASSWORD) throw new Error('Incorrect password');

  const rows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  const slot = rows.length ? rows[0] : null;
  if (!slot) throw new Error('Slot not found');

  const label = slot.content_details || slot.page_name || slot.product_code || 'slot';
  await logStudioActivity(id, 'deleted', `Slot deleted — ${label}`, 'Admin');

  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'DELETE');
  await supabaseQuery(`dm_approvals?content_id=eq.${id}&source_type=eq.studio`, 'DELETE');

  if (slot.source_id && slot.source_type === 'extra_content') {
    await supabaseQuery(`extra_content?id=eq.${slot.source_id}`, 'DELETE');
  }

  return { success: true };
}

// Password-protected inline edit of the slot's date. Every source type keeps
// its own date column as the source of truth (content_calendar.date,
// extra_content.date, ad_requests.go_live_date, request_log.go_live_date,
// product_suggestions.slot_date), so mirror the change back there too —
// otherwise that page keeps showing the slot under the old day.
const DATE_MIRROR = {
  content_calendar:  { table: 'content_calendar',    column: 'date' },
  extra_content:      { table: 'extra_content',       column: 'date' },
  ad_request:         { table: 'ad_requests',         column: 'go_live_date' },
  campaign_booking:   { table: 'request_log',         column: 'go_live_date' },
  product_suggestion: { table: 'product_suggestions', column: 'slot_date' }
};

async function updateSlotDate(id, newDate, password) {
  if (password !== CONTENT_EDIT_PASSWORD) throw new Error('Incorrect password');
  const rows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  const slot = rows.length ? rows[0] : null;

  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', {
    date: newDate,
    updated_at: new Date().toISOString()
  });

  const mirror = slot && slot.source_id && DATE_MIRROR[slot.source_type];
  if (mirror) {
    await supabaseQuery(`${mirror.table}?id=eq.${slot.source_id}`, 'PATCH', { [mirror.column]: newDate });
  }

  const oldDate = (slot && slot.date) || '(unset)';
  await logStudioActivity(id, 'date_edited', `Date changed\n  From: ${oldDate}\n  To: ${newDate}`, 'Admin');
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// ORGANIC SOCIAL PERFORMANCE (Facebook + Instagram)
// Read-only here — rows are written by scripts/sync-social-performance.js,
// run on a schedule via .github/workflows/facebook-sync.yml. The browser
// never talks to the Facebook/Instagram Graph API or holds an access token.
// ═══════════════════════════════════════════════════════════════

async function getFacebookPostPerformance(limit = 50) {
  try {
    return await supabaseQuery(`facebook_post_performance?order=created_time.desc&limit=${limit}`);
  } catch (error) {
    console.error('getFacebookPostPerformance error:', error);
    return [];
  }
}

// Rows written by scripts/weekly-organic-winners-to-ads.js each time it
// pushes a winner into an ad — used to grey out/exclude posts that are
// already pushed when the dashboard previews the upcoming queue.
async function getPromotedOrganicWinnerKeys() {
  try {
    const rows = await supabaseQuery('organic_winner_ad_pushes?select=group_key,ad_id,pushed_at');
    return rows;
  } catch (error) {
    console.error('getPromotedOrganicWinnerKeys error:', error);
    return [];
  }
}

// "Remove from list" on the Queued-for-Ads card — inserts a marker row into
// the SAME table the push endpoint and the weekly cron both check before
// promoting a winner, so removing it here also stops the Monday automation
// from picking it up later (not just a client-side hide).
async function skipOrganicWinner(group) {
  return await supabaseQuery('organic_winner_ad_pushes', 'POST', {
    group_key: group.key,
    platforms: (group.platforms || []).join(','),
    message_excerpt: (group.message || '').slice(0, 200),
    creative_source: 'skipped',
    matched_content_id: null,
    cta_link: null,
    ad_id: null,
    adset_id: 'n/a (skipped)',
    status: 'skipped'
  });
}

// ═══════════════════════════════════════════════════════════════
// DM APPROVAL HELPERS
// ═══════════════════════════════════════════════════════════════

async function getDmApprovals() {
  return await supabaseQuery('dm_approvals?order=created_at.desc');
}

async function updateDmApproval(id, data) {
  const payload = {
    dm_status: data.dm_status,
    updated_at: new Date().toISOString()
  };

  if (data.dm_status === 'Approved') {
    payload.approved_at = new Date().toISOString();
    payload.dm_approved_by = data.approved_by || 'DM';
    const dmRecord = await supabaseQuery(`dm_approvals?id=eq.${id}`);
    if (dmRecord.length > 0) {
      await supabaseQuery(`studio_calendar?id=eq.${dmRecord[0].content_id}`, 'PATCH', {
        approval_status: 'Approved by DM',
        dm_approved_at: new Date().toISOString(),
        dm_approved_by: data.approved_by || 'DM'
      });
      // SYNC: update request_log too
      await syncStudioStatusToRequest(dmRecord[0].content_id, 'Approved by DM');
      await logStudioActivity(dmRecord[0].content_id, 'status_changed', 'Approved by Digital Marketing', 'Digital Marketing');
    }
  } else if (data.dm_status === 'Rejected') {
    payload.dm_rejection_reason = data.rejection_reason || '';
    const dmRecord = await supabaseQuery(`dm_approvals?id=eq.${id}`);
    if (dmRecord.length > 0) {
      await supabaseQuery(`studio_calendar?id=eq.${dmRecord[0].content_id}`, 'PATCH', {
        approval_status: 'Rejected by DM',
        dm_rejection_reason: data.rejection_reason || ''
      });
      // SYNC: update request_log too
      await syncStudioStatusToRequest(dmRecord[0].content_id, 'Rejected by DM');
      await logStudioActivity(dmRecord[0].content_id, 'rejected',
        `Rejected by Digital Marketing — Reason: ${data.rejection_reason || '(none)'}`, 'Digital Marketing');
    }
  }

  await supabaseQuery(`dm_approvals?id=eq.${id}`, 'PATCH', payload);
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// SYNC HELPER: studio_calendar → request_log
// ═══════════════════════════════════════════════════════════════

/**
 * Given a studio_calendar id, find the linked request_log row
 * (via source_type='campaign_booking' and source_id=request_log.id)
 * and update its status to match.
 */
async function syncStudioStatusToRequest(studioCalendarId, newStatus) {
  try {
    const studioRow = await supabaseQuery(`studio_calendar?id=eq.${studioCalendarId}`);
    if (!studioRow.length) return;

    const row = studioRow[0];

    if (row.source_type === 'ad_request' && row.source_id) {
      await supabaseQuery(`ad_requests?id=eq.${row.source_id}`, 'PATCH', {
        status: newStatus,
        updated_at: new Date().toISOString()
      });
      return;
    }

    // Only sync if this studio entry was created from a campaign booking
    if (row.source_type !== 'campaign_booking') return;
    if (!row.source_id) return;

    // source_id stores the request_log.id
    const requestRows = await supabaseQuery(`request_log?id=eq.${row.source_id}`);
    if (!requestRows.length) return;

    await supabaseQuery(`request_log?id=eq.${row.source_id}`, 'PATCH', {
      status: newStatus,
      updated_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('syncStudioStatusToRequest error:', err);
    // Non-fatal: don't throw, just log
  }
}

// ═══════════════════════════════════════════════════════════════
// STUDIO STATUS UPDATE (WITH SYNC BACK TO REQUEST_LOG)
// ═══════════════════════════════════════════════════════════════

async function updateStudioStatus(id, statusData) {
  // Snapshot the current state so the activity log can record what changed.
  const beforeRows = await supabaseQuery(`studio_calendar?id=eq.${id}`);
  const before = beforeRows.length ? beforeRows[0] : {};

  const payload = {
    studio_status: statusData.studio_status
  };

  if (statusData.assigned_to !== undefined) {
    payload.assigned_to = statusData.assigned_to;
  }

  // Map studio_status → approval_status
  // NOTE: the studio-status dropdown's actual option value is 'Approved by
  // Head' (see admin-dashboard.html statusOptions), not the bare 'Approved'
  // this used to check for alone — that mismatch meant approval_status,
  // head_approved, and the head-approval password check below all silently
  // no-op'd on every real approval. Checking both covers any other caller
  // still using the bare 'Approved' value.
  if (statusData.studio_status === 'Approved' || statusData.studio_status === 'Approved by Head') {
    payload.approval_status = 'Approved by Head';
  } else if (statusData.studio_status === 'Submitted for Review') {
    const current = await supabaseQuery(`studio_calendar?id=eq.${id}`);
    if (current.length && (current[0].approval_status === 'Rejected by Head' ||
                           current[0].approval_status === 'Rejected by DM')) {
      payload.approval_status = 'Resubmitted for Review';
    } else {
      payload.approval_status = 'Submitted for Review';
    }
    // A prior Head approval no longer applies once the slot re-enters review
    // (e.g. after a Hold) — without this, head_approved/head_approved_at stay
    // stale and the UI shows "Head Approved" on a slot that's back for review.
    if (current.length && current[0].head_approved) {
      payload.head_approved = false;
      payload.head_approved_at = null;
    }
  } else if (statusData.studio_status === 'Working') {
    payload.approval_status = 'Working';
  } else if (statusData.studio_status === 'Received') {
    payload.approval_status = 'Received';
  } else if (statusData.studio_status === 'Posted') {
    payload.approval_status = 'Posted';
  } else if (statusData.studio_status === 'Good to Go') {
    payload.approval_status = 'Good to Go';
  }

  if (statusData.studio_status === 'Submitted for Review') {
    if (!statusData.content_link) throw new Error('Content link is required for submission');
    payload.content_link = statusData.content_link;
  }

  if (statusData.studio_status === 'Approved' || statusData.studio_status === 'Approved by Head') {
    if (!statusData.password || statusData.password !== HEAD_APPROVAL_PASSWORD) {
      throw new Error('Invalid approval password');
    }
    payload.head_approved = true;
    payload.head_approved_at = new Date().toISOString();
    payload.approved_by = statusData.approved_by || 'Content Head';
    payload.content_link = statusData.content_link || null;
  }

  if (statusData.studio_status === 'Rejected by Head') {
    if (!statusData.password || statusData.password !== HEAD_APPROVAL_PASSWORD) {
      throw new Error('Invalid password');
    }
    if (!statusData.rejection_reason) throw new Error('Rejection reason is required');
    payload.approval_status = 'Rejected by Head';
    payload.head_rejection_reason = statusData.rejection_reason;
    payload.head_rejected_at = new Date().toISOString();
  }

  if (statusData.studio_status === 'DM Rejected') {
    if (!statusData.dm_rejection_reason) throw new Error('DM rejection reason is required');
    payload.approval_status = 'Rejected by DM';
    payload.dm_rejection_reason = statusData.dm_rejection_reason;
    payload.dm_rejected_at = new Date().toISOString();
  }

  if (statusData.studio_status === 'Hold') {
    if (!statusData.hold_reason) throw new Error('Hold reason is required when setting status to Hold');
    payload.approval_status = 'On Hold';
    payload.hold_reason = statusData.hold_reason;
    payload.hold_at = new Date().toISOString();
    // Putting a slot on Hold reopens it for changes, so any earlier Head
    // approval must not keep showing as current — see the matching reset
    // in the 'Submitted for Review' branch above.
    payload.head_approved = false;
    payload.head_approved_at = null;
  }

  // ── Posted is evidence-gated (see the POSTED VERIFICATION block above) ──
  // Setting Posted by hand now means "I am attaching the live post". Without
  // a link that resolves to a specific published post the save is refused —
  // the alternative is the status silently meaning nothing, which is the bug
  // this exists to fix. `verifiedBySheet` is set only by the sheet
  // reconciler, which has already seen the bot's own "Posted" row.
  let postedEvidence = null;
  if (statusData.studio_status === STUDIO_STATUS_POSTED && !statusData.verifiedBySheet) {
    const evidence = parsePostEvidence(statusData.post_link);
    if (!evidence.ok) throw new Error(evidence.reason);
    postedEvidence = evidence.value;
  } else if (statusData.studio_status === STUDIO_STATUS_POSTED) {
    postedEvidence = statusData.post_link || 'confirmed published by the posting bot (sheet)';
  }

  payload.updated_at = new Date().toISOString();

  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', payload);

  // ── SYNC STATUS BACK TO REQUEST_LOG ──
  const syncStatus = payload.approval_status || statusData.studio_status;
  await syncStudioStatusToRequest(id, syncStatus);

  // ── ACTIVITY LOG ──
  {
    const ns = statusData.studio_status;
    let actor = 'Studio';
    let evt = 'status_changed';
    let detail;
    if (ns === 'Approved') {
      actor = 'Content Head'; detail = 'Approved by Head';
    } else if (ns === 'Rejected by Head') {
      actor = 'Content Head'; evt = 'rejected';
      detail = `Rejected by Studio Head — Reason: ${statusData.rejection_reason || '(none)'}`;
    } else if (ns === 'DM Rejected') {
      actor = 'Digital Marketing'; evt = 'rejected';
      detail = `Rejected by Digital Marketing — Reason: ${statusData.dm_rejection_reason || '(none)'}`;
    } else if (ns === 'Hold') {
      actor = 'Content Head'; evt = 'hold';
      detail = `Put on Hold — Reason: ${statusData.hold_reason || '(none)'}`;
    } else if (ns === STUDIO_STATUS_POSTED) {
      detail = `Marked as Posted — ${postedEvidence}`;
    } else {
      detail = `Status → ${payload.approval_status || ns}`;
    }
    if (before.studio_status && before.studio_status !== ns) detail += ` (was ${before.studio_status})`;
    await logStudioActivity(id, evt, detail, actor);

    // The evidence record itself — this is what makes the badge read
    // "Posted" instead of "Pending verification", so it must be written
    // whenever a slot legitimately reaches Posted.
    if (ns === STUDIO_STATUS_POSTED && postedEvidence) {
      await recordPostedVerification(id, postedEvidence, actor);
    }

    // Assignment change (separate entry)
    if (statusData.assigned_to !== undefined && (statusData.assigned_to || null) !== (before.assigned_to || null)) {
      await logStudioActivity(id, 'assigned',
        statusData.assigned_to ? `Assigned to ${statusData.assigned_to}` : 'Unassigned', actor);
    }
  }

  // If Head approved, create or reset DM approval record
  if (statusData.studio_status === 'Approved') {
    const existingDm = await supabaseQuery(`dm_approvals?content_id=eq.${id}&source_type=eq.studio`);
    const dmPayload = {
      content_id: id,
      source_type: 'studio',
      scheduled_live_date: statusData.date || null,
      page_name: statusData.page_name || null,
      drive_link: statusData.content_link || null,
      dm_status: 'Pending'
    };
    if (existingDm.length > 0) {
      await supabaseQuery(`dm_approvals?id=eq.${existingDm[0].id}`, 'PATCH', dmPayload);
    } else {
      await supabaseQuery('dm_approvals', 'POST', dmPayload);
    }
  }

  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// STUDIO SLOTS / EXTRA CONTENT
// ═══════════════════════════════════════════════════════════════

async function generateEmptySlotsForMonth(year, month) {
  try {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0);
    const startDateStr = startDate.toISOString().split('T')[0];
    const endDateStr = endDate.toISOString().split('T')[0];

    const existingSlots = await supabaseQuery(
      `studio_calendar?date=gte.${startDateStr}&date=lte.${endDateStr}&slot_type=eq.lead_form`
    );
    const existingKeys = new Set(existingSlots.map(s => `${s.date}_${s.slot_number}`));
    const slots = [];

    for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
      const dateStr = d.toISOString().split('T')[0];
      const dayOfWeek = d.getDay();
      const schedule = PAGE_SCHEDULE[dayOfWeek];
      if (!schedule) continue;

      for (let slotNum = 1; slotNum <= schedule.slots; slotNum++) {
        if (!existingKeys.has(`${dateStr}_${slotNum}`)) {
          slots.push({
            date: dateStr, source_type: 'lead_form', source_id: null,
            page_name: schedule.page, slot_number: slotNum, slot_type: 'lead_form',
            booking_status: 'empty', studio_status: 'Received',
            format: 'Lead Form Slot', content_details: `Empty slot ${slotNum}`,
            reference_links: null, product_code: null
          });
        }
      }
    }

    if (slots.length > 0) await supabaseQuery('studio_calendar', 'POST', slots);
    return { success: true, slotsCreated: slots.length };
  } catch (error) {
    console.error('generateEmptySlotsForMonth error:', error);
    throw error;
  }
}

async function updateStudioCompletion(id, data) {
  const payload = { completion_status: data.completion_status, content_link: data.content_link || null };
  await supabaseQuery(`studio_calendar?id=eq.${id}`, 'PATCH', payload);
  return { success: true };
}

async function addExtraContent(extra) {
  const row = {
    date: extra.date, department: extra.department, page_name: extra.page_name,
    format: extra.format || '', content_details: extra.content_details,
    reference_links: extra.reference_links || '', created_by: extra.created_by || ''
  };
  await assertStudioDayHasRoom(extra.date);
  await assertStudioWeekHasCorporateRoom(extra);
  const result = await supabaseQuery('extra_content', 'POST', row);
  const saved = result[0];

  // product_code is stored on the studio_calendar row only (extra_content has
  // no such column). Promo suggestions pass it so the calendar knows which
  // product a slot features; the plain Add Extra Content form leaves it empty.
  const studioId = await upsertStudioCalendarEntry({
    date: saved.date, department: saved.department, source_type: 'extra_content',
    source_id: saved.id, product_code: extra.product_code || null, page_name: saved.page_name,
    format: saved.format, content_details: saved.content_details,
    reference_links: saved.reference_links, slot_type: 'content_calendar',
    booking_status: 'booked', priority: extra.priority || 'Low'
  });
  return { ...saved, studio_id: studioId };
}

async function updateExtraContent(id, extra) {
  const row = {
    date: extra.date, department: extra.department, page_name: extra.page_name,
    format: extra.format || '', content_details: extra.content_details,
    reference_links: extra.reference_links || ''
  };
  await supabaseQuery(`extra_content?id=eq.${id}`, 'PATCH', row);

  await upsertStudioCalendarEntry({
    date: extra.date, department: extra.department, source_type: 'extra_content',
    source_id: id, page_name: extra.page_name,
    format: extra.format, content_details: extra.content_details,
    reference_links: extra.reference_links, slot_type: 'content_calendar',
    booking_status: 'booked'
  });
  return { success: true };
}

async function deleteExtraContent(id) {
  await supabaseQuery(`extra_content?id=eq.${id}`, 'DELETE');
  await supabaseQuery(`studio_calendar?source_type=eq.extra_content&source_id=eq.${id}`, 'DELETE');
  return { success: true };
}

async function getExtraContentForMonth(year, month) {
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${lastDay}`;
  return await supabaseQuery(`extra_content?date=gte.${startDate}&date=lte.${endDate}&order=date.asc`);
}

// ═══════════════════════════════════════════════════════════════
// CAMPAIGN BOOKING API (v2 — AUTO STUDIO CALENDAR SYNC)
// ═══════════════════════════════════════════════════════════════

async function getInitialData() {
  const configs = await supabaseQuery('department_config?active=eq.Yes&select=month');
  const months = [...new Set(configs.map(c => c.month))];
  const currentMonth = getCurrentMonth();
  return {
    months: months.length > 0 ? months : [currentMonth],
    currentMonth: months.includes(currentMonth) ? currentMonth : (months[0] || currentMonth)
  };
}

async function getSlotsForMonth(month) {
  const configs = await supabaseQuery(`department_config?month=eq.${encodeURIComponent(month)}&active=eq.Yes`);
  if (configs.length === 0) return [];

  const requests = await supabaseQuery(`request_log?month=eq.${encodeURIComponent(month)}`);

  return configs.map(dept => {
    const slots = [];
    const bookedSlots = {};
    requests.forEach(req => {
      if (req.department === dept.department && req.status && req.status !== 'Rejected') {
        bookedSlots[req.slot] = {
          requestId: req.request_id,
          campaign: req.campaign || 'N/A',
          status: req.status,
          requestor: req.name,
          goLiveDate: req.go_live_date || 'N/A',
          duration: req.duration || 'N/A'
        };
      }
    });
    for (let i = 1; i <= dept.slots; i++) {
      const slotName = `Slot ${i}`;
      slots.push({
        number: i, name: slotName,
        available: !bookedSlots[slotName],
        details: bookedSlots[slotName] || null
      });
    }
    return {
      department: dept.department, budget: dept.budget,
      totalSlots: dept.slots, color: dept.color, slots
    };
  });
}

/**
 * UPDATED: submitCampaignRequest
 * 1. Inserts into request_log with status 'Received'
 * 2. Auto-creates a studio_calendar entry linked via source_type='campaign_booking'
 */
async function submitCampaignRequest(formData) {
  // Double-check slot not already booked
  const existing = await supabaseQuery(
    `request_log?department=eq.${encodeURIComponent(formData.department)}&month=eq.${encodeURIComponent(formData.month)}&slot=eq.${encodeURIComponent(formData.slot)}`
  );
  const alreadyBooked = existing.some(req =>
    req.status && req.status !== 'Rejected'
  );
  if (alreadyBooked) throw new Error('This slot is already booked');

  // 1. Insert into request_log
  const requestData = {
    request_id: generateId('REQ'),
    email: 'user@kapruka.lk',
    name: formData.name || 'User',
    department: formData.department,
    month: formData.month,
    slot: formData.slot,
    campaign: formData.campaign,
    duration: formData.duration,
    go_live_date: formData.goLiveDate,
    status: 'Received'
  };

  await assertStudioDayHasRoom(formData.goLiveDate);
  const result = await supabaseQuery('request_log', 'POST', requestData);
  const savedRequest = result[0];

  // 2. Auto-create studio_calendar entry
  await upsertStudioCalendarEntry({
    date: formData.goLiveDate,
    department: formData.department,
    source_type: CAMPAIGN_BOOKING_SOURCE,
    source_id: savedRequest.id,          // link back to request_log row
    product_code: null,
    page_name: null,
    format: 'Campaign Booking',
    content_details: formData.campaign,   // campaign description flows into studio
    reference_links: '',
    slot_type: 'content_calendar',
    booking_status: 'booked',
    // Booked campaigns have a committed go-live date → always High priority,
    // and the calendar renders them with the "Promotion Time Sensitive" label.
    priority: STUDIO_PRIORITY_HIGH
  });

  return { success: true, requestId: savedRequest.request_id };
}

// ═══════════════════════════════════════════════════════════════
// PRODUCT SUGGESTION API
// ═══════════════════════════════════════════════════════════════

async function getActiveWindow() {
  const windows = await supabaseQuery('submission_windows?status=eq.Active&order=created_at.desc&limit=1');
  if (windows.length === 0) {
    const today = new Date();
    const startDate = new Date(today); startDate.setDate(today.getDate() - 3);
    const endDate = new Date(today); endDate.setDate(today.getDate() + 4);
    const newWindow = {
      window_id: generateId('WIN'),
      start_date: startDate.toISOString().split('T')[0],
      end_date: endDate.toISOString().split('T')[0],
      target_suggestions: 30, status: 'Active'
    };
    const result = await supabaseQuery('submission_windows', 'POST', newWindow);
    return result[0];
  }
  return windows[0];
}

async function getProductDashboard() {
  try {
    const window = await getActiveWindow();
    if (!window) return { window: null, target: 30, actual: 0, picked: 0, categories: [], rejections: [] };

    const products = await supabaseQuery(
      `product_suggestions?timestamp=gte.${window.start_date}T00:00:00&timestamp=lte.${window.end_date}T23:59:59`
    );
    const categoryCount = {};
    const rejections = [];
    let picked = 0;

    products.forEach(p => {
      categoryCount[p.category] = (categoryCount[p.category] || 0) + 1;
      if (p.status === 'Approved') picked++;
      if (p.status === 'Rejected') {
        rejections.push({
          productName: p.product_link.split('/').pop().replace(/-/g, ' ').substring(0, 40),
          reason: p.rejection_reason || 'Not specified'
        });
      }
    });

    const categories = Object.keys(categoryCount).map(cat => ({
      category: cat, count: categoryCount[cat]
    })).sort((a, b) => b.count - a.count);

    return { window, target: window.target_suggestions, actual: products.length, picked, categories, rejections: rejections.slice(0, 5) };
  } catch (error) {
    console.error('getProductDashboard error:', error);
    return { window: null, target: 30, actual: 0, picked: 0, categories: [], rejections: [] };
  }
}

async function submitProductSuggestion(formData) {
  const window = await getActiveWindow();
  if (!window) throw new Error('No active submission window');

  const submissionData = {
    submission_id: generateId('SUB'), email: 'user@kapruka.lk',
    name: formData.name || 'User', product_link: formData.productLink,
    product_type: formData.productType || '', category: formData.category,
    margin: parseFloat(formData.margin), promotion_idea: formData.promotionIdea || '',
    available_qty: parseInt(formData.availableQty), status: 'Pending'
  };

  const result = await supabaseQuery('product_suggestions', 'POST', submissionData);
  return { success: true, submissionId: result[0].submission_id };
}

async function searchProductSuggestions(query) {
  const products = await supabaseQuery('product_suggestions?order=timestamp.desc');
  const searchLower = query.toLowerCase();
  return products.filter(p =>
    p.product_link.toLowerCase().includes(searchLower) ||
    p.category.toLowerCase().includes(searchLower) ||
    p.submission_id.toLowerCase().includes(searchLower)
  ).slice(0, 20);
}

// ═══════════════════════════════════════════════════════════════
// ADMIN DASHBOARD API
// ═══════════════════════════════════════════════════════════════

function verifyAdminPassword(password) { return password === ADMIN_PASSWORD; }
function verifyHeadPassword(password) { return password === HEAD_APPROVAL_PASSWORD; }

async function getAllRequests() {
  const requests = await supabaseQuery('request_log?order=timestamp.desc');
  return requests.map(r => ({
    row: r.id, requestId: r.request_id, timestamp: r.timestamp,
    email: r.email, name: r.name, department: r.department,
    month: r.month, slot: r.slot, campaign: r.campaign,
    duration: r.duration, goLiveDate: r.go_live_date || 'N/A',
    status: r.status, reviewer: r.reviewer || '',
    updated: r.updated_at, comments: r.comments || ''
  }));
}

async function updateRequestStatus(row, status, reviewer, comments) {
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`Invalid status: ${status}. Valid: ${VALID_STATUSES.join(', ')}`);
  }
  const updateData = { status, reviewer, updated_at: new Date().toISOString(), comments };
  if (status === 'Posted') updateData.completed_at = new Date().toISOString();

  await supabaseQuery(`request_log?id=eq.${row}`, 'PATCH', updateData);

  // SYNC: also update studio_calendar if linked
  const studioRows = await supabaseQuery(
    `studio_calendar?source_type=eq.campaign_booking&source_id=eq.${row}`
  );
  if (studioRows.length > 0) {
    // Re-assert High here too: this PATCH is the main way older campaign
    // booking rows get touched, so it doubles as a lazy backfill.
    const studioPayload = {
      studio_status: status,
      approval_status: status,
      priority: STUDIO_PRIORITY_HIGH,
      updated_at: new Date().toISOString()
    };
    await supabaseQuery(`studio_calendar?id=eq.${studioRows[0].id}`, 'PATCH', studioPayload);
  }

  return { success: true };
}

async function getAllProductSuggestions() {
  const products = await supabaseQuery('product_suggestions?order=timestamp.desc');
  return products.map(p => ({
    row: p.id, submissionId: p.submission_id, timestamp: p.timestamp,
    email: p.email, name: p.name, productLink: p.product_link,
    productType: p.product_type, category: p.category, margin: p.margin,
    promotionIdea: p.promotion_idea, availableQty: p.available_qty,
    status: p.status, assignedPage: p.assigned_page || '',
    goLiveDate: p.go_live_date || '', slotDate: p.slot_date || '',
    slotNumber: p.slot_number || '', slotDayName: p.slot_day_name || '',
    reviewerName: p.reviewer_name || '', rejectionReason: p.rejection_reason || ''
  }));
}

async function updateProductReview(row, reviewData) {
  const updateData = { status: reviewData.status, reviewer_name: reviewData.reviewerName };
  if (reviewData.status === 'Approved') {
    updateData.assigned_page = reviewData.assignedPage || '';
    updateData.product_reference = reviewData.productReference || null;
    updateData.slot_date = reviewData.slotDate || null;
    updateData.slot_number = reviewData.slotNumber || null;
    updateData.rejection_reason = '';
    if (reviewData.slotDate) updateData.slot_day_name = getDayName(new Date(reviewData.slotDate).getDay());
  } else {
    updateData.assigned_page = '';
    updateData.product_reference = null;
    updateData.slot_date = null;
    updateData.slot_number = null;
    updateData.slot_day_name = null;
    updateData.rejection_reason = reviewData.rejectionReason || '';
  }

  await supabaseQuery(`product_suggestions?id=eq.${row}`, 'PATCH', updateData);

  if (reviewData.status === 'Approved') {
    const rows = await supabaseQuery(`product_suggestions?id=eq.${row}`);
    if (rows.length) {
      const p = rows[0];
      await upsertStudioCalendarEntry({
        date: reviewData.slotDate || p.slot_date,
        source_type: 'product_suggestion', source_id: p.id,
        product_code: p.product_code || null,
        page_name: reviewData.assignedPage || p.assigned_page || null,
        format: 'Lead Form - Product Suggestion',
        content_details: p.promotion_idea || p.product_link,
        reference_links: p.product_reference || p.product_link,
        slot_number: reviewData.slotNumber || p.slot_number || null,
        slot_type: 'lead_form', booking_status: 'booked'
      });
      const slotDate = reviewData.slotDate || p.slot_date;
      const slotNumber = reviewData.slotNumber || p.slot_number;
      const pageName = reviewData.assignedPage || p.assigned_page;
      if (slotDate && slotNumber && pageName) {
        await supabaseQuery(
          `studio_calendar?date=eq.${slotDate}&slot_number=eq.${slotNumber}&page_name=eq.${encodeURIComponent(pageName)}&source_type=eq.lead_form&booking_status=eq.empty`,
          'DELETE'
        );
      }
    }
  }
  return { success: true };
}

async function getAllDepartments() {
  const configs = await supabaseQuery('department_config?order=id.asc');
  return configs.map(c => ({
    row: c.id, month: c.month, department: c.department,
    budget: c.budget, slots: c.slots, color: c.color, active: c.active
  }));
}

async function addDepartment(config) {
  await supabaseQuery('department_config', 'POST', {
    month: config.month, department: config.department,
    budget: parseFloat(config.budget), slots: parseInt(config.slots),
    color: config.color || '#E8F5E9', active: config.active || 'Yes'
  });
  return { success: true };
}

async function deleteDepartment(row) {
  await supabaseQuery(`department_config?id=eq.${row}`, 'DELETE');
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// CONTENT CALENDAR API
// ═══════════════════════════════════════════════════════════════

const CATEGORIES = [
  'Cakes','Cakes','Cakes','Cakes','Cakes',
  'Flowers','Flowers','Flowers','Flowers','Flowers',
  'Chocolates','Chocolates','Chocolates',
  'Clothing','Clothing','Clothing',
  'Electronics','Electronics','Electronics',
  'Food & Restaurants','Food & Restaurants','Food & Restaurants',
  'Fruit & Fruit Baskets','Fruit & Fruit Baskets','Fruit & Fruit Baskets',
  'Combo Gift Packs','Combo Gift Packs',
  'Combo and Gift Sets','Combo and Gift Sets',
  'Grocery Items','Grocery Items',
  'Greeting Cards & Party','Greeting Cards & Party',
  'Hampers','Hampers',
  'Jewelry & Watches','Jewelry & Watches',
  'Personalized Gifts','Personalized Gifts',
  'Perfumes & Fragrances','Perfumes & Fragrances',
  'Hand Bags & Fashion & Shoes','Hand Bags & Fashion & Shoes',
  'Cosmetics','Cosmetics',
  'Health and Wellness','Health and Wellness',
  'Soft Toys & Kids Toys','Soft Toys & Kids Toys',
  'Mother & Baby','Mother & Baby',
  'Home & Lifestyle','Home & Lifestyle',
  'Veg & Veg Baskets','Veg & Veg Baskets',
  'School Supplies','Books','Sports & Bicycles','Religious Items',
  'Automobile','Petcare','Gift Vouchers & Tickets'
];

// A slot that is deliberately NOT tied to a product category — whoever books
// it picks the product. Stored in category_slots.category, so the string has
// to stay exactly as it is: the rows already in the table use it.
const OPEN_CATEGORY = 'Any Category';

// Rewrites open ("Any Category") slot-1 rows on Wed/Fri to the fixed weekly
// category. Mutates and returns the array.
function applyFixedWeeklyToSlots(slots) {
  (slots || []).forEach(s => {
    if (s.category !== OPEN_CATEGORY) return;
    const fixed = fixedWeeklyCategoryForSlot(s.date, s.slot_number);
    if (fixed) s.category = fixed;
  });
  return slots;
}

async function getCalendarData(month, year) {
  try {
    const startDate = `${year}-${String(month).padStart(2,'0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2,'0')}-${lastDay}`;
    const themes = await supabaseQuery(`theme_config?start_date=lte.${endDate}&end_date=gte.${startDate}`);
    const monthYear = `${year}-${String(month).padStart(2,'0')}`;
    const categorySlots = await supabaseQuery(`category_slots?month_year=eq.${monthYear}`);
    // ── FIX: use the view that joins studio_status from studio_calendar ──
    const bookings = await supabaseQuery(`content_calendar_with_status?date=gte.${startDate}&date=lte.${endDate}`);

    // The view doesn't expose the studio rejection/hold reasons, so pull them
    // from studio_calendar and merge in by source_id (= content_calendar id).
    // Without this, a DM/Head rejection reason never shows on the calendar card.
    try {
      const studioRows = await supabaseQuery(
        `studio_calendar?source_type=eq.content_calendar&date=gte.${startDate}&date=lte.${endDate}` +
        `&select=id,date,source_id,dm_rejection_reason,head_rejection_reason,hold_reason`
      );
      const reasonById = {};
      studioRows.forEach(s => { if (s.source_id != null) reasonById[s.source_id] = s; });
      bookings.forEach(b => {
        const s = reasonById[b.id];
        if (s) {
          b.dm_rejection_reason   = s.dm_rejection_reason;
          b.head_rejection_reason = s.head_rejection_reason;
          b.hold_reason           = s.hold_reason;
          // The evidence log keys off studio_calendar.id, and the view only
          // gives us content_calendar.id — carry the studio id across so the
          // Posted badge can be checked below.
          b.studio_slot_id        = s.id;
          // ...and the slot's own scheduled date, which is what decides
          // whether this row pre-dates evidence collection.
          b.studio_slot_date      = s.date;
        }
      });
    } catch (e) { console.warn('Could not merge studio rejection reasons:', e); }

    // Trim open slots beyond the day's cap (2, or 3 in season). A slot that
    // already has a booking is always kept so nothing disappears.
    {
      const booked = new Set(bookings.map(b => b.date + '#' + b.slot_number));
      for (let i = categorySlots.length - 1; i >= 0; i--) {
        const sl = categorySlots[i];
        if (sl.slot_number > dailyPostCap(sl.date, themes) && !booked.has(sl.date + '#' + sl.slot_number)) {
          categorySlots.splice(i, 1);
        }
      }
    }

    // ADMIN → USER sync. Content added on the admin side (extra content,
    // campaign bookings, ad requests, suggestions…) lives only in
    // studio_calendar, so without this the public booking calendar would
    // still offer those day's slots as free. Each such row is surfaced as a
    // synthetic booking that occupies a free slot, so both screens always
    // show the same 3-per-day picture.
    try {
      const adminRows = (await supabaseQuery(
        `studio_calendar?date=gte.${startDate}&date=lte.${endDate}&order=date.asc,created_at.asc`
      )).filter(r => r.source_type !== 'content_calendar' && r.booking_status !== 'empty');
      const takenByDate = {};
      bookings.forEach(b => {
        if (b.status === 'Rejected') return;
        (takenByDate[b.date] = takenByDate[b.date] || new Set()).add(b.slot_number);
      });
      adminRows.forEach(r => {
        const taken = (takenByDate[r.date] = takenByDate[r.date] || new Set());
        const free = categorySlots
          .filter(s => s.date === r.date && !taken.has(s.slot_number))
          .map(s => s.slot_number).sort((a, b) => b - a);
        const slotNumber = free.length ? free[0] : null;
        if (slotNumber !== null) taken.add(slotNumber);
        const fixed = getFixedWeeklySlotType(r);
        bookings.push({
          id: `studio-${r.id}`, synthetic: true, date: r.date,
          slot_number: slotNumber,
          category: (fixed && fixed.name) || r.department || r.format || 'Admin content',
          product_code: r.product_code || null,
          status: r.studio_status === 'Posted' ? 'Posted' : 'Approved',
          studio_status: r.studio_status, approval_status: r.approval_status,
          studio_slot_id: r.id, studio_slot_date: r.date,
          page_name: r.page_name, booking_note: r.booking_note || r.content_details || null,
          dm_rejection_reason: r.dm_rejection_reason,
          head_rejection_reason: r.head_rejection_reason, hold_reason: r.hold_reason
        });
      });
    } catch (e) { console.warn('Could not merge admin-side content:', e); }

    // A "Posted" badge here is the same claim the Studio tab makes, so it
    // has to meet the same bar: no evidence → it renders as pending, not as
    // published. Separate try so a failure only costs the badge, never the
    // calendar.
    try {
      await annotatePostedVerification(bookings, b => b.studio_slot_id);
    } catch (e) { console.warn('Could not verify posted claims:', e); }

    // Apply the fixed weekly rule (App Promotion Wed / Corporate Fri on slot 1)
    // at read time, so it holds even for slots stored as "Any Category".
    applyFixedWeeklyToSlots(categorySlots);

    return { themes, categorySlots, bookings };
  } catch (error) {
    console.error('getCalendarData error:', error);
    return { themes: [], categorySlots: [], bookings: [] };
  }
}

async function getThemeForDate(date) {
  try {
    const themes = await supabaseQuery(`theme_config?start_date=lte.${date}&end_date=gte.${date}`);
    return themes.length > 0 ? themes[0] : null;
  } catch (error) { return null; }
}

async function getCategorySlotsForDate(date) {
  try {
    return applyFixedWeeklyToSlots(
      await supabaseQuery(`category_slots?date=eq.${date}&order=slot_number.asc`));
  } catch (error) { return []; }
}

async function submitContentBooking(bookingData) {
  try {
    const existing = await supabaseQuery(
      `content_calendar?date=eq.${bookingData.date}&slot_number=eq.${bookingData.slotNumber}`
    );
    if (existing.some(b => b.status === 'Pending' || b.status === 'Approved')) {
      throw new Error('This slot is already booked');
    }
    await assertStudioDayHasRoom(bookingData.date);
    const themes = await supabaseQuery(`theme_config?start_date=lte.${bookingData.date}&end_date=gte.${bookingData.date}`);
    const themeName = themes.length > 0 ? themes[0].theme_name : 'Daily Post';

    const booking = {
      date: bookingData.date, slot_number: parseInt(bookingData.slotNumber),
      category: bookingData.category, product_code: bookingData.productCode,
      product_link: bookingData.productLink || '', status: 'Pending',
      submitted_by: bookingData.submittedBy || 'User', theme: themeName,
      page_name: bookingData.pageName || null,
      booking_note: bookingData.bookingNote || null
    };
    const result = await supabaseQuery('content_calendar', 'POST', booking);

    const noteDetails = bookingData.bookingNote ? `\n📝 Note: ${bookingData.bookingNote}` : '';
    await upsertStudioCalendarEntry({
      date: bookingData.date, source_type: 'content_calendar',
      source_id: result[0].id, product_code: bookingData.productCode,
      page_name: bookingData.pageName || null,
      format: 'Content Calendar - ' + themeName,
      content_details: `${themeName} - ${bookingData.category}${noteDetails}`,
      booking_note: bookingData.bookingNote || null,
      reference_links: bookingData.productLink || '',
      slot_type: 'content_calendar', booking_status: 'booked'
    });
    return { success: true, bookingId: result[0].id };
  } catch (error) { throw error; }
}

async function getAllContentBookings() {
  try {
    const bookings = await supabaseQuery('content_calendar?order=date.desc,slot_number.asc');
    return bookings.map(b => ({
      id: b.id, date: b.date, slotNumber: b.slot_number,
      category: b.category, productCode: b.product_code,
      productLink: b.product_link, status: b.status,
      submittedBy: b.submitted_by, theme: b.theme,
      pageName: b.page_name, scheduleDate: b.schedule_date,
      goLiveDate: b.go_live_date, reviewer: b.reviewer,
      rejectionReason: b.rejection_reason, createdAt: b.created_at
    }));
  } catch (error) { return []; }
}

async function updateContentBooking(id, updateData) {
  try {
    const data = { status: updateData.status, reviewer: updateData.reviewer, updated_at: new Date().toISOString() };
    if (updateData.productCode !== undefined) data.product_code = updateData.productCode;
    if (updateData.status === 'Approved') data.go_live_date = updateData.goLiveDate || null;
    else if (updateData.status === 'Rejected') data.rejection_reason = updateData.rejectionReason || '';

    await supabaseQuery(`content_calendar?id=eq.${id}`, 'PATCH', data);

    if (updateData.status === 'Approved') {
      const rows = await supabaseQuery(`content_calendar?id=eq.${id}`);
      if (rows.length) {
        const b = rows[0];
        await upsertStudioCalendarEntry({
          date: updateData.goLiveDate || b.date, source_type: 'content_calendar',
          source_id: b.id, product_code: b.product_code,
          page_name: b.page_name || null, format: 'Content Calendar',
          content_details: `${b.theme || ''} - ${b.category || ''}`.trim(),
          reference_links: b.product_link || '',
          slot_type: 'content_calendar', booking_status: 'booked'
        });
      }
    }
    return { success: true };
  } catch (error) { throw error; }
}

async function getAllThemes() {
  try { return await supabaseQuery('theme_config?order=start_date.desc'); }
  catch (error) { return []; }
}

async function addTheme(themeData) {
  try {
    const theme = {
      theme_name: themeData.themeName, start_date: themeData.startDate,
      end_date: themeData.endDate, slots_per_day: parseInt(themeData.slotsPerDay),
      theme_color: themeData.themeColor || '#422B73',
      is_seasonal: themeData.isSeasonal || false
    };
    const result = await supabaseQuery('theme_config', 'POST', theme);
    await generateCategorySlots(
      themeData.startDate, themeData.endDate, themeData.slotsPerDay,
      themeData.isSeasonal,
      // undefined (not false) when the caller doesn't say, so the old
      // seasonal-implies-open behaviour is what applies.
      themeData.openCategory === undefined ? undefined : themeData.openCategory
    );
    return { success: true, themeId: result[0].id };
  } catch (error) { throw error; }
}

// `openCategory` decides whether the generated slots are open ("Any Category",
// booker picks the product) or locked to a rotating product category.
//
// It used to be welded to `isSeasonal`, which forced the team to tick
// "Seasonal" on plain daily-posting themes just to get open slots — and that
// flag also paints the day pink as a season on the public calendar. The two
// are now separate switches. Left undefined it falls back to the old rule
// (seasonal ⇒ open), so every existing caller behaves exactly as before.
async function generateCategorySlots(startDate, endDate, slotsPerDay, isSeasonal = false, openCategory = undefined) {
  try {
    const start = new Date(startDate);
    const end = new Date(endDate);
    const slots = [];
    const useOpenSlots = openCategory === undefined ? !!isSeasonal : !!openCategory;
    const categoriesToUse = useOpenSlots ? [OPEN_CATEGORY] : [...CATEGORIES].sort(() => Math.random() - 0.5);
    let categoryIndex = 0;
    let currentDate = new Date(start);
    let weekNumber = Math.floor((currentDate.getDate() - 1) / 7) + 1;

    while (currentDate <= end) {
      const dateStr = currentDate.toISOString().split('T')[0];
      const monthYear = dateStr.substring(0, 7);
      if (!useOpenSlots && currentDate.getDay() === 0 && currentDate > start) {
        categoriesToUse.sort(() => Math.random() - 0.5);
        categoryIndex = 0;
        weekNumber++;
      }
      const perDay = dailyPostCapOverride(dateStr)
        ?? Math.min(parseInt(slotsPerDay), isSeasonal ? SEASONAL_POSTS_PER_DAY : DAILY_POSTS_PER_DAY);
      for (let slotNum = 1; slotNum <= perDay; slotNum++) {
        // Fixed weekly rule (App Promotion Wed / Corporate Fri) owns slot 1.
        const fixedCategory = fixedWeeklyCategoryForSlot(dateStr, slotNum);
        slots.push({
          date: dateStr, slot_number: slotNum,
          category: fixedCategory || categoriesToUse[categoryIndex % categoriesToUse.length],
          week_number: weekNumber, month_year: monthYear
        });
        categoryIndex++;
      }
      currentDate.setDate(currentDate.getDate() + 1);
    }
    if (slots.length > 0) await supabaseQuery('category_slots', 'POST', slots);
    return { success: true, slotsCreated: slots.length };
  } catch (error) { throw error; }
}

async function deleteTheme(themeId) {
  try {
    const themes = await supabaseQuery(`theme_config?id=eq.${themeId}`);
    if (themes.length === 0) throw new Error('Theme not found');
    const theme = themes[0];
    const slots = await supabaseQuery(`category_slots?date=gte.${theme.start_date}&date=lte.${theme.end_date}`);
    if (slots.length > 0) await supabaseQuery(`category_slots?date=gte.${theme.start_date}&date=lte.${theme.end_date}`, 'DELETE');
    await supabaseQuery(`theme_config?id=eq.${themeId}`, 'DELETE');
    return { success: true, slotsDeleted: slots.length };
  } catch (error) { throw error; }
}

async function refreshCategorySlotsForMonth(month, year) {
  try {
    const monthYear = `${year}-${String(month).padStart(2,'0')}`;
    const startDate = `${year}-${String(month).padStart(2,'0')}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${String(month).padStart(2,'0')}-${lastDay}`;

    // Whether a slot is open ("Any Category") isn't stored on theme_config, so
    // read it off the slots that exist before they're deleted. Without this, a
    // refresh would quietly convert open daily-posting slots into category-
    // locked ones.
    let existing = [];
    try {
      existing = await supabaseQuery(`category_slots?month_year=eq.${monthYear}&select=date,category`);
    } catch (e) { console.warn('Could not read existing slots before refresh:', e); }
    const openByDate = {};
    existing.forEach(s => { if (s.category === OPEN_CATEGORY) openByDate[s.date] = true; });

    await supabaseQuery(`category_slots?month_year=eq.${monthYear}`, 'DELETE');
    const themes = await supabaseQuery(`theme_config?start_date=lte.${endDate}&end_date=gte.${startDate}`);
    for (const theme of themes) {
      const ts = theme.start_date > startDate ? theme.start_date : startDate;
      const te = theme.end_date < endDate ? theme.end_date : endDate;
      const wasOpen = Object.keys(openByDate).some(d => d >= ts && d <= te);
      await generateCategorySlots(ts, te, theme.slots_per_day, theme.is_seasonal,
                                  wasOpen ? true : undefined);
    }
    return { success: true };
  } catch (error) { throw error; }
}

// ═══════════════════════════════════════════════════════════════
// AD REQUESTS API — fixed monthly ad-creative request quota, synced
// into the shared studio_calendar production pipeline (source_type='ad_request')
// ═══════════════════════════════════════════════════════════════

// Recurring monthly slate. Quota is a soft target shown in the UI — submitting
// beyond it is still allowed, it just stops showing as "needed".
const AD_REQUEST_CATEGORIES = [
  { group: 'Persona Based',   category: 'Girlfriend to Boyfriend',    quota: 2 },
  { group: 'Persona Based',   category: 'Boyfriend to Girlfriend',    quota: 2 },
  { group: 'Diaspora',        category: 'Diaspora to Home',           quota: 2 },
  { group: 'Occasion Based',  category: 'Birthday - General',         quota: 2 },
  { group: 'Occasion Based',  category: 'Anniversary - General',      quota: 2 },
  { group: 'Occasion Based',  category: 'Romantic Partner Birthday',  quota: 2 },
  { group: 'Occasion Based',  category: 'Parents Birthday',           quota: 2 },
  { group: 'Occasion Based',  category: 'Kids Birthday',              quota: 2 },
  { group: 'Gifting',         category: 'General Gifting',            quota: 2 },
  { group: 'Ecommerce',       category: 'General Ecommerce',          quota: 2 },
  { group: 'Corporate',       category: 'Corporate',                  quota: 2 },
  { group: 'Global Shop',     category: 'Global Shop',                quota: 1 },
  { group: 'Service Central', category: 'Service Central',            quota: 1 }
];

function getNextMonthYear() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function monthYearLabel(monthYear) {
  const [y, m] = monthYear.split('-').map(Number);
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  return `${months[m - 1]} ${y}`;
}

function shiftMonthYear(monthYear, delta) {
  const [y, m] = monthYear.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// First/last calendar day of a 'YYYY-MM' string, for constraining a date picker
// to the month a request board is currently showing.
function monthYearRange(monthYear) {
  const [y, m] = monthYear.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return { min: `${monthYear}-01`, max: `${monthYear}-${String(lastDay).padStart(2, '0')}` };
}

async function getAdRequestsForMonth(monthYear) {
  const requests = await supabaseQuery(`ad_requests?month_year=eq.${monthYear}&order=created_at.asc`);
  if (requests.length === 0) return requests;

  const ids = requests.map(r => r.id);
  // `studio_slot_id:id` is aliased deliberately: spreading the studio row
  // over the request below would otherwise overwrite the ad_request's own id
  // and every chip would open the wrong record.
  const studioRows = await supabaseQuery(
    `studio_calendar?source_type=eq.ad_request&source_id=in.(${ids.join(',')})` +
    // `studio_slot_date:date` is aliased for the same reason as the id above:
    // ad_requests rows have their own date columns that must not be clobbered.
    `&select=source_id,studio_slot_id:id,studio_slot_date:date,studio_status,content_link,dm_rejection_reason,head_rejection_reason,hold_reason`
  );
  const byId = {};
  studioRows.forEach(s => { byId[s.source_id] = s; });

  const merged = requests.map(r => ({ ...r, ...(byId[r.id] || {}) }));
  // Same bar as the Studio tab: a Posted chip must be able to prove it.
  try {
    await annotatePostedVerification(merged, r => r.studio_slot_id);
  } catch (e) { console.warn('Could not verify posted claims:', e); }
  return merged;
}

async function submitAdRequest(data) {
  const payload = {
    month_year: data.monthYear,
    category_group: data.categoryGroup,
    category: data.category,
    angle: data.angle || '',
    message: data.message || '',
    reference_link: data.referenceLink || '',
    submitted_by: data.submittedBy || 'Marketing',
    status: 'Received',
    go_live_date: data.goLiveDate || null
  };
  await assertStudioDayHasRoom(data.goLiveDate || `${data.monthYear}-01`);
  const result = await supabaseQuery('ad_requests', 'POST', payload);
  const saved = result[0];

  await upsertStudioCalendarEntry({
    date: data.goLiveDate || `${data.monthYear}-01`,
    department: data.category,
    source_type: 'ad_request',
    source_id: saved.id,
    product_code: null,
    page_name: null,
    format: `Ad Request - ${data.categoryGroup}`,
    content_details: `${data.category}${data.angle ? ' — ' + data.angle : ''}${data.message ? '\n\n' + data.message : ''}`,
    reference_links: data.referenceLink || '',
    slot_type: 'content_calendar',
    booking_status: 'booked'
  });

  return { success: true, id: saved.id };
}

// ═══════════════════════════════════════════════════════════════
// HOT PRODUCTS API  (weekly suggestion board)
//   Research pastes ~5 product links per week. Product dept lists each on
//   Kapruka and pastes the Kapruka link — a Kapruka link means "listed".
//   Rows: week_start (Monday) · product_link · listed · kapruka_link
// ═══════════════════════════════════════════════════════════════

// Soft target: how many products research aims to suggest each week.
const WEEKLY_TARGET = 5;

// A "week" is identified by the date of its Monday, as 'YYYY-MM-DD', so every
// product in the same week shares one comparable value.
function mondayOf(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay();                  // 0 = Sun … 6 = Sat
  d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
  return d;
}

function currentWeekStart() {
  const d = mondayOf(new Date());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

// Human label for a week, e.g. "Jun 22 – 28, 2026".
function weekLabel(weekStart) {
  const start = new Date(weekStart + 'T00:00:00');
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const mon = (d) => d.toLocaleDateString('en-US', { month: 'short' });
  const sameMonth = start.getMonth() === end.getMonth();
  const right = sameMonth ? `${end.getDate()}` : `${mon(end)} ${end.getDate()}`;
  return `${mon(start)} ${start.getDate()} – ${right}, ${end.getFullYear()}`;
}

// Pull a readable name out of a product URL's last path segment.
function productNameFromLink(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean);
    const slug = parts[parts.length - 1] || new URL(url).hostname;
    return slug.replace(/[-_]/g, ' ').replace(/\.html?$/i, '').slice(0, 70);
  } catch {
    return url;
  }
}

// Every suggestion, newest week first (then oldest-added first within a week).
async function getAllHotProducts() {
  return await supabaseQuery('hot_products?order=week_start.desc,created_at.asc');
}

// Add a weekly suggestion. Accepts { product_link } or { productLink };
// week_start defaults to the current week's Monday.
async function addHotProduct(productData) {
  const data = {
    week_start: productData.week_start || productData.weekStart || currentWeekStart(),
    product_link: productData.product_link || productData.productLink,
    listed: false,
    kapruka_link: null,
    hot_status: 'new'          // scored by the evaluator right after adding
  };
  const result = await supabaseQuery('hot_products', 'POST', data);
  return result[0];
}

// Patch a row. Accepts snake_case (listed, kapruka_link) or camelCase
// (kaprukaLink). Passing a kapruka_link auto-marks the product as listed.
// Also passes through the match columns (filled by the match service).
const HOT_PRICE_FIELDS = [
  'suggested_title', 'kapruka_title', 'match_rate', 'compared_at',
  // Hot-product evaluator (sql/hot_products_evaluator.sql)
  'hot_status', 'eval_score', 'eval_scores', 'eval_reasons', 'eval_summary',
  'eval_ordinary', 'eval_overridden', 'image_url', 'sourcing_hint',
  'suggested_price', 'evaluated_at', 'decided_at',
];

// ── Hot product evaluator ────────────────────────────────────────────────
// A suggestion is scored 0–100 on five criteria. Score >= HOT_REVIEW_THRESHOLD
// goes to the review queue; a person then approves it to "hot". Weights must
// match functions/api/evaluate-hot-product.js.
const HOT_REVIEW_THRESHOLD = 70;
const HOT_CRITERIA = [
  { key: 'problem',    label: 'Solves a problem',  weight: 20 },
  { key: 'unique',     label: 'Unique',            weight: 20 },
  { key: 'innovative', label: 'Innovative',        weight: 15 },
  { key: 'wow',        label: 'Wow / demo-able',   weight: 20 },
  { key: 'novelty',    label: 'Fun / novelty gift', weight: 20 },
  { key: 'sourceable', label: 'Sourceable in SL',  weight: 5 },
];
const HOT_ORDINARY_CAP = 49;

function hotScoreFrom(scores, ordinary) {
  let t = 0;
  for (const c of HOT_CRITERIA) t += (Math.max(0, Math.min(10, Number(scores?.[c.key]) || 0)) / 10) * c.weight;
  t = Math.round(t);
  return ordinary ? Math.min(t, HOT_ORDINARY_CAP) : t;
}

// Where a freshly scored product goes.
function hotStatusForScore(score) {
  return score >= HOT_REVIEW_THRESHOLD ? 'review' : 'not_hot';
}

// Ask the evaluator to read + score a link. Throws with the server's message.
async function evaluateHotProductLink(url) {
  const res = await fetch('/api/evaluate-hot-product', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) throw new Error(data.error || `Evaluator error (${res.status})`);
  return data;
}

// Score one stored row and save the result. Returns the patch that was saved.
// Pass `status` to file the row there whatever it scores (an approved scout idea).
async function evaluateAndSaveHotProduct(row, { status = null } = {}) {
  const r = await evaluateHotProductLink(row.product_link);
  const patch = {
    suggested_title: r.product_name,
    image_url: r.image_url || row.image_url || null,   // never wipe an image we already have
    eval_score: r.score,
    eval_scores: r.scores,
    eval_reasons: r.reasons,
    eval_summary: (r.confidence === 'low' ? '[Page not readable, rough guess] ' : '') + r.summary,
    eval_ordinary: r.ordinary,
    eval_overridden: false,
    sourcing_hint: r.sourcing_hint,
    suggested_price: r.est_price_lkr ?? row.suggested_price ?? null,
    evaluated_at: new Date().toISOString(),
    hot_status: status || hotStatusForScore(r.score),
  };
  await updateHotProduct(row.id, patch);
  return patch;
}

// Ask the model for NEW product ideas to go and find (no links, not verified).
async function suggestHotProductIdeas({ have, liked, avoid, focus, count }) {
  const res = await fetch('/api/suggest-hot-products', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ have, liked, avoid, focus, count }),
  });
  let data = {};
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) throw new Error(data.error || `Ideas error (${res.status})`);
  return data.ideas || [];
}

async function updateHotProduct(productId, updateData) {
  const data = {};
  if (updateData.listed !== undefined) data.listed = updateData.listed;
  if (updateData.kapruka_link !== undefined) data.kapruka_link = updateData.kapruka_link || null;
  else if (updateData.kaprukaLink !== undefined) data.kapruka_link = updateData.kaprukaLink || null;
  for (const f of HOT_PRICE_FIELDS) {
    if (updateData[f] !== undefined) data[f] = updateData[f];
  }
  await supabaseQuery(`hot_products?id=eq.${productId}`, 'PATCH', data);
  return { success: true };
}

// ── Hot Products match service (standalone src/hot-server.js, deployed on Render) ──
// Separate from the Price Checker server. Override before this script loads by
// setting window.PRICE_API_BASE (e.g. http://localhost:3100 in local dev).
window.PRICE_API_BASE = window.PRICE_API_BASE || 'https://kapruka-price-tools-1.onrender.com';

async function priceServiceCall(path, body) {
  const res = await fetch(`${window.PRICE_API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `Match service error (${res.status})`;
    try { const j = await res.json(); if (j.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  return res.json();
}

// Compare suggested vs Kapruka → { suggestedTitle, kaprukaTitle, matchRate, isSameProduct }.
async function compareHotProduct(suggestedUrl, kaprukaUrl) {
  return priceServiceCall('/api/hot-products/compare', { suggestedUrl, kaprukaUrl });
}

async function deleteHotProduct(id) {
  await supabaseQuery(`hot_products?id=eq.${id}`, 'DELETE');
  return { success: true };
}

// ── Partner leads: shops the scout discovered, to approach as partners ──
// Needs sql/scout_partner_leads.sql to have been run once in Supabase.
async function getPartnerLeads() {
  return await supabaseQuery('scout_partner_leads?order=created_at.desc');
}
async function updatePartnerLead(id, patch) {
  const data = {};
  for (const k of ['status', 'contact_phone', 'contact_email', 'notes']) if (patch[k] !== undefined) data[k] = patch[k];
  data.updated_at = new Date().toISOString();
  await supabaseQuery(`scout_partner_leads?id=eq.${id}`, 'PATCH', data);
  return { success: true };
}
async function deletePartnerLead(id) {
  await supabaseQuery(`scout_partner_leads?id=eq.${id}`, 'DELETE');
  return { success: true };
}

// ═══════════════════════════════════════════════════════════════
// PRODUCT PERFORMANCE API
// ═══════════════════════════════════════════════════════════════

async function searchProductPerformance(keyword, startDate, endDate) {
  try {
    let url = `${SUPABASE_URL}/rest/v1/meta_ads_performance?`;
    if (startDate && endDate) url += `date=gte.${startDate}&date=lte.${endDate}&`;
    url += `order=date.desc`;

    const response = await fetch(url, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` }
    });
    if (!response.ok) throw new Error(`API Error: ${response.status}`);

    const allData = await response.json();
    const keywordLower = keyword.toLowerCase();
    const results = allData.filter(row =>
      (row.campaign_name && row.campaign_name.toLowerCase().includes(keywordLower)) ||
      (row.adset_name && row.adset_name.toLowerCase().includes(keywordLower)) ||
      (row.ad_name && row.ad_name.toLowerCase().includes(keywordLower))
    );

    if (results.length === 0) return { level: 'none', data: [], aggregated: [] };

    const uniqueAccounts = [...new Set(results.map(r => r.ad_account_id).filter(Boolean))];
    let aggregationLevel = 'ad';
    let dataToAggregate = results;
    let groupBy = 'ad_name';

    if (uniqueAccounts.length === 1) { aggregationLevel = 'account'; groupBy = 'ad_account_id'; }
    else {
      const campaignMatches = results.filter(r => r.campaign_name && r.campaign_name.toLowerCase().includes(keywordLower));
      if (campaignMatches.length > 0) { aggregationLevel = 'campaign'; dataToAggregate = campaignMatches; groupBy = 'campaign_name'; }
      else {
        const adsetMatches = results.filter(r => r.adset_name && r.adset_name.toLowerCase().includes(keywordLower));
        if (adsetMatches.length > 0) { aggregationLevel = 'adset'; dataToAggregate = adsetMatches; groupBy = 'adset_name'; }
        else {
          const adMatches = results.filter(r => r.ad_name && r.ad_name.toLowerCase().includes(keywordLower));
          if (adMatches.length > 0) { dataToAggregate = adMatches; groupBy = 'ad_name'; }
        }
      }
    }

    const grouped = {};
    dataToAggregate.forEach(row => {
      const key = row[groupBy] || 'Unknown';
      if (!grouped[key]) {
        grouped[key] = {
          name: key, campaign_name: row.campaign_name || 'N/A',
          adset_name: row.adset_name || 'N/A', ad_name: row.ad_name || 'N/A',
          objective: row.objective || 'N/A', amount_spent: 0, reach: 0,
          impression: 0, clicks: 0, results: 0, direct_orders: 0, dates: [],
          ad_account_id: row.ad_account_id || 'N/A'
        };
      }
      grouped[key].amount_spent += parseFloat(row.amount_spent || 0);
      grouped[key].reach += parseInt(row.reach || 0);
      grouped[key].impression += parseInt(row.impression || 0);
      grouped[key].clicks += parseInt(row.clicks || 0);
      grouped[key].results += parseInt(row.results || 0);
      grouped[key].direct_orders += parseInt(row.if_direct_orders || 0);
      grouped[key].dates.push(row.date);
    });

    const aggregated = Object.values(grouped).map(item => {
      const sortedDates = item.dates.sort();
      return {
        ...item,
        cpc: item.clicks > 0 ? (item.amount_spent / item.clicks).toFixed(2) : 0,
        cpm: item.impression > 0 ? ((item.amount_spent / item.impression) * 1000).toFixed(2) : 0,
        ctr: item.impression > 0 ? ((item.clicks / item.impression) * 100).toFixed(2) : 0,
        conversionRate: item.clicks > 0 ? ((item.direct_orders / item.clicks) * 100).toFixed(2) : 0,
        dateRange: sortedDates.length > 0 ? `${sortedDates[0]} to ${sortedDates[sortedDates.length-1]}` : 'N/A',
        dayCount: new Set(item.dates).size
      };
    });

    return { level: aggregationLevel, data: results, aggregated, totalRecords: results.length };
  } catch (error) { throw error; }
}

// The experiment_campaigns helpers (getExperimentCampaigns /
// getAllExperimentCampaigns) were removed with experiments-dashboard.html, their
// only caller. The Supabase table itself is left intact and untouched.

console.log('✅ Supabase API v2 loaded — unified status sync active');
