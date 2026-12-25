// src/field/plans.js — round 13, track 4 (migration 137): maintenance plans / recurring jobs (Jobber core, Roofr #10)
// and recurring invoice drafts (GHL #30). For CPS facility maintenance and CRR roof maintenance.
//
// A plan sits on one job (the customer's property: its address and customer) and carries an RRULE (RFC 5545, parsed by
// rrule.js, BSD-3, an unmodified npm dependency). The rule is read as Eastern WALL time: DTSTART is start_date +
// visit_time with no zone, every occurrence is a wall-clock date and time, and only then is it turned into a UTC
// instant (store.fromBusinessTime). So a 09:00 weekly visit stays 09:00 across the DST change (Nov 1 2026 and March).
//
// The generator (generatePlan) fills field_plan_visits horizon_weeks ahead of today. A visit is keyed by
// (plan_id, occurrence_date) with a UNIQUE index and INSERT IGNORE: running it twice makes no duplicate, and a visit
// that was skipped, moved or done is never generated again (its row is still there). Each new visit may get a DRAFT work
// order (make_work_orders) for the plan's crew; nothing is dispatched, texted or emailed.
//
// Recurring invoices: when a money.edit login sets invoice lines and an invoice RRULE, each invoice occurrence up to
// INVOICE_LEAD_DAYS ahead gets one DRAFT crm_documents invoice (src/crm/payments.js createDocument + addLine, integer
// cents). Never issued, never sent (sending is off); a money.edit login approves a draft, and it stays a draft for the
// Payments page. Same idempotency: field_plan_invoices is UNIQUE (plan_id, occurrence_date) and claimed before the
// document is made.
//
// Who sees what: plans and visits on a job follow job access (an assigned-only crew sees only plans of its assigned
// jobs; another job's plan is a 404 like a missing one). Making or changing a plan or a visit needs jobs.edit (the tool
// guards it); invoice lines, amounts and approval need money.view / money.edit and are left out of every reply without them.
import rrulePkg from 'rrule';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, fromBusinessTime, businessDay, centsOf, money } from './store.js';
import { jobFilterSql, requireJobAccess } from './job-access.js';
import { registerJob, enqueue } from '../jobs.js';
import { WO_CANCEL_ALLOWLIST, WO_RESCHEDULE_ALLOWLIST } from './roofr-work-order-lifecycle.js';
import * as wo from './work-orders.js';
import { createDocument, addLine } from '../crm/payments.js';

