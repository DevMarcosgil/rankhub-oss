// Call tracking + lead-source attribution (CALL_TRACKING): the webhook half. Real signed Twilio webhooks against the
// fake provider: an inbound call is logged, auto-linked to its contact by phone, snapshotted with its channel and the
// DNI visit's attribution, recorded, and priced at the end; a missed call stays missed; with the flag off the same
// calls behave exactly as on main (no channel, no attribution, no price).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rh_ct_hooks node --test this file.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const P = await import('../src/crm/phone/store.js');
const CT = await import('../src/crm/phone/call-tracking.js');
const R = await import('../src/crm/phone/rules.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

let app; const fakes = new Map();
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); fakes.clear();
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true;
  config.crm.callTracking = true; config.crm.phoneDni = false;
});

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `cth-${seq}@example.com`, password: 'longenough123', workspaceName: `CTH ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `cth-${seq}.example`]);
  const t = { workspaceId, userId, projectId: Number(p.insertId), tok: `tok-${workspaceId}-${p.insertId}` };
  t.scope = { workspaceId, projectId: t.projectId, userId };
  await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: `AC${String(seq).padStart(32, 'b')}`, auth_token: t.tok });
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
const sid = (prefix, n) => `${prefix}${String(n).padStart(32, '0')}`;
function hook(t, number, kind, params) {
  const url = `${config.appUrl}/hooks/phone/${number.token}/${kind}`;
  return app.inject({
    method: 'POST', url: `/hooks/phone/${number.token}/${kind}`,
    payload: new URLSearchParams(params).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': R.twilioSignature(t.tok, url, params) },
  });
}
async function forwardNumber(t, { channel = '' } = {}) {
  const { id } = await P.addNumber(t.scope, { e164: '+15025550100', label: 'Main line' });
  await P.updateNumber(t.scope, { number_id: id, route: 'forward', forward_to: '+15025550999', record_calls: 1 });
  if (channel) await CT.setNumberChannel(t.scope, { number_id: id, channel });
  return P.getNumber(t.scope, id);
}
const sessionBySid = (t, callSid) => one('SELECT * FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND provider_call_sid=?', [t.workspaceId, t.projectId, callSid]);

test('inbound call: logged, contact auto-linked by phone, channel snapshotted, priced at the end', async () => {
  const t = await tenant();
  const cid = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Ann', '+15025550101'])).insertId);
  const n = await forwardNumber(t, { channel: 'gbp' });
  const callSid = sid('CA', 1);
  const voice = await hook(t, n, 'voice', { From: '+15025550101', To: n.e164, CallSid: callSid, CallStatus: 'ringing' });
  assert.equal(voice.statusCode, 200, voice.body.slice(0, 300));
  assert.match(voice.body, /recorded for quality/); // the recording notice plays before the dial
  assert.match(voice.body, /\+15025550999/); // and the call forwards to the destination
  let s = await sessionBySid(t, callSid);
  assert.equal(Number(s.contact_id), cid); // auto-linked by the caller's phone
  assert.equal(s.channel, 'gbp'); // the number's channel, snapshotted at call time
  const dial = await hook(t, n, 'dial', { CallSid: callSid, DialCallStatus: 'completed', DialCallDuration: '125' }); // the forwarded leg answered
  assert.equal(dial.statusCode, 200, dial.body.slice(0, 300));
  const done = await hook(t, n, 'status', { CallSid: callSid, CallStatus: 'completed', CallDuration: '125' });
  assert.equal(done.statusCode, 200, done.body.slice(0, 300));
  s = await sessionBySid(t, callSid);
  assert.equal(s.status, 'completed');
  assert.equal(s.duration_sec, 125);
  assert.equal(s.price_cents, 2); // the fake carrier reports -$0.02 USD for the finished call
  assert.ok(fakes.get(t.tok).log.some((h) => h.name === 'getCall'));
  // The recording callback keeps the metadata, as on main.
  const recSid = sid('RE', 1);
  const rec = await hook(t, n, 'recording', { CallSid: callSid, RecordingSid: recSid, RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/ACx/Recordings/${recSid}`, RecordingDuration: '120', RecordingStatus: 'completed' });
  assert.equal(rec.statusCode, 200, rec.body.slice(0, 300));
  s = await sessionBySid(t, callSid);
  assert.equal(s.recording_sid, recSid);
  assert.equal(s.recording_sec, 120);
});

