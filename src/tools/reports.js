// Reports toolkit (phase E). A report = a named set of tool keys ("widgets") for one
// project. Rendering calls every widget's handler through the registry with the
// project's defaults and prints views/report.ejs (standalone, print CSS). Share links
// are token URLs served without auth by src/routes/extra.js; white-label uses the
// workspace settings (brandColor, logoUrl) when the plan allows it.
import crypto from 'node:crypto';
import { hashToken, tokenHint } from '../util/token-hash.js';
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { allTools, findTool } from '../ia.js';
import { planFor } from '../plans.js';
import { makeClient } from '../data/dataforseo.js';
import * as mail from '../integrations/mail.js';
import * as claude from '../integrations/claude.js';
import * as google from '../integrations/google.js';
import { listDiscoveries, KINDS, STATUSES, TABS, fileWritable } from '../discoveries.js';
import * as opp from './opportunities.js';
import { currentContext, withContext } from '../context.js';
import { scrubPrices, stripInternal } from '../simple/prices.js';
import { listViewShares } from '../engines/view-share.js';
import { csvCell } from '../util/csv.js';
import { enqueue } from '../jobs.js'; // r13-seo: schedule cadence re-queue
import { can } from '../security.js';
import { can as teamCan } from '../field/team.js';

export const TEMPLATES = [
  { key: 'seo-monthly', name: 'SEO monthly', blurb: 'Health, rankings, domain footprint and links for one project.', widgets: ['seo/dashboard', 'seo/position-tracking', 'seo/domain-overview', 'seo/backlinks', 'seo/site-audit'] },
  { key: 'ai-visibility', name: 'AI visibility', blurb: 'How the assistants talk about the brand, who they cite, which prompts miss.', widgets: ['ai/visibility', 'ai/aeo-pack', 'ai/brand-performance', 'ai/narrative-drivers', 'ai/questions', 'ai/perception'] },
  { key: 'traffic-pr', name: 'Traffic & PR', blurb: 'Traffic estimates, market set, media mentions and cited outlets.', widgets: ['traffic/overview', 'traffic/market-overview', 'traffic/competitor-monitoring', 'pr/media-monitoring', 'pr/ai-cited-media'] },
  // Phase G additions. The two Google templates render "needs consent" cards until the Google
  // connector is authorised (blocked-on-marcos #11); the widgets themselves say so.
  { key: 'monthly-seo', name: 'Monthly SEO', blurb: 'The monthly client report: domain footprint, rankings, top pages, links, audit health and tracked positions.', widgets: ['seo/domain-overview', 'seo/organic-rankings', 'seo/top-pages', 'seo/backlinks', 'seo/site-audit', 'seo/position-tracking'] },
  { key: 'crm-monthly', name: 'CRM monthly', blurb: 'Leads, pipeline, win rate, appointments, reviews and where leads came from, from the project CRM records.', widgets: ['crm/dashboard', 'crm/attribution'] },
  { key: 'portfolio-audit', name: 'Portfolio audit', blurb: 'One row per website asset: status, score, NAP and robots from the last Run all. Reads stored results; never fetches while rendering.', widgets: ['reports/portfolio-audit'] },
  { key: 'gbp-audit', name: 'GBP audit', blurb: 'Google Business Profile score (Paige 100 points plus gbp-bible B1-B8) from the last stored audit run.', widgets: ['local/gbp-audit', 'local/gbp-optimization', 'local/reviews'] },
  { key: 'gbp-monthly', name: 'GBP monthly (R-003)', blurb: 'White-label monthly local-rank + GBP report: local-pack snapshot, GBP health score and the top-3 fix drafts from the GBP Optimizer, plus the audit and reviews. Generated and stored; emailing waits on SMTP (off product-wide).', widgets: ['local/gbp-optimizer', 'local/gbp-audit', 'local/reviews'] },
  { key: 'ga4', name: 'GA4 traffic', blurb: 'Real sessions by channel from Google Analytics 4. Needs the Google connector (consent click).', widgets: ['traffic/get-started', 'traffic/channel-organic-search', 'traffic/channel-paid-search', 'traffic/channel-referral', 'traffic/regions', 'traffic/daily-trends'], needs: 'google' },
  { key: 'ai-brand', name: 'Brand Performance (AI)', blurb: 'AI visibility from our stored prompt runs: share of voice, brand performance, perception, narrative drivers. $0 to render (reads ai_runs).', widgets: ['ai/visibility', 'ai/brand-performance', 'ai/perception', 'ai/competitor-research', 'ai/narrative-drivers'] },
  { key: 'gsc', name: 'Search Console', blurb: 'Clicks, impressions and pages from Search Console merged with GA4. Needs the Google connector (consent click).', widgets: ['traffic/get-started', 'seo/traffic-insights', 'traffic/channel-organic-search', 'traffic/page-groups'], needs: 'google' },
];

function parseWidgets(v) {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v || '[]'); } catch { return []; }
}

// Next send time for a schedule ('daily' = +1 day (r13-seo, Semrush #96), 'weekly' = +7 days, 'monthly' = same day
// next month, 'quarterly' = same day three months on (lane S5); month steps clamp to the month end, so 31 Jan + 1 month
// is 28/29 Feb and 30 Nov + 3 months is 28/29 Feb). Hourly is deliberately not offered: every send renders the whole
// report and a PDF and goes out by SMTP, so an hourly cadence would be a mail flood and a render loop, not a report.
export function nextRunFor(schedule, from = new Date()) {
  if (schedule === 'daily') return new Date(from.getTime() + 86400 * 1000);
  if (schedule === 'weekly') return new Date(from.getTime() + 7 * 86400 * 1000);
  const months = schedule === 'monthly' ? 1 : schedule === 'quarterly' ? 3 : 0;
  if (months) {
    const d = new Date(from.getTime());
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
  }
  return null;
}

// CSV of a whole report: one block per table, widget and table titles as leading rows.
export function reportCsv(data) {
  const esc = csvCell; // formula guard + RFC 4180 (BUG-004)
  const lines = [[`Report`, data.report?.name || ''].map(esc).join(','), ['Generated (UTC)', data.generatedAt?.toISOString?.() || ''].map(esc).join(','), ''];
  for (const w of data.widgets || []) {
    const c = w.vm?.compare;
    if (c) {
      lines.push([w.toolkit, w.title, c.label].map(esc).join(','));
      lines.push(['Metric', `This period (${c.current})`, `Comparison (${c.previous})`, 'Change', 'Change %'].map(esc).join(','));
      for (const r of c.rows) lines.push([r.metric, r.current, r.previous, r.change, r.changePct].map(esc).join(','));
      lines.push('');
    }
    for (const t of w.vm?.tables || []) {
      lines.push([w.toolkit, w.title, t.title || 'Results'].map(esc).join(','));
      lines.push((t.columns || []).map((c) => esc(c.label || c.key)).join(','));
      for (const r of t.rows || []) lines.push((t.columns || []).map((c) => esc(r[c.key])).join(','));
      lines.push([`Source`, w.vm?.source?.name || '', w.vm?.source?.fetchedAt ? new Date(w.vm.source.fetchedAt).toISOString() : '', w.vm?.source?.cost != null ? `cost ${w.vm.source.cost}` : ''].map(esc).join(','));
      lines.push('');
    }
  }
  return lines.join('\r\n') + '\r\n';
}

