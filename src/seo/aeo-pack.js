// G-05 GBP-first AEO measurement pack (Dec 27, 2026): the pure engine behind ai/aeo-pack.
//
// Why this shape: the generic "AI visibility" score blends engines that share only ~8% of
// their citations into one number nobody can act on. The evidence says local AI answers are
// built from the Google Business Profile first — GBP is 28.6% of ~2M AI local citations, the
// #1 source (BrightLocal AI visibility study, Aug 2026) — and Google itself measures AI
// visibility in Search Console's generative-AI report (Search Central guide, Jul 10, 2026).
// So this pack reports FOUR pillars, each from its own first-party source, and never blends
// them into a single score:
//   1. GBP completeness      — our GBP rubric over the latest profile snapshot.
//   2. Review velocity       — the reviews table (rate, reply rate, pace, 4.5-star floor).
//   3. Citation consistency  — the latest listing check + the directory tracker.
//   4. GSC generative AI     — an imported Search Console generative-AI pull (the shape
//                              scripts/gsc-generative-ai.mjs emits), stored per project.
// A pillar with no data is 'unmeasured' with the action that measures it — never a zero,
// never an estimate. Pure: every input is passed in, `now` is injectable for tests.

const DAY = 86400000;
const ts = (v) => {
  if (v == null) return null;
  const d = v instanceof Date ? v : new Date(String(v).replace(' ', 'T').replace(/ ?\+00:00$/, 'Z'));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
};
const round1 = (n) => (n == null ? null : Math.round(n * 10) / 10);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

// ---------- Pillar 2: review velocity ----------
// Thresholds: BrightLocal LCRS 2026 — 68% of consumers require >= 4.0 stars, 31% require
// >= 4.5. Pace target: at least one new review a week (>= 4 in 28 days) reads as a live
// business; the GBP audit's own velocity check wants 8 in 8 weeks, the same pace.
export const REVIEW_RATING_FLOOR = 4.5;
export const REVIEW_PACE_28D = 4;

export function reviewVelocity(reviews, now = Date.now()) {
  const rows = Array.isArray(reviews) ? reviews : [];
  if (!rows.length) return { status: 'unmeasured', total: 0, detail: 'no reviews fetched yet' };
  const inWindow = (days) => rows.filter((r) => { const t = ts(r.review_time ?? r.timestamp ?? r.when); return t != null && now - t <= days * DAY && t <= now; }).length;
  const last28 = inWindow(28);
  const prev28 = rows.filter((r) => { const t = ts(r.review_time ?? r.timestamp ?? r.when); return t != null && now - t > 28 * DAY && now - t <= 56 * DAY; }).length;
  const rated = rows.filter((r) => r.rating != null);
  const avgRating = rated.length ? Math.round((rated.reduce((s, r) => s + Number(r.rating), 0) / rated.length) * 100) / 100 : null;
  const answered = rows.filter((r) => r.owner_answer || r.replied).length;
  const alerts = [];
  if (avgRating != null && avgRating < REVIEW_RATING_FLOOR) alerts.push(`Average rating ${avgRating} is under the ${REVIEW_RATING_FLOOR}-star floor 31% of consumers require (BrightLocal LCRS 2026).`);
  if (last28 < REVIEW_PACE_28D) alerts.push(`Review pace is ${last28} in 28 days — under one a week. Ask every finished customer, one at a time, personalized to the job.`);
  return {
    status: 'measured', total: rows.length, last28, prev28, delta28: last28 - prev28,
    perWeek28: round1(last28 / 4), avgRating, replyRate: pct(answered, rows.length), answered,
    alerts,
  };
}

// ---------- Pillar 3: citation consistency ----------
export function citationConsistency({ listingSummary = null, tracker = null } = {}) {
  const s = listingSummary || {};
  const checked = Number(s.checked) || 0;
  const found = Number(s.found) || 0;
  const match = Number(s.match) || 0;
  const mismatch = Number(s.mismatch) || 0;
  const hasCheck = checked > 0;
  const hasTracker = tracker && Number(tracker.tracked) > 0;
  if (!hasCheck && !hasTracker) return { status: 'unmeasured', detail: 'no listing check run and no citation targets tracked yet' };
  return {
    status: 'measured',
    checked: hasCheck ? checked : null, found: hasCheck ? found : null,
    match: hasCheck ? match : null, mismatch: hasCheck ? mismatch : null,
    coveragePct: hasCheck ? pct(found, checked) : null,
    consistentPct: hasCheck && found ? pct(match, found) : null,
    tracked: hasTracker ? Number(tracker.tracked) : 0,
    live: hasTracker ? Number(tracker.live) || 0 : 0,
    alerts: mismatch > 0 ? [`${mismatch} listing(s) show a wrong phone or a name variant — fix those first; inconsistent NAP is what AI answers inherit.`] : [],
  };
}

