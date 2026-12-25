// SEO domain lane (phase G, lane A). Supersedes phase B's Domain Overview, Organic
// Rankings, Top Pages, Compare Domains and Keyword Gap handlers: index.js loads this
// module right after seo.js, so these registrations win. Phase B's exported helpers
// (labsLocation, cleanDomain) are reused; the private ones are copied below.
//
// Cost policy (same as phase B):
//   - the PRIMARY call runs whenever its input is present (domain_rank_overview,
//     ranked_keywords, relevant_pages — cached 7 days);
//   - every SECONDARY call runs only with input.run (the Run button) and is PEEKED from
//     api_cache otherwise, at $0; the price of a Run is written next to the button;
//   - history lives in our own tables (domain_snapshots, page_snapshots) so the trend
//     chart, Growth report and Traffic Δ read from disk, never from a paid call.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { cacheKey, extractResult, DataForSeoError, PRICE_ESTIMATE } from '../data/dataforseo.js';
import { locationName, LANGUAGE } from '../data/locations.js';
import * as difficulty from '../engines/difficulty.js';
import * as authorityEngine from '../engines/authority.js';
import * as text from '../engines/text.js';
import { labsLocation, cleanDomain } from './seo.js';
import { priceHint, showPrices } from '../simple/prices.js';
import { pageOf, pagedTask, buildPager, quoteUsd } from '../engines/paging.js';

const LABS_TTL = 7;
const BL_TTL = 7;
const COUNTRY_TTL = 30;
const REFDOMAINS_TTL = 30;
const RANKED_LIMIT = 200;
const RANKED_TYPES = ['organic', 'featured_snippet', 'local_pack'];
const PAGES_LIMIT = 100;
const AI_DAYS = 90;
const GIANT_KEYWORDS = 1_000_000;

const E = {
  rankOverview: 'dataforseo_labs/google/domain_rank_overview/live',
  ranked: 'dataforseo_labs/google/ranked_keywords/live',
  competitors: 'dataforseo_labs/google/competitors_domain/live',
  kwIntersection: 'dataforseo_labs/google/domain_intersection/live',
  pages: 'dataforseo_labs/google/relevant_pages/live',
  history: 'dataforseo_labs/google/historical_rank_overview/live',
  subdomains: 'dataforseo_labs/google/subdomains/live',
  categories: 'dataforseo_labs/google/categories_for_domain/live',
  blSummary: 'backlinks/summary/live',
  blBulkRanks: 'backlinks/bulk_ranks/live',
  blBulkRefDomains: 'backlinks/bulk_referring_domains/live',
};

// Labs country databases for Compare by countries / country chips. Codes are Google
// geotarget criteria IDs as DataForSEO lists them (US/CA/AU confirmed in the doc mirror,
// UK/DE against the live locations_and_languages list on 2026-09-29).
export const COUNTRIES = [
  { code: 2840, iso: 'US', name: 'United States' },
  { code: 2826, iso: 'UK', name: 'United Kingdom' },
  { code: 2124, iso: 'CA', name: 'Canada' },
  { code: 2036, iso: 'AU', name: 'Australia' },
  { code: 2276, iso: 'DE', name: 'Germany' },
];
const CHIP_COUNTRIES = COUNTRIES.slice(0, 3);

// ---------- helpers (copied from seo.js; not exported there) ----------
async function peek(endpoint, task) {
  const key = cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task);
  const hit = await one('SELECT response, fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
  if (!hit) return null;
  const ageDays = (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000;
  if (ageDays > hit.ttl_days) return null;
  const raw = JSON.parse(hit.response);
  return { result: extractResult(raw), cost: 0, cached: true, fetchedAt: new Date(hit.fetched_at), task, raw, peeked: true };
}

async function pull(dfs, endpoint, task, { ttlDays = LABS_TTL, run = true } = {}) {
  if (run) return dfs.call(endpoint, task, { ttlDays });
  return peek(endpoint, task);
}

const first = (r) => r?.result?.[0] || null;
const items = (r) => first(r)?.items || [];
// Row paging (spec row 12): each page is its own paid call (same endpoint + offset); a cached page re-reads free.
async function pagerFor({ req, basePath, endpoint, baseTask, page, size, res }) {
  const total = first(res)?.total_count ?? null;
  const shown = items(res).length;
  const more = total != null ? page * size < total : shown >= size;
  const nextCached = more ? !!(await peek(endpoint, pagedTask(baseTask, page + 1, size)).catch(() => null)) : false;
  return buildPager({ basePath, query: req?.query, page, size, shown, total, endpoint, nextCached, auth: req?.auth });
}
const r0 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v)));
const r1 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 10) / 10);
const r2 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const pct = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
const day = (d) => new Date(d).toISOString().slice(0, 10);
const today = () => day(new Date());
const monthsAgo = (n) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n, 1); return day(d); };
const nowIso = () => new Date();
const enc = encodeURIComponent;
const price = (endpoint, n = 1) => r2(n * (PRICE_ESTIMATE[endpoint] ?? 0.05));
const usd = (v) => `$${Number(v || 0).toFixed(2)}`;

function sourceOf(name, calls) {
  const done = calls.filter(Boolean);
  return {
    name,
    fetchedAt: done.length ? new Date(Math.max(...done.map((c) => new Date(c.fetchedAt).getTime()))) : nowIso(),
    cost: r2(done.reduce((n, c) => n + (Number(c.cost) || 0), 0)) ?? 0,
    cached: done.length > 0 && done.every((c) => c.cached),
  };
}

// BUG-065: { paid, usd, line } for the calls a Run bought just now; null on a plain open or when prices are hidden.
export function runCostOf(calls, run, auth) {
  if (!run) return null;
  const bought = (calls || []).filter((c) => c && !c.cached);
  const usdTotal = Math.round(bought.reduce((n, c) => n + (Number(c.cost) || 0), 0) * 10000) / 10000;
  if (!showPrices(auth)) return { paid: bought.length, usd: null, line: `This run fetched ${bought.length} new call${bought.length === 1 ? '' : 's'}.` };
  return { paid: bought.length, usd: usdTotal, line: bought.length ? `This run cost $${usdTotal.toFixed(4)} across ${bought.length} paid call${bought.length === 1 ? '' : 's'} (DataForSEO's reported charge).` : 'This run spent $0: everything came from the cache.' };
}

function guard(fn) {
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
const bucketOf = (pos) => (pos == null ? null : pos <= 3 ? 'top3' : pos <= 10 ? '4-10' : pos <= 20 ? '11-20' : pos <= 50 ? '21-50' : '51-100');

function kwRow(kd) {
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
    features: feats.length,
    featureList: feats,
    updated: ki.last_updated_time ? day(ki.last_updated_time.replace(' +00:00', 'Z').replace(' ', 'T')) : null,
    kwHref: `/seo/keyword-overview?keyword=${enc(kd?.keyword || '')}&run=1`,
  };
}
function kdMethodNote(rows) {
  const n = rows.length;
  const ours = rows.filter((r) => r.kdMethod === 'rankhub').length;
  const dfs = rows.filter((r) => r.kdMethod === 'dataforseo').length;
  const weights = Object.entries(difficulty.WEIGHTS).map(([k, v]) => `${k} ${(v * 100).toFixed(1)}%`).join(', ');
  return `KD: ${ours} of ${n} keywords use the RankHub formula over the top-10 backlink averages (weights ${weights}), ${dfs} fall back to DataForSEO's keyword_difficulty, ${n - ours - dfs} have no difficulty data.`;
}

// A competitor domain that is one of our projects deep-links through ?d= (app.js
// switches the project); anything else opens as a plain domain.
function domainHref(d, projects) {
  const dom = cleanDomain(d);
  return (projects || []).some((p) => cleanDomain(p.domain) === dom) ? `/seo/domain-overview?d=${enc(dom)}` : `/seo/domain-overview?domain=${enc(dom)}`;
}

const pickTab = (input, keys) => (keys.includes(input.tab) ? input.tab : keys[0]);