export function newToken() {
  return crypto.randomBytes(36).toString('base64url').slice(0, 48);
}

// Hashed share tokens (migration 253): reports.share_token_hash holds the SHA-256 of the live-render link token
// (/reports/share/<token>), share_token_hint its last 6 characters. The token itself is never stored; makeShareLink()
// returns it once. A report with no hash has no live link (the owner makes one with "new link").
export const SHARE_TOKEN = /^[A-Za-z0-9_-]{48}$/;
export async function makeShareLink(workspaceId, reportId) {
  const token = newToken();
  const r = await q('UPDATE reports SET share_token = NULL, share_token_hash = ?, share_token_hint = ? WHERE id = ? AND workspace_id = ?', [hashToken(token), tokenHint(token), reportId, workspaceId]);
  return r.affectedRows ? token : null;
}
// Public: the report behind a link token, with that token set in memory so the page can build its own /pdf and /xlsx links.
export async function reportByShareToken(token) {
  const t = String(token || '');
  if (!SHARE_TOKEN.test(t)) return null;
  const report = await one('SELECT * FROM reports WHERE share_token_hash = ? AND workspace_id IS NOT NULL', [hashToken(t)]);
  return report ? { ...report, share_token: t } : null;
}

export function widgetCatalogue() {
  const tools = allTools().filter((t) => (!['reports', 'apps'].includes(t.toolkit)) || `${t.toolkit}/${t.slug}` === 'reports/portfolio-audit').map((t) => ({ key: `${t.toolkit}/${t.slug}`, toolkit: t.toolkit, title: t.title, blurb: t.blurb, hasHandler: !!getTool(`${t.toolkit}/${t.slug}`) }));
  // VIRTUAL_WIDGETS (G109) is declared further down; it is only read at call time, after module init.
  return [...tools, ...Object.entries(VIRTUAL_WIDGETS).map(([key, v]) => ({ key, toolkit: v.toolkit, title: v.title, blurb: v.blurb, hasHandler: true }))];
}

// Renders every widget of a report through the registry. Returns the data for views/report.ejs.
// Semrush "Add AI summary" equivalent: Claude reads the KPI cards and table heads of the widgets we
// already rendered and writes 5 lines. It may only use figures present in that text.
export function summaryInput(widgets) {
  return widgets.map((w) => {
    const vm = w.vm || {};
    const k = (vm.kpis || []).slice(0, 6).map((x) => `${x.label}: ${x.value}${x.sub ? ` (${x.sub})` : ''}`).join('; ');
    const c = vm.compare ? `\n${vm.compare.label}: ${vm.compare.rows.filter((r) => r.current != null || r.previous != null).map((r) => `${r.metric} ${r.current ?? 'n/a'} vs ${r.previous ?? 'n/a'}`).join('; ')}` : '';
    return `## ${w.toolkit} / ${w.title}\n${vm.state && vm.state !== 'ok' ? `state: ${vm.state}${vm.message ? ' - ' + vm.message : ''}` : k || 'no headline figures'}${c}`;
  }).join('\n\n').slice(0, 9000);
}

export async function aiSummary(widgets, { completeFn = claude.complete } = {}) {
  if (!claude.isConfigured() && completeFn === claude.complete) return { text: null, note: 'Needs ANTHROPIC_API_KEY.' };
  const text = summaryInput(widgets);
  const out = await completeFn({ system: `You write a plain-language summary for a small business owner. Use ONLY numbers that appear in the data. Say what is good, what needs work, and one next step. Five lines maximum. If a widget says a source is missing, name it. `, user: text, maxTokens: 500 });
  return { text: String(out?.text ?? out ?? '').trim() || null, note: null };
}

// ---------- G110: owner-only widgets on public links come from a stored snapshot ----------
// These handlers show internal-workspace data only to the owner session. A public share link (or the
// emailed copy) never renders them live; it reads the view models the owner stored for the current
// share token (stored when the owner opens My Reports after creating or rotating a link, or presses
// "Refresh share snapshot"). Rotating the token leaves the old snapshot unreachable.
export const OWNER_ONLY = new Set(['reports/portfolio-audit', 'local/gbp-audit', 'assets/list', 'apps/agents', 'reports/ghl-pipeline']);

const ownerUserFor = (workspace) => (workspace.plan === 'internal' ? { role: 'owner', id: 0 } : null);
const isoMin = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : '');

// ---------- G109: virtual widgets (not tool pages) offered only inside reports ----------
export const deps = { ghl: undefined };
export const VIRTUAL_WIDGETS = {
  'reports/ghl-pipeline': {
    title: 'GoHighLevel contacts and pipeline',
    toolkit: 'reports',
    toolkitTitle: 'CRM',
    blurb: 'Contact count, new contacts in the period and open opportunities by pipeline stage, read from GoHighLevel. Read-only.',
    handler: ghlPipelineWidget,
  },
};

export async function ghlPipelineWidget({ user, workspace, input }) {
  const computed = 'Read-only GoHighLevel API v2 calls: contacts/search (total, and the total with dateAdded inside the report period), opportunities/pipelines, opportunities/search (up to 500 per pipeline). Open value = sum of monetaryValue on open opportunities. RankHub never writes to GoHighLevel from this widget and never messages a contact.';
  if (!(user?.role === 'owner' && workspace?.plan === 'internal')) return { state: 'needs', message: 'The GoHighLevel connector on this deployment belongs to the owner workspace, so this widget renders only for the owner (and from the owner snapshot on a shared link).', needs: { what: 'the internal workspace owner login' }, computed };
  const ghl = deps.ghl || (await import('../integrations/ghl-crm.js'));
  if (!ghl.isConfigured()) return { state: 'needs', message: 'GoHighLevel is not connected on this deployment; no CRM figure is shown.', needs: ghl.needs(), computed };
  const days = periodDays(input?.date);
  let snap;
  try { snap = await ghl.crmSnapshot({ days }); } catch (e) { return { state: 'error', message: `GoHighLevel: ${e.message}`, source: { name: 'GoHighLevel API v2' }, computed }; }
  const stages = snap.stages || [];
  return {
    state: 'ok',
    kpis: [
      { label: 'Contacts', value: snap.contacts, sub: 'all contacts in the location' },
      { label: `New contacts (${days} days)`, value: snap.newContacts, sub: snap.newContacts == null ? 'the date filter was refused by the API' : 'dateAdded inside the period' },
      { label: 'Open opportunities', value: snap.open, sub: `${snap.pipelines} pipeline(s)` },
      { label: 'Open pipeline value', value: snap.openValue == null ? '—' : `$${Math.round(snap.openValue).toLocaleString('en-US')}`, sub: `won ${snap.won} · lost ${snap.lost}${snap.truncated ? ' · first 500 per pipeline' : ''}` },
    ],
    tables: [{ title: 'Opportunities by stage', columns: [{ key: 'pipeline', label: 'Pipeline' }, { key: 'stage', label: 'Stage' }, { key: 'open', label: 'Open', align: 'right', kind: 'int' }, { key: 'value', label: 'Open value', align: 'right', kind: 'usd' }, { key: 'won', label: 'Won', align: 'right', kind: 'int' }, { key: 'lost', label: 'Lost', align: 'right', kind: 'int' }], rows: stages }],
    source: { name: 'GoHighLevel API v2 (contacts, opportunities)', fetchedAt: new Date(), cost: 0 },
    computed,
  };
}