// ---------- Pillar 4: Search Console generative AI ----------
// Accepts the output of the fleet's GSC generative-AI pull
// (the fleet GSC generative-AI pull script, gsc-generative-ai.mjs):
//   full document  { ok, generatedAt, results: { <siteUrl>: rec, ... } }
//   one record     { siteUrl, baseline, period, periodAiShare }
//   a stored row   from aeo_gsc_snapshots (snake_case columns or the normalized shape)
// Hard limits carried from that script: no query dimension, no position, and the AI figures
// are a SUBSET of the overall totals — the two are never added together here either.
export function normalizeGscImport(payload, domain = '') {
  let doc = payload;
  if (typeof doc === 'string') { try { doc = JSON.parse(doc); } catch { throw new Error('GSC import is not valid JSON'); } }
  if (!doc || typeof doc !== 'object') throw new Error('GSC import is empty');
  let rec = doc;
  if (doc.results && typeof doc.results === 'object') {
    const keys = Object.keys(doc.results);
    const want = String(domain || '').replace(/^www\./, '');
    const key = keys.find((k) => want && k.toLowerCase().includes(want)) || keys[0];
    if (!key) throw new Error('GSC import has no property results');
    rec = { siteUrl: key, ...doc.results[key] };
  }
  if (rec.error) throw new Error(`GSC pull recorded an error for ${rec.siteUrl || 'the property'}: ${rec.error}`);
  // Stored-row shape (already normalized once): pass through.
  if (rec.ai_clicks != null || rec.aiClicks != null) {
    return {
      siteUrl: rec.site_url || rec.siteUrl || '',
      windowStart: rec.window_start || rec.windowStart || null, windowEnd: rec.window_end || rec.windowEnd || null,
      aiClicks: Number(rec.ai_clicks ?? rec.aiClicks) || 0, aiImpressions: Number(rec.ai_impressions ?? rec.aiImpressions) || 0,
      overallClicks: rec.overall_clicks ?? rec.overallClicks ?? null, overallImpressions: rec.overall_impressions ?? rec.overallImpressions ?? null,
      shareClicks: rec.share_clicks ?? rec.shareClicks ?? null, shareImpressions: rec.share_impressions ?? rec.shareImpressions ?? null,
      pages: Array.isArray(rec.pages) ? rec.pages : (typeof rec.pages === 'string' ? JSON.parse(rec.pages || '[]') : []),
      baseline: rec.baseline || null,
    };
  }
  const period = rec.period || {};
  const share = rec.periodAiShare || {};
  const overall = share.overallTotals || {};
  const [windowStart = null, windowEnd = null] = String(period.window || '').split('..');
  return {
    siteUrl: rec.siteUrl || '',
    windowStart, windowEnd,
    aiClicks: Number(period.totals?.clicks) || 0,
    aiImpressions: Number(period.totals?.impressions) || 0,
    overallClicks: overall.clicks ?? null, overallImpressions: overall.impressions ?? null,
    shareClicks: share.clicks ?? (overall.clicks ? round1((Number(period.totals?.clicks) || 0) / overall.clicks * 100) / 100 : null),
    shareImpressions: share.impressions ?? (overall.impressions ? round1((Number(period.totals?.impressions) || 0) / overall.impressions * 100) / 100 : null),
    pages: (Array.isArray(period.pages) ? period.pages : []).slice(0, 25).map((p) => ({ page: p.page || '', clicks: Number(p.clicks) || 0, impressions: Number(p.impressions) || 0, ctr: p.ctr ?? null })),
    baseline: rec.baseline ? { window: rec.baseline.window || null, clicks: Number(rec.baseline.totals?.clicks) || 0, impressions: Number(rec.baseline.totals?.impressions) || 0 } : null,
  };
}

export function gscSection(snapshot) {
  if (!snapshot) return { status: 'unmeasured', detail: 'no Search Console generative-AI pull imported yet' };
  const s = normalizeGscImport(snapshot);
  const alerts = [];
  if (!s.aiImpressions) alerts.push('Zero generative-AI impressions in the window is a verified zero, not missing data: no page appeared in AI Overviews / AI Mode. The GBP and citation pillars are the levers that change it.');
  return {
    status: 'measured', ...s,
    shareClicksPct: s.shareClicks == null ? null : round1(s.shareClicks * 100),
    shareImpressionsPct: s.shareImpressions == null ? null : round1(s.shareImpressions * 100),
    alerts,
  };
}

