// SEO toolkit handlers. Phase B: Labs / Backlinks / SERP backed tools plus our own
// engines (difficulty, authority, text). Phase C owns site-audit, position-tracking,
// sensor, authority-score and on-page-checker in seo-engines.js.
//
// Cost policy (every handler follows it):
//   - the page's PRIMARY call runs whenever its input is present (the cheapest call
//     that gives the page a reason to exist; cached 7 days for Labs/Backlinks, 1 day
//     for live SERP);
//   - SECONDARY calls run only when input.run is true (the Run button); on a plain
//     page load we PEEK the cache for them and show whatever is still fresh, at $0.
//   - DataForSEO Labs only knows Country locations (dataforseo_labs/locations_and_languages:
//     location_type = Country), so city/state codes map to their country for Labs and
//     stay as-is for live SERP calls.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { monthSpend } from '../plans.js';
import { config } from '../config.js';
import { cacheKey, extractResult, DataForSeoError } from '../data/dataforseo.js';
import { locationName, locationByCode, DEFAULT_LOCATION, LANGUAGE } from '../data/locations.js';
import * as difficulty from '../engines/difficulty.js';
import * as authorityEngine from '../engines/authority.js';
import * as text from '../engines/text.js';
import * as kwEngine from '../engines/keywords.js';
import { mindMapSvg } from '../util/mindmap.js';
import * as google from '../integrations/google.js';
import * as actuals from '../engines/ga4-actuals.js';
import { priceHint, showPrices } from '../simple/prices.js';

export const LABS_TTL = 7;
const BL_TTL = 7;
const SERP_TTL = 1;

export const E = {
  rankOverview: 'dataforseo_labs/google/domain_rank_overview/live',
  ranked: 'dataforseo_labs/google/ranked_keywords/live',
  competitors: 'dataforseo_labs/google/competitors_domain/live',
  kwIntersection: 'dataforseo_labs/google/domain_intersection/live',
  pages: 'dataforseo_labs/google/relevant_pages/live',
  kwOverview: 'dataforseo_labs/google/keyword_overview/live',
  ideas: 'dataforseo_labs/google/keyword_ideas/live',
  suggestions: 'dataforseo_labs/google/keyword_suggestions/live',
  related: 'dataforseo_labs/google/related_keywords/live',
  history: 'dataforseo_labs/google/historical_rank_overview/live',
  blSummary: 'backlinks/summary/live',
  blList: 'backlinks/backlinks/live',
  blDomains: 'backlinks/referring_domains/live',
  blAnchors: 'backlinks/anchors/live',
  blIntersection: 'backlinks/domain_intersection/live',
  blBulkRanks: 'backlinks/bulk_ranks/live',
  blBulkRefDomains: 'backlinks/bulk_referring_domains/live',
  blNewLost: 'backlinks/timeseries_new_lost_summary/live',
  serp: 'serp/google/organic/live/regular',
};

// ---------- helpers ----------
export function labsLocation(code) {
  const l = locationByCode(code);
  return l && l.type === 'Country' ? l.code : DEFAULT_LOCATION;
}

export function cleanDomain(d) {
  return String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
}

// Read the cache without ever calling the API. Mirrors call()'s key so a Run-fetched
// response is found on the next plain page load. allowStale: also return a row past its TTL (marked stale), the
// way call() serves stale rows in cacheOnly mode, for read-only summaries that must not say "not fetched".
export async function peek(endpoint, task, { allowStale = false } = {}) {
  const key = cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task);
  const hit = await one('SELECT response, fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
  if (!hit) return null;
  const ageDays = (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000;
  if (ageDays > hit.ttl_days && !allowStale) return null;
  const raw = JSON.parse(hit.response);
  return { result: extractResult(raw), cost: 0, cached: true, stale: ageDays > hit.ttl_days, fetchedAt: new Date(hit.fetched_at), task, raw, peeked: true };
}

export async function pull(dfs, endpoint, task, { ttlDays = LABS_TTL, run = true } = {}) {
  if (run) return dfs.call(endpoint, task, { ttlDays });
  return peek(endpoint, task);
}

export const first = (r) => r?.result?.[0] || null;
export const items = (r) => first(r)?.items || [];
export const r0 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v)));
export const r2 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const pct = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
const day = (d) => new Date(d).toISOString().slice(0, 10);
const monthsAgo = (n) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n, 1); return day(d); };
const nowIso = () => new Date();

export function sourceOf(name, calls) {
  const done = calls.filter(Boolean);
  return {
    name,
    fetchedAt: done.length ? new Date(Math.max(...done.map((c) => new Date(c.fetchedAt).getTime()))) : nowIso(),
    cost: r2(done.reduce((n, c) => n + (Number(c.cost) || 0), 0)) ?? 0,
    cached: done.length > 0 && done.every((c) => c.cached),
  };
}

const RUN_NOTE = 'Press Run to fetch this block (it costs a paid call). Anything fetched in the last 7 days shows here at no cost.';

// Every DataForSEO failure becomes an honest page state instead of a 500.
export function guard(fn) {
  return async (ctx) => {
    try {
      const vm = await fn(ctx);
      if (vm && !vm.computed) vm.computed = 'No data call was made for this state. Figures on this page come only from DataForSEO responses or RankHub tables; nothing is estimated locally.';
      return vm;
    } catch (e) {
      if (e instanceof DataForSeoError || e?.code === 'needs_credentials' || e?.code === 'cap_reached') {
        if (e.code === 'needs_credentials') {
          return {
            state: 'needs',
            message: 'This page is fed by DataForSEO and no credentials are configured.',
            needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD', how: 'Set both in the environment and restart the app. Nothing on this page is estimated locally.' },
            computed: 'No call was made. Figures appear only after a real DataForSEO response; none are invented.',
          };
        }
        if (e.code === 'needs_run') return { state: 'empty', message: e.message, computed: 'Nothing was fetched: this page was opened without Run, so it reads the cache only (D-402). Press Run to buy the call; the price is in the message.' };
        if (e.code === 'cap_reached') return { state: 'error', message: e.message, actions: [{ label: 'Plan & usage', href: '/settings/plan' }] };
        return { state: 'error', message: `DataForSEO: ${e.message}` };
      }
      throw e;
    }
  };
}

// Position buckets from a Labs metrics object (organic/paid). Compressed for charts.
const BUCKETS = [
  ['Top 3', (m) => (m.pos_1 || 0) + (m.pos_2_3 || 0)],
  ['4-10', (m) => m.pos_4_10 || 0],
  ['11-20', (m) => m.pos_11_20 || 0],
  ['21-50', (m) => (m.pos_21_30 || 0) + (m.pos_31_40 || 0) + (m.pos_41_50 || 0)],
  ['51-100', (m) => (m.pos_51_60 || 0) + (m.pos_61_70 || 0) + (m.pos_71_80 || 0) + (m.pos_81_90 || 0) + (m.pos_91_100 || 0)],
];
function bucketRows(metrics) {
  const o = metrics?.organic || {};
  const p = metrics?.paid || {};
  return BUCKETS.map(([bucket, f]) => ({ bucket, organic: f(o), paid: f(p) }));
}
function distributionChart(id, metrics, title = 'Organic positions') {
  const rows = bucketRows(metrics);
  return { id, type: 'bar', title, labels: rows.map((r) => r.bucket), datasets: [{ label: 'Organic keywords', data: rows.map((r) => r.organic) }], note: 'Number of keywords the domain holds in each position range (DataForSEO Labs, weekly refresh).' };
}
const top10 = (m) => (m ? (m.pos_1 || 0) + (m.pos_2_3 || 0) + (m.pos_4_10 || 0) : null);
const top3 = (m) => (m ? (m.pos_1 || 0) + (m.pos_2_3 || 0) : null);

