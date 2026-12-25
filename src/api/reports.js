// Report catalog: a Semrush-style discovery layer over every RankHub tool (api-parity batch 1, 2026-10-02).
//   discovery          GET  /api/v1/catalog[?toolkit=seo]          -> reports in a toolkit (name, description, usage, cost)
//   get_report_schema  GET  /api/v1/catalog/:report/schema         -> params (JSON schema), output tables/columns, cost
//   execute_report     POST /api/v1/catalog/:report/execute        -> the data, with source, fetched_at and spend
// A report is a named view of one ia.js tool (optionally one tab of it). Native names are the tool keys
// ("seo/domain-overview"); alias catalogs (Semrush names, batch 2) register more names onto the same tools.
// Spend rules are the tool runner's (src/api/tools.js): without "run": true nothing is bought; "dry_run": true
// returns the zero-spend quote (cached data + every paid call that would run, with its estimate). A run goes
// through the DataForSEO client's plan caps; "max_cost_usd" refuses a run whose estimate is higher.
import { TOOLKITS } from '../ia.js';
import { catalog } from '../tools/playbook.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { toolList as liveToolList, runTool } from './tools.js';
import { SEMRUSH_REPORTS, SEMRUSH_TOOLKITS, mapSemrushParams } from './semrush-reports.js';

// The tool list is static once the app has booted (ia.js + the handler registry); built once, on first use.
let _tools = null;
const toolList = () => (_tools ||= liveToolList());

const DEFAULT_PRICE = 0.05; // the client's fallback when an endpoint has no estimate

// DataForSEO endpoints each paid tool can call on one Run (its default tab). Used for the static estimate;
// the dry-run quote is the authoritative per-call list. Sources: the E/ENDPOINTS tables in src/tools/*.js.
export const TOOL_ENDPOINTS = {
  'seo/domain-overview': ['dataforseo_labs/google/domain_rank_overview/live', 'dataforseo_labs/google/ranked_keywords/live', 'dataforseo_labs/google/competitors_domain/live', 'dataforseo_labs/google/historical_rank_overview/live', 'backlinks/summary/live'],
  'seo/organic-rankings': ['dataforseo_labs/google/ranked_keywords/live', 'dataforseo_labs/google/domain_rank_overview/live'],
  'seo/top-pages': ['dataforseo_labs/google/relevant_pages/live', 'backlinks/bulk_referring_domains/live'],
  'seo/compare-domains': ['dataforseo_labs/google/domain_rank_overview/live', 'backlinks/bulk_ranks/live', 'backlinks/bulk_referring_domains/live'],
  'seo/keyword-gap': ['dataforseo_labs/google/domain_intersection/live'],
  'seo/backlink-gap': ['backlinks/domain_intersection/live'],
  'seo/page-gap': ['dataforseo_labs/google/page_intersection/live'],
  'seo/content-discovery': ['content_analysis/search/live'],
  'seo/keyword-overview': ['dataforseo_labs/google/keyword_overview/live', 'serp/google/organic/live/advanced'],
  'seo/keyword-magic-tool': ['dataforseo_labs/google/keyword_suggestions/live', 'dataforseo_labs/google/keyword_ideas/live', 'dataforseo_labs/google/related_keywords/live'],
  'seo/local-volume': ['keywords_data/google_ads/search_volume/live'],
  'seo/writing-assistant': ['serp/google/organic/live/advanced'],
  'seo/topic-research': ['dataforseo_labs/google/keyword_ideas/live', 'serp/google/organic/live/regular'],
  'seo/backlinks': ['backlinks/summary/live', 'backlinks/backlinks/live', 'backlinks/anchors/live', 'backlinks/timeseries_new_lost_summary/live', 'backlinks/history/live'],
  'seo/referring-domains': ['backlinks/referring_domains/live', 'backlinks/timeseries_new_lost_summary/live'],
  'seo/backlink-audit': ['backlinks/summary/live', 'backlinks/backlinks/live'],
  'seo/on-page-checker': ['serp/google/organic/live/advanced'],
  'seo/serp-checker': ['serp/google/organic/live/advanced'],
  'seo/rank-checker': ['serp/google/organic/live/advanced'],
  'ai/prompt-research': ['ai_optimization/ai_keyword_data/keywords_search_volume/live'],
  'traffic/overview': ['dataforseo_labs/google/bulk_traffic_estimation/live'],
  'traffic/market-overview': ['dataforseo_labs/google/competitors_domain/live', 'dataforseo_labs/google/bulk_traffic_estimation/live'],
  'traffic/top-pages': ['dataforseo_labs/google/relevant_pages/live'],
  'traffic/subfolders-subdomains': ['dataforseo_labs/google/subdomains/live'],
  'traffic/bulk-analysis': ['dataforseo_labs/google/bulk_traffic_estimation/live'],
  'traffic/trending-websites': ['dataforseo_labs/google/competitors_domain/live'],
  'local/listings': ['serp/google/organic/live/regular', 'business_data/google/my_business_info/live'],
  'local/reviews': ['business_data/google/reviews/task_post'],
  'local/gbp-optimization': ['business_data/google/my_business_info/live', 'business_data/google/questions_and_answers/live', 'business_data/google/my_business_updates/task_post'],
  'local/gbp-audit': ['business_data/google/my_business_info/live'],
  'local/gbp-optimizer': ['serp/google/maps/live/advanced', 'business_data/business_listings/search/live', 'business_data/google/my_business_info/live'],
  'local/map-rank': ['serp/google/maps/live/advanced'],
  'ads/advertising-research': ['dataforseo_labs/google/ranked_keywords/live', 'serp/google/organic/live/advanced'],
  'ads/pla-research': ['merchant/google/products/task_post'],
  'content/topic-finder': ['serp/google/organic/live/advanced'],
  'content/brief-generator': ['dataforseo_labs/google/keyword_ideas/live', 'serp/google/organic/live/advanced'],
  'pr/media-monitoring': ['serp/google/news/live/advanced'],
};

