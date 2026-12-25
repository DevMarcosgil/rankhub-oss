// Traffic & Market toolkit (phase E). Two lanes, always labelled:
//   - estimates: DataForSEO Labs (bulk_traffic_estimation, competitors_domain, relevant_pages, subdomains)
//   - real: GA4 Data API + Search Console through the Google connector (OAuth per workspace)
// Anything that needs clickstream data we do not have (audience overlap) says so plainly.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import * as google from '../integrations/google.js';
import { labsLocation } from './seo.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import * as claude from '../integrations/claude.js';
import { ensureCompetitorSitemaps } from '../jobs/competitor_sitemaps.js';
import * as actuals from '../engines/ga4-actuals.js';
import { AI_SOURCE_REGEX, summarizeAiReferrals, aiVsSite } from '../engines/ai-referrals.js';
import { priceHint, showPrices } from '../simple/prices.js';

export const deps = { claude: undefined };

const LABS = {
  bulk: 'dataforseo_labs/google/bulk_traffic_estimation/live',
  competitors: 'dataforseo_labs/google/competitors_domain/live',
  pages: 'dataforseo_labs/google/relevant_pages/live',
  subdomains: 'dataforseo_labs/google/subdomains/live',
};

const DFS_NEEDS = { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' };
const round = (v) => (v == null ? null : Math.round(Number(v)));

function noProject() {
  return { state: 'empty', message: 'Create a project first.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

function needsDfs(extra = {}) {
  return { state: 'needs', message: 'This page reads DataForSEO Labs estimates.', needs: DFS_NEEDS, ...extra };
}

function needsGoogle(st, extra = {}) {
  const actions = !st.configured ? [] : !st.connected ? [{ label: 'Connect Google', href: '/connect/google' }] : [{ label: 'Pick a property', href: '/traffic/get-started' }];
  return { state: 'needs', message: !st.configured ? 'Needs consent #11: a Google OAuth client on this deployment, then one Connect Google click. No number is shown until then.' : !st.connected ? 'Needs consent #11: the Google connector for this workspace (one click, read-only). No number is shown until then.' : 'Google is connected; choose the GA4 property that matches this project.', needs: st.needs, actions, source: { name: 'Google Analytics 4 (not connected)' }, ...extra };
}

function orgMetrics(item) {
  const m = item?.metrics?.organic || {};
  const p = item?.metrics?.paid || {};
  return { etv: round(m.etv), count: m.count ?? null, paidEtv: round(p.etv), paidCount: p.count ?? null, top3: (m.pos_1 || 0) + (m.pos_2_3 || 0), top10: (m.pos_1 || 0) + (m.pos_2_3 || 0) + (m.pos_4_10 || 0), isNew: m.is_new ?? null, isUp: m.is_up ?? null, isDown: m.is_down ?? null, isLost: m.is_lost ?? null };
}

async function bulkTraffic(dfs, targets, location, { cacheOnly = false } = {}) {
  const res = await dfs.call(LABS.bulk, { targets, location_code: labsLocation(location), language_code: 'en' }, cacheOnly ? { ttlDays: 7, cacheOnly: true } : { ttlDays: 7 });
  const map = {};
  for (const it of dfs.items(res)) map[it.target] = orgMetrics(it);
  return { map, res };
}

// GA4 wrapper: returns { rows } or a 'needs' view model. The property is the project's own pick.
async function ga4(workspace, project, body) {
  const st = await google.state(workspace.id, project?.id ?? null);
  if (!st.ga4) return { needs: needsGoogle(st) };
  try {
    const r = await google.ga4RunReport(workspace.id, body, { projectId: project?.id ?? null });
    return { rows: r.rows, propertyId: r.propertyId, st };
  } catch (e) {
    return { needs: { state: 'error', message: `GA4 request failed: ${e.message}`, source: { name: 'Google Analytics 4' } } };
  }
}

const GA4_SOURCE = (propertyId) => ({ name: `Google Analytics 4 (property ${propertyId})`, fetchedAt: new Date(), cost: 0 });

// Search Console Links CSV import panel data (D-028: the API has no links endpoint; the UI export is the only way).
async function gscPanel(workspace, project, req) {
  if (!project) return null;
  const imports = await q('SELECT id, filename, rows_read, rows_stored, skipped, created_at FROM link_imports WHERE workspace_id = ? AND domain = ? AND source = "gsc" ORDER BY id DESC LIMIT 10', [workspace.id, project.domain]);
  const n = await one('SELECT COUNT(*) AS n FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = "gsc"', [workspace.id, project.domain]);
  const flag = String(req?.query?.gsc || '');
  return { imports, stored: Number(n?.n || 0), flag, domain: project.domain };
}

// ---------- G55: small-site note ----------
// Panel/clickstream traffic tools print n/a for domains below their panel threshold (all of our own domains
// on 2026-09-30). RankHub's number is a Labs estimate (search volume x CTR over ranked keywords), so it
// exists for small sites; this note says what that number is so nobody reads it as measured visits.
export const SMALL_SITE_ETV = 1000;
export const SMALL_SITE_HINT = 'Small sites: panel-based traffic tools often show n/a below their panel threshold; RankHub shows a Labs estimate instead (search volume x click-through rate summed over the keywords the site ranks for). Read it as an order of magnitude, and use GA4 (Traffic > Get Started) for measured visits.';

// ---------- G52: AI "Traffic insights" paragraph (Claude lane, gated, explicit click) ----------
// Claude reads ONLY the figures already on the page (KPI tiles and the first rows of each table) and
// writes one short paragraph. No key: a needs card. Nothing is stored or sent anywhere else.
export function insightsInput(vm) {
  const k = (vm.kpis || []).map((x) => `${x.label}: ${x.value ?? 'n/a'}${x.sub ? ` (${x.sub})` : ''}`).join('\n');
  const t = (vm.tables || []).map((tb) => `${tb.title || 'Table'}\n${(tb.columns || []).filter((c) => !c.hidden && c.kind !== 'actions').map((c) => c.label || c.key).join(' | ')}\n${(tb.rows || []).slice(0, 12).map((r) => (tb.columns || []).filter((c) => !c.hidden && c.kind !== 'actions').map((c) => (r[c.key] == null ? '' : String(r[c.key]))).join(' | ')).join('\n')}`).join('\n\n');
  return `${k}\n\n${t}`.slice(0, 8000);
}

export async function trafficInsights(vm, { completeFn } = {}) {
  const fn = completeFn || deps.claude || (claude.isConfigured() ? claude.complete : null);
  if (!fn) return { text: null, needs: claude.needsClaude(), note: 'Needs ANTHROPIC_API_KEY; no insight is written without it.' };
  const out = await fn({ system: 'You write a short "traffic insights" paragraph for a small business owner from the figures given. Use ONLY numbers that appear in the input, copied exactly; never compute new figures, never guess causes you cannot see, never invent a percentage. Say which domain leads, where the owner stands, and one thing worth checking next. Four sentences maximum. Estimates must be called estimates.', user: insightsInput(vm), maxTokens: 400 });
  const text = String(out?.text ?? out ?? '').trim();
  return { text: text || null, model: out?.model || null, note: text ? null : 'Claude returned no text.' };
}

async function withInsights(vm, { req, href }) {
  const want = req?.query?.insights === '1';
  const actions = [...(vm.actions || [])];
  if (!want && vm.state === 'ok') actions.push({ label: claude.isConfigured() || deps.claude ? 'Traffic insights (one Claude call)' : 'Traffic insights (needs Claude key)', href: `${href}&insights=1` });
  let insights = null;
  if (want && vm.state === 'ok') {
    try { insights = await trafficInsights(vm); } catch (e) { insights = { text: null, note: `Claude: ${e.message}` }; }
  }
  return { ...vm, actions, view: vm.view || 'traffic-insights', extra: { ...(vm.extra || {}), insights } };
}

// ---------- Get Started ----------
registerTool('traffic/get-started', async ({ workspace, project, req }) => {
  const st = await google.state(workspace.id, project?.id ?? null);
  const c = st.connector || {};
  const rows = [
    { lane: 'Traffic Overview, Market Overview, Top Pages, Bulk Analysis, Subfolders', source: 'DataForSEO Labs estimates', status: 'available with DataForSEO credentials' },
    { lane: 'Channels (8), Sources & Destinations, Regions, Demographics, Behavior, Daily Trends', source: 'GA4 (real sessions)', status: st.ga4 ? 'connected' : 'needs Google connector' },
    { lane: 'Page Groups (clicks / impressions), Organic Search queries', source: 'Search Console', status: st.gsc ? 'connected' : 'needs Google connector' },
    { lane: 'Audience Overlap', source: 'clickstream panel', status: 'not available (we do not license clickstream data)' },
  ];
  return {
    state: st.ga4 ? 'ok' : 'needs',
    message: st.ga4 ? `Google connected. GA4 property ${c.propertyId}${c.siteUrl ? `, Search Console ${c.siteUrl}` : ', no Search Console site picked'}.` : !st.configured ? 'Needs consent #11: set the Google OAuth client, then connect.' : !st.connected ? 'Needs consent #11: connect Google to unlock real traffic for your own sites.' : 'Connected. Pick the GA4 property (and Search Console site) for this project.',
    needs: st.ga4 ? undefined : st.needs,
    actions: st.configured && !st.connected ? [{ label: 'Connect Google (read-only)', href: '/connect/google' }] : [],
    kpis: [
      { label: 'OAuth client', value: st.configured ? 'set' : 'missing', sub: 'GOOGLE_CLIENT_ID / SECRET' },
      { label: 'Workspace connection', value: st.connected ? 'connected' : 'not yet', sub: c.updatedAt ? `updated ${new Date(c.updatedAt).toISOString().slice(0, 10)}` : '' },
      { label: 'GA4 property', value: c.propertyId || '—', sub: (c.properties || []).length ? `${c.properties.length} visible` : '' },
      { label: 'Search Console', value: c.siteUrl || '—', sub: (c.sites || []).length ? `${c.sites.length} visible` : '' },
    ],
    tables: [{ title: 'What each lane needs', columns: [{ key: 'lane', label: 'Pages' }, { key: 'source', label: 'Source' }, { key: 'status', label: 'Status' }], rows }],
    view: 'traffic-get-started',
    extra: { st, connector: c, redirectUri: google.redirectUri(), gsc: await gscPanel(workspace, project, req) },
    source: { name: 'RankHub connectors table', fetchedAt: new Date() },
    computed: 'Scopes requested: analytics.readonly and webmasters.readonly. Refresh tokens are stored per workspace in the connectors table and never shown; the GA4 property and Search Console site are picked per project, so each site reads its own analytics. Disconnecting deletes the row; revoke at myaccount.google.com/permissions as well.',
  };
});

// ---------- Traffic Overview ----------
registerTool('traffic/overview', async ({ req, workspace, project, input, dfs }) => {
  const domain = input.domain;
  if (!domain) return { state: 'empty', message: 'Enter a domain.' };
  const out = { kpis: [], charts: [], tables: [], computed: 'Estimated traffic (ETV) = sum over ranked keywords of search volume x CTR for the position, from DataForSEO Labs (monthly, US or the selected location). Real sessions come from GA4 only for the connected property and are labelled as such.' };
  const own = project && domain === project.domain;
  const st = own ? await google.state(workspace.id, project?.id ?? null) : { ga4: false };
  if (st.ga4) {
    const r = await ga4(workspace, project, { dateRanges: [google.rangeFor(input.date)], dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }] });
    if (r.rows) {
      const total = r.rows.reduce((s, x) => s + x.sessions, 0);
      out.ga4Organic = r.rows.filter((x) => x.sessionDefaultChannelGroup === 'Organic Search').reduce((s, x) => s + x.sessions, 0);
      out.kpis.push({ label: 'Sessions (real)', value: total, sub: `GA4, last ${google.rangeFor(input.date).days} days` });
      out.tables.push({ title: 'Real sessions by channel (GA4)', columns: [{ key: 'sessionDefaultChannelGroup', label: 'Channel' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: r.rows.sort((a, b) => b.sessions - a.sessions) });
      out.source = GA4_SOURCE(r.propertyId);
    }
  }
  if (!dfs.isConfigured()) return out.kpis.length ? { ...out, state: 'ok' } : needsDfs({ message: 'Estimates need DataForSEO; real sessions need the Google connector (Traffic -> Get Started).' });
  const { map, res } = await bulkTraffic(dfs, [domain], input.location);
  const m = map[domain];
  if (!m) return { ...out, state: out.kpis.length ? 'ok' : 'empty', message: `DataForSEO Labs has no ranking data for ${domain} in this location. ${SMALL_SITE_HINT}`, source: out.source || { name: 'DataForSEO Labs bulk_traffic_estimation', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached } };
  const small = (m.etv ?? 0) < SMALL_SITE_ETV;
  out.kpis.push({ label: 'Est. organic traffic / mo', value: m.etv, sub: small ? 'Labs estimate · small site, see the note under the chart' : 'DataForSEO Labs estimate' }, { label: 'Ranking keywords', value: m.count, sub: 'organic SERPs containing the domain' }, { label: 'Est. paid traffic / mo', value: m.paidEtv, sub: `${m.paidCount ?? 0} paid SERPs` });
  out.charts.push({ id: 'ov', type: 'bar', title: 'Estimated monthly traffic', labels: ['Organic', 'Paid'], datasets: [{ label: 'visits', data: [m.etv || 0, m.paidEtv || 0] }], note: SMALL_SITE_HINT });
  if (out.ga4Organic != null) {
    const band = actuals.errorBand(m.etv, out.ga4Organic, google.rangeFor(input.date).days);
    out.kpis.push({ label: 'Labs vs GA4 (organic)', value: actuals.fmtRatio(band), sub: `${band.label}; GA4 organic ${band.actualMonthly.toLocaleString('en-US')}/mo (scaled to 30 days)` });
    out.errorBand = band;
    out.computed += ` Error band: Labs organic estimate / GA4 organic-search sessions scaled to 30 days (x1 = exact). Shown for our own connected project only; competitor figures stay estimates.`;
  }
  delete out.ga4Organic;
  out.source = out.source || { name: 'DataForSEO Labs bulk_traffic_estimation', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached };
  out.smallSite = small;
  out.computed += ` ${SMALL_SITE_HINT} RankHub flags a site as small below ${SMALL_SITE_ETV.toLocaleString('en-US')} estimated organic visits a month (our own cut-off for showing this note, not a panel threshold).`;
  return withInsights({ ...out, state: 'ok' }, { req, workspace, href: `/traffic/overview?domain=${encodeURIComponent(domain)}&location=${input.location}${project ? `&project=${project.id}` : ''}` });
});

// ---------- Market Overview ----------
// G51: a "stored market" = the project's watched competitor set (Competitor Monitoring) and its monthly
// Labs snapshots. Market Summary and the Growth Quadrant read only stored snapshots; the priced Run adds
// this month's snapshot with one bulk_traffic_estimation call. Growth needs two stored months per domain.
export function marketSummary(rows) {
  const list = rows.filter((r) => r.etv != null).map((r) => ({ domain: r.domain, etv: Number(r.etv) })).sort((a, b) => b.etv - a.etv);
  const total = list.reduce((s, r) => s + r.etv, 0);
  if (!list.length || !total) return { players: list.length, total, top1: null, top3: null, hhi: null, structure: null, leader: list[0]?.domain || null };
  const shares = list.map((r) => (r.etv / total) * 100);
  const top1 = Math.round(shares[0] * 10) / 10;
  const top3 = Math.round(shares.slice(0, 3).reduce((s, x) => s + x, 0) * 10) / 10;
  const hhi = Math.round(shares.reduce((s, x) => s + x * x, 0));
  // Bands follow the US merger-guideline HHI convention (below 1,500 / 1,500-2,500 / above 2,500).
  const structure = hhi < 1500 ? 'fragmented' : hhi <= 2500 ? 'moderately concentrated' : 'concentrated';
  return { players: list.length, total: Math.round(total), top1, top3, hhi, structure, leader: list[0].domain };
}

// points: [{ domain, etv, growth }] with growth in % (null when only one month is stored).
export function growthQuadrant(points) {
  const plotted = points.filter((p) => p.etv != null && p.growth != null);
  const sorted = plotted.map((p) => Number(p.etv)).sort((a, b) => a - b);
  const mid = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  const quadrant = (p) => {
    if (p.etv == null || p.growth == null) return 'needs two months';
    const big = Number(p.etv) >= mid;
    return big ? (p.growth >= 0 ? 'large and growing' : 'large and shrinking') : (p.growth >= 0 ? 'small and growing' : 'small and shrinking');
  };
  return { medianEtv: mid, points: points.map((p) => ({ ...p, quadrant: quadrant(p) })) };
}

async function storeSnapshots(projectId, domains, map, month = monthKey()) {
  for (const d of domains) {
    const m = map[d];
    await q('INSERT INTO competitor_snapshots (project_id, domain, month, organic_etv, organic_count, paid_etv) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE organic_etv = VALUES(organic_etv), organic_count = VALUES(organic_count), paid_etv = VALUES(paid_etv), fetched_at = NOW()', [projectId, d, month, m?.etv ?? null, m?.count ?? null, m?.paidEtv ?? null]);
  }
}

export async function storedMarket({ project, dfs, input, req }) {
  const watch = await q('SELECT domain FROM competitor_watch WHERE project_id = ? ORDER BY domain', [project.id]);
  const domains = [project.domain, ...watch.map((w) => w.domain)];
  const est = PRICE_ESTIMATE[LABS.bulk];
  let ran = null;
  if (input.run && req?.query?.action === 'market' && watch.length) {
    if (!dfs.isConfigured()) ran = { error: 'needs DataForSEO credentials; nothing was run.' };
    else {
      try { const { map, res } = await bulkTraffic(dfs, domains, project.location_code); await storeSnapshots(project.id, domains, map); ran = { cost: res.cost, cached: res.cached, fetchedAt: res.fetchedAt }; } catch (e) { ran = { error: e.message }; }
    }
  }
  const snaps = watch.length ? await q('SELECT domain, month, organic_etv FROM competitor_snapshots WHERE project_id = ? AND domain IN (?) ORDER BY month DESC', [project.id, domains]) : [];
  const per = domains.map((d) => {
    const mine = snaps.filter((x) => x.domain === d && x.organic_etv != null);
    const [cur, prev] = mine;
    const etv = cur ? Math.round(Number(cur.organic_etv)) : null;
    const pEtv = prev ? Math.round(Number(prev.organic_etv)) : null;
    return { domain: d, you: d === project.domain ? 'you' : '', etv, month: cur?.month || null, prevEtv: pEtv, prevMonth: prev?.month || null, growth: etv != null && pEtv ? Math.round(((etv - pEtv) / pEtv) * 1000) / 10 : null };
  });
  const latestMonth = per.map((r) => r.month).filter(Boolean).sort().pop() || null;
  const summary = marketSummary(per.filter((r) => r.month === latestMonth));
  const quad = growthQuadrant(per);
  for (const r of quad.points) r.share = summary.total && r.etv != null && r.month === latestMonth ? Math.round((r.etv / summary.total) * 1000) / 10 : null;
  const plotted = quad.points.filter((p) => p.quadrant !== 'needs two months');
  const runHref = `/traffic/market-overview?project=${project.id}&domain=${encodeURIComponent(project.domain)}&run=1&action=market`;
  return {
    watch: watch.length, domains, ran, latestMonth, summary, quad, plotted, est, runHref,
    action: watch.length ? { label: `Run market snapshot (1 Labs call for ${domains.length} domains${priceHint(est, req.auth, { bare: true, sep: ', ' })}${showPrices(req.auth) ? '; $0 if cached this week' : '; free if cached this week'})`, href: runHref } : null,
  };
}

function marketBlocks(m) {
  const kpis = [];
  const charts = [];
  const tables = [];
  if (!m.watch) return { kpis, charts, tables, note: 'No stored market yet: add competitor domains on Traffic > Competitor Monitoring; Market Summary and the Growth Quadrant read that set.' };
  const s = m.summary;
  kpis.push(
    { label: 'Stored market', value: m.domains.length, sub: `you + ${m.watch} watched · latest month ${m.latestMonth || 'none yet'}` },
    { label: 'Top-3 share', value: s.top3 == null ? '—' : `${s.top3}%`, sub: s.leader ? `leader ${s.leader} at ${s.top1}%` : 'needs a snapshot' },
    { label: 'Concentration (HHI)', value: s.hhi ?? '—', sub: s.structure || 'needs a snapshot' },
  );
  if (m.plotted.length) {
    charts.push({ id: 'quad', type: 'scatter', title: 'Growth quadrant (stored market)', labels: [], datasets: m.plotted.map((p) => ({ label: p.domain, data: [{ x: p.etv, y: p.growth }], pointRadius: 6 })), options: { scales: { x: { title: { display: true, text: 'Est. organic visits / mo (latest stored month)' } }, y: { title: { display: true, text: 'Growth % vs the previous stored month' } } } }, note: `Split lines: median traffic ${Math.round(m.quad.medianEtv).toLocaleString('en-US')} visits/mo (left/right) and 0% growth (up/down). Labs estimates, not measured visits.` });
  }
  tables.push({
    title: `Market summary and growth quadrant (${m.latestMonth || 'no snapshot yet'})`,
    columns: [{ key: 'domain', label: 'Domain' }, { key: 'you', label: '' }, { key: 'etv', label: 'Est. organic / mo', align: 'right', kind: 'int' }, { key: 'share', label: 'Share %', align: 'right' }, { key: 'prevEtv', label: 'Previous stored', align: 'right', kind: 'int' }, { key: 'prevMonth', label: 'Previous month' }, { key: 'growth', label: 'Growth %', align: 'right' }, { key: 'quadrant', label: 'Quadrant', kind: 'chip' }],
    rows: m.quad.points.sort((a, b) => (b.etv || 0) - (a.etv || 0)),
    note: m.plotted.length ? undefined : 'Growth needs two stored months per domain; the quadrant fills in after next month\'s snapshot (Run, or the monthly Competitor Monitoring refresh).',
  });
  return { kpis, charts, tables };
}

registerTool('traffic/market-overview', async ({ req, workspace, project, input, dfs }) => {
  const domain = input.domain;
  if (!domain) return { state: 'empty', message: 'Enter a domain.' };
  const market = project ? await storedMarket({ project, dfs, input, req }) : null;
  const mb = market ? marketBlocks(market) : { kpis: [], charts: [], tables: [] };
  const marketComputed = ' Stored market (G51): the project plus its Competitor Monitoring watchlist, read from stored monthly Labs snapshots. Share = domain estimate / set total for the latest stored month. Top-3 share = the three largest shares added. HHI = sum of squared % shares (0-10,000); below 1,500 fragmented, 1,500-2,500 moderately concentrated, above 2,500 concentrated. Growth % = (latest stored month - previous stored month) / previous stored month. Quadrant: right of the median traffic of plotted domains = large, above 0% growth = growing.';
  const flash = market?.ran ? (market.ran.error ? `Market snapshot not stored: ${market.ran.error}` : `Market snapshot stored for ${monthKey()} (${market.ran.cached ? 'cache' : 'fetched now'}${showPrices(req.auth) ? (market.ran.cached ? ', $0' : `, cost $${Number(market.ran.cost || 0).toFixed(4)}`) : ''}).`) : undefined;
  const marketActions = market?.action ? [market.action] : [];
  if (!dfs.isConfigured()) {
    if (market?.watch) return { ...needsDfs({ message: 'Live market discovery needs DataForSEO; the stored market below reads saved snapshots only.' }), flash, kpis: mb.kpis, charts: mb.charts, tables: mb.tables, computed: marketComputed.trim() };
    return needsDfs();
  }
  // BQ-02 / D-402: live discovery (competitors_domain + bulk_traffic_estimation) is bought only on Run. A plain open
  // shows what is cached (7-14 days) for free, or asks for Run with the stored market below.
  const cacheOnly = !input.run;
  let comp; let discovered; let set; let map; let res;
  try {
    comp = await dfs.call(LABS.competitors, { target: domain, location_code: labsLocation(input.location), language_code: 'en', exclude_top_domains: true, limit: 8, order_by: ['intersections,desc'] }, cacheOnly ? { ttlDays: 14, cacheOnly: true } : { ttlDays: 14 });
    discovered = dfs.items(comp).map((it) => it.domain).filter((d) => d && d !== domain);
    set = [...new Set([domain, ...input.competitors, ...discovered])].slice(0, 12);
    ({ map, res } = await bulkTraffic(dfs, set, input.location, { cacheOnly }));
  } catch (e) {
    if (e?.code !== 'needs_run') throw e;
    const runHref = `/traffic/market-overview?domain=${encodeURIComponent(domain)}&location=${input.location}${project ? `&project=${project.id}` : ''}&run=1`;
    return {
      state: mb.tables.length ? 'ok' : 'empty', flash, message: e.message,
      kpis: mb.kpis, charts: mb.charts, tables: mb.tables,
      actions: [{ label: 'Run market discovery', href: runHref }, ...marketActions],
      source: { name: 'not fetched (press Run)', fetchedAt: null, cost: 0 },
      computed: 'Opening this page never spends: market discovery (competitors_domain, then bulk_traffic_estimation for the set) runs only when you press Run; anything fetched in the last 7-14 days shows here at no cost.' + (market ? marketComputed : ''),
    };
  }
  const rows = set.map((d) => ({ domain: d, you: d === domain ? 'you' : '', etv: map[d]?.etv ?? null, count: map[d]?.count ?? null, paidEtv: map[d]?.paidEtv ?? null, href: `/seo/domain-overview?domain=${encodeURIComponent(d)}` })).sort((a, b) => (b.etv || 0) - (a.etv || 0));
  const total = rows.reduce((s, r) => s + (r.etv || 0), 0);
  for (const r of rows) r.share = total ? Math.round(((r.etv || 0) / total) * 1000) / 10 : null;
  const you = rows.find((r) => r.you);
  const live = marketSummary(rows);
  const vm = {
    state: 'ok',
    flash,
    kpis: [
      { label: 'Competitor set', value: rows.length - 1, sub: `${discovered.length} discovered by shared keywords + ${input.competitors.length} yours` },
      { label: 'Your traffic share', value: you?.share == null ? '—' : `${you.share}%`, sub: 'of the set\'s estimated organic traffic' },
      { label: 'Your rank in set', value: you ? rows.indexOf(you) + 1 : '—', sub: 'by estimated organic traffic' },
      { label: 'Discovered set: top-3 share', value: live.top3 == null ? '—' : `${live.top3}%`, sub: live.hhi == null ? '' : `HHI ${live.hhi} · ${live.structure}` },
      ...mb.kpis,
    ],
    charts: [{ id: 'mk', type: 'bar', title: 'Estimated organic traffic / month', labels: rows.map((r) => r.domain), datasets: [{ label: 'visits', data: rows.map((r) => r.etv || 0) }] }, ...mb.charts],
    tables: [{ title: 'Market set', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'you', label: '' }, { key: 'etv', label: 'Est. organic / mo', align: 'right', kind: 'int' }, { key: 'share', label: 'Share %', align: 'right' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'paidEtv', label: 'Est. paid / mo', align: 'right', kind: 'int' }], rows }, ...mb.tables],
    actions: marketActions,
    source: { name: 'DataForSEO Labs competitors_domain + bulk_traffic_estimation', fetchedAt: res.fetchedAt, cost: (comp.cost || 0) + (res.cost || 0), cached: comp.cached && res.cached },
    computed: 'Competitors = domains sharing the most ranking keywords with yours (competitors_domain, world-largest sites excluded), plus the ones you typed. Traffic share = a domain\'s estimated organic traffic / the set total. Two Labs calls, cached 7-14 days.' + (market ? marketComputed : ''),
  };
  if (mb.note) vm.tables[0].note = mb.note;
  return withInsights(vm, { req, workspace, href: `/traffic/market-overview?domain=${encodeURIComponent(domain)}&location=${input.location}${project ? `&project=${project.id}` : ''}` });
});

// ---------- Top Pages ----------
registerTool('traffic/top-pages', async ({ workspace, project, input, dfs }) => {
  const domain = input.domain;
  if (!domain) return { state: 'empty', message: 'Enter a domain.' };
  const tables = [];
  let source;
  if (project && domain === project.domain) {
    const st = await google.state(workspace.id, project?.id ?? null);
    if (st.ga4) {
      const r = await ga4(workspace, project, { dateRanges: [google.rangeFor(input.date)], dimensions: [{ name: 'pagePath' }], metrics: [{ name: 'screenPageViews' }, { name: 'sessions' }], orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }], limit: 50 });
      if (r.rows) { tables.push({ title: 'Real page views (GA4)', columns: [{ key: 'pagePath', label: 'Page' }, { key: 'screenPageViews', label: 'Views', align: 'right', kind: 'int' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }], rows: r.rows }); source = GA4_SOURCE(r.propertyId); }
    }
  }
  if (!dfs.isConfigured()) return tables.length ? { state: 'ok', tables, source } : needsDfs();
  const res = await dfs.call(LABS.pages, { target: domain, location_code: labsLocation(input.location), language_code: 'en', limit: 50, order_by: ['metrics.organic.etv,desc'] }, { ttlDays: 7 });
  const own = !!(project && domain === project.domain);
  const range = google.rangeFor(input.date);
  const org = own && source ? await actuals.ga4OrganicByPage(workspace, project, range) : null;
  const rows = dfs.items(res).map((it) => {
    const m = orgMetrics(it);
    const row = { page: it.page_address, etv: m.etv, count: m.count, top3: m.top3, top10: m.top10, paidEtv: m.paidEtv };
    if (org?.map) { const a = org.map.get(actuals.normPath(it.page_address)); row.ga4 = a ? Math.round((a.sessions * 30) / range.days) : 0; row.band = actuals.fmtRatio(actuals.errorBand(m.etv, a ? a.sessions : 0, range.days)); }
    return row;
  });
  const cols = [{ key: 'page', label: 'Page' }, { key: 'etv', label: 'Est. traffic / mo', align: 'right', kind: 'int' }];
  if (org?.map) cols.push({ key: 'ga4', label: 'GA4 organic / mo', align: 'right', kind: 'int' }, { key: 'band', label: 'Est. / actual', align: 'right' });
  cols.push({ key: 'count', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'top3', label: 'Top 3', align: 'right' }, { key: 'top10', label: 'Top 10', align: 'right' }, { key: 'paidEtv', label: 'Paid', align: 'right', kind: 'int' });
  tables.push({ title: org?.map ? 'Estimated top pages (Labs) beside GA4 organic sessions' : 'Estimated top pages (Labs)', columns: cols, rows, note: rows.length ? (org?.error ? `GA4 organic join failed: ${org.error}` : org?.map ? 'GA4 organic / mo = organic-search sessions landing on the page, scaled to 30 days. Est. / actual: x1 = the Labs estimate is exact.' : undefined) : 'No ranked pages in Labs for this domain and location.' });
  return {
    state: rows.length || tables.length > 1 ? 'ok' : 'empty',
    kpis: [{ label: 'Pages with rankings', value: rows.length, sub: 'top 50 by estimated traffic' }, { label: 'Traffic in top 50 pages', value: rows.reduce((s, r) => s + (r.etv || 0), 0), sub: 'estimated, per month' }],
    tables,
    source: source || { name: 'DataForSEO Labs relevant_pages', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
    computed: 'Labs relevant_pages returns each page\'s ranked keywords and estimated traffic (volume x CTR by position). Real GA4 views appear above it for the connected project domain, and the Labs table gains GA4 organic sessions per page (landingPage, channel Organic Search, scaled to 30 days) with the estimate / actual ratio.',
  };
});

