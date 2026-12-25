// test/crm.phone-lane-c.test.js: GHL parity lane C (phone calls, messaging, call reporting). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.phone-lane-c.test.js
// The carrier is a stand-in (createFake); nothing reaches Twilio. Numbers are 555 fixtures or public area codes; people are example.com
// fixtures. Each feature is checked: it works with its flag on, the flag off leaves the old behaviour, roles are enforced like the
// neighbouring actions, and another workspace or another project of the same workspace cannot read or change it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const { createKey, resetRateLimits } = await import('../src/api/keys.js');
const store = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const CL = await import('../src/crm/calls.js');
const P = await import('../src/crm/phone/store.js');
const C = await import('../src/crm/phone/calls.js');
const M = await import('../src/crm/phone/messages.js');
const MSG = await import('../src/crm/phone/messaging-report.js');
const SQ = await import('../src/crm/phone/sms-quality.js');
const REC = await import('../src/crm/phone/recordings.js');
const FN = await import('../src/crm/phone/from-number.js');
const W92 = await import('../src/crm/phone/w92.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

const LANE_C = ['callRecordingPlayer', 'voicemailBoxes', 'callVisitKeyword', 'dialerOutcomes', 'simCallLog', 'smsQuality', 'smsRamp', 'smsFromNumber', 'smsAnalyticsV2', 'spamSafeList', 'phoneNanpSplit', 'phoneMcpRead', 'ringUserPhone'];
const OTHER = ['spamCallers', 'smsAnalytics', 'smsRestrictionLog', 'smsErrorText', 'phoneCountryGuard', 'callHours', 'callReportV2'];
const AC = 'AC' + 'c'.repeat(32);
const recUrl = (n) => `https://api.twilio.com/2010-04-01/Accounts/${AC}/Recordings/RE${String(n).padStart(32, '0')}`;
const callSid = (n) => `CA${String(n).padStart(32, '0')}`;
const smsSid = (n) => `SM${String(n).padStart(32, '0')}`;
const NOON = () => new Date(); // quiet hours are off for these tenants, so the real time is used (activity rows are stamped with it too)

let app; const fakes = new Map();
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
});
after(async () => { setProviderFactory(null); for (const f of [...LANE_C, ...OTHER]) config.crm[f] = false; await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); fakes.clear(); resetRateLimits();
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true;
  for (const f of [...LANE_C, ...OTHER]) config.crm[f] = false;
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function as({ workspaceId, projectId, userId }) {
  const m = { workspaceId, projectId, userId, scope: { workspaceId, projectId, userId } };
  m.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  m.url = (tool = 'phone', extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  m.read = async (tab) => { const r = await m.b.get(m.url('phone', `&tab=${tab}`)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  m.html = async (tab, extra = '') => { const r = await m.b.get(`/crm/phone?project=${projectId}&tab=${tab}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  m.act = (payload, tool = 'phone') => m.b.post(m.url(tool), payload);
  m.must = async (payload, tool = 'phone') => { const r = await m.act(payload, tool); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return m;
}
async function addUser(t, role, { phone = '' } = {}) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}-lc@example.com`, `${role} ${seq}`, hashPassword('longenough123'), role]);
  if (phone) await q('INSERT INTO user_profiles (workspace_id, user_id, phone) VALUES (?,?,?)', [t.workspaceId, r.insertId, phone]);
  return as({ workspaceId: t.workspaceId, projectId: t.projectId, userId: Number(r.insertId) });
}
async function tenant(name = 'owner') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `lc-${name}${seq}@example.com`, password: 'longenough123', workspaceName: `Lane C ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `lc-${seq}.example`]);
  const t = as({ workspaceId, userId, projectId: Number(p.insertId) });
  t.tok = `tok-lc-${workspaceId}`;
  await saveProjectConnection(workspaceId, t.projectId, 'twilio', { account_sid: AC, auth_token: t.tok });
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [workspaceId]);
  await P.saveSwitches(t.scope, { sms_live: 1, voice_live: 1 });
  return t;
}
async function secondProject(t) {
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `lc-second-${seq}-${Math.random().toString(36).slice(2, 6)}.example`]);
  return { workspaceId: t.workspaceId, projectId: Number(p.insertId), userId: t.userId };
}
const contact = (t, name, phone = '(502) 555-0123') => store.createContactTx(t.scope, { name, phone });
const consent = (t, c) => msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed form' });
async function draft(t, c, body = 'Hello from the shop', scope = t.scope) {
  const { id: conversation_id } = await msg.openConversation(scope, { contact_id: c.id, channel: 'sms' });
  return (await msg.saveDraft(scope, { conversation_id, body })).id;
}
const fake = (t) => { if (!fakes.has(t.tok)) fakes.set(t.tok, createFake({ authToken: t.tok })); return fakes.get(t.tok); };
async function number(t, e164, extra = {}) {
  const { id } = await P.addNumber(t.scope, { e164, label: extra.label || 'Main' });
  if (Object.keys(extra).length) await q(`UPDATE crm_phone_numbers SET ${Object.keys(extra).filter((k) => k !== 'label').map((k) => `${k}=?`).join(', ') || 'label=label'} WHERE id=?`, [...Object.entries(extra).filter(([k]) => k !== 'label').map(([, v]) => v), id]);
  return one('SELECT * FROM crm_phone_numbers WHERE id=?', [id]);
}
// An outbound text already handed to the carrier, for the reports.
async function sentText(t, c, { status = 'sent', error = '', fromNumberId = null, sid } = {}) {
  const { id: convId } = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'sms' });
  const r = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, provider_message_id, delivery_error, sent_at, from_number_id)
    VALUES (?,?,?,'sms','outbound','+15025550123','','Hi',?,'',?,?,CURRENT_TIMESTAMP(3),?)`, [t.workspaceId, t.projectId, convId, status, sid || smsSid(++seq + 9000), error, fromNumberId]);
  return Number(r.insertId);
}

// ---------------- every flag off ----------------
test('every lane C flag off: no lane C data on the page, the new actions do not exist, and finish-queue is the old done/skip', async () => {
  const t = await tenant('off');
  for (const tab of ['numbers', 'calls', 'dialer', 'overview']) assert.equal((await t.read(tab)).extra.laneC, undefined, tab);
  for (const action of ['queue-manual-calls', 'log-sim-call', 'save-sms-quality', 'request-text-limit', 'decide-text-limit', 'add-safe-number', 'remove-safe-number', 'save-repeat-rule']) {
    const r = await t.act({ action });
    assert.equal(r.statusCode, 400, action);
    assert.match(r.body, /Unknown action/, action);
  }
  const c = await contact(t, 'Off Example');
  await CL.ensureDefaults(t.scope);
  const disp = (await CL.listDispositions(t.scope))[0];
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  const done = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: disp.id });
  assert.deepEqual(done, { status: 'done' }, 'the W9.1 answer, no outcome');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 0, 'no call is logged');
  const page = await t.html('dialer');
  assert.doesNotMatch(page, /Up next|Call from my phone|Workflow call tasks|crm-sim-call/);
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}`, headers: { authorization: `Bearer ${ro.raw}` } })).statusCode, 404);
  // Flags off, update-number ignores the two lane C fields as main does: nothing else to change is a 400, and a label saves without them.
  const n = await number(t, '+15025550140');
  const ignored = await t.act({ action: 'update-number', number_id: n.id, assigned_user_id: String(t.userId), ring_user_id: String(t.userId) });
  assert.equal(ignored.statusCode, 400); assert.match(ignored.body, /Nothing to change/);
  await t.must({ action: 'update-number', number_id: n.id, label: 'Renamed', assigned_user_id: String(t.userId), ring_user_id: String(t.userId) });
  const kept = await one('SELECT label, assigned_user_id, forward_to FROM crm_phone_numbers WHERE id=?', [n.id]);
  assert.deepEqual([kept.label, kept.assigned_user_id, kept.forward_to], ['Renamed', null, '']);
  // The new columns stay out of the JSON while their flags are off.
  const numbersJson = JSON.stringify(await t.read('numbers'));
  assert.ok(numbersJson.includes('Renamed') && !numbersJson.includes('assigned_user_id'));
  assert.ok(!JSON.stringify(await t.read('dialer')).includes('outcome_note'));
});

// ---------------- GHL-046 and GHL-758 ----------------
test('GHL-046: a recorded call and a voicemail get a player on the Calls tab and in the call thread; only with the flag; never across projects', async () => {
  const t = await tenant('rec');
  const n = await number(t, '+15025550141', { route: 'voicemail' });
  await C.inboundVoice(n, { CallSid: callSid(1), From: '+15025550177', To: n.e164 });
  const vm = await C.recordingStatus(n, { CallSid: callSid(1), RecordingSid: `RE${String(1).padStart(32, '0')}`, RecordingUrl: recUrl(1), RecordingDuration: '42', RecordingStatus: 'completed' }, { vm: '1' });
  assert.equal(vm.status, 200);
  const sess = await one('SELECT * FROM crm_call_sessions WHERE provider_call_sid=?', [callSid(1)]);
  assert.ok(sess.message_id, 'the voicemail is in the thread');
  const conv = await one('SELECT conversation_id FROM crm_messages WHERE id=?', [sess.message_id]);

  let calls = await t.html('calls');
  assert.doesNotMatch(calls, /<audio/, 'flag off: no player');
  let thread = (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${conv.conversation_id}`)).body;
  assert.doesNotMatch(thread, /<audio[^>]*api\.twilio\.com/);

  config.crm.callRecordingPlayer = true;
  calls = await t.html('calls');
  assert.match(calls, new RegExp(`<audio controls preload="none" src="${recUrl(1).replace(/[.?]/g, '\\$&')}\\.mp3"`));
  assert.match(calls, /Download<\/a>/);
  thread = (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${conv.conversation_id}`)).body;
  assert.match(thread, new RegExp(`<audio controls preload="none" src="${recUrl(1).replace(/[.?]/g, '\\$&')}\\.mp3" aria-label="Voicemail"`));
  assert.match(thread, /0:42, loads from Twilio when played/);
  const second = await secondProject(t);
  assert.equal((await REC.recordingsForMessages(second, [sess.message_id])).size, 0, 'another project of the workspace gets nothing');
  // A stored address that is not a Twilio recording never becomes a player.
  await q("UPDATE crm_call_sessions SET recording_url='https://evil.example/x.mp3' WHERE id=?", [sess.id]);
  assert.doesNotMatch(await t.html('calls'), /evil\.example/);
});

test('GHL-758: voicemails on a number that belongs to a member are that member\'s box; a member cannot open the company box', async () => {
  config.crm.voicemailBoxes = true; config.crm.callRecordingPlayer = true;
  const t = await tenant('box');
  const mem = await addUser(t, 'member');
  const mine = await number(t, '+15025550142', { route: 'voicemail' });
  const company = await number(t, '+15025550143', { route: 'voicemail' });
  await t.must({ action: 'update-number', number_id: mine.id, assigned_user_id: String(mem.userId) });
  assert.equal(Number((await one('SELECT assigned_user_id FROM crm_phone_numbers WHERE id=?', [mine.id])).assigned_user_id), mem.userId);
  for (const [nb, k] of [[mine, 2], [company, 3]]) {
    const row = await one('SELECT * FROM crm_phone_numbers WHERE id=?', [nb.id]);
    await C.inboundVoice(row, { CallSid: callSid(k), From: `+1502555017${k}`, To: row.e164 });
    await C.recordingStatus(row, { CallSid: callSid(k), RecordingSid: `RE${String(k).padStart(32, '0')}`, RecordingUrl: recUrl(k), RecordingDuration: '10', RecordingStatus: 'completed' }, { vm: '1' });
  }
  const memberView = (await mem.read('calls')).extra.voicemail;
  assert.equal(memberView.items.length, 1); assert.equal(memberView.items[0].e164, mine.e164);
  const memberAsksCompany = (await (await mem.b.get(mem.url('phone', '&tab=calls&box=company'))).json()).extra.voicemail;
  assert.equal(memberAsksCompany.box.kind, 'user', 'a member always gets their own box');
  assert.equal(memberAsksCompany.items[0].e164, mine.e164);
  const ownerCompany = (await (await t.b.get(t.url('phone', '&tab=calls&box=company'))).json()).extra.voicemail;
  assert.deepEqual(ownerCompany.items.map((i) => i.e164), [company.e164]);
  const memberRefused = await mem.act({ action: 'update-number', number_id: company.id, assigned_user_id: String(mem.userId) });
  assert.equal(memberRefused.statusCode, 403, 'only an owner or admin assigns numbers');
  const other = await tenant('box-out');
  const foreign = await t.act({ action: 'update-number', number_id: mine.id, assigned_user_id: String(other.userId) });
  assert.equal(foreign.statusCode, 404, 'a user of another workspace cannot own the number');
});

// ---------------- GHL-751 ----------------
test('GHL-751: an inbound call to a pool number is matched to the visit shown that number in the 30 minutes before; shared numbers are flagged', async () => {
  const t = await tenant('kw');
  const second = await secondProject(t);
  const pool = await q('INSERT INTO crm_number_pools (workspace_id, project_id, name, tracking_source) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Web', 'website']);
  const a = await number(t, '+15025550144', { pool_id: pool.insertId });
  const b = await number(t, '+15025550145', { pool_id: pool.insertId });
  const visit = (projectId, numberId, visitor, keyword, minutesAgo) => q('INSERT INTO crm_number_visits (workspace_id, project_id, pool_id, number_id, visitor_hash, keyword, source, page, created_at) VALUES (?,?,?,?,?,?,?,?,DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? MINUTE))',
    [t.workspaceId, projectId, pool.insertId, numberId, visitor.padEnd(64, '0'), keyword, 'google', '/roof', minutesAgo]);
  const call = (numberId, k, minutesAgo) => q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, direction, provider_call_sid, status, peer, started_at) VALUES (?,?,?,'inbound',?,'completed','+15025550177',DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? MINUTE))",
    [t.workspaceId, t.projectId, numberId, callSid(k), minutesAgo]);
  await visit(t.projectId, a.id, 'a1', 'roof repair', 20); await call(a.id, 10, 10); // one visitor 10 minutes before: a match
  await visit(t.projectId, b.id, 'b1', 'gutter', 15); await visit(t.projectId, b.id, 'b2', 'siding', 12); await call(b.id, 11, 5); // two visitors: shared
  await visit(t.projectId, a.id, 'a2', 'too early', 300); await call(a.id, 12, 250); // 50 minutes before: no match
  await visit(second.projectId, a.id, 'x1', 'other project', 3); // another project's visit row with the same number id is never read

  assert.equal((await P.callReport(t.scope)).visit, undefined, 'flag off: no visit data');
  config.crm.callVisitKeyword = true;
  const rep = await P.callReport(t.scope);
  assert.equal(rep.visit.inbound, 3); assert.equal(rep.visit.matched, 2);
  assert.deepEqual(rep.visit.keywords, [{ keyword: 'roof repair', calls: 1, shared: 0 }, { keyword: 'siding', calls: 1, shared: 1 }]);
  const late = (await one('SELECT id FROM crm_call_sessions WHERE provider_call_sid=?', [callSid(12)])).id;
  assert.equal(rep.visit.byCall[late], undefined);
  assert.doesNotMatch(JSON.stringify(rep.visit), /other project/);
  const html = await t.html('calls');
  assert.match(html, /Keywords from website visits/);
  assert.match(html, /siding \(shared: 2 visitors\)/);
  assert.equal((await P.callReport(second)).visit.inbound, 0, 'the other project sees no calls');
});

// ---------------- GHL-769 and D-A2-067 ----------------
test('GHL-769: finishing a queue item with an outcome logs the call (or tags the phone-system call already logged) and names the next contact', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('dial');
  const viewer = await addUser(t, 'viewer');
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c1 = await contact(t, 'First Example', '(502) 555-0161');
  const c2 = await contact(t, 'Second Example', '(502) 555-0162');
  await t.must({ action: 'queue', contact_ids: `${c1.id},${c2.id}` });
  const view = await t.read('dialer');
  assert.equal(view.extra.queue[0].tel, '+15025550161');
  assert.match(await t.html('dialer'), /Up next: First Example/);
  assert.equal((await viewer.act({ action: 'finish-queue', queue_id: view.extra.queue[0].id, status: 'done' })).statusCode, 403, 'a viewer cannot finish an item');

  const r1 = await t.must({ action: 'finish-queue', queue_id: view.extra.queue[0].id, status: 'done', disposition_id: booked.id, note: 'Wants a quote', duration_minutes: '3' });
  assert.equal(r1.outcome, 'Booked estimate'); assert.equal(r1.next.contact_name, 'Second Example');
  const log = await one('SELECT * FROM crm_call_logs WHERE id=?', [r1.call_log_id]);
  assert.equal(Number(log.disposition_id), Number(booked.id)); assert.equal(Number(log.contact_id), Number(c1.id)); assert.equal(log.duration_sec, 180);
  assert.equal(Number((await one('SELECT outcome_id FROM crm_dial_queue WHERE id=?', [view.extra.queue[0].id])).outcome_id), Number(booked.id));
  assert.equal((await t.act({ action: 'finish-queue', queue_id: view.extra.queue[0].id, status: 'done' })).statusCode, 404, 'a second press does nothing');

  // A phone-system call this person placed after the item was queued already has its log: the outcome goes on that log, no new row.
  const item2 = view.extra.queue[1];
  const placedLog = await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, duration_sec, note, called_at, logged_by) VALUES (?,?,?,'outbound',60,'Phone system call',CURRENT_TIMESTAMP(3),NULL)", [t.workspaceId, t.projectId, c2.id]);
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, contact_id, direction, provider_call_sid, status, peer, requested_by, call_log_id, started_at) VALUES (?,?,?,'outbound',?,'completed','+15025550162',?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND))",
    [t.workspaceId, t.projectId, c2.id, callSid(20), t.userId, placedLog.insertId]);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n);
  const r2 = await t.must({ action: 'finish-queue', queue_id: item2.id, status: 'done', disposition_id: booked.id });
  assert.equal(r2.call_log_id, Number(placedLog.insertId)); assert.equal(r2.next, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), before, 'no second log');
  assert.equal(Number((await one('SELECT disposition_id FROM crm_call_logs WHERE id=?', [placedLog.insertId])).disposition_id), Number(booked.id));
  assert.equal((await t.read('dialer')).extra.recentOutcomes.length, 2);

  // Tenant isolation: another project of the workspace cannot finish this project's items or use its outcomes.
  await t.must({ action: 'queue', contact_ids: String(c1.id) });
  const left = (await t.read('dialer')).extra.queue[0];
  const DC = await import('../src/crm/phone/dialer-c.js');
  const second = await secondProject(t);
  await assert.rejects(() => DC.finishWithOutcome(second, { queue_id: left.id, status: 'done' }), (e) => e.statusCode === 404);
  await assert.rejects(() => DC.finishWithOutcome(t.scope, { queue_id: left.id, status: 'done', disposition_id: 999999 }), (e) => e.statusCode === 404, 'an unknown outcome is refused before anything changes');
  assert.equal((await one('SELECT status FROM crm_dial_queue WHERE id=?', [left.id])).status, 'queued');
});

test('GHL-769: workflow call tasks go into the queue (a member only their own) and finishing the item closes the task with the outcome', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('tasks');
  const mem = await addUser(t, 'member');
  await CL.ensureDefaults(t.scope);
  const vmail = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Left voicemail');
  const c1 = await contact(t, 'Task One', '(502) 555-0163');
  const c2 = await contact(t, 'Task Two', '(502) 555-0164');
  const task = (c, assignee, kind = 'call') => q("INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, kind, assignee_id, script, due_at) VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP(3))", [t.workspaceId, t.projectId, c.id, kind, assignee, `Call ${c.name} about the roof`]);
  const mineTask = await task(c1, mem.userId);
  await task(c2, t.userId);
  await task(c2, mem.userId, 'email'); // not a call: never queued
  const r = await mem.must({ action: 'queue-manual-calls' });
  assert.deepEqual([r.added, r.open_call_tasks], [1, 1], 'a member queues only their own call tasks');
  const again = await t.must({ action: 'queue-manual-calls' });
  assert.deepEqual([again.added, again.open_call_tasks], [1, 2], 'the owner queues the rest; a task already queued is skipped');
  const q1 = (await mem.read('dialer')).extra.queue.find((d) => Number(d.manual_action_id) === Number(mineTask.insertId));
  assert.match(q1.task.script, /Call Task One about the roof/);
  const done = await mem.must({ action: 'finish-queue', queue_id: q1.id, status: 'done', disposition_id: vmail.id, note: 'No answer' });
  assert.equal(done.task.status, 'done');
  const closed = await one('SELECT status, outcome_note FROM crm_manual_actions WHERE id=?', [mineTask.insertId]);
  assert.equal(closed.status, 'done'); assert.equal(closed.outcome_note, 'Left voicemail: No answer');
  const second = await secondProject(t);
  const DC = await import('../src/crm/phone/dialer-c.js');
  assert.equal((await DC.queueManualCalls(second, { manager: true })).open_call_tasks, 0, 'another project has no tasks to queue');
});

test('D-A2-067: a tel: link to call from my own phone and a log form that logs the call; off, the action does not exist', async () => {
  const t = await tenant('sim');
  const c = await contact(t, 'Sim Example', '(502) 555-0165');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  assert.equal((await t.act({ action: 'log-sim-call', contact_id: c.id })).statusCode, 400);
  config.crm.simCallLog = true;
  const page = await t.html('dialer');
  assert.match(page, /href="tel:\+15025550165" data-sim-call="\d+">Call from my phone/);
  assert.match(page, /crm-sim-call\.js/);
  assert.match(page, /<details data-sim-log="\d+"><summary>Log this call/);
  const r = await t.must({ action: 'log-sim-call', contact_id: c.id, duration_minutes: '2' });
  const log = await one('SELECT * FROM crm_call_logs WHERE id=?', [r.id]);
  assert.equal(log.note, 'Called from my own phone'); assert.equal(log.direction, 'outbound'); assert.equal(log.duration_sec, 120);
  const other = await tenant('sim-out');
  config.crm.simCallLog = true;
  assert.equal((await other.act({ action: 'log-sim-call', contact_id: c.id })).statusCode, 404, 'another workspace cannot log a call on this contact');
  assert.equal(fake(t).log.length, 0, 'RankHub placed nothing');
});

// ---------------- D-A2-011, D-A2-054 and D-A2-053 ----------------
test('D-A2-011: at the owner\'s pause level new texts stay drafts with the reason; the warning is logged once a day and listed; off, the text sends', async () => {
  const t = await tenant('quality');
  const mem = await addUser(t, 'member');
  await number(t, '+15025550146');
  const c = await contact(t, 'Quality Example'); await consent(t, c);
  for (let i = 0; i < 3; i++) await sentText(t, c, { status: 'failed', error: 'Carrier failed (error 30007)' });
  await sentText(t, c, { status: 'sent' });
  const id = await draft(t, c);
  assert.equal(SQ.qualityOn(), false);
  config.crm.smsQuality = true; config.crm.smsRestrictionLog = true;
  assert.equal((await mem.act({ action: 'save-sms-quality', pause_failed_pct: '1' })).statusCode, 403, 'a member cannot set the levels');
  await t.must({ action: 'save-sms-quality', window_days: '7', min_attempts: '2', warn_failed_pct: '5', pause_failed_pct: '50', warn_optout_pct: '', pause_optout_pct: '' });
  const held = await M.deliverText(t.scope, id, { now: NOON() });
  assert.equal(held.status, 'blocked'); assert.match(held.reason, /Texting is paused for this project by its quality levels: failed texts 75% \(pause level 50%\)/);
  await M.deliverText(t.scope, id, { now: NOON() });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='sms.quality.warning'", [t.workspaceId])).n), 1, 'logged once a day');
  assert.equal(fake(t).log.filter((l) => l.name === 'sendMessage').length, 0);
  const hist = await MSG.restrictionHistory(t.scope, '30d');
  assert.ok(hist.some((r) => r.kind === 'quality_warning' && /pause: failed texts 75%/.test(r.reason)));
  const page = await t.html('messaging');
  assert.match(page, /Texting quality and daily limit/); assert.match(page, /Paused/); assert.match(page, /quality warning/);
  const second = await secondProject(t);
  assert.equal((await SQ.evaluate(second)).level, 'off', 'another project has its own (empty) levels');
  // Fail open: a check that errors lets the text through the other gates.
  assert.equal(await SQ.textHold({ get: async () => { throw Object.assign(new Error('boom'), { code: 'ER_NO_SUCH_TABLE' }); }, run: async () => {} }, t.scope, NOON()), '');
  config.crm.smsQuality = false;
  const sent = await M.deliverText(t.scope, id, { now: NOON() });
  assert.equal(sent.status, 'sent', 'flag off: the same text goes out');
  assert.ok(!(await MSG.restrictionHistory(t.scope, '30d')).some((r) => r.kind === 'quality_warning'), 'flag off: no warning lines');
});

test('D-A2-053: the owner\'s ramp holds the project to the day\'s limit; the progress card counts today; a member asks, the owner approves the raise', async () => {
  config.crm.smsRamp = true;
  const t = await tenant('ramp');
  const mem = await addUser(t, 'member');
  await number(t, '+15025550147');
  const c = await contact(t, 'Ramp Example'); await consent(t, c);
  await t.must({ action: 'save-sms-quality', ramp_stages: '1, 5' });
  assert.equal((await SQ.getSettings(t.scope)).ramp_started_on.length, 10, 'blank start = today');
  const first = await M.deliverText(t.scope, await draft(t, c, 'one'), { now: new Date() });
  assert.equal(first.status, 'sent');
  const second = await M.deliverText(t.scope, await draft(t, c, 'two'), { now: new Date() });
  assert.equal(second.status, 'blocked'); assert.match(second.reason, /New sender ramp: day 1 allows 1 texts from this project and 1 went out today/);
  const card = await SQ.capProgress(t.scope);
  assert.equal(card.project_sent, 1); assert.equal(card.ramp.limit, 1); assert.equal(card.cap, 200); assert.equal(card.left_today, 0);
  assert.match(await t.html('messaging'), /Sent today \(workspace\): 1 of 200/);

  assert.equal((await mem.act({ action: 'request-text-limit', requested_cap: '100' })).statusCode, 400, 'asking for less than the limit is refused');
  const ask = await mem.must({ action: 'request-text-limit', requested_cap: '300', reason: 'Spring mailer follow-ups' });
  assert.equal((await mem.act({ action: 'decide-text-limit', request_id: ask.id, decision: 'approve' })).statusCode, 403, 'a member cannot approve');
  const other = await secondProject(t);
  await assert.rejects(() => SQ.decideRaise(other, { request_id: ask.id, decision: 'approve' }), (e) => e.statusCode === 404, 'another project cannot decide it');
  const ok2 = await t.must({ action: 'decide-text-limit', request_id: ask.id, decision: 'approve' });
  assert.equal(ok2.status, 'approved');
  assert.equal((await P.switches(t.workspaceId)).sms_daily_cap, 300);
  config.crm.smsRamp = false;
  assert.equal(await SQ.textHold({ get: one, run: q }, t.scope, new Date()), '', 'flag off: no ramp hold');
});

// ---------------- D-A2-015 and D-A2-055 ----------------
test('D-A2-015: a text goes out from the picked number, else the thread\'s number, else the sender\'s own; off, the old local-presence pick', async () => {
  const t = await tenant('from');
  const mem = await addUser(t, 'member');
  const local = await number(t, '+15025550148', { label: 'Louisville' });
  const lex = await number(t, '+18595550149', { label: 'Lexington' });
  const c = await contact(t, 'From Example', '(502) 555-0123'); await consent(t, c);
  const sends = () => fake(t).log.filter((l) => l.name === 'sendMessage').map((l) => l.args.from);

  await M.deliverText(t.scope, await draft(t, c, 'off'), { now: NOON() });
  assert.deepEqual(sends(), [local.e164], 'flag off: local presence by area code');
  assert.equal((await one('SELECT from_number_id FROM crm_messages WHERE workspace_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId])).from_number_id, null);

  config.crm.smsFromNumber = true;
  await t.must({ action: 'update-number', number_id: lex.id, assigned_user_id: String(mem.userId) });
  const fresh = await contact(t, 'Fresh Example', '(502) 555-0124'); await consent(t, fresh);
  const viaMember = await draft(t, fresh, 'from the member', mem.scope);
  await M.deliverText(mem.scope, viaMember, { now: NOON() });
  assert.equal(sends().at(-1), lex.e164, "the member's own number");
  assert.equal(Number((await one('SELECT from_number_id FROM crm_messages WHERE id=?', [viaMember])).from_number_id), Number(lex.id));
  await M.deliverText(t.scope, await draft(t, fresh, 'owner follows up'), { now: NOON() });
  assert.equal(sends().at(-1), lex.e164, 'the thread keeps its number');
  const picked = await draft(t, fresh, 'picked');
  const viaPage = await t.must({ action: 'send', message_id: picked, from_number_id: String(local.id) }, 'conversations');
  assert.equal(viaPage.status, 'sent');
  assert.equal(sends().at(-1), local.e164, 'the number picked on the Send form');
  const other = await tenant('from-out');
  const foreignNumber = await number(other, '+15025550150');
  const d2 = await draft(t, fresh, 'foreign');
  await assert.rejects(() => FN.setDraftFrom(t.scope, { message_id: d2, from_number_id: foreignNumber.id }), (e) => e.statusCode === 404, "another workspace's number cannot be picked");
  const second = await secondProject(t);
  await assert.rejects(() => FN.setDraftFrom(second, { message_id: d2, from_number_id: local.id }), (e) => e.statusCode === 404, 'another project cannot touch the draft');
  const thread = (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${(await one('SELECT conversation_id FROM crm_messages WHERE id=?', [d2])).conversation_id}`)).body;
  assert.match(thread, /<label>Send from<select name="from_number_id">/);
});

