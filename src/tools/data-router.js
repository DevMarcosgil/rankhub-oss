// Data Router tools (DATA_ROUTER flag; the toolkit exists in ia.js only while the flag is on, and
// src/tools/index.js imports this file only then). Four job-shaped tools over sources RankHub
// already pays for — Meta Ad Library, DataForSEO SEO/GBP/backlinks, DataForSEO LLM Mentions,
// DataForSEO Business Data — plus the composer that assembles all four into one Business
// Diagnosis (src/data-router/diagnosis.js). Every handler returns the diagnosis (or its section
// of it) in extra.diagnosis, so REST and MCP callers always get the shared shape, and the page
// view gets kpis/tables from the same numbers. Spend discipline is inherited: the injected dfs
// client answers from cache without run=true and reserves/settles through budgets.js with it.
import { registerTool } from './registry.js';
import { createDiagnosis, finalizeDiagnosis } from '../data-router/diagnosis.js';
import { fetchSeoState, fetchAeoCheck, fetchLocalBusinesses, fetchCompetitorAds } from '../data-router/providers.js';

const GATE_CODES = new Set(['needs_run', 'needs_credentials']);
const arr = (v) => (Array.isArray(v) ? v : []);

function parseList(v) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  const s = String(v || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) { try { const p = JSON.parse(s); if (Array.isArray(p)) return p.map((x) => String(x).trim()).filter(Boolean); } catch { /* fall through */ } }
  return s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
}

function argsOf(ctx) {
  const q = ctx.req?.query || {};
  return {
    businessName: String(q.business_name || q.business || ''),
    category: String(q.category || ''),
    keywords: parseList(q.keywords ?? q.keyword_set),
    prompts: parseList(q.prompts ?? q.prompt),
    pageId: String(q.page_id || ''),
    pageName: String(q.page_name || ''),
    searchTerms: String(q.search_terms || ''),
    placeId: String(q.place_id || ''),
    locationName: String(q.location_name || ''),
    country: String(q.country || 'US'),
    limit: Number(q.limit) || 0,
  };
}

function businessOf(ctx, a) {
  const project = ctx.project || {};
  return {
    name: a.businessName || project.name || null,
    domain: ctx.input?.domain || project.domain || null,
    category: a.category || null,
    location_name: a.locationName || project.location_name || null,
    location_code: ctx.input?.location || project.location_code || 2840,
    place_id: a.placeId || null,
  };
}

function diagnosisVm(diag, { kpis = [], tables = [] } = {}) {
  const cost = (diag.sources || []).reduce((sum, s) => sum + (Number(s.cost_usd) || 0), 0);
  return {
    state: 'ok',
    kpis,
    tables,
    extra: { diagnosis: diag },
    source: { name: 'Data Router (Meta Ad Library + DataForSEO)', fetchedAt: new Date(diag.generated_at), cost, cached: (diag.sources || []).every((s) => s.cached) && diag.sources.length > 0 },
    computed: 'Assembled by the Data Router from the stamped sources in extra.diagnosis.sources. Sections a run did not produce stay null; gaps are ranked by fixed rules from the measured sections (src/data-router/diagnosis.js).',
  };
}

const gapsTable = (diag) => (diag.gaps.length ? [{
  title: 'Ranked gaps',
  columns: [{ key: 'severity', label: 'Severity' }, { key: 'area', label: 'Area' }, { key: 'finding', label: 'Finding' }, { key: 'fix', label: 'Fix' }],
  rows: diag.gaps.map((g) => ({ severity: g.severity, area: g.area, finding: g.finding, fix: g.fix })),
}] : []);

