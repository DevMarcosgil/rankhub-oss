// CRM dashboard widgets (GHL parity lane 8, 2026-10-19). The native widget set of the Dashboard, computed from this
// project's own rows only: nothing is estimated, nothing calls a provider, every empty window says so.
// Two layers: pure functions over plain rows (unit-testable without a database) and loaders that read the rows.
// A user's layout (which widgets, in what order, the saved date range and pipeline) lives in crm_dashboard_layouts
// (migration 276); with no saved layout everyone sees DEFAULT_ORDER, so existing pages and reports are unchanged.
import { q, one } from '../db.js';
import { dealVisibilitySql } from './store.js';
import { contactOwnSql, dealOwnSql, crmOwnerOnly } from '../field/job-access.js'; // W1.7 D-A1-129: only-my-records logins // W1.3 GHL-103: deals of a pipeline this login may not use stay out of every widget
import { widgetIdOfKey } from './object-rules.js'; // wave 2 lane 18: custom widgets are layout keys cw_<id>
import { elementIdOfKey, dayStartMs, previousWindow, withTrends, zonedInstant, ELEMENT_LABEL, embedSrc, EMBED_SANDBOX, donutStops } from './dashboard-rules.js'; // W7.1: elements are layout keys el_<id>
import { buildW71, W71_KEYS, W71_TREND_KEYS } from './dashboard-w71-widgets.js';
import { buildPaymentsSection } from './dashboard-payments.js'; // GHL parity W7.2 D-A1-088: invoices and payments (CRM_DASHBOARD_PAYMENTS only)
import * as crmGoals from './goals.js'; // KW Wave 2 F6: goal targets (migration 936) — actuals computed per goal period
import { config } from '../config.js'; // W7.1: email, SMS, SLA, call, visitor, rental, UTM and lost-reason widgets
import { chartDataX } from './dash-extras-rules.js'; // GHL parity lane D GHL-013: column and line charts (CRM_DASH_FILTER_BUILDER)
import { projectHealth } from './health.js'; // KW Wave 1 F1: database health widget
import { HEALTH_FIELDS } from './health-rules.js'; // KW Wave 1 F1

// Same shape as store.js CrmError (e.crm + statusCode) so the tool pages turn it into a 4xx; kept local so this module
// and its pure tests do not pull in the whole CRM store.
export class DashboardError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new DashboardError(status, message); };
const n = (v) => Number(v || 0);
const DAY = 86400000;
const pct1 = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
export const fmtPct = (v) => (v == null ? '—' : `${v}%`);
export const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ms = (v) => (v instanceof Date ? v.getTime() : v == null ? null : new Date(v).getTime());
const round1 = (v) => Math.round(v * 10) / 10;

// ---------- the catalogue ----------
export const WIDGETS = [
  { key: 'key_numbers', title: 'Key numbers', blurb: 'New contacts, open pipeline, won value, win rate, show rate, overdue tasks, unread conversations, reviews, invoices owed and payments recorded.' },
  { key: 'stages_distribution', title: 'Stages distribution', blurb: 'Open opportunities and their value in each stage of the pipeline.' },
  { key: 'new_contacts_by_source', title: 'New contacts by how they arrived', blurb: 'Contacts created in the window, by the source recorded on the contact.' },
  { key: 'appointments_by_status', title: 'Appointments by status', blurb: 'Confirmed, showed, no-show and cancelled appointments starting in the window.' },
  { key: 'opportunity_status', title: 'Opportunity status', blurb: 'Opportunities by open, won, lost and abandoned, dated by when the status was set.' },
  { key: 'opportunity_value', title: 'Opportunity value', blurb: 'The same split as Opportunity status, in dollars.' },
  { key: 'conversion_rate', title: 'Conversion rate', blurb: 'Lead to opportunity, opportunity to won, and the win rate on closed opportunities.' },
  { key: 'funnel', title: 'Funnel', blurb: 'Contacts created in the window: how many got an opportunity and how many were won.' },
  { key: 'tasks', title: 'Tasks', blurb: 'Open, overdue, due today and completed tasks, and the split by assignee.' },
  { key: 'manual_actions', title: 'Manual actions', blurb: 'The workflow call, text and email to-dos: open, overdue, done and skipped.' },
  { key: 'lead_source_report', title: 'Lead source report', blurb: 'Leads, opportunities, won deals and won value for each lead source.' },
  { key: 'sales_efficiency', title: 'Sales efficiency', blurb: 'Average deal size and days from creation to won, and how long open deals have waited.' },
  // KW Wave 2 F6: optional, so the standard dashboard is unchanged until someone adds it.
  { key: 'goals', title: 'Goals', blurb: 'Your targets for this period (deals won, won value, new contacts, activities) with the actual beside each and a pace marker: what should be done by today.', optional: true, category: 'Goals', recommended: true },
  // Wave 2 lane 18 (GHL-017, 365, 368): ad numbers read from the cache the Ad reports sync fills. Optional: not on the standard dashboard.
  { key: 'ads_google', title: 'Google Ads', blurb: 'Spend, clicks, conversions and cost per lead from your synced Google Ads campaigns.', optional: true },
  { key: 'ads_meta', title: 'Meta Ads', blurb: 'Spend, clicks, conversions and cost per lead from your synced Facebook and Instagram ad campaigns.', optional: true },
  // W7.1: optional, so the standard dashboard is unchanged. category and recommended feed the widget gallery.
  { key: 'lost_reasons', title: 'Lost reasons', blurb: 'Why opportunities were lost in the window: each reason with its count, share and value.', optional: true, category: 'Opportunities', recommended: true },
  { key: 'email_activity', title: 'Email activity', blurb: 'Emails sent, delivered, opened, clicked, bounced and failed in the window.', optional: true, category: 'Messages', recommended: true },
  { key: 'sms_activity', title: 'Text message activity', blurb: 'Texts sent, received, failed and blocked, and the segments used.', optional: true, category: 'Messages' },
  { key: 'conversation_sla', title: 'Conversation response times', blurb: 'First-response time, replies within the SLA target and conversations waiting.', optional: true, category: 'Messages' },
  { key: 'call_activity', title: 'Call activity', blurb: 'Calls logged, inbound and outbound, minutes on calls and the outcome split.', optional: true, category: 'Calls' },
  { key: 'site_visitors', title: 'Website visitors', blurb: 'Page views, visitors, leads and orders from your sites, and where visitors came from.', optional: true, category: 'Traffic' },
  { key: 'appointments_by_service', title: 'Appointments by service', blurb: 'Appointments for each service with the showed, no-show and cancelled split.', optional: true, category: 'Calendars' },
  { key: 'rentals_activity', title: 'Rentals', blurb: 'Rental bookings, nights and booked value for each rental.', optional: true, category: 'Calendars' },
  { key: 'utm_attribution', title: 'UTM attribution', blurb: 'Form submissions grouped by UTM source, medium or campaign, with the contacts and won deals.', optional: true, category: 'Traffic', recommended: true },
  // GHL parity lane D (each only with its flag, so the gallery is unchanged with the flags off): D-A1-088 refunds and coupons;
  // GHL-375 stage-to-stage conversion from the stage-move log
  ...(config.crm.dashRefundsCoupons ? [
    { key: 'refunds_activity', title: 'Refunds', blurb: 'Refunds made, waiting and failed in the window, by reason, and payments reversed. Amounts show only to a login with the money permission.', optional: true, category: 'Payments' },
    { key: 'coupons_activity', title: 'Coupons', blurb: 'How often each coupon was used on issued invoices in the window, the discount it gave, and the coupons active today.', optional: true, category: 'Payments' },
  ] : []),
  ...(config.crm.stageMoveLog ? [{ key: 'stage_conversion', title: 'Stage to stage conversion', blurb: 'Of the opportunities that entered each stage in the window, how many moved further along. Counts recorded stage moves only, from the day the log started.', optional: true, category: 'Opportunities' }] : []),
  // GHL parity W7.2 (D-A1-088): only with CRM_DASHBOARD_PAYMENTS, so the gallery is unchanged with the flag off
  ...(config.crm.dashboardPayments ? [{ key: 'payments_activity', title: 'Invoices and payments', blurb: 'Invoices awaiting payment and issued in the window, and payments received by method, net of reversals. Amounts show only to a login with the money permission.', optional: true, category: 'Payments' }] : []),
  // KW Wave 1 F1: optional and last in the catalogue, so the standard dashboard and the gallery order are unchanged until someone adds it.
  { key: 'database_health', title: 'Database Health', blurb: 'How complete the contact records are: the average health score and the share of contacts with a phone, an email, an address, a source, a tag and a next step.', optional: true, category: 'Contacts', recommended: true },
];
export const WIDGET_KEYS = WIDGETS.map((w) => w.key);
export const DEFAULT_ORDER = WIDGETS.filter((w) => !w.optional).map((w) => w.key);
export const widgetTitle = (key) => WIDGETS.find((w) => w.key === key)?.title || key;

