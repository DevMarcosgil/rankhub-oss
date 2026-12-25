// Documents money, JobNimbus parity batch 6 (migration 109): credit memos applied to invoices (JN-108), manual
// payment reversal (JN-109) and move (JN-105), named tax rates (JN-277) and display-only financing (JN-090, JN-122).
// Bookkeeping only: payments capture is off, nothing here charges, refunds or calls a lender. Integer cents.
//   invoice balance = total - paid - credited          (credited = credit memos applied to it)
//   credit remaining = total - applied                 (a credit's paid_cents holds what has been applied)
// Every rule below refuses rather than let a balance or a remaining credit go below zero.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { money, recompute } from './payments.js';
import * as books from '../books/hooks.js'; // Books P2: posting hooks

// ---------- pure math ----------
const big = v => BigInt(v ?? 0);
export function invoiceBalance(inv) {
  return big(inv.total_cents) - big(inv.paid_cents) - big(inv.credited_cents);
}
export function creditRemaining(cr) {
  return big(cr.total_cents) - big(cr.paid_cents);
}
// Invoice status from its money: nothing covered = issued, some = partial, all = paid.
export function invoiceStatus(total, paid, credited) {
  const covered = big(paid) + big(credited);
  if (covered <= 0n) return 'issued';
  return covered >= big(total) ? 'paid' : 'partial';
}
// Applying `amount` of a credit to an invoice. Both must be issued; the amount must fit the invoice balance and
// what is left on the credit. Returns the new figures; throws (400/409) otherwise.
export function applyCreditMath(invoice, credit, amount) {
  const a = big(amount);
  if (a <= 0n) fail(400, 'Amount must be more than zero');
  if (!['issued', 'partial'].includes(invoice.status)) fail(409, `This invoice is ${invoice.status}`);
  if (!['issued', 'partial'].includes(credit.status)) fail(409, `This credit is ${credit.status}`);
  const bal = invoiceBalance(invoice); const left = creditRemaining(credit);
  if (a > bal) fail(400, `Amount is more than the invoice balance of ${money(bal)}`);
  if (a > left) fail(400, `Amount is more than the ${money(left)} left on the credit`);
  const credited = big(invoice.credited_cents) + a; const applied = big(credit.paid_cents) + a;
  return {
    invoice: { credited_cents: credited, balance_cents: big(invoice.total_cents) - big(invoice.paid_cents) - credited, status: invoiceStatus(invoice.total_cents, invoice.paid_cents, credited) },
    credit: { paid_cents: applied, remaining_cents: big(credit.total_cents) - applied, status: applied >= big(credit.total_cents) ? 'applied' : 'partial' },
  };
}
// Reversing a recorded payment: a negative row of the same amount; the invoice's paid total drops by it.
export function reversalMath(invoice, payment) {
  const amt = big(payment.amount_cents);
  if (payment.reversal_of != null) fail(409, 'This row is itself a reversal');
  if (payment.reversed_at) fail(409, 'This payment was already reversed');
  if (amt <= 0n) fail(409, 'Only a recorded payment can be reversed');
  if (amt > big(invoice.paid_cents)) fail(409, 'The invoice shows less paid than this payment; refresh and check its payments');
  const paid = big(invoice.paid_cents) - amt;
  return { amount_cents: -amt, paid_cents: paid, status: invoiceStatus(invoice.total_cents, paid, invoice.credited_cents) };
}