// ---------------------------------------------------------------- competitor-ads
registerTool('datarouter/competitor-ads', async (ctx) => {
  const a = argsOf(ctx);
  const business = businessOf(ctx, a);
  let out;
  try {
    out = await fetchCompetitorAds(ctx.dataRouterDeps || {}, {
      pageId: a.pageId, pageName: a.pageName || String(ctx.input?.keyword || ''),
      searchTerms: a.searchTerms || String(ctx.input?.keyword || '') || business.category || '',
      country: a.country, limit: a.limit || 50,
    });
  } catch (e) {
    if (e.code === 'needs_credentials') return { state: 'needs', needs: { what: 'Meta Ad Library access', envVar: 'META_ADS_TOKEN, FIRECRAWL_API_KEY', how: 'Set META_ADS_TOKEN (official ads_archive route) or FIRECRAWL_API_KEY (public library scrape fallback) in the server secrets.' }, message: e.message };
    throw e;
  }
  const diag = finalizeDiagnosis(createDiagnosis(business, { competitor_ads: out.section, sources: out.sources, errors: out.errors }));
  return diagnosisVm(diag, {
    kpis: [
      { label: 'Active ads', value: String(out.section.total_active_ads) },
      { label: 'Advertisers', value: String(out.section.advertisers.length) },
      { label: 'Source', value: out.section.partial ? 'Ad Library (scrape)' : 'Ad Library API' },
    ],
    tables: [...(out.section.ads.length ? [{
      title: 'Active competitor ads',
      columns: [{ key: 'page', label: 'Advertiser' }, { key: 'started', label: 'Running since' }, { key: 'copy', label: 'Ad copy' }, { key: 'landing', label: 'Landing domain' }],
      rows: out.section.ads.map((ad) => ({ page: ad.page_name || ad.page_id || '', started: ad.started || '', copy: String(ad.copy || '').slice(0, 240), landing: ad.landing_domain || '' })),
    }] : []), ...gapsTable(diag)],
  });
});

// ---------------------------------------------------------------- seo-state
registerTool('datarouter/seo-state', async (ctx) => {
  const a = argsOf(ctx);
  const business = businessOf(ctx, a);
  const keywords = a.keywords.length ? a.keywords : parseList(ctx.input?.keyword);
  const out = await fetchSeoState(ctx.dfs, {
    domain: business.domain, keywords, locationCode: business.location_code,
    businessName: business.name || '', placeId: business.place_id || '',
  });
  const diag = finalizeDiagnosis(createDiagnosis(business, { seo_state: out.section, sources: out.sources, errors: out.errors }));
  const s = out.section;
  return diagnosisVm(diag, {
    kpis: [
      { label: 'Keywords in top 10', value: `${s.keywords_top10} of ${s.keywords_tracked}` },
      { label: 'Referring domains', value: s.backlinks?.referring_domains != null ? String(s.backlinks.referring_domains) : '—' },
      { label: 'Google reviews', value: s.gbp?.reviews_count != null ? `${s.gbp.reviews_count} at ${s.gbp.rating ?? '—'} stars` : 'No profile found' },
    ],
    tables: [...(s.top_keywords.length ? [{
      title: 'Best-ranked keywords',
      columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position', kind: 'int' }, { key: 'volume', label: 'Searches / mo', kind: 'int' }, { key: 'url', label: 'Page' }],
      rows: s.top_keywords.map((k) => ({ keyword: k.keyword, position: k.position, volume: k.volume, url: k.url || '' })),
    }] : []), ...gapsTable(diag)],
  });
});

// ---------------------------------------------------------------- aeo-check
registerTool('datarouter/aeo-check', async (ctx) => {
  const a = argsOf(ctx);
  const business = businessOf(ctx, a);
  const categoryKeyword = String(ctx.input?.keyword || '') || business.category || '';
  const out = await fetchAeoCheck(ctx.dfs, {
    domain: business.domain, brandName: business.name || '', categoryKeyword,
    prompts: a.prompts, locationCode: business.location_code,
  });
  const diag = finalizeDiagnosis(createDiagnosis(business, { aeo: out.section, sources: out.sources, errors: out.errors }));
  const s = out.section;
  return diagnosisVm(diag, {
    kpis: [
      { label: 'AI citation share', value: `${Math.round((s.brand_citation_share || 0) * 100)}%` },
      { label: 'Questions measured', value: String(s.questions_checked) },
      { label: 'Top cited instead', value: s.top_cited_brands[0]?.brand || '—' },
    ],
    tables: [...(s.questions.length ? [{
      title: 'AI questions measured',
      columns: [{ key: 'question', label: 'Question' }, { key: 'cited', label: 'Brand cited' }, { key: 'who', label: 'Cited instead' }],
      rows: s.questions.map((q) => ({ question: q.question, cited: q.brand_cited ? 'yes' : 'no', who: q.cited_brands.join(', ') })),
    }] : []), ...gapsTable(diag)],
  });
});

