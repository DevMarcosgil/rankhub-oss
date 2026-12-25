// City-level search volume (Google Ads Keyword Planner via DataForSEO) across the keyword pages.
//
// 1. A new tool, seo/local-volume: paste keywords (or use the tracked ones), read each project market's cached
//    volume side by side, Run to fetch what is missing; a Markets tab sets the project's local markets.
// 2. A "Volume: National | <market> | <market>" switch on Keyword Overview, Keyword Explorer and Position
//    Tracking. National is the page as it was. Picking a market adds a local-volume column (and a KPI on the
//    Overview) read from the local_volume cache at $0. The switch's own Run button (POST run=1,
//    action=local-volume) is the only thing that spends, one Google Ads call per 1,000 missing keywords, through
//    the workspace DataForSEO client (plan cap + D-402 cache-only page loads apply). While that Run is handled
//    the wrapped page itself is rendered cache-only, so the Run never buys the page's other blocks.
//
// Loaded last (src/tools/index.js) because it wraps handlers registered earlier.
import { registerTool, getTool } from './registry.js';
import { q } from '../db.js';
import * as lv from '../engines/local-volume.js';
import { DataForSeoError } from '../data/dataforseo.js';
import { priceHint, showPrices } from '../simple/prices.js';

const SOURCE = 'Google Ads Keyword Planner via DataForSEO keywords_data/google_ads/search_volume/live';
const usd = (n) => `$${(Math.round(Number(n || 0) * 10000) / 10000).toString()}`;
const RUN_ACTION = 'local-volume';

// ?vol=national | <market code> | all (all only on the Local Volume page).
export function activeMarket(req, markets, { allowAll = false } = {}) {
  const v = String(req?.query?.vol ?? '').trim().toLowerCase();
  if (allowAll && v === 'all') return 'all';
  const code = Number(v);
  return markets.find((m) => m.code === code) || null;
}

function queryWithout(query, drop) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(query || {})) {
    if (drop.includes(k) || v == null) continue;
    for (const x of [].concat(v)) p.append(k, String(x));
  }
  return p;
}

// The switch's view model: links (GET, $0) and the Run form (POST, priced).
export function switchModel({ req, path, markets, active, result = null, error = null, keywordCount = 0 }) {
  const base = queryWithout(req?.query, ['vol', 'run', 'action', 'format', 'table', 'confirm']);
  const href = (vol) => { const p = new URLSearchParams(base); if (vol) p.set('vol', String(vol)); return `${path}?${p.toString()}`; };
  const options = [{ key: 'national', label: 'National', href: href('national'), active: !active }]
    .concat(markets.map((m) => ({ key: String(m.code), label: m.label, href: href(m.code), active: active?.code === m.code })));
  const out = { options, active: active ? { code: active.code, label: active.label, name: active.name } : null, keywordCount, error, manageHref: '/seo/local-volume?tab=markets' };
  if (active && result) {
    out.missing = result.missing.length;
    out.estimate = result.estimate;
    out.cost = result.cost;
    out.ran = result.ran;
    out.fetchedAt = result.fetchedAt;
    out.measured = result.rows.filter((r) => r.status !== 'not fetched').length;
    out.rejected = result.rejected.length;
    out.single = keywordCount === 1 ? result.rows[0] : null;
    const p = new URLSearchParams(base);
    p.set('vol', String(active.code));
    out.run = result.missing.length ? { action: `${path}?${p.toString()}`, fields: { run: '1', action: RUN_ACTION, vol: String(active.code) }, label: `Run ${active.label} volume (${result.missing.length} keyword${result.missing.length === 1 ? '' : 's'}${priceHint(result.estimate, req.auth, { bare: true, sep: ', ' })})` } : null;
    out.status = result.missing.length
      ? `${out.measured} of ${result.keywords.length} keyword(s) have cached ${active.label} volume. ${result.missing.length} not fetched yet; Run fetches them in ${Math.ceil(result.missing.length / lv.MAX_PER_TASK)} call(s)${priceHint(result.estimate, req.auth, { bare: true, sep: ' at' })}. Opening this page never spends.`
      : `All ${result.keywords.length} keyword(s) have ${active.label} volume (Google Ads, cached ${lv.LOCAL_TTL_DAYS} days)${result.ran ? `, fetched now${showPrices(req.auth) ? ` for ${usd(result.cost)}` : ''}` : showPrices(req.auth) ? ', $0' : ''}.`;
  }
  return out;
}