export const price = (endpoint) => PRICE_ESTIMATE[endpoint] ?? DEFAULT_PRICE;

/** Static cost estimate for one tool Run: { class, estimate_usd, endpoints[], note }. */
export function costOf(toolKey, { endpoints, cls, note } = {}) {
  const pb = PLAYBOOK()[toolKey] || {};
  const costClass = cls || pb.cost_class || 'unknown';
  const eps = endpoints || TOOL_ENDPOINTS[toolKey] || [];
  const paid = !['free', 'ga4', 'none'].includes(costClass);
  const estimate = paid ? Math.round(eps.reduce((s, e) => s + price(e), 0) * 1000) / 1000 : 0;
  return {
    class: costClass,
    estimate_usd: estimate,
    per: paid ? 'one Run of the default view (cache misses only; cached data is free)' : 'free',
    endpoints: eps.map((e) => ({ endpoint: e, estimate_usd: price(e) })),
    note: note || pb.cost_note || (costClass === 'claude' ? 'Claude API tokens on Run.' : costClass === 'ga4' ? 'GA4/GSC, free, own sites only.' : undefined),
    quote: 'execute_report with "dry_run": true lists the exact paid calls this request would make, without spending.',
  };
}

let _pb = null;
function PLAYBOOK() {
  if (!_pb) _pb = Object.fromEntries(catalog().map((c) => [c.key, { ...(c.playbook || {}), read_fields: c.playbook?.agent?.read_fields || null, usage: c.playbook?.question || null }]));
  return _pb;
}

// ---------------------------------------------------------------- registry
export const REPORT_STATUSES = ['available', 'partial', 'not_available'];
const PARTIAL_NATIVE = {
  'social/tracker': 'Compares saved YouTube channel trends. Meta competitor metrics are unavailable.',
  'pr/contact-search': 'Searches only existing media lists in this project. An external media directory is unavailable.',
};
const reports = new Map(); // name -> report definition
const catalogs = new Map(); // catalog key -> { key, title, description, toolkits[] }

