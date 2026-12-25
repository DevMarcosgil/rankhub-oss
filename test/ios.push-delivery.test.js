// test/ios.push-delivery.test.js — the push/deliver job reaches iPhones over APNs with the SAME rules as Web Push:
// money masked for a role without money.view, assigned-only jobs skipped, quiet switch, a per-kind Phone switch,
// 410 removes the phone, no key = recorded error (web push still goes). The five iPhone-app kinds start OFF.
// Fake transports only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const notes = await import('../src/crm/notifications.js');
const push = await import('../src/crm/push.js');
const apns = await import('../src/integrations/apns.js');
const apnsCfg = await import('../src/integrations/apns-config.js');
const team = await import('../src/field/team.js');

let sent = []; let answer = () => ({ status: 200, reason: '' });
before(() => assert.ok(ok, 'test database must be available'));
after(async () => { apns.setApnsTransport(null); push.setPushTransport(null); notes.setNotificationMailer(null); await closePool(); });
beforeEach(async () => {
  await resetTables(); apnsCfg.resetApnsConfigCache(); apns.resetApnsJwtCache(); push.resetPushKeyCache(); sent = []; answer = () => ({ status: 200, reason: '' });
  apns.setApnsTransport(async (req) => { sent.push({ via: 'apns', token: req.path.split('/').pop(), body: JSON.parse(req.body) }); return answer(req); });
  push.setPushTransport(async (sub, payload) => { sent.push({ via: 'web', endpoint: sub.endpoint, body: JSON.parse(payload) }); return { statusCode: 201 }; });
  notes.setNotificationMailer(async () => ({ sent: true }), { configured: false });
});

const HEX = (n) => n.toString(16).padStart(2, '0').repeat(32);
const p8 = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
async function tenant({ key = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS deliver', plan: 'internal' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'deliver.example'])).insertId;
  if (key) await apnsCfg.saveApnsConfig({ kind: 'session', user: { id: userId, role: 'owner' }, workspace: { plan: 'internal' } }, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8: p8() });
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, me: { workspaceId, userId } };
}
async function crew(t) {
  await team.seedDefaultRoles(t.scope);
  const role = (await team.listRoles(t.scope)).find((r) => r.name === 'Crew');
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member'])).insertId;
  await team.setUserRole(t.scope, { user_id: id, role_id: role.id });
  return { userId: id, me: { workspaceId: t.workspaceId, userId: id } };
}
const deliverAll = async () => { const out = []; for (const j of await q("SELECT payload FROM jobs WHERE type='push/deliver' ORDER BY id")) out.push(await push.deliver((typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload).notification_ids)); return out; };

test('an app-only user gets a queued job and one APNs push with the open link', async () => {
  const t = await tenant();
  await push.registerAppDevice(t.me, { token: HEX(1) });
  await notes.notify(t.scope, [t.userId], { kind: 'task_assigned', title: 'Task assigned: call back', url: `/crm/tasks?project=${t.projectId}` });
  const [r] = await deliverAll();
  assert.equal(r.sent, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].via, 'apns');
  assert.equal(sent[0].token, HEX(1));
  assert.equal(sent[0].body.aps.alert.title, 'Task assigned: call back');
  assert.match(sent[0].body.url, /^\/crm\/notifications\/\d+\/open$/);
});

test('crew: money masked; a job outside the assignments is not pushed (Review Focus 3)', async () => {
  const t = await tenant();
  const c = await crew(t);
  await push.registerAppDevice(c.me, { token: HEX(2) });
  const jobB = (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Lead')", [t.workspaceId, t.projectId, '26-91-B', '91 Fake St'])).insertId;
  await notes.notify(t.scope, [c.userId], { kind: 'job_status', title: '26-90-A: price $12,400 approved', url: '' });
  await notes.notify(t.scope, [c.userId], { kind: 'job_status', title: '26-91-B moved', url: `/field/job?project=${t.projectId}&job=${jobB}` });
  await deliverAll();
  const titles = sent.filter((s) => s.via === 'apns').map((s) => s.body.aps.alert.title);
  assert.equal(titles.length, 1);
  assert.ok(!/12,400/.test(titles[0]), titles[0]);
});

test('Phone switch off for a kind: no web push, no APNs; the in-app row is still there', async () => {
  const t = await tenant();
  await push.registerAppDevice(t.me, { token: HEX(3) });
  const prefs = Object.fromEntries([['prefs_push', '1'], ...notes.NOTIFICATION_KINDS.flatMap((k) => [[`in_app_${k}`, '1'], [`push_${k}`, k === 'mention' ? '' : '1']])]);
  await notes.savePrefs(t.me, prefs);
  assert.equal((await notes.getPrefs(t.me)).find((p) => p.kind === 'mention').push, false);
  await notes.savePrefs(t.me, Object.fromEntries(notes.NOTIFICATION_KINDS.map((k) => [`in_app_${k}`, '1']))); // old two-column form
  assert.equal((await notes.getPrefs(t.me)).find((p) => p.kind === 'mention').push, false, 'an old-form save keeps Phone off');
  assert.equal((await notes.getPrefs(t.me)).find((p) => p.kind === 'task_due').push, true);
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'You were mentioned' });
  await deliverAll();
  assert.equal(sent.length, 0);
  assert.ok(await one("SELECT id FROM crm_notifications WHERE kind='mention' AND user_id=?", [t.userId]));
});

