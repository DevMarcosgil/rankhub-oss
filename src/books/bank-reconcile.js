// src/books/bank-reconcile.js — Books PR 4: reconcile one bank account to a statement (migration 225, books_reconciliations).
// Not src/books/reconcile.js, which is "Books vs Jobs".
//   cleared balance = opening balance + (lines cleared by earlier FINISHED statements) + (lines ticked now)
//   difference      = statement ending balance - cleared balance
//   in statement terms: a bank shows debit minus credit, a card the amount owed (credit minus debit).
//   Finish is possible at a difference of exactly 0, or (spec "Reconcile") after an explicit, logged adjustment by
//   books.close: one manual entry for the difference against Uncategorized Income / Expense, dated on the statement
//   end, cleared in this statement, stored as adjustment_journal_id, written to crm_activity.
//   Ticking writes books_journal_lines.cleared_reconciliation_id, the only column of a posted line that ever changes
//   (no amount, account, basis or date). A FINISHED statement locks its lines: ledger.reverse() refuses an entry with a
//   cleared line and bank-review.js refuses to undo a bank line that settled one. Only the newest finished statement of
//   an account can be undone (books.close): it frees the lines and reverses the adjustment entry.
//   The statement date bounds the ticks: a line dated after the statement end cannot be cleared by it.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf, str } from '../crm/store.js';
import * as ledger from './ledger.js';
import { parseAmountCents, parseDateStr, BankParseError } from './bank-parse.js';
import { bankAccountOf, statementSign } from './bank-accounts.js';

const reader = { all: q, get: one };
const big = (v) => BigInt(String(v ?? 0).split('.')[0]);
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const BASIS = "jl.basis IN ('cash','both')";

