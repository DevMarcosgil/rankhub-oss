/**
 * Search Opportunities Scorer (0-100 "Do This First" priority score).
 * Joins GSC query/page data with GA4 sessions/key-events by normalized path.
 * Formula inspired by open-seo (Copyright (c) 2026 Ben Senescu, MIT License):
 *   score = round(100 * (0.5 * demand + 0.3 * businessValue + 0.2 * reachability))
 */

export function normalizeUrlPath(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '/';
  try {
    const u = /^https?:\/\//i.test(rawUrl) ? new URL(rawUrl) : new URL(`https://example.local${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`);
    const clean = u.pathname.replace(/\/+$/, '') || '/';
    return clean.toLowerCase();
  } catch {
    return '/' + rawUrl.replace(/^\/+|\/+$/g, '').toLowerCase();
  }
}

function percentileRanks(values) {
  const n = values.length;
  if (n === 0) return [];
  if (n === 1) return [1];
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(n);
  for (let pos = 0; pos < n; pos++) {
    ranks[indexed[pos].i] = pos / (n - 1);
  }
  return ranks;
}

/**
 * @param {Array<{page: string, impressions: number, clicks: number, position: number}>} gscPages
 * @param {Array<{pagePath: string, sessions: number, keyEvents?: number, engagementRate?: number}>} ga4Pages
 */
export function scoreSearchOpportunities(gscPages = [], ga4Pages = []) {
  const ga4Map = new Map();
  let propertyHasKeyEvents = false;

  for (const row of ga4Pages) {
    const p = normalizeUrlPath(row.pagePath || row.page);
    const prev = ga4Map.get(p) || { sessions: 0, keyEvents: 0, engagementSum: 0, count: 0 };
    const ke = Number(row.keyEvents || 0);
    if (ke > 0) propertyHasKeyEvents = true;
    prev.sessions += Number(row.sessions || 0);
    prev.keyEvents += ke;
    prev.engagementSum += Number(row.engagementRate || 0);
    prev.count += 1;
    ga4Map.set(p, prev);
  }

  const joined = gscPages
    .filter((r) => Number(r.impressions || 0) > 0)
    .map((r) => {
      const path = normalizeUrlPath(r.page);
      const ga = ga4Map.get(path);
      const sessions = ga ? ga.sessions : 0;
      const keyEvents = ga ? ga.keyEvents : 0;
      const avgEngagement = ga && ga.count ? ga.engagementSum / ga.count : 0;

      const demandRaw = Math.log1p(Number(r.impressions || 0));
      const businessRaw = propertyHasKeyEvents
        ? (sessions > 0 ? keyEvents / sessions : 0)
        : avgEngagement;
      const pos = Number(r.position || 100);
      const reachabilityRaw = Math.max(0, 20 - pos);

      return {
        path,
        page: r.page,
        impressions: Number(r.impressions || 0),
        clicks: Number(r.clicks || 0),
        position: Number(pos.toFixed(2)),
        sessions,
        keyEvents,
        engagementRate: Number(avgEngagement.toFixed(4)),
        _demandRaw: demandRaw,
        _businessRaw: businessRaw,
        _reachabilityRaw: reachabilityRaw,
      };
    });

  if (!joined.length) return [];

  const demandPct = percentileRanks(joined.map((j) => j._demandRaw));
  const bizPct = percentileRanks(joined.map((j) => j._businessRaw));
  const reachPct = percentileRanks(joined.map((j) => j._reachabilityRaw));

  return joined
    .map((j, i) => {
      const score = Math.round(100 * (0.5 * demandPct[i] + 0.3 * bizPct[i] + 0.2 * reachPct[i]));
      const { _demandRaw, _businessRaw, _reachabilityRaw, ...clean } = j;
      return {
        ...clean,
        opportunityScore: score,
        source: 'gsc_ga4_join',
        cost_usd: 0,
      };
    })
    .sort((a, b) => b.opportunityScore - a.opportunityScore || b.impressions - a.impressions);
}
