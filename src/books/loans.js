// Books loans (Closeout 3c #104): a loan/debt record per book — lender, principal, interest rate, payment
// amount and schedule (frequency + start date) — with the payoff figure (the remaining balance) computed from
// the amortization schedule. Records only: a loan here posts nothing to the ledger. Money is integer cents;
// the rate is annual basis points (625 = 6.25%).
import { q } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as ledger from './ledger.js';

const W = (s) => [s.workspaceId, s.projectId];
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
export const FREQUENCIES = ['weekly', 'biweekly', 'monthly'];
const PERIODS_PER_YEAR = { weekly: 52, biweekly: 26, monthly: 12 };
const MAX_PERIODS = 1200; // a schedule longer than this is reported as not amortizing on the stated payment

const dateOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10));
function startDateIn(v) {
  const day = ledger.isoDate(last(v));
  if (!day) fail(400, 'Start date is required');
  if (new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) !== day) fail(400, 'Start date must be a real calendar date');
  return day;
}
function addPeriods(day, frequency, n) {
  const d = new Date(`${day}T12:00:00Z`);
  if (frequency === 'monthly') {
    const dueDay = d.getUTCDate();
    d.setUTCMonth(d.getUTCMonth() + n + 1, 0);
    d.setUTCDate(Math.min(dueDay, d.getUTCDate()));
  } else {
    d.setUTCDate(d.getUTCDate() + (frequency === 'weekly' ? 7 : 14) * n);
  }
  return d.toISOString().slice(0, 10);
}
const rateIn = (v) => {
  const s = String(last(v) ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(s)) fail(400, 'Interest rate must be a percent like 6.25');
  const bps = Math.round(Number(s) * 100);
  if (bps > 10000) fail(400, 'Interest rate is at most 100 percent');
  return bps;
};
const countIn = (v, label) => {
  const n = Number(last(v));
  if (!Number.isInteger(n) || n < 0 || n > MAX_PERIODS) fail(400, `${label} must be a whole number from 0 to ${MAX_PERIODS}`);
  return n;
};

// The amortization walk, in integer cents (interest rounded per period). Pure: exported for tests.
// Returns the balance after `paymentsMade` payments, how many payments remain until the balance reaches
// zero (null when the payment never covers the interest or the schedule exceeds MAX_PERIODS).
export function amortization({ principal_cents, rate_bps, payment_cents, frequency, payments_made }) {
  const rate = BigInt(rate_bps);
  const denominator = 10000n * BigInt(PERIODS_PER_YEAR[frequency]);
  const payment = BigInt(payment_cents);
  const nextBalance = (cents) => {
    const interest = (cents * rate + denominator / 2n) / denominator;
    const next = cents + interest - payment;
    return next > 0n ? next : 0n;
  };

  let balance = BigInt(principal_cents);
  for (let i = 0; i < Number(payments_made) && balance > 0n; i++) {
    balance = nextBalance(balance);
  }
  let remaining = balance === 0n ? 0 : null;
  if (balance > 0n) {
    let b = balance;
    for (let i = 1; i <= MAX_PERIODS; i++) {
      const next = nextBalance(b);
      if (next >= b) break; // the payment does not cover the interest: it never pays off
      b = next;
      if (b === 0n) { remaining = i; break; }
    }
  }
  // Keep ordinary results numeric and serialize larger amounts as exact decimal strings.
  return { balance_cents: balance <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(balance) : String(balance), payments_remaining: remaining };
}

export function loanView(row) {
  const a = amortization(row);
  const paidOff = a.balance_cents === 0;
  return {
    id: Number(row.id), name: row.name, lender: row.lender || '',
    principal_cents: Number(row.principal_cents), rate_bps: Number(row.rate_bps), rate_percent: Number(row.rate_bps) / 100,
    payment_cents: Number(row.payment_cents), frequency: row.frequency, start_date: dateOf(row.start_date),
    payments_made: Number(row.payments_made),
    balance_cents: a.balance_cents, payoff_cents: a.balance_cents,
    payments_remaining: a.payments_remaining,
    next_payment_date: paidOff ? null : addPeriods(dateOf(row.start_date), row.frequency, Number(row.payments_made)),
    paid_off: paidOff,
  };
}

