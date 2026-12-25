// test/ghl-batch-r2.pure.test.js - GHL Batch R2 (23 rows: W1.4, W1.7, W2.1, W2.4, W2.5, W3.1, W3.2, W3.3, W3.4 remainders).
// No database, no network: the pure rules only - DNS record planning, pay-later minimums, the PayPal processor against a
// fake fetch, rental hour bands / variants / rate units / hourly pricing, WhatsApp notice cleaning, visit tell statuses,
// the meeting provider pick, the page-body catalog gate, the labels merge token and the mailbox dialog gate.
// Every R2 flag defaults OFF; the gates are asserted by toggling config. Run: node scripts/quiet.mjs -- node --test test/ghl-batch-r2.pure.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { config } = await import('../src/config.js');
const dns = await import('../src/crm/dns-providers.js');
const bp = await import('../src/crm/booking-pay.js');
const { createPaypal } = await import('../src/crm/processor/paypal.js');
const rp = await import('../src/crm/rental-pricing.js');
const vr = await import('../src/field/visit-rules.js');
const cm = await import('../src/crm/calendar-meetings.js');
const i18n = await import('../src/i18n.js');
const mt = await import('../src/crm/merge-tokens.js');
const mo = await import('../src/crm/mailbox-oauth.js');
const resume = await import('../src/crm/workflow-resume.js');

const KEYS = ['hubspotLive', 'mailboxOauth', 'threadCardActions', 'waButtonWait', 'rentalWhatsapp', 'rentalVariants', 'rentalIcsSync', 'rentalRateUnits', 'bookingPayLater', 'bookingCardFile', 'paypalEnabled', 'meetProviders', 'googleCalendar', 'calendlySync', 'bookingPageCode', 'visitCustomerTell', 'leadBooking', 'customValueLangs', 'i18nPageBodies'];
after(() => { for (const k of KEYS) config.crm[k] = false; });

// ---------- flags ----------
test('R2 flags: all nineteen default off', () => {
  for (const k of KEYS) assert.equal(config.crm[k], false, k);
});

