// GHL parity lane 16 (Phone System). Needs the test database (CI). The carrier is a fake provider that records calls; the
// webhooks are signed with the real HMAC check. No credential, number or network is real.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1'; // operator switch for this process only; the per-workspace switches below still start off
process.env.CRM_SEND_ENABLED = '1';
process.env.CRM_SLACK_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const { saveProjectConnection } = await import('../src/connections.js');
const store = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const P = await import('../src/crm/phone/store.js');
const C = await import('../src/crm/phone/calls.js');
const M = await import('../src/crm/phone/messages.js');
const R = await import('../src/crm/phone/rules.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');
const { registerVoiceAiHandler } = await import('../src/crm/phone/voice-ai.js');
const { runPhoneStep } = await import('../src/crm/phone/steps.js');
const { setSlackFetch } = await import('../src/crm/phone/slack.js');
const T = await import('../src/crm/phone/twiml.js');

let app;
const fakes = new Map(); let fakeOpts = {};
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token, ...fakeOpts })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); registerVoiceAiHandler(null); setSlackFetch(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); fakes.clear(); fakeOpts = {}; config.crm.twilioEnabled = true; config.crm.sendEnabled = true; config.crm.slackEnabled = true; registerVoiceAiHandler(null); setSlackFetch(null); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId }, tok: `tok-${workspaceId}` };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
// A tenant with a Twilio connection, quiet hours off, and (optionally) a number and the three switches on.
async function phoneTenant(email, { live = true, number = '(502) 555-0100', route = 'forward', forward = '+15025559999', extra = {} } = {}) {
  const t = await tenant(email);
  await saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: `AC${'a'.repeat(32)}`, auth_token: t.tok });
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [t.workspaceId]);
  if (number) {
    const { id } = await P.addNumber(t.scope, { e164: number, label: 'Main' });
    await P.updateNumber(t.scope, { number_id: id, route, ...(forward ? { forward_to: forward } : {}), ...extra });
    t.number = await P.getNumber(t.scope, id);
  }
  if (live) await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1, whatsapp_live: 1 });
  return t;
}
const fake = (t) => fakes.get(t.tok) || (setProviderFactory && (fakes.set(t.tok, createFake({ authToken: t.tok })), fakes.get(t.tok)));
const refreshNumber = async (t) => { t.number = await P.getNumber(t.scope, t.number.id); return t.number; };
async function contact(t, name, phone = '(502) 555-0123', email = null) { return store.createContactTx(t.scope, { name, phone, ...(email ? { email } : {}) }); }
async function consent(t, c, channel = 'sms', extra = {}) { return msg.setConsent(t.scope, { contact_id: c.id, channel, status: 'granted', source: 'Signed form', ...extra }); }
async function draft(t, c, channel = 'sms', body = 'Hello from the shop', extra = {}) {
  const { id: conversation_id } = await msg.openConversation(t.scope, { contact_id: c.id, channel });
  return (await msg.saveDraft(t.scope, { conversation_id, body, ...extra })).id;
}
const send = (t, id) => msg.requestSend(t.scope, { message_id: id });
const msgRow = (id) => one('SELECT * FROM crm_messages WHERE id=?', [id]);
async function drain() { for (let i = 0; i < 5; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } }

async function hook(num, kind, params, { tok, query = '', sig, token } = {}) {
  const path = `/hooks/phone/${token || num.token}/${kind}${query}`;
  const url = `${config.appUrl}${path}`;
  const key = tok || (num._tok);
  return app.inject({ method: 'POST', url: path, payload: new URLSearchParams(params).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...(sig === null ? {} : { 'x-twilio-signature': sig ?? R.twilioSignature(key, url, params) }) } });
}
const sid = (p, n) => `${p}${String(n).padStart(32, '0')}`;
let seq = 0; const next = () => ++seq;
const sms = (num, t, from, body, extra = {}) => hook({ ...num, _tok: t.tok }, 'sms', { From: from, To: num.e164, Body: body, MessageSid: sid('SM', next() + 5000), NumMedia: '0', ...extra });
const voice = (num, t, from, callSid, extra = {}) => hook({ ...num, _tok: t.tok }, 'voice', { From: from, To: num.e164, CallSid: callSid, CallStatus: 'ringing', ...extra });
const h = (num, t, kind, params, o = {}) => hook({ ...num, _tok: t.tok }, kind, params, o);

test('send gate: a text stays a draft until every gate is open, and each gate names itself', async () => {
  const t = await phoneTenant('a@example.com', { live: false });
  const c = await contact(t, 'Ann Owner'); await consent(t, c);
  await q("DELETE FROM project_connections WHERE workspace_id=? AND kind='twilio'", [t.workspaceId]);
  let id = await draft(t, c);
  let r = await send(t, id);
  assert.equal(r.status, 'blocked'); assert.match(r.reason, /No Twilio connection/);
  await saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: `AC${'a'.repeat(32)}`, auth_token: t.tok });
  r = await send(t, id); assert.match(r.reason, /SMS is not live for this workspace/);
  assert.equal(fake(t).log.length, 0, 'nothing reached the carrier');
  config.crm.sendEnabled = false; await P.saveSwitches(t.scope, { sms_live: 1 });
  r = await send(t, id); assert.match(r.reason, /Sending is off.*saved as drafts/, 'the existing send gate still wins');
  config.crm.sendEnabled = true; config.crm.twilioEnabled = false;
  r = await send(t, id); assert.match(r.reason, /Phone calling isn't connected yet/); config.crm.twilioEnabled = true;
  await P.saveSwitches(t.scope, { sms_live: 0 });
  assert.equal((await send(t, id)).status, 'blocked');
  assert.equal((await P.status(t.scope)).channels.sms.on, false);
  await P.saveSwitches(t.scope, { sms_live: 1 });
  r = await send(t, id);
  assert.deepEqual([r.status, r.sent], ['sent', true]);
  const calls = fake(t).log.filter((l) => l.name === 'sendMessage');
  assert.equal(calls.length, 1); assert.equal(calls[0].args.to, '+15025550123'); assert.equal(calls[0].args.from, '+15025550100'); assert.equal(calls[0].args.channel, 'sms');
  assert.match(calls[0].args.statusCallback, new RegExp(`/hooks/phone/${t.number.token}/status$`));
  const row = await msgRow(id); assert.equal(row.status, 'sent'); assert.match(row.provider_message_id, /^SM/); assert.ok(row.sent_at);
  await assert.rejects(send(t, id), /Draft not found/, 'a second click on a sent text does nothing'); assert.equal(fake(t).log.filter((l) => l.name === 'sendMessage').length, 1);
});

