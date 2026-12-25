// Keyword Overview and Keyword Explorer (lane A). Replaces the phase-B handlers in seo.js (loaded after it).
//
// Cost rule for both pages: NOTHING is fetched without an explicit Run, and every block is priced before it.
// A plain page load reads the cache only ($0, "peek"); the Run button fetches what is missing. Each block
// lists its endpoint, whether it is already cached, and the list-price estimate in vm.extra.plan.
import { registerTool, getTool } from './registry.js';
import { activeShare, sharePath, isLiveShare } from '../engines/share-links.js';
import { q, one } from '../db.js';
import { PRICE_ESTIMATE, cacheKey } from '../data/dataforseo.js';
import { locationName, LANGUAGE, DEFAULT_LOCATION } from '../data/locations.js';
import * as difficulty from '../engines/difficulty.js';
import * as text from '../engines/text.js';
import * as kw from '../engines/keywords.js';
import { E, LABS_TTL, peek, first, items, r0, r2, sourceOf, guard, labsLocation, kwRow, kdMethodNote } from './seo.js';
import { priceHint, showPrices } from '../simple/prices.js';
import { resolveGotoUrlsFor, exactPageUrl, shownPageUrl } from '../data/goto-links.js';

export const SERP_ADV = 'serp/google/organic/live/advanced';
const GLOBAL_TTL = 30;
const ACSUGGEST = 'https://suggestqueries.google.com/complete/search';

export const kwDeps = { fetchImpl: undefined, gotoFetch: undefined }; // gotoFetch: resolves Google goto links (D-473)

const price = (endpoint) => PRICE_ESTIMATE[endpoint] ?? 0.05;
const usd = kw.usd;
const truthy = (v) => v === '1' || v === 'on' || v === true;
const opt = (req, name, dflt) => (req.query.f ? truthy(req.query[name]) : dflt);
// A paid fetch needs the form's Run button (f=1 marks a submitted form). A bare ?run=1 link, from another page or an
// old bookmark, shows the priced plan instead of spending. An API/MCP call (req.api, set by runTool) has no form: its
// own "run": true is the explicit consent, so it spends without f=1.
const explicitRun = (req, input) => !!input.run && (truthy(req.query.f) || req.api === true);

// The suggestions call shared by Overview (ideas preview) and Explorer (phrase match): one cache entry serves both.
export function suggestionsTask(keyword, loc) {
  return { keyword, include_seed_keyword: true, location_code: loc, language_code: LANGUAGE, include_serp_info: true, limit: 100, order_by: ['keyword_info.search_volume,desc'] };
}

// One priced block. Cached -> read at $0. Not cached -> only fetched when run is true.
async function fetchBlock(dfs, b, run) {
  const hit = await peek(b.endpoint, b.task);
  if (hit) return { ...b, res: hit, cached: true, est: 0 };
  if (!run) return { ...b, res: null, cached: false, est: price(b.endpoint) };
  const res = await dfs.call(b.endpoint, b.task, { ttlDays: b.ttlDays ?? LABS_TTL });
  return { ...b, res, cached: !!res.cached, est: 0, fetchedNow: !res.cached };
}
const planOf = (blocks, auth) => ({
  blocks: blocks.map((b) => ({ key: b.key, label: b.label, endpoint: b.endpoint, status: b.res ? (b.fetchedNow ? 'fetched now' : showPrices(auth) ? 'cached, $0' : 'cached') : (showPrices(auth) ? `will cost${priceHint(b.est, auth, { bare: true })}` : 'not fetched yet'), cached: !!b.res, est: b.res ? 0 : b.est, optional: !!b.optional })),
  total: Math.round(blocks.reduce((n, b) => n + (b.res ? 0 : b.est), 0) * 10000) / 10000,
});
const costOf = (blocks) => blocks.filter((b) => b.res).map((b) => b.res);

const questionsTable = (rows) => rows.filter((r) => r.question);

// ---------- free block: Google Autocomplete ----------
async function autocomplete(seed, { run, fetchImpl = kwDeps.fetchImpl || fetch }) {
  const out = [];
  let fetchedAt = null;
  for (const qy of kw.autocompleteQueries(seed)) {
    const key = cacheKey('google_autocomplete', { q: qy });
    const hit = await one('SELECT response, fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
    let list = null;
    if (hit && (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000 <= hit.ttl_days) { list = JSON.parse(hit.response); fetchedAt = fetchedAt || hit.fetched_at; }
    else if (run) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetchImpl(`${ACSUGGEST}?client=firefox&hl=en&gl=us&q=${encodeURIComponent(qy)}`, { signal: ctrl.signal });
        clearTimeout(timer);
        list = kw.parseAutocomplete(await res.json());
        await q('REPLACE INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, "google_autocomplete", ?, ?, 0, NOW(), 7)', [key, JSON.stringify({ q: qy }), JSON.stringify(list)]);
        fetchedAt = new Date();
      } catch { list = null; }
    }
    if (list) out.push(...list);
  }
  return { keywords: [...new Set(out)], fetched: out.length > 0, fetchedAt };
}