// ---------- Competitor Monitoring (watchlist + monthly snapshots) ----------
export function monthKey(d = new Date()) { return new Date(d).toISOString().slice(0, 7); }
export function prevMonthKey(d = new Date()) { const x = new Date(d); x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() - 1); return x.toISOString().slice(0, 7); }

registerTool('traffic/competitor-monitoring', async ({ req, workspace, project, dfs, input }) => {
  if (!project) return noProject();
  const watch = await q('SELECT id, domain, added_at FROM competitor_watch WHERE project_id = ? ORDER BY domain', [project.id]);
  const domains = [project.domain, ...watch.map((w) => w.domain)];
  const month = monthKey();
  const prev = prevMonthKey();
  let source = { name: 'RankHub database (competitor_snapshots)', fetchedAt: new Date() };
  let needs;
  const have = await q('SELECT domain FROM competitor_snapshots WHERE project_id = ? AND month = ?', [project.id, month]);
  const missing = domains.filter((d) => !have.some((h) => h.domain === d));
  // BQ-02 / D-402: the monthly snapshot is bought only on Refresh (Run), never on the first view of the month.
  if (missing.length && dfs.isConfigured() && input.run) {
    const { map, res } = await bulkTraffic(dfs, domains, project.location_code);
    await storeSnapshots(project.id, domains, map, month);
    source = { name: 'DataForSEO Labs bulk_traffic_estimation -> competitor_snapshots', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached };
  } else if (missing.length && !dfs.isConfigured()) {
    needs = DFS_NEEDS;
  }
  const snaps = await q('SELECT domain, month, organic_etv, organic_count, paid_etv FROM competitor_snapshots WHERE project_id = ? AND month IN (?, ?)', [project.id, month, prev]);
  // G53: new pages / posts from the weekly sitemap diff (own fetch, stored by the competitor_sitemaps job).
  if (watch.length) await ensureCompetitorSitemaps().catch(() => null);
  const alerts = watch.length ? await q('SELECT domain, url, kind, lastmod, first_seen FROM competitor_pages WHERE project_id = ? AND baseline = 0 AND first_seen >= (NOW() - INTERVAL 30 DAY) ORDER BY first_seen DESC, id DESC LIMIT 200', [project.id]) : [];
  const runs = watch.length ? await q('SELECT r.domain, r.sitemaps, r.urls, r.new_urls, r.error, r.ran_at FROM competitor_sitemap_runs r JOIN (SELECT domain, MAX(id) AS id FROM competitor_sitemap_runs WHERE project_id = ? GROUP BY domain) last ON last.id = r.id ORDER BY r.domain', [project.id]) : [];
  const sitemapFlash = req?.query?.sitemaps ? `Sitemap check queued (job #${Number(req.query.sitemaps)}); results land on the next job tick (every 15 minutes).` : undefined;
  const rows = domains.map((d) => {
    const now = snaps.find((s) => s.domain === d && s.month === month);
    const before = snaps.find((s) => s.domain === d && s.month === prev);
    const etv = now ? Number(now.organic_etv) : null;
    const petv = before ? Number(before.organic_etv) : null;
    return { domain: d, you: d === project.domain ? 'you' : '', etv, count: now ? now.organic_count : null, prevEtv: petv, delta: etv != null && petv != null ? round(etv - petv) : null, deltaPct: etv != null && petv ? Math.round(((etv - petv) / petv) * 1000) / 10 : null, href: `/seo/domain-overview?domain=${encodeURIComponent(d)}` };
  });
  return {
    state: watch.length ? (needs ? 'needs' : 'ok') : 'empty',
    message: watch.length ? (needs ? 'Watchlist saved; snapshots need DataForSEO.' : missing.length && !input.run ? `This month's snapshot is not stored yet for ${missing.length} of ${domains.length} domain(s). Press "Refresh this month" (one Labs call for every row); opening this page never spends.` : undefined) : 'Add competitor domains to watch. One Labs call per month refreshes every row.',
    needs,
    kpis: [{ label: 'Watched domains', value: watch.length, sub: 'plus your own' }, { label: 'This month', value: month, sub: `${have.length + (missing.length && !needs && input.run ? missing.length : 0)} of ${domains.length} snapshotted` }, { label: 'Previous month rows', value: snaps.filter((s) => s.month === prev).length, sub: 'deltas need both months' }, ...(watch.length ? [{ label: 'New pages / posts (30 days)', value: runs.length ? alerts.length : '—', sub: runs.length ? `${alerts.filter((a) => a.kind === 'post').length} posts · weekly sitemap diff` : 'first sitemap check pending' }] : [])],
    tables: [
      { title: 'Watchlist', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'you', label: '' }, { key: 'etv', label: `Est. organic (${month})`, align: 'right', kind: 'int' }, { key: 'prevEtv', label: `Est. organic (${prev})`, align: 'right', kind: 'int' }, { key: 'delta', label: 'Delta', align: 'right', kind: 'int' }, { key: 'deltaPct', label: 'Delta %', align: 'right' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }], rows, note: 'Monthly deltas appear once two calendar months of snapshots exist.' },
      ...(watch.length ? [
        { title: `New pages and posts, last 30 days (${alerts.length})`, columns: [{ key: 'first_seen', label: 'First seen', kind: 'date' }, { key: 'domain', label: 'Competitor' }, { key: 'kind', label: 'Type', kind: 'chip' }, { key: 'url', label: 'URL', link: 'url' }, { key: 'lastmod', label: 'Sitemap lastmod' }], rows: alerts, note: runs.length ? (alerts.length ? 'A URL counts as new the first week it appears in the competitor\'s sitemap after the baseline run.' : 'No new URLs since the baseline run.') : 'The first weekly sitemap check stores a baseline (no alerts); new URLs show from the second check on.' },
        { title: 'Last sitemap check per competitor', columns: [{ key: 'domain', label: 'Competitor' }, { key: 'ran_at', label: 'Checked', kind: 'datetime' }, { key: 'sitemaps', label: 'Sitemaps read', align: 'right' }, { key: 'urls', label: 'URLs', align: 'right', kind: 'int' }, { key: 'new_urls', label: 'New', align: 'right' }, { key: 'error', label: 'Problem' }], rows: runs },
      ] : []),
    ],
    flash: sitemapFlash,
    view: 'traffic-competitor-monitoring',
    extra: { watch, sitemapAlerts: alerts.length, prefill: String(req?.query?.add || '').toLowerCase().replace(/[^a-z0-9.-]/g, '').slice(0, 120) },
    actions: watch.length && dfs.isConfigured() ? [{ label: 'Refresh this month', href: `/traffic/competitor-monitoring?project=${project.id}&run=1` }] : [],
    source,
    computed: 'Refresh this month (an explicit Run; opening the page never spends) makes one bulk_traffic_estimation call that covers every watched domain and is stored as that month\'s snapshot. Delta = this month\'s estimate minus last month\'s; both are DataForSEO Labs estimates, not measured traffic. New pages and posts: every Monday the competitor_sitemaps job reads each watched domain\'s robots.txt and the sitemaps it lists (own fetch, no paid call, at most 25 sitemap files and 5,000 URLs per domain); a URL not seen before is stored with its first-seen date. Post = a URL under /blog/, /news/, /articles/, /posts/ or a dated /yyyy/mm/ path, or one listed in a posts sitemap; everything else is a page.',
  };
});

