/**
 * M5 Full-Depth SERP Storage, Retroactive Competitor Curves,
 * Competitors Discovery (past #10), and Dual Visibility + Coverage KPIs.
 *
 * Pure ESM module — zero external dependencies.
 */

const CTR_CURVE = [
  0.364, 0.176, 0.114, 0.081, 0.061,
  0.047, 0.038, 0.031, 0.026, 0.022,
  0.016, 0.014, 0.012, 0.011, 0.010,
  0.009, 0.008, 0.007, 0.006, 0.005,
];

export function normalizeDomain(input) {
  if (!input || typeof input !== 'string') return '';
  try {
    const withProto = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    return new URL(withProto).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return input.toLowerCase().replace(/^www\./, '').split('/')[0];
  }
}

/**
 * Extracts every organic row up to fetched depth (10-100), plus local pack
 * and AI Overview citation rows, so daily rank_check stops discarding data
 * that was already fetched and billed.
 */
export function extractFullSerpRows(rawItems = [], maxDepth = 100) {
  const organic = [];
  const localPack = [];
  const aiCitations = [];

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || 'organic').toLowerCase();

    if (type === 'organic') {
      const rank = Number(item.rank_group ?? item.rank_absolute ?? item.position);
      if (!Number.isFinite(rank) || rank < 1 || rank > maxDepth) continue;
      organic.push({
        rank,
        domain: normalizeDomain(item.domain || item.url || ''),
        url: item.url || '',
        title: item.title || '',
      });
    } else if (type === 'local_pack' || type === 'maps') {
      const subItems = Array.isArray(item.items) ? item.items : [item];
      subItems.forEach((p, idx) => {
        const domain = normalizeDomain(p.domain || p.url || '');
        localPack.push({
          slot: Number(p.rank_group ?? idx + 1),
          domain,
          title: p.title || '',
          url: p.url || '',
        });
      });
    } else if (type === 'ai_overview') {
      const refs = Array.isArray(item.references) ? item.references : [];
      for (const ref of refs) {
        aiCitations.push({
          domain: normalizeDomain(ref.domain || ref.url || ''),
          url: ref.url || '',
          title: ref.title || '',
        });
      }
    }
  }

  organic.sort((a, b) => a.rank - b.rank);
  return {
    organic,
    top10: organic.slice(0, 10),
    localPack,
    aiCitations,
    depthStored: organic.length ? organic[organic.length - 1].rank : 0,
  };
}

/**
 * Computes retroactive daily rank/visibility curves for ANY competitor domain
 * directly from stored full-depth serp_rows — zero extra DataForSEO calls.
 *
 * @param {Array<{date: string, keyword: string, serp_rows: ReturnType<typeof extractFullSerpRows>}>} runs
 * @param {string} targetDomain
 */
export function computeCompetitorCurves(runs = [], targetDomain = '') {
  const domain = normalizeDomain(targetDomain);
  const byDate = new Map();

  for (const run of runs) {
    const date = run.date;
    if (!date) continue;
    if (!byDate.has(date)) byDate.set(date, []);
    const organic = run.serp_rows?.organic || [];
    const hit = organic.find((r) => normalizeDomain(r.domain) === domain);
    const packHit = (run.serp_rows?.localPack || []).find(
      (p) => normalizeDomain(p.domain) === domain
    );
    byDate.get(date).push({
      keyword: run.keyword,
      organicRank: hit ? hit.rank : null,
      packSlot: packHit ? packHit.slot : null,
    });
  }

  const dates = Array.from(byDate.keys()).sort();
  return dates.map((date) => {
    const entries = byDate.get(date);
    const kpis = computeDualVisibility(entries);
    return { date, domain, ...kpis };
  });
}

/**
 * Honest-metrics loop: Dual visibility (organic-only vs pack-inclusive),
 * average position (excluding unranked), and ranked coverage %.
 */
export function computeDualVisibility(entries = []) {
  const total = entries.length;
  if (total === 0) {
    return {
      totalKeywords: 0,
      rankedCount: 0,
      coveragePct: 0,
      avgOrganicPosition: null,
      organicVisibilityPct: 0,
      packInclusiveVisibilityPct: 0,
      top3: 0,
      top10: 0,
      top20: 0,
    };
  }

  let organicCtrSum = 0;
  let packCtrSum = 0;
  let rankedPosSum = 0;
  let rankedCount = 0;
  let top3 = 0;
  let top10 = 0;
  let top20 = 0;

  for (const e of entries) {
    const org = Number.isFinite(e.organicRank) && e.organicRank >= 1 ? e.organicRank : null;
    const pack = Number.isFinite(e.packSlot) && e.packSlot >= 1 ? e.packSlot : null;

    if (org !== null) {
      rankedCount += 1;
      rankedPosSum += org;
      if (org <= 3) top3 += 1;
      if (org <= 10) top10 += 1;
      if (org <= 20) top20 += 1;
      if (org <= CTR_CURVE.length) organicCtrSum += CTR_CURVE[org - 1];
    }

    const best =
      org !== null && pack !== null ? Math.min(org, pack) : org ?? pack;
    if (best !== null && best <= CTR_CURVE.length) {
      packCtrSum += CTR_CURVE[best - 1];
    }
  }

  const maxCtr = CTR_CURVE[0];
  return {
    totalKeywords: total,
    rankedCount,
    coveragePct: Number(((rankedCount / total) * 100).toFixed(2)),
    avgOrganicPosition: rankedCount ? Number((rankedPosSum / rankedCount).toFixed(2)) : null,
    organicVisibilityPct: Number(((organicCtrSum / (total * maxCtr)) * 100).toFixed(2)),
    packInclusiveVisibilityPct: Number(((packCtrSum / (total * maxCtr)) * 100).toFixed(2)),
    top3,
    top10,
    top20,
  };
}

/**
 * Competitors Discovery past #10 from stored full-depth SERP snapshots.
 */
export function discoverCompetitors(runs = [], { excludeDomain = '', maxRank = 100, limit = 50 } = {}) {
  const excluded = normalizeDomain(excludeDomain);
  const stats = new Map();

  for (const run of runs) {
    const seenForKeyword = new Set();
    for (const row of run.serp_rows?.organic || []) {
      if (row.rank > maxRank) continue;
      const d = normalizeDomain(row.domain);
      if (!d || d === excluded || seenForKeyword.has(d)) continue;
      seenForKeyword.add(d);

      if (!stats.has(d)) {
        stats.set(d, { domain: d, keywordsMatched: 0, rankSum: 0, top10Count: 0, bestRank: row.rank });
      }
      const s = stats.get(d);
      s.keywordsMatched += 1;
      s.rankSum += row.rank;
      if (row.rank <= 10) s.top10Count += 1;
      if (row.rank < s.bestRank) s.bestRank = row.rank;
    }
  }

  return Array.from(stats.values())
    .map((s) => ({
      domain: s.domain,
      keywordsMatched: s.keywordsMatched,
      avgRank: Number((s.rankSum / s.keywordsMatched).toFixed(2)),
      top10Count: s.top10Count,
      bestRank: s.bestRank,
    }))
    .sort((a, b) => b.keywordsMatched - a.keywordsMatched || a.avgRank - b.avgRank)
    .slice(0, limit);
}