// ---------- GHL-132: DNS record planning ----------
test('planRecordAction: exists, SPF conflict, CNAME blocked, plain create', () => {
  assert.equal(dns.planRecordAction({ type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none', key: 'dmarc' }, [{ type: 'TXT', content: '"v=DMARC1; p=none"' }]).state, 'exists');
  assert.equal(dns.planRecordAction({ type: 'TXT', name: '@', value: 'v=spf1 include:new ~all', key: 'spf' }, [{ type: 'TXT', content: 'v=spf1 include:old ~all' }]).state, 'conflict');
  assert.equal(dns.planRecordAction({ type: 'CNAME', name: 'mail', value: 'target.example' }, [{ type: 'A', content: '1.2.3.4' }]).state, 'conflict');
  assert.equal(dns.planRecordAction({ type: 'TXT', name: 'proof', value: 'abc' }, []).state, 'create');
});

// ---------- D-A2-025: pay-later minimums ----------
test('payLaterMethods: Klarna from $35, Affirm from $50, nothing below', () => {
  assert.deepEqual(bp.payLaterMethods(3499), []);
  assert.deepEqual(bp.payLaterMethods(3500), ['klarna']);
  assert.deepEqual(bp.payLaterMethods(5000), ['klarna', 'affirm']);
  assert.equal(bp.PAY_LATER_MIN.klarna, 3500);
  assert.equal(bp.PAY_LATER_MIN.affirm, 5000);
});

// ---------- GHL-071: PayPal against a fake fetch ----------
const fakePaypalFetch = (calls) => async (url, opts = {}) => {
  calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body || '' });
  if (String(url).endsWith('/v1/oauth2/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'tok-1', expires_in: 3600 }) };
  if (String(url).endsWith('/v2/checkout/orders')) return { ok: true, status: 201, json: async () => ({ id: 'ORDER1', status: 'CREATED', links: [{ rel: 'approve', href: 'https://paypal.example/approve/ORDER1' }] }) };
  return { ok: false, status: 404, json: async () => ({}) };
};
test('PayPal: checkout session is an Orders v2 order with an approve link', async () => {
  const calls = [];
  const pp = createPaypal({ clientId: 'A'.repeat(24), clientSecret: 'B'.repeat(24), mode: 'test', fetchImpl: fakePaypalFetch(calls) });
  const s = await pp.createCheckoutSession({ name: 'Invoice 7', amount_cents: 12345, currency: 'usd', successUrl: 'https://x.example/ok', cancelUrl: 'https://x.example/no', idempotencyKey: 'k1' });
  assert.equal(s.url, 'https://paypal.example/approve/ORDER1');
  const order = calls.find((c) => c.url.endsWith('/v2/checkout/orders'));
  const body = JSON.parse(order.body);
  assert.equal(body.intent, 'CAPTURE');
  assert.equal(body.purchase_units[0].amount.value, '123.45');
  assert.equal(calls[0].url, 'https://api-m.sandbox.paypal.com/v1/oauth2/token');
});
test('PayPal: parseEvent maps captures, and an external refund is deliberately ignored', () => {
  const pp = createPaypal({ clientId: 'A'.repeat(24), clientSecret: 'B'.repeat(24), fetchImpl: fakePaypalFetch([]) });
  assert.equal(pp.parseEvent({ event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'CAP1', amount: { value: '10.00', currency_code: 'USD' }, supplementary_data: { related_ids: { order_id: 'ORDER1' } } } }).type, 'payment.succeeded');
  assert.equal(pp.parseEvent({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: {} }).type, 'ignored');
  assert.equal(pp.parseEvent({ event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'ORDER1' } }).type, 'checkout.approved');
});

// ---------- rentals: hour rules, variants, rate units, hourly ----------
const LISTING = { nightly_cents: 10000, min_nights: 1, max_nights: 60, max_guests: 6, fees: '[]', addons: '[]', price_rules: '[]', tax_bps: 0, deposit_cents: 0, rate_unit: 'night', variants: null };
test('cleanRule hour: refused while the rate-units flag is off, cleaned while on, text round-trips', () => {
  assert.throws(() => rp.cleanRule({ type: 'hour', name: 'Peak', from_hour: 9, to_hour: 17, percent: 20 }), /switched off/);
  config.crm.rentalRateUnits = true;
  const r = rp.cleanRule({ type: 'hour', name: 'Peak', from_hour: 9, to_hour: 17, percent: 20 });
  assert.deepEqual([r.from_hour, r.to_hour, r.value_bps], [9, 17, 2000]);
  const text = rp.rulesText([r]);
  assert.equal(text, 'hour | Peak | 9 | 17 | percent | 20');
  assert.deepEqual(rp.cleanPriceRules(text), [r]);
  config.crm.rentalRateUnits = false;
});
test('hourRate: band, wrap past midnight, fixed sets the price', () => {
  const rules = [{ type: 'hour', name: 'Peak', mode: 'percent', value_bps: 2000, from_hour: 9, to_hour: 17 }, { type: 'hour', name: 'Night', mode: 'fixed', value_cents: 3000, from_hour: 22, to_hour: 2 }];
  assert.equal(rp.hourRate(LISTING, rules, 10), 12000);
  assert.equal(rp.hourRate(LISTING, rules, 20), 10000);
  assert.equal(rp.hourRate(LISTING, rules, 23), 3000);
  assert.equal(rp.hourRate(LISTING, rules, 1), 3000);
});
test('cleanVariants + priceStay: the variant delta shifts the nightly price', () => {
  const v = rp.cleanVariants([{ name: 'King', units: 2, delta: '20.00' }, { name: 'Queen' }]);
  assert.equal(v[0].delta_cents, 2000); assert.equal(v[0].units, 2); assert.equal(v[1].id, 'v2');
  config.crm.rentalVariants = true;
  const listing = { ...LISTING, variants: JSON.stringify(v) };
  assert.equal(rp.findVariant(listing, 'v1').name, 'King');
  const q = rp.priceStay(listing, { start: '2026-12-01', end: '2026-12-03', guests: 2, variant_id: 'v1' });
  assert.equal(q.total_cents, 24000);
  assert.throws(() => rp.priceStay(listing, { start: '2026-12-01', end: '2026-12-03', guests: 2, variant_id: 'gone' }), /not offered/);
  config.crm.rentalVariants = false;
  assert.throws(() => rp.priceStay(listing, { start: '2026-12-01', end: '2026-12-03', guests: 2, variant_id: 'v1' }), /switched off/);
});
test('priceStay week unit: whole weeks at the per-week price', () => {
  config.crm.rentalRateUnits = true;
  const q = rp.priceStay({ ...LISTING, nightly_cents: 70000, rate_unit: 'week' }, { start: '2026-12-01', end: '2026-12-15', guests: 2 });
  assert.equal(q.units, 2);
  assert.equal(q.total_cents, 140000);
  config.crm.rentalRateUnits = false;
});
test('priceHourly: per-hour lines, a span across midnight', () => {
  config.crm.rentalRateUnits = true;
  const listing = { ...LISTING, nightly_cents: 5000, rate_unit: 'hour' };
  const day = rp.priceHourly(listing, { date: '2026-12-01', start_time: '09:00', end_time: '11:00', guests: 1 });
  assert.equal(day.hours, 2); assert.equal(day.total_cents, 10000); assert.equal(day.crosses_midnight, false);
  const night = rp.priceHourly(listing, { date: '2026-12-01', start_time: '22:00', end_time: '01:00', guests: 1 });
  assert.equal(night.hours, 3); assert.equal(night.crosses_midnight, true);
  assert.throws(() => rp.priceHourly(listing, { date: '2026-12-01', start_time: '09:30', end_time: '11:00', guests: 1 }), /whole hours/);
  config.crm.rentalRateUnits = false;
});

// ---------- D-A2-041: WhatsApp rental notices ----------
test('cleanNotice whatsapp: refused while off; on = guest-only, no subject, template kept', () => {
  assert.throws(() => rp.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'whatsapp', body: 'Hi' }), /switched off/);
  config.crm.rentalWhatsapp = true;
  const n = rp.cleanNotice({ kind: 'booked', audience: 'guest', channel: 'whatsapp', body: 'Hi {{first_name}}', subject: 'ignored', wa_template: 'stay_booked' });
  assert.equal(n.subject, '');
  assert.equal(n.wa_template, 'stay_booked');
  assert.throws(() => rp.cleanNotice({ kind: 'booked', audience: 'staff', channel: 'whatsapp', body: 'Hi' }), /guest|team/);
  config.crm.rentalWhatsapp = false;
});

