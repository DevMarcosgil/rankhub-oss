// Data Router providers: one function per router tool, each returning a normalized Diagnosis
// section plus the source stamps for every upstream call it made. All DataForSEO traffic goes
// through the injected repo client (src/data/dataforseo.js makeClient): its cache, its spend
// reserve/settle and the run gate apply exactly as for every other tool — a call made without
// "run": true answers from cache or throws code 'needs_run', which these functions deliberately
// rethrow (the API layer renders it as the spend gate). Any other single-endpoint failure is
// recorded in the section's `errors` and the rest of the section still assembles.
import { mentionsTask, parseMentions } from '../engines/llm-mentions.js';

const GATE_CODES = new Set(['needs_run', 'needs_credentials']);
const arr = (v) => (Array.isArray(v) ? v : []);
const round4 = (n) => Math.round(n * 10000) / 10000;

function srcOf(res, provider, endpoint) {
  return { provider, endpoint, cost_usd: Number(res?.cost || 0), cached: !!res?.cached, fetched_at: res?.fetchedAt ? new Date(res.fetchedAt).toISOString() : null };
}

// Runs one upstream call; gate errors propagate, anything else is collected.
async function attempt(errors, fn) {
  try { return await fn(); }
  catch (e) {
    if (GATE_CODES.has(e.code)) throw e;
    errors.push({ endpoint: e.endpoint || null, code: e.code || 'error', message: String(e.message || e).slice(0, 300) });
    return null;
  }
}

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
const firstUrlDomain = (text) => { const m = String(text || '').match(/https?:\/\/[^\s)]+/i); return m ? hostOf(m[0]) : null; };
const normText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

// ---------------------------------------------------------------- seo_state
export async function fetchSeoState(dfs, { domain, keywords = [], locationCode = 2840, businessName = '', placeId = '' } = {}) {
  if (!domain) throw new Error('seo_state needs a domain.');
  const sources = [];
  const errors = [];
  const call = async (endpoint, task, opts) => {
    const res = await dfs.call(endpoint, task, opts);
    sources.push(srcOf(res, 'dataforseo', endpoint));
    return res;
  };

  const rankedRes = await attempt(errors, () => call('dataforseo_labs/google/ranked_keywords/live',
    { target: domain, location_code: locationCode, language_code: 'en', limit: 1000, order_by: ['keyword_data.keyword_info.search_volume,desc'] }, { ttlDays: 7 }));
  const rankedItems = arr(rankedRes?.result?.[0]?.items).map((it) => {
    const serp = it?.ranked_serp_element?.serp_item || it?.ranked_serp_element || {};
    return {
      keyword: String(it?.keyword_data?.keyword || '').toLowerCase(),
      position: serp.rank_absolute ?? serp.rank_group ?? null,
      volume: it?.keyword_data?.keyword_info?.search_volume ?? null,
      url: serp.url || null,
    };
  }).filter((r) => r.keyword);
  const rankedTotal = rankedRes?.result?.[0]?.total_count ?? rankedItems.length;
  const byKeyword = new Map(rankedItems.map((r) => [r.keyword, r]));

  let volumeByKeyword = new Map();
  if (keywords.length) {
    const volRes = await attempt(errors, () => call('keywords_data/google_ads/search_volume/live',
      { keywords: keywords.slice(0, 1000), location_code: locationCode, language_code: 'en' }, { ttlDays: 30 }));
    volumeByKeyword = new Map(arr(volRes?.result?.[0]?.items).map((it) => [String(it?.keyword || '').toLowerCase(), it?.search_volume ?? null]));
  }
  const keywordSet = keywords.map((k) => {
    const key = String(k).toLowerCase();
    const hit = byKeyword.get(key);
    return { keyword: key, position: hit?.position ?? null, volume: volumeByKeyword.get(key) ?? hit?.volume ?? null };
  });
  const counted = keywordSet.length ? keywordSet : rankedItems;
  const inTop = (n) => counted.filter((r) => r.position != null && r.position <= n).length;

  const backRes = await attempt(errors, () => call('backlinks/summary/live', { target: domain, include_subdomains: true }, { ttlDays: 7 }));
  const b = backRes?.result?.[0] || null;
  const backlinks = b ? {
    rank: b.rank ?? null,
    referring_domains: b.referring_domains ?? null,
    referring_main_domains: b.referring_main_domains ?? null,
    backlinks: b.backlinks ?? null,
    spam_score: b.spam_score ?? null,
  } : null;

  let gbp = null;
  if (placeId || businessName) {
    const task = placeId
      ? { place_id: placeId, location_code: locationCode, language_code: 'en' }
      : { keyword: businessName, location_code: locationCode, language_code: 'en' };
    const infoRes = await attempt(errors, () => call('business_data/google/my_business_info/live', task, { ttlDays: 1 }));
    const item = arr(infoRes?.result?.[0]?.items).find((x) => x?.type === 'google_business_info') || arr(infoRes?.result?.[0]?.items)[0] || null;
    gbp = item ? {
      found: true,
      title: item.title || null,
      rating: item.rating?.value ?? null,
      reviews_count: item.rating?.votes_count ?? null,
      category: item.category || null,
      categories: [item.category, ...arr(item.additional_categories)].filter(Boolean),
      address: typeof item.address === 'string' ? item.address : (item.address_info ? [item.address_info.street_address, item.address_info.city, item.address_info.zip].filter(Boolean).join(', ') || null : null),
      phone: item.phone || null,
      website: item.url || null,
      place_id: item.place_id || placeId || null,
      cid: item.cid ?? null,
    } : { found: false, title: null, rating: null, reviews_count: null, category: null, categories: [], address: null, phone: null, website: null, place_id: placeId || null, cid: null };
  }

  const tracked = keywordSet.length || rankedTotal;
  const top10 = inTop(10);
  const section = {
    domain,
    keywords_tracked: tracked,
    keywords_top3: inTop(3),
    keywords_top10: top10,
    keywords_top100: inTop(100),
    keyword_set: keywordSet,
    top_keywords: [...rankedItems].filter((r) => r.position != null).sort((a, b) => a.position - b.position).slice(0, 10),
    ranked_keywords_total: rankedTotal,
    backlinks,
    gbp,
    scorecard: {
      keywords_tracked: tracked,
      keywords_top10: top10,
      top10_share: tracked ? round4(top10 / tracked) : 0,
      backlink_rank: backlinks?.rank ?? null,
      referring_domains: backlinks?.referring_domains ?? null,
      gbp_rating: gbp?.rating ?? null,
      gbp_reviews: gbp?.reviews_count ?? null,
    },
  };
  return { section, sources, errors };
}

