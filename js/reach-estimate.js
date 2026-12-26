// Reach estimate for the Posting Calendar: what similar past posts got.
// rows = facebook_post_performance. Facebook is measured in views (its reach
// column is mostly zero), Instagram in reach. Uses the RECENT newest posts of
// the same format: in a backtest that was closer than matching time of day or
// product type. Time of day is only used to name the best slot.
(function (root) {
  const SLOTS = [10, 12, 15, 18, 21];
  const MIN_POSTS = 20;
  const RECENT = 20;
  const MIN_AGE_MS = 3 * 86400000; // newer posts are still collecting views
  const TYPES = { facebook: { image: ['photo', 'album'], video: ['video'] },
                  instagram: { image: ['feed'], video: ['reels'] } };

  // Nearest slot to the post's Sri Lanka publish time (UTC+5:30).
  function nearestSlot(iso) {
    const d = new Date(Date.parse(iso) + 330 * 60000);
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    return SLOTS.reduce((a, b) => (Math.abs(b - h) < Math.abs(a - h) ? b : a));
  }
  const at = (sorted, q) => sorted[Math.round((sorted.length - 1) * q)];
  const sortedValues = list => list.map(p => p.value).sort((a, b) => a - b);

  function baseEstimate(rows, { platform, isVideo, now }) {
    const types = TYPES[platform][isVideo ? 'video' : 'image'];
    const metric = platform === 'facebook' ? 'impressions' : 'reach';
    const posts = rows
      .filter(r => r.platform === platform && types.includes(r.post_type) && r[metric] != null
        && now - Date.parse(r.created_time) >= MIN_AGE_MS)
      .sort((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time))
      .map(r => ({ value: r[metric], slot: nearestSlot(r.created_time) }));
    if (posts.length < MIN_POSTS) return null;

    const values = sortedValues(posts.slice(0, RECENT));

    let bestHour = null, bestMid = -1;
    for (const h of SLOTS) {
      const v = sortedValues(posts.filter(p => p.slot === h));
      if (v.length >= MIN_POSTS && at(v, 0.5) > bestMid) { bestHour = h; bestMid = at(v, 0.5); }
    }
    // Low to high covers the middle 80% of those posts.
    return { low: at(values, 0.1), mid: at(values, 0.5), high: at(values, 0.9),
      count: values.length, bestHour };
  }

  // Estimated against real: each recent post is re-estimated using only what
  // was known when it went out. If scaling by the last 10 misses would have
  // been closer, that correction is applied to new estimates.
  const middle = list => at([...list].sort((a, b) => a - b), 0.5);
  function trackRecord(rows, { platform, isVideo, now }) {
    const types = TYPES[platform][isVideo ? 'video' : 'image'];
    const metric = platform === 'facebook' ? 'impressions' : 'reach';
    const scored = rows
      .filter(r => r.platform === platform && types.includes(r.post_type) && r[metric] > 0
        && now - Date.parse(r.created_time) >= MIN_AGE_MS)
      .sort((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time))
      .slice(0, 70)
      .map(r => {
        const t = Date.parse(r.created_time);
        const e = baseEstimate(rows, { platform, isVideo, now: t });
        return e && { t, estimated: e.mid, real: r[metric], caption: String(r.message || '').split('\n')[0] };
      })
      .filter(Boolean)
      .reverse(); // oldest first
    if (!scored.length) return null;
    const factorFrom = list => (list.length >= 10 ? middle(list.slice(-10).map(x => x.real / x.estimated)) : 1);
    const plain = [], corrected = [];
    scored.forEach((s, i) => {
      const known = scored.slice(0, i).filter(x => x.t <= s.t - MIN_AGE_MS);
      if (known.length < 10) return;
      plain.push(Math.abs(s.real - s.estimated) / s.real);
      corrected.push(Math.abs(s.real - s.estimated * factorFrom(known)) / s.real);
    });
    const helps = plain.length >= 10 && middle(corrected) < middle(plain);
    return {
      factor: helps ? factorFrom(scored) : 1,
      typicalMiss: plain.length ? Math.round(100 * middle(helps ? corrected : plain)) : null,
      corrected: helps,
      recent: scored.slice(-5).reverse(),
    };
  }

  function estimateReach(rows, options) {
    const e = baseEstimate(rows, options);
    if (!e) return null;
    const { factor } = trackRecord(rows, options) || { factor: 1 };
    const scale = v => Math.round(v * factor);
    return { ...e, low: scale(e.low), mid: scale(e.mid), high: scale(e.high) };
  }

  root.trackRecord = trackRecord;

  // Checklist score for a caption, updated as the user types. It measures good
  // habits, not predicted views.
  function scoreCaption(text) {
    const body = String(text || '').trim();
    // No score for nothing, or for the studio's notes to the designer.
    if (!body) return { score: null, fixes: [], why: 'Write a caption to get a score.' };
    if (/product\s*id|make sure|strictly|guideline|\d\s*px\b/i.test(body)) {
      return { score: null, fixes: [], why: 'This is design notes, not a caption. Replace it, or use Copywriter.' };
    }
    const first = body.split('\n')[0] || '';
    const checks = [
      [25, first.length >= 15 && first.length <= 90, 'Open with one short line (15 to 90 characters)'],
      [20, /\b(order|shop|send|buy|get|book|whatsapp|tap|click|comment|save|share)\b/i.test(body), 'Ask for an action: order, send, comment or save'],
      [15, (body.match(/#[\p{L}\p{N}_]+/gu) || []).length >= 3, 'Add 3 or more hashtags (the pool adds them for you)'],
      [15, /\p{Extended_Pictographic}/u.test(body), 'Add an emoji or two'],
      [15, body.length >= 40 && body.length <= 500, 'Keep the caption between 40 and 500 characters'],
      [10, !/(.)\1{5,}/u.test(body), 'Remove long runs of repeated characters'],
    ];
    return { score: checks.reduce((n, c) => n + (c[1] ? c[0] : 0), 0), fixes: checks.filter(c => !c[1]).map(c => c[2]) };
  }

  root.scoreCaption = scoreCaption;
  root.estimateReach = estimateReach;
})(typeof window === 'undefined' ? globalThis : window);
