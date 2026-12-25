// Subscriptions (GHL parity wave 2, lane 17; migration 313). A subscription is a recurring charge that lives at the processor;
// crm_pay_subscriptions mirrors it. The processor charges each period and tells us by webhook; every paid period becomes an
// ISSUED, PAID invoice for exactly the amount the processor took, so Books sees it through the invoice and payment functions that
// already post there. The list, pause, resume, quantity and cancel changes are sent to the processor first and mirrored after.
//
// Lane 15 (rebilling) uses createSubscription() for a customer with a saved card, and modifySubscription() to change one.
// The public subscription link (a payment link whose one line is a recurring price) uses startSubscriptionCheckout().
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity, createContact } from './store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from './placeholder-email.js';
import { emitEvent } from './events.js';
import { createDocument, addLine, finalize, money } from './payments.js';
import { dollarsText } from './order-math.js';
import { resolveStatus, settleTransaction, customerRefFor, MIN_ONLINE_CENTS, MAX_ONLINE_CENTS } from './online-pay.js';
import { getOptions } from './pay-orders.js';
import { config } from '../config.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const SUB_STATUSES = ['pending', 'active', 'trialing', 'past_due', 'paused', 'canceled'];

async function priceInfo(scope, priceId) {
  const cp = await one("SELECT p.*, pr.name AS product_name, pr.taxable AS product_taxable FROM crm_prices p JOIN crm_products pr ON pr.id=p.product_id AND pr.workspace_id=p.workspace_id WHERE p.id=? AND p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL", [idOf(priceId, 'Price'), scope.workspaceId, scope.projectId]);
  if (!cp) fail(404, 'Price not found');
  if (cp.kind !== 'recurring') fail(400, 'That price is not a recurring price');
  const amount = BigInt(cp.amount_cents);
  if (amount < BigInt(MIN_ONLINE_CENTS) || amount > MAX_ONLINE_CENTS) fail(400, 'That price cannot be charged online');
  return { id: cp.id, product_id: cp.product_id, description: `${cp.product_name}${cp.label ? ` - ${cp.label}` : ''}`.slice(0, 500), amount, unit: cp.interval_unit, count: Number(cp.interval_count) || 1, taxable: Number(cp.product_taxable) };
}
const everyText = (unit, count) => (Number(count) > 1 ? `every ${count} ${unit}s` : `every ${unit}`);