// ---------- Channels (8 pages, GA4 only) ----------
const CHANNELS = {
  'channel-ai': { title: 'AI Traffic', how: 'sessions whose source matches an AI assistant referrer (chatgpt, openai, perplexity, gemini, claude, copilot, bing chat)', filter: { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'PARTIAL_REGEXP', value: 'chatgpt|openai|perplexity|gemini|claude|anthropic|copilot|bing\\.com/chat|you\\.com' , caseSensitive: false } } }, dim: 'sessionSource' },
  'channel-referral': { title: 'Referral', group: 'Referral', dim: 'sessionSource' },
  'channel-organic-search': { title: 'Organic Search', group: 'Organic Search', dim: 'sessionSource', gsc: true },
  'channel-paid-search': { title: 'Paid Search', group: 'Paid Search', dim: 'sessionCampaignName' },
  'channel-organic-social': { title: 'Organic Social', group: 'Organic Social', dim: 'sessionSource' },
  'channel-paid-social': { title: 'Paid Social', group: 'Paid Social', dim: 'sessionCampaignName' },
  'channel-email': { title: 'Email', group: 'Email', dim: 'sessionCampaignName' },
  'channel-display': { title: 'Display', group: 'Display', dim: 'sessionCampaignName' },
};

for (const [slug, ch] of Object.entries(CHANNELS)) {
  registerTool(`traffic/${slug}`, async ({ workspace, project, input }) => {
    if (!project) return noProject();
    const range = google.rangeFor(input.date);
    const dimensionFilter = ch.filter || { filter: { fieldName: 'sessionDefaultChannelGroup', stringFilter: { matchType: 'EXACT', value: ch.group } } };
    const daily = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'conversions' }], dimensionFilter, orderBys: [{ dimension: { dimensionName: 'date' } }] });
    if (daily.needs) return { ...daily.needs, computed: `GA4 ${ch.group ? `default channel group "${ch.group}"` : ch.how}. Real sessions only; nothing is estimated for channels.` };
    const by = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: ch.dim }, { name: 'landingPage' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], dimensionFilter, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 100 });
    const tables = [{ title: `${ch.title} sessions by ${ch.dim.replace('session', '').toLowerCase()} and landing page`, columns: [{ key: ch.dim, label: ch.dim.replace('session', '') }, { key: 'landingPage', label: 'Landing page' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: by.rows || [] }];
    if (ch.gsc) {
      const st = await google.state(workspace.id, project?.id ?? null);
      if (st.gsc) {
        try {
          const g = await google.gscQuery(workspace.id, { startDate: new Date(Date.now() - range.days * 86400000).toISOString().slice(0, 10), endDate: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10), dimensions: ['query'], rowLimit: 100 }, { projectId: project?.id ?? null });
          tables.push({ title: 'Search Console queries', columns: [{ key: 'query', label: 'Query' }, { key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' }, { key: 'impressions', label: 'Impressions', align: 'right', kind: 'int' }, { key: 'ctr', label: 'CTR', align: 'right', kind: 'pct' }, { key: 'position', label: 'Position', align: 'right' }], rows: g.rows.map((r) => ({ ...r, ctr: r.ctr * 100, position: Math.round(r.position * 10) / 10 })) });
        } catch (e) { tables.push({ title: 'Search Console queries', columns: [{ key: 'x', label: '' }], rows: [], note: `Search Console failed: ${e.message}` }); }
      } else tables.push({ title: 'Search Console queries', columns: [{ key: 'x', label: '' }], rows: [], note: 'Pick a Search Console site on Get Started to see queries.' });
    }
    const total = (daily.rows || []).reduce((s, r) => s + r.sessions, 0);
    return {
      state: total ? 'ok' : 'empty',
      message: total ? undefined : `GA4 reports no ${ch.title.toLowerCase()} sessions in the last ${range.days} days.`,
      kpis: [{ label: 'Sessions', value: total, sub: `last ${range.days} days` }, { label: 'Users', value: (daily.rows || []).reduce((s, r) => s + r.totalUsers, 0) }, { label: 'Conversions', value: (daily.rows || []).reduce((s, r) => s + (r.conversions || 0), 0), sub: 'GA4 key events' }],
      charts: [{ id: 'ch', type: 'line', title: `${ch.title} sessions per day`, labels: (daily.rows || []).map((r) => r.date), datasets: [{ label: 'sessions', data: (daily.rows || []).map((r) => r.sessions) }] }],
      tables,
      source: GA4_SOURCE(daily.propertyId),
      computed: `GA4 runReport filtered on ${ch.group ? `sessionDefaultChannelGroup = "${ch.group}"` : ch.how}. Real sessions only; nothing is estimated for channels.`,
    };
  });
}

// ---------- AISEO-021: AI referrals, per engine, with conversions ----------
// channel-ai answers "how much AI traffic"; this page answers "which engine, landing where, and
// does it convert" — per engine, never blended. Two GA4 reads (AI-filtered rows + site totals),
// both free first-party data.
registerTool('traffic/ai-referrals', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const range = google.rangeFor(input.date);
  const filter = { filter: { fieldName: 'sessionSource', stringFilter: { matchType: 'PARTIAL_REGEXP', value: AI_SOURCE_REGEX, caseSensitive: false } } };
  const rowsRes = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'sessionSource' }, { name: 'landingPage' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'conversions' }], dimensionFilter: filter, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 200 });
  if (rowsRes.needs) return { ...rowsRes.needs, computed: 'GA4 runReport filtered to AI assistant referrers (ChatGPT, Perplexity, Gemini, Claude, Copilot and other AI sources). Connect GA4 on Get Started to see AI referrals.' };
  const summary = summarizeAiReferrals(rowsRes.rows || []);
  const siteRes = await ga4(workspace, project, { dateRanges: [range], metrics: [{ name: 'sessions' }, { name: 'conversions' }] });
  const siteTotals = (siteRes.rows || [])[0] || null;
  const vs = aiVsSite(summary, siteTotals);
  return {
    state: summary.total.sessions ? 'ok' : 'empty',
    message: summary.total.sessions ? undefined : `GA4 reports no AI-referred sessions in the last ${range.days} days for this property. AI referrals only appear once an answer engine sends a visit — check AI visibility (AI toolkit) for whether the engines name this business at all.`,
    kpis: [
      { label: 'AI-referred sessions', value: summary.total.sessions, sub: `last ${range.days} days, all engines` },
      { label: 'AI conversions', value: summary.total.conversions, sub: `GA4 key events · ${summary.total.conversionRate ?? '—'}% of AI sessions` },
      ...(vs ? [{ label: 'Share of all sessions', value: `${vs.aiShareOfSessions}%`, sub: 'AI referrals ÷ site sessions (GA4, same range)' }, { label: 'Conversion rate vs site', value: vs.lift != null ? `${vs.lift}×` : '—', sub: `AI ${vs.aiConversionRate ?? '—'}% vs site ${vs.siteConversionRate ?? '—'}%` }] : []),
    ],
    tables: [
      { title: 'Sessions by AI engine', columns: [{ key: 'label', label: 'Engine' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'share', label: 'Share of AI %', align: 'right' }, { key: 'users', label: 'Users', align: 'right', kind: 'int' }, { key: 'conversions', label: 'Conversions', align: 'right', kind: 'int' }, { key: 'conversionRate', label: 'Conv. rate %', align: 'right' }, { key: 'sources', label: 'Referrer sources' }], rows: summary.engines.map((e) => ({ ...e, sources: e.sources.join(', ') })), note: 'Per engine on purpose: engines send different visitors, and a blended "AI score" would hide which one earns its keep.' },
      { title: 'Where AI visitors land', columns: [{ key: 'page', label: 'Landing page' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'conversions', label: 'Conversions', align: 'right', kind: 'int' }, { key: 'conversionRate', label: 'Conv. rate %', align: 'right' }, { key: 'engines', label: 'Sent by' }], rows: summary.topPages, note: 'The pages AI answers send people to. These are the pages whose answer blocks (SEO Optimizer, AISEO-027) decide whether the visit converts.' },
    ],
    source: GA4_SOURCE(rowsRes.propertyId),
    computed: `GA4 runReport, sessionSource matching the AI referrer regex (same set as Traffic > AI Traffic, split per engine by src/engines/ai-referrals.js), landing page grain, last ${range.days} days. Conversions are GA4 key events. Conversion rate = conversions ÷ sessions. "vs site" compares the AI rate with the same property's all-session rate over the same range; both are measured, the ratio is arithmetic on the two. Sessions whose source matched the page filter but no known engine pattern (${summary.unclassifiedSessions}) are counted in neither table.`,
  };
});

