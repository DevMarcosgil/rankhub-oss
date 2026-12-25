// Payment at booking (GHL parity wave 2, lane 17; migration 315): deposits and full payment for public bookings, priced per seat.
// A calendar's rule says off, a fixed deposit, a percent deposit or the full price (one seat's price times the seats booked). When a
// visitor books on /b/<token> and online payment is on for bookings, the booking is made as always, an invoice for the amount is issued,
// and the receipt carries a pay link. The slot is held for the rule's minutes: if the invoice is still unpaid then (src/crm/pay-sweeps.js)
// the appointment is cancelled and the invoice voided. With online payment off, or no rule, booking works exactly as before.
// Only public bookings are charged; a booking a person makes in the app never is. The amount is the rule's number, never invented.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { centsOf, money, createDocument, addLine, finalize, voidDocument, documentLink } from './payments.js';
import { applyCoupon, removeCoupon } from './catalog.js';
import { couponCode, couponProblem } from './pay-math.js';
import { businessDay } from '../field/store.js';
import { appointmentAccess, levelOf } from './calendar-w32.js';
import { dollarsText } from './order-math.js';
import { resolveStatus, startInvoicePayment, chargeSavedCard, MIN_ONLINE_CENTS } from './online-pay.js';
import { uuidFrom } from './processor/index.js';
import { config } from '../config.js';

export const MODES = ['off', 'deposit_fixed', 'deposit_percent', 'full'];
// Batch R2 D-A2-025: the pay-later providers' own minimums (USD cents) for a booking payment to offer them at all.
export const PAY_LATER_MIN = { klarna: 3500, affirm: 5000 };
/** Pure: the pay-later methods an amount may offer (empty under every minimum). */
export const payLaterMethods = (amountCents) => Object.entries(PAY_LATER_MIN).filter(([, min]) => Number(amountCents) >= min).map(([m]) => m);
export const payLaterOn = () => config.crm?.bookingPayLater === true;
export const cardFileOn = () => config.crm?.bookingCardFile === true;
// W3.3 D-A2-028: what a repeating booking pays. first = the first visit only (the way it always worked); all = every visit, in one invoice.
export const SERIES_PAY = ['first', 'all'];
const big = (v) => BigInt(v ?? 0);
const roundDiv = (n, d) => (n * 2n + d) / (2n * d);

