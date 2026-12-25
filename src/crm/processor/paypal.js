// PayPal implementation of the payment processor interface (src/crm/processor/index.js), GHL parity W3.3 GHL-071
// (Batch R2). Talks to PayPal's REST API (Orders v2 + Payments v2) with the project's own client id and secret;
// the fetch implementation is injected so tests check the exact requests without a network. Nothing here runs
// unless a project saved PayPal keys, switched online payments on, and the server flag CRM_PAYPAL is set
// (resolveStatus in src/crm/online-pay.js).
// What PayPal can and cannot do in this interface, honestly:
//   - a hosted checkout page is an Order the buyer approves; the money moves on the capture call, which the
//     webhook handler makes when the ORDER.APPROVED event arrives (applyEvent's 'checkout.approved' case).
//   - there are no PayPal "customers" or saved cards here: ensureCustomer returns a stable local reference, and
//     payment intents / subscriptions are not offered (ProcessorError 'not_supported'), so no channel that needs
//     them can pick PayPal (the registry's covers list says which channels may).
import crypto from 'node:crypto';
import { ProcessorError } from './signature.js';

export const API_BASES = { test: 'https://api-m.sandbox.paypal.com', live: 'https://api-m.paypal.com' };
const notSupported = (what) => new ProcessorError('not_supported', `PayPal does not offer ${what} here`, { statusCode: 400 });
const uuidFrom = (text) => { // same shape as processor/index.js uuidFrom, kept local to avoid an import cycle
  const h = crypto.createHash('sha256').update(String(text)).digest('hex');
  const v = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${v}${h.slice(18, 20)}-${h.slice(20, 32)}`;
};
const dollars = (cents) => { const v = Number(cents); if (!Number.isSafeInteger(v) || v < 0) throw new ProcessorError('bad_amount', 'Amount must be whole cents'); return (v / 100).toFixed(2); };
const centsOf = (value) => Math.round(Number(value) * 100);

export function createPaypal({ clientId, clientSecret, webhookId = '', mode = 'test', fetchImpl = globalThis.fetch } = {}) {
  if (!/^[A-Za-z0-9_-]{20,}$/.test(String(clientId || ''))) throw new ProcessorError('bad_key', 'The PayPal client id is not in the expected format');
  if (!/^[A-Za-z0-9_-]{20,}$/.test(String(clientSecret || ''))) throw new ProcessorError('bad_key', 'The PayPal client secret is not in the expected format');
  const base = API_BASES[mode] || API_BASES.test;
  let token = null; let tokenAt = 0;
  async function accessToken() {
    if (token && Date.now() < tokenAt - 60000) return token;
    let res;
    try {
      res = await fetchImpl(`${base}/v1/oauth2/token`, { method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials', signal: AbortSignal.timeout(20000) });
    } catch (e) { throw new ProcessorError('network', `Could not reach PayPal: ${e.message}`, { statusCode: 502, retryable: true }); }
    const j = await res.json().catch(() => null);
    if (!res.ok || !j?.access_token) throw new ProcessorError(j?.error || 'auth_failed', String(j?.error_description || `PayPal answered ${res.status}`).slice(0, 300), { statusCode: res.status === 401 ? 402 : 502 });
    token = j.access_token; tokenAt = Date.now() + Number(j.expires_in || 3600) * 1000;
    return token;
  }
  async function call(method, path, body, { idempotencyKey } = {}) {
    const t = await accessToken();
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', ...(idempotencyKey ? { 'PayPal-Request-Id': String(idempotencyKey).slice(0, 255) } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    } catch (e) { throw new ProcessorError('network', `Could not reach PayPal: ${e.message}`, { statusCode: 502, retryable: true }); }
    const j = res.status === 204 ? {} : await res.json().catch(() => null);
    if (!res.ok) {
      const issue = j?.details?.[0]?.issue || j?.name || 'paypal_error';
      throw new ProcessorError(String(issue).toLowerCase(), String(j?.details?.[0]?.description || j?.message || `PayPal answered ${res.status}`).slice(0, 300), { statusCode: res.status >= 500 ? 502 : 402, retryable: res.status >= 500 || res.status === 429 });
    }
    return j;
  }
  const captureOf = (order) => (order?.purchase_units || []).flatMap((u) => u.payments?.captures || [])[0] || null;
  return {
    name: 'paypal', mode,
    async ensureCustomer({ contact }) { return { ref: `pp_${uuidFrom(`contact:${contact.id}`)}` }; }, // no PayPal-side customer exists; the reference is ours alone
    async createPaymentIntent() { throw notSupported('off-session card charges'); },
    async createCheckoutSession({ name, amount_cents, currency = 'usd', successUrl, cancelUrl, metadata, idempotencyKey, clientReference }) {
      const order = await call('POST', '/v2/checkout/orders', {
        intent: 'CAPTURE',
        purchase_units: [{ description: String(name).slice(0, 127), custom_id: clientReference ? String(clientReference).slice(0, 127) : undefined, amount: { currency_code: String(currency).toUpperCase(), value: dollars(amount_cents) } }],
        application_context: { return_url: successUrl, cancel_url: cancelUrl, user_action: 'PAY_NOW', shipping_preference: 'NO_SHIPPING' },
      }, { idempotencyKey });
      const approve = (order.links || []).find((l) => l.rel === 'approve' || l.rel === 'payer-action');
      if (!approve?.href) throw new ProcessorError('no_approve_link', 'PayPal did not return an approval link', { statusCode: 502 });
      return { ref: order.id, url: approve.href, paymentRef: null };
    },
    /** Capture an approved order. A second capture answers with the capture that already happened. */
    async captureOrder(orderRef) {
      try {
        const order = await call('POST', `/v2/checkout/orders/${encodeURIComponent(orderRef)}/capture`, {});
        const cap = captureOf(order);
        if (!cap) throw new ProcessorError('no_capture', 'PayPal approved the order but made no capture', { statusCode: 502 });
        return { ref: cap.id, status: String(cap.status || '').toLowerCase(), amount_cents: centsOf(cap.amount?.value) };
      } catch (e) {
        if (e instanceof ProcessorError && e.code === 'order_already_captured') {
          const order = await call('GET', `/v2/checkout/orders/${encodeURIComponent(orderRef)}`);
          const cap = captureOf(order);
          if (cap) return { ref: cap.id, status: String(cap.status || '').toLowerCase(), amount_cents: centsOf(cap.amount?.value) };
        }
        throw e;
      }
    },
    async createSubscription() { throw notSupported('subscriptions'); },
    async updateSubscription() { throw notSupported('subscriptions'); },
    async cancelSubscription() { throw notSupported('subscriptions'); },
    async refund({ paymentRef, amount_cents, reason, idempotencyKey }) {
      const r = await call('POST', `/v2/payments/captures/${encodeURIComponent(paymentRef)}/refund`, { amount: amount_cents ? { value: dollars(amount_cents), currency_code: 'USD' } : undefined, note_to_payer: reason ? String(reason).slice(0, 255) : undefined }, { idempotencyKey });
      return { ref: r.id, status: String(r.status || '').toLowerCase(), amount_cents: centsOf(r.amount?.value) };
    },
    async listPaymentMethods() { return []; }, // PayPal buyers keep their instruments at PayPal
    async detachPaymentMethod() { throw notSupported('saved payment methods'); },
    async listCatalog() { return []; },
    /** PayPal verifies a webhook by calling back with the transmission + our webhook id; the headers ride in the signature argument as a JSON object. */
    async verifyWebhook(rawBody, signatureHeader) {
      let body; try { body = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)); } catch { throw new ProcessorError('bad_body', 'The event body is not JSON'); }
      let headers = {}; try { headers = JSON.parse(String(signatureHeader || '')); } catch { headers = {}; }
      if (!webhookId) throw new ProcessorError('no_webhook_id', 'Save the PayPal webhook id so deliveries can be verified');
      const verdict = await call('POST', '/v1/notifications/verify-webhook-signature', {
        auth_algo: headers['paypal-auth-algo'], cert_url: headers['paypal-cert-url'], transmission_id: headers['paypal-transmission-id'],
        transmission_sig: headers['paypal-transmission-sig'], transmission_time: headers['paypal-transmission-time'], webhook_id: webhookId, webhook_event: body,
      });
      if (verdict.verification_status !== 'SUCCESS') throw new ProcessorError('bad_signature', 'PayPal did not verify this webhook delivery');
      return body;
    },
    parseEvent(body) {
      const type = String(body?.event_type || '');
      const resource = body?.resource || {};
      const meta = (() => { try { return JSON.parse(String(resource.custom_id || '')); } catch { return {}; } })();
      const txMeta = String(resource.custom_id || '').startsWith('tx') ? { rh_tx: String(resource.custom_id).slice(2) } : meta;
      switch (type) {
        case 'CHECKOUT.ORDER.APPROVED': return { id: body.id, type: 'checkout.approved', ref: resource.id, metadata: txMeta, amount_cents: centsOf(resource.purchase_units?.[0]?.amount?.value) };
        case 'PAYMENT.CAPTURE.COMPLETED': return { id: body.id, type: 'payment.succeeded', ref: resource.id, metadata: txMeta, amount_cents: centsOf(resource.amount?.value) };
        case 'PAYMENT.CAPTURE.DENIED': case 'PAYMENT.CAPTURE.DECLINED': return { id: body.id, type: 'payment.failed', ref: resource.id, metadata: txMeta, failure: 'PayPal declined the capture' };
        // A refund made at PayPal itself is NOT mapped: its event carries that one refund's amount, while the
        // books reconcile on the capture's refunded total, so guessing would write a wrong figure. Refunds made
        // inside RankHub (refund() above) reconcile through the normal path.
        case 'PAYMENT.CAPTURE.REFUNDED': return { id: body.id, type: 'ignored' };
        case 'CHECKOUT.ORDER.VOIDED': return { id: body.id, type: 'checkout.expired', ref: resource.id, metadata: txMeta };
        default: return { id: body?.id || '', type: 'ignored' };
      }
    },
  };
}