const { RRule } = rrulePkg;
export const LOG_KIND = 'plan';
export const VISIT_STATUSES = ['draft', 'confirmed', 'skipped', 'done'];
export const VISIT_LABELS = { draft: 'Draft', confirmed: 'Confirmed', skipped: 'Skipped', done: 'Done' };
export const FREQS = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
export const FREQ_LABELS = { DAILY: 'Daily', WEEKLY: 'Weekly', MONTHLY: 'Monthly', YEARLY: 'Yearly' };
export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
export const MAX_HORIZON_WEEKS = 52;
export const MAX_PER_RUN = 120; // occurrences one plan may add in one run
export const INVOICE_LEAD_DAYS = 14;
export const PLAN_JOB = 'field_plans_generate';
const PLAN_JOB_KEY = 'field-plans-generate';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ---------- RRULE (pure) ----------
// Accepts a raw rule ("FREQ=WEEKLY;BYDAY=MO", with or without "RRULE:") or the page's builder fields (freq, interval,
// byday, bymonthday, count, until). Returns the normalized rule text without DTSTART ("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO").
// Refused: no FREQ, a sub-daily FREQ, DTSTART/TZID inside the rule (the plan's start date and time are the start),
// BYHOUR/BYMINUTE/BYSECOND (the plan's visit time is the time), INTERVAL over 52, COUNT over 500.
export function ruleOf(input = {}) {
  let text = typeof input === 'string' ? input : String(input.rrule ?? '').trim();
  if (!text && typeof input === 'object' && input.freq) {
    const parts = [`FREQ=${String(input.freq).toUpperCase()}`];
    if (input.interval && String(input.interval) !== '1') parts.push(`INTERVAL=${String(input.interval).trim()}`);
    const days = [].concat(input.byday || []).flatMap(d => String(d).split(',')).map(d => d.trim().toUpperCase()).filter(Boolean);
    if (days.length) parts.push(`BYDAY=${days.join(',')}`);
    if (input.bymonthday) parts.push(`BYMONTHDAY=${String(input.bymonthday).trim()}`);
    if (input.count) parts.push(`COUNT=${String(input.count).trim()}`);
    if (input.until) { if (!DAY.test(String(input.until))) fail(400, 'Ends on must be a date like 2027-06-30'); parts.push(`UNTIL=${String(input.until).replace(/-/g, '')}T235959Z`); }
    text = parts.join(';');
  }
  text = text.replace(/^RRULE:/i, '').trim();
  if (!text) fail(400, 'Repeat rule is required (for example FREQ=WEEKLY;BYDAY=MO)');
  if (text.length > 400) fail(400, 'Repeat rule is too long');
  if (/\n|DTSTART|TZID|EXDATE|RDATE/i.test(text)) fail(400, 'Put only the repeat rule here; the plan\'s start date and visit time set when it starts');
  if (/BYHOUR|BYMINUTE|BYSECOND/i.test(text)) fail(400, 'The visit time comes from the plan, not the rule (no BYHOUR/BYMINUTE)');
  let opts;
  try { opts = RRule.parseString(text); } catch (e) { fail(400, `Repeat rule is not valid: ${String(e.message).slice(0, 120)}`); }
  if (opts.freq == null || !FREQS.includes(RRule.FREQUENCIES[opts.freq])) fail(400, 'Repeat must be daily, weekly, monthly or yearly');
  if (opts.interval != null && (!Number.isInteger(opts.interval) || opts.interval < 1 || opts.interval > 52)) fail(400, 'Repeat every must be 1 to 52');
  if (opts.count != null && (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 500)) fail(400, 'Number of visits must be 1 to 500');
  let out;
  try { out = new RRule(opts).toString(); } catch (e) { fail(400, `Repeat rule is not valid: ${String(e.message).slice(0, 120)}`); }
  return out.replace(/^RRULE:/, '');
}
// "Every 2 weeks on Monday" style text for the page (rrule's own English).
export function describeRule(rule) {
  try { return new RRule(RRule.parseString(String(rule))).toText(); } catch { return String(rule || ''); }
}
export function clockOfPlan(v) {
  const s = String(v ?? '').trim() || '09:00';
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  const c = m ? `${m[1].padStart(2, '0')}:${m[2]}` : s;
  if (!CLOCK.test(c)) fail(400, 'Visit time must look like 08:30 (24-hour)');
  return c;
}
// Occurrences of `rule` starting at start_date + time (Eastern wall time) whose wall date is in [from, to] (inclusive),
// at most `limit`. Each: { date, time, start_at (UTC Date) }. Pure; DST-safe (see the header).
export function occurrences({ rule, start_date, time = '09:00' }, { from, to, limit = MAX_PER_RUN } = {}) {
  const [y, m, d] = String(start_date).split('-').map(Number);
  const [hh, mm] = String(time).split(':').map(Number);
  const opts = RRule.parseString(String(rule));
  opts.dtstart = new Date(Date.UTC(y, m - 1, d, hh, mm));
  const r = new RRule(opts);
  const after = new Date(Date.parse(`${from}T00:00:00Z`));
  const before = new Date(Date.parse(`${to}T23:59:59Z`));
  return r.between(after, before, true, (_, i) => i < limit).map(x => {
    const iso = x.toISOString();
    const date = iso.slice(0, 10); const t = iso.slice(11, 16);
    return { date, time: t, start_at: fromBusinessTime(date, t) };
  });
}

// ---------- invoice lines (pure) ----------
// [{ description, quantity, unit_price }] from the form (or unit_price_cents from JSON) -> [{ description, quantity, unit_price_cents }].
export function invoiceLinesOf(input) {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { fail(400, 'Invoice lines must be a list'); } }
  if (!Array.isArray(list)) list = [];
  const out = [];
  for (const l of list) {
    if (!l || (!String(l.description ?? '').trim() && (l.unit_price == null || l.unit_price === '') && l.unit_price_cents == null)) continue;
    const description = str(l.description, { max: 500, min: 1, label: 'Invoice line description' });
    const qty = String(l.quantity ?? '1').trim() || '1';
    if (!/^\d+(\.\d{1,3})?$/.test(qty) || Number(qty) <= 0 || Number(qty) > 100000) fail(400, 'Invoice line quantity must be a positive number');
    const cents = l.unit_price_cents != null && l.unit_price_cents !== '' ? Number(l.unit_price_cents) : centsOf(l.unit_price, 'Invoice line price');
    if (!Number.isSafeInteger(cents) || cents < 0) fail(400, 'Invoice line price is invalid');
    out.push({ description, quantity: qty, unit_price_cents: cents });
  }
  if (out.length > 20) fail(400, 'Use up to 20 invoice lines');
  return out;
}
// Half-up per line, like crm/payments totals (no tax, no discount here: the draft takes the project's tax rate).
export function linesTotalCents(lines) {
  return lines.reduce((a, l) => a + Math.round((Math.round(Number(l.quantity) * 1000) * Number(l.unit_price_cents)) / 1000), 0);
}
const parseLines = v => { if (!v) return []; try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return []; } };