// ---------- domain_snapshots ----------
// URL / subfolder history from our own page_snapshots (the Semrush url_rank_history and
// subfolder_rank_history shape). Labs has no path-level history endpoint — historical_rank_overview
// is domain-granularity — so these series are built only from snapshots RankHub itself stored on
// Top Pages fetches: one row per page per fetch day, folded to the last snapshot of each month.
// Stored rows only, $0; a page or folder with no snapshots has no history, never an estimate.
export function pageHistorySeries(snaps) {
  const byMonth = new Map();
  for (const s of snaps || []) {
    const d = String(s.snapshot_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const month = d.slice(0, 7);
    const prev = byMonth.get(month);
    if (!prev || d >= prev.date) byMonth.set(month, { month, date: d, traffic: s.organic_etv == null ? null : Math.round(Number(s.organic_etv)), keywords: s.organic_keywords ?? null });
  }
  const months = [...byMonth.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
  return months.map((m, i) => ({ ...m, dTraffic: i && months[i - 1].traffic != null && m.traffic != null ? m.traffic - months[i - 1].traffic : null })).reverse();
}

// Latest-per-page rows folded into first-path-segment folders: '/roof-repair/x' -> '/roof-repair',
// the home page and other root-level pages -> '(root)'. Traffic and keywords are plain sums of the
// stored page rows, never scaled up to the whole site.
export function subfolderRollup(latestRows) {
  const by = new Map();
  for (const r of latestRows || []) {
    let seg = '(root)';
    try {
      const parts = new URL(r.page).pathname.split('/').filter(Boolean);
      if (parts.length) seg = `/${parts[0]}`;
    } catch { /* a stored page that is not a URL keeps the root bucket */ }
    const g = by.get(seg) || { folder: seg, pages: 0, traffic: 0, keywords: 0 };
    g.pages++;
    g.traffic += r.organic_etv == null ? 0 : Number(r.organic_etv);
    g.keywords += r.organic_keywords == null ? 0 : Number(r.organic_keywords);
    by.set(seg, g);
  }
  return [...by.values()].map((g) => ({ ...g, traffic: Math.round(g.traffic) })).sort((a, b) => b.traffic - a.traffic);
}

// Monthly subfolder series (subfolder_rank_history shape): every stored snapshot folded by
// folder and month. A folder's month value sums, per page, that page's LAST snapshot inside the
// month — pages are never double-counted within a month, and a month with no fetch for a page
// contributes nothing for that page (no carry-forward, no estimate).
export function subfolderHistorySeries(snaps) {
  const folderOf = (page) => {
    try {
      const parts = new URL(page).pathname.split('/').filter(Boolean);
      return parts.length ? `/${parts[0]}` : '(root)';
    } catch { return '(root)'; }
  };
  const lastInMonth = new Map(); // folder|month|page -> {date, traffic, keywords}
  for (const s of snaps || []) {
    const d = String(s.snapshot_date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const key = `${folderOf(s.page)}|${d.slice(0, 7)}|${s.page}`;
    const prev = lastInMonth.get(key);
    if (!prev || d >= prev.date) lastInMonth.set(key, { date: d, traffic: s.organic_etv == null ? 0 : Number(s.organic_etv), keywords: s.organic_keywords == null ? 0 : Number(s.organic_keywords) });
  }
  const byFolderMonth = new Map();
  for (const [key, v] of lastInMonth) {
    const [folder, month] = key.split('|');
    const g = byFolderMonth.get(`${folder}|${month}`) || { folder, month, pages: 0, traffic: 0, keywords: 0 };
    g.pages++;
    g.traffic += v.traffic;
    g.keywords += v.keywords;
    byFolderMonth.set(`${folder}|${month}`, g);
  }
  return [...byFolderMonth.values()]
    .map((g) => ({ ...g, traffic: Math.round(g.traffic) }))
    .sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : a.month < b.month ? 1 : -1));
}

const RANGE_MONTHS = { '1m': 1, '6m': 6, '1y': 12, '2y': 24, all: null };
export function rangeStart(range) {
  const n = RANGE_MONTHS[range] ?? 6;
  return n == null ? '2020-10-01' : monthsAgo(n);
}

function snapshotFromMetrics(m) {
  const o = m?.organic || {};
  const p = m?.paid || {};
  return {
    organic_keywords: o.count ?? null,
    organic_etv: r2(o.etv),
    paid_keywords: p.count ?? null,
    paid_etv: r2(p.etv),
    pos_1: o.pos_1 ?? null,
    pos_2_3: o.pos_2_3 ?? null,
    pos_4_10: o.pos_4_10 ?? null,
    pos_11_20: o.pos_11_20 ?? null,
    pos_21_50: o.pos_21_30 == null ? null : (o.pos_21_30 || 0) + (o.pos_31_40 || 0) + (o.pos_41_50 || 0),
    pos_51_100: o.pos_51_60 == null ? null : (o.pos_51_60 || 0) + (o.pos_61_70 || 0) + (o.pos_71_80 || 0) + (o.pos_81_90 || 0) + (o.pos_91_100 || 0),
  };
}

const SNAP_COLS = ['organic_keywords', 'organic_etv', 'paid_keywords', 'paid_etv', 'pos_1', 'pos_2_3', 'pos_4_10', 'pos_11_20', 'pos_21_50', 'pos_51_100', 'referring_domains', 'backlinks', 'authority'];

// Upsert one day. NULL never overwrites a value another source already wrote for that day.
export async function saveSnapshot({ workspaceId = null, domain, loc, date, source, ...vals }) {
  const cols = SNAP_COLS.map((c) => vals[c] ?? null);
  await q(
    `INSERT INTO domain_snapshots (workspace_id, domain, location_code, snapshot_date, ${SNAP_COLS.join(', ')}, source) VALUES (?, ?, ?, ?, ${SNAP_COLS.map(() => '?').join(', ')}, ?)
     ON DUPLICATE KEY UPDATE ${SNAP_COLS.map((c) => `${c} = COALESCE(VALUES(${c}), ${c})`).join(', ')}, source = VALUES(source)`,
    [workspaceId, domain, loc, date, ...cols, source],
  );
}

export async function loadSnapshots(domain, loc, range) {
  const rows = await q('SELECT snapshot_date, organic_keywords, organic_etv, paid_keywords, paid_etv, pos_1, pos_2_3, pos_4_10, pos_11_20, pos_21_50, pos_51_100, referring_domains, backlinks, authority, source FROM domain_snapshots WHERE domain = ? AND location_code = ? AND snapshot_date >= ? ORDER BY snapshot_date', [domain, loc, rangeStart(range)]);
  return rows.map((r) => ({ ...r, date: day(r.snapshot_date), organic_etv: r.organic_etv == null ? null : Number(r.organic_etv), paid_etv: r.paid_etv == null ? null : Number(r.paid_etv) }));
}

// Labs history items (year, month, metrics) -> one row per month, first of the month.
async function upsertHistory(workspaceId, domain, loc, hist) {
  for (const h of items(hist)) {
    if (!h?.year || !h?.month) continue;
    await saveSnapshot({ workspaceId, domain, loc, date: `${h.year}-${String(h.month).padStart(2, '0')}-01`, source: 'labs_history', ...snapshotFromMetrics(h.metrics) });
  }
}

// Trend charts over the snapshot rows. Exported for Compare Domains and tests.
export function trendCharts(prefix, snaps, { title = 'Estimated traffic' } = {}) {
  const labels = snaps.map((s) => s.date);
  return [
    { id: `${prefix}-traffic`, type: 'line', title, labels, datasets: [{ label: 'Organic', data: snaps.map((s) => r0(s.organic_etv)) }, { label: 'Paid', data: snaps.map((s) => r0(s.paid_etv)) }], note: 'RankHub domain_snapshots: monthly rows from DataForSEO Labs historical_rank_overview (backfill) plus one row per fresh domain_rank_overview fetch.' },
    { id: `${prefix}-buckets`, type: 'bar', title: 'Keywords by position', labels, datasets: [
      { label: 'Top 3', data: snaps.map((s) => (s.pos_1 == null ? null : (s.pos_1 || 0) + (s.pos_2_3 || 0))) },
      { label: '4-10', data: snaps.map((s) => s.pos_4_10) },
      { label: '11-20', data: snaps.map((s) => s.pos_11_20) },
      { label: '21-50', data: snaps.map((s) => s.pos_21_50) },
      { label: '51-100', data: snaps.map((s) => s.pos_51_100) },
    ], options: { scales: { x: { stacked: true }, y: { stacked: true } } }, note: 'Same rows; stacked by position bucket.' },
  ];
}

// Compare Domains trend: one line per domain over the union of snapshot dates.
export function compareTrend(domains, snapsByDomain) {
  const dates = [...new Set(domains.flatMap((d) => (snapsByDomain[d] || []).map((s) => s.date)))].sort();
  const collecting = domains.filter((d) => !(snapsByDomain[d] || []).length);
  const datasets = domains.filter((d) => !collecting.includes(d)).map((d) => {
    const byDate = new Map((snapsByDomain[d] || []).map((s) => [s.date, r0(s.organic_etv)]));
    return { label: d, data: dates.map((x) => byDate.get(x) ?? null) };
  });
  return { chart: datasets.length ? { id: 'cd-trend', type: 'line', title: 'Estimated organic traffic over time', labels: dates, datasets, options: { spanGaps: true }, note: `RankHub domain_snapshots.${collecting.length ? ` Collecting for ${collecting.join(', ')}: no snapshot yet (a fresh fetch or a Domain Overview backfill writes one).` : ''}` } : null, collecting, dates };
}

// Growth report: the last snapshot of each month, then month-over-month deltas.
export function growthRows(snaps) {
  const byMonth = new Map();
  for (const s of snaps) byMonth.set(s.date.slice(0, 7), s); // ordered by date: the last one wins
  const months = [...byMonth.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const rows = [];
  for (let i = 0; i < months.length; i++) {
    const [month, s] = months[i];
    const p = i ? months[i - 1][1] : null;
    const d = (k, v) => (p && p[k] != null && v != null ? r0(v - p[k]) : null);
    const t10 = s.pos_1 == null ? null : (s.pos_1 || 0) + (s.pos_2_3 || 0) + (s.pos_4_10 || 0);
    const pt10 = !p || p.pos_1 == null ? null : (p.pos_1 || 0) + (p.pos_2_3 || 0) + (p.pos_4_10 || 0);
    rows.push({
      month, source: s.source,
      keywords: s.organic_keywords, dKeywords: d('organic_keywords', s.organic_keywords),
      traffic: r0(s.organic_etv), dTraffic: d('organic_etv', s.organic_etv),
      paidKeywords: s.paid_keywords, dPaidKeywords: d('paid_keywords', s.paid_keywords),
      paidTraffic: r0(s.paid_etv), dPaidTraffic: d('paid_etv', s.paid_etv),
      top10: t10, dTop10: t10 != null && pt10 != null ? t10 - pt10 : null,
      refDomains: s.referring_domains, dRefDomains: d('referring_domains', s.referring_domains),
    });
  }
  return rows.reverse();
}

// ---------- verdict chip ----------
// First matching rule wins; the list is the documentation. Inputs come from the same
// numbers the KPI strip shows (Labs organic metrics + Backlinks summary when fetched).
export const VERDICT_RULES = [
  { label: 'Suspicious link profile', tone: 'bad', when: (f) => f.spamScore != null && f.spamScore > 50, why: 'DataForSEO backlinks_spam_score above 50: more than half of the backlinks look spammy (Backlink Audit has the per-link toxicity breakdown).' },
  { label: 'Not ranking', tone: 'bad', when: (f) => !(f.keywords > 0), why: 'Zero keywords in the top 100 of this Labs database.' },
  { label: 'No page-1 rankings', tone: 'warn', when: (f) => f.top10 === 0, why: 'Keywords exist but none sits in the top 10, so estimated traffic stays near zero.' },
  { label: 'Lacks organic traffic', tone: 'warn', when: (f) => f.etv != null && f.etv < 10, why: 'Estimated organic traffic under 10 visits per month despite ranking keywords.' },
  { label: 'Thin link profile', tone: 'warn', when: (f) => f.refDomains != null && f.refDomains < 10, why: 'Fewer than 10 referring domains.' },
  { label: 'Ranking and earning traffic', tone: 'good', when: () => true, why: 'Page-1 rankings, measurable traffic and no link-profile flag.' },
];
export function verdictFor(f) {
  const rule = VERDICT_RULES.find((r) => r.when(f));
  return { label: rule.label, tone: rule.tone, why: rule.why };
}
export function verdictDoc() {
  return `Verdict chip: first matching rule wins — ${VERDICT_RULES.map((r) => `"${r.label}" (${r.tone}): ${r.why}`).join(' · ')}`;
}

// ---------- AI Visibility strip (our ai_runs, never a vendor number) ----------
const ENGINE_ORDER = ['chatgpt', 'gemini', 'perplexity', 'claude'];
function parseJson(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v) || []; } catch { return []; }
}
async function loadAiRuns(projectId) {
  return q('SELECT prompt, engine, answer, mentions_domain, cited_domains FROM ai_runs WHERE project_id = ? AND error IS NULL AND run_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY run_at DESC LIMIT 2000', [projectId, AI_DAYS]).catch(() => []);
}
async function aiVisibility(project, domain, projects = []) {
  // BUG-065: the AI strip matches on the domain, so a workspace project's own domain is recognised even when a different
  // project is selected (or the request arrived without ?project=); the open project wins when it matches.
  const own = [project, ...(projects || [])].find((p) => p && cleanDomain(p.domain) === domain) || null;
  if (own) project = own;
  if (!project || cleanDomain(project.domain) !== domain) return { state: 'na', days: AI_DAYS, message: `AI visibility is tracked per project from our own prompt runs; ${domain} is not the current project, so there is nothing to show here.` };
  const rows = await loadAiRuns(project.id);
  if (!rows.length) return { state: 'collecting', days: AI_DAYS, message: `No prompt runs for ${domain} in the last ${AI_DAYS} days. Add prompts under AI › Prompt Tracking; the strip fills after the first run.` };
  const per = new Map();
  const prompts = new Set();
  const citedPages = new Set();
  for (const r of rows) {
    prompts.add(r.prompt);
    const e = per.get(r.engine) || { engine: r.engine, runs: 0, mentions: 0, cited: 0 };
    e.runs++;
    if (r.mentions_domain) e.mentions++;
    if (parseJson(r.cited_domains).map(cleanDomain).includes(domain)) e.cited++;
    for (const m of String(r.answer || '').matchAll(/https?:\/\/[^\s)\]"'<>]+/g)) { const u = m[0]; if (cleanDomain(u) === domain) citedPages.add(u.replace(/[.,;:]+$/, '')); }
    per.set(r.engine, e);
  }
  const engines = [...per.values()].sort((a, b) => (ENGINE_ORDER.indexOf(a.engine) + 100) % 100 - (ENGINE_ORDER.indexOf(b.engine) + 100) % 100);
  return { state: 'ok', days: AI_DAYS, engines, runs: rows.length, prompts: prompts.size, citedPages: citedPages.size, mentions: engines.reduce((n, e) => n + e.mentions, 0) };
}

// ---------- Domain Overview ----------
const DO_TABS = [{ key: 'overview', label: 'Overview' }, { key: 'growth', label: 'Growth report' }, { key: 'countries', label: 'Compare by countries' }];

registerTool('seo/domain-overview', guard(async ({ req, workspace, project, projects, input, dfs }) => {
  const domain = cleanDomain(input.domain);
  const tab = pickTab(input, DO_TABS.map((t) => t.key));
  const ai = await aiVisibility(project, domain, projects);
  const shell = { view: 'seo-domain-overview', tabs: DO_TABS, extra: { ai } };
  if (!domain) return { ...shell, state: 'empty', message: 'Enter a domain to see its organic and paid footprint.' };
  const loc = labsLocation(input.location);
  const wid = workspace?.id ?? null;
  const base = { target: domain, location_code: loc, language_code: LANGUAGE };
  const overview = await pull(dfs, E.rankOverview, base, { ttlDays: LABS_TTL, run: true });
  const m = items(overview)[0]?.metrics || null;
  if (m && !overview.cached) await saveSnapshot({ workspaceId: wid, domain, loc, date: today(), source: 'labs_overview', ...snapshotFromMetrics(m) });
  if (!m) return { ...shell, state: 'empty', message: `DataForSEO Labs has no ranking data for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [overview]) };

  const run = input.run;
  // Run only pays for what the open tab shows: overview = all four, growth = history, countries = none of these.
  const opts = { ttlDays: LABS_TTL, run: run && tab === 'overview' };
  const historyOpts = { ttlDays: LABS_TTL, run: run && tab !== 'countries' };
  const historyTask = { ...base, date_from: rangeStart(input.range) };
  const [competitors, topKw, history, summary] = await Promise.all([
    pull(dfs, E.competitors, { ...base, limit: 10, exclude_top_domains: true }, opts),
    pull(dfs, E.ranked, { ...base, limit: 10, item_types: ['organic'], order_by: ['ranked_serp_element.serp_item.etv,desc'] }, opts),
    pull(dfs, E.history, historyTask, historyOpts),
    pull(dfs, E.blSummary, overviewSummaryTask(domain), { ttlDays: BL_TTL, run: run && tab === 'overview' }),
  ]);
  if (history) await upsertHistory(wid, domain, loc, history);
  const s = first(summary);
  if (s && !summary.cached) await saveSnapshot({ workspaceId: wid, domain, loc, date: today(), source: 'backlinks_summary', referring_domains: s.referring_domains ?? null, backlinks: s.backlinks ?? null, authority: authorityEngine.authority(s.rank) });
  const snaps = await loadSnapshots(domain, loc, input.range);

  const o = m.organic || {};
  const p = m.paid || {};
  const verdict = verdictFor({ keywords: o.count ?? 0, etv: o.etv ?? null, top10: top10(o), refDomains: s?.referring_domains ?? null, spamScore: s?.backlinks_spam_score ?? null });
  const kpis = [
    { label: 'RankHub Authority', value: s ? authorityEngine.authority(s.rank) : '—', sub: s ? 'Backlinks rank ÷ 10' : 'Run to fetch backlinks' },
    { label: 'Organic keywords', value: o.count ?? null, sub: `top 10: ${top10(o) ?? '—'} · top 3: ${top3(o) ?? '—'}` },
    { label: 'Est. organic traffic', value: r0(o.etv), sub: 'visits / month' },
    { label: 'Traffic cost', value: `$${(r0(o.estimated_paid_traffic_cost) ?? 0).toLocaleString('en-US')}`, sub: 'to buy the same clicks' },
    { label: 'Paid keywords', value: p.count ?? null, sub: `paid traffic ${r0(p.etv) ?? '—'} / mo` },
    { label: 'Ref. domains', value: s ? s.referring_domains : '—', sub: s ? `${(s.backlinks ?? 0).toLocaleString('en-US')} backlinks` : 'Run to fetch backlinks' },
    { label: 'Movement', value: `${o.is_up ?? 0} ↑ ${o.is_down ?? 0} ↓`, sub: `${o.is_new ?? 0} new · ${o.is_lost ?? 0} lost since last check` },
  ];
  const runPriceN = price(E.competitors) + price(E.ranked) + price(E.history) + price(E.blSummary);
  const runNote = `Press Run to fetch this block (the four secondary calls${priceHint(runPriceN, req.auth, { bare: true, sep: ', ' })}; anything fetched in the last 7 days shows at no cost).`;
  const trend = snaps.length >= 2
    ? { state: 'ok', points: snaps.length }
    : { state: 'collecting', points: snaps.length, message: snaps.length ? `One snapshot so far (${snaps[0].date}); the trend needs at least two. ${history ? 'Labs history returned no earlier months for this range.' : `Press Run to backfill from Labs historical_rank_overview (cached 7 days${priceHint(price(E.history), req.auth, { bare: true, sep: ', ' })}).`}` : `No snapshots yet. ${history ? 'Labs history returned nothing for this range.' : `Press Run to backfill from Labs historical_rank_overview ${priceHint(price(E.history), req.auth)}.`}` };
  const common = { state: 'ok', view: 'seo-domain-overview', tabs: DO_TABS, verdict, kpis, extra: { ai, trend, domain } };
  const kdRows = items(topKw).map((it) => kwRow(it.keyword_data));

  if (tab === 'growth') {
    const rows = growthRows(snaps);
    const delta = (key, label) => [{ key, label, align: 'right', kind: 'int' }, { key: `d${key[0].toUpperCase()}${key.slice(1)}`, label: 'Δ', align: 'right', kind: 'delta' }];
    return {
      ...common,
      state: rows.length >= 2 ? 'ok' : 'collecting',
      message: rows.length >= 2 ? undefined : trend.message,
      tables: [{
        title: `Month over month (${rows.length} months, ${input.range})`,
        columns: [{ key: 'month', label: 'Month' }, ...delta('keywords', 'Organic keywords'), ...delta('traffic', 'Organic traffic'), ...delta('top10', 'Top 10'), ...delta('paidKeywords', 'Paid keywords'), ...delta('paidTraffic', 'Paid traffic'), ...delta('refDomains', 'Ref. domains'), { key: 'source', label: 'Source', hidden: true }],
        rows,
        note: 'Each month = the last snapshot in that month; Δ = that month minus the previous one. Ref. domains fill only from a fresh backlinks/summary fetch (Run on the Overview tab).',
      }],
      source: sourceOf(`RankHub domain_snapshots (${snaps.length} rows) · DataForSEO Labs ${locationName(loc)}`, [overview, history]),
      computed: `Growth report reads domain_snapshots for ${domain} / ${locationName(loc)} since ${rangeStart(input.range)}: Labs historical_rank_overview months (backfilled on Run, date_from by the selected range) plus today's domain_rank_overview row. Δ is a plain difference, never a projection. ${verdictDoc()}`,
    };
  }

  if (tab === 'countries') {
    const countryRun = run;
    const calls = await Promise.all(COUNTRIES.map((c) => (c.code === loc ? overview : pull(dfs, E.rankOverview, { target: domain, location_code: c.code, language_code: LANGUAGE }, { ttlDays: COUNTRY_TTL, run: countryRun }))));
    const rows = COUNTRIES.map((c, i) => {
      const cm = items(calls[i])[0]?.metrics || null;
      const co = cm?.organic || {};
      const cp = cm?.paid || {};
      return { country: `${c.iso} · ${c.name}`, keywords: cm ? co.count ?? null : null, traffic: cm ? r0(co.etv) : null, cost: cm ? r0(co.estimated_paid_traffic_cost) : null, top10: cm ? top10(co) : null, paidKeywords: cm ? cp.count ?? null : null, paidTraffic: cm ? r0(cp.etv) : null, fetched: cm ? 'yes' : 'not fetched' };
    });
    const missing = calls.filter((x) => !x).length;
    return {
      ...common,
      charts: [{ id: 'do-countries', type: 'bar', title: 'Organic keywords by country database', labels: rows.map((r) => r.country.slice(0, 2)), datasets: [{ label: 'Organic keywords', data: rows.map((r) => r.keywords || 0) }], note: missing ? `${missing} countries not fetched yet.` : undefined }],
      tables: [{
        title: 'Same domain across Labs country databases',
        columns: [{ key: 'country', label: 'Country' }, { key: 'keywords', label: 'Organic keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Organic traffic', align: 'right', kind: 'int' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }, { key: 'paidTraffic', label: 'Paid traffic', align: 'right', kind: 'int' }, { key: 'fetched', label: 'Data' }],
        rows,
        note: missing ? `Press Run to fetch the ${missing} missing countries (${missing} Labs domain_rank_overview calls${priceHint(price(E.rankOverview, missing), req.auth, { bare: true, sep: ', ' })}; cached 30 days).` : 'All five databases fetched (cached 30 days).',
      }],
      source: sourceOf('DataForSEO Labs domain_rank_overview × countries', calls),
      computed: `One domain_rank_overview per country database (${COUNTRIES.map((c) => c.iso).join('/')}), cached 30 days; blank cells were not fetched. Keywords = SERPs in that country's top 100 containing the domain. ${verdictDoc()}`,
    };
  }

  const charts = [distributionChart('do-dist', m)];
  if (trend.state === 'ok') charts.push(...trendCharts('do', snaps));
  // Compare bar (up to 3 competitors): one domain_rank_overview each, only on Run (peeked for free otherwise);
  // the overlay reads domain_snapshots, which every fetch here writes.
  const comps = [...new Set((input.competitors || []).map(cleanDomain).filter((c) => c && c !== domain))].slice(0, 3);
  let compare = null;
  if (comps.length) {
    const compCalls = await Promise.all(comps.map((c) => pull(dfs, E.rankOverview, { target: c, location_code: loc, language_code: LANGUAGE }, { ttlDays: LABS_TTL, run })));
    for (let i = 0; i < comps.length; i++) {
      const cm = items(compCalls[i])[0]?.metrics || null;
      if (cm && !compCalls[i].cached) await saveSnapshot({ workspaceId: wid, domain: comps[i], loc, date: today(), source: 'labs_overview', ...snapshotFromMetrics(cm) });
    }
    const rowOf = (d, metrics, fetched, href) => { const co = metrics?.organic || {}; const cp = metrics?.paid || {}; return { domain: d, href, keywords: metrics ? co.count ?? null : null, traffic: metrics ? r0(co.etv) : null, cost: metrics ? r0(co.estimated_paid_traffic_cost) : null, top3: metrics ? top3(co) : null, top10: metrics ? top10(co) : null, paidKeywords: metrics ? cp.count ?? null : null, fetched }; };
    const rows = [rowOf(domain, m, 'yes', null), ...comps.map((c, i) => rowOf(c, items(compCalls[i])[0]?.metrics || null, compCalls[i] ? 'yes' : 'not fetched', domainHref(c, projects)))];
    const snapsBy = { [domain]: snaps };
    for (const c of comps) snapsBy[c] = await loadSnapshots(c, loc, input.range);
    const overlay = compareTrend([domain, ...comps], snapsBy);
    const missing = compCalls.filter((x) => !x).length;
    compare = { calls: compCalls, missing, table: {
      title: `Compare with ${comps.join(', ')}`,
      columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'keywords', label: 'Organic keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Est. traffic', align: 'right', kind: 'int' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }, { key: 'top3', label: 'Top 3', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }, { key: 'fetched', label: 'Data' }],
      rows,
      note: missing ? `Press Run to fetch ${missing} competitor(s) (${missing} Labs domain_rank_overview calls${priceHint(price(E.rankOverview, missing), req.auth, { bare: true, sep: ', ' })}; cached 7 days).` : 'Same Labs database for every domain (cached 7 days).',
    } };
    if (overlay.chart) charts.push({ ...overlay.chart, id: 'do-compare-trend', title: 'Estimated organic traffic: you vs competitors' });
  }
  const tables = [
    {
      title: 'Top organic keywords',
      columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'intent', label: 'Intent', kind: 'chip' }, { key: 'position', label: 'Pos', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'trafficPct', label: 'Traffic %', align: 'right', kind: 'pct' }, { key: 'url', label: 'URL' }],
      rows: items(topKw).map((it) => { const row = kwRow(it.keyword_data); const se = it.ranked_serp_element?.serp_item || {}; return { ...row, position: se.rank_group ?? null, traffic: r0(se.etv), trafficPct: pct(se.etv || 0, o.etv || 0), url: se.url || null }; }),
      note: topKw ? 'Ten keywords by estimated traffic; the full list is on Organic Rankings.' : runNote,
      selectable: 'keyword',
    },
    {
      title: 'Organic competitors',
      columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'comLevel', label: 'Com. Level', align: 'right', kind: 'pct' }, { key: 'shared', label: 'Shared keywords', align: 'right', kind: 'int' }, { key: 'avgPos', label: 'Avg pos (shared)', align: 'right' }, { key: 'keywords', label: 'Their keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Their traffic', align: 'right', kind: 'int' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }],
      rows: items(competitors).map((c) => ({ domain: c.domain, href: domainHref(c.domain, projects), comLevel: comLevel(o.count, c.full_domain_metrics?.organic?.count, c.intersections), shared: c.intersections, avgPos: r2(c.avg_position), keywords: c.full_domain_metrics?.organic?.count ?? null, traffic: r0(c.full_domain_metrics?.organic?.etv), paidKeywords: c.full_domain_metrics?.paid?.count ?? null })),
      note: competitors ? 'Domains that rank for the same keywords (world-largest sites excluded). Com. Level = shared ÷ (ours + theirs − shared). Full list with the positioning map: Organic Rankings › Competitors.' : runNote,
    },
    { title: 'Position distribution', columns: [{ key: 'bucket', label: 'Positions' }, { key: 'organic', label: 'Organic', align: 'right', kind: 'int' }, { key: 'paid', label: 'Paid', align: 'right', kind: 'int' }], rows: bucketRows(m) },
  ];
  if (compare) tables.unshift(compare.table);
  if (s) {
    tables.push({ title: 'Backlink profile', columns: [{ key: 'k', label: 'Metric' }, { key: 'v', label: 'Value', align: 'right' }], rows: [
      { k: 'RankHub Authority', v: authorityEngine.authority(s.rank) }, { k: 'Backlinks', v: s.backlinks }, { k: 'Referring domains', v: s.referring_domains }, { k: 'Referring main domains', v: s.referring_main_domains }, { k: 'Referring IPs', v: s.referring_ips }, { k: 'Referring subnets', v: s.referring_subnets }, { k: 'Broken backlinks', v: s.broken_backlinks }, { k: 'Backlink spam score', v: s.backlinks_spam_score ?? null }, { k: 'Target spam score', v: s.info?.target_spam_score ?? null }, { k: 'First seen', v: s.first_seen ? day(s.first_seen.replace(' +00:00', 'Z').replace(' ', 'T')) : null },
    ] });
  }
  // BUG-065: after a Run, say what it actually cost (provider-reported charges of the calls bought now, not the estimate).
  const allCalls = [overview, competitors, topKw, history, summary, ...(compare ? compare.calls : [])];
  const runCost = runCostOf(allCalls, run, req?.auth);
  return {
    ...common,
    extra: { ...common.extra, runCost },
    charts,
    tables,
    source: sourceOf(`DataForSEO Labs (${locationName(loc)})${s ? ' + Backlinks' : ''} · RankHub domain_snapshots`, allCalls),
    computed: `Labs metrics are national (${locationName(loc)}); Labs does not take city codes, so ${locationName(input.location)} maps to its country here. Organic keywords = SERPs in the top 100 containing the domain. Est. traffic (etv) = Σ volume × CTR(position) over those keywords, by DataForSEO. Traffic cost = Σ etv × CPC. RankHub Authority = DataForSEO Backlinks rank (0-1000) ÷ 10. Trend = domain_snapshots rows since ${rangeStart(input.range)} (${snaps.length} rows; Labs history months are dated the 1st). ${verdictDoc()} ${kdMethodNote(kdRows)}`,
  };
}));