// The amount one booking owes. Pure. seats >= 1; visits only counts when the rule's series_pay is 'all'. A fixed deposit is one deposit for the
// whole booking, and a percent deposit is a share of everything the invoice covers.
export function bookingAmount(rule, seats = 1, visits = 1) {
  const v = rule.series_pay === 'all' ? Math.max(1, Number(visits) || 1) : 1;
  const full = big(rule.price_seat_cents) * BigInt(Math.max(1, seats)) * BigInt(v);
  if (rule.mode === 'full') return full;
  if (rule.mode === 'deposit_fixed') return full > 0n && big(rule.deposit_cents) > full ? full : big(rule.deposit_cents);
  if (rule.mode === 'deposit_percent') return roundDiv(full * big(rule.percent_bp), 10000n);
  return 0n;
}
export async function getRule(scope, calendarId) {
  return (await one('SELECT * FROM crm_booking_pay_rules WHERE workspace_id=? AND project_id=? AND calendar_id=?', [scope.workspaceId, scope.projectId, idOf(calendarId, 'Calendar')]))
    || { calendar_id: Number(calendarId), mode: 'off', price_seat_cents: 0, deposit_cents: 0, percent_bp: 0, hold_minutes: 30, label: '', series_pay: 'first', pay_later: 0, keep_card: 0, no_show_fee_cents: 0 };
}
export async function listRules(scope) {
  return q(`SELECT c.id AS calendar_id, c.name AS calendar_name, COALESCE(r.mode,'off') AS mode, COALESCE(r.price_seat_cents,0) AS price_seat_cents, COALESCE(r.deposit_cents,0) AS deposit_cents, COALESCE(r.percent_bp,0) AS percent_bp, COALESCE(r.hold_minutes,30) AS hold_minutes, COALESCE(r.label,'') AS label, COALESCE(r.series_pay,'first') AS series_pay, COALESCE(r.pay_later,0) AS pay_later, COALESCE(r.keep_card,0) AS keep_card, COALESCE(r.no_show_fee_cents,0) AS no_show_fee_cents
    FROM crm_calendars c LEFT JOIN crm_booking_pay_rules r ON r.calendar_id=c.id AND r.workspace_id=c.workspace_id WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.id`, [scope.workspaceId, scope.projectId]);
}
export async function saveRule(scope, input) {
  const mode = MODES.includes(input.mode) ? input.mode : fail(400, 'Choose off, a fixed deposit, a percent deposit or full payment');
  const cal = await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.calendar_id, 'Calendar'), scope.workspaceId, scope.projectId]);
  if (!cal) fail(404, 'Calendar not found');
  const price = input.price_seat !== undefined && input.price_seat !== '' ? centsOf(input.price_seat, 'Price per seat') : 0n;
  const deposit = input.deposit !== undefined && input.deposit !== '' ? centsOf(input.deposit, 'Deposit') : 0n;
  let bp = 0;
  if (input.percent !== undefined && input.percent !== '') { const s = String(input.percent).trim(); if (!/^\d+(\.\d{1,2})?$/.test(s) || Number(s) <= 0 || Number(s) > 100) fail(400, 'Percent is above 0 and at most 100'); bp = Math.round(Number(s) * 100); }
  if (mode === 'full' && price < BigInt(MIN_ONLINE_CENTS)) fail(400, `Set a price per seat of at least ${money(MIN_ONLINE_CENTS)}`);
  if (mode === 'deposit_fixed' && deposit < BigInt(MIN_ONLINE_CENTS)) fail(400, `A deposit is at least ${money(MIN_ONLINE_CENTS)}`);
  if (mode === 'deposit_percent' && (!bp || price <= 0n)) fail(400, 'A percent deposit needs the price per seat and the percent');
  const seriesPay = input.series_pay === undefined || input.series_pay === '' ? ((await one('SELECT series_pay FROM crm_booking_pay_rules WHERE calendar_id=? AND workspace_id=?', [cal.id, scope.workspaceId]))?.series_pay || 'first') : SERIES_PAY.includes(input.series_pay) ? input.series_pay : fail(400, 'Choose to charge the first visit or every visit');
  const hold = Number(input.hold_minutes ?? 30);
  if (!Number.isInteger(hold) || hold < 5 || hold > 1440) fail(400, 'Hold the slot for 5 to 1440 minutes');
  // Batch R2 D-A2-025 / D-A2-026: pay-later and card-on-file are read only while their flags are on; with a flag off
  // the saved values stay as they were and nothing downstream reads them.
  const prior = await one('SELECT pay_later, keep_card, no_show_fee_cents FROM crm_booking_pay_rules WHERE calendar_id=? AND workspace_id=?', [cal.id, scope.workspaceId]);
  const yes = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0;
  const payLater = payLaterOn() && input.pay_later !== undefined ? yes(input.pay_later) : Number(prior?.pay_later || 0);
  const keepCard = cardFileOn() && input.keep_card !== undefined ? yes(input.keep_card) : Number(prior?.keep_card || 0);
  let noShowFee = Number(prior?.no_show_fee_cents || 0);
  if (cardFileOn() && input.no_show_fee !== undefined && input.no_show_fee !== '') noShowFee = Number(centsOf(input.no_show_fee, 'No-show fee'));
  await q(`INSERT INTO crm_booking_pay_rules (workspace_id, project_id, calendar_id, mode, price_seat_cents, deposit_cents, percent_bp, hold_minutes, label, series_pay, pay_later, keep_card, no_show_fee_cents) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE mode=VALUES(mode), price_seat_cents=VALUES(price_seat_cents), deposit_cents=VALUES(deposit_cents), percent_bp=VALUES(percent_bp), hold_minutes=VALUES(hold_minutes), label=VALUES(label), series_pay=VALUES(series_pay), pay_later=VALUES(pay_later), keep_card=VALUES(keep_card), no_show_fee_cents=VALUES(no_show_fee_cents), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, cal.id, mode, price.toString(), deposit.toString(), bp, hold, str(input.label, { max: 80, label: 'Label' }), seriesPay, payLater, keepCard, noShowFee]);
  return { calendar_id: Number(cal.id), mode, series_pay: seriesPay, pay_later: !!payLater, keep_card: !!keepCard, no_show_fee_cents: noShowFee };
}

// W3.3 D-A2-027: the coupon box on the public booking page. Called BEFORE the booking is made so the visitor sees the problem and nothing is held.
// It only looks inside this calendar's own workspace and project, and says the same thing for a code that does not exist, one that expired and one
// that ran out, so the page cannot be used to learn which codes exist. The real redemption happens when the invoice is made (offer below).
export async function checkCoupon(cal, rawCode) {
  const text = String(rawCode ?? '').trim();
  if (!text) return null;
  const deny = () => fail(409, 'That coupon code cannot be used.');
  let code; try { code = couponCode(text); } catch { deny(); }
  const rule = await one('SELECT mode FROM crm_booking_pay_rules WHERE workspace_id=? AND project_id=? AND calendar_id=?', [cal.workspace_id, cal.project_id, cal.id]);
  if (!rule || rule.mode === 'off') return null; // nothing is charged on this calendar, so there is nothing to take off
  const c = await one('SELECT * FROM crm_coupons WHERE workspace_id=? AND project_id=? AND code=?', [cal.workspace_id, cal.project_id, code]);
  if (!c || (c.product_ids && String(c.product_ids) !== 'null' && String(c.product_ids) !== '[]')) deny(); // a coupon limited to products can never match a booking
  const used = Number((await one('SELECT COUNT(*) AS n FROM crm_coupon_redemptions WHERE workspace_id=? AND project_id=? AND coupon_id=? AND released_at IS NULL', [cal.workspace_id, cal.project_id, c.id])).n);
  if (couponProblem(c, { today: businessDay().date, redeemed: used })) deny();
  return code;
}

// After a public booking: the pay offer for the receipt, or null when this booking owes nothing or online payment is off.
// Safe to call twice for one appointment: it finds the invoice it already made (and the coupon already on it).
// opts.coupon is the code the visitor typed. The coupon engine (catalog.js applyCoupon) does the real checks and counts the use; if it refuses, the
// visitor is offered the full price with coupon_error saying why. A coupon that would leave less than the smallest online payment is refused too.
export async function offer(cal, receipt, opts = {}) {
  const scope = { workspaceId: cal.workspace_id, projectId: cal.project_id, userId: null };
  const rule = await one('SELECT * FROM crm_booking_pay_rules WHERE workspace_id=? AND project_id=? AND calendar_id=?', [scope.workspaceId, scope.projectId, cal.id]);
  if (!rule || rule.mode === 'off') return null;
  const st = await resolveStatus(scope, { channel: 'booking' });
  if (!st.ready) return null;
  const appt = await one('SELECT id, contact_id, seats, status FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? AND calendar_id=?', [idOf(receipt.id, 'Appointment'), scope.workspaceId, scope.projectId, cal.id]);
  if (!appt || appt.status === 'cancelled') return null;
  const seats = Math.max(1, Number(appt.seats) || 1);
  const visits = rule.series_pay === 'all' ? Math.max(1, Number(receipt.series?.count) || 1) : 1;
  const amount = bookingAmount(rule, seats, visits);
  if (amount < BigInt(MIN_ONLINE_CENTS)) return null;
  let bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=? AND workspace_id=?', [appt.id, scope.workspaceId]);
  if (bp && bp.status === 'paid') return { paid: true, amount_cents: Number(bp.amount_cents) };
  let couponError = '';
  if (!bp || !bp.document_id) {
    const title = `${cal.name} booking`.slice(0, 160);
    const d = await createDocument(scope, { kind: 'invoice', contact_id: appt.contact_id, title, tax_rate: '0', due_date: new Date().toISOString().slice(0, 10) });
    const what = visits > 1 ? `${cal.name} (${visits} visits${seats > 1 ? `, ${seats} seats` : ''})` : `${cal.name} (${seats} seat${seats > 1 ? 's' : ''})`;
    await addLine(scope, { document_id: d.id, description: rule.label || (rule.mode === 'full' ? what : `Deposit for ${cal.name}`), quantity: '1', unit_price: dollarsText(amount), taxable: '0' });
    let net = amount; let code = ''; let discount = 0n;
    if (opts.coupon) {
      try {
        const done = await applyCoupon(scope, { document_id: d.id, code: opts.coupon });
        if (BigInt(done.total_cents) < BigInt(MIN_ONLINE_CENTS)) { await removeCoupon(scope, { document_id: d.id }); fail(409, 'That coupon covers the whole booking. Ask the business for a free booking.'); }
        net = BigInt(done.total_cents); discount = amount - net; code = done.code;
      } catch (e) { if (!e.crm) throw e; couponError = 'That coupon could not be used.'; } // the reason stays out of the public page; the full price is offered
    }
    await finalize(scope, { document_id: d.id });
    const listTotal = big(rule.price_seat_cents) * BigInt(seats) * BigInt(rule.series_pay === 'all' ? visits : 1);
    await q('INSERT INTO crm_booking_payments (workspace_id, project_id, appointment_id, calendar_id, document_id, seats, visits, amount_cents, list_total_cents, coupon_code, discount_cents, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL ? MINUTE)) ON DUPLICATE KEY UPDATE document_id=COALESCE(document_id, VALUES(document_id))',
      [scope.workspaceId, scope.projectId, appt.id, cal.id, d.id, seats, visits, net.toString(), listTotal.toString(), code, discount.toString(), Number(rule.hold_minutes)]);
    bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=? AND workspace_id=?', [appt.id, scope.workspaceId]);
  }
  if (bp.status !== 'pending') return null;
  const back = `${String(config.appUrl || '').replace(/\/+$/, '')}${receipt.manage_path}`;
  // Batch R2 D-A2-025: this calendar's pay-later switch adds Klarna / Affirm to this one session, above their minimums.
  const later = payLaterOn() && Number(rule.pay_later) ? payLaterMethods(Number(bp.amount_cents)) : [];
  // Batch R2 D-A2-026: this calendar's keep-a-card switch saves the card on this session even when the workspace does not save cards generally.
  const out = await startInvoicePayment(scope, { document_id: bp.document_id, request_key: uuidFrom(`bk:${appt.id}`) }, { channel: 'booking', source: 'booking', successUrl: back, cancelUrl: back, extraMethods: later, saveCard: cardFileOn() && Number(rule.keep_card) ? true : null });
  return { url: out.url, amount_cents: Number(bp.amount_cents), hold_minutes: Number(rule.hold_minutes), expires_at: bp.expires_at, ...(later.length ? { pay_later: later } : {}), ...(Number(bp.visits) > 1 ? { visits: Number(bp.visits) } : {}), ...(bp.coupon_code ? { coupon: { code: bp.coupon_code, discount_cents: Number(bp.discount_cents) } } : {}), ...(couponError ? { coupon_error: couponError } : {}) };
}
// Inside the payment transaction (online-pay settleTransaction): the booking's money arrived.
export async function bookingPaid(db, scope, t, doc) {
  if (!doc) return;
  await db.run("UPDATE crm_booking_payments SET status='paid' WHERE document_id=? AND workspace_id=? AND status IN ('pending','expired')", [doc.id, scope.workspaceId]);
  // Batch R2 D-A2-026: when the calendar keeps a card, remember which saved card this booking left on file (the
  // contact's current default with this provider), so the appointment can show it and the no-show charge can find it.
  if (cardFileOn() && t?.provider) {
    const bp = await db.get('SELECT b.id, b.calendar_id FROM crm_booking_payments b WHERE b.document_id=? AND b.workspace_id=?', [doc.id, scope.workspaceId]);
    const rule = bp ? await db.get('SELECT keep_card FROM crm_booking_pay_rules WHERE calendar_id=? AND workspace_id=?', [bp.calendar_id, scope.workspaceId]) : null;
    if (bp && Number(rule?.keep_card)) {
      const m = await db.get('SELECT method_ref FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND provider=? AND removed_at IS NULL ORDER BY is_default DESC, id DESC LIMIT 1', [scope.workspaceId, scope.projectId, doc.contact_id, t.provider]);
      const c = await db.get('SELECT customer_ref FROM crm_pay_customers WHERE workspace_id=? AND project_id=? AND contact_id=? AND provider=?', [scope.workspaceId, scope.projectId, doc.contact_id, t.provider]);
      if (m) await db.run('UPDATE crm_booking_payments SET pay_method_ref=?, pay_customer_ref=? WHERE id=? AND workspace_id=?', [m.method_ref, c?.customer_ref || null, bp.id, scope.workspaceId]);
    }
  }
  await activity(db, scope, 'booking.paid', doc.id, doc.number || '');
}
// Batch R2 D-A2-026: charge this appointment's no-show fee to the card it kept on file. Needs manage rights on the
// calendar, the keep-a-card switch on that calendar, a fee set there, and a saved card from the booking. The fee is
// its own invoice, charged through chargeSavedCard (which owns the transaction, the intent and the settle); a fee
// invoice that already exists and is still open is charged again rather than duplicated, and a paid one refuses.
export async function chargeNoShow(scope, input, { isAdmin = false } = {}) {
  if (!cardFileOn()) fail(409, 'Keeping a card on file is off on this server (CRM_BOOKING_CARD_FILE is not set).');
  const a = await appointmentAccess(scope, input.appointment_id, isAdmin);
  if (!(await levelOf(scope, a.calendar_id, isAdmin)).manage) fail(403, 'Only an owner, an admin or someone with manage rights on this calendar can charge a no-show fee.');
  const rule = await getRule(scope, a.calendar_id);
  if (!Number(rule.keep_card)) fail(409, 'This calendar does not keep a card on file.');
  const fee = BigInt(rule.no_show_fee_cents || 0);
  if (fee < BigInt(MIN_ONLINE_CENTS)) fail(409, 'Set a no-show fee on the calendar first.');
  const bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=? AND workspace_id=?', [a.id, scope.workspaceId]);
  if (!bp?.pay_method_ref) fail(409, 'This booking left no card on file.');
  let docId = bp.no_show_document_id ? Number(bp.no_show_document_id) : null;
  if (docId) {
    const prior = await one('SELECT status FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]);
    if (prior?.status === 'paid') fail(409, 'The no-show fee was already charged.');
    if (!prior || prior.status === 'void') docId = null;
  }
  if (!docId) {
    const ap = await one('SELECT a.contact_id, k.name AS calendar_name FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=? AND a.project_id=?', [a.id, scope.workspaceId, scope.projectId]);
    const d = await createDocument(scope, { kind: 'invoice', contact_id: ap.contact_id, title: `${ap.calendar_name} no-show fee`.slice(0, 160), tax_rate: '0', due_date: new Date().toISOString().slice(0, 10) });
    await addLine(scope, { document_id: d.id, description: `No-show fee for ${ap.calendar_name}`.slice(0, 160), quantity: '1', unit_price: dollarsText(fee), taxable: '0' });
    await finalize(scope, { document_id: d.id });
    docId = Number(d.id);
    await q('UPDATE crm_booking_payments SET no_show_document_id=? WHERE id=? AND workspace_id=?', [docId, bp.id, scope.workspaceId]);
    await tx((db) => activity(db, scope, 'booking.no_show_invoiced', docId, money(Number(fee))));
  }
  const out = await chargeSavedCard(scope, { documentId: docId, amountCents: Number(fee), requestKey: uuidFrom(`noshow:${a.id}:${docId}`), source: 'booking' });
  if (!out.charged) fail(402, `The no-show charge did not go through: ${out.reason || 'payment failed'}`);
  return { charged: true, document_id: docId, amount_cents: Number(fee), transaction_id: out.transaction_id };
}
export async function listBookingPayments(scope) {
  return q(`SELECT b.*, a.start_ms, a.status AS appointment_status, c.name AS contact_name, cal.name AS calendar_name FROM crm_booking_payments b JOIN crm_appointments a ON a.id=b.appointment_id AND a.workspace_id=b.workspace_id
    LEFT JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id LEFT JOIN crm_calendars cal ON cal.id=b.calendar_id AND cal.workspace_id=b.workspace_id WHERE b.workspace_id=? AND b.project_id=? ORDER BY b.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
// W3.3 D-A2-102: the Payments tab of an appointment. Pure split of an amount over seats: the first seat takes the odd cents.
export function seatShares(totalCents, seats) {
  const n = Math.max(1, Number(seats) || 1);
  const t = BigInt(totalCents ?? 0); const base = t / BigInt(n); const extra = t - base * BigInt(n);
  return Array.from({ length: n }, (_, i) => Number(i === 0 ? base + extra : base));
}
// One summary per appointment that has a booking payment, keyed by appointment id. The caller has already filtered the appointment ids by what the
// person may read; this still asks only inside the scope's workspace and project.
export async function summariesFor(scope, appointmentIds) {
  const ids = [...new Set((appointmentIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  const out = new Map();
  if (!ids.length) return out;
  const rows = await q(`SELECT b.*, a.seats AS appt_seats, a.guests AS appt_guests, c.name AS contact_name, d.status AS doc_status, d.paid_cents AS doc_paid, bd.status AS bal_status, bd.paid_cents AS bal_paid, bd.total_cents AS bal_total
    FROM crm_booking_payments b JOIN crm_appointments a ON a.id=b.appointment_id AND a.workspace_id=b.workspace_id AND a.project_id=b.project_id
    LEFT JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
    LEFT JOIN crm_documents d ON d.id=b.document_id AND d.workspace_id=b.workspace_id AND d.project_id=b.project_id
    LEFT JOIN crm_documents bd ON bd.id=b.balance_document_id AND bd.workspace_id=b.workspace_id AND bd.project_id=b.project_id
    WHERE b.workspace_id=? AND b.project_id=? AND b.appointment_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  for (const r of rows) {
    const listTotal = BigInt(r.list_total_cents ?? r.amount_cents); const discount = BigInt(r.discount_cents ?? 0);
    const firstPaid = r.status === 'paid' ? BigInt(r.amount_cents) : 0n;
    const balPaid = r.bal_status && r.bal_status !== 'void' ? BigInt(r.bal_paid ?? 0) : 0n;
    const paid = firstPaid + balPaid;
    const due = listTotal - discount;
    const balance = due > paid ? due - paid : 0n;
    let guests = []; try { guests = JSON.parse(r.appt_guests || '[]'); } catch { guests = []; }
    const seats = Math.max(1, Number(r.appt_seats) || 1);
    const shares = seatShares(due, seats);
    const attendees = shares.map((share, i) => ({ seat: i + 1, name: i === 0 ? (r.contact_name || 'Booker') : (String(guests[i - 1]?.name || '').trim() || `Guest ${i}`), share_cents: share }));
    const open = r.balance_document_id && r.bal_status && !['void', 'paid'].includes(r.bal_status);
    out.set(Number(r.appointment_id), {
      appointment_id: Number(r.appointment_id), status: r.status, visits: Number(r.visits), seats, list_total_cents: Number(listTotal), discount_cents: Number(discount), coupon_code: r.coupon_code || '',
      due_cents: Number(due), paid_cents: Number(paid), balance_cents: Number(balance), document_id: r.document_id == null ? null : Number(r.document_id), balance_document_id: open ? Number(r.balance_document_id) : null, attendees,
      card_on_file: !!r.pay_method_ref, no_show_document_id: r.no_show_document_id ? Number(r.no_show_document_id) : null, // Batch R2 D-A2-026
    });
  }
  return out;
}
export async function paymentSummary(scope, appointmentId, { isAdmin = false } = {}) {
  const a = await appointmentAccess(scope, appointmentId, isAdmin); // a booking this person may not read does not exist for them
  return (await summariesFor(scope, [a.id])).get(Number(a.id)) || null;
}
// Collect what is left after a deposit: one more invoice for the balance, with the customer's pay page. Needs manage rights on the calendar.
// Asking twice returns the same open invoice. Nothing is charged here; the customer pays on the page, or it is recorded by hand like any invoice.
export async function collectBalance(scope, input, { isAdmin = false } = {}) {
  const a = await appointmentAccess(scope, input.appointment_id, isAdmin);
  if (!(await levelOf(scope, a.calendar_id, isAdmin)).manage) fail(403, 'Only an owner, an admin or someone with manage rights on this calendar can collect a balance.');
  const sum = (await summariesFor(scope, [a.id])).get(Number(a.id));
  if (!sum) fail(404, 'This appointment has no booking payment');
  if (sum.balance_document_id) return { ...(await documentLink(scope, { document_id: sum.balance_document_id })), balance_cents: sum.balance_cents, reused: true };
  if (sum.status !== 'paid') fail(409, 'The first payment has not been made yet.');
  if (sum.balance_cents <= 0) fail(409, 'Nothing is left to collect.');
  await q("UPDATE crm_booking_payments SET balance_document_id=NULL WHERE appointment_id=? AND workspace_id=? AND project_id=? AND balance_document_id IN (SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND status='void')", [a.id, scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId]); // a voided balance invoice can be made again
  const claim = await q('UPDATE crm_booking_payments SET balance_document_id=0 WHERE appointment_id=? AND workspace_id=? AND project_id=? AND balance_document_id IS NULL', [a.id, scope.workspaceId, scope.projectId]);
  if (!Number(claim.affectedRows)) fail(409, 'A balance invoice is already being made.');
  try {
    const ap = await one('SELECT a.contact_id, k.name AS calendar_name FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=? AND a.project_id=?', [a.id, scope.workspaceId, scope.projectId]);
    const d = await createDocument(scope, { kind: 'invoice', contact_id: ap.contact_id, title: `${ap.calendar_name} balance`.slice(0, 160), tax_rate: '0', due_date: new Date().toISOString().slice(0, 10) });
    await addLine(scope, { document_id: d.id, description: `Remaining balance for ${ap.calendar_name}`.slice(0, 160), quantity: '1', unit_price: dollarsText(BigInt(sum.balance_cents)), taxable: '0' });
    await finalize(scope, { document_id: d.id });
    await q('UPDATE crm_booking_payments SET balance_document_id=? WHERE appointment_id=? AND workspace_id=? AND project_id=?', [d.id, a.id, scope.workspaceId, scope.projectId]);
    await tx((db) => activity(db, scope, 'booking.balance_invoiced', d.id, money(sum.balance_cents)));
    return { ...(await documentLink(scope, { document_id: d.id })), balance_cents: sum.balance_cents, reused: false };
  } catch (e) {
    await q('UPDATE crm_booking_payments SET balance_document_id=NULL WHERE appointment_id=? AND workspace_id=? AND project_id=? AND balance_document_id=0', [a.id, scope.workspaceId, scope.projectId]);
    throw e;
  }
}
// Unpaid past their hold: the appointment is cancelled, the invoice voided, a pending payment attempt closed. Returns how many.
export async function expireUnpaid({ now = null } = {}) {
  const rows = await q(`SELECT * FROM crm_booking_payments WHERE status='pending' AND expires_at <= ${now ? '?' : 'NOW()'} ORDER BY id LIMIT 200`, now ? [now] : []);
  let n = 0;
  for (const b of rows) {
    const scope = { workspaceId: b.workspace_id, projectId: b.project_id, userId: null };
    const claim = await q("UPDATE crm_booking_payments SET status='expired' WHERE id=? AND workspace_id=? AND status='pending'", [b.id, b.workspace_id]);
    if (!claim.affectedRows) continue;
    try {
      const { setAppointmentStatus } = await import('./calendar.js');
      if (b.document_id) await voidDocument(scope, { document_id: b.document_id });
      await q("UPDATE crm_pay_transactions SET status='canceled' WHERE document_id=? AND workspace_id=? AND status='pending'", [b.document_id, b.workspace_id]);
      await setAppointmentStatus(scope, { appointment_id: b.appointment_id, status: 'cancelled', ...(Number(b.visits) > 1 ? { scope: 'series' } : {}) }); // a paid-for series is released whole
      n++;
    } catch (e) {
      // A payment that landed in between keeps the booking: put the row back so the next run does not retry a paid invoice.
      const paid = b.document_id ? await one("SELECT status FROM crm_documents WHERE id=? AND workspace_id=?", [b.document_id, b.workspace_id]) : null;
      await q('UPDATE crm_booking_payments SET status=? WHERE id=? AND workspace_id=?', [paid?.status === 'paid' || paid?.status === 'partial' ? 'paid' : 'pending', b.id, b.workspace_id]);
      if (!(paid?.status === 'paid' || paid?.status === 'partial')) throw e;
    }
  }
  return n;
}
