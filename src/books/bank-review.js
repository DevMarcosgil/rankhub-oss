// src/books/bank-review.js — Books PR 4: the review queue. Every NEW bank line gets Match / Add / Exclude, each a click.
//   Nothing here runs by itself. An import only creates lines; a rule only suggests (or, with auto_add=1, calls addInTx
//   below at import, owner-only); a line reaches the ledger when a person clicks one of the actions, and every posting
//   goes through ledger.post() as an ordinary balanced [both] entry.
//   Candidates (candidatesFor) are proposals only and are re-derived from the database when one is confirmed:
//     ledger       an open ledger line on this bank's account for the same signed amount within 5 days (a deposit, a bill
//                  payment, a paid expense, a transfer, a payment that went straight to the bank, a manual entry);
//     deposit      (money in) payments still in 1050 Undeposited Funds, dated on or before the line, that add up to it.
//                  Confirming records the deposit through the EXISTING deposit code (deposits.depositInTx) in the same
//                  transaction, then links it;
//     bill, expense (money out) an unpaid job bill or company expense for exactly that amount. Confirming marks it paid
//                  from this bank (paid_at, paid_cents, paid_bank_account_id, paid_method='bank') and lets the existing
//                  posting hooks post, then links the payment entry;
//     transfer     a NEW line of another bank account for the opposite amount within 5 days. Confirming posts one transfer
//                  entry (two lines) and links both bank lines.
//   Sign convention: amount_cents = debit minus credit on the bank's ledger account (money in positive; a card charge negative).
//   One ledger line is matched to one bank line, ever (books_bank_matches UNIQUE). A line cleared in a FINISHED
//   reconciliation cannot be undone (assertNotCleared below, called by undoLine).
import { q, one } from '../db.js';
import { tx, fail, activity, idOf, str } from '../crm/store.js';
import * as ledger from './ledger.js';
import * as deposits from './deposits.js';
import * as hooks from './hooks.js';
import { writeLog } from '../field/store.js';
import { can, requirePerm } from '../field/team.js';
import { visibleJobIds, jobFilterSql, canSeeJob } from '../field/job-access.js';
import { bankAccountOf } from './bank-accounts.js';
import { BLOCKED_TARGETS } from './bank-rules.js';

const reader = { all: q, get: one };
export const WINDOW_DAYS = 5; // proposals
export const PICK_DAYS = 60; // a confirmed ledger pick may be further away than a proposal (a check that cleared late)
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const plusDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const gap = (a, b) => Math.abs(Math.round((Date.parse(`${day(a)}T12:00:00Z`) - Date.parse(`${day(b)}T12:00:00Z`)) / 86400000));
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);
const money = (c) => ledger.cents(big(c));
const KINDS = ['ledger', 'deposit', 'bill', 'expense', 'transfer'];