test('D-A2-055: failed texts by error code and texts by sending number, on the page and in the API; off, neither', async () => {
  config.crm.smsAnalytics = true;
  const t = await tenant('v2');
  const n1 = await number(t, '+15025550151', { label: 'Main' });
  const c = await contact(t, 'V2 Example');
  await sentText(t, c, { status: 'failed', error: 'Carrier failed (error 30003): The phone is switched off or otherwise unavailable.', fromNumberId: n1.id });
  await sentText(t, c, { status: 'failed', error: 'Carrier undelivered (error 30003)', fromNumberId: n1.id });
  await sentText(t, c, { status: 'failed', error: 'Send failed' });
  await sentText(t, c, { status: 'sent', fromNumberId: n1.id });
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const H = { authorization: `Bearer ${ro.raw}` };
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}`, headers: H })).json().analytics_v2, undefined);
  assert.doesNotMatch(await t.html('messaging'), /Failed texts by error code/);
  config.crm.smsAnalyticsV2 = true;
  const v2 = (await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}`, headers: H })).json().analytics_v2;
  assert.deepEqual(v2.byCode.map((g) => [g.code, g.count]), [['30003', 2], ['', 1]]);
  const main = v2.byNumber.find((r) => r.number_id === Number(n1.id));
  assert.deepEqual([main.attempted, main.failed], [3, 2]);
  assert.ok(v2.byNumber.some((r) => r.number_id === null && r.failed === 1), 'older texts count under number not recorded');
  const page = await t.html('messaging');
  assert.match(page, /Failed texts by error code/); assert.match(page, /number not recorded/); assert.match(page, /Texts per day \(bars\)/);
  const second = await secondProject(t);
  assert.deepEqual((await MSG.analyticsV2(second, '30d')).byCode, [], 'another project sees none of it');
});

