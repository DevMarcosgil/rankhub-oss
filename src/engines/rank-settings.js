// Per-project Position Tracking settings (lane S2, spec rows #1 and #9) and the cost quote that goes with them.
// Stored in projects.settings JSON: `rank_schedule` (existing: off | daily | weekly) and `rank_track` (new):
//   depth      how many results to fetch per check: 10, 20, 30, 50 or 100. Default 30 (RANKHUB_SERP_DEPTH still sets the
//              default), so nothing changes for a project that never opens the settings.
//   ownership  true = use the advanced SERP endpoint, which carries the AI Overview and local pack elements, and record
//              whether we are cited / listed. false = the regular endpoint as before (no ownership).
//   aio_load   true = also ask the vendor to load the asynchronous AI Overview (load_async_ai_overview). Without it the AI
//              Overview content only comes from the vendor's cache, so a "not cited" would be a guess.
//   engines    extra engines checked after Google, from ENGINE_CHOICES (Bing).
// Prices: DataForSEO's price pages, read 2026-10-17 (dataforseo.com/pricing/google-serp/google-organic-serp-api and
// …/serp/bing-organic-serp-api): live mode $0.002 per SERP page of up to 10 results, the same for the regular and the
// advanced result type; load_async_ai_overview adds one more base price, returned when the SERP has no AI Overview
// (docs.dataforseo.com, organic/live/advanced). The vendor's invoice is authoritative; the stored cost per check is what the
// vendor reported.
// Default depth: 30 (top 3 pages) unless RANKHUB_SERP_DEPTH raises it; rank_check.js re-exports it as SERP_DEPTH.
export const DEFAULT_DEPTH = Math.max(10, Math.min(100, Math.round((Number(process.env.RANKHUB_SERP_DEPTH) || 30) / 10) * 10));

export const SERP_PAGE_USD = 0.002;
export const DEPTH_CHOICES = [10, 20, 30, 50, 100];
export const SCHEDULES = ['off', 'weekly', 'daily'];
export const ENGINE_CHOICES = { bing: { label: 'Bing', endpoint: 'serp/bing/organic/live/advanced' } };
// Checks per month a schedule means (daily = 30; weekly runs on Mondays UTC = about 4.35).
export const CHECKS_PER_MONTH = { off: 0, weekly: 4.35, daily: 30 };

function parse(v) {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v) || {}; } catch { return {}; }
}

export function pagesFor(depth) {
  return Math.max(1, Math.ceil(Number(depth) / 10) || 1);
}

export function rankSettings(project, { workspacePlan } = {}) {
  const s = parse(project?.settings);
  const t = parse(s.rank_track);
  const depth = DEPTH_CHOICES.includes(Number(t.depth)) ? Number(t.depth) : DEFAULT_DEPTH;
  const schedule = SCHEDULES.includes(s.rank_schedule) ? s.rank_schedule : ((workspacePlan || project?.plan) === 'internal' ? 'daily' : 'off');
  const ownership = t.ownership !== false;
  return {
    depth,
    schedule,
    ownership,
    aioLoad: ownership && t.aio_load !== false,
    engines: [].concat(t.engines || []).filter((e) => ENGINE_CHOICES[e]),
    explicit: { depth: DEPTH_CHOICES.includes(Number(t.depth)), schedule: SCHEDULES.includes(s.rank_schedule) },
  };
}

// Form body -> the rank_track object to store (and the schedule). Unknown values fall back to the safe default.
export function cleanRankSettings(body = {}) {
  const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
  const on = (v) => ['1', 1, true, 'on', 'true', 'yes'].includes(last(v));
  const depth = DEPTH_CHOICES.includes(Number(last(body.depth))) ? Number(last(body.depth)) : DEFAULT_DEPTH;
  const schedule = SCHEDULES.includes(last(body.schedule)) ? last(body.schedule) : 'off';
  const ownership = on(body.ownership);
  const engines = [].concat(body.engines || []).map(String).filter((e) => ENGINE_CHOICES[e]);
  return { schedule, track: { depth, ownership, aio_load: ownership && on(body.aio_load), engines: [...new Set(engines)] } };
}

const usd = (n) => Math.round(n * 100000) / 100000;

/**
 * quoteChecks(settings, keywords) -> the cost of one check of `keywords` tracked keywords, per keyword, and a month of the
 * schedule. `upTo` fields include the AI Overview load for every keyword (the vendor returns it when a SERP has none).
 */
export function quoteChecks(settings, keywords) {
  const pages = pagesFor(settings.depth);
  const google = pages * SERP_PAGE_USD;
  const aioMax = settings.aioLoad ? SERP_PAGE_USD : 0;
  const extra = settings.engines.length * pages * SERP_PAGE_USD; // Bing deeper pages may cost less per page: upper bound
  const perKeywordMin = google + extra;
  const perKeywordMax = google + aioMax + extra;
  const n = Math.max(0, Number(keywords) || 0);
  const perCheckMin = usd(perKeywordMin * n);
  const perCheckMax = usd(perKeywordMax * n);
  const perMonth = CHECKS_PER_MONTH[settings.schedule] || 0;
  const lines = [
    `Google: ${pages} SERP page${pages === 1 ? '' : 's'} x $${SERP_PAGE_USD} = $${usd(google)} per keyword (depth ${settings.depth})`,
  ];
  if (settings.aioLoad) lines.push(`AI Overview load: up to $${SERP_PAGE_USD} more per keyword, returned when the SERP has none`);
  for (const e of settings.engines) lines.push(`${ENGINE_CHOICES[e].label}: up to ${pages} x $${SERP_PAGE_USD} = $${usd(pages * SERP_PAGE_USD)} per keyword (upper bound)`);
  return {
    pages, perKeywordMin: usd(perKeywordMin), perKeywordMax: usd(perKeywordMax), perCheckMin, perCheckMax,
    checksPerMonth: perMonth, perMonthMin: usd(perCheckMin * perMonth), perMonthMax: usd(perCheckMax * perMonth),
    lines,
  };
}