export async function lockLine(db, scope, id) {
  const l = await db.get('SELECT * FROM books_bank_lines WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Bank line'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Bank line not found in this book');
  return l;
}
export const needNew = (l) => { if (l.status !== 'new') fail(409, `This line is already ${l.status}. Undo it first to review it again.`); };
export async function needLive(db, scope) { if (!(await ledger.booksOn(db, scope))) fail(409, 'Start the ledger first (Books › Settings › back-fill). Bank lines post into the ledger.'); }
export function markReviewed(db, scope, line, status, kind, journalId, note = '') {
  return db.run('UPDATE books_bank_lines SET status=?, match_kind=?, journal_id=?, note=?, reviewed_by=?, reviewed_at=NOW(3) WHERE id=? AND project_id=?', [status, kind, journalId, String(note).slice(0, 255), scope.userId ?? null, line.id, scope.projectId]);
}

// ---------------------------------------------------------------- proposals
// Up to 5 subsets of at most 3 items (from the 25 nearest) whose amounts sum to target. Amounts are Numbers (cents).
function subsets(items, target, maxSize = 3) {
  const pool = items.slice(0, 25); const out = [];
  const walk = (start, picked, sum) => {
    if (out.length >= 5) return;
    if (picked.length && sum === target) { out.push([...picked]); return; }
    if (picked.length === maxSize) return;
    for (let i = start; i < pool.length; i++) { picked.push(pool[i]); walk(i + 1, picked, sum + pool[i].amount_cents); picked.pop(); }
  };
  walk(0, [], 0);
  return out;
}
// Loaded once per page so a page of 50 lines does not repeat these reads 50 times.
export async function proposalContext(db, scope, bank) {
  const under = await deposits.undeposited(scope, db);
  const others = await db.all("SELECT id, bank_account_id, posted_on, amount_cents, payee FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND status='new' AND bank_account_id<>? ORDER BY posted_on LIMIT 5000", [scope.workspaceId, scope.projectId, bank.id]);
  const names = new Map((await db.all('SELECT id, name FROM books_bank_accounts WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => [Number(r.id), r.name]));
  // Paying a bill or expense is the same change as Mark paid on A/P and the job page: it needs money.edit. An
  // assigned-only login sees bills of its own jobs only, and no company expenses (as on Open Items).
  const mayPay = await can(scope, 'money.edit');
  const jobs = mayPay ? await jobFilterSql(scope, 'a.job_id') : null;
  const restricted = mayPay ? !!(await visibleJobIds(scope)) : true;
  return { under, others, names, mayPay, jobs, restricted };
}
export async function candidatesFor(db, scope, bank, line, ctx) {
  const amt = Number(line.amount_cents); const on = day(line.posted_on); const out = [];
  const lo = plusDays(on, -WINDOW_DAYS); const hi = plusDays(on, WINDOW_DAYS);
  const led = await db.all(`SELECT jl.id AS jl_id, jl.journal_id, j.entry_date, j.memo, j.source_kind, j.source_id, jl.memo AS line_memo
    FROM books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id
    WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND jl.basis IN ('cash','both') AND j.reversal_of_id=0 AND j.locked=0
      AND (jl.debit_cents - jl.credit_cents)=? AND j.entry_date BETWEEN ? AND ?
      AND NOT EXISTS (SELECT 1 FROM books_bank_matches m WHERE m.project_id=jl.project_id AND m.journal_line_id=jl.id)
    ORDER BY ABS(DATEDIFF(j.entry_date, ?)), jl.id LIMIT 8`, [scope.workspaceId, scope.projectId, bank.account_id, amt, lo, hi, on]);
  for (const r of led) out.push({ kind: 'ledger', key: `ledger:${r.jl_id}`, label: `${r.source_kind}${Number(r.source_id) ? ` #${r.source_id}` : ''}: ${r.line_memo || r.memo || 'entry'}`.slice(0, 120), date: day(r.entry_date), amount_cents: amt, journal_id: Number(r.journal_id), note: 'Already in the books; this links it to the bank line. Posts nothing.' });
  if (amt > 0) {
    const pool = ctx.under.filter((i) => !i.date || i.date <= on).sort((a, b) => gap(a.date || on, on) - gap(b.date || on, on));
    for (const set of subsets(pool, amt)) out.push({ kind: 'deposit', key: `deposit:${set.map((i) => i.key).join(',')}`, label: `Deposit ${set.length === 1 ? '1 payment' : `${set.length} payments`}: ${set.map((i) => `${i.customer || i.memo || i.kind} ${i.date || ''}`.trim()).join('; ')}`.slice(0, 160), date: on, amount_cents: amt, note: 'Records a deposit into this bank account from Undeposited Funds.' });
  }
  if (amt < 0 && ctx.mayPay) {
    const want = -amt;
    const bills = await db.all(`SELECT a.id, a.supplier, a.invoice_no, a.invoice_date, j.job_code FROM field_ap a JOIN field_jobs j ON j.id=a.job_id
      WHERE a.workspace_id=? AND a.project_id=? AND a.kind='bill' AND a.paid_at IS NULL AND a.approval IN ('none','approved') AND a.amount_cents=? AND j.deleted_at IS NULL AND j.archived_at IS NULL${ctx.jobs.sql} ORDER BY a.invoice_date, a.id LIMIT 6`, [scope.workspaceId, scope.projectId, want, ...ctx.jobs.args]);
    for (const b of bills) out.push({ kind: 'bill', key: `bill:${b.id}`, label: `Pay job bill: ${b.supplier}${b.invoice_no ? ` ${b.invoice_no}` : ''}${b.job_code ? ` (${b.job_code})` : ''}`, date: day(b.invoice_date), amount_cents: amt, note: 'Marks the bill paid from this bank account and posts the payment.' });
    const exps = ctx.restricted ? [] : await db.all("SELECT id, supplier, invoice_no, invoice_date FROM field_company_expenses WHERE workspace_id=? AND project_id=? AND kind='bill' AND paid_at IS NULL AND approval IN ('none','approved') AND amount_cents=? ORDER BY invoice_date, id LIMIT 6", [scope.workspaceId, scope.projectId, want]);
    for (const e of exps) out.push({ kind: 'expense', key: `expense:${e.id}`, label: `Pay company expense: ${e.supplier}${e.invoice_no ? ` ${e.invoice_no}` : ''}`, date: day(e.invoice_date), amount_cents: amt, note: 'Marks the expense paid from this bank account and posts the payment.' });
  }
  for (const o of ctx.others) if (Number(o.amount_cents) === -amt && gap(o.posted_on, on) <= WINDOW_DAYS) out.push({ kind: 'transfer', key: `transfer:${o.id}`, label: `Transfer ${amt < 0 ? 'to' : 'from'} ${ctx.names.get(Number(o.bank_account_id)) || 'another account'}: ${o.payee || ''}`.slice(0, 120), date: day(o.posted_on), amount_cents: amt, note: 'Posts one transfer entry and links both bank lines.' });
  return out;
}

export async function reviewQueue(scope, input = {}, db = reader) {
  const bank = await bankAccountOf(db, scope, input.bank_account_id);
  const status = ['new', 'matched', 'added', 'excluded', 'all'].includes(input.status) ? input.status : 'new';
  const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 200); const offset = Math.max(Number(input.offset) || 0, 0);
  const counts = Object.fromEntries((await db.all('SELECT status, COUNT(*) AS n FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=? GROUP BY status', [scope.workspaceId, scope.projectId, bank.id])).map((r) => [r.status, Number(r.n)]));
  const params = [scope.workspaceId, scope.projectId, bank.id]; let where = 'l.workspace_id=? AND l.project_id=? AND l.bank_account_id=?';
  if (status !== 'all') { where += ' AND l.status=?'; params.push(status); }
  const lines = await db.all(`SELECT l.*, r.name AS rule_name, r.account_id AS rule_account_id, ra.number AS rule_number, ra.name AS rule_account_name
    FROM books_bank_lines l LEFT JOIN books_bank_rules r ON r.id=l.rule_id AND r.project_id=l.project_id LEFT JOIN books_accounts ra ON ra.id=r.account_id
    WHERE ${where} ORDER BY l.posted_on, l.id LIMIT ? OFFSET ?`, [...params, limit, offset]);
  const ctx = status === 'new' || status === 'all' ? await proposalContext(db, scope, bank) : null;
  const rows = [];
  for (const l of lines) {
    rows.push({
      id: Number(l.id), posted_on: day(l.posted_on), amount_cents: Number(l.amount_cents), payee: l.payee, memo: l.memo, status: l.status, match_kind: l.match_kind, journal_id: Number(l.journal_id) || null, note: l.note,
      rule: Number(l.rule_id) ? { id: Number(l.rule_id), name: l.rule_name || '', account_id: Number(l.rule_account_id) || null, account: l.rule_number ? `${l.rule_number} ${l.rule_account_name}` : '' } : null,
      candidates: l.status === 'new' && ctx ? await candidatesFor(db, scope, bank, l, ctx) : [],
    });
  }
  return { bank: { id: Number(bank.id), name: bank.name, kind: bank.kind, account_id: Number(bank.account_id), account_type: bank.account_type }, status, counts, rows, limit, offset, total: status === 'all' ? Object.values(counts).reduce((s, n) => s + n, 0) : (counts[status] || 0) };
}

// ---------------------------------------------------------------- linking
// jlRows: the ledger line(s) on the bank's account that settle this bank line. Their debit - credit must equal the line.
export async function link(db, scope, line, bank, jlRows, kind, status = 'matched') {
  const sum = jlRows.reduce((s, r) => s + big(r.debit_cents) - big(r.credit_cents), 0n);
  if (sum !== big(line.amount_cents)) fail(409, `Those ledger lines total ${money(sum)}, the bank line is ${money(line.amount_cents)}. They must match exactly.`);
  for (const r of jlRows) {
    try {
      await db.run('INSERT INTO books_bank_matches (workspace_id, project_id, bank_line_id, journal_line_id, amount_cents) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, line.id, r.id, (big(r.debit_cents) - big(r.credit_cents)).toString()]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') fail(409, 'One of those ledger lines is already matched to another bank line');
      throw e;
    }
  }
  await markReviewed(db, scope, line, status, kind, Number(jlRows[0].journal_id));
  if (status === 'matched') await activity(db, scope, 'books.bank.matched', Number(line.id), `${bank.name} ${day(line.posted_on)} ${money(line.amount_cents)} matched (${kind}) to entry #${jlRows[0].journal_id}`);
  return { id: Number(line.id), status, match_kind: kind, journal_id: Number(jlRows[0].journal_id) };
}
export async function lineOnBank(db, scope, journalId, accountId) {
  return db.all('SELECT id, journal_id, debit_cents, credit_cents FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=? AND account_id=? ORDER BY id', [scope.workspaceId, scope.projectId, journalId, accountId]);
}
const parts = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

export async function matchLine(scope, input, { mayOverride = false } = {}) {
  const [kind, ...restParts] = String(input.candidate || '').split(':');
  const rest = restParts.join(':');
  if (!KINDS.includes(kind)) fail(400, 'Pick one of the proposed matches');
  if (kind === 'bill' || kind === 'expense') await requirePerm(scope, 'money.edit', kind === 'bill' ? 'Paying a job bill' : 'Paying a company expense');
  return tx(async (db) => {
    const line = await lockLine(db, scope, input.line_id);
    needNew(line);
    const bank = await bankAccountOf(db, scope, line.bank_account_id, { lock: true, activeOnly: true });
    await needLive(db, scope);
    const amt = big(line.amount_cents); const on = day(line.posted_on);
    const reason = mayOverride ? String(input.override_reason || '').trim() : '';
    if (kind === 'ledger') {
      const ids = parts(rest).map((x) => idOf(x, 'Ledger line'));
      if (!ids.length || ids.length > 20) fail(400, 'Pick 1 to 20 ledger lines');
      const rows = await db.all(`SELECT jl.id, jl.journal_id, jl.debit_cents, jl.credit_cents, j.entry_date FROM books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id
        WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND jl.basis IN ('cash','both') AND j.reversal_of_id=0 AND j.locked=0 AND jl.id IN (${ids.map(() => '?').join(',')}) ORDER BY jl.id`, [scope.workspaceId, scope.projectId, bank.account_id, ...ids]);
      if (rows.length !== new Set(ids).size) fail(409, 'One of those ledger lines is not an open line of this bank account');
      if (rows.some((r) => gap(r.entry_date, on) > PICK_DAYS)) fail(409, `A ledger line is more than ${PICK_DAYS} days from the bank line`);
      return link(db, scope, line, bank, rows, 'ledger');
    }
    if (kind === 'deposit') {
      if (amt <= 0n) fail(400, 'A deposit is money in');
      const r = await deposits.depositInTx(db, scope, { bank_account_id: bank.account_id, deposit_date: on, items: parts(rest), picked: '1', memo: `Bank deposit ${line.payee || ''}`.trim().slice(0, 255), override_reason: reason }, { mayOverride });
      return link(db, scope, line, bank, await lineOnBank(db, scope, r.id, bank.account_id), 'deposit');
    }
    if (kind === 'bill' || kind === 'expense') {
      if (amt >= 0n) fail(400, 'Paying a bill is money out');
      const id = idOf(rest, kind === 'bill' ? 'Bill' : 'Expense'); const paid = (-amt).toString();
      let entryKind;
      if (kind === 'bill') {
        const b = await db.get('SELECT a.* FROM field_ap a JOIN field_jobs j ON j.id=a.job_id WHERE a.id=? AND a.workspace_id=? AND a.project_id=? AND j.deleted_at IS NULL AND j.archived_at IS NULL FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
        if (!b || !(await canSeeJob(scope, b.job_id))) fail(404, 'Bill not found'); // a job this login may not open answers like a missing one
        if (b.paid_at != null) fail(409, 'That bill is already paid');
        if (b.kind !== 'bill' || !['none', 'approved'].includes(b.approval)) fail(409, 'That bill is a credit or is waiting for approval');
        if (big(b.amount_cents) !== -amt) fail(409, `That bill is ${money(b.amount_cents)}, the bank line is ${money(-amt)}`);
        await db.run("UPDATE field_ap SET paid_at=?, paid_cents=?, paid_bank_account_id=?, paid_method='bank' WHERE id=? AND project_id=?", [on, paid, bank.account_id, b.id, scope.projectId]);
        await hooks.billPaid(db, scope, b.id);
        await writeLog(db, scope, b.job_id, 'update_job', `A/P: ${b.supplier} paid ${money(paid)} on ${on} from bank import (${bank.name})`, { source: 'app' });
        entryKind = 'bill_payment';
      } else {
        const e = await db.get('SELECT * FROM field_company_expenses WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
        if (!e || await visibleJobIds(scope)) fail(404, 'Expense not found'); // company expenses are hidden from an assigned-only login
        if (e.paid_at != null) fail(409, 'That expense is already paid');
        if (e.kind !== 'bill' || !['none', 'approved'].includes(e.approval)) fail(409, 'That expense is a credit or is waiting for approval');
        if (e.amount_cents == null || big(e.amount_cents) !== -amt) fail(409, `That expense is ${e.amount_cents == null ? 'blank' : money(e.amount_cents)}, the bank line is ${money(-amt)}`);
        await db.run("UPDATE field_company_expenses SET paid_at=?, paid_cents=?, paid_bank_account_id=?, paid_method='bank' WHERE id=? AND project_id=?", [on, paid, bank.account_id, e.id, scope.projectId]);
        await hooks.companyExpense(db, scope, e.id);
        entryKind = (await ledger.liveEntry(db, scope, 'expense_payment', id)) ? 'expense_payment' : 'expense'; // Books PR 5: paid after its invoice date
      }
      const live = await ledger.liveEntry(db, scope, entryKind, id);
      if (!live) fail(409, 'Books did not post the payment, so nothing was matched');
      return link(db, scope, line, bank, await lineOnBank(db, scope, live.id, bank.account_id), kind);
    }
    // transfer: lock both lines in id order (two users confirming the same pair from either side cannot deadlock)
    const otherId = idOf(rest, 'Other bank line');
    if (otherId === Number(line.id)) fail(400, 'A transfer is between two different bank lines');
    const [first, second] = [Number(line.id), otherId].sort((a, b) => a - b);
    await db.all('SELECT id FROM books_bank_lines WHERE id IN (?,?) AND project_id=? ORDER BY id FOR UPDATE', [first, second, scope.projectId]);
    const other = await lockLine(db, scope, otherId);
    needNew(other);
    if (Number(other.bank_account_id) === Number(line.bank_account_id)) fail(400, 'A transfer is between two different bank accounts');
    if (big(other.amount_cents) !== -amt) fail(409, 'The other line is not the same amount in the opposite direction');
    if (gap(other.posted_on, on) > WINDOW_DAYS) fail(409, `The two lines are more than ${WINDOW_DAYS} days apart`);
    const otherBank = await bankAccountOf(db, scope, other.bank_account_id, { lock: true, activeOnly: true });
    const [out, inn, outBank, inBank] = amt < 0n ? [line, other, bank, otherBank] : [other, line, otherBank, bank];
    const seq = Number((await db.get("SELECT COALESCE(MAX(source_seq), -1) + 1 AS n FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind='transfer' AND source_id=?", [scope.workspaceId, scope.projectId, out.id])).n);
    const total = -big(out.amount_cents);
    const posted = await ledger.post(db, scope, { kind: 'transfer', sourceId: Number(out.id), seq, date: day(out.posted_on) > day(inn.posted_on) ? day(out.posted_on) : day(inn.posted_on), memo: `Transfer ${outBank.name} to ${inBank.name}`.slice(0, 255), override: reason ? { reason } : null, lines: [
      { account_id: Number(inBank.account_id), debit: total, basis: 'both', memo: 'Transfer in' }, { account_id: Number(outBank.account_id), credit: total, basis: 'both', memo: 'Transfer out' }] });
    if (!posted) fail(409, 'The transfer was not posted');
    await link(db, scope, other, otherBank, await lineOnBank(db, scope, posted.id, otherBank.account_id), 'transfer');
    return link(db, scope, line, bank, await lineOnBank(db, scope, posted.id, bank.account_id), 'transfer');
  });
}

// A note on a NEW line (Bank Feed sheet, or the review page): text only, the line stays New, nothing is posted.
export async function noteLine(scope, input) {
  return tx(async (db) => {
    const line = await lockLine(db, scope, input.line_id);
    needNew(line);
    const note = str(input.note, { max: 255, label: 'Note' }) || '';
    await db.run("UPDATE books_bank_lines SET note=? WHERE id=? AND project_id=? AND status='new'", [note, line.id, scope.projectId]);
    await activity(db, scope, 'books.bank.noted', Number(line.id), `${day(line.posted_on)} ${money(line.amount_cents)} note ${note ? 'set' : 'cleared'}`);
    return { id: Number(line.id), status: 'new', note };
  });
}

export async function excludeLine(scope, input) {
  return tx(async (db) => {
    const line = await lockLine(db, scope, input.line_id);
    needNew(line);
    const reason = str(input.reason, { max: 255, label: 'Reason' });
    await markReviewed(db, scope, line, 'excluded', '', 0, reason);
    await activity(db, scope, 'books.bank.excluded', Number(line.id), `${day(line.posted_on)} ${money(line.amount_cents)} ${line.payee || ''} excluded${reason ? `: ${reason}` : ''}`);
    return { id: Number(line.id), status: 'excluded' };
  });
}

// ---------------------------------------------------------------- Add
async function target(db, scope, id, bank) {
  const a = await db.get('SELECT id, active, detail_type FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Account'), scope.workspaceId, scope.projectId]);
  if (!a) fail(400, 'That account is not in this book');
  if (!Number(a.active)) fail(409, 'That account is inactive');
  if (Number(a.id) === Number(bank.account_id)) fail(400, 'Pick the account this money belongs to, not the bank account itself');
  if (BLOCKED_TARGETS.includes(a.detail_type)) fail(400, 'Receivables, payables and undeposited funds are settled by Match (an invoice, a bill or a deposit), not by Add');
  return Number(a.id);
}
// Posts a locked NEW line as a balanced entry inside the caller's transaction: money in = Dr bank, Cr the account;
// money out = Dr the account, Cr bank; [both]. source_kind 'bank', source_id = the line, source_seq = next version.
// input.by_rule = the rule id when a rule with auto_add=1 calls this at import (match_kind 'rule').
export async function addInTx(db, scope, line, input, { mayOverride = false } = {}) {
  ledger.requireTx(db);
  needNew(line);
  const bank = await bankAccountOf(db, scope, line.bank_account_id, { lock: true, activeOnly: true });
  await needLive(db, scope);
  const acct = await target(db, scope, input.account_id, bank);
  let contact = null; let job = null;
  if (Number(input.contact_id)) { const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.contact_id, 'Customer'), scope.workspaceId, scope.projectId]); if (!c) fail(400, 'That customer is not in this book'); contact = Number(c.id); }
  if (Number(input.job_id)) { const j = await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]); if (!j) fail(400, 'That job is not in this book'); job = Number(j.id); }
  const amt = big(line.amount_cents); const abs = amt < 0n ? -amt : amt;
  const memo = (str(input.memo, { max: 255, label: 'Memo' }) || [line.payee, line.memo].filter(Boolean).join(' - ') || 'Bank line').slice(0, 255);
  const tag = { contact_id: contact, job_id: job };
  const lines = amt > 0n
    ? [{ account_id: Number(bank.account_id), debit: abs, basis: 'both', memo }, { account_id: acct, credit: abs, basis: 'both', memo, ...tag }]
    : [{ account_id: acct, debit: abs, basis: 'both', memo, ...tag }, { account_id: Number(bank.account_id), credit: abs, basis: 'both', memo }];
  const seq = Number((await db.get("SELECT COALESCE(MAX(source_seq), -1) + 1 AS n FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind='bank' AND source_id=?", [scope.workspaceId, scope.projectId, line.id])).n);
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  const posted = await ledger.post(db, scope, { kind: 'bank', sourceId: Number(line.id), seq, date: day(line.posted_on), memo, override: reason ? { reason } : null, lines });
  if (!posted) fail(409, 'The entry was not posted');
  const kind = Number(input.by_rule) ? 'rule' : 'add';
  await link(db, scope, line, bank, await lineOnBank(db, scope, posted.id, bank.account_id), kind, 'added');
  await activity(db, scope, 'books.bank.added', Number(line.id), `${bank.name} ${day(line.posted_on)} ${money(amt)} added as entry #${posted.id}${kind === 'rule' ? ` by rule #${input.by_rule}` : ''}`);
  return { id: Number(line.id), status: 'added', journal_id: posted.id };
}
export async function addLine(scope, input, opts = {}) {
  return tx(async (db) => addInTx(db, scope, await lockLine(db, scope, input.line_id), input, opts));
}

// Back to New. Excluded: nothing was posted, so only the status changes. Matched to an existing entry, a deposit, a paid
// bill or expense: only the link is removed (the entry stays and shows up as a ledger proposal again). Added by a click
// or a rule, or a transfer: the entry this lane created is reversed on its own date (ledger.reverse), and both lines of
// a transfer return to New. A FINISHED reconciliation locks the line (assertNotCleared).
export async function undoLine(scope, input, { mayOverride = false } = {}) {
  return tx(async (db) => {
    const line = await lockLine(db, scope, input.line_id);
    if (line.status === 'new') fail(409, 'This line is not reviewed yet');
    const reason = mayOverride ? String(input.override_reason || '').trim() : '';
    let reset = [Number(line.id)];
    if (['add', 'rule', 'transfer'].includes(line.match_kind)) {
      const j = await db.get('SELECT id, entry_date, source_kind, locked FROM books_journal WHERE id=? AND workspace_id=? AND project_id=? AND reversal_of_id=0', [line.journal_id, scope.workspaceId, scope.projectId]);
      const linked = await db.all('SELECT l.id FROM books_bank_lines l JOIN books_bank_matches m ON m.bank_line_id=l.id AND m.project_id=l.project_id JOIN books_journal_lines jl ON jl.id=m.journal_line_id WHERE l.project_id=? AND jl.journal_id=? ORDER BY l.id FOR UPDATE', [scope.projectId, line.journal_id]);
      reset = [...new Set([Number(line.id), ...linked.map((x) => Number(x.id))])];
      await assertNotCleared(db, scope, reset);
      if (j && (j.source_kind === 'bank' || j.source_kind === 'transfer') && !Number(j.locked)) await ledger.reverse(db, scope, j.id, { date: day(j.entry_date), memo: `Bank line #${line.id} undone`, override: reason ? { reason } : null });
    } else await assertNotCleared(db, scope, reset);
    for (const id of reset) {
      await db.run('DELETE FROM books_bank_matches WHERE project_id=? AND bank_line_id=?', [scope.projectId, id]);
      await db.run("UPDATE books_bank_lines SET status='new', match_kind='', journal_id=0, note='', reviewed_by=?, reviewed_at=NOW(3) WHERE id=? AND project_id=?", [scope.userId ?? null, id, scope.projectId]);
    }
    await activity(db, scope, 'books.bank.undone', Number(line.id), `${day(line.posted_on)} ${money(line.amount_cents)} back to New (was ${line.status}${line.match_kind ? `, ${line.match_kind}` : ''})`);
    return { id: Number(line.id), status: 'new' };
  });
}
// A bank line whose ledger line is cleared in a FINISHED reconciliation cannot be undone: that statement was signed off
// against it. Undo the reconciliation first (Books > Bank > Reconcile).
async function assertNotCleared(db, scope, lineIds) {
  for (const lineId of lineIds) {
    const ms = await db.all('SELECT journal_line_id FROM books_bank_matches WHERE project_id=? AND bank_line_id=?', [scope.projectId, lineId]);
    if (!ms.length) continue;
    const locked = await db.get(`SELECT r.statement_end_on FROM books_journal_lines jl JOIN books_reconciliations r ON r.id=jl.cleared_reconciliation_id AND r.status='finished' WHERE jl.project_id=? AND jl.id IN (${ms.map(() => '?').join(',')}) LIMIT 1`, [scope.projectId, ...ms.map((m) => m.journal_line_id)]);
    if (locked) fail(409, `This line is cleared in the reconciliation for the statement ending ${day(locked.statement_end_on)}, so it is locked. Undo that reconciliation first.`);
  }
}
