// test/r12-jobs.offline.test.js — round 12 track 2, BQ-21: offline writes beyond the camera. public/offline-queue.js runs
// in a vm sandbox with a fake fetch that goes to the real app: five writes queued while "offline" (no fetch at all) are
// replayed once on reconnect and the server creates each exactly once; sending the same keys again writes nothing; a
// refused write (permission, a job the login may not see) is kept with the server's message; a network failure keeps
// the rest pending. Also: the service worker keeps the camera queue, Background Sync and push lines and gains only the
// replay hook. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/offline-queue.js'), 'utf8');
const sandbox = { crypto: webcrypto, Math, Date, String, Number, Object, Array, JSON, Promise, Error, URLSearchParams };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const Off = sandbox.RankHubOffline;

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  // The page's fetch, pointed at the app (the browser helper adds the session cookie and the CSRF header).
  const calls = [];
  let down = false;
  const fetch = async (url, opts) => {
    calls.push(url);
    if (down) throw new Error('network down');
    const r = await b.request({ method: opts.method, url, payload: opts.body, headers: { 'content-type': 'application/json', accept: 'application/json' } });
    return { status: r.statusCode, json: async () => JSON.parse(r.body || '{}') };
  };
  return { b, must, fetch, calls, setDown: v => { down = v; } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS offline' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'offline.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}
const plain = v => JSON.parse(JSON.stringify(v));
const counts = async jobId => ({
  notes: Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND kind='note'", [jobId])).n),
  tasks: Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE job_id=?', [jobId])).n),
  done: Number((await one('SELECT COALESCE(SUM(i.done),0) AS n FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id WHERE c.job_id=?', [jobId])).n),
  status: (await one('SELECT status FROM field_jobs WHERE id=?', [jobId])).status,
});

test('BQ-21: five offline writes replay once on reconnect, each created exactly once; the same keys again write nothing', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Olive Offline', address: '9 Fake St' });
  const list = await t.must('job', { action: 'add-checklist', job_id: job.id, name: 'Walk', items: 'Sweep\nHaul' });
  const item = await one('SELECT id FROM field_checklist_items WHERE checklist_id=? ORDER BY position LIMIT 1', [list.id]);
  const pid = String(t.projectId);
  const queue = Off.createQueue({ store: Off.memoryStore(), fetch: t.fetch, csrf: '' });

  // Offline: five form posts become five queued entries; nothing is sent.
  const forms = [
    ['job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Offline note one', tab: 'log', _csrf: 'x' }],
    ['job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Offline note two' }],
    ['job', { project: pid, action: 'toggle-item', job_id: String(job.id), item_id: String(item.id), done: '1' }],
    ['board', { project: pid, action: 'move', job_id: String(job.id), status: 'Sold', expected_status: (await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status }],
    ['job', { project: pid, action: 'add-task', job_id: String(job.id), title: 'Offline task' }],
  ];
  for (const [tool, f] of forms) await queue.add(tool, f);
  assert.throws(() => Off.entryOf('job', { action: 'add-cost', job_id: '1' }), /cannot be saved offline/, 'money writes are not queued');
  assert.equal(t.calls.length, 0);
  assert.equal(await queue.pending(String(job.id)), 5);
  const before = await counts(job.id);
  const entries = plain(await queue.list());
  assert.ok(entries.every(e => /^off-[A-Za-z0-9_-]{8,60}$/.test(e.idem_key) && !('_csrf' in e.fields)));
  assert.equal(new Set(entries.map(e => e.idem_key)).size, 5);

  // Reconnect: an 'online' event and a Background Sync message at once share one run.
  const [a, b2] = await Promise.all([queue.replay(), queue.replay()]);
  assert.equal(a, b2, 'one replay run');
  assert.deepEqual([a.sent, a.refused.length, a.left], [5, 0, 0], JSON.stringify(plain(a.refused).map(r => [r.action, r.message])));
  assert.equal(t.calls.length, 5);
  assert.equal(await queue.pending(), 0);
  const afterOne = await counts(job.id);
  assert.deepEqual({ ...afterOne }, { notes: before.notes + 2, tasks: before.tasks + 1, done: before.done + 1, status: 'Sold' });

  // The same five keys sent again (a replay that went out twice): all answer replayed, nothing new is written.
  const store2 = Off.memoryStore();
  for (const e of entries) await store2.put(e);
  const again = await Off.createQueue({ store: store2, fetch: t.fetch, csrf: '' }).replay();
  assert.equal(again.sent, 5); assert.equal(again.replayed, 5);
  assert.deepEqual(await counts(job.id), afterOne);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_idempotency WHERE idem_key LIKE 'off-%'")).n), 5);
});

