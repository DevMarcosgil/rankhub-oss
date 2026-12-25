// src/books/ledger.js — the Books ledger (spec docs/superpowers/specs/2026-10-07-books-app-design.md, Decisions 2-4,
// "Close and audit"). The only writer of books_journal and books_journal_lines.
//   One journal, two bases: every line is accrual, cash or both. Accrual reports read accrual+both, cash reports
//   cash+both, and post() refuses an entry that does not balance inside either basis.
//   Integer cents in BigInt; allocate() splits an amount over weights so the parts add up to the cent.
//   Immutable: lines are never updated or deleted. A correction is a reversal (each line's sides swapped,
//   reversal_of_id = the original). books_journal.locked is set once, when an entry is reversed (reversals are
//   inserted locked), so neither can be reversed again.
//   Transactions: every writer takes the caller's db from tx() (src/crm/store.js) and refuses anything else, so a
//   refused post throws inside the caller's transaction and its money write rolls back with it.
//   Closing date: an entry dated on or before books_settings.closing_date is refused unless the caller passes
//   override.reason (the UI only offers it to books.close); every override lands in books_close_overrides.
//   Audit: crm_activity rows books.posted, books.reversed, books.close.set, books.close.override, and (migration 173)
//   books.entry.edited / books.entry.deleted for manual entries, books.excluded / books.included for sources.
//   books.reconcile.* and books.bank.* (migration 225) for the bank lane; reverse() refuses an entry cleared in a
//   finished bank reconciliation.
import { q, one } from '../db.js';
import { tx, fail, activity, idOf, str } from '../crm/store.js';

export const BASES = ['accrual', 'cash', 'both'];
export const KINDS = ['invoice', 'payment', 'credit', 'deposit', 'bill', 'bill_payment', 'expense', 'expense_payment', 'cost', 'ar', 'ar_payment', 'transfer', 'mileage', 'depreciation', 'inventory', 'manual', 'bank'];
const MAX = 100000000000n; // $1 billion, as src/crm/payments.js:19