// Com. Level = shared / (ours + theirs − shared), as a percentage with one decimal.
export function comLevel(ours, theirs, shared) {
  if (ours == null || theirs == null || shared == null) return null;
  const union = Number(ours) + Number(theirs) - Number(shared);
  return union > 0 ? r1((Number(shared) / union) * 100) : null;
}

// ---------- Organic Rankings ----------
export const OR_TABS = [{ key: 'positions', label: 'Positions' }, { key: 'changes', label: 'Position changes' }, { key: 'competitors', label: 'Competitors' }, { key: 'topics', label: 'Topics' }, { key: 'subdomains', label: 'Subdomains' }, { key: 'trend', label: 'Trend' }];

// Organic Rankings > Trend (2026-11-01, GAP-AUDIT "Organic Rankings · trend"): keyword buckets over time, read from the same
// domain_snapshots rows Domain Overview's trend uses, newest first. Top 3 = pos_1 + pos_2_3; deltas against the previous
// (older) snapshot; a row without bucket data (a backlinks-only snapshot) stays null. Pure; tested in test/seo-organic-trend.pure.test.js.
export function trendBucketRows(snaps) {
  const n = (v) => (v == null ? null : Number(v));
  const bucket = (s) => ({
    top3: s.pos_1 == null && s.pos_2_3 == null ? null : (n(s.pos_1) || 0) + (n(s.pos_2_3) || 0),
    p4_10: n(s.pos_4_10), p11_20: n(s.pos_11_20), p21_50: n(s.pos_21_50), p51_100: n(s.pos_51_100),
    keywords: n(s.organic_keywords), traffic: s.organic_etv == null ? null : Math.round(Number(s.organic_etv)),
  });
  const asc = [...snaps].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const out = asc.map((s, i) => {
    const b = bucket(s);
    const prev = i > 0 ? bucket(asc[i - 1]) : null;
    const d = (k) => (prev && b[k] != null && prev[k] != null ? b[k] - prev[k] : null);
    return { date: s.date, source: s.source || null, ...b, dTop3: d('top3'), dP4_10: d('p4_10'), dP11_20: d('p11_20'), dP21_50: d('p21_50'), dP51_100: d('p51_100'), dKeywords: d('keywords'), dTraffic: d('traffic') };
  });
  return out.reverse();
}

export function rankedTask(domain, loc) {
  return { target: domain, location_code: loc, language_code: LANGUAGE, limit: RANKED_LIMIT, item_types: RANKED_TYPES, load_rank_absolute: false, order_by: ['ranked_serp_element.serp_item.etv,desc'] };
}

// One table row per ranked_keywords item. rank_changes fields per the doc:
// previous_rank_absolute (null when new), is_new, is_up, is_down (booleans).
export function rankedRow(it, totalEtv) {
  const row = kwRow(it.keyword_data);
  const se = it.ranked_serp_element?.serp_item || {};
  const rc = se.rank_changes || {};
  const prev = rc.previous_rank_absolute ?? null;
  const delta = prev != null && se.rank_absolute != null ? prev - se.rank_absolute : null;
  const change = rc.is_new ? 'new' : rc.is_up ? 'improved' : rc.is_down ? 'declined' : 'same';
  const type = se.type || 'organic';
  return {
    ...row,
    type,
    ranksIn: type !== 'organic' ? type : se.is_featured_snippet ? 'featured_snippet' : '',
    position: se.rank_group ?? null,
    absolute: se.rank_absolute ?? null,
    previous: prev,
    delta,
    change,
    traffic: r0(se.etv),
    trafficPct: pct(se.etv || 0, totalEtv || 0),
    trafficCost: r2(se.estimated_paid_traffic_cost),
    url: se.url || null,
  };
}