// One row per Labs keyword item (keyword_overview / ideas / suggestions / intersection keyword_data).
export function kwRow(kd) {
  const ki = kd?.keyword_info || {};
  const d = difficulty.fromLabsItem(kd);
  const feats = (kd?.serp_info?.serp_item_types || []).filter((t) => t !== 'organic');
  return {
    keyword: kd?.keyword,
    intent: kd?.search_intent_info?.main_intent || null,
    volume: ki.search_volume ?? null,
    kd: d.kd,
    kdMethod: d.method,
    cpc: r2(ki.cpc),
    competition: ki.competition_level || null,
    trend: ki.search_volume_trend?.yearly ?? null,
    features: feats.length,
    featureList: feats.join(', '),
    question: text.isQuestion(kd?.keyword) ? 'yes' : '',
  };
}
export const KW_COLS = [
  { key: 'keyword', label: 'Keyword' },
  { key: 'intent', label: 'Intent' },
  { key: 'volume', label: 'Volume', align: 'right', kind: 'int' },
  { key: 'kd', label: 'KD', align: 'right' },
  { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' },
  { key: 'competition', label: 'Paid comp.' },
  { key: 'features', label: 'SERP features', align: 'right' },
  { key: 'trend', label: 'Trend (yr %)', align: 'right' },
];
export function kdMethodNote(rows) {
  const n = rows.length;
  const ours = rows.filter((r) => r.kdMethod === 'rankhub').length;
  const dfs = rows.filter((r) => r.kdMethod === 'dataforseo').length;
  const weights = Object.entries(difficulty.WEIGHTS).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`).join(', ');
  return `KD: ${ours} of ${n} keywords use the RankHub formula over the top-10 backlink averages (weights ${weights}), ${dfs} fall back to DataForSEO's keyword_difficulty, ${n - ours - dfs} have no difficulty data.`;
}
export function avg(arr) {
  const a = arr.filter((v) => v != null && !Number.isNaN(v));
  return a.length ? a.reduce((n, v) => n + v, 0) / a.length : null;
}

const CTR = (p) => (p == null || p < 1 ? 0 : p === 1 ? 0.28 : p === 2 ? 0.15 : p === 3 ? 0.11 : p === 4 ? 0.08 : p === 5 ? 0.07 : p === 6 ? 0.05 : p === 7 ? 0.04 : p <= 9 ? 0.03 : p === 10 ? 0.02 : p <= 20 ? 0.01 : 0);

// ---------- Dashboard ----------
registerTool('seo/dashboard', async ({ req, workspace, project, plan, dfs }) => {
  const prices = showPrices(req?.auth);
  if (!project) {
    return { state: 'empty', message: 'Create a project to start. A project is one domain plus the locations you care about.', actions: [{ label: 'New project', href: '/projects/new' }] };
  }
  const kw = await one('SELECT COUNT(*) AS n, AVG(difficulty) AS kd FROM keywords WHERE project_id = ?', [project.id]);
  const spent = await monthSpend(workspace.id);
  const jobs = await q('SELECT type, state, COUNT(*) AS n FROM jobs WHERE workspace_id = ? GROUP BY type, state ORDER BY type', [workspace.id]);
  const byEndpoint = await q('SELECT endpoint, COUNT(*) AS calls, SUM(cached) AS cached, SUM(cost_usd) AS cost FROM usage_ledger WHERE workspace_id = ? AND ts >= DATE_FORMAT(UTC_TIMESTAMP(), "%Y-%m-01") GROUP BY endpoint ORDER BY cost DESC LIMIT 10', [workspace.id]);
  const lastAudit = await one('SELECT id, state, health_score, finished_at FROM crawls WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  // Latest rank run (phase C writes rank_runs); visibility uses the CTR curve below.
  const ranks = await q('SELECT position FROM rank_runs WHERE project_id = ? AND run_date = (SELECT MAX(run_date) FROM rank_runs WHERE project_id = ?)', [project.id, project.id]).catch(() => []);
  const visibility = ranks.length ? Math.round((ranks.reduce((n, r) => n + CTR(r.position), 0) / ranks.length) * 1000) / 10 : null;

  // Cheapest Labs call for the project domain, cached a week. Optional: the dashboard
  // stays useful without it.
  let labs = null;
  let labsNote = '';
  try {
    labs = await pull(dfs, E.rankOverview, { target: project.domain, location_code: labsLocation(project.location_code), language_code: LANGUAGE }, { ttlDays: LABS_TTL, run: true });
  } catch (e) {
    labsNote = e?.code === 'needs_credentials' ? 'DataForSEO is not configured, so organic footprint figures are blank.' : `DataForSEO: ${e.message}`;
  }
  const m = items(labs)[0]?.metrics || null;
  const kpis = [
    { label: 'Tracked keywords', value: Number(kw.n), sub: `${locationName(project.location_code)} · ${plan.keywords === Infinity ? 'no cap' : `cap ${plan.keywords}`}` },
    { label: 'Organic keywords', value: m ? m.organic?.count ?? null : null, sub: m ? `${labsLocation(project.location_code) === 2840 ? 'US' : 'national'} index · top 10: ${top10(m.organic) ?? '—'}` : labsNote || 'no Labs data yet' },
    { label: 'Est. organic traffic', value: m ? r0(m.organic?.etv) : null, sub: m ? `traffic cost $${r0(m.organic?.estimated_paid_traffic_cost) ?? '—'}/mo` : 'monthly visits, Labs estimate' },
    { label: 'Visibility', value: visibility == null ? '—' : `${visibility}%`, sub: ranks.length ? `${ranks.length} keywords in the last rank run` : 'needs the first rank run' },
    { label: 'Site audit', value: lastAudit ? (lastAudit.health_score != null ? `${lastAudit.health_score}%` : lastAudit.state) : 'not run', sub: lastAudit ? `crawl #${lastAudit.id}` : 'Run one from Site Audit' },
    // Our own data spend is a price: Advanced mode or the owner only (src/simple/prices.js).
    ...(prices ? [{ label: 'Data spend (month)', value: `$${spent.toFixed(4)}`, sub: plan.dataUsdPerMonth === Infinity ? 'internal: no cap' : `cap $${plan.dataUsdPerMonth}`, internal: true }] : []),
  ];
  const charts = m ? [distributionChart('dash-dist', m, 'Organic positions (project domain)')] : [];
  // E136 traffic widget: real organic sessions from GA4 beside the Labs estimate, when this project's property is picked ($0).
  let ga4Note = '';
  const ready = await actuals.readiness(workspace, project);
  if (ready.ga4) {
    const range = google.rangeFor('30d');
    const org = await actuals.ga4OrganicByPage(workspace, project, range);
    if (org.map) {
      const band = m ? actuals.errorBand(m.organic?.etv ?? null, org.sessions, range.days) : null;
      kpis.splice(3, 0, { label: 'Organic sessions (GA4)', value: org.sessions, sub: band && band.ratio != null ? `last 30 days · Labs estimate ${actuals.fmtRatio(band)} of actual` : `last 30 days · property ${org.propertyId}` });
      ga4Note = ` Organic sessions (GA4): sessions with sessionDefaultChannelGroup = Organic Search for property ${org.propertyId}, last 30 days; the ratio is the Labs estimate / those sessions scaled to 30 days.`;
    } else {
      kpis.splice(3, 0, { label: 'Organic sessions (GA4)', value: '—', sub: `GA4 error: ${String(org.error || '').slice(0, 80)}` });
    }
  }
  return {
    state: 'ok',
    kpis,
    charts,
    tables: [
      {
        title: 'Data spend by endpoint (this month)',
        internal: true, // workspace spend: never on a report, share link or export (BUG-007, src/simple/prices.js stripInternal)
        columns: [{ key: 'endpoint', label: 'Endpoint' }, { key: 'calls', label: 'Calls', align: 'right' }, { key: 'cached', label: 'From cache', align: 'right' }, ...(prices ? [{ key: 'cost', label: 'Cost', align: 'right', kind: 'usd' }] : [])],
        rows: byEndpoint.map((r) => ({ endpoint: r.endpoint, calls: Number(r.calls), cached: Number(r.cached), ...(prices ? { cost: Number(r.cost) } : {}) })),
        note: byEndpoint.length ? undefined : 'No DataForSEO calls this month.',
      },
      {
        title: 'Background jobs',
        internal: true, // workspace operations, not client data (BUG-007)
        columns: [{ key: 'type', label: 'Job' }, { key: 'state', label: 'State' }, { key: 'n', label: 'Count', align: 'right' }],
        rows: jobs.map((j) => ({ type: j.type, state: j.state, n: Number(j.n) })),
        note: jobs.length ? undefined : 'No jobs yet. Starter keywords are queued on first boot and run on the next tick.',
      },
    ],
    source: sourceOf(labs ? 'RankHub database · DataForSEO Labs domain_rank_overview' : 'RankHub database', [labs]),
    computed: `Counts come straight from the workspace tables. Organic keywords / traffic: DataForSEO Labs domain_rank_overview for the project domain (national index, refreshed weekly, cached 7 days). Visibility % = mean over the last rank run of CTR(position) × 100 with CTR [1: 0.28, 2: 0.15, 3: 0.11, 4: 0.08, 5: 0.07, 6: 0.05, 7: 0.04, 8-9: 0.03, 10: 0.02, 11-20: 0.01, >20: 0]. Site audit health comes from the latest crawl (phase C).${ga4Note}${labsNote ? ` ${labsNote}` : ''}`,
  };
});

// ---------- Domain Overview ----------
registerTool('seo/domain-overview', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to see its organic and paid footprint.' };
  const loc = labsLocation(input.location);
  const base = { target: domain, location_code: loc, language_code: LANGUAGE };
  const overview = await pull(dfs, E.rankOverview, base, { ttlDays: LABS_TTL, run: true });
  const opts = { ttlDays: LABS_TTL, run: input.run };
  const [competitors, topKw, history, summary] = await Promise.all([
    pull(dfs, E.competitors, { ...base, limit: 10, exclude_top_domains: true, item_types: ['organic'] }, opts),
    pull(dfs, E.ranked, { ...base, limit: 10, item_types: ['organic'], order_by: ['ranked_serp_element.serp_item.etv,desc'] }, opts),
    pull(dfs, E.history, { ...base, date_from: monthsAgo(6) }, opts),
    pull(dfs, E.blSummary, { target: domain, include_subdomains: true, exclude_internal_backlinks: true, internal_list_limit: 10 }, { ttlDays: BL_TTL, run: input.run }),
  ]);
  const m = items(overview)[0]?.metrics || null;
  if (!m) return { state: 'empty', message: `DataForSEO Labs has no ranking data for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [overview]) };
  const s = first(summary);
  const o = m.organic || {};
  const p = m.paid || {};
  const kpis = [
    { label: 'RankHub Authority', value: s ? authorityEngine.authority(s.rank) : '—', sub: s ? 'Backlinks rank ÷ 10' : 'Run to fetch backlinks' },
    { label: 'Organic keywords', value: o.count ?? null, sub: `top 10: ${top10(o) ?? '—'} · top 3: ${top3(o) ?? '—'}` },
    { label: 'Est. organic traffic', value: r0(o.etv), sub: 'visits / month' },
    { label: 'Traffic cost', value: `$${(r0(o.estimated_paid_traffic_cost) ?? 0).toLocaleString('en-US')}`, sub: 'to buy the same clicks' },
    { label: 'Paid keywords', value: p.count ?? null, sub: `paid traffic ${r0(p.etv) ?? '—'} / mo` },
    { label: 'Backlinks', value: s ? s.backlinks : '—', sub: s ? `${s.referring_domains?.toLocaleString('en-US')} referring domains` : 'Run to fetch backlinks' },
    { label: 'Movement', value: `${o.is_up ?? 0} ↑ ${o.is_down ?? 0} ↓`, sub: `${o.is_new ?? 0} new · ${o.is_lost ?? 0} lost since last check` },
  ];
  const charts = [distributionChart('do-dist', m)];
  const hist = items(history).slice().sort((a, b) => a.year - b.year || a.month - b.month);
  if (hist.length) {
    charts.push({ id: 'do-history', type: 'line', title: 'Estimated traffic by month', labels: hist.map((h) => `${h.year}-${String(h.month).padStart(2, '0')}`), datasets: [{ label: 'Organic', data: hist.map((h) => r0(h.metrics?.organic?.etv)) }, { label: 'Paid', data: hist.map((h) => r0(h.metrics?.paid?.etv)) }], note: 'DataForSEO Labs historical_rank_overview, monthly.' });
  }
  const tables = [
    {
      title: 'Top organic keywords',
      columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'intent', label: 'Intent' }, { key: 'position', label: 'Pos', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }],
      rows: items(topKw).map((it) => {
        const row = kwRow(it.keyword_data);
        const se = it.ranked_serp_element?.serp_item || {};
        return { ...row, kwHref: `/seo/keyword-overview?keyword=${encodeURIComponent(row.keyword || '')}&run=1`, position: se.rank_group ?? null, traffic: r0(se.etv), url: se.url || null };
      }),
      note: topKw ? 'Ten keywords by estimated traffic; the full list is on Organic Rankings.' : RUN_NOTE,
    },
    {
      title: 'Organic competitors',
      columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'shared', label: 'Shared keywords', align: 'right', kind: 'int' }, { key: 'avgPos', label: 'Avg pos (shared)', align: 'right' }, { key: 'keywords', label: 'Their keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Their traffic', align: 'right', kind: 'int' }],
      rows: items(competitors).map((c) => ({ domain: c.domain, href: `/seo/domain-overview?domain=${encodeURIComponent(c.domain)}&run=1`, shared: c.intersections, avgPos: r2(c.avg_position), keywords: c.full_domain_metrics?.organic?.count ?? null, traffic: r0(c.full_domain_metrics?.organic?.etv) })),
      note: competitors ? 'Domains that rank for the same keywords (world-largest sites excluded).' : RUN_NOTE,
    },
    { title: 'Position distribution', columns: [{ key: 'bucket', label: 'Positions' }, { key: 'organic', label: 'Organic', align: 'right', kind: 'int' }, { key: 'paid', label: 'Paid', align: 'right', kind: 'int' }], rows: bucketRows(m) },
  ];
  if (s) {
    tables.push({ title: 'Backlink profile', columns: [{ key: 'k', label: 'Metric' }, { key: 'v', label: 'Value', align: 'right' }], rows: [
      { k: 'RankHub Authority', v: authorityEngine.authority(s.rank) }, { k: 'Backlinks', v: s.backlinks }, { k: 'Referring domains', v: s.referring_domains }, { k: 'Referring main domains', v: s.referring_main_domains }, { k: 'Referring IPs', v: s.referring_ips }, { k: 'Referring subnets', v: s.referring_subnets }, { k: 'Broken backlinks', v: s.broken_backlinks }, { k: 'Target spam score', v: s.info?.target_spam_score ?? null }, { k: 'First seen', v: s.first_seen ? day(s.first_seen) : null },
    ] });
  }
  return {
    state: 'ok',
    kpis,
    charts,
    tables,
    source: sourceOf(`DataForSEO Labs (${locationName(loc)})${s ? ' + Backlinks' : ''}`, [overview, competitors, topKw, history, summary]),
    computed: `Labs metrics are national (${locationName(loc)}); Labs does not take city codes, so ${locationName(input.location)} maps to its country here. Organic keywords = SERPs in the top 100 containing the domain. Est. traffic (etv) = Σ volume × CTR(position) over those keywords, by DataForSEO. Traffic cost = Σ etv × CPC. RankHub Authority = DataForSEO Backlinks rank (0-1000) ÷ 10. ${kdMethodNote(items(topKw).map((it) => kwRow(it.keyword_data)))}`,
  };
}));

// ---------- Organic Rankings ----------
registerTool('seo/organic-rankings', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to list the keywords it ranks for.' };
  const loc = labsLocation(input.location);
  const res = await pull(dfs, E.ranked, { target: domain, location_code: loc, language_code: LANGUAGE, limit: 100, item_types: ['organic'], load_rank_absolute: false, order_by: ['ranked_serp_element.serp_item.etv,desc'] }, { ttlDays: LABS_TTL, run: true });
  const r = first(res);
  const list = items(res);
  if (!r || !list.length) return { state: 'empty', message: `No organic rankings found for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [res]) };
  const o = r.metrics?.organic || {};
  const rows = list.map((it) => {
    const row = kwRow(it.keyword_data);
    const se = it.ranked_serp_element?.serp_item || {};
    const prev = se.rank_changes?.previous_rank_absolute ?? null;
    return { ...row, kwHref: `/seo/keyword-overview?keyword=${encodeURIComponent(row.keyword || '')}&run=1`, position: se.rank_group ?? null, absolute: se.rank_absolute ?? null, previous: prev, change: prev != null && se.rank_absolute != null ? prev - se.rank_absolute : (se.rank_changes?.is_new ? 'new' : null), traffic: r0(se.etv), url: se.url || null, snippet: se.is_featured_snippet ? 'featured snippet' : '' };
  });
  const byIntent = new Map();
  for (const x of rows) { const k = x.intent || 'unknown'; const cur = byIntent.get(k) || { intent: k, keywords: 0, traffic: 0 }; cur.keywords++; cur.traffic += x.traffic || 0; byIntent.set(k, cur); }
  const byUrl = new Map();
  for (const x of rows) { if (!x.url) continue; const cur = byUrl.get(x.url) || { url: x.url, keywords: 0, traffic: 0 }; cur.keywords++; cur.traffic += x.traffic || 0; byUrl.set(x.url, cur); }
  const changes = rows.filter((x) => x.change === 'new' || (typeof x.change === 'number' && x.change !== 0));
  return {
    state: 'ok',
    kpis: [
      { label: 'Organic keywords', value: r.total_count ?? o.count ?? null, sub: `${locationName(loc)} · top 100` },
      { label: 'Top 3', value: top3(o), sub: `top 10: ${top10(o) ?? '—'}` },
      { label: 'Est. traffic', value: r0(o.etv), sub: 'visits / month' },
      { label: 'New / lost', value: `${o.is_new ?? 0} / ${o.is_lost ?? 0}`, sub: 'since the last index update' },
      { label: 'Up / down', value: `${o.is_up ?? 0} / ${o.is_down ?? 0}`, sub: 'rank movement' },
    ],
    charts: [
      distributionChart('or-dist', r.metrics),
      { id: 'or-intent', type: 'doughnut', title: 'Intent (top 100 by traffic)', labels: [...byIntent.keys()], datasets: [{ label: 'Keywords', data: [...byIntent.values()].map((v) => v.keywords) }] },
    ],
    tables: [
      {
        title: `Keywords (${rows.length} of ${r.total_count ?? rows.length}, by traffic)`,
        columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'position', label: 'Pos', align: 'right' }, { key: 'previous', label: 'Prev', align: 'right' }, { key: 'change', label: 'Δ', align: 'right' }, { key: 'snippet', label: 'SF' }, { key: 'intent', label: 'Intent' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }],
        rows,
        note: 'Pos = rank among organic results; Prev = previous absolute rank. Δ positive = moved up.',
      },
      { title: 'Position changes', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Pos', align: 'right' }, { key: 'previous', label: 'Prev', align: 'right' }, { key: 'change', label: 'Δ', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }], rows: changes, note: changes.length ? 'Within the fetched 100.' : 'No movement recorded in the fetched 100 since the previous index update.' },
      { title: 'Intent', columns: [{ key: 'intent', label: 'Intent' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }], rows: [...byIntent.values()].sort((a, b) => b.traffic - a.traffic), note: 'Computed from the fetched 100 keywords, not the whole index.' },
      { title: 'Pages (from the fetched keywords)', columns: [{ key: 'url', label: 'URL' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }], rows: [...byUrl.values()].sort((a, b) => b.traffic - a.traffic), note: 'Full page list on Top Pages.' },
    ],
    source: sourceOf(`DataForSEO Labs ranked_keywords (${locationName(loc)})`, [res]),
    computed: `Sorted by estimated traffic (volume × CTR at the ranking position, by DataForSEO). Intent from DataForSEO search_intent_info. Labs is national: ${locationName(input.location)} maps to ${locationName(loc)}. Intent and page tables are computed over the fetched 100 rows only. ${kdMethodNote(rows)}`,
  };
}));