/**
 * Registers a report. def: { name, tool, tab?, catalog, toolkit, title, description, usage, params?, defaults?,
 *   status ('available'|'partial'|'not_available'), cost?, output?, vendor?, columns? (vendor code -> regex), table? (regex) }
 */
export function registerReport(def) {
  if (!def.name) throw new Error('report needs a name');
  reports.set(def.name, def);
  return def;
}
export function registerCatalog(c) {
  catalogs.set(c.key, c);
}
export function getReport(name) {
  return reports.get(String(name || '').trim()) || null;
}

function nativeCatalog() {
  if (reports.size && [...reports.values()].some((r) => r.catalog === 'rankhub')) return;
  const pb = PLAYBOOK();
  for (const t of toolList()) {
    const partial = PARTIAL_NATIVE[t.key];
    const unavailable = t.source === 'not available' || pb[t.key]?.cost_class === 'none';
    registerReport({
      name: t.key,
      catalog: 'rankhub',
      toolkit: t.toolkit,
      tool: t.key,
      title: t.title,
      description: t.description,
      usage: pb[t.key]?.usage || null,
      status: partial ? 'partial' : unavailable ? 'not_available' : 'available',
      reason: partial || (unavailable ? t.description : undefined),
      source: t.source,
    });
  }
  registerCatalog({ key: 'rankhub', title: 'RankHub tools', description: 'Every RankHub tool page as a report. Names are toolkit/slug.', toolkits: TOOLKITS.map((t) => t.key) });
}

// Semrush report names (batch 2): aliases onto the same tools, in catalog "semrush", toolkits named like the
// Semrush MCP discovery tools (domain_overview, organic_research, keyword_research, backlinks_research, ...).
function semrushCatalog() {
  if (catalogs.has('semrush')) return;
  for (const d of SEMRUSH_REPORTS) {
    const t = d.tool ? toolList().find((x) => x.key === d.tool) : null;
    registerReport({
      ...d,
      catalog: 'semrush',
      vendor: 'semrush',
      title: d.title || d.name,
      description: d.description || (t ? `${t.title}: ${t.description}` : d.reason),
      usage: d.status === 'partial' ? `Partial match: ${d.reason}` : d.status === 'not_available' ? d.reason : undefined,
      required: d.required || [],
      mapParams: (p) => mapSemrushParams(d, p),
    });
  }
  registerCatalog({ key: 'semrush', title: 'Semrush report names', description: 'Semrush Analytics/Trends/Projects report names mapped onto RankHub tools. Column codes (Ph, Po, Nq, ...) are mapped where our data has them; reports we cannot honestly serve answer not_available. Map: docs/api-parity/semrush-map.tsv.', toolkits: Object.keys(SEMRUSH_TOOLKITS), toolkit_descriptions: SEMRUSH_TOOLKITS });
}

/** Ensures the native catalog plus the alias catalogs are loaded. */
export function ensureCatalog() {
  nativeCatalog();
  semrushCatalog();
}

function toolOf(report) {
  return toolList().find((t) => t.key === report.tool) || null;
}

// A gap can point at a tool which documents the same limitation. Only suggest
// reports with a usable data source, and keep partial coverage explicit.
function alternative(r) {
  const match = r.closest && getReport(r.closest);
  if (!match || match === r || match.status === 'not_available') return {};
  return { closest: match.name, closest_status: match.status || 'available' };
}

/** Discovery row for one report. */
export function summaryOf(r) {
  const cost = r.cost || costOf(r.tool);
  return {
    name: r.name,
    catalog: r.catalog,
    toolkit: r.toolkit,
    title: r.title,
    description: r.description,
    usage: r.usage || undefined,
    status: r.status || 'available',
    reason: r.reason || undefined,
    ...alternative(r),
    rankhub_tool: r.tool || null,
    tab: r.tab || undefined,
    cost_class: cost.class,
    estimate_usd: cost.estimate_usd,
  };
}