const POS_BUCKETS = ['top3', '4-10', '11-20', '21-50', '51-100'];
const INTENTS = ['informational', 'navigational', 'commercial', 'transactional'];
const words = (s) => String(s || '').split(/[,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

export function positionFilters(query, input) {
  return {
    match: ['all', 'organic', 'features'].includes(input.match) ? input.match : 'all',
    pos: POS_BUCKETS.includes(query.pos) ? query.pos : '',
    intent: INTENTS.includes(query.intent) ? query.intent : '',
    include: input.include || '',
    exclude: input.exclude || '',
    vmin: Number(query.vmin) > 0 ? Number(query.vmin) : 0,
    kdmin: Number(query.kdmin) > 0 ? Number(query.kdmin) : 0,
  };
}
export function applyPositionFilters(rows, f) {
  const inc = words(f.include);
  const exc = words(f.exclude);
  return rows.filter((r) => {
    if (f.match === 'organic' && r.type !== 'organic') return false;
    if (f.match === 'features' && !r.ranksIn) return false;
    if (f.pos && bucketOf(r.position) !== f.pos) return false;
    if (f.intent && r.intent !== f.intent) return false;
    if (f.vmin && !((r.volume || 0) >= f.vmin)) return false;
    if (f.kdmin && !((r.kd || 0) >= f.kdmin)) return false;
    const k = String(r.keyword || '').toLowerCase();
    if (inc.length && !inc.some((w) => k.includes(w))) return false;
    if (exc.length && exc.some((w) => k.includes(w))) return false;
    return true;
  });
}

const POSITION_COLS = [
  { key: 'keyword', label: 'Keyword', link: 'kwHref' },
  { key: 'intent', label: 'Intent', kind: 'chip' },
  { key: 'position', label: 'Position', align: 'right' },
  { key: 'delta', label: 'Δ', align: 'right', kind: 'delta' },
  { key: 'featureList', label: 'SERP features', kind: 'chip' },
  { key: 'traffic', label: 'Est. traffic (Labs)', align: 'right', kind: 'int' }, // repair-09: a DataForSEO Labs estimate, not measured visits
  { key: 'trafficPct', label: 'Est. traffic %', align: 'right', kind: 'pct' },
  { key: 'volume', label: 'Volume', align: 'right', kind: 'int' },
  { key: 'kd', label: 'KD', align: 'right' },
  { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' },
  { key: 'url', label: 'URL' },
  { key: 'updated', label: 'Updated', kind: 'date' },
  { key: 'ranksIn', label: 'Ranks in', hidden: true },
  { key: 'trafficCost', label: 'Traffic cost', align: 'right', kind: 'usd', hidden: true },
];
const totalsFor = (rows, indexTotal) => [
  { label: 'Keywords', value: rows.length, kind: 'int' },
  { label: 'Index total', value: indexTotal ?? null, kind: 'int' },
  { label: 'Est. traffic (Labs)', value: rows.reduce((n, r) => n + (r.traffic || 0), 0), kind: 'int', sub: 'estimate from the fetched rows, not measured visits' }, // repair-09
  { label: 'Traffic cost', value: r2(rows.reduce((n, r) => n + (r.trafficCost || 0), 0)), kind: 'usd' },
];

// Lane 8 (gap 3): striking-distance keywords (positions 4-20, volume >= 50) grouped by ranking URL.
export const STRIKING_MIN_VOLUME = 50;
export function strikingDistance(rows, { domain = '', location = '' } = {}) {
  const keywords = rows.filter((r) => r.position != null && r.position >= 4 && r.position <= 20 && (r.volume || 0) >= STRIKING_MIN_VOLUME && r.url).sort((a, b) => (b.volume || 0) - (a.volume || 0));
  const by = new Map();
  for (const k of keywords) {
    const g = by.get(k.url) || { url: k.url, list: [] };
    g.list.push(k);
    by.set(k.url, g);
  }
  const groups = [...by.values()].map((g) => {
    const best = g.list.slice().sort((a, b) => (b.volume || 0) - (a.volume || 0) || a.position - b.position)[0];
    return {
      url: g.url, count: g.list.length, volume: g.list.reduce((n, k) => n + (k.volume || 0), 0), best: best.keyword, bestPos: best.position, bestVolume: best.volume,
      others: g.list.filter((k) => k !== best).slice(0, 4).map((k) => `${k.keyword} (#${k.position})`).join(' · '),
      checkHref: `/seo/on-page-checker?url=${enc(g.url)}&keyword=${enc(best.keyword)}${location ? `&location=${location}` : ''}`,
    };
  }).sort((a, b) => b.volume - a.volume || b.count - a.count);
  return { keywords, groups, domain };
}

registerTool('seo/organic-rankings', guard(async ({ req, workspace, projects, input, dfs }) => {
  const domain = cleanDomain(input.domain);
  const tab = pickTab(input, OR_TABS.map((t) => t.key));
  const query = req?.query || {};
  const shell = { view: 'seo-organic-rankings', tabs: OR_TABS, extra: { countries: [], filters: positionFilters(query, input), tab } };
  if (!domain) return { ...shell, state: 'empty', message: 'Enter a domain to list the keywords it ranks for.' };
  const loc = labsLocation(input.location);
  const base = { target: domain, location_code: loc, language_code: LANGUAGE };
  const run = input.run;
  const primary = rankedTask(domain, loc);
  const res = await pull(dfs, E.ranked, primary, { ttlDays: LABS_TTL, run: true });
  const r = first(res);
  const list = items(res);

  // Country chips: the primary gives the current database's total; UK/CA come from a
  // 30-day-cached domain_rank_overview only after Run (peeked otherwise).
  const chipCalls = await Promise.all(CHIP_COUNTRIES.map((c) => (c.code === loc ? null : pull(dfs, E.rankOverview, { target: domain, location_code: c.code, language_code: LANGUAGE }, { ttlDays: COUNTRY_TTL, run }))));
  const countries = CHIP_COUNTRIES.map((c, i) => {
    const active = c.code === loc;
    const cm = active ? null : items(chipCalls[i])[0]?.metrics || null;
    return { iso: c.iso, code: c.code, active, count: active ? r?.total_count ?? r?.metrics?.organic?.count ?? null : cm ? cm.organic?.count ?? null : null, fetched: active || !!chipCalls[i] };
  });
  const chipsMissing = countries.filter((c) => !c.fetched).length;
  shell.extra.countries = countries;

  if (!r || !list.length) return { ...shell, state: 'empty', message: `No organic rankings found for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [res]) };
  const o = r.metrics?.organic || {};
  const totalEtv = o.etv || list.reduce((n, it) => n + (it.ranked_serp_element?.serp_item?.etv || 0), 0);
  const rows = list.map((it) => rankedRow(it, totalEtv));
  const indexTotal = r.total_count ?? o.count ?? null;
  const kpis = [
    { label: 'Organic keywords', value: indexTotal, sub: `${locationName(loc)} · fetched ${rows.length}` },
    { label: 'Top 3', value: top3(o), sub: `top 10: ${top10(o) ?? '—'}` },
    { label: 'Est. traffic', value: r0(o.etv), sub: 'visits / month' },
    { label: 'Traffic cost', value: `$${(r0(o.estimated_paid_traffic_cost) ?? 0).toLocaleString('en-US')}`, sub: 'to buy the same clicks' },
    { label: 'New / lost', value: `${o.is_new ?? 0} / ${o.is_lost ?? 0}`, sub: 'since the last index update' },
    { label: 'Up / down', value: `${o.is_up ?? 0} / ${o.is_down ?? 0}`, sub: 'rank movement' },
  ];
  const chipNote = chipsMissing ? ` Country chips: press Run to fetch UK/CA counts (${chipsMissing} Labs calls${priceHint(price(E.rankOverview, chipsMissing), req.auth, { bare: true, sep: ', ' })}, cached 30 days).` : '';
  const common = { state: 'ok', view: 'seo-organic-rankings', tabs: OR_TABS, kpis, extra: shell.extra };
  const labsNote = `Labs is national: ${locationName(input.location)} maps to ${locationName(loc)}. The fetched set is the top ${RANKED_LIMIT} by estimated traffic (organic, featured snippet and local pack placements); index totals are DataForSEO's total_count.`;

  if (tab === 'positions' && String(query.filter || '') === 'pos4-20') {
    const sd = strikingDistance(rows, { domain, location: input.location });
    return {
      ...common,
      tables: [{
        title: `Striking distance by URL (${sd.groups.length} URLs, ${sd.keywords.length} keywords at positions 4-20 with volume ≥ ${STRIKING_MIN_VOLUME})`,
        columns: [{ key: 'url', label: 'URL' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'volume', label: 'Total volume', align: 'right', kind: 'int' }, { key: 'best', label: 'Best keyword', link: 'checkHref' }, { key: 'bestPos', label: 'Its position', align: 'right' }, { key: 'bestVolume', label: 'Its volume', align: 'right', kind: 'int' }, { key: 'others', label: 'Other keywords' }],
        rows: sd.groups,
        totals: [{ label: 'URLs', value: sd.groups.length, kind: 'int' }, { label: 'Keywords', value: sd.keywords.length, kind: 'int' }, { label: 'Volume', value: sd.keywords.reduce((n, k) => n + (k.volume || 0), 0), kind: 'int' }],
        note: 'The best keyword links to the On-Page Checker for that URL and keyword (nothing runs until you press Run there).',
      }, {
        title: `Striking-distance keywords (${sd.keywords.length})`,
        columns: POSITION_COLS,
        rows: sd.keywords,
        selectable: 'keyword',
      }],
      source: sourceOf(`DataForSEO Labs ranked_keywords (${locationName(loc)})`, [res, ...chipCalls]),
      computed: `${labsNote} Striking distance = fetched keywords at position 4-20 (rank_group, organic or SERP feature) with monthly volume ≥ ${STRIKING_MIN_VOLUME}, grouped by ranking URL. URL rows are ordered by total volume; best keyword = the highest-volume keyword of the group (ties: better position). Filtering runs over the fetched set for free.${chipNote}`,
    };
  }

  if (tab === 'positions') {
    const f = shell.extra.filters;
    // Paging: page 2+ is the same ranked_keywords call with offset (its own cache entry, bought only by Run).
    const page = pageOf(query);
    const pageRes = page > 1 ? await pull(dfs, E.ranked, pagedTask(primary, page, RANKED_LIMIT), { ttlDays: LABS_TTL, run }) : res;
    const pager = await pagerFor({ req, basePath: '/seo/organic-rankings', endpoint: E.ranked, baseTask: primary, page, size: RANKED_LIMIT, res: pageRes });
    const pageRows = page > 1 ? items(pageRes).map((it) => rankedRow(it, totalEtv)) : rows;
    const filtered = applyPositionFilters(pageRows, f);
    const byIntent = new Map();
    for (const x of filtered) { const k = x.intent || 'unknown'; byIntent.set(k, (byIntent.get(k) || 0) + 1); }
    return {
      ...common,
      charts: [distributionChart('or-dist', r.metrics), { id: 'or-intent', type: 'doughnut', title: 'Intent (filtered set)', labels: [...byIntent.keys()], datasets: [{ label: 'Keywords', data: [...byIntent.values()] }] }],
      tables: [{
        title: `Organic positions (${filtered.length} of ${pageRows.length} on this page)`,
        columns: POSITION_COLS,
        rows: filtered,
        pager,
        totals: totalsFor(filtered, indexTotal),
        selectable: 'keyword',
        note: 'Position = rank among results of its type; Δ = previous absolute rank − current (positive = moved up); Ranks in = a SERP feature the domain holds for the keyword. Filters apply to the fetched set at no cost.',
      }],
      source: sourceOf(`DataForSEO Labs ranked_keywords (${locationName(loc)})`, [res, pageRes !== res ? pageRes : null, ...chipCalls]),
      computed: `${labsNote} Traffic % = keyword etv ÷ domain etv (${r0(o.etv)}). Updated = keyword_info.last_updated_time. Filters (type, position bucket, intent, include/exclude, min volume, min KD) run over the fetched rows, never a new call.${chipNote} ${kdMethodNote(rows)}`,
    };
  }

  if (tab === 'changes') {
    const lost = await pull(dfs, E.ranked, { ...primary, historical_serp_mode: 'lost' }, { ttlDays: LABS_TTL, run });
    const lostRows = items(lost).map((it) => ({ ...rankedRow(it, totalEtv), change: 'lost', position: null, delta: null }));
    const changed = [...rows.filter((x) => x.change !== 'same'), ...lostRows];
    const kind = ['new', 'improved', 'declined', 'lost'].includes(query.kind) ? query.kind : '';
    const shown = kind ? changed.filter((x) => x.change === kind) : changed;
    const count = (k) => changed.filter((x) => x.change === k).length;
    return {
      ...common,
      kpis: [
        { label: 'New', value: o.is_new ?? null, sub: `${count('new')} in the fetched set` },
        { label: 'Improved', value: o.is_up ?? null, sub: `${count('improved')} in the fetched set` },
        { label: 'Declined', value: o.is_down ?? null, sub: `${count('declined')} in the fetched set` },
        { label: 'Lost', value: o.is_lost ?? null, sub: lost ? `${count('lost')} fetched` : 'Run to fetch the lost list' },
      ],
      tables: [{
        title: `Position changes${kind ? ` · ${kind}` : ''} (${shown.length})`,
        columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'change', label: 'Change', kind: 'chip' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'previous', label: 'Previous', align: 'right' }, { key: 'delta', label: 'Δ', align: 'right', kind: 'delta' }, { key: 'intent', label: 'Intent', kind: 'chip' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'url', label: 'URL' }],
        rows: shown,
        totals: totalsFor(shown, null).slice(0, 1).concat([{ label: 'Lost list', value: lost ? 'fetched' : 'not fetched' }]),
        selectable: 'keyword',
        note: lost ? 'new / improved / declined come from rank_changes on the live set; lost = keywords the domain held at the previous check and not at the last one (historical_serp_mode = lost). Filter with ?kind=new|improved|declined|lost.' : `new / improved / declined come from rank_changes on the live set. Press Run to add the lost list (one Labs call${priceHint(price(E.ranked), req.auth, { bare: true, sep: ', ' })}).`,
      }],
      source: sourceOf(`DataForSEO Labs ranked_keywords (${locationName(loc)})`, [res, lost, ...chipCalls]),
      computed: `${labsNote} KPI totals are the index-wide is_new / is_up / is_down / is_lost counters from the domain metrics; the table shows the fetched rows only. rank_changes.is_new → new, is_up → improved, is_down → declined; Δ = previous_rank_absolute − rank_absolute.${chipNote}`,
    };
  }

  if (tab === 'competitors') {
    const comp = await pull(dfs, E.competitors, { ...base, limit: 50, exclude_top_domains: true }, { ttlDays: LABS_TTL, run });
    const giants = query.giants === '1';
    shell.extra.giants = giants;
    const all = items(comp).map((c) => {
      const fm = c.full_domain_metrics || {};
      const theirs = fm.organic?.count ?? null;
      return { domain: c.domain, href: domainHref(c.domain, projects), comLevel: comLevel(o.count, theirs, c.intersections), shared: c.intersections ?? null, avgPos: r2(c.avg_position), keywords: theirs, traffic: r0(fm.organic?.etv), cost: r0(fm.organic?.estimated_paid_traffic_cost), paidKeywords: fm.paid?.count ?? null, giant: theirs != null && theirs > GIANT_KEYWORDS };
    }).sort((a, b) => (b.comLevel || 0) - (a.comLevel || 0));
    const shown = giants ? all : all.filter((x) => !x.giant);
    const hidden = all.length - shown.length;
    const bubble = (d, kw, tr) => ({ label: d, data: [{ x: Math.max(1, kw || 0), y: Math.max(1, tr || 0), r: 7 }] });
    const chart = comp ? [{ id: 'or-map', type: 'bubble', title: 'Competitive positioning (keywords × traffic)', labels: [], datasets: [bubble(domain, o.count, o.etv), ...shown.slice(0, 10).map((c) => bubble(c.domain, c.keywords, c.traffic))], options: { scales: { x: { type: 'logarithmic', title: { display: true, text: 'Organic keywords' } }, y: { type: 'logarithmic', title: { display: true, text: 'Estimated traffic' } } } }, note: `Log scales; ${domain} plus the ${Math.min(10, shown.length)} closest by Com. Level.` }] : [];
    return {
      ...common,
      charts: chart,
      tables: [{
        title: `Organic competitors (${shown.length}${hidden ? `, ${hidden} sites over 1M keywords hidden` : ''})`,
        columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'comLevel', label: 'Com. Level', align: 'right', kind: 'pct' }, { key: 'shared', label: 'Common keywords', align: 'right', kind: 'int' }, { key: 'avgPos', label: 'Avg pos (shared)', align: 'right' }, { key: 'keywords', label: 'Their keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Their traffic', align: 'right', kind: 'int' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }],
        rows: shown,
        totals: [{ label: 'Competitors', value: all.length, kind: 'int' }, { label: 'Hidden giants', value: hidden, kind: 'int' }, { label: 'Our keywords', value: o.count ?? null, kind: 'int' }],
        note: comp ? `Com. Level = shared ÷ (our ${o.count ?? '?'} keywords + their keywords − shared). Sites with more than ${GIANT_KEYWORDS.toLocaleString('en-US')} keywords are hidden by default (?giants=1 shows them). Paid keywords from full_domain_metrics.paid.` : `Press Run to fetch competitors (one Labs competitors_domain call${priceHint(price(E.competitors), req.auth, { bare: true, sep: ', ' })}).`,
      }],
      source: sourceOf(`DataForSEO Labs competitors_domain (${locationName(loc)})`, [res, comp, ...chipCalls]),
      computed: `${labsNote} competitors_domain with exclude_top_domains = true (DataForSEO's list of world-largest sites), 50 rows. Com. Level = intersections ÷ (ours + full_domain_metrics.organic.count − intersections) × 100. Bubble map: x = their organic keywords, y = their estimated traffic.${chipNote}`,
    };
  }

  if (tab === 'topics') {
    const cats = await pull(dfs, E.categories, { ...base, limit: 20 }, { ttlDays: LABS_TTL, run });
    const clusters = text.clusterKeywords(rows);
    const topicRows = clusters.map((c) => ({ topic: c.name, href: `/seo/organic-rankings?domain=${enc(domain)}&location=${input.location}&tab=positions&include=${enc(c.name)}`, keywords: c.size, volume: c.volume, traffic: c.keywords.reduce((n, k) => n + (k.traffic || 0), 0), top: c.pillar?.keyword || null, best: Math.min(...c.keywords.map((k) => k.position ?? 999)) }));
    const catRows = items(cats).map((c) => ({ categories: (c.categories || []).join(' › '), keywords: c.metrics?.organic?.count ?? null, traffic: r0(c.metrics?.organic?.etv), top10: top10(c.metrics?.organic) }));
    return {
      ...common,
      charts: [{ id: 'or-topics', type: 'bar', title: 'Traffic by topic (top 12)', labels: topicRows.slice(0, 12).map((t) => t.topic), datasets: [{ label: 'Traffic', data: topicRows.slice(0, 12).map((t) => t.traffic) }] }],
      tables: [
        { title: `Topics (${topicRows.length})`, columns: [{ key: 'topic', label: 'Topic', link: 'href' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'best', label: 'Best position', align: 'right' }, { key: 'top', label: 'Top keyword' }], rows: topicRows, note: 'Our own clustering: each keyword joins the most frequent non-stopword it shares with the rest of the fetched set. Click a topic to filter Positions by it.' },
        { title: 'Google categories (DataForSEO)', columns: [{ key: 'categories', label: 'Category codes' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }], rows: catRows, note: cats ? 'categories_for_domain returns Google product/service category codes (names need DataForSEO\'s category list, not bundled here).' : `Press Run to fetch DataForSEO's category breakdown (one Labs call${priceHint(price(E.categories), req.auth, { bare: true, sep: ', ' })}).` },
      ],
      source: sourceOf(`DataForSEO Labs ranked_keywords${cats ? ' + categories_for_domain' : ''} (${locationName(loc)})`, [res, cats, ...chipCalls]),
      computed: `${labsNote} Topics are computed locally over the fetched rows (engines/text.js clusterKeywords: tokens minus stopwords, head word = the shared token with the highest document frequency); volume and traffic are sums over the cluster.${chipNote}`,
    };
  }

  if (tab === 'trend') {
    // Same rows as Domain Overview's trend: domain_snapshots (today's row is written by the overview; history months by Run here or there).
    const history = await pull(dfs, E.history, { ...base, date_from: rangeStart(input.range) }, { ttlDays: LABS_TTL, run });
    if (history) await upsertHistory(workspace?.id ?? null, domain, loc, history);
    const snaps = await loadSnapshots(domain, loc, input.range);
    const trendRows = trendBucketRows(snaps);
    const charts = snaps.length >= 2 ? trendCharts('or', snaps, { title: 'Estimated organic traffic' }).reverse() : [];
    const d = (key, label) => [{ key, label, align: 'right', kind: 'int' }, { key: 'd' + key[0].toUpperCase() + key.slice(1), label: 'Δ', align: 'right', kind: 'delta' }];
    return {
      ...common,
      state: snaps.length >= 2 ? 'ok' : 'collecting',
      ...(snaps.length >= 2 ? {} : { message: snaps.length ? `One snapshot so far (${snaps[0].date}); the trend needs at least two.` : 'No snapshots yet.' } ),
      charts,
      tables: [{
        title: `Keywords by position over time (${trendRows.length} snapshots, ${input.range || '6m'})`,
        columns: [{ key: 'date', label: 'Date', kind: 'date' }, ...d('top3', 'Top 3'), ...d('p4_10', '4-10'), ...d('p11_20', '11-20'), ...d('p21_50', '21-50'), ...d('p51_100', '51-100'), ...d('keywords', 'Organic keywords'), ...d('traffic', 'Organic traffic'), { key: 'source', label: 'Source', hidden: true }],
        rows: trendRows,
        note: history || snaps.length >= 2 ? 'Each row = one RankHub domain_snapshots row (Labs history months dated the 1st, plus each day the overview was fetched); Δ = that row minus the previous one.' : `Press Run to backfill the months in range from Labs historical_rank_overview (one Labs call${priceHint(price(E.history), req.auth, { bare: true, sep: ', ' })}); Domain Overview's Run fills the same rows.`,
      }],
      source: sourceOf(`RankHub domain_snapshots (${snaps.length} rows)${history ? ' · DataForSEO Labs historical_rank_overview' : ''} (${locationName(loc)})`, [res, history, ...chipCalls]),
      computed: `${labsNote} Trend = domain_snapshots rows for ${domain} / ${locationName(loc)} since ${rangeStart(input.range)}, the same table Domain Overview reads; a second tab costs nothing. Top 3 = pos_1 + pos_2_3 from the Labs metrics; Δ is a plain difference, never a projection.${chipNote}`,
    };
  }

  // subdomains
  const subs = await pull(dfs, E.subdomains, { ...base, limit: 50 }, { ttlDays: LABS_TTL, run });
  const subRows = items(subs).map((it) => { const so = it.metrics?.organic || {}; const sp = it.metrics?.paid || {}; return { subdomain: it.subdomain, keywords: so.count ?? null, traffic: r0(so.etv), cost: r0(so.estimated_paid_traffic_cost), top3: top3(so), top10: top10(so), paidKeywords: sp.count ?? null, isNew: so.is_new ?? null, lost: so.is_lost ?? null }; });
  return {
    ...common,
    charts: subRows.length ? [{ id: 'or-subs', type: 'bar', title: 'Traffic by subdomain', labels: subRows.slice(0, 12).map((s) => s.subdomain), datasets: [{ label: 'Traffic', data: subRows.slice(0, 12).map((s) => s.traffic || 0) }] }] : [],
    tables: [{
      title: `Subdomains (${subRows.length})`,
      columns: [{ key: 'subdomain', label: 'Subdomain' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }, { key: 'top3', label: 'Top 3', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }, { key: 'isNew', label: 'New kw', align: 'right', kind: 'int', hidden: true }, { key: 'lost', label: 'Lost kw', align: 'right', kind: 'int', hidden: true }],
      rows: subRows,
      note: subs ? 'DataForSEO Labs subdomains: ranking distribution and estimated traffic per subdomain.' : `Press Run to fetch subdomains (one Labs call${priceHint(price(E.subdomains), req.auth, { bare: true, sep: ', ' })}).`,
    }],
    source: sourceOf(`DataForSEO Labs ${subs ? 'subdomains' : 'ranked_keywords'} (${locationName(loc)})`, [res, subs, ...chipCalls]),
    computed: `${labsNote} Subdomains come from Labs subdomains (50 rows, default order by organic keyword count).${chipNote}`,
  };
}));