export async function latestSnapshot(report) {
  const r = await one('SELECT id, widgets, created_at FROM report_snapshots WHERE report_id = ? AND token_hash = ? ORDER BY id DESC LIMIT 1', [report.id, report.share_token_hash || '']);
  if (!r || !report.share_token_hash) return null;
  return { id: r.id, createdAt: r.created_at, widgets: (typeof r.widgets === 'string' ? JSON.parse(r.widgets) : r.widgets) || {} };
}

// Renders the owner-only widgets of a report as the owner and stores them for the current token.
// Returns { id, keys } or null when the report has no owner-only widget (nothing to store).
export async function snapshotReport(report, { log = () => {} } = {}) {
  const keys = parseWidgets(report.widgets).filter((k) => OWNER_ONLY.has(k));
  if (!keys.length || !report.share_token_hash) return null; // no live link, nothing to store a snapshot for
  const data = await renderReport(report, { log, as: 'owner', only: new Set(keys) });
  const out = {};
  for (const w of data.widgets) out[w.key] = w.vm;
  const r = await q('INSERT INTO report_snapshots (report_id, token_hash, widgets) VALUES (?, ?, ?)', [report.id, report.share_token_hash, JSON.stringify(out)]);
  await q('DELETE FROM report_snapshots WHERE report_id = ? AND id < ? AND id NOT IN (SELECT id FROM (SELECT id FROM report_snapshots WHERE report_id = ? ORDER BY id DESC LIMIT 5) keep)', [report.id, r.insertId, report.id]);
  return { id: r.insertId, keys };
}

// ---------- G106: report-wide "Compare to" period ----------
export const COMPARE = ['none', 'previous', 'year'];
export function periodDays(date) {
  const m = /^(\d{1,3})d$/.exec(String(date || '30d'));
  return m ? Math.max(1, Math.min(365, Number(m[1]))) : 30;
}
export function periodWindows(compare, days = 30, now = new Date()) {
  const end = new Date(now.getTime());
  const start = new Date(end.getTime() - days * 86400000);
  const shift = (compare === 'year' ? 365 : days) * 86400000;
  return { days, compare, label: compare === 'year' ? 'same period last year' : `previous ${days} days`, current: { start, end }, previous: { start: new Date(start.getTime() - shift), end: new Date(end.getTime() - shift) } };
}
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const monthOf = (d) => new Date(d).toISOString().slice(0, 7);
const num = (v) => (v == null ? null : Number(v));

// One function per widget that has stored history. Each returns the metrics for ONE window, or null
// metrics when nothing was stored in that window. Never fetches.
const COMPARERS = {
  'seo/position-tracking': {
    note: 'Tracked-keyword checks stored by the daily rank job (rank_runs) inside each window. Average position counts ranked checks only; top-10 share = checks at position 1-10 / all checks.',
    metrics: [{ key: 'avgPos', label: 'Average position (ranked checks)', lowerIsBetter: true }, { key: 'top10', label: 'Checks in top 10 (%)' }, { key: 'kws', label: 'Keywords checked' }],
    async read({ project }, w) {
      const r = await one('SELECT AVG(position) AS avgPos, SUM(position IS NOT NULL AND position <= 10) AS top10, COUNT(*) AS n, COUNT(DISTINCT keyword_id) AS kws FROM rank_runs WHERE project_id = ? AND run_date BETWEEN ? AND ?', [project.id, ymd(w.start), ymd(w.end)]);
      if (!r || !Number(r.n)) return null;
      return { avgPos: r.avgPos == null ? null : Math.round(Number(r.avgPos) * 10) / 10, top10: Math.round((Number(r.top10) / Number(r.n)) * 1000) / 10, kws: Number(r.kws) };
    },
  },
  'seo/domain-overview': {
    note: 'Newest stored domain snapshot (domain_snapshots, DataForSEO Labs) dated inside each window for the project domain.',
    metrics: [{ key: 'kw', label: 'Organic keywords' }, { key: 'etv', label: 'Est. organic traffic / mo' }, { key: 'rd', label: 'Referring domains' }],
    async read({ project }, w) {
      const r = await one('SELECT organic_keywords, organic_etv, referring_domains, snapshot_date FROM domain_snapshots WHERE domain = ? AND snapshot_date BETWEEN ? AND ? ORDER BY snapshot_date DESC LIMIT 1', [project.domain, ymd(w.start), ymd(w.end)]);
      if (!r) return null;
      return { kw: num(r.organic_keywords), etv: r.organic_etv == null ? null : Math.round(Number(r.organic_etv)), rd: num(r.referring_domains), asOf: ymd(r.snapshot_date) };
    },
  },
  'seo/site-audit': {
    note: 'Newest finished crawl (crawls.health_score from our own crawler) inside each window.',
    metrics: [{ key: 'score', label: 'Site health score' }, { key: 'pages', label: 'Pages crawled' }],
    async read({ project }, w) {
      const r = await one('SELECT health_score, pages_crawled, finished_at FROM crawls WHERE project_id = ? AND state = "done" AND finished_at BETWEEN ? AND ? ORDER BY finished_at DESC LIMIT 1', [project.id, w.start, w.end]);
      if (!r) return null;
      return { score: num(r.health_score), pages: num(r.pages_crawled), asOf: ymd(r.finished_at) };
    },
  },
  'traffic/competitor-monitoring': {
    note: 'Monthly snapshot stored by Competitor Monitoring (competitor_snapshots, Labs estimate) for the calendar month in which each window ends.',
    metrics: [{ key: 'etv', label: 'Est. organic traffic / mo (you)' }, { key: 'setEtv', label: 'Est. organic traffic / mo (watched set)' }, { key: 'share', label: 'Your share of the set (%)' }],
    async read({ project }, w) {
      const rows = await q('SELECT domain, organic_etv FROM competitor_snapshots WHERE project_id = ? AND month = ?', [project.id, monthOf(w.end)]);
      if (!rows.length) return null;
      const own = rows.find((r) => r.domain === project.domain);
      const total = rows.reduce((s, r) => s + Number(r.organic_etv || 0), 0);
      return { etv: own?.organic_etv == null ? null : Math.round(Number(own.organic_etv)), setEtv: Math.round(total), share: own && total ? Math.round((Number(own.organic_etv || 0) / total) * 1000) / 10 : null, asOf: monthOf(w.end) };
    },
  },
  'ai/visibility': {
    note: 'Stored AI answers (ai_runs) inside each window; an answer counts when it names the brand or the domain. Failed runs are left out.',
    metrics: [{ key: 'rate', label: 'Answers mentioning you (%)' }, { key: 'runs', label: 'Answers checked' }],
    async read({ project }, w) {
      const r = await one('SELECT COUNT(*) AS n, SUM(mentions_brand = 1 OR mentions_domain = 1) AS hits FROM ai_runs WHERE project_id = ? AND error IS NULL AND run_at BETWEEN ? AND ?', [project.id, w.start, w.end]);
      if (!r || !Number(r.n)) return null;
      return { rate: Math.round((Number(r.hits) / Number(r.n)) * 1000) / 10, runs: Number(r.n) };
    },
  },
  'ads/advertising-research': {
    note: 'Newest stored Advertising Research run (ads_history) for the project domain inside each window.',
    metrics: [{ key: 'paid', label: 'Paid keywords (Labs)' }, { key: 'ads', label: 'Ads captured' }],
    async read({ project, workspace }, w) {
      const r = await one('SELECT paid_keywords, ads_captured, created_at FROM ads_history WHERE workspace_id = ? AND kind = "search" AND domain = ? AND created_at BETWEEN ? AND ? ORDER BY id DESC LIMIT 1', [workspace.id, project.domain, w.start, w.end]);
      if (!r) return null;
      return { paid: num(r.paid_keywords), ads: num(r.ads_captured), asOf: ymd(r.created_at) };
    },
  },
};
COMPARERS['traffic/overview'] = COMPARERS['traffic/competitor-monitoring'];
COMPARERS['traffic/market-overview'] = COMPARERS['traffic/competitor-monitoring'];
export const COMPARABLE = Object.keys(COMPARERS);