// Staff or lane 15: start a subscription for a contact who has a saved card. The first payment arrives by webhook like every later one.
export async function createSubscription(scope, input) {
  const requestKey = String(input.request_key || '');
  if (!UUID.test(requestKey)) fail(400, 'Missing subscription key');
  const st = await resolveStatus(scope, { channel: 'subscription' });
  if (!st.ready) fail(409, st.reason);
  const qty = Number(input.quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 999) fail(400, 'Quantity is a whole number from 1 to 999');
  const trial = input.trial_days ? Number(input.trial_days) : 0;
  if (!Number.isInteger(trial) || trial < 0 || trial > 365) fail(400, 'Trial days is 0 to 365');
  const price = await priceInfo(scope, input.price_id);
  const prep = await tx(async (db) => {
    const c = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    const method = input.method_id
      ? await db.get('SELECT * FROM crm_pay_methods WHERE id=? AND workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL', [idOf(input.method_id, 'Saved card'), scope.workspaceId, scope.projectId, c.id])
      : await db.get('SELECT * FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL ORDER BY is_default DESC, id DESC LIMIT 1', [scope.workspaceId, scope.projectId, c.id]);
    if (!method) fail(409, 'This customer has no saved card. Send them a subscription link instead.');
    const idem = `sub:${scope.projectId}:${c.id}:${price.id}:${requestKey}`;
    let row = await db.get('SELECT * FROM crm_pay_subscriptions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
    if (!row) {
      const ins = await db.run("INSERT INTO crm_pay_subscriptions (workspace_id, project_id, contact_id, provider, source, product_id, price_id, description, amount_cents, quantity, interval_unit, interval_count, taxable, status, idem_key, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)",
        [scope.workspaceId, scope.projectId, c.id, st.provider, 'staff', price.product_id, price.id, price.description, price.amount.toString(), qty, price.unit, price.count, price.taxable, idem, scope.userId ?? null]);
      row = await db.get('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]);
    }
    return { row, contact: c, method };
  });
  if (prep.row.provider_ref) return { subscription_id: Number(prep.row.id), status: prep.row.status, replay: true };
  let sub;
  try {
    const customerRef = await customerRefFor(st.processor, scope, st.provider, prep.contact);
    sub = await st.processor.createSubscription({ customerRef, paymentMethodRef: prep.method.method_ref, name: price.description, amount_cents: Number(price.amount), quantity: qty, recurring: { unit: price.unit, count: price.count }, trialDays: trial || undefined,
      metadata: { rh_sub: prep.row.id, rh_ws: scope.workspaceId, rh_project: scope.projectId }, idempotencyKey: prep.row.idem_key });
  } catch (e) {
    await q("UPDATE crm_pay_subscriptions SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=? AND status='pending'", [prep.row.id, scope.workspaceId]);
    fail(e.statusCode === 402 ? 402 : 502, `The subscription could not be started: ${e.message}`);
  }
  await tx(async (db) => {
    await db.run('UPDATE crm_pay_subscriptions SET provider_ref=?, status=?, current_period_end=?, started_at=NOW() WHERE id=? AND workspace_id=?', [sub.ref, sub.status === 'trialing' ? 'trialing' : 'active', sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null, prep.row.id, scope.workspaceId]);
    await activity(db, scope, 'subscription.created', prep.row.id, `${price.description} ${money(price.amount)} ${everyText(price.unit, price.count)}`);
    await emitEvent(db, scope, 'subscription', prep.contact.id, { event: 'created', subscription_id: Number(prep.row.id), status: 'active', amount_cents: Number(price.amount) * qty });
  });
  return { subscription_id: Number(prep.row.id), status: sub.status === 'trialing' ? 'trialing' : 'active' };
}

// A public subscription link: the customer enters their card on the hosted page. Makes the contact, a pending subscription and the
// hosted session; the webhook completes it.
export async function startSubscriptionCheckout(scope, input, { linkId = null, successUrl, cancelUrl, channel = 'subscription' } = {}) {
  const requestKey = String(input.request_key || '');
  if (!UUID.test(requestKey)) fail(400, 'Missing subscription key');
  const st = await resolveStatus(scope, { channel });
  if (!st.ready) fail(409, st.reason);
  const name = str(input.customer?.name, { max: 160, min: 1, label: 'Name' });
  const classified = classifyEmail(input.customer?.email);
  if (!classified.email && !isPlaceholderReason(classified.reason)) fail(400, 'Enter your email address');
  const email = classified.email; // null when the address is a placeholder
  const phone = str(input.customer?.phone, { max: 40, label: 'Phone' });
  const qty = Number(input.quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 999) fail(400, 'Quantity is a whole number from 1 to 999');
  const price = await priceInfo(scope, input.price_id);
  const prep = await txRetry(async (db) => {
    let c = email
      ? await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=? AND merged_into_id IS NULL AND deleted_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, email])
      : null;
    if (!c) c = await createContact(db, scope, { name, email, phone, source: 'subscription link' });
    if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, c.id, classified, input.customer?.email);
    const idem = `subco:${scope.projectId}:${c.id}:${price.id}:${requestKey}`;
    let row = await db.get('SELECT * FROM crm_pay_subscriptions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
    if (!row) {
      const ins = await db.run("INSERT INTO crm_pay_subscriptions (workspace_id, project_id, contact_id, provider, source, link_id, product_id, price_id, description, amount_cents, quantity, interval_unit, interval_count, taxable, status, idem_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)",
        [scope.workspaceId, scope.projectId, c.id, st.provider, 'link', linkId, price.product_id, price.id, price.description, price.amount.toString(), qty, price.unit, price.count, price.taxable, idem]);
      row = await db.get('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=?', [ins.insertId, scope.workspaceId]);
    }
    return { row, contact: c };
  });
  if (prep.row.status !== 'pending') fail(409, 'This subscription was already started');
  let session;
  try {
    session = await st.processor.createCheckoutSession({ mode: 'subscription', name: price.description, amount_cents: Number(price.amount), quantity: qty, recurring: { unit: price.unit, count: price.count }, customerEmail: prep.contact.email || email || undefined,
      successUrl, cancelUrl, methods: st.methods, clientReference: `sub${prep.row.id}`, metadata: { rh_sub: prep.row.id, rh_ws: scope.workspaceId, rh_project: scope.projectId }, idempotencyKey: prep.row.idem_key });
  } catch (e) {
    await q("UPDATE crm_pay_subscriptions SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=? AND status='pending'", [prep.row.id, scope.workspaceId]);
    fail(e.statusCode === 402 ? 402 : 502, `The subscription could not be started: ${e.message}`);
  }
  await q('UPDATE crm_pay_subscriptions SET checkout_ref=? WHERE id=? AND workspace_id=?', [session.ref, prep.row.id, scope.workspaceId]);
  return { subscription_id: Number(prep.row.id), url: session.url };
}

