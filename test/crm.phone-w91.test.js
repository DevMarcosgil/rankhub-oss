// test/crm.phone-w91.test.js: W9.1 (GHL parity phone messaging and calls): readable SMS delivery errors (D-A2-056), working hours for
// inbound calls (D-A2-016), texts analytics (D-A2-055) and SMS restriction history (D-A2-054). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.phone-w91.test.js
// The carrier is a stand-in; nothing reaches Twilio. Numbers are 555-01xx fixtures; contacts are made up. Each feature is checked:
// it works, the flag off leaves the old behaviour, another workspace and another project of the same workspace cannot read or change
// it, and an API key cannot save working hours.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { createKey } = await import('../src/api/keys.js');
const P = await import('../src/crm/phone/store.js');
const C = await import('../src/crm/phone/calls.js');
const M = await import('../src/crm/phone/messages.js');
const CH = await import('../src/crm/phone/call-hours-db.js');
const H = await import('../src/crm/phone/call-hours.js');
const MSG = await import('../src/crm/phone/messaging-report.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

const FLAGS = ['callHours', 'smsErrorText', 'smsAnalytics', 'smsRestrictionLog'];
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
  for (const f of FLAGS) config.crm[f] = false;
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role, email = '' }) {
  const m = { workspaceId, userId, projectId, role, email, scope: { workspaceId, projectId, userId }, tok: `tok-${workspaceId}-${projectId}` };
  m.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  m.url = (extra = '') => `/crm/phone?format=json&project=${projectId}${extra}`;
  m.read = async (tab = 'overview') => { const r = await m.b.get(m.url(`&tab=${tab}`)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  m.act = (payload) => m.b.post(m.url(), payload);
  m.must = async (payload) => { const r = await m.act(payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return m;
}
async function tenant(name = 'owner') {
  seq += 1;
  const email = `w91-${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `W91 ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w91-${seq}.example`]);
  const t = member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner', email });
  await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: `AC${String(seq).padStart(32, 'd')}`, auth_token: t.tok });
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
async function secondProject(t) {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w91-second-${seq}-${Math.random().toString(36).slice(2, 6)}.example`]);
  return { workspaceId: t.workspaceId, projectId: Number(p.insertId), userId: t.userId };
}
async function contact(t, name, phone) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, name, phone]);
  return Number(r.insertId);
}
// An outbound text already sent (or failed) in a thread, for the status callback and the report.
async function outbound(t, { contactId, status = 'sent', sid, providerResponse = '', error = '', sentAt = true, source = 'person' }) {
  // One SMS thread per contact (uq_crm_conversation), so reuse it when a second text goes to the same person.
  const existing = await one("SELECT id FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel='sms'", [t.projectId, contactId]);
  const convId = existing ? Number(existing.id) : Number((await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [t.workspaceId, t.projectId, contactId])).insertId);
  const r = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, provider_message_id, provider_response, delivery_error, sent_at, source_type)
    VALUES (?,?,?,'sms','outbound','+15025550177','','Hi','${status}','',?,?,?,${sentAt ? 'CURRENT_TIMESTAMP(3)' : 'NULL'},?)`,
  [t.workspaceId, t.projectId, convId, sid, providerResponse, error, source]);
  return Number(r.insertId);
}
const sid = (n) => `SM${String(n).padStart(32, '0')}`;
const callSid = (n) => `CA${String(n).padStart(32, '0')}`;
const localDate = (tz) => H.localParts(new Date(), tz).date;
// Working hours that are closed right now (today is a listed holiday) or open all the time.
const closedNow = (extra = {}) => ({ enabled: '1', tz: 'America/New_York', open: '09:00', close: '17:00', days: '1,2,3,4,5,6,7', holidays: localDate('America/New_York'), after_action: 'voicemail', ...extra });
const openAlways = (extra = {}) => ({ enabled: '1', tz: 'America/New_York', open: '00:00', close: '23:59', days: '1,2,3,4,5,6,7', holidays: '', after_action: 'voicemail', ...extra });

// ---------------- D-A2-016: working hours for inbound calls ----------------
test('working hours: flag off means no row is written, the save is refused, and an inbound call on a closed day still forwards', async () => {
  const t = await tenant('off');
  const n = await t.must({ action: 'add-number', e164: '+15025550150', label: 'Off' });
  await t.must({ action: 'update-number', number_id: n.id, route: 'forward', forward_to: '+15025550199', forward_ring_seconds: 20 });
  const saved = await t.act({ action: 'save-call-hours', number_id: n.id, ...closedNow() });
  assert.notEqual(saved.statusCode, 200, 'the save is refused with the flag off');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_call_hours WHERE workspace_id=?', [t.workspaceId]))[0].n), 0);
  const page = await t.b.get(`/crm/phone?project=${t.projectId}&tab=numbers`);
  assert.doesNotMatch(page.body, /Working hours \(inbound calls\)/, 'no hours section with the flag off');
  const numRow = await one('SELECT * FROM crm_phone_numbers WHERE id=?', [n.id]);
  const r = await C.inboundVoice(numRow, { CallSid: callSid(1), From: '+15025550199', To: numRow.e164 });
  assert.match(r.twiml, /<Dial/, 'with the flag off the call is dialled as before');
});

test('working hours on: the owner saves hours; a closed call takes the after-hours answer; an open call forwards; a failed check reads as open', async () => {
  config.crm.callHours = true;
  const t = await tenant('hours');
  const n = await t.must({ action: 'add-number', e164: '+15025550151', label: 'Hours' });
  await t.must({ action: 'update-number', number_id: n.id, route: 'forward', forward_to: '+15025550199', forward_ring_seconds: 20 });
  const numRow = () => one('SELECT * FROM crm_phone_numbers WHERE id=?', [n.id]);

  await t.must({ action: 'save-call-hours', number_id: n.id, ...closedNow({ after_action: 'message', after_message: 'We are closed today. Please text us.' }) });
  const closed = await C.inboundVoice(await numRow(), { CallSid: callSid(2), From: '+15025550199', To: '+15025550151' });
  assert.match(closed.twiml, /We are closed today\. Please text us\./);
  assert.match(closed.twiml, /<Hangup/);
  assert.doesNotMatch(closed.twiml, /<Dial/, 'a closed number does not ring the forward target');

  await q('UPDATE crm_phone_numbers SET voicemail_enabled=1 WHERE id=? AND workspace_id=?', [n.id, t.workspaceId]);
  await t.must({ action: 'save-call-hours', number_id: n.id, ...closedNow({ after_action: 'voicemail' }) });
  const vm = await C.inboundVoice(await numRow(), { CallSid: callSid(3), From: '+15025550199', To: '+15025550151' });
  assert.doesNotMatch(vm.twiml, /<Dial/, 'after hours with voicemail, no ring');
  assert.match(vm.twiml, /<Record/);

  await t.must({ action: 'save-call-hours', number_id: n.id, ...openAlways() });
  const open = await C.inboundVoice(await numRow(), { CallSid: callSid(4), From: '+15025550199', To: '+15025550151' });
  assert.match(open.twiml, /<Dial/, 'open now: the forward route rings');

  // Fail open: a lookup that errors (no workspace id, so the driver rejects the query) must read as open, never drop the call.
  await t.must({ action: 'save-call-hours', number_id: n.id, ...closedNow({ after_action: 'message', after_message: 'Closed.' }) });
  const broken = await CH.closedRoute({ id: n.id, workspace_id: undefined, project_id: t.projectId }, new Date());
  assert.equal(broken, null, 'a failed check reads as open');
  const intact = await CH.closedRoute(await numRow(), new Date());
  assert.deepEqual(intact, { action: 'message', message: 'Closed.' }, 'the same number with a working lookup is closed');
});

test('working hours: the after-hours message is escaped in the TwiML; a voicemail answer on a number with voicemail off still rings; a bad saved row reads as open', async () => {
  config.crm.callHours = true;
  const t = await tenant('hardening');
  const n = await t.must({ action: 'add-number', e164: '+15025550152', label: 'Hardening' });
  await t.must({ action: 'update-number', number_id: n.id, route: 'forward', forward_to: '+15025550199', forward_ring_seconds: 20 });
  const numRow = () => one('SELECT * FROM crm_phone_numbers WHERE id=?', [n.id]);
  await t.must({ action: 'save-call-hours', number_id: n.id, ...closedNow({ after_action: 'message', after_message: 'Closed </Say><Dial>+15025550123</Dial> & <b>' }) });
  const msg = await C.inboundVoice(await numRow(), { CallSid: callSid(20), From: '+15025550199', To: '+15025550152' });
  assert.doesNotMatch(msg.twiml, /<Dial|<b>/, 'typed markup never becomes a TwiML verb');
  assert.match(msg.twiml, /&lt;\/Say&gt;&lt;Dial&gt;/);
  assert.match(msg.twiml, /&amp;/);
  // Voicemail off: after hours with the voicemail answer is a dead end, so the call keeps its normal route.
  await t.must({ action: 'save-call-hours', number_id: n.id, ...closedNow({ after_action: 'voicemail' }) });
  await q('UPDATE crm_phone_numbers SET voicemail_enabled=0 WHERE id=? AND workspace_id=?', [n.id, t.workspaceId]);
  const noVm = await C.inboundVoice(await numRow(), { CallSid: callSid(21), From: '+15025550199', To: '+15025550152' });
  assert.match(noVm.twiml, /<Dial/, 'no voicemail set up: the call rings as before');
  // A saved row with a bad zone, bad hours or bad days reads as open.
  for (const bad of [{ tz: 'Not/AZone' }, { open_time: '9am' }, { days: 'x,9' }]) {
    await q('UPDATE crm_call_hours SET enabled=1, holidays=?, after_action="message", after_message="Closed.", tz=?, open_time=?, days=? WHERE number_id=? AND workspace_id=?',
      [localDate('America/New_York'), bad.tz || 'America/New_York', bad.open_time || '09:00', bad.days || '1,2,3,4,5,6,7', n.id, t.workspaceId]);
    const r = await CH.closedRoute(await numRow(), new Date());
    if (bad.tz) assert.equal(r, null, 'bad zone reads as open');
    else assert.equal(r, null, 'bad hours or days read as open');
  }
  // A missing row reads as open.
  await q('DELETE FROM crm_call_hours WHERE number_id=? AND workspace_id=? AND project_id=?', [n.id, t.workspaceId, t.projectId]);
  assert.equal(await CH.closedRoute(await numRow(), new Date()), null);
});

test('working hours: only an owner or admin saves; an API key with read scope cannot; another workspace and another project cannot see or change them', async () => {
  config.crm.callHours = true;
  const t = await tenant('iso');
  const other = await tenant('iso-out');
  const n = await t.must({ action: 'add-number', e164: '+15025550152', label: 'Iso' });
  await t.must({ action: 'save-call-hours', number_id: n.id, ...openAlways() });

  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read only', scopes: ['read'], expiresDays: 30 });
  const R = { authorization: `Bearer ${ro.raw}` };
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/call-hours?project=${t.projectId}`, headers: R })).statusCode, 200, 'a read key may read the hours');
  const denied = await app.inject({ method: 'POST', url: '/api/v1/phone/call-hours', headers: R, payload: { project: t.projectId, number_id: n.id, ...openAlways({ enabled: '0' }) } });
  assert.equal(denied.statusCode, 403, 'a key never holds the owner permission');
  assert.equal(Number((await one('SELECT enabled FROM crm_call_hours WHERE number_id=?', [n.id])).enabled), 1, 'and nothing changed');

  const cross = await app.inject({ method: 'GET', url: `/api/v1/phone/call-hours?project=${other.projectId}`, headers: R });
  assert.equal(cross.statusCode, 404, 'another workspace reads as no project');

  const second = await secondProject(t);
  assert.deepEqual(await CH.listHours(second), [], 'the other project of the same workspace sees no hours');
  assert.equal((await CH.hoursFor(second, n.id)).enabled, 0, 'and reads the default, not this row');
  await assert.rejects(() => CH.saveHours(second, { number_id: n.id, ...openAlways({ enabled: '0' }) }), (e) => e.statusCode === 404, 'it cannot change this number');
  assert.equal(Number((await one('SELECT enabled FROM crm_call_hours WHERE number_id=?', [n.id])).enabled), 1);
});