async function recOf(db, scope, id, { lock = false } = {}) {
  const r = await db.get(`SELECT * FROM books_reconciliations WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Reconciliation'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Reconciliation not found in this book');
  return r;
}
// Net (debit - credit) of the lines cleared by finished statements of this bank account, and by one open one.
async function clearedNet(db, scope, bank, recId) {
  const prior = await db.get(`SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) AS n FROM books_journal_lines jl JOIN books_reconciliations r ON r.id=jl.cleared_reconciliation_id
    WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND r.status='finished' AND r.bank_account_id=?`, [scope.workspaceId, scope.projectId, bank.account_id, bank.id]);
  const now = recId ? await db.get('SELECT COALESCE(SUM(jl.debit_cents - jl.credit_cents), 0) AS n, COUNT(*) AS c FROM books_journal_lines jl WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND jl.cleared_reconciliation_id=?', [scope.workspaceId, scope.projectId, bank.account_id, recId]) : { n: 0, c: 0 };
  return { prior: big(prior.n), now: big(now.n), count: Number(now.c || 0) };
}
function figures(bank, rec, net) {
  const sign = statementSign(bank.account_type);
  const cleared = big(bank.opening_balance_cents) + sign * (net.prior + net.now);
  return { cleared, difference: big(rec.ending_balance_cents) - cleared };
}
async function refreshRec(db, scope, bank, rec) {
  const net = await clearedNet(db, scope, bank, rec.id);
  const f = figures(bank, rec, net);
  await db.run('UPDATE books_reconciliations SET cleared_cents=?, difference_cents=? WHERE id=? AND project_id=?', [f.cleared.toString(), f.difference.toString(), rec.id, scope.projectId]);
  return { ...f, count: net.count };
}
function statementInput(input) {
  const raw = String(input.statement_end_on ?? '').trim();
  if (!raw) fail(400, 'Statement ending date is required');
  let end; let ending;
  try { end = parseDateStr(raw, 'ymd'); } catch (e) { if (e instanceof BankParseError) fail(400, `Statement ending date: ${e.message}`); throw e; }
  try { ending = parseAmountCents(input.ending_balance); } catch (e) { if (e instanceof BankParseError) fail(400, `Ending balance: ${e.message}`); throw e; }
  return { end, ending };
}

export async function startReconciliation(scope, input, { requireNew = false } = {}) {
  const { end, ending } = statementInput(input);
  return tx(async (db) => {
    const bank = await bankAccountOf(db, scope, input.bank_account_id, { lock: true, activeOnly: true });
    const open = await db.get("SELECT * FROM books_reconciliations WHERE project_id=? AND bank_account_id=? AND status='open' ORDER BY id DESC LIMIT 1 FOR UPDATE", [scope.projectId, bank.id]);
    const last = await db.get("SELECT MAX(statement_end_on) AS d FROM books_reconciliations WHERE project_id=? AND bank_account_id=? AND status='finished'", [scope.projectId, bank.id]);
    if (last?.d && end <= day(last.d)) fail(409, `The last finished statement ended ${day(last.d)}. Reconcile a later statement, or undo that one first.`);
    if (open && requireNew) fail(409, 'A statement is already open. Continue it in Books.');
    if (open) {
      // changing the date or balance of an open reconciliation: ticks dated after the new end are released
      await db.run('UPDATE books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id SET jl.cleared_reconciliation_id=NULL WHERE jl.project_id=? AND jl.cleared_reconciliation_id=? AND j.entry_date>?', [scope.projectId, open.id, end]);
      await db.run('UPDATE books_reconciliations SET statement_end_on=?, ending_balance_cents=? WHERE id=? AND project_id=?', [end, ending.toString(), open.id, scope.projectId]);
      await refreshRec(db, scope, bank, { ...open, ending_balance_cents: ending.toString() });
      return { id: Number(open.id), resumed: true };
    }
    const r = await db.run('INSERT INTO books_reconciliations (workspace_id, project_id, bank_account_id, statement_end_on, ending_balance_cents, started_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, bank.id, end, ending.toString(), scope.userId ?? null]);
    await refreshRec(db, scope, bank, { id: Number(r.insertId), ending_balance_cents: ending.toString() });
    await activity(db, scope, 'books.reconcile.started', Number(r.insertId), `${bank.name} statement ending ${end}, balance ${ledger.cents(ending)}`);
    return { id: Number(r.insertId), resumed: false };
  });
}

// What the Reconcile page shows: the open (or a chosen) reconciliation and every uncleared line up to the statement date.
export async function reconcileView(scope, input, db = reader) {
  const bank = await bankAccountOf(db, scope, input.bank_account_id);
  const rec = input.reconciliation_id
    ? await recOf(db, scope, input.reconciliation_id)
    : await db.get("SELECT * FROM books_reconciliations WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND status='open' ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, bank.id]);
  if (rec && Number(rec.bank_account_id) !== Number(bank.id)) fail(404, 'Reconciliation not found in this book');
  const history = (await db.all("SELECT id, statement_end_on, ending_balance_cents, cleared_cents, difference_cents, status, adjustment_journal_id, finished_at FROM books_reconciliations WHERE workspace_id=? AND project_id=? AND bank_account_id=? ORDER BY statement_end_on DESC, id DESC LIMIT 24", [scope.workspaceId, scope.projectId, bank.id]))
    .map((r) => ({ id: Number(r.id), statement_end_on: day(r.statement_end_on), ending_balance_cents: Number(r.ending_balance_cents), cleared_cents: Number(r.cleared_cents), difference_cents: Number(r.difference_cents), status: r.status, adjustment_journal_id: Number(r.adjustment_journal_id) || 0, finished_at: r.finished_at }));
  const newest = history.find((h) => h.status === 'finished');
  const base = { bank: { id: Number(bank.id), name: bank.name, kind: bank.kind, account_id: Number(bank.account_id), account_type: bank.account_type, opening_balance_cents: Number(bank.opening_balance_cents), opening_on: day(bank.opening_on) }, history, can_undo_id: newest ? newest.id : null };
  if (!rec) return { ...base, rec: null, lines: [], unreviewed_bank_lines: 0 };
  const sign = statementSign(bank.account_type);
  const net = await clearedNet(db, scope, bank, rec.status === 'open' ? rec.id : 0);
  const f = rec.status === 'open' ? figures(bank, rec, net) : { cleared: big(rec.cleared_cents), difference: big(rec.difference_cents) };
  const rows = rec.status === 'open' ? await db.all(`SELECT jl.id, jl.journal_id, jl.debit_cents, jl.credit_cents, jl.cleared_reconciliation_id, j.entry_date, j.memo, j.source_kind, j.source_id, j.reversal_of_id, jl.memo AS line_memo,
      (SELECT b.payee FROM books_bank_matches m JOIN books_bank_lines b ON b.id=m.bank_line_id WHERE m.project_id=jl.project_id AND m.journal_line_id=jl.id LIMIT 1) AS bank_payee,
      (SELECT COUNT(*) FROM books_bank_matches m WHERE m.project_id=jl.project_id AND m.journal_line_id=jl.id) AS matched
    FROM books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id
    WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND ${BASIS} AND (jl.cleared_reconciliation_id IS NULL OR jl.cleared_reconciliation_id=?) AND j.entry_date<=?
    ORDER BY j.entry_date, jl.id LIMIT 2000`, [scope.workspaceId, scope.projectId, bank.account_id, rec.id, day(rec.statement_end_on)]) : [];
  const unreviewed = await db.get("SELECT COUNT(*) AS n FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND status='new' AND posted_on<=?", [scope.workspaceId, scope.projectId, bank.id, day(rec.statement_end_on)]);
  return {
    ...base,
    rec: { id: Number(rec.id), status: rec.status, statement_end_on: day(rec.statement_end_on), ending_balance_cents: Number(rec.ending_balance_cents), cleared_cents: Number(f.cleared), difference_cents: Number(f.difference), ticked: net.count, balanced: f.difference === 0n, adjustment_journal_id: Number(rec.adjustment_journal_id) || 0 },
    unreviewed_bank_lines: Number(unreviewed.n),
    lines: rows.map((r) => ({
      id: Number(r.id), journal_id: Number(r.journal_id), date: day(r.entry_date), memo: r.line_memo || r.memo || '', source: `${r.source_kind}${Number(r.source_id) ? ` #${r.source_id}` : ''}${Number(r.reversal_of_id) ? ' (reversal)' : ''}`,
      amount_cents: Number(sign * (big(r.debit_cents) - big(r.credit_cents))), ticked: Number(r.cleared_reconciliation_id) === Number(rec.id), bank_payee: r.bank_payee || '', matched: Number(r.matched) > 0,
    })),
  };
}

const idList = (v) => [...new Set([].concat(v ?? []).flatMap((x) => String(x).split(',')).map((x) => x.trim()).filter(Boolean).map((x) => idOf(x, 'Ledger line')))];
// tick: the ids to clear. listed: the ids the page showed (unticked ones among them are released). Without listed, tick
// is the whole set. Everything is re-validated against the database.
export async function setTicks(scope, input) {
  return tx(async (db) => {
    const rec = await recOf(db, scope, input.reconciliation_id, { lock: true });
    if (rec.status !== 'open') fail(409, 'This reconciliation is not open');
    const bank = await bankAccountOf(db, scope, rec.bank_account_id, { lock: true });
    const end = day(rec.statement_end_on);
    const want = idList(input.tick);
    const listed = input.listed === undefined ? null : idList(input.listed);
    if (want.length) {
      const ok = await db.all(`SELECT jl.id, j.entry_date FROM books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id WHERE jl.workspace_id=? AND jl.project_id=? AND jl.account_id=? AND ${BASIS}
        AND (jl.cleared_reconciliation_id IS NULL OR jl.cleared_reconciliation_id=?) AND jl.id IN (${want.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, bank.account_id, rec.id, ...want]);
      const late = ok.find((r) => day(r.entry_date) > end);
      if (late) fail(409, `A line is dated after ${end}, the statement end, so this statement cannot clear it`);
      if (ok.length !== want.length) fail(409, 'Some of those lines cannot be cleared here: not on this account, or already cleared by another statement');
    }
    const release = listed ? listed.filter((id) => !want.includes(id)) : null;
    if (release === null) await db.run('UPDATE books_journal_lines SET cleared_reconciliation_id=NULL WHERE project_id=? AND cleared_reconciliation_id=? AND account_id=?', [scope.projectId, rec.id, bank.account_id]);
    else if (release.length) await db.run(`UPDATE books_journal_lines SET cleared_reconciliation_id=NULL WHERE project_id=? AND cleared_reconciliation_id=? AND account_id=? AND id IN (${release.map(() => '?').join(',')})`, [scope.projectId, rec.id, bank.account_id, ...release]);
    if (want.length) await db.run(`UPDATE books_journal_lines SET cleared_reconciliation_id=? WHERE project_id=? AND account_id=? AND (cleared_reconciliation_id IS NULL OR cleared_reconciliation_id=?) AND id IN (${want.map(() => '?').join(',')})`, [rec.id, scope.projectId, bank.account_id, rec.id, ...want]);
    const f = await refreshRec(db, scope, bank, rec);
    return { id: Number(rec.id), ticked: f.count, cleared_cents: Number(f.cleared), difference_cents: Number(f.difference) };
  });
}