// ---------------------------------------------------------------- local-business-search
registerTool('datarouter/local-business-search', async (ctx) => {
  const a = argsOf(ctx);
  const business = businessOf(ctx, a);
  const category = a.category || String(ctx.input?.keyword || '');
  const out = await fetchLocalBusinesses(ctx.dfs, {
    category, locationName: business.location_name || '', locationCode: business.location_code,
    limit: a.limit || 20, subjectName: business.name || '', subjectDomain: business.domain || '',
  });
  const diag = finalizeDiagnosis(createDiagnosis(business, { local_businesses: out.section, sources: out.sources, errors: out.errors }));
  const s = out.section;
  return diagnosisVm(diag, {
    kpis: [
      { label: 'Businesses found', value: String(s.results.length) },
      { label: 'Subject rank (by reviews)', value: s.subject?.found ? `#${s.subject.rank}` : 'Not in results' },
    ],
    tables: [...(s.results.length ? [{
      title: `${category} — ${business.location_name || 'local'}`,
      columns: [{ key: 'name', label: 'Business' }, { key: 'rating', label: 'Rating' }, { key: 'reviews', label: 'Reviews', kind: 'int' }, { key: 'phone', label: 'Phone' }, { key: 'website', label: 'Website' }],
      rows: s.results.map((r) => ({ name: r.name || '', rating: r.rating ?? '', reviews: r.reviews_count, phone: r.phone || '', website: r.website || '' })),
    }] : []), ...gapsTable(diag)],
  });
});

// ---------------------------------------------------------------- business-diagnosis (composer)
registerTool('datarouter/business-diagnosis', async (ctx) => {
  const a = argsOf(ctx);
  const business = businessOf(ctx, a);
  const keywords = a.keywords.length ? a.keywords : parseList(ctx.input?.keyword);
  const errors = [];
  const sources = [];
  const sections = {};
  const run = async (key, fn) => {
    try { const out = await fn(); sections[key] = out.section; sources.push(...out.sources); errors.push(...(out.errors || [])); }
    catch (e) {
      if (GATE_CODES.has(e.code) && e.code === 'needs_run') throw e; // the spend gate stops the whole run, as everywhere else
      errors.push({ section: key, code: e.code || 'error', message: String(e.message || e).slice(0, 300) });
      sections[key] = null;
    }
  };
  await run('seo_state', () => fetchSeoState(ctx.dfs, { domain: business.domain, keywords, locationCode: business.location_code, businessName: business.name || '', placeId: business.place_id || '' }));
  await run('aeo', () => fetchAeoCheck(ctx.dfs, { domain: business.domain, brandName: business.name || '', categoryKeyword: String(ctx.input?.keyword || '') || business.category || '', prompts: a.prompts, locationCode: business.location_code }));
  await run('local_businesses', () => fetchLocalBusinesses(ctx.dfs, { category: business.category || String(ctx.input?.keyword || ''), locationName: business.location_name || '', locationCode: business.location_code, limit: a.limit || 20, subjectName: business.name || '', subjectDomain: business.domain || '' }));
  await run('competitor_ads', () => fetchCompetitorAds(ctx.dataRouterDeps || {}, { pageId: a.pageId, pageName: a.pageName, searchTerms: a.searchTerms || arr(ctx.input?.competitors)[0] || business.category || '', country: a.country, limit: a.limit || 50 }));
  const diag = finalizeDiagnosis(createDiagnosis(business, { ...sections, sources, errors }));
  return diagnosisVm(diag, {
    kpis: [
      { label: 'Sections measured', value: String(['seo_state', 'aeo', 'competitor_ads', 'local_businesses'].filter((k) => diag[k]).length) + ' of 4' },
      { label: 'Gaps found', value: String(diag.gaps.length) },
      { label: 'Top gap', value: diag.gaps[0]?.finding?.slice(0, 80) || '—' },
    ],
    tables: gapsTable(diag),
  });
});
