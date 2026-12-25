// WhatsApp over Meta's Cloud API (GHL parity GHL-030/031/546, 2026-10-31), pure parts: the webhook payload parser, the
// 24-hour reply window, the send gate, the Graph request shapes (fake fetch), the template mapping and the signature check.
// No database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as W from '../src/crm/whatsapp.js';

const payload = {
  object: 'whatsapp_business_account',
  entry: [{ id: '111', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '18595550100', phone_number_id: '555' },
    contacts: [{ profile: { name: 'Pat Lee' }, wa_id: '15025550123' }],
    messages: [
      { from: '15025550123', id: 'wamid.A1', timestamp: '1761900000', type: 'text', text: { body: 'Hi, can you look at my roof?' } },
      { from: '15025550123', id: 'wamid.A2', timestamp: '1761900001', type: 'image', image: { id: 'MEDIA1', mime_type: 'image/jpeg', caption: 'the leak' } },
      { from: '15025550123', id: 'wamid.A3', timestamp: '1761900002', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'yes', title: 'Yes please' } } },
    ],
  } }, { field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '18595550100', phone_number_id: '555' },
    statuses: [{ id: 'wamid.OUT1', status: 'delivered', timestamp: '1761900100', recipient_id: '15025550123' },
      { id: 'wamid.OUT2', status: 'failed', recipient_id: '15025550123', errors: [{ code: 131026, title: 'Message undeliverable' }] }],
  } }] }],
};

test('parseWebhook: messages and statuses from every entry, text / caption / button title as the body, phone in E.164', () => {
  const p = W.parseWebhook(payload);
  assert.equal(p.messages.length, 3);
  assert.deepEqual(p.messages[0], { phoneNumberId: '555', id: 'wamid.A1', from: '+15025550123', name: 'Pat Lee', type: 'text', body: 'Hi, can you look at my roof?', mediaId: '', mime: '', at: 1761900000000 });
  assert.equal(p.messages[1].body, 'the leak'); assert.equal(p.messages[1].mediaId, 'MEDIA1'); assert.equal(p.messages[1].mime, 'image/jpeg');
  assert.equal(p.messages[2].body, 'Yes please');
  assert.deepEqual(p.statuses, [
    { phoneNumberId: '555', id: 'wamid.OUT1', status: 'delivered', recipient: '+15025550123', errorCode: '', errorTitle: '' },
    { phoneNumberId: '555', id: 'wamid.OUT2', status: 'failed', recipient: '+15025550123', errorCode: '131026', errorTitle: 'Message undeliverable' },
  ]);
  assert.deepEqual(W.parseWebhook({ object: 'page', entry: [] }), { messages: [], statuses: [] });
  assert.deepEqual(W.parseWebhook(null), { messages: [], statuses: [] });
  assert.equal(W.parseWebhook({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '1' }, messages: [{ id: 'x', from: '1', type: 'audio', audio: { id: 'M', mime_type: 'audio/ogg' } }] } }] }] }).messages[0].body, '[audio]');
});

test('parseWebhook keeps Click to WhatsApp ad attribution without requiring a click ID', () => {
  const p = structuredClone(payload);
  const [first, second, third] = p.entry[0].changes[0].value.messages;
  first.referral = { source_type: 'ad', source_id: '12000000000000001', source_url: 'https://fb.me/example' };
  second.referral = { source_type: 'post', source_id: '12000000000000002' };
  third.referral = { source_type: 'ad', source_id: 'invalid id' };
  const messages = W.parseWebhook(p).messages;
  assert.deepEqual(messages[0].adReferral, { ad_id: '12000000000000001', campaign: '', source_url: 'https://fb.me/example' });
  assert.equal(messages[1].adReferral, undefined);
  assert.equal(messages[2].adReferral, undefined);
  first.referral.source_url = 'javascript:void(0)';
  assert.equal(W.parseWebhook(p).messages[0].adReferral.source_url, '');
});

test('withinWindow: a free-form text goes only within 24 hours of the last inbound message', () => {
  const now = new Date('2026-10-31T12:00:00Z');
  assert.equal(W.withinWindow(new Date('2026-10-30T12:00:01Z'), now), true);
  assert.equal(W.withinWindow(new Date('2026-10-30T11:59:59Z'), now), false);
  assert.equal(W.withinWindow(null, now), false);
});

test('gate: every switch has its own plain reason; all on = on', () => {
  const base = { whatsappEnabled: true, sendEnabled: true, switches: { whatsapp_live: 1 }, connected: true };
  assert.deepEqual(W.gate(base), { on: true, reason: '' });
  assert.match(W.gate({ ...base, sendEnabled: false }).reason, /CRM_SEND_ENABLED/);
  assert.match(W.gate({ ...base, whatsappEnabled: false }).reason, /CRM_WHATSAPP_ENABLED/);
  assert.match(W.gate({ ...base, connected: false }).reason, /Settings > WhatsApp/);
  assert.match(W.gate({ ...base, switches: { whatsapp_live: 0 } }).reason, /not live/);
});