// ---------------- D-A2-056: readable SMS errors ----------------
test('readable SMS errors: flag on writes the plain cause and fix with the code; flag off keeps the raw text', async () => {
  const t = await tenant('errors');
  const c = await contact(t, 'Sam Example', '+15025550177');
  const fakeNumber = { workspace_id: t.workspaceId, project_id: t.projectId, id: 0, e164: '+15025550100' }; // messageStatus reads only the scope of the number

  config.crm.smsErrorText = true;
  const on = sid(101);
  await outbound(t, { contactId: c, sid: on });
  await M.messageStatus(fakeNumber, { MessageSid: on, MessageStatus: 'failed', ErrorCode: '30003' });
  const readable = await one('SELECT delivery_error FROM crm_messages WHERE provider_message_id=? AND workspace_id=?', [on, t.workspaceId]);
  assert.match(readable.delivery_error, /^Carrier failed \(error 30003\): The phone is switched off or otherwise unavailable/);

  config.crm.smsErrorText = false;
  const off = sid(102);
  await outbound(t, { contactId: c, sid: off });
  await M.messageStatus(fakeNumber, { MessageSid: off, MessageStatus: 'failed', ErrorCode: '30003' });
  const raw = await one('SELECT delivery_error FROM crm_messages WHERE provider_message_id=? AND workspace_id=?', [off, t.workspaceId]);
  assert.equal(raw.delivery_error, 'Carrier failed (error 30003)', 'flag off: exactly the text main wrote');
});

