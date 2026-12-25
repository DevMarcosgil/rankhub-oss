import { priceHint, priceText, showPrices } from '../simple/prices.js';
// AI toolkit handlers (phase E). Everything except Prompt Research reads our own
// ai_runs table, which the ai_run job fills from DataForSEO AI Optimization
// (chatgpt / gemini / perplexity / claude) or the Anthropic API for Claude.
// Nothing here invents a number: no runs -> 'empty' with the action that creates them.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { locationName, locationByCode } from '../data/locations.js';
import { ENGINES, DEFAULT_ENGINE_KEYS, engineStatus, quoteEngine, detectMentions, pickEngines, quoteRun, enqueueAiRun } from '../jobs/ai_run.js';
import { mentionsPrice, mentionsTask, parseMentions, mentionRow, MENTION_PLATFORMS } from '../engines/llm-mentions.js';
import { enqueue } from '../jobs.js';
import { isConfigured as claudeReady, complete as claudeComplete } from '../integrations/claude.js';
import { estimateCost, cleanCited } from '../integrations/llm-direct.js';
import { localPromptSet, MAX_LOCAL_PROMPTS } from '../engines/local-prompts.js';
import { shareOfModel } from '../engines/share-of-model.js';

const ENGINE_KEYS = Object.keys(ENGINES);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

function parseJson(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v) || []; } catch { return []; }
}

async function loadRuns(projectId, { days = 90, limit = 2000 } = {}) {
  const rows = await q('SELECT id, prompt_id, engine, model, prompt, answer, mentions_brand, mentions_domain, cited_domains, cost, error, run_at FROM ai_runs WHERE project_id = ? AND run_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY run_at DESC LIMIT ?', [projectId, days, limit]);
  for (const r of rows) r.cited = cleanCited(parseJson(r.cited_domains)); // BUG-039: stored rows may hold redirect hosts
  return rows;
}

function noProject() {
  return { state: 'empty', message: 'Create a project first. AI visibility is measured per brand + domain.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

function noRuns(project) {
  return {
    state: 'empty',
    message: `No AI runs yet for ${project.name}. Add prompts on Prompt Tracking and run them; every page in this toolkit reads those runs.`,
    actions: [{ label: 'Open Prompt Tracking', href: `/ai/prompt-tracking?project=${project.id}` }],
    source: { name: 'RankHub database (ai_runs)', fetchedAt: new Date() },
  };
}

function weekKey(d) {
  const x = new Date(d);
  const day = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - day);
  return x.toISOString().slice(0, 10);
}

// DataForSEO LLM Mentions (ai_optimization/llm_mentions/search_mentions/live): how often the domain appears in answers
// DataForSEO has already collected, without running our own prompts. Priced first; one confirmed call, cached 7 days.
// Response shape follows the DataForSEO documentation (result[0].total_count, items[].question/answer/sources);
// it has not been run live from this build, so every field is read defensively (see DISCOVERIES).
export const MENTIONS_ENDPOINT = 'ai_optimization/llm_mentions/search_mentions/live';

// Batch Q c (E50, E52): the AI endpoints take the project's location instead of a hard-coded 2840. DataForSEO's
// AI Keyword Data and LLM Mentions location lists are country-level only (locations_and_languages, docs mirrored
// 2026-09-04), so a city / county / state project in the US is sent as its country and the page says so.
// Unknown codes fall back to the United States, labelled the same way.
export function aiLocation(project) {
  if (!project) return { code: 2840, label: 'US', note: '' };
  const loc = locationByCode(project.location_code);
  if (loc && loc.type === 'Country') return { code: loc.code, label: loc.short, note: '' };
  const where = loc ? loc.short : 'this project\'s location';
  return { code: 2840, label: 'US', note: `DataForSEO AI data is country-level only, so ${where} is sent as the United States.` };
}
// Vendor price: $0.10 per task + $0.001 per row returned (dataforseo.com/pricing/ai-optimization/llm-mentions, read
// 2026-10-17). The page asks for 20 rows, so one run is $0.12.
export const MENTIONS_LIMIT = 20;
export const MENTIONS_PRICE = mentionsPrice(MENTIONS_LIMIT);
async function dfsMentionsBlock({ req, dfs, input, project }) {
  const price = `$${MENTIONS_PRICE.toFixed(2)}`;
  // Lane S2: the Run is a POST form (a GET link never spends, so the old link could not run). Platform: Google AI Overview
  // (default), ChatGPT (US + English only per the vendor), or both in one task (platform omitted).
  const platform = Object.keys(MENTION_PLATFORMS).includes(String(req?.query?.platform || '')) ? String(req.query.platform) : 'google';
  const runHref = `/ai/visibility?project=${project.id}&action=dfs-mentions`;
  const block = { price, priceUsd: MENTIONS_PRICE, runHref, runMethod: 'post', platform, platforms: MENTION_PLATFORMS, ran: false, location: aiLocation(project).label, locationNote: aiLocation(project).note };
  if (!dfs?.isConfigured?.()) return { ...block, needs: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' };
  if (!(input?.run && String(req?.query?.action || '') === 'dfs-mentions')) return block;
  try {
    const loc = aiLocation(project);
    const r = await dfs.call(MENTIONS_ENDPOINT, mentionsTask(project.domain, { platform, limit: MENTIONS_LIMIT, locationCode: loc.code }), { ttlDays: 7 });
    const parsed = parseMentions(r.result, project.domain);
    const items = parsed.items.map(mentionRow);
    return { ...block, ran: true, total: parsed.total, items, ourSourceCount: parsed.ourSourceCount, cost: r.cost, cached: r.cached, fetchedAt: r.fetchedAt, location: loc.label, locationNote: loc.note };
  } catch (e) { return { ...block, error: e.message }; }
}

// ---------- Visibility Overview ----------
// Trend range (1M/6M/1Y/2Y/All) over our own stored runs; only when the page asked for one (?range=).
const RANGE_DAYS = { '1m': 30, '6m': 183, '1y': 365, '2y': 730, all: null };
registerTool('ai/visibility', async ({ project, req, dfs, input }) => {
  if (!project) return noProject();
  const asked = !!(req?.query?.range && input?.range in RANGE_DAYS);
  const runs = (await loadRuns(project.id, { days: asked ? (RANGE_DAYS[input.range] ?? 3650) : 90 })).filter((r) => !r.error);
  if (!runs.length) return noRuns(project);
  const per = {};
  for (const k of ENGINE_KEYS) per[k] = { runs: 0, brand: 0, domain: 0, cited: 0 };
  for (const r of runs) {
    const e = per[r.engine] || (per[r.engine] = { runs: 0, brand: 0, domain: 0, cited: 0 });
    e.runs++;
    if (r.mentions_brand) e.brand++;
    if (r.mentions_domain) e.domain++;
    if (r.cited.includes(project.domain)) e.cited++;
  }
  const total = runs.length;
  const brandAll = runs.filter((r) => r.mentions_brand).length;
  const weeks = {};
  for (const r of runs) { const w = weekKey(r.run_at); weeks[w] = weeks[w] || { n: 0, b: 0 }; weeks[w].n++; if (r.mentions_brand) weeks[w].b++; }
  const labels = Object.keys(weeks).sort();
  const models = {};
  for (const r of runs) {
    const k = `${r.engine}|${r.model || '?'}|${r.via || 'dataforseo'}`;
    const m = models[k] || (models[k] = { engine: ENGINES[r.engine]?.label || r.engine, model: r.model || '?', via: r.via || 'DataForSEO', runs: 0, brand: 0, cited: 0, cost: 0 });
    m.runs++; if (r.mentions_brand) m.brand++; if (r.cited.includes(project.domain)) m.cited++; m.cost += Number(r.cost || 0);
  }
  const modelRows = Object.values(models).map((m) => ({ ...m, brand: pct(m.brand, m.runs), cost: Math.round(m.cost * 1e5) / 1e5 })).sort((a, b) => b.runs - a.runs);
  // AISEO-195 seed: Share of Model, per engine, last 28 days vs the 28 before. Per engine only —
  // the engines share ~8% of citations, so a blended score would be fake precision.
  const som = shareOfModel(runs, { domain: project.domain });
  const somRows = som.engines.map((e) => ({ engine: ENGINES[e.engine]?.label || e.engine, runs: e.runs, mention: e.mentionRate == null ? '—' : `${e.mentionRate}%`, domain: e.domainRate == null ? '—' : `${e.domainRate}%`, cited: e.citedAnswers, prev: e.prevMentionRate == null ? '—' : `${e.prevMentionRate}% (${e.prevRuns} runs)`, delta: e.deltaPp == null ? '—' : `${e.deltaPp > 0 ? '+' : ''}${e.deltaPp} pp` }));
  const mentions = await dfsMentionsBlock({ req, dfs, input, project });
  return {
    state: 'ok',
    view: 'ai-visibility',
    extra: { mentions },
    kpis: [
      { label: 'AI visibility', value: `${pct(brandAll, total)}%`, sub: `${brandAll} of ${total} answers name ${project.name}` },
      { label: 'Domain cited', value: `${pct(runs.filter((r) => r.mentions_domain).length, total)}%`, sub: `${project.domain} in the answer or its sources` },
      { label: 'Prompts tracked', value: new Set(runs.map((r) => r.prompt)).size, sub: 'distinct prompts with at least one run' },
      ...(showPrices(req.auth) ? [{ label: 'Spend (90d)', value: `$${runs.reduce((s, r) => s + Number(r.cost || 0), 0).toFixed(3)}`, sub: 'sum of stored run costs (direct = tokens x rate, DataForSEO = billed)' }] : []),
    ],
    charts: [{ id: 'vis', type: 'line', title: 'Brand mention share by week', labels, datasets: [{ label: 'share %', data: labels.map((w) => pct(weeks[w].b, weeks[w].n)) }] }],
    tables: [{
      title: 'Per engine',
      columns: [{ key: 'engine', label: 'Engine' }, { key: 'runs', label: 'Answers', align: 'right' }, { key: 'brand', label: 'Brand named %', align: 'right' }, { key: 'domain', label: 'Domain present %', align: 'right' }, { key: 'cited', label: 'Domain cited as source', align: 'right' }, { key: 'status', label: 'Lane' }],
      rows: ENGINE_KEYS.map((k) => ({ engine: ENGINES[k].label, runs: per[k].runs, brand: pct(per[k].brand, per[k].runs), domain: pct(per[k].domain, per[k].runs), cited: per[k].cited, status: engineStatus()[k].ok ? `ready (${engineStatus()[k].via})` : `needs ${engineStatus()[k].needs}` })),
    }, {
      title: 'Share of Model by engine — last 28 days vs the 28 before (AISEO-195)',
      columns: [{ key: 'engine', label: 'Engine' }, { key: 'runs', label: 'Answers (28d)', align: 'right' }, { key: 'mention', label: 'Brand named %', align: 'right' }, { key: 'domain', label: 'Domain present %', align: 'right' }, { key: 'cited', label: 'Answers citing the domain', align: 'right' }, { key: 'prev', label: 'Brand named %, prior 28d', align: 'right' }, { key: 'delta', label: 'Change', align: 'right' }],
      rows: somRows,
      note: 'Per engine on purpose: the engines share only ~8% of their citations and re-weight sources monthly, so there is no single AI visibility score here — each engine is its own scoreboard. Rates are counted from stored ai_runs answers only; nothing is estimated.',
    }, {
      title: 'Per model',
      columns: [{ key: 'engine', label: 'Engine' }, { key: 'model', label: 'Model' }, { key: 'via', label: 'Via' }, { key: 'runs', label: 'Answers', align: 'right' }, { key: 'brand', label: 'Brand named %', align: 'right' }, { key: 'cited', label: 'Domain cited', align: 'right' }, { key: 'cost', label: 'Cost', kind: 'usd', align: 'right' }],
      rows: modelRows,
    }],
    source: { name: 'RankHub database (ai_runs, last 90 days)', fetchedAt: new Date(), cost: 0 },
    computed: 'Brand-mention share = answers naming the project / all successful answers, per engine and per model (table below the engine table). AI visibility = answers that contain the project name (word-bounded, case-insensitive) / all successful answers in the last 90 days. Domain present = the domain string appears in the answer text or in the engine\'s cited sources. Each answer comes from one live call per (prompt, engine) made by the ai_run job.',
  };
});

// ---------- Source opportunities (Batch C, E153 / E166 LLM gap) ----------
// Per cited domain: in how many answers it is cited WITHOUT our brand being named, and which prompts those are.
// A source cited often where we are absent is where a mention, listing or guest piece would move AI answers. $0.
export function sourceGapRows(runs, ourDomain) {
  const m = new Map();
  for (const r of runs) {
    if (r.mentions_brand) continue;
    for (const d of new Set(r.cited || [])) {
      if (d === ourDomain) continue;
      const x = m.get(d) || { domain: d, gapAnswers: 0, prompts: new Set(), engines: new Set() };
      x.gapAnswers++; x.prompts.add(r.prompt); x.engines.add(r.engine);
      m.set(d, x);
    }
  }
  return [...m.values()].map((x) => ({ domain: x.domain, gapAnswers: x.gapAnswers, prompts: x.prompts.size, examples: [...x.prompts].slice(0, 3).join(' · '), engines: [...x.engines].sort().join(', ') })).sort((a, b) => b.gapAnswers - a.gapAnswers || b.prompts - a.prompts);
}

// ---- r13-links ----
// Brand Radar competitor suggest (Ahrefs #45, $0): organic competitors DataForSEO Labs already returned for this project
// domain (competitors_domain, read from api_cache, never bought here), minus the domain itself and the watchlist. Each
// suggestion has an "Add to watchlist" POST; a GET never writes.
const LABS_COMPETITORS = 'dataforseo_labs/google/competitors_domain/live';
export async function cachedCompetitorSuggestions(projectDomain, watched = [], { limit = 8 } = {}) {
  const own = String(projectDomain || '').toLowerCase().replace(/^www\./, '');
  if (!own) return [];
  const rows = await q('SELECT params, response, fetched_at FROM api_cache WHERE endpoint IN (?, ?) ORDER BY fetched_at DESC LIMIT 40', [LABS_COMPETITORS, `${LABS_COMPETITORS}#sandbox`]).catch(() => []);
  const skip = new Set([own, ...watched.map((w) => String(w).toLowerCase().replace(/^www\./, ''))]);
  const by = new Map();
  for (const r of rows) {
    let p = r.params;
    try { if (typeof p === 'string') p = JSON.parse(p); } catch { p = null; }
    const t = Array.isArray(p) ? p[0] : p;
    if (!t || String(t.target || '').toLowerCase().replace(/^www\./, '') !== own) continue;
    let raw; try { raw = JSON.parse(r.response); } catch { continue; }
    for (const task of raw?.tasks || []) for (const res of task?.result || []) for (const it of res?.items || []) {
      const d = String(it?.domain || '').toLowerCase().replace(/^www\./, '');
      if (!d || skip.has(d) || by.has(d)) continue;
      by.set(d, { domain: d, shared: it.intersections ?? null, avgPosition: it.avg_position == null ? null : Math.round(Number(it.avg_position) * 10) / 10, keywords: it.full_domain_metrics?.organic?.count ?? null, fetchedAt: r.fetched_at });
    }
  }
  return [...by.values()].sort((a, b) => (b.shared ?? 0) - (a.shared ?? 0)).slice(0, limit);
}
function suggestTable(project, list) {
  return {
    title: `Suggested competitors to watch (${list.length})`,
    columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'shared', label: 'Shared keywords', align: 'right', kind: 'int' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'keywords', label: 'Their organic keywords', align: 'right', kind: 'int' }, { key: 'actions', label: 'Watch', kind: 'actions' }],
    rows: list.map((x) => ({ ...x, href: `/seo/domain-overview?domain=${encodeURIComponent(x.domain)}`, actions: [{ label: 'Add to watchlist', href: `/ai/competitor-research?project=${project.id}`, method: 'post', body: { action: 'watch_add', watch: x.domain } }] })),
    note: 'From the organic competitors already fetched for your domain (Domain Overview / Organic Research), read from the cache at $0. Watched domains are matched by name in AI answers.',
  };
}
async function watchAdd(req, project) {
  if (req?.method !== 'POST' || String(req.query?.action || '') !== 'watch_add') return null;
  const d = String(req.query.watch || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d) || d === project.domain) return 'That is not a competitor domain.';
  await q('INSERT IGNORE INTO competitor_watch (project_id, domain) VALUES (?, ?)', [project.id, d]);
  return `${d} added to the watchlist.`;
}
// ---- end r13-links ----

