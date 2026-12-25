// Search Opportunities score (open-seo gap audit 2026-11-12, item 2). Pure functions: no I/O here.
//
// Ported logic: open-seo SearchOpportunityService.ts (the page-key join, the percentile ranks and the score formula).
// Source: https://github.com/every-app/open-seo at commit 4fa42c879fd26657aec3472dcf44f08226816df3,
// src/server/features/ga4/services/SearchOpportunityService.ts. MIT License, Copyright (c) 2026 Ben Senescu.
// Notice: THIRD_PARTY_NOTICES.md. Rewritten for RankHub's plain JavaScript and its Google helpers.
//
// Rule (as in open-seo):
//   candidates  = Search Console pages whose average position is between 4 and 20 (inclusive)
//   join        = candidate page to the GA4 organic-search landing page on host + path (query, trailing slash removed)
//   demand      = percentile rank of log(1 + impressions) among the joined pages
//   businessVal = percentile rank of the session key-event rate among the joined pages; when no joined page has any
//                 key event, the engagement rate is used instead (engagementFallback)
//   reachability= percentile rank of (20 - position) among the joined pages
//   score       = round(100 * (0.5 * demand + 0.3 * businessValue + 0.2 * reachability))
// A percentile rank is (count of values strictly lower) / (n - 1); one value ranks 1.
//
// RankHub additions:
//   - Fewer than MIN_JOINED_PAGES joined pages: no score for any page. Percentiles over one or two pages say
//     nothing, so a lone page never scores 100. The real numbers are still shown.
//   - A page with no GA4 match, or a missing input (null impressions, a metric GA4 did not return), gets no score.
//     It is marked partial and names what is missing. A missing value never enters a percentile pool as 0.

export const WEIGHTS = Object.freeze({ demand: 0.5, businessValue: 0.3, reachability: 0.2 });
export const POSITION_MIN = 4;
export const POSITION_MAX = 20;
export const MIN_JOINED_PAGES = 3;
export const FORMULA = 'round(100 * (0.5 * demand + 0.3 * businessValue + 0.2 * reachability))';

// Host + path key shared by the Search Console page and the GA4 landing page. "" or "(not set)" gives null.
export function normalizePageKey(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed || trimmed === '(not set)') return null;
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    let host = url.hostname.toLowerCase();
    const defaultPort = (url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443');
    if (url.port && !defaultPort) host += `:${url.port}`;
    let path = url.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');
    return `${host}${path}`;
  } catch {
    return null;
  }
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// Percentile rank of each value among the list (open-seo percentileRanks).
export function percentileRanks(values) {
  if (values.length === 0) return [];
  if (values.length === 1) return [1];
  return values.map((value) => {
    const lower = values.filter((candidate) => candidate < value).length;
    return lower / (values.length - 1);
  });
}

const round4 = (v) => Math.round(v * 10_000) / 10_000;

// Rank a pool of [candidate, value] pairs; returns Map(candidate -> rounded rank).
function rankPool(pool, valueOf) {
  const ranks = percentileRanks(pool.map((c) => valueOf(c)));
  return new Map(pool.map((c, i) => [c, round4(ranks[i])]));
}