// Base handler rendered without spending (used while the local-volume Run is handled).
function cacheOnlyCtx(ctx) {
  const query = { ...(ctx.req?.query || {}) };
  delete query.run; delete query.action; delete query.confirm;
  const req = Object.create(ctx.req || {});
  Object.defineProperty(req, 'query', { value: query, enumerable: true });
  const dfs = ctx.dfs ? { ...ctx.dfs, cacheOnly: true, call: (e, t, o = {}) => ctx.dfs.call(e, t, { ...o, cacheOnly: true }) } : ctx.dfs;
  return { ...ctx, req, input: { ...ctx.input, run: false }, dfs };
}

const isLvRun = (ctx) => !!ctx.input?.run && String(ctx.req?.query?.action || '') === RUN_ACTION;

function insertColumn(table, col) {
  const cols = table.columns.slice();
  const at = cols.findIndex((c) => c.key === 'volume');
  const kwAt = cols.findIndex((c) => c.key === 'keyword');
  cols.splice(at >= 0 ? at + 1 : kwAt + 1, 0, col);
  return cols;
}

// Adds the local column to every table that has a keyword column.
function annotate(vm, active, result) {
  if (!vm?.tables) return;
  const key = 'localVolume';
  const col = { key, label: `Vol. ${active.label}`, align: 'right', kind: 'int' };
  vm.tables = vm.tables.map((t) => {
    if (!t?.columns?.some((c) => c.key === 'keyword') || !Array.isArray(t.rows) || t.columns.some((c) => c.key === key)) return t;
    return { ...t, columns: insertColumn(t, col), rows: t.rows.map((r) => ({ ...r, [key]: result.byKeyword.get(String(r.keyword || '').toLowerCase().replace(/\s+/g, ' ').trim())?.volume ?? null })) };
  });
}

function computedNote(active, result) {
  if (!active) return '';
  return ` Local volume (${active.label}): Google Ads Keyword Planner monthly average for location ${active.code} (${active.name}), last 12 months, from ${SOURCE}; cached per keyword, location and month for ${lv.LOCAL_TTL_DAYS} days. Blank = not fetched yet${result?.rows?.some((r) => r.no_data) ? ' or no Google Ads data for that place' : ''}. City figures are Google Ads ranges for a small area and do not add up to the national Labs figure.`;
}