// ---------- Competitor Research ----------
registerTool('ai/competitor-research', async ({ project, req }) => {
  if (!project) return noProject();
  // r13-links: suggest chips + the watchlist add action
  const added = await watchAdd(req, project).catch((e) => `Could not add: ${e.message}`);
  const watchedNow = (await q('SELECT domain FROM competitor_watch WHERE project_id = ?', [project.id])).map((w) => w.domain);
  const suggestions = await cachedCompetitorSuggestions(project.domain, watchedNow);
  const runs = (await loadRuns(project.id)).filter((r) => !r.error);
  if (!runs.length) { const vm = noRuns(project); if (added) vm.flash = added; if (suggestions.length) vm.tables = [suggestTable(project, suggestions)]; return vm; }
  const watch = await q('SELECT domain FROM competitor_watch WHERE project_id = ?', [project.id]);
  const domains = {};
  const bump = (d, r, how) => { const x = domains[d] || (domains[d] = { domain: d, answers: new Set(), cited: 0, named: 0, withUs: 0 }); x.answers.add(r.id); if (how === 'cited') x.cited++; else x.named++; if (r.mentions_brand) x.withUs++; };
  for (const r of runs) {
    for (const d of r.cited) if (d !== project.domain) bump(d, r, 'cited');
    const text = String(r.answer || '').toLowerCase();
    for (const w of watch) if (text.includes(w.domain.toLowerCase()) || text.includes(w.domain.split('.')[0].toLowerCase())) bump(w.domain, r, 'named');
  }
  const rows = Object.values(domains).map((x) => ({ domain: x.domain, answers: x.answers.size, share: pct(x.answers.size, runs.length), cited: x.cited, named: x.named, withUs: x.withUs, href: `/seo/domain-overview?domain=${encodeURIComponent(x.domain)}` })).sort((a, b) => b.answers - a.answers).slice(0, 100);
  return {
    flash: added || undefined, // r13-links
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'Answers exist but cite no third-party domains yet. Enable web search engines (ChatGPT/Gemini/Perplexity) so sources come back.',
    kpis: [
      { label: 'Domains in answers', value: rows.length, sub: 'cited or named alongside you' },
      { label: 'Watchlist', value: watch.length, sub: 'from Traffic -> Competitor Monitoring' },
      { label: 'Answers analysed', value: runs.length, sub: 'last 90 days' },
    ],
    tables: [{ title: 'Domains that appear in the same answers', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'answers', label: 'Answers', align: 'right' }, { key: 'share', label: 'Share %', align: 'right' }, { key: 'cited', label: 'As source', align: 'right' }, { key: 'named', label: 'Named (watchlist)', align: 'right' }, { key: 'withUs', label: 'Alongside us', align: 'right' }], rows, note: 'Brand names are only detected for domains on your competitor watchlist; every other row is a cited source domain.' }, { title: 'Source opportunities: cited where we are not named', columns: [{ key: 'domain', label: 'Source domain' }, { key: 'gapAnswers', label: 'Answers without us', align: 'right' }, { key: 'prompts', label: 'Prompts', align: 'right' }, { key: 'engines', label: 'Engines' }, { key: 'examples', label: 'Example prompts' }], rows: sourceGapRows(runs, project.domain).slice(0, 50), note: 'Domains the engines cite in answers that do NOT name your brand. Getting listed, reviewed or quoted on the top rows is the most direct way to enter those answers (LLM gap).' }, ...(suggestions.length ? [suggestTable(project, suggestions)] : [])],
    source: { name: 'RankHub database (ai_runs cited_domains + competitor_watch)', fetchedAt: new Date() },
    computed: 'A domain counts once per answer. "As source" = returned in the engine\'s annotations or a URL in the text; "Named" = the watchlist domain or its first label appears in the answer text. We do not guess brand names that are not on the watchlist.',
  };
});