// A layout is a list of known keys without repeats. Unknown keys (a widget removed in a later release) are dropped.
export function normalizeWidgets(v) {
  let list = v;
  if (typeof v === 'string') { try { list = JSON.parse(v); } catch { list = v.split(','); } }
  if (!Array.isArray(list)) return [];
  const out = [];
  // A custom widget key (cw_<id>) is kept here by shape; getLayout drops the ones that no longer exist in the project.
  for (const k of list.map((x) => String(x).trim())) if ((WIDGET_KEYS.includes(k) || widgetIdOfKey(k) || elementIdOfKey(k)) && !out.includes(k)) out.push(k);
  return out;
}
const knownKey = (k) => WIDGET_KEYS.includes(k) || !!widgetIdOfKey(k) || !!elementIdOfKey(k);
// The layout's custom widget keys that still exist in this project (a deleted widget just disappears from the page).
async function liveWidgets(scope, widgets) {
  let out = widgets;
  if (out.some((k) => widgetIdOfKey(k))) {
    const rows = await q('SELECT id FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    const live = new Set(rows.map((r) => `cw_${Number(r.id)}`));
    out = out.filter((k) => !widgetIdOfKey(k) || live.has(k));
  }
  if (out.some((k) => elementIdOfKey(k))) { // W7.1: the login's own elements on My dashboard (dashboard 0)
    const rows = await q('SELECT id FROM crm_dashboard_elements WHERE workspace_id=? AND project_id=? AND dashboard_id=0 AND owner_user_id=?', [scope.workspaceId, scope.projectId, scope.userId || 0]);
    const live = new Set(rows.map((r) => `el_${Number(r.id)}`));
    out = out.filter((k) => !elementIdOfKey(k) || live.has(k));
  }
  return out;
}

// ---------- date window and filters ----------
const RANGE_DAYS = { '1m': 30, '6m': 182, '1y': 365, '2y': 730, all: 36500 };
export const RANGE_KEYS = Object.keys(RANGE_DAYS);
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// { from, to, range, custom }. A preset looks back from now with no upper bound (the Dashboard counts what is booked
// ahead too). A custom window (from and/or to as YYYY-MM-DD, UTC days) includes both end days.
export function resolveWindow({ range, from, to } = {}, now = Date.now()) {
  const f = DATE_ONLY.test(String(from || '')) ? Date.parse(`${from}T00:00:00.000Z`) : NaN;
  const t = DATE_ONLY.test(String(to || '')) ? Date.parse(`${to}T23:59:59.999Z`) : NaN;
  if (!Number.isNaN(f) || !Number.isNaN(t)) {
    const fromMs = Number.isNaN(f) ? 0 : f; const toMs = Number.isNaN(t) ? null : t;
    if (toMs != null && toMs < fromMs) fail(400, 'The end date is before the start date.');
    return { from: new Date(fromMs), to: toMs == null ? null : new Date(toMs), range: '', custom: true, days: Math.max(1, Math.round(((toMs ?? now) - fromMs) / DAY)) };
  }
  const key = RANGE_KEYS.includes(range) ? range : '6m';
  return { from: new Date(now - RANGE_DAYS[key] * DAY), to: null, range: key, custom: false, days: RANGE_DAYS[key] };
}
const inWin = (t, win) => t != null && t >= win.from.getTime() && (win.to == null || t <= win.to.getTime());

export async function validPipelineId(scope, id) {
  const pid = Number(id);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const row = await one('SELECT id FROM crm_pipelines WHERE id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
  return row ? pid : null;
}

// ---------- per-user layout ----------
export async function getLayout(scope) {
  if (!scope.userId) return { saved: false, widgets: DEFAULT_ORDER.slice(), range: '', pipelineId: null };
  const row = await one('SELECT widgets, range_key, pipeline_id FROM crm_dashboard_layouts WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]);
  if (!row) return { saved: false, widgets: DEFAULT_ORDER.slice(), range: '', pipelineId: null };
  const widgets = await liveWidgets(scope, normalizeWidgets(row.widgets));
  if (!widgets.length) return { saved: false, widgets: DEFAULT_ORDER.slice(), range: '', pipelineId: null };
  return { saved: true, widgets, range: RANGE_KEYS.includes(row.range_key) ? row.range_key : '', pipelineId: row.pipeline_id == null ? null : Number(row.pipeline_id) };
}
export async function saveLayout(scope, { widgets, range, pipelineId }) {
  if (!scope.userId) fail(400, 'Sign in to save a dashboard layout.');
  const list = normalizeWidgets(widgets);
  if (!list.length) fail(400, 'Keep at least one widget on the dashboard.');
  const rk = RANGE_KEYS.includes(range) ? range : '';
  const pid = pipelineId ? await validPipelineId(scope, pipelineId) : null;
  await q(`INSERT INTO crm_dashboard_layouts (workspace_id, project_id, user_id, widgets, range_key, pipeline_id) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE widgets=VALUES(widgets), range_key=VALUES(range_key), pipeline_id=VALUES(pipeline_id), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, scope.userId, JSON.stringify(list), rk, pid]);
  return { widgets: list, range: rk, pipelineId: pid };
}
export async function resetLayout(scope) {
  if (!scope.userId) return { reset: false };
  const r = await q('DELETE FROM crm_dashboard_layouts WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]);
  return { reset: n(r.affectedRows) > 0 };
}
// Pure: the list after one edit. add appends, remove drops (never the last one), up/down swap with the neighbour.
export function editWidgets(current, action, key) {
  const list = normalizeWidgets(current);
  if (!knownKey(key)) fail(400, 'Unknown widget.');
  if (action === 'add') return list.includes(key) ? list : [...list, key];
  if (action === 'remove') {
    if (!list.includes(key)) return list;
    if (list.length === 1) fail(400, 'Keep at least one widget on the dashboard.');
    return list.filter((k) => k !== key);
  }
  if (action === 'up' || action === 'down') {
    const i = list.indexOf(key);
    if (i < 0) fail(400, 'That widget is not on the dashboard.');
    const j = action === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= list.length) return list;
    const out = list.slice(); [out[i], out[j]] = [out[j], out[i]];
    return out;
  }
  return fail(400, 'Unknown layout action.');
}

// ---------- row loaders ----------
export async function loadDeals(scope, { pipelineId = null, quick = null } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let pipe = '';
  if (pipelineId) { pipe = ' AND s.pipeline_id=?'; args.push(pipelineId); }
  if (quick?.user) { pipe += ' AND o.assignee_id=?'; args.push(quick.user); } // W7.1 quick filter: one owner
  if (quick?.source) { pipe += ' AND EXISTS (SELECT 1 FROM crm_contacts qc WHERE qc.id=o.contact_id AND qc.workspace_id=o.workspace_id AND qc.source=?)'; args.push(quick.source); } // W7.1: one lead source
  const vis = await dealVisibilitySql(scope, 'o');
  const rows = await q(`SELECT o.id, o.contact_id, o.status, o.amount_cents, o.created_at, o.closed_at, o.closed_at_source, o.assignee_id, o.stage_id, o.lost_reason_id, s.pipeline_id
    FROM crm_opportunities o LEFT JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL${pipe}${vis.sql} ORDER BY o.id LIMIT 50000`, [...args, ...vis.args]);
  return rows.map((r) => ({ id: Number(r.id), contact_id: Number(r.contact_id), status: r.status || 'open', cents: n(r.amount_cents), created: ms(r.created_at), closed: ms(r.closed_at), closedSource: r.closed_at_source || '', assignee: r.assignee_id == null ? null : Number(r.assignee_id), stage_id: Number(r.stage_id), lost: r.lost_reason_id == null ? null : Number(r.lost_reason_id), pipeline_id: r.pipeline_id == null ? null : Number(r.pipeline_id) }));
}
export async function loadContacts(scope, win, quick = null) {
  const args = [scope.workspaceId, scope.projectId, win.from]; let upper = '';
  if (win.to) { upper = ' AND created_at<=?'; args.push(win.to); }
  let qk = '';
  if (quick?.user) { qk += ' AND c.owner_id=?'; } // W7.1 quick filters
  if (quick?.source) { qk += ' AND c.source=?'; }
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
  const rows = await q(`SELECT c.id, c.source, c.created_at FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${upper.replace('created_at', 'c.created_at')}${mine.sql}${qk} ORDER BY c.id LIMIT 50000`, [...args, ...mine.args, ...(quick?.user ? [quick.user] : []), ...(quick?.source ? [quick.source] : [])]);
  return rows.map((r) => ({ id: Number(r.id), source: String(r.source || '').trim() || 'unknown', created: ms(r.created_at) }));
}
async function memberNames(scope) {
  const rows = await q('SELECT DISTINCT u.id, u.name, u.email FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE u.workspace_id=? OR m.user_id IS NOT NULL', [scope.workspaceId, scope.workspaceId]);
  return new Map(rows.map((r) => [Number(r.id), String(r.name || r.email || `User ${r.id}`)]));
}

// ---------- pure computations ----------
// The date a deal's status holds from: when it was closed for won/lost/abandoned, else when it was created.
export const statusDate = (d) => (d.status === 'open' ? d.created : (d.closed ?? d.created));
const STATUS_ORDER = ['open', 'won', 'lost', 'abandoned'];
const STATUS_LABEL = { open: 'Open', won: 'Won', lost: 'Lost', abandoned: 'Abandoned' };

export function opportunityStatus(deals, win) {
  const by = Object.fromEntries(STATUS_ORDER.map((s) => [s, { deals: 0, cents: 0 }]));
  for (const d of deals) { if (!by[d.status] || !inWin(statusDate(d), win)) continue; by[d.status].deals++; by[d.status].cents += d.cents; }
  const total = STATUS_ORDER.reduce((t, s) => t + by[s].deals, 0);
  const totalCents = STATUS_ORDER.reduce((t, s) => t + by[s].cents, 0);
  return { by, total, totalCents, rows: STATUS_ORDER.map((s) => ({ status: STATUS_LABEL[s], deals: by[s].deals, share: fmtPct(pct1(by[s].deals, total)), cents: by[s].cents, shareCents: fmtPct(pct1(by[s].cents, totalCents)) })) };
}

// The deal numbers on Key numbers when a pipeline filter is on: current open deals, and deals closed in the window.
export function dealFigures(deals, win) {
  const open = deals.filter((d) => d.status === 'open');
  const closed = deals.filter((d) => d.status !== 'open' && inWin(statusDate(d), win));
  const won = closed.filter((d) => d.status === 'won');
  return {
    open: { count: open.length, cents: open.reduce((t, d) => t + d.cents, 0) },
    won: { count: won.length, cents: won.reduce((t, d) => t + d.cents, 0), assumed: won.filter((d) => d.closedSource === 'backfill').length },
    lost: closed.length - won.length, winRate: pct1(won.length, closed.length),
  };
}

export function conversion(contacts, deals, win) {
  const withDeal = new Set(deals.map((d) => d.contact_id));
  const leads = contacts.length;
  const leadsWithOpp = contacts.filter((c) => withDeal.has(c.id)).length;
  const created = deals.filter((d) => inWin(d.created, win));
  const createdWon = created.filter((d) => d.status === 'won').length;
  const closed = deals.filter((d) => d.status !== 'open' && inWin(statusDate(d), win));
  const won = closed.filter((d) => d.status === 'won').length;
  return { leads, leadsWithOpp, leadToOpp: pct1(leadsWithOpp, leads), created: created.length, createdWon, oppToWon: pct1(createdWon, created.length), closed: closed.length, won, winRate: pct1(won, closed.length) };
}

// Contacts created in the window and how far they got. No stage history is stored, so the funnel counts what is true now
// (has an opportunity, has a won opportunity); it never infers that a deal passed through a stage.
export function funnel(contacts, deals) {
  const ids = new Set(contacts.map((c) => c.id));
  const hasDeal = new Set(); const hasWon = new Set();
  for (const d of deals) { if (!ids.has(d.contact_id)) continue; hasDeal.add(d.contact_id); if (d.status === 'won') hasWon.add(d.contact_id); }
  const steps = [['Leads', ids.size], ['With an opportunity', hasDeal.size], ['Won', hasWon.size]];
  return steps.map(([step, count], i) => ({ step, count, ofLeads: fmtPct(pct1(count, steps[0][1])), ofPrevious: i === 0 ? '—' : fmtPct(pct1(count, steps[i - 1][1])) }));
}

// stageRows: [{ pipeline, stage, position, deals, cents }] for OPEN deals (SQL does the grouping).
export function stagesDistribution(stageRows) {
  const deals = stageRows.reduce((t, r) => t + n(r.deals), 0);
  const cents = stageRows.reduce((t, r) => t + n(r.cents), 0);
  return { deals, cents, rows: stageRows.map((r) => ({ pipeline: r.pipeline, stage: r.stage, pipeline_id: r.pipeline_id == null ? null : Number(r.pipeline_id), deals: n(r.deals), cents: n(r.cents), share: fmtPct(pct1(n(r.deals), deals)) })) };
}

// taskRows: [{ assignee, due, completed, skipped }] (open tasks, plus tasks completed in the window).
export function tasksSummary(taskRows, win, now = Date.now(), names = new Map(), tz = '') {
  const t0 = dayStartMs(now, tz); const t1 = dayStartMs(t0 + DAY + 3 * 3600000, tz); // W7.1 D-A1-097: the dashboard's own day
  const agg = new Map(); const bucket = (id) => { const k = id == null ? 0 : id; if (!agg.has(k)) agg.set(k, { assignee: id == null ? 'Unassigned' : (names.get(id) || `User ${id}`), open: 0, overdue: 0, done: 0 }); return agg.get(k); };
  let open = 0; let overdue = 0; let dueToday = 0; let done = 0; let skipped = 0;
  for (const r of taskRows) {
    const b = bucket(r.assignee);
    if (r.completed == null) {
      open++; b.open++;
      if (r.due != null && r.due < now) { overdue++; b.overdue++; }
      if (r.due != null && r.due >= t0 && r.due < t1) dueToday++;
    } else if (inWin(r.completed, win)) {
      if (r.skipped != null) skipped++; else { done++; b.done++; }
    }
  }
  const rows = [...agg.values()].filter((b) => b.open || b.done).sort((a, b) => (b.open + b.done) - (a.open + a.done) || a.assignee.localeCompare(b.assignee));
  return { open, overdue, dueToday, done, skipped, rows };
}

// actionRows: [{ kind, status, due, doneAt }] for open items and items finished in the window.
export function manualActionsSummary(actionRows, win, now = Date.now()) {
  const by = {}; let open = 0; let overdue = 0; let done = 0; let skipped = 0;
  const kind = (k) => { by[k] ||= { kind: k, open: 0, overdue: 0, done: 0, skipped: 0 }; return by[k]; };
  for (const r of actionRows) {
    const b = kind(r.kind);
    if (r.status === 'open') { open++; b.open++; if (r.due != null && r.due < now) { overdue++; b.overdue++; } }
    else if (inWin(r.doneAt, win)) { if (r.status === 'skipped') { skipped++; b.skipped++; } else if (r.status === 'done') { done++; b.done++; } }
  }
  return { open, overdue, done, skipped, rows: Object.values(by).filter((b) => b.open || b.done || b.skipped).sort((a, b) => a.kind.localeCompare(b.kind)) };
}

// contacts: created in the window (id, source). deals: all non-archived deals. Per source: leads, opportunities, won, value.
export function leadSources(contacts, deals) {
  const src = new Map(contacts.map((c) => [c.id, c.source]));
  const agg = new Map(); const row = (s) => { if (!agg.has(s)) agg.set(s, { source: s, leads: 0, opportunities: 0, won: 0, cents: 0 }); return agg.get(s); };
  for (const c of contacts) row(c.source).leads++;
  for (const d of deals) { const s = src.get(d.contact_id); if (s == null) continue; const r = row(s); r.opportunities++; if (d.status === 'won') { r.won++; r.cents += d.cents; } }
  return [...agg.values()].map((r) => ({ ...r, conversion: fmtPct(pct1(r.won, r.leads)) })).sort((a, b) => b.leads - a.leads || a.source.localeCompare(b.source));
}

// Won deals closed in the window. Days to close = closed_at - created_at, only where the closing date was recorded
// (a backfilled date is a guess, so those deals count toward deal size but not toward days).
export function salesEfficiency(deals, win, now = Date.now(), names = new Map()) {
  const won = deals.filter((d) => d.status === 'won' && inWin(statusDate(d), win));
  const cycle = won.filter((d) => d.closed != null && d.closedSource !== 'backfill' && d.closed >= d.created).map((d) => (d.closed - d.created) / DAY);
  const sorted = cycle.slice().sort((a, b) => a - b);
  const median = sorted.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
  const wonCents = won.reduce((t, d) => t + d.cents, 0);
  const open = deals.filter((d) => d.status === 'open');
  const openAge = open.length ? open.reduce((t, d) => t + Math.max(0, now - d.created) / DAY, 0) / open.length : null;
  const by = new Map();
  for (const d of won) {
    const k = d.assignee == null ? 0 : d.assignee;
    if (!by.has(k)) by.set(k, { assignee: d.assignee == null ? 'Unassigned' : (names.get(d.assignee) || `User ${d.assignee}`), won: 0, cents: 0, days: [] });
    const b = by.get(k); b.won++; b.cents += d.cents;
    if (d.closed != null && d.closedSource !== 'backfill' && d.closed >= d.created) b.days.push((d.closed - d.created) / DAY);
  }
  return {
    won: won.length, wonCents, avgDeal: won.length ? Math.round(wonCents / won.length) : null,
    avgDays: cycle.length ? round1(cycle.reduce((t, v) => t + v, 0) / cycle.length) : null, medianDays: median == null ? null : round1(median),
    cycleCount: cycle.length, assumed: won.length - cycle.length,
    openCount: open.length, openAgeDays: openAge == null ? null : round1(openAge),
    rows: [...by.values()].map((b) => ({ assignee: b.assignee, won: b.won, cents: b.cents, avgDays: b.days.length ? round1(b.days.reduce((t, v) => t + v, 0) / b.days.length) : null })).sort((a, b) => b.won - a.won || a.assignee.localeCompare(b.assignee)),
  };
}

// ---------- widget view models: { kpis?, tables? } ----------
const NO_DATA = 'No data in this window.';
const col = (key, label, extra = {}) => ({ key, label, ...extra });

// ctx: { scope, win, pipelineId, hide (money hidden), deals, contacts, names, now }
export async function buildSection(key, ctx) {
  const { scope, win, pipelineId, hide, now = Date.now(), quick = null, tz = '' } = ctx;
  const cash = (c) => (hide ? 'Hidden' : money(c));
  const W = scope.workspaceId; const P = scope.projectId;
  switch (key) {
    case 'database_health': { // KW Wave 1 F1: live roll-up over the project's own contacts (health.js)
      const h = await projectHealth(scope);
      const cov = (k) => `${h.coverage[k]}%`;
      return { kpis: [
        { label: 'Average record health', value: h.contacts ? `${h.mean}%` : '—', sub: `${h.contacts} active contact${h.contacts === 1 ? '' : 's'}` },
        { label: 'With a phone', value: cov('phone'), sub: 'of contacts' },
        { label: 'With an email', value: cov('email'), sub: 'of contacts' },
      ], tables: [{ title: 'What the records have', columns: [col('field', 'Field'), col('have', 'Contacts who have it', { align: 'right' })],
        rows: HEALTH_FIELDS.map((f) => ({ field: f.label, have: cov(f.key) })),
        note: 'Scored from the contact record itself: a name, a phone, an email, an address, a recorded lead source, a tag, and a next step (an open task, a future appointment, or an open opportunity). Each contact\u2019s cached score refreshes nightly.' }] };
    }
    case 'opportunity_status': {
      const s = opportunityStatus(ctx.deals, win);
      return { kpis: [{ label: 'Opportunities', value: s.total, sub: 'by when their status was set' }], tables: [{ title: 'Opportunity status', columns: [col('status', 'Status'), col('deals', 'Opportunities', { kind: 'int' }), col('share', 'Share', { align: 'right' })], rows: s.rows.map(({ status, deals, share }) => ({ status, deals, share })), note: s.total ? 'Basis: status set in the window (closing date for won/lost/abandoned, creation date for open). Open-right-now totals are in Key numbers and Stages distribution, on the all-pipelines basis (open + won + lost + abandoned = every deal).' : NO_DATA }] };
    }
    case 'opportunity_value': {
      const s = opportunityStatus(ctx.deals, win);
      const cols = [col('status', 'Status'), col('deals', 'Opportunities', { kind: 'int' }), ...(hide ? [] : [col('value', 'Value', { align: 'right' }), col('share', 'Share of value', { align: 'right' })])];
      return { kpis: hide ? [] : [{ label: 'Opportunity value', value: money(s.totalCents), sub: 'all statuses in the window' }], tables: [{ title: 'Opportunity value', columns: cols, rows: s.rows.map((r) => (hide ? { status: r.status, deals: r.deals } : { status: r.status, deals: r.deals, cents: r.cents, value: money(r.cents), share: r.shareCents })), note: s.total ? undefined : NO_DATA }] };
    }
    case 'conversion_rate': {
      const c = conversion(ctx.contacts, ctx.deals, win);
      return { kpis: [
        { label: 'Lead to opportunity', value: fmtPct(c.leadToOpp), sub: `${c.leadsWithOpp} of ${c.leads} new contacts` },
        { label: 'Opportunity to won', value: fmtPct(c.oppToWon), sub: `${c.createdWon} of ${c.created} created in the window` },
        { label: 'Win rate (closed)', value: fmtPct(c.winRate), sub: `${c.won} won of ${c.closed} closed` },
      ] };
    }
    case 'funnel': {
      const rows = funnel(ctx.contacts, ctx.deals);
      return { tables: [{ title: 'Funnel', columns: [col('step', 'Step'), col('count', 'Contacts', { kind: 'int' }), col('ofLeads', 'Of all leads', { align: 'right' }), col('ofPrevious', 'Of previous step', { align: 'right' })], rows, note: rows[0].count ? 'Counts what is true today for contacts created in the window; no stage history is stored.' : NO_DATA }] };
    }
    case 'stages_distribution': {
      const stages = await q(`SELECT p.id AS pipeline_id, p.name AS pipeline, s.name AS stage, s.position, COUNT(o.id) AS deals, COALESCE(SUM(o.amount_cents),0) AS cents
        FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
        LEFT JOIN crm_opportunities o ON o.stage_id=s.id AND o.workspace_id=s.workspace_id AND o.archived_at IS NULL AND o.status='open'${(await dealOwnSql(scope, 'o')).sql}${quick?.user ? ' AND o.assignee_id=?' : ''}
        WHERE s.workspace_id=? AND p.project_id=?${pipelineId ? ' AND p.id=?' : ''} GROUP BY p.id, p.name, s.id, s.name, s.position ORDER BY p.id, s.position`, [...(await dealOwnSql(scope, 'o')).args, ...(quick?.user ? [quick.user] : []), W, P, ...(pipelineId ? [pipelineId] : [])]); // W1.7 D-A1-129
      const d = stagesDistribution(stages);
      // Pipelines rebuild 2026-12-20: every row links to that pipeline's board (1-click rule), and zero stages /
      // empty pipelines are hidden by default — the old page rendered 78 rows of which 61 were 0/0%/$0.
      // Basis, stated on the section: open deals right now, all pipelines (or the filtered one), matching the board.
      const linked = d.rows.map(({ cents, ...r }) => ({ ...r, board_href: r.pipeline_id ? `/crm/opportunities?project=${P}&pipeline_id=${r.pipeline_id}` : '', ...(hide ? {} : { cents, value: money(cents) }) }));
      const shown = ctx.showEmpty ? linked : linked.filter((r) => r.deals > 0);
      const hiddenCount = linked.length - shown.length;
      const note = `Basis: open opportunities right now, ${pipelineId ? 'this pipeline only' : 'all pipelines'} — the same records the board shows.${hiddenCount ? ` ${hiddenCount} empty stage${hiddenCount === 1 ? '' : 's'} hidden.` : ''}`;
      return { tables: [{ title: 'Open pipeline by stage', columns: [col('pipeline', 'Pipeline', { link: 'board_href' }), col('stage', 'Stage'), col('deals', 'Opportunities', { kind: 'int' }), col('share', 'Share', { align: 'right' }), ...(hide ? [] : [col('value', 'Value', { align: 'right' })])], rows: shown, note }] };
    }
    case 'new_contacts_by_source': {
      const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
      const rows = await q(`SELECT c.source, COUNT(*) AS n FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.archived_at IS NULL AND c.created_at>=?${win.to ? ' AND c.created_at<=?' : ''}${mine.sql}${quick?.user ? ' AND c.owner_id=?' : ''}${quick?.source ? ' AND c.source=?' : ''} GROUP BY c.source ORDER BY n DESC`, [W, P, win.from, ...(win.to ? [win.to] : []), ...mine.args, ...(quick?.user ? [quick.user] : []), ...(quick?.source ? [quick.source] : [])]);
      return { tables: [{ title: 'New contacts by how they arrived', columns: [col('source', 'Source'), col('contacts', 'Contacts', { kind: 'int' })], rows: rows.map((r) => ({ source: r.source, contacts: n(r.n) })) }] };
    }
    case 'appointments_by_status': {
      const me = await crmOwnerOnly(scope); const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129: appointments of the login, or on its contacts
      const upTo = win.to ? ' AND a.start_ms<=?' : ''; const upArgs = win.to ? [win.to.getTime()] : []; const qu = quick?.user ? ' AND a.assigned_user_id=?' : ''; const quA = quick?.user ? [quick.user] : []; // W7.1: the window's end and the owner quick filter
      const rows = me == null ? await q(`SELECT a.status, COUNT(*) AS n FROM crm_appointments a WHERE a.workspace_id=? AND a.project_id=? AND a.start_ms>=?${upTo}${qu} GROUP BY a.status`, [W, P, win.from.getTime(), ...upArgs, ...quA])
        : await q(`SELECT a.status, COUNT(*) AS n FROM crm_appointments a WHERE a.workspace_id=? AND a.project_id=? AND a.start_ms>=?${upTo}${qu} AND (a.assigned_user_id=? OR a.contact_id IN (SELECT c.id FROM crm_contacts c WHERE c.workspace_id=a.workspace_id AND c.project_id=a.project_id${mine.sql})) GROUP BY a.status`, [W, P, win.from.getTime(), ...upArgs, ...quA, me, ...mine.args]);
      const ap = Object.fromEntries(rows.map((r) => [r.status, n(r.n)]));
      return { tables: [{ title: 'Appointments by status', columns: [col('status', 'Status'), col('count', 'Appointments', { kind: 'int' })], rows: ['confirmed', 'showed', 'noshow', 'cancelled'].map((k) => ({ status: { noshow: 'No-show' }[k] || k[0].toUpperCase() + k.slice(1), count: ap[k] || 0 })) }] };
    }
    case 'tasks': {
      const meT = await crmOwnerOnly(scope); // W1.7 D-A1-129: a login limited to its own records sees its own tasks
      const rows = await q(`SELECT assignee_id, due_at, completed_at, skipped_at FROM crm_tasks WHERE workspace_id=? AND project_id=? AND (completed_at IS NULL OR completed_at>=?)${meT == null ? '' : ' AND assignee_id=?'}${quick?.user ? ' AND assignee_id=?' : ''} LIMIT 50000`, [W, P, win.from, ...(meT == null ? [] : [meT]), ...(quick?.user ? [quick.user] : [])]);
      const t = tasksSummary(rows.map((r) => ({ assignee: r.assignee_id == null ? null : Number(r.assignee_id), due: ms(r.due_at), completed: ms(r.completed_at), skipped: ms(r.skipped_at) })), win, now, ctx.names, tz);
      return { kpis: [{ label: 'Open tasks', value: t.open }, { label: 'Tasks overdue', value: t.overdue }, { label: 'Due today', value: t.dueToday }, { label: 'Tasks completed', value: t.done, sub: t.skipped ? `${t.skipped} skipped` : undefined }],
        tables: [{ title: 'Tasks by assignee', columns: [col('assignee', 'Assignee'), col('open', 'Open', { kind: 'int' }), col('overdue', 'Overdue', { kind: 'int' }), col('done', 'Completed', { kind: 'int' })], rows: t.rows, note: t.rows.length ? undefined : NO_DATA }] };
    }
    case 'manual_actions': {
      const meM = await crmOwnerOnly(scope); // W1.7 D-A1-129
      const rows = await q(`SELECT kind, status, due_at, done_at FROM crm_manual_actions WHERE workspace_id=? AND project_id=? AND (status='open' OR done_at>=?)${meM == null ? '' : ' AND assignee_id=?'}${quick?.user ? ' AND assignee_id=?' : ''} LIMIT 50000`, [W, P, win.from, ...(meM == null ? [] : [meM]), ...(quick?.user ? [quick.user] : [])]);
      const m = manualActionsSummary(rows.map((r) => ({ kind: r.kind, status: r.status, due: ms(r.due_at), doneAt: ms(r.done_at) })), win, now);
      return { kpis: [{ label: 'Manual actions open', value: m.open }, { label: 'Manual actions overdue', value: m.overdue }, { label: 'Manual actions done', value: m.done, sub: m.skipped ? `${m.skipped} skipped` : undefined }],
        tables: [{ title: 'Manual actions by type', columns: [col('kind', 'Type'), col('open', 'Open', { kind: 'int' }), col('overdue', 'Overdue', { kind: 'int' }), col('done', 'Done', { kind: 'int' }), col('skipped', 'Skipped', { kind: 'int' })], rows: m.rows, note: m.rows.length ? undefined : NO_DATA }] };
    }
    case 'goals': {
      // KW Wave 2 F6: each goal is measured over its own period, not the dashboard window.
      const rows = await crmGoals.listGoals(scope);
      const fmt = (g, v) => (g.metric === 'won_value_cents' ? (hide ? 'Hidden' : money(v)) : String(v));
      return { tables: [{ title: 'Goals', columns: [col('label', 'Goal'), col('period', 'Period'), col('target', 'Target', { align: 'right' }), col('actual', 'Actual', { align: 'right' }), col('pct', 'Done', { align: 'right' }), col('pace', 'Pace', { kind: 'chip' }), col('expected', 'Expected by now', { align: 'right' })],
        rows: rows.map((g) => ({ label: g.label, period: `${g.starts_on} to ${g.ends_on}`, target: fmt(g, g.target), actual: fmt(g, g.actual), pct: `${g.pct}%`, pace: g.pace, expected: fmt(g, g.expected) })),
        note: rows.length ? 'Pace spreads the target evenly across the period: expected by now is the elapsed share of the target.' : 'No goals set yet. Add one from Dashboards (set-goal) and it will be measured here.' }] };
    }
    case 'lead_source_report': {
      const rows = leadSources(ctx.contacts, ctx.deals);
      return { tables: [{ title: 'Lead source report', columns: [col('source', 'Source'), col('leads', 'Leads', { kind: 'int' }), col('opportunities', 'Opportunities', { kind: 'int' }), col('won', 'Won', { kind: 'int' }), col('conversion', 'Lead to won', { align: 'right' }), ...(hide ? [] : [col('value', 'Won value', { align: 'right' })])], rows: rows.map(({ cents, ...r }) => (hide ? r : { ...r, cents, value: money(cents) })), note: rows.length ? undefined : NO_DATA }] };
    }
    case 'sales_efficiency': {
      const s = salesEfficiency(ctx.deals, win, now, ctx.names);
      return { kpis: [
        ...(hide ? [] : [{ label: 'Average deal size', value: s.avgDeal == null ? '—' : money(s.avgDeal), sub: `${s.won} won in the window` }]),
        { label: 'Average days to win', value: s.avgDays == null ? '—' : s.avgDays, sub: s.cycleCount ? `median ${s.medianDays}, from ${s.cycleCount} deals${s.assumed ? `; ${s.assumed} with an assumed closing date left out` : ''}` : (s.assumed ? `${s.assumed} won deals have an assumed closing date` : 'no won deals yet') },
        { label: 'Open deal age (days)', value: s.openAgeDays == null ? '—' : s.openAgeDays, sub: `${s.openCount} open now` },
      ], tables: [{ title: 'Sales efficiency by assignee', columns: [col('assignee', 'Assignee'), col('won', 'Won', { kind: 'int' }), col('avgDays', 'Avg days to win', { align: 'right' }), ...(hide ? [] : [col('value', 'Won value', { align: 'right' })])], rows: s.rows.map(({ cents, ...r }) => (hide ? { ...r, avgDays: r.avgDays ?? '—' } : { ...r, avgDays: r.avgDays ?? '—', cents, value: money(cents) })), note: s.rows.length ? undefined : NO_DATA }] };
    }
    case 'payments_activity': return buildPaymentsSection(scope, win, { hide }); // GHL parity W7.2 D-A1-088 (flag gate is in WIDGETS)
    case 'refunds_activity': return (await import('./dash-extras.js')).buildRefundsSection(scope, win, { hide }); // lane D D-A1-088 (flag gate is in WIDGETS)
    case 'coupons_activity': return (await import('./dash-extras.js')).buildCouponsSection(scope, win, { hide });
    case 'stage_conversion': return (await import('./stage-moves.js')).buildStageConversionSection(scope, win, { pipelineId, quick }); // lane D GHL-375
    case 'ads_google': case 'ads_meta': {
      if (await crmOwnerOnly(scope) != null) return { kpis: [], tables: [], note: 'Ad numbers are not tied to your records, so they are hidden for a login limited to its own records.' }; // W7.1 GHL-023
      const sec = await (await import('./ads.js')).adSection(scope, key === 'ads_google' ? 'google' : 'meta', { hide, range: win.days <= 30 ? '30d' : '90d' });
      return sec;
    }
    default: {
      if (W71_KEYS.includes(key)) return (await buildW71(key, { ...ctx, statusDate, utmGroup: ctx.utmGroup })) || { tables: [] };
      return { tables: [] };
    }
  }
}

// Which sections need which rows; loaded once per render.
const NEEDS_DEALS = new Set(['opportunity_status', 'opportunity_value', 'conversion_rate', 'funnel', 'lead_source_report', 'sales_efficiency', 'key_numbers', 'lost_reasons']);
const NEEDS_CONTACTS = new Set(['conversion_rate', 'funnel', 'lead_source_report']);
const NEEDS_NAMES = new Set(['tasks', 'sales_efficiency']);
// Widgets whose numbers follow the window at both ends, so the period before can be computed for the trend badge (D-A1-078).
// Open-now figures (open pipeline, tasks, open deal age) are left out on purpose: they have no "period before".
export const TREND_KEYS = new Set(['opportunity_status', 'opportunity_value', 'conversion_rate', ...W71_TREND_KEYS, ...(config.crm.dashRefundsCoupons ? ['refunds_activity', 'coupons_activity'] : [])]);

// The look of a widget (D-A1-080, D-A1-096, GHL-013): theme, grid size and the chart picked for its first table.
function decorate(sec, st) {
  const out = { ...sec };
  if (st.theme) out.theme = st.theme;
  if (st.w) out.w = st.w;
  if (st.h) out.h = st.h;
  if (st.trend_good) out.trendGood = st.trend_good;
  if (st.chart && st.chart !== 'table' && sec.tables?.length) {
    const c = chartDataX(sec.tables[0], st.chart, config.crm.dashFilterBuilder); // bar and donut as before; column and line with the flag
    if (c) { out.chart = c.type === 'donut' ? { ...c, stops: donutStops(c.points) } : c; out.tables = sec.tables.slice(1); }
  }
  return out;
}
// An element is shown from its stored config; every text is escaped by the view. An embed address is built per viewer.
function elementSection(key, el, tokens) {
  const cfg = { ...el.config };
  let note;
  if (el.kind === 'embed') {
    try { cfg.src = embedSrc(cfg.url, tokens); cfg.sandbox = EMBED_SANDBOX; } catch (e) { cfg.src = ''; note = e.message; }
    delete cfg.url;
  }
  return { key, title: ELEMENT_LABEL[el.kind] || 'Element', kpis: [], tables: [], element: { id: el.id, kind: el.kind, ...cfg }, ...(note ? { note } : {}) };
}

// Builds [{ key, title, kpis, tables }] for the widgets in `keys`, skipping key_numbers (the caller builds it from the
// existing reporting module so its figures cannot drift). W7.1: `settings` (Map key -> look and filter), `elements`
// (Map key -> { id, kind, config }), `quick` (user and source filters), `tz` (the dashboard's time zone) and `tokens`.
export async function buildSections(scope, keys, { win, pipelineId = null, hide = false, now = Date.now(), quick = null, tz = '', settings = new Map(), tokens = {}, elements = new Map(), showEmpty = false } = {}) {
  const need = (set) => keys.some((k) => set.has(k));
  const deals = need(NEEDS_DEALS) ? await loadDeals(scope, { pipelineId, quick }) : [];
  const contacts = need(NEEDS_CONTACTS) ? await loadContacts(scope, win, quick) : [];
  const names = need(NEEDS_NAMES) ? await memberNames(scope) : new Map();
  const out = [];
  for (const key of keys) {
    const st = settings.get(key) || {};
    if (elementIdOfKey(key)) { const el = elements.get(key); if (el) out.push(elementSection(key, el, tokens)); continue; }
    if (widgetIdOfKey(key)) { // custom widget: a table or metric someone built (src/crm/custom-widgets.js)
      const cw = await (await import('./custom-widgets.js')).buildCustomSection(scope, key, { hide, filter: st.filter || null, tokens });
      if (cw) out.push(decorate({ key, title: cw.title, kpis: cw.kpis, tables: cw.tables, ...(cw.note ? { note: cw.note } : {}), ...(cw.formula ? { formula: true } : {}) }, st));
      continue;
    }
    if (key === 'key_numbers') { out.push(decorate({ key, title: widgetTitle(key), kpis: [], tables: [], placeholder: true }, st)); continue; }
    const base = { scope, win, pipelineId, hide, deals, contacts, names, now, quick, tz, showEmpty, utmGroup: st.utm_group };
    const sec = await buildSection(key, base);
    let kpis = sec.kpis || [];
    if (st.trend_good && st.trend_good !== 'none' && TREND_KEYS.has(key) && kpis.length) {
      const pw = previousWindow(win);
      const prev = await buildSection(key, { ...base, win: pw, contacts: NEEDS_CONTACTS.has(key) ? await loadContacts(scope, pw, quick) : contacts });
      kpis = withTrends(kpis, prev.kpis || [], st.trend_good);
    }
    out.push(decorate({ key, title: widgetTitle(key), kpis, tables: sec.tables || [], ...(sec.note ? { note: sec.note } : {}) }, st));
  }
  return { sections: out, deals };
}

// The dashboard window in the dashboard's own time zone (D-A1-097): custom days start and end at local midnight.
export function resolveWindowTz({ range, from, to } = {}, tz = '', now = Date.now()) {
  if (!tz) return resolveWindow({ range, from, to }, now);
  const w = resolveWindow({ range, from, to }, now);
  if (!w.custom) return w;
  const fromMs = DATE_ONLY.test(String(from || '')) ? zonedInstant(from, tz, false) : w.from.getTime();
  const toMs = DATE_ONLY.test(String(to || '')) ? zonedInstant(to, tz, true) : null;
  if (toMs != null && toMs < fromMs) fail(400, 'The end date is before the start date.');
  return { ...w, from: new Date(fromMs), to: toMs == null ? null : new Date(toMs) };
}
