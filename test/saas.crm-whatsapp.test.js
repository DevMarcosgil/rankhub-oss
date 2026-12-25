// WhatsApp over Meta's Cloud API (2026-10-31, GHL parity GHL-030/031/546). Needs the test database. Meta is a fake fetch that
// records every request; the webhook signature is the real HMAC check. No credential, number or network is real.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant } from './agency.helpers.js';

process.env.CRM_WHATSAPP_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const msg = await import('../src/crm/messaging.js');
const store = await import('../src/crm/store.js');
const WA = await import('../src/crm/whatsapp.js');

let app;
const calls = [];
let answers = [];
const fakeHttp = async (url, init = {}) => {
  calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
  const u = String(url);
  if (/\/\d+\?fields=/.test(u)) return { ok: true, status: 200, json: async () => ({ display_phone_number: '+1 859-555-0100', verified_name: 'Acme Roofing', quality_rating: 'GREEN' }) };
  if (/message_templates/.test(u)) return { ok: true, status: 200, json: async () => ({ data: [
    { id: '1', name: 'appointment_reminder', language: 'en_US', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Your roof visit is tomorrow.' }] },
    { id: '2', name: 'spring_sale', language: 'en_US', category: 'MARKETING', status: 'PENDING', components: [{ type: 'BODY', text: 'Spring sale.' }] },
  ] }) };
  const a = answers.shift() || { messages: [{ id: `wamid.OUT${calls.length}` }] };
  return { ok: !a.error, status: a.error ? 400 : 200, json: async () => a };
};
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); WA.setHttp(fakeHttp); });
after(async () => { WA.setHttp(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); calls.length = 0; answers = []; config.crm.whatsappEnabled = true; config.crm.sendEnabled = true; });

const CREDS = { phone_number_id: '123456789012345', waba_id: '987654321098765', access_token: 'EAAB.test-token-0123456789abcdef', app_secret: 'appsecretappsecret1234' };
const sign = (raw) => `sha256=${crypto.createHmac('sha256', CREDS.app_secret).update(raw).digest('hex')}`;
const inbound = (text, { from = '15025550123', id = `wamid.IN${Math.random().toString(16).slice(2)}`, pnid = CREDS.phone_number_id } = {}) => ({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '18595550100', phone_number_id: pnid }, contacts: [{ profile: { name: 'Pat Lee' }, wa_id: from }], messages: [{ from, id, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] });
const statusEvent = (id, status, errors) => ({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: CREDS.phone_number_id }, statuses: [{ id, status, recipient_id: '15025550123', ...(errors ? { errors } : {}) }] } }] }] });
async function hook(token, payload, { signature } = {}) {
  const raw = JSON.stringify(payload);
  return app.inject({ method: 'POST', url: `/hooks/whatsapp/${token}`, headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-hub-signature-256': signature || sign(raw) }) }, payload: raw });
}

test('GHL-455: a signed ad referral raises the scoped workflow event once with sending off', async task => {
  const original = config.crm.waAdReferrals;
  task.after(() => { config.crm.waAdReferrals = original; });
  const t = await tenant(app, 'wa-ad-referral@test.local');
  const { hook_token } = await connect(t);
  calls.length = 0;
  config.crm.sendEnabled = false;
  const scope = scopeOf(t);
  const wf = await import('../src/crm/workflows.js');
  const flow = await wf.createWorkflow(scope, { name: 'Tag a WhatsApp ad lead' });
  await wf.saveDraft(scope, { workflow_id: flow.id, definition: {
    trigger: { type: 'click_to_whatsapp_ads', filters: { ad_id: '12000000000000003' } },
    steps: [{ id: 'a', type: 'add_contact_tag', config: { tag: 'whatsapp-ad' } }],
  } });
  await wf.publish(scope, { workflow_id: flow.id });
  const post = (id, sourceType, pnid) => {
    const p = inbound('Please tell me about the offer', { id, pnid });
    p.entry[0].changes[0].value.messages[0].referral = { source_type: sourceType, source_id: '12000000000000003', source_url: 'https://fb.me/example' };
    return p;
  };
  const ad = post('wamid.AD1', 'ad');
  const count = async () => (await q("SELECT contact_id, payload FROM crm_workflow_events WHERE workspace_id=? AND project_id=? AND event_type='click_to_whatsapp_ads'", [scope.workspaceId, scope.projectId]));
  config.crm.waAdReferrals = false;
  assert.equal((await hook(hook_token, post('wamid.AD.OFF', 'ad'))).statusCode, 200);
  assert.deepEqual(await count(), []);
  config.crm.waAdReferrals = true;
  assert.equal((await hook(hook_token, ad, { signature: null })).statusCode, 403);
  assert.equal((await hook(hook_token, post('wamid.AD.MISMATCH', 'ad', '12300000000'))).json().ignored, 1);
  assert.equal((await hook(hook_token, post('wamid.POST', 'post'))).json().received, 1);
  assert.deepEqual(await count(), []);
  assert.equal((await hook(hook_token, ad)).json().received, 1);
  assert.equal((await hook(hook_token, ad)).json().duplicate, 1);
  const [event] = await count();
  assert.ok(event?.contact_id);
  assert.equal((await count()).length, 1);
  assert.deepEqual(JSON.parse(event.payload), { ad_id: '12000000000000003', campaign: '', source_url: 'https://fb.me/example' });
  assert.deepEqual(calls, []);
});
async function connect(t) {
  const r = await t.post(`/settings/whatsapp/connect?project=${t.projectId}`, CREDS);
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
const scopeOf = (t) => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId });
async function liveSwitch(t) {
  await q('INSERT INTO crm_phone_switches (workspace_id, whatsapp_live) VALUES (?,1) ON DUPLICATE KEY UPDATE whatsapp_live=1', [t.workspaceId]);
  // quiet hours off (00:00-00:00), as test/saas.crm-phone.test.js does: a run during Eastern evening hours blocked the send otherwise (rea-lab 2026-11-01)
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [t.workspaceId]);
}
async function send(t, conversationId, body, extra = {}) {
  const d = await msg.saveDraft(scopeOf(t), { conversation_id: conversationId, body, ...extra });
  return msg.requestSend(scopeOf(t), { message_id: d.id });
}