// ---------- Top Pages ----------
const TP_TABS = [{ key: 'all', label: 'All pages' }, { key: 'new', label: 'New' }, { key: 'lost', label: 'Lost' }];
const pageKey = (u) => String(u || '').replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '').toLowerCase();
const sha1 = async (s) => (await import('node:crypto')).createHash('sha1').update(s).digest('hex');

async function savePageSnapshots(workspaceId, domain, loc, list) {
  const date = today();
  for (const it of list) {
    if (!it?.page_address) continue;
    const o = it.metrics?.organic || {};
    await q('INSERT INTO page_snapshots (workspace_id, domain, location_code, snapshot_date, page, page_hash, organic_etv, organic_keywords) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE organic_etv = VALUES(organic_etv), organic_keywords = VALUES(organic_keywords)', [workspaceId, domain, loc, date, it.page_address.slice(0, 1024), await sha1(pageKey(it.page_address)), r2(o.etv), o.count ?? null]);
  }
}
// Latest earlier snapshot per page (strictly before today).
async function previousPageEtv(domain, loc) {
  const rows = await q('SELECT p.page_hash, p.organic_etv, p.snapshot_date FROM page_snapshots p JOIN (SELECT page_hash, MAX(snapshot_date) AS d FROM page_snapshots WHERE domain = ? AND location_code = ? AND snapshot_date < ? GROUP BY page_hash) m ON m.page_hash = p.page_hash AND m.d = p.snapshot_date WHERE p.domain = ? AND p.location_code = ?', [domain, loc, today(), domain, loc]);
  return new Map(rows.map((r) => [r.page_hash, { etv: r.organic_etv == null ? null : Number(r.organic_etv), date: day(r.snapshot_date) }]));
}