// gscRows: [{ page, clicks, impressions, ctr, position }] from searchAnalytics.query (dimension page), already windowed.
// ga4Rows: [{ hostName, landingPage, sessions, engagedSessions, keyEvents, engagementRate, sessionKeyEventRate }]
// from the raw runReport (dimensions hostName + landingPage, organic-search channel only). A metric GA4 left out is null.
export function scoreOpportunities({ gscRows = [], ga4Rows = [], limit = 50 } = {}) {
  const ga4ByKey = new Map();
  let invalidGa4Rows = 0;
  let duplicateGa4Keys = 0;
  for (const row of ga4Rows) {
    const host = typeof row.hostName === 'string' ? row.hostName : '';
    const landing = typeof row.landingPage === 'string' ? row.landingPage : '';
    // A session with no landing page is reported as "" or "(not set)". Joined to the host alone it would read as the homepage.
    const key = landing.startsWith('/') ? normalizePageKey(`${host}${landing}`) : null;
    if (!key) { invalidGa4Rows += 1; continue; }
    if (ga4ByKey.has(key)) duplicateGa4Keys += 1;
    ga4ByKey.set(key, row); // open-seo keeps the last row for a key; the duplicate count is reported.
  }

  const candidates = gscRows
    .filter((row) => finite(row.position) && row.position >= POSITION_MIN && row.position <= POSITION_MAX)
    .map((row) => {
      const page = String(row.page ?? '');
      const normalizedPage = normalizePageKey(page);
      const a = normalizedPage ? ga4ByKey.get(normalizedPage) : undefined;
      return {
        page,
        normalizedPage,
        clicks: finite(row.clicks) ? row.clicks : null,
        impressions: finite(row.impressions) ? row.impressions : null,
        ctr: finite(row.ctr) ? row.ctr : null,
        position: finite(row.position) ? row.position : null,
        joinStatus: a ? 'joined' : 'gsc_only',
        ga4: a
          ? {
              sessions: finite(a.sessions) ? a.sessions : null,
              engagedSessions: finite(a.engagedSessions) ? a.engagedSessions : null,
              keyEvents: finite(a.keyEvents) ? a.keyEvents : null,
              engagementRate: finite(a.engagementRate) ? a.engagementRate : null,
              sessionKeyEventRate: finite(a.sessionKeyEventRate) ? a.sessionKeyEventRate : null,
            }
          : null,
        score: null,
        status: 'partial',
        missing: [],
        components: { demand: null, businessValue: null, reachability: null },
      };
    });

  const joined = candidates.filter((c) => c.ga4 !== null);
  const enoughPages = joined.length >= MIN_JOINED_PAGES;
  // open-seo: fall back to engagement when every joined page with a key-event count has zero key events.
  const keyed = joined.filter((c) => finite(c.ga4.keyEvents));
  const engagementFallback = keyed.length > 0 && keyed.every((c) => c.ga4.keyEvents === 0);
  const businessMetricName = engagementFallback ? 'engagementRate' : 'sessionKeyEventRate';
  const businessOf = (c) => c.ga4[businessMetricName];

  // Pools: a joined page enters a pool only when that input is present. Percentiles are over the joined pages.
  const demandRank = rankPool(joined.filter((c) => finite(c.impressions)), (c) => Math.log1p(c.impressions));
  const reachRank = rankPool(joined.filter((c) => finite(c.position)), (c) => POSITION_MAX - c.position);
  const bvRank = rankPool(joined.filter((c) => finite(businessOf(c))), (c) => businessOf(c));

  for (const c of joined) {
    const missing = [];
    if (!finite(c.impressions)) missing.push('impressions');
    if (!finite(c.position)) missing.push('position');
    if (!bvRank.has(c)) missing.push(businessMetricName);
    if (!enoughPages) missing.push('too_few_pages');
    c.components = enoughPages
      ? { demand: demandRank.get(c) ?? null, businessValue: bvRank.get(c) ?? null, reachability: reachRank.get(c) ?? null }
      : { demand: null, businessValue: null, reachability: null };
    c.missing = missing;
    if (missing.length === 0) {
      const { demand, businessValue, reachability } = c.components;
      c.score = Math.round(100 * (WEIGHTS.demand * demand + WEIGHTS.businessValue * businessValue + WEIGHTS.reachability * reachability));
      c.status = 'scored';
    }
  }
  for (const c of candidates) {
    if (c.joinStatus === 'gsc_only') {
      c.missing = ['ga4_page_match'];
      if (!enoughPages) c.missing.push('too_few_pages');
      c.components = { demand: null, businessValue: null, reachability: null };
    }
  }

  candidates.sort((a, b) => {
    if (a.score == null && b.score != null) return 1;
    if (a.score != null && b.score == null) return -1;
    return (b.score ?? 0) - (a.score ?? 0) || (b.impressions ?? 0) - (a.impressions ?? 0);
  });

  const scoredRows = candidates.filter((c) => c.status === 'scored').length;
  const partialRows = candidates.length - scoredRows;
  const returned = candidates.slice(0, limit);
  return {
    rows: returned,
    scoring: {
      formula: FORMULA,
      weights: WEIGHTS,
      minJoinedPages: MIN_JOINED_PAGES,
      scoringEnabled: enoughPages,
      businessValueMetric: businessMetricName,
      engagementFallback,
      positionBand: [POSITION_MIN, POSITION_MAX],
      percentileBase: 'joined pages in this window (a relative rank, not an absolute scale)',
    },
    coverage: {
      gscRowsConsidered: gscRows.length,
      candidateRows: candidates.length,
      ga4RowsConsidered: ga4Rows.length,
      matchedRows: joined.length,
      unmatchedGscRows: candidates.length - joined.length,
      unmatchedGa4Rows: Math.max(ga4ByKey.size - joined.length, 0) + invalidGa4Rows,
      invalidGa4Rows,
      duplicateGa4Keys,
    },
    scoredRows,
    partialRows,
    totalCandidateRows: candidates.length,
    truncated: returned.length < candidates.length,
  };
}

// Window used by open-seo: the 28 days that end 3 days before today (GA4 and Search Console data lag). UTC dates.
export function opportunityWindow(now = new Date()) {
  const end = new Date(now.getTime() - 3 * 86400000);
  const start = new Date(end.getTime() - 27 * 86400000);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { startDate: iso(start), endDate: iso(end) };
}