// ---------- Top Pages ----------
registerTool('seo/top-pages', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to see which of its pages earn organic traffic.' };
  const loc = labsLocation(input.location);
  const res = await pull(dfs, E.pages, { target: domain, location_code: loc, language_code: LANGUAGE, limit: 50, item_types: ['organic'], order_by: ['metrics.organic.etv,desc'] }, { ttlDays: LABS_TTL, run: true });
  const r = first(res);
  const list = items(res);
  if (!list.length) return { state: 'empty', message: `No ranking pages found for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [res]) };
  const rows = list.map((it) => { const o = it.metrics?.organic || {}; return { page: it.page_address, traffic: r0(o.etv), keywords: o.count ?? null, top3: top3(o), p4_10: o.pos_4_10 ?? null, p11_20: o.pos_11_20 ?? null, isNew: o.is_new ?? null, lost: o.is_lost ?? null, cost: r0(o.estimated_paid_traffic_cost) }; });
  const sumTraffic = rows.reduce((n, x) => n + (x.traffic || 0), 0);
  return {
    state: 'ok',
    kpis: [
      { label: 'Ranking pages', value: r.total_count ?? rows.length, sub: `${locationName(loc)} · showing ${rows.length}` },
      { label: 'Traffic (these pages)', value: sumTraffic, sub: 'visits / month, estimated' },
      { label: 'Keywords (these pages)', value: rows.reduce((n, x) => n + (x.keywords || 0), 0), sub: 'ranking keywords' },
      { label: 'Top page share', value: sumTraffic ? `${pct(rows[0].traffic || 0, sumTraffic)}%` : '—', sub: rows[0]?.page?.replace(/^https?:\/\/[^/]+/, '') || '' },
    ],
    charts: [{ id: 'tp-bar', type: 'bar', title: 'Estimated traffic per page (top 10)', labels: rows.slice(0, 10).map((x) => x.page.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)), datasets: [{ label: 'Traffic', data: rows.slice(0, 10).map((x) => x.traffic || 0) }] }],
    tables: [{
      title: `Pages by organic traffic (${rows.length})`,
      columns: [{ key: 'page', label: 'Page' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'top3', label: 'Top 3', align: 'right' }, { key: 'p4_10', label: '4-10', align: 'right' }, { key: 'p11_20', label: '11-20', align: 'right' }, { key: 'isNew', label: 'New', align: 'right' }, { key: 'lost', label: 'Lost', align: 'right' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }],
      rows,
    }],
    source: sourceOf(`DataForSEO Labs relevant_pages (${locationName(loc)})`, [res]),
    computed: 'Each page\'s keywords and estimated traffic (Σ volume × CTR at position) from DataForSEO Labs, national index, weekly refresh. New / Lost count keywords that appeared or vanished for the page since the previous update.',
  };
}));

// Keyword Overview and Keyword Explorer live in seo-keywords.js (lane A); ideaSets below is still used by the Strategy Builder.

// ---------- Keyword Explorer ----------
async function ideaSets(dfs, keyword, loc, run) {
  const common = { location_code: loc, language_code: LANGUAGE, include_serp_info: true, limit: 100, order_by: ['keyword_info.search_volume,desc'] };
  const sugg = await pull(dfs, E.suggestions, { keyword, include_seed_keyword: true, ...common }, { ttlDays: LABS_TTL, run: true });
  const [ideas, related] = await Promise.all([
    pull(dfs, E.ideas, { keywords: [keyword], ...common }, { ttlDays: LABS_TTL, run }),
    pull(dfs, E.related, { keyword, location_code: loc, language_code: LANGUAGE, include_serp_info: true, depth: 1, limit: 50 }, { ttlDays: LABS_TTL, run }),
  ]);
  const merged = new Map();
  const add = (kd, source) => { if (!kd?.keyword) return; if (!merged.has(kd.keyword)) merged.set(kd.keyword, { ...kwRow(kd), source }); };
  const seed = first(sugg)?.seed_keyword_data;
  if (seed) add(seed, 'seed');
  for (const it of items(sugg)) add(it, 'phrase');
  for (const it of items(ideas)) add(it, 'broad');
  for (const it of items(related)) add(it.keyword_data, 'related');
  return { rows: [...merged.values()], calls: [sugg, ideas, related], fetched: { phrase: !!sugg, broad: !!ideas, related: !!related } };
}

// ---------- Keyword Strategy Builder (own tables) ----------
// BUG-037: the Keyword Magic Tool relevance rule (share of the seed's content words, hidden under MIN_RELEVANCE) plus the
// topical-word check (kwEngine.topicalMatch), shared by Strategy Builder and Topic Research so fence panels and plumbing
// stop showing up under "roof repair".
export function relevantToSeed(seed, rows, { showLow = false } = {}) {
  const kept = []; let hidden = 0;
  for (const r of rows || []) {
    if (showLow || (kwEngine.relevance(seed, r.keyword) >= kwEngine.MIN_RELEVANCE && kwEngine.topicalMatch(seed, r.keyword))) kept.push(r); else hidden++;
  }
  return { rows: kept, hidden };
}
// BUG-037: Labs has country volumes only; a state, county or city location falls back to its country. Say so.
export function nationalVolumeNote(asked, used) {
  const a = Number(asked);
  if (!a || a === Number(used)) return null;
  return `Volumes are national (${locationName(used)}): DataForSEO Labs has no ${locationName(a)} volumes, so ${locationName(a)} fell back to the country.`;
}
const truthyQ = (v) => ['1', 'true', 'on', 'yes'].includes(String(v ?? '').toLowerCase());
registerTool('seo/keyword-strategy', guard(async ({ req, workspace, project, input, dfs }) => {
  const lists = await q('SELECT id, name, seed, location_code, items_count, clusters_count, created_at FROM keyword_lists WHERE workspace_id = ? AND (project_id <=> ?) ORDER BY id DESC', [workspace.id, project?.id ?? null]);
  const listHref = (l) => `/seo/keyword-strategy?list=${l.id}`;
  const listsTable = { title: `Saved lists (${lists.length})`, columns: [{ key: 'name', label: 'List', link: 'href' }, { key: 'seed', label: 'Seed' }, { key: 'location', label: 'Location' }, { key: 'items_count', label: 'Keywords', align: 'right' }, { key: 'clusters_count', label: 'Clusters', align: 'right' }, { key: 'created', label: 'Created' }], rows: lists.map((l) => ({ ...l, href: listHref(l), location: locationName(l.location_code), created: day(l.created_at) })), note: lists.length ? undefined : 'No lists yet. Enter a seed keyword above to build one.' };
  const planCols = [{ key: 'cluster', label: 'Cluster' }, { key: 'role', label: 'Role' }, { key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'difficulty', label: 'KD', align: 'right' }, { key: 'intent', label: 'Intent' }, { key: 'is_question', label: 'Question' }];
  const planRows = (rows) => rows.map((r) => ({ ...r, is_question: r.is_question ? 'yes' : '', kwHref: `/seo/keyword-overview?keyword=${encodeURIComponent(r.keyword)}&run=1` }));
  const clusterChart = (rows) => { const by = new Map(); for (const r of rows) by.set(r.cluster, (by.get(r.cluster) || 0) + (r.volume || 0)); const top = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10); return { id: 'ks-clusters', type: 'bar', title: 'Clusters by volume', labels: top.map((x) => x[0]), datasets: [{ label: 'Volume', data: top.map((x) => x[1]) }] }; };

  // View a saved list.
  const listId = Number(req.query.list || 0);
  if (listId) {
    const list = lists.find((l) => l.id === listId) || null;
    if (!list) return { state: 'empty', message: 'That list does not exist in this workspace.', tables: [listsTable], view: 'seo-keyword-strategy', extra: { lists, input } };
    const rows = await q('SELECT keyword, cluster, role, volume, cpc, difficulty, difficulty_method, intent, is_question FROM keyword_list_items WHERE list_id = ? ORDER BY cluster, role = "pillar" DESC, volume DESC', [listId]);
    const pillars = rows.filter((r) => r.role === 'pillar');
    const presetKey = String(req.query.preset || '');
    const presetRows = text.STRATEGY_PRESETS[presetKey] ? text.applyPreset(rows.map((r) => ({ ...r, kd: r.difficulty })), presetKey) : null;
    const mix = text.intentMix(rows);
    return {
      state: 'ok',
      kpis: [{ label: 'Keywords', value: rows.length, sub: list.name }, { label: 'Clusters', value: list.clusters_count, sub: 'pillar pages' }, { label: 'Total volume', value: rows.reduce((n, r) => n + (r.volume || 0), 0), sub: 'monthly' }, { label: 'Avg KD', value: r0(avg(rows.map((r) => r.difficulty))), sub: `${rows.filter((r) => r.difficulty_method === 'rankhub').length} RankHub · ${rows.filter((r) => r.difficulty_method === 'dataforseo').length} DataForSEO` }],
      charts: [clusterChart(rows), { id: 'ks-intent', type: 'doughnut', title: 'Intent mix', labels: mix.map((m) => m.intent), datasets: [{ label: 'Keywords', data: mix.map((m) => m.keywords) }] }],
      tables: [...(presetRows ? [{ title: `Preset: ${text.STRATEGY_PRESETS[presetKey].label} (${presetRows.length} of ${rows.length})`, columns: planCols, rows: planRows(presetRows), note: 'Presets: best = volume 50+ and KD 60 or lower; easy = KD 30 or lower with volume 10+; conversions = commercial or transactional intent; traffic = all, by volume.' }] : []), { title: `Plan: ${list.name}`, columns: [...planCols, { key: 'actions', label: 'Edit', kind: 'actions' }], rows: planRows(rows).map((r) => ({ ...r, actions: [{ label: 'Remove', href: `/x/lists/${list.id}/items/delete`, method: 'post', body: { keyword: r.keyword } }] })), note: 'pillar = highest-volume keyword in the cluster; subpages support it. Remove takes one keyword out of this list (POST; the list keeps the rest).' }, { title: 'Pillar pages', columns: [{ key: 'cluster', label: 'Cluster' }, { key: 'keyword', label: 'Pillar keyword' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'difficulty', label: 'KD', align: 'right' }], rows: pillars }, listsTable],
      view: 'seo-keyword-strategy',
      actions: [
        ...Object.entries(text.STRATEGY_PRESETS).map(([k, v]) => ({ label: v.label, href: `${listHref(list)}&preset=${k}` })),
        ...(project ? [{ label: 'Start this plan', href: `/x/research/plan?list=${list.id}&project=${project.id}`, method: 'post' }] : []),
      ],
      extra: { lists, current: list, input },
      source: { name: `RankHub database (built from ${list.source})`, fetchedAt: list.created_at, cost: 0, cached: true },
      computed: 'Clusters group keywords by their most frequent shared non-stopword token; the pillar is the cluster\'s highest-volume keyword, the rest are subpages. Volume, CPC, intent and KD were stored when the list was built (KD method per row: RankHub formula or DataForSEO fallback).',
    };
  }

  // Build (and optionally save) from a seed.
  const keyword = String(input.keyword || '').trim().toLowerCase();
  if (!keyword || !input.run) {
    return { state: lists.length ? 'ok' : 'empty', message: lists.length ? undefined : 'Enter a seed keyword and press Build to create a clustered list with pillar and subpage keywords.', kpis: [{ label: 'Lists', value: lists.length, sub: project ? project.name : 'workspace' }], tables: [listsTable], view: 'seo-keyword-strategy', extra: { lists, input }, source: { name: 'RankHub database', fetchedAt: nowIso(), cost: 0, cached: true }, computed: 'Lists are stored in RankHub. Building one calls DataForSEO Labs keyword_suggestions (100 rows, cached 7 days).' };
  }
  const loc = labsLocation(input.location);
  const { rows: allRows, calls } = await ideaSets(dfs, keyword, loc, false);
  // Negative terms (comma separated): drops off-topic ideas such as rv or carport before clustering.
  const exclude = String(req.query.exclude || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
  const negRows = exclude.length ? allRows.filter((r) => !exclude.some((x) => String(r.keyword).toLowerCase().split(/\s+/).includes(x))) : allRows;
  const rel = relevantToSeed(keyword, negRows, { showLow: truthyQ(req.query.showlow) });
  const rows = rel.rows;
  const national = nationalVolumeNote(input.location, loc);
  if (!rows.length) return { state: 'empty', message: `No keyword ideas for "${keyword}".`, tables: [listsTable], view: 'seo-keyword-strategy', extra: { lists, input }, source: sourceOf('DataForSEO Labs', calls) };
  const clusters = text.clusterKeywords(Object.assign(rows.map((r) => ({ ...r, volume: r.volume || 0 })), { seed: keyword }));
  const plan = [];
  for (const c of clusters) {
    plan.push({ cluster: c.name, role: 'pillar', ...c.pillar });
    for (const s of c.subpages) plan.push({ cluster: c.name, role: 'subpage', ...s });
  }
  let saved = null;
  // Saving writes, so it only happens on the POST form (a GET link with save=1 previews and says so).
  const saveBlocked = req.query.save === '1' && req.method === 'GET';
  if (req.query.save === '1' && !saveBlocked) {
    const name = String(req.query.name || keyword).trim().slice(0, 190) || keyword;
    const existing = await one('SELECT id FROM keyword_lists WHERE workspace_id = ? AND (project_id <=> ?) AND name = ?', [workspace.id, project?.id ?? null, name]);
    let id = existing?.id;
    if (id) {
      await q('DELETE FROM keyword_list_items WHERE list_id = ?', [id]);
      await q('UPDATE keyword_lists SET seed = ?, location_code = ?, items_count = ?, clusters_count = ? WHERE id = ?', [keyword, loc, plan.length, clusters.length, id]);
    } else {
      const ins = await q('INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, language_code, source, items_count, clusters_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [workspace.id, project?.id ?? null, name, keyword, loc, LANGUAGE, E.suggestions, plan.length, clusters.length]);
      id = ins.insertId;
    }
    for (const p of plan) await q('INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume, cpc, difficulty, difficulty_method, intent, is_question) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, p.keyword, p.cluster, p.role, p.volume ?? null, p.cpc ?? null, p.kd ?? null, p.kdMethod || null, p.intent || null, p.question ? 1 : 0]);
    saved = { id, name };
  }
  const previewRows = plan.map((p) => ({ cluster: p.cluster, role: p.role, keyword: p.keyword, volume: p.volume, difficulty: p.kd, intent: p.intent, is_question: p.question ? 1 : 0 }));
  return {
    state: 'ok',
    message: [saved ? `Saved as "${saved.name}".` : saveBlocked ? 'Not saved: saving needs the Build form (POST). This is a preview.' : '', national || ''].filter(Boolean).join(' ') || undefined,
    kpis: [{ label: 'Keywords', value: plan.length, sub: `seed "${keyword}"` }, { label: 'Hidden as off-topic', value: rel.hidden, sub: `relevance under ${kwEngine.MIN_RELEVANCE} (same rule as Keyword Magic Tool)` }, { label: 'Clusters', value: clusters.length, sub: 'pillar pages' }, { label: 'Total volume', value: plan.reduce((n, r) => n + (r.volume || 0), 0), sub: 'monthly' }, { label: 'Avg KD', value: r0(avg(plan.map((r) => r.kd))), sub: 'RankHub difficulty' }],
    charts: [clusterChart(previewRows)],
    tables: [{ title: saved ? `Plan: ${saved.name} (saved)` : `Plan preview for "${keyword}" (not saved)`, columns: planCols, rows: planRows(previewRows), note: saved ? undefined : 'Tick "Save as list" and build again to keep it.' }, listsTable],
    view: 'seo-keyword-strategy',
    extra: { lists, input, saved, seed: keyword, nationalNote: national, hiddenOffTopic: rel.hidden },
    actions: saved ? [{ label: 'Open list', href: `/seo/keyword-strategy?list=${saved.id}` }] : [],
    source: sourceOf(`DataForSEO Labs keyword_suggestions (${locationName(loc)})`, calls),
    computed: `100 phrase-match suggestions for the seed (national ${locationName(loc)} index). Ideas under relevance ${kwEngine.MIN_RELEVANCE} (share of the seed's content words in the keyword, the Keyword Magic Tool rule) are dropped before clustering: ${rel.hidden} hidden${truthyQ(req.query.showlow) ? ' (off-topic rows shown on request)' : ''}. Then clustered by their most frequent shared non-stopword token; pillar = highest-volume keyword per cluster.${exclude.length ? ` Negative terms removed ${allRows.length - rows.length} ideas (${exclude.join(', ')}).` : ''} ${kdMethodNote(rows)}`,
  };
}));