// ---------- Keyword Overview ----------
registerTool('seo/keyword-overview', guard(async ({ req, input, dfs, project }) => {
  const keyword = String(input.keyword || '').trim().toLowerCase();
  const loc = labsLocation(input.location);
  const tab = input.tab === 'bulk' ? 'bulk' : 'overview';
  const tabs = [{ key: 'overview', label: 'Overview' }, { key: 'bulk', label: 'Bulk analysis' }];
  const run = explicitRun(req, input);

  if (tab === 'bulk') return bulk({ req, input, dfs, loc, tabs, run });

  if (!keyword) return { state: 'empty', view: 'seo-keyword-overview', tabs, message: 'Enter a keyword. Nothing is fetched until you press Run, and the price of each block is shown first.', extra: { tab, plan: { blocks: [], total: 0 }, opts: { ideas: true, global: false }, prices: overviewPrices(input) } };

  const wantIdeas = opt(req, 'ideas', true);
  const wantGlobal = opt(req, 'global', false);
  const mainTask = { keywords: [keyword], location_code: loc, language_code: LANGUAGE, include_serp_info: true };
  const blocks = [
    { key: 'overview', label: `Keyword metrics (${locationName(loc)})`, endpoint: E.kwOverview, task: mainTask },
    { key: 'serp', label: `Live top 10 and ads (${locationName(input.location)}, ${input.device})`, endpoint: SERP_ADV, task: { keyword, location_code: input.location || DEFAULT_LOCATION, language_code: LANGUAGE, device: input.device, depth: 10 }, ttlDays: 1 },
  ];
  if (wantIdeas) blocks.push({ key: 'ideas', label: 'Keyword ideas preview (phrase match)', endpoint: E.suggestions, task: suggestionsTask(keyword, loc), optional: true });
  const countries = kw.COUNTRIES.filter((c) => c.code !== loc);
  if (wantGlobal) for (const c of countries) blocks.push({ key: `global:${c.code}`, label: `Volume in ${c.name}`, endpoint: E.kwOverview, task: { keywords: [keyword], location_code: c.code, language_code: LANGUAGE }, ttlDays: GLOBAL_TTL, optional: true });
  const got = [];
  for (const b of blocks) got.push(await fetchBlock(dfs, b, run));
  const by = Object.fromEntries(got.map((b) => [b.key, b]));
  const plan = planOf(got, req.auth);
  const baseExtra = { tab, plan, opts: { ideas: wantIdeas, global: wantGlobal }, prices: overviewPrices(input), keyword };

  const it = items(by.overview.res)[0] || null;
  const serpRes = by.serp.res;
  const serpItems = first(serpRes)?.items || [];
  if (!it && !serpItems.length) {
    return { state: 'empty', view: 'seo-keyword-overview', tabs, message: run ? `No data for "${keyword}" in ${locationName(loc)}.` : `Nothing cached for "${keyword}" yet. Press Run to fetch it${priceHint(plan.total, req.auth)}; anything already fetched shows here at no cost.`, extra: baseExtra, source: sourceOf('DataForSEO Labs + SERP', costOf(got)) };
  }

  const ki = it?.keyword_info || {};
  const kdr = it ? difficulty.fromLabsItem(it) : { kd: null, method: 'none' };
  const abi = it?.avg_backlinks_info || null;
  const presc = kw.prescription(abi?.referring_main_domains ?? abi?.referring_domains ?? null, kdr.kd);
  const monthly = (ki.monthly_searches || []).slice().sort((a, b) => a.year - b.year || a.month - b.month).slice(-12);
  const organic = serpItems.filter((x) => x.type === 'organic');
  // D-473: Traffic Potential needs the #1 page. When Google hid it (goto link), a Run spends one request to resolve it;
  // a plain page load only reads this process's cache of resolved links.
  if (organic[0]) await resolveGotoUrlsFor([organic[0]], { limit: 1, fetchImpl: kwDeps.gotoFetch, cacheOnly: !run });
  const liveTypes = serpItems.map((x) => x.type);
  const liveFeatures = [...new Set(liveTypes.filter((t) => t !== 'organic'))];
  const labsFeatures = (it?.serp_info?.serp_item_types || []).filter((t) => t !== 'organic');
  const adsCount = serpItems.length ? liveTypes.filter((t) => t === 'paid').length : null;
  const plaCount = serpItems.length ? liveTypes.filter((t) => t === 'shopping' || t === 'popular_products').length : null;
  const trend = ki.search_volume_trend || {};

  // Global volume: US and the other countries. Only what was fetched or cached is shown; the rest says so.
  const volFor = (code) => {
    if (code === loc) return ki.search_volume ?? null;
    const b = by[`global:${code}`];
    const v = items(b?.res)[0]?.keyword_info?.search_volume;
    return b?.res ? (v ?? 0) : undefined;
  };
  const split = kw.COUNTRIES.map((c) => ({ ...c, volume: volFor(c.code) }));
  const measured = split.filter((c) => c.volume !== undefined);
  const globalTotal = measured.length === kw.COUNTRIES.length ? measured.reduce((n, c) => n + (c.volume || 0), 0) : null;

  // Ideas preview from the shared suggestions call.
  let ideas = null;
  if (by.ideas?.res) {
    const r = first(by.ideas.res);
    const rows = [];
    const seedKd = r?.seed_keyword_data;
    for (const x of items(by.ideas.res)) rows.push({ ...kwRow(x), href: `/seo/keyword-overview?keyword=${encodeURIComponent(x.keyword)}&location=${input.location}` });
    const groups = kw.ngramGroups(rows, keyword).filter((g) => g.name !== 'other').slice(0, 5);
    ideas = {
      variations: { count: r?.total_count ?? rows.length, sampleSize: rows.length, volume: rows.reduce((n, x) => n + (x.volume || 0), 0), top: rows.slice(0, 5) },
      questions: { count: rows.filter((x) => x.question).length, top: questionsTable(rows).slice(0, 5) },
      groups,
      seedSeen: !!seedKd,
    };
  }

  const explorerHref = `/seo/keyword-magic-tool?keyword=${encodeURIComponent(keyword)}&location=${input.location}`;
  const aiOverview = serpItems.length ? liveTypes.includes('ai_overview') : (labsFeatures.length ? labsFeatures.includes('ai_overview') : null);
  const reach = await reachFor(project?.domain, abi);
  const depth = await keywordDepth(it, organic); // ---- r12-seo ---- BQ-36
  return {
    state: 'ok', view: 'seo-keyword-overview', tabs,
    kpis: [
      { label: 'Volume', value: ki.search_volume ?? null, sub: `${locationName(loc)} · monthly` },
      { label: 'RankHub KD', value: kdr.kd, sub: kdr.kd == null ? 'no difficulty data' : `${difficulty.label(kdr.kd)} · ${kdr.method === 'rankhub' ? 'our formula' : 'DataForSEO fallback'}` },
      { label: 'CPC', value: ki.cpc == null ? '—' : `$${r2(ki.cpc)}`, sub: `paid competition ${ki.competition_level || '—'}` },
      { label: 'Competitive density', value: ki.competition == null ? '—' : r2(ki.competition), sub: `${kw.densityLabel(ki.competition)} · advertiser competition 0 to 1` },
      { label: 'Ads in the results', value: adsCount == null ? '—' : adsCount, sub: `shopping units ${plaCount == null ? '—' : plaCount} · live SERP` },
      { label: 'Intent', value: it?.search_intent_info?.main_intent || '—', sub: (it?.search_intent_info?.foreign_intent || []).join(', ') || 'no secondary intent' },
      { label: 'Trend', value: trend.yearly == null ? '—' : `${trend.yearly > 0 ? '+' : ''}${trend.yearly}%`, sub: `quarter ${trend.quarterly ?? '—'}% · month ${trend.monthly ?? '—'}%` },
      { label: 'AI Overview', value: aiOverview == null ? '—' : (aiOverview ? 'shown' : 'not shown'), sub: aiOverview ? 'fewer clicks reach the organic results' : (serpItems.length ? 'live SERP' : 'Labs last index') },
      { label: 'Your reach', value: reach.label, sub: reach.sub },
      ...depth.kpis,
    ],
    charts: monthly.length ? [{ id: 'ko-trend', type: 'line', title: 'Monthly searches (12 months)', labels: monthly.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`), datasets: [{ label: 'Searches', data: monthly.map((m) => m.search_volume) }] }] : [],
    tables: [
      { title: `Live top 10 · ${locationName(input.location)} · ${input.device}`, columns: [{ key: 'position', label: 'Pos', align: 'right' }, { key: 'domain', label: 'Domain' }, { key: 'title', label: 'Title' }, { key: 'url', label: 'URL' }], rows: organic.map((x) => ({ position: x.rank_group, domain: x.domain, title: x.title, url: shownPageUrl(x) })), note: serpRes ? `Fetched ${first(serpRes)?.datetime || ''}; cached one day.` : 'Live SERP not fetched (press Run).' },
      { title: 'SERP features', columns: [{ key: 'feature', label: 'Feature' }, { key: 'live', label: 'Live SERP' }, { key: 'labs', label: 'Labs (last index)' }], rows: [...new Set([...liveFeatures, ...labsFeatures])].map((f) => ({ feature: f, live: liveFeatures.includes(f) ? 'yes' : '', labs: labsFeatures.includes(f) ? 'yes' : '' })), note: 'Non-organic blocks present on the results page.' },
      { title: 'Top-10 averages (Labs)', columns: [{ key: 'k', label: 'Metric' }, { key: 'v', label: 'Value', align: 'right' }], rows: abi ? [{ k: 'Backlinks per URL', v: r0(abi.backlinks) }, { k: 'Dofollow per URL', v: r0(abi.dofollow) }, { k: 'Referring domains per URL', v: r0(abi.referring_domains) }, { k: 'Referring main domains', v: r0(abi.referring_main_domains) }, { k: 'Page rank (0-1000)', v: r0(abi.rank) }, { k: 'Main domain rank (0-1000)', v: r0(abi.main_domain_rank) }] : [], note: abi ? 'These feed the RankHub difficulty formula and the referring-domain estimate above.' : 'DataForSEO returned no backlink averages for this keyword.' },
    ],
    actions: [{ label: 'More ideas', href: explorerHref }, { label: 'Topic research', href: `/seo/topic-research?keyword=${encodeURIComponent(keyword)}&location=${input.location}` }],
    extra: { ...baseExtra, prescription: presc, globalSplit: split, globalTotal, ideas, explorerHref, depth: depth.values },
    source: sourceOf(`DataForSEO Labs keyword_overview (${locationName(loc)}) + live SERP (${locationName(input.location)})`, costOf(got)),
    computed: `${difficulty.explain(kdr)} Your reach compares the project's referring domains (latest stored domain snapshot, no new call) with the top-10 average referring main domains: within reach at 70% or more of the average, a stretch from 30%, out of reach below that; a rule of thumb, not a forecast. AI Overview: whether the live results (else the Labs index) carried an ai_overview block. Referring-domain line: the average referring main domains per URL across the current top 10 (Labs avg_backlinks_info), rounded up; it is a top-10 average, not a guarantee. Competitive density is the Google Ads advertiser competition value (0 to 1) from Labs. Ads = paid items in the live SERP sample; shopping units = shopping/popular-product items (both are what the results page showed at fetch time, cached one day). Global volume sums the six countries measured (US, CA, UK, AU, DE, IN), each a separate Labs keyword_overview call cached ${GLOBAL_TTL} days; blank means not fetched. Ideas preview reuses the phrase-match call the Keyword Explorer uses (top 100 by volume; the count is DataForSEO's total_count). Volume, CPC, intent and trend are Labs (Google Ads-based volume, national index).`,
  };
}));

const overviewPrices = (input) => {
  const loc = labsLocation(input.location);
  return { overview: price(E.kwOverview), serp: price(SERP_ADV), ideas: price(E.suggestions), global: Math.round(price(E.kwOverview) * kw.COUNTRIES.filter((c) => c.code !== loc).length * 1000) / 1000 };
};

async function bulk({ req, input, dfs, loc, tabs, run }) {
  const parsed = kw.parseBulk(req.query.bulk || '');
  const est = price(E.kwOverview);
  const baseExtra = { tab: 'bulk', bulkText: String(req.query.bulk || ''), parsed, plan: { blocks: [], total: 0 }, prices: { bulk: est }, opts: {} };
  if (!parsed.keywords.length) return { state: 'empty', view: 'seo-keyword-overview', tabs, message: `Paste up to ${kw.BULK_MAX} keywords, one per line or comma separated. Nothing is fetched until you press Run; one call covers the whole list${priceHint(est, req.auth)}.`, extra: baseExtra };
  const b = await fetchBlock(dfs, { key: 'bulk', label: `Metrics for ${parsed.keywords.length} keywords (${locationName(loc)})`, endpoint: E.kwOverview, task: { keywords: parsed.keywords, location_code: loc, language_code: LANGUAGE } }, run);
  const plan = planOf([b], req.auth);
  const extra = { ...baseExtra, plan };
  if (!b.res) return { state: 'empty', view: 'seo-keyword-overview', tabs, message: `${parsed.keywords.length} keywords ready. Press Run to fetch them in one call${priceHint(est, req.auth)}.`, extra };
  const byKw = new Map(items(b.res).map((x) => [x.keyword, x]));
  const rows = parsed.keywords.map((k) => {
    const x = byKw.get(k);
    if (!x) return { keyword: k, intent: null, volume: null, kd: null, cpc: null, competition: null, trend: null, note: 'no data' };
    const r = kwRow(x);
    return { keyword: k, intent: r.intent, volume: r.volume, kd: r.kd, cpc: r.cpc, competition: r.competition, trend: r.trend, note: '', kwHref: `/seo/keyword-overview?keyword=${encodeURIComponent(k)}&location=${input.location}` };
  });
  const t = kw.totals(rows.filter((r) => !r.note));
  return {
    state: 'ok', view: 'seo-keyword-overview', tabs,
    kpis: [{ label: 'Keywords', value: parsed.keywords.length, sub: `${rows.filter((r) => r.note).length} without data` }, { label: 'Total volume', value: t.volume, sub: 'monthly, summed' }, { label: 'Avg KD', value: t.avgKd, sub: 'RankHub difficulty' }],
    tables: [{ title: `Bulk analysis (${rows.length})`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'intent', label: 'Intent' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'competition', label: 'Paid comp.' }, { key: 'trend', label: 'Trend (yr %)', align: 'right' }, { key: 'note', label: 'Note' }], rows, selectable: 'keyword', totals: [{ label: 'Keywords', value: rows.length }, { label: 'Total volume', value: t.volume }, { label: 'Avg KD', value: t.avgKd ?? '—' }], note: parsed.dropped ? `${parsed.dropped} keyword(s) over the ${kw.BULK_MAX} limit were left out.` : parsed.duplicates ? `${parsed.duplicates} duplicate(s) removed.` : undefined }],
    extra,
    source: sourceOf(`DataForSEO Labs keyword_overview (${locationName(loc)}, ${parsed.keywords.length} keywords, one call)`, [b.res]),
    computed: `One Labs keyword_overview call carries the whole list (up to ${kw.BULK_MAX} here, DataForSEO allows 700), cached 7 days, so re-opening the same list is free. ${kdMethodNote(rows.filter((r) => !r.note).map((r) => ({ kdMethod: r.kd == null ? 'none' : 'rankhub' })))} Volume, CPC, intent and trend are national Labs values.`,
  };
}

// ---------- Keyword Magic Tool (old name: Keyword Explorer) ----------
const SOURCE_LABEL = { seed: 'Seed', phrase: 'Labs phrase match', broad: 'Labs broad ideas', related: 'Labs related searches', question: 'Labs questions call', local: 'Localized (cities and ZIPs)', autocomplete: 'Google Autocomplete', paa: 'People Also Ask' };

registerTool('seo/keyword-magic-tool', guard(async ({ req, input, dfs, project }) => {
  const seed = String(input.keyword || '').trim().toLowerCase();
  const loc = labsLocation(input.location);
  const view = 'seo-keyword-explorer';
  const tab = input.tab === 'questions' ? 'questions' : 'keywords';
  const tabs = [{ key: 'keywords', label: 'Keywords' }, { key: 'questions', label: 'Questions' }];
  const run = explicitRun(req, input);
  const q1 = req.query;
  const showLow = truthy(q1.showlow);
  const wantLocal = opt(req, 'localize', false);
  const wantPaa = opt(req, 'paa', tab === 'questions');
  const wantAuto = opt(req, 'auto', tab === 'questions');
  const mods = kw.localModifiers(project);
  const expanded = seed ? kw.expandSeed(seed, mods) : [];
  const prices = { core: price(E.suggestions) + price(E.ideas) + price(E.related), phrase: price(E.suggestions), questions: price(E.suggestions), local: price(E.kwOverview), paa: price(SERP_ADV) };
  const baseOpts = { localize: wantLocal, paa: wantPaa, auto: wantAuto, showLow };
  if (!seed) return { state: 'empty', view, tabs, message: 'Enter a seed keyword. Nothing is fetched until you press Run, and each block is priced first.', extra: { tab, plan: { blocks: [], total: 0 }, opts: baseOpts, prices, local: { ...mods, expanded }, rail: [], matchTabs: [] } };

  const common = suggestionsTask(seed, loc);
  const blocks = [{ key: 'phrase', label: 'Phrase match (keyword_suggestions)', endpoint: E.suggestions, task: common }];
  if (tab === 'keywords') {
    blocks.push({ key: 'broad', label: 'Broad ideas (keyword_ideas)', endpoint: E.ideas, task: { keywords: [seed], location_code: loc, language_code: LANGUAGE, include_serp_info: true, limit: 100, order_by: ['keyword_info.search_volume,desc'] } });
    blocks.push({ key: 'related', label: 'Related searches (related_keywords)', endpoint: E.related, task: { keyword: seed, location_code: loc, language_code: LANGUAGE, include_serp_info: true, depth: 1, limit: 50 } });
  } else {
    blocks.push({ key: 'question', label: 'Questions (keyword_suggestions, question-word filter)', endpoint: E.suggestions, task: { ...common, filters: kw.suggestionsQuestionFilter() } });
  }
  if (wantLocal && expanded.length) blocks.push({ key: 'local', label: `Localize: ${expanded.length} city and ZIP variants (keyword_overview)`, endpoint: E.kwOverview, task: { keywords: expanded, location_code: loc, language_code: LANGUAGE }, optional: true });
  if (wantPaa) blocks.push({ key: 'paa', label: 'People Also Ask (live SERP)', endpoint: SERP_ADV, task: { keyword: seed, location_code: input.location || DEFAULT_LOCATION, language_code: LANGUAGE, device: 'desktop', depth: 10 }, ttlDays: 1, optional: true });
  const got = [];
  for (const b of blocks) got.push(await fetchBlock(dfs, b, run));
  const by = Object.fromEntries(got.map((b) => [b.key, b]));
  const auto = wantAuto ? await autocomplete(seed, { run }) : { keywords: [], fetched: false };
  const plan = planOf(got, req.auth);
  if (wantAuto) plan.blocks.push({ key: 'auto', label: 'Google Autocomplete (free, not DataForSEO)', endpoint: 'suggestqueries.google.com', status: auto.fetched ? (showPrices(req.auth) ? 'fetched, $0' : 'fetched') : 'free on Run', cached: auto.fetched, est: 0, optional: true });

  // Merge every source into one row per keyword; the first source that has metrics wins.
  const merged = new Map();
  const add = (kd, source) => {
    const k = kd?.keyword;
    if (!k) return;
    const row = { ...kwRow(kd), source, sourceLabel: SOURCE_LABEL[source] || source };
    row.relevance = kw.relevance(seed, k);
    row.match = kw.matchType(seed, k);
    row.matchLabel = source === 'related' ? 'related' : row.match;
    if (!merged.has(k)) merged.set(k, row);
  };
  const addBare = (k, source) => {
    if (!k || merged.has(k)) return;
    merged.set(k, { keyword: k, intent: null, volume: null, kd: null, kdMethod: 'none', cpc: null, competition: null, trend: null, features: null, featureList: '', question: text.isQuestion(k) ? 'yes' : '', source, sourceLabel: SOURCE_LABEL[source], relevance: kw.relevance(seed, k), match: kw.matchType(seed, k), matchLabel: kw.matchType(seed, k) });
  };
  const seedKd = first(by.phrase.res)?.seed_keyword_data;
  if (seedKd) add(seedKd, 'seed');
  for (const it of items(by.phrase.res)) add(it, 'phrase');
  if (by.broad?.res) for (const it of items(by.broad.res)) add(it, 'broad');
  if (by.related?.res) for (const it of items(by.related.res)) add(it.keyword_data, 'related');
  if (by.question?.res) for (const it of items(by.question.res)) add(it, 'question');
  if (by.local?.res) for (const it of items(by.local.res)) add(it, 'local');
  if (by.paa?.res) for (const p of kw.parsePaa(first(by.paa.res)?.items)) addBare(p.keyword, 'paa');
  for (const k of auto.keywords) addBare(k, 'autocomplete');
  // Local rows are relevant by construction (seed words plus a place); do not hide them for the extra tokens.
  for (const r of merged.values()) if (r.source === 'local') r.relevance = Math.max(r.relevance, 1);
  let rows = [...merged.values()];

  const anyData = got.some((b) => b.res);
  if (!rows.length) {
    return { state: 'empty', view, tabs, message: run || anyData ? `No keyword ideas for "${seed}" in ${locationName(loc)}.` : `Nothing cached for "${seed}" yet. Run fetches the blocks listed below${priceHint(plan.total, req.auth)}; anything already cached shows here at no cost.`, extra: { tab, plan, opts: baseOpts, prices, local: { ...mods, expanded }, rail: [], matchTabs: [] }, source: sourceOf('DataForSEO Labs', costOf(got)) };
  }

  if (tab === 'questions') rows = rows.filter((r) => r.question);
  rows.sort((a, b) => (b.volume || 0) - (a.volume || 0) || a.keyword.localeCompare(b.keyword));

  const f = { include: input.include, exclude: input.exclude, imode: q1.imode === 'all' ? 'all' : 'any', showLow };
  const qword = tab === 'questions' && kw.QUESTION_WORDS.includes(String(q1.qw || '')) ? String(q1.qw) : '';
  const match = ['broad', 'phrase', 'exact', 'related'].includes(input.match) ? input.match : 'all';
  const group = String(q1.group || '').slice(0, 80);
  const matchCounts = Object.fromEntries(['all', 'broad', 'phrase', 'exact', 'related'].map((m) => [m, kw.applyFilters(rows, { ...f, match: m, qword }).rows.length]));
  const pre = kw.applyFilters(rows, { ...f, match, qword });
  const groups = kw.ngramGroups(pre.rows, seed);
  const shown = group ? pre.rows.filter((r) => (groups.find((g) => g.name === group)?.keywords || []).includes(r.keyword)) : pre.rows;
  const tot = kw.totals(shown);
  const qWords = tab === 'questions' ? kw.QUESTION_WORDS.map((w) => ({ word: w, n: rows.filter((r) => new RegExp(`^${w}\\b`).test(r.keyword)).length })).filter((x) => x.n) : [];

  const href = (r) => `/seo/keyword-overview?keyword=${encodeURIComponent(r.keyword)}&location=${input.location}`;
  const tableRows = shown.map((r) => ({ ...r, kwHref: href(r), relevance: r.relevance }));
  const cols = [
    { key: 'keyword', label: 'Keyword', link: 'kwHref' },
    { key: 'matchLabel', label: 'Match' },
    { key: 'relevance', label: 'Relevance', align: 'right' },
    { key: 'sourceLabel', label: 'Source' },
    { key: 'intent', label: 'Intent' },
    { key: 'volume', label: 'Volume', align: 'right', kind: 'int' },
    { key: 'kd', label: 'KD', align: 'right' },
    { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' },
    { key: 'competition', label: 'Paid comp.', hidden: true },
    { key: 'features', label: 'SERP features', align: 'right', hidden: true },
    { key: 'trend', label: 'Trend (yr %)', align: 'right', hidden: true },
  ];
  const kpis = [
    { label: 'Keywords shown', value: tot.count, sub: `of ${rows.length} pulled` },
    { label: 'Total volume', value: tot.volume, sub: 'monthly searches, summed' },
    { label: 'Avg KD', value: tot.avgKd, sub: 'RankHub difficulty' },
    { label: 'Hidden as off-topic', value: pre.hiddenLow, sub: showLow ? 'toggle is on: all rows shown' : `relevance under ${kw.MIN_RELEVANCE}` },
    { label: tab === 'questions' ? 'Question words' : 'Questions', value: tab === 'questions' ? qWords.length : rows.filter((r) => r.question).length, sub: 'who / what / how / ...' },
    { label: 'Groups', value: groups.filter((g) => g.name !== 'other').length, sub: 'by shared words, no API' },
  ];
  return {
    state: 'ok', view, tabs,
    kpis,
    charts: groups.length > 1 ? [{ id: 'ke-groups', type: 'bar', title: 'Top groups by volume', labels: groups.filter((g) => g.name !== 'other').slice(0, 10).map((g) => g.name), datasets: [{ label: 'Volume', data: groups.filter((g) => g.name !== 'other').slice(0, 10).map((g) => g.volume) }], height: 70 }] : [],
    tables: [{ title: tab === 'questions' ? `Questions (${tot.count})` : `Keywords (${tot.count})`, columns: cols, rows: tableRows, selectable: project ? 'keyword' : undefined, totals: [{ label: 'Keywords', value: tot.count }, { label: 'Total volume', value: tot.volume }, { label: 'Avg KD', value: tot.avgKd ?? '—' }], note: 'Rows from Autocomplete and People Also Ask carry no volume or KD (not measured). Match: exact = the seed words only, phrase = the seed words in order, broad = all seed words, related = "searches related to".' }],
    actions: [{ label: 'Build a strategy list', href: `/seo/keyword-strategy?keyword=${encodeURIComponent(seed)}&location=${input.location}&run=1` }],
    extra: { tab, plan, opts: baseOpts, prices, local: { ...mods, expanded }, rail: groups.slice(0, 60), activeGroup: group, matchTabs: ['all', 'broad', 'phrase', 'exact', 'related'].map((m) => ({ key: m, label: m[0].toUpperCase() + m.slice(1), n: matchCounts[m] })), activeMatch: match, qWords, activeQw: qword, filters: { include: input.include, exclude: input.exclude, imode: f.imode }, hiddenLow: pre.hiddenLow },
    source: sourceOf(`DataForSEO Labs (${locationName(loc)})${auto.fetched ? ' + Google Autocomplete' : ''}${by.paa?.res ? ' + live SERP People Also Ask' : ''}`, costOf(got)),
    computed: `Relevance = share of the seed's content words (stopwords removed, plural-insensitive) found in the keyword; rows under ${kw.MIN_RELEVANCE} are hidden until "Show off-topic rows" is on. Match tabs nest: Broad = all seed words in any order, Phrase = seed words in order, Exact = the seed words and nothing else; Related = related_keywords depth 1. Groups = greedy n-gram clustering (unigrams and bigrams, seed words excluded, bigrams weigh 1.5x) over the rows currently shown; no API call. Include / Exclude match substrings, comma separated (Include can require any or all). Localize expands the seed with ${mods.cities.length} cities and ${mods.zips.length} ZIPs${mods.custom ? ' from the project settings' : ' (built-in Central Kentucky list; override with settings.service_areas)'} and prices one keyword_overview call for the whole set; variants Google has no volume for do not come back. Questions tab: a separate keyword_suggestions call filtered to ${kw.QUESTION_FILTER_WORDS.join(', ')} openers, plus People Also Ask from the live SERP and Google Autocomplete, each labelled in the Source column. ${kdMethodNote(rows.filter((r) => r.kd != null || r.kdMethod !== 'none'))} Labs is national (${locationName(loc)}).`,
  };
}));

// ---------- Keyword Strategy Builder: share link + Send to Content (gap G40) ----------
// Wraps the seo.js handler (registered earlier) instead of rewriting it: a saved list gains a "Content"
// column (opens the SEO Brief Generator for that keyword; nothing is fetched until Run there) and the
// read-only share link state for the view.
export const contentBriefHref = (keyword, location, projectId) => `/content/brief-generator?keyword=${encodeURIComponent(keyword)}${location ? `&location=${location}` : ''}${projectId ? `&project=${projectId}` : ''}`;
export function withContentColumn(table, location, projectId) {
  if (!table?.columns?.some((c) => c.key === 'keyword') || !table.columns.some((c) => c.key === 'cluster')) return table;
  return { ...table, columns: [...table.columns, { key: 'content', label: 'Content', link: 'contentHref' }], rows: table.rows.map((r) => ({ ...r, content: 'Brief', contentHref: contentBriefHref(r.keyword, location, projectId) })) };
}
const strategyBase = getTool('seo/keyword-strategy');
if (strategyBase) {
  registerTool('seo/keyword-strategy', async (ctx) => {
    const vm = await strategyBase.handler(ctx);
    if (!vm || !vm.tables) return vm;
    const list = vm.extra?.current || null;
    const loc = list?.location_code || ctx.input?.location;
    vm.tables = vm.tables.map((t) => withContentColumn(t, loc, ctx.project?.id));
    if (list && ctx.workspace) {
      const share = await activeShare(ctx.workspace.id, 'list', list.id);
      const newShare = String(ctx.req?.query?.new_share || '');
      vm.extra = { ...vm.extra, share: share ? { path: newShare && (await isLiveShare(ctx.workspace.id, 'list', list.id, newShare)) ? sharePath('list', newShare) : null, hint: share.token_hint, createdAt: share.created_at } : null, shareAction: `/x/share/list/${list.id}` };
    }
    return vm;
  }, strategyBase.meta);
}

// Project's referring domains (latest stored snapshot, $0) against the top-10 average for this keyword.
async function reachFor(domain, abi) {
  const avg = abi?.referring_main_domains ?? abi?.referring_domains ?? null;
  if (!domain) return { label: '—', sub: 'pick a project to compare' };
  const row = await one('SELECT referring_domains FROM domain_snapshots WHERE domain = ? AND referring_domains IS NOT NULL ORDER BY snapshot_date DESC LIMIT 1', [domain]).catch(() => null);
  const ours = row?.referring_domains ?? null;
  if (ours == null) return { label: '—', sub: `no backlink snapshot for ${domain} yet (Domain Overview Run)` };
  if (avg == null || avg === 0) return { label: 'open field', sub: `you ${ours} ref. domains · top 10 average not reported` };
  const ratio = ours / avg;
  const label = ratio >= 0.7 ? 'within reach' : ratio >= 0.3 ? 'stretch' : 'out of reach';
  return { label, sub: `you ${ours} vs top-10 avg ${Math.ceil(avg)} ref. domains` };
}

// ---- r12-seo ----
// BQ-36: Keyword Overview depth. Clicks, Traffic Potential and Parent topic come only from data already on disk:
//   Clicks         = a clicks figure in the cached keyword_overview item (keyword_info.clicks or
//                    clickstream_keyword_info.clicks), when DataForSEO returned one;
//   Traffic Pot.   = the estimated monthly traffic (sum of Labs etv) of the page ranking #1 in the cached live top 10,
//                    over every keyword it ranks for, read from a cached Labs ranked_keywords response for its domain;
//   Parent topic   = keyword_properties.core_keyword (the main keyword of DataForSEO's synonym group).
// Missing input = 'not available for this keyword' with the reason; nothing is estimated and nothing is fetched.
export const RANKED_KW_ENDPOINT = 'dataforseo_labs/google/ranked_keywords/live';
const NA = 'not available for this keyword';
const normUrl = (u) => String(u || '').trim().replace(/#.*$/, '').replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
const hostOfUrl = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };
export function trafficPotentialFrom(responses, url) {
  const want = normUrl(url);
  let etv = 0; let n = 0;
  for (const raw of responses) {
    for (const x of (raw?.tasks?.[0]?.result?.[0]?.items || [])) {
      const si = x?.ranked_serp_element?.serp_item || {};
      if (normUrl(si.url) !== want) continue;
      const v = Number(si.etv);
      if (Number.isFinite(v)) { etv += v; n++; }
    }
    if (n) break; // the newest response that has the page wins
  }
  return n ? { value: Math.round(etv), keywords: n } : null;
}
export async function keywordDepth(it, organic) {
  const ki = it?.keyword_info || {};
  const clicksRaw = ki.clicks ?? it?.clickstream_keyword_info?.clicks ?? null;
  const clicks = clicksRaw == null || !Number.isFinite(Number(clicksRaw)) ? null : Number(clicksRaw);
  const parent = it?.keyword_properties?.core_keyword || null;
  const top = (organic || [])[0] || null;
  // D-473: only an exact #1 page is looked up. A site-root stand-in (Google hid the page link) would add up the site's
  // HOME PAGE etv and show it as the #1 page's traffic, so it is not used.
  const topUrl = exactPageUrl(top);
  const hidden = !!top && !topUrl && !!(top.url || top.goto_url);
  let tp = null;
  if (topUrl) {
    const host = hostOfUrl(topUrl);
    const rows = host ? await q("SELECT response FROM api_cache WHERE endpoint = ? AND JSON_UNQUOTE(JSON_EXTRACT(params, '$.target')) IN (?, ?) ORDER BY fetched_at DESC LIMIT 5", [RANKED_KW_ENDPOINT, host, `www.${host}`]).catch(() => []) : [];
    tp = trafficPotentialFrom(rows.map((r) => { try { return typeof r.response === 'string' ? JSON.parse(r.response) : r.response; } catch { return null; } }), topUrl);
  }
  const values = { clicks, trafficPotential: tp?.value ?? null, trafficPotentialKeywords: tp?.keywords ?? null, trafficPotentialUrl: tp ? topUrl : null, parentTopic: parent };
  return {
    values,
    kpis: [
      { label: 'Clicks', value: clicks ?? NA, sub: clicks != null ? 'monthly clicks (DataForSEO)' : 'the cached keyword data has no clicks figure', na: clicks == null },
      { label: 'Traffic Potential', value: tp ? tp.value : NA, sub: tp ? `#1 page ${topUrl} across ${tp.keywords} ranked keyword(s) (cached Labs etv)` : (hidden ? `Google hid the #1 page link${top.domain ? ` (${top.domain})` : ''}; the page is not known, so no estimate (Run tries to resolve it)` : topUrl ? `no cached ranked-keywords data for ${hostOfUrl(topUrl)}` : 'no cached top 10'), na: !tp },
      { label: 'Parent topic', value: parent || NA, sub: parent ? 'main keyword of its synonym group (DataForSEO)' : 'DataForSEO has no synonym group for it', href: parent ? `/seo/keyword-overview?keyword=${encodeURIComponent(parent)}` : undefined, na: !parent },
    ],
  };
}

// BQ-37: Keyword Strategy > Pages to improve (domain-based). Our pages that already rank in positions 4-20 for
// keywords with search volume, grouped by URL: the cheapest wins (an on-page change, no new page). Read from data on
// disk only ($0): cached Labs ranked_keywords / Keyword Gap responses for the project domain plus the latest Position
// Tracking check (src/tools/opportunities.js loadSources). Nothing is fetched.
import * as r12opp from './opportunities.js';
export const IMPROVE_MIN = 4;
export const IMPROVE_MAX = 20;
export function pagesToImprove(rows) {
  const by = new Map();
  for (const r of r12opp.mergeRows(rows)) {
    const pos = Number(r.position);
    if (!r.url || !Number.isFinite(pos) || pos < IMPROVE_MIN || pos > IMPROVE_MAX || !(Number(r.volume) > 0)) continue;
    const p = by.get(r.url) || { url: r.url, keywords: [], volume: 0, best: null };
    p.keywords.push({ keyword: r.keyword, position: pos, volume: Number(r.volume) });
    p.volume += Number(r.volume);
    p.best = p.best == null ? pos : Math.min(p.best, pos);
    by.set(r.url, p);
  }
  return [...by.values()].map((p) => {
    p.keywords.sort((a, b) => b.volume - a.volume);
    const top = p.keywords[0];
    return { url: p.url, keywords: p.keywords.length, volume: p.volume, best: p.best, topKeyword: top.keyword, topPosition: top.position, list: p.keywords.slice(0, 5).map((k) => `${k.keyword} (#${k.position})`).join('; ') };
  }).sort((a, b) => b.volume - a.volume || a.best - b.best);
}
const strategyWithPages = getTool('seo/keyword-strategy');
registerTool('seo/keyword-strategy', async (ctx) => {
  const { project, input, req } = ctx;
  const tab = String(input?.tab || req?.query?.tab || '');
  const tabs = project ? [{ key: 'lists', label: 'Lists and clusters', href: `/seo/keyword-strategy?project=${project.id}` }, { key: 'pages', label: 'Pages to improve', href: `/seo/keyword-strategy?project=${project.id}&tab=pages` }] : null;
  if (tab !== 'pages' || !project) {
    const vm = await strategyWithPages.handler(ctx);
    if (vm && tabs && !vm.tabs) vm.tabs = tabs;
    return vm;
  }
  const src = await r12opp.loadSources(project);
  const pages = pagesToImprove(src.rows);
  const rows = pages.map((p) => ({ ...p, check: 'check page', checkHref: `/seo/on-page-checker?url=${encodeURIComponent(p.url)}&keyword=${encodeURIComponent(p.topKeyword)}&project=${project.id}` }));
  const has = src.counts.ranked + src.counts.gap + src.counts.tracking > 0;
  return {
    state: rows.length ? 'ok' : 'empty',
    tabs,
    message: rows.length ? undefined : has ? `None of ${project.domain}'s ranked keywords with volume sit in positions ${IMPROVE_MIN}-${IMPROVE_MAX} right now.` : `No ranking data on disk for ${project.domain} yet. Open Organic Rankings for the domain (one Labs call, cached) or track keywords in Position Tracking; this tab reads those at $0.`,
    actions: has ? undefined : [{ label: 'Open Organic Rankings', href: `/seo/organic-rankings?domain=${encodeURIComponent(project.domain)}&project=${project.id}` }],
    kpis: [
      { label: 'Pages to improve', value: rows.length, sub: `ranking ${IMPROVE_MIN}-${IMPROVE_MAX} for keywords with volume` },
      { label: 'Keywords on them', value: rows.reduce((n, r) => n + r.keywords, 0), sub: 'one page can rank for several' },
      { label: 'Volume within reach', value: rows.reduce((n, r) => n + r.volume, 0), sub: 'monthly searches of those keywords' },
    ],
    tables: [{
      title: `Pages to improve: ${project.domain}`,
      columns: [{ key: 'url', label: 'Page' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'best', label: 'Best pos', align: 'right' }, { key: 'topKeyword', label: 'Top keyword' }, { key: 'list', label: 'Keywords (position)' }, { key: 'check', label: 'Fix', link: 'checkHref' }],
      rows,
    }],
    source: { name: 'RankHub database: api_cache (Labs ranked_keywords + domain_intersection already fetched) + rank_runs', fetchedAt: src.newest || new Date(), cost: 0, cached: true },
    computed: `A page is listed when it ranks in positions ${IMPROVE_MIN}-${IMPROVE_MAX} for at least one keyword with search volume. Inputs: cached Labs ranked_keywords for ${project.domain} (newest 3 responses, up to ${r12opp.CACHE_DAYS} days old), Keyword Gap responses where ${project.domain} is one side, and the latest Position Tracking check per tracked keyword. Per keyword the best position (and its URL) wins. Pages sort by the volume of those keywords. No API call is made.`,
  };
}, strategyWithPages.meta);

// BQ-08: the Opportunities tab on /reports/discoveries stays, and links to the full /seo/opportunities page.
const discoveriesBase = getTool('reports/discoveries');
if (discoveriesBase) {
  registerTool('reports/discoveries', async (ctx) => {
    const vm = await discoveriesBase.handler(ctx);
    const tab = String(ctx?.input?.tab || ctx?.req?.query?.tab || '');
    if (vm && tab === 'opportunities' && ctx?.project) {
      vm.actions = [{ label: 'Open the Opportunities page (keywords, links, 404s, technical)', href: `/seo/opportunities?project=${ctx.project.id}` }, ...(vm.actions || [])];
    }
    return vm;
  }, discoveriesBase.meta);
}