// ---------- Prompt Research (AI keyword data, metered) ----------
registerTool('ai/prompt-research', async ({ req, project, input, dfs, workspace }) => {
  const seed = input.keyword || '';
  const kws = new Set(seed ? [seed.toLowerCase()] : []);
  if (project) for (const k of await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 19', [project.id])) kws.add(k.keyword.toLowerCase());
  const list = [...kws].slice(0, 20);
  const base = { source: { name: 'DataForSEO AI Optimization - ai_keyword_data keywords_search_volume' }, computed: 'AI search volume is DataForSEO\'s estimate of how often a keyword-shaped prompt is sent to AI assistants per month. We send your seed keyword plus up to 19 tracked keywords in one call (about $0.01) and cache it for 30 days.' };
  if (!list.length) return { ...base, state: 'empty', message: 'Enter a keyword, or add tracked keywords to the project, then press Run.' };
  if (!dfs.isConfigured()) return { ...base, state: 'needs', message: 'Prompt research needs the DataForSEO connector.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (!input.run) return { ...base, state: 'empty', message: `Press Run to fetch AI search volume for ${list.length} keyword(s). Metered${priceText(req.auth, `, about $0.01 per call`, ``)}, cached 30 days.` };
  const loc = aiLocation(project);
  const res = await dfs.call('ai_optimization/ai_keyword_data/keywords_search_volume/live', { keywords: list, location_code: loc.code, language_code: 'en' }, { ttlDays: 30 });
  const items = dfs.items(res);
  const rows = items.map((it) => ({ keyword: it.keyword, volume: it.ai_search_volume, trend: (it.ai_monthly_searches || []).slice(0, 6).map((m) => m.ai_search_volume).reverse().join(' / '), href: project ? `/ai/prompt-tracking?project=${project.id}&add=${encodeURIComponent(it.keyword)}` : null })).sort((a, b) => (b.volume || 0) - (a.volume || 0));
  const first = items.find((it) => it.keyword === list[0]) || items[0];
  const months = (first?.ai_monthly_searches || []).slice().reverse();
  return {
    ...base,
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? (loc.note || undefined) : 'DataForSEO has no AI search volume for these keywords yet.',
    kpis: [{ label: 'Keywords checked', value: rows.length, sub: `${loc.label}, English` }, { label: 'Top AI volume', value: rows[0]?.volume ?? '—', sub: rows[0]?.keyword || '' }],
    charts: months.length ? [{ id: 'aivol', type: 'line', title: `Monthly AI search volume: ${first.keyword}`, labels: months.map((m) => `${m.year}-${String(m.month).padStart(2, '0')}`), datasets: [{ label: 'AI searches', data: months.map((m) => m.ai_search_volume) }] }] : [],
    tables: [{ title: 'AI search volume', columns: [{ key: 'keyword', label: 'Keyword / prompt' }, { key: 'volume', label: 'AI volume (mo)', align: 'right', kind: 'int' }, { key: 'trend', label: 'Last 6 months' }, { key: 'add', label: 'Track', link: 'href' }], rows: rows.map((r) => ({ ...r, add: r.href ? 'add as prompt' : null })) }],
    source: { name: 'DataForSEO AI Optimization - ai_keyword_data', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
  };
});

// ---------- Brand Performance (lane 8: generic vs local prompt sets) ----------
// Two prompt sets per project: 'generic' (Prompt Tracking, hand-written) and 'local' (generated from the project's
// cities / ZIPs / counties and service terms, edited by the owner). Both run through the same ai_run job. This page
// reads stored answers only; a paid call happens only on a confirmed POST (Run local prompts, Classify with Claude,
// Write recommendations), each priced on the page first.
export const deps = { claude: (args) => claudeComplete(args) };
export const CLASSIFY_BATCH = 10;
export const CLASSIFY_MAX = 20;
const SENTS = ['favorable', 'neutral', 'negative'];
const GENERIC_HEADS = new Set(['experience', 'reviews', 'review', 'local', 'pricing', 'price', 'cost', 'costs', 'licensing', 'license', 'insurance', 'communication', 'tip', 'tips', 'note', 'summary', 'step', 'ask', 'check', 'look', 'consider', 'research', 'interview', 'get', 'compare', 'read', 'verify', 'why', 'how', 'what', 'when', 'where', 'who', 'which', 'key', 'bottom', 'final', 'conclusion', 'overall', 'top', 'best', 'factors', 'online', 'word', 'referrals', 'availability', 'responsiveness', 'reputation', 'expertise', 'knowledge', 'services', 'service', 'warranty', 'warranties', 'quality', 'materials', 'credentials', 'recommendations', 'options', 'other', 'additional', 'important', 'remember', 'contact', 'search', 'google', 'yelp', 'angi', 'facebook',
  // live defect 2026-10-12: advice headings seen as "brands" in local answers
  'written', 'red', 'questions', 'question', 'references', 'reference', 'payment', 'payments', 'estimates', 'estimate', 'permits', 'permit', 'contract', 'contracts', 'inspection', 'inspections', 'timeline', 'deposit', 'cleanup', 'signs', 'things', 'steps']);

// D-410: names an answer writes like brands that are not competitors. Regulators and licensing bodies,
// review/listing directories and portals, and Google Maps card fragments ("Closed · Real estate agent",
// "Open 24 hours", "5.0 (1 reviews)"). Filtered from heuristic AND Claude brand lists, so stored runs are
// re-scored on the next page load at no cost.
const NON_BRAND_EXACT = new Set(['bbb', 'better business bureau', 'zillow', 'realtor com', 'realtor', 'realtors', 'redfin', 'trulia', 'homes com', 'movoto', 'opendoor', 'mls', 'angi', 'angie s list', 'angies list', 'homeadvisor', 'home advisor', 'thumbtack', 'yelp', 'nextdoor', 'houzz', 'porch', 'bark', 'buildzoom', 'google', 'google maps', 'google business profile', 'facebook', 'facebook marketplace', 'craigslist', 'yellow pages', 'yellowpages', 'manta', 'linkedin', 'instagram', 'youtube', 'tiktok', 'reddit', 'chatgpt', 'fha', 'va', 'usda', 'hud', 'nar', 'fema', 'osha', 'epa', 'irs', 'ftc', 'kentucky', 'lexington', 'richmond', 'louisville']);
const NON_BRAND_RE = [
  /\b(commission|department|dept|bureau|board of|licensing board|attorney general|secretary of state|division of|office of|agency of|ministry)\b/,
  /\b(national association of realtors|association of realtors|board of realtors|chamber of commerce|housing and urban development|consumer protection)\b/,
  /\b(better business bureau|realtor\.?com|homes\.?com)\b/,
  /\.(gov|org)\b/,
];
// live defect 2026-10-12: phone numbers, street addresses and durations/quantities written in bold or as list heads.
const PHONE_RE = /^\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}$/;
const ADDRESS_RE = /^\d+\s+\S.*\b(st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pike|hwy|highway|pkwy|parkway|cir|circle|pl|place)\b/i;
// A quantity only when it is the whole string, or followed by filler alone ('45 minutes or less', '2 hours max').
// '3 Day Blinds', '24 Hour Fitness' and '1 Hour Heating & Air' are brands (review 2026-10-12).
const QUANTITY_RE = /^(?:about |around |roughly |up to |under |over |approx\.? )?\d[\d\s.,–—-]*(?:(?:to|or)\s+\d[\d.,]*\s*)?(?:minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|percent|%|sq\.?\s?ft|square feet)(?:\s+(?:or (?:less|more|fewer|so)|max|maximum|min|minimum|tops|total|each|ago|old|long|out|away|apart|later|on average|at most|at least))*[.+]?$/i;
const MAPS_FRAGMENT_RE = /(\u00b7|\u2022|^(open|closed|opens|closes|temporarily closed|permanently closed)\b|\b\d(\.\d)?\s*\(\s*\d+\s*reviews?\s*\)|\b\d+\s+reviews?\b|\bopen 24 hours\b)/i;
export function isNonBrand(name) {
  const raw = String(name || '').trim();
  if (!raw) return true;
  if (MAPS_FRAGMENT_RE.test(raw)) return true;
  if (PHONE_RE.test(raw) || ADDRESS_RE.test(raw) || QUANTITY_RE.test(raw)) return true;
  const low = raw.toLowerCase();
  const key = low.replace(/\s*\(.*?\)\s*/g, ' ').replace(/[^a-z0-9& ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (NON_BRAND_EXACT.has(key)) return true;
  return NON_BRAND_RE.some((re) => re.test(low));
}

export function brandKey(name) {
  return String(name || '').toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').replace(/[^a-z0-9& ]+/g, ' ').replace(/\b(llc|inc|co|the|company)\b/g, ' ').replace(/\s+/g, ' ').trim();
}
const isOurs = (key, ourKey) => !!key && !!ourKey && (key === ourKey || key.includes(ourKey) || ourKey.includes(key));

// Heuristic brand extraction (no Claude): our brand, watchlist domains (by first label), and names written as
// numbered-list heads or bold runs. Ordered by first appearance. Labelled "heuristic" wherever it is used.
export function extractBrands(answer, { brand = '', watch = [] } = {}) {
  const text = String(answer || '');
  const low = text.toLowerCase();
  const found = new Map();
  const add = (name, at) => {
    const n = String(name || '').replace(/[*_`#]+/g, '').replace(/[\s:–—,.-]+$/, '').trim();
    const key = brandKey(n);
    if (!key || key.length < 3 || n.split(/\s+/).length > 7 || /^\d+$/.test(key)) return;
    if (isNonBrand(n) && !(b && brandKey(n) === brandKey(b))) return;
    if (!found.has(key) || found.get(key).at > at) found.set(key, { name: n, key, at });
  };
  const b = String(brand || '').replace(/\s*\(.*?\)\s*$/, '').trim();
  if (b && detectMentions(text, { brand: b }).mentionsBrand) add(b, low.indexOf(b.toLowerCase()));
  for (const d of watch) {
    const label = String(d).split('.')[0].toLowerCase();
    const at = low.indexOf(String(d).toLowerCase());
    const at2 = low.replace(/[^a-z0-9]/g, '').indexOf(label);
    if (at >= 0) add(d, at); else if (label.length >= 5 && at2 >= 0) add(d, at2);
  }
  // A name is written in title case: every word carries a capital or a digit (connectors aside, e.g. 'Kitchens by Design'). Sentence-case advice
  // headings ('Written estimates', 'Questions to ask') fail; 'eXp Realty', 'RE/MAX', '84 Lumber' pass.
  const titled = (n) => n.split(/\s+/).every((w) => /[A-Z0-9]/.test(w) || /^(&|and|of|the|de|la|for|n|by|on|at|in|to|with|a|an|or|[-+/])$/.test(w));
  const ok = (n) => /^[A-Za-z0-9]/.test(n) && /[A-Z]/.test(n) && titled(n) && !GENERIC_HEADS.has(n.split(/\s+/)[0].toLowerCase().replace(/[^a-z]/g, '')) && !/\?$/.test(n);
  for (const m of text.matchAll(/^\s*\d+[.)]\s+(?:\*\*)?([^\n:–—(|*]{2,60}?)(?:\*\*)?\s*(?:[:–—(|]|\s-\s|$)/gm)) if (ok(m[1].trim())) add(m[1], m.index);
  for (const m of text.matchAll(/\*\*([^*\n]{2,60})\*\*/g)) if (ok(m[1].trim())) add(m[1], m.index);
  return [...found.values()].sort((x, y) => x.at - y.at);
}

// Lexicon sentiment for one brand inside one answer: favorable / negative / neutral (word count, not a judgement).
export function lexiconSentiment(answer, name) {
  const p = perceptionOf(answer, name);
  if (!p.aboutUs) return 'neutral';
  return p.pos > p.neg ? 'favorable' : p.neg > p.pos ? 'negative' : 'neutral';
}

const normSent = (s) => { const x = String(s || '').toLowerCase(); return x.startsWith('fav') || x.startsWith('pos') ? 'favorable' : x.startsWith('neg') ? 'negative' : 'neutral'; };

// Numbers for one prompt set. analyses: Map(run_id -> { brands:[{name, position, sentiment}], categories:[{category, sentiment}], drivers:[] }).
export function brandStats(runs, { brand, domain, watch = [], analyses = new Map() } = {}) {
  const ourKey = brandKey(brand);
  const brands = new Map();
  const cited = new Map();
  const cats = new Map();
  const drivers = new Map();
  let classified = 0;
  let mentionTotal = 0;
  for (const r of runs) {
    const a = analyses.get(Number(r.id));
    let list;
    if (a && Array.isArray(a.brands)) {
      classified++;
      list = a.brands.map((x, i) => ({ name: String(x.name || ''), key: brandKey(x.name), position: Number(x.position) || i + 1, sentiment: normSent(x.sentiment), via: 'claude' })).filter((x) => x.key && (isOurs(x.key, ourKey) || !isNonBrand(x.name)));
      for (const c of a.categories || []) { const k = String(c.category || '').toLowerCase().trim(); if (!k) continue; const o = cats.get(k) || { category: k, favorable: 0, neutral: 0, negative: 0 }; o[normSent(c.sentiment)]++; cats.set(k, o); }
      for (const d of a.drivers || []) { const k = String(d || '').toLowerCase().trim(); if (k) drivers.set(k, (drivers.get(k) || 0) + 1); }
    } else {
      list = extractBrands(r.answer, { brand, watch }).map((x, i) => ({ ...x, position: i + 1, sentiment: lexiconSentiment(r.answer, x.name), via: 'lexicon' }));
    }
    const seen = new Set();
    for (const x of list) {
      const ours = isOurs(x.key, ourKey);
      const key = ours ? ourKey : x.key;
      if (seen.has(key)) continue;
      seen.add(key);
      const o = brands.get(key) || { brand: ours ? brand : x.name, ours, mentions: 0, positions: [], favorable: 0, neutral: 0, negative: 0, claude: 0 };
      o.mentions++; mentionTotal++;
      o.positions.push(x.position);
      o[x.sentiment]++;
      if (x.via === 'claude') o.claude++;
      brands.set(key, o);
    }
    for (const d of new Set(r.cited || [])) cited.set(d, (cited.get(d) || 0) + 1);
  }
  const rows = [...brands.values()].map((o) => ({
    brand: o.brand, ours: o.ours ? 'yes' : '', mentions: o.mentions, sov: pct(o.mentions, mentionTotal), answersPct: pct(o.mentions, runs.length),
    avgPos: o.positions.length ? Math.round((o.positions.reduce((n, p) => n + p, 0) / o.positions.length) * 100) / 100 : null,
    favorable: pct(o.favorable, o.mentions), neutral: pct(o.neutral, o.mentions), negative: pct(o.negative, o.mentions),
    sentimentBy: o.claude === o.mentions ? 'Claude' : o.claude ? `mixed (${o.claude} Claude)` : 'lexicon',
  })).sort((x, y) => y.mentions - x.mentions || (x.avgPos ?? 99) - (y.avgPos ?? 99));
  const us = rows.find((r) => r.ours) || null;
  return {
    answers: runs.length, classified, mentionTotal, rows, us,
    ourSov: us ? us.sov : runs.length ? 0 : null, ourAvgPos: us ? us.avgPos : null, ourFavorable: us ? us.favorable : null, ourAnswersPct: us ? us.answersPct : runs.length ? 0 : null,
    cited: [...cited.entries()].map(([d, n]) => ({ domain: d, n, ours: d === domain ? 'yes' : '', share: pct(n, runs.length) })).sort((x, y) => y.n - x.n),
    categories: [...cats.values()].map((c) => { const t = c.favorable + c.neutral + c.negative; return { ...c, total: t, favorablePct: pct(c.favorable, t) }; }).sort((x, y) => y.total - x.total),
    drivers: [...drivers.entries()].map(([driver, n]) => ({ driver, n })).sort((x, y) => y.n - x.n),
  };
}

// Claude classification of up to CLASSIFY_BATCH answers in one call. Returns Map(run_id -> data).
export async function classifyAnswers(runs, { brand }) {
  const items = runs.map((r) => ({ id: Number(r.id), prompt: r.prompt, answer: String(r.answer || '').slice(0, 2500) }));
  const out = await deps.claude({
    system: 'You label answers written by AI assistants to local-business questions. Return JSON only: an array with one object per input id: {"id": <id>, "brands": [{"name": "<business, agent, company or website named in the answer>", "position": <1-based order of first mention>, "sentiment": "favorable" | "neutral" | "negative"}], "categories": [{"category": "<short topic the answer judges a brand on, e.g. pricing, local knowledge, responsiveness>", "sentiment": "favorable" | "neutral" | "negative"}], "drivers": ["<short phrase: a reason the answer gives for recommending someone>"]}. Only names written in the answer; never add one. Empty arrays when there is nothing.',
    user: `Our brand: ${brand}\nAnswers:\n${JSON.stringify(items)}`,
    maxTokens: 3000,
  });
  const m = String(out.text || '').match(/\[[\s\S]*\]/);
  let arr = [];
  try { arr = m ? JSON.parse(m[0]) : []; } catch { arr = []; }
  const res = new Map();
  for (const x of Array.isArray(arr) ? arr : []) if (x && items.some((i) => i.id === Number(x.id))) res.set(Number(x.id), { brands: Array.isArray(x.brands) ? x.brands.slice(0, 20) : [], categories: Array.isArray(x.categories) ? x.categories.slice(0, 12) : [], drivers: Array.isArray(x.drivers) ? x.drivers.slice(0, 12) : [] });
  return { map: res, model: out.model, usage: out.usage, cost: estimateCost('claude', out.usage?.input, out.usage?.output) };
}

// Price of classifying N answers: ~4 characters per token in, ~120 tokens out per answer, Claude published rates.
export function classifyQuote(runs) {
  const inTok = runs.reduce((n, r) => n + Math.ceil(Math.min(2500, String(r.answer || '').length) / 4) + 40, 0) + 250;
  return Math.round(estimateCost('claude', inTok, runs.length * 120) * 10000) / 10000;
}

export function recoInput(project, generic, local) {
  const pick = (s) => ({ answers: s.answers, our_share_of_voice_pct: s.ourSov, our_answers_named_pct: s.ourAnswersPct, our_avg_position: s.ourAvgPos, our_favorable_pct: s.ourFavorable, top_brands: s.rows.slice(0, 6).map((r) => ({ brand: r.brand, sov_pct: r.sov, avg_position: r.avgPos, favorable_pct: r.favorable })), top_cited_domains: s.cited.slice(0, 8).map((c) => ({ domain: c.domain, citations: c.n })), categories: s.categories.slice(0, 6).map((c) => ({ category: c.category, favorable_pct: c.favorablePct, mentions: c.total })), drivers: s.drivers.slice(0, 6) });
  return { brand: project.name, domain: project.domain, generic_prompts: pick(generic), local_prompts: pick(local) };
}

export async function writeRecommendations(input) {
  const out = await deps.claude({
    system: 'You advise a local business on how to be named more often, and more favorably, in AI assistant answers. Write 4 to 6 numbered recommendations in plain text. Each one names the number from the input it rests on. Use only the numbers in the input; never invent a statistic, ranking, review count or outcome.',
    user: JSON.stringify(input),
    maxTokens: 1200,
  });
  return { text: out.text, model: out.model, usage: out.usage };
}

async function loadAnalyses(projectId) {
  const rows = await q('SELECT run_id, data FROM ai_run_analysis WHERE project_id = ?', [projectId]);
  const m = new Map();
  for (const r of rows) { const d = typeof r.data === 'string' ? (() => { try { return JSON.parse(r.data); } catch { return null; } })() : r.data; if (d) m.set(Number(r.run_id), d); }
  return m;
}

function localQuote(prompts) {
  const st = engineStatus();
  const lines = DEFAULT_ENGINE_KEYS.filter((k) => st[k].ok).map((k) => {
    const n = prompts.filter((p) => p.active && String(p.engines).split(',').includes(k)).length;
    const qu = quoteEngine(k);
    return { engine: ENGINES[k].label, runs: n, per: qu?.per ?? 0, total: Math.round(n * (qu?.per ?? 0) * 10000) / 10000, basis: qu?.basis };
  });
  return { lines, runs: lines.reduce((a, l) => a + l.runs, 0), total: Math.round(lines.reduce((a, l) => a + l.total, 0) * 10000) / 10000 };
}

registerTool('ai/brand-performance', async ({ project, input, req, workspace }) => {
  if (!project) return noProject();
  const query = req?.query || {};
  const isPost = req?.method === 'POST';
  const action = String(query.action || '');
  let flash;
  const tracked = (await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 5', [project.id])).map((k) => k.keyword);
  const suggestion = localPromptSet(project, { trackedKeywords: tracked });

  // ---- writes (POST only) ----
  if (isPost && action === 'save-local') {
    const lines = String(query.local_prompts || '').split(/\r?\n/).map((s) => s.trim().slice(0, 500)).filter(Boolean).slice(0, MAX_LOCAL_PROMPTS);
    const keep = new Set(lines.map((l) => l.toLowerCase()));
    for (const l of lines) await q('INSERT INTO ai_prompts (project_id, prompt, engines, prompt_set, active) VALUES (?, ?, ?, "local", 1) ON DUPLICATE KEY UPDATE prompt_set = "local", active = 1', [project.id, l, DEFAULT_ENGINE_KEYS.join(',')]);
    for (const p of await q('SELECT id, prompt FROM ai_prompts WHERE project_id = ? AND prompt_set = "local" AND active = 1', [project.id])) if (!keep.has(p.prompt.toLowerCase())) await q('UPDATE ai_prompts SET active = 0 WHERE id = ?', [p.id]);
    flash = `Saved ${lines.length} local prompt(s). Removed ones are paused, their past answers kept.`;
  }
  // AISEO-062/195: the panel schedule — run the saved local set weekly, unattended, so Share of
  // Model is a trend. Spends provider money per run, so it is owner-set here and OFF by default;
  // the worker's enqueueAiPanelSchedules only picks up projects that turned it on.
  let projSettings = project.settings;
  if (typeof projSettings === 'string') { try { projSettings = JSON.parse(projSettings); } catch { projSettings = {}; } }
  projSettings = projSettings && typeof projSettings === 'object' ? projSettings : {};
  if (isPost && action === 'save-panel') {
    const v = ['off', 'weekly'].includes(String(query.panel_schedule || '')) ? String(query.panel_schedule) : 'off';
    projSettings.ai_panel_schedule = v;
    await q('UPDATE projects SET settings = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify(projSettings), project.id, workspace.id]);
    flash = v === 'weekly' ? 'Panel schedule on: the saved local prompt set runs weekly on the default engines, at the quoted price per run.' : 'Panel schedule off.';
  }
  const allPrompts = await q('SELECT id, prompt, engines, active, prompt_set FROM ai_prompts WHERE project_id = ? ORDER BY id', [project.id]);
  const localPrompts = allPrompts.filter((p) => p.prompt_set === 'local');
  const quote = localQuote(localPrompts);
  if (isPost && action === 'run-local') {
    const ids = localPrompts.filter((p) => p.active).map((p) => p.id);
    if (query.confirm !== '1') flash = 'Tick the confirmation box to spend the quoted amount.';
    else if (!ids.length) flash = 'Save a local prompt set first.';
    else if (!quote.runs) flash = 'No AI engine is ready; nothing was queued.';
    else { const id = await enqueue('ai_run', { key: `ai:local:${project.id}`, projectId: project.id, promptIds: ids, engines: DEFAULT_ENGINE_KEYS }, { workspaceId: workspace.id, dedupe: true }); /* engines pinned to what localQuote prices; opt-in engines run only from Prompt Tracking */ flash = `Queued job #${id}: ${quote.runs} answers${priceHint(quote.total, req.auth, { bare: true, sep: ', ' })}. Results appear here as the job runs.`; }
  }

  const days = { '7d': 7, '30d': 30, '90d': 90, '12m': 365 }[input.date] || 90;
  const runs = (await loadRuns(project.id, { days })).filter((r) => !r.error);
  const setOf = new Map(allPrompts.map((p) => [p.id, p.prompt_set || 'generic']));
  const localRuns = runs.filter((r) => setOf.get(r.prompt_id) === 'local');
  const genericRuns = runs.filter((r) => setOf.get(r.prompt_id) !== 'local');
  const watch = (await q('SELECT domain FROM competitor_watch WHERE project_id = ?', [project.id])).map((w) => w.domain);
  let analyses = await loadAnalyses(project.id);
  const unclassified = runs.filter((r) => r.answer && !analyses.has(Number(r.id))).slice(0, CLASSIFY_MAX);
  const classifyPrice = classifyQuote(unclassified);

  if (isPost && action === 'classify') {
    if (!claudeReady()) flash = 'Classification needs ANTHROPIC_API_KEY.';
    else if (query.confirm !== '1') flash = 'Tick the confirmation box to spend the quoted amount.';
    else if (!unclassified.length) flash = 'Every stored answer is already classified.';
    else {
      let done = 0; let spent = 0;
      try {
        for (let i = 0; i < unclassified.length; i += CLASSIFY_BATCH) {
          const chunk = unclassified.slice(i, i + CLASSIFY_BATCH);
          const res = await classifyAnswers(chunk, { brand: project.name });
          const share = chunk.length ? Number(res.cost || 0) / chunk.length : 0;
          spent += Number(res.cost || 0);
          for (const [id, data] of res.map) { await q('REPLACE INTO ai_run_analysis (run_id, project_id, data, model, cost) VALUES (?, ?, ?, ?, ?)', [id, project.id, JSON.stringify(data), res.model || null, share]); done++; }
        }
        flash = `Classified ${done} answer(s) with Claude${priceHint(spent, req.auth, { bare: true, sep: ', ' })}.`;
      } catch (e) { flash = `Claude: ${e.message} (${done} classified before the error).`; }
      analyses = await loadAnalyses(project.id);
    }
  }

  const ctxStats = { brand: project.name, domain: project.domain, watch, analyses };
  const generic = brandStats(genericRuns, ctxStats);
  const local = brandStats(localRuns, ctxStats);

  if (isPost && action === 'recommend') {
    if (!claudeReady()) flash = 'Recommendations need ANTHROPIC_API_KEY.';
    else if (!runs.length) flash = 'No answers to base recommendations on yet.';
    else {
      try {
        const inputNums = recoInput(project, generic, local);
        const r = await writeRecommendations(inputNums);
        await q('INSERT INTO lane8_notes (workspace_id, project_id, kind, cache_key, body, input, model) VALUES (?, ?, "ai_reco", "", ?, ?, ?)', [workspace.id, project.id, r.text, JSON.stringify(inputNums), r.model || null]);
        flash = 'Recommendations written from the numbers on this page.';
      } catch (e) { flash = `Claude: ${e.message}`; }
    }
  }
  const reco = await one('SELECT body, model, created_at FROM lane8_notes WHERE workspace_id = ? AND project_id = ? AND kind = "ai_reco" ORDER BY id DESC LIMIT 1', [workspace.id, project.id]);

  const weeks = {};
  for (const r of runs) { const w = weekKey(r.run_at); const x = weeks[w] || (weeks[w] = {}); const e = x[r.engine] || (x[r.engine] = { n: 0, b: 0 }); e.n++; if (r.mentions_brand) e.b++; }
  const labels = Object.keys(weeks).sort();
  const datasets = ENGINE_KEYS.filter((k) => runs.some((r) => r.engine === k)).map((k) => ({ label: ENGINES[k].label, data: labels.map((w) => (weeks[w][k] ? pct(weeks[w][k].b, weeks[w][k].n) : null)) }));
  const latest = runs.slice(0, 200).map((r) => ({ when: r.run_at, set: setOf.get(r.prompt_id) === 'local' ? 'local' : 'generic', engine: ENGINES[r.engine]?.label || r.engine, model: r.model, prompt: r.prompt, brand: r.mentions_brand ? 'yes' : 'no', domain: r.mentions_domain ? 'yes' : 'no', cited: r.cited.length, cost: Number(r.cost || 0) }));
  const brandCols = [{ key: 'brand', label: 'Brand' }, { key: 'ours', label: 'Ours' }, { key: 'mentions', label: 'Answers naming it', align: 'right' }, { key: 'sov', label: 'Share of voice %', align: 'right' }, { key: 'avgPos', label: 'Avg position', align: 'right' }, { key: 'favorable', label: 'Favorable %', align: 'right' }, { key: 'neutral', label: 'Neutral %', align: 'right' }, { key: 'negative', label: 'Negative %', align: 'right' }, { key: 'sentimentBy', label: 'Sentiment by' }];
  const catCols = [{ key: 'category', label: 'Category' }, { key: 'total', label: 'Mentions', align: 'right' }, { key: 'favorable', label: 'Favorable', align: 'right' }, { key: 'neutral', label: 'Neutral', align: 'right' }, { key: 'negative', label: 'Negative', align: 'right' }, { key: 'favorablePct', label: 'Favorable %', align: 'right' }];
  const catNote = claudeReady() ? 'Categories and business drivers come only from the Claude classification; press "Classify with Claude" to fill them.' : 'Categories and business drivers need the Claude classification (ANTHROPIC_API_KEY). No lexicon stand-in is shown for them.';
  const st = engineStatus();
  return {
    state: runs.length || localPrompts.length ? 'ok' : 'empty',
    message: runs.length ? undefined : localPrompts.length ? 'Local prompts are saved; run them to see the numbers.' : `No AI runs yet for ${project.name}. Save the suggested local prompt set below and run it, or add prompts on Prompt Tracking.`,
    flash,
    view: 'ai-brand-performance',
    kpis: [
      { label: 'Local share of voice', value: local.ourSov == null ? '—' : `${local.ourSov}%`, sub: `${local.answers} local answers · generic ${generic.ourSov == null ? '—' : `${generic.ourSov}%`}` },
      { label: 'Avg mention position (local)', value: local.ourAvgPos ?? '—', sub: `generic ${generic.ourAvgPos ?? '—'} · 1 = named first` },
      { label: 'Favorable (local)', value: local.ourFavorable == null ? '—' : `${local.ourFavorable}%`, sub: `of answers naming ${project.name}` },
      { label: 'Citations', value: runs.filter((r) => r.cited.includes(project.domain)).length, sub: `${project.domain} listed as a source (${days}d)` },
      { label: 'Classified', value: `${generic.classified + local.classified}/${runs.length}`, sub: 'answers with a Claude classification' },
    ],
    charts: labels.length ? [{ id: 'bp', type: 'line', title: 'Brand mention share by engine (all prompts)', labels, datasets }] : [],
    tables: [
      { title: `Share of voice by brand: local prompts (${local.answers} answers)`, columns: brandCols, rows: local.rows, note: local.answers ? undefined : 'No local answers yet.' },
      { title: `Share of voice by brand: generic prompts (${generic.answers} answers)`, columns: brandCols, rows: generic.rows, note: generic.answers ? undefined : 'No generic answers yet.' },
      { title: 'Sentiment by category (local)', columns: catCols, rows: local.categories, note: catNote },
      { title: 'Sentiment by category (generic)', columns: catCols, rows: generic.categories, note: catNote },
      { title: 'Business drivers (all classified answers)', columns: [{ key: 'driver', label: 'Driver' }, { key: 'n', label: 'Answers', align: 'right' }], rows: brandStats(runs, ctxStats).drivers, note: catNote },
      { title: 'Top cited domains (local)', columns: [{ key: 'domain', label: 'Domain' }, { key: 'n', label: 'Citations', align: 'right' }, { key: 'share', label: 'Share of answers %', align: 'right' }, { key: 'ours', label: 'Ours' }], rows: local.cited.slice(0, 25) },
      { title: 'Top cited domains (generic)', columns: [{ key: 'domain', label: 'Domain' }, { key: 'n', label: 'Citations', align: 'right' }, { key: 'share', label: 'Share of answers %', align: 'right' }, { key: 'ours', label: 'Ours' }], rows: generic.cited.slice(0, 25) },
      { title: 'Latest answers', columns: [{ key: 'when', label: 'Run at', kind: 'datetime' }, { key: 'set', label: 'Set', kind: 'chip' }, { key: 'engine', label: 'Engine' }, { key: 'model', label: 'Model' }, { key: 'prompt', label: 'Prompt' }, { key: 'brand', label: 'Brand' }, { key: 'domain', label: 'Domain' }, { key: 'cited', label: 'Sources', align: 'right' }, { key: 'cost', label: 'Cost', align: 'right', kind: 'usd' }], rows: latest },
    ],
    extra: {
      generic, local, localPrompts, suggestion, quote, classifyPrice, unclassified: unclassified.length, claude: claudeReady(),
      reco, engineNeeds: ENGINE_KEYS.filter((k) => !st[k].ok).map((k) => ({ engine: ENGINES[k].label, needs: st[k].needs })),
      localText: (localPrompts.some((p) => p.active) ? localPrompts.filter((p) => p.active).map((p) => p.prompt) : suggestion.prompts).join('\n'),
      saved: localPrompts.some((p) => p.active),
      panel: { schedule: projSettings.ai_panel_schedule || 'off', lastLocalRun: localRuns.length ? localRuns.map((r) => r.run_at).sort().slice(-1)[0] : null },
    },
    source: { name: 'RankHub database (ai_runs, ai_prompts, ai_run_analysis)', fetchedAt: new Date(), cost: 0 },
    computed: `Two prompt sets: generic = the Prompt Tracking prompts; local = the locale set (suggested from ${suggestion.basis.cities.length} cities, ${suggestion.basis.zips.length} ZIPs${suggestion.basis.counties.length ? `, ${suggestion.basis.counties.length} counties` : ''} and service terms from ${suggestion.basis.vertical}; edit it before saving). Brands per answer: from the Claude classification when the answer has one, otherwise a heuristic (our brand name word-bounded, watchlist domains, and names written as numbered-list heads or bold text) - labelled per row in "Sentiment by". Share of voice = answers naming the brand / all brand namings in the set x 100 (a brand counts once per answer). Avg position = mean order of first mention among the brands in the answer (1 = named first). Sentiment per brand: Claude label when classified, else the lexicon in the sentences that name the brand (favorable if positive words outnumber negative, negative if the reverse, else neutral). Categories and business drivers come only from Claude. Top cited domains count each domain once per answer. Recommendations are written by Claude from the numbers on this page only (the input is stored with them). Range: last ${days} days.`,
  };
});

// ---------- Perception (lexicon sentiment) ----------
// Small, documented lexicons. Counted in sentences that mention the brand; if no sentence
// mentions it, the whole answer is scanned and flagged as "context" rather than "about us".
export const POSITIVE = ['reliable', 'trusted', 'reputable', 'professional', 'experienced', 'affordable', 'fast', 'responsive', 'quality', 'recommended', 'top', 'best', 'excellent', 'licensed', 'insured', 'local', 'friendly', 'honest', 'transparent', 'expert', 'knowledgeable', 'established', 'award', 'certified', 'skilled', 'durable', 'competitive', 'thorough', 'punctual', 'clean'];
export const NEGATIVE = ['unreliable', 'expensive', 'slow', 'poor', 'complaint', 'complaints', 'scam', 'unlicensed', 'uninsured', 'delayed', 'rude', 'overpriced', 'inconsistent', 'limited', 'unknown', 'unverified', 'negative', 'worst', 'avoid', 'lawsuit', 'shoddy', 'cheap', 'unprofessional', 'mixed'];

export function perceptionOf(answer, brand) {
  const b = String(brand || '').toLowerCase().replace(/\s*\(.*?\)\s*$/, '').trim();
  const sentences = String(answer || '').split(/(?<=[.!?])\s+|\n+/);
  const about = b ? sentences.filter((s) => s.toLowerCase().includes(b)) : [];
  const scope = about.length ? about : sentences;
  const counts = {};
  let pos = 0;
  let neg = 0;
  for (const s of scope) {
    for (const w of s.toLowerCase().match(/[a-z][a-z-]+/g) || []) {
      if (POSITIVE.includes(w)) { pos++; counts[w] = (counts[w] || 0) + 1; }
      else if (NEGATIVE.includes(w)) { neg++; counts[w] = (counts[w] || 0) + 1; }
    }
  }
  return { pos, neg, counts, aboutUs: about.length > 0 };
}

registerTool('ai/perception', async ({ project }) => {
  if (!project) return noProject();
  const runs = (await loadRuns(project.id)).filter((r) => !r.error && r.answer);
  if (!runs.length) return noRuns(project);
  const totals = {};
  let pos = 0;
  let neg = 0;
  let aboutUs = 0;
  for (const r of runs) {
    const p = perceptionOf(r.answer, project.name);
    pos += p.pos; neg += p.neg; if (p.aboutUs) aboutUs++;
    for (const [w, n] of Object.entries(p.counts)) totals[w] = (totals[w] || 0) + n;
  }
  const rows = Object.entries(totals).map(([word, n]) => ({ word, n, tone: POSITIVE.includes(word) ? 'positive' : 'negative' })).sort((a, b) => b.n - a.n);
  const score = pos + neg ? Math.round(((pos - neg) / (pos + neg)) * 100) : null;
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'The answers contain none of the lexicon words yet. Add prompts that ask about your brand directly ("Is <brand> a good roofer?").',
    kpis: [
      { label: 'Sentiment score', value: score == null ? '—' : score, sub: '-100 (all negative) to +100 (all positive)' },
      { label: 'Positive words', value: pos, sub: `${POSITIVE.length}-word lexicon` },
      { label: 'Negative words', value: neg, sub: `${NEGATIVE.length}-word lexicon` },
      { label: 'Answers about us', value: aboutUs, sub: `of ${runs.length} (sentence names the brand)` },
    ],
    charts: rows.length ? [{ id: 'adj', type: 'bar', title: 'Most used descriptors', labels: rows.slice(0, 12).map((r) => r.word), datasets: [{ label: 'count', data: rows.slice(0, 12).map((r) => r.n) }] }] : [],
    tables: [{ title: 'Descriptors', columns: [{ key: 'word', label: 'Word' }, { key: 'tone', label: 'Tone' }, { key: 'n', label: 'Count', align: 'right' }], rows }],
    source: { name: 'RankHub database (ai_runs) + in-code lexicon', fetchedAt: new Date() },
    computed: `Sentences that contain the brand name are scanned for a fixed lexicon (positive: ${POSITIVE.join(', ')}; negative: ${NEGATIVE.join(', ')}). When no sentence names the brand the whole answer is scanned. Score = (positive - negative) / (positive + negative) x 100. This is a word count, not a model judgement.`,
  };
});

// ---------- Narrative Drivers ----------
registerTool('ai/narrative-drivers', async ({ project }) => {
  if (!project) return noProject();
  const runs = (await loadRuns(project.id)).filter((r) => !r.error);
  if (!runs.length) return noRuns(project);
  const about = runs.filter((r) => r.mentions_brand);
  const tally = (set) => { const m = {}; for (const r of set) for (const d of new Set(r.cited)) { m[d] = m[d] || { domain: d, n: 0, runs: 0 }; m[d].n++; m[d].runs++; } return Object.values(m).sort((a, b) => b.n - a.n); };
  const drivers = tally(about).map((x) => ({ ...x, share: pct(x.runs, about.length), ours: x.domain === project.domain ? 'yes' : '' }));
  const all = tally(runs).map((x) => ({ ...x, share: pct(x.runs, runs.length) }));
  return {
    state: drivers.length || all.length ? 'ok' : 'empty',
    message: drivers.length || all.length ? undefined : 'No cited sources yet. Sources come back when an engine runs with web search (ChatGPT, Gemini, Perplexity).',
    kpis: [
      { label: 'Sources behind brand answers', value: drivers.length, sub: `${about.length} answers name ${project.name}` },
      { label: 'Own domain cited', value: drivers.find((d) => d.ours)?.n || 0, sub: 'times, in brand answers' },
      { label: 'All cited domains', value: all.length, sub: 'across every answer' },
    ],
    tables: [
      { title: 'What the engines cite when they describe you', columns: [{ key: 'domain', label: 'Domain' }, { key: 'n', label: 'Citations', align: 'right' }, { key: 'share', label: 'Share of brand answers %', align: 'right' }, { key: 'ours', label: 'Ours' }], rows: drivers.slice(0, 100), note: drivers.length ? undefined : 'No answer that names the brand carried citations yet.' },
      { title: 'All cited domains', columns: [{ key: 'domain', label: 'Domain' }, { key: 'n', label: 'Citations', align: 'right' }, { key: 'share', label: 'Share of answers %', align: 'right' }], rows: all.slice(0, 100) },
    ],
    source: { name: 'RankHub database (ai_runs cited_domains)', fetchedAt: new Date() },
    computed: 'Cited domains come from the engine annotations (web search) plus any URL written into the answer. A domain counts once per answer. Table 1 restricts to answers that name the brand; table 2 is every answer.',
  };
});

// ---------- Questions ----------
const QWORDS = /^(who|what|which|when|where|why|how|is|are|can|should|does|do|will|would|could|best|top)\b/i;
export function isQuestion(p) { return /\?\s*$/.test(p) || QWORDS.test(String(p).trim()); }

registerTool('ai/questions', async ({ project }) => {
  if (!project) return noProject();
  const prompts = await q('SELECT id, prompt, active FROM ai_prompts WHERE project_id = ? ORDER BY id', [project.id]);
  const runs = (await loadRuns(project.id)).filter((r) => !r.error);
  if (!prompts.length) return noRuns(project);
  const byPrompt = {};
  for (const r of runs) { const x = byPrompt[r.prompt_id] || (byPrompt[r.prompt_id] = { n: 0, b: 0, engines: new Set() }); x.n++; if (r.mentions_brand) x.b++; if (r.mentions_brand) x.engines.add(r.engine); }
  const rows = prompts.filter((p) => isQuestion(p.prompt)).map((p) => { const x = byPrompt[p.id] || { n: 0, b: 0, engines: new Set() }; return { prompt: p.prompt, runs: x.n, share: pct(x.b, x.n), status: !x.n ? 'not run' : x.b ? 'present' : 'missing', engines: [...x.engines].map((e) => ENGINES[e]?.label || e).join(', ') }; });
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'None of your tracked prompts is question-shaped. Add prompts like "Who is the best roofer in Richmond KY?"',
    kpis: [
      { label: 'Question prompts', value: rows.length, sub: `of ${prompts.length} tracked` },
      { label: 'Present', value: rows.filter((r) => r.status === 'present').length, sub: 'brand named in at least one answer' },
      { label: 'Missing', value: rows.filter((r) => r.status === 'missing').length, sub: 'ran, never named' },
    ],
    tables: [{ title: 'Question-shaped prompts', columns: [{ key: 'prompt', label: 'Prompt' }, { key: 'runs', label: 'Answers', align: 'right' }, { key: 'share', label: 'Named %', align: 'right' }, { key: 'status', label: 'Status' }, { key: 'engines', label: 'Named by' }], rows }],
    source: { name: 'RankHub database (ai_prompts + ai_runs)', fetchedAt: new Date() },
    computed: 'A prompt is question-shaped when it ends with "?" or starts with who/what/which/when/where/why/how/is/are/can/should/does/do/will/would/could/best/top. Present = at least one answer names the brand; missing = it ran and never did.',
  };
});

// ---------- Prompt Tracking (custom view) ----------
registerTool('ai/prompt-tracking', async ({ project, req, workspace }) => {
  if (!project) return noProject();
  const prompts = await q('SELECT id, prompt, engines, active, created_at FROM ai_prompts WHERE project_id = ? ORDER BY id', [project.id]);
  // Engine choice for a run (params.engines / engines[]): opt-in engines (Google AI Mode, ChatGPT as users see it) run only
  // when named here. A GET only quotes; the POST action=run queues, and needs confirm=1 like every paid action.
  const query = req?.query || {};
  const asked = pickEngines(query.engines);
  const picked = pickEngines(query.engines, { runnable: true });
  const activeForRun = prompts.filter((p) => p.active);
  const selQuote = asked.engines.length ? quoteRun(activeForRun.length, picked.engines) : null;
  let runFlash;
  let queued = null;
  if (req?.method === 'POST' && String(query.action || '') === 'run') {
    if (asked.rejected.length || (query.engines && !picked.engines.length)) runFlash = `Nothing was queued. Not runnable: ${asked.rejected.concat(asked.engines.filter((k) => !picked.engines.includes(k))).map((k) => `${k} (${ENGINES[k] ? engineStatus()[k].needs || 'not configured' : 'unknown engine'})`).join('; ')}. Valid engines: ${Object.keys(ENGINES).filter((k) => !ENGINES[k].parked).join(', ')}.`;
    else if (query.confirm !== '1') runFlash = 'Tick the confirmation box (confirm=true) to spend the quoted amount.';
    else if (!activeForRun.length) runFlash = 'Add a prompt first; nothing was queued.';
    else {
      const id = await enqueueAiRun({ projectId: project.id, workspaceId: workspace.id, engines: picked.engines });
      queued = { job: id, engines: picked.engines };
      runFlash = `Queued job #${id}${picked.engines.length ? ` on ${picked.engines.map((k) => ENGINES[k].label).join(', ')}` : ''}. Results appear here as the job runs.`;
    }
  }
  const runs = await loadRuns(project.id, { days: 365, limit: 5000 });
  const lastByPrompt = {};
  for (const r of runs) { const k = `${r.prompt_id}:${r.engine}`; if (!lastByPrompt[k]) lastByPrompt[k] = r; }
  const jobs = await q('SELECT id, state, attempts, last_error, updated_at, payload FROM jobs WHERE workspace_id = ? AND type = "ai_run" AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 5', [workspace.id, project.id]);
  const status = engineStatus();
  const rows = prompts.map((p) => {
    const row = { id: p.id, prompt: p.prompt, engines: p.engines, active: p.active ? 'yes' : 'no', question: isQuestion(p.prompt) ? 'yes' : '' };
    for (const k of ENGINE_KEYS) { const r = lastByPrompt[`${p.id}:${k}`]; row[k] = !r ? '—' : r.error ? 'error' : r.mentions_brand ? 'named' : 'absent'; }
    return row;
  });
  const anyEngine = ENGINE_KEYS.some((k) => status[k].ok);
  const activePrompts = prompts.filter((p) => p.active);
  const lines = ENGINE_KEYS.filter((k) => status[k].ok).map((k) => {
    const n = activePrompts.filter((p) => String(p.engines).split(',').includes(k)).length;
    const qu = quoteEngine(k);
    return { engine: ENGINES[k].label, runs: n, per: qu?.per ?? 0, total: Math.round(n * (qu?.per ?? 0) * 10000) / 10000, basis: qu?.basis };
  });
  const defaultQuote = { lines, total: Math.round(lines.reduce((a, l) => a + l.total, 0) * 10000) / 10000, runs: lines.reduce((a, l) => a + l.runs, 0) };
  const quote = selQuote || defaultQuote;
  const needsKeys = ENGINE_KEYS.filter((k) => !status[k].ok).map((k) => ({ engine: ENGINES[k].label, needs: status[k].needs }));
  // Run-form checklist: every engine except the parked one. Opt-in engines start unchecked and show their own per-run price.
  const runChoices = ENGINE_KEYS.filter((k) => !ENGINES[k].parked).map((k) => ({ key: k, label: ENGINES[k].label, optIn: !!ENGINES[k].optIn, ok: !!status[k].ok, per: quoteEngine(k)?.per ?? null, checked: asked.engines.length ? picked.engines.includes(k) : !ENGINES[k].optIn && !!status[k].ok }));
  return {
    flash: runFlash,
    state: prompts.length ? (anyEngine ? 'ok' : 'needs') : 'empty',
    message: prompts.length ? (anyEngine ? undefined : 'Prompts are saved, but no engine can run: add OPENAI_API_KEY, GEMINI_API_KEY or ANTHROPIC_API_KEY, or connect DataForSEO (all four engines).') : 'Add the prompts a customer would type into an AI assistant. Start with 5-10; each run is metered' + priceText(req.auth, ' at about $0.02 per prompt per engine') + '.',
    needs: anyEngine ? undefined : { what: 'an AI engine lane', envVar: 'OPENAI_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY, or DATAFORSEO_LOGIN + DATAFORSEO_PASSWORD' },
    kpis: [
      { label: 'Prompts', value: prompts.length, sub: `${prompts.filter((p) => p.active).length} active` },
      { label: 'Runs (12 mo)', value: runs.length, sub: `${runs.filter((r) => r.error).length} errors` },
      { label: 'Engines ready', value: ENGINE_KEYS.filter((k) => status[k].ok).length, sub: ENGINE_KEYS.filter((k) => status[k].ok).map((k) => ENGINES[k].label).join(', ') || 'none' },
      { label: 'Last job', value: jobs[0]?.state || 'none', sub: jobs[0] ? `#${jobs[0].id}` : 'press Run all' },
    ],
    tables: [{ title: 'Tracked prompts (last answer per engine)', columns: [{ key: 'prompt', label: 'Prompt' }, { key: 'question', label: 'Q?' }, ...ENGINE_KEYS.map((k) => ({ key: k, label: ENGINES[k].label })), { key: 'active', label: 'Active' }], rows }],
    view: 'ai-prompt-tracking',
    extra: { prompts, engines: ENGINES, status, jobs, add: String(req?.query?.add || ''), lastRuns: runs.slice(0, 20), quote, needsKeys, runChoices, selectedEngines: picked.engines, rejectedEngines: asked.rejected, queued },
    source: { name: 'RankHub database (ai_prompts, ai_runs, jobs)', fetchedAt: new Date() },
    computed: `Run all queues an ai_run job: one live call per active prompt x engine (system message: "${'Answer as a neutral, professional assistant...'}"). An engine uses our own provider key when present (OPENAI_API_KEY, GEMINI_API_KEY, ANTHROPIC_API_KEY: cost = tokens x published rate + search-tool fee) and otherwise DataForSEO AI Optimization (billed cost). No key and no DataForSEO means a needs-key card, never a number. Location for web search context: ${locationName(project.location_code)}.`,
  };
});

// ---- r12-seo ----
// BQ-16: AI answer location (not fixed to US) and the Grok adapter state. The location is per project, chosen here by
// POST, applied by the ai_run job to the engines whose DataForSEO endpoint accepts one, and kept on every stored answer
// (ai_runs.location). Choosing a location is free; nothing runs until Run all.
import { getTool as r12GetTool } from './registry.js';
import { AI_COUNTRIES, LOCATION_SUPPORT, aiLocationFor, setAiLocation, locationLabel } from '../jobs/ai_run.js';
import { LOCATIONS as R12_LOCATIONS } from '../data/locations.js';

export function aiLocationChoices(project) {
  const out = [{ country: '', city: null, label: 'Engine default (no location sent)' }, { country: 'US', city: null, label: 'United States (no city)' }];
  for (const l of R12_LOCATIONS.filter((x) => x.type === 'City')) out.push({ country: 'US', city: l.name.split(',')[0], label: `United States, ${l.short}` });
  for (const c of ['CA', 'GB', 'AU', 'IE'].filter((x) => AI_COUNTRIES.includes(x))) out.push({ country: c, city: null, label: `${c} (no city)` });
  void project;
  return out;
}

const r12PromptTracking = r12GetTool('ai/prompt-tracking');
registerTool('ai/prompt-tracking', async (ctx) => {
  const { project, req, workspace, user } = ctx;
  let flash;
  if (project && req?.method === 'POST' && String(req?.query?.action || '') === 'set-location') {
    const r = await setAiLocation(project, workspace.id, { country: req.query.country, city: req.query.city }, user?.id || null);
    flash = r.ok ? `AI answers for ${project.domain}: ${locationLabel(r.location)} from the next run. Answers already stored keep their location.` : r.error;
  }
  const vm = await r12PromptTracking.handler(ctx);
  if (!project || !vm) return vm;
  const cur = await aiLocationFor(project.id);
  const self = `/ai/prompt-tracking?project=${project.id}`;
  const rows = aiLocationChoices(project).map((c) => {
    const active = cur ? c.country === cur.country && (c.city || null) === (cur.city || null) : !c.country;
    return { label: c.label, country: c.country, city: c.city || '', state: active ? 'in use' : '', actions: active ? [] : [{ label: 'use this location', href: self, method: 'post', body: { action: 'set-location', country: c.country, city: c.city || '', project: project.id } }] };
  });
  if (!rows.some((r) => r.state)) rows.unshift({ label: `${locationLabel(cur)} (set by API)`, country: cur?.country || '', city: cur?.city || '', state: 'in use', actions: [] });
  const support = Object.entries(LOCATION_SUPPORT).map(([k, s]) => `${ENGINES[k]?.label || k}: ${s.country ? (s.city ? 'country + city' : 'country only') : 'no location'}`).join('; ');
  vm.tables = [...(vm.tables || []), {
    title: `AI answer location: ${locationLabel(cur)}`,
    columns: [{ key: 'label', label: 'Location' }, { key: 'country', label: 'Country' }, { key: 'city', label: 'City' }, { key: 'state', label: 'Status', kind: 'chip' }, { key: 'actions', label: '', kind: 'actions' }],
    rows,
    note: `Applied where the engine accepts it (${support}). The direct provider keys send no location. Any of ${AI_COUNTRIES.length} countries can be set through POST action=set-location&country=XX&city=Name.`,
  }];
  const byLoc = await q('SELECT COALESCE(location, "") AS location, engine, COUNT(*) AS n, MAX(run_at) AS last FROM ai_runs WHERE project_id = ? AND error IS NULL GROUP BY COALESCE(location, ""), engine ORDER BY last DESC LIMIT 50', [project.id]);
  if (byLoc.length) vm.tables.push({ title: 'Stored answers by location', columns: [{ key: 'location', label: 'Asked from' }, { key: 'engine', label: 'Engine' }, { key: 'n', label: 'Answers', align: 'right', kind: 'int' }, { key: 'last', label: 'Latest', kind: 'datetime' }], rows: byLoc.map((r) => ({ location: r.location || 'not recorded (engine or lane takes no location, or asked before locations were stored)', engine: ENGINES[r.engine]?.label || r.engine, n: Number(r.n), last: r.last })) });
  vm.extra = { ...(vm.extra || {}), aiLocation: cur };
  if (flash) vm.flash = flash;
  vm.computed = `${vm.computed || ''} AI answer location: ${locationLabel(cur)} (per project; stored answers keep the location they were asked from). Grok: adapter listed, not configured (no xAI key exists; parked as XAI_API_KEY), so it is never queued and never called.`.trim();
  return vm;
});