// ---------- SEO Writing Assistant ----------
registerTool('seo/writing-assistant', guard(async ({ req, input, dfs }) => {
  const keyword = String(input.keyword || '').trim();
  const draft = String(req.query.draft || '').slice(0, 20000);
  if (!keyword) return { state: 'empty', message: 'Enter the target keyword, paste your draft, and press Run. Recommended terms come from the live top-10 titles and snippets.', view: 'seo-writing-assistant', extra: { draft, input } };
  const serp = await pull(dfs, E.serp, { keyword: keyword.toLowerCase(), location_code: input.location || DEFAULT_LOCATION, language_code: LANGUAGE, device: input.device, depth: 10 }, { ttlDays: SERP_TTL, run: true });
  const organic = (first(serp)?.items || []).filter((x) => x.type === 'organic');
  const docs = organic.map((x) => `${x.title || ''}. ${x.description || ''}`);
  const terms = text.extractTerms(docs, { top: 30, minDf: 2 });
  const coverage = draft ? text.termCoverage(draft, terms) : terms.map((t) => ({ ...t, inDraft: null, status: '—' }));
  const fl = draft ? text.fleschReadingEase(draft) : null;
  const dens = draft ? text.keywordDensity(draft, keyword) : null;
  const used = coverage.filter((t) => t.status === 'used').length;
  const titleLen = (s) => (s || '').length;
  const filler = draft ? text.fillerWords(draft) : null;
  const tone = draft ? text.toneOfVoice(draft) : null;
  const score = draft ? text.writingScore({ flesch: fl, coverage: { used, total: terms.length }, density: dens, filler, tone, words: fl?.words }) : null;
  const titleLens = organic.map((x) => titleLen(x.title)).filter(Boolean);
  const avgTitle = titleLens.length ? Math.round(titleLens.reduce((a, b) => a + b, 0) / titleLens.length) : null;
  return {
    state: organic.length ? 'ok' : 'empty',
    message: organic.length ? undefined : `The live SERP for "${keyword}" returned no organic results.`,
    kpis: [
      { label: 'Overall score', value: score?.overall ?? '—', sub: score ? `out of 10 · readability ${score.readability ?? '—'} · SEO ${score.seo ?? '—'} · tone ${score.tone ?? '—'} · originality not measured` : 'paste a draft' },
      { label: 'Tone of voice', value: tone?.label ?? '—', sub: tone?.score != null ? `${tone.score} on a 0 casual to 10 formal scale` : 'paste a draft (20+ words)' },
      { label: 'Filler words', value: filler ? filler.count : '—', sub: filler && filler.found.length ? filler.found.slice(0, 4).map((f) => `${f.word} x${f.count}`).join(', ') : 'paste a draft' },
      { label: 'Readability', value: fl?.score ?? '—', sub: fl ? fl.grade : 'paste a draft' },
      { label: 'Words', value: fl?.words ?? '—', sub: fl ? `${fl.sentences} sentences · ${fl.avgSentence} words each` : 'paste a draft' },
      { label: 'Keyword density', value: dens ? `${dens.density}%` : '—', sub: dens ? `${dens.count}× "${keyword}"${score?.stuffing ? ' · keyword stuffing risk (over 3%)' : ''}` : 'target 0.5-2%' },
      { label: 'Top-10 title length', value: avgTitle ?? '—', sub: 'average characters; keep yours near it' },
      { label: 'Terms covered', value: draft ? `${used} / ${terms.length}` : `${terms.length} terms`, sub: draft ? 'from the top-10 vocabulary' : 'recommended terms found' },
    ],
    charts: terms.length ? [{ id: 'wa-terms', type: 'bar', title: 'Top terms by how many top-10 results use them', labels: terms.slice(0, 15).map((t) => t.term), datasets: [{ label: 'Results using it (of 10)', data: terms.slice(0, 15).map((t) => t.df) }] }] : [],
    tables: [
      { title: 'Recommended terms', columns: [{ key: 'term', label: 'Term' }, { key: 'df', label: 'Top-10 results using it', align: 'right' }, { key: 'tf', label: 'Mentions', align: 'right' }, { key: 'inDraft', label: 'In your draft', align: 'right' }, { key: 'status', label: 'Status' }], rows: coverage, note: 'Unigrams and bigrams present in at least two of the top-10 titles/snippets, stopwords removed.' },
      { title: 'Top-10 titles', columns: [{ key: 'position', label: 'Pos', align: 'right' }, { key: 'title', label: 'Title' }, { key: 'len', label: 'Chars', align: 'right' }, { key: 'domain', label: 'Domain' }], rows: organic.map((x) => ({ position: x.rank_group, title: x.title, len: titleLen(x.title), domain: x.domain })) },
    ],
    view: 'seo-writing-assistant',
    extra: { draft, input, flesch: fl, score, tone, filler, serpUrls: organic.filter((x) => x.url).map((x) => ({ url: x.url, domain: x.domain, rank: x.rank_group, ...(x.goto_url ? { goto_url: x.goto_url, url_exact: x.url_exact !== false } : {}) })) },
    source: sourceOf(`Live Google SERP (${locationName(input.location)}, ${input.device}) + RankHub text engine`, [serp]),
    computed: 'Flesch Reading Ease = 206.835 − 1.015 × (words ÷ sentences) − 84.6 × (syllables ÷ words); syllables counted by vowel groups. Keyword density = occurrences × words-in-keyword ÷ total words. Recommended terms = unigrams/bigrams from the live top-10 titles and snippets, ranked by document frequency then mentions. Overall score (0-10) = mean of readability (10 minus one point per 6 Flesch points away from 65), SEO (terms covered ÷ recommended, minus up to 3 for density above 3% or 2 for zero mentions) and tone (10 minus 1.6 per point away from neutral 5), minus 1 per 1% filler words, capped at 2. Tone is a surface proxy: contractions, first/second person, exclamation marks and sentence length. Originality: the "Check overlap with the top 10" button fetches the ranking pages and counts the 6-word sequences of the draft that also appear on them; a web-wide plagiarism check needs an index we do not run (G45).',
  };
}));

