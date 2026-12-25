/**
 * M7 Automatic Page-Keyword Pairing (positions 4-20 + GSC low-CTR queries
 * joined with open crawl issues on the same URL)
 * + M4 Keyword Strategy -> Page Plan & Gap-to-Closest-Page Matcher.
 */

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s/-]+/g, ' ')
      .split(/[\s/-]+/)
      .filter((t) => t.length > 2)
  );
}

function jaccard(aSet, bSet) {
  if (!aSet.size || !bSet.size) return 0;
  let inter = 0;
  for (const t of aSet) if (bSet.has(t)) inter += 1;
  return inter / (aSet.size + bSet.size - inter);
}

/**
 * Generates automatic On-Page SEO Checker cards (one per URL) from:
 * - tracked keywords sitting in striking distance (positions 4-20)
 * - GSC queries with high impressions but low CTR
 * and attaches open Site Audit crawl issues for the exact same URL.
 */
export function generateAutoPageKeywordPairs({
  trackedKeywords = [],
  gscRows = [],
  openCrawlIssues = [],
  minImpressions = 100,
  maxCtr = 0.03,
  maxPairs = 100,
}) {
  const issuesByUrl = new Map();
  for (const iss of openCrawlIssues) {
    const u = String(iss.url_key || iss.url || '').toLowerCase();
    if (!issuesByUrl.has(u)) issuesByUrl.set(u, []);
    issuesByUrl.get(u).push({ rule_id: iss.rule_id, severity: iss.severity || 'warning' });
  }

  const pairMap = new Map();

  for (const kw of trackedKeywords) {
    if (!kw.url || !Number.isFinite(kw.position)) continue;
    if (kw.position < 4 || kw.position > 20) continue;
    const key = `${kw.url.toLowerCase()}::${kw.keyword.toLowerCase()}`;
    pairMap.set(key, {
      url: kw.url,
      keyword: kw.keyword,
      source: 'rank_striking_distance',
      position: kw.position,
      impressions: kw.impressions ?? null,
      ctr: kw.ctr ?? null,
      priority: (21 - kw.position) * 5,
      open_crawl_issues: issuesByUrl.get(kw.url.toLowerCase()) || [],
    });
  }

  for (const row of gscRows) {
    if (!row.url || !row.query) continue;
    if ((row.impressions || 0) < minImpressions) continue;
    if ((row.ctr ?? 1) > maxCtr) continue;
    const key = `${row.url.toLowerCase()}::${row.query.toLowerCase()}`;
    const existing = pairMap.get(key);
    const gscPriority = Math.min(100, Math.round(Math.log1p(row.impressions) * 10));
    if (existing) {
      existing.source = 'rank_and_gsc';
      existing.impressions = row.impressions;
      existing.ctr = row.ctr;
      existing.priority += gscPriority;
    } else {
      pairMap.set(key, {
        url: row.url,
        keyword: row.query,
        source: 'gsc_low_ctr',
        position: row.position ?? null,
        impressions: row.impressions,
        ctr: row.ctr,
        priority: gscPriority,
        open_crawl_issues: issuesByUrl.get(row.url.toLowerCase()) || [],
      });
    }
  }

  return Array.from(pairMap.values())
    .sort((a, b) => b.priority - a.priority)
    .slice(0, maxPairs);
}

/**
 * Matches missing/gap keywords to the closest existing crawled page (or marks 'create').
 */
export function matchGapsToClosestPage(gapKeywords = [], crawledPages = [], { improveThreshold = 0.25 } = {}) {
  const pageTokens = crawledPages.map((p) => ({
    url: p.url,
    tokens: tokenize(`${p.url} ${p.title || ''} ${p.h1 || ''}`),
  }));

  return gapKeywords.map((kw) => {
    const kwText = typeof kw === 'string' ? kw : kw.keyword;
    const kwTokens = tokenize(kwText);
    let bestUrl = null;
    let bestScore = 0;

    for (const p of pageTokens) {
      const score = jaccard(kwTokens, p.tokens);
      if (score > bestScore) {
        bestScore = score;
        bestUrl = p.url;
      }
    }

    const action_kind = bestScore >= improveThreshold ? 'improve' : 'create';
    return {
      keyword: kwText,
      closest_url: action_kind === 'improve' ? bestUrl : null,
      match_score: Number(bestScore.toFixed(4)),
      action_kind,
    };
  });
}

/**
 * Converts SERP-overlap keyword clusters into a Page Plan ready for
 * one-click hand-off into Rank Watch, Content Studio briefs, and Work Items.
 */
export function buildPagePlanFromClusters(clusters = [], crawledPages = [], { improveThreshold = 0.25 } = {}) {
  return clusters.map((cluster) => {
    const primary = cluster.primary_keyword || cluster.keywords?.[0] || '';
    const [match] = matchGapsToClosestPage([primary], crawledPages, { improveThreshold });
    return {
      cluster_key: cluster.cluster_key || primary.toLowerCase().replace(/\s+/g, '-'),
      primary_keyword: primary,
      keywords: cluster.keywords || [primary],
      target_url: match?.closest_url || null,
      match_score: match?.match_score || 0,
      action_kind: match?.action_kind || 'create',
      status: 'planned',
    };
  });
}