// ---------------- D-A2-018 ----------------
test('D-A2-018: a safe-listed caller is never rejected and cannot be marked; the owner\'s repeat rule rejects and marks an unknown caller, never a contact', async () => {
  config.crm.spamCallers = true;
  const t = await tenant('safe');
  const mem = await addUser(t, 'member');
  const n = await number(t, '+15025550152', { route: 'voicemail' });
  const SAFE_PEER = '+15555550111';
  await t.must({ action: 'mark-spam', peer: SAFE_PEER, confirm: '1' });
  await q('INSERT INTO crm_spam_safe_numbers (workspace_id, project_id, e164) VALUES (?,?,?)', [t.workspaceId, t.projectId, SAFE_PEER]);
  const offCall = await C.inboundVoice(n, { CallSid: callSid(30), From: SAFE_PEER, To: n.e164 });
  assert.match(offCall.twiml, /<Reject/, 'flag off: a safe-list row changes nothing, the mark still rejects');

  config.crm.spamSafeList = true;
  const onCall = await C.inboundVoice(n, { CallSid: callSid(31), From: SAFE_PEER, To: n.e164 });
  assert.doesNotMatch(onCall.twiml, /<Reject/, 'a safe-listed caller goes through even when marked');
  assert.equal((await t.act({ action: 'mark-spam', peer: SAFE_PEER, confirm: '1' })).statusCode, 409, 'a safe number cannot be marked');
  assert.equal((await mem.act({ action: 'add-safe-number', peer: '+15555550112' })).statusCode, 403, 'a member cannot change the safe list');
  await t.must({ action: 'save-repeat-rule', max_calls: '2', window_minutes: '10' });
  const REPEAT = '+15555550113';
  for (const k of [32, 33]) assert.doesNotMatch((await C.inboundVoice(n, { CallSid: callSid(k), From: REPEAT, To: n.e164 })).twiml, /<Reject/);
  const third = await C.inboundVoice(n, { CallSid: callSid(34), From: REPEAT, To: n.e164 });
  assert.match(third.twiml, /<Reject/, 'the third call within ten minutes is rejected');
  assert.ok(await one('SELECT 1 AS x FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [t.workspaceId, t.projectId, REPEAT]), 'and the number is marked');
  await contact(t, 'Busy Customer', '(555) 555-0114');
  for (const k of [35, 36, 37]) assert.doesNotMatch((await C.inboundVoice(n, { CallSid: callSid(k), From: '+15555550114', To: n.e164 })).twiml, /<Reject/, 'a contact is never blocked by the rule');
  const html = await t.html('calls');
  assert.match(html, /Spam safe list and repeat callers/); assert.match(html, /On the safe list/);
  const second = await secondProject(t);
  const SAFE = await import('../src/crm/phone/spam-safe.js');
  assert.deepEqual(await SAFE.listSafe(second), [], 'another project has its own safe list');
  assert.deepEqual(await SAFE.inboundCheck(second, SAFE_PEER), { safe: false, repeat: false });
  // Fail open: a check that errors reads as "no decision".
  assert.deepEqual(await SAFE.inboundCheck({ workspaceId: undefined, projectId: t.projectId }, REPEAT), { safe: false, repeat: false });
});

// ---------------- D-A2-068 and GHL-753 ----------------
test('D-A2-068: with the split on, a US-only list holds a call to Jamaica but not to Puerto Rico; Caribbean codes can be allowed', async () => {
  config.crm.phoneCountryGuard = true;
  const t = await tenant('nanp');
  await t.must({ action: 'save-call-countries', countries: 'US' });
  assert.equal((await W92.callCountryCheck(t.scope, '+18765550123')).ok, true, 'flag off: every +1 number counts as US or Canada');
  assert.equal((await t.act({ action: 'save-call-countries', countries: 'US,JM' })).statusCode, 400, 'flag off: JM is not a known code');
  config.crm.phoneNanpSplit = true;
  const held = await W92.callCountryCheck(t.scope, '+18765550123');
  assert.equal(held.ok, false); assert.match(held.reason, /Calls to Jamaica are not on this project's allowed countries/);
  assert.equal((await W92.callCountryCheck(t.scope, '+17875550123')).ok, true, 'Puerto Rico stays under US');
  assert.equal((await W92.callCountryCheck(t.scope, '+15025550123')).ok, true);
  await t.must({ action: 'save-call-countries', countries: 'US,JM' });
  assert.equal((await W92.callCountryCheck(t.scope, '+18765550123')).ok, true);
  assert.equal((await W92.callCountryCheck(t.scope, '+18095550123')).ok, false, 'the Dominican Republic is still held');
  assert.ok((await t.read('numbers')).extra.countryOptions.some((o) => o.iso2 === 'DO'));
});

test('GHL-753: a number forwards to the phone on a chosen team member\'s profile; off, refused; no phone or another workspace, refused', async () => {
  const t = await tenant('ring');
  const withPhone = await addUser(t, 'member', { phone: '(859) 555-0170' });
  const noPhone = await addUser(t, 'member');
  const n = await number(t, '+15025550153');
  const offTry = await t.act({ action: 'update-number', number_id: n.id, route: 'ring_user', ring_user_id: String(withPhone.userId) });
  assert.equal(offTry.statusCode, 400, 'flag off: the field is ignored, so the route has no number to forward to (as on main)');
  assert.equal((await one('SELECT forward_to FROM crm_phone_numbers WHERE id=?', [n.id])).forward_to, '');
  config.crm.ringUserPhone = true;
  await t.must({ action: 'update-number', number_id: n.id, route: 'ring_user', ring_user_id: String(withPhone.userId) });
  const row = await one('SELECT route, forward_to FROM crm_phone_numbers WHERE id=?', [n.id]);
  assert.deepEqual([row.route, row.forward_to], ['ring_user', '+18595550170']);
  const twiml = (await C.inboundVoice(await one('SELECT * FROM crm_phone_numbers WHERE id=?', [n.id]), { CallSid: callSid(40), From: '+15025550177', To: n.e164 })).twiml;
  assert.match(twiml, /<Number[^>]*>\+18595550170<\/Number>/, 'the call rings the member\'s phone the same way as a typed forward');
  assert.equal((await t.act({ action: 'update-number', number_id: n.id, ring_user_id: String(noPhone.userId) })).statusCode, 400);
  const other = await tenant('ring-out');
  assert.equal((await t.act({ action: 'update-number', number_id: n.id, ring_user_id: String(other.userId) })).statusCode, 404);
  assert.match(load(await t.html('numbers'))('select[name="ring_user_id"]').closest('label').text(), /Forward to a team member's phone/);
  assert.match(await t.html('numbers'), /\(859\) 555-0170|859-555-0170|\+1 859/, 'the admin sees the number a forward would ring before saving');
  // A profile phone typed by a member obeys the allowed calling countries (+1 876 is Jamaica with the split on).
  config.crm.phoneCountryGuard = true; config.crm.phoneNanpSplit = true;
  await t.must({ action: 'save-call-countries', countries: 'US' });
  const caribbean = await addUser(t, 'member', { phone: '+1 876 555 0123' });
  const held = await t.act({ action: 'update-number', number_id: n.id, ring_user_id: String(caribbean.userId) });
  assert.equal(held.statusCode, 409); assert.match(held.body, /Jamaica/);
  assert.equal((await one('SELECT forward_to FROM crm_phone_numbers WHERE id=?', [n.id])).forward_to, '+18595550170', 'a refused forward changes nothing');
});

// ---------------- D-A2-016 / D-A2-054 / D-A2-055 API, and D-A2-056 thread display ----------------
test('lane C API: the messaging read carries quality and today\'s limit with their flags; a key reads it, another workspace gets 404', async () => {
  config.crm.smsQuality = true; config.crm.smsRamp = true;
  const t = await tenant('api');
  const other = await tenant('api-out');
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const H = { authorization: `Bearer ${ro.raw}` };
  const r = await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${t.projectId}`, headers: H });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().quality.level, 'off'); assert.equal(r.json().daily_limit.cap, 200);
  assert.equal(r.json().analytics, undefined, 'analytics stays behind its own flag');
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/phone/messaging?project=${other.projectId}`, headers: H })).statusCode, 404);
  const denied = await app.inject({ method: 'POST', url: `/crm/phone?format=json&project=${t.projectId}`, headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify({ action: 'save-sms-quality', pause_failed_pct: '1' }) });
  assert.notEqual(denied.statusCode, 200, 'a key cannot change the levels');
  assert.equal((await SQ.getSettings(t.scope)).pause_failed_pct, null);
});