// ---------- Sources & Destinations ----------
registerTool('traffic/sources-destinations', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const range = google.rangeFor(input.date);
  const src = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'sessionSource' }, { name: 'sessionMedium' }], metrics: [{ name: 'sessions' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 50 });
  if (src.needs) return { ...src.needs, computed: 'Sources = GA4 sessionSource/medium; destinations = landing pages. Outbound "where they go next" needs GA4 click events (outbound: true) and is listed when present.' };
  const land = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'landingPage' }], metrics: [{ name: 'sessions' }, { name: 'engagementRate' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 50 });
  const out = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'linkUrl' }], metrics: [{ name: 'eventCount' }], dimensionFilter: { filter: { fieldName: 'eventName', stringFilter: { matchType: 'EXACT', value: 'click' } } }, orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }], limit: 30 });
  return {
    state: 'ok',
    tables: [
      { title: 'Where visitors come from', columns: [{ key: 'sessionSource', label: 'Source' }, { key: 'sessionMedium', label: 'Medium' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }], rows: src.rows },
      { title: 'Where they land', columns: [{ key: 'landingPage', label: 'Landing page' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'engagementRate', label: 'Engagement', align: 'right', kind: 'pct' }], rows: (land.rows || []).map((r) => ({ ...r, engagementRate: r.engagementRate * 100 })) },
      { title: 'Where they go next (outbound clicks)', columns: [{ key: 'linkUrl', label: 'Link' }, { key: 'eventCount', label: 'Clicks', align: 'right', kind: 'int' }], rows: out.rows || [], note: 'Needs GA4 enhanced measurement outbound clicks.' },
    ],
    source: GA4_SOURCE(src.propertyId),
    computed: 'Three GA4 runReport calls: source/medium, landing pages, and click events with a link URL.',
  };
});

