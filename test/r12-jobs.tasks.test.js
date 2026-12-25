// test/r12-jobs.tasks.test.js — round 12 track 2, BQ-24: "Add task" on the photo page pins a job task to the photo
// (crm_tasks.photo_id, migration 129). The task shows on the job's Tasks tab with a photo link, on the photo page and in
// /crm/tasks; the assignee gets the jn107 task_assigned notification; an assigned-only login can neither see it nor pin
// one to a photo of a job it is not on. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const act = (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, act, must };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS tasks' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'tasks.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
const photoOn = async (t, jobId) => (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, taken_at) VALUES (?,?,?,?,?,?,NOW())',
  [t.workspaceId, t.projectId, jobId, crypto.randomUUID(), 'during', t.userId])).insertId;
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}

test('BQ-24: Add task on the photo page pins it to the photo; it shows on the job, the photo page and /crm/tasks; the assignee is notified', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Pia Pinned', address: '2 Fake St' });
  const photoId = await photoOn(t, job.id);
  const helper = await member(t, 'helper@example.com', ['jobs.view']);

  const r = await t.act('photo', { action: 'add-task', id: photoId, title: 'Reseal this flashing', assignee_id: helper.id, due_date: '2026-10-20' });
  assert.equal(r.statusCode, 200, r.body);
  const row = await one('SELECT * FROM crm_tasks WHERE title=?', ['Reseal this flashing']);
  assert.equal(Number(row.job_id), Number(job.id));
  assert.equal(Number(row.photo_id), photoId);
  assert.equal(Number(row.assignee_id), helper.id);
  const note = await one("SELECT * FROM crm_notifications WHERE user_id=? AND kind='task_assigned'", [helper.id]);
  assert.ok(note, 'jn107 task_assigned notification');

  const tab = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=tasks`)).body;
  assert.ok(tab.includes(`href="/field/photo?project=${t.projectId}&id=${photoId}"`), 'photo link on the job Tasks tab');
  const photoPage = await t.b.get(`/field/photo?project=${t.projectId}&id=${photoId}&format=json`);
  assert.deepEqual(photoPage.json().extra.photo_tasks.list.map(x => x.title), ['Reseal this flashing']);
  const html = (await t.b.get(`/field/photo?project=${t.projectId}&id=${photoId}`)).body;
  assert.match(html, /Tasks on this photo \(1\)/);
  assert.match(html, /name="action" value="add-task"/);
  const crm = await t.b.get(`/crm/tasks?project=${t.projectId}&format=json`);
  assert.ok(crm.json().extra.flat.some(x => x.title === 'Reseal this flashing' && Number(x.photo_id) === photoId), 'in /crm/tasks');

  // A photo with no job, a missing title and a jobs.view-only login are refused; nothing is written.
  const loose = (await q('INSERT INTO field_photos (workspace_id, project_id, client_uuid, stage, created_by, taken_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, t.projectId, crypto.randomUUID(), 'other', t.userId])).insertId;
  const noJob = await t.act('photo', { action: 'add-task', id: loose, title: 'X' });
  assert.equal(noJob.statusCode, 400);
  assert.match(noJob.json().error, /File this photo to a job first/);
  assert.equal((await t.act('photo', { action: 'add-task', id: photoId, title: '' })).statusCode, 400);
  assert.equal((await helper.act('photo', { action: 'add-task', id: photoId, title: 'Crew try' })).statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 1);
});

test('BQ-24: an assigned-only login cannot see a pinned task on an unassigned job, nor pin one to its photo', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Ola Other', address: '3 Fake St' });
  const photoId = await photoOn(t, job.id);
  await t.must('photo', { action: 'add-task', id: photoId, title: 'Owner task' });
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.edit', 'jobs.assigned_only']);

  const list = await crew.b.get(`/crm/tasks?project=${t.projectId}&format=json`);
  assert.ok(!list.json().extra.flat.some(x => x.title === 'Owner task'), 'hidden from /crm/tasks');
  const pin = await crew.act('photo', { action: 'add-task', id: photoId, title: 'Sneaky' });
  assert.equal(pin.statusCode, 404, pin.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n), 1);

  await team.assign(t.scope, { job_id: job.id, user_id: crew.id });
  const seen = await crew.b.get(`/crm/tasks?project=${t.projectId}&format=json`);
  assert.ok(seen.json().extra.flat.some(x => x.title === 'Owner task'), 'visible once assigned');
  assert.equal((await crew.act('photo', { action: 'add-task', id: photoId, title: 'Now allowed' })).statusCode, 200);
});
