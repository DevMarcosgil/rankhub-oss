// Recurring invoice schedules (GHL parity lane 6, migration 273): "make a copy of this invoice every N weeks or months".
// The template is any existing invoice of the project. Each run copies its lines (product, price, quantity, price at that
// time), its typed discount and tax rate into a NEW draft for the same customer, dated the run day, due due_days later.
// The coupon on a template is not copied. auto_issue off (the default) leaves the draft for a person to check; on, the
// draft is issued (numbered and frozen) right after it is made. Nothing is emailed or charged either way, and there is
// no auto-pay: a person records the payment as on any invoice.
// Safe to run twice: crm_invoice_schedule_runs is unique on (schedule, day) and claimed before the invoice is made. A run
// that finds several days due makes at most MAX_PER_TICK invoices (the rest wait for the next tick), and the day a month
// schedule lands on never drifts (Jan 31 -> Feb 28 -> Mar 31). The maintenance-plan invoices of src/field/plans.js are a
// separate feature and are not touched.
import { q } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity } from './store.js';
import { finalize, recompute } from './payments.js';
import { registerJob, enqueue } from '../jobs.js';
import { businessDay } from '../field/store.js';
import { SCHEDULE_UNITS, addInterval, validDate } from './pay-math.js';
import { centsOf } from './payments.js';

export const MAX_PER_TICK = 3;
export const SCHEDULE_JOB = 'crm_invoice_schedules_run';
const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const asDay = (v) => (v == null ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));