// ---------------------------------------------------------------- aeo_check
export async function fetchAeoCheck(dfs, { domain, brandName = '', categoryKeyword = '', prompts = [], locationCode = 2840 } = {}) {
  if (!domain) throw new Error('aeo_check needs a domain.');
  const sources = [];
  const errors = [];
  const call = async (task) => {
    const res = await dfs.call('ai_optimization/llm_mentions/search_mentions/live', task, { ttlDays: 7 });
    sources.push(srcOf(res, 'dataforseo', 'ai_optimization/llm_mentions/search_mentions/live'));
    return parseMentions(res.result, domain);
  };
  const brandHit = (item) => item.ourSource || arr(item.brands).some((b) => brandName && normText(b) === normText(brandName));
  const seen = new Map();
  const absorb = (parsed) => {
    for (const item of arr(parsed?.items)) {
      const key = `${item.platform || ''}|${normText(item.question)}`;
      if (!key || seen.has(key)) continue;
      seen.set(key, {
        question: item.question,
        platform: item.platform || null,
        brand_cited: brandHit(item),
        cited_brands: arr(item.brands),
        cited_sources: arr(item.sources).map((s) => s.domain).filter(Boolean),
      });
    }
  };
  const own = await attempt(errors, () => call(mentionsTask(domain, { platform: 'both', limit: 50, locationCode })));
  if (own) absorb(own);
  if (categoryKeyword) {
    const cat = await attempt(errors, () => call({ target: [{ keyword: categoryKeyword, search_filter: 'include' }], location_code: locationCode, language_code: 'en', limit: 50 }));
    if (cat) absorb(cat);
  }
  const questions = [...seen.values()];
  const citedCount = questions.filter((q) => q.brand_cited).length;
  const brandCounts = new Map();
  const sourceCounts = new Map();
  for (const q of questions) {
    for (const b of q.cited_brands) { if (brandName && normText(b) === normText(brandName)) continue; brandCounts.set(b, (brandCounts.get(b) || 0) + 1); }
    for (const s of q.cited_sources) { if (s === domain) continue; sourceCounts.set(s, (sourceCounts.get(s) || 0) + 1); }
  }
  const byCount = (map, key) => [...map.entries()].map(([v, count]) => ({ [key]: v, count })).sort((a, b) => b.count - a.count);
  const panel = prompts.map((prompt) => {
    const np = normText(prompt);
    const hit = questions.find((q) => { const nq = normText(q.question); return nq.includes(np) || np.includes(nq); });
    return hit
      ? { prompt, matched_question: hit.question, brand_cited: hit.brand_cited, cited_brands: hit.cited_brands, cited_sources: hit.cited_sources }
      : { prompt, matched_question: null, brand_cited: false, cited_brands: [], cited_sources: [] };
  });
  const section = {
    brand: { domain, name: brandName || null },
    questions_checked: questions.length,
    brand_cited_questions: citedCount,
    brand_citation_share: questions.length ? round4(citedCount / questions.length) : 0,
    panel,
    top_cited_brands: byCount(brandCounts, 'brand').slice(0, 10),
    top_cited_sources: byCount(sourceCounts, 'domain').slice(0, 10),
    questions: questions.slice(0, 20),
  };
  return { section, sources, errors };
}