test('D-A2-056: the readable carrier error is shown on the failed text in the thread', async () => {
  config.crm.smsErrorText = true;
  const t = await tenant('errtext');
  const c = await contact(t, 'Error Example');
  const sid = smsSid(777);
  const id = await sentText(t, c, { sid });
  await M.messageStatus({ workspace_id: t.workspaceId, project_id: t.projectId, id: 0, e164: '+15025550100' }, { MessageSid: sid, MessageStatus: 'failed', ErrorCode: '30003' });
  const conv = (await one('SELECT conversation_id FROM crm_messages WHERE id=?', [id])).conversation_id;
  const thread = (await t.b.get(`/crm/conversations?project=${t.projectId}&c=${conv}`)).body;
  assert.match(thread, /Failed: Carrier failed \(error 30003\): The phone is switched off or otherwise unavailable\./);
});

test('every lane C flag on: each Phone tab and a call thread render for an owner, a member and a viewer', async () => {
  for (const f of [...LANE_C, 'spamCallers', 'smsAnalytics', 'smsRestrictionLog', 'callHours', 'phoneCountryGuard', 'callReportV2']) config.crm[f] = true;
  const t = await tenant('all');
  const mem = await addUser(t, 'member', { phone: '(502) 555-0180' });
  const viewer = await addUser(t, 'viewer');
  const n = await number(t, '+15025550154', { route: 'voicemail' });
  await t.must({ action: 'update-number', number_id: n.id, assigned_user_id: String(mem.userId) });
  const row = () => one('SELECT * FROM crm_phone_numbers WHERE id=?', [n.id]);
  await C.inboundVoice(await row(), { CallSid: callSid(50), From: '+15025550177', To: n.e164 });
  await C.recordingStatus(await row(), { CallSid: callSid(50), RecordingSid: `RE${String(50).padStart(32, '0')}`, RecordingUrl: recUrl(50), RecordingDuration: '5', RecordingStatus: 'completed' }, { vm: '1' });
  const c = await contact(t, 'All Example', '(502) 555-0166');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const conv = (await one("SELECT conversation_id FROM crm_messages WHERE workspace_id=? AND channel='call' LIMIT 1", [t.workspaceId])).conversation_id;
  for (const who of [t, mem, viewer]) {
    for (const tab of ['overview', 'numbers', 'menus', 'calls', 'dialer', 'registration', 'messaging']) await who.html(tab);
    const th = await who.b.get(`/crm/conversations?project=${t.projectId}&c=${conv}`);
    assert.equal(th.statusCode, 200, th.body.slice(0, 300));
  }
  assert.match(await mem.html('calls'), /Voicemail box: mine/);
  assert.doesNotMatch(await viewer.html('calls'), /name="action" value="add-safe-number"/, 'a viewer gets no safe-list buttons');
});