// ---------- Topic Research ----------
// Topic Research cards (Semrush: cards / mind-map / headlines). One card per subtopic: its keywords, its
// questions, and headlines. Headlines come free from the seed SERP when a title names the subtopic; the
// "headlines per card" link buys one SERP per card pillar (priced first, cached a day, only on that click).
export const TR_CARDS = 12;
export const TR_HEADLINE_CARDS = 8;
export function topicCards(seed, clusters, questions, organic, { pillarSerps = {}, location } = {}) {
  const has = (t, name) => String(t || '').toLowerCase().includes(String(name || '').toLowerCase());
  return clusters.slice(0, TR_CARDS).map((c) => {
    const kws = (c.keywords || [c.pillar, ...(c.subpages || [])]).filter(Boolean);
    const kds = kws.map((k) => k.kd).filter((v) => v != null);
    const own = pillarSerps[c.pillar?.keyword];
    const fromSeed = organic.filter((o) => has(o.title, c.name)).slice(0, 3).map((o) => ({ title: o.title, url: o.url, domain: o.domain }));
    const headlines = own ? own.slice(0, 3).map((o) => ({ title: o.title, url: o.url, domain: o.domain })) : fromSeed;
    const qs = questions.filter((q) => has(q.keyword, c.name)).slice(0, 4).map((q) => q.keyword);
    return {
      head: c.name, volume: c.volume, count: c.size, top: c.pillar?.keyword || null,
      questions: questions.filter((q) => has(q.keyword, c.name)).length,
      avgKd: kds.length ? Math.round(kds.reduce((a, b) => a + b, 0) / kds.length) : null,
      keywords: kws.slice(0, 5).map((k) => ({ keyword: k.keyword, volume: k.volume ?? null })),
      headlines, headlineSource: own ? `top 3 for "${c.pillar?.keyword}"` : fromSeed.length ? `seed SERP titles naming "${c.name}"` : null,
      questionIdeas: qs,
      brief: `/content/brief-generator?keyword=${encodeURIComponent(c.pillar?.keyword || seed)}${location ? `&location=${location}` : ''}`,
    };
  });
}