// ---------------------------------------------------------------- local_business_search
export async function fetchLocalBusinesses(dfs, { category, locationName = '', locationCode = 2840, limit = 20, subjectName = '', subjectDomain = '' } = {}) {
  if (!category) throw new Error('local_business_search needs a category (or keyword).');
  const sources = [];
  const errors = [];
  const task = { categories: [category], limit: Math.max(1, Math.min(100, Number(limit) || 20)) };
  if (locationName) task.location_name = locationName;
  else task.location_code = locationCode;
  const res = await attempt(errors, async () => {
    const r = await dfs.call('business_data/business_listings/search/live', task, { ttlDays: 1 });
    sources.push(srcOf(r, 'dataforseo', 'business_data/business_listings/search/live'));
    return r;
  });
  const results = arr(res?.result?.[0]?.items).filter((it) => it && (it.title || it.place_id)).map((it) => ({
    name: it.title || null,
    category: it.category || null,
    rating: it.rating?.value ?? null,
    reviews_count: it.rating?.votes_count ?? null,
    phone: it.phone || null,
    website: it.url || null,
    domain: it.domain || hostOf(it.url),
    address: typeof it.address === 'string' ? it.address : null,
    place_id: it.place_id || null,
    cid: it.cid ?? null,
  })).sort((a, b) => (b.reviews_count || 0) - (a.reviews_count || 0));
  let subject = null;
  if (subjectName || subjectDomain) {
    const idx = results.findIndex((r) => (subjectDomain && r.domain === subjectDomain) || (subjectName && normText(r.name) === normText(subjectName)) || (subjectName && normText(r.name).includes(normText(subjectName))));
    subject = idx >= 0 ? { found: true, rank: idx + 1, entry: results[idx] } : { found: false, rank: null, entry: null };
  }
  const section = { query: { category, location_name: locationName || null }, total: res?.result?.[0]?.total_count ?? results.length, results, subject };
  return { section, sources, errors };
}

// ---------------------------------------------------------------- competitor_ads
const GRAPH_FIELDS = 'id,page_id,page_name,ad_creation_time,ad_delivery_start_time,ad_delivery_stop_time,ad_creative_bodies,ad_creative_link_titles,ad_creative_link_captions,ad_snapshot_url,publisher_platforms';

function normalizeGraphAd(ad) {
  const copy = arr(ad?.ad_creative_bodies)[0] || '';
  return {
    id: ad?.id || null,
    page_id: ad?.page_id || null,
    page_name: ad?.page_name || null,
    copy,
    title: arr(ad?.ad_creative_link_titles)[0] || null,
    started: ad?.ad_delivery_start_time || ad?.ad_creation_time || null,
    stopped: ad?.ad_delivery_stop_time || null,
    snapshot_url: ad?.ad_snapshot_url || null,
    platforms: arr(ad?.publisher_platforms),
    landing_domain: firstUrlDomain(copy) || firstUrlDomain(arr(ad?.ad_creative_link_captions)[0]),
  };
}

