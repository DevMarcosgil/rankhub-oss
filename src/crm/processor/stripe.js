// Stripe implementation of the payment processor interface (src/crm/processor/index.js). It talks to api.stripe.com with the
// project's own secret key, sends an Idempotency-Key on every write, and turns Stripe's webhook events into the neutral
// events the rest of RankHub reads. `fetchImpl` is injected so tests can check the exact requests without a network.
// No key is stored in this file. Nothing here runs unless a project saved keys, switched online payments on, and the server
// flag CRM_STRIPE_ENABLED is set (index.js resolveProcessor).
import { ProcessorError, verifySignature } from './signature.js';

export const API_BASE = 'https://api.stripe.com/v1';
export const API_VERSION = '2024-06-20';
export const STRIPE_METHODS = ['card', 'us_bank_account', 'link', 'cashapp'];
// Batch R2 D-A2-025: pay-later methods a caller may add for one session (booking pay-later). They are never part of
// an account's saved method list; createCheckoutSession / createPaymentIntent accept them only when the caller
// passes them in `methods` for that one call.
export const PAY_LATER_METHODS = ['klarna', 'affirm'];
const ACCEPTED_METHODS = [...STRIPE_METHODS, ...PAY_LATER_METHODS];
const UNITS = { week: 'week', month: 'month', year: 'year' };

// Form encoding with Stripe's bracket syntax: { a: { b: 1 }, c: [x, y] } -> a[b]=1&c[0]=x&c[1]=y. null and undefined are left out.
export function encodeForm(obj, prefix = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) v.forEach((item, i) => (item !== null && typeof item === 'object' ? encodeForm(item, `${key}[${i}]`, out) : out.push([`${key}[${i}]`, String(item)])));
    else if (typeof v === 'object') encodeForm(v, key, out);
    else out.push([key, String(v)]);
  }
  return out;
}
export const formBody = (obj) => encodeForm(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

const cents = (n) => { const v = Number(n); if (!Number.isSafeInteger(v) || v < 0) throw new ProcessorError('bad_amount', 'Amount must be whole cents'); return v; };
const metaOf = (m = {}) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [String(k).slice(0, 40), String(v).slice(0, 400)]));
const iso = (sec) => (sec ? new Date(Number(sec) * 1000).toISOString() : null);
const methodOf = (m) => ({ ref: m.id, brand: m.card?.brand || m.type || '', last4: m.card?.last4 || '', exp_month: m.card?.exp_month ?? null, exp_year: m.card?.exp_year ?? null });
const subResult = (s) => ({ ref: s.id, status: s.pause_collection ? 'paused' : s.status, currentPeriodEnd: iso(s.current_period_end), cancelAtPeriodEnd: !!s.cancel_at_period_end, quantity: s.items?.data?.[0]?.quantity ?? null, customerRef: typeof s.customer === 'string' ? s.customer : null });
const piResult = (p) => ({ ref: p.id, status: p.status, clientSecret: p.client_secret || null, amount_cents: Number(p.amount), customerRef: typeof p.customer === 'string' ? p.customer : null, methodRef: typeof p.payment_method === 'string' ? p.payment_method : p.payment_method?.id || null, failure: p.last_payment_error?.message || '' });