// ---------- Subfolders & Subdomains ----------
export function firstSegment(url) {
  try { const p = new URL(url).pathname.split('/').filter(Boolean); return p.length ? `/${p[0]}/` : '/'; } catch { return '/'; }
}

registerTool('traffic/subfolders-subdomains', async ({ input, dfs, workspace, project }) => {
  const domain = input.domain;
  if (!domain) return { state: 'empty', message: 'Enter a domain.' };
  if (!dfs.isConfigured()) return needsDfs();
  const sub = await dfs.call(LABS.subdomains, { target: domain, location_code: labsLocation(input.location), language_code: 'en', limit: 50, order_by: ['metrics.organic.etv,desc'] }, { ttlDays: 14 });
  const pages = await dfs.call(LABS.pages, { target: domain, location_code: labsLocation(input.location), language_code: 'en', limit: 200, order_by: ['metrics.organic.etv,desc'] }, { ttlDays: 7 });
  const subRows = dfs.items(sub).map((it) => { const m = orgMetrics(it); return { subdomain: it.subdomain, etv: m.etv, count: m.count, top10: m.top10 }; });
  const groups = {};
  for (const it of dfs.items(pages)) { const seg = firstSegment(it.page_address); const m = orgMetrics(it); const g = groups[seg] || (groups[seg] = { folder: seg, pages: 0, etv: 0, count: 0 }); g.pages++; g.etv += m.etv || 0; g.count += m.count || 0; }
  let folderRows = Object.values(groups).sort((a, b) => b.etv - a.etv);
  const range = google.rangeFor(input.date);
  const ready = project && domain === project.domain ? await actuals.readiness(workspace, project) : { ga4: false };
  const org = ready.ga4 ? await actuals.ga4OrganicByPage(workspace, project, range) : null;
  const folderCols = [{ key: 'folder', label: 'Folder' }, { key: 'pages', label: 'Pages', align: 'right' }, { key: 'etv', label: 'Est. traffic / mo', align: 'right', kind: 'int' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }];
  if (org?.map) {
    const real = {};
    for (const [path, a] of org.map) { const f = firstSegment(`https://x${path}`); real[f] = (real[f] || 0) + a.sessions; }
    const seen = new Set(folderRows.map((r) => r.folder));
    for (const f of Object.keys(real)) if (!seen.has(f)) folderRows.push({ folder: f, pages: 0, etv: 0, count: 0 });
    folderRows = folderRows.map((r) => ({ ...r, ga4: Math.round(((real[r.folder] || 0) * 30) / range.days), band: actuals.fmtRatio(actuals.errorBand(r.etv, real[r.folder] || 0, range.days)) }));
    folderCols.splice(3, 0, { key: 'ga4', label: 'GA4 organic / mo', align: 'right', kind: 'int' }, { key: 'band', label: 'Est. / actual', align: 'right' });
  }
  return {
    state: subRows.length || folderRows.length ? 'ok' : 'empty',
    message: subRows.length || folderRows.length ? undefined : 'No ranked subdomains or pages in Labs for this domain.',
    kpis: [{ label: 'Subdomains ranking', value: subRows.length }, { label: 'Top-level folders', value: folderRows.length, sub: 'from the top 200 ranked pages' }],
    charts: [{ id: 'folders', type: 'bar', title: 'Estimated traffic by first path segment', labels: folderRows.slice(0, 12).map((r) => r.folder), datasets: [{ label: 'visits / mo', data: folderRows.slice(0, 12).map((r) => Math.round(r.etv)) }] }],
    tables: [
      { title: 'Subdomains', columns: [{ key: 'subdomain', label: 'Subdomain' }, { key: 'etv', label: 'Est. traffic / mo', align: 'right', kind: 'int' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right' }], rows: subRows },
      { title: 'Subfolders (first path segment)', columns: folderCols, rows: folderRows.map((r) => ({ ...r, etv: Math.round(r.etv) })), note: org?.error ? `GA4 organic join failed: ${org.error}` : org?.map ? 'GA4 organic / mo = organic-search sessions landing in the folder, scaled to 30 days (our own connected project only).' : undefined },
    ],
    source: { name: 'DataForSEO Labs subdomains + relevant_pages', fetchedAt: pages.fetchedAt, cost: (sub.cost || 0) + (pages.cost || 0), cached: sub.cached && pages.cached },
    computed: 'Subdomains come straight from Labs. Subfolders are our grouping of the top 200 ranked pages by the first path segment; traffic per folder is the sum of page estimates. For our own project with GA4 connected, each folder also shows real organic-search sessions (GA4 landingPage grouped the same way, scaled to 30 days) and the estimate / actual ratio.',
  };
});

// ---------- Page Groups ----------
export function matchesPattern(path, patterns) {
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.startsWith('re:')) { try { if (new RegExp(p.slice(3), 'i').test(path)) return true; } catch {} continue; }
    if (p.endsWith('*') ? path.startsWith(p.slice(0, -1)) : path === p || path.startsWith(p.replace(/\/?$/, '/'))) return true;
  }
  return false;
}

registerTool('traffic/page-groups', async ({ workspace, project, input, dfs }) => {
  if (!project) return noProject();
  const groups = await q('SELECT id, name, patterns FROM page_groups WHERE project_id = ? ORDER BY name', [project.id]);
  const st = await google.state(workspace.id, project?.id ?? null);
  let pages = [];
  let source;
  let lane = 'none';
  if (st.gsc) {
    try {
      const range = google.rangeFor(input.date);
      const g = await google.gscQuery(workspace.id, { startDate: new Date(Date.now() - range.days * 86400000).toISOString().slice(0, 10), endDate: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10), dimensions: ['page'], rowLimit: 1000 }, { projectId: project?.id ?? null });
      pages = g.rows.map((r) => ({ path: (() => { try { return new URL(r.page).pathname; } catch { return r.page; } })(), clicks: r.clicks, impressions: r.impressions }));
      source = { name: `Google Search Console (${g.siteUrl})`, fetchedAt: new Date(), cost: 0 };
      lane = 'gsc';
    } catch (e) { source = { name: `Search Console failed: ${e.message}` }; }
  }
  if (lane === 'none' && dfs.isConfigured()) {
    const res = await dfs.call(LABS.pages, { target: project.domain, location_code: labsLocation(project.location_code), language_code: 'en', limit: 200, order_by: ['metrics.organic.etv,desc'] }, { ttlDays: 7 });
    pages = dfs.items(res).map((it) => ({ path: (() => { try { return new URL(it.page_address).pathname; } catch { return it.page_address; } })(), etv: orgMetrics(it).etv || 0, keywords: orgMetrics(it).count || 0 }));
    source = { name: 'DataForSEO Labs relevant_pages (estimates)', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached };
    lane = 'labs';
  }
  const rows = groups.map((g) => {
    const pats = String(g.patterns).split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
    const hit = pages.filter((p) => matchesPattern(p.path, pats));
    return { id: g.id, name: g.name, patterns: pats.join(', '), pages: hit.length, clicks: lane === 'gsc' ? hit.reduce((s, p) => s + p.clicks, 0) : null, impressions: lane === 'gsc' ? hit.reduce((s, p) => s + p.impressions, 0) : null, etv: lane === 'labs' ? Math.round(hit.reduce((s, p) => s + p.etv, 0)) : null };
  });
  const cols = [{ key: 'name', label: 'Group' }, { key: 'patterns', label: 'Patterns' }, { key: 'pages', label: 'Pages matched', align: 'right' }];
  if (lane === 'gsc') cols.push({ key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' }, { key: 'impressions', label: 'Impressions', align: 'right', kind: 'int' });
  if (lane === 'labs') cols.push({ key: 'etv', label: 'Est. traffic / mo', align: 'right', kind: 'int' });
  return {
    state: groups.length ? (lane === 'none' ? 'needs' : 'ok') : 'empty',
    message: groups.length ? (lane === 'none' ? 'Groups saved. Metrics need Search Console (real) or DataForSEO (estimates).' : undefined) : 'Define URL groups (one pattern per line: /blog/*, /services/roofing, re:^/(kb|help)/).',
    needs: groups.length && lane === 'none' ? (st.configured ? st.needs : DFS_NEEDS) : undefined,
    kpis: [{ label: 'Groups', value: groups.length }, { label: 'Pages in data', value: pages.length, sub: lane === 'gsc' ? 'Search Console pages' : lane === 'labs' ? 'Labs ranked pages' : 'no data lane' }],
    tables: [{ title: 'Page groups', columns: cols, rows }],
    view: 'traffic-page-groups',
    extra: { groups, lane },
    source: source || { name: 'RankHub database (page_groups)', fetchedAt: new Date() },
    computed: 'Patterns: exact path, prefix with trailing *, or re:<regex>. With Search Console connected the group sums real clicks/impressions of matching pages; otherwise it sums DataForSEO Labs page estimates.',
  };
});

// ---------- Regions ----------
registerTool('traffic/regions', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const range = google.rangeFor(input.date);
  const c = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'country' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 50 });
  if (c.needs) return { ...c.needs, computed: 'GA4 sessions by country and by US state (region dimension filtered to United States).' };
  const s = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'region' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }], dimensionFilter: { filter: { fieldName: 'country', stringFilter: { matchType: 'EXACT', value: 'United States' } } }, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 52 });
  return {
    state: c.rows.length ? 'ok' : 'empty',
    message: c.rows.length ? undefined : 'GA4 reports no sessions in range.',
    charts: [{ id: 'st', type: 'bar', title: 'US states by sessions', labels: (s.rows || []).slice(0, 15).map((r) => r.region), datasets: [{ label: 'sessions', data: (s.rows || []).slice(0, 15).map((r) => r.sessions) }] }],
    tables: [
      { title: 'Countries', columns: [{ key: 'country', label: 'Country' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: c.rows },
      { title: 'US states', columns: [{ key: 'region', label: 'State' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: s.rows || [] },
    ],
    source: GA4_SOURCE(c.propertyId),
    computed: 'GA4 sessions by country and by US state (region dimension filtered to United States).',
  };
});

// ---------- Audience ----------
// GA4 Data API schema: https://developers.google.com/analytics/devguides/reporting/data/v1/api-schema
// Request just this aggregate on an explicit tab. Keep nulls and privacy metadata from the raw reader.
async function audienceInterests(workspace, project, input, query = {}) {
  const computed = 'GA4 totalUsers by brandingInterest for this project’s connected property. Google signals, visitor consent and privacy thresholds limit coverage. Categories overlap, so adding the rows would double-count users. This report cannot measure competitors.';
  const domain = value => String(value).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#]/)[0];
  if ([input.domain, query.target].some(value => value && domain(value) !== domain(project.domain))) {
    return { state: 'empty', message: 'Select the project that owns this domain. Interests require its own connected GA4 property.', computed };
  }
  if (query.country || query.device_type || query.display_date || (input.date && !['7d', '30d', '90d', '12m'].includes(input.date))) {
    return { state: 'empty', message: 'Choose 7d, 30d, 90d or 12m. This report covers all countries and devices together.', computed };
  }
  const st = await google.state(workspace.id, project.id);
  if (!st.ga4) return { ...needsGoogle(st), computed };
  let result;
  try {
    result = await google.ga4RunReportRaw(workspace.id, {
      dateRanges: [google.rangeFor(input.date)], dimensions: [{ name: 'brandingInterest' }], metrics: [{ name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'totalUsers' }, desc: true }], limit: 100,
    }, { projectId: project.id });
  } catch {
    return { state: 'error', source: { name: 'Google Analytics 4' }, computed,
      message: 'GA4 could not return interests. Check access to the selected property and try again.' };
  }
  const rows = [];
  for (const { brandingInterest, totalUsers } of result.rows) {
    const category = brandingInterest?.trim();
    if (!category || /^(?:unknown|\(not set\)|\(other\)|\(not provided\))$/i.test(category) || !Number.isSafeInteger(totalUsers) || totalUsers < 0) continue;
    rows.push({ target: project.domain, brandingInterest: category, totalUsers });
  }
  const note = [
    'Up to 100 categories by users. A person can appear in several categories.',
    rows.length < result.rows.length && 'Unclassified or incomplete rows are omitted.',
    result.subjectToThresholding && 'GA4 flagged this report for privacy thresholds. Some categories may be hidden.',
    result.limited.sampled && 'GA4 sampled this report.',
    result.limited.dataLoss && 'GA4 grouped some categories into an “other” row.',
  ].filter(Boolean).join(' ');
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'GA4 returned no reportable interests. Google signals, consent or privacy thresholds may limit the data. Try a longer period.',
    tables: [{ title: 'Interests', columns: [
      { key: 'target', label: 'Project domain' }, { key: 'brandingInterest', label: 'Interest category' },
      { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' },
    ], rows, note }],
    source: GA4_SOURCE(result.propertyId), computed,
  };
}

registerTool('traffic/audience-demographics', async ({ workspace, project, input, req }) => {
  if (!project) return noProject();
  const tabs = [{ key: 'demographics', label: 'Age and gender' }, { key: 'interests', label: 'Interests' }];
  if (input.tab === 'interests') return { tabs, ...await audienceInterests(workspace, project, input, req?.query) };
  const range = google.rangeFor(input.date);
  const age = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'userAgeBracket' }], metrics: [{ name: 'totalUsers' }] });
  if (age.needs) return { tabs, ...age.needs, computed: 'GA4 userAgeBracket and userGender. Google only reports these when Google signals is on and thresholds are met; otherwise the tables are empty and say so.' };
  const gender = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'userGender' }], metrics: [{ name: 'totalUsers' }] });
  const empty = !age.rows.length && !(gender.rows || []).length;
  return {
    tabs,
    state: empty ? 'empty' : 'ok',
    message: empty ? 'GA4 returned no demographic rows. Google signals must be enabled on the property and the audience must clear Google\'s thresholds.' : undefined,
    charts: empty ? [] : [{ id: 'age', type: 'bar', title: 'Users by age bracket', labels: age.rows.map((r) => r.userAgeBracket), datasets: [{ label: 'users', data: age.rows.map((r) => r.totalUsers) }] }],
    tables: [
      { title: 'Age', columns: [{ key: 'userAgeBracket', label: 'Bracket' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: age.rows },
      { title: 'Gender', columns: [{ key: 'userGender', label: 'Gender' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }], rows: gender.rows || [] },
    ],
    source: GA4_SOURCE(age.propertyId),
    computed: 'GA4 userAgeBracket and userGender. Google only reports these when Google signals is on and thresholds are met; otherwise the tables are empty and say so.',
  };
});

