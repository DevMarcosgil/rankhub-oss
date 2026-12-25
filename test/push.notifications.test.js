// test/push.notifications.test.js — phone/browser push notifications (migration 127, src/crm/push.js,
// src/routes/push.js, public/push-sw.js). The web-push transport is swapped for a fake: no push service is ever called.
// Covers: subscribe/unsubscribe auth + CSRF + endpoint allow-list, VAPID keys generated once and persisted (sealed),
// one push per active device per notification, money masked for a Crew login, assigned-only jobs not pushed,
// 404/410 removes the device, the quiet switch, the /account panel, the service worker files, and the licence tree.
// Fixture names, emails and endpoints are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const notes = await import('../src/crm/notifications.js');
const push = await import('../src/crm/push.js');
const team = await import('../src/field/team.js');
const { unseal } = await import('../src/vault.js');
const jobs = await import('../src/jobs.js');

const root = path.resolve(import.meta.dirname, '..');
let app; let sent = []; let reply = () => ({ statusCode: 201 });
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { push.setPushTransport(null); notes.setNotificationMailer(null); await app?.close(); await closePool(); });
beforeEach(async () => {
  await resetTables(); push.resetPushKeyCache(); sent = []; reply = () => ({ statusCode: 201 });
  push.setPushTransport(async (sub, payload, opts) => { sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload), opts }); return reply(sub); });
  notes.setNotificationMailer(async () => ({ sent: true }), { configured: false });
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS push' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'push.example']);
  return who(workspaceId, userId, p.insertId);
}
function who(workspaceId, userId, projectId) {
  const cookie = `rh_session=${session(userId, workspaceId)}`;
  const b = createBrowser(app, { cookie });
  const json = (method, url, payload) => b.request({ method, url, payload, headers: { accept: 'application/json' } });
  return { workspaceId, userId, projectId, cookie, b, json, scope: { workspaceId, projectId, userId }, me: { workspaceId, userId } };
}
async function login(t, email, name) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  return who(t.workspaceId, r.insertId, t.projectId);
}
async function crewOf(t, email = 'crew@example.com') {
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const c = await login(t, email, 'Casey Crew');
  await team.setUserRole(t.scope, { user_id: c.userId, role_id: crewRole.id });
  return c;
}
// A browser-shaped subscription: a real P-256 public point and a 16-byte auth secret, on an allowed push host.
function fakeSub(n = 1, host = 'fcm.googleapis.com') {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint: `https://${host}/fcm/send/fake-${n}-${crypto.randomBytes(6).toString('hex')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}
const subscribe = (u, sub, label = 'Test phone') => u.json('POST', '/account/push/subscribe', { subscription: sub, label });
const pushJobs = async () => (await q("SELECT id, payload FROM jobs WHERE type='push/deliver' ORDER BY id")).map(j => ({ id: j.id, payload: typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload }));
async function deliverQueued() {
  const out = [];
  for (const j of await pushJobs()) out.push(await push.deliver(j.payload.notification_ids));
  return out;
}
async function twoJobs(t) {
  const mk = async (code) => (await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status) VALUES (?,?,?,?, 'Lead')", [t.workspaceId, t.projectId, code, `${code} Fake St`])).insertId;
  return { a: await mk('26-90-A'), b: await mk('26-91-B') };
}

test('subscribe / unsubscribe: signed-in session and CSRF required; endpoint must be a browser push service; own devices only', async () => {
  const t = await tenant();
  const sub = fakeSub(1);
  // No session: refused.
  const anon = await app.inject({ method: 'POST', url: '/account/push/subscribe', payload: { subscription: sub }, headers: { accept: 'application/json' } });
  assert.equal(anon.statusCode, 401);
  // Session but no CSRF token: refused, nothing stored.
  const noCsrf = await app.inject({ method: 'POST', url: '/account/push/subscribe', payload: { subscription: sub }, headers: { accept: 'application/json', cookie: t.cookie } });
  assert.equal(noCsrf.statusCode, 403); assert.equal(noCsrf.json().error, 'csrf_invalid');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM push_subscriptions')).n), 0);
  // A key-less GET for the public key needs a session too.
  assert.equal((await app.inject({ method: 'GET', url: '/account/push/key', headers: { accept: 'application/json' } })).statusCode, 401);
  // With session + CSRF: stored once; re-posting the same browser updates the row.
  const r = await subscribe(t, sub); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().subscribed, true);
  assert.equal((await subscribe(t, sub)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=?', [t.userId])).n), 1);
  // SSRF guard: anything that is not https on a known push host is refused.
  for (const endpoint of ['http://fcm.googleapis.com/fcm/send/x', 'https://169.254.169.254/latest', 'https://evil.example/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.example/x']) {
    const bad = await subscribe(t, { ...fakeSub(2), endpoint });
    assert.equal(bad.statusCode, 400, endpoint);
  }
  const badKey = await subscribe(t, { endpoint: fakeSub(3).endpoint, keys: { p256dh: 'short', auth: 'x' } });
  assert.equal(badKey.statusCode, 400);
  // Another user cannot remove this device by id; the owner can, by endpoint.
  const other = await login(t, 'other@example.com', 'Oscar Other');
  const id = r.json().id;
  const theirs = await other.json('POST', `/account/push/devices/${id}/remove`, {});
  assert.equal(theirs.json().removed, 0);
  const listOther = await other.json('GET', '/account/push/devices');
  assert.deepEqual(listOther.json().devices, [], 'devices are per user');
  const mine = await t.json('GET', '/account/push/devices');
  assert.equal(mine.json().devices.length, 1);
  assert.equal(mine.json().devices[0].label, 'Test phone');
  assert.equal(mine.json().devices[0].endpoint, undefined, 'the endpoint is never sent back to the page');
  const un = await t.json('POST', '/account/push/unsubscribe', { endpoint: sub.endpoint });
  assert.equal(un.json().removed, 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM push_subscriptions')).n), 0);
  // The same browser subscribed by someone else signing in moves to that user.
  await subscribe(t, sub); await subscribe(other, sub);
  assert.equal(Number((await one('SELECT user_id FROM push_subscriptions')).user_id), other.userId);
});

test('VAPID keys: generated on first use, persisted once (private key sealed), reused after a restart; web-push accepts them', async () => {
  assert.equal(await one('SELECT id FROM push_vapid'), null);
  const t = await tenant();
  const k1 = (await t.json('GET', '/account/push/key')).json().publicKey;
  assert.match(k1, /^[A-Za-z0-9_-]{87}$/, '65-byte uncompressed P-256 point, base64url');
  push.resetPushKeyCache(); // a new process
  const k2 = (await t.json('GET', '/account/push/key')).json().publicKey;
  assert.equal(k2, k1);
  const rows = await q('SELECT public_key, private_sealed FROM push_vapid');
  assert.equal(rows.length, 1);
  const keys = await push.vapidKeys();
  assert.ok(!rows[0].private_sealed.includes(keys.privateKey), 'the private key is stored sealed, never in clear');
  assert.equal(unseal(rows[0].private_sealed, 'push_vapid:1').privateKey, keys.privateKey);
  // Concurrent first use keeps exactly one pair.
  await q('DELETE FROM push_vapid'); push.resetPushKeyCache();
  const many = await Promise.all([1, 2, 3, 4].map(async () => { push.resetPushKeyCache(); return (await push.vapidKeys()).publicKey; }));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM push_vapid')).n), 1);
  const stored = (await one('SELECT public_key FROM push_vapid')).public_key;
  for (const k of many) assert.equal(k, stored);
  // The unmodified web-push package builds a signed, encrypted request from them (no network call).
  const webpush = (await import('web-push')).default;
  const k = await push.vapidKeys();
  const req = webpush.generateRequestDetails(fakeSub(9), JSON.stringify({ title: 'x' }), { vapidDetails: { subject: 'https://centraltree.example', publicKey: k.publicKey, privateKey: k.privateKey } });
  assert.match(req.headers.Authorization, /^vapid t=.+, k=/);
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(k.subject, 'http://localhost:3000', 'subject = config.appUrl');
});

test('a notification queues one push job and sends one push per active device; no device = no job', async () => {
  const t = await tenant();
  const lead = await login(t, 'lead@example.com', 'Lee Lead');
  await subscribe(lead, fakeSub(1)); await subscribe(lead, fakeSub(2, 'updates.push.services.mozilla.com'));
  const r = await notes.notify(t.scope, [lead.userId, t.userId], { kind: 'task_assigned', title: 'Task assigned: Inspect the flashing', body: 'Zinnia Zelda', url: `/crm/tasks?project=${t.projectId}` });
  assert.equal(r.notified, 2);
  const queued = await pushJobs();
  assert.equal(queued.length, 1, 'one job per notify() call');
  assert.equal(queued[0].payload.notification_ids.length, 2);
  const out = await deliverQueued();
  assert.equal(out[0].sent, 2, 'two devices of the one subscribed user');
  assert.equal(sent.length, 2);
  const nid = (await one('SELECT id FROM crm_notifications WHERE user_id=?', [lead.userId])).id;
  for (const s of sent) assert.deepEqual(s.payload, { title: 'Task assigned: Inspect the flashing', body: 'Zinnia Zelda', url: `/crm/notifications/${nid}/open`, tag: `rh-n-${nid}` });
  assert.ok(sent.every(s => s.opts.publicKey && s.opts.privateKey && s.opts.subject), 'VAPID details passed to the transport');
  assert.ok((await one('SELECT last_sent_at FROM push_subscriptions LIMIT 1')).last_sent_at);
  // Nobody with a device: no job at all.
  await q("DELETE FROM jobs WHERE type='push/deliver'");
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'Mentioned in a note' });
  assert.equal((await pushJobs()).length, 0);
  // Inside a transaction (db.after), the job is queued after commit; the queue runner sends it.
  const { tx } = await import('../src/crm/store.js');
  await tx(db => notes.notify(t.scope, [lead.userId], { kind: 'mention', title: 'Mentioned in the Job Log' }, { db }));
  assert.equal((await pushJobs()).length, 1);
  sent = [];
  const summary = await jobs.tick({ budgetMs: 5000 });
  assert.equal(summary.done, 1, JSON.stringify(summary));
  assert.equal(sent.length, 2);
  assert.equal(sent[0].payload.title, 'Mentioned in the Job Log');
  // An already-read notification is not pushed.
  sent = [];
  await notes.notify(t.scope, [lead.userId], { kind: 'mention', title: 'Read before the queue ran' });
  await q('UPDATE crm_notifications SET read_at=NOW() WHERE user_id=?', [lead.userId]);
  await deliverQueued();
  assert.ok(!sent.some(s => s.payload.title === 'Read before the queue ran'));
});

test('money: a Crew login (no money.view) gets every amount masked in the push; a lead with money.view sees it', async () => {
  const t = await tenant();
  const crew = await crewOf(t);
  await subscribe(crew, fakeSub(1)); await subscribe(t, fakeSub(2));
  await notes.notify(t.scope, [crew.userId, t.userId], { kind: 'mention', title: 'Bid option B: $1,500.00', body: 'Deposit $ 750 received' });
  await deliverQueued();
  const toCrew = sent.find(s => s.endpoint.includes('fake-1'));
  const toOwner = sent.find(s => s.endpoint.includes('fake-2'));
  assert.equal(toCrew.payload.title, 'Bid option B: $***');
  assert.equal(toCrew.payload.body, 'Deposit $*** received');
  assert.doesNotMatch(JSON.stringify(toCrew.payload), /1,500|750/);
  assert.equal(toOwner.payload.title, 'Bid option B: $1,500.00');
  // Masked again at send time even if a row was written unmasked (e.g. an older writer).
  const raw = await q('INSERT INTO crm_notifications (workspace_id, project_id, user_id, kind, title, body, url) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, crew.userId, 'report_alert', 'Revenue $9,999', 'now $9,999', '/field/report-builder']);
  const p = await push.payloadFor(await one('SELECT * FROM crm_notifications WHERE id=?', [raw.insertId]));
  assert.equal(p.title, 'Revenue $***'); assert.equal(p.body, 'now $***');
});

test('assigned-only: a Crew login gets pushes for its assigned job, never for a job it cannot see', async () => {
  const t = await tenant();
  const crew = await crewOf(t);
  const { a, b } = await twoJobs(t);
  await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id, role_label) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, a, crew.userId, 'crew']);
  assert.equal(await team.canSeeJob(crew.scope, a), true); assert.equal(await team.canSeeJob(crew.scope, b), false);
  await subscribe(crew, fakeSub(1));
  await notes.notify(t.scope, [crew.userId], { kind: 'job_status', title: '26-90-A: Lead → Sold', url: `/field/job?project=${t.projectId}&job=${a}` });
  await notes.notify(t.scope, [crew.userId], { kind: 'job_status', title: '26-91-B: Lead → Sold', url: `/field/job?project=${t.projectId}&job=${b}` });
  const out = await deliverQueued();
  assert.deepEqual(sent.map(s => s.payload.title), ['26-90-A: Lead → Sold']);
  assert.equal(out.reduce((n, o) => n + o.skipped, 0), 1, 'the unassigned job is skipped');
  assert.equal(push.linkedJobId(`/field/job?project=1&job=${b}&tab=log`), b);
  assert.equal(push.linkedJobId('/crm/tasks?job=5'), null, 'only field links name a job');
});

test('a 410 or 404 from the push service removes that device; other errors are recorded and the device kept', async () => {
  const t = await tenant();
  const gone = fakeSub(1), missing = fakeSub(2), flaky = fakeSub(3), fine = fakeSub(4);
  for (const s of [gone, missing, flaky, fine]) await subscribe(t, s);
  reply = (sub) => ({ statusCode: sub.endpoint === gone.endpoint ? 410 : sub.endpoint === missing.endpoint ? 404 : sub.endpoint === flaky.endpoint ? 500 : 201, error: 'push service said no' });
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'Hello' });
  const [out] = await deliverQueued();
  assert.deepEqual([out.sent, out.removed, out.failed], [1, 2, 1]);
  const left = await q('SELECT endpoint, failures, last_error FROM push_subscriptions ORDER BY id');
  assert.deepEqual(left.map(r => r.endpoint).sort(), [flaky.endpoint, fine.endpoint].sort());
  const f = left.find(r => r.endpoint === flaky.endpoint);
  assert.equal(f.failures, 1); assert.match(f.last_error, /^HTTP 500/);
  // A transport that throws is a failure, not a crash.
  push.setPushTransport(async () => { throw new Error('socket hang up'); });
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'Again' });
  const outs = await deliverQueued();
  assert.equal(outs.at(-1).failed, 2);
});

test('quiet switch: no pushes while quiet (the in-app row still appears); the test button still reaches the device', async () => {
  const t = await tenant();
  await subscribe(t, fakeSub(1));
  const on = await t.b.post('/account/push/quiet', { quiet: ['0', '1'] }); // the form posts hidden 0 then the checkbox
  assert.equal(on.statusCode, 303);
  assert.equal(await push.isQuiet(t.me), true);
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'While quiet' });
  await deliverQueued();
  assert.equal(sent.length, 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_notifications WHERE user_id=?', [t.userId])).n), 1);
  const test1 = await t.json('POST', '/account/push/test', {});
  assert.equal(test1.statusCode, 200); assert.deepEqual([test1.json().devices, test1.json().sent], [1, 1]);
  assert.equal(sent[0].payload.title, 'RankHub test notification');
  sent = [];
  assert.equal((await t.json('POST', '/account/push/quiet', { quiet: '0' })).json().quiet, false);
  await q("DELETE FROM jobs WHERE type='push/deliver'");
  await notes.notify(t.scope, [t.userId], { kind: 'mention', title: 'After quiet' });
  await deliverQueued();
  assert.deepEqual(sent.map(s => s.payload.title), ['After quiet']);
  // Quiet is per user: another user's switch does not silence this one.
  const other = await login(t, 'other@example.com', 'Oscar Other');
  await push.setQuiet(other.me, '1');
  assert.equal(await push.isQuiet(t.me), false);
});

test('/account shows the push panel and device list; the remove form works', async () => {
  const t = await tenant();
  await subscribe(t, fakeSub(1), 'Android Chrome');
  const page = await t.b.get('/account');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /id="push" data-push-panel/);
  assert.match(page.body, /Enable on this device/);
  assert.match(page.body, /Send a test notification/);
  assert.match(page.body, /Android Chrome/);
  assert.match(page.body, /<script src="\/static\/push-client\.js\?v=[^"]+" defer><\/script>/);
  assert.doesNotMatch(page.body, /fcm\.googleapis\.com/, 'the endpoint is not printed on the page');
  const id = (await one('SELECT id FROM push_subscriptions')).id;
  const rm = await t.b.post(`/account/push/devices/${id}/remove`, {});
  assert.equal(rm.statusCode, 303);
  assert.equal(await one('SELECT id FROM push_subscriptions'), null);
  const js = await app.inject({ method: 'GET', url: '/static/push-client.js' });
  assert.equal(js.statusCode, 200); assert.match(js.headers['content-type'], /javascript/);
  assert.match(js.body, /register\('\/static\/sw\.js' \+ \(ASSET_V \? '\?v=' \+ encodeURIComponent\(ASSET_V\) : ''\), \{ scope: '\/field\/' \}\)/);
  assert.match(js.body, /X-CSRF-Token/);
});

test('service worker: sw.js still serves as JavaScript for /field/ with the camera code, and imports the push handler', async () => {
  const sw = await app.inject({ method: 'GET', url: '/static/sw.js' });
  assert.equal(sw.statusCode, 200);
  assert.match(sw.headers['content-type'], /javascript/);
  assert.equal(sw.headers['service-worker-allowed'], '/field/');
  assert.match(sw.body, /importScripts\(vurl\('\/static\/camera-core\.js'\)\);\r?\nimportScripts\(vurl\('\/static\/push-sw\.js'\)\)/);
  for (const must of ["addEventListener('sync'", "addEventListener('fetch'", 'rh-field-shell-v4', 'rh-camera-flush']) assert.ok(sw.body.includes(must), must);
  const p = await app.inject({ method: 'GET', url: '/static/push-sw.js' });
  assert.equal(p.statusCode, 200); assert.match(p.headers['content-type'], /javascript/);
  assert.match(p.body, /addEventListener\('push'/); assert.match(p.body, /addEventListener\('notificationclick'/);
  assert.doesNotMatch(p.body, /addEventListener\('(fetch|sync|install|activate)'/, 'push-sw.js touches no camera/offline event');
  // The handler only opens same-origin paths.
  const ctx = { listeners: {} };
  const self = { addEventListener: (n, f) => { ctx.listeners[n] = f; }, location: { origin: 'https://app.example' }, registration: { showNotification: (title, o) => { ctx.shown = { title, o }; return Promise.resolve(); } }, clients: { matchAll: async () => [], openWindow: async (u) => { ctx.opened = u; } } };
  new Function('self', p.body)(self);
  let wait; ctx.listeners.push({ data: { json: () => ({ title: 'Hi', body: 'There', url: '//evil.example/x', tag: 'rh-n-1' }) }, waitUntil: (pr) => { wait = pr; } });
  await wait;
  assert.equal(ctx.shown.title, 'Hi'); assert.equal(ctx.shown.o.data.url, '/crm/notifications', 'protocol-relative link refused');
  ctx.listeners.notificationclick({ notification: { close() {}, data: { url: '/crm/notifications/5/open' } }, waitUntil: (pr) => { wait = pr; } });
  await wait;
  assert.equal(ctx.opened, '/crm/notifications/5/open');
});

test('web-push is an unmodified npm dependency: pinned 3.6.7, MPL-2.0, its tree permissive, listed in THIRD_PARTY_NOTICES.md, imported only by src/crm/push.js', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['web-push'], '3.6.7');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;
  assert.equal(lock['node_modules/web-push'].version, '3.6.7');
  assert.equal(lock['node_modules/web-push'].license, 'MPL-2.0');
  const PERMISSIVE = /^(MIT|ISC|BSD-2-Clause|BSD-3-Clause|Apache-2\.0)$/;
  const seen = new Set(); const walk = (k) => { if (seen.has(k)) return; seen.add(k); for (const n of Object.keys(lock[k].dependencies || {})) { const r = lock[`${k}/node_modules/${n}`] ? `${k}/node_modules/${n}` : `node_modules/${n}`; if (lock[r]) walk(r); } };
  walk('node_modules/web-push'); seen.delete('node_modules/web-push');
  for (const name of ['asn1.js', 'http_ece', 'https-proxy-agent', 'jws', 'minimist']) assert.ok(seen.has(`node_modules/${name}`), `${name} is a direct dependency of web-push`);
  for (const k of seen) assert.match(String(lock[k].license), PERMISSIVE, `${k}: ${lock[k].license}`);
  const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  assert.match(notices, /\| web-push \| 3\.6\.7 \| MPL-2\.0 \|/);
  for (const k of seen) assert.ok(notices.includes(`| ${k.replace(/^.*node_modules\//, '')} |`), `notice row for ${k}`);
  // Nothing from web-push is copied into our tree. CRM push and member web push import the package; no file carries its source.
  const walkDir = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walkDir(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = [...walkDir(path.join(root, 'src')), ...walkDir(path.join(root, 'public')), ...walkDir(path.join(root, 'bin'))].filter(f => /\.(c?js|mjs)$/.test(f));
  const importers = files.filter(f => /from 'web-push'|import\('web-push'\)|require\('web-push'\)/.test(fs.readFileSync(f, 'utf8'))).map(f => path.relative(root, f).replace(/\\/g, '/'));
  assert.deepEqual(importers.sort(), ['src/crm/push.js', 'src/memberships/push.js']);
  assert.deepEqual(files.filter(f => /generateRequestDetails|encryptionHelper|vapidHelper/.test(fs.readFileSync(f, 'utf8'))), []);
});