// Builds the compare block for one widget, or null when the widget has no stored history.
export async function compareFor(key, ctx, win) {
  const c = COMPARERS[key];
  if (!c || !ctx.project) return null;
  const [cur, prev] = [await c.read(ctx, win.current), await c.read(ctx, win.previous)];
  const rows = c.metrics.map((m) => {
    const a = cur ? cur[m.key] : null;
    const b = prev ? prev[m.key] : null;
    const change = a != null && b != null ? Math.round((a - b) * 10) / 10 : null;
    return { metric: m.label, current: a, previous: b, change, changePct: change != null && b ? Math.round((change / Math.abs(b)) * 1000) / 10 : null, better: change == null || change === 0 ? '' : (m.lowerIsBetter ? change < 0 : change > 0) ? 'better' : 'worse' };
  });
  const span = (w) => `${ymd(w.start)} to ${ymd(w.end)}`;
  const missing = [!cur ? 'this period' : null, !prev ? win.label : null].filter(Boolean);
  return { label: `Compared to the ${win.label}`, current: span(win.current), previous: span(win.previous), rows, note: `${c.note}${missing.length ? ` No stored history for ${missing.join(' or ')}, so those cells are blank; nothing is estimated.` : ''} Change = this period minus the comparison period.` };
}

// PR #142 review blocker 1: CRM widgets sum deal amounts (job prices since the journey). Whose money.view decides:
// a logged-in viewer of the same workspace (export, the share page opened while signed in) renders as themself;
// everything else (a share link, its CSV, the emailed copy, a system render) renders as the report's creator
// (reports.created_by, migration 141). No viewer and no creator, or a creator without money.view: masked.
const moneyUserOf = (report, viewer) => (viewer?.id && Number(viewer.workspace_id ?? report.workspace_id) === Number(report.workspace_id) ? viewer.id : (report.created_by ?? null));
export const hasCrmMoney = (report) => parseWidgets(report?.widgets).some((k) => String(k).startsWith('crm/'));
// True when this login may not see the report's share link or exports: a CRM report and no money.view.
export async function moneyLocked(report, user, workspaceId = report?.workspace_id) {
  if (!hasCrmMoney(report)) return false;
  if (!user?.id) return true;
  return !(await teamCan({ workspaceId, userId: user.id }, 'money.view'));
}

export async function renderReport(report, { log = () => {}, withAiSummary = false, as = 'public', only = null, viewer = null } = {}) {
  const summaryAllowed = withAiSummary && as === 'owner' && currentContext().allowPaid === true;
  const scope = { workspaceId: report.workspace_id, projectId: report.project_id, allowPaid: false };
  const data = await withContext(scope, () => renderStoredReport(report, { log, as, only, moneyUserId: moneyUserOf(report, viewer) }));
  if (summaryAllowed) {
    try { data.aiSummary = await withContext({ ...scope, allowPaid: true }, () => aiSummary(data.widgets)); }
    catch (e) { data.aiSummary = { text: null, note: `AI summary failed: ${e.message}` }; }
  }
  return data;
}

async function renderStoredReport(report, { log = () => {}, withAiSummary = false, as = 'public', only = null, moneyUserId = null } = {}) {
  const workspace = await one('SELECT id, name, slug, plan, settings FROM workspaces WHERE id = ?', [report.workspace_id]);
  if (!workspace) throw new Error('workspace not found');
  const plan = planFor(workspace);
  const projects = await q('SELECT id, name, domain, location_code, location_name FROM projects WHERE workspace_id = ? ORDER BY id', [workspace.id]);
  const project = projects.find((p) => p.id === report.project_id) || projects[0] || null;
  const dfs = makeClient({ workspaceId: workspace.id, workspace, plan, cacheOnly: true });
  const input = { domain: project?.domain || '', keyword: '', url: '', competitors: [], location: project?.location_code || 2840, device: 'desktop', date: '30d', prompt: '', run: false };
  const asOwner = as === 'owner';
  const keys = parseWidgets(report.widgets).filter((k) => !only || only.has(k));
  const snap = !asOwner && keys.some((k) => OWNER_ONLY.has(k)) ? await latestSnapshot(report) : null;
  const compare = COMPARE.includes(report.compare_to) ? report.compare_to : 'none';
  const win = compare !== 'none' ? periodWindows(compare, periodDays(input.date)) : null;
  const widgets = [];
  for (const key of keys) {
    const dashArg = /^crm\/dashboard@([1-9]\d{0,11})$/.exec(String(key)); // W7.1 F-131: a named dashboard, "crm/dashboard@<id>", renders the Dashboard tool with ?d=<id>
    const [toolkit, slug] = (dashArg ? 'crm/dashboard' : String(key)).split('/');
    const virtual = VIRTUAL_WIDGETS[key];
    const found = virtual ? null : findTool(toolkit, slug);
    if (!found && !virtual) continue;
    const title = virtual ? virtual.title : found.tool.title;
    const toolkitTitle = virtual ? virtual.toolkitTitle : found.toolkit.title;
    let vm;
    if (OWNER_ONLY.has(key) && !asOwner) {
      const s = snap?.widgets?.[key];
      vm = s
        ? { ...s, snapshotAt: snap.createdAt, source: { ...(s.source || {}), name: `${s.source?.name || 'stored results'} · owner snapshot ${isoMin(snap.createdAt)} UTC` } }
        : { state: 'needs', message: 'This widget shows the owner\'s internal data, so a shared link shows it only from a snapshot the owner stored for this link. None is stored yet: the owner refreshes it from My Reports.', needs: { what: 'an owner snapshot for this share link', how: 'My Reports > Refresh share snapshot (the owner opening My Reports after creating or rotating a link stores one too).' } };
    } else {
      const reg = virtual ? { handler: virtual.handler } : getTool(dashArg ? 'crm/dashboard' : key);
      try {
        vm = reg ? await reg.handler({ req: { query: dashArg ? { d: dashArg[1] } : {} }, user: asOwner ? ownerUserFor(workspace) : null, moneyUserId, workspace, plan, project, projects, input, dfs, log }) : { state: 'empty', message: 'No data lane yet.' };
      } catch (e) {
        vm = { state: 'error', message: e.code === 'needs_credentials' ? e.message : `Could not load: ${e.message}` };
      }
    }
    vm = vm || { state: 'empty' };
    // Widgets render without a viewer session (shared links, emails), so prices never show (src/simple/prices.js).
    if (!String(key).startsWith('crm/') && !String(key).startsWith('field/') && !String(key).startsWith('pm/')) vm = scrubPrices(vm, null);
    // A report is a client deliverable: our data spend and workspace internals never reach it (BUG-007).
    vm = stripInternal(vm);
    if (win) { try { const c = await compareFor(key, { project, workspace }, win); if (c) vm = { ...vm, compare: c }; } catch (e) { log('warn', `compare ${key}: ${e.message}`); } }
    widgets.push({ key, title, toolkit: toolkitTitle, vm });
  }
  const settings = (workspace.settings && typeof workspace.settings === 'object') ? workspace.settings : (workspace.settings ? JSON.parse(workspace.settings) : {});
  const brand = plan.whiteLabel ? { color: settings.brandColor || '', logoUrl: settings.logoUrl || '', name: workspace.name } : null;
  let ai = null;
  if (withAiSummary) { try { ai = await aiSummary(widgets); } catch (e) { ai = { text: null, note: `AI summary failed: ${e.message}` }; } }
  return { report, widgets, workspace, project, plan, brand, generatedAt: new Date(), aiSummary: ai, compare: win ? { label: win.label, current: `${ymd(win.current.start)} to ${ymd(win.current.end)}`, previous: `${ymd(win.previous.start)} to ${ymd(win.previous.end)}` } : null, snapshotAt: snap?.createdAt || null };
}