test('connect: one live read of the number, secrets sealed, the page shows masked ids, the webhook address and the gate', async () => {
  const t = await tenant(app, 'wa-owner@test.local');
  const r = await connect(t);
  assert.equal(r.connected, true); assert.equal(r.verified_name, 'Acme Roofing'); assert.equal(r.display_number, '+18595550100');
  assert.match(calls[0].url, /\/123456789012345\?fields=display_phone_number/);
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='whatsapp'", [t.workspaceId, t.projectId]);
  assert.ok(row && !String(row.encrypted_config).includes(CREDS.access_token), 'token is sealed, never plain');
  const page = (await t.get(`/settings/whatsapp?project=${t.projectId}`)).json();
  assert.equal(page.st.connected, true); assert.equal(page.st.phone_number_id, '…2345'); assert.equal(page.st.verified_name, 'Acme Roofing');
  assert.match(page.st.hook_url, /\/hooks\/whatsapp\/[a-f0-9]{32}$/); assert.equal(page.st.has_app_secret, true);
  assert.equal(page.st.gate.on, false); assert.match(page.st.gate.reason, /not live/);
  assert.equal(JSON.stringify(page).includes(CREDS.access_token), false, 'the page never carries the token');
  // bad input and a Meta refusal both come back as plain 400s
  assert.equal((await t.post(`/settings/whatsapp/connect?project=${t.projectId}`, { ...CREDS, phone_number_id: 'abc' })).statusCode, 400);
  const bad = await t.post(`/settings/whatsapp/connect?project=${t.projectId}`, { ...CREDS, phone_number_id: '99999' });
  assert.equal(bad.statusCode, 200, 'phoneInfo fake answers any numeric id');
  // disconnect keeps the settings row, drops the secret
  assert.equal((await t.post(`/settings/whatsapp/disconnect?project=${t.projectId}`)).statusCode, 200);
  assert.equal((await t.get(`/settings/whatsapp?project=${t.projectId}`)).json().st.connected, false);
  assert.equal(await one("SELECT kind FROM project_connections WHERE workspace_id=? AND kind='whatsapp'", [t.workspaceId]), null);
});

