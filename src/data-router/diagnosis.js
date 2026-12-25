// Data Router (DATA_ROUTER flag): the shared "Business Diagnosis" output shape.
// The four router tools (competitor_ads, seo_state, aeo_check, local_business_search) each fill one
// section of this object; the business-diagnosis tool composes all four. A section a run did not
// produce stays null — the diagnosis never fabricates a section it did not measure. Every figure in
// a section came from an upstream response, and every upstream call is stamped in `sources` with its
// provider, endpoint, cost and fetch time, so a diagnosis can always be priced and re-checked.
// Gaps are ranked deterministically from the measured sections: same input, same gaps, no model.

export const DIAGNOSIS_KIND = 'business_diagnosis';
export const DIAGNOSIS_VERSION = 1;

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

export function createDiagnosis(business = {}, { seo_state = null, aeo = null, competitor_ads = null, local_businesses = null, sources = [], errors = [] } = {}) {
  return {
    kind: DIAGNOSIS_KIND,
    version: DIAGNOSIS_VERSION,
    generated_at: new Date().toISOString(),
    business: {
      name: business.name || null,
      domain: business.domain || null,
      category: business.category || null,
      location_name: business.location_name || null,
      location_code: business.location_code ?? null,
      place_id: business.place_id || null,
    },
    sources: [...sources],
    seo_state,
    aeo,
    competitor_ads,
    local_businesses,
    gaps: [],
    errors: [...errors],
  };
}

function gap(list, g) { list.push({ fix: '', evidence: {}, ...g }); }

// Deterministic gap rules over the measured sections. Each gap carries the numbers it was
// derived from in `evidence`, so the finding can be checked against the section it came from.
export function rankGaps(diagnosis) {
  const gaps = [];
  const seo = diagnosis.seo_state;
  if (seo) {
    const tracked = seo.keywords_tracked || 0;
    const top10 = seo.keywords_top10 || 0;
    if (tracked >= 10 && top10 === 0) {
      gap(gaps, { id: 'seo.no_top10', area: 'seo', severity: 'high', finding: `0 of ${tracked} tracked keywords rank in the top 10.`, evidence: { keywords_tracked: tracked, keywords_top10: top10 }, fix: 'Rebuild the money pages around the tracked keyword set and earn local citations before buying ads.' });
    } else if (tracked >= 10 && top10 / tracked < 0.25) {
      gap(gaps, { id: 'seo.thin_top10', area: 'seo', severity: 'medium', finding: `Only ${top10} of ${tracked} tracked keywords rank in the top 10 (${Math.round((top10 / tracked) * 100)}%).`, evidence: { keywords_tracked: tracked, keywords_top10: top10 }, fix: 'Push the positions 11-20 first: on-page work and internal links on the pages already close.' });
    }
    if (seo.backlinks && (seo.backlinks.rank ?? 99) < 50) {
      gap(gaps, { id: 'seo.weak_backlinks', area: 'seo', severity: 'medium', finding: `Backlink rank is ${seo.backlinks.rank} with ${seo.backlinks.referring_domains ?? 0} referring domains${seo.backlinks.spam_score != null ? ` and a spam score of ${seo.backlinks.spam_score}` : ''}.`, evidence: { rank: seo.backlinks.rank, referring_domains: seo.backlinks.referring_domains, spam_score: seo.backlinks.spam_score }, fix: 'Disavow the toxic links, then earn local citations and partner links in the service area.' });
    }
    if (seo.gbp && !seo.gbp.found) {
      gap(gaps, { id: 'seo.no_gbp', area: 'seo', severity: 'high', finding: 'No Google Business Profile was found for this business.', evidence: {}, fix: 'Claim or create the Google Business Profile before anything else; it is the map-pack entry ticket.' });
    } else if (seo.gbp && seo.gbp.reviews_count != null && seo.gbp.reviews_count < 30) {
      gap(gaps, { id: 'seo.few_reviews', area: 'seo', severity: 'medium', finding: `The Google profile has ${seo.gbp.reviews_count} reviews at ${seo.gbp.rating ?? '—'} stars.`, evidence: { reviews_count: seo.gbp.reviews_count, rating: seo.gbp.rating }, fix: 'Run a review drive on finished jobs until the profile passes 30 reviews.' });
    }
  }
  const aeo = diagnosis.aeo;
  if (aeo && aeo.questions_checked > 0) {
    if (aeo.brand_citation_share === 0) {
      const who = (aeo.top_cited_brands || []).slice(0, 3).map((b) => b.brand).join(', ');
      gap(gaps, { id: 'aeo.invisible', area: 'aeo', severity: 'high', finding: `AI answers cite this brand in 0 of ${aeo.questions_checked} measured questions${who ? `; they cite ${who} instead` : ''}.`, evidence: { questions_checked: aeo.questions_checked, brand_citation_share: 0, top_cited_brands: aeo.top_cited_brands || [] }, fix: 'Publish the facts AI engines quote (services, towns, prices, reviews) in crawlable pages and earn mentions on the sources AI cites.' });
    } else if (aeo.brand_citation_share < 0.5) {
      gap(gaps, { id: 'aeo.rarely_cited', area: 'aeo', severity: 'medium', finding: `AI answers cite this brand in ${Math.round(aeo.brand_citation_share * 100)}% of ${aeo.questions_checked} measured questions.`, evidence: { questions_checked: aeo.questions_checked, brand_citation_share: aeo.brand_citation_share }, fix: 'Close the citation gap on the questions where competitors are named and this brand is not.' });
    }
  }
  const ads = diagnosis.competitor_ads;
  if (ads && ads.total_active_ads === 0) {
    gap(gaps, { id: 'ads.none_running', area: 'ads', severity: 'low', finding: 'No active competitor ads were found in the Meta Ad Library for the pages and terms checked.', evidence: { advertisers_checked: (ads.advertisers || []).length }, fix: 'An empty ad library is an opening: a first credible offer in this market stands alone.' });
  }
  const local = diagnosis.local_businesses;
  if (local && local.subject && local.subject.found && local.subject.entry) {
    const mine = local.subject.entry;
    const stronger = (local.results || []).filter((r) => r !== mine && (r.reviews_count || 0) > (mine.reviews_count || 0) && (r.rating || 0) >= (mine.rating || 0));
    if (stronger.length) {
      const top = stronger[0];
      gap(gaps, { id: 'local.outreviewed', area: 'local', severity: 'medium', finding: `${top.name} shows ${top.reviews_count} reviews at ${top.rating} stars against this business's ${mine.reviews_count} at ${mine.rating}.`, evidence: { competitor: top.name, competitor_reviews: top.reviews_count, own_reviews: mine.reviews_count }, fix: 'Review volume is the local tiebreaker: run the review drive until the counts are comparable.' });
    }
  }
  diagnosis.gaps = gaps.sort((a, b) => (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]) || a.id.localeCompare(b.id));
  return diagnosis;
}

export function finalizeDiagnosis(diagnosis) {
  return rankGaps(diagnosis);
}