export async function listSubscriptions(scope, { status = '', contact_id = null } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (SUB_STATUSES.includes(status)) { w += ' AND s.status=?'; args.push(status); }
  if (contact_id) { w += ' AND s.contact_id=?'; args.push(idOf(contact_id, 'Contact')); }
  return q(`SELECT s.*, c.name AS contact_name FROM crm_pay_subscriptions s LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=?${w} ORDER BY s.id DESC LIMIT 300`, args);
}
export async function readSubscription(scope, id) {
  const s = await one('SELECT s.*, c.name AS contact_name FROM crm_pay_subscriptions s LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND s.project_id=?', [idOf(id, 'Subscription'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Subscription not found');
  const payments = await q("SELECT id, status, amount_cents, refunded_cents, document_id, created_at FROM crm_pay_transactions WHERE subscription_id=? AND workspace_id=? ORDER BY id DESC LIMIT 50", [s.id, scope.workspaceId]);
  return { ...s, payments };
}

// Change a subscription: quantity, pause, resume, cancel now, cancel at the end of the period, or undo that. The processor is told
// first (with a key built from the row and the change), and our row follows. A change the processor refuses changes nothing here.
export async function modifySubscription(scope, input) {
  if (input.change === 'price') return changeSubscriptionPrice(scope, input); // Batch R4 D-A3-108
  const action = ['quantity', 'pause', 'resume', 'cancel', 'cancel_at_period_end', 'undo_cancel'].includes(input.change) ? input.change : fail(400, 'Unknown change');
  const s = await one('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.subscription_id, 'Subscription'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Subscription not found');
  if (s.status === 'canceled') fail(409, 'This subscription is canceled');
  if (!s.provider_ref) fail(409, 'This subscription has not started at the processor yet');
  let qty = null;
  if (action === 'quantity') { qty = Number(input.quantity); if (!Number.isInteger(qty) || qty < 1 || qty > 999) fail(400, 'Quantity is a whole number from 1 to 999'); }
  if (action === 'pause' && s.status === 'paused') return { id: Number(s.id), status: 'paused' };
  if (action === 'resume' && s.status !== 'paused') fail(409, 'This subscription is not paused');
  const st = await resolveStatus(scope, { needEnabled: false });
  if (!st.ready) fail(409, st.reason);
  const key = `submod:${s.id}:${action}:${qty ?? ''}:${String(input.request_key || Date.now()).slice(0, 40)}`;
  let r;
  try {
    r = action === 'cancel' ? await st.processor.cancelSubscription({ ref: s.provider_ref, idempotencyKey: key })
      : await st.processor.updateSubscription({ ref: s.provider_ref, quantity: qty ?? undefined, pause: action === 'pause' || undefined, resume: action === 'resume' || undefined, cancelAtPeriodEnd: action === 'cancel_at_period_end' ? true : action === 'undo_cancel' ? false : undefined, idempotencyKey: key });
  } catch (e) { fail(e.statusCode === 402 ? 402 : 502, `The change was not accepted: ${e.message}`); }
  return tx(async (db) => {
    const status = action === 'cancel' ? 'canceled' : action === 'pause' ? 'paused' : action === 'resume' ? 'active' : s.status;
    await db.run('UPDATE crm_pay_subscriptions SET status=?, quantity=COALESCE(?, quantity), cancel_at_period_end=?, canceled_at=?, current_period_end=COALESCE(?, current_period_end) WHERE id=? AND workspace_id=?',
      [status, qty, action === 'cancel_at_period_end' ? 1 : action === 'undo_cancel' || action === 'cancel' ? 0 : s.cancel_at_period_end, action === 'cancel' ? new Date() : s.canceled_at, r.currentPeriodEnd ? new Date(r.currentPeriodEnd) : null, s.id, scope.workspaceId]);
    await activity(db, scope, `subscription.${action}`, s.id, s.description);
    await emitEvent(db, scope, 'subscription', s.contact_id, { event: action === 'cancel' ? 'canceled' : action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'updated', subscription_id: Number(s.id), status, quantity: qty ?? s.quantity });
    return { id: Number(s.id), status, quantity: qty ?? Number(s.quantity) };
  });
}

// Batch R4 D-A3-108 (CRM_SUB_CHANGE_PRICE, default off): move a subscription to another recurring price of this project (a
// different product, amount or interval). The processor swaps the one item in place and prorates; our row follows only
// after the processor said yes. Already on that price = nothing is sent. Later paid periods arrive by webhook for the new
// amount, so the invoices follow the processor, never a number computed here.
async function changeSubscriptionPrice(scope, input) {
  if (config.crm?.subChangePrice !== true) fail(403, 'Changing a subscription\'s price is off on this server (CRM_SUB_CHANGE_PRICE is not set)');
  const s = await one('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.subscription_id, 'Subscription'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Subscription not found');
  if (s.status === 'canceled') fail(409, 'This subscription is canceled');
  if (!s.provider_ref) fail(409, 'This subscription has not started at the processor yet');
  const price = await priceInfo(scope, input.price_id);
  if (Number(s.price_id) === Number(price.id)) return { id: Number(s.id), status: s.status, price_id: Number(price.id), unchanged: true };
  const st = await resolveStatus(scope, { needEnabled: false });
  if (!st.ready) fail(409, st.reason);
  const key = `subprice:${s.id}:${price.id}:${String(input.request_key || Date.now()).slice(0, 40)}`;
  let r;
  try { r = await st.processor.updateSubscription({ ref: s.provider_ref, price: { name: price.description, amount_cents: Number(price.amount), recurring: { unit: price.unit, count: price.count } }, idempotencyKey: key }); }
  catch (e) { fail(e.statusCode === 402 ? 402 : 502, `The change was not accepted: ${e.message}`); }
  return tx(async (db) => {
    await db.run('UPDATE crm_pay_subscriptions SET product_id=?, price_id=?, description=?, amount_cents=?, interval_unit=?, interval_count=?, taxable=?, current_period_end=COALESCE(?, current_period_end) WHERE id=? AND workspace_id=? AND project_id=?',
      [price.product_id, price.id, price.description, price.amount.toString(), price.unit, price.count, price.taxable, r?.currentPeriodEnd ? new Date(r.currentPeriodEnd) : null, s.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'subscription.price', s.id, `${s.description} -> ${price.description} ${money(price.amount)} ${everyText(price.unit, price.count)}`);
    await emitEvent(db, scope, 'subscription', s.contact_id, { event: 'updated', subscription_id: Number(s.id), status: s.status, quantity: Number(s.quantity), amount_cents: Number(price.amount) * Number(s.quantity) });
    return { id: Number(s.id), status: s.status, price_id: Number(price.id), amount_cents: Number(price.amount) };
  });
}

// ---------------------------------------------------------------------------------------------- webhook side
async function bySubRef(scope, provider, ref) {
  return one('SELECT * FROM crm_pay_subscriptions WHERE workspace_id=? AND project_id=? AND provider=? AND provider_ref=?', [scope.workspaceId, scope.projectId, provider, ref]);
}
export async function onCheckoutCompleted(scope, provider, ev) {
  const s = (ev.metadata?.rh_sub && /^\d{1,15}$/.test(String(ev.metadata.rh_sub)) ? await one('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=? AND project_id=?', [ev.metadata.rh_sub, scope.workspaceId, scope.projectId]) : null)
    || await one('SELECT * FROM crm_pay_subscriptions WHERE workspace_id=? AND project_id=? AND provider=? AND checkout_ref=?', [scope.workspaceId, scope.projectId, provider, ev.ref]);
  if (!s) return { ignored: true };
  if (s.provider_ref && s.status !== 'pending') return { replay: true };
  return tx(async (db) => {
    await db.run("UPDATE crm_pay_subscriptions SET provider_ref=?, status=IF(status='pending','active',status), started_at=COALESCE(started_at, NOW()) WHERE id=? AND workspace_id=?", [ev.subscriptionRef, s.id, scope.workspaceId]);
    if (ev.customerRef) await db.run('INSERT IGNORE INTO crm_pay_customers (workspace_id, project_id, contact_id, provider, customer_ref) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.contact_id, provider, ev.customerRef]);
    await activity(db, scope, 'subscription.created', s.id, s.description);
    await emitEvent(db, scope, 'subscription', s.contact_id, { event: 'created', subscription_id: Number(s.id), status: 'active', amount_cents: Number(s.amount_cents) * Number(s.quantity) });
    return { subscription_id: Number(s.id) };
  });
}
export async function onPaymentEvent() { return null; }

export async function onSubscriptionEvent(scope, provider, ev) {
  const ref = ev.ref || ev.subscriptionRef;
  let s = await bySubRef(scope, provider, ref);
  if (!s && ev.metadata?.rh_sub && /^\d{1,15}$/.test(String(ev.metadata.rh_sub))) {
    // The first invoice can arrive before the checkout-completed event. Our own id in the metadata finds the row and attaches the reference.
    s = await one('SELECT * FROM crm_pay_subscriptions WHERE id=? AND workspace_id=? AND project_id=? AND provider_ref IS NULL', [ev.metadata.rh_sub, scope.workspaceId, scope.projectId]);
    if (s) await q('UPDATE crm_pay_subscriptions SET provider_ref=? WHERE id=? AND workspace_id=? AND provider_ref IS NULL', [ref, s.id, scope.workspaceId]);
  }
  if (!s && ev.type === 'subscription.invoice_paid') throw new Error('A paid subscription invoice arrived for a subscription we do not know yet; it will be retried');
  if (!s) return { ignored: true };
  if (ev.type === 'subscription.updated') {
    const status = SUB_STATUSES.includes(ev.status) ? ev.status : ev.status === 'unpaid' ? 'past_due' : ev.status === 'incomplete' ? 'pending' : s.status;
    return tx(async (db) => {
      await db.run('UPDATE crm_pay_subscriptions SET status=?, current_period_end=COALESCE(?, current_period_end), cancel_at_period_end=?, quantity=COALESCE(?, quantity) WHERE id=? AND workspace_id=?', [status, ev.currentPeriodEnd ? new Date(ev.currentPeriodEnd) : null, ev.cancelAtPeriodEnd ? 1 : 0, ev.quantity, s.id, scope.workspaceId]);
      if (status !== s.status) await emitEvent(db, scope, 'subscription', s.contact_id, { event: 'updated', subscription_id: Number(s.id), status, from: s.status });
      return { subscription_id: Number(s.id) };
    });
  }
  if (ev.type === 'subscription.canceled') {
    if (s.status === 'canceled') return { replay: true };
    return tx(async (db) => {
      await db.run("UPDATE crm_pay_subscriptions SET status='canceled', canceled_at=NOW() WHERE id=? AND workspace_id=?", [s.id, scope.workspaceId]);
      await activity(db, scope, 'subscription.canceled', s.id, s.description);
      await emitEvent(db, scope, 'subscription', s.contact_id, { event: 'canceled', subscription_id: Number(s.id), status: 'canceled' });
      return { subscription_id: Number(s.id) };
    });
  }
  if (ev.type === 'subscription.invoice_failed') return failedRenewal(scope, provider, s, ev);
  if (ev.type === 'subscription.invoice_paid') return paidPeriod(scope, provider, s, ev);
  return { ignored: true };
}

// One paid period -> one issued invoice, paid in full. The transaction row is claimed first under a key built from the processor's
// invoice id, so a redelivered event finds it and continues instead of billing twice.
async function paidPeriod(scope, provider, s, ev) {
  const amount = BigInt(ev.amount_cents || 0);
  if (amount <= 0n) return { ignored: true }; // a trial or a free period has nothing to record
  const idem = `subinv:${ev.invoiceRef}`;
  let t = await one('SELECT * FROM crm_pay_transactions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
  if (!t) {
    await q('INSERT IGNORE INTO crm_pay_transactions (workspace_id, project_id, contact_id, subscription_id, source, provider, provider_ref, idem_key, amount_cents, currency, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, s.contact_id, s.id, 'subscription', provider, ev.paymentRef || null, idem, amount.toString(), 'USD', 'pending']);
    t = await one('SELECT * FROM crm_pay_transactions WHERE project_id=? AND idem_key=?', [scope.projectId, idem]);
  }
  if (t.status === 'succeeded') return { replay: true };
  let docId = t.document_id;
  if (!docId) {
    const d = await createDocument(scope, { kind: 'invoice', contact_id: s.contact_id, title: `${s.description} (${everyText(s.interval_unit, s.interval_count)})`.slice(0, 160), tax_rate: '0' });
    docId = d.id;
    await q('UPDATE crm_pay_transactions SET document_id=? WHERE id=? AND workspace_id=? AND document_id IS NULL', [docId, t.id, scope.workspaceId]);
  }
  const doc = await one('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]);
  if (doc.status === 'draft') {
    const have = Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [docId, scope.workspaceId])).n);
    if (!have) await addLine(scope, { document_id: docId, description: `${s.description} (${everyText(s.interval_unit, s.interval_count)})`.slice(0, 500), quantity: '1', unit_price: dollarsText(amount), taxable: '0', ...(s.product_id ? { product_id: s.product_id } : {}) });
    await finalize(scope, { document_id: docId });
  }
  const r = await settleTransaction(scope, t.id, { providerRef: ev.paymentRef, amountCents: Number(amount) });
  await tx(async (db) => {
    await db.run("UPDATE crm_pay_subscriptions SET periods_paid=periods_paid+1, failed_attempts=0, status=IF(status IN ('past_due','pending','trialing'),'active',status), current_period_end=COALESCE(?, current_period_end) WHERE id=? AND workspace_id=?", [ev.periodEnd ? new Date(ev.periodEnd) : null, s.id, scope.workspaceId]);
    await emitEvent(db, scope, 'subscription', s.contact_id, { event: 'payment_succeeded', subscription_id: Number(s.id), status: 'active', amount_cents: Number(amount), document_id: Number(docId) });
  });
  return r;
}

// A failed renewal. The processor retries on its own schedule; the project's retry rules say how many failures to wait through
// (the number of retry days saved) and what to do after the last one: cancel, pause, or leave it past due for a person.
async function failedRenewal(scope, provider, s, ev) {
  const opts = await getOptions(scope);
  const retries = String(opts.sub_retry_days || '').split(',').filter(Boolean).length;
  const attempt = Math.max(Number(ev.attempt) || 1, Number(s.failed_attempts) + 1);
  const final = attempt > retries;
  let outcome = null;
  if (final && opts.sub_after_final !== 'leave') {
    const st = await resolveStatus(scope, { needEnabled: false, needFlag: false });
    if (st.ready) {
      try {
        if (opts.sub_after_final === 'cancel') await st.processor.cancelSubscription({ ref: s.provider_ref, idempotencyKey: `subfail-cancel:${s.id}:${ev.invoiceRef}` });
        else await st.processor.updateSubscription({ ref: s.provider_ref, pause: true, idempotencyKey: `subfail-pause:${s.id}:${ev.invoiceRef}` });
        outcome = opts.sub_after_final === 'cancel' ? 'canceled' : 'paused';
      } catch (e) { throw new Error(`Could not ${opts.sub_after_final} the subscription after the last retry: ${e.message}`); }
    }
  }
  return tx(async (db) => {
    const status = outcome || 'past_due';
    await db.run('UPDATE crm_pay_subscriptions SET failed_attempts=?, status=?, canceled_at=IF(?=\'canceled\', NOW(), canceled_at) WHERE id=? AND workspace_id=?', [attempt, status, status, s.id, scope.workspaceId]);
    await activity(db, scope, 'subscription.payment_failed', s.id, `${s.description}: attempt ${attempt}${outcome ? `, then ${outcome}` : ''}`);
    await emitEvent(db, scope, 'subscription', s.contact_id, { event: outcome === 'canceled' ? 'canceled' : 'payment_failed', subscription_id: Number(s.id), status, attempt });
    return { subscription_id: Number(s.id), status };
  });
}
