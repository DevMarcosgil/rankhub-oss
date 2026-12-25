// src/books/recurring.js — Books PR 7a: recurring bills, expenses and journals (spec "Data model" books_recurring,
// "Routes and screens" /books/recurring; recurring invoices stay on field_plans, src/field/plans.js).
//   kind bill     an unpaid bill: on a job (field_ap) when the template names one, else an unpaid company expense; due
//                 in the template's days, else the vendor's terms.
//   kind expense  a company expense paid on entry from a bank or card account.
//   kind journal  a balanced manual entry (ledger.post kind 'manual').
//   mode scheduled    posts on each date (runDue: the daily worker job, up to MAX_CATCH_UP missed dates per run).
//   mode reminder     shows as due from its date and NEVER posts by itself: only Create now (a person) makes it.
//   mode unscheduled  no rule; posts only on Create now, dated the day picked.
//   One occurrence = one transaction: claim books_recurring_runs (UNIQUE recurring_id, occurrence_on), make the record
//   through the existing writers (their hooks post through ledger.post, which refuses a closed period), advance next_on.
//   A refused occurrence rolls back whole, keeps next_on and records last_error. Editing the rule or resuming never
//   back-posts: next_on moves to the first date on or after today.
//   Transactions: txRetry (post() shares books_settings, insertAp locks the job, resolveVendor reads LOCK IN SHARE MODE:
//   MariaDB 11.8 innodb_snapshot_isolation, ER_CHECKREAD 1020). Audit: crm_activity books.recurring.*.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { txRetry, fail, str, idOf, activity } from '../crm/store.js';
import * as fstore from '../field/store.js';
import { ruleOf, occurrences, describeRule } from '../field/plans.js';
import { appsFor } from '../entitlements.js';
import { registerJob, enqueue } from '../jobs.js';
import { jobChoices } from './receipts.js';
import * as ledger from './ledger.js';
import * as vendors from './vendors.js';
import * as payables from './payables.js';
import { addDays } from './financials.js';

export const KINDS = ['bill', 'expense', 'journal'];
export const MODES = ['scheduled', 'reminder', 'unscheduled'];
export const KIND_LABELS = { bill: 'Bill', expense: 'Expense', journal: 'Journal entry' };
export const MODE_LABELS = { scheduled: 'Scheduled', reminder: 'Reminder', unscheduled: 'Unscheduled' };
export const MAX_CATCH_UP = 12;
export const RECURRING_JOB = 'books_recurring_daily';
const W = (s) => [s.workspaceId, s.projectId];
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const dollarsOf = (c) => { const n = big(c); return `${n / 100n}.${String(n % 100n).padStart(2, '0')}`; };
const today = () => fstore.businessDay().date;
function dayIn(v, label) {
  const s = String(last(v) ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) !== s) fail(400, `${label} looks like 2026-03-31`);
  return s;
}

// ---------- rules (pure) ----------
// The next occurrence strictly after `after` (or the first on/after start_on), within end_on. The rule's DTSTART is
// always start_on, so COUNT and INTERVAL count from it.
export function nextOn(r, after = null) {
  const start = day(r.start_on);
  if (!r.rrule || !start) return null;
  const from = after && addDays(after, 1) > start ? addDays(after, 1) : start;
  const to = r.end_on ? day(r.end_on) : addDays(from, 366 * 5);
  if (from > to) return null;
  const [o] = occurrences({ rule: r.rrule, start_date: start, time: '09:00' }, { from, to, limit: 1 });
  return o ? o.date : null;
}
export function datesBetween(r, from, to) {
  const start = day(r.start_on);
  if (!r.rrule || !start) return [];
  const end = r.end_on && day(r.end_on) < to ? day(r.end_on) : to;
  const lo = from > start ? from : start;
  if (lo > end) return [];
  return occurrences({ rule: r.rrule, start_date: start, time: '09:00' }, { from: lo, to: end, limit: 400 }).map((o) => o.date);
}
function ruleFor(mode, input, startOn) {
  if (mode === 'unscheduled') return '';
  const rule = ruleOf({ rrule: last(input.rrule), freq: last(input.freq), interval: last(input.interval), byday: input.byday, bymonthday: last(input.bymonthday) });
  const u = rule.toUpperCase();
  if (/FREQ=(MONTHLY|YEARLY)/.test(u) && !/BYMONTHDAY|BYDAY|BYSETPOS|BYYEARDAY/.test(u) && Number(startOn.slice(8, 10)) > 28) {
    fail(400, 'A monthly entry that starts on the 29th, 30th or 31st would skip shorter months. Start it on the 28th or earlier, or pick "last day of the month".');
  }
  return rule;
}

