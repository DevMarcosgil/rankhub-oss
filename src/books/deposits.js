// src/books/deposits.js — Record deposit (Marcos 2026-10-08: every collected payment sat in 1050 Undeposited Funds,
// about $60k on Acme Roofing, because bank deposits only arrive with Books PR 4).
//   undeposited(): every payment still in Undeposited Funds: a CRM payment (source_kind payment) or a field A/R payment
//   (ar_payment) whose entries net a debit on the undeposited_funds account and that no deposit took yet.
//   recordDeposit(): one entry, [both] Dr the bank, Cr Undeposited Funds per payment (tagged with its job and contact),
//   source_kind 'deposit'. books_deposit_lines (migration 173) holds one row per payment under a UNIQUE key, so a
//   payment is deposited once: a second try fails on the key and the whole deposit rolls back.
//   depositHistory(): the one-time catch-up for back-filled history: every undeposited payment dated on or before a
//   date is deposited on its own date (one entry per payment), so the bank balance is right month by month.
//   undoDeposit(): reverses the deposit entry and frees its payments.
//   setPaymentsToBank(): Books Settings "Payments go straight to Checking" (new payments only; src/books/hooks.js).
import { q, one } from '../db.js';
import { tx, fail, activity, idOf } from '../crm/store.js';
import * as ledger from './ledger.js';

const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