// ---------------- round 1 fixes ----------------
const callDetails = async (t) => (await q("SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='call_details' ORDER BY id", [t.workspaceId])).map((r) => (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload));
const listenCallDetails = (t) => q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','call_details')", [t.workspaceId, t.projectId, 'On call']);

test('D-A2-018 round 1: the repeat rule spares a caller made by a call once the office worked it, counts only calls let through, and Unmark gives a clean start', async () => {
  config.crm.spamCallers = true; config.crm.spamSafeList = true;
  const t = await tenant('rule');
  const n = await number(t, '+15025550180', { route: 'voicemail' });
  await t.must({ action: 'save-repeat-rule', max_calls: '2', window_minutes: '10' });
  const call = (k, from) => C.inboundVoice(n, { CallSid: callSid(k), From: from, To: n.e164 });
  const rejected = async (k, from) => /<Reject/.test((await call(k, from)).twiml);

  // A homeowner whose contact the first call created, then worked (a note): never blocked, never marked.
  const HOME = '+15555550181';
  assert.equal(await rejected(100, HOME), false); assert.equal(await rejected(101, HOME), false);
  const made = await one("SELECT id, source FROM crm_contacts WHERE project_id=? AND phone=?", [t.projectId, HOME]);
  assert.equal(made.source, 'inbound_call');
  await q('INSERT INTO crm_notes (workspace_id, contact_id, body) VALUES (?,?,?)', [t.workspaceId, made.id, 'Quoted the roof']);
  for (const k of [102, 103, 104]) assert.equal(await rejected(k, HOME), false, 'a worked contact is protected');
  assert.equal(await one('SELECT 1 AS x FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [t.workspaceId, t.projectId, HOME]), null);

  // A contact added by hand with the same number protects it even though an older call-made contact exists (every match is checked).
  const TWIN = '+15555550182';
  await call(110, TWIN); await call(111, TWIN);
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, phone, source) VALUES (?,?,?,?,'manual')", [t.workspaceId, t.projectId, 'Twin Example', '(555) 555-0182']);
  assert.equal(await rejected(112, TWIN), false, 'the hand-added contact is not hidden behind the older one');

  // An unknown caller is still rejected and marked; the rejection does not count towards the next window, and Unmark gives a clean start.
  const SPAM = '+15555550183';
  await call(120, SPAM); await call(121, SPAM);
  assert.equal(await rejected(122, SPAM), true);
  assert.ok(await one('SELECT 1 AS x FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [t.workspaceId, t.projectId, SPAM]));
  await t.must({ action: 'unmark-spam', peer: SPAM });
  assert.equal(await rejected(123, SPAM), false, 'after Unmark the next call goes through');
  assert.equal(await rejected(124, SPAM), false);
  assert.equal(await rejected(125, SPAM), true, 'and the rule applies again after the allowed count');
});

test('D-A2-018 round 2: a call-made contact with a field job, an office text or an outbound call is protected from the repeat rule', async () => {
  config.crm.spamCallers = true; config.crm.spamSafeList = true;
  const t = await tenant('rule2');
  const n = await number(t, '+15025550190', { route: 'voicemail' });
  await t.must({ action: 'save-repeat-rule', max_calls: '2', window_minutes: '10' });
  const call = (k, from) => C.inboundVoice(n, { CallSid: callSid(k), From: from, To: n.e164 });
  const rejected = async (k, from) => /<Reject/.test((await call(k, from)).twiml);
  const made = async (from) => (await one('SELECT id FROM crm_contacts WHERE project_id=? AND phone=?', [t.projectId, from])).id;
  const J = '+15555550191', M = '+15555550192', O = '+15555550193';
  for (const [k, p] of [[200, J], [210, M], [220, O]]) { await call(k, p); await call(k + 1, p); }
  await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id) VALUES (?,?,?,?)", [t.workspaceId, t.projectId, 'R2-1', await made(J)]);
  const mc = await made(M);
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [t.workspaceId, t.projectId, mc]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status) VALUES (?,?,?,'sms','outbound','Hi','sent')", [t.workspaceId, t.projectId, conv.insertId]);
  await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, duration_sec, note, called_at) VALUES (?,?,?,'outbound',60,'x',CURRENT_TIMESTAMP(3))", [t.workspaceId, t.projectId, await made(O)]);
  for (const [k, p] of [[202, J], [212, M], [222, O]]) {
    assert.equal(await rejected(k, p), false, p + ' is protected');
    assert.equal(await one('SELECT 1 AS x FROM crm_spam_numbers WHERE workspace_id=? AND project_id=? AND e164=?', [t.workspaceId, t.projectId, p]), null);
  }
});

