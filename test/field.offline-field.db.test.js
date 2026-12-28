// G-18 offline field mode (flag OFFLINE_FIELD=1 for this process): money writes queued offline
// apply only on an exact job-revision base match; a stale or missing base becomes a persisted
// server-side conflict (never merged), resolvable keep-server / keep-device; notes append-merge
// with no base; the snapshot serves the device's read model + revisions. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); assert.equal(config.field.offlineField, true, 'OFFLINE_FIELD=1 must be set for this test process'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const replay = (payload) => b.request({ method: 'POST', url: `/field/offline/replay?project=${projectId}`, payload: JSON.stringify(payload), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  return { b, must, replay };
}
let tenantN = 0;
async function tenant() {
  tenantN += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${tenantN}@example.com`, password: 'longenough123', workspaceName: 'WS g18' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'g18.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
const costs = async (jobId) => Number((await one('SELECT COUNT(*) AS n FROM field_costs WHERE job_id=?', [jobId]))?.n || 0);
const revision = async (jobId) => Number((await one('SELECT revision FROM field_jobs WHERE id=?', [jobId])).revision);
const events = async (ws) => q('SELECT * FROM field_offline_sync_events WHERE workspace_id=? ORDER BY id', [ws]);

test('G-18: snapshot lists the job with its revision; a money write on the matching base applies and is logged', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'G18 Roof Co', address: '1 Test Way' });
  const snap = await t.b.get(`/field/offline/snapshot?project=${t.projectId}`);
  assert.equal(snap.statusCode, 200);
  const sj = snap.json().jobs.find(j => j.id === job.id);
  assert.ok(sj, 'job in snapshot'); assert.equal(sj.revision, await revision(job.id));

  const r = await t.replay({ idem_key: 'off-g18-money-ok1', tool: 'job', action: 'add-cost', project: String(t.projectId), base_revision: sj.revision, fields: { job_id: String(job.id), materials: '300' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await costs(job.id), 1, 'the offline money write landed exactly once');
  const ev = await events(t.workspaceId);
  assert.equal(ev.length, 1); assert.equal(ev[0].outcome, 'applied'); assert.equal(ev[0].rule, 'money_base_match'); assert.equal(ev[0].sync_class, 'money');
});

test('G-18: a stale-base money write is a persisted conflict, never applied; keep-server closes it without writing', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'G18 Roof Co', address: '2 Test Way' });
  const base = await revision(job.id);
  await q('UPDATE field_jobs SET revision = revision + 1 WHERE id=?', [job.id]); // the job changed while the device was offline
  const r = await t.replay({ idem_key: 'off-g18-money-stale', tool: 'job', action: 'add-cost', project: String(t.projectId), base_revision: base, fields: { job_id: String(job.id), materials: '450' } });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(r.json().error, 'offline_conflict'); assert.equal(r.json().rule, 'money_base_mismatch');
  assert.equal(await costs(job.id), 0, 'a conflicted money write never lands');
  const list = await t.b.get(`/field/offline/conflicts?project=${t.projectId}`);
  assert.equal(list.json().conflicts.length, 1);
  const conflict = list.json().conflicts[0];
  assert.equal(conflict.payload.materials, '450', 'the device payload is preserved for the owner');
  const res = await t.b.request({ method: 'POST', url: `/field/offline/conflicts/${conflict.id}/resolve?project=${t.projectId}`, payload: JSON.stringify({ resolution: 'keep_server' }), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await costs(job.id), 0);
  assert.equal((await t.b.get(`/field/offline/conflicts?project=${t.projectId}`)).json().conflicts.length, 0, 'resolved conflicts leave the inbox');
});

test('G-18: keep-device re-runs the preserved write once, only while the job has not moved again', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'G18 Roof Co', address: '3 Test Way' });
  const base = await revision(job.id);
  await q('UPDATE field_jobs SET revision = revision + 1 WHERE id=?', [job.id]);
  const r = await t.replay({ idem_key: 'off-g18-money-kd1', tool: 'job', action: 'add-cost', project: String(t.projectId), base_revision: base, fields: { job_id: String(job.id), materials: '125' } });
  assert.equal(r.statusCode, 409);
  const conflict = (await t.b.get(`/field/offline/conflicts?project=${t.projectId}`)).json().conflicts[0];
  const res = await t.b.request({ method: 'POST', url: `/field/offline/conflicts/${conflict.id}/resolve?project=${t.projectId}`, payload: JSON.stringify({ resolution: 'keep_device' }), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().applied, true);
  assert.equal(await costs(job.id), 1, 'the preserved write landed exactly once on resolve');
});

test('G-18: a money write with no base is a conflict (money_base_missing); a note with no base append-merges', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'G18 Roof Co', address: '4 Test Way' });
  const r = await t.replay({ idem_key: 'off-g18-money-nobase', tool: 'job', action: 'add-cost', project: String(t.projectId), fields: { job_id: String(job.id), materials: '10' } });
  assert.equal(r.statusCode, 409); assert.equal(r.json().rule, 'money_base_missing');
  assert.equal(await costs(job.id), 0);
  const n = await t.replay({ idem_key: 'off-g18-note-ok001', tool: 'job', action: 'add-note', project: String(t.projectId), fields: { job_id: String(job.id), said: 'Gate code in the lockbox' } });
  assert.equal(n.statusCode, 200, n.body);
  const ev = await events(t.workspaceId);
  const noteEv = ev.find(e => e.idem_key === 'off-g18-note-ok001');
  assert.equal(noteEv.outcome, 'applied'); assert.equal(noteEv.rule, 'append_merge');
});

test('G-18: conflicts are workspace-scoped — another workspace sees an empty inbox and cannot resolve', async () => {
  const t = await tenant();
  const other = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'G18 Roof Co', address: '5 Test Way' });
  const base = await revision(job.id);
  await q('UPDATE field_jobs SET revision = revision + 1 WHERE id=?', [job.id]);
  await t.replay({ idem_key: 'off-g18-iso-00001', tool: 'job', action: 'add-cost', project: String(t.projectId), base_revision: base, fields: { job_id: String(job.id), materials: '77' } });
  const conflict = (await t.b.get(`/field/offline/conflicts?project=${t.projectId}`)).json().conflicts[0];
  assert.equal((await other.b.get(`/field/offline/conflicts?project=${other.projectId}`)).json().conflicts.length, 0);
  const res = await other.b.request({ method: 'POST', url: `/field/offline/conflicts/${conflict.id}/resolve?project=${other.projectId}`, payload: JSON.stringify({ resolution: 'keep_server' }), headers: { 'content-type': 'application/json', accept: 'application/json' } });
  assert.equal(res.statusCode, 404);
  assert.equal((await t.b.get(`/field/offline/conflicts?project=${t.projectId}`)).json().conflicts.length, 1, 'still open for its owner');
});
