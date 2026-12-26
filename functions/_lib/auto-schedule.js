// Posting pool: the user gives a date range, this picks the time and hashtags.
// Learning = recalculated from facebook_post_performance on every pick, which
// the Meta sync refreshes every 6 hours. Most picks use the best-scoring slot;
// EXPLORE_RATE of them test the least-tried one so the data keeps improving.

const SLOT_HOURS = [10, 12, 15, 18, 21]; // same order as the calendar's slots
export const EXPLORE_RATE = 0.2;
const LK_MS = 330 * 60000;
const LEAD_MS = 30 * 60000; // the posting script runs every 10 minutes
const MIN_AGE_MS = 3 * 86400000;

const median = list => {
  const s = [...list].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
const value = r => (r.platform === 'instagram' ? r.reach : r.impressions);

// Each post's result relative to its platform's typical post, so Facebook
// views and Instagram reach can be compared.
function relativeResults(history, now) {
  const usable = history.filter(r => value(r) != null && now - Date.parse(r.created_time) >= MIN_AGE_MS);
  const typical = {};
  for (const p of ['facebook', 'instagram']) typical[p] = median(usable.filter(r => r.platform === p).map(value));
  return usable.filter(r => typical[r.platform] > 0)
    .map(r => ({ ...r, result: value(r) / typical[r.platform] }));
}

function slotOf(iso) {
  const d = new Date(Date.parse(iso) + LK_MS);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return SLOT_HOURS.reduce((best, x, i) => (Math.abs(x - h) < Math.abs(SLOT_HOURS[best] - h) ? i : best), 0);
}

export function datesBetween(from, to) {
  const out = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z') && out.length < 62; t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

const FORMATS = { image: ['photo', 'album', 'feed'], video: ['video', 'reels'] };
const RECENT_MS = 45 * 86400000; // recent posts count twice: habits change
const PRIOR = 20; // a time or day with few posts is pulled towards "typical"
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const weekdayOf = date => new Date(date + 'T00:00:00Z').getUTCDay();
const group = list => ({ count: list.length, score: (list.length * median(list) + PRIOR) / (list.length + PRIOR) });

// What past posts of one platform (and format, if there are enough) say about
// each time slot and weekday.
function learnedFrom(history, now, platform, format) {
  let posts = relativeResults(history, now).filter(r => !platform || r.platform === platform);
  const same = posts.filter(r => FORMATS[format]?.includes(r.post_type));
  if (same.length >= 40) posts = same;
  const weighted = posts.flatMap(r => {
    const p = { slot: slotOf(r.created_time), result: r.result,
      day: new Date(Date.parse(r.created_time) + LK_MS).getUTCDay() };
    return now - Date.parse(r.created_time) <= RECENT_MS ? [p, p] : [p];
  });
  return {
    posts: posts.length,
    slots: SLOT_HOURS.map((_, i) => group(weighted.filter(p => p.slot === i).map(p => p.result))),
    days: WEEKDAYS.map((_, d) => group(weighted.filter(p => p.day === d).map(p => p.result))),
  };
}

// availabilityFor(date) -> the calendar's slotAvailability result.
// Factors: platform, image or video, time of day, weekday, recent results, and
// how full the day already is. Returns { date, slotIndex, testing } or null.
export function pickTime({ history, from, to, availabilityFor, now, platform, format, random = Math.random }) {
  const learned = learnedFrom(history, now, platform, format);

  const free = [];
  for (const date of datesBetween(from, to)) {
    const day = availabilityFor(date);
    for (const slot of day.slots) {
      const at = Date.parse(`${date}T${SLOT_HOURS[slot.index]}:00:00Z`) - LK_MS;
      if (slot.available && at - now > LEAD_MS) free.push({ date, slotIndex: slot.index, busy: day.occupiedCount });
    }
  }
  if (!free.length) return null;

  const testing = random() < EXPLORE_RATE;
  const rank = testing
    ? c => -learned.slots[c.slotIndex].count
    : c => learned.slots[c.slotIndex].score * learned.days[weekdayOf(c.date)].score * (1 - 0.05 * c.busy);
  free.sort((a, b) => rank(b) - rank(a) || a.date.localeCompare(b.date));
  return { date: free[0].date, slotIndex: free[0].slotIndex, testing };
}

// What the learner currently believes, for the panel on the portal.
export function learningSummary(history, now) {
  const platforms = ['facebook', 'instagram'].map(platform => {
    const l = learnedFrom(history, now, platform);
    const rank = (list, names) => list.map((g, i) => ({ name: names[i], posts: g.count, vsTypical: Math.round((g.score - 1) * 100) }))
      .filter(g => g.posts > 0).sort((a, b) => b.vsTypical - a.vsTypical);
    return { platform, posts: l.posts,
      times: rank(l.slots, ['10 AM', '12 PM', '3 PM', '6 PM', '9 PM']),
      days: rank(l.days, WEEKDAYS) };
  });
  const newest = history.reduce((m, r) => Math.max(m, Date.parse(r.synced_at || r.created_time) || 0), 0);
  return { platforms, hashtags: provenHashtags(history, now).slice(0, 12),
    lastSync: newest ? new Date(newest).toISOString() : null,
    stale: !newest || now - newest > 24 * 3600000 };
}

// Hashtags that past posts with above-typical results used.
export function provenHashtags(history, now) {
  const byTag = {};
  for (const post of relativeResults(history, now)) {
    for (const tag of new Set(String(post.message || '').match(/#[\p{L}\p{N}_]+/gu) || [])) {
      (byTag[tag] ||= []).push(post.result);
    }
  }
  return Object.entries(byTag)
    .filter(([, list]) => list.length >= 3)
    .map(([tag, list]) => ({ tag, score: median(list), posts: list.length }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 60);
}

// Opening lines of the past posts that did best and worst, for the copywriter.
export function pastOpeners(history, now) {
  const lines = relativeResults(history, now)
    .map(p => ({ line: String(p.message || '').split('\n')[0].slice(0, 120), result: p.result }))
    .filter(p => p.line.length > 15)
    .sort((a, b) => b.result - a.result);
  const unique = [...new Map(lines.map(p => [p.line, p])).values()];
  return { best: unique.slice(0, 15).map(p => p.line), worst: unique.slice(-8).map(p => p.line) };
}

// Returns a hashtag line, or '' if the model is unavailable (the posting
// script then adds its own, as it does today).
export async function writeHashtags(env, caption, proven) {
  if (!env.OPENAI_API_KEY) return '';
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({
        model: env.OPENAI_MODEL || 'gpt-4o',
        messages: [{ role: 'user', content: `Write 12 hashtags for this Sri Lankan online-shop post.
Caption: ${caption}
Hashtags that did well on past posts (tag, result vs typical post): ${proven.map(p => `${p.tag} ${p.score.toFixed(2)}`).join(', ') || 'none yet'}
Reuse up to 8 of them, only where they fit this product. Fill the rest with new relevant ones to test.
Return only the hashtags on one line.` }],
        temperature: 0.7,
      }),
    });
    const body = await res.json();
    if (!res.ok) return '';
    return (body.choices?.[0]?.message?.content?.match(/#[\p{L}\p{N}_]+/gu) || []).slice(0, 15).join(' ');
  } catch (e) {
    return '';
  }
}