registerTool('seo/top-pages', guard(async ({ req, workspace, project, input, dfs }) => {
  const domain = cleanDomain(input.domain);
  const tab = pickTab(input, TP_TABS.map((t) => t.key));
  if (!domain) return { state: 'empty', tabs: TP_TABS, message: 'Enter a domain to see which of its pages earn organic traffic.' };
  const loc = labsLocation(input.location);
  const wid = workspace?.id ?? null;
  const run = input.run;
  const task = { target: domain, location_code: loc, language_code: LANGUAGE, limit: PAGES_LIMIT, item_types: ['organic'], order_by: ['metrics.organic.etv,desc'] };
  // Paging (spec row 12): page 2+ is the same relevant_pages call with offset; only page 1 is the primary (always-read) call.
  const page = pageOf(req?.query);
  const res = await pull(dfs, E.pages, pagedTask(task, page, PAGES_LIMIT), { ttlDays: LABS_TTL, run: page === 1 ? true : run });
  const r = first(res);
  const live = items(res);
  const pager = await pagerFor({ req, basePath: '/seo/top-pages', endpoint: E.pages, baseTask: task, page, size: PAGES_LIMIT, res });
  if (r && live.length && !res.cached) await savePageSnapshots(wid, domain, loc, live);
  const lostRes = tab === 'lost' ? await pull(dfs, E.pages, { ...task, historical_serp_mode: 'lost' }, { ttlDays: LABS_TTL, run }) : null;
  const list = tab === 'lost' ? items(lostRes) : tab === 'new' ? live.filter((it) => { const o = it.metrics?.organic || {}; return (o.is_new || 0) > 0 && (o.is_new || 0) >= (o.count || 0); }) : live;
  if (!res && tab !== 'lost') return { state: 'empty', tabs: TP_TABS, ...(page > 1 ? { tables: [{ title: `Pages by organic traffic, page ${page}`, columns: [{ key: 'url', label: 'URL' }], rows: [], pager }] } : {}), message: `Page ${page} of ${domain} is not fetched yet. Press Run to fetch it (one Labs call${priceHint(quoteUsd(E.pages, PAGES_LIMIT), req?.auth, { bare: true, sep: ', ' })}); a page fetched in the last 7 days shows here at no cost.` };
  if (!live.length && tab !== 'lost') return { state: 'empty', tabs: TP_TABS, ...(page > 1 ? { tables: [{ title: `Pages by organic traffic, page ${page}`, columns: [{ key: 'url', label: 'URL' }], rows: [], pager }] } : {}), message: `No ranking pages found for ${domain} in ${locationName(loc)}.`, source: sourceOf('DataForSEO Labs', [res]) };

  // Secondary blocks (Run): referring domains for the top 20 URLs, top keyword per URL.
  const urls = live.slice(0, 20).map((it) => it.page_address).filter(Boolean);
  const [refd, ranked] = await Promise.all([
    urls.length ? pull(dfs, E.blBulkRefDomains, { targets: urls }, { ttlDays: REFDOMAINS_TTL, run }) : null,
    pull(dfs, E.ranked, rankedTask(domain, loc), { ttlDays: LABS_TTL, run }),
  ]);
  const rdMap = new Map(items(refd).map((x) => [pageKey(x.target), x.referring_domains ?? null]));
  const topKw = new Map();
  for (const it of items(ranked)) {
    const se = it.ranked_serp_element?.serp_item || {};
    const k = pageKey(se.url);
    if (!k) continue;
    const cur = topKw.get(k);
    if (!cur || (se.etv || 0) > cur.etv) topKw.set(k, { keyword: it.keyword_data?.keyword, intent: it.keyword_data?.search_intent_info?.main_intent || null, etv: se.etv || 0 });
  }
  // LLM prompts: our ai_runs answers whose text contains the page URL (host + path).
  const aiRows = project && cleanDomain(project.domain) === domain ? await loadAiRuns(project.id) : [];
  const prev = await previousPageEtv(domain, loc);
  const totalEtv = live.reduce((n, it) => n + (it.metrics?.organic?.etv || 0), 0);
  const rows = [];
  for (const it of list) {
    const o = it.metrics?.organic || {};
    const key = pageKey(it.page_address);
    const hash = await sha1(key);
    const p = prev.get(hash);
    const llm = aiRows.filter((a) => String(a.answer || '').toLowerCase().includes(key)).map((a) => a.prompt);
    rows.push({
      url: it.page_address,
      traffic: r0(o.etv),
      trafficDelta: p && p.etv != null && o.etv != null ? r0(o.etv - p.etv) : null,
      trafficPct: pct(o.etv || 0, totalEtv),
      keywords: o.count ?? null,
      refDomains: rdMap.has(key) ? rdMap.get(key) : null,
      topKeyword: topKw.get(key)?.keyword || null,
      topIntent: topKw.get(key)?.intent || null,
      llmPrompts: aiRows.length ? new Set(llm).size : null,
      newKw: o.is_new ?? null,
      lostKw: o.is_lost ?? null,
      top3: top3(o),
      cost: r0(o.estimated_paid_traffic_cost),
      prevDate: p?.date || null,
      actions: [{ label: 'Generate brief', href: `/content/brief-generator?url=${enc(it.page_address)}` }, { label: 'Open', href: it.page_address }],
    });
  }
  const sumTraffic = rows.reduce((n, x) => n + (x.traffic || 0), 0);
  const newCount = live.filter((it) => { const o = it.metrics?.organic || {}; return (o.is_new || 0) > 0 && (o.is_new || 0) >= (o.count || 0); }).length;
  const tabs = TP_TABS.map((t) => ({ ...t, count: t.key === 'all' ? live.length : t.key === 'new' ? newCount : lostRes ? items(lostRes).length : undefined }));
  const runBits = [];
  if (!refd && urls.length) runBits.push(`referring domains for the top ${urls.length} URLs (1 Backlinks call${priceHint(price(E.blBulkRefDomains), req.auth, { bare: true, sep: ', ' })}, cached 30 days)`);
  if (!ranked) runBits.push(`top keyword + intent per page (1 Labs call${priceHint(price(E.ranked), req.auth, { bare: true, sep: ', ' })})`);
  if (tab === 'lost' && !lostRes) runBits.push(`the lost pages list (1 Labs call${priceHint(price(E.pages), req.auth, { bare: true, sep: ', ' })})`);
  const runNote = runBits.length ? ` Press Run to add ${runBits.join('; ')}.` : '';
  const state = tab === 'lost' && !lostRes ? 'collecting' : 'ok';
  // URL + subfolder history (Semrush url_rank_history / subfolder_rank_history shape) from our own
  // page_snapshots: Labs has no path-level history endpoint, so this reads stored snapshot rows
  // only ($0). The rollup uses each page's latest snapshot; a page= field folds one URL's rows
  // into a monthly series.
  const latestPages = await q('SELECT p.page, p.organic_etv, p.organic_keywords FROM page_snapshots p JOIN (SELECT page_hash, MAX(snapshot_date) AS d FROM page_snapshots WHERE domain = ? AND location_code = ? GROUP BY page_hash) m ON m.page_hash = p.page_hash AND m.d = p.snapshot_date WHERE p.domain = ? AND p.location_code = ?', [domain, loc, domain, loc]).catch(() => []);
  const folders = subfolderRollup(latestPages);
  const folderHistory = subfolderHistorySeries(await q('SELECT page, snapshot_date, organic_etv, organic_keywords FROM page_snapshots WHERE domain = ? AND location_code = ? ORDER BY snapshot_date', [domain, loc]).catch(() => []));
  const histSeries = input.page ? pageHistorySeries(await q('SELECT snapshot_date, organic_etv, organic_keywords FROM page_snapshots WHERE domain = ? AND location_code = ? AND page_hash = ? ORDER BY snapshot_date', [domain, loc, await sha1(pageKey(input.page))]).catch(() => [])) : [];
  const historyTables = [
    ...(folders.length ? [{ title: `Subfolders by stored traffic (${folders.length})`, columns: [{ key: 'folder', label: 'Subfolder' }, { key: 'pages', label: 'Pages', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }], rows: folders, note: 'Each page counted once, at its latest page_snapshots row; traffic and keywords are sums of those stored rows, never scaled to the whole site.' }] : []),
    ...(folderHistory.length ? [{ title: `Subfolder history (${folderHistory.length} folder-months)`, columns: [{ key: 'folder', label: 'Subfolder' }, { key: 'month', label: 'Month' }, { key: 'pages', label: 'Pages', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }], rows: folderHistory.slice(0, 200), note: 'Per folder and month: each page counted once, at its last snapshot stored in that month. A page with no fetch in a month contributes nothing that month — no carry-forward, no estimate.' }] : []),
    ...(input.page ? [{ title: `History — ${input.page} (${histSeries.length} month(s))`, columns: [{ key: 'month', label: 'Month' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'dTraffic', label: 'Δ', align: 'right', kind: 'delta' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }], rows: histSeries, note: histSeries.length ? 'One row per month: the last Top Pages snapshot stored in that month. Months appear only after a fetch on separate days, so a new page starts with a single row.' : 'No snapshots stored for this page yet; it enters the history on the next Top Pages fetch.' }] : []),
  ];
  return {
    state,
    message: state === 'collecting' ? `Lost pages need one Labs call (relevant_pages with historical_serp_mode = lost${priceHint(price(E.pages), req.auth, { bare: true, sep: ', ' })}). Press Run.` : undefined,
    tabs,
    kpis: [
      { label: 'Ranking pages', value: r?.total_count ?? live.length, sub: `${locationName(loc)} · fetched ${live.length}` },
      { label: 'Traffic (fetched pages)', value: r0(totalEtv), sub: 'visits / month, estimated' },
      { label: 'New pages', value: newCount, sub: 'every ranked keyword is new since the last check' },
      { label: 'Cited by LLMs', value: aiRows.length ? rows.filter((x) => x.llmPrompts).length : '—', sub: aiRows.length ? `pages in ${aiRows.length} prompt answers (${AI_DAYS} d)` : 'collecting: no prompt runs yet' },
      { label: 'Top page share', value: sumTraffic ? `${pct(rows[0]?.traffic || 0, sumTraffic)}%` : '—', sub: rows[0]?.url?.replace(/^https?:\/\/[^/]+/, '') || '' },
    ],
    charts: rows.length ? [{ id: 'tp-bar', type: 'bar', title: 'Estimated traffic per page (top 10)', labels: rows.slice(0, 10).map((x) => x.url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)), datasets: [{ label: 'Traffic', data: rows.slice(0, 10).map((x) => x.traffic || 0) }] }] : [],
    tables: [{
      title: `${tab === 'lost' ? 'Lost pages' : tab === 'new' ? 'New pages' : 'Pages by organic traffic'} (${rows.length})`,
      columns: [
        { key: 'url', label: 'URL' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'trafficDelta', label: 'Traffic Δ', align: 'right', kind: 'delta' }, { key: 'trafficPct', label: 'Traffic %', align: 'right', kind: 'pct' }, { key: 'keywords', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'refDomains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'topKeyword', label: 'Top keyword' }, { key: 'topIntent', label: 'Intent', kind: 'chip' }, { key: 'llmPrompts', label: 'LLM prompts', align: 'right', kind: 'int' }, { key: 'actions', label: 'Actions', kind: 'actions' },
        { key: 'top3', label: 'Top 3', align: 'right', kind: 'int', hidden: true }, { key: 'newKw', label: 'New kw', align: 'right', kind: 'int', hidden: true }, { key: 'lostKw', label: 'Lost kw', align: 'right', kind: 'int', hidden: true }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd', hidden: true }, { key: 'prevDate', label: 'Δ vs', kind: 'date', hidden: true },
      ],
      rows,
      pager: tab === 'lost' ? undefined : pager,
      totals: [{ label: 'Pages', value: rows.length, kind: 'int' }, { label: 'Traffic', value: sumTraffic, kind: 'int' }, { label: 'Keywords', value: rows.reduce((n, x) => n + (x.keywords || 0), 0), kind: 'int' }, { label: 'Ref. domains', value: refd ? rows.reduce((n, x) => n + (x.refDomains || 0), 0) : null, kind: 'int' }],
      note: `Traffic Δ = current etv minus the latest earlier row of the same page in RankHub page_snapshots (blank until a second fetch on a later day). Ref. domains = backlinks/bulk_referring_domains per URL${refd ? '' : ' (not fetched)'}; Top keyword = the highest-etv keyword ranking on that URL from ranked_keywords${ranked ? '' : ' (not fetched)'}; LLM prompts = distinct tracked prompts whose answer text contains the URL.${runNote}`,
    }, ...historyTables],
    source: sourceOf(`DataForSEO Labs relevant_pages${refd ? ' + Backlinks bulk_referring_domains' : ''}${ranked ? ' + ranked_keywords' : ''} (${locationName(loc)}) · RankHub page_snapshots${aiRows.length ? ' + ai_runs' : ''}`, [res, lostRes, refd, ranked]),
    computed: `relevant_pages (${PAGES_LIMIT} pages by organic etv, national ${locationName(loc)} index). New tab = pages whose is_new count equals their keyword count (every ranked element appeared since the previous check). Lost tab = relevant_pages with historical_serp_mode = lost. Traffic % = page etv ÷ Σ etv of the fetched pages. Traffic Δ reads page_snapshots (one row per page per fetch day; api_cache cannot serve it because a refetch replaces the response).${runNote}`,
  };
}));

// ---------- Compare Domains ----------
// Domain Overview's backlinks/summary task for a domain (kept in one place so Compare Domains reads the same cache key).
export const overviewSummaryTask = (domain) => ({ target: domain, include_subdomains: true, exclude_internal_backlinks: true, internal_list_limit: 10 });
// BUG-032: rank (0-1000) and referring domains per domain from the Overview's cached summary, else its snapshot row.
export async function overviewBacklinkFallback(domains, loc) {
  const out = new Map();
  for (const d of domains) {
    const s = first(await peek(E.blSummary, overviewSummaryTask(d)).catch(() => null));
    if (s && (s.rank != null || s.referring_domains != null)) { out.set(d, { rank: s.rank ?? null, referring_domains: s.referring_domains ?? null, from: 'summary' }); continue; }
    const snap = await one('SELECT referring_domains, authority FROM domain_snapshots WHERE domain = ? AND (referring_domains IS NOT NULL OR authority IS NOT NULL) ORDER BY (location_code = ?) DESC, snapshot_date DESC LIMIT 1', [d, loc]).catch(() => null);
    if (snap) out.set(d, { rank: snap.authority != null ? Number(snap.authority) * 10 : null, referring_domains: snap.referring_domains ?? null, from: 'snapshot' });
  }
  return out;
}