// Best-effort parse of the public library page as Firecrawl markdown: a heading starts an ad,
// a "Started running on" line dates it, the remaining lines are its copy.
export function parseLibraryMarkdown(markdown, fallbackName = '') {
  const ads = [];
  let current = null;
  for (const rawLine of String(markdown || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = line.match(/^#{1,4}\s+(.+)/);
    const started = line.match(/Started running on\s+(.+)/i);
    if (heading && !/ads library|library/i.test(heading[1])) {
      current = { id: null, page_id: null, page_name: heading[1].trim(), copy: '', title: null, started: null, stopped: null, snapshot_url: null, platforms: [], landing_domain: null };
      ads.push(current);
    } else if (started) {
      if (!current) { current = { id: null, page_id: null, page_name: fallbackName || null, copy: '', title: null, started: null, stopped: null, snapshot_url: null, platforms: [], landing_domain: null }; ads.push(current); }
      current.started = started[1].trim();
    } else if (current) {
      current.copy = current.copy ? `${current.copy} ${line}` : line;
    }
  }
  for (const ad of ads) { ad.copy = ad.copy.trim(); ad.landing_domain = firstUrlDomain(ad.copy); }
  return ads.filter((a) => a.page_name || a.copy);
}

export async function fetchCompetitorAds({ http = fetch, env = process.env } = {}, { pageId = '', pageName = '', searchTerms = '', country = 'US', limit = 50 } = {}) {
  const term = searchTerms || pageName;
  if (!pageId && !term) throw new Error('competitor_ads needs a page id, a page name or search terms.');
  let ads = null;
  let source = null;
  let officialError = null;
  if (env.META_ADS_TOKEN) {
    try {
      const params = new URLSearchParams({
        access_token: env.META_ADS_TOKEN,
        ad_reached_countries: JSON.stringify([country || 'US']),
        ad_active_status: 'ACTIVE',
        ad_type: 'ALL',
        fields: GRAPH_FIELDS,
        limit: String(Math.max(1, Math.min(100, Number(limit) || 50))),
      });
      if (pageId) params.set('page_ids', JSON.stringify([String(pageId)]));
      else params.set('search_terms', term);
      const res = await http(`https://graph.facebook.com/v21.0/ads_archive?${params}`);
      const json = await res.json().catch(() => null);
      if (!res.ok || !json || json.error) throw new Error(json?.error?.message || `Meta ads_archive HTTP ${res.status}`);
      ads = arr(json.data).map(normalizeGraphAd);
      source = 'meta_ads_archive_api';
    } catch (e) { officialError = e; }
  }
  if (ads === null) {
    if (!env.FIRECRAWL_API_KEY) {
      if (officialError) throw officialError;
      const err = new Error('Competitor ads need META_ADS_TOKEN (official Meta Ad Library API) or FIRECRAWL_API_KEY (public library scrape fallback). Neither is configured.');
      err.code = 'needs_credentials';
      throw err;
    }
    const libraryUrl = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(country || 'US')}&q=${encodeURIComponent(term || '')}&search_type=keyword_unordered${pageId ? `&view_all_page_id=${encodeURIComponent(pageId)}` : ''}`;
    const res = await http('https://api.firecrawl.dev/v1/scrape', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.FIRECRAWL_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: libraryUrl, formats: ['markdown'], timeout: 30000 }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.data?.markdown) throw new Error(`Firecrawl Ad Library scrape failed (HTTP ${res.status}).`);
    ads = parseLibraryMarkdown(json.data.markdown, pageName || term);
    source = 'meta_ad_library_firecrawl';
  }
  const byPage = new Map();
  for (const ad of ads) {
    const key = ad.page_id || ad.page_name || 'unknown';
    if (!byPage.has(key)) byPage.set(key, { page_id: ad.page_id, page_name: ad.page_name, ad_count: 0, ads: [] });
    const entry = byPage.get(key);
    entry.ad_count += 1;
    entry.ads.push(ad);
  }
  const section = {
    query: { page_id: pageId || null, page_name: pageName || null, search_terms: searchTerms || null, country: country || 'US' },
    source,
    partial: source !== 'meta_ads_archive_api',
    total_active_ads: ads.length,
    advertisers: [...byPage.values()],
    ads,
  };
  const sources = [{ provider: 'meta_ad_library', endpoint: source === 'meta_ads_archive_api' ? 'graph.facebook.com/v21.0/ads_archive' : 'facebook.com/ads/library via firecrawl scrape', cost_usd: 0, cached: false, fetched_at: new Date().toISOString() }];
  return { section, sources, errors: officialError && source !== 'meta_ads_archive_api' ? [{ endpoint: 'graph.facebook.com/v21.0/ads_archive', code: 'fallback', message: `Official route failed (${String(officialError.message).slice(0, 200)}); the public library scrape was used instead.` }] : [] };
}