test('GHL-769 round 2: an old no-answer log is not reused for a later call from the person\'s own phone', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('stale');
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'Stale Example', '(502) 555-0195');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  const log = await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, duration_sec, note, called_at, logged_by) VALUES (?,?,?,'outbound',0,'Phone system call',DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY),NULL)", [t.workspaceId, t.projectId, c.id]);
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, contact_id, direction, provider_call_sid, status, peer, requested_by, call_log_id, started_at, ended_at) VALUES (?,?,?,'outbound',?,'no-answer','+15025550195',?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND),DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY))", [t.workspaceId, t.projectId, c.id, callSid(95), t.userId, log.insertId]);
  const r = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: booked.id, note: 'Booked from my cell', duration_minutes: '12' });
  assert.notEqual(r.call_log_id, Number(log.insertId), 'a new call is logged');
  const old = await one('SELECT disposition_id, duration_sec, note FROM crm_call_logs WHERE id=?', [log.insertId]);
  assert.deepEqual([old.disposition_id, old.duration_sec, old.note], [null, 0, 'Phone system call'], 'the old log is untouched');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 2);
});

test('D-A2-015 round 1: picking a sending number on a draft needs the contact to be one the login may see', async () => {
  config.crm.smsFromNumber = true;
  const t = await tenant('pickown');
  const local = await number(t, '+15025550184', { label: 'Louisville' });
  const c = await contact(t, 'Not Mine Example', '(502) 555-0185');
  const id = await draft(t, c);
  const mem = await addUser(t, 'member');
  const restricted = { ...mem.scope, forceCrmOwn: true };
  await assert.rejects(() => FN.setDraftFrom(restricted, { message_id: id, from_number_id: local.id }), (e) => e.statusCode === 404);
  assert.equal((await one('SELECT from_number_id FROM crm_messages WHERE id=?', [id])).from_number_id, null, 'the draft was not changed');
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [mem.userId, c.id]);
  assert.equal((await FN.setDraftFrom({ ...mem.scope, forceCrmOwn: true }, { message_id: id, from_number_id: local.id })).from_number_id, Number(local.id));
});

test('D-A2-015 round 1: a reply to a customer who texted a number goes out from that number, not the sender\'s own', async () => {
  config.crm.smsFromNumber = true;
  const t = await tenant('inbound-sticky');
  const mem = await addUser(t, 'member');
  const company = await number(t, '+15025550194', { label: 'Main' });
  const mine = await number(t, '+15025550195', { label: 'Estimator' });
  await t.must({ action: 'update-number', number_id: mine.id, assigned_user_id: String(mem.userId) });
  const r = await M.receiveText(company, { From: '+15025550196', To: company.e164, Body: 'Do you fix flat roofs?', MessageSid: smsSid(70) });
  assert.equal(r.status, 200);
  assert.equal(Number((await one("SELECT from_number_id FROM crm_messages WHERE provider_message_id=?", [smsSid(70)])).from_number_id), Number(company.id), 'the receiving number is kept');
  const c = await one('SELECT * FROM crm_contacts WHERE project_id=? AND phone=?', [t.projectId, '+15025550196']);
  await consent(t, c);
  const id = await draft(t, { id: c.id }, 'Yes we do', mem.scope);
  await M.deliverText(mem.scope, id, { now: NOON() });
  const sent = fake(t).log.filter((l) => l.name === 'sendMessage').map((l) => l.args.from);
  assert.deepEqual(sent, [company.e164], 'the thread keeps the number the customer texted');
  config.crm.smsFromNumber = false;
  const off = await M.receiveText(company, { From: '+15025550197', To: company.e164, Body: 'Hi', MessageSid: smsSid(71) });
  assert.equal(off.status, 200);
  assert.equal((await one("SELECT from_number_id FROM crm_messages WHERE provider_message_id=?", [smsSid(71)])).from_number_id, null, 'flag off: nothing recorded');
});

test('D-A2-053 round 1: approving an older raise request never lowers the daily limit', async () => {
  config.crm.smsRamp = true;
  const t = await tenant('raise');
  const mem = await addUser(t, 'member');
  await P.saveSwitches(t.scope, { sms_daily_cap: 200 });
  const asked = await mem.must({ action: 'request-text-limit', requested_cap: '300', reason: 'Busy season' });
  await P.saveSwitches(t.scope, { sms_daily_cap: 1000 });
  const out = await t.must({ action: 'decide-text-limit', request_id: asked.id, decision: 'approve' });
  assert.equal(out.status, 'approved'); assert.equal(out.already_met, true);
  assert.equal(Number((await P.switches(t.workspaceId)).sms_daily_cap), 1000, 'the limit stays at 1000');
  const second = await mem.must({ action: 'request-text-limit', requested_cap: '1500', reason: 'More' });
  await t.must({ action: 'decide-text-limit', request_id: second.id, decision: 'approve' });
  assert.equal(Number((await P.switches(t.workspaceId)).sms_daily_cap), 1500, 'a higher ask still raises it');
});

test('GHL-758 round 1: the Calls table and the report do not play or list a voicemail from another box', async () => {
  config.crm.voicemailBoxes = true; config.crm.callRecordingPlayer = true;
  const t = await tenant('boxtable');
  const mem = await addUser(t, 'member');
  const mine = await number(t, '+15025550198', { route: 'voicemail' });
  const company = await number(t, '+15025550199', { route: 'voicemail' });
  await t.must({ action: 'update-number', number_id: mine.id, assigned_user_id: String(mem.userId) });
  for (const [nb, k] of [[mine, 80], [company, 81]]) {
    const row = await one('SELECT * FROM crm_phone_numbers WHERE id=?', [nb.id]);
    await C.inboundVoice(row, { CallSid: callSid(k), From: `+1502555018${k - 80}`, To: row.e164 });
    await C.recordingStatus(row, { CallSid: callSid(k), RecordingSid: `RE${String(k).padStart(32, '0')}`, RecordingUrl: recUrl(k), RecordingDuration: '10', RecordingStatus: 'completed' }, { vm: '1' });
  }
  const memberCalls = (await mem.read('calls')).extra.report.calls;
  const withMedia = memberCalls.filter((c) => c.media);
  assert.equal(withMedia.length, 1, "only the member's own voicemail has a player");
  assert.equal(withMedia[0].e164, mine.e164);
  assert.equal(memberCalls.find((c) => c.e164 === company.e164).recording_url, '', 'the other box address is not listed');
  assert.equal((await mem.html('calls')).split('<audio').length - 1, 2, "one player on the Calls table and one in the member's own box");
  const ownerCalls = (await t.read('calls')).extra.report.calls;
  assert.equal(ownerCalls.filter((c) => c.media).length, 2, 'an owner hears both');
  // The contact thread of the company voicemail does not play it for the member either.
  const vmMsg = await one('SELECT message_id FROM crm_call_sessions WHERE provider_call_sid=?', [callSid(81)]);
  assert.equal((await REC.recordingsForMessages(t.scope, [vmMsg.message_id], { manager: false, userId: mem.userId })).size, 0);
  assert.equal((await REC.recordingsForMessages(t.scope, [vmMsg.message_id], { manager: true, userId: t.userId })).size, 1);
  config.crm.voicemailBoxes = false;
  assert.equal((await mem.read('calls')).extra.report.calls.filter((c) => c.media).length, 2, 'boxes off: the player is as before');
});