registerTool('seo/compare-domains', guard(async ({ req, workspace, projects, input, dfs }) => {
  const domains = [...new Set([cleanDomain(input.domain), ...input.competitors.map(cleanDomain)].filter(Boolean))].slice(0, 5);
  if (domains.length < 2) return { state: 'empty', message: 'Enter your domain plus one to four competitors to compare them side by side.' };
  const loc = labsLocation(input.location);
  const wid = workspace?.id ?? null;
  const opts = { ttlDays: LABS_TTL, run: input.run };
  const overviews = await Promise.all(domains.map((d) => pull(dfs, E.rankOverview, { target: d, location_code: loc, language_code: LANGUAGE }, opts)));
  const [ranks, refDomains] = await Promise.all([
    pull(dfs, E.blBulkRanks, { targets: domains }, { ttlDays: BL_TTL, run: input.run }),
    pull(dfs, E.blBulkRefDomains, { targets: domains }, { ttlDays: BL_TTL, run: input.run }),
  ]);
  if (!overviews.some(Boolean)) return { state: 'empty', message: `Press Run to compare ${domains.length} domains (${domains.length} Labs calls + 2 Backlinks calls${priceHint(price(E.rankOverview, domains.length) + price(E.blBulkRanks) + price(E.blBulkRefDomains), req.auth, { bare: true, sep: ', ' })}).` };
  const rankMap = new Map(items(ranks).map((x) => [cleanDomain(x.target), x.rank]));
  const rdMap = new Map(items(refDomains).map((x) => [cleanDomain(x.target), x.referring_domains]));
  // BUG-032: a domain missing from the bulk calls reads the backlinks/summary Domain Overview already bought (same
  // task, cache only, $0); failing that, the newest snapshot row that summary wrote.
  const fromOverview = await overviewBacklinkFallback(domains.filter((d) => rankMap.get(d) == null || rdMap.get(d) == null), loc);
  for (const [d, v] of fromOverview) {
    if (rankMap.get(d) == null && v.rank != null) rankMap.set(d, v.rank);
    if (rdMap.get(d) == null && v.referring_domains != null) rdMap.set(d, v.referring_domains);
  }
  const snapsByDomain = {};
  for (let i = 0; i < domains.length; i++) {
    const d = domains[i];
    const m = items(overviews[i])[0]?.metrics || null;
    if (m && overviews[i] && !overviews[i].cached) await saveSnapshot({ workspaceId: wid, domain: d, loc, date: today(), source: 'labs_overview', ...snapshotFromMetrics(m), referring_domains: rdMap.get(d) ?? null, authority: authorityEngine.authority(rankMap.get(d)) });
    snapsByDomain[d] = await loadSnapshots(d, loc, input.range);
  }
  const rows = domains.map((d, i) => {
    const m = items(overviews[i])[0]?.metrics || null;
    const o = m?.organic || {};
    const p = m?.paid || {};
    return { domain: d, href: domainHref(d, projects), authority: authorityEngine.authority(rankMap.get(d)), keywords: m ? o.count ?? null : null, traffic: m ? r0(o.etv) : null, cost: m ? r0(o.estimated_paid_traffic_cost) : null, paidKeywords: m ? p.count ?? null : null, paidTraffic: m ? r0(p.etv) : null, refDomains: rdMap.get(d) ?? null, top3: m ? top3(o) : null, top10: m ? top10(o) : null, snapshots: snapsByDomain[d].length, trend: snapsByDomain[d].length ? `${snapsByDomain[d].length} points` : 'collecting', fetched: !!m };
  });
  const lead = (k) => rows.filter((x) => x[k] != null).sort((a, b) => b[k] - a[k])[0]?.domain || '—';
  const trend = compareTrend(domains, snapsByDomain);
  const charts = [
    { id: 'cd-traffic', type: 'bar', title: 'Estimated organic traffic', labels: rows.map((x) => x.domain), datasets: [{ label: 'Visits / month', data: rows.map((x) => x.traffic || 0) }] },
    { id: 'cd-kw', type: 'bar', title: 'Organic keywords', labels: rows.map((x) => x.domain), datasets: [{ label: 'Keywords', data: rows.map((x) => x.keywords || 0) }] },
  ];
  if (trend.chart) charts.push(trend.chart);
  return {
    state: 'ok',
    kpis: [
      { label: 'Domains', value: rows.length, sub: `${rows.filter((x) => x.fetched).length} with Labs data` },
      { label: 'Traffic leader', value: lead('traffic'), sub: 'estimated organic visits' },
      { label: 'Keyword leader', value: lead('keywords'), sub: 'organic keywords in top 100' },
      { label: 'Authority leader', value: lead('authority'), sub: 'RankHub Authority' },
      { label: 'Trend', value: trend.dates.length, sub: trend.collecting.length ? `snapshot dates · collecting for ${trend.collecting.length}` : `snapshot dates (${input.range})` },
    ],
    charts,
    tables: [{
      title: 'Side by side',
      columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'keywords', label: 'Organic keywords', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Organic traffic', align: 'right', kind: 'int' }, { key: 'cost', label: 'Traffic cost', align: 'right', kind: 'usd' }, { key: 'top3', label: 'Top 3', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }, { key: 'paidKeywords', label: 'Paid keywords', align: 'right', kind: 'int' }, { key: 'paidTraffic', label: 'Paid traffic', align: 'right', kind: 'int' }, { key: 'refDomains', label: 'Referring domains', align: 'right', kind: 'int' }, { key: 'trend', label: 'Trend' }],
      rows,
      note: `${rows.every((x) => x.fetched) ? '' : 'Blank cells: not fetched yet — press Run. '}Trend = snapshot points in the selected range; "collecting" until the first snapshot (a fresh fetch here or a Domain Overview backfill writes one).`,
    }],
    source: sourceOf(`DataForSEO Labs + Backlinks bulk (${locationName(loc)}) · RankHub domain_snapshots`, [...overviews, ranks, refDomains]),
    computed: `One domain_rank_overview per domain (national ${locationName(loc)} index) plus one bulk_ranks and one bulk_referring_domains call for all of them. RankHub Authority = Backlinks rank (0-1000) ÷ 10. Traffic = DataForSEO etv (Σ volume × CTR at position). The trend line reads domain_snapshots per domain since ${rangeStart(input.range)}; every fresh overview fetch adds today's row. Blank cells mean the call has not run.`,
  };
}));

// ---------- Keyword Gap ----------
const TOP100_NOTE = 'Computed over the fetched lists: the top 100 keywords by volume per competitor, so a keyword outside a competitor\'s top 100 counts as not ranked for that competitor.';
const KG_TABS = [{ key: 'missing', label: 'Missing' }, { key: 'shared', label: 'Shared' }, { key: 'weak', label: 'Weak' }, { key: 'strong', label: 'Strong' }, { key: 'untapped', label: 'Untapped' }, { key: 'unique', label: 'Unique' }];

// Set logic over the fetched per-competitor lists (Semrush's five sets). Exported for tests.
//   missing  = ∩ competitor-not-us: EVERY competitor ranks, you do not
//   untapped = ∪ competitor-not-us: at least one competitor ranks, you do not (a superset of missing; with one
//              competitor the two are the same list)
//   unique   = ∩ us-not-competitor: only you rank
// repair-07 (2026-10-07): "Missing" used to be the union (Semrush's Untapped) and "Untapped" the keywords of exactly
// one competitor, so the Missing tab over-counted and the two sets did not match the Semrush definitions the page
// claims. Each per-competitor list is the top 100 by volume, so every set is a view of those fetched rows.
export function gapSets(comps, missingLists, uniqueLists) {
  const byKeyword = new Map();
  comps.forEach((c, i) => {
    for (const row of missingLists[i] || []) {
      if (!byKeyword.has(row.keyword)) byKeyword.set(row.keyword, { ...row, myPos: null, myUrl: null, theirPos: null, theirUrl: null, competitor: null, competitors: [], positions: {} });
      const r = byKeyword.get(row.keyword);
      r.competitors.push(c);
      r.positions[c] = row.theirPos ?? null;
      if (row.theirPos != null && (r.theirPos == null || row.theirPos < r.theirPos)) { r.theirPos = row.theirPos; r.theirUrl = row.theirUrl || null; r.competitor = c; }
    }
  });
  const untapped = [...byKeyword.values()];
  const missing = untapped.filter((r) => r.competitors.length === comps.length);
  let unique = null;
  comps.forEach((c, i) => {
    const list = uniqueLists[i];
    if (!list) return;
    const keys = new Set(list.map((r) => r.keyword));
    unique = unique == null ? list.slice() : unique.filter((r) => keys.has(r.keyword));
  });
  return { missing, untapped, unique: unique || [] };
}

// repair-07: Shared / Weak / Strong are per keyword against ALL competitors (Semrush), not per (keyword, competitor):
//   shared = you and every competitor rank (keyword in every pairwise shared list)
//   weak   = shared and your position is worse (a higher number) than every competitor's
//   strong = shared and your position is better than every competitor's; anything else is 'mixed' (or 'tie')
// sharedLists[i] rows: { keyword, myPos, theirPos, ...kw columns }. Exported for tests.
export function gapShared(comps, sharedLists) {
  const byKeyword = new Map();
  comps.forEach((c, i) => {
    for (const row of sharedLists[i] || []) {
      if (!byKeyword.has(row.keyword)) byKeyword.set(row.keyword, { ...row, competitors: [], positions: {}, theirPos: null, theirUrl: null, competitor: null });
      const r = byKeyword.get(row.keyword);
      r.competitors.push(c);
      r.positions[c] = row.theirPos ?? null;
      if (r.myPos == null && row.myPos != null) { r.myPos = row.myPos; r.myUrl = row.myUrl || null; }
      if (row.theirPos != null && (r.theirPos == null || row.theirPos < r.theirPos)) { r.theirPos = row.theirPos; r.theirUrl = row.theirUrl || null; r.competitor = c; }
    }
  });
  const shared = [...byKeyword.values()].filter((r) => r.competitors.length === comps.length);
  for (const r of shared) {
    const theirs = Object.values(r.positions).filter((p) => p != null);
    if (r.myPos == null || theirs.length < comps.length) r.status = '—';
    else if (theirs.every((p) => r.myPos < p)) r.status = 'strong';
    else if (theirs.every((p) => r.myPos > p)) r.status = 'weak';
    else if (theirs.every((p) => r.myPos === p)) r.status = 'tie';
    else r.status = 'mixed';
    r.bestTheirPos = theirs.length ? Math.min(...theirs) : null;
    r.worstTheirPos = theirs.length ? Math.max(...theirs) : null;
  }
  return shared;
}