test('send gate: consent, do-not-disturb, daily cap, quiet hours, provider failure', async () => {
  const t = await phoneTenant('b@example.com');
  const c = await contact(t, 'Ben Buyer');
  let id = await draft(t, c);
  assert.match((await send(t, id)).reason, /No recorded consent/);
  await consent(t, c, 'sms', { suppressed: 1 }); assert.match((await send(t, id)).reason, /suppressed/);
  await msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'revoked', source: 'Said stop' }); assert.match((await send(t, id)).reason, /No recorded consent/);
  await consent(t, c); assert.equal((await send(t, id)).sent, true);
  await P.saveSwitches(t.scope, { sms_daily_cap: 1 });
  const id2 = await draft(t, c, 'sms', 'second'); assert.match((await send(t, id2)).reason, /Daily text limit \(1\)/);
  await P.saveSwitches(t.scope, { sms_daily_cap: 50 });
  await q("UPDATE crm_workspace_settings SET quiet_start='21:00', quiet_end='08:00' WHERE workspace_id=?", [t.workspaceId]);
  const night = await M.deliverText(t.scope, id2, { now: new Date('2026-10-20T03:00:00Z') }); // 23:00 in New York
  assert.equal(night.status, 'blocked'); assert.match(night.reason, /Quiet hours/);
  const day = await M.deliverText(t.scope, id2, { now: new Date('2026-10-20T15:00:00Z') }); assert.equal(day.sent, true);
  await q("UPDATE crm_workspace_settings SET quiet_start='00:00', quiet_end='00:00' WHERE workspace_id=?", [t.workspaceId]);
  fakes.clear(); fakeOpts = { fail: 'sendMessage' };
  const id3 = await draft(t, c, 'sms', 'third'); const r3 = await send(t, id3);
  assert.equal(r3.status, 'failed'); assert.match((await msgRow(id3)).delivery_error, /failed/);
  await assert.rejects(send(t, id3), /Draft not found/, 'a failed send is not retried by a second click');
  assert.equal(fakes.get(t.tok).log.filter((l) => l.name === 'sendMessage').length, 1, 'the failed attempt is the only one');
});

test('MMS and WhatsApp use the same gate; attachments must be https', async () => {
  const t = await phoneTenant('c@example.com', { extra: { capabilities: 'sms,mms,voice,whatsapp' } });
  const c = await contact(t, 'Cy Client'); await consent(t, c); await consent(t, c, 'whatsapp');
  const id = await draft(t, c, 'sms', 'Photo of the roof', { media_urls: 'https://cdn.example/a.jpg\nhttp://insecure.example/b.jpg\njavascript:alert(1)\nhttps://cdn.example/c.png' });
  assert.deepEqual(JSON.parse((await msgRow(id)).media_urls), ['https://cdn.example/a.jpg', 'https://cdn.example/c.png']);
  assert.equal((await send(t, id)).sent, true);
  assert.deepEqual(fake(t).log.find((l) => l.name === 'sendMessage').args.mediaUrls, ['https://cdn.example/a.jpg', 'https://cdn.example/c.png']);
  const wa = await draft(t, c, 'whatsapp', 'Hello on WhatsApp');
  await P.saveSwitches(t.scope, { whatsapp_live: 0 }); assert.match((await send(t, wa)).reason, /WhatsApp is not live/);
  await P.saveSwitches(t.scope, { whatsapp_live: 1 }); assert.equal((await send(t, wa)).sent, true);
  assert.equal(fake(t).log.filter((l) => l.name === 'sendMessage').at(-1).args.channel, 'whatsapp');
  await q("UPDATE crm_phone_numbers SET capabilities='sms,mms,voice' WHERE id=?", [t.number.id]);
  const wa2 = await draft(t, c, 'whatsapp', 'again'); assert.match((await send(t, wa2)).reason, /No active phone number/, 'no number is set up for WhatsApp');
});

test('webhook security: signature, token, switch, and no personal data in the address', async () => {
  const a = await phoneTenant('d@example.com'); const b = await phoneTenant('e@example.com', { number: '(502) 555-0200' });
  const body = { From: '+15025550123', To: a.number.e164, Body: 'hi', MessageSid: sid('SM', 1), NumMedia: '0' };
  const good = await h(a.number, a, 'sms', body); assert.equal(good.statusCode, 200); assert.match(good.headers['content-type'], /text\/xml/); assert.match(good.body, /<Response\/?>/);
  assert.equal((await h(a.number, a, 'sms', { ...body, MessageSid: sid('SM', 2) }, { sig: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAA=' })).statusCode, 403);
  assert.equal((await h(a.number, a, 'sms', { ...body, MessageSid: sid('SM', 3) }, { sig: null })).statusCode, 403, 'unsigned');
  assert.equal((await h(a.number, b, 'sms', { ...body, MessageSid: sid('SM', 4) })).statusCode, 403, 'signed with another account token');
  const bad = R.twilioSignature(a.tok, `${config.appUrl}/hooks/phone/${a.number.token}/sms`, body);
  assert.equal((await h(a.number, a, 'sms', { ...body, Body: 'changed' }, { sig: bad })).statusCode, 403, 'a changed field breaks the signature');
  assert.equal((await h(a.number, a, 'sms', { ...body, MessageSid: sid('SM', 5) }, { token: 'f'.repeat(32) })).statusCode, 404, 'unknown token');
  { const r = await h(a.number, a, 'sms', body, { token: 'nothex' }); assert.ok([302, 404].includes(r.statusCode), 'a non-hex token is never served: the public-path gate sends it to login (302) or the route says 404'); assert.doesNotMatch(String(r.body), /<Response/); }
  { const r = await app.inject({ method: 'POST', url: `/hooks/phone/${a.number.token}/launch-missiles`, payload: '' }); assert.ok([302, 404].includes(r.statusCode), 'an unknown kind is never served: the public-path gate sends it to login (302) or the route says 404'); }
  assert.notEqual((await app.inject({ method: 'GET', url: `/hooks/phone/${a.number.token}/sms` })).statusCode, 200, 'GET is not an endpoint');
  config.crm.twilioEnabled = false;
  assert.equal((await h(a.number, a, 'sms', { ...body, MessageSid: sid('SM', 6) })).statusCode, 404, 'operator switch off: the endpoint does not exist');
  config.crm.twilioEnabled = true;
  await q("UPDATE crm_phone_numbers SET status='released' WHERE id=?", [a.number.id]);
  assert.equal((await h(a.number, a, 'sms', { ...body, MessageSid: sid('SM', 7) })).statusCode, 404, 'a released number is gone');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [a.workspaceId])).n), 1, 'only the signed, valid post was stored');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [b.workspaceId])).n), 0);
  // Only the saved opaque token and the callback kind belong in the path.
  // Check the whole URL, including the absence of query strings and fragments.
  async function checkCallbacks(token) {
    const [number] = await P.listNumbers(b.scope);
    assert.match(token, /^[a-f0-9]{32}$/);
    assert.deepEqual(number.urls, {
      sms: `${config.appUrl}/hooks/phone/${token}/sms`,
      voice: `${config.appUrl}/hooks/phone/${token}/voice`,
      status: `${config.appUrl}/hooks/phone/${token}/status`,
    });
    for (const url of Object.values(number.urls)) {
      assert.doesNotMatch(url, /5025550200/, 'no phone number in a URL');
    }
  }
  await checkCallbacks(b.number.token);
  // A 32-digit hex token can legitimately contain the three digits of the area code.
  const tokenWithAreaCode = 'a'.repeat(12) + '502' + 'b'.repeat(17);
  await q('UPDATE crm_phone_numbers SET token=? WHERE workspace_id=? AND project_id=? AND id=?',
    [tokenWithAreaCode, b.workspaceId, b.projectId, b.number.id]);
  await checkCallbacks(tokenWithAreaCode);
});

