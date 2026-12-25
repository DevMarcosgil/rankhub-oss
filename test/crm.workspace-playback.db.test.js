// Synthetic carrier identifiers only. No connection, provider or outbound calls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.FEATURE_TOGGLE_PANEL = '1';
process.env.CRM_CALL_RECORDING_PLAYER = '1';
process.env.CRM_VOICEMAIL_BOXES = '1';
process.env.CRM_CALL_REPORT_V2 = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const { createContactTx } = await import('../src/crm/store.js');
const { callReport, contactSessions } = await import('../src/crm/phone/store.js');
const { recordingsForMessages, voicemailBox } = await import('../src/crm/phone/recordings.js');
const key = 'crm_call_recording_player';
const address = n => 'https://api.twilio.com/2010-04-01/Accounts/AC' + 'a'.repeat(32) + '/Recordings/RE' + String(n).padStart(32, '0');
let app, a, b, sister;
async function tenant(name) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: name + '@example.com', workspaceName: name, password: 'longenough123' });
  const token = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { workspaceId, userId, browser: createBrowser(app, { cookie: 'rh_session=' + token }) };
}
async function business(t, n) {
  const projectId = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [t.workspaceId, 'Office ' + n, 'office' + n + '.example'])).insertId;
  const scope = { workspaceId: t.workspaceId, projectId, userId: t.userId, role: 'owner' };
  const contactId = (await createContactTx(scope, { name: 'Caller ' + n })).id;
  const numberId = (await q('INSERT INTO crm_phone_numbers (workspace_id,project_id,e164,label,token,assigned_user_id) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, projectId, '+1502555012' + n, 'Line ' + n, String(n).padStart(32, '0'), t.userId])).insertId;
  const conversationId = (await q("INSERT INTO crm_conversations (workspace_id,project_id,contact_id,channel) VALUES (?,?,?,'call')",
    [t.workspaceId, projectId, contactId])).insertId;
  const messages = [n * 10, n * 10 + 1];
  for (const i of messages) {
    await q(`INSERT INTO crm_messages (id,workspace_id,project_id,conversation_id,channel,direction,body,status)
      VALUES (?,?,?,?,'call','inbound','Incoming test call','received')`, [i, t.workspaceId, projectId, conversationId]);
    await q(`INSERT INTO crm_call_sessions
      (workspace_id,project_id,number_id,contact_id,direction,provider_call_sid,message_id,recording_url,recording_sec,is_voicemail)
      VALUES (?,?,?,?,'inbound',?,?,?,?,?)`, [t.workspaceId, projectId, numberId, contactId, 'CA' + String(i).padStart(32, '0'), i, address(i), 12, i % 2]);
  }
  return { ...t, projectId, scope, contactId, numberId, conversationId, messages };
}
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  a = await business(await tenant('alpha'), 1);
  sister = await business(a, 2);
  b = await business(await tenant('beta'), 3);
});
beforeEach(async () => {
  config.featureTogglePanel = config.crm.callRecordingPlayer = config.crm.voicemailBoxes = true;
  await q('DELETE FROM launch_workspace_flags WHERE workspace_id=? AND flag_key=?', [a.workspaceId, key]);
});
after(async () => { await app?.close(); await closePool(); });

