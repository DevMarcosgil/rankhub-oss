// Payments on one estimate. This does not write Books and does not use field_ar.
// An empty amount is refused. A typed 0 is stored. Date, method and note stay empty when left blank.
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { writeLog, centsOf, dateOf } from './store.js';

export function paymentAmountCents(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 0) fail(400, 'amount_cents must be a whole number of cents.');
    return raw;
  }
  return centsOf(String(raw).replace(/\s/g, ''), 'Payment amount');
}

// Balance is the estimate net claim minus the payments. No net claim means no balance, not zero.
export function paymentBalance(netClaimCents, payments = []) {
  if (netClaimCents == null || netClaimCents === '' || !Number.isFinite(Number(netClaimCents))) return null;
  const paid = payments.reduce((sum, p) => sum + Number(p.amount_cents || 0), 0);
  return Number(netClaimCents) - paid;
}

const blank = (v, max) => {
  const s = v == null ? '' : String(v).trim();
  return s ? s.slice(0, max) : null;
};

export async function listPayments(scope, estimateId) {
  const rows = await q("SELECT id, amount_cents, DATE_FORMAT(paid_on, '%Y-%m-%d') AS paid_on, method, note FROM field_estimate_payments WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY paid_on IS NULL, paid_on, id", [estimateId, scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), amount_cents: Number(r.amount_cents), paid_on: r.paid_on || null, method: r.method || null, note: r.note || null }));
}

export async function recordPayment(db, scope, estimate, input = {}) {
  const amount = input.amount != null && String(input.amount).trim() !== '' ? paymentAmountCents(String(input.amount)) : paymentAmountCents(input.amount_cents);
  if (amount == null) fail(400, 'Type a payment amount. An empty amount is not saved.');
  const paidOn = dateOf(input.paid_on, 'Payment date');
  const method = blank(input.method, 40);
  const note = blank(input.note, 500);
  const r = await db.run('INSERT INTO field_estimate_payments (workspace_id, project_id, estimate_id, amount_cents, paid_on, method, note, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, estimate.id, amount, paidOn, method, note, scope.userId ?? null]);
  await writeLog(db, scope, estimate.job_id, 'estimate', `Estimate #${estimate.id}: payment recorded`);
  return { id: Number(r.insertId), estimate_id: estimate.id, amount_cents: amount, paid_on: paidOn, method, note };
}