test('missed call: no answer ends as missed, with the channel kept', async () => {
  const t = await tenant();
  const n = await forwardNumber(t, { channel: 'yard_sign' });
  const callSid = sid('CA', 2);
  await hook(t, n, 'voice', { From: '+15025550177', To: n.e164, CallSid: callSid, CallStatus: 'ringing' });
  const done = await hook(t, n, 'status', { CallSid: callSid, CallStatus: 'no-answer', CallDuration: '0' });
  assert.equal(done.statusCode, 200);
  const s = await sessionBySid(t, callSid);
  assert.equal(s.status, 'missed');
  assert.equal(s.channel, 'yard_sign');
  assert.ok(s.contact_id); // an unknown caller still becomes a contact (the unlinked-lead surface is job-less, not contact-less)
});

test('a DNI visit lends its attribution to the call that follows it', async () => {
  const t = await tenant();
  const pool = await P.createPool(t.scope, { name: 'Site pool', tracking_source: 'website' });
  const { id } = await P.addNumber(t.scope, { e164: '+15025550101', label: 'Site line' });
  await P.updateNumber(t.scope, { number_id: id, pool_id: pool.id, route: 'forward', forward_to: '+15025550999' });
  const n = await P.getNumber(t.scope, id);
  const v = await q('INSERT INTO crm_number_visits (workspace_id, project_id, pool_id, number_id, visitor_hash, keyword, source, page, utm_medium, utm_campaign, gclid, referrer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, pool.id, id, 'a'.repeat(64), 'roofers near me', 'google', '/roof-repair', 'cpc', 'roofing richmond', 'EAIaIQobChMIx_9-2', 'www.google.com']);
  const callSid = sid('CA', 3);
  const voice = await hook(t, n, 'voice', { From: '+15025550155', To: n.e164, CallSid: callSid, CallStatus: 'ringing' });
  assert.equal(voice.statusCode, 200, voice.body.slice(0, 300));
  const s = await sessionBySid(t, callSid);
  assert.equal(Number(s.visit_id), Number(v.insertId));
  assert.equal(s.channel, 'google_ads'); // gclid + cpc beat the pool's website default
  assert.equal(s.utm_medium, 'cpc');
  assert.equal(s.utm_campaign, 'roofing richmond');
  assert.equal(s.gclid, 'EAIaIQobChMIx_9-2');
  assert.equal(s.referrer, 'www.google.com');
});

test('flag off: the same calls behave as on main (no channel, no attribution, no price)', async () => {
  config.crm.callTracking = false;
  const t = await tenant();
  const { id } = await P.addNumber(t.scope, { e164: '+15025550100', label: 'Main line' });
  await P.updateNumber(t.scope, { number_id: id, route: 'forward', forward_to: '+15025550999', record_calls: 1 });
  const n = await P.getNumber(t.scope, id);
  const callSid = sid('CA', 4);
  const voice = await hook(t, n, 'voice', { From: '+15025550101', To: n.e164, CallSid: callSid, CallStatus: 'ringing' });
  assert.equal(voice.statusCode, 200, voice.body.slice(0, 300));
  await hook(t, n, 'dial', { CallSid: callSid, DialCallStatus: 'completed', DialCallDuration: '60' });
  await hook(t, n, 'status', { CallSid: callSid, CallStatus: 'completed', CallDuration: '60' });
  const s = await sessionBySid(t, callSid);
  assert.equal(s.status, 'completed');
  assert.equal(s.channel, '');
  assert.equal(s.visit_id, null);
  assert.equal(s.price_cents, null);
  assert.ok(!fakes.get(t.tok).log.some((h) => h.name === 'getCall')); // the carrier is never even asked
});
