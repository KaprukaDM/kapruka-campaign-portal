// Reach estimate for the Posting Calendar: what similar past posts got.
// rows = facebook_post_performance. Facebook is measured in views (its reach
// column is mostly zero), Instagram in reach. Matches format, then time of day
// (Sri Lanka time) when there are enough posts near that slot.
(function (root) {
  const SLOTS = [10, 12, 15, 18, 21];
  const MIN_POSTS = 20;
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

  function estimateReach(rows, { platform, isVideo, slotHour, now }) {
    const types = TYPES[platform][isVideo ? 'video' : 'image'];
    const metric = platform === 'facebook' ? 'impressions' : 'reach';
    const posts = rows
      .filter(r => r.platform === platform && types.includes(r.post_type) && r[metric] != null
        && now - Date.parse(r.created_time) >= MIN_AGE_MS)
      .map(r => ({ value: r[metric], slot: nearestSlot(r.created_time) }));
    if (posts.length < MIN_POSTS) return null;

    const near = posts.filter(p => p.slot === slotHour);
    const usedSlot = near.length >= MIN_POSTS;
    const values = sortedValues(usedSlot ? near : posts);

    let bestHour = null, bestMid = -1;
    for (const h of SLOTS) {
      const v = sortedValues(posts.filter(p => p.slot === h));
      if (v.length >= MIN_POSTS && at(v, 0.5) > bestMid) { bestHour = h; bestMid = at(v, 0.5); }
    }
    return { low: at(values, 0.25), mid: at(values, 0.5), high: at(values, 0.75),
      count: values.length, usedSlot, bestHour };
  }

  root.estimateReach = estimateReach;
})(typeof window === 'undefined' ? globalThis : window);