export function createStripe({ secretKey, webhookSecret = '', fetchImpl = globalThis.fetch } = {}) {
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(String(secretKey || ''))) throw new ProcessorError('bad_key', 'The Stripe secret key is not in the expected format');
  const mode = String(secretKey).includes('_live_') ? 'live' : 'test';
  async function call(method, path, params, { idempotencyKey } = {}) {
    const headers = { Authorization: `Bearer ${secretKey}`, 'Stripe-Version': API_VERSION };
    let url = `${API_BASE}${path}`; let body;
    if (method === 'GET') { const qs = formBody(params); if (qs) url += `?${qs}`; }
    else { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = formBody(params); if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 255); }
    let res;
    try { res = await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(20000) }); }
    catch (e) { throw new ProcessorError('network', `Could not reach Stripe: ${e.message}`, { statusCode: 502, retryable: true }); }
    let json = null; try { json = await res.json(); } catch { json = null; }
    if (!res.ok) {
      const err = json?.error || {};
      throw new ProcessorError(err.code || err.type || 'stripe_error', String(err.message || `Stripe answered ${res.status}`).slice(0, 300), { statusCode: res.status >= 500 ? 502 : 402, declineCode: err.decline_code, retryable: res.status >= 500 || res.status === 429 });
    }
    return json;
  }
  return {
    name: 'stripe', mode,
    async ensureCustomer({ contact, idempotencyKey }) {
      const c = await call('POST', '/customers', { name: contact.name, email: contact.email || undefined, phone: contact.phone || undefined, metadata: metaOf({ contact_id: contact.id }) }, { idempotencyKey });
      return { ref: c.id };
    },
    async createPaymentIntent({ amount_cents, currency = 'usd', customerRef, paymentMethodRef, offSession = false, confirm = false, description, metadata, idempotencyKey, methods = ['card'], receiptEmail, statementDescriptor }) {
      const p = await call('POST', '/payment_intents', {
        amount: cents(amount_cents), currency: String(currency).toLowerCase(), customer: customerRef, payment_method: paymentMethodRef,
        off_session: offSession ? 'true' : undefined, confirm: confirm ? 'true' : undefined, description: description ? String(description).slice(0, 300) : undefined,
        metadata: metaOf(metadata), receipt_email: receiptEmail || undefined, statement_descriptor: statementDescriptor || undefined,
        ...(paymentMethodRef ? {} : { payment_method_types: methods.filter((m) => ACCEPTED_METHODS.includes(m)) }),
      }, { idempotencyKey });
      return piResult(p);
    },
    // A hosted payment page. The amount is the whole of one of our documents (lines, discount, shipping and tax are already
    // worked out and frozen on it), so the processor never recomputes a total.
    async createCheckoutSession({ mode: kind = 'payment', name, amount_cents, currency = 'usd', quantity = 1, recurring = null, customerRef, customerEmail, successUrl, cancelUrl, metadata, idempotencyKey, methods = ['card'], saveCard = false, clientReference, expiresInMinutes }) {
      const meta = metaOf(metadata);
      const params = {
        mode: kind, success_url: successUrl, cancel_url: cancelUrl, client_reference_id: clientReference ? String(clientReference).slice(0, 200) : undefined,
        customer: customerRef, customer_email: customerRef ? undefined : customerEmail || undefined, metadata: meta,
        payment_method_types: methods.filter((m) => ACCEPTED_METHODS.includes(m)),
        line_items: [{ quantity, price_data: { currency: String(currency).toLowerCase(), unit_amount: cents(amount_cents), product_data: { name: String(name).slice(0, 120) },
          ...(recurring ? { recurring: { interval: UNITS[recurring.unit], interval_count: recurring.count || 1 } } : {}) } }],
        ...(kind === 'payment' ? { payment_intent_data: { metadata: meta, setup_future_usage: saveCard ? 'off_session' : undefined } } : { subscription_data: { metadata: meta } }),
        expires_at: expiresInMinutes ? Math.floor(Date.now() / 1000) + Math.max(30, Number(expiresInMinutes)) * 60 : undefined,
      };
      const s = await call('POST', '/checkout/sessions', params, { idempotencyKey });
      return { ref: s.id, url: s.url, paymentRef: typeof s.payment_intent === 'string' ? s.payment_intent : null };
    },
    async createSubscription({ customerRef, paymentMethodRef, name, amount_cents, currency = 'usd', quantity = 1, recurring, trialDays, metadata, idempotencyKey }) {
      const s = await call('POST', '/subscriptions', {
        customer: customerRef, default_payment_method: paymentMethodRef, metadata: metaOf(metadata), trial_period_days: trialDays || undefined,
        items: [{ quantity, price_data: { currency: String(currency).toLowerCase(), unit_amount: cents(amount_cents), product_data: { name: String(name).slice(0, 120) }, recurring: { interval: UNITS[recurring.unit], interval_count: recurring.count || 1 } } }],
      }, { idempotencyKey });
      return subResult(s);
    },
    // Batch R4 D-A3-108: `price` = { name, amount_cents, currency?, recurring } swaps the one item to a new price in place (a Stripe
    // product is made for the new name first, since an item's price_data needs a product id), prorated by Stripe.
    async updateSubscription({ ref, quantity, pause, resume, cancelAtPeriodEnd, price, idempotencyKey }) {
      let itemId = null;
      if (quantity != null || price) { const cur = await call('GET', `/subscriptions/${encodeURIComponent(ref)}`, {}); itemId = cur.items?.data?.[0]?.id; }
      if (price && !itemId) throw new ProcessorError('resource_missing', 'The subscription has no item to change', { statusCode: 404 });
      const product = price ? (await call('POST', '/products', { name: String(price.name).slice(0, 120) }, { idempotencyKey: idempotencyKey ? `${String(idempotencyKey).slice(0, 240)}:prod` : undefined })).id : null;
      const item = itemId && (quantity != null || price) ? { id: itemId, quantity: quantity ?? undefined, price_data: price ? { currency: String(price.currency || 'usd').toLowerCase(), product, unit_amount: cents(price.amount_cents), recurring: { interval: UNITS[price.recurring?.unit], interval_count: price.recurring?.count || 1 } } : undefined } : null;
      const s = await call('POST', `/subscriptions/${encodeURIComponent(ref)}`, {
        items: item ? [item] : undefined, proration_behavior: price ? 'create_prorations' : undefined,
        pause_collection: pause ? { behavior: 'void' } : resume ? '' : undefined,
        cancel_at_period_end: cancelAtPeriodEnd == null ? undefined : cancelAtPeriodEnd ? 'true' : 'false',
      }, { idempotencyKey });
      return subResult(s);
    },
    async cancelSubscription({ ref, idempotencyKey }) {
      const s = await call('DELETE', `/subscriptions/${encodeURIComponent(ref)}`, {}, { idempotencyKey });
      return subResult(s);
    },
    async refund({ paymentRef, amount_cents, reason, idempotencyKey }) {
      const r = await call('POST', '/refunds', { payment_intent: paymentRef, amount: cents(amount_cents), reason: reason ? 'requested_by_customer' : undefined, metadata: metaOf({ note: reason }) }, { idempotencyKey });
      return { ref: r.id, status: r.status, amount_cents: Number(r.amount) };
    },
    // Active prices with their products (up to 100), for importing a catalog. Read only.
    async listCatalog() {
      const r = await call('GET', '/prices', { active: 'true', limit: 100, expand: ['data.product'] });
      return (r.data || []).filter((p) => p.product && typeof p.product === 'object' && p.product.active !== false && Number.isSafeInteger(p.unit_amount)).map((p) => ({
        productRef: p.product.id, name: String(p.product.name || '').slice(0, 160), description: String(p.product.description || '').slice(0, 1000), priceRef: p.id, label: String(p.nickname || '').slice(0, 80),
        amount_cents: p.unit_amount, currency: String(p.currency || 'usd').toUpperCase(), recurring: p.recurring ? { unit: p.recurring.interval, count: p.recurring.interval_count || 1 } : null }));
    },
    async listPaymentMethods({ customerRef }) {
      const r = await call('GET', `/customers/${encodeURIComponent(customerRef)}/payment_methods`, { type: 'card', limit: 20 });
      return (r.data || []).map(methodOf);
    },
    async detachPaymentMethod({ methodRef, idempotencyKey }) { await call('POST', `/payment_methods/${encodeURIComponent(methodRef)}/detach`, {}, { idempotencyKey }); return { ok: true }; },
    verifyWebhook(rawBody, signatureHeader, { now } = {}) {
      verifySignature(rawBody, signatureHeader, webhookSecret, { now });
      let evt; try { evt = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); } catch { throw new ProcessorError('bad_body', 'The event body is not JSON'); }
      if (!evt?.id || !evt?.type) throw new ProcessorError('bad_body', 'The event has no id or type');
      return evt;
    },
    parseEvent: parseStripeEvent,
  };
}