// ---------- reads ----------
const PLAN_SELECT = `SELECT p.*, j.job_code, j.address, j.deleted_at AS job_deleted_at, c.name AS customer_name, cr.name AS crew_name
  FROM field_plans p JOIN field_jobs j ON j.id=p.job_id LEFT JOIN crm_contacts c ON c.id=j.contact_id LEFT JOIN field_crews cr ON cr.id=p.crew_id`;
function shapePlan(p, { moneyView = false } = {}) {
  const out = {
    id: Number(p.id), job_id: Number(p.job_id), job_code: p.job_code, address: p.address || '', customer_name: p.customer_name || '', name: p.name, rrule: p.rrule, rule_text: describeRule(p.rrule),
    start_date: fmt(p.start_date), visit_time: p.visit_time, duration_minutes: Number(p.duration_minutes), horizon_weeks: Number(p.horizon_weeks), make_work_orders: !!Number(p.make_work_orders),
    crew_id: p.crew_id == null ? null : Number(p.crew_id), crew_name: p.crew_name || '', instructions: p.instructions || '', active: !!Number(p.active), revision: Number(p.revision),
    last_generated_at: p.last_generated_at, invoicing: !!p.invoice_rrule,
  };
  if (moneyView) {
    const lines = parseLines(p.invoice_lines);
    Object.assign(out, { invoice_rrule: p.invoice_rrule || '', invoice_rule_text: p.invoice_rrule ? describeRule(p.invoice_rrule) : '', invoice_lines: lines, invoice_total_cents: linesTotalCents(lines), invoice_title: p.invoice_title || '', invoice_due_days: Number(p.invoice_due_days) });
  }
  return out;
}
function fmt(v) { if (!v) return ''; if (v instanceof Date) return v.toISOString().slice(0, 10); return String(v).slice(0, 10); }