// Wrap one keyword page. keywordsOf(vm, ctx) -> string[] of keywords to read/fetch.
function wrap(key, path, keywordsOf, { kpi = false } = {}) {
  const base = getTool(key);
  if (!base) return;
  registerTool(key, async (ctx) => {
    const lvRun = isLvRun(ctx);
    const vm = await base.handler(lvRun ? cacheOnlyCtx(ctx) : ctx);
    if (!vm) return vm;
    const markets = await lv.marketsFor(ctx.project);
    const active = activeMarket(ctx.req, markets);
    const keywords = active ? lv.cleanKeywords(keywordsOf(vm, ctx)).keywords : [];
    let result = null;
    let error = null;
    if (active && keywords.length) {
      try {
        result = await lv.localVolume(keywords, active.code, { dfs: ctx.dfs, run: lvRun });
      } catch (e) {
        if (!(e instanceof DataForSeoError) && !['needs_credentials', 'cap_reached', 'needs_run', 'bad_location'].includes(e?.code)) throw e;
        error = e.code === 'cap_reached' ? e.message : `Local volume: ${e.message}`;
        result = await lv.localVolume(keywords, active.code, { run: false });
      }
      annotate(vm, active, result);
      if (kpi && result.rows.length === 1 && Array.isArray(vm.kpis)) {
        const r = result.rows[0];
        const at = vm.kpis.findIndex((k) => k.label === 'Volume');
        vm.kpis.splice(at >= 0 ? at + 1 : 0, 0, { label: `Volume (${active.label})`, value: r.volume, sub: r.status === 'not fetched' ? `not fetched: Run${priceHint(result.estimate, ctx.req.auth, { bare: true, sep: ' ' })}` : r.no_data ? 'Google Ads has no data here' : `Google Ads · CPC ${r.cpc == null ? '—' : usd(r.cpc)} · ${r.competition || '—'} paid comp.` });
      }
      if (result.ran) {
        vm.source = vm.source ? { ...vm.source, name: `${vm.source.name} + ${SOURCE} (${active.label})`, cost: Math.round(((Number(vm.source.cost) || 0) + result.cost) * 10000) / 10000, cached: false, fetchedAt: result.fetchedAt || vm.source.fetchedAt } : { name: SOURCE, cost: result.cost, fetchedAt: result.fetchedAt, cached: false };
      }
      if (vm.computed) vm.computed += computedNote(active, result);
    }
    vm.extra = { ...(vm.extra || {}), localVolume: switchModel({ req: ctx.req, path, markets, active, result, error, keywordCount: keywords.length }) };
    if (active && !keywords.length) vm.extra.localVolume.status = `No keywords on this view yet, so there is no ${active.label} volume to show.`;
    if (error) vm.extra.localVolume.status = error;
    return vm;
  }, base.meta);
}

const tableKeywords = (vm) => (vm.tables || []).flatMap((t) => (t?.columns?.some((c) => c.key === 'keyword') ? (t.rows || []).map((r) => r.keyword) : [])).filter(Boolean);

wrap('seo/keyword-overview', '/seo/keyword-overview', (vm, ctx) => {
  if (vm.extra?.tab === 'bulk') return vm.extra?.parsed?.keywords || tableKeywords(vm);
  const k = String(ctx.input?.keyword || '').trim().toLowerCase();
  return k ? [k] : [];
}, { kpi: true });
wrap('seo/keyword-magic-tool', '/seo/keyword-magic-tool', (vm) => tableKeywords(vm));
wrap('seo/position-tracking', '/seo/position-tracking', (vm) => {
  const tracked = (vm.extra?.keywords || []).map((k) => k.keyword);
  return [...new Set([...tableKeywords(vm), ...tracked])];
});