export const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
export function isoDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T12:00:00Z`))) fail(400, 'Dates look like 2026-03-31');
  return s;
}
// UTC today, the same day crm_manual_payments.received_on defaults to (src/crm/payments.js:365).
export const todayIso = () => new Date().toISOString().slice(0, 10);
export function cents(c) {
  const n = big(c); const a = n < 0n ? -n : n;
  return `${n < 0n ? '-' : ''}$${(a / 100n).toLocaleString('en-US')}.${String(a % 100n).padStart(2, '0')}`;
}
export function centsIn(v, label = 'Amount') {
  if (v == null || String(v).trim() === '') return 0n;
  const s = String(v).replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, `${label} must be a dollar amount like 1250.00`);
  const [w, f = ''] = s.split('.');
  const c = BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
  if (c > MAX) fail(400, `${label} is too large`);
  return c;
}

// Splits amount (>= 0) over weights (>= 0, at least one > 0 unless amount is 0): floor shares first, then the cents
// left over one each to the largest remainders, ties to the earlier weight. Parts always sum to amount.
export function allocate(amount, weights) {
  const a = big(amount); const w = weights.map(big);
  if (a < 0n) throw new Error('allocate: amount must be >= 0');
  if (w.some((x) => x < 0n)) throw new Error('allocate: weights must be >= 0');
  const total = w.reduce((s, x) => s + x, 0n);
  if (total === 0n) { if (a === 0n) return w.map(() => 0n); throw new Error('allocate: no weight to allocate over'); }
  const parts = w.map((x) => (a * x) / total);
  let left = a - parts.reduce((s, x) => s + x, 0n);
  const order = w.map((x, i) => ({ i, r: (a * x) % total })).sort((p, o) => (o.r > p.r ? 1 : o.r < p.r ? -1 : p.i - o.i));
  for (const o of order) { if (left <= 0n) break; parts[o.i] += 1n; left -= 1n; }
  return parts;
}

export function checkBalance(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return 'An entry needs at least two lines';
  const sums = { accrual: [0n, 0n], cash: [0n, 0n] };
  for (const [i, l] of lines.entries()) {
    const dr = big(l.debit); const cr = big(l.credit);
    if (dr < 0n || cr < 0n) return `Line ${i + 1}: amounts are never negative; use the other side`;
    if ((dr > 0n) === (cr > 0n)) return `Line ${i + 1}: put the amount in debit or credit, not both or neither`;
    if (!BASES.includes(l.basis)) return `Line ${i + 1}: basis is accrual, cash or both`;
    for (const b of ['accrual', 'cash']) if (l.basis === b || l.basis === 'both') { sums[b][0] += dr; sums[b][1] += cr; }
  }
  for (const b of ['accrual', 'cash']) if (sums[b][0] !== sums[b][1]) return `Unbalanced on the ${b} basis: debits ${cents(sums[b][0])}, credits ${cents(sums[b][1])}`;
  return null;
}

export function requireTx(db) {
  if (!db || typeof db.after !== 'function') throw new Error("books ledger: writes run inside the caller's transaction (tx() in src/crm/store.js); refusing a write outside one");
}
export async function settingsOf(db, scope, { share = false } = {}) {
  return db.get(`SELECT * FROM books_settings WHERE project_id=? AND workspace_id=?${share ? ' LOCK IN SHARE MODE' : ''}`, [scope.projectId, scope.workspaceId]);
}
// The ledger is live for a book once the owner chose the back-fill start (src/books/backfill.js).
export async function booksOn(db, scope) {
  if (!scope?.projectId) return false;
  const s = await settingsOf(db, scope);
  return !!(s && s.backfill_from);
}
export async function accountsFor(db, scope) {
  const cfg = await settingsOf(db, scope);
  if (!cfg) fail(409, 'Set up Books for this project first (Books › Settings)');
  const rows = await db.all("SELECT id, detail_type FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type<>'' ORDER BY id", [scope.workspaceId, scope.projectId]);
  const by = new Map();
  for (const r of rows) if (!by.has(r.detail_type)) by.set(r.detail_type, Number(r.id));
  const need = (detail) => by.get(detail) || fail(409, `This book has no "${detail.replace(/_/g, ' ')}" account. Books › Settings sets up the chart.`);
  return {
    cfg, by, need,
    defaultIncome: Number(cfg.default_income_account_id) || need('uncategorized_income'),
    defaultExpense: Number(cfg.default_expense_account_id) || need('uncategorized_expense'),
    defaultBank: Number(cfg.default_bank_account_id) || need('checking'),
  };
}

export async function post(db, scope, entry) {
  requireTx(db);
  const kind = KINDS.includes(entry.kind) ? entry.kind : fail(400, `Unknown entry kind ${entry.kind}`);
  const date = isoDate(entry.date) || fail(400, 'Entry date is required');
  const lines = (entry.lines || []).map((l) => ({ ...l, debit: big(l.debit), credit: big(l.credit) })).filter((l) => l.debit !== 0n || l.credit !== 0n);
  const why = checkBalance(lines);
  if (why) fail(400, why);
  for (const l of lines) if (l.debit > MAX || l.credit > MAX) fail(400, 'An amount on this entry is too large');
  const cfg = await settingsOf(db, scope, { share: true }); // shared lock: a closing-date change (FOR UPDATE) waits for open posts
  if (!cfg) fail(409, 'Set up Books for this project first (Books › Settings)');
  const closing = isoDate(cfg.closing_date);
  let override = null;
  if (closing && date <= closing) {
    if (!entry.override) fail(409, `The books are closed through ${closing}. Date this after ${closing}, or post it from Books › Journal with a reason (books.close).`);
    override = String(entry.override.reason || '').trim().slice(0, 255);
    if (!override) fail(400, 'Give a reason for posting into a closed period');
  }
  const ids = [...new Set(lines.map((l) => Number(l.account_id)))];
  if (ids.some((x) => !Number.isSafeInteger(x) || x <= 0)) fail(400, 'Every line needs an account');
  const accts = await db.all(`SELECT id, active FROM books_accounts WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  if (accts.length !== ids.length) fail(400, 'An account on this entry is not in this book');
  if (!entry.allowInactive && accts.some((a) => !Number(a.active))) fail(409, 'An account on this entry is inactive; reactivate it on Books › Accounts');
  const reversalOf = Number(entry.reversalOf || 0);
  const ownId = (kind === 'manual' || (kind === 'deposit' && !Number(entry.sourceId))) && !reversalOf; // a new manual entry's (or deposit's) source_id becomes its own id
  const sourceId = ownId ? 0 : Number(entry.sourceId || 0);
  // Removed from Books (migration 173): a source the owner excluded posts nothing until it is included again, so the
  // hooks, the back-fill and Repost differences all skip it here, in one place. Reversals still post.
  if (!ownId && !reversalOf && kind !== 'manual' && await excludedSource(db, scope, kind, sourceId)) return null;
  const seq = Number(entry.seq || 0);
  let r;
  try {
    r = await db.run('INSERT INTO books_journal (workspace_id, project_id, entry_date, memo, source_kind, source_id, source_seq, reversal_of_id, posted_by, locked, replaces_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, date, String(entry.memo || '').slice(0, 255), kind, sourceId, seq, reversalOf, scope.userId ?? null, reversalOf ? 1 : 0, Number(entry.replacesId || 0)]);
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, `This ${kind} is already posted (#${sourceId}, version ${seq})`);
    throw e;
  }
  const jid = Number(r.insertId);
  if (ownId) await db.run('UPDATE books_journal SET source_id=? WHERE id=?', [jid, jid]);
  for (const l of lines) {
    await db.run('INSERT INTO books_journal_lines (workspace_id, project_id, journal_id, account_id, debit_cents, credit_cents, basis, contact_id, vendor_id, job_id, location_id, tax_rate_id, memo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, jid, Number(l.account_id), l.debit.toString(), l.credit.toString(), l.basis, l.contact_id ?? null, l.vendor_id ?? null, l.job_id ?? null, l.location_id ?? null, l.tax_rate_id ?? null, String(l.memo || '').slice(0, 255)]);
  }
  const total = ['accrual', 'cash'].map((b) => lines.filter((l) => l.basis === b || l.basis === 'both').reduce((s, l) => s + l.debit, 0n)).reduce((m, x) => (x > m ? x : m), 0n);
  const label = `${kind}${sourceId ? ` #${sourceId}` : ''} ${date} ${cents(total)}`;
  await activity(db, scope, reversalOf ? 'books.reversed' : 'books.posted', jid, reversalOf ? `${label}, reverses #${reversalOf}` : label);
  if (override) {
    await db.run('INSERT INTO books_close_overrides (workspace_id, project_id, journal_id, user_id, reason) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, jid, scope.userId ?? null, override]);
    await activity(db, scope, 'books.close.override', jid, `${label} into the period closed through ${closing}: ${override}`);
  }
  return { id: jid, date, kind, total_cents: Number(total) };
}

export async function reverse(db, scope, journalId, { date = null, memo = '', override = null } = {}) {
  requireTx(db);
  const j = await db.get('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [Number(journalId), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Journal entry not found');
  if (Number(j.reversal_of_id)) fail(409, `Entry #${j.id} is itself a reversal; post a new entry instead of reversing a reversal`);
  if (Number(j.locked)) fail(409, `Entry #${j.id} is already reversed`);
  // Books PR 4: a line cleared in a FINISHED bank reconciliation is locked. Reversing it would make that statement untrue.
  const cleared = await db.get("SELECT r.statement_end_on FROM books_journal_lines l JOIN books_reconciliations r ON r.id=l.cleared_reconciliation_id AND r.status='finished' WHERE l.journal_id=? AND l.project_id=? LIMIT 1", [j.id, scope.projectId]);
  if (cleared) fail(409, `Entry #${j.id} is cleared in the bank reconciliation for the statement ending ${isoDate(cleared.statement_end_on)}, so it is locked. Undo that reconciliation first (Books > Bank > Reconcile).`);
  const on = isoDate(date) || todayIso();
  const orig = isoDate(j.entry_date);
  if (on < orig) fail(409, `A reversal cannot be dated before the entry it reverses (${orig})`);
  const lines = await db.all('SELECT * FROM books_journal_lines WHERE journal_id=? AND project_id=? ORDER BY id', [j.id, scope.projectId]);
  await db.run('UPDATE books_journal SET locked=1 WHERE id=? AND locked=0', [j.id]);
  await releaseBankLines(db, scope, j.id);
  return post(db, scope, {
    kind: j.source_kind, sourceId: Number(j.source_id), seq: Number(j.source_seq), reversalOf: Number(j.id), date: on, override, allowInactive: true,
    memo: memo || `Reversal of #${j.id}${j.memo ? `: ${j.memo}` : ''}`,
    lines: lines.map((l) => ({ account_id: l.account_id, debit: big(l.credit_cents), credit: big(l.debit_cents), basis: l.basis, contact_id: l.contact_id, vendor_id: l.vendor_id, job_id: l.job_id, location_id: l.location_id, tax_rate_id: l.tax_rate_id, memo: l.memo })),
  });
}

// Books PR 4: a bank line matched (or added) to an entry that is now reversed no longer settles anything. Whatever
// reversed it (Undo deposit, a bill marked unpaid or restated, a payment edit, a manual entry edited or deleted), the
// line goes back to New with a note, its matches are dropped, and the review queue proposes it again.
async function releaseBankLines(db, scope, journalId) {
  const hit = await db.all('SELECT DISTINCT m.bank_line_id FROM books_bank_matches m JOIN books_journal_lines jl ON jl.id=m.journal_line_id WHERE m.project_id=? AND jl.project_id=? AND jl.journal_id=?', [scope.projectId, scope.projectId, journalId]);
  for (const h of hit) {
    const id = Number(h.bank_line_id);
    await db.run('DELETE FROM books_bank_matches WHERE project_id=? AND bank_line_id=?', [scope.projectId, id]);
    await db.run("UPDATE books_bank_lines SET status='new', match_kind='', journal_id=0, note=?, reviewed_by=?, reviewed_at=NOW(3) WHERE id=? AND project_id=?", [`Entry #${journalId} was reversed; review this line again`, scope.userId ?? null, id, scope.projectId]);
    await activity(db, scope, 'books.bank.released', id, `bank line #${id} back to New: entry #${journalId} was reversed`);
  }
}

export async function excludedSource(db, scope, kind, sourceId) {
  return db.get('SELECT * FROM books_exclusions WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=?', [scope.workspaceId, scope.projectId, String(kind), Number(sourceId)]);
}
export async function liveEntry(db, scope, kind, sourceId) {
  return db.get('SELECT * FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=? AND reversal_of_id=0 AND locked=0 ORDER BY id DESC LIMIT 1 FOR UPDATE', [scope.workspaceId, scope.projectId, kind, Number(sourceId)]);
}
export async function hasAny(db, scope, kind, sourceId) {
  return !!(await db.get('SELECT id FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=? LIMIT 1', [scope.workspaceId, scope.projectId, kind, Number(sourceId)]));
}
// With no date, the reversal is dated today, or on the original entry's date when that is later (a post-dated
// invoice or payment), so a void, delete, refund or bounce of a future-dated record never trips reverse()'s guard.
export async function reverseSource(db, scope, kind, sourceId, opts = {}) {
  requireTx(db);
  const live = await liveEntry(db, scope, kind, sourceId);
  if (!live) return null;
  const today = todayIso();
  const orig = isoDate(live.entry_date);
  return reverse(db, scope, live.id, { ...opts, date: isoDate(opts.date) || (orig > today ? orig : today) });
}
const fingerprint = (date, lines) => `${date}#${lines.map((l) => [Number(l.account_id), big(l.debit), big(l.credit), l.basis, l.job_id == null ? '' : Number(l.job_id)].join('|')).sort().join(',')}`;
// Re-posts a record whose amounts may have changed: identical (same date, same lines) = unchanged; otherwise the live
// entry is reversed and the new lines post as the next source_seq. No lines = only the reversal.
export async function restate(db, scope, kind, sourceId, { date, memo = '', lines = [] }) {
  requireTx(db);
  const want = lines.filter((l) => big(l.debit) !== 0n || big(l.credit) !== 0n);
  const live = await liveEntry(db, scope, kind, sourceId);
  if (live) {
    const have = await db.all('SELECT account_id, debit_cents AS debit, credit_cents AS credit, basis, job_id FROM books_journal_lines WHERE journal_id=? ORDER BY id', [live.id]);
    if (want.length && fingerprint(isoDate(live.entry_date), have) === fingerprint(isoDate(date), want)) {
      // Same date and amounts: the vendor is a tag, not money, so a relinked vendor (a bill's supplier edited) is
      // written onto the live lines in place instead of re-posting (which a closed period would refuse).
      const tags = new Set(want.filter((l) => 'vendor_id' in l).map((l) => (l.vendor_id == null ? null : Number(l.vendor_id))));
      if (tags.size === 1 && want.every((l) => 'vendor_id' in l)) {
        const [v] = tags;
        await db.run('UPDATE books_journal_lines SET vendor_id=? WHERE journal_id=? AND NOT (vendor_id <=> ?)', [v, live.id, v]);
      }
      return { unchanged: true };
    }
    await reverse(db, scope, live.id, { date: isoDate(date) > isoDate(live.entry_date) ? date : isoDate(live.entry_date), memo: `Restated ${kind} #${sourceId}` });
  }
  if (!want.length) return null;
  const next = await db.get('SELECT COALESCE(MAX(source_seq), -1) + 1 AS n FROM books_journal WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=?', [scope.workspaceId, scope.projectId, kind, Number(sourceId)]);
  return post(db, scope, { kind, sourceId, seq: Number(next.n), date, memo, lines: want });
}

// ---- closing date ----
export async function setClosingDate(scope, input) {
  const v = String(input.closing_date ?? '').trim();
  const date = v ? isoDate(v) : null;
  return tx(async (db) => {
    const cur = await db.get('SELECT closing_date FROM books_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (!cur) fail(409, 'Set up the chart first');
    await db.run('UPDATE books_settings SET closing_date=? WHERE project_id=?', [date, scope.projectId]);
    await activity(db, scope, 'books.close.set', null, `closing date ${isoDate(cur.closing_date) || 'none'} -> ${date || 'none'}`);
    return { closing_date: date };
  });
}
export async function listOverrides(scope) {
  return q(`SELECT o.id, o.journal_id, o.reason, o.created_at, j.entry_date, j.source_kind, j.memo, u.name AS user_name, u.email AS user_email
    FROM books_close_overrides o JOIN books_journal j ON j.id=o.journal_id LEFT JOIN users u ON u.id=o.user_id
    WHERE o.workspace_id=? AND o.project_id=? ORDER BY o.id DESC LIMIT 500`, [scope.workspaceId, scope.projectId]);
}

// ---- manual entries (Books › Journal › New) ----
export const MANUAL_ROWS = 10;
export function parseManualLines(input) {
  const out = [];
  for (let i = 0; i < MANUAL_ROWS; i++) {
    const acc = String(input[`line_account_${i}`] ?? '').trim();
    const dr = centsIn(input[`line_debit_${i}`], `Line ${i + 1} debit`);
    const cr = centsIn(input[`line_credit_${i}`], `Line ${i + 1} credit`);
    if (!acc && dr === 0n && cr === 0n) continue;
    if (!acc) fail(400, `Line ${i + 1}: pick an account`);
    const basis = BASES.includes(input[`line_basis_${i}`]) ? input[`line_basis_${i}`] : 'both';
    out.push({ account_id: idOf(acc, `Line ${i + 1} account`), debit: dr, credit: cr, basis, memo: str(input[`line_memo_${i}`], { max: 255, label: `Line ${i + 1} memo` }) });
  }
  return out;
}
export async function postManual(scope, input, { mayOverride = false } = {}) {
  const date = isoDate(input.entry_date) || fail(400, 'Entry date is required');
  const lines = parseManualLines(input);
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  return tx((db) => post(db, scope, { kind: 'manual', date, memo: str(input.memo, { max: 255, label: 'Memo' }), lines, override: reason ? { reason } : null }));
}
// Delete a manual entry (Books › Journal entry › Delete): a reversal dated on the entry's own date, so the period it
// sat in nets to zero. Never a hard delete. An entry dated on or before the closing date needs an override reason,
// which only books.close may give (mayOverride); post() logs it to books_close_overrides.
async function lockManual(db, scope, id) {
  const j = await db.get('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Entry'), scope.workspaceId, scope.projectId]);
  if (!j) fail(404, 'Journal entry not found');
  if (j.source_kind !== 'manual') fail(409, `This entry came from ${j.source_kind} #${j.source_id}. Open the source to edit it there (Books updates itself), or remove it from Books.`);
  if (Number(j.reversal_of_id)) fail(409, `Entry #${j.id} is a reversal; open the entry it reverses (#${j.reversal_of_id})`);
  if (Number(j.locked)) fail(409, `Entry #${j.id} is already reversed`);
  return j;
}
const overrideOf = (input, mayOverride) => {
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  return reason ? { reason } : null;
};
export async function deleteManual(scope, input, { mayOverride = false } = {}) {
  return tx(async (db) => {
    const j = await lockManual(db, scope, input.journal_id ?? input.id);
    const r = await reverse(db, scope, j.id, { date: isoDate(j.entry_date), memo: `Deleted #${j.id}${j.memo ? `: ${j.memo}` : ''}`.slice(0, 255), override: overrideOf(input, mayOverride) });
    await activity(db, scope, 'books.entry.deleted', j.id, `#${j.id} deleted (reversal #${r.id})`);
    return r;
  });
}
// Edit a manual entry: the old one is reversed on its own date and the corrected one posts with replaces_id = the old
// id, both in one transaction (either both land or neither). Closing-date rules apply to both dates.
export async function editManual(scope, input, { mayOverride = false } = {}) {
  const date = isoDate(input.entry_date) || fail(400, 'Entry date is required');
  const lines = parseManualLines(input);
  const memo = str(input.memo, { max: 255, label: 'Memo' });
  const override = overrideOf(input, mayOverride);
  return tx(async (db) => {
    const j = await lockManual(db, scope, input.replaces);
    const why = checkBalance(lines);
    if (why) fail(400, why);
    const rev = await reverse(db, scope, j.id, { date: isoDate(j.entry_date), memo: `Edited: replaced by a corrected entry (was #${j.id})`.slice(0, 255), override });
    const r = await post(db, scope, { kind: 'manual', date, memo, lines, override, replacesId: j.id });
    await activity(db, scope, 'books.entry.edited', r.id, `#${j.id} edited: reversal #${rev.id}, corrected entry #${r.id}`);
    return r;
  });
}
// Kept for old forms: the reverse action now deletes (reversal on the entry's own date unless a date is given).
export async function reverseManual(scope, input, opts = {}) {
  if (!input.date) return deleteManual(scope, input, opts);
  return tx(async (db) => {
    const j = await lockManual(db, scope, input.journal_id);
    return reverse(db, scope, j.id, { date: input.date, override: overrideOf(input, !!opts.mayOverride) });
  });
}