export async function listPlans(scope, { moneyView = false, job_id = '' } = {}) {
  const only = await jobFilterSql(scope, 'p.job_id');
  const rows = await q(`${PLAN_SELECT} WHERE p.workspace_id=? AND p.project_id=?${job_id ? ' AND p.job_id=?' : ''}${only.sql} ORDER BY p.active DESC, p.name, p.id LIMIT 500`,
    [scope.workspaceId, scope.projectId, ...(job_id ? [idOf(job_id, 'Job')] : []), ...only.args]);
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const next = await q(`SELECT plan_id, MIN(start_at) AS next_at, SUM(status IN ('draft','confirmed')) AS upcoming FROM field_plan_visits WHERE plan_id IN (${ids.map(() => '?').join(',')}) AND start_at>=? AND status IN ('draft','confirmed') GROUP BY plan_id`, [...ids, new Date()]);
  const byPlan = new Map(next.map(r => [Number(r.plan_id), r]));
  return rows.map(r => ({ ...shapePlan(r, { moneyView }), next_at: byPlan.get(Number(r.id))?.next_at || null, upcoming: Number(byPlan.get(Number(r.id))?.upcoming || 0) }));
}
async function planRow(exec, scope, id, { lock = false } = {}) {
  const p = await exec.get(`${PLAN_SELECT} WHERE p.id=? AND p.workspace_id=? AND p.project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Plan'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Plan not found');
  await requireJobAccess(scope, p.job_id, 'Plan not found'); // assigned-only: another job's plan is a 404
  return p;
}
const reader = { get: one, all: q, run: q };
export async function readPlan(scope, id, { moneyView = false } = {}) {
  const p = await planRow(reader, scope, id);
  const visits = await q(`SELECT v.*, w.status AS wo_status FROM field_plan_visits v LEFT JOIN field_work_orders w ON w.id=v.work_order_id WHERE v.plan_id=? ORDER BY v.occurrence_date LIMIT 400`, [p.id]);
  const out = { ...shapePlan(p, { moneyView }), visits: visits.map(shapeVisit) };
  if (moneyView) {
    const inv = await q(`SELECT i.*, d.status AS doc_status, d.total_cents AS doc_total_cents, u.name AS approved_by_name, u.email AS approved_by_email FROM field_plan_invoices i LEFT JOIN crm_documents d ON d.id=i.document_id LEFT JOIN users u ON u.id=i.approved_by
      WHERE i.plan_id=? ORDER BY i.occurrence_date LIMIT 200`, [p.id]);
    out.invoices = inv.map(i => ({ id: Number(i.id), occurrence_date: fmt(i.occurrence_date), document_id: i.document_id == null ? null : Number(i.document_id), status: i.doc_status || 'pending', total_cents: Number(i.doc_total_cents ?? i.total_cents), approved_at: i.approved_at, approved_by: i.approved_by_name || i.approved_by_email || null }));
  }
  return out;
}
function etOf(d) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(d));
  const o = Object.fromEntries(p.filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, time: `${o.hour}:${o.minute}` };
}
function shapeVisit(v) {
  const s = etOf(v.start_at); const e = etOf(v.end_at);
  return { id: Number(v.id), plan_id: Number(v.plan_id), job_id: Number(v.job_id), occurrence_date: fmt(v.occurrence_date), start_at: new Date(v.start_at).toISOString(), end_at: new Date(v.end_at).toISOString(),
    date: s.date, time: s.time, end_time: e.time, status: v.status, status_label: VISIT_LABELS[v.status] || v.status, moved: v.moved_from != null, work_order_id: v.work_order_id == null ? null : Number(v.work_order_id), wo_status: v.wo_status || null, note: v.note || '' };
}

// ---------- writes ----------
function planFields(input, base = {}) {
  const has = k => input[k] !== undefined;
  const f = {};
  f.name = has('name') ? str(input.name, { max: 120, min: 1, label: 'Plan name' }) : base.name;
  f.rrule = has('rrule') || has('freq') ? ruleOf(input) : base.rrule;
  f.start_date = has('start_date') ? (DAY.test(String(input.start_date)) && new Date(`${input.start_date}T00:00:00Z`).toISOString().slice(0, 10) === String(input.start_date) ? String(input.start_date) : fail(400, 'Start date must be a date like 2026-10-12')) : fmt(base.start_date);
  f.visit_time = has('visit_time') ? clockOfPlan(input.visit_time) : base.visit_time;
  const int = (k, lo, hi, label, dflt) => { if (!has(k)) return base[k] ?? dflt; const n = Number(String(input[k]).trim() || dflt); if (!Number.isInteger(n) || n < lo || n > hi) fail(400, `${label} must be ${lo} to ${hi}`); return n; };
  f.duration_minutes = int('duration_minutes', 15, 1440, 'Visit length (minutes)', 120);
  f.horizon_weeks = int('horizon_weeks', 1, MAX_HORIZON_WEEKS, 'Weeks ahead', 8);
  f.make_work_orders = has('make_work_orders') ? (['1', 'on', 'true', true, 1].includes(input.make_work_orders) ? 1 : 0) : Number(base.make_work_orders || 0);
  f.instructions = has('instructions') ? str(input.instructions, { max: 5000, label: 'Instructions' }) : (base.instructions ?? '');
  if (!f.name || !f.rrule || !f.start_date) fail(400, 'Name, repeat rule and start date are required');
  return f;
}
async function crewOf(db, scope, v) {
  if (v === undefined) return undefined;
  if (v === '' || v == null) return null;
  const c = await db.get('SELECT id FROM field_crews WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, 'Crew'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Crew not found');
  return Number(c.id);
}
async function jobFor(db, scope, jobId) {
  const j = await db.get('SELECT id, job_code, contact_id, deleted_at, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Job not found');
  await requireJobAccess(scope, j.id);
  if (j.deleted_at) fail(409, 'This job is in the trash. Restore it first.');
  if (j.archived_at) fail(409, 'This job is archived.');
  return j;
}

export async function createPlan(scope, input) {
  const f = planFields(input);
  const out = await tx(async db => {
    const job = await jobFor(db, scope, input.job_id);
    const crew = (await crewOf(db, scope, input.crew_id)) ?? null;
    const r = await db.run(`INSERT INTO field_plans (workspace_id, project_id, job_id, contact_id, name, rrule, start_date, visit_time, duration_minutes, horizon_weeks, make_work_orders, crew_id, instructions, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, job.id, job.contact_id ?? null, f.name, f.rrule, f.start_date, f.visit_time, f.duration_minutes, f.horizon_weeks, f.make_work_orders, crew, f.instructions, scope.userId ?? null]);
    await writeLog(db, scope, job.id, LOG_KIND, `Maintenance plan "${f.name}" made: ${describeRule(f.rrule)} at ${f.visit_time} from ${f.start_date}`, { source: 'app' });
    await activity(db, scope, 'field.plan.created', r.insertId, f.name);
    return { id: r.insertId, job_id: Number(job.id) };
  });
  const gen = await generatePlan(scope, out.id);
  return { ...out, generated: gen };
}

