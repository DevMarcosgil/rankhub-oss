// The hourly payments sweep (GHL parity wave 2, lane 17): one job, crm_pay_sweeps, that re-queues itself every hour.
//   abandoned checkout   a pending order older than 60 minutes with no payment raises the Abandoned Checkout trigger, once (orders.abandoned_at).
//   coupon expired       a coupon past its last day raises Coupon Code Expired once (coupons.expiry_noted_at), for each customer who used it.
//   late fees            an open invoice past its due date plus the grace days gets a late fee INVOICE (a new invoice for the fee; the original
//                        is frozen and never edited). One row in crm_late_fee_log per (invoice, nth fee), so a repeated run adds nothing.
//   booking holds        a public booking whose deposit invoice is unpaid past its hold is cancelled (src/crm/booking-pay.js).
//   gift cards           a paid order whose gift card or message did not finish is finished.
//   reminders            W6.1: an open invoice with a before, on or after-due reminder rule gets that message once (a draft while sending is off).
//   contract_expiry      W6.3: a contract sent for signature whose link ends within the warning days: the team is alerted and, while Outbound email is on, the signer is written once.
// Every step is safe to run twice. Nothing is charged or sent here: fees are invoices, messages follow the usual gates.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { emitEvent } from './events.js';
import { createDocument, addLine, finalize, money } from './payments.js';
import { teamAlert } from './pay-prefs.js';
import { dollarsText } from './order-math.js';
import { businessDay } from '../field/store.js';
import { expireUnpaid } from './booking-pay.js';
import { fulfillGiftCards } from './pay-store.js';
import { tx } from './store.js';
import { runReminders } from './pay-invoice-w61.js'; // W6.1 GHL-143: invoice reminders before, on and after the due date

export const SWEEP_JOB = 'crm_pay_sweeps';
export const ABANDON_MINUTES = 60;
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);
const day = (v) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(`${day(b)}T00:00:00Z`) - Date.parse(`${day(a)}T00:00:00Z`)) / 86400000);

// The late fee for a balance. Pure.
export function lateFeeCents(opts, balanceCents) {
  if (opts.late_fee_kind === 'fixed') return big(opts.late_fee_cents);
  if (opts.late_fee_kind === 'percent') return roundDiv(big(balanceCents) * big(opts.late_fee_bp), 10000n);
  return 0n;
}
// Whether the next fee (number `seq`, 1-based) is due. Pure. last = the day the previous fee was applied, or null.
export function lateFeeDue(opts, { dueDate, today, seq, lastAppliedOn }) {
  if (opts.late_fee_kind === 'off' || !dueDate) return false;
  if (seq > Number(opts.late_fee_max)) return false;
  if (seq === 1) return daysBetween(dueDate, today) > Number(opts.late_fee_grace_days);
  const gap = Number(opts.late_fee_repeat_days);
  return gap > 0 && lastAppliedOn != null && daysBetween(lastAppliedOn, today) >= gap;
}