registerTool('seo/keyword-gap', guard(async ({ req, input, dfs }) => {
  const domain = cleanDomain(input.domain);
  const comps = [...new Set(input.competitors.map(cleanDomain).filter((c) => c && c !== domain))].slice(0, 4);
  const tab = pickTab(input, KG_TABS.map((t) => t.key));
  if (!domain || !comps.length) return { state: 'empty', tabs: KG_TABS, message: 'Enter your domain and one to four competitors to find the keywords they rank for and you do not.' };
  const loc = labsLocation(input.location);
  const opts = { ttlDays: LABS_TTL, run: input.run };
  const common = { location_code: loc, language_code: LANGUAGE, item_types: ['organic'], limit: 100, order_by: ['keyword_data.keyword_info.search_volume,desc'], include_serp_info: false };
  const [missing, shared, ours] = await Promise.all([
    Promise.all(comps.map((c) => pull(dfs, E.kwIntersection, { ...common, target1: c, target2: domain, intersections: false }, opts))),
    Promise.all(comps.map((c) => pull(dfs, E.kwIntersection, { ...common, target1: domain, target2: c, intersections: true }, opts))),
    Promise.all(comps.map((c) => pull(dfs, E.kwIntersection, { ...common, target1: domain, target2: c, intersections: false }, opts))),
  ]);
  const runPriceN = price(E.kwIntersection, comps.length * 3);
  if (!missing.some(Boolean) && !shared.some(Boolean) && !ours.some(Boolean)) return { state: 'empty', tabs: KG_TABS, message: `Press Run to compute the gap against ${comps.length} competitor(s): missing, shared, untapped and unique sets (${comps.length * 3} Labs domain_intersection calls${priceHint(runPriceN, req.auth, { bare: true, sep: ', ' })}).` };
  // repair-07: on a missing row target1 is the competitor, so first_domain_serp_element is THEIR position; myPos stays null.
  const gapRow = (it, c) => { const row = kwRow(it.keyword_data); const se = it.first_domain_serp_element || {}; return { ...row, competitor: c, theirPos: se.rank_group ?? null, theirUrl: se.url || null, myPos: null, myUrl: null }; };
  const missingLists = comps.map((c, i) => items(missing[i]).map((it) => gapRow(it, c)));
  const uniqueLists = comps.map((c, i) => (ours[i] ? items(ours[i]).map((it) => gapRow(it, c)) : null));
  const sets = gapSets(comps, missingLists, uniqueLists);
  const posList = (r) => r.competitors.map((c) => `${c} #${r.positions[c] ?? '—'}`).join(', ');
  const byVolume = (a, b) => (b.volume || 0) - (a.volume || 0);
  const missingRows = sets.missing.map((r) => ({ ...r, competitors: posList(r) })).sort(byVolume);
  const untappedRows = sets.untapped.map((r) => ({ ...r, competitors: posList(r) })).sort(byVolume);
  const uniqueRows = sets.unique.sort(byVolume);
  // repair-07: shared/weak/strong per keyword against all competitors (gapShared); the pairwise lists feed it.
  const sharedLists = comps.map((c, i) => items(shared[i]).map((it) => ({ ...kwRow(it.keyword_data), myPos: it.first_domain_serp_element?.rank_group ?? null, myUrl: it.first_domain_serp_element?.url || null, theirPos: it.second_domain_serp_element?.rank_group ?? null, theirUrl: it.second_domain_serp_element?.url || null })));
  const sharedRows = gapShared(comps, sharedLists).map((r) => ({ ...r, competitors: posList(r) })).sort(byVolume);
  const totals = comps.map((c, i) => ({ competitor: c, missing: first(missing[i])?.total_count ?? null, shared: first(shared[i])?.total_count ?? null, ours: first(ours[i])?.total_count ?? null }));
  const weak = sharedRows.filter((x) => x.status === 'weak').length;
  const strong = sharedRows.filter((x) => x.status === 'strong').length;
  const uniqueFetched = ours.every(Boolean);
  const tabs = KG_TABS.map((t) => ({ ...t, count: t.key === 'missing' ? missingRows.length : t.key === 'shared' ? sharedRows.length : t.key === 'weak' ? weak : t.key === 'strong' ? strong : t.key === 'untapped' ? untappedRows.length : uniqueFetched ? uniqueRows.length : undefined }));
  const kwTotals = (rows) => [{ label: 'Keywords', value: rows.length, kind: 'int' }, { label: 'Volume', value: rows.reduce((n, r) => n + (r.volume || 0), 0), kind: 'int' }, { label: 'Avg KD', value: r0(rows.filter((r) => r.kd != null).reduce((n, r, _, a) => n + r.kd / a.length, 0)) ?? null }];
  const kdCols = [{ key: 'intent', label: 'Intent', kind: 'chip' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'cpc', label: 'CPC', align: 'right', kind: 'usd' }];
  const tables = {
    missing: { title: `Missing keywords (${missingRows.length}): every competitor ranks, you do not`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'competitors', label: 'Their positions' }, { key: 'theirPos', label: 'Best of them', align: 'right' }, ...kdCols, { key: 'theirUrl', label: 'Their URL (best)' }], rows: missingRows, totals: kwTotals(missingRows), selectable: 'keyword', note: missing.some(Boolean) ? `Keywords all ${comps.length} competitor(s) rank for in the top 100 and you do not. ${TOP100_NOTE}` : `Press Run${priceHint(runPriceN, req.auth)}.` },
    shared: { title: `Shared keywords (${sharedRows.length}): you and every competitor rank`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'myPos', label: 'You', align: 'right' }, { key: 'competitors', label: 'Their positions' }, { key: 'status', label: 'Status', kind: 'chip' }, ...kdCols, { key: 'myUrl', label: 'Your URL' }], rows: sharedRows, totals: [...kwTotals(sharedRows), { label: 'Weak', value: weak, kind: 'int' }, { label: 'Strong', value: strong, kind: 'int' }], selectable: 'keyword', note: shared.some(Boolean) ? `weak = you rank below every competitor; strong = above every competitor; mixed = in between. ${TOP100_NOTE}` : `Press Run${priceHint(runPriceN, req.auth)}.` },
    weak: { title: `Weak keywords (${weak}): you rank below every competitor`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'myPos', label: 'You', align: 'right' }, { key: 'competitors', label: 'Their positions' }, { key: 'gap', label: 'Positions behind the best', align: 'right' }, ...kdCols, { key: 'myUrl', label: 'Your URL' }], rows: sharedRows.filter((x) => x.status === 'weak').map((x) => ({ ...x, gap: x.myPos - x.bestTheirPos })), selectable: 'keyword', note: shared.some(Boolean) ? `Shared keywords where your position number is higher (worse) than every competitor's. Work the ones with volume and a small gap first. ${TOP100_NOTE}` : `Press Run${priceHint(runPriceN, req.auth)}.` },
    strong: { title: `Strong keywords (${strong}): you rank above every competitor`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'myPos', label: 'You', align: 'right' }, { key: 'competitors', label: 'Their positions' }, { key: 'lead', label: 'Positions ahead of the best', align: 'right' }, ...kdCols, { key: 'myUrl', label: 'Your URL' }], rows: sharedRows.filter((x) => x.status === 'strong').map((x) => ({ ...x, lead: x.bestTheirPos - x.myPos })), selectable: 'keyword', note: shared.some(Boolean) ? `Shared keywords where you outrank every competitor: defend these. ${TOP100_NOTE}` : `Press Run${priceHint(runPriceN, req.auth)}.` },
    untapped: { title: `Untapped keywords (${untappedRows.length}): at least one competitor ranks, you do not`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'competitors', label: 'Who ranks (position)' }, { key: 'theirPos', label: 'Best of them', align: 'right' }, ...kdCols, { key: 'theirUrl', label: 'Their URL (best)' }], rows: untappedRows, totals: kwTotals(untappedRows), selectable: 'keyword', note: comps.length > 1 ? `Keywords at least one competitor ranks for and you do not; the Missing tab is the subset every competitor ranks for. ${TOP100_NOTE}` : `With one competitor the untapped set equals the missing set; add a second competitor to separate them. ${TOP100_NOTE}` },
    unique: { title: `Unique keywords (${uniqueFetched ? uniqueRows.length : 'not fetched'})`, columns: [{ key: 'keyword', label: 'Keyword', link: 'kwHref' }, { key: 'myPos', label: 'Your pos', align: 'right' }, ...kdCols, { key: 'myUrl', label: 'Your URL' }], rows: uniqueFetched ? uniqueRows : [], totals: kwTotals(uniqueFetched ? uniqueRows : []), selectable: 'keyword', note: uniqueFetched ? 'Keywords you rank for and none of the competitors do (intersection of the fetched us-not-them lists, top 100 by volume each).' : `Press Run to fetch the unique set (${comps.length} more Labs calls${priceHint(price(E.kwIntersection, comps.length), req.auth, { bare: true, sep: ', ' })}).` },
  };
  return {
    state: 'ok',
    tabs,
    kpis: [
      { label: 'Missing', value: missingRows.length, sub: 'every competitor ranks, you do not (fetched rows)' },
      { label: 'Shared', value: sharedRows.length, sub: 'you and every competitor rank (fetched rows)' },
      { label: 'Untapped', value: untappedRows.length, sub: 'at least one competitor ranks, you do not (fetched rows)' },
      { label: 'Unique', value: uniqueFetched ? uniqueRows.length : '—', sub: uniqueFetched ? 'only you rank (fetched rows)' : 'Run to fetch' },
      { label: 'Weak / strong', value: `${weak} / ${strong}`, sub: 'shared, you rank below / above every competitor' },
    ],
    charts: [{ id: 'kg-bar', type: 'bar', title: 'Gap per competitor (index totals)', labels: totals.map((t) => t.competitor), datasets: [{ label: 'Missing', data: totals.map((t) => t.missing || 0) }, { label: 'Shared', data: totals.map((t) => t.shared || 0) }, { label: 'Only you', data: totals.map((t) => t.ours || 0) }] }],
    tables: [tables[tab], { title: 'Totals per competitor', columns: [{ key: 'competitor', label: 'Competitor' }, { key: 'missing', label: 'Missing (index total)', align: 'right', kind: 'int' }, { key: 'shared', label: 'Shared (index total)', align: 'right', kind: 'int' }, { key: 'ours', label: 'Only you (index total)', align: 'right', kind: 'int' }], rows: totals }, gapSetsSummary({ missingRows, weakRows: tables.weak.rows, untappedRows, uniqueRows: uniqueFetched ? uniqueRows : null, strongRows: tables.strong.rows, input, comps })],
    source: sourceOf(`DataForSEO Labs domain_intersection (${locationName(loc)})`, [...missing, ...shared, ...ours]),
    computed: `Missing = domain_intersection(target1 = competitor, target2 = you, intersections = false). Shared = intersections = true with you as target1. Unique = domain_intersection(target1 = you, target2 = competitor, intersections = false), intersected across competitors. Sets over those lists (Semrush definitions): Missing = in every competitor's missing list; Untapped = in at least one; Shared = in every pairwise shared list, weak/strong when you rank below/above every competitor. Each list is the top 100 by volume; the "index total" columns are DataForSEO's pairwise total_count. ${kdMethodNote([...missingRows, ...sharedRows, ...uniqueRows])}`,
  };
}));

// ---- r12-seo ----
// BQ-37: Keyword Gap shows all five sets side by side with their counts and volume (missing, weak, untapped, unique,
// strong), each linking to its tab. Counts are over the fetched top-100 lists; unique says 'not fetched' until Run.
function gapSetsSummary({ missingRows, weakRows, untappedRows, uniqueRows, strongRows, input, comps }) {
  const vol = (rows) => rows.reduce((n, r) => n + (Number(r.volume) || 0), 0);
  const href = (t) => `/seo/keyword-gap?${new URLSearchParams({ domain: input.domain || '', competitors: comps.join(','), tab: t })}`;
  const row = (key, label, rows, why) => ({ set: label, key, keywords: rows == null ? 'not fetched' : rows.length, volume: rows == null ? null : vol(rows), why, open: 'open', href: href(key) });
  return {
    title: 'All five sets',
    columns: [{ key: 'set', label: 'Set', link: 'href' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'why', label: 'What it is' }],
    rows: [
      row('missing', 'Missing', missingRows, 'every competitor ranks, you do not'),
      row('weak', 'Weak', weakRows, 'all rank, you below every competitor'),
      row('untapped', 'Untapped', untappedRows, 'at least one competitor ranks, you do not'),
      row('unique', 'Unique', uniqueRows, 'only you rank'),
      row('strong', 'Strong', strongRows, 'all rank, you above every competitor'),
    ],
    note: 'Counted over the fetched top-100 lists (no extra call). Shared = weak + strong + mixed + ties; Missing is a subset of Untapped.',
  };
}

// ---- r12-seo BQ-15 ----
// Domain Overview depth (Overview tab):
//   1. Live vs all-time links: links=live (default) | links=all. The Backlink profile table shows both columns; all-time
//      is backlinks/summary with backlinks_status_type 'all' (live + lost), its own cache entry, fetched only by a
//      priced POST Run (a GET reads the cache or says "not fetched").
//   2. Pages by traffic buckets: the cached Labs relevant_pages list Top Pages already bought (or the latest stored
//      page snapshot), counted into traffic buckets. $0, nothing fetched.
//   3. The AI visibility block from stored AI runs stays (extra.ai, aiVisibility above).
import { getTool as r12GetTool } from './registry.js';

export const ALL_TIME_SUMMARY_TASK = (domain) => ({ ...overviewSummaryTask(domain), backlinks_status_type: 'all' });
export const PAGE_BUCKETS = [
  { key: '0', label: 'No traffic (0)', min: 0, max: 0 },
  { key: '1-10', label: '1-10 visits', min: 1, max: 10 },
  { key: '11-100', label: '11-100 visits', min: 11, max: 100 },
  { key: '101-1000', label: '101-1,000 visits', min: 101, max: 1000 },
  { key: '1000+', label: 'Over 1,000 visits', min: 1001, max: Infinity },
];
export function pageBuckets(etvs) {
  const vals = (etvs || []).map((v) => Math.max(0, Math.round(Number(v) || 0)));
  const total = vals.reduce((a, b) => a + b, 0);
  return PAGE_BUCKETS.map((b) => {
    const inB = vals.filter((v) => v >= b.min && v <= b.max);
    const t = inB.reduce((a, c) => a + c, 0);
    return { bucket: b.label, pages: inB.length, traffic: t, share: total ? Math.round((t / total) * 1000) / 10 : null };
  });
}

async function cachedPages(domain, loc) {
  const task = { target: domain, location_code: loc, language_code: LANGUAGE, limit: PAGES_LIMIT, item_types: ['organic'], order_by: ['metrics.organic.etv,desc'] };
  const hit = await peek(E.pages, task).catch(() => null);
  const list = items(hit);
  if (list.length) return { etvs: list.map((it) => it.metrics?.organic?.etv ?? 0), from: 'cached Labs relevant_pages (Top Pages)', fetchedAt: hit.fetchedAt, total: first(hit)?.total_count ?? list.length };
  const snap = await q('SELECT organic_etv, snapshot_date FROM page_snapshots WHERE domain = ? AND location_code = ? AND snapshot_date = (SELECT MAX(snapshot_date) FROM page_snapshots WHERE domain = ? AND location_code = ?)', [domain, loc, domain, loc]).catch(() => []);
  if (snap.length) return { etvs: snap.map((r) => r.organic_etv), from: `stored page snapshot ${day(snap[0].snapshot_date)}`, fetchedAt: snap[0].snapshot_date, total: snap.length };
  return null;
}

{
  const base = r12GetTool('seo/domain-overview');
  registerTool('seo/domain-overview', guard(async (ctx) => {
    const vm = await base.handler(ctx);
    const { input, req, dfs } = ctx;
    const domain = cleanDomain(input.domain);
    const tab = pickTab(input, DO_TABS.map((t) => t.key));
    if (!vm || vm.state !== 'ok' || !domain || tab !== 'overview') return vm;
    const mode = String(req?.query?.links || '') === 'all' ? 'all' : 'live';
    const loc = labsLocation(input.location);
    const live = await peek(E.blSummary, overviewSummaryTask(domain)).catch(() => null);
    const all = await pull(dfs, E.blSummary, ALL_TIME_SUMMARY_TASK(domain), { ttlDays: BL_TTL, run: !!input.run && mode === 'all' });
    const ls = first(live); const as = first(all);
    const q2 = new URLSearchParams(Object.entries(req?.query || {}).filter(([k, v]) => v != null && !['format', 'run', 'confirm', '_csrf', 'links'].includes(k)).map(([k, v]) => [k, String(v)]));
    const hrefFor = (m) => { const p = new URLSearchParams(q2); p.set('links', m); return `/seo/domain-overview?${p}`; };
    const v = (x, k) => (x ? x[k] ?? null : null);
    const metrics = [['Backlinks', 'backlinks'], ['Referring domains', 'referring_domains'], ['Referring main domains', 'referring_main_domains'], ['Referring IPs', 'referring_ips'], ['Broken backlinks', 'broken_backlinks']];
    const profile = {
      title: `Backlink profile: live vs all-time (showing ${mode === 'all' ? 'all-time' : 'live'})`,
      columns: [{ key: 'k', label: 'Metric' }, { key: 'live', label: 'Live', align: 'right', kind: 'int' }, { key: 'all', label: 'All-time (live + lost)', align: 'right', kind: 'int' }],
      rows: metrics.map(([label, k]) => ({ k: label, live: v(ls, k), all: v(as, k) })),
      note: as ? `All-time counts include links DataForSEO has seen that are now lost (backlinks_status_type all), cached ${BL_TTL} days.` : mode === 'all' ? `All-time totals are not fetched yet. Press Run to buy them (one Backlinks summary call${priceHint(price(E.blSummary), req?.auth, { bare: true, sep: ', ' })}; cached ${BL_TTL} days).` : 'Switch to all-time to see links that existed and were lost.',
    };
    const i = (vm.tables || []).findIndex((t) => t.title === 'Backlink profile');
    if (i >= 0) vm.tables.splice(i, 0, profile); else vm.tables = [...(vm.tables || []), profile];
    if (mode === 'all' && as) {
      const k = vm.kpis?.find((x) => x.label === 'Ref. domains');
      if (k) { k.value = as.referring_domains ?? k.value; k.sub = `${(as.backlinks ?? 0).toLocaleString('en-US')} backlinks, all-time (live + lost)`; }
    }
    vm.actions = [...(vm.actions || []), mode === 'all' ? { label: 'Show live links', href: hrefFor('live') } : { label: 'Show all-time links', href: hrefFor('all') }];
    const pages = await cachedPages(domain, loc);
    const buckets = pages ? pageBuckets(pages.etvs) : [];
    vm.tables.push({
      title: 'Pages by traffic',
      columns: [{ key: 'bucket', label: 'Estimated visits / month' }, { key: 'pages', label: 'Pages', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'share', label: 'Share of traffic', align: 'right', kind: 'pct' }],
      rows: buckets,
      note: pages ? `From ${pages.from}: ${pages.etvs.length} of ${pages.total} ranking pages. Nothing fetched.` : `No page list stored for ${domain} yet. Open Top Pages for this domain (one Labs call, cached ${LABS_TTL} days); this block reads it at $0.`,
    });
    if (all && !all.cached && as) vm.source = { ...vm.source, cost: r2((Number(vm.source?.cost) || 0) + (Number(all.cost) || 0)), cached: false };
    vm.computed = `${vm.computed || ''} Live vs all-time: backlinks/summary with backlinks_status_type live (default) and all; the all-time call is a separate priced Run. Pages by traffic: the cached Top Pages list (relevant_pages, top ${PAGES_LIMIT} by traffic) or the latest page snapshot, bucketed by estimated monthly visits.`;
    return vm;
  }), base.meta);
}