registerTool('traffic/audience-overlap', async () => ({
  state: 'empty',
  message: 'Audience overlap between domains is not available in RankHub. It requires a clickstream panel (people-level browsing data) that we do not license, and we will not estimate it from ranking data.',
  source: { name: 'not available' },
  computed: 'Overlap needs a clickstream panel. Ranking-keyword intersections are a different measure (see SEO -> Keyword Gap and Compare Domains) and we do not present them as audience overlap.',
}));

// Ahrefs Web Analytics breakdowns (browsers, operating systems, languages, continents, UTM) from the project's own
// GA4 property: one runReport per tab, own sites only, $0. The Devices tab (the first) is unchanged.
const BEHAVIOR_TABS = [
  { key: 'devices', label: 'Devices' },
  { key: 'browsers', label: 'Browsers', dims: [['browser', 'Browser']] },
  { key: 'os', label: 'Operating systems', dims: [['operatingSystem', 'Operating system']] },
  { key: 'os-versions', label: 'OS versions', dims: [['operatingSystemWithVersion', 'OS and version']] },
  { key: 'languages', label: 'Languages', dims: [['language', 'Language']] },
  { key: 'continents', label: 'Continents', dims: [['continent', 'Continent']] },
  { key: 'utm', label: 'UTM campaigns', dims: [['sessionCampaignName', 'Campaign (utm_campaign)'], ['sessionSource', 'Source (utm_source)'], ['sessionMedium', 'Medium (utm_medium)']] },
];
async function behaviorBreakdown({ workspace, project, range, tab }) {
  const keys = tab.dims.map((d) => d[0]);
  const r = await ga4(workspace, project, { dateRanges: [range], dimensions: keys.map((name) => ({ name })), metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'engagementRate' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 100 });
  const computed = `GA4 runReport: ${keys.join(' + ')} by sessions (top 100), users and engagement rate, for the date range. Own GA4 property only.`;
  if (r.needs) return { ...r.needs, tabs: BEHAVIOR_TABS.map(({ key, label }) => ({ key, label })), computed };
  const tot = r.rows.reduce((n, x) => n + (x.sessions || 0), 0);
  return {
    state: r.rows.length ? 'ok' : 'empty',
    message: r.rows.length ? undefined : 'GA4 reports no sessions in range.',
    tabs: BEHAVIOR_TABS.map(({ key, label }) => ({ key, label })),
    kpis: [{ label: 'Sessions', value: tot }, { label: tab.label, value: r.rows.length, sub: r.rows.length >= 100 ? 'top 100 shown' : 'rows' }],
    tables: [{
      title: `${tab.label} (${r.rows.length})`,
      columns: [...tab.dims.map(([key, label]) => ({ key, label })), { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'share', label: 'Share', align: 'right', kind: 'pct' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }, { key: 'engagementRate', label: 'Engagement', align: 'right', kind: 'pct' }],
      rows: r.rows.map((x) => ({ ...x, share: tot ? Math.round((x.sessions / tot) * 1000) / 10 : null, engagementRate: x.engagementRate == null ? null : Math.round(x.engagementRate * 1000) / 10 })),
      note: tab.key === 'utm' ? 'Sessions without a utm_campaign show as (not set) or (organic), as GA4 reports them.' : undefined,
    }],
    source: GA4_SOURCE(r.propertyId),
    computed,
  };
}

