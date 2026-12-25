// test/r12-jobs.thread.test.js — round 12 track 2, BQ-23: the job's Thread tab merges notes, photo comments,
// work-order updates and the Job Log newest first; a note posted there lands in the Job Log and comes back to the tab;
// a role without money.view sees amounts masked; an assigned-only login cannot open an unassigned job's thread.
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const thread = await import('../src/field/job-thread.js');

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
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS thread' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'thread.example']);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId }, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { id: u.insertId, ...client(u.insertId, t.workspaceId, t.projectId) };
}

test('BQ-23: mergeThread orders newest first across log lines and photo comments', () => {
  const items = thread.mergeThread(
    [{ id: 1, kind: 'new_job', said: 'New job', created_at: '2026-10-01 09:00:00' }, { id: 2, kind: 'note', said: 'Call first', created_at: '2026-10-03 09:00:00' }, { id: 3, kind: 'work_order', said: 'Work order #1 created', created_at: '2026-10-02 09:00:00' }],
    [{ id: 9, photo_id: 5, author: '7', body: 'Nice', created_at: '2026-10-02 12:00:00' }], { names: new Map([['7', 'Ann']]), projectId: 4 });
  assert.deepEqual(items.map(i => i.type), ['note', 'photo_comment', 'work_order', 'log']);
  assert.equal(items[1].author, 'Ann');
  assert.equal(items[1].photo_href, '/field/photo?project=4&id=5');
});

test('BQ-23: the Thread tab shows notes, photo comments, work orders and log lines; post a note from it; money masked without money.view; assigned-only 404', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Tess Thread', address: '4 Fake St' });
  await q("UPDATE field_log SET created_at='2026-10-01 08:00:00' WHERE job_id=?", [job.id]);
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source, created_at) VALUES (?,?,?,'work_order','Work order #1 \"Tear-off\" created (Scheduled)','app','2026-10-02 08:00:00')", [t.workspaceId, t.projectId, job.id]);
  const photoId = (await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, taken_at) VALUES (?,?,?,?,?,?,NOW())', [t.workspaceId, t.projectId, job.id, crypto.randomUUID(), 'before', t.userId])).insertId;
  await t.must('photo', { action: 'comment', id: photoId, body: 'Deck is soft here, about $1,250 extra' });
  await q("UPDATE field_photo_comments SET created_at='2026-10-03 08:00:00' WHERE photo_id=?", [photoId]);
  // Post from the thread: the Job Log's add-note, back to the Thread tab.
  const posted = await t.b.post(`/field/job?project=${t.projectId}`, { action: 'add-note', job_id: job.id, tab: 'thread', said: 'Customer asked for a call first' });
  assert.equal(posted.statusCode, 302, posted.body);
  assert.match(posted.headers.location, /tab=thread/);

  const r = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread&format=json`);
  assert.equal(r.statusCode, 200, r.body);
  const items = r.json().extra.thread.items;
  assert.deepEqual(items.map(i => i.type), ['note', 'photo_comment', 'work_order', 'log'], JSON.stringify(items.map(i => [i.type, i.at, i.text])));
  assert.equal(items[0].text, 'Customer asked for a call first');
  assert.equal(items[1].photo_id, photoId);
  assert.match(items[1].text, /\$1,250/, 'the owner sees the amount');
  const html = (await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread`)).body;
  assert.match(html, />Notes &amp; activity</);
  assert.match(html, /Post note/);
  assert.match(html, /Deck is soft here/);

  // A crew with jobs.view only: no money in the thread, no post form.
  const viewer = await member(t, 'viewer@example.com', ['jobs.view']);
  const v = await viewer.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread&format=json`);
  assert.equal(v.statusCode, 200, v.body);
  const vc = v.json().extra.thread.items.find(i => i.type === 'photo_comment');
  assert.ok(!/1,250/.test(vc.text), `masked: ${vc.text}`);
  assert.ok(!(await viewer.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread`)).body.includes('Post note'));

  // Assigned-only: an unassigned job's thread is a 404; assigned, it opens.
  const crew = await member(t, 'crew@example.com', ['jobs.view', 'jobs.assigned_only']);
  assert.equal((await crew.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread&format=json`)).statusCode, 404);
  await team.assign(t.scope, { job_id: job.id, user_id: crew.id });
  assert.equal((await crew.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=thread&format=json`)).statusCode, 200);
});
