// The payment processor interface (GHL parity wave 2, lane 17). Every online payment feature (invoice pay page, payment links,
// order forms, text to pay, subscriptions, refunds, booking deposits, store checkout, rebilling) talks to ONE interface, so a
// provider is a file that fills it in and the fake used by tests fills it in too.
//
//   ensureCustomer({ contact, idempotencyKey })                          -> { ref }
//   createPaymentIntent({ amount_cents, currency, customerRef, paymentMethodRef, offSession, confirm, metadata, idempotencyKey, ... })
//                                                                        -> { ref, status, clientSecret, failure }
//   createCheckoutSession({ mode, name, amount_cents, recurring, successUrl, cancelUrl, metadata, idempotencyKey, ... }) -> { ref, url, paymentRef }
//   createSubscription / updateSubscription / cancelSubscription        -> { ref, status, currentPeriodEnd, cancelAtPeriodEnd, quantity }
//   refund({ paymentRef, amount_cents, reason, idempotencyKey })        -> { ref, status, amount_cents }
//   listPaymentMethods({ customerRef }) / detachPaymentMethod({ methodRef }) / listCatalog() (active prices with products, read only)
//   verifyWebhook(rawBody, signatureHeader) -> provider event (throws ProcessorError on a bad or stale signature)
//   parseEvent(providerEvent) -> a neutral event { id, type, ... } (payment.succeeded, payment.failed, checkout.completed,
//                                 checkout.expired, charge.refunded, subscription.updated, subscription.canceled,
//                                 subscription.invoice_paid, subscription.invoice_failed, method.attached, ignored)
//
// Money is integer cents everywhere. Every write carries an idempotency key. Nothing is charged until a project saved keys, switched
// online payments on, and the server flag CRM_STRIPE_ENABLED is set (see resolveStatus in src/crm/online-pay.js).
import crypto from 'node:crypto';
import { createStripe, STRIPE_METHODS } from './stripe.js';
import { createPaypal } from './paypal.js';
import { ProcessorError } from './signature.js';

export { ProcessorError } from './signature.js';
export { createFake, FAKE_WEBHOOK_SECRET } from './fake.js';

// What each provider can do today. Only Stripe is built; the others are listed honestly so the settings page can say so.
export const SALE_CHANNELS = ['invoice', 'payment_link', 'order_form', 'booking', 'subscription', 'text_to_pay', 'store'];
export const PROVIDERS = [
  { key: 'stripe', label: 'Stripe', implemented: true, methods: STRIPE_METHODS, covers: SALE_CHANNELS, keyFields: ['secret_key', 'webhook_secret'], needs: 'A Stripe secret key and a webhook signing secret' },
  { key: 'paypal', label: 'PayPal', implemented: true, methods: ['paypal'], covers: ['invoice', 'payment_link', 'order_form', 'booking', 'text_to_pay', 'store'], keyFields: ['client_id', 'client_secret', 'webhook_id'], needs: 'A PayPal client id and secret, and the webhook id (GHL-071, Batch R2; no subscriptions or saved cards — PayPal buyers pay at PayPal)' },
  { key: 'square', label: 'Square', implemented: false, methods: [], covers: [], keyFields: [], needs: 'Not built yet' },
  { key: 'nmi', label: 'NMI', implemented: false, methods: [], covers: [], keyFields: [], needs: 'Not built yet' },
  { key: 'authorizenet', label: 'Authorize.net', implemented: false, methods: [], covers: [], keyFields: [], needs: 'Not built yet' },
];
export const providerInfo = (key) => PROVIDERS.find((p) => p.key === key) || null;

// A secret key in Stripe's format, checked without calling anyone. Returns the mode ('test' or 'live') and a short hint (last 4).
export function stripeKeyShape(secretKey) {
  const s = String(secretKey || '').trim();
  if (!/^(sk|rk)_(test|live)_[A-Za-z0-9]{8,}$/.test(s)) throw new ProcessorError('bad_key', 'That does not look like a Stripe secret key (it starts with sk_test_, sk_live_, rk_test_ or rk_live_)');
  return { secretKey: s, mode: s.includes('_live_') ? 'live' : 'test', hint: s.slice(-4) };
}
export function webhookSecretShape(secret) {
  const s = String(secret || '').trim();
  if (!/^whsec_[A-Za-z0-9_]{8,}$/.test(s)) throw new ProcessorError('bad_key', 'That does not look like a Stripe webhook signing secret (it starts with whsec_)');
  return s;
}

// Tests install a fake here. While one is set, resolveStatus uses it instead of building a real processor, and the server flag is
// not required (the project's saved account, switch and channels still are, so the switches are tested too).
let override = null;
export const useProcessorForTests = (p) => { override = p; };
export const processorOverride = () => override;

export function createProcessor(provider, keys, { fetchImpl } = {}) {
  if (override) return override;
  if (provider === 'stripe') return createStripe({ secretKey: keys.secret_key, webhookSecret: keys.webhook_secret || '', fetchImpl });
  if (provider === 'paypal') return createPaypal({ clientId: keys.client_id, clientSecret: keys.client_secret, webhookId: keys.webhook_id || '', mode: keys.mode || 'test', fetchImpl });
  throw new ProcessorError('not_built', `${providerInfo(provider)?.label || provider} is not built yet`);
}

// PayPal's keys are opaque strings, checked without calling anyone. Mode is the owner's pick (sandbox or live).
export function paypalKeyShape(clientId, clientSecret) {
  const id = String(clientId || '').trim(); const secret = String(clientSecret || '').trim();
  if (!/^[A-Za-z0-9_-]{20,}$/.test(id)) throw new ProcessorError('bad_key', 'That does not look like a PayPal client id');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(secret)) throw new ProcessorError('bad_key', 'That does not look like a PayPal client secret');
  return { clientId: id, clientSecret: secret, hint: id.slice(-4) };
}

// Neutral id for a database key column: 36 characters shaped like a UUID, the same every time for the same text.
export function uuidFrom(text) {
  const h = crypto.createHash('sha256').update(String(text)).digest('hex');
  const v = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${v}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}