registerTool('traffic/audience-behavior', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const range = google.rangeFor(input.date);
  const btab = BEHAVIOR_TABS.find((t) => t.key === input.tab && t.dims);
  if (btab) return behaviorBreakdown({ workspace, project, range, tab: btab });
  const r = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'sessions' }, { name: 'engagementRate' }, { name: 'averageSessionDuration' }, { name: 'screenPageViewsPerSession' }, { name: 'bounceRate' }] });
  if (r.needs) return { ...r.needs, computed: 'GA4 engagement metrics by device category.' };
  const tot = r.rows.reduce((s, x) => s + x.sessions, 0);
  const w = (k) => (tot ? r.rows.reduce((s, x) => s + x[k] * x.sessions, 0) / tot : null);
  return {
    state: tot ? 'ok' : 'empty',
    message: tot ? undefined : 'GA4 reports no sessions in range.',
    kpis: [{ label: 'Engagement rate', value: w('engagementRate') == null ? '—' : `${(w('engagementRate') * 100).toFixed(1)}%` }, { label: 'Avg. session', value: w('averageSessionDuration') == null ? '—' : `${Math.round(w('averageSessionDuration'))}s` }, { label: 'Pages / session', value: w('screenPageViewsPerSession') == null ? '—' : w('screenPageViewsPerSession').toFixed(2) }, { label: 'Bounce rate', value: w('bounceRate') == null ? '—' : `${(w('bounceRate') * 100).toFixed(1)}%` }],
    tabs: BEHAVIOR_TABS.map(({ key, label }) => ({ key, label })),
    tables: [{ title: 'By device', columns: [{ key: 'deviceCategory', label: 'Device' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'engagementRate', label: 'Engagement', align: 'right', kind: 'pct' }, { key: 'averageSessionDuration', label: 'Avg. duration (s)', align: 'right' }, { key: 'screenPageViewsPerSession', label: 'Pages / session', align: 'right' }, { key: 'bounceRate', label: 'Bounce', align: 'right', kind: 'pct' }], rows: r.rows.map((x) => ({ ...x, engagementRate: x.engagementRate * 100, bounceRate: x.bounceRate * 100, averageSessionDuration: Math.round(x.averageSessionDuration), screenPageViewsPerSession: Math.round(x.screenPageViewsPerSession * 100) / 100 })) }],
    source: GA4_SOURCE(r.propertyId),
    computed: 'GA4 engagement metrics by device category; the KPI tiles are session-weighted averages.',
  };
});

