// RankHub keyword difficulty. Our own number, computed from DataForSEO data we already
// hold for the keyword, with the weights written down here and repeated in the
// "How this is computed" drawer. When the inputs are missing we fall back to
// DataForSEO's own keyword_difficulty and SAY SO (method: 'dataforseo').
//
// Inputs we use (all from Labs keyword_overview / keyword_ideas items):
//   avg_backlinks_info.referring_domains  average referring domains of the top-10 URLs
//   avg_backlinks_info.rank               average page rank of the top-10 (0-1000 scale)
//   avg_backlinks_info.dofollow/backlinks follow ratio of the top-10
//   keyword_info.search_volume            monthly volume
//   serp_info.serp_item_types             SERP features present
//
// The weights sum to 1. Changing any of them must fail test/seo.difficulty.test.js.
export const WEIGHTS = Object.freeze({
  referringDomains: 0.41,
  authority: 0.17,
  volume: 0.095,
  followRatio: 0.09,
  serpFeatures: 0.235,
});

// Per-feature weight inside the SERP-features component (capped at 1.0 total).
export const SERP_FEATURE_WEIGHTS = Object.freeze({
  featured_snippet: 0.25,
  ai_overview: 0.25,
  local_pack: 0.15,
  knowledge_graph: 0.1,
  people_also_ask: 0.1,
  video: 0.1,
  shopping: 0.1,
  top_stories: 0.05,
  images: 0.05,
  answer_box: 0.1,
  paid: 0.05,
});

const clamp = (v, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, v));
const log01 = (v, max) => (v <= 0 ? 0 : Math.min(1, Math.log10(1 + v) / Math.log10(1 + max)));

// Each component is 0-100.
export function components({ referringDomains = null, authorityRank = null, volume = null, dofollow = null, backlinks = null, serpFeatures = null } = {}) {
  const out = {};
  out.referringDomains = referringDomains == null ? null : clamp(log01(referringDomains, 10000) * 100);
  out.authority = authorityRank == null ? null : clamp(authorityRank / 10); // 0-1000 -> 0-100
  out.volume = volume == null ? null : clamp(log01(volume, 1000000) * 100);
  out.followRatio = dofollow == null || !backlinks ? null : clamp((dofollow / backlinks) * 100);
  if (serpFeatures == null) out.serpFeatures = null; // SERP not checked: unknown, not zero
  else {
    let f = 0;
    for (const t of serpFeatures) f += SERP_FEATURE_WEIGHTS[t] || 0;
    out.serpFeatures = clamp(Math.min(1, f) * 100);
  }
  return out;
}

/**
 * compute(inputs) -> { kd, method: 'rankhub', components, weights, coverage }
 * Missing components are dropped and the remaining weights are re-normalised, so a
 * keyword with no backlink averages still gets a number; `coverage` says how much of
 * the weight was actually backed by data (1 = everything).
 */
export function compute(inputs) {
  const c = components(inputs);
  let sum = 0;
  let wsum = 0;
  for (const [k, w] of Object.entries(WEIGHTS)) {
    if (c[k] == null) continue;
    sum += w * c[k];
    wsum += w;
  }
  if (wsum === 0) return { kd: null, method: 'rankhub', components: c, weights: WEIGHTS, coverage: 0 };
  return { kd: Math.round(sum / wsum), method: 'rankhub', components: c, weights: WEIGHTS, coverage: Number(wsum.toFixed(3)) };
}

/**
 * fromLabsItem(item) — takes one Labs keyword item (keyword_overview / keyword_ideas /
 * keyword_suggestions / related_keywords keyword_data). Uses our formula when the
 * top-10 averages are present; otherwise DataForSEO's keyword_difficulty.
 */
export function fromLabsItem(item) {
  const kd = item?.keyword_data || item;
  const abi = kd?.avg_backlinks_info;
  const vol = kd?.keyword_info?.search_volume ?? null;
  const feats = kd?.serp_info?.serp_item_types ?? null;
  const dfsKd = kd?.keyword_properties?.keyword_difficulty ?? null;
  if (abi && abi.referring_domains != null) {
    const r = compute({ referringDomains: abi.referring_domains, authorityRank: abi.rank ?? abi.main_domain_rank ?? null, volume: vol, dofollow: abi.dofollow, backlinks: abi.backlinks, serpFeatures: feats });
    if (r.kd != null && r.coverage >= 0.5) return { ...r, dataforseoKd: dfsKd };
  }
  return { kd: dfsKd, method: dfsKd == null ? 'none' : 'dataforseo', components: null, weights: WEIGHTS, coverage: 0, dataforseoKd: dfsKd };
}

export function label(kd) {
  if (kd == null) return '—';
  if (kd < 15) return 'very easy';
  if (kd < 30) return 'easy';
  if (kd < 50) return 'possible';
  if (kd < 70) return 'difficult';
  if (kd < 85) return 'hard';
  return 'very hard';
}

// Text for the drawer. Says exactly which method produced the number.
export function explain(r) {
  const w = Object.entries(WEIGHTS).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`).join(', ');
  if (!r || r.method === 'none') return `Keyword difficulty: not available (no top-10 backlink averages and no DataForSEO keyword_difficulty for this keyword). RankHub formula weights: ${w}.`;
  if (r.method === 'dataforseo') return `Keyword difficulty ${r.kd}: DataForSEO's keyword_difficulty (logarithmic 0-100) was used because the top-10 backlink averages were not returned for this keyword, so the RankHub formula could not run. RankHub formula weights for reference: ${w}.`;
  const c = r.components || {};
  const parts = Object.entries(WEIGHTS).map(([k, v]) => `${k} ${c[k] == null ? 'n/a' : Math.round(c[k])} × ${(v * 100).toFixed(1)}%`).join('; ');
  return `Keyword difficulty ${r.kd}: RankHub formula over the top-10 averages from DataForSEO Labs. Components (0-100): ${parts}. Referring domains and volume are log-scaled (10,000 RDs = 100, 1M searches = 100); authority is the average page rank / 10; follow ratio is dofollow ÷ backlinks; SERP features add ${Object.entries(SERP_FEATURE_WEIGHTS).map(([k, v]) => `${k} ${v}`).join(', ')} (capped at 1). Missing components are dropped and weights re-normalised (coverage ${r.coverage}).${r.dataforseoKd != null ? ` DataForSEO's own KD for comparison: ${r.dataforseoKd}.` : ''}`;
}