// A posting dated on or before the closing date (the adjustment, or its reversal on Undo) needs a closed-period reason,
// which only books.close may give (mayOverride); ledger.post logs it to books_close_overrides. Without one the page
// says where to type it instead of pointing at the Journal.
async function closedOverride(db, scope, date, input, mayOverride, what) {
  const cfg = await db.get('SELECT closing_date FROM books_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const closing = ledger.isoDate(cfg?.closing_date);
  if (!closing || date > closing) return null;
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  if (!reason) fail(409, `The books are closed through ${closing}, and ${what} is dated ${date}. ${mayOverride ? 'Type a closed-period reason next to the button and try again.' : 'Only an owner (books.close) can give a closed-period reason.'}`);
  return { reason };
}

// The adjustment entry (books.close): ledger delta = sign x difference. Positive: the bank holds more than the books
// (Dr bank, Cr Uncategorized Income); negative: less (Dr Uncategorized Expense, Cr bank). [both], dated on the statement end.
async function postAdjustment(db, scope, bank, rec, difference, reason, override = null) {
  const delta = statementSign(bank.account_type) * difference;
  const abs = delta < 0n ? -delta : delta;
  const acc = await ledger.accountsFor(db, scope);
  const other = delta > 0n ? acc.need('uncategorized_income') : acc.need('uncategorized_expense');
  const memo = `Reconciliation adjustment, statement ending ${day(rec.statement_end_on)}: ${reason}`.slice(0, 255);
  const lines = delta > 0n
    ? [{ account_id: Number(bank.account_id), debit: abs, basis: 'both', memo }, { account_id: other, credit: abs, basis: 'both', memo }]
    : [{ account_id: other, debit: abs, basis: 'both', memo }, { account_id: Number(bank.account_id), credit: abs, basis: 'both', memo }];
  const posted = await ledger.post(db, scope, { kind: 'manual', date: day(rec.statement_end_on), memo, lines, override });
  await db.run('UPDATE books_journal_lines SET cleared_reconciliation_id=? WHERE journal_id=? AND account_id=? AND project_id=?', [rec.id, posted.id, bank.account_id, scope.projectId]);
  await db.run('UPDATE books_reconciliations SET adjustment_journal_id=? WHERE id=? AND project_id=?', [posted.id, rec.id, scope.projectId]);
  await activity(db, scope, 'books.reconcile.adjusted', Number(rec.id), `${bank.name} statement ending ${day(rec.statement_end_on)}: adjustment entry #${posted.id} for ${ledger.cents(difference)} (${reason})`);
  return posted.id;
}

export async function finishReconciliation(scope, input, { mayAdjust = false, mayOverride = false } = {}) {
  const adjust = ['1', 'true', 'on', 'yes'].includes(String(input.adjust ?? '').toLowerCase());
  const reason = adjust ? str(input.adjust_reason, { max: 200, label: 'Adjustment reason' }) : '';
  if (adjust && !mayAdjust) fail(403, 'Only an owner (books.close) can finish with an adjustment');
  if (adjust && !reason) fail(400, 'Give a reason for the adjustment: it posts an entry');
  return tx(async (db) => {
    const rec = await recOf(db, scope, input.reconciliation_id, { lock: true });
    if (rec.status !== 'open') fail(409, `This reconciliation is already ${rec.status}`);
    const bank = await bankAccountOf(db, scope, rec.bank_account_id, { lock: true });
    let net = await clearedNet(db, scope, bank, rec.id); // recomputed from the ledger, never from the page
    let f = figures(bank, rec, net);
    if (f.difference !== 0n && !adjust) fail(409, `The difference is ${ledger.cents(f.difference)}. Finish needs exactly $0.00: tick the lines that cleared, check the ending balance, or (owner) finish with a logged adjustment.`);
    // a tick written behind the page's back on a line after the statement end: neither a finish nor an adjustment may build on it
    const late = await db.get('SELECT jl.id FROM books_journal_lines jl JOIN books_journal j ON j.id=jl.journal_id WHERE jl.project_id=? AND jl.cleared_reconciliation_id=? AND j.entry_date>? LIMIT 1', [scope.projectId, rec.id, day(rec.statement_end_on)]);
    if (late) fail(409, `A ticked line is dated after ${day(rec.statement_end_on)}, the statement end. Untick it (reload the page) before finishing.`);
    let adjustmentId = 0;
    if (f.difference !== 0n) {
      const override = await closedOverride(db, scope, day(rec.statement_end_on), input, mayOverride, 'the adjustment');
      adjustmentId = await postAdjustment(db, scope, bank, rec, f.difference, reason, override);
      net = await clearedNet(db, scope, bank, rec.id);
      f = figures(bank, rec, net);
      if (f.difference !== 0n) fail(409, 'The adjustment did not bring the difference to zero');
    }
    await db.run("UPDATE books_reconciliations SET status='finished', cleared_cents=?, difference_cents=0, finished_by=?, finished_at=NOW(3) WHERE id=? AND project_id=? AND status='open'", [f.cleared.toString(), scope.userId ?? null, rec.id, scope.projectId]);
    await activity(db, scope, 'books.reconciled', Number(rec.id), `${bank.name} statement ending ${day(rec.statement_end_on)} balance ${ledger.cents(big(rec.ending_balance_cents))}: ${net.count} line(s) cleared, difference $0.00${adjustmentId ? ` after adjustment #${adjustmentId}` : ''}`);
    return { id: Number(rec.id), cleared_lines: net.count, statement_end_on: day(rec.statement_end_on), adjustment_journal_id: adjustmentId };
  });
}

// Drops an open reconciliation (its ticks are released) or undoes the NEWEST finished one of the account (its lines are
// freed and its adjustment entry, if any, is reversed on its own date).
export async function undoReconciliation(scope, input, { mayOverride = false } = {}) {
  return tx(async (db) => {
    const rec = await recOf(db, scope, input.reconciliation_id, { lock: true });
    const bank = await bankAccountOf(db, scope, rec.bank_account_id, { lock: true });
    if (rec.status === 'undone') fail(409, 'Already undone');
    if (rec.status === 'finished') {
      const newer = await db.get("SELECT id FROM books_reconciliations WHERE project_id=? AND bank_account_id=? AND status='finished' AND (statement_end_on>? OR (statement_end_on=? AND id>?)) LIMIT 1", [scope.projectId, bank.id, day(rec.statement_end_on), day(rec.statement_end_on), rec.id]);
      if (newer) fail(409, 'A later statement was reconciled after this one. Undo the newest one first.');
    }
    await db.run('UPDATE books_journal_lines SET cleared_reconciliation_id=NULL WHERE project_id=? AND cleared_reconciliation_id=? AND account_id=?', [scope.projectId, rec.id, bank.account_id]);
    await db.run("UPDATE books_reconciliations SET status='undone' WHERE id=? AND project_id=?", [rec.id, scope.projectId]);
    if (Number(rec.adjustment_journal_id)) {
      const j = await db.get('SELECT id, entry_date, locked FROM books_journal WHERE id=? AND project_id=?', [rec.adjustment_journal_id, scope.projectId]);
      if (j && !Number(j.locked)) {
        const override = await closedOverride(db, scope, day(j.entry_date), input, mayOverride, 'reversing its adjustment');
        await ledger.reverse(db, scope, j.id, { date: day(j.entry_date), memo: `Reconciliation #${rec.id} undone: adjustment reversed`, override });
      }
    }
    await activity(db, scope, rec.status === 'finished' ? 'books.reconcile.undone' : 'books.reconcile.cancelled', Number(rec.id), `${bank.name} statement ending ${day(rec.statement_end_on)} ${rec.status === 'finished' ? 'reconciliation undone' : 'dropped'}`);
    return { id: Number(rec.id), was: rec.status };
  });
}
