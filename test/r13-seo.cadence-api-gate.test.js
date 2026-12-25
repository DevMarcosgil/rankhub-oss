// r13-seo review blocker: changing a report's email cadence/recipient through POST /api/v1/tools/reports/schedules
// is a publish (it emails the report outside RankHub on a schedule). It needs the publish permission (role + key
// scope) and "confirm": true, the same as the API action route. Before the fix a member's run-scope key set a
// daily send to any outside address.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, member } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const api = (key, body) => app.inject({ method: 'POST', url: '/api/v1/tools/reports/schedules', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
const state = async (id) => ({ ...(await one('SELECT schedule, recipient FROM reports WHERE id = ?', [id])), jobs: Number((await one('SELECT COUNT(*) AS n FROM jobs WHERE type = "report_email"')).n) });
const untouched = { schedule: 'none', recipient: null, jobs: 0 };

test('cadence via the tools API: member key, run-only key and missing confirm are refused; publish + confirm saves', async () => {
  const t = await tenant(app, 'gate@example.com');
  const rep = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule) VALUES (?, ?, "R", "[]", ?, "none")', [t.workspaceId, t.projectId, 'g'.repeat(32)]);
  const id = rep.insertId;
  const change = { project: t.projectId, run: true, action: 'cadence', report_id: id, schedule: 'daily', recipient: 'x@evil.example' };

  // A member (no publish in the role) with a read+run key, even when the key also lists publish.
  const m = await member(app, t, 'gate-m@example.com', 'member');
  const mRun = (await createKey({ workspaceId: t.workspaceId, userId: m.userId, scopes: ['read', 'run'] })).raw;
  let r = await api(mRun, change);
  assert.equal(r.statusCode, 403, r.body);
  assert.deepEqual(await state(id), untouched);
  const mPub = (await createKey({ workspaceId: t.workspaceId, userId: m.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  r = await api(mPub, { ...change, confirm: true });
  assert.equal(r.statusCode, 403, r.body);
  assert.deepEqual(await state(id), untouched);

  // The owner's key without the publish scope.
  const oRun = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write'] })).raw;
  r = await api(oRun, { ...change, confirm: true });
  assert.equal(r.statusCode, 403, r.body);
  assert.deepEqual(await state(id), untouched);
  // The action tucked into params is classified the same way.
  r = await api(oRun, { project: t.projectId, run: true, confirm: true, params: { action: 'cadence', report_id: id, schedule: 'daily', recipient: 'x@evil.example' } });
  assert.equal(r.statusCode, 403, r.body);
  assert.deepEqual(await state(id), untouched);

  // The same tool reached through the report catalog (classified as a run) is refused by the handler re-check.
  r = await app.inject({ method: 'POST', url: '/api/v1/catalog/reports/schedules/execute', headers: { authorization: `Bearer ${mRun}`, 'content-type': 'application/json' }, payload: JSON.stringify({ ...change, confirm: true }) });
  assert.match(String(r.body), /needs the publish permission/, r.body);
  assert.deepEqual(await state(id), untouched);

  // The owner's publish key without confirm: 409 confirm_required, nothing changes.
  const oPub = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'publish'] })).raw;
  r = await api(oPub, change);
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(JSON.parse(r.body).error, 'confirm_required');
  assert.deepEqual(await state(id), untouched);

  // Publish scope + confirm: saved and queued.
  r = await api(oPub, { ...change, recipient: 'owner@example.com', confirm: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.match(JSON.parse(r.body).flash, /scheduled daily/);
  assert.deepEqual(await state(id), { schedule: 'daily', recipient: 'owner@example.com', jobs: 1 });

  // Reading the schedules with a run key (no cadence action) still works.
  r = await api(oRun, { project: t.projectId, run: true });
  assert.equal(r.statusCode, 200, r.body);
});

test('legacy browser routes: a member cannot change a cadence; the older schedule route keeps daily/monthly', async () => {
  const t = await tenant(app, 'legacy@example.com');
  const rep = await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token, schedule) VALUES (?, ?, "R", "[]", ?, "none")', [t.workspaceId, t.projectId, 'h'.repeat(32)]);
  const id = rep.insertId;
  const m = await member(app, t, 'legacy-m@example.com', 'member');
  const r = await m.b.post(`/x/reports/${id}/cadence`, { schedule: 'weekly', recipient: 'x@evil.example' });
  assert.equal(r.statusCode, 403, `member on /x/reports/:id/cadence got ${r.statusCode}`);
  assert.deepEqual(await state(id), untouched);
  // The owner's older /x/reports/:id/schedule route keeps a daily cadence instead of resetting it to none.
  const o = await t.b.post(`/x/reports/${id}/schedule`, { schedule: 'daily', recipient: 'owner@example.com' });
  assert.equal(o.statusCode, 302, o.body);
  assert.deepEqual(await state(id), { schedule: 'daily', recipient: 'owner@example.com', jobs: 1 });
  const job = await one('SELECT run_after FROM jobs WHERE type = "report_email"');
  const ahead = new Date(job.run_after).getTime() - Date.now();
  assert.ok(ahead > 23 * 3600000 && ahead < 25 * 3600000, `next send about a day out (${ahead} ms)`);
  await t.b.post(`/x/reports/${id}/schedule`, { schedule: 'none' });
  assert.deepEqual(await state(id), untouched);
});