// Monthly payment for a typed financing term, in cents. Standard amortization P*r / (1 - (1+r)^-n) with r = APR/12,
// rounded half up to the cent; at 0% APR it is P/n rounded UP so n payments always cover the amount.
export function monthlyPayment(principalCents, aprBp, months) {
  const p = Number(principalCents); const n = Number(months); const apr = Number(aprBp);
  if (!Number.isFinite(p) || p <= 0 || !Number.isInteger(n) || n <= 0 || !Number.isFinite(apr) || apr < 0) return 0;
  if (apr === 0) return Math.ceil(p / n);
  const r = apr / 10000 / 12;
  return Math.round((p * r) / (1 - Math.pow(1 + r, -n)));
}
export function financingLines(totalCents, options) {
  return options.filter(o => Number(o.active ?? 1)).map(o => ({ id: o.id, label: o.label, apr_bp: Number(o.apr_bp), months: Number(o.months), monthly_cents: monthlyPayment(totalCents, o.apr_bp, o.months) }))
    .filter(o => o.monthly_cents > 0);
}
export function aprOf(v) {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'APR is a percent like 0, 7.99 or 12.5');
  const bp = Math.round(Number(s) * 100);
  if (bp > 9999) fail(400, 'APR must be under 100%');
  return bp;
}
export function monthsOf(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 360) fail(400, 'Months must be a whole number from 1 to 360');
  return n;
}
// A rate is stored in whole basis points (6.25% = 625), so the typed percent may carry at most two decimals; a third
// decimal would be silently rounded, so it is refused with the reason instead.
export function rateOf(v) {
  const s = String(v ?? '').trim().replace(/%$/, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'Tax rate is a percent with at most 2 decimals, like 6 or 6.25');
  const [w, f = ''] = s.split('.');
  const bp = Number(w) * 100 + Number((f + '00').slice(0, 2));
  if (bp > 3000) fail(400, 'Tax rate above 30% is not accepted');
  return bp;
}

// ---------- DB ----------
async function lockDoc(db, scope, id, label = 'Document') {
  const d = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, label), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, `${label} not found`);
  return d;
}
// Two documents locked in id order so two overlapping requests cannot deadlock.
async function lockPair(db, scope, aId, bId, aLabel, bLabel) {
  const [a, b] = [idOf(aId, aLabel), idOf(bId, bLabel)];
  if (a === b) fail(400, 'Pick two different documents');
  if (a < b) { const x = await lockDoc(db, scope, a, aLabel); return [x, await lockDoc(db, scope, b, bLabel)]; }
  const y = await lockDoc(db, scope, b, bLabel); return [await lockDoc(db, scope, a, aLabel), y];
}