// ---------- D-A2-136: visit tell statuses ----------
test('cleanStatuses: tell parses, round-trips through text, an unknown flag is refused', () => {
  const list = vr.cleanStatuses('On the way | alert | tell\nArrived');
  assert.deepEqual(list[0], { key: 'on_the_way', label: 'On the way', notify: true, tell: true });
  assert.equal(list[1].tell, false);
  assert.equal(vr.statusesText(list), 'On the way | alert | tell\nArrived');
  assert.deepEqual(vr.parseStatuses(JSON.stringify(list)), list);
  assert.throws(() => vr.cleanStatuses('Done | shout'), /only options/);
});

// ---------- S-347: meeting provider pick ----------
test('providerOf: the calendar choice wins, then the booking choice, else none', () => {
  assert.equal(cm.providerOf({ meeting_provider: 'teams' }), 'teams');
  assert.equal(cm.providerOf({ meeting_provider: '', meeting_choice: JSON.stringify({ type: 'google_meet' }) }), 'google_meet');
  assert.equal(cm.providerOf({}), null);
});

// ---------- D-A1-101: the page-body catalog gate ----------
test('translator: page-body strings stay English while the flag is off, translate while on', () => {
  assert.equal(i18n.translator('es')('Booking unavailable'), 'Booking unavailable');
  assert.equal(i18n.translator('es')('Contacts'), 'Contactos', 'the base catalog always applies');
  config.crm.i18nPageBodies = true;
  assert.equal(i18n.translator('es')('Booking unavailable'), 'Reserva no disponible');
  config.crm.i18nPageBodies = false;
});

// ---------- D-A1-036: labels merge tokens ----------
test('fillTokens: {{labels.contacts}} prints the renamed word, blank without values', () => {
  const vault = mt.newVault();
  const out = mt.fillTokens('Your {{labels.contacts}} and {{labels.contact}}', { tz: 'UTC', locale: 'en-US', labels: { contacts: 'Clients', contact: 'Client' } }, vault);
  assert.equal(vault.unseal(out), 'Your Clients and Client');
  const vault2 = mt.newVault();
  assert.equal(vault2.unseal(mt.fillTokens('X {{labels.contacts}} Y', { tz: 'UTC', locale: 'en-US', labels: {} }, vault2)), 'X  Y');
});

// ---------- D-A2-020: mailbox dialog gate ----------
test('mailboxDialogUrl: not configured without app keys; a real dialog URL with them', () => {
  delete process.env.GOOGLE_MAILBOX_CLIENT_ID; delete process.env.GOOGLE_MAILBOX_CLIENT_SECRET;
  assert.equal(mo.mailboxProviderReady('google'), false);
  assert.throws(() => mo.mailboxDialogUrl('google', 'state1'), /not configured/);
  process.env.GOOGLE_MAILBOX_CLIENT_ID = 'id-123'; process.env.GOOGLE_MAILBOX_CLIENT_SECRET = 'secret-123';
  const u = new URL(mo.mailboxDialogUrl('google', 'state1'));
  assert.equal(u.searchParams.get('client_id'), 'id-123');
  assert.equal(u.searchParams.get('scope'), 'https://mail.google.com/');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  delete process.env.GOOGLE_MAILBOX_CLIENT_ID; delete process.env.GOOGLE_MAILBOX_CLIENT_SECRET;
});

// ---------- D-A2-124: the WhatsApp button event name ----------
test('WA_BUTTON_EVENT is its own event, distinct from the social postback', () => {
  assert.equal(resume.WA_BUTTON_EVENT, 'whatsapp_button');
  assert.equal(resume.SOCIAL_POSTBACK_EVENT, 'social_postback');
});