/** Discovery: reports of a catalog and/or toolkit. */
export function listReports({ catalog: cat, toolkit, status } = {}) {
  ensureCatalog();
  let list = [...reports.values()];
  if (cat) list = list.filter((r) => r.catalog === cat);
  if (toolkit) list = list.filter((r) => r.toolkit === toolkit);
  if (status) list = list.filter((r) => (r.status || 'available') === status);
  return {
    catalogs: [...catalogs.values()],
    count: list.length,
    reports: list.map(summaryOf),
    next: 'Check status and reason first. Use get_report_schema(report) for parameters and output. Unavailable reports return no data.',
  };
}

const GATE_PARAMS = {
  run: { type: 'boolean', description: 'Allow paid calls for this request (plan caps apply). Default false: cached data only, nothing is bought.' },
  dry_run: { type: 'boolean', description: 'Zero-spend quote: returns cached data plus every paid call the run would make, with its estimate. Ignores run.' },
  max_cost_usd: { type: 'number', description: 'Refuse the run if the static estimate is higher than this.' },
  confirm: { type: 'boolean', description: 'The consent tick box some runs require. Never implied.' },
  display_limit: { type: 'integer', description: 'Rows kept per table in the reply (default 50, max 500).' },
};

/** get_report_schema(report) */
export function reportSchema(name) {
  ensureCatalog();
  const r = getReport(name);
  if (!r) return null;
  const t = r.tool ? toolOf(r) : null;
  const pb = PLAYBOOK()[r.tool] || {};
  const props = { ...(t && !r.standaloneParams ? t.input_schema.properties : {}), ...(r.params || {}) };
  for (const k of ['run', 'confirm', 'action']) delete props[k];
  return {
    ...summaryOf(r),
    vendor: r.vendor || undefined,
    params: { type: 'object', properties: { ...props, ...GATE_PARAMS }, required: r.required || [], additionalProperties: false },
    defaults: r.defaults || undefined,
    output: r.output || {
      kpis: pb.read_fields?.kpis || undefined,
      tables: pb.read_fields?.tables || undefined,
      columns: pb.read_fields?.columns || undefined,
      note: 'The reply is the tool view model: kpis[], tables[{title, columns[{key,label}], rows[]}], charts[], source {name, fetched_at, cost_usd, cached}, spend.',
    },
    vendor_columns: r.columns ? Object.keys(r.columns) : r.kpis ? Object.keys(r.kpis) : undefined,
    cost: r.cost || costOf(r.tool),
    not_available: r.status === 'not_available' ? (r.reason || 'RankHub has no honest data source for this report.') : undefined,
  };
}

function trimTables(body, limit) {
  if (!body || !Array.isArray(body.tables)) return body;
  return { ...body, tables: body.tables.map((t) => (Array.isArray(t.rows) && t.rows.length > limit ? { ...t, rows: t.rows.slice(0, limit), rows_total: t.rows.length } : t)) };
}

/** Vendor-shaped rows: picks the table, maps vendor column codes to our columns by key/label regex. */
export function vendorRows(report, body) {
  if (report.kpis && body) {
    const kpis = Array.isArray(body.kpis) ? body.kpis : [];
    const row = {};
    const missing = [];
    const columns = [];
    for (const [code, spec] of Object.entries(report.kpis)) {
      const k = kpis.find((x) => spec.match.test(String(x.label || '')));
      if (k && k.value != null && k.value !== '—') { row[spec.name] = k.value; columns.push({ code, name: spec.name, from: `kpi:${k.label}` }); } else missing.push(`${code} (${spec.name})`);
    }
    return { table: 'kpis', columns, rows: columns.length ? [row] : [], columns_not_available: missing.length ? missing : undefined };
  }
  if (!report.columns || !body) return undefined;
  const tables = (Array.isArray(body.tables) ? body.tables : []).filter((t) => Array.isArray(t.rows));
  const table = (report.table && tables.find((t) => report.table.test(t.title || ''))) || tables.find((t) => t.rows.length) || tables[0];
  if (!table) return { table: null, columns: [], rows: [], note: body.state === 'spend_gate' ? 'No cached data: run=true buys it (see quote).' : 'This view returned no table.' };
  const cols = (table.columns || []).map((c) => (typeof c === 'string' ? { key: c, label: c } : c));
  const map = {};
  const missing = [];
  for (const [code, spec] of Object.entries(report.columns)) {
    const rx = spec.match;
    const col = cols.find((c) => rx.test(c.key || '')) || cols.find((c) => rx.test(c.label || ''));
    if (col) map[code] = { key: col.key, name: spec.name };
    else missing.push(`${code} (${spec.name})`);
  }
  const plain = (v) => (v && typeof v === 'object' ? (v.text ?? v.label ?? v.value ?? JSON.stringify(v)) : v);
  return {
    table: table.title || null,
    columns: Object.entries(map).map(([code, m]) => ({ code, name: m.name, from: m.key })),
    rows: table.rows.map((row) => Object.fromEntries(Object.entries(map).map(([, m]) => [m.name, plain(row[m.key])]))),
    columns_not_available: missing.length ? missing : undefined,
  };
}