test('the five iPhone-app kinds are off by default: no bell row, no push, until a person turns them on', async () => {
  const t = await tenant();
  await push.registerAppDevice(t.me, { token: HEX(6) });
  const kinds = ['lead_new', 'job_assigned', 'bid_won', 'photo_recap', 'rank_score'];
  const prefs = await notes.getPrefs(t.me);
  for (const k of kinds) { const p = prefs.find((x) => x.kind === k); assert.deepEqual([p.in_app, p.email, p.push], [false, false, false], k); }
  for (const k of ['mention', 'task_due', 'job_status']) assert.equal(prefs.find((x) => x.kind === k).push, true, k);
  for (const k of kinds) await notes.notify(t.scope, [t.userId], { kind: k, title: `Default off ${k}` });
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE user_id=?", [t.userId])).n, 0);
  assert.deepEqual(await deliverAll(), []);
  assert.equal(sent.length, 0);
  // Bell on but Phone untouched: still no push. Phone ticked too: it goes.
  await notes.savePrefs(t.me, { in_app_bid_won: '1' });
  await notes.notify(t.scope, [t.userId], { kind: 'bid_won', title: 'Bid won (bell only)' });
  await deliverAll();
  assert.equal(sent.length, 0);
  await q("DELETE FROM jobs WHERE type='push/deliver'");
  await notes.savePrefs(t.me, { prefs_push: '1', in_app_bid_won: '1', push_bid_won: '1' });
  await notes.notify(t.scope, [t.userId], { kind: 'bid_won', title: 'Bid won (phone on)' });
  await deliverAll();
  assert.equal(sent.filter((s) => s.via === 'apns').length, 1);
});

test('quiet switch, 410 removal, other failures recorded', async () => {
  const t = await tenant();
  await push.registerAppDevice(t.me, { token: HEX(4) });
  await push.setQuiet(t.me, '1');
  await notes.notify(t.scope, [t.userId], { kind: 'task_due', title: 'Due' });
  await deliverAll();
  assert.equal(sent.length, 0);
  await push.setQuiet(t.me, '0'); await q("DELETE FROM jobs WHERE type='push/deliver'");
  answer = () => ({ status: 500, reason: 'InternalServerError' });
  await notes.notify(t.scope, [t.userId], { kind: 'task_due', title: 'Due 2' });
  await deliverAll();
  const row = await one('SELECT failures, last_error FROM push_devices WHERE token = ?', [HEX(4)]);
  assert.equal(Number(row.failures), 1); assert.match(row.last_error, /APNs 500 InternalServerError/);
  await q("DELETE FROM jobs WHERE type='push/deliver'");
  answer = () => ({ status: 410, reason: 'Unregistered' });
  await notes.notify(t.scope, [t.userId], { kind: 'task_due', title: 'Due 3' });
  await deliverAll();
  assert.equal(await one('SELECT id FROM push_devices WHERE token = ?', [HEX(4)]), null);
});

test('no APNs key yet: the phone records why, Web Push still goes; sendTest reaches the phone', async () => {
  const t = await tenant({ key: false });
  await push.registerAppDevice(t.me, { token: HEX(5) });
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  await push.subscribe(t.me, { endpoint: 'https://fcm.googleapis.com/fcm/send/fake-1', keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  await notes.notify(t.scope, [t.userId], { kind: 'task_due', title: 'Due' });
  await deliverAll();
  assert.deepEqual(sent.map((s) => s.via), ['web']);
  assert.match((await one('SELECT last_error FROM push_devices WHERE token = ?', [HEX(5)])).last_error, /APNs key not set/);
  await apnsCfg.saveApnsConfig({ kind: 'session', user: { id: t.userId, role: 'owner' }, workspace: { plan: 'internal' } }, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8: p8() });
  sent = [];
  const r = await push.sendTest(t.me);
  assert.ok(sent.some((s) => s.via === 'apns' && s.token === HEX(5)));
  assert.equal(r.devices, 2);
});