test('GHL-769 round 1: a bad call length is refused before the item is used up', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('badmin');
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'Minutes Example', '(502) 555-0166');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  for (const bad of ['700', 'abc', '-1']) {
    const r = await t.act({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: booked.id, duration_minutes: bad });
    assert.equal(r.statusCode, 400, bad); assert.match(r.body, /Call length is 0 to 600 minutes/);
  }
  assert.equal((await one('SELECT status, outcome_id FROM crm_dial_queue WHERE id=?', [item.id])).status, 'queued', 'still in the queue');
  const ok = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: booked.id, duration_minutes: '5' });
  assert.ok(ok.call_log_id, 'the retry logs the call');
});

test('GHL-769 round 1: an outcome saved while the call is still up lands on the one log the end-of-call webhook makes, with one Call Details event', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('inflight');
  await listenCallDetails(t);
  const n = await number(t, '+15025550167');
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'In Flight Example', '(502) 555-0168');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, requested_by, started_at) VALUES (?,?,?,?,'outbound',?,'in-progress','+15025550168',?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND))", [t.workspaceId, t.projectId, n.id, c.id, callSid(90), t.userId]);
  const saved = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: booked.id, note: 'Wants a quote Tuesday', duration_minutes: '7' });
  assert.equal(saved.waits_for_call_end, true); assert.equal(saved.call_log_id, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 0, 'nothing is logged yet');

  assert.equal((await C.callStatus(n, { CallSid: callSid(90), CallStatus: 'completed', CallDuration: '0' })).status, 200);
  const logs = await q('SELECT * FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(logs.length, 1, 'one call, one log');
  assert.equal(Number(logs[0].disposition_id), Number(booked.id)); assert.equal(logs[0].note, 'Phone system call: Wants a quote Tuesday'); assert.equal(logs[0].duration_sec, 420);
  assert.equal(Number((await one('SELECT call_log_id FROM crm_dial_queue WHERE id=?', [item.id])).call_log_id), Number(logs[0].id));
  const events = await callDetails(t);
  assert.equal(events.length, 1, 'one Call Details event'); assert.equal(events[0].outcome, 'Booked estimate'); assert.equal(events[0].duration_sec, 420);
  // The carrier's own length wins when it has one.
  const c2 = await contact(t, 'Second Flight', '(502) 555-0169');
  await t.must({ action: 'queue', contact_ids: String(c2.id) });
  const item2 = (await t.read('dialer')).extra.queue[0];
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, contact_id, direction, provider_call_sid, status, peer, requested_by, started_at) VALUES (?,?,?,?,'outbound',?,'in-progress','+15025550169',?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND))", [t.workspaceId, t.projectId, n.id, c2.id, callSid(91), t.userId]);
  await t.must({ action: 'finish-queue', queue_id: item2.id, status: 'done', duration_minutes: '9', note: 'x' });
  await C.callStatus(n, { CallSid: callSid(91), CallStatus: 'completed', CallDuration: '61' });
  assert.equal((await one('SELECT duration_sec FROM crm_call_logs WHERE contact_id=?', [c2.id])).duration_sec, 61);
});

test('GHL-769 round 1: an outcome on an ended phone-system call also writes the note and fires Call Details with the outcome', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('ended');
  await listenCallDetails(t);
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'Ended Example', '(502) 555-0170');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  const log = await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, duration_sec, note, called_at, logged_by) VALUES (?,?,?,'outbound',0,'Phone system call',CURRENT_TIMESTAMP(3),NULL)", [t.workspaceId, t.projectId, c.id]);
  await q("INSERT INTO crm_call_sessions (workspace_id, project_id, contact_id, direction, provider_call_sid, status, peer, requested_by, call_log_id, started_at) VALUES (?,?,?,'outbound',?,'completed','+15025550170',?,?,DATE_ADD(CURRENT_TIMESTAMP(3), INTERVAL 1 SECOND))", [t.workspaceId, t.projectId, c.id, callSid(92), t.userId, log.insertId]);
  const r = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: booked.id, note: 'Wants a quote Tuesday', duration_minutes: '7' });
  assert.equal(r.call_log_id, Number(log.insertId));
  const row = await one('SELECT disposition_id, note, duration_sec FROM crm_call_logs WHERE id=?', [log.insertId]);
  assert.deepEqual([Number(row.disposition_id), row.note, row.duration_sec], [Number(booked.id), 'Phone system call: Wants a quote Tuesday', 420]);
  const events = await callDetails(t);
  assert.equal(events.length, 1); assert.equal(events[0].outcome, 'Booked estimate');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 1, 'no second log');
});

test('GHL-769 / D-A2-067 round 1: a call from your own phone with minutes or a note is logged even with no outcome picked', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('simboth');
  const c = await contact(t, 'Cell Example', '(502) 555-0171');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const item = (await t.read('dialer')).extra.queue[0];
  const r = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', duration_minutes: '2', note: 'left voicemail from my cell' });
  assert.ok(r.call_log_id, 'a log was written');
  const log = await one('SELECT * FROM crm_call_logs WHERE id=?', [r.call_log_id]);
  assert.equal(log.duration_sec, 120); assert.equal(log.note, 'left voicemail from my cell'); assert.equal(log.disposition_id, null);
  // Done with nothing typed and nothing placed still logs nothing (no call is invented), and a skip never logs.
  const c2 = await contact(t, 'Skip Example', '(502) 555-0172');
  await t.must({ action: 'queue', contact_ids: String(c2.id) });
  const r2 = await t.must({ action: 'finish-queue', queue_id: (await t.read('dialer')).extra.queue[0].id, status: 'done' });
  assert.equal(r2.call_log_id, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 1);
});

test('GHL-769 round 1: another member cannot use up a workflow call task from the shared queue; the owner can', async () => {
  config.crm.dialerOutcomes = true;
  const t = await tenant('shared');
  const a = await addUser(t, 'member');
  const b = await addUser(t, 'member');
  await CL.ensureDefaults(t.scope);
  const vmail = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Left voicemail');
  const c = await contact(t, 'Shared Task', '(502) 555-0173');
  const task = await q("INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, kind, assignee_id, script, due_at) VALUES (?,?,?,'call',?,?,CURRENT_TIMESTAMP(3))", [t.workspaceId, t.projectId, c.id, a.userId, 'Call about the roof']);
  assert.equal((await t.must({ action: 'queue-manual-calls' })).added, 1);
  const item = (await b.read('dialer')).extra.queue[0];
  const refused = await b.act({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: vmail.id });
  assert.equal(refused.statusCode, 403);
  assert.equal((await one('SELECT status FROM crm_dial_queue WHERE id=?', [item.id])).status, 'queued', 'the item is not used up');
  assert.equal((await one('SELECT status FROM crm_manual_actions WHERE id=?', [task.insertId])).status, 'open');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), 0, 'no call was logged for the refused press');
  assert.equal((await t.must({ action: 'queue-manual-calls' })).added, 0, 'nothing to queue twice');
  const ok = await t.must({ action: 'finish-queue', queue_id: item.id, status: 'done', disposition_id: vmail.id });
  assert.equal(ok.task.status, 'done');
});

test('GHL-751 round 1: the keyword match rate counts only calls to pool numbers that were not rejected', async () => {
  config.crm.callVisitKeyword = true;
  const t = await tenant('kwcount');
  const pool = await q('INSERT INTO crm_number_pools (workspace_id, project_id, name, tracking_source) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Web', 'website']);
  const web = await number(t, '+15025550174', { pool_id: pool.insertId });
  const main = await number(t, '+15025550175');
  const call = (numberId, k, status) => q("INSERT INTO crm_call_sessions (workspace_id, project_id, number_id, direction, provider_call_sid, status, peer, started_at) VALUES (?,?,?,'inbound',?,?,'+15025550177',DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 5 MINUTE))", [t.workspaceId, t.projectId, numberId, callSid(k), status]);
  await call(web.id, 95, 'completed'); await call(main.id, 96, 'completed'); await call(web.id, 97, 'rejected_spam');
  const rep = await P.callReport(t.scope);
  assert.equal(rep.visit.inbound, 1, 'only the call to the pool number counts'); assert.equal(rep.visit.retention_days, 90);
  assert.match(await t.html('calls'), /Visits are kept 90 days/);
});

