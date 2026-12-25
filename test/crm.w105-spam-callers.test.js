// test/crm.w105-spam-callers.test.js — GHL-D-A6-110 (W10.5): mark a caller as spam from the phone call log; a marked number's next
// inbound call is rejected and recorded. Off unless CRM_SPAM_CALLERS=1 (config.crm.spamCallers). Owner or admin only; API keys are
// never admin. Refuses the project's own numbers, staff phones and contact numbers (owner override with a second tick). The inbound
// check fails open. Numbers are fictional (555) and names are example.com fixtures. Run on the lab, never on the laptop.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const { R14_TOOLS, MCP_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const spam = await import('../src/crm/phone/spam.js');
const { inboundVoice } = await import('../src/crm/phone/calls.js');

const PEER = '+15555550100';
const SID = 'CA' + 'a'.repeat(32);
const CONFIRM = { confirm: '1' };
let app;
const flagWas = config.crm.spamCallers;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.spamCallers = flagWas; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); config.crm.spamCallers = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let n = 0;
async function user(workspaceId, role) {
  n += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}${n}-105s@example.com`, role, hashPassword('longenough123'), role]);
  return Number(r.insertId);
}
async function tenant() {
  n += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w105s${n}@example.com`, password: 'longenough123', workspaceName: `WS spam ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w105s-${n}.example`]);
  const projectId = Number(p.insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const mb = createBrowser(app, { cookie: `rh_session=${session(await user(workspaceId, 'member'), workspaceId)}` });
  const vb = createBrowser(app, { cookie: `rh_session=${session(await user(workspaceId, 'viewer'), workspaceId)}` });
  return { workspaceId, projectId, userId, scope: { workspaceId, projectId, userId }, b, mb, vb };
}
const url = (t) => `/crm/phone?format=json&project=${t.projectId}`;
const page = (t, extra = '') => `/crm/phone?project=${t.projectId}&tab=calls${extra}`;
async function numberRow(t, e164 = '+15555550199', forwardTo = '') {
  await q('INSERT IGNORE INTO crm_phone_switches (workspace_id, voice_live, sms_live, whatsapp_live) VALUES (?,1,0,0)', [t.workspaceId]);
  const num = await q('INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, provider, token, route, forward_to) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, e164, 'Main', 'twilio', 'a'.repeat(32), 'voicemail', forwardTo]);
  return one('SELECT * FROM crm_phone_numbers WHERE id=?', [num.insertId]);
}

test('the flag defaults off: nothing is marked, and the Calls tab never queries the mark table (it may not exist)', async () => {
  config.crm.spamCallers = false;
  const t = await tenant();
  const r = await t.b.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, PEER), false);
  // Migration 402 absent: the table is renamed away for this check, then restored.
  await q('RENAME TABLE crm_spam_numbers TO crm_spam_numbers_hidden');
  try {
    const p = await t.b.get(page(t));
    assert.equal(p.statusCode, 200, p.body.slice(0, 300));
    assert.doesNotMatch(p.body, /Mark as spam|Rejected as spam/, 'no caller-marking UI while the flag is off');
  } finally {
    await q('RENAME TABLE crm_spam_numbers_hidden TO crm_spam_numbers');
  }
});

test('the mark needs the confirm box; an owner marks, a member and a viewer are refused with 403; the mark can be cleared', async () => {
  const t = await tenant();
  assert.equal((await t.b.post(url(t), { action: 'mark-spam', peer: PEER })).statusCode, 400, 'no confirm tick, nothing marked');
  assert.equal((await t.mb.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM })).statusCode, 403, 'a member cannot mark');
  assert.equal((await t.vb.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM })).statusCode, 403, 'a viewer cannot mark');
  assert.equal((await t.b.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM })).statusCode, 200, 'the owner can');
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, PEER), true);
  assert.equal((await t.mb.post(url(t), { action: 'unmark-spam', peer: PEER })).statusCode, 403, 'a member cannot clear it');
  assert.equal((await t.b.post(url(t), { action: 'unmark-spam', peer: PEER })).statusCode, 200);
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, PEER), false);
});

test('API keys are never admin: a write key is refused; the MCP tool for marking does not exist', async () => {
  const t = await tenant();
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'write key minted');
  const res = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/phone', headers: { authorization: `Bearer ${key}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'mark-spam', peer: PEER, ...CONFIRM } });
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, PEER), false);
  assert.equal(R14_TOOLS.crm_spam_mark, undefined, 'no MCP tool marks a caller');
  assert.equal(MCP_TOOLS.some(x => x.name === 'crm_spam_mark'), false);
});