export async function applyCredit(scope, input) {
  const amountIn = String(input.amount ?? '').replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(amountIn)) fail(400, 'Amount must be a dollar amount like 250.00');
  const [w, f = ''] = amountIn.split('.'); const amount = BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
  return tx(async db => {
    const [credit, invoice] = await lockPair(db, scope, input.credit_id ?? input.document_id, input.invoice_id, 'Credit', 'Invoice');
    if (credit.kind !== 'credit') fail(400, 'Not a credit');
    if (invoice.kind !== 'invoice') fail(400, 'Credits apply to invoices');
    if (String(credit.contact_id) !== String(invoice.contact_id)) fail(400, 'The credit and the invoice belong to different customers');
    const m = applyCreditMath(invoice, credit, amount);
    const ins = await db.run('INSERT INTO crm_credit_applications (workspace_id, project_id, credit_id, invoice_id, amount_cents, applied_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, credit.id, invoice.id, amount.toString(), scope.userId ?? null]);
    await db.run('UPDATE crm_documents SET paid_cents=?, status=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [m.credit.paid_cents.toString(), m.credit.status, credit.id]);
    await db.run('UPDATE crm_documents SET credited_cents=?, status=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [m.invoice.credited_cents.toString(), m.invoice.status, invoice.id]);
    await books.creditApplied(db, scope, ins.insertId); // Books: Dr income (+ tax), Cr A/R (accrual)
    await activity(db, scope, 'credit.applied', credit.id, `${credit.number} -> ${invoice.number}: ${money(amount)}`);
    return { id: invoice.id, credit_id: credit.id, invoice_status: m.invoice.status, credit_status: m.credit.status, balance_cents: Number(m.invoice.balance_cents) };
  });
}

// receivedOn: null = today (a refund or a bounced check happens now); a move passes the original payment's date so
// both of its rows stay on the day the money actually came in (reports by received_on do not shift).
async function reverseRow(db, scope, doc, p, reference, receivedOn = null) {
  const m = reversalMath(doc, p);
  await db.run(`INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, reference, received_on, request_key, recorded_by, reversal_of) VALUES (?,?,?,?,?,?,${receivedOn ? '?' : 'CURDATE()'},?,?,?)`,
    [scope.workspaceId, scope.projectId, doc.id, m.amount_cents.toString(), p.method, reference.slice(0, 120), ...(receivedOn ? [receivedOn] : []), crypto.randomUUID(), scope.userId ?? null, p.id]);
  await db.run('UPDATE crm_manual_payments SET reversed_at=NOW() WHERE id=?', [p.id]);
  await db.run('UPDATE crm_documents SET paid_cents=?, status=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [m.paid_cents.toString(), m.status, doc.id]);
  return m;
}
async function lockPayment(db, scope, id) {
  const p = await db.get('SELECT * FROM crm_manual_payments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Payment'), scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Payment not found');
  return p;
}
// A refund by check or cash, or a bounced check: the payment stays, a negative row cancels it.
export async function reversePayment(scope, input) {
  const why = str(input.reason, { max: 80, label: 'Reason' });
  return tx(async db => {
    const { doc, m } = await reversePaymentIn(db, scope, input.payment_id, why);
    return { id: doc.id, status: m.status, paid_cents: Number(m.paid_cents) };
  });
}
// The reversal itself, inside the caller's transaction (wave 2 lane 17: an online refund reverses its payment here, in the same
// transaction that records the refund). Same steps as the manual reversal above, same Books reversal.
export async function reversePaymentIn(db, scope, paymentId, why = '') {
  const p0 = await db.get('SELECT document_id FROM crm_manual_payments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(paymentId, 'Payment'), scope.workspaceId, scope.projectId]);
  if (!p0) fail(404, 'Payment not found');
  const doc = await lockDoc(db, scope, p0.document_id, 'Invoice');
  const p = await lockPayment(db, scope, paymentId);
  const m = await reverseRow(db, scope, doc, p, `Reversal of payment #${p.id}${why ? `: ${why}` : ''}`);
  await books.paymentReversed(db, scope, p.id); // Books: reverses the payment entry, dated today like the CRM reversal row
  await (await import('./gift-cards.js')).onPaymentReversed(db, scope, p); // 273: a gift card payment puts the money back on the card
  await (await import('./affiliates.js')).onPaymentReversed(db, scope, p); // GHL lane 12 (297): a commission still pending on this payment is denied
  if (m.status !== 'paid') await (await import('./pay-store.js')).voidCommission(db, scope, doc.id); // wave 2 lane 17: no longer paid, no commission
  await activity(db, scope, 'payment.reversed', doc.id, `${doc.number}: ${money(p.amount_cents)} by ${p.method} reversed${why ? ` (${why})` : ''}`);
  return { doc, m, payment: p };
}
// Moves a recorded payment to another issued invoice of the same customer: a reversal on the first invoice and a new
// payment (same method, amount and received date) on the second, both logged.
export async function movePayment(scope, input) {
  return tx(async db => {
    const p0 = await db.get('SELECT document_id FROM crm_manual_payments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.payment_id, 'Payment'), scope.workspaceId, scope.projectId]);
    if (!p0) fail(404, 'Payment not found');
    const [from, to] = await lockPair(db, scope, p0.document_id, input.to_document_id, 'Invoice', 'Target invoice');
    const p = await lockPayment(db, scope, input.payment_id);
    if (to.kind !== 'invoice') fail(400, 'Payments move to invoices');
    if (p.method === 'giftcard') fail(409, 'A gift card payment cannot be moved. Reverse it (the money goes back on the card) and redeem the card again.');
    if (String(to.contact_id) !== String(from.contact_id)) fail(400, 'The target invoice belongs to another customer');
    if (!['issued', 'partial'].includes(to.status)) fail(409, `The target invoice is ${to.status}`);
    const amount = big(p.amount_cents);
    if (amount > invoiceBalance(to)) fail(400, `The payment is more than the target balance of ${money(invoiceBalance(to))}`);
    const m = await reverseRow(db, scope, from, p, `Moved to ${to.number}`, p.received_on);
    await books.paymentReversed(db, scope, p.id, { date: p.received_on }); // Books: the "from" half, on the original date
    const r = await db.run('INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, reference, received_on, request_key, recorded_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, to.id, amount.toString(), p.method, `Moved from ${from.number}${p.reference ? ` (${p.reference})` : ''}`.slice(0, 120), p.received_on, crypto.randomUUID(), scope.userId ?? null]);
    const paid = big(to.paid_cents) + amount;
    const status = invoiceStatus(to.total_cents, paid, to.credited_cents);
    await db.run('UPDATE crm_documents SET paid_cents=?, status=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [paid.toString(), status, to.id]);
    await books.paymentRecorded(db, scope, r.insertId); // Books: the "to" half posts as a new payment
    await activity(db, scope, 'payment.moved', from.id, `${money(amount)} by ${p.method} moved ${from.number} -> ${to.number}`);
    await activity(db, scope, 'payment.moved', to.id, `${money(amount)} by ${p.method} moved ${from.number} -> ${to.number}`);
    return { id: to.id, from_id: from.id, from_status: m.status, status, payment_id: r.insertId };
  });
}

export async function creditsForDocument(scope, doc) {
  const col = doc.kind === 'credit' ? 'credit_id' : 'invoice_id';
  return q(`SELECT a.*, c.number AS credit_number, i.number AS invoice_number FROM crm_credit_applications a JOIN crm_documents c ON c.id=a.credit_id JOIN crm_documents i ON i.id=a.invoice_id
    WHERE a.workspace_id=? AND a.${col}=? ORDER BY a.id`, [scope.workspaceId, doc.id]);
}
// Issued invoices of the same customer with a balance: targets for a credit or a moved payment.
export async function openInvoicesFor(scope, contactId, exceptId = 0) {
  return q(`SELECT id, number, total_cents, paid_cents, credited_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND contact_id=? AND kind='invoice' AND status IN ('issued','partial') AND id<>?
    AND total_cents - paid_cents - credited_cents > 0 ORDER BY id DESC LIMIT 50`, [scope.workspaceId, scope.projectId, contactId, exceptId]);
}

// ---------- named tax rates ----------
// archived: false = live rates only (the draft picker), true = every rate with archived ones last (Settings, so an
// archived name can be found and unarchived instead of colliding with a new one).
export async function listTaxRates(scope, { archived = false } = {}) {
  return q(`SELECT * FROM crm_tax_rates WHERE workspace_id=? AND project_id=?${archived ? '' : ' AND archived_at IS NULL'} ORDER BY archived_at IS NOT NULL, is_default DESC, name LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
const DUP_NAME = 'A tax rate with this name exists';
// Names are unique per project (uq_crm_tax_rate_name), archived ones included: the message says which it is.
async function nameTaken(db, scope, name, exceptId = 0) {
  const r = await db.get('SELECT id, archived_at FROM crm_tax_rates WHERE project_id=? AND name=? AND id<>?', [scope.projectId, name, exceptId]);
  if (r) fail(409, r.archived_at ? `${DUP_NAME} (archived). Unarchive it in the list instead of adding it again.` : DUP_NAME);
}
// New documents start from crm_payment_settings.tax_rate_bp, so the default named rate is mirrored there; when the
// default is archived or stops being the default, that mirror goes back to 0% (no stale rate on new drafts).
async function mirrorDefault(db, scope, bp) {
  await db.run('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?) ON DUPLICATE KEY UPDATE tax_rate_bp=VALUES(tax_rate_bp), updated_at=CURRENT_TIMESTAMP(3)', [scope.projectId, scope.workspaceId, bp]);
}
export async function saveTaxRate(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Tax rate name' });
  const bp = rateOf(input.rate);
  const yes = v => ['1', 'true', 'on'].includes(String(v ?? ''));
  const archive = yes(input.archived);
  const isDefault = yes(input.is_default) && !archive ? 1 : 0;
  try {
    return await tx(async db => {
      let id; let wasDefault = false;
      if (input.tax_rate_id) {
        const r = await db.get('SELECT id, is_default, archived_at FROM crm_tax_rates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.tax_rate_id, 'Tax rate'), scope.workspaceId, scope.projectId]);
        if (!r) fail(404, 'Tax rate not found');
        await nameTaken(db, scope, name, r.id);
        wasDefault = !!Number(r.is_default);
        await db.run('UPDATE crm_tax_rates SET name=?, rate_bp=?, is_default=?, archived_at=? WHERE id=?', [name, bp, isDefault, archive ? (r.archived_at || new Date()) : null, r.id]);
        id = r.id;
      } else {
        await nameTaken(db, scope, name);
        id = (await db.run('INSERT INTO crm_tax_rates (workspace_id, project_id, name, rate_bp, is_default, archived_at) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, bp, isDefault, archive ? new Date() : null])).insertId;
      }
      if (isDefault) {
        await db.run('UPDATE crm_tax_rates SET is_default=0 WHERE workspace_id=? AND project_id=? AND id<>?', [scope.workspaceId, scope.projectId, id]);
        await mirrorDefault(db, scope, bp);
      } else if (wasDefault) {
        await mirrorDefault(db, scope, 0);
      }
      await activity(db, scope, 'tax_rate.saved', id, `${name} ${(bp / 100).toFixed(2)}%${archive ? ' (archived)' : ''}${isDefault ? ' (default)' : wasDefault ? ' (no longer default)' : ''}`);
      return { id, is_default: isDefault, archived: archive };
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') fail(409, DUP_NAME); // two saves racing on one name
    throw e;
  }
}
// Picks a named rate for a draft document: copies its rate (later edits to the named rate never change a document).
export async function setDocumentTaxRate(scope, input) {
  return tx(async db => {
    const d = await lockDoc(db, scope, input.document_id);
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(d.revision)) fail(409, 'This document changed. Refresh before saving.');
    if (d.status !== 'draft') fail(409, 'Only drafts can be edited');
    let rate = null;
    if (input.tax_rate_id) {
      rate = await db.get('SELECT * FROM crm_tax_rates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.tax_rate_id, 'Tax rate'), scope.workspaceId, scope.projectId]);
      if (!rate) fail(404, 'Tax rate not found');
    }
    await db.run('UPDATE crm_documents SET tax_rate_id=?, tax_rate_bp=? WHERE id=?', [rate ? rate.id : null, rate ? rate.rate_bp : d.tax_rate_bp, d.id]);
    const t = await recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id]));
    return { id: d.id, tax_rate_bp: rate ? rate.rate_bp : d.tax_rate_bp, total_cents: Number(t.total) };
  });
}

// ---------- financing options (display only) ----------
export async function listFinancing(scope, { activeOnly = false } = {}) {
  return q(`SELECT * FROM crm_financing_options WHERE workspace_id=? AND project_id=?${activeOnly ? ' AND active=1' : ''} ORDER BY active DESC, months, id LIMIT 20`, [scope.workspaceId, scope.projectId]);
}
export async function saveFinancing(scope, input) {
  const label = str(input.label, { max: 80, min: 1, label: 'Label' });
  const apr = aprOf(input.apr); const months = monthsOf(input.months);
  const active = input.active === undefined ? 1 : (['1', 'true', 'on'].includes(String(input.active)) ? 1 : 0);
  if (input.financing_id) {
    const r = await one('SELECT id FROM crm_financing_options WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.financing_id, 'Financing option'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Financing option not found');
    await q('UPDATE crm_financing_options SET label=?, apr_bp=?, months=?, active=? WHERE id=?', [label, apr, months, active, r.id]);
    return { id: r.id };
  }
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_financing_options WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 20) fail(400, 'Use up to 20 financing options');
  const r = await q('INSERT INTO crm_financing_options (workspace_id, project_id, label, apr_bp, months, active) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, label, apr, months, active]);
  return { id: r.insertId };
}
// For the public estimate page: the business's active terms against this estimate's total.
export async function publicFinancing(doc) {
  if (!doc || doc.kind !== 'estimate' || doc.status === 'void') return [];
  const rows = await q('SELECT * FROM crm_financing_options WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY months, id LIMIT 20', [doc.workspace_id, doc.project_id]).catch(() => []);
  return financingLines(Number(doc.total_cents), rows);
}