async function toggle(enabled = false, expectedStatus = 303) {
  const res = await a.browser.post('/settings/feature-switches/workspace', {
    project: a.projectId, key, expected: enabled ? '0' : '1', enabled: enabled ? '1' : '0',
  });
  assert.equal(res.statusCode, expectedStatus);
}
const viewer = t => ({ manager: false, userId: t.userId });
async function playback(t) {
  const [report, contact, voicemail, messages] = await Promise.all([
    callReport(t.scope, { viewer: viewer(t) }),
    contactSessions(t.scope, t.contactId),
    voicemailBox(t.scope, { kind: 'user', userId: t.userId }),
    recordingsForMessages(t.scope, [...a.messages, ...b.messages, ...sister.messages], viewer(t)),
  ]);
  return { report, contact, voicemail, messages };
}
function hidden({ report, contact, voicemail, messages }) {
  assert.deepEqual([report.total, report.voicemails, contact.length, voicemail.length], [2, 1, 2, 1]);
  for (const row of [...report.calls, ...contact, ...voicemail]) {
    assert.equal(row.recording_url, '');
    assert.equal(row.media, undefined);
    assert.equal(row.recording_sec, 12);
  }
  assert.equal(messages.size, 0);
}
test('a workspace block hides carrier URLs, media and downloads in both projects without changing another workspace or stored audio details', async () => {
  await toggle();
  const [first, second, other] = await Promise.all([playback(a), playback(sister), playback(b)]);
  hidden(first);
  hidden(second);
  assert.equal(other.report.calls.filter(c => c.media).length, 2);
  assert.equal(other.contact[0].recording_url, address(31));
  assert.equal(other.voicemail[0].media.src, address(31) + '.mp3');
  assert.deepEqual([...other.messages.keys()].sort(), b.messages);
  assert.equal((await one('SELECT recording_url FROM crm_call_sessions WHERE workspace_id=? AND project_id=? AND message_id=?',
    [a.workspaceId, a.projectId, a.messages[0]])).recording_url, address(10));
  config.crm.callRecordingPlayer = false;
  await toggle(true, 409);
  hidden(await playback(a));
  config.crm.callRecordingPlayer = true;
  await toggle(true);
  assert.equal((await playback(sister)).messages.size, 2);
});

test('the Phone page and JSON report agree, with no raw URL in the disabled response', async () => {
  const path = '/crm/phone?tab=calls&project=' + a.projectId;
  const before = await a.browser.get(path);
  assert.equal(before.statusCode, 200);
  assert.match(before.body, /<audio controls/);
  await toggle();
  for (const url of [path, path + '&format=json', '/api/v1/phone/report?project=' + a.projectId]) {
    const res = await a.browser.get(url);
    assert.equal(res.statusCode, 200, url);
    assert.doesNotMatch(res.body, /api\.twilio\.com|<audio controls|the player loads one/);
    if (url.endsWith('format=json')) assert.equal(res.json().extra.laneC.player, false);
  }
});

test('conversation history stays readable when a workspace hides playback and downloads', async () => {
  const path = '/crm/conversations?project=' + a.projectId + '&c=' + a.conversationId;
  const visible = await a.browser.get(path);
  assert.equal(visible.statusCode, 200);
  assert.match(visible.body, /<audio[^>]*api\.twilio\.com/);
  await toggle();
  for (const suffix of ['', '&format=json']) {
    const res = await a.browser.get(path + suffix);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Incoming test call/);
    assert.doesNotMatch(res.body, /api\.twilio\.com/);
  }
});

test('the panel off ignores saved limits and the original server flag still controls the player', async () => {
  const baseline = await playback(a);
  assert.equal(baseline.messages.size, 2);
  await toggle();
  config.featureTogglePanel = false;
  assert.deepEqual(await playback(a), baseline);
  config.crm.callRecordingPlayer = false;
  const off = await playback(a);
  assert.ok(off.report.calls.every(c => !c.media && c.recording_url));
  assert.equal(off.contact[0].recording_url, address(11));
});

test('a different user cannot play another voicemail and a wrong-project number does not grant access', async () => {
  const stranger = { manager: false, userId: b.userId };
  const report = await callReport(a.scope, { viewer: stranger });
  assert.equal(report.calls.find(c => c.is_voicemail).recording_url, '');
  assert.equal((await recordingsForMessages(a.scope, a.messages, stranger)).size, 1);
  await q('UPDATE crm_call_sessions SET number_id=?,contact_id=? WHERE workspace_id=? AND project_id=? AND message_id=?',
    [sister.numberId, sister.contactId, a.workspaceId, a.projectId, a.messages[1]]);
  const row = (await callReport(a.scope, { viewer: viewer(a) })).calls.find(c => c.is_voicemail);
  assert.equal(row.label, null);
  assert.equal(row.contact_name, null);
  assert.equal(row.recording_url, '');
  assert.equal((await recordingsForMessages(a.scope, a.messages, viewer(a))).size, 1);
});