// ---------------- round 3: one call, one log ----------------
test('GHL-769 round 3: Call from the dialer row ties the call to the queue item; an unanswered call is not given a typed length, an answered one is tagged however late the outcome comes', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('link');
  const n = await number(t, '+15025550171', { forward_to: '+15025550172' });
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c1 = await contact(t, 'Link One', '(502) 555-0173');
  const c2 = await contact(t, 'Link Two', '(502) 555-0174');
  await t.must({ action: 'queue', contact_ids: `${c1.id},${c2.id}` });
  const items = (await t.read('dialer')).extra.queue;
  // Call 1: no answer, then the person rings from their own phone and saves 12 minutes.
  const placed = await t.must({ action: 'call', contact_id: String(c1.id) });
  assert.equal(placed.placed, true);
  assert.equal(Number((await one('SELECT session_id FROM crm_dial_queue WHERE id=?', [items[0].id])).session_id), placed.session_id, 'the call is on its queue item');
  assert.equal(await one('SELECT session_id FROM crm_dial_queue WHERE id=?', [items[1].id]).then((r) => r.session_id), null, 'other items are untouched');
  await C.callStatus(n, { CallSid: placed.provider_call_sid, CallStatus: 'no-answer', CallDuration: '0' });
  const missed = Number((await one('SELECT call_log_id FROM crm_call_sessions WHERE id=?', [placed.session_id])).call_log_id);
  const r1 = await t.must({ action: 'finish-queue', queue_id: items[0].id, status: 'done', disposition_id: booked.id, note: 'Booked from my cell', duration_minutes: '12' });
  assert.notEqual(r1.call_log_id, missed, 'the own-phone call is a new log');
  const old = await one('SELECT disposition_id, duration_sec, note FROM crm_call_logs WHERE id=?', [missed]);
  assert.deepEqual([old.disposition_id, old.duration_sec], [null, 0], 'the unanswered call keeps its own log');
  assert.equal((await one('SELECT duration_sec FROM crm_call_logs WHERE id=?', [r1.call_log_id])).duration_sec, 720);
  // Call 2: answered; the outcome is saved 40 minutes after it ended. It lands on that call's log; no second log.
  const p2 = await t.must({ action: 'call', contact_id: String(c2.id) });
  await C.callStatus(n, { CallSid: p2.provider_call_sid, CallStatus: 'completed', CallDuration: '600' });
  const log2 = Number((await one('SELECT call_log_id FROM crm_call_sessions WHERE id=?', [p2.session_id])).call_log_id);
  await q('UPDATE crm_call_sessions SET ended_at=DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 40 MINUTE) WHERE id=?', [p2.session_id]);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n);
  const r2 = await t.must({ action: 'finish-queue', queue_id: items[1].id, status: 'done', disposition_id: booked.id, note: 'Wants a quote' });
  assert.equal(r2.call_log_id, log2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), before, 'no second log');
  const row = await one('SELECT disposition_id, duration_sec FROM crm_call_logs WHERE id=?', [log2]);
  assert.deepEqual([Number(row.disposition_id), row.duration_sec], [Number(booked.id), 600]);
});

test('GHL-769 round 3: with outcomes off, the Call button does not touch the queue', async () => {
  const t = await tenant('linkoff');
  await number(t, '+15025550175', { forward_to: '+15025550176' });
  const c = await contact(t, 'Link Off', '(502) 555-0177');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const placed = await t.must({ action: 'call', contact_id: String(c.id) });
  assert.equal(placed.placed, true);
  assert.equal((await one('SELECT session_id FROM crm_dial_queue WHERE contact_id=?', [c.id])).session_id, null);
});

test('GHL-753 round 3: the missed-call text-back is not office work for the repeat-caller rule', async () => {
  config.crm.spamCallers = true; config.crm.spamSafeList = true;
  const t = await tenant('tbrule');
  await t.must({ action: 'save-repeat-rule', max_calls: '2', window_minutes: '10' });
  const n = await number(t, '+15025550178', { missed_call_textback: 1 });
  const A = '+15555550121';
  const res = [];
  for (const k of [60, 61, 62]) {
    const r = await C.inboundVoice(n, { CallSid: callSid(k), From: A, To: n.e164 });
    res.push(/<Reject/.test(r.twiml));
    await C.callStatus(n, { CallSid: callSid(k), CallStatus: 'no-answer', CallDuration: '0' });
    await q("UPDATE crm_messages SET status='sent' WHERE channel='sms' AND workspace_id=?", [t.workspaceId]);
  }
  assert.deepEqual(res, [false, false, true], 'a text-back does not shield the caller from the rule');
});

// ---------------- round 4: voicemail pickup and another person's call ----------------
test('GHL-769 round 4: a call that reached voicemail (completed, short) is not given the minutes of the own-phone call that followed', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('vm');
  const n = await number(t, '+15025550181', { forward_to: '+15025550182' });
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'Voicemail One', '(502) 555-0183');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const items = (await t.read('dialer')).extra.queue;
  const placed = await t.must({ action: 'call', contact_id: String(c.id) });
  await C.callStatus(n, { CallSid: placed.provider_call_sid, CallStatus: 'completed', CallDuration: '40' });
  const vm = Number((await one('SELECT call_log_id FROM crm_call_sessions WHERE id=?', [placed.session_id])).call_log_id);
  // The 12-minute own-phone call took place after the voicemail ended: the outcome is saved 13 minutes later.
  await q('UPDATE crm_call_sessions SET ended_at=DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 13 MINUTE) WHERE id=?', [placed.session_id]);
  const r = await t.must({ action: 'finish-queue', queue_id: items[0].id, status: 'done', disposition_id: booked.id, note: 'Booked from my cell', duration_minutes: '12' });
  assert.notEqual(r.call_log_id, vm, 'the own-phone call is a new log');
  const old = await one('SELECT disposition_id, duration_sec FROM crm_call_logs WHERE id=?', [vm]);
  assert.deepEqual([old.disposition_id, old.duration_sec], [null, 40], 'the voicemail call keeps its own log');
  assert.equal((await one('SELECT duration_sec FROM crm_call_logs WHERE id=?', [r.call_log_id])).duration_sec, 720);
});

test('GHL-769 round 4: an outcome saved by someone else is not put on a call another member placed', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('other');
  const n = await number(t, '+15025550184', { forward_to: '+15025550185' });
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const mem = await addUser(t, 'member');
  const c = await contact(t, 'Shared Row', '(502) 555-0186');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const items = (await t.read('dialer')).extra.queue;
  const placed = await mem.must({ action: 'call', contact_id: String(c.id) });
  await C.callStatus(n, { CallSid: placed.provider_call_sid, CallStatus: 'completed', CallDuration: '300' });
  const theirs = Number((await one('SELECT call_log_id FROM crm_call_sessions WHERE id=?', [placed.session_id])).call_log_id);
  const r = await t.must({ action: 'finish-queue', queue_id: items[0].id, status: 'done', disposition_id: booked.id, note: 'Owner own phone', duration_minutes: '12' });
  assert.notEqual(r.call_log_id, theirs, 'the owner\'s call is a new log');
  const old = await one('SELECT disposition_id, duration_sec, note FROM crm_call_logs WHERE id=?', [theirs]);
  assert.deepEqual([old.disposition_id, old.duration_sec], [null, 300]); assert.doesNotMatch(String(old.note), /Owner own phone/);
  assert.equal((await one('SELECT duration_sec FROM crm_call_logs WHERE id=?', [r.call_log_id])).duration_sec, 720);
});

// ---------------- round 5: rounded minutes on the call just made ----------------
test('GHL-769 round 5: an answered call saved right away with its length rounded up gets the outcome; no second log', async () => {
  config.crm.dialerOutcomes = true; config.crm.simCallLog = true;
  const t = await tenant('round');
  const n = await number(t, '+15025550187', { forward_to: '+15025550188' });
  await CL.ensureDefaults(t.scope);
  const booked = (await CL.listDispositions(t.scope)).find((d) => d.label === 'Booked estimate');
  const c = await contact(t, 'Rounded Call', '(502) 555-0189');
  await t.must({ action: 'queue', contact_ids: String(c.id) });
  const items = (await t.read('dialer')).extra.queue;
  const placed = await t.must({ action: 'call', contact_id: String(c.id) });
  await C.callStatus(n, { CallSid: placed.provider_call_sid, CallStatus: 'completed', CallDuration: '210' });
  const log = Number((await one('SELECT call_log_id FROM crm_call_sessions WHERE id=?', [placed.session_id])).call_log_id);
  const before = Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n);
  const r = await t.must({ action: 'finish-queue', queue_id: items[0].id, status: 'done', disposition_id: booked.id, note: 'Talked', duration_minutes: '5' });
  assert.equal(r.call_log_id, log, 'the outcome is on the call just made');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [t.workspaceId])).n), before, 'no second log');
  const row = await one('SELECT disposition_id, duration_sec, note FROM crm_call_logs WHERE id=?', [log]);
  assert.deepEqual([Number(row.disposition_id), row.duration_sec, row.note], [Number(booked.id), 210, 'Phone system call: Talked'], 'the carrier length stays');
});