test('refuses the project own numbers (tracking, pool, forward-to), a staff phone, and a contact number without the owner second tick', async () => {
  const t = await tenant();
  await numberRow(t, '+15555550199', '+15555550188');
  await q("INSERT INTO crm_number_pools (workspace_id, project_id, name) VALUES (?,?,'Pool A')", [t.workspaceId, t.projectId]);
  await q("INSERT INTO crm_phone_numbers (workspace_id, project_id, e164, label, provider, token, route, pool_id) VALUES (?,?,?,?,?,?,?,(SELECT id FROM crm_number_pools WHERE workspace_id=? AND name='Pool A'))",
    [t.workspaceId, t.projectId, '+15555550177', 'Pool', 'twilio', 'b'.repeat(32), 'voicemail', t.workspaceId]);
  const own = await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550199', ...CONFIRM });
  assert.equal(own.statusCode, 409); assert.match(JSON.parse(own.body).error, /own phone numbers/);
  assert.equal((await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550188', ...CONFIRM })).statusCode, 409, 'forward-to');
  assert.equal((await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550177', ...CONFIRM })).statusCode, 409, 'pool number');
  const staffId = await user(t.workspaceId, 'member');
  await q('INSERT INTO user_profiles (workspace_id, user_id, phone) VALUES (?,?,?)', [t.workspaceId, staffId, '(555) 555-0166']);
  const staff = await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550166', ...CONFIRM });
  assert.equal(staff.statusCode, 409); assert.match(JSON.parse(staff.body).error, /staff member/);
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?,?,?,?)", [t.workspaceId, t.projectId, 'Dana Example', '+1 555-555-0155']);
  const contactNo = await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550155', ...CONFIRM });
  assert.equal(contactNo.statusCode, 409); assert.match(JSON.parse(contactNo.body).error, /Dana Example/);
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, '+15555550155'), false, 'refused numbers are not stored');
  const override = await t.b.post(url(t), { action: 'mark-spam', peer: '+15555550155', ...CONFIRM, contact_override: '1' });
  assert.equal(override.statusCode, 200, override.body);
  assert.equal(await spam.isSpamPeer(t.workspaceId, t.projectId, '+15555550155'), true, 'the owner second tick marks it');
});

test('another workspace and another project do not see or are not affected by the mark', async () => {
  const a = await tenant(); const b = await tenant();
  await a.b.post(url(a), { action: 'mark-spam', peer: PEER, ...CONFIRM });
  assert.equal(await spam.isSpamPeer(b.workspaceId, b.projectId, PEER), false, 'another workspace');
  const other = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'w105s-second.example']);
  assert.equal(await spam.isSpamPeer(a.workspaceId, Number(other.insertId), PEER), false, 'another project of the same workspace');
  await b.b.post(url(b), { action: 'unmark-spam', peer: PEER });
  assert.equal(await spam.isSpamPeer(a.workspaceId, a.projectId, PEER), true, 'another workspace cannot clear it');
});

test('an inbound call from a marked number is rejected and recorded; an unmarked caller is not; the record shows with Unmark', async () => {
  const t = await tenant();
  const number = await numberRow(t);
  await t.b.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM });
  const blocked = await inboundVoice(number, { CallSid: SID, From: PEER });
  assert.match(blocked.twiml, /<Reject\/>/, 'marked caller is rejected');
  const rec = await one("SELECT status, peer, direction FROM crm_call_sessions WHERE workspace_id=? AND provider_call_sid=?", [t.workspaceId, SID]);
  assert.equal(rec.status, 'rejected_spam'); assert.equal(rec.peer, PEER); assert.equal(rec.direction, 'inbound');
  const passed = await inboundVoice(number, { CallSid: 'CA' + 'b'.repeat(32), From: '+15555550123' });
  assert.doesNotMatch(passed.twiml, /<Reject\/>/, 'an unmarked caller is not rejected');
  const p = await t.b.get(page(t));
  assert.equal(p.statusCode, 200, p.body.slice(0, 300));
  assert.match(p.body, /Rejected as spam/); assert.match(p.body, /Unmark/);
  assert.match(p.body, new RegExp(PEER.replace('+', '\\+')));
});

test('fails open: a throwing mark check lets the call through, and a missing table lets it through too', async () => {
  const t = await tenant();
  const scope = t.scope;
  const boom = async () => { const e = new Error('connection reset'); e.code = 'ECONNRESET'; throw e; };
  assert.equal(await spam.inboundRejects(scope, PEER, boom), false, 'a throwing lookup answers false, the call goes on');
  await t.b.post(url(t), { action: 'mark-spam', peer: PEER, ...CONFIRM });
  assert.equal(await spam.inboundRejects(scope, PEER), true, 'and a real mark still rejects');
  const number = await numberRow(t, '+15555550199');
  await q('RENAME TABLE crm_spam_numbers TO crm_spam_numbers_hidden');
  try {
    const r = await inboundVoice(number, { CallSid: 'CA' + 'c'.repeat(32), From: PEER });
    assert.doesNotMatch(r.twiml, /<Reject\/>/, 'missing table: the call is not rejected');
    assert.doesNotMatch(r.twiml, /something went wrong/i);
    assert.equal(r.status, 200);
  } finally {
    await q('RENAME TABLE crm_spam_numbers_hidden TO crm_spam_numbers');
  }
});

test('the Calls tab marks by a two-step tick, not a bare window.confirm, and the page checks marks only for its own callers', async () => {
  const t = await tenant();
  const number = await numberRow(t);
  await inboundVoice(number, { CallSid: SID, From: '+15555550123' });
  const p = await t.b.get(page(t));
  assert.equal(p.statusCode, 200);
  assert.doesNotMatch(p.body, /window\.confirm\(/, 'no bare confirm on the mark button');
  assert.match(p.body, /name="confirm" value="1"/, 'the two-step tick is there');
  assert.match(p.body, /Mark as spam/);
  // Lookup is per page: many marks elsewhere do not change the answer for the callers on this page.
  for (let i = 0; i < 210; i += 1) await q('INSERT INTO crm_spam_numbers (workspace_id, project_id, e164) VALUES (?,?,?)', [t.workspaceId, t.projectId, `+1666${String(1000000 + i)}`]);
  await q('INSERT INTO crm_spam_numbers (workspace_id, project_id, e164) VALUES (?,?,?)', [t.workspaceId, t.projectId, '+16669999999']);
  const set = await spam.markedAmong(t.scope, ['+15555550123', '+16669999999']);
  assert.deepEqual([...set].sort(), ['+16669999999'], 'the 211th mark is found, the unmarked caller is not');
  assert.equal(typeof spam.listSpam, 'undefined', 'the capped list is gone');
});