test('inbound text: contact, thread, MMS, duplicate, WhatsApp, STOP and START', async () => {
  const t = await phoneTenant('f@example.com');
  const known = await contact(t, 'Dee Known', '502-555-0111');
  assert.equal((await sms(t.number, t, '+15025550111', 'Is the roof estimate ready?', { NumMedia: '2', MediaUrl0: 'https://api.twilio.com/media/1', MediaUrl1: 'http://insecure.example/x' })).statusCode, 200);
  const rows = await q("SELECT m.*, v.contact_id, v.channel AS conv_channel FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=?", [t.workspaceId]);
  assert.equal(rows.length, 1); assert.equal(rows[0].contact_id, known.id, 'matched by the last 10 digits'); assert.equal(rows[0].direction, 'inbound'); assert.equal(rows[0].status, 'received'); assert.equal(rows[0].conv_channel, 'sms');
  assert.deepEqual(JSON.parse(rows[0].media_urls), ['https://api.twilio.com/media/1']);
  const dupSid = sid('SM', 9001);
  await sms(t.number, t, '+15025550999', 'first', { MessageSid: dupSid }); await sms(t.number, t, '+15025550999', 'first', { MessageSid: dupSid });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE provider_message_id=?", [dupSid])).n), 1, 'Twilio retries are applied once');
  const stranger = await one("SELECT * FROM crm_contacts WHERE workspace_id=? AND phone='+15025550999'", [t.workspaceId]);
  assert.ok(stranger); assert.equal(stranger.source, 'inbound_text'); assert.equal(stranger.name, '(502) 555-0999');
  await sms(t.number, t, '+15025550111', 'STOP');
  let cs = await one("SELECT * FROM crm_consent WHERE contact_id=? AND channel='sms'", [known.id]); assert.equal(Number(cs.suppressed), 1); assert.equal(cs.status, 'revoked');
  const id = await draft(t, known); assert.match((await send(t, id)).reason, /No recorded consent|suppressed/);
  await sms(t.number, t, '+15025550111', 'start');
  cs = await one("SELECT * FROM crm_consent WHERE contact_id=? AND channel='sms'", [known.id]); assert.equal(Number(cs.suppressed), 0); assert.equal(cs.status, 'granted');
  assert.equal((await send(t, id)).sent, true, 'after START the contact can be texted again');
  await sms(t.number, t, 'whatsapp:+15025550111', 'Hola', { To: `whatsapp:${t.number.e164}` });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND channel='whatsapp'", [t.workspaceId])).n), 1);
  assert.equal((await sms(t.number, t, '+15025550111', 'x', { MessageSid: 'bad' })).statusCode, 400);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).n);
  await sms(t.number, t, '+15025550111', '   '); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).n), before, 'an empty text stores nothing');
  assert.ok(await one("SELECT id FROM crm_conversations WHERE workspace_id=? AND channel='sms' AND contact_id=?", [t.workspaceId, known.id]));
});

test('delivery reports: delivered, failed, and a carrier opt-out turns do-not-disturb on', async () => {
  const t = await phoneTenant('g@example.com');
  const c = await contact(t, 'Gus Gone'); await consent(t, c);
  const id = await draft(t, c); await send(t, id);
  const mid = (await msgRow(id)).provider_message_id;
  await h(t.number, t, 'status', { MessageSid: mid, MessageStatus: 'delivered' }); assert.equal((await msgRow(id)).provider_response, 'delivered');
  await h(t.number, t, 'status', { MessageSid: mid, MessageStatus: 'delivered' });
  await h(t.number, t, 'status', { MessageSid: mid, MessageStatus: 'undelivered', ErrorCode: '30007' });
  let row = await msgRow(id); assert.equal(row.status, 'failed'); assert.match(row.delivery_error, /undelivered \(error 30007\)/);
  await h(t.number, t, 'status', { MessageSid: sid('SM', 777), MessageStatus: 'failed' }); // unknown message: acknowledged, nothing changes
  await h(t.number, t, 'status', { MessageSid: mid, MessageStatus: 'failed', ErrorCode: '21610' });
  const cs = await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='sms'", [c.id]); assert.equal(Number(cs.suppressed), 1);
});