function noProject() {
  return { state: 'empty', message: 'Create a project first; reports are built per project.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

// ---------- My Reports ----------
// The one-time address after "new link": the redirect carries the token once (query strings are not logged), and it is
// only echoed when it hashes to a live link of this workspace's own report, so nothing else can be reflected.
async function freshLink(req, rows) {
  const t = String(req?.query?.new_link || '');
  if (!SHARE_TOKEN.test(t)) return null;
  const h = hashToken(t);
  return rows.some((r) => r.share_token_hash === h) ? `/reports/share/${t}` : null;
}
registerTool('reports/my-reports', async ({ workspace, projects, user, req }) => {
  const allRows = await q('SELECT * FROM reports WHERE workspace_id = ? ORDER BY id DESC', [workspace.id]);
  // F1/B22: opened inside a project (?project=), My Reports shows that project's reports —
  // the walk found another business's reports listed inside the test project. No explicit
  // project in the URL keeps the workspace-wide list (with its Project column).
  const onlyProject = Number(req?.query?.project || 0) || null;
  const rows = onlyProject ? allRows.filter((r) => Number(r.project_id) === onlyProject) : allRows;
  // G110: the owner opening this page (the redirect after creating a report or rotating its link) stores
  // the owner-only widgets for any share token that has no snapshot yet. Stored results only; no paid call.
  const snaps = new Map();
  for (const r of rows) {
    let s = await latestSnapshot(r);
    if (!s && user?.role === 'owner' && parseWidgets(r.widgets).some((k) => OWNER_ONLY.has(k))) {
      try { await snapshotReport(r); s = await latestSnapshot(r); } catch { /* shown as "none" */ }
    }
    snaps.set(r.id, s);
  }
  const ownerOnlyCount = (r) => parseWidgets(r.widgets).filter((k) => OWNER_ONLY.has(k)).length;
  // PR #142 review blocker 1: a role without money.view gets no share link, token or export of a CRM report.
  const locked = new Set();
  for (const r of rows) if (await moneyLocked(r, user, workspace.id)) locked.add(r.id);
  const out = rows.map((r) => {
    const row = { id: r.id, name: r.name, project: projects.find((p) => p.id === r.project_id)?.name || '—', widgets: parseWidgets(r.widgets).length, schedule: r.schedule, recipient: locked.has(r.id) ? 'hidden (CRM money, needs money.view)' : r.recipient, created: r.created_at, lastSent: r.last_sent_at, compare: r.compare_to && r.compare_to !== 'none' ? (r.compare_to === 'year' ? 'last year' : 'previous period') : '—' };
    if (locked.has(r.id)) return { ...row, snapshot: 'not needed', share: 'hidden (CRM money, needs money.view)' };
    return { ...row, snapshot: ownerOnlyCount(r) ? (snaps.get(r.id) ? isoMin(snaps.get(r.id).createdAt) : 'none') : 'not needed', share: r.share_token_hash ? `link ends ${r.share_token_hint || ''}` : 'no live link' };
  });
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : 'No reports yet.',
    actions: [{ label: 'Create a report', href: '/reports/create' }],
    kpis: [{ label: 'Reports', value: rows.length, ...(onlyProject ? { sub: `this project only (${allRows.length} in the workspace)` } : {}) }, { label: 'Scheduled', value: rows.filter((r) => r.schedule !== 'none').length }, { label: 'White-label', value: planFor(workspace).whiteLabel ? 'on' : 'off', sub: 'Agency plan' }],
    tables: [{ title: 'Reports', columns: [{ key: 'name', label: 'Report' }, { key: 'project', label: 'Project' }, { key: 'widgets', label: 'Widgets', align: 'right' }, { key: 'schedule', label: 'Schedule' }, { key: 'recipient', label: 'Recipient' }, { key: 'created', label: 'Created', kind: 'date' }, { key: 'lastSent', label: 'Last sent', kind: 'date' }, { key: 'compare', label: 'Compare to' }, { key: 'snapshot', label: 'Share snapshot (UTC)' }, { key: 'share', label: 'Share link', link: 'shareHref' }], rows: out }],
    view: 'reports-my-reports',
    newLink: await freshLink(req, rows),
    flash: req?.query?.snapshot ? (req.query.snapshot === 'none' ? 'That report has no owner-only widget, so its share link needs no snapshot.' : 'Share snapshot stored for the current link.') : undefined,
    // Review 2: explicit fields (no SELECT * spread); share_token and recipient only where this login may share.
    extra: { canShare: ['owner', 'admin'].includes(user?.role), shares: ['owner', 'admin'].includes(user?.role) ? (await listViewShares(workspace.id)).map((x) => ({ id: x.id, kind: x.kind, title: x.title, hint: x.token_hint, status: x.status, views: Number(x.views), created: new Date(x.created_at).toISOString().slice(0, 10), expires: new Date(x.expires_at).toISOString().slice(0, 10) })) : [], reports: rows.map((r) => { const safe = { id: r.id, project_id: r.project_id, name: r.name, widgets: r.widgets, schedule: r.schedule, compare_to: r.compare_to, created_at: r.created_at, last_sent_at: r.last_sent_at }; return locked.has(r.id) ? { ...safe, ownerOnly: 0, locked: true } : { ...safe, has_link: !!r.share_token_hash, share_hint: r.share_token_hint || '', recipient: r.recipient, ownerOnly: ownerOnlyCount(r) }; }), compareOptions: [{ value: 'none', label: 'no comparison' }, { value: 'previous', label: 'previous period' }, { value: 'year', label: 'same period last year' }] },
    source: { name: 'RankHub database (reports)', fetchedAt: new Date() },
    computed: `A share link renders the report live (fresh handler calls, cached data where it exists) for anyone holding the token, except owner-only widgets (${[...OWNER_ONLY].join(', ')}): those come from the snapshot the owner stored for the current token. "Compare to" adds a this-period vs comparison table to widgets with stored history (${COMPARABLE.join(', ')}); the others show no comparison. Delete the report or rotate its link to kill the old one.`,
  };
});

// ---------- Create ----------
registerTool('reports/create', async ({ workspace, project, projects, req }) => {
  if (!project) return noProject();
  const template = TEMPLATES.find((t) => t.key === String(req?.query?.template || ''));
  const catalogue = widgetCatalogue();
  const groups = {};
  for (const w of catalogue) (groups[w.toolkit] = groups[w.toolkit] || []).push(w);
  return {
    state: 'ok',
    view: 'reports-create',
    extra: { groups, template, preselected: new Set(template ? template.widgets : ['seo/dashboard']), smtp: mail.isConfigured(), whiteLabel: planFor(workspace).whiteLabel },
    source: { name: 'RankHub database (reports)', fetchedAt: new Date() },
    computed: 'Pick tool pages as widgets. Each widget renders with the project defaults (its domain and location, 30-day range). Metered widgets use cached data and only spend when their cache is cold.',
  };
});

// ---------- Templates ----------
registerTool('reports/templates', async ({ project, workspace }) => {
  const googleOk = google.isConfigured() && !!(await google.getConnector(workspace.id).catch(() => null))?.refresh_token;
  const rows = TEMPLATES.map((t) => ({
    name: t.name, blurb: t.blurb, widgets: t.widgets.join(', '),
    ready: t.needs === 'google' ? (googleOk ? 'ready' : 'needs consent') : 'ready',
    href: `/reports/create?template=${t.key}${project ? `&project=${project.id}` : ''}`,
  }));
  return {
    state: 'ok',
    kpis: [{ label: 'Templates', value: TEMPLATES.length }, { label: 'Ready now', value: rows.filter((r) => r.ready === 'ready').length }, { label: 'Google connector', value: googleOk ? 'connected' : 'needs consent', sub: googleOk ? '' : 'GA4 / GSC templates render "needs consent" cards until it is authorised' }],
    tables: [{ title: 'Built-in templates', columns: [{ key: 'name', label: 'Template', link: 'href' }, { key: 'ready', label: 'Status', kind: 'chip' }, { key: 'blurb', label: 'What it covers' }, { key: 'widgets', label: 'Widgets' }], rows }],
    source: { name: 'built in', fetchedAt: new Date(), cost: 0 },
    computed: 'Templates only pre-select widgets on the Create page; you can add or remove any before saving. GA4 and Search Console widgets need the Google connector (Traffic > Get Started); until then each of those widgets prints a "needs consent" card instead of a number.',
  };
});

// ---------- Discoveries (mirror of docs/DISCOVERIES.md) ----------
// Lane 8 (gap 2): the Opportunities tab. Scored from data already on disk ($0); the weekly task list is
// stored in weekly_tasks (max 5 per project per week). Forms POST back to this page with action=add-task|task-status.
async function opportunitiesTab({ req, user, workspace, project, base }) {
  const query = req?.query || {};
  if (!project) return { ...base, state: 'empty', message: 'Pick a project: opportunities are scored per project domain.', view: 'reports-discoveries', extra: { ...base.extra, tab: 'opportunities' } };
  let flash;
  if (req?.method === 'POST') {
    if (query.action === 'add-task') {
      const r = await opp.addTask(workspace, project, { page: query.page, change: query.change, keyword: query.keyword, effect: query.effect, owner: query.owner || user?.name || user?.email, gate: query.gate, score: query.score });
      flash = r.ok ? `Added to this week's tasks (#${r.id}).` : r.error;
    } else if (query.action === 'task-status') {
      const r = await opp.setTaskStatus(workspace, query.task, String(query.task_status || ''));
      flash = r.ok ? 'Task updated.' : (r.error || 'Task not found.');
    }
  }
  const o = await opp.opportunitiesFor(project);
  const week = opp.weekStart();
  const tasks = await opp.listTasks(project, week);
  const open = tasks.filter((t) => t.status !== 'dropped').length;
  const onList = new Set(tasks.map((t) => String(t.keyword || '').toLowerCase()));
  const rows = o.top.map((r, i) => ({
    rank: i + 1, keyword: r.keyword, url: r.url, position: r.position, volume: r.volume, kd: r.kd, effort: r.effort, bonus: `x${r.bonus}`, score: r.score, area: r.outOfArea ? `out of area (${r.outOfArea}) x${r.areaFactor}` : 'in area', action: r.action, effect: r.effect, sources: r.sources,
    checkHref: r.url ? `/seo/on-page-checker?url=${encodeURIComponent(r.url)}&keyword=${encodeURIComponent(r.keyword)}&project=${project.id}` : `/content/brief-generator?keyword=${encodeURIComponent(r.keyword)}&project=${project.id}`,
    onList: onList.has(r.keyword),
    actions: onList.has(r.keyword) ? [{ label: 'on this week\'s list', href: '#weekly-tasks' }] : open >= opp.WEEKLY_MAX ? [{ label: r.url ? 'check page' : 'brief', href: r.url ? `/seo/on-page-checker?url=${encodeURIComponent(r.url)}&keyword=${encodeURIComponent(r.keyword)}&project=${project.id}` : `/content/brief-generator?keyword=${encodeURIComponent(r.keyword)}&project=${project.id}` }] : [
      { label: 'add to weekly tasks', href: `/reports/discoveries?tab=opportunities&project=${project.id}`, method: 'post', body: { action: 'add-task', keyword: r.keyword, page: r.url || '(new page)', change: r.action, effect: r.effect, score: r.score, project: project.id } },
    ],
  }));
  const hasData = o.counts.ranked + o.counts.gap + o.counts.tracking > 0;
  return {
    ...base,
    state: hasData ? 'ok' : 'empty',
    message: hasData ? undefined : `No ranking data on disk for ${project.domain} yet. Open Organic Rankings for the domain (one Labs call, cached), run a Keyword Gap, or track keywords in Position Tracking; this tab reads those at $0.`,
    actions: hasData ? undefined : [{ label: 'Open Organic Rankings', href: `/seo/organic-rankings?domain=${encodeURIComponent(project.domain)}&project=${project.id}` }],
    flash,
    view: 'reports-discoveries',
    kpis: [
      { label: 'Opportunities scored', value: o.scoredCount, sub: `top ${opp.TOP_N} shown · ${o.unscored.length} unscored (no volume or KD)` },
      { label: 'Keywords considered', value: o.merged, sub: `${o.skippedTop3} already top 3, left out · ${o.outOfArea} out of area, down-weighted` },
      { label: 'Sources', value: `${o.counts.ranked} / ${o.counts.gap} / ${o.counts.tracking}`, sub: 'ranked keywords / keyword gap / position tracking rows' },
      { label: 'This week', value: `${open}/${opp.WEEKLY_MAX}`, sub: `tasks for the week of ${week}` },
    ],
    tables: [{
      title: `Opportunities (top ${rows.length})`,
      columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'keyword', label: 'Keyword' }, { key: 'url', label: 'URL' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'effort', label: 'Effort', align: 'right' }, { key: 'bonus', label: 'Pos. bonus' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'area', label: 'Service area' }, { key: 'action', label: 'Suggested action' }, { key: 'actions', label: 'Task', kind: 'actions' }, { key: 'sources', label: 'Source', hidden: true }],
      rows,
      note: rows.length ? undefined : 'No keyword had both volume and KD to score.',
    }, {
      title: `Unscored (${o.unscored.length})`,
      columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'url', label: 'URL' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'kd', label: 'KD', align: 'right' }, { key: 'sources', label: 'Source' }],
      rows: o.unscored.slice(0, 100),
      note: 'Missing volume or KD; open the keyword in Keyword Overview to fill it.',
    }],
    extra: { ...base.extra, tab: 'opportunities', opps: rows, tasks, week, weeklyMax: opp.WEEKLY_MAX, taskStatuses: opp.TASK_STATUSES, defaultGate: opp.DEFAULT_GATE, defaultOwner: user?.name || user?.email || '', projectId: project.id },
    source: { name: 'RankHub database: api_cache (Labs ranked_keywords + domain_intersection already fetched) + rank_runs/keywords', fetchedAt: o.newest || new Date(), cost: 0, cached: true },
    computed: `${opp.SCORE_FORMULA} Sources: Labs ranked_keywords responses for ${project.domain} still in api_cache (newest 3, up to ${opp.CACHE_DAYS} days old), Keyword Gap (domain_intersection) responses in api_cache where ${project.domain} is one side (missing keywords have no URL, so effort 3), and the latest Position Tracking check per tracked keyword with its stored volume and difficulty. When a keyword appears in more than one source the best position (and its URL) wins. No API call is made on this tab. Weekly list: at most ${opp.WEEKLY_MAX} non-dropped tasks per project per week (weeks start Monday, UTC).`,
  };
}