// ---------- the Local Volume page ----------
registerTool('seo/local-volume', async ({ req, input, dfs, project }) => {
  const view = 'seo-local-volume';
  const tab = input.tab === 'markets' ? 'markets' : 'volume';
  const tabs = [{ key: 'volume', label: 'Local volume' }, { key: 'markets', label: 'Markets' }];
  const markets = await lv.marketsFor(project);
  const choices = lv.marketChoices();
  const extraBase = { tab, markets, choices, maxMarkets: lv.MAX_MARKETS, price: lv.price(), ttlDays: lv.LOCAL_TTL_DAYS };

  if (tab === 'markets') {
    let flash = null;
    let state = 'ok';
    if (input.run && req.query.action === 'save-markets') {
      if (!project) return { state: 'empty', view, tabs, message: 'Pick a project first; markets are stored per project.', extra: extraBase };
      const r = await lv.setMarkets(project.id, req.query.markets);
      if (r.ok) flash = `Markets saved: ${r.markets.map((m) => m.label).join(', ')}.`;
      else { flash = r.error; state = 'error'; }
    }
    const now = await lv.marketsFor(project);
    return {
      state, view, tabs, flash, message: state === 'error' ? flash : undefined,
      tables: [{ title: `Markets${project ? ` for ${project.domain}` : ''}`, columns: [{ key: 'label', label: 'Market' }, { key: 'name', label: 'Google Ads location' }, { key: 'code', label: 'Location code', align: 'right' }, { key: 'type', label: 'Type' }], rows: now.map((m) => ({ ...m })) }],
      extra: { ...extraBase, markets: now },
      source: { name: 'RankHub database (project_markets)', fetchedAt: new Date(), cost: 0, cached: true },
      computed: `Markets are the places the Volume switch offers on Keyword Overview, Keyword Magic Tool and Position Tracking. Only codes from the verified list can be saved (checked against keywords_data/google_ads/locations/us on 2026-10-02). A project with none saved uses Richmond KY (1017874) and Lexington KY (1017818). Saving is a write, so the API needs "run": true with action save-markets.`,
    };
  }

  // Keywords: pasted list, else the header keyword, else the project's tracked keywords.
  const pasted = String(req.query.keywords || '').split(/[\r\n,;]+/);
  let list = pasted.map((s) => s.trim()).filter(Boolean);
  let from = 'pasted';
  if (!list.length && input.keyword) { list = [input.keyword]; from = 'keyword'; }
  if (!list.length && project) { list = (await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY keyword LIMIT ?', [project.id, lv.MAX_KEYWORDS])).map((r) => r.keyword); from = 'tracked'; }
  const clean = lv.cleanKeywords(list);
  const keywords = clean.keywords;
  const fromCode = Number(req.query.vol) || (lv.isMarketCode(input.location) ? Number(input.location) : null);
  const allMode = String(req.query.vol || '').toLowerCase() === 'all';
  const target = allMode ? markets : markets.filter((m) => m.code === fromCode).concat(fromCode && !markets.some((m) => m.code === fromCode) && lv.isMarketCode(fromCode) ? [lv.marketOf(fromCode)] : []);
  const runMarkets = target.length ? target : [markets[0]];
  const run = !!input.run && req.query.action === RUN_ACTION;
  const extra = { ...extraBase, keywordsText: String(req.query.keywords || ''), from, active: allMode ? 'all' : String(runMarkets[0].code), rejected: clean.rejected, dropped: clean.dropped };
  if (!keywords.length) return { state: 'empty', view, tabs, message: project ? 'Paste keywords (one per line), or track some in Position Tracking. Nothing is fetched until you press Run.' : 'Paste keywords (one per line). Nothing is fetched until you press Run.', extra };

  // Read every market (cache, $0); spend only for the market(s) the Run names.
  const shown = [...new Map([...markets, ...runMarkets].map((m) => [m.code, m])).values()];
  const results = {};
  let error = null;
  for (const m of shown) {
    const want = run && runMarkets.some((x) => x.code === m.code);
    try {
      results[m.code] = await lv.localVolume(keywords, m.code, { dfs, run: want });
    } catch (e) {
      if (!(e instanceof DataForSeoError) && !['needs_credentials', 'cap_reached', 'needs_run'].includes(e?.code)) throw e;
      error = `${m.label}: ${e.message}`;
      results[m.code] = await lv.localVolume(keywords, m.code, { run: false });
    }
  }
  const missingFor = runMarkets.reduce((n, m) => n + results[m.code].missing.length, 0);
  const est = Math.round(runMarkets.reduce((n, m) => n + results[m.code].estimate, 0) * 10000) / 10000;
  const spent = Math.round(shown.reduce((n, m) => n + results[m.code].cost, 0) * 100000) / 100000;
  const first = results[runMarkets[0].code];

  const rows = keywords.map((k) => {
    const row = { keyword: k };
    for (const m of shown) {
      const r = results[m.code].byKeyword.get(k);
      row[`v_${m.code}`] = r?.volume ?? null;
      row[`m_${m.code}`] = r?.monthly_searches || [];
    }
    const r0 = first.byKeyword.get(k);
    row.cpc = r0?.cpc ?? null;
    row.competition = r0?.competition ?? null;
    row.competition_index = r0?.competition_index ?? null;
    row.status = r0?.status || 'not fetched';
    row.fetched = r0?.fetched_at ? new Date(r0.fetched_at).toISOString().slice(0, 10) : null;
    row.trend = (r0?.monthly_searches || []).slice(-12).map((x) => x.search_volume ?? '-').join(' ');
    return row;
  });
  const lbl = runMarkets[0].label;
  const columns = [{ key: 'keyword', label: 'Keyword' }, ...shown.map((m) => ({ key: `v_${m.code}`, label: `Vol. ${m.label}`, align: 'right', kind: 'int' })), { key: 'cpc', label: `CPC (${lbl})`, align: 'right', kind: 'usd' }, { key: 'competition', label: `Paid comp. (${lbl})` }, { key: 'trend', label: `12 months (${lbl})`, hidden: true }, { key: 'status', label: `Status (${lbl})` }, { key: 'fetched', label: 'Fetched' }];
  const total = (code) => results[code].rows.reduce((n, r) => n + (r.volume || 0), 0);
  const measured = (code) => results[code].rows.filter((r) => r.status !== 'not fetched').length;
  // Live defect 2026-10-12: a cached 'no data' row is measured (keeps the page out of the empty state) but has no volume.
  const withData = (code) => results[code].rows.filter((r) => r.volume != null).length;
  const noDataNote = (code) => { const n = measured(code) - withData(code); return n ? ` · ${n} no data` : ''; };
  const fetchedAt = shown.map((m) => results[m.code].fetchedAt).filter(Boolean).sort((a, b) => b - a)[0] || null;
  const anyCached = shown.some((m) => measured(m.code) > 0);
  const p = queryWithout(req.query, ['run', 'action', 'format', 'table', 'confirm']);

  return {
    state: anyCached ? 'ok' : 'empty',
    view, tabs,
    message: anyCached ? undefined : `${keywords.length} keyword(s) ready, nothing cached for ${runMarkets.map((m) => m.label).join(' + ')} yet. Press Run${priceHint(est, req.auth)}; opening this page never spends.`,
    flash: error || (run && spent ? `Fetched ${runMarkets.map((m) => m.label).join(' + ')} volume${showPrices(req.auth) ? ` for ${usd(spent)}` : ''}.` : undefined),
    kpis: [{ label: 'Keywords', value: keywords.length, sub: from === 'tracked' ? 'tracked in Position Tracking' : from === 'keyword' ? 'from the keyword box' : 'pasted' },
      ...shown.map((m) => ({ label: `Volume (${m.label})`, value: measured(m.code) ? total(m.code) : null, sub: `${withData(m.code)} of ${keywords.length} with volume${noDataNote(m.code)} · monthly, summed` })),
      ...(showPrices(req.auth) ? [{ label: 'Run price', value: missingFor ? usd(est) : '$0', sub: missingFor ? `${missingFor} missing for ${runMarkets.map((m) => m.label).join(' + ')}` : 'everything cached' }] : [])],
    tables: [{ title: `Local volume (${keywords.length})`, columns, rows, selectable: project ? 'keyword' : undefined, note: clean.rejected.length ? `${clean.rejected.length} keyword(s) Google Ads would refuse were left out (over 80 characters, over 10 words or symbols).` : undefined }],
    extra: { ...extra, missing: missingFor, estimate: est, runAction: `/seo/local-volume?${p.toString()}`, runMarkets: runMarkets.map((m) => ({ code: m.code, label: m.label })) },
    source: { name: `${SOURCE} (${shown.map((m) => `${m.label} ${m.code}`).join(', ')})`, fetchedAt: fetchedAt || new Date(), cost: spent, cached: !spent && anyCached },
    computed: `Volume = Google Ads Keyword Planner average monthly searches for the last 12 months in each market (location code shown in the source line), requested through DataForSEO keywords_data/google_ads/search_volume/live with language en. One task carries up to ${lv.MAX_PER_TASK} keywords at one price${priceHint(lv.price(), req.auth, { bare: true, sep: ' (list estimate' })}${showPrices(req.auth) ? ' per task)' : ''}; results are cached per keyword, location and month for ${lv.LOCAL_TTL_DAYS} days, so a plain page load reads the cache only and is free. Run fetches only the keywords missing for the chosen market (vol=<code>, or vol=all for every market, one task each). "no data" = Google Ads returned nothing for that keyword in that place (stored, not re-bought). CPC, paid competition and the 12-month series are for ${lbl}. City volumes are Keyword Planner figures for a small area: they are rounded by Google and are not a slice of the national Labs volume.`,
  };
});