test('calls: forwarding with whisper and recording notice, voicemail, call log, recording details', async () => {
  const t = await phoneTenant('h@example.com', { extra: { whisper: 'Roofing line', record_calls: 1, tracking_source: 'gbp' }, live: false });
  const n = t.number;
  let r = await voice(n, t, '+15025550123', sid('CA', 1)); assert.equal(r.statusCode, 200);
  assert.match(r.body, /not taking calls/); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_sessions WHERE workspace_id=?', [t.workspaceId])).n), 0, 'voice is off: nothing stored');
  await P.saveSwitches(t.scope, { voice_live: 1 });
  r = await voice(n, t, '+15025550123', sid('CA', 2));
  assert.match(r.body, /<Say>This call may be recorded for quality and training purposes\.<\/Say><Dial [^>]*callerId="\+15025550100"[^>]*timeout="20"[^>]*record="record-from-answer-dual"/);
  assert.match(r.body, new RegExp(`<Number url="${config.appUrl}/hooks/phone/${n.token}/whisper" method="POST">\\+15025559999</Number>`));
  const s = await one('SELECT * FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 2)]); assert.equal(s.direction, 'inbound'); assert.equal(s.peer, '+15025550123'); assert.ok(s.contact_id);
  assert.equal((await one('SELECT source FROM crm_contacts WHERE id=?', [s.contact_id])).source, 'inbound_call');
  assert.match((await h(n, t, 'whisper', { CallSid: sid('CA', 2) })).body, /<Say>Roofing line<\/Say>/);
  assert.equal((await voice(n, t, '+15025550123', sid('CA', 2))).statusCode, 200); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 2)])).n), 1, 'a repeated webhook is one call');
  r = await h(n, t, 'dial', { CallSid: sid('CA', 2), DialCallStatus: 'no-answer' }); // nobody picked up: voicemail
  assert.match(r.body, /<Say>Please leave a message after the tone\.<\/Say><Record [^>]*action="[^"]*\/voicemail"[^>]*recordingStatusCallback="[^"]*\/recording\?vm=1"/);
  const rec = { CallSid: sid('CA', 2), RecordingSid: sid('RE', 1), RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/${'AC' + 'a'.repeat(32)}/Recordings/${sid('RE', 1)}`, RecordingDuration: '23', RecordingStatus: 'completed' };
  assert.equal((await h(n, t, 'recording', { ...rec, RecordingUrl: 'https://evil.example/x.mp3', RecordingSid: sid('RE', 2) }, { query: '?vm=1' })).statusCode, 400, 'only a Twilio-hosted recording address is kept');
  assert.equal((await h(n, t, 'recording', rec, { query: '?vm=1' })).statusCode, 200); await h(n, t, 'recording', rec, { query: '?vm=1' });
  let cs = await one('SELECT * FROM crm_call_sessions WHERE id=?', [s.id]); assert.equal(cs.is_voicemail, 1); assert.equal(cs.recording_sec, 23); assert.equal(cs.recording_sid, sid('RE', 1)); assert.equal(cs.status, 'voicemail');
  const vm = await q("SELECT m.* FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=? AND v.channel='call'", [t.workspaceId]);
  assert.equal(vm.length, 1); assert.equal(vm[0].body, 'Voicemail (0:23)'); assert.equal(vm[0].direction, 'inbound');
  await h(n, t, 'status', { CallSid: sid('CA', 2), CallStatus: 'completed', CallDuration: '31' }); await h(n, t, 'status', { CallSid: sid('CA', 2), CallStatus: 'completed', CallDuration: '31' });
  cs = await one('SELECT * FROM crm_call_sessions WHERE id=?', [s.id]); assert.equal(cs.status, 'voicemail'); assert.equal(cs.duration_sec, 31); assert.ok(cs.call_log_id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=? AND v.channel='call'", [t.workspaceId])).n), 1, 'the voicemail is the one entry for this call');
  // an answered call
  await voice(n, t, '+15025550124', sid('CA', 3)); await h(n, t, 'dial', { CallSid: sid('CA', 3), DialCallStatus: 'completed' });
  assert.match((await h(n, t, 'dial', { CallSid: sid('CA', 3), DialCallStatus: 'completed' })).body, /<Hangup\/>/);
  await h(n, t, 'status', { CallSid: sid('CA', 3), CallStatus: 'completed', CallDuration: '90' });
  const answered = await one('SELECT * FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 3)]); assert.equal(answered.status, 'completed'); assert.ok(answered.answered_at);
  assert.equal((await one('SELECT body FROM crm_messages WHERE id=?', [answered.message_id])).body, 'Incoming call (1:30)');
  const rep = await P.callReport(t.scope, {}); assert.equal(rep.total, 2); assert.equal(rep.voicemails, 1); assert.deepEqual(rep.sources.map((g) => [g.source, g.calls, g.voicemails]), [['gbp', 2, 1]]);
  const other = await phoneTenant('i@example.com', { number: '(859) 555-0100' });
  assert.equal((await P.callReport(other.scope, {})).total, 0, 'another workspace sees none of these calls');
  assert.equal((await h(other.number, other, 'status', { CallSid: sid('CA', 2), CallStatus: 'completed', CallDuration: '999' })).statusCode, 200);
  assert.equal((await one('SELECT duration_sec FROM crm_call_sessions WHERE id=?', [s.id])).duration_sec, 31, 'a webhook for another workspace cannot touch this call');
});

test('missed-call text-back: draft while texts are off, sent (as a reply) when live, never to someone who opted out', async () => {
  const t = await phoneTenant('j@example.com', { extra: { missed_call_textback: 1, record_calls: 0 }, live: false });
  await P.saveSwitches(t.scope, { voice_live: 1 }); // calls on, texts off
  await voice(t.number, t, '+15025550150', sid('CA', 10));
  await h(t.number, t, 'status', { CallSid: sid('CA', 10), CallStatus: 'no-answer', CallDuration: '0' });
  let s = await one('SELECT * FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 10)]); assert.equal(s.status, 'missed'); assert.equal(s.textback_sent, 1);
  await drain();
  const textback = await one("SELECT m.* FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=? AND v.channel='sms'", [t.workspaceId]);
  assert.equal(textback.status, 'blocked'); assert.match(textback.blocked_reason, /SMS is not live/); assert.match(textback.body, /Sorry we missed your call/);
  assert.equal(fake(t).log.filter((l) => l.name === 'sendMessage').length, 0, 'texts are off: it stays a draft');
  assert.equal((await one("SELECT m.body FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=? AND v.channel='call'", [t.workspaceId])).body, 'Missed call');
  await h(t.number, t, 'status', { CallSid: sid('CA', 10), CallStatus: 'no-answer', CallDuration: '0' }); // retried webhook
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE m.workspace_id=? AND v.channel='sms'", [t.workspaceId])).n), 1);
  // texts on: the caller started it, so no prior consent is needed
  await P.saveSwitches(t.scope, { sms_live: 1 });
  await voice(t.number, t, '+15025550151', sid('CA', 11));
  await h(t.number, t, 'status', { CallSid: sid('CA', 11), CallStatus: 'no-answer', CallDuration: '0' }); await drain();
  const sent = fake(t).log.filter((l) => l.name === 'sendMessage'); assert.equal(sent.length, 1); assert.equal(sent[0].args.to, '+15025550151'); assert.match(sent[0].args.body, /Sorry we missed your call/);
  // opted out: refused
  const opt = await contact(t, 'Opt Out', '(502) 555-0152'); await msg.setConsent(t.scope, { contact_id: opt.id, channel: 'sms', status: 'revoked', suppressed: 1, source: 'Replied STOP' });
  await voice(t.number, t, '+15025550152', sid('CA', 12));
  await h(t.number, t, 'status', { CallSid: sid('CA', 12), CallStatus: 'busy', CallDuration: '0' }); await drain();
  assert.equal(fake(t).log.filter((l) => l.name === 'sendMessage').length, 1, 'no second text');
  const refused = await one("SELECT m.* FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id WHERE v.contact_id=? AND v.channel='sms'", [opt.id]); assert.match(refused.blocked_reason, /opted out/);
});

test('phone menu (IVR): saved as JSON, rendered to TwiML, keys route the caller, bad input is refused', async () => {
  const t = await phoneTenant('k@example.com', { route: 'forward', forward: '+15025559999' });
  await assert.rejects(P.saveIvr(t.scope, { name: 'Bad', tree: '{"type":"menu"}' }), /something to say|at least one option/);
  await assert.rejects(P.saveIvr(t.scope, { name: 'Bad', tree: '{nope' }), /not valid JSON/);
  const menu = await P.saveIvr(t.scope, { name: 'Main menu', tree: { type: 'menu', say: 'Press 1 for service, 2 for the office.', options: { 1: { type: 'forward', to: '(502) 555-0777' }, 2: { type: 'voicemail', greeting: 'Leave a message.' } } } });
  await assert.rejects(P.saveIvr(t.scope, { name: 'Main menu', tree: { type: 'hangup' } }), /exists/);
  await assert.rejects(P.updateNumber(t.scope, { number_id: t.number.id, route: 'ivr' }), /Choose a menu/);
  await P.updateNumber(t.scope, { number_id: t.number.id, route: 'ivr', ivr_id: menu.id });
  let r = await voice(t.number, t, '+15025550160', sid('CA', 20));
  assert.match(r.body, new RegExp(`<Gather input="dtmf" numDigits="1" timeout="6" action="${config.appUrl}/hooks/phone/${t.number.token}/ivr\\?p=" method="POST"><Say>Press 1 for service`));
  r = await h(t.number, t, 'ivr', { CallSid: sid('CA', 20), Digits: '1' }, { query: '?p=' });
  assert.match(r.body, /<Number>\+15025550777<\/Number>/); assert.equal((await one('SELECT ivr_path FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 20)])).ivr_path, '1');
  r = await h(t.number, t, 'ivr', { CallSid: sid('CA', 20), Digits: '7' }, { query: '?p=' }); assert.match(r.body, /not a valid choice\.<\/Say><Redirect/);
  r = await h(t.number, t, 'ivr', { CallSid: sid('CA', 20) }, { query: '?p=2&go=1&r=0' }); assert.match(r.body, /Leave a message\.<\/Say><Record /);
  assert.equal((await h(t.number, t, 'ivr', { CallSid: sid('CA', 20), Digits: '1' }, { query: '?p=%3Cscript%3E' })).statusCode, 400, 'a path is digits only');
  assert.equal((await h(t.number, t, 'ivr', { CallSid: sid('CA', 999), Digits: '1' }, { query: '?p=' })).statusCode, 404, 'no such call');
  await assert.rejects(P.deleteIvr(t.scope, { ivr_id: menu.id }), /still routes/);
  const b = await tenant('l@example.com'); await assert.rejects(P.deleteIvr(b.scope, { ivr_id: menu.id }), /not found/);
  await assert.rejects(P.updateNumber(b.scope, { number_id: t.number.id, label: 'hijack' }), /not found/);
});

test('numbers: add, validate, route, record notice, pools, buy and release', async () => {
  const t = await phoneTenant('m@example.com', { number: null, live: false });
  await assert.rejects(P.addNumber(t.scope, { e164: '12' }), /area code/);
  const { id } = await P.addNumber(t.scope, { e164: '(502) 555-0100', label: 'Main', source: 'verified' });
  await assert.rejects(P.addNumber(t.scope, { e164: '+1 502 555 0100' }), /already on this project/);
  await assert.rejects(P.addNumber(t.scope, { e164: '(502) 555-0101', provider_sid: 'XX1' }), /PN followed/);
  await assert.rejects(P.updateNumber(t.scope, { number_id: id, route: 'forward' }), /number to forward/);
  await assert.rejects(P.updateNumber(t.scope, { number_id: id, route: 'teleport' }), /Route is one of/);
  await assert.rejects(P.updateNumber(t.scope, { number_id: id, forward_ring_seconds: 99 }), /5 to 60/);
  await assert.rejects(P.updateNumber(t.scope, { number_id: id, cnam: 'X'.repeat(20) }), /15 letters/);
  await P.updateNumber(t.scope, { number_id: id, record_calls: 1, missed_call_textback: 1 });
  const n = await P.getNumber(t.scope, id); assert.match(n.recording_notice, /may be recorded/); assert.match(n.textback_body, /missed your call/); assert.equal(n.caller_id_verified, 1);
  await q("DELETE FROM project_connections WHERE workspace_id=? AND kind='twilio'", [t.workspaceId]);
  await assert.rejects(P.searchAvailable(t.scope, {}), /no Twilio connection/);
  await saveProjectConnection(t.workspaceId, t.projectId, 'twilio', { account_sid: `AC${'a'.repeat(32)}`, auth_token: t.tok });
  assert.equal((await P.searchAvailable(t.scope, { area_code: '502' })).numbers[0].e164, '+15025550111');
  await assert.rejects(P.buyNumber(t.scope, { e164: '+15025550111' }), /Confirm the purchase/); assert.equal(fake(t).log.filter((l) => l.name === 'buyNumber').length, 0);
  const bought = await P.buyNumber(t.scope, { e164: '+15025550111', confirm: '1', label: 'Tracking' });
  const buy = fake(t).log.find((l) => l.name === 'buyNumber').args; const brow = await P.getNumber(t.scope, bought.id);
  assert.equal(brow.source, 'purchased'); assert.match(brow.provider_sid, /^PN/); assert.equal(buy.smsUrl, `${config.appUrl}/hooks/phone/${brow.token}/sms`);
  const pool = await P.createPool(t.scope, { name: 'Website', tracking_source: 'Website' }); await assert.rejects(P.createPool(t.scope, { name: 'Website' }), /exists/);
  await assert.rejects(P.numberForVisitor(t.scope, { pool_id: pool.id, visitor_key: 'v1' }), /no active numbers/);
  await P.updateNumber(t.scope, { number_id: id, pool_id: pool.id }); await P.updateNumber(t.scope, { number_id: bought.id, pool_id: pool.id });
  const pick = await P.numberForVisitor(t.scope, { pool_id: pool.id, visitor_key: 'visitor-1' }); assert.equal((await P.numberForVisitor(t.scope, { pool_id: pool.id, visitor_key: 'visitor-1' })).e164, pick.e164); assert.equal(pick.tracking_source, 'website');
  await assert.rejects(P.releaseNumber(t.scope, { number_id: bought.id }), /Confirm releasing/);
  await P.releaseNumber(t.scope, { number_id: bought.id, confirm: '1' }); assert.ok(fake(t).log.some((l) => l.name === 'releaseNumber'));
  assert.deepEqual((await P.listNumbers(t.scope)).map((x) => Number(x.id)), [Number(id)]);
  const other = await tenant('n@example.com'); assert.deepEqual(await P.listNumbers(other.scope), []); await assert.rejects(P.releaseNumber(other.scope, { number_id: id, confirm: '1' }), /not found/);
});

test('carrier registration status: recorded, refreshed from the carrier, never invented', async () => {
  const t = await phoneTenant('o@example.com');
  let regs = await P.listRegistrations(t.scope); assert.ok(regs.every((r) => r.status === 'not_started')); assert.deepEqual(regs.map((r) => r.kind).sort(), ['a2p_brand', 'a2p_campaign', 'regulatory_bundle', 'uk_kyc']);
  await assert.rejects(P.saveRegistration(t.scope, { kind: 'laser', status: 'approved' }), /Unknown registration/);
  await assert.rejects(P.saveRegistration(t.scope, { kind: 'a2p_brand', status: 'great' }), /Status is one of/);
  await assert.rejects(P.saveRegistration(t.scope, { kind: 'cnam', status: 'pending' }), /Number is invalid/);
  await P.saveRegistration(t.scope, { kind: 'a2p_brand', status: 'submitted', provider_sid: `BN${'1'.repeat(32)}`, legal_name: 'Acme Roofing LLC' });
  await P.saveRegistration(t.scope, { kind: 'a2p_campaign', status: 'submitted', provider_sid: `MG${'2'.repeat(32)}`, use_case: 'Customer care' });
  await P.saveRegistration(t.scope, { kind: 'cnam', number_id: t.number.id, status: 'approved', cnam: 'central roof' });
  await P.saveRegistration(t.scope, { kind: 'caller_id', number_id: t.number.id, status: 'approved' });
  assert.equal((await P.getNumber(t.scope, t.number.id)).cnam, 'CENTRAL ROOF'); assert.equal((await P.getNumber(t.scope, t.number.id)).caller_id_verified, 1);
  const res = await P.refreshRegistrations(t.scope); assert.equal(res.checked, 2);
  regs = await P.listRegistrations(t.scope);
  assert.equal(regs.find((r) => r.kind === 'a2p_brand').status, 'approved'); assert.equal(regs.find((r) => r.kind === 'a2p_brand').details.provider_status, 'APPROVED'); assert.equal(regs.find((r) => r.kind === 'a2p_brand').details.legal_name, 'Acme Roofing LLC');
  assert.equal(regs.find((r) => r.kind === 'a2p_campaign').status, 'pending', 'IN_PROGRESS at the carrier is pending here');
  assert.ok(regs.find((r) => r.kind === 'cnam' && r.ref));
  const o = await phoneTenant('p@example.com', { number: '(859) 555-0100' }); assert.ok((await P.listRegistrations(o.scope)).every((r) => r.status === 'not_started'), 'registrations are per project');
  fakes.clear(); fakeOpts = { fail: 'getBrandStatus' }; const bad = await P.refreshRegistrations(t.scope);
  assert.ok(bad.results.some((r) => r.error)); assert.equal((await P.listRegistrations(t.scope)).find((r) => r.kind === 'a2p_brand').status, 'approved', 'a carrier error leaves the last status alone');
});

test('outbound calls: click-to-call bridge, voicemail drop, do-not-disturb, voice AI handoff', async () => {
  const t = await phoneTenant('q@example.com', { live: false });
  const c = await contact(t, 'Quinn Callee');
  let r = await C.placeCall(t.scope, { contact_id: c.id }); assert.equal(r.placed, false); assert.match(r.reason, /Calling is not live/);
  await P.saveSwitches(t.scope, { voice_live: 1 });
  r = await C.placeCall(t.scope, { contact_id: c.id, bridge_to: '(502) 555-0888' });
  assert.equal(r.placed, true); const start = fake(t).log.find((l) => l.name === 'startCall').args;
  assert.equal(start.to, '+15025550123'); assert.equal(start.from, '+15025550100'); assert.equal(start.url, `${config.appUrl}/hooks/phone/${t.number.token}/bridge`); assert.doesNotMatch(start.url, /5550888/, 'the staff number is not in the URL');
  const callSid = r.provider_call_sid;
  assert.match((await h(t.number, t, 'bridge', { CallSid: callSid })).body, /<Dial [^>]*><Number>\+15025550888<\/Number>/);
  assert.equal((await h(t.number, t, 'bridge', { CallSid: sid('CA', 404) })).statusCode, 404);
  await h(t.number, t, 'status', { CallSid: callSid, CallStatus: 'completed', CallDuration: '75' });
  assert.equal((await one('SELECT status FROM crm_call_sessions WHERE provider_call_sid=?', [callSid])).status, 'completed');
  assert.equal((await one("SELECT body FROM crm_messages m WHERE m.workspace_id=? AND m.channel='call'", [t.workspaceId])).body, 'Outgoing call (1:15)');
  // do not disturb: text and email both off = all
  await msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'revoked', suppressed: 1, source: 'DND' });
  const e = await store.createContactTx(t.scope, { name: 'Em Mail', phone: '(502) 555-0200', email: 'em@example.com' });
  await msg.setConsent(t.scope, { contact_id: e.id, channel: 'sms', status: 'revoked', suppressed: 1, source: 'DND' }); await msg.setConsent(t.scope, { contact_id: e.id, channel: 'email', status: 'revoked', suppressed: 1, source: 'DND' });
  r = await C.placeCall(t.scope, { contact_id: e.id, bridge_to: '+15025550888' }); assert.equal(r.placed, false); assert.match(r.reason, /do-not-disturb/);
  assert.equal((await C.placeCall(t.scope, { contact_id: c.id, bridge_to: '+15025550888' })).placed, true, 'only text off is not do-not-disturb for calls');
  await assert.rejects(C.placeCall(t.scope, { contact_id: 999999 }), /Contact not found/);
  const noPhone = await store.createContactTx(t.scope, { name: 'No Phone', email: 'np@example.com' }); assert.match((await C.placeCall(t.scope, { contact_id: noPhone.id, bridge_to: '+15025550888' })).reason, /no valid phone/);
  // voicemail drop
  const d = await C.placeCall(t.scope, { contact_id: c.id, message: 'This is Acme Roofing calling about your estimate.' }, { kind: 'drop' });
  assert.equal(d.placed, true); assert.equal(fake(t).log.filter((l) => l.name === 'startCall').at(-1).args.machineDetection, true);
  assert.match((await h(t.number, t, 'drop', { CallSid: d.provider_call_sid, AnsweredBy: 'machine_end_beep' })).body, /<Say>This is Acme Roofing calling about your estimate\.<\/Say>/);
  assert.doesNotMatch((await h(t.number, t, 'drop', { CallSid: d.provider_call_sid, AnsweredBy: 'human' })).body, /<Say>/, 'a person who answers hears nothing');
  // Voice AI hand-off (the interface lane 14 uses)
  await P.updateNumber(t.scope, { number_id: t.number.id, route: 'voice_ai' });
  registerVoiceAiHandler({ inbound: async (ctx) => T.response(T.say(`Agent for contact ${ctx.contact.id}`)), outbound: async (ctx) => T.response(T.say(`Calling for ${ctx.agentRef}`)) });
  r = await voice(t.number, t, '+15025550170', sid('CA', 30)); assert.match(r.body, /Agent for contact \d+/);
  assert.ok((await one('SELECT answered_at FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 30)])).answered_at);
  registerVoiceAiHandler({ inbound: async () => { throw new Error('model down'); } });
  r = await voice(t.number, t, '+15025550171', sid('CA', 31)); assert.match(r.body, /<Record /, 'a failing agent falls back to voicemail');
  registerVoiceAiHandler({ outbound: async (ctx) => T.response(T.say(`Calling for ${ctx.agentRef}`)) });
  const ai = await C.placeCall(t.scope, { contact_id: c.id, agent_ref: 'estimator-1' }, { kind: 'ai' });
  assert.equal(fake(t).log.filter((l) => l.name === 'startCall').at(-1).args.url, `${config.appUrl}/hooks/phone/${t.number.token}/ai`);
  assert.match((await h(t.number, t, 'ai', { CallSid: ai.provider_call_sid })).body, /Calling for estimator-1/);
  // transfer and hang up use the carrier
  await C.transferCall(t.scope, { session_id: ai.session_id, to: '(502) 555-0999' }); assert.ok(fake(t).log.some((l) => l.name === 'redirectCall' && l.args.u.endsWith('/bridge')));
  await C.endCall(t.scope, { session_id: ai.session_id }); assert.ok(fake(t).log.some((l) => l.name === 'hangupCall'));
});

test('browser softphone: token needs the API key; the TwiML app voice URL dials the typed number', async () => {
  const t = await phoneTenant('r@example.com');
  const tok = await C.softphoneToken(t.scope); assert.ok(tok.token); assert.equal(tok.identity, `u${t.userId}`);
  const r = await h(t.number, t, 'client', { CallSid: sid('CA', 40), From: `client:u${t.userId}`, To: '12' });
  assert.equal(r.statusCode, 400, 'a number must be typed in full');
  const ok1 = await h(t.number, t, 'client', { CallSid: sid('CA', 40), From: `client:u${t.userId}`, To: '+15025550321' });
  assert.match(ok1.body, /<Dial [^>]*callerId="\+15025550100"[^>]*>.*<Number>\+15025550321<\/Number>/);
  const s = await one('SELECT * FROM crm_call_sessions WHERE provider_call_sid=?', [sid('CA', 40)]); assert.equal(s.direction, 'outbound'); assert.equal(s.requested_by, t.userId); assert.ok(s.contact_id);
});

test('dialer: scripts, queue (one open item per contact), finish; call scripts are per project', async () => {
  const t = await phoneTenant('s@example.com');
  const a = await contact(t, 'Al Lead', '(502) 555-0301'); const b = await contact(t, 'Bo Lead', '(502) 555-0302'); const nop = await store.createContactTx(t.scope, { name: 'No Phone', email: 'z@example.com' });
  const sc = await P.saveScript(t.scope, { name: 'Estimate follow-up', body: 'Hi {{contact.first_name}}, this is Acme Roofing.' }); await assert.rejects(P.saveScript(t.scope, { name: 'Estimate follow-up', body: 'x' }), /exists/);
  assert.deepEqual(await P.queueContacts(t.scope, { contact_ids: [a.id, b.id, nop.id], script_id: sc.id }), { added: 2, skipped: 1 });
  assert.deepEqual(await P.queueContacts(t.scope, { contact_ids: [a.id] }), { added: 0, skipped: 1 });
  const q1 = await P.dialQueue(t.scope); assert.deepEqual(q1.map((d) => d.contact_name), ['Al Lead', 'Bo Lead']); assert.equal(q1[0].script_name, 'Estimate follow-up');
  await P.finishQueueItem(t.scope, { queue_id: q1[0].id, status: 'done' }); assert.deepEqual((await P.dialQueue(t.scope)).map((d) => d.contact_name), ['Bo Lead']);
  await assert.rejects(P.finishQueueItem(t.scope, { queue_id: q1[0].id, status: 'done' }), /not found/);
  const o = await tenant('u@example.com'); await assert.rejects(P.finishQueueItem(o.scope, { queue_id: q1[1].id, status: 'skipped' }), /not found/); assert.deepEqual(await P.listScripts(o.scope), []);
  await assert.rejects(P.queueContacts(t.scope, { contact_ids: [] }), /Choose 1-500/);
});

test('workflow steps: Call, voicemail drop, WhatsApp, live chat, Slack act only through their gates', async () => {
  const t = await phoneTenant('v@example.com', { live: false, extra: { capabilities: 'sms,mms,voice,whatsapp' } });
  const c = await contact(t, 'Wes Workflow'); await consent(t, c, 'whatsapp');
  const run = { workspace_id: t.workspaceId, project_id: t.projectId, context: '{}', contact_id: c.id };
  const parseDef = (v) => JSON.parse(v || '{}');
  const exec = (type, config2 = {}, o = {}) => store.tx((db) => runPhoneStep(db, t.scope, run, { id: 's1', type, config: config2 }, c, { dry: false, next: 'n', parseDef, ...o }));
  let r = await exec('call', { bridge_to: '+15025550888' }); assert.equal(r.outcome, 'blocked'); assert.match(r.detail, /Calling is not live/); assert.equal(fake(t).log.length, 0);
  await P.saveSwitches(t.scope, { voice_live: 1 });
  r = await exec('call', { bridge_to: '+15025550888' }, { dry: true }); assert.equal(r.outcome, 'ok'); assert.equal(fake(t).log.length, 0, 'a test run never dials');
  r = await exec('call', { bridge_to: '+15025550888' }); assert.equal(r.outcome, 'ok'); assert.equal(fake(t).log.filter((l) => l.name === 'startCall').length, 1);
  r = await exec('voicemail_ringless_drop', { message: 'Hi {{contact.first_name}}, your estimate is ready.' }); assert.equal(r.outcome, 'ok');
  assert.match((await one("SELECT note FROM crm_call_sessions WHERE workspace_id=? ORDER BY id DESC LIMIT 1", [t.workspaceId])).note, /^drop=Hi Wes, your estimate is ready\.$/);
  r = await exec('whatsapp', { body: 'Hello {{contact.first_name}}' }); assert.equal(r.outcome, 'blocked'); await drain();
  const wa = await one("SELECT m.* FROM crm_messages m WHERE m.workspace_id=? AND m.channel='whatsapp'", [t.workspaceId]); assert.match(wa.blocked_reason, /WhatsApp is not live/); assert.equal(wa.body, 'Hello Wes');
  await P.saveSwitches(t.scope, { whatsapp_live: 1 }); await M.deliverText(t.scope, wa.id); assert.equal((await msgRow(wa.id)).status, 'sent');
  r = await exec('send_live_chat_message', { body: 'Hi there' }); assert.equal(r.outcome, 'skipped');
  const chat = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'chat')", [t.workspaceId, t.projectId, c.id]);
  r = await exec('send_live_chat_message', { body: 'Hi {{contact.first_name}}' }); assert.equal(r.outcome, 'ok');
  assert.deepEqual([(await one("SELECT body, status, direction FROM crm_messages WHERE conversation_id=?", [chat.insertId]))].map((m) => [m.body, m.status, m.direction])[0], ['Hi Wes', 'sent', 'outbound']);
  r = await exec('send_slack_message', { message: 'New lead' }); assert.equal(r.outcome, 'blocked'); assert.match(r.detail, /Slack is off or no Slack webhook/);
  await saveProjectConnection(t.workspaceId, t.projectId, 'slack', { webhook_url: 'https://hooks.slack.com/services/T000/B000/XXXXXXXX' });
  const seen = []; setSlackFetch(async (url, init) => { seen.push([url, JSON.parse(init.body)]); return { ok: true, status: 200 }; });
  r = await exec('send_slack_message', { message: 'New lead: {{contact.first_name}}' }); assert.equal(r.outcome, 'ok'); assert.deepEqual(seen, [['https://hooks.slack.com/services/T000/B000/XXXXXXXX', { text: 'New lead: Wes' }]]);
  config.crm.slackEnabled = false; r = await exec('send_slack_message', { message: 'x' }); assert.equal(r.outcome, 'blocked');
  r = await exec('play_message', { message: 'Hi' }); assert.equal(r.outcome, 'skipped'); assert.match(r.detail, /live call/);
  r = await exec('end_call', {}, {}); assert.equal(r.outcome, 'skipped');
  run.context = JSON.stringify({ call_session_id: 5 }); r = await exec('end_call', {}); assert.equal(r.outcome, 'ok');
});

test('Phone page: owners manage switches and the sealed connection, members cannot, nothing secret is shown', async () => {
  const a = await tenant('w@example.com');
  const page = await a.read('phone'); assert.equal(page.extra.status.channels.sms.on, false); assert.equal(page.extra.status.connected, false); assert.equal(page.extra.status.key_status, 'built-needs-key');
  const m = await addUser(a, 'member', 'mem@example.com');
  assert.equal((await m.act('phone', { action: 'save-switches', sms_live: '1' })).statusCode, 403);
  assert.equal((await m.act('phone', { action: 'save-connection', account_sid: `AC${'a'.repeat(32)}`, auth_token: 'x' })).statusCode, 403);
  assert.equal((await a.act('phone', { action: 'save-connection', account_sid: 'nope', auth_token: 'x' })).statusCode, 400);
  assert.equal((await a.act('phone', { action: 'save-connection', kind: 'slack', webhook_url: 'https://evil.example/hook' })).statusCode, 400);
  assert.equal((await a.act('phone', { action: 'warp' })).statusCode, 400);
  await a.must('phone', { action: 'save-connection', account_sid: `AC${'b'.repeat(32)}`, auth_token: 'super-secret-token-123' });
  const stored = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND kind='twilio'", [a.workspaceId]); assert.ok(stored); assert.ok(!String(stored.encrypted_config).includes('super-secret-token-123'), 'sealed at rest');
  const after = await a.b.get(`/crm/phone?project=${a.projectId}&tab=overview`); assert.equal(after.statusCode, 200); assert.ok(!after.body.includes('super-secret-token-123') && !after.body.includes(`AC${'b'.repeat(32)}`));
  assert.equal((await a.read('phone')).extra.status.connected, true);
  const r = await a.must('phone', { action: 'save-switches', sms_live: '1', sms_daily_cap: '25' }); assert.equal(r.sms_live, 1); assert.equal((await P.switches(a.workspaceId)).sms_daily_cap, 25);
  assert.equal((await a.act('phone', { action: 'save-switches', sms_daily_cap: '0' })).statusCode, 400);
  assert.ok(await one("SELECT id FROM crm_activity WHERE workspace_id=? AND action='phone.switch'", [a.workspaceId]), 'turning a switch on is recorded');
  const b = await tenant('x@example.com'); assert.equal((await P.switches(b.workspaceId)).sms_live, 0, 'another workspace is untouched');
  for (const tab of ['numbers', 'menus', 'calls', 'dialer', 'registration']) { const g = await a.b.get(`/crm/phone?project=${a.projectId}&tab=${tab}`); assert.equal(g.statusCode, 200, tab); assert.ok(load(g.body)('p.note').text().includes("Phone calling isn't connected yet"), tab); }
});
