// Public payment routes (GHL parity wave 2, lane 17). No session: the token in the address is the credential, resolved on the server.
//   GET  /pay/<token>              a payment link, order form or text-to-pay page
//   POST /pay/<token>/quote        the price the page shows before paying (JSON), worked out by the same code the invoice uses
//   POST /pay/<token>              the customer pressed pay: makes the order and sends them to the hosted payment page
//   GET  /pay/<token>/done         thank-you page after the hosted page
//   GET/POST /d/<token>/pay        pay (part of) an issued invoice from its customer link
//   POST /hooks/pay/<hook token>   the processor's webhook: raw body, signature checked, no CSRF (the signature is the credential)
// Rate limited per IP like /b and /d. Nothing is charged here: the hosted payment page belongs to the processor, and none is made
// unless online payments are on (src/crm/online-pay.js resolveStatus).
import crypto from 'node:crypto';
import { config } from '../config.js';
import { consumeRateLimit, wantsJson } from '../security.js';
import { publicView, publicSubmit, publicQuote, publicLink, TOKEN } from '../crm/pay-links.js';
import { submitReview } from '../crm/pay-store.js';
import { startInvoicePayment, handleWebhook } from '../crm/online-pay.js';
import { documentBrand } from '../crm/doc-brand.js';
import { applyGiftToInvoice } from '../crm/pay-gift-w62.js'; // W6.2 D-A6-039
import { settleOrderForDocument } from '../crm/pay-orders.js';
import { resolvePublic } from '../crm/pay-attach-w61.js'; // W6.1 D-A6-020: a recipient's own link pays too

const origin = () => String(config.appUrl || '').replace(/\/+$/, '');

// Form fields are flat (the form parser does not nest): name, email, phone, ship_name, ship_line1, ship_line2, ship_city, ship_state,
// ship_zip, qty_<lineId>. A JSON body may send the nested shape instead.
export function bodyOf(raw = {}) {
  if (raw.customer && typeof raw.customer === 'object') return { ...raw, qty: raw.qty || {} };
  const qty = {};
  for (const [k, v] of Object.entries(raw)) { const m = /^qty_(\d{1,15})$/.exec(k); if (m) qty[m[1]] = v; }
  return {
    request_key: raw.request_key, delivery: raw.delivery, coupon_code: raw.coupon_code, gift_code: raw.gift_code, pay_later: raw.pay_later, notes: raw.notes, step: raw.step, qty,
    customer: { name: raw.name, email: raw.email, phone: raw.phone },
    ship: { name: raw.ship_name || raw.name, line1: raw.ship_line1, line2: raw.ship_line2, city: raw.ship_city, state: raw.ship_state, zip: raw.ship_zip, country: raw.ship_country },
  };
}