function parseInput(input, current = null) {
  const unit = SCHEDULE_UNITS.includes(input.interval_unit) ? input.interval_unit : current?.interval_unit ?? fail(400, 'Choose weeks or months');
  const count = Number(input.interval_count ?? current?.interval_count ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 52) fail(400, 'Every N must be a whole number from 1 to 52');
  const start = input.start_on ?? input.next_run_on ?? asDay(current?.next_run_on);
  if (!validDate(start)) fail(400, 'Start date must be a valid date');
  const endsRaw = input.ends_on !== undefined ? input.ends_on : asDay(current?.ends_on);
  if (endsRaw && !validDate(endsRaw)) fail(400, 'End date must be a valid date');
  if (endsRaw && endsRaw < start) fail(400, 'The end date is before the first invoice');
  let max = input.max_runs !== undefined ? input.max_runs : current?.max_runs ?? null;
  if (max === '' ) max = null;
  if (max != null) { max = Number(max); if (!Number.isInteger(max) || max < 1 || max > 1000) fail(400, 'Number of invoices is a whole number of 1 or more'); }
  const dueDays = Number(input.due_days ?? current?.due_days ?? 14);
  if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365) fail(400, 'Due days is a whole number from 0 to 365');
  // wave 2 lane 17 (315): a setup fee on the first invoice only, and auto-pay (charge the saved card when each invoice is issued; needs auto-issue)
  const setupRaw = input.setup_fee !== undefined ? input.setup_fee : null;
  const setupCents = setupRaw === null ? Number(current?.setup_fee_cents ?? 0) : (setupRaw === '' ? 0 : Number(centsOf(setupRaw, 'Setup fee')));
  const autopay = input.autopay !== undefined ? flag(input.autopay) : Number(current?.autopay ?? 0);
  const autoIssue = autopay ? 1 : (input.auto_issue !== undefined ? flag(input.auto_issue) : Number(current?.auto_issue ?? 0));
  return { unit, count, start, ends: endsRaw || null, max, dueDays, autoIssue, setupCents, setupText: input.setup_fee_text !== undefined ? str(input.setup_fee_text, { max: 120, label: 'Setup fee name' }) : String(current?.setup_fee_text ?? ''), autopay };
}
export async function listSchedules(scope) {
  return q(`SELECT s.*, c.name AS contact_name, d.number AS template_number, d.title AS template_title, d.total_cents AS template_total_cents
    FROM crm_invoice_schedules s JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    LEFT JOIN crm_documents d ON d.id=s.template_document_id AND d.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.status, s.next_run_on, s.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId]);
}
export async function createSchedule(scope, input) {
  const p = parseInput(input);
  const name = str(input.name, { max: 120, label: 'Name' });
  const r = await tx(async (db) => {
    const t = await db.get("SELECT id, contact_id, title, number FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind='invoice' AND status<>'void'", [idOf(input.template_document_id, 'Template invoice'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template invoice not found');
    const n = await db.get("SELECT COUNT(*) AS n FROM crm_invoice_schedules WHERE workspace_id=? AND project_id=? AND status<>'ended'", [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= 200) fail(400, 'Use up to 200 live schedules');
    const ins = await db.run('INSERT INTO crm_invoice_schedules (workspace_id, project_id, name, template_document_id, contact_id, interval_unit, interval_count, anchor_day, next_run_on, ends_on, max_runs, due_days, auto_issue, created_by, setup_fee_cents, setup_fee_text, autopay) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, name || t.title || 'Recurring invoice', t.id, t.contact_id, p.unit, p.count, Number(p.start.slice(8, 10)), p.start, p.ends, p.max, p.dueDays, p.autoIssue, scope.userId ?? null, p.setupCents, p.setupText, p.autopay]);
    await activity(db, scope, 'schedule.created', ins.insertId, `${name || t.title} every ${p.count} ${p.unit}${p.count > 1 ? 's' : ''} from ${p.start}`);
    return { id: ins.insertId };
  });
  await ensureScheduleJob();
  return r;
}
export async function updateSchedule(scope, input) {
  return tx(async (db) => {
    const s = await db.get('SELECT * FROM crm_invoice_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Schedule not found');
    if (s.status === 'ended') fail(409, 'This schedule has ended');
    const p = parseInput(input, s);
    const name = input.name !== undefined ? str(input.name, { max: 120, min: 1, label: 'Name' }) : s.name;
    await db.run('UPDATE crm_invoice_schedules SET name=?, interval_unit=?, interval_count=?, anchor_day=?, next_run_on=?, ends_on=?, max_runs=?, due_days=?, auto_issue=?, setup_fee_cents=?, setup_fee_text=?, autopay=? WHERE id=? AND workspace_id=? AND project_id=?',
      [name, p.unit, p.count, Number(p.start.slice(8, 10)), p.start, p.ends, p.max, p.dueDays, p.autoIssue, p.setupCents, p.setupText, p.autopay, s.id, scope.workspaceId, scope.projectId]);
    return { id: Number(s.id) };
  });
}
export async function setScheduleStatus(scope, input) {
  const status = ['active', 'paused', 'ended'].includes(input.status) ? input.status : fail(400, 'Choose active, paused or ended');
  return tx(async (db) => {
    const s = await db.get('SELECT id, status FROM crm_invoice_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Schedule not found');
    if (s.status === 'ended' && status !== 'ended') fail(409, 'An ended schedule cannot restart. Make a new one.');
    await db.run('UPDATE crm_invoice_schedules SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, `schedule.${status}`, s.id, '');
    return { id: Number(s.id), status };
  });
}

// One run: copies the template into a draft for `run_on`. Returns the new document id, or null when that day was already made.
async function makeOne(db, scope, s) {
  const runOn = asDay(s.next_run_on);
  const claim = await db.run('INSERT IGNORE INTO crm_invoice_schedule_runs (workspace_id, project_id, schedule_id, run_on) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, runOn]);
  let docId = null;
  if (claim.affectedRows) {
    const t = await db.get("SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND kind='invoice'", [s.template_document_id, scope.workspaceId, scope.projectId]);
    if (!t) fail(409, 'The template invoice is gone; end this schedule');
    const manual = BigInt(t.discount_cents || 0) - BigInt(t.coupon_discount_cents || 0);
    const due = new Date(`${runOn}T00:00:00Z`); due.setUTCDate(due.getUTCDate() + Number(s.due_days));
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, contact_id, field_job_id, source_document_id, title, currency, discount_cents, tax_rate_bp, tax_rate_id, notes, terms, public_token, created_by, issue_date, due_date)
      VALUES (?,?,'invoice',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, t.contact_id, t.field_job_id ?? null, t.id, t.title, t.currency, (manual < 0n ? 0n : manual).toString(), t.tax_rate_bp, t.tax_rate_id ?? null, t.notes, t.terms, null, scope.userId ?? null, runOn, due.toISOString().slice(0, 10)]);
    docId = r.insertId;
    await db.run(`INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, price_id, income_account_id, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, is_fee)
      SELECT workspace_id, project_id, ?, position, product_id, price_id, income_account_id, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, is_fee FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=?`, [docId, t.id, scope.workspaceId, scope.projectId]);
    if (Number(s.runs) === 0 && BigInt(s.setup_fee_cents || 0) > 0n) { // wave 2 lane 17: the setup fee rides on the first invoice only
      const pos = await db.get('SELECT COALESCE(MAX(position),-1)+1 AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [docId, scope.workspaceId]);
      await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, docId, pos.n, s.setup_fee_text || 'Setup fee', 'each', 1000, String(s.setup_fee_cents), 0, 0]);
    }
    await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]));
    await db.run('UPDATE crm_invoice_schedule_runs SET document_id=? WHERE schedule_id=? AND run_on=? AND workspace_id=?', [docId, s.id, runOn, scope.workspaceId]);
    await activity(db, scope, 'schedule.ran', s.id, `${s.name}: draft invoice #${docId} for ${runOn}`);
  }
  const runs = Number(s.runs) + (docId ? 1 : 0);
  const next = addInterval(runOn, s.interval_unit, s.interval_count, Number(s.anchor_day));
  const over = (s.max_runs != null && runs >= Number(s.max_runs)) || (asDay(s.ends_on) && next > asDay(s.ends_on));
  await db.run('UPDATE crm_invoice_schedules SET runs=?, next_run_on=?, last_document_id=COALESCE(?, last_document_id), status=? WHERE id=? AND workspace_id=? AND project_id=?',
    [runs, next, docId, over ? 'ended' : s.status, s.id, scope.workspaceId, scope.projectId]);
  return docId;
}
// Makes every invoice that is due for one schedule, at most MAX_PER_TICK. Returns the new draft ids.
export async function runSchedule(scope, scheduleId, { today = businessDay().date } = {}) {
  const made = [];
  let issueAfter = false; let autopay = false;
  for (let i = 0; i < MAX_PER_TICK; i++) {
    const done = await txRetry(async (db) => {
      const s = await db.get('SELECT * FROM crm_invoice_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(scheduleId, 'Schedule'), scope.workspaceId, scope.projectId]);
      if (!s) fail(404, 'Schedule not found');
      if (s.status !== 'active' || asDay(s.next_run_on) > today) return true;
      issueAfter = Boolean(Number(s.auto_issue)); autopay = Boolean(Number(s.autopay));
      const id = await makeOne(db, scope, s);
      if (id) made.push(id);
      return false;
    });
    if (done) break;
  }
  const issued = [];
  if (issueAfter) {
    for (const id of made) {
      try { await finalize(scope, { document_id: id }); issued.push(id); } catch { continue; /* it stays a draft for a person to check */ }
      if (autopay) { // wave 2 lane 17: charge the saved card; with no card or processor off the invoice simply stays open
        try { const { chargeSavedCard } = await import('./online-pay.js'); const { uuidFrom } = await import('./processor/index.js'); await chargeSavedCard({ ...scope, userId: null }, { documentId: id, requestKey: uuidFrom(`sched:${id}`), source: 'autopay' }); } catch { /* the invoice stays open */ }
      }
    }
  }
  return { made, issued };
}
// "Make the next one now": a person runs a schedule that is not yet due. Honors the end rules like any run.
export async function runScheduleNow(scope, input) {
  const id = idOf(input.schedule_id, 'Schedule');
  const s = await q('SELECT next_run_on FROM crm_invoice_schedules WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!s.length) fail(404, 'Schedule not found');
  return runSchedule(scope, id, { today: asDay(s[0].next_run_on) });
}
export async function runDueSchedules({ today = businessDay().date, log = () => {} } = {}) {
  const rows = await q("SELECT id, workspace_id, project_id FROM crm_invoice_schedules WHERE status='active' AND next_run_on<=? ORDER BY next_run_on, id LIMIT 2000", [today]);
  const total = { schedules: rows.length, drafts: 0, issued: 0, errors: 0 };
  for (const s of rows) {
    try {
      const r = await runSchedule({ workspaceId: s.workspace_id, projectId: s.project_id, userId: null }, s.id, { today });
      total.drafts += r.made.length; total.issued += r.issued.length;
    } catch (e) { total.errors++; log('error', `schedule ${s.id}: ${e.message}`); }
  }
  return total;
}
export async function ensureScheduleJob() {
  try { return await enqueue(SCHEDULE_JOB, { key: SCHEDULE_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(SCHEDULE_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runDueSchedules({ log });
  return { done: false, next: new Date(Date.now() + 6 * 3600000), payload: { ...job.payload, last: result } };
});