registerTool('reports/discoveries', async ({ req, user, workspace, project }) => {
  const query = req?.query || {};
  const oppCount = project ? (await opp.opportunitiesFor(project).catch(() => ({ scoredCount: 0 }))).scoredCount : 0;
  if (String(query.tab || '') === 'opportunities') {
    const all = await listDiscoveries({});
    const count = (t) => all.filter((r) => t === 'all' || r.effective === t).length;
    const base = { tabs: [...TABS.map((t) => ({ key: t, label: t === 'all' ? 'All' : t[0].toUpperCase() + t.slice(1), count: count(t) })), { key: 'opportunities', label: 'Opportunities', count: oppCount }], extra: { rows: [], kinds: KINDS, statuses: STATUSES, owner: user?.role === 'owner', fileWritable: fileWritable() } };
    return opportunitiesTab({ req, user, workspace, project, base });
  }
  const tab = TABS.includes(String(query.tab || '')) ? String(query.tab) : 'all';
  const kind = KINDS.includes(String(query.kind || '')) ? String(query.kind) : '';
  const status = STATUSES.includes(String(query.status || '')) ? String(query.status) : '';
  const all = await listDiscoveries({});
  const rows = await listDiscoveries({ kind, status, tab });
  const count = (t) => all.filter((r) => t === 'all' || r.effective === t).length;
  const owner = user?.role === 'owner';
  const byKind = {};
  for (const r of all) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
  return {
    state: all.length ? 'ok' : 'empty',
    message: all.length ? undefined : 'No discoveries in the table yet. They load from docs/DISCOVERIES.md at boot; add one below.',
    flash: query.added ? `${query.added} added.` : undefined,
    tabs: [...TABS.map((t) => ({ key: t, label: t === 'all' ? 'All' : t[0].toUpperCase() + t.slice(1), count: count(t) })), { key: 'opportunities', label: 'Opportunities', count: oppCount }],
    kpis: [
      { label: 'Discoveries', value: all.length, sub: KINDS.map((k) => `${k} ${byKind[k] || 0}`).join(' · ') },
      { label: 'Open', value: count('open'), sub: 'not started' },
      { label: 'Building', value: count('building') },
      { label: 'Done', value: count('done'), sub: `${all.filter((r) => r.commit_hash).length} name a commit` },
      { label: 'Parked', value: count('parked'), sub: 'needs Marcos' },
    ],
    tables: [{
      title: `Discoveries (${rows.length})`,
      columns: [
        { key: 'id', label: 'ID' }, { key: 'date', label: 'Date' }, { key: 'kind', label: 'Kind', kind: 'chip' }, { key: 'discovery', label: 'Discovery' }, { key: 'source', label: 'Source' }, { key: 'action', label: 'Action' },
        { key: 'effective', label: 'Status', kind: 'chip' }, { key: 'status', label: 'File status', hidden: true }, { key: 'commit_hash', label: 'Commit', hidden: true }, { key: 'updated_at', label: 'Updated', kind: 'datetime', hidden: true },
      ],
      rows,
      note: 'Status = the app status when one was set, else the file status. Filter with ?kind= and ?status=. Nothing counts as incorporated until its row says done and names the commit.',
    }],
    view: 'reports-discoveries',
    extra: { rows, kinds: KINDS, statuses: STATUSES, kind, status, tab, owner, fileWritable: fileWritable() },
    source: { name: 'docs/DISCOVERIES.md (synced at boot) · RankHub database (discoveries)', fetchedAt: rows.reduce((m, r) => (r.updated_at && (!m || new Date(r.updated_at) > m) ? new Date(r.updated_at) : m), null) || new Date(), cost: 0, cached: true },
    computed: 'Rows are parsed from the markdown table in docs/DISCOVERIES.md at every boot and upserted by ID; the file Status column is stored as status. A status set here is stored as app_status and survives re-syncs (the file never overwrites it). Outside production, when the file is writable, a status change appends a note at the bottom of the file and "Add discovery" inserts a table row after the last one; on Hostinger only the database changes.',
  };
});