// A schedule change (rule, start, time, length) drops the future visits that are still untouched drafts (not moved,
// not skipped, not done; their draft work orders are canceled) and generates again. Skipped, moved, confirmed and done
// visits are kept as they are.
export async function updatePlan(scope, input) {
  const res = await tx(async db => {
    const p = await planRow(db, scope, input.plan_id, { lock: true });
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(p.revision)) fail(409, 'This plan changed since the page loaded. Reload it and try again.');
    const f = planFields(input, p);
    const crew = await crewOf(db, scope, input.crew_id);
    const schedule = f.rrule !== p.rrule || f.start_date !== fmt(p.start_date) || f.visit_time !== p.visit_time || f.duration_minutes !== Number(p.duration_minutes);
    await db.run('UPDATE field_plans SET name=?, rrule=?, start_date=?, visit_time=?, duration_minutes=?, horizon_weeks=?, make_work_orders=?, crew_id=?, instructions=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?',
      [f.name, f.rrule, f.start_date, f.visit_time, f.duration_minutes, f.horizon_weeks, f.make_work_orders, crew === undefined ? p.crew_id : crew, f.instructions, p.id]);
    let dropped = 0;
    if (schedule) dropped = await dropUntouched(db, scope, p);
    await writeLog(db, scope, p.job_id, LOG_KIND, `Maintenance plan "${f.name}" changed${schedule ? `: ${describeRule(f.rrule)} at ${f.visit_time} from ${f.start_date} (${dropped} untouched future visit${dropped === 1 ? '' : 's'} replaced)` : ''}`, { source: 'app' });
    return { id: Number(p.id), dropped };
  });
  return { ...res, generated: await generatePlan(scope, res.id) };
}
async function dropUntouched(db, scope, p) {
  const today = businessDay().date;
  const rows = await db.all("SELECT id, work_order_id FROM field_plan_visits WHERE plan_id=? AND status='draft' AND moved_from IS NULL AND occurrence_date>=? FOR UPDATE", [p.id, today]);
  for (const r of rows) if (r.work_order_id) await db.run("UPDATE field_work_orders SET status='canceled', status_note='plan schedule changed', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND status='draft'", [r.work_order_id]);
  if (rows.length) await db.run(`DELETE FROM field_plan_visits WHERE id IN (${rows.map(() => '?').join(',')})`, rows.map(r => r.id));
  return rows.length;
}
export async function setPlanActive(scope, input, active) {
  return tx(async db => {
    const p = await planRow(db, scope, input.plan_id, { lock: true });
    let dropped = 0;
    if (!active) dropped = await dropUntouched(db, scope, p);
    await db.run('UPDATE field_plans SET active=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [active ? 1 : 0, p.id]);
    await writeLog(db, scope, p.job_id, LOG_KIND, `Maintenance plan "${p.name}" ${active ? 'resumed' : `paused (${dropped} untouched future visit${dropped === 1 ? '' : 's'} removed)`}`, { source: 'app' });
    return { id: Number(p.id), active: !!active, dropped };
  }).then(async r => (active ? { ...r, generated: await generatePlan(scope, r.id) } : r));
}

// money.edit (the tool guards it): the invoice lines, title, due days and the invoice RRULE. Blank rule = no invoicing.
export async function setPlanInvoice(scope, input) {
  const lines = invoiceLinesOf(input.invoice_lines ?? linesFromForm(input));
  const ruleText = String(input.invoice_rrule ?? '').trim() || (input.invoice_freq ? ruleOf({ freq: input.invoice_freq, interval: input.invoice_interval, bymonthday: input.invoice_bymonthday }) : '');
  const rule = ruleText ? ruleOf(ruleText) : null;
  if (rule && !lines.length) fail(400, 'Add at least one invoice line before turning on recurring invoices');
  const title = str(input.invoice_title, { max: 160, label: 'Invoice title' });
  const due = Number(String(input.invoice_due_days ?? '30').trim() || 30);
  if (!Number.isInteger(due) || due < 0 || due > 120) fail(400, 'Due days must be 0 to 120');
  const res = await tx(async db => {
    const p = await planRow(db, scope, input.plan_id, { lock: true });
    await db.run('UPDATE field_plans SET invoice_rrule=?, invoice_lines=?, invoice_title=?, invoice_due_days=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [rule, JSON.stringify(lines), title, due, p.id]);
    await writeLog(db, scope, p.job_id, LOG_KIND, rule ? `Recurring invoice drafts set on plan "${p.name}": ${describeRule(rule)} (drafts only, never sent)` : `Recurring invoice drafts turned off on plan "${p.name}"`, { source: 'app' });
    return { id: Number(p.id), invoicing: !!rule, total_cents: linesTotalCents(lines) };
  });
  return { ...res, generated: await generatePlan(scope, res.id) };
}
function linesFromForm(input) {
  const out = [];
  for (let i = 0; i < 20; i++) {
    if (input[`line_description_${i}`] === undefined) continue;
    out.push({ description: input[`line_description_${i}`], quantity: input[`line_quantity_${i}`], unit_price: input[`line_price_${i}`] });
  }
  return out;
}
export async function approveInvoice(scope, input) {
  return tx(async db => {
    const inv = await db.get('SELECT i.*, p.job_id, p.name FROM field_plan_invoices i JOIN field_plans p ON p.id=i.plan_id WHERE i.id=? AND i.workspace_id=? AND i.project_id=? FOR UPDATE', [idOf(input.invoice_id, 'Invoice draft'), scope.workspaceId, scope.projectId]);
    if (!inv) fail(404, 'Invoice draft not found');
    await requireJobAccess(scope, inv.job_id, 'Invoice draft not found');
    if (!inv.document_id) fail(409, 'This draft is still being made. Try again in a minute.');
    if (inv.approved_at) return { id: Number(inv.id), approved: true, already: true };
    await db.run('UPDATE field_plan_invoices SET approved_at=NOW(3), approved_by=? WHERE id=?', [scope.userId ?? null, inv.id]);
    await writeLog(db, scope, inv.job_id, LOG_KIND, `Recurring invoice draft for ${fmt(inv.occurrence_date)} (plan "${inv.name}") approved; it stays a draft until it is issued on Payments`, { source: 'app' });
    return { id: Number(inv.id), approved: true, document_id: Number(inv.document_id) };
  });
}

// ---------- visits ----------
async function visitRow(db, scope, id) {
  const v = await db.get('SELECT v.*, p.name AS plan_name FROM field_plan_visits v JOIN field_plans p ON p.id=v.plan_id WHERE v.id=? AND v.workspace_id=? AND v.project_id=? FOR UPDATE', [idOf(id, 'Visit'), scope.workspaceId, scope.projectId]);
  if (!v) fail(404, 'Visit not found');
  await requireJobAccess(scope, v.job_id, 'Visit not found');
  return v;
}
export async function skipVisit(scope, input) {
  return tx(async db => {
    const v = await visitRow(db, scope, input.visit_id);
    if (v.status === 'done') fail(409, 'A done visit cannot be skipped');
    if (v.status === 'skipped') return { id: Number(v.id), status: 'skipped' };
    await db.run("UPDATE field_plan_visits SET status='skipped', note=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [str(input.note, { max: 255, label: 'Reason' }), v.id]);
    if (v.work_order_id) await db.run("UPDATE field_work_orders SET status='canceled', status_note='plan visit skipped', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND status IN (?)", [v.work_order_id, scope.workspaceId, scope.projectId, v.job_id, WO_CANCEL_ALLOWLIST]);
    await writeLog(db, scope, v.job_id, LOG_KIND, `Plan visit of ${fmt(v.occurrence_date)} skipped (plan "${v.plan_name}")`, { source: 'app' });
    return { id: Number(v.id), status: 'skipped' };
  });
}
export async function restoreVisit(scope, input) {
  return tx(async db => {
    const v = await visitRow(db, scope, input.visit_id);
    if (v.status !== 'skipped') fail(409, 'Only a skipped visit can be put back');
    await db.run("UPDATE field_plan_visits SET status='draft', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [v.id]);
    if (v.work_order_id) await db.run("UPDATE field_work_orders SET status='draft', status_note='', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND status='canceled' AND status_note='plan visit skipped'", [v.work_order_id, scope.workspaceId, scope.projectId, v.job_id]);
    await writeLog(db, scope, v.job_id, LOG_KIND, `Plan visit of ${fmt(v.occurrence_date)} put back (plan "${v.plan_name}")`, { source: 'app' });
    return { id: Number(v.id), status: 'draft' };
  });
}
// Moves ONE occurrence: the visit keeps its occurrence_date key (so the generator never re-adds the original date) and
// records moved_from. Its work order moves with it.
export async function moveVisit(scope, input) {
  const date = DAY.test(String(input.date || '')) ? String(input.date) : fail(400, 'New date must be a date like 2026-11-02');
  const time = clockOfPlan(input.time);
  return tx(async db => {
    const v = await visitRow(db, scope, input.visit_id);
    if (['done', 'skipped'].includes(v.status)) fail(409, `A ${v.status} visit cannot be moved`);
    const p = await db.get('SELECT duration_minutes FROM field_plans WHERE id=?', [v.plan_id]);
    const start = fromBusinessTime(date, time); const end = new Date(start.getTime() + Number(p.duration_minutes) * 60000);
    await db.run('UPDATE field_plan_visits SET start_at=?, end_at=?, moved_from=COALESCE(moved_from, start_at), updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [start, end, v.id]);
    if (v.work_order_id) await db.run("UPDATE field_work_orders SET scheduled_start=?, scheduled_end=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND job_id=? AND status IN (?)", [start, end, v.work_order_id, scope.workspaceId, scope.projectId, v.job_id, WO_RESCHEDULE_ALLOWLIST]);
    await writeLog(db, scope, v.job_id, LOG_KIND, `Plan visit of ${fmt(v.occurrence_date)} moved to ${date} ${time} ET (plan "${v.plan_name}")`, { source: 'app' });
    return { id: Number(v.id), start_at: start.toISOString() };
  });
}
export async function setVisitStatus(scope, input) {
  const status = ['draft', 'confirmed', 'done'].includes(input.status) ? input.status : fail(400, 'Status must be draft, confirmed or done');
  return tx(async db => {
    const v = await visitRow(db, scope, input.visit_id);
    if (v.status === 'skipped') fail(409, 'Put the visit back first');
    await db.run('UPDATE field_plan_visits SET status=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [status, v.id]);
    await writeLog(db, scope, v.job_id, LOG_KIND, `Plan visit of ${fmt(v.occurrence_date)} marked ${VISIT_LABELS[status].toLowerCase()} (plan "${v.plan_name}")`, { source: 'app' });
    return { id: Number(v.id), status };
  });
}

// ---------- generator ----------
// Fills one plan: visits from max(today, start_date) to today + horizon_weeks, invoice drafts up to INVOICE_LEAD_DAYS
// ahead (never before the plan was made). Safe to run any number of times. scope.userId may be null (the worker).
export async function generatePlan(scope, planId, { today = businessDay().date } = {}) {
  const p = await one('SELECT * FROM field_plans WHERE id=? AND workspace_id=? AND project_id=?', [Number(planId), scope.workspaceId, scope.projectId]);
  const out = { visits: 0, work_orders: 0, invoices: 0, errors: [] };
  if (!p || !Number(p.active)) return out;
  const job = await one('SELECT id, contact_id, deleted_at, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [p.job_id, scope.workspaceId, scope.projectId]);
  if (!job || job.deleted_at || job.archived_at) return out;
  const sys = { workspaceId: scope.workspaceId, projectId: scope.projectId, userId: null }; // the plan was made by a jobs.edit login; its output is the system's
  const start = fmt(p.start_date);
  const from = start > today ? start : today;
  const to = addDays(today, Number(p.horizon_weeks) * 7);
  for (const o of occurrences({ rule: p.rrule, start_date: start, time: p.visit_time }, { from, to })) {
    const end = new Date(o.start_at.getTime() + Number(p.duration_minutes) * 60000);
    const r = await q('INSERT IGNORE INTO field_plan_visits (workspace_id, project_id, plan_id, job_id, occurrence_date, start_at, end_at) VALUES (?,?,?,?,?,?,?)', [p.workspace_id, p.project_id, p.id, p.job_id, o.date, o.start_at, end]);
    if (!r.affectedRows) continue; // already there: generated before, skipped, moved or done
    out.visits++;
    if (Number(p.make_work_orders)) {
      try {
        const w = await wo.createWorkOrder(sys, { job_id: p.job_id, crew_id: p.crew_id ?? '', title: `${p.name} (${o.date})`.slice(0, 160), instructions: p.instructions || '', scheduled_start: `${o.date} ${o.time}`, scheduled_end: `${etOf(end).date} ${etOf(end).time}` });
        await q('UPDATE field_plan_visits SET work_order_id=? WHERE id=? AND work_order_id IS NULL', [w.id, r.insertId]);
        out.work_orders++;
      } catch (e) { if (!e.crm) throw e; out.errors.push(`work order ${o.date}: ${e.message}`); }
    }
  }
  if (p.invoice_rrule) {
    const lines = parseLines(p.invoice_lines);
    const created = fmt(p.created_at instanceof Date ? p.created_at : new Date(p.created_at));
    const invFrom = [start, created, addDays(today, -INVOICE_LEAD_DAYS)].sort().pop();
    const invTo = addDays(today, INVOICE_LEAD_DAYS);
    if (lines.length && invFrom <= invTo) {
      for (const o of occurrences({ rule: p.invoice_rrule, start_date: start, time: '09:00' }, { from: invFrom, to: invTo, limit: 24 })) {
        const claim = await q('INSERT IGNORE INTO field_plan_invoices (workspace_id, project_id, plan_id, occurrence_date, total_cents) VALUES (?,?,?,?,?)', [p.workspace_id, p.project_id, p.id, o.date, linesTotalCents(lines)]);
        if (!claim.affectedRows) continue;
        try {
          if (!job.contact_id) fail(409, 'The job has no customer to invoice');
          const doc = await createDocument(sys, { kind: 'invoice', no_job_number: true, contact_id: job.contact_id, field_job_id: p.job_id, title: (p.invoice_title || `${p.name} (${o.date})`).slice(0, 160), issue_date: o.date, due_date: addDays(o.date, Number(p.invoice_due_days || 0)) });
          for (const l of lines) await addLine(sys, { document_id: doc.id, description: l.description, quantity: l.quantity, unit_price: (Number(l.unit_price_cents) / 100).toFixed(2), taxable: '0' });
          const d = await one('SELECT total_cents FROM crm_documents WHERE id=?', [doc.id]);
          await q('UPDATE field_plan_invoices SET document_id=?, total_cents=? WHERE plan_id=? AND occurrence_date=?', [doc.id, Number(d.total_cents), p.id, o.date]);
          await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source) VALUES (?,?,?,?,?,'app')", [p.workspace_id, p.project_id, p.job_id, LOG_KIND, `Recurring invoice draft made for ${o.date} from plan "${p.name}" (draft, not sent)`]);
          out.invoices++;
        } catch (e) {
          await q('DELETE FROM field_plan_invoices WHERE plan_id=? AND occurrence_date=? AND document_id IS NULL', [p.id, o.date]); // retried on the next run
          if (!e.crm) throw e;
          out.errors.push(`invoice ${o.date}: ${e.message}`);
        }
      }
    }
  }
  await q('UPDATE field_plans SET last_generated_at=NOW(3) WHERE id=?', [p.id]);
  return out;
}
// Every active plan of every project (the worker job), or of one project.
export async function runPlans({ today = businessDay().date, projectId = null, log = () => {} } = {}) {
  const plans = await q(`SELECT id, workspace_id, project_id FROM field_plans WHERE active=1${projectId ? ' AND project_id=?' : ''} ORDER BY id LIMIT 2000`, projectId ? [projectId] : []);
  const total = { plans: plans.length, visits: 0, work_orders: 0, invoices: 0, errors: 0 };
  for (const p of plans) {
    try {
      const r = await generatePlan({ workspaceId: p.workspace_id, projectId: p.project_id, userId: null }, p.id, { today });
      total.visits += r.visits; total.work_orders += r.work_orders; total.invoices += r.invoices; total.errors += r.errors.length;
    } catch (e) { total.errors++; log('error', `plan ${p.id}: ${e.message}`); }
  }
  return total;
}
export async function ensurePlanJob() {
  try { return await enqueue(PLAN_JOB, { key: PLAN_JOB_KEY }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(PLAN_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runPlans({ log });
  if (!result.plans) return { done: true, result: { ...result, ended: 'no active plans' } };
  return { done: false, next: new Date(Date.now() + 6 * 3600000), payload: { ...job.payload, last: result } };
});

// ---------- calendar / dispatch ----------
// Visits (not skipped) whose start is in [fromMs, toMs), on jobs this login may see, for src/field/calendar.js mergeEvents.
export async function visitsForCalendar(scope, fromMs, toMs) {
  const only = await jobFilterSql(scope, 'v.job_id');
  return q(`SELECT v.id, v.plan_id, v.job_id, v.start_at, v.end_at, v.status, v.work_order_id, v.moved_from, p.name AS plan_name, j.job_code, j.crew, cr.name AS crew_name
    FROM field_plan_visits v JOIN field_plans p ON p.id=v.plan_id JOIN field_jobs j ON j.id=v.job_id LEFT JOIN field_crews cr ON cr.id=p.crew_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.status<>'skipped' AND v.start_at>=? AND v.start_at<? AND j.deleted_at IS NULL${only.sql} ORDER BY v.start_at LIMIT 2000`,
  [scope.workspaceId, scope.projectId, new Date(fromMs), new Date(toMs), ...only.args]);
}
export const visitHref = (projectId, v) => `/field/plans?project=${projectId}&plan=${v.plan_id}#visit-${v.id}`;
export { money };