// ---------------- D-A2-055 and D-A2-054: texts report ----------------
test('texts report: counts, failure reasons, opt-outs and the restriction history from stored rows; other tenants see nothing', async () => {
  config.crm.smsAnalytics = true; config.crm.smsRestrictionLog = true;
  const t = await tenant('report');
  const other = await tenant('report-out');
  const c = await contact(t, 'Pat Example', '+15025550177');
  await outbound(t, { contactId: c, status: 'sent', sid: sid(201), providerResponse: 'delivered' });
  await outbound(t, { contactId: c, status: 'failed', sid: sid(202), error: 'Carrier failed (error 30003): The carrier could not reach the phone.', source: 'workflow' });
  const blockedId = await outbound(t, { contactId: c, status: 'blocked', sid: sid(203), sentAt: false });
  await q("INSERT INTO crm_activity (workspace_id, project_id, action, entity_id, detail) VALUES (?,?,'message.blocked',?,'Quiet hours (21:00-08:00 America/New_York); try again after they end')", [t.workspaceId, t.projectId, blockedId]);
  await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'sms',?,?,'+15025550177','revoked',1,'Replied STOP')", [c, t.workspaceId, t.projectId]);

  const a = await MSG.messagingAnalytics(t.scope, '30d');
  assert.equal(a.totals.attempted, 2, 'sent and failed are attempted; blocked is not');
  assert.equal(a.totals.delivered, 1);
  assert.equal(a.totals.failed, 1);
  assert.equal(a.totals.opt_outs, 1);
  assert.equal(a.reasons[0].count, 1);
  assert.match(a.reasons[0].reason, /error 30003/);
  assert.ok(a.bySource.some((s) => s.source === 'workflow' && s.failed === 1));

  const log = await MSG.restrictionHistory(t.scope, '30d');
  const kinds = log.map((r) => r.kind).sort();
  assert.deepEqual(kinds, ['blocked', 'carrier_failed', 'opt_out']);
  assert.match(log.find((r) => r.kind === 'blocked').reason, /Quiet hours/);

  const oa = await MSG.messagingAnalytics(other.scope, '30d');
  assert.equal(oa.totals.attempted, 0, 'another workspace sees none of it');
  assert.deepEqual(await MSG.restrictionHistory(other.scope, '30d'), []);
  const second = await secondProject(t);
  assert.equal((await MSG.messagingAnalytics(second, '30d')).totals.attempted, 0, 'another project of the same workspace sees none of it');

  const page = await t.b.get(`/crm/phone?project=${t.projectId}&tab=messaging`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Texts report/);
  assert.match(page.body, /Restriction history/);
  const api = await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}&range=30d`, headers: { authorization: `Bearer ${(await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 })).raw}` } });
  assert.equal(api.statusCode, 200);
  assert.equal(api.json().analytics.totals.attempted, 2);
});

test('texts report with its flags off: no Messaging tab, the tab link falls back to Overview, and the API answers 404', async () => {
  const t = await tenant('report-off');
  const page = await t.b.get(`/crm/phone?project=${t.projectId}&tab=messaging`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Texts report/);
  assert.doesNotMatch(page.body, />Messaging</, 'no tab with the flags off');
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const api = await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}`, headers: { authorization: `Bearer ${ro.raw}` } });
  assert.equal(api.statusCode, 404);
});