// ---------- Schedules ----------
registerTool('reports/schedules', async ({ req, user, workspace, projects }) => {
  // r13-seo (Semrush #96 P3): cadence none / daily / weekly / monthly, saved here (POST only). Saving re-queues the
  // report_email job for the next send time; the send itself still needs SMTP and a recipient (nothing is faked).
  let flash = null;
  // The route gates (publish permission; confirm on the API) run first; this re-check keeps any other caller honest.
  if (req?.method === 'POST' && req.query?.action === 'cadence' && req.query.report_id) flash = can(req.auth, 'publish') ? await saveCadence(workspace, req.query, user) : 'Not saved: changing a report email schedule needs the publish permission.';
  if (req?.method === 'POST' && req.query?.action === 'cadence-bulk') flash = can(req.auth, 'publish') ? await saveCadenceBulk(workspace, req.query, user) : 'Not saved: changing report email schedules needs the publish permission.';
  // PR #142 review 2, blocker 1: explicit columns, never share_token (this page needs no link). A CRM report shows a
  // login without money.view no recipient either; it still sees the report and its schedule.
  const rows = await q('SELECT r.id, r.workspace_id, r.project_id, r.name, r.widgets, r.schedule, r.recipient, r.last_sent_at, r.created_by, j.id AS job_id, j.state AS job_state, j.run_after FROM reports r LEFT JOIN jobs j ON j.type = "report_email" AND j.state IN ("queued","running") AND JSON_EXTRACT(j.payload, "$.reportId") = r.id WHERE r.workspace_id = ? ORDER BY r.id DESC', [workspace.id]);
  for (const r of rows) {
    r.locked = await moneyLocked(r, user, workspace.id);
    if (r.locked) r.recipient = null;
    delete r.widgets; delete r.created_by; delete r.workspace_id;
  }
  const smtp = mail.isConfigured();
  const out = rows.map((r) => ({ id: r.id, name: r.name, project: projects.find((p) => p.id === r.project_id)?.name || '—', schedule: r.schedule, recipient: r.locked ? 'hidden (CRM money, needs money.view)' : (r.recipient || '—'), next: r.run_after, job: r.job_id ? `#${r.job_id} ${r.job_state}` : (SCHEDULE_CADENCES.includes(r.schedule) && r.schedule !== 'none' ? 'not queued' : '—'), lastSent: r.last_sent_at }));
  return {
    state: smtp ? (rows.length ? 'ok' : 'empty') : 'needs',
    message: smtp ? (rows.length ? undefined : 'Create a report with a weekly schedule to see it here.') : 'Weekly and monthly emails go out through SMTP. Needs SMTP: nothing is sent and no send is faked until it is set. Schedules are stored now and start sending as soon as SMTP is configured.',
    needs: smtp ? undefined : mail.needs(),
    flash,
    kpis: [{ label: 'Scheduled reports', value: rows.filter((r) => r.schedule !== 'none').length, sub: `${rows.filter((r) => r.schedule === 'daily').length} daily, ${rows.filter((r) => r.schedule === 'weekly').length} weekly, ${rows.filter((r) => r.schedule === 'monthly').length} monthly, ${rows.filter((r) => r.schedule === 'quarterly').length} quarterly` }, { label: 'SMTP', value: smtp ? 'configured' : 'missing' }],
    tables: [{ title: 'Schedules', columns: [{ key: 'name', label: 'Report' }, { key: 'project', label: 'Project' }, { key: 'schedule', label: 'Schedule' }, { key: 'recipient', label: 'Recipient' }, { key: 'next', label: 'Next run', kind: 'datetime' }, { key: 'job', label: 'Job' }, { key: 'lastSent', label: 'Last sent', kind: 'datetime' }], rows: out }],
    view: 'reports-schedules',
    extra: { reports: rows, smtp, cadences: SCHEDULE_CADENCES, canPublish: can(req?.auth, 'publish') },
    source: { name: 'RankHub database (reports, jobs)', fetchedAt: new Date() },
    computed: 'The report_email job renders the report and sends it as HTML; a scheduled report re-queues itself for its next send (daily +1 day, weekly +7 days, monthly the same day next month, quarterly the same day three months on). "Send now" queues one immediate send.',
  };
});