/** execute_report(report, params). Returns { status, body }. */
export async function executeReport({ auth, name, params = {}, log }) {
  ensureCatalog();
  const r = getReport(name);
  if (!r) return { status: 404, body: { error: 'unknown_report', message: `No report ${name}. GET /api/v1/catalog lists them.` } };
  if (r.status === 'not_available') {
    return { status: 422, body: { error: 'not_available', report: r.name, message: r.reason || 'RankHub has no honest data source for this report, so it returns no data rather than an estimate.', ...alternative(r) } };
  }
  const { run, dry_run: dryRun, max_cost_usd: maxCost, display_limit: displayLimit, confirm, ...rest } = params || {};
  const cost = r.cost || costOf(r.tool);
  const invalid = r.validate?.(rest);
  if (invalid) return {status:400,body:{error:'invalid_parameters',report:r.name,message:invalid}};
  const wantRun = !r.readOnly && run === true && dryRun !== true;
  if (wantRun && maxCost != null && Number.isFinite(Number(maxCost)) && cost.estimate_usd > Number(maxCost)) {
    return { status: 409, body: { error: 'over_budget', report: r.name, estimate_usd: cost.estimate_usd, max_cost_usd: Number(maxCost), message: 'The estimate is above max_cost_usd. Raise it, or use dry_run to see the exact calls.' } };
  }
  const args = { ...(r.defaults || {}), ...(typeof r.mapParams === 'function' ? r.mapParams(rest) : rest) };
  if (r.tab && !args.tab) args.tab = r.tab;
  if (wantRun) { args.run = true; if (r.action && !args.action) args.action = r.action; if (confirm === true) args.confirm = true; }
  const [toolkit, slug] = r.tool.split('/');
  const res = await runTool({ auth, toolkit, slug, args, log });
  if (res.status !== 200) return res;
  const limit = Math.max(1, Math.min(500, Number(displayLimit) || 50));
  const body = trimTables(res.body, limit);
  const blocked = body.spend?.blocked || [];
  const quote = {
    paid_calls: blocked,
    estimate_usd: Math.round(blocked.reduce((s, b) => s + (Number(b.estimate_usd) || 0), 0) * 1000) / 1000,
    static_estimate_usd: cost.estimate_usd,
    note: blocked.length ? 'Cache misses that a run would buy. A handler that stops at its first miss can hide later calls, so static_estimate_usd is the upper reference.' : 'Everything this view needs is cached or free.',
  };
  return {
    status: 200,
    body: {
      report: r.name,
      catalog: r.catalog,
      rankhub_tool: r.tool,
      status: r.status || 'available',
      mode: dryRun === true ? 'dry_run' : wantRun ? 'run' : 'cached',
      ...(r.columns || r.kpis ? { data: vendorRows(r, body) } : {}),
      result: body,
      cost,
      quote: dryRun === true || !wantRun ? quote : undefined,
      partial_note: r.status === 'partial' ? (r.reason || 'Partial match: see the parity map docs/api-parity/semrush-map.tsv.') : undefined,
    },
  };
}