test('BQ-21: a refused replay keeps its server message (permission, unassigned job); a network failure keeps the rest pending', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Rex Refused', address: '8 Fake St' });
  const pid = String(t.projectId);

  const viewer = await member(t, 'viewer@example.com', ['jobs.view']);
  const vq = Off.createQueue({ store: Off.memoryStore(), fetch: viewer.fetch, csrf: '' });
  await vq.add('job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Viewer note' });
  const r1 = await vq.replay();
  assert.equal(r1.sent, 0); assert.equal(r1.refused.length, 1);
  assert.match(r1.refused[0].message, /jobs\.edit|permission/i);
  const kept = plain(await vq.refused());
  assert.equal(kept.length, 1, 'kept for the user, never dropped');
  assert.equal(kept[0].status, 'refused');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_idempotency WHERE idem_key LIKE 'off-%'")).n), 0, 'the claim is released on a refusal');
  assert.equal((await vq.replay()).sent, 0, 'a refused entry is not resent by itself');
  await vq.dismiss(kept[0].idem_key);
  assert.equal((await vq.refused()).length, 0);

  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  const cq = Off.createQueue({ store: Off.memoryStore(), fetch: crew.fetch, csrf: '' });
  await cq.add('job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Crew note' });
  const r2 = await cq.replay();
  assert.equal(r2.refused.length, 1);
  assert.match(r2.refused[0].message, /not found/i);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND kind='note'", [job.id])).n), 0);

  // Network down: the first send fails, everything stays pending, nothing is written; back up, it all goes.
  const oq = Off.createQueue({ store: Off.memoryStore(), fetch: t.fetch, csrf: '' });
  await oq.add('job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Later one' });
  await oq.add('job', { project: pid, action: 'add-note', job_id: String(job.id), said: 'Later two' });
  t.setDown(true);
  const r3 = await oq.replay();
  assert.equal(r3.sent, 0); assert.equal(r3.left, 2);
  assert.equal(await oq.pending(), 2);
  t.setDown(false);
  assert.equal((await oq.replay()).sent, 2);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE job_id=? AND kind='note'", [job.id])).n), 2);

  // The endpoint refuses what the queue never sends: unknown actions, no key, no session.
  const bad = await t.b.request({ method: 'POST', url: '/field/offline/replay', payload: JSON.stringify({ idem_key: 'off-abcdefgh1', tool: 'job', action: 'add-cost', fields: { job_id: String(job.id) } }), headers: { 'content-type': 'application/json' } });
  assert.equal(bad.statusCode, 400);
  const nokey = await t.b.request({ method: 'POST', url: '/field/offline/replay', payload: JSON.stringify({ tool: 'job', action: 'add-note', fields: { job_id: String(job.id), said: 'x' } }), headers: { 'content-type': 'application/json' } });
  assert.equal(nokey.statusCode, 400);
  const anon = await app.inject({ method: 'POST', url: '/field/offline/replay', payload: '{}', headers: { 'content-type': 'application/json', accept: 'application/json' } });
  assert.ok([401, 403].includes(anon.statusCode));
});

test('BQ-21: the service worker keeps the camera cache, Background Sync and push lines; the job page and board load the queue', () => {
  const sw = fs.readFileSync(path.resolve(import.meta.dirname, '../public/sw.js'), 'utf8');
  assert.match(sw, /importScripts\(vurl\('\/static\/camera-core\.js'\)\);/);
  assert.match(sw, /importScripts\(vurl\('\/static\/push-sw\.js'\)\);/);
  assert.match(sw, /var CACHE = 'rh-field-shell-v4' \+ \(V \? '-' \+ V : ''\);/); // v4 + the deploy version (fix-static-cachebust): one cache per deploy
  assert.match(sw, /e\.tag !== 'rh-camera-flush'/);
  assert.match(sw, /e\.tag !== 'rh-offline-replay'/);
  const reg = fs.readFileSync(path.resolve(import.meta.dirname, '../public/sw-register.js'), 'utf8');
  assert.match(reg, /\/static\/offline-queue\.js/);
  assert.equal(Off.classify(200), 'done');
  assert.equal(Off.classify(403, { error: 'csrf_invalid' }), 'retry');
  assert.equal(Off.classify(423), 'refused');
  assert.equal(Off.classify(503), 'retry');
  assert.ok(Off.queueable('job', 'start-timer') && Off.queueable('job', 'stop-timer') && Off.queueable('job', 'complete-task') && Off.queueable('job', 'set-value'));
});