// ---- r13-seo ----
export const SCHEDULE_CADENCES = ['none', 'daily', 'weekly', 'monthly', 'quarterly'];
export async function saveCadence(workspace, body, user = null) {
  const id = Number(body.report_id);
  const schedule = SCHEDULE_CADENCES.includes(body.schedule) ? body.schedule : 'none';
  const recipient = String(body.recipient || '').trim().slice(0, 191) || null;
  if (recipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) return 'Not saved: the recipient is not an email address.';
  const report = await one('SELECT id, workspace_id, widgets FROM reports WHERE id = ? AND workspace_id = ?', [id, workspace.id]);
  if (!report) return 'That report was not found.';
  if (await moneyLocked(report, user, workspace.id)) return 'Not saved: this report contains CRM money; changing its schedule needs the money.view permission.';
  return applyCadence(workspace, id, schedule, recipient);
}

export async function applyCadence(workspace, id, schedule, recipient) {
  const res = await q('UPDATE reports SET schedule = ?, recipient = ? WHERE id = ? AND workspace_id = ?', [schedule, recipient, id, workspace.id]);
  if (!res.affectedRows) return 'That report was not found.';
  await q('DELETE FROM jobs WHERE type = "report_email" AND state = "queued" AND JSON_EXTRACT(payload, "$.key") = ?', [`report:${id}`]);
  const when = nextRunFor(schedule);
  if (when) await enqueue('report_email', { key: `report:${id}`, reportId: id }, { workspaceId: workspace.id, runAfter: when, dedupe: true });
  return schedule === 'none' ? `Report #${id} is no longer scheduled.` : `Report #${id} is scheduled ${schedule}; the next send is queued for ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC${recipient ? ` to ${recipient}` : ' (no recipient yet, so nothing will be sent)'}.`;
}

export async function saveCadenceBulk(workspace, body, user = null) {
  const ids = [...new Set((Array.isArray(body.report_ids) ? body.report_ids : [body.report_ids])
    .map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 500);
  if (!ids.length) return 'Select at least one report.';
  const schedule = SCHEDULE_CADENCES.includes(body.schedule) ? body.schedule : 'none';
  const recipient = String(body.recipient || '').trim().slice(0, 191) || null;
  if (recipient && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) return 'Not saved: the recipient is not an email address.';
  let updated = 0, locked = 0, missing = 0;
  for (const id of ids) {
    const report = await one('SELECT id, workspace_id, widgets FROM reports WHERE id = ? AND workspace_id = ?', [id, workspace.id]);
    if (!report) { missing++; continue; }
    if (await moneyLocked(report, user, workspace.id)) { locked++; continue; }
    const result = await applyCadence(workspace, id, schedule, recipient);
    if (result.startsWith('Report #')) updated++;
    else missing++;
  }
  return `Updated ${updated} report(s)${locked ? `; skipped ${locked} CRM report(s) needing money.view` : ''}${missing ? `; ${missing} report(s) were not found` : ''}.`;
}
// ---- end r13-seo ----

// ---------- r11-seo BUG-067: readable Actions in CSV exports ----------
// A table cell holding row actions ([{ label, href, method, body }]) is written to CSV as "Label (href); Label (href)"
// instead of raw JSON. Applied to the CSV of the portfolio audit (and any wrapped tool) by installCsvActionFlatten.
export function flattenActionCell(v) {
  if (!Array.isArray(v) || !v.length || !v.every((a) => a && typeof a === 'object' && 'label' in a)) return v;
  return v.map((a) => (a.href ? `${a.label} (${a.method === 'post' ? 'POST ' : ''}${a.href})` : String(a.label))).join('; ');
}
export function flattenActionsForCsv(vm) {
  if (!vm || !Array.isArray(vm.tables)) return vm;
  return { ...vm, tables: vm.tables.map((t) => (t && Array.isArray(t.rows) ? { ...t, rows: t.rows.map((r) => (r && typeof r === 'object' ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, flattenActionCell(v)])) : r)) } : t)) };
}
export function installCsvActionFlatten({ registerTool: reg, getTool: get }, keys = ['reports/portfolio-audit']) {
  for (const key of keys) {
    const base = get(key);
    if (!base) continue;
    reg(key, async (ctx) => {
      const vm = await base.handler(ctx);
      return String(ctx?.req?.query?.format || '') === 'csv' ? flattenActionsForCsv(vm) : vm;
    }, base.meta);
  }
}