// ---------- templates ----------
async function templateOf(db, scope, kind, input) {
  if (kind === 'journal') {
    const lines = ledger.parseManualLines(input);
    const why = ledger.checkBalance(lines);
    if (why) fail(400, why);
    const ids = [...new Set(lines.map((l) => Number(l.account_id)))];
    const found = await db.all(`SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [...W(scope), ...ids]);
    if (found.length !== ids.length) fail(400, 'An account on this entry is not in this book');
    return { memo: str(last(input.memo), { max: 255, label: 'Memo' }), lines: lines.map((l) => ({ account_id: Number(l.account_id), debit: l.debit.toString(), credit: l.credit.toString(), basis: l.basis, memo: l.memo })) };
  }
  const amount = ledger.centsIn(last(input.amount), 'Amount');
  if (amount <= 0n) fail(400, 'Amount must be more than $0.00');
  const vendor = await vendors.resolveVendor(db, scope, { vendor_id: last(input.vendor_id), supplier: last(input.supplier) });
  if (!vendor) fail(400, 'Supplier is required');
  const acct = String(last(input.account_id) ?? '').trim();
  const t = {
    vendor_id: Number(vendor.id), supplier: vendor.name, amount_cents: amount.toString(),
    account_id: acct && acct !== '0' ? await vendors.expenseAccountOf(db, scope, acct) : 0,
    invoice_no: str(last(input.invoice_no), { max: 60, label: 'Invoice or Check #' }),
  };
  if (kind === 'bill') {
    const j = String(last(input.job_id) ?? '').trim();
    t.job_id = j && j !== '0' ? idOf(j, 'Job') : 0;
    if (t.job_id && !(await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL', [t.job_id, ...W(scope)]))) fail(404, 'Job not found');
    const dd = String(last(input.due_days) ?? '').trim();
    t.due_days = dd === '' ? null : Number(dd);
    if (t.due_days != null && (!/^\d{1,3}$/.test(dd) || t.due_days > 365)) fail(400, 'Due in (days) is 0 to 365, or blank for the vendor terms');
  } else {
    t.paid_bank_account_id = (await payables.paidBankOf(db, scope, last(input.paid_bank_account_id))) || 0;
    t.paid_method = payables.methodOf(last(input.paid_method)) || 'bank';
  }
  return t;
}
async function fieldsOf(db, scope, input, cur) {
  const kind = cur ? cur.kind : String(last(input.kind) ?? '');
  if (!KINDS.includes(kind)) fail(400, 'Type is bill, expense or journal');
  const mode = String(last(input.mode) ?? '');
  if (!MODES.includes(mode)) fail(400, 'Mode is scheduled, reminder or unscheduled');
  const name = str(last(input.name), { max: 120, min: 1, label: 'Name' });
  const start_on = mode === 'unscheduled' ? null : dayIn(input.start_on, 'Starts on');
  const end_on = mode !== 'unscheduled' && String(last(input.end_on) ?? '').trim() ? dayIn(input.end_on, 'Ends on') : null;
  if (end_on && end_on < start_on) fail(400, 'Ends on is before Starts on');
  const rrule = ruleFor(mode, input, start_on);
  const template = await templateOf(db, scope, kind, input);
  const amount_cents = kind === 'journal' ? template.lines.reduce((s, l) => s + BigInt(l.debit), 0n) : BigInt(template.amount_cents);
  return { kind, mode, name, start_on, end_on, rrule, template, amount_cents };
}
async function lockRow(db, scope, raw) {
  const r = await db.get('SELECT * FROM books_recurring WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(raw, 'Recurring entry'), ...W(scope)]);
  if (!r) fail(404, 'Recurring entry not found');
  return r;
}

export async function createRecurring(scope, input) {
  return txRetry(async (db) => {
    const f = await fieldsOf(db, scope, input, null);
    const next = f.mode === 'unscheduled' ? null : nextOn(f);
    if (f.mode !== 'unscheduled' && !next) fail(400, 'This schedule has no date on or after Starts on (check Ends on)');
    const r = await db.run('INSERT INTO books_recurring (workspace_id, project_id, name, kind, mode, rrule, start_on, next_on, end_on, template, amount_cents, created_by, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [...W(scope), f.name, f.kind, f.mode, f.rrule, f.start_on, next, f.end_on, JSON.stringify(f.template), f.amount_cents.toString(), scope.userId ?? null, scope.userId ?? null]);
    await activity(db, scope, 'books.recurring.added', r.insertId, `${f.name}: ${f.kind}, ${f.mode}${next ? `, next ${next}` : ''}`);
    return { id: Number(r.insertId), next_on: next };
  });
}
// The rule and start unchanged keep next_on (a reminder turned scheduled counts as a change: its next_on may be a
// date that passed unmade); anything else restarts on the first date on or after today and after the
// last run, so an edit never back-posts the dates that already passed.
export async function updateRecurring(scope, input, { today: now = today() } = {}) {
  return txRetry(async (db) => {
    const cur = await lockRow(db, scope, input.id);
    const f = await fieldsOf(db, scope, input, cur);
    let next = null;
    if (f.mode !== 'unscheduled') {
      const same = cur.mode !== 'unscheduled' && (cur.mode === f.mode || f.mode === 'reminder') && cur.rrule === f.rrule && day(cur.start_on) === f.start_on && day(cur.next_on);
      if (same) next = f.end_on && day(cur.next_on) > f.end_on ? null : day(cur.next_on);
      else {
        const floor = [f.start_on, now, cur.last_run_on ? addDays(day(cur.last_run_on), 1) : f.start_on].sort().pop();
        next = nextOn(f, addDays(floor, -1));
      }
    }
    await db.run("UPDATE books_recurring SET name=?, mode=?, rrule=?, start_on=?, next_on=?, end_on=?, template=?, amount_cents=?, last_error='', updated_by=? WHERE id=? AND workspace_id=? AND project_id=?",
      [f.name, f.mode, f.rrule, f.start_on, next, f.end_on, JSON.stringify(f.template), f.amount_cents.toString(), scope.userId ?? null, cur.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'books.recurring.updated', cur.id, `${f.name}: ${f.mode}${next ? `, next ${next}` : ''}`);
    return { id: Number(cur.id), next_on: next };
  });
}
// Deleting the template keeps everything it already made (bills, expenses, entries) and their run rows.
export async function deleteRecurring(scope, input) {
  return txRetry(async (db) => {
    const cur = await lockRow(db, scope, input.id);
    await db.run('DELETE FROM books_recurring WHERE id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'books.recurring.deleted', cur.id, cur.name);
    return { id: Number(cur.id) };
  });
}
export async function setActive(scope, input, active, { today: now = today() } = {}) {
  return txRetry(async (db) => {
    const cur = await lockRow(db, scope, input.id);
    let next = day(cur.next_on);
    if (active && cur.mode !== 'unscheduled' && next && next < now) next = nextOn(cur, addDays(now, -1)); // resume: no back-posting
    await db.run('UPDATE books_recurring SET active=?, next_on=?, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [active ? 1 : 0, next, scope.userId ?? null, cur.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, active ? 'books.recurring.resumed' : 'books.recurring.paused', cur.id, cur.name);
    return { id: Number(cur.id), active: !!active, next_on: next };
  });
}

// ---------- occurrences ----------
async function makeRecord(db, scope, kind, t, on, name) {
  if (kind === 'journal') {
    const p = await ledger.post(db, scope, { kind: 'manual', date: on, memo: (t.memo || name).slice(0, 255), lines: t.lines.map((l) => ({ ...l, debit: BigInt(l.debit), credit: BigInt(l.credit) })) });
    return { kind: 'journal', id: Number(p.id) };
  }
  const base = { vendor_id: t.vendor_id ? String(t.vendor_id) : '', supplier: t.supplier, amount: dollarsOf(t.amount_cents), invoice_date: on, account_id: t.account_id ? String(t.account_id) : '', invoice_no: t.invoice_no || '' };
  if (kind === 'expense') {
    const r = await fstore.insertCompanyExpense(db, scope, { ...base, paid_at: on, paid_bank_account_id: t.paid_bank_account_id ? String(t.paid_bank_account_id) : '', paid_method: t.paid_method || 'bank' });
    return { kind: 'expense', id: Number(r.id) };
  }
  const due = t.due_days == null ? '' : addDays(on, Number(t.due_days));
  if (Number(t.job_id)) {
    const r = await fstore.insertApOnJob(db, scope, Number(t.job_id), { ...base, due_date: due, said: `Recurring bill "${name}" for ${on}` });
    return { kind: 'ap', id: Number(r.id) };
  }
  const r = await fstore.insertCompanyExpense(db, scope, { ...base, due_date: due });
  return { kind: 'expense', id: Number(r.id) };
}
async function postOccurrence(db, scope, r, on) {
  if (!(await ledger.booksOn(db, scope))) fail(409, 'Start this book first (Books › Settings): recurring entries post to the ledger.');
  let claim;
  try {
    claim = await db.run('INSERT INTO books_recurring_runs (workspace_id, project_id, recurring_id, occurrence_on, created_by) VALUES (?,?,?,?,?)', [...W(scope), r.id, on, scope.userId ?? null]);
  } catch (e) {
    if (e && e.code === 'ER_DUP_ENTRY') fail(409, `"${r.name}" was already created for ${on}`);
    throw e;
  }
  const made = await makeRecord(db, scope, r.kind, JSON.parse(r.template), on, r.name);
  await db.run('UPDATE books_recurring_runs SET record_kind=?, record_id=? WHERE id=? AND workspace_id=? AND project_id=?', [made.kind, made.id, claim.insertId, scope.workspaceId, scope.projectId]);
  const next = r.mode === 'unscheduled' ? null : nextOn(r, on);
  await db.run("UPDATE books_recurring SET next_on=?, last_run_on=?, last_error='' WHERE id=? AND workspace_id=? AND project_id=?", [next, on, r.id, scope.workspaceId, scope.projectId]);
  await activity(db, scope, 'books.recurring.created', r.id, `${r.name} for ${on}: ${made.kind} #${made.id}`);
  return { id: Number(r.id), occurrence_on: on, record_kind: made.kind, record_id: made.id, next_on: next };
}
// A person pressing Create now: the next occurrence of a scheduled or reminder entry (early if it is still ahead), or an
// unscheduled entry dated the day picked (default today).
export async function createNow(scope, input, { today: now = today() } = {}) {
  return txRetry(async (db) => {
    const r = await lockRow(db, scope, input.id);
    if (!Number(r.active)) fail(409, 'This recurring entry is paused. Resume it first.');
    const on = r.mode === 'unscheduled' ? (String(last(input.on) ?? '').trim() ? dayIn(input.on, 'Date') : now) : (day(r.next_on) || fail(409, 'This recurring entry has no dates left'));
    return postOccurrence(db, scope, r, on);
  });
}
export async function skipNext(scope, input) {
  return txRetry(async (db) => {
    const r = await lockRow(db, scope, input.id);
    if (r.mode === 'unscheduled' || !day(r.next_on)) fail(409, 'This recurring entry has no next date to skip');
    const next = nextOn(r, day(r.next_on));
    await db.run("UPDATE books_recurring SET next_on=?, last_error='' WHERE id=? AND workspace_id=? AND project_id=?", [next, r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'books.recurring.skipped', r.id, `${r.name}: ${day(r.next_on)} skipped${next ? `, next ${next}` : ''}`);
    return { id: Number(r.id), next_on: next };
  });
}
// The daily run of one book: every active scheduled entry due on or before today, oldest date first, each occurrence its
// own transaction. A reminder is only counted. A refused occurrence stops that entry (its reason is kept) and the run
// goes on with the others.
export async function runDue(scope, { today: now = today() } = {}) {
  const out = { posted: 0, reminders_due: 0, errors: [] };
  const list = await q("SELECT id, mode FROM books_recurring WHERE workspace_id=? AND project_id=? AND active=1 AND mode IN ('scheduled','reminder') AND next_on IS NOT NULL AND next_on <= ? ORDER BY next_on, id", [...W(scope), now]);
  for (const x of list) {
    if (x.mode === 'reminder') { out.reminders_due++; continue; }
    for (let i = 0; i < MAX_CATCH_UP; i++) {
      try {
        const r = await txRetry(async (db) => {
          const row = await lockRow(db, scope, x.id);
          const on = day(row.next_on);
          if (!Number(row.active) || row.mode !== 'scheduled' || !on || on > now) return null;
          return postOccurrence(db, scope, row, on);
        });
        if (!r) break;
        out.posted++;
      } catch (e) {
        if (!e.crm) throw e;
        await q('UPDATE books_recurring SET last_error=? WHERE id=? AND project_id=?', [String(e.message).slice(0, 255), x.id, scope.projectId]);
        out.errors.push(`#${x.id}: ${e.message}`);
        break;
      }
    }
  }
  return out;
}
// Every started book whose workspace holds the Books app (src/books/hooks.js live() rule). userId null = the system.
export async function runAll({ today: now = today() } = {}) {
  const books = await q(`SELECT DISTINCT r.workspace_id, r.project_id FROM books_recurring r JOIN books_settings s ON s.project_id=r.project_id AND s.workspace_id=r.workspace_id
    WHERE r.active=1 AND r.mode='scheduled' AND r.next_on IS NOT NULL AND r.next_on <= ? AND s.backfill_from IS NOT NULL ORDER BY r.project_id LIMIT 5000`, [now]);
  const total = { books: 0, posted: 0, errors: 0 };
  for (const b of books) {
    if (!(await appsFor(b.workspace_id)).has('books')) continue;
    total.books++;
    const r = await runDue({ workspaceId: b.workspace_id, projectId: b.project_id, userId: null }, { today: now });
    total.posted += r.posted; total.errors += r.errors.length;
  }
  return total;
}
// Called from the worker's scheduler (src/worker.js scheduleJobs, under the scheduler lock): one run per Eastern day,
// the src/pm/charges.js enqueueChargeRun pattern.
export async function enqueueRecurringRun({ now = new Date() } = {}) {
  const key = `bkr:${fstore.businessDay(now).date}`;
  const dedupe = crypto.createHash('sha256').update(JSON.stringify([RECURRING_JOB, null, key])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE workspace_id IS NULL AND dedupe_key=? LIMIT 1', [dedupe])) return null;
  return enqueue(RECURRING_JOB, { key }, { dedupe: true });
}
registerJob(RECURRING_JOB, async () => ({ done: true, result: await runAll() }));

// ---------- reads (the page, Task 5) ----------
const statusOf = (r, now) => {
  const next = day(r.next_on);
  if (!Number(r.active)) return 'Paused';
  if (r.last_error) return `Error: ${r.last_error}`;
  if (r.mode === 'unscheduled') return 'Create when needed';
  if (!next) return 'Finished';
  return next <= now ? 'Due' : 'On';
};
function ruleParts(rule) {
  const p = Object.fromEntries(String(rule || '').split(';').filter(Boolean).map((x) => x.split('=')));
  return { freq: p.FREQ || 'MONTHLY', interval: p.INTERVAL || '1', bymonthday: p.BYMONTHDAY || '', byday: p.BYDAY || '' };
}
const rowOut = (r, now) => ({
  id: Number(r.id), name: r.name, kind: r.kind, mode: r.mode, schedule: r.mode === 'unscheduled' ? 'Not scheduled' : describeRule(r.rrule),
  start_on: day(r.start_on), next_on: day(r.next_on), end_on: day(r.end_on), amount_cents: big(r.amount_cents), last_run_on: day(r.last_run_on),
  last_error: r.last_error, active: !!Number(r.active), status: statusOf(r, now),
});
export async function listRecurring(scope, { today: now = today() } = {}) {
  const rows = (await q('SELECT * FROM books_recurring WHERE workspace_id=? AND project_id=? ORDER BY active DESC, next_on IS NULL, next_on, id LIMIT 500', W(scope))).map((r) => rowOut(r, now));
  const runs = await q('SELECT u.*, r.name FROM books_recurring_runs u LEFT JOIN books_recurring r ON r.id=u.recurring_id WHERE u.workspace_id=? AND u.project_id=? ORDER BY u.id DESC LIMIT 100', W(scope));
  return {
    rows, due_reminders: rows.filter((r) => r.mode === 'reminder' && r.status === 'Due').length, errors: rows.filter((r) => r.last_error).length,
    runs: runs.map((u) => ({ id: Number(u.id), recurring_id: Number(u.recurring_id), name: u.name || '(deleted)', occurrence_on: day(u.occurrence_on), record_kind: u.record_kind, record_id: Number(u.record_id) })),
  };
}
export async function getRecurring(scope, id) {
  const r = await one('SELECT * FROM books_recurring WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Recurring entry'), ...W(scope)]);
  if (!r) fail(404, 'Recurring entry not found');
  const t = JSON.parse(r.template);
  return { ...rowOut(r, today()), ...ruleParts(r.rrule), template: { ...t, amount: t.amount_cents != null ? dollarsOf(t.amount_cents) : '' } };
}
export async function formChoices(scope) {
  const accounts = await q('SELECT id, number, name, type, is_bank FROM books_accounts WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY number', W(scope));
  const vend = await q('SELECT id, name FROM books_vendors WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name LIMIT 500', W(scope));
  const opt = (a) => ({ id: Number(a.id), label: `${a.number} ${a.name}` });
  return { accounts: accounts.map(opt), expense_accounts: accounts.filter((a) => a.type === 'expense').map(opt), banks: accounts.filter((a) => Number(a.is_bank)).map(opt), vendors: vend.map((v) => ({ id: Number(v.id), name: v.name })), jobs: await jobChoices(scope) };
}