export async function abandonedCheckouts() {
  const rows = await q(`SELECT o.* FROM crm_orders o WHERE o.status='pending' AND o.pay_method='online' AND o.abandoned_at IS NULL AND o.created_at <= DATE_SUB(NOW(), INTERVAL ${ABANDON_MINUTES} MINUTE) AND o.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY) ORDER BY o.id LIMIT 200`);
  let n = 0;
  for (const o of rows) {
    await tx(async (db) => {
      const claim = await db.run("UPDATE crm_orders SET abandoned_at=NOW() WHERE id=? AND workspace_id=? AND status='pending' AND abandoned_at IS NULL", [o.id, o.workspace_id]);
      if (!claim.affectedRows) return;
      await emitEvent(db, { workspaceId: o.workspace_id, projectId: o.project_id, userId: null }, 'abandoned_checkout', o.contact_id, { order_id: Number(o.id), order_number: o.number, total_cents: Number(o.total_cents), link_id: o.link_id ? Number(o.link_id) : null });
      await teamAlert(db, { workspaceId: o.workspace_id, projectId: o.project_id, userId: null }, 'abandoned', { title: `Checkout ${o.number} was left unpaid`, body: `${money(o.total_cents)} order still pending after ${ABANDON_MINUTES} minutes`, url: `/crm/payments?project=${o.project_id}&tab=abandoned` });
      n++;
    });
  }
  return n;
}
// The sweep looks across every workspace on purpose (it is the worker, not a request), so these two reads carry no workspace filter.
const EXPIRED_COUPONS_SQL = 'SELECT * FROM crm_coupons WHERE archived_at IS NULL AND expiry_noted_at IS NULL AND ends_on IS NOT NULL AND ends_on < ? ORDER BY id LIMIT 200';
const LATE_FEE_PROJECTS_SQL = "SELECT * FROM crm_pay_options WHERE late_fee_kind IN ('fixed','percent') LIMIT 2000";
export async function expiredCoupons(today = businessDay().date) {
  const rows = await q(EXPIRED_COUPONS_SQL, [today]);
  let n = 0;
  for (const c of rows) {
    await tx(async (db) => {
      const claim = await db.run('UPDATE crm_coupons SET expiry_noted_at=NOW() WHERE id=? AND workspace_id=? AND expiry_noted_at IS NULL', [c.id, c.workspace_id]);
      if (!claim.affectedRows) return;
      const who = await db.all('SELECT DISTINCT contact_id FROM crm_coupon_redemptions WHERE coupon_id=? AND workspace_id=? LIMIT 200', [c.id, c.workspace_id]);
      for (const w of who) await emitEvent(db, { workspaceId: c.workspace_id, projectId: c.project_id, userId: null }, 'coupon_code_expired', w.contact_id, { coupon_id: Number(c.id), code: c.code, ended_on: day(c.ends_on) });
      n++;
    });
  }
  return n;
}
export async function lateFees(today = businessDay().date) {
  const projects = await q(LATE_FEE_PROJECTS_SQL);
  let made = 0;
  for (const opts of projects) {
    const scope = { workspaceId: opts.workspace_id, projectId: opts.project_id, userId: null };
    const docs = await q("SELECT * FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial') AND due_date IS NOT NULL AND due_date < ? AND title NOT LIKE 'Late fee for %' ORDER BY id LIMIT 500", [scope.workspaceId, scope.projectId, today]);
    for (const d of docs) {
      const last = await one('SELECT * FROM crm_late_fee_log WHERE document_id=? AND workspace_id=? ORDER BY seq DESC LIMIT 1', [d.id, scope.workspaceId]);
      let seq = last ? Number(last.seq) : 0;
      if (last && !last.fee_document_id) { await makeFee(scope, d, last, opts); made++; continue; } // a fee that was claimed but never finished
      seq += 1;
      if (!lateFeeDue(opts, { dueDate: d.due_date, today, seq, lastAppliedOn: last ? last.applied_on : null })) continue;
      const balance = big(d.total_cents) - big(d.paid_cents) - big(d.credited_cents ?? 0);
      const fee = lateFeeCents(opts, balance);
      if (fee < 1n) continue;
      const ins = await q('INSERT IGNORE INTO crm_late_fee_log (workspace_id, project_id, document_id, seq, fee_cents, applied_on) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, d.id, seq, fee.toString(), today]);
      if (!ins.affectedRows) continue;
      await makeFee(scope, d, { seq, fee_cents: fee.toString() }, opts);
      made++;
    }
  }
  return made;
}
async function makeFee(scope, d, row, opts) {
  const fee = big(row.fee_cents);
  const doc = await createDocument(scope, { kind: 'invoice', contact_id: d.contact_id, title: `Late fee for ${d.number}`.slice(0, 160), tax_rate: '0' });
  await addLine(scope, { document_id: doc.id, description: `Late fee, invoice ${d.number}${Number(row.seq) > 1 ? ` (fee ${row.seq})` : ''}`, quantity: '1', unit_price: dollarsText(fee), taxable: '0' });
  await finalize(scope, { document_id: doc.id });
  await q('UPDATE crm_documents SET source_document_id=?, due_date=DATE_ADD(CURDATE(), INTERVAL 14 DAY) WHERE id=? AND workspace_id=? AND project_id=?', [d.id, doc.id, scope.workspaceId, scope.projectId]);
  await q('UPDATE crm_late_fee_log SET fee_document_id=? WHERE document_id=? AND seq=? AND workspace_id=?', [doc.id, d.id, row.seq, scope.workspaceId]);
  void opts;
  return doc.id;
}
export async function giftCardRetries() {
  const rows = await q("SELECT DISTINCT s.order_id, s.workspace_id, s.project_id FROM crm_gift_card_sales s JOIN crm_orders o ON o.id=s.order_id AND o.workspace_id=s.workspace_id WHERE o.status='paid' AND (s.card_id IS NULL OR s.sent_at IS NULL) AND s.created_at <= DATE_SUB(NOW(), INTERVAL 5 MINUTE) LIMIT 100");
  let n = 0;
  for (const r of rows) { const out = await fulfillGiftCards({ workspaceId: r.workspace_id, projectId: r.project_id, userId: null }, r.order_id); n += out.made; }
  return n;
}
export async function runSweeps({ log = () => {} } = {}) {
  const out = {};
  for (const [k, fn] of [['abandoned', abandonedCheckouts], ['coupons', expiredCoupons], ['late_fees', lateFees], ['bookings', expireUnpaid], ['gift_cards', giftCardRetries], ['reminders', runReminders], ['contract_expiry', async () => (await import('./contract-w63.js')).sweepContractExpiry()]]) {
    try { out[k] = await fn(); } catch (e) { out[k] = `error: ${e.message}`; log('error', `pay sweep ${k}: ${e.message}`); }
  }
  return out;
}
export async function ensureSweepJob() {
  try { return await enqueue(SWEEP_JOB, { key: SWEEP_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(SWEEP_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runSweeps({ log });
  return { done: false, next: new Date(Date.now() + 3600000), payload: { ...job.payload, last: result } };
});