registerTool('seo/topic-research', guard(async ({ req, input, dfs }) => {
  const keyword = String(input.keyword || '').trim().toLowerCase();
  if (!keyword) return { state: 'empty', message: 'Enter a topic to get subtopics, questions and the headline patterns that rank for it.' };
  const loc = labsLocation(input.location);
  const [ideas, serp] = await Promise.all([
    pull(dfs, E.ideas, { keywords: [keyword], location_code: loc, language_code: LANGUAGE, include_serp_info: true, limit: 100, order_by: ['keyword_info.search_volume,desc'] }, { ttlDays: LABS_TTL, run: true }),
    pull(dfs, E.serp, { keyword, location_code: input.location || DEFAULT_LOCATION, language_code: LANGUAGE, device: input.device, depth: 10 }, { ttlDays: SERP_TTL, run: true }),
  ]);
  const relTr = relevantToSeed(keyword, items(ideas).map(kwRow), { showLow: truthyQ(req?.query?.showlow) });
  const rows = relTr.rows;
  const nationalTr = nationalVolumeNote(input.location, loc);
  const organic = (first(serp)?.items || []).filter((x) => x.type === 'organic');
  if (!rows.length && !organic.length) return { state: 'empty', message: `Nothing found for "${keyword}" in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs + SERP', [ideas, serp]) };
  const clusters = text.clusterKeywords(Object.assign(rows.map((r) => ({ keyword: r.keyword, volume: r.volume || 0, kd: r.kd })), { seed: keyword }), { minSize: 2 });
  const questions = rows.filter((r) => r.question).sort((a, b) => (b.volume || 0) - (a.volume || 0));
  const headlines = organic.map((x) => ({ position: x.rank_group, title: x.title, domain: x.domain, pattern: text.headlinePattern(x.title) }));
  const patternCount = new Map();
  for (const h of headlines) patternCount.set(h.pattern, (patternCount.get(h.pattern) || 0) + 1);
  const topPattern = [...patternCount.entries()].sort((a, b) => b[1] - a[1])[0];
  const href = (k) => `/seo/keyword-overview?keyword=${encodeURIComponent(k)}&location=${input.location}&run=1`;
  // Headlines per card: one SERP per card pillar, only on the explicit link; otherwise peeked ($0 when cached).
  const serpTask = (kw) => ({ keyword: String(kw).toLowerCase(), location_code: input.location || DEFAULT_LOCATION, language_code: LANGUAGE, device: input.device, depth: 10 });
  const wantHeadlines = req?.query?.headlines === '1';
  const pillars = clusters.slice(0, TR_HEADLINE_CARDS).map((c) => c.pillar?.keyword).filter((k) => k && k !== keyword);
  const pillarCalls = await Promise.all(pillars.map((k) => pull(dfs, E.serp, serpTask(k), { ttlDays: SERP_TTL, run: wantHeadlines }).catch(() => null)));
  const pillarSerps = {};
  pillars.forEach((k, i) => { const org = (first(pillarCalls[i])?.items || []).filter((x) => x.type === 'organic'); if (org.length) pillarSerps[k] = org; });
  const uncached = pillars.filter((k) => !pillarSerps[k]).length;
  const cards = topicCards(keyword, clusters, questions, organic, { pillarSerps, location: input.location });
  const headlineHref = `/seo/topic-research?${new URLSearchParams({ keyword, location: String(input.location), run: '1', headlines: '1' }).toString()}`;
  const extra = { cards, svg: clusters.length ? mindMapSvg(keyword, clusters.map((c) => ({ head: c.name, volume: c.volume, keywords: c.keywords }))) : '', headlinePrice: { calls: pillars.length, uncached, usd: uncached * 0.003 }, headlineHref, headlinesRan: pillars.length > 0 && uncached === 0, headlineCost: pillarCalls.reduce((n, c) => n + (Number(c?.cost) || 0), 0), labelRules: 'Cards = subtopics (keywords sharing a word), largest first. Headlines: the top 3 for the card pillar when fetched, otherwise seed-SERP titles that name the subtopic.' };
  return {
    view: 'content-topic-finder',
    extra: { ...extra, nationalNote: nationalTr },
    state: 'ok',
    message: nationalTr || undefined,
    kpis: [
      { label: 'Ideas', value: rows.length, sub: `${locationName(loc)} · broad match · ${relTr.hidden} off-topic hidden` },
      { label: 'Subtopics', value: clusters.length, sub: 'groups of 2+ keywords' },
      { label: 'Questions', value: questions.length, sub: 'ask-shaped keywords' },
      { label: 'Winning headline shape', value: topPattern ? topPattern[0] : '—', sub: topPattern ? `${topPattern[1]} of ${headlines.length} top-10 titles` : 'no live SERP' },
    ],
    charts: [{ id: 'tr-sub', type: 'bar', title: 'Subtopics by volume', labels: clusters.slice(0, 10).map((c) => c.name), datasets: [{ label: 'Volume', data: clusters.slice(0, 10).map((c) => c.volume) }] }],
    tables: [
      { title: `Subtopics (${clusters.length})`, columns: [{ key: 'name', label: 'Subtopic' }, { key: 'size', label: 'Keywords', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'top', label: 'Top keyword', link: 'href' }, { key: 'examples', label: 'Also' }], rows: clusters.map((c) => ({ name: c.name, size: c.size, volume: c.volume, top: c.pillar?.keyword, href: href(c.pillar?.keyword || ''), examples: c.subpages.slice(0, 3).map((s) => s.keyword).join(' · ') })) },
      { title: `Questions (${questions.length})`, columns: [{ key: 'keyword', label: 'Question', link: 'href' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'intent', label: 'Intent' }], rows: questions.map((r) => ({ ...r, href: href(r.keyword) })) },
      { title: 'Headlines ranking now', columns: [{ key: 'position', label: 'Pos', align: 'right' }, { key: 'title', label: 'Title' }, { key: 'pattern', label: 'Shape' }, { key: 'domain', label: 'Domain' }], rows: headlines, note: serp ? `Live SERP, ${locationName(input.location)}, ${input.device}.` : 'Live SERP not fetched.' },
    ],
    actions: [{ label: 'Write with these terms', href: `/seo/writing-assistant?keyword=${encodeURIComponent(keyword)}&location=${input.location}&run=1` }, { label: 'Build a strategy list', href: `/seo/keyword-strategy?keyword=${encodeURIComponent(keyword)}&location=${input.location}&run=1` }],
    source: sourceOf(`DataForSEO Labs keyword_ideas (${locationName(loc)}) + live SERP (${locationName(input.location)})`, [ideas, serp, ...pillarCalls]),
    computed: `Cards: the ${TR_CARDS} largest subtopics; each lists its top keywords, the questions that name it and three headlines (per-card SERP for the ${TR_HEADLINE_CARDS} largest, one call each on "headlines per card", about $0.003 each, cached a day; otherwise seed-SERP titles that name it). The mind-map draws the seed, the 8 largest subtopics and their 3 largest keywords. Subtopics = keyword_ideas (100, broad match) grouped by their most frequent shared non-stopword token, groups of 2+. Questions = ideas starting with a question word. Headline shapes are pattern-matched on the live top-10 titles: listicle, how-to, question, comparison, best-of, year-stamped, guide, cost, colon, plain. ${kdMethodNote(rows)}`,
  };
}));

// ---------- Backlinks ----------
const BL_BASE = (target) => ({ target, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live' });

registerTool('seo/backlinks', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to see its live backlink profile.' };
  const summary = await pull(dfs, E.blSummary, { ...BL_BASE(domain), include_indirect_links: false, internal_list_limit: 10 }, { ttlDays: BL_TTL, run: true });
  const s = first(summary);
  if (!s || !s.backlinks) return { state: 'empty', message: `DataForSEO's index has no live backlinks for ${domain}.`, source: sourceOf('DataForSEO Backlinks', [summary]) };
  const opts = { ttlDays: BL_TTL, run: input.run };
  const [links, anchors, newLost] = await Promise.all([
    pull(dfs, E.blList, { ...BL_BASE(domain), mode: 'one_per_domain', limit: 100, order_by: ['rank,desc'] }, opts),
    pull(dfs, E.blAnchors, { ...BL_BASE(domain), limit: 20, order_by: ['backlinks,desc'], internal_list_limit: 3 }, opts),
    // date_to is explicit: the docs allow omitting it, but the sandbox rejects date_from alone once it is past its snapshot date.
    pull(dfs, E.blNewLost, { target: domain, date_from: monthsAgo(6), date_to: day(new Date()), group_range: 'month', include_subdomains: true }, opts),
  ]);
  const nl = items(newLost).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
  const last = nl[nl.length - 1] || null;
  const dofollowShare = pct((s.referring_domains || 0) - (s.referring_domains_nofollow || 0), s.referring_domains || 0);
  const tlds = Object.entries(s.referring_links_tld || {}).slice(0, 10);
  const types = Object.entries(s.referring_links_types || {});
  const attrs = Object.entries(s.referring_links_attributes || {});
  const charts = [];
  if (nl.length) charts.push({ id: 'bl-newlost', type: 'bar', title: 'New vs lost referring domains', labels: nl.map((x) => day(x.date).slice(0, 7)), datasets: [{ label: 'New', data: nl.map((x) => x.new_referring_domains) }, { label: 'Lost', data: nl.map((x) => -(x.lost_referring_domains || 0)) }] });
  if (tlds.length) charts.push({ id: 'bl-tld', type: 'bar', title: 'Referring pages by TLD', labels: tlds.map((t) => `.${t[0]}`), datasets: [{ label: 'Pages', data: tlds.map((t) => t[1]) }] });
  return {
    state: 'ok',
    kpis: [
      { label: 'RankHub Authority', value: authorityEngine.authority(s.rank), sub: `Backlinks rank ${s.rank} / 1000` },
      { label: 'Backlinks', value: s.backlinks, sub: `${(s.referring_pages || 0).toLocaleString('en-US')} referring pages` },
      { label: 'Referring domains', value: s.referring_domains, sub: `${(s.referring_main_domains || 0).toLocaleString('en-US')} main domains · ${s.referring_ips ?? '—'} IPs` },
      { label: 'Dofollow domains', value: dofollowShare == null ? '—' : `${dofollowShare}%`, sub: `${s.referring_domains_nofollow ?? 0} nofollow-only domains` },
      { label: 'New / lost (last month)', value: last ? `${last.new_referring_domains} / ${last.lost_referring_domains}` : '—', sub: last ? `referring domains, ${day(last.date).slice(0, 7)}` : 'Run to fetch the trend' },
      { label: 'Spam score', value: s.backlinks_spam_score ?? '—', sub: `target ${s.info?.target_spam_score ?? '—'} · ${s.broken_backlinks ?? 0} broken` },
    ],
    charts,
    tables: [
      {
        title: 'Backlinks (one per domain, by authority)',
        columns: [{ key: 'urlFrom', label: 'Source page' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'pageRank', label: 'Page', align: 'right' }, { key: 'anchor', label: 'Anchor' }, { key: 'type', label: 'Type' }, { key: 'dofollow', label: 'Follow' }, { key: 'firstSeen', label: 'First seen' }, { key: 'lastSeen', label: 'Last seen' }, { key: 'urlTo', label: 'Target' }, { key: 'spam', label: 'Spam', align: 'right' }],
        rows: items(links).map((b) => ({ urlFrom: b.url_from, authority: authorityEngine.authority(b.domain_from_rank), pageRank: authorityEngine.authority(b.page_from_rank), anchor: b.anchor || (b.alt ? `[img] ${b.alt}` : null), type: b.item_type, dofollow: b.dofollow ? 'dofollow' : 'nofollow', firstSeen: b.first_seen ? day(b.first_seen) : null, lastSeen: b.last_seen ? day(b.last_seen) : null, urlTo: b.url_to, spam: b.backlink_spam_score })),
        note: links ? `${first(links)?.total_count?.toLocaleString('en-US') ?? '?'} live backlinks in the index; showing the strongest 100 domains.` : RUN_NOTE,
      },
      { title: 'Top anchors', columns: [{ key: 'anchor', label: 'Anchor' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'domains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow domains', align: 'right', kind: 'int' }], rows: items(anchors).map((a) => ({ anchor: a.anchor || '(empty)', backlinks: a.backlinks, domains: a.referring_domains, nofollow: a.referring_domains_nofollow })), note: anchors ? undefined : RUN_NOTE },
      { title: 'Link types', columns: [{ key: 'k', label: 'Type' }, { key: 'v', label: 'Pages', align: 'right', kind: 'int' }], rows: types.map(([k, v]) => ({ k, v })) },
      { title: 'Link attributes', columns: [{ key: 'k', label: 'Attribute' }, { key: 'v', label: 'Pages', align: 'right', kind: 'int' }], rows: attrs.map(([k, v]) => ({ k, v })) },
      { title: 'New and lost by month', columns: [{ key: 'month', label: 'Month' }, { key: 'newB', label: 'New backlinks', align: 'right', kind: 'int' }, { key: 'lostB', label: 'Lost backlinks', align: 'right', kind: 'int' }, { key: 'newD', label: 'New ref. domains', align: 'right', kind: 'int' }, { key: 'lostD', label: 'Lost ref. domains', align: 'right', kind: 'int' }], rows: nl.map((x) => ({ month: day(x.date).slice(0, 7), newB: x.new_backlinks, lostB: x.lost_backlinks, newD: x.new_referring_domains, lostD: x.lost_referring_domains })), note: newLost ? undefined : RUN_NOTE },
    ],
    source: sourceOf('DataForSEO Backlinks', [summary, links, anchors, newLost]),
    computed: `Summary counts live links only (backlinks_status_type live), subdomains included, internal links excluded. RankHub Authority = rank ÷ 10. Dofollow domains % = (referring_domains − referring_domains_nofollow) ÷ referring_domains. New/lost = timeseries_new_lost_summary by month for the last 6 months. The backlink list is one link per referring domain, sorted by link rank.`,
  };
}));

// ---------- Referring Domains ----------
registerTool('seo/referring-domains', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to list the domains linking to it.' };
  const res = await pull(dfs, E.blDomains, { ...BL_BASE(domain), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3 }, { ttlDays: BL_TTL, run: true });
  const r = first(res);
  const list = items(res);
  if (!list.length) return { state: 'empty', message: `No live referring domains for ${domain} in DataForSEO's index.`, source: sourceOf('DataForSEO Backlinks', [res]) };
  const { scored, counts } = authorityEngine.audit(list);
  const rows = scored.map(({ item: d, level, score, reasons }) => ({ domain: d.domain, authority: authorityEngine.authority(d.rank), backlinks: d.backlinks, pages: d.referring_pages, nofollow: pct(d.referring_pages_nofollow || 0, d.referring_pages || 0), firstSeen: d.first_seen ? day(d.first_seen) : null, spam: d.backlinks_spam_score, country: Object.keys(d.referring_links_countries || {}).filter(Boolean)[0] || null, platform: Object.keys(d.referring_links_platform_types || {})[0] || null, tld: Object.keys(d.referring_links_tld || {})[0] || null, level, toxicity: score, reasons: reasons.join('; ') }));
  const hist = [0, 20, 40, 60, 80].map((lo) => ({ label: `${lo}-${lo + 19}`, n: rows.filter((x) => x.authority != null && x.authority >= lo && x.authority < lo + 20).length }));
  const dofollowDomains = rows.filter((x) => x.nofollow != null && x.nofollow < 100).length;
  return {
    state: 'ok',
    kpis: [
      { label: 'Referring domains', value: r.total_count ?? rows.length, sub: `live · showing ${rows.length} by authority` },
      { label: 'Avg authority', value: r0(avg(rows.map((x) => x.authority))), sub: 'fetched set' },
      { label: 'With dofollow links', value: `${pct(dofollowDomains, rows.length)}%`, sub: 'of fetched domains' },
      { label: 'Flagged', value: counts.toxic + counts.suspect, sub: `${counts.toxic} toxic · ${counts.suspect} suspect (fetched set)` },
    ],
    charts: [{ id: 'rd-auth', type: 'bar', title: 'Referring domains by authority', labels: hist.map((h) => h.label), datasets: [{ label: 'Domains', data: hist.map((h) => h.n) }] }],
    tables: [{
      title: `Referring domains (${rows.length} of ${r.total_count ?? rows.length})`,
      columns: [{ key: 'domain', label: 'Domain' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow %', align: 'right' }, { key: 'firstSeen', label: 'First seen' }, { key: 'tld', label: 'TLD' }, { key: 'country', label: 'Country' }, { key: 'platform', label: 'Platform' }, { key: 'spam', label: 'Spam', align: 'right' }, { key: 'level', label: 'Risk' }, { key: 'reasons', label: 'Why' }],
      rows,
    }],
    source: sourceOf('DataForSEO Backlinks referring_domains', [res]),
    computed: `Live referring domains (subdomains included, internal excluded), sorted by DataForSEO rank. Authority = rank ÷ 10. Nofollow % = referring_pages_nofollow ÷ referring_pages. ${authorityEngine.explain()} Referring-domain rows carry no IP, so the IP/subnet signals are not applied on this page (see Backlink Audit).`,
  };
}));

// ---------- Backlink Audit ----------
registerTool('seo/backlink-audit', guard(async ({ input, dfs }) => {
  const domain = cleanDomain(input.domain);
  if (!domain) return { state: 'empty', message: 'Enter a domain to score its backlinks for toxicity.' };
  const [summary, links] = await Promise.all([
    pull(dfs, E.blSummary, { ...BL_BASE(domain), internal_list_limit: 5 }, { ttlDays: BL_TTL, run: true }),
    pull(dfs, E.blList, { ...BL_BASE(domain), mode: 'as_is', limit: 100, order_by: ['backlink_spam_score,desc', 'rank,asc'] }, { ttlDays: BL_TTL, run: true }),
  ]);
  const s = first(summary);
  const list = items(links);
  if (!list.length) return { state: 'empty', message: `No live backlinks for ${domain} in DataForSEO's index.`, source: sourceOf('DataForSEO Backlinks', [summary, links]) };
  const { scored, counts } = authorityEngine.audit(list);
  const reasonCount = new Map();
  for (const x of scored) for (const rsn of x.reasons) { const k = rsn.replace(/\(.*\)|\d+/g, '').trim(); reasonCount.set(k, (reasonCount.get(k) || 0) + 1); }
  const flagged = scored.filter((x) => x.level !== 'clean').sort((a, b) => b.score - a.score);
  const rows = flagged.map(({ item: b, level, score, reasons }) => ({ level, score, reasons: reasons.join('; '), urlFrom: b.url_from, domain: b.domain_from, authority: authorityEngine.authority(b.domain_from_rank), anchor: b.anchor || (b.alt ? `[img] ${b.alt}` : null), dofollow: b.dofollow ? 'dofollow' : 'nofollow', urlTo: b.url_to, firstSeen: b.first_seen ? day(b.first_seen) : null, spam: b.backlink_spam_score }));
  const disavow = [...new Set(flagged.filter((x) => x.level === 'toxic').map((x) => x.item.domain_from))].map((d) => ({ line: `domain:${d}` }));
  const share = pct(counts.toxic, scored.length);
  return {
    state: 'ok',
    kpis: [
      { label: 'Toxic', value: counts.toxic, sub: `of ${scored.length} links scored` },
      { label: 'Suspect', value: counts.suspect, sub: 'worth a look' },
      { label: 'Clean', value: counts.clean, sub: 'no signal fired' },
      { label: 'Toxic share', value: `${share}%`, sub: 'in the scored set' },
      { label: 'Backlinks (index)', value: s?.backlinks ?? '—', sub: s ? `${s.referring_domains} referring domains · spam ${s.backlinks_spam_score ?? '—'}` : '' },
    ],
    charts: [
      { id: 'ba-levels', type: 'doughnut', title: 'Risk split', labels: ['toxic', 'suspect', 'clean'], datasets: [{ label: 'Links', data: [counts.toxic, counts.suspect, counts.clean] }] },
      { id: 'ba-reasons', type: 'bar', title: 'Signals fired', labels: [...reasonCount.keys()], datasets: [{ label: 'Links', data: [...reasonCount.values()] }] },
    ],
    tables: [
      { title: `Flagged links (${rows.length})`, columns: [{ key: 'level', label: 'Risk' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'reasons', label: 'Why' }, { key: 'urlFrom', label: 'Source page' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'anchor', label: 'Anchor' }, { key: 'dofollow', label: 'Follow' }, { key: 'spam', label: 'DFS spam', align: 'right' }, { key: 'urlTo', label: 'Target' }, { key: 'firstSeen', label: 'First seen' }], rows, note: rows.length ? 'Review before acting: a heuristic flags, a human decides.' : 'Nothing flagged in the 100 links scored.' },
      { title: 'Disavow draft (toxic domains)', columns: [{ key: 'line', label: 'disavow.txt line' }], rows: disavow, note: 'Export as CSV, review, then upload to Search Console\'s disavow tool yourself. RankHub never submits it.' },
    ],
    source: sourceOf('DataForSEO Backlinks + RankHub toxicity heuristic', [summary, links]),
    computed: `Scored the 100 live links with the highest DataForSEO spam score (then lowest rank) — the riskiest slice of the profile, not a random sample, so the shares above describe that slice. ${authorityEngine.explain()}`,
  };
}));

// ---------- Organic Traffic Insights (Batch G a: Search Console + GA4 per landing page, $0) ----------
registerTool('seo/traffic-insights', async ({ workspace, project, input = {} }) => {
  const needsCard = {
    state: 'needs',
    message: 'Search Console and GA4 per-page data needs the Google connector for this workspace.',
    needs: { what: 'Google Search Console + GA4 (OAuth)', envVar: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET', how: 'Connect Google under Settings → Connectors; the workspace owner grants consent. No estimate is shown in its place.' },
    actions: [{ label: 'Connectors', href: '/settings/connectors' }],
    source: { name: 'Google Search Console + GA4 (not connected)', fetchedAt: nowIso(), cost: 0, cached: false },
    computed: 'Once connected: clicks, impressions, CTR and position per landing page from Search Console merged with GA4 sessions and key events per page. Nothing here is estimated from third-party data.',
  };
  if (!project) return { state: 'empty', message: 'Create a project to pick its Search Console site and GA4 property.', actions: [{ label: 'New project', href: '/projects/new' }] };
  // BQ-07: the same per-project Google connection the /traffic pages read (google.state(workspace, project)), not a
  // separate check; the needs card points at the same Get Started page and names what is missing for THIS project.
  const ready = await actuals.readiness(workspace, project);
  if (!ready.st?.configured && ready.st) return { ...needsCard, message: 'This deployment has no Google OAuth client yet, so the Google connector cannot be connected for any workspace.', actions: [] };
  if (!ready.st?.connected) return { ...needsCard, message: 'The Google connector is not connected for this workspace yet. One Connect Google click (read-only) brings Search Console and GA4 in here and on the Traffic pages.', actions: [{ label: 'Connect Google', href: `/traffic/get-started?project=${project.id}` }] };
  if (!ready.gsc && !ready.ga4) {
    return { ...needsCard, message: `Google is connected, but no Search Console site or GA4 property is picked for ${project.domain}.`, needs: { what: 'a Search Console site and GA4 property for this project', envVar: '', how: 'Traffic → Get Started → pick both for this project.' }, actions: [{ label: 'Get Started', href: `/traffic/get-started?project=${project.id}` }] };
  }
  const range = google.rangeFor(input.date);
  const win = actuals.gscWindow(range.days);
  const [gsc, ga4] = await Promise.all([
    ready.gsc ? actuals.gscByPage(workspace, project, range.days) : Promise.resolve({ skipped: true }),
    ready.ga4 ? actuals.ga4OrganicByPage(workspace, project, range) : Promise.resolve({ skipped: true }),
  ]);
  const paths = new Set([...(gsc.map?.keys() || []), ...(ga4.map?.keys() || [])]);
  const rows = [...paths].map((p) => {
    const g = gsc.map?.get(p);
    const a = ga4.map?.get(p);
    return {
      page: p, url: g?.url || null,
      clicks: g ? g.clicks : (gsc.map ? 0 : null), impressions: g ? g.impressions : (gsc.map ? 0 : null),
      ctr: g ? Math.round(g.ctr * 1000) / 10 : null, position: g?.position != null ? Math.round(g.position * 10) / 10 : null,
      sessions: a ? a.sessions : (ga4.map ? 0 : null), engaged: a ? a.engaged : null,
      engagement: a && a.sessions ? Math.round((a.engaged / a.sessions) * 1000) / 10 : null,
      keyEvents: a ? a.keyEvents : null,
      clickToSession: g && a && g.clicks ? Math.round((a.sessions / g.clicks) * 100) / 100 : null,
    };
  }).sort((x, y) => (y.clicks ?? -1) - (x.clicks ?? -1) || (y.sessions ?? -1) - (x.sessions ?? -1));
  const sum = (k) => rows.reduce((n, r) => n + (r[k] || 0), 0);
  const clicks = sum('clicks');
  const impressions = sum('impressions');
  const notes = [];
  if (gsc.error) notes.push(`Search Console request failed: ${gsc.error}`);
  if (ga4.error) notes.push(`GA4 request failed: ${ga4.error}`);
  if (gsc.skipped) notes.push('No Search Console site picked for this project (Traffic → Get Started): clicks and impressions are blank.');
  if (ga4.skipped) notes.push('No GA4 property picked for this project (Traffic → Get Started): sessions are blank.');
  const bothFailed = !gsc.map && !ga4.map;
  // Pages with impressions but almost no clicks: title / description candidates.
  const lowCtr = rows.filter((r) => (r.impressions || 0) >= 100 && r.ctr != null && r.ctr < 1).slice(0, 25);
  const top = rows.slice(0, 12);
  return {
    state: bothFailed ? 'error' : rows.length ? 'ok' : 'empty',
    message: bothFailed ? notes.join(' ') : rows.length ? (notes.length ? notes.join(' ') : undefined) : `Google returned no organic landing pages for ${project.domain} in the last ${range.days} days.`,
    kpis: [
      { label: 'Organic clicks (GSC)', value: gsc.map ? clicks : '—', sub: `${win.startDate} to ${win.endDate}` },
      { label: 'Impressions (GSC)', value: gsc.map ? impressions : '—', sub: gsc.map && impressions ? `CTR ${Math.round((clicks / impressions) * 1000) / 10}%` : '' },
      { label: 'Organic sessions (GA4)', value: ga4.map ? ga4.sessions : '—', sub: ga4.map ? `property ${ga4.propertyId}, channel = Organic Search, last ${range.days} days` : '' },
      { label: 'Landing pages', value: rows.length, sub: 'in either source' },
    ],
    charts: top.length ? [{ id: 'oti', type: 'bar', title: 'Top landing pages: clicks vs sessions', labels: top.map((r) => r.page), datasets: [{ label: 'GSC clicks', data: top.map((r) => r.clicks || 0) }, { label: 'GA4 sessions', data: top.map((r) => r.sessions || 0) }] }] : [],
    tables: [
      { title: `Landing pages (${rows.length})`, columns: [{ key: 'page', label: 'Page', link: 'url' }, { key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' }, { key: 'impressions', label: 'Impressions', align: 'right', kind: 'int' }, { key: 'ctr', label: 'CTR %', align: 'right' }, { key: 'position', label: 'Avg pos.', align: 'right' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'engagement', label: 'Engaged %', align: 'right' }, { key: 'keyEvents', label: 'Key events', align: 'right', kind: 'int' }, { key: 'clickToSession', label: 'Sessions / click', align: 'right' }], rows: rows.slice(0, 500), note: notes.length ? notes.join(' ') : undefined },
      { title: `Low CTR pages (${lowCtr.length})`, columns: [{ key: 'page', label: 'Page', link: 'url' }, { key: 'impressions', label: 'Impressions', align: 'right', kind: 'int' }, { key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' }, { key: 'ctr', label: 'CTR %', align: 'right' }, { key: 'position', label: 'Avg pos.', align: 'right' }], rows: lowCtr, note: lowCtr.length ? 'At least 100 impressions and under 1% CTR: rewrite the title and meta description first.' : 'No page has 100+ impressions under 1% CTR.' },
    ],
    extra: { connection: { projectId: project.id, siteUrl: ready.st?.connector?.siteUrl || null, propertyId: ready.st?.connector?.propertyId || null } },
    source: { name: `Google Search Console${gsc.siteUrl ? ` (${gsc.siteUrl})` : ''} + GA4${ga4.propertyId ? ` (property ${ga4.propertyId})` : ''}`, fetchedAt: nowIso(), cost: 0, cached: false },
    computed: `Search Console searchAnalytics.query, dimension page, ${win.startDate} to ${win.endDate} (GSC lags about 2 days). GA4 runReport, dimension landingPage, metrics sessions / engagedSessions / keyEvents, filtered to sessionDefaultChannelGroup = Organic Search, ${range.startDate} to ${range.endDate}. Rows are joined on the URL path (host, query string and trailing slash removed, lowercase). CTR = clicks / impressions; average position is impression-weighted. Sessions / click compares GA4 organic sessions with GSC clicks for the same page: well under 1 often means consent-mode or tagging gaps, well over 1 means other search engines also send visits. Both APIs are free; no estimate is mixed in.`,
  };
});