function fakeHttp(answers) {
  const calls = [];
  const http = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null, auth: init.headers?.Authorization || '' });
    const a = answers.shift() || { messages: [{ id: 'wamid.SENT' }] };
    return { ok: !a.error, status: a.error ? 400 : 200, json: async () => a };
  };
  return { http, calls };
}

test('client: text, image-with-caption, template and the two reads hit the Cloud API with the bearer token', async () => {
  const { http, calls } = fakeHttp([{ messages: [{ id: 'wamid.T1' }] }, {}, {}, { data: [] }, { display_phone_number: '+1 859-555-0100', verified_name: 'Acme Roofing', quality_rating: 'GREEN' }]);
  const c = W.createClient({ accessToken: 'tok', phoneNumberId: '555', wabaId: '111', http });
  assert.deepEqual(await c.sendText({ to: '+15025550123', body: 'Hello' }), { id: 'wamid.T1' });
  assert.equal(calls[0].url, `${W.GRAPH}/555/messages`); assert.equal(calls[0].method, 'POST'); assert.equal(calls[0].auth, 'Bearer tok');
  assert.deepEqual(calls[0].body, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '15025550123', type: 'text', text: { body: 'Hello', preview_url: false } });
  await c.sendText({ to: '+15025550123', body: 'See this', mediaUrls: ['https://x.example/a.jpg'] });
  assert.deepEqual(calls[1].body, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '15025550123', type: 'image', image: { link: 'https://x.example/a.jpg', caption: 'See this' } });
  await c.sendTemplate({ to: '+15025550123', name: 'appointment_reminder', language: 'en_US' });
  assert.deepEqual(calls[2].body, { messaging_product: 'whatsapp', to: '15025550123', type: 'template', template: { name: 'appointment_reminder', language: { code: 'en_US' } } });
  await c.listTemplates();
  assert.equal(calls[3].url, `${W.GRAPH}/111/message_templates?fields=id%2Cname%2Clanguage%2Ccategory%2Cstatus%2Ccomponents&limit=200`);
  const info = await c.phoneInfo();
  assert.equal(info.verified_name, 'Acme Roofing');
  assert.equal(calls[4].url, `${W.GRAPH}/555?fields=display_phone_number%2Cverified_name%2Cquality_rating`);
});

test('client: a Meta error becomes a plain error with the code; nothing is retried here', async () => {
  const { http } = fakeHttp([{ error: { message: 'Invalid OAuth access token', code: 190 } }]);
  const c = W.createClient({ accessToken: 'bad', phoneNumberId: '555', wabaId: '111', http });
  await assert.rejects(c.sendText({ to: '+15025550123', body: 'x' }), /Meta 400: Invalid OAuth access token \(190\)/);
  await assert.rejects(c.sendText({ to: '555', body: 'x' }), /number/);
});

test('templateFromMeta: the BODY text, lower-case status and category, authentication -> auth', () => {
  const t = W.templateFromMeta({ id: '9', name: 'hello_world', language: 'en_US', category: 'AUTHENTICATION', status: 'APPROVED', components: [{ type: 'HEADER', format: 'TEXT', text: 'Hi' }, { type: 'BODY', text: 'Your code is {{1}}.' }] });
  assert.deepEqual(t, { remote_id: '9', name: 'hello_world', language: 'en_US', category: 'auth', status: 'approved', body: 'Your code is {{1}}.' });
  assert.equal(W.templateFromMeta({ id: '1', name: 'x', status: 'PENDING', category: 'MARKETING', components: [] }).status, 'pending');
  assert.equal(W.templateFromMeta({ id: '1', name: 'x', status: 'DISABLED', category: 'UTILITY' }).status, 'rejected');
});

test('signatureOk: sha256 HMAC of the raw body with the app secret, constant time, never true without a secret', () => {
  const raw = Buffer.from('{"a":1}');
  const good = `sha256=${crypto.createHmac('sha256', 's3cret').update(raw).digest('hex')}`;
  assert.equal(W.signatureOk('s3cret', raw, good), true);
  assert.equal(W.signatureOk('s3cret', raw, good.replace(/.$/, '0')), false);
  assert.equal(W.signatureOk('', raw, good), false);
  assert.equal(W.signatureOk('s3cret', raw, undefined), false);
});

test('connection input: ids are digits, the token is kept whole, the app secret is optional', () => {
  assert.deepEqual(W.cleanConnection({ phone_number_id: ' 123456789012345 ', waba_id: '987654321098765', access_token: 'EAAB.x-y_z0123456789abcdef', app_secret: '' }), { phone_number_id: '123456789012345', waba_id: '987654321098765', access_token: 'EAAB.x-y_z0123456789abcdef', app_secret: '' });
  assert.throws(() => W.cleanConnection({ phone_number_id: 'abc', waba_id: '987654321098765', access_token: 'EAAB.x-y_z0123456789abcdef' }), /phone number ID/);
  assert.throws(() => W.cleanConnection({ phone_number_id: '123456789012345', waba_id: '987654321098765', access_token: '' }), /access token/);
  assert.throws(() => W.cleanConnection({ phone_number_id: '123456789012345', waba_id: '987654321098765', access_token: 'EAAB.x-y_z0123456789abcdef', app_secret: 'short' }), /app secret/);
});