// ---------- The pack ----------
export function buildAeoPack({ gbp = null, reviews = [], citations = {}, gsc = null, now = Date.now() } = {}) {
  const pillars = [];

  if (gbp && gbp.score != null) {
    const failing = (gbp.checks || []).filter((c) => c.status === 'fail' || c.status === 'partial');
    pillars.push({
      key: 'gbp', title: 'GBP completeness', status: 'measured',
      headline: `${gbp.score} / 100 over the ${gbp.measured} of ${gbp.total} checks that have data`,
      metrics: [
        { label: 'GBP score', value: gbp.score },
        { label: 'Checks measured', value: `${gbp.measured} of ${gbp.total}` },
        { label: 'Failing / partial', value: failing.length },
      ],
      fixes: failing.slice(0, 5).map((c) => `${c.label} — ${c.detail}`),
    });
  } else {
    pillars.push({ key: 'gbp', title: 'GBP completeness', status: 'unmeasured', headline: 'No GBP snapshot yet', metrics: [], fixes: ['Fetch the profile once on GBP Optimization; this pillar reads from that snapshot.'] });
  }

  const rv = reviewVelocity(reviews, now);
  pillars.push(rv.status === 'measured' ? {
    key: 'reviews', title: 'Review velocity', status: 'measured',
    headline: `${rv.last28} new in 28 days (${rv.perWeek28}/week), ${rv.avgRating ?? '—'} stars average`,
    metrics: [
      { label: 'Reviews (28d)', value: rv.last28 }, { label: 'Reviews (prior 28d)', value: rv.prev28 },
      { label: 'Average rating', value: rv.avgRating ?? '—' }, { label: 'Owner reply rate', value: rv.replyRate == null ? '—' : `${rv.replyRate}%` },
      { label: 'Reviews fetched', value: rv.total },
    ],
    fixes: rv.alerts,
  } : { key: 'reviews', title: 'Review velocity', status: 'unmeasured', headline: 'No reviews fetched yet', metrics: [], fixes: ['Fetch reviews on Review Management; velocity, rating and reply rate read from those rows.'] });

  const cc = citationConsistency(citations);
  pillars.push(cc.status === 'measured' ? {
    key: 'citations', title: 'Citation consistency', status: 'measured',
    headline: cc.consistentPct == null ? `${cc.live} of ${cc.tracked} tracked citations live` : `${cc.consistentPct}% of found listings match the profile NAP`,
    metrics: [
      { label: 'Directories checked', value: cc.checked ?? '—' }, { label: 'Found', value: cc.found ?? '—' },
      { label: 'Matching', value: cc.match ?? '—' }, { label: 'Mismatched', value: cc.mismatch ?? '—' },
      { label: 'Tracked targets live', value: `${cc.live} of ${cc.tracked}` },
    ],
    fixes: cc.alerts,
  } : { key: 'citations', title: 'Citation consistency', status: 'unmeasured', headline: 'No listing check yet', metrics: [], fixes: ['Run the listing check on Listings, or track targets on Citations; consistency reads from both.'] });

  const gs = gscSection(gsc);
  pillars.push(gs.status === 'measured' ? {
    key: 'gsc', title: 'Search Console — generative AI', status: 'measured',
    headline: `${gs.aiImpressions} AI impressions, ${gs.aiClicks} AI clicks${gs.shareImpressionsPct == null ? '' : ` (${gs.shareImpressionsPct}% of all impressions)`} in ${gs.windowStart || '?'}..${gs.windowEnd || '?'}`,
    metrics: [
      { label: 'AI clicks', value: gs.aiClicks }, { label: 'AI impressions', value: gs.aiImpressions },
      { label: 'AI share of clicks', value: gs.shareClicksPct == null ? '—' : `${gs.shareClicksPct}%` },
      { label: 'AI share of impressions', value: gs.shareImpressionsPct == null ? '—' : `${gs.shareImpressionsPct}%` },
      { label: 'Pages in AI results', value: gs.pages.length },
    ],
    fixes: gs.alerts, pages: gs.pages,
  } : { key: 'gsc', title: 'Search Console — generative AI', status: 'unmeasured', headline: 'No generative-AI pull imported yet', metrics: [], fixes: ['Import a Search Console generative-AI pull (the gsc-generative-ai script output) with the import action on this page. Live pulls need the owner\'s Google sign-in — see the gate pack OWNER STEPS.'] });

  return {
    pillars,
    measuredCount: pillars.filter((p) => p.status === 'measured').length,
    nextActions: pillars.flatMap((p) => p.fixes.map((f) => ({ pillar: p.title, fix: f }))),
    evidence: 'GBP is 28.6% of AI local citations, the #1 source (BrightLocal AI visibility study, Aug 2026, ~2M citations). Google measures AI visibility via the Search Console generative-AI report (Search Central, Jul 10, 2026). No blended score: each pillar is its own source and its own number.',
  };
}