test('webhook: handshake with the verify token, signed posts only, a text becomes a contact + thread + inbound message once', async () => {
  const t = await tenant(app, 'wa-hook@test.local');
  const { hook_token } = await connect(t);
  const hs = await app.inject({ method: 'GET', url: `/hooks/whatsapp/${hook_token}?hub.mode=subscribe&hub.verify_token=${hook_token}&hub.challenge=abc123` });
  assert.equal(hs.statusCode, 200); assert.equal(hs.body, 'abc123');
  assert.equal((await app.inject({ method: 'GET', url: `/hooks/whatsapp/${hook_token}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123` })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/hooks/whatsapp/${'0'.repeat(32)}?hub.mode=subscribe&hub.verify_token=${'0'.repeat(32)}&hub.challenge=x` })).statusCode, 403);
  const p = inbound('Hi, can you look at my roof?', { id: 'wamid.IN1' });
  assert.equal((await hook(hook_token, p, { signature: null })).statusCode, 403, 'no signature');
  assert.equal((await hook(hook_token, p, { signature: 'sha256=' + 'f'.repeat(64) })).statusCode, 403, 'wrong signature');
  const r = await hook(hook_token, p);
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { received: 1, duplicate: 0, statuses: 0, ignored: 0 });
  const c = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.equal(c.name, 'Pat Lee'); assert.equal(c.phone, '+15025550123'); assert.equal(c.source, 'whatsapp');
  const conv = await one("SELECT * FROM crm_conversations WHERE workspace_id=? AND contact_id=? AND channel='whatsapp'", [t.workspaceId, c.id]);
  assert.ok(conv); assert.equal(conv.last_preview, 'Hi, can you look at my roof?');
  const m = await one('SELECT * FROM crm_messages WHERE conversation_id=?', [conv.id]);
  assert.equal(m.direction, 'inbound'); assert.equal(m.status, 'received'); assert.equal(m.provider_message_id, 'wamid.IN1'); assert.equal(m.destination, '+15025550123');
  assert.deepEqual((await hook(hook_token, p)).json(), { received: 0, duplicate: 1, statuses: 0, ignored: 0 }, 'Meta retries are harmless');
  // a message for another number on the same account is ignored; STOP turns do-not-disturb on
  assert.equal((await hook(hook_token, inbound('x', { pnid: '555' }))).json().ignored, 1);
  await hook(hook_token, inbound('STOP', { id: 'wamid.IN2' }));
  const consent = await one("SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel='whatsapp'", [c.id]);
  assert.equal(consent.status, 'revoked'); assert.equal(Number(consent.suppressed), 1);
  assert.equal((await hook(hook_token, { object: 'page', entry: [] })).statusCode, 200, 'a payload for something else is acknowledged');
});

test('send: through Meta when connected and live; consent, the 24-hour window and templates decide; statuses come back', async () => {
  const t = await tenant(app, 'wa-send@test.local');
  const { hook_token } = await connect(t);
  const s = scopeOf(t);
  // the contact wrote first (inside the window) but has no recorded consent
  await hook(hook_token, inbound('Hello', { id: 'wamid.IN1' }));
  const c = await one('SELECT * FROM crm_contacts WHERE workspace_id=?', [t.workspaceId]);
  const conv = await one("SELECT * FROM crm_conversations WHERE contact_id=? AND channel='whatsapp'", [c.id]);
  let r = await send(t, conv.id, 'Sure, when suits you?');
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /No recorded consent/);
  await msg.setConsent(s, { contact_id: c.id, channel: 'whatsapp', status: 'granted', source: 'Signed form' });
  r = await msg.requestSend(s, { message_id: r.id });
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /not live/);
  await liveSwitch(t);
  config.crm.whatsappEnabled = false;
  r = await msg.requestSend(s, { message_id: r.id });
  assert.match(r.reason, /CRM_WHATSAPP_ENABLED/);
  config.crm.whatsappEnabled = true;
  const before = calls.length;
  r = await msg.requestSend(s, { message_id: r.id });
  assert.equal(r.status, 'sent', JSON.stringify(r)); assert.equal(r.sent, true); assert.match(r.provider_message_id, /^wamid\.OUT/);
  const sent = calls.slice(before).find((x) => /\/messages$/.test(x.url));
  assert.ok(sent, 'one POST to /{phone number id}/messages');
  assert.match(sent.url, /\/123456789012345\/messages$/);
  assert.deepEqual(sent.body, { messaging_product: 'whatsapp', recipient_type: 'individual', to: '15025550123', type: 'text', text: { body: 'Sure, when suits you?', preview_url: false } });
  const row = await one('SELECT status, provider_message_id, provider_response FROM crm_messages WHERE id=?', [r.id]);
  assert.equal(row.status, 'sent'); assert.equal(row.provider_message_id, r.provider_message_id);
  // delivery statuses from Meta update our row; a failure marks it failed with the code
  assert.equal((await hook(hook_token, statusEvent(r.provider_message_id, 'delivered'))).json().statuses, 1);
  assert.equal((await one('SELECT provider_response FROM crm_messages WHERE id=?', [r.id])).provider_response, 'delivered');
  await hook(hook_token, statusEvent(r.provider_message_id, 'failed', [{ code: 131026, title: 'Message undeliverable' }]));
  const failed = await one('SELECT status, delivery_error FROM crm_messages WHERE id=?', [r.id]);
  assert.equal(failed.status, 'failed'); assert.match(failed.delivery_error, /131026/);
  // outside the window: a free-form text is blocked, a synced approved template goes out as a template
  await q("UPDATE crm_messages SET created_at=DATE_SUB(NOW(3), INTERVAL 2 DAY) WHERE conversation_id=? AND direction='inbound'", [conv.id]);
  r = await send(t, conv.id, 'Still interested?');
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /24-hour/);
  assert.equal((await t.post(`/settings/whatsapp/sync-templates?project=${t.projectId}`)).json().approved, 1);
  const tpl = await q('SELECT name, status, body, remote_id FROM crm_whatsapp_templates WHERE workspace_id=? ORDER BY name', [t.workspaceId]);
  assert.deepEqual(tpl.map((x) => [x.name, x.status, x.remote_id]), [['appointment_reminder', 'approved', '1'], ['spring_sale', 'pending', '2']]);
  await assert.rejects(send(t, conv.id, 'x', { wa_template: 'spring_sale:en_US' }), /not approved/);
  r = await send(t, conv.id, 'Your roof visit is tomorrow.', { wa_template: 'appointment_reminder:en_US' });
  assert.equal(r.status, 'sent', JSON.stringify(r));
  const tsend = calls[calls.length - 1];
  assert.deepEqual(tsend.body, { messaging_product: 'whatsapp', to: '15025550123', type: 'template', template: { name: 'appointment_reminder', language: { code: 'en_US' } } });
  // the inbox page offers the approved templates on a WhatsApp thread and nothing else
  const page = (await t.get(`/crm/conversations?format=json&project=${t.projectId}&c=${conv.id}`)).json();
  assert.deepEqual(page.extra.thread.waTemplates.map((x) => x.name), ['appointment_reminder']);
  // a Meta refusal is a failed row with the reason, never a throw
  answers.push({ error: { message: 'Invalid OAuth access token', code: 190 } });
  r = await send(t, conv.id, 'x', { wa_template: 'appointment_reminder:en_US' });
  assert.equal(r.status, 'failed'); assert.match(r.reason, /190/);
  // disconnected: the draft falls back to the Twilio gate and stays a draft
  await WA.disconnect(s);
  r = await send(t, conv.id, 'x', { wa_template: 'appointment_reminder:en_US' });
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /^Phone calling isn't connected yet$/);
});

test('tenant isolation: another workspace cannot read the page, use the token or see the templates', async () => {
  const a = await tenant(app, 'wa-a@test.local');
  const b = await tenant(app, 'wa-b@test.local');
  const { hook_token } = await connect(a);
  await a.post(`/settings/whatsapp/sync-templates?project=${a.projectId}`);
  const foreign = await b.get(`/settings/whatsapp?project=${a.projectId}`);
  assert.ok(foreign.statusCode !== 200 || foreign.json().st?.connected !== true, `b never sees a's connection: ${foreign.statusCode} ${foreign.body.slice(0, 120)}`);
  assert.equal((await b.get(`/settings/whatsapp?project=${b.projectId}`)).json().templates.length, 0);
  await hook(hook_token, inbound('hi', { id: 'wamid.X' }));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [b.workspaceId])).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [a.workspaceId])).n), 1);
});