// ---------- Daily Trends ----------
registerTool('traffic/daily-trends', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const range = google.rangeFor(input.date);
  const r = await ga4(workspace, project, { dateRanges: [range], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }, { name: 'totalUsers' }, { name: 'conversions' }], orderBys: [{ dimension: { dimensionName: 'date' } }] });
  if (r.needs) return { ...r.needs, computed: 'GA4 sessions, users and key events per day.' };
  return {
    state: r.rows.length ? 'ok' : 'empty',
    message: r.rows.length ? undefined : 'GA4 reports no sessions in range.',
    kpis: [{ label: 'Sessions', value: r.rows.reduce((s, x) => s + x.sessions, 0), sub: `last ${range.days} days` }, { label: 'Best day', value: r.rows.length ? Math.max(...r.rows.map((x) => x.sessions)) : '—' }],
    charts: [{ id: 'daily', type: 'line', title: 'Sessions per day', labels: r.rows.map((x) => x.date), datasets: [{ label: 'sessions', data: r.rows.map((x) => x.sessions) }, { label: 'users', data: r.rows.map((x) => x.totalUsers) }] }],
    tables: [{ title: 'Daily', columns: [{ key: 'date', label: 'Date' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'totalUsers', label: 'Users', align: 'right', kind: 'int' }, { key: 'conversions', label: 'Key events', align: 'right', kind: 'int' }], rows: r.rows }],
    source: GA4_SOURCE(r.propertyId),
    computed: 'GA4 sessions, users and key events per day.',
  };
});

// ---------- Bulk Analysis ----------
registerTool('traffic/bulk-analysis', async ({ req, input, dfs, plan }) => {
  const raw = String(req?.query?.domains || '');
  const list = [...new Set(raw.split(/[\s,]+/).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]).filter((s) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(s)))].slice(0, 100);
  const base = { view: 'traffic-bulk-analysis', extra: { raw, count: list.length }, computed: 'One bulk_traffic_estimation call for up to 100 domains (cached 7 days). Estimated traffic = search volume x CTR summed over ranked keywords.' };
  if (!list.length) return { ...base, state: 'empty', message: 'Paste up to 100 domains (one per line or comma-separated), then press Run.', source: { name: 'DataForSEO Labs bulk_traffic_estimation' } };
  if (!dfs.isConfigured()) return { ...base, ...needsDfs() };
  if (!req?.query?.run) return { ...base, state: 'empty', message: `${list.length} domain(s) ready. Press Run to fetch estimates (metered).`, source: { name: 'DataForSEO Labs bulk_traffic_estimation' } };
  const { map, res } = await bulkTraffic(dfs, list, input.location);
  const rows = list.map((d) => ({ domain: d, etv: map[d]?.etv ?? null, count: map[d]?.count ?? null, paidEtv: map[d]?.paidEtv ?? null, top10: map[d]?.top10 ?? null, href: `/seo/domain-overview?domain=${encodeURIComponent(d)}` })).sort((a, b) => (b.etv || 0) - (a.etv || 0));
  return {
    ...base,
    state: 'ok',
    kpis: [{ label: 'Domains', value: list.length }, { label: 'With data', value: rows.filter((r) => r.etv != null).length }, ...(showPrices(req?.auth) ? [{ label: 'Plan cap', value: plan.dataUsdPerMonth === Infinity ? 'none' : `$${plan.dataUsdPerMonth}/mo` }] : [])],
    tables: [{ title: 'Traffic estimates', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'etv', label: 'Est. organic / mo', align: 'right', kind: 'int' }, { key: 'count', label: 'Keywords', align: 'right', kind: 'int' }, { key: 'top10', label: 'Top 10', align: 'right', kind: 'int' }, { key: 'paidEtv', label: 'Est. paid / mo', align: 'right', kind: 'int' }], rows }],
    source: { name: 'DataForSEO Labs bulk_traffic_estimation', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
  };
});

// ---------- Trending Websites ----------
registerTool('traffic/trending-websites', async ({ input, dfs }) => {
  const domain = input.domain;
  if (!domain) return { state: 'empty', message: 'Enter a domain.' };
  if (!dfs.isConfigured()) return needsDfs();
  const res = await dfs.call(LABS.competitors, { target: domain, location_code: labsLocation(input.location), language_code: 'en', exclude_top_domains: true, limit: 50, order_by: ['intersections,desc'] }, { ttlDays: 14 });
  const rows = dfs.items(res).map((it) => { const m = orgMetrics({ metrics: it.full_domain_metrics }); const moves = (m.isNew || 0) + (m.isUp || 0) - (m.isDown || 0) - (m.isLost || 0); return { domain: it.domain, shared: it.intersections, etv: m.etv, count: m.count, isNew: m.isNew, isUp: m.isUp, isDown: m.isDown, isLost: m.isLost, momentum: m.count ? Math.round((moves / m.count) * 1000) / 10 : null, href: `/seo/domain-overview?domain=${encodeURIComponent(it.domain)}` }; }).filter((r) => r.momentum != null).sort((a, b) => b.momentum - a.momentum);
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `Labs found no competing domains for ${domain} in this location, so there is nothing to rank.`,
    kpis: [{ label: 'Domains in your space', value: rows.length, sub: 'share keywords with you' }, { label: 'Rising', value: rows.filter((r) => r.momentum > 0).length, sub: 'positive keyword momentum' }, { label: 'Falling', value: rows.filter((r) => r.momentum < 0).length }],
    tables: [{ title: 'Domains by keyword momentum', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'momentum', label: 'Momentum %', align: 'right' }, { key: 'isNew', label: 'New', align: 'right', kind: 'int' }, { key: 'isUp', label: 'Up', align: 'right', kind: 'int' }, { key: 'isDown', label: 'Down', align: 'right', kind: 'int' }, { key: 'isLost', label: 'Lost', align: 'right', kind: 'int' }, { key: 'etv', label: 'Est. traffic / mo', align: 'right', kind: 'int' }, { key: 'shared', label: 'Shared keywords', align: 'right', kind: 'int' }], rows }],
    source: { name: 'DataForSEO Labs competitors_domain', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
    computed: 'This is keyword momentum, not traffic history: momentum % = (new + up - down - lost keywords) / total ranked keywords, from the last Labs update. We do not pay for historical traffic per domain here; use Competitor Monitoring for month-over-month traffic estimates of a chosen set.',
  };
});