export async function listLoans(scope) {
  const rows = await q('SELECT * FROM books_loans WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY start_date, id', W(scope));
  return rows.map(loanView);
}

export async function createLoan(scope, input) {
  const name = str(last(input.name), { min: 1, max: 120, label: 'Loan name' });
  const lender = str(last(input.lender) || '', { max: 120, label: 'Lender' });
  const principal = ledger.centsIn(last(input.principal), 'Principal');
  if (principal <= 0n) fail(400, 'Principal must be more than zero');
  const payment = ledger.centsIn(last(input.payment), 'Payment');
  if (payment <= 0n) fail(400, 'Payment must be more than zero');
  const rateBps = rateIn(input.rate_percent);
  const frequency = FREQUENCIES.includes(last(input.frequency)) ? last(input.frequency) : fail(400, `Frequency is ${FREQUENCIES.join(', ')}`);
  const start = startDateIn(input.start_date);
  const made = input.payments_made === undefined ? 0 : countIn(input.payments_made, 'Payments made');
  return tx(async (db) => {
    const r = await db.run('INSERT INTO books_loans (workspace_id, project_id, name, lender, principal_cents, rate_bps, payment_cents, frequency, start_date, payments_made, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [...W(scope), name, lender, principal.toString(), rateBps, payment.toString(), frequency, start, made, scope.userId ?? null]);
    await activity(db, scope, 'books.loan.added', r.insertId, `${name} (${lender || 'no lender'})`);
    return { id: Number(r.insertId) };
  });
}

export async function updateLoan(scope, input) {
  const id = idOf(last(input.loan_id), 'Loan');
  return tx(async (db) => {
    const row = await db.get('SELECT * FROM books_loans WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [id, ...W(scope)]);
    if (!row) fail(404, 'Loan not found');
    const next = {
      name: input.name === undefined ? row.name : str(last(input.name), { min: 1, max: 120, label: 'Loan name' }),
      lender: input.lender === undefined ? row.lender : str(last(input.lender) || '', { max: 120, label: 'Lender' }),
      principal_cents: input.principal === undefined ? row.principal_cents : ledger.centsIn(last(input.principal), 'Principal').toString(),
      rate_bps: input.rate_percent === undefined ? row.rate_bps : rateIn(input.rate_percent),
      payment_cents: input.payment === undefined ? row.payment_cents : ledger.centsIn(last(input.payment), 'Payment').toString(),
      frequency: input.frequency === undefined ? row.frequency : (FREQUENCIES.includes(last(input.frequency)) ? last(input.frequency) : fail(400, `Frequency is ${FREQUENCIES.join(', ')}`)),
      start_date: input.start_date === undefined ? dateOf(row.start_date) : startDateIn(input.start_date),
      payments_made: input.payments_made === undefined ? row.payments_made : countIn(input.payments_made, 'Payments made'),
    };
    if (BigInt(next.principal_cents) <= 0n) fail(400, 'Principal must be more than zero');
    if (BigInt(next.payment_cents) <= 0n) fail(400, 'Payment must be more than zero');
    await db.run('UPDATE books_loans SET name=?, lender=?, principal_cents=?, rate_bps=?, payment_cents=?, frequency=?, start_date=?, payments_made=?, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?',
      [next.name, next.lender, next.principal_cents, next.rate_bps, next.payment_cents, next.frequency, next.start_date, next.payments_made, scope.userId ?? null, id, ...W(scope)]);
    await activity(db, scope, 'books.loan.updated', id, next.name);
    const fresh = await db.get('SELECT * FROM books_loans WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
    return loanView(fresh);
  });
}

export async function archiveLoan(scope, input) {
  const id = idOf(last(input.loan_id), 'Loan');
  return tx(async (db) => {
    const row = await db.get('SELECT id, name FROM books_loans WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [id, ...W(scope)]);
    if (!row) fail(404, 'Loan not found');
    await db.run('UPDATE books_loans SET archived_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
    await activity(db, scope, 'books.loan.archived', id, row.name);
    return { id: Number(id), archived: true };
  });
}
