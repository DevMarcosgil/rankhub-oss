// A fake payment processor for tests and for a dry run: the same interface as src/crm/processor/stripe.js, all in memory.
// It never touches the network and never moves money. Behaviour a test can steer:
//   paymentMethodRef 'pm_fake_decline'  -> the charge fails;   'pm_fake_action' -> the charge needs a customer step
//   options.failNext = 'network'        -> the next write throws a network error once (to test retries)
// Idempotency follows the real thing: a repeated idempotencyKey returns the first answer and records no second charge.
// `calls` lists every write, `charges` the money that would have moved, so a test can prove "charged exactly once".
// `webhook(neutralEvent)` returns { body, signature } signed with the fake endpoint secret, for posting at the webhook route.
import crypto from 'node:crypto';
import { ProcessorError, signPayload, verifySignature } from './signature.js';

export const FAKE_WEBHOOK_SECRET = 'whsec_fake_for_tests_only';

export function createFake({ webhookSecret = FAKE_WEBHOOK_SECRET } = {}) {
  let n = 0;
  const id = (p) => `${p}_fake_${++n}`;
  const seen = new Map();
  const state = { calls: [], charges: [], refunds: [], customers: new Map(), subs: new Map(), failNext: null, catalog: [] };
  function once(key, fn) {
    if (key && seen.has(key)) return seen.get(key);
    if (state.failNext) { const f = state.failNext; state.failNext = null; throw new ProcessorError(f, `Fake ${f} error`, { statusCode: 502, retryable: true }); }
    const out = fn();
    if (key) seen.set(key, out);
    return out;
  }
  const rec = (kind, args) => { state.calls.push({ kind, ...args }); };
  const p = {
    name: 'fake', mode: 'test', state, get calls() { return state.calls; }, get charges() { return state.charges; }, get refunds() { return state.refunds; },
    async ensureCustomer({ contact, idempotencyKey }) {
      rec('customer', { contactId: contact.id, idempotencyKey });
      return once(idempotencyKey, () => ({ ref: id('cus') }));
    },
    async createPaymentIntent(a) {
      rec('payment_intent', a);
      return once(a.idempotencyKey, () => {
        const ref = id('pi');
        const base = { ref, amount_cents: a.amount_cents, customerRef: a.customerRef || null, methodRef: a.paymentMethodRef || null, clientSecret: `${ref}_secret`, failure: '' };
        if (!a.confirm) return { ...base, status: 'requires_payment_method' };
        if (a.paymentMethodRef === 'pm_fake_decline') return { ...base, status: 'failed', failure: 'Your card was declined.' };
        if (a.paymentMethodRef === 'pm_fake_action') return { ...base, status: 'requires_action' };
        state.charges.push({ ref, amount_cents: a.amount_cents, metadata: a.metadata || {}, offSession: !!a.offSession });
        return { ...base, status: 'succeeded' };
      });
    },
    async createCheckoutSession(a) {
      rec('checkout', a);
      return once(a.idempotencyKey, () => { const ref = id('cs'); return { ref, url: `https://pay.example.test/${ref}`, paymentRef: a.mode === 'subscription' ? null : id('pi') }; });
    },
    async createSubscription(a) {
      rec('subscription', a);
      return once(a.idempotencyKey, () => {
        if (a.paymentMethodRef === 'pm_fake_decline') throw new ProcessorError('card_declined', 'Your card was declined.', { statusCode: 402 });
        const ref = id('sub');
        const sub = { ref, status: a.trialDays ? 'trialing' : 'active', currentPeriodEnd: new Date(Date.now() + 30 * 86400000).toISOString(), cancelAtPeriodEnd: false, quantity: a.quantity || 1, customerRef: a.customerRef };
        state.subs.set(ref, sub);
        if (!a.trialDays) state.charges.push({ ref: id('pi'), amount_cents: a.amount_cents * (a.quantity || 1), metadata: a.metadata || {}, offSession: true, subscription: ref });
        return sub;
      });
    },
    async updateSubscription(a) {
      rec('subscription_update', a);
      return once(a.idempotencyKey, () => {
        const s = state.subs.get(a.ref); if (!s) throw new ProcessorError('resource_missing', 'No such subscription', { statusCode: 404 });
        if (a.quantity != null) s.quantity = a.quantity;
        if (a.price) { s.amount_cents = a.price.amount_cents; s.name = a.price.name; s.recurring = a.price.recurring; } // Batch R4 D-A3-108
        if (a.pause) s.status = 'paused';
        if (a.resume) s.status = 'active';
        if (a.cancelAtPeriodEnd != null) s.cancelAtPeriodEnd = !!a.cancelAtPeriodEnd;
        return { ...s };
      });
    },
    async cancelSubscription(a) {
      rec('subscription_cancel', a);
      return once(a.idempotencyKey, () => { const s = state.subs.get(a.ref); if (!s) throw new ProcessorError('resource_missing', 'No such subscription', { statusCode: 404 }); s.status = 'canceled'; return { ...s }; });
    },
    async refund(a) {
      rec('refund', a);
      return once(a.idempotencyKey, () => {
        const charge = state.charges.find((c) => c.ref === a.paymentRef);
        const already = state.refunds.filter((r) => r.paymentRef === a.paymentRef).reduce((s, r) => s + r.amount_cents, 0);
        if (charge && already + a.amount_cents > charge.amount_cents) throw new ProcessorError('charge_already_refunded', 'The charge has already been refunded', { statusCode: 402 });
        const r = { ref: id('re'), status: 'succeeded', amount_cents: a.amount_cents, paymentRef: a.paymentRef };
        state.refunds.push(r);
        return { ref: r.ref, status: r.status, amount_cents: r.amount_cents };
      });
    },
    async listCatalog() { return (state.catalog || []).map((c) => ({ ...c })); },
    async listPaymentMethods() { return [{ ref: 'pm_fake_visa', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2032 }]; },
    async detachPaymentMethod(a) { rec('detach', a); return { ok: true }; },
    verifyWebhook(rawBody, signatureHeader, { now } = {}) {
      verifySignature(rawBody, signatureHeader, webhookSecret, { now });
      try { return JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); } catch { throw new ProcessorError('bad_body', 'The event body is not JSON'); }
    },
    parseEvent(raw) { return raw?.neutral ? { id: raw.id, ...raw.neutral } : { id: raw?.id || '', type: 'ignored' }; },
    // A signed delivery of a neutral event, as the route receives it.
    webhook(neutral, { id: eventId = id('evt'), timestamp = Math.floor(Date.now() / 1000) } = {}) {
      const body = JSON.stringify({ id: eventId, type: 'fake', neutral });
      return { body, signature: signPayload(body, webhookSecret, timestamp), eventId };
    },
    // Make a hosted checkout "complete": register the charge a real processor would have taken.
    completeCharge(paymentRef, amount_cents, metadata = {}) { state.charges.push({ ref: paymentRef, amount_cents, metadata, offSession: false }); },
    randomId: () => crypto.randomBytes(6).toString('hex'),
  };
  return p;
}
