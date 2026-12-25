// test/data-router.pure.test.js — Data Router Phase 1 (DATA_ROUTER flag): the four providers and the
// shared Business Diagnosis shape, exercised with fake upstreams only. No network, no live spend:
// the DataForSEO client is a stub keyed by endpoint, the Meta/Firecrawl HTTP layer is a stub fetch.
// The fixture is shaped like Acme Roofing's real Dec 14, 2026 state (72 money keywords, 0 in
// the top 10, GBP 5.0 stars / 26 reviews) without the tool logic knowing anything about CRR.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createDiagnosis, finalizeDiagnosis, DIAGNOSIS_KIND, DIAGNOSIS_VERSION } = await import('../src/data-router/diagnosis.js');
const providers = await import('../src/data-router/providers.js');
await import('../src/tools/data-router.js'); // registers the handlers
const { getTool } = await import('../src/tools/registry.js');

// ------------------------------------------------------------------ fixture
const KEYWORDS = Array.from({ length: 72 }, (_, i) => `roof repair keyword ${i + 1}`);
const rankedItems = KEYWORDS.map((keyword, i) => ({
  type: 'organic',
  keyword_data: { keyword, keyword_info: { search_volume: 100 + i * 10 } },
  ranked_serp_element: { serp_item: { rank_absolute: 11 + i, url: `https://acmeroofing.example/p${i}` } },
}));
const CRR_DFS = {
  'dataforseo_labs/google/ranked_keywords/live': { result: [{ total_count: 72, items_count: 72, items: rankedItems }], cost: 0.02, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z') },
  'keywords_data/google_ads/search_volume/live': { result: [{ items: KEYWORDS.map((keyword, i) => ({ keyword, search_volume: 100 + i * 10 })) }], cost: 0.09, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z') },
  'backlinks/summary/live': { result: [{ target: 'acmeroofing.example', rank: 12, referring_domains: 615, backlinks: 2400, spam_score: 69 }], cost: 0.02, cached: true, fetchedAt: new Date('2026-12-14T10:00:00Z') },
  'business_data/google/my_business_info/live': {
    result: [{
      items: [{
        type: 'google_business_info', title: 'Acme Roofing', category: 'Roofing contractor',
        additional_categories: ['Roof repair service'], rating: { value: 5.0, votes_count: 26 },
        address: '100 Main St, Sampletown, KY 40001', phone: '+1 555-010-0100',
        url: 'https://acmeroofing.example', place_id: 'ChIJC9j4HJG39wsResWJSbq4f_s', cid: 987654321,
      }],
    }], cost: 0.003, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z'),
  },
  'ai_optimization/llm_mentions/search_mentions/live': null, // filled per-test below
};
const mentionsDomainEmpty = { result: [{ total_count: 0, items_count: 0, items: [] }], cost: 0.1, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z') };
const mentionsCategory = {
  result: [{
    total_count: 2, items_count: 2,
    items: [
      { platform: 'google', model_name: 'google_ai_overview', question: 'Who is the best roofer in Richmond KY?', answer: 'A Godsend Roofing is highly rated…', sources: [{ domain: 'agodsendroofing.com', url: 'https://agodsendroofing.com', title: 'A Godsend' }], brand_entities: [{ title: 'A Godsend Roofing' }], ai_search_volume: 40 },
      { platform: 'chat_gpt', model_name: 'gpt', question: 'Best roof repair company near Richmond Kentucky', answer: 'Lex Roofing…', sources: [{ domain: 'lexroofing.com', url: 'https://lexroofing.com', title: 'Lex Roofing' }], brand_entities: [{ title: 'Lex Roofing' }], ai_search_volume: 25 },
    ],
  }], cost: 0.1, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z'),
};

function fakeDfs(map) {
  return {
    isConfigured: () => true,
    call: async (endpoint, task) => {
      const hit = typeof map === 'function' ? map(endpoint, task) : map[endpoint];
      if (!hit) { const e = new Error(`no fixture for ${endpoint}`); e.code = 'no_fixture'; throw e; }
      return hit;
    },
  };
}
const crrDfs = () => fakeDfs((endpoint, task) => {
  if (endpoint === 'ai_optimization/llm_mentions/search_mentions/live') {
    return task.target?.[0]?.domain ? mentionsDomainEmpty : mentionsCategory;
  }
  return CRR_DFS[endpoint];
});

// ------------------------------------------------------------------ seo_state
test('seo_state assembles rankings, volume, backlinks and GBP into one scorecard', async () => {
  const { section, sources } = await providers.fetchSeoState(crrDfs(), {
    domain: 'acmeroofing.example', keywords: KEYWORDS, locationCode: 1017874,
    businessName: 'Acme Roofing', placeId: 'ChIJC9j4HJG39wsResWJSbq4f_s',
  });
  assert.equal(section.domain, 'acmeroofing.example');
  assert.equal(section.keywords_tracked, 72);
  assert.equal(section.keywords_top10, 0, 'fixture has every position at 11 or worse');
  assert.equal(section.keyword_set.length, 72);
  assert.equal(section.keyword_set[0].position, 11);
  assert.ok(section.keyword_set[0].volume > 0);
  assert.equal(section.top_keywords.length, 10);
  assert.equal(section.top_keywords[0].position, 11);
  assert.equal(section.backlinks.referring_domains, 615);
  assert.equal(section.backlinks.spam_score, 69);
  assert.equal(section.gbp.found, true);
  assert.equal(section.gbp.rating, 5.0);
  assert.equal(section.gbp.reviews_count, 26);
  assert.equal(section.scorecard.keywords_top10, 0);
  assert.equal(section.scorecard.top10_share, 0);
  assert.equal(section.scorecard.gbp_reviews, 26);
  assert.ok(sources.length >= 4 && sources.every((s) => s.provider === 'dataforseo' && s.endpoint && 'cost_usd' in s));
});

test('seo_state propagates the spend gate instead of swallowing it', async () => {
  const gated = { isConfigured: () => true, call: async () => { const e = new Error('Not fetched yet.'); e.code = 'needs_run'; throw e; } };
  await assert.rejects(() => providers.fetchSeoState(gated, { domain: 'x.example.com' }), (e) => e.code === 'needs_run');
});

// ------------------------------------------------------------------ aeo_check
test('aeo_check reports who AI answers cite when the brand is absent', async () => {
  const { section } = await providers.fetchAeoCheck(crrDfs(), {
    domain: 'acmeroofing.example', brandName: 'Acme Roofing', categoryKeyword: 'roof repair',
    prompts: ['best roofer in Richmond KY'], locationCode: 2840,
  });
  assert.equal(section.brand.domain, 'acmeroofing.example');
  assert.equal(section.brand_citation_share, 0);
  assert.ok(section.questions_checked >= 2);
  const brands = section.top_cited_brands.map((b) => b.brand);
  assert.ok(brands.includes('A Godsend Roofing'), brands.join(','));
  assert.ok(!brands.some((b) => /central roof/i.test(b)), 'the subject brand is not listed as a cited competitor');
  const panel = section.panel.find((p) => p.prompt === 'best roofer in Richmond KY');
  assert.ok(panel, 'the fixed panel prompt is reported');
  assert.equal(panel.brand_cited, false);
  assert.ok(panel.matched_question && /best roofer/i.test(panel.matched_question));
});

// ------------------------------------------------------------------ local_business_search
test('local_business_search normalizes listings and locates the subject', async () => {
  const dfs = fakeDfs({
    'business_data/business_listings/search/live': {
      result: [{
        total_count: 2,
        items: [
          { type: 'business_listing', title: 'A Godsend Roofing', category: 'Roofing contractor', rating: { value: 4.9, votes_count: 297 }, phone: '+1 859-555-0100', url: 'https://agodsendroofing.com', domain: 'agodsendroofing.com', address: 'Richmond, KY', place_id: 'P1', cid: 1 },
          { type: 'business_listing', title: 'Acme Roofing', category: 'Roofing contractor', rating: { value: 5.0, votes_count: 26 }, phone: '+1 555-010-0100', url: 'https://acmeroofing.example', domain: 'acmeroofing.example', address: 'Beattyville, KY', place_id: 'P2', cid: 2 },
        ],
      }], cost: 0.01, cached: false, fetchedAt: new Date('2026-12-14T10:00:00Z'),
    },
  });
  const { section } = await providers.fetchLocalBusinesses(dfs, { category: 'Roofing contractor', locationName: 'Richmond, Kentucky, United States', subjectName: 'Acme Roofing' });
  assert.equal(section.results.length, 2);
  assert.equal(section.results[0].reviews_count, 297);
  assert.equal(section.subject.found, true);
  assert.equal(section.subject.rank, 2);
  assert.equal(section.subject.entry.reviews_count, 26);
});

// ------------------------------------------------------------------ competitor_ads
const graphAds = {
  data: [{
    id: '9001', page_id: '111', page_name: 'Lexington Roof Pros',
    ad_creative_bodies: ['Need a new roof? Get a free inspection this week: https://lexroofpros.example.com/quote'],
    ad_creative_link_titles: ['Free Roof Inspection'], ad_delivery_start_time: '2026-11-01T00:00:00+0000',
    ad_snapshot_url: 'https://www.facebook.com/ads/library/?id=9001', publisher_platforms: ['facebook', 'instagram'],
  }],
};
test('competitor_ads uses the official Meta ads_archive route when a token exists', async () => {
  const seen = [];
  const http = async (url) => { seen.push(String(url)); return { ok: true, status: 200, json: async () => graphAds }; };
  const { section, sources } = await providers.fetchCompetitorAds({ http, env: { META_ADS_TOKEN: 'tok' } }, { searchTerms: 'roof repair', country: 'US' });
  assert.ok(seen[0].includes('graph.facebook.com') && seen[0].includes('ads_archive'), seen[0]);
  assert.equal(section.source, 'meta_ads_archive_api');
  assert.equal(section.total_active_ads, 1);
  assert.equal(section.ads[0].page_name, 'Lexington Roof Pros');
  assert.match(section.ads[0].copy, /free inspection/i);
  assert.equal(section.ads[0].landing_domain, 'lexroofpros.example.com');
  assert.equal(section.advertisers[0].page_name, 'Lexington Roof Pros');
  assert.equal(sources[0].provider, 'meta_ad_library');
});

test('competitor_ads falls back to a Firecrawl scrape of the public library without a Meta token', async () => {
  const http = async (url, opts) => {
    assert.ok(String(url).includes('api.firecrawl.dev'), String(url));
    const body = JSON.parse(opts.body);
    assert.ok(body.url.includes('facebook.com/ads/library'), body.url);
    return { ok: true, status: 200, json: async () => ({ success: true, data: { markdown: '## Lexington Roof Pros\nStarted running on Nov 1, 2026\nNeed a new roof? Get a free inspection this week.\n' } }) };
  };
  const { section } = await providers.fetchCompetitorAds({ http, env: { FIRECRAWL_API_KEY: 'fc' } }, { searchTerms: 'roof repair', country: 'US' });
  assert.equal(section.source, 'meta_ad_library_firecrawl');
  assert.equal(section.partial, true);
  assert.ok(section.total_active_ads >= 1);
  assert.match(section.ads[0].copy + section.ads[0].page_name, /Lexington Roof Pros|free inspection/i);
});

test('competitor_ads without any credential is a needs_credentials error, never a silent empty', async () => {
  await assert.rejects(
    () => providers.fetchCompetitorAds({ http: async () => { throw new Error('must not be called'); }, env: {} }, { searchTerms: 'roof' }),
    (e) => e.code === 'needs_credentials',
  );
});

// ------------------------------------------------------------------ diagnosis shape
test('the shared Business Diagnosis shape assembles all four sections and ranks gaps', async () => {
  const business = { name: 'Acme Roofing', domain: 'acmeroofing.example', category: 'Roofing contractor', location_name: 'Richmond, Kentucky', location_code: 1017874, place_id: 'ChIJC9j4HJG39wsResWJSbq4f_s' };
  const seo = await providers.fetchSeoState(crrDfs(), { domain: business.domain, keywords: KEYWORDS, locationCode: 1017874, businessName: business.name, placeId: business.place_id });
  const aeo = await providers.fetchAeoCheck(crrDfs(), { domain: business.domain, brandName: business.name, categoryKeyword: 'roof repair', prompts: ['best roofer in Richmond KY'] });
  const diag = finalizeDiagnosis(createDiagnosis(business, {
    seo_state: seo.section, aeo: aeo.section, sources: [...seo.sources, ...aeo.sources],
  }));
  assert.equal(diag.kind, DIAGNOSIS_KIND);
  assert.equal(diag.version, DIAGNOSIS_VERSION);
  assert.equal(diag.business.domain, 'acmeroofing.example');
  assert.equal(diag.seo_state.gbp.reviews_count, 26);
  assert.equal(diag.aeo.brand_citation_share, 0);
  assert.equal(diag.competitor_ads, null, 'sections not run stay null, never fabricated');
  const gapIds = diag.gaps.map((g) => g.id);
  assert.ok(gapIds.includes('seo.no_top10'), gapIds.join(','));
  assert.ok(gapIds.includes('aeo.invisible'), gapIds.join(','));
  const noTop = diag.gaps.find((g) => g.id === 'seo.no_top10');
  assert.equal(noTop.severity, 'high');
  assert.match(noTop.finding, /0 of 72/);
  assert.ok(diag.sources.length >= 5);
  assert.ok(diag.generated_at);
});

// ------------------------------------------------------------------ handlers
test('the registry handlers are wired and the diagnosis handler composes all sections', async () => {
  for (const slug of ['competitor-ads', 'seo-state', 'aeo-check', 'local-business-search', 'business-diagnosis']) {
    assert.ok(getTool(`datarouter/${slug}`), `datarouter/${slug} registered`);
  }
  const http = async () => ({ ok: true, status: 200, json: async () => graphAds });
  const handler = getTool('datarouter/business-diagnosis').handler;
  const vm = await handler({
    req: { query: { keywords: KEYWORDS.join(','), prompts: 'best roofer in Richmond KY', business_name: 'Acme Roofing', category: 'Roofing contractor', search_terms: 'roof repair' } },
    user: { id: 1 }, workspace: { id: 1 }, plan: null,
    project: { id: 2, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874, location_name: 'Richmond, Kentucky' },
    projects: [], input: { domain: 'acmeroofing.example', location: 1017874, keyword: '', competitors: [] },
    dfs: crrDfs(), dataRouterDeps: { http, env: { META_ADS_TOKEN: 'tok' } }, log: console,
  });
  assert.equal(vm.state, 'ok', vm.message || '');
  const diag = vm.extra.diagnosis;
  assert.equal(diag.kind, 'business_diagnosis');
  assert.equal(diag.seo_state.keywords_top10, 0);
  assert.equal(diag.aeo.brand_citation_share, 0);
  assert.equal(diag.competitor_ads.total_active_ads, 1);
  assert.ok(diag.gaps.length >= 2);
});