async function undepositedAccount(db, scope) {
  const a = await db.get("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type='undeposited_funds' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId]);
  return a ? Number(a.id) : null;
}

export async function undeposited(scope, db = { all: q, get: one }) {
  const acct = await undepositedAccount(db, scope);
  if (!acct) return [];
  const rows = await db.all(`SELECT j.source_kind AS kind, j.source_id, SUM(l.debit_cents) - SUM(l.credit_cents) AS amount,
      MAX(CASE WHEN j.reversal_of_id=0 AND j.locked=0 THEN j.entry_date END) AS on_date, MAX(l.job_id) AS job_id, MAX(l.contact_id) AS contact_id,
      MAX(CASE WHEN j.reversal_of_id=0 AND j.locked=0 THEN j.memo END) AS memo
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.account_id=? AND j.source_kind IN ('payment','ar_payment')
      AND NOT EXISTS (SELECT 1 FROM books_deposit_lines d WHERE d.project_id=j.project_id AND d.source_kind=j.source_kind AND d.source_id=j.source_id)
    GROUP BY j.source_kind, j.source_id HAVING SUM(l.debit_cents) - SUM(l.credit_cents) > 0 ORDER BY on_date, j.source_kind, j.source_id`, [scope.workspaceId, scope.projectId, acct]);
  if (!rows.length) return [];
  const jobs = new Map((await db.all('SELECT j.id, j.job_code, c.name AS customer FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id WHERE j.workspace_id=? AND j.project_id=?', [scope.workspaceId, scope.projectId])).map((r) => [Number(r.id), r]));
  const contactIds = [...new Set(rows.map((r) => Number(r.contact_id)).filter(Boolean))];
  const contacts = new Map(contactIds.length ? (await db.all(`SELECT id, name FROM crm_contacts WHERE workspace_id=? AND id IN (${contactIds.map(() => '?').join(',')})`, [scope.workspaceId, ...contactIds])).map((r) => [Number(r.id), r.name]) : []);
  return rows.map((r) => {
    const job = r.job_id == null ? null : jobs.get(Number(r.job_id));
    return {
      key: `${r.kind}:${Number(r.source_id)}`, kind: r.kind, source_id: Number(r.source_id), amount_cents: Number(r.amount), date: day(r.on_date), memo: r.memo || '',
      job_id: r.job_id == null ? null : Number(r.job_id), job_code: job?.job_code || '', customer: contacts.get(Number(r.contact_id)) || job?.customer || '', contact_id: r.contact_id == null ? null : Number(r.contact_id),
    };
  });
}

async function bankOf(db, scope, input) {
  const cfg = await ledger.settingsOf(db, scope);
  if (!cfg) fail(409, 'Set up Books for this project first (Books › Settings)');
  const id = input.bank_account_id ? idOf(input.bank_account_id, 'Bank account') : Number(cfg.default_bank_account_id) || 0;
  const a = id ? await db.get('SELECT id, is_bank, type, active FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId])
    : await db.get("SELECT id, is_bank, type, active FROM books_accounts WHERE workspace_id=? AND project_id=? AND detail_type='checking' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId]);
  if (!a || Number(a.is_bank) !== 1 || a.type !== 'asset' || !Number(a.active)) fail(400, 'Pick an active bank account to deposit into');
  return Number(a.id);
}

// Posts one deposit of the given items on `date` and links each payment to it. Inside the caller's transaction.
async function postDeposit(db, scope, bank, under, items, date, memo, override) {
  const total = items.reduce((s, i) => s + BigInt(i.amount_cents), 0n);
  const r = await ledger.post(db, scope, {
    kind: 'deposit', date, memo, override, lines: [
      { account_id: bank, debit: total, basis: 'both' },
      ...items.map((i) => ({ account_id: under, credit: BigInt(i.amount_cents), basis: 'both', job_id: i.job_id, contact_id: i.contact_id, memo: `${i.kind === 'payment' ? 'Payment' : 'A/R payment'} #${i.source_id}${i.job_code ? ` ${i.job_code}` : ''}${i.customer ? ` ${i.customer}` : ''}`.slice(0, 255) })),
    ],
  });
  for (const i of items) {
    try {
      await db.run('INSERT INTO books_deposit_lines (workspace_id, project_id, deposit_journal_id, source_kind, source_id, amount_cents) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.id, i.kind, i.source_id, i.amount_cents]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') fail(409, `${i.kind === 'payment' ? 'Payment' : 'A/R payment'} #${i.source_id} is already deposited`);
      throw e;
    }
  }
  return { ...r, count: items.length };
}

// input: bank_account_id (a LEDGER books_accounts.id), deposit_date, items (array or comma list of "payment:12" /
// "ar_payment:40"; blank = all undeposited dated on or before the deposit date), memo, override_reason (books.close).
export async function recordDeposit(scope, input, opts = {}) {
  return tx((db) => depositInTx(db, scope, input, opts));
}
// The body of recordDeposit inside a caller's transaction (Books PR 4: matching a bank line to payments deposits them in
// the same transaction as the match, so a refused match leaves no deposit behind). Same checks, same entry, same rows.
export async function depositInTx(db, scope, input, { mayOverride = false } = {}) {
  ledger.requireTx(db);
  const date = ledger.isoDate(input.deposit_date) || ledger.todayIso();
  const picked = [].concat(input.items ?? []).flatMap((v) => String(v).split(',')).map((v) => v.trim()).filter(Boolean);
  const bank = await bankOf(db, scope, input);
  const under = await undepositedAccount(db, scope);
  if (!under) fail(409, 'This book has no Undeposited Funds account');
  // Re-read inside the transaction; a payment deposited meanwhile fails on the UNIQUE key below.
  const open = await undeposited(scope, db);
  const byKey = new Map(open.map((i) => [i.key, i]));
  let items;
  if (picked.length) {
    items = picked.map((k) => {
      const i = byKey.get(k);
      if (!i) {
        const [kind, id] = k.split(':');
        return { kind, source_id: Number(id), amount_cents: 0, missing: true };
      }
      return i;
    });
    const gone = items.find((i) => i.missing);
    if (gone) {
      const done = await db.get('SELECT id FROM books_deposit_lines WHERE project_id=? AND source_kind=? AND source_id=?', [scope.projectId, gone.kind, gone.source_id]);
      fail(409, done ? `${gone.kind === 'payment' ? 'Payment' : 'A/R payment'} #${gone.source_id} is already deposited` : `${gone.kind} #${gone.source_id} is not in Undeposited Funds`);
    }
  } else if (String(input.picked || '') === '1') fail(400, 'Nothing to deposit: tick at least one payment');
  else items = open.filter((i) => !i.date || i.date <= date);
  if (!items.length) fail(400, 'Nothing to deposit: tick at least one payment');
  const late = items.find((i) => i.date && i.date > date);
  if (late) fail(400, `${late.kind} #${late.source_id} was received ${late.date}, after the deposit date ${date}`);
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  const memo = String(input.memo || '').trim().slice(0, 255) || `Deposit of ${items.length} payment${items.length === 1 ? '' : 's'}`;
  const r = await postDeposit(db, scope, bank, under, items, date, memo, reason ? { reason } : null);
  await activity(db, scope, 'books.deposit', r.id, `${items.length} payment(s) ${ledger.cents(items.reduce((s, i) => s + BigInt(i.amount_cents), 0n))} deposited ${date}`);
  return r;
}

// One-time catch-up: each undeposited payment dated on or before up_to is deposited on its own date.
export async function depositHistory(scope, input, { mayOverride = false } = {}) {
  const upTo = ledger.isoDate(input.up_to) || fail(400, 'Deposit everything up to which date?');
  const reason = mayOverride ? String(input.override_reason || '').trim() : '';
  return tx(async (db) => {
    const bank = await bankOf(db, scope, input);
    const under = await undepositedAccount(db, scope);
    if (!under) fail(409, 'This book has no Undeposited Funds account');
    const items = (await undeposited(scope, db)).filter((i) => i.date && i.date <= upTo);
    if (!items.length) fail(400, `Nothing undeposited on or before ${upTo}`);
    let total = 0n; let first = null;
    for (const i of items) {
      const r = await postDeposit(db, scope, bank, under, [i], i.date, `Deposit: ${i.memo || `${i.kind} #${i.source_id}`}`.slice(0, 255), reason ? { reason } : null);
      first = first || r; total += BigInt(i.amount_cents);
    }
    await activity(db, scope, 'books.deposit', first.id, `catch-up: ${items.length} payment(s) ${ledger.cents(total)} deposited on their own dates up to ${upTo}`);
    return { id: first.id, count: items.length, total_cents: Number(total) };
  });
}

export async function undoDeposit(scope, input, { mayOverride = false } = {}) {
  return tx(async (db) => {
    const j = await db.get('SELECT * FROM books_journal WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.journal_id ?? input.id, 'Entry'), scope.workspaceId, scope.projectId]);
    if (!j || j.source_kind !== 'deposit' || Number(j.reversal_of_id)) fail(404, 'Deposit not found');
    const reason = mayOverride ? String(input.override_reason || '').trim() : '';
    const r = await ledger.reverse(db, scope, j.id, { date: ledger.isoDate(j.entry_date), memo: `Deposit #${j.id} undone`, override: reason ? { reason } : null });
    await db.run('DELETE FROM books_deposit_lines WHERE project_id=? AND deposit_journal_id=?', [scope.projectId, j.id]);
    await activity(db, scope, 'books.deposit.undone', j.id, `deposit #${j.id} undone (reversal #${r.id})`);
    return r;
  });
}

export async function depositLines(scope, journalId) {
  return q('SELECT source_kind, source_id, amount_cents FROM books_deposit_lines WHERE project_id=? AND deposit_journal_id=? ORDER BY id', [scope.projectId, Number(journalId)]);
}

export async function setPaymentsToBank(scope, input) {
  const on = ['1', 'true', 'on', 'yes'].includes(String(input.payments_to_bank ?? '').toLowerCase()) ? 1 : 0;
  return tx(async (db) => {
    const cur = await db.get('SELECT payments_to_bank FROM books_settings WHERE project_id=? AND workspace_id=? FOR UPDATE', [scope.projectId, scope.workspaceId]);
    if (!cur) fail(409, 'Set up the chart first');
    await db.run('UPDATE books_settings SET payments_to_bank=? WHERE project_id=?', [on, scope.projectId]);
    await activity(db, scope, 'books.settings', null, `payments go straight to the bank: ${on ? 'on' : 'off'} (new payments only)`);
    return { payments_to_bank: on };
  });
}