// Stripe event -> neutral event. Unknown types come back as { type: 'ignored' } so the webhook still answers 200.
export function parseStripeEvent(evt) {
  const o = evt?.data?.object || {};
  const meta = o.metadata || {};
  switch (evt?.type) {
    case 'payment_intent.succeeded': return { id: evt.id, type: 'payment.succeeded', ref: o.id, amount_cents: Number(o.amount_received ?? o.amount ?? 0), customerRef: o.customer || null, methodRef: typeof o.payment_method === 'string' ? o.payment_method : null, metadata: meta };
    case 'payment_intent.payment_failed': return { id: evt.id, type: 'payment.failed', ref: o.id, failure: String(o.last_payment_error?.message || 'Payment failed').slice(0, 300), metadata: meta };
    case 'checkout.session.completed': return { id: evt.id, type: 'checkout.completed', ref: o.id, paymentRef: typeof o.payment_intent === 'string' ? o.payment_intent : null, subscriptionRef: typeof o.subscription === 'string' ? o.subscription : null, paid: o.payment_status === 'paid' || o.payment_status === 'no_payment_required', amount_cents: Number(o.amount_total ?? 0), customerRef: typeof o.customer === 'string' ? o.customer : null, metadata: meta };
    case 'checkout.session.expired': return { id: evt.id, type: 'checkout.expired', ref: o.id, metadata: meta };
    case 'charge.refunded': return { id: evt.id, type: 'charge.refunded', paymentRef: typeof o.payment_intent === 'string' ? o.payment_intent : null, refunded_total_cents: Number(o.amount_refunded ?? 0), metadata: meta };
    case 'customer.subscription.updated': return { id: evt.id, type: 'subscription.updated', ref: o.id, status: o.pause_collection ? 'paused' : o.status, currentPeriodEnd: iso(o.current_period_end), cancelAtPeriodEnd: !!o.cancel_at_period_end, quantity: o.items?.data?.[0]?.quantity ?? null, metadata: meta };
    case 'customer.subscription.deleted': return { id: evt.id, type: 'subscription.canceled', ref: o.id, metadata: meta };
    case 'invoice.paid': return o.subscription
      ? { id: evt.id, type: 'subscription.invoice_paid', subscriptionRef: o.subscription, invoiceRef: o.id, paymentRef: typeof o.payment_intent === 'string' ? o.payment_intent : null, amount_cents: Number(o.amount_paid ?? 0), periodEnd: iso(o.lines?.data?.[0]?.period?.end), metadata: o.subscription_details?.metadata || meta }
      : { id: evt.id, type: 'ignored' };
    case 'invoice.payment_failed': return o.subscription
      ? { id: evt.id, type: 'subscription.invoice_failed', subscriptionRef: o.subscription, invoiceRef: o.id, attempt: Number(o.attempt_count || 1), failure: 'The renewal payment failed', metadata: meta }
      : { id: evt.id, type: 'ignored' };
    case 'payment_method.attached': return { id: evt.id, type: 'method.attached', customerRef: o.customer || null, method: methodOf(o) };
    default: return { id: evt?.id || '', type: 'ignored' };
  }
}