export default async function payPublicRoutes(app) {
  const view = (reply, data) => reply.view('public/pay.ejs', { customerDoc: true, title: data.title || 'Pay', mode: 'link', error: null, values: {}, requestKey: crypto.randomUUID(), page: null, quote: null, ...data }, { layout: 'layout-public.ejs' });
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before trying again.' });
    return true;
  };
  const json = (req) => wantsJson(req) || String(req.headers['content-type'] || '').includes('application/json');

  app.get('/pay/:token', async (req, reply) => {
    if (await limited(req, reply, 'pay-view', 120)) return reply;
    const page = await publicView(req.params.token);
    if (!page) { reply.code(404); return json(req) ? { error: 'This link is unavailable' } : view(reply, { mode: 'missing', title: 'Link unavailable' }); }
    if (json(req)) return { title: page.title, kind: page.kind, ready: page.ready, unavailable: page.unavailable, lines: page.lines || undefined, invoice: page.invoice || undefined };
    return view(reply, { page, token: req.params.token, title: page.title });
  });

  app.post('/pay/:token/quote', async (req, reply) => {
    if (await limited(req, reply, 'pay-quote', 60)) return reply;
    if (req.body?.gift_code && await limited(req, reply, 'pay-gift', 10)) return reply; // W6.2: guessing a gift card code is slowed to 10 tries per 15 minutes per address
    try { return await publicQuote(req.params.token, bodyOf(req.body)); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });

  app.post('/pay/:token', async (req, reply) => {
    if (await limited(req, reply, 'pay-submit', 15)) return reply;
    if (req.body?.gift_code && await limited(req, reply, 'pay-gift', 10)) return reply; // W6.2
    const b = bodyOf(req.body || {});
    if (req.body?.website) return json(req) ? { received: true } : view(reply, { mode: 'done', title: 'Thank you', message: 'Thank you.' }); // honeypot: accept, do nothing
    const page = await publicView(req.params.token);
    if (!page) return reply.code(404).send({ error: 'This link is unavailable' });
    try {
      // Two-step order form: step 1 only shows the review page with the price; step 2 makes the order.
      if (page.form_style === 'two_step' && String(b.step) === '1') {
        const quote = await publicQuote(req.params.token, b);
        return view(reply, { page, token: req.params.token, title: page.title, quote, values: req.body || {}, step: 2, requestKey: b.request_key || crypto.randomUUID() });
      }
      const out = await publicSubmit(req.params.token, b, { origin: origin() });
      if (json(req)) return { url: out.url };
      return reply.redirect(out.url, 303);
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'public payment failed'); return reply.code(500).send({ error: 'server_error', message: 'Your payment could not be started. Please try again.' }); }
      reply.code(e.statusCode);
      return json(req) ? { error: e.message } : view(reply, { page, token: req.params.token, title: page.title, error: e.message, values: req.body || {}, requestKey: crypto.randomUUID() });
    }
  });

  // A shopper reviews a product from a paid order: the order number and the email on it are the proof. It waits for a person to publish it.
  app.post('/pay/:token/review', async (req, reply) => {
    if (await limited(req, reply, 'pay-review', 10)) return reply;
    const found = await publicLink(req.params.token);
    if (!found) return reply.code(404).send({ error: 'This link is unavailable' });
    const b = req.body || {};
    try { return await submitReview(found.scope, { order_number: b.order_number, email: b.email, product_id: b.product_id, rating: b.rating, title: b.title, body: b.body }); }
    catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });

  app.get('/pay/:token/done', async (req, reply) => {
    if (await limited(req, reply, 'pay-done', 120)) return reply;
    const page = await publicView(req.params.token);
    if (!page) { reply.code(404); return view(reply, { mode: 'missing', title: 'Link unavailable' }); }
    return view(reply, { mode: 'done', title: 'Thank you', page, message: page.success_message || 'Thank you. Your payment is being confirmed and a receipt follows when sending is on.' });
  });

  // Pay an invoice from its customer link.
  app.post('/d/:token/pay', async (req, reply) => {
    if (await limited(req, reply, 'doc-pay', 20)) return reply;
    const doc = (await resolvePublic(String(req.params.token || '')))?.doc || null;
    if (!doc || doc.kind !== 'invoice') return reply.code(404).send({ error: 'Document unavailable' });
    const scope = { workspaceId: doc.workspace_id, projectId: doc.project_id, userId: null };
    try {
      // W6.2 D-A6-039: a gift card code on the invoice page pays first; the processor takes only what is left. A typed amount is ignored then.
      let amount = req.body?.amount; let gift = null;
      if (String(req.body?.gift_code || '').trim()) {
        if (await limited(req, reply, 'pay-gift', 10)) return reply;
        gift = await applyGiftToInvoice(scope, { documentId: doc.id, code: req.body.gift_code, requestKey: String(req.body?.request_key || '') });
        amount = undefined;
        if (gift.rest_cents === 0) {
          await settleOrderForDocument(scope, doc.id);
          const done = `${origin()}/d/${doc.public_token}?paid=1`;
          if (json(req)) return { url: done, gift_cents: gift.applied_cents, paid: true };
          return reply.redirect(done, 303);
        }
      }
      const out = await startInvoicePayment(scope, { document_id: doc.id, request_key: req.body?.request_key, amount }, {
        successUrl: `${origin()}/d/${doc.public_token}?paid=1`, cancelUrl: `${origin()}/d/${doc.public_token}`, channel: 'invoice', source: 'invoice' });
      if (json(req)) return { url: out.url };
      return reply.redirect(out.url, 303);
    } catch (e) {
      if (!e.crm) { req.log.error({ err: e }, 'invoice payment failed'); return reply.code(500).send({ error: 'server_error' }); }
      reply.code(e.statusCode);
      if (json(req)) return { error: e.message };
      const brand = await documentBrand(doc);
      return reply.view('public/document.ejs', { title: `Invoice ${doc.number}`, doc, error: e.message, financing: [], brand, payOnline: false }, { layout: 'layout-public.ejs' });
    }
  });

  // The webhook gets its own scope so the raw bytes reach the signature check untouched.
  await app.register(async (hook) => {
    hook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => done(null, body));
    hook.post('/hooks/pay/:token', { bodyLimit: 1024 * 1024 }, async (req, reply) => {
      const token = String(req.params.token || '');
      if (!TOKEN.test(token)) return reply.code(404).send({ error: 'not_found' });
      if (!await consumeRateLimit(`pay-hook:${token}`, { limit: 600, seconds: 60 }) || !await consumeRateLimit(`pay-hook-ip:${req.ip}`, { limit: 1200, seconds: 60 })) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
      try {
        // Batch R2 GHL-071: PayPal signs with its own header set; pass those as one JSON string when present.
        const paypalHeaders = ['paypal-auth-algo', 'paypal-cert-url', 'paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time'].filter((h) => req.headers[h]);
        const signature = paypalHeaders.length ? JSON.stringify(Object.fromEntries(paypalHeaders.map((h) => [h, String(req.headers[h])]))) : String(req.headers['stripe-signature'] || req.headers['x-pay-signature'] || '');
        const out = await handleWebhook(token, Buffer.isBuffer(req.body) ? req.body : Buffer.from(String(req.body || '')), signature);
        return reply.code(out.status).send(out.body);
      } catch (e) {
        req.log.error({ err: e }, 'payment webhook failed');
        return reply.code(500).send({ error: 'server_error' });
      }
    });
  });
}
