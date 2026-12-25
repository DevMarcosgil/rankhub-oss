// test/r13-field.subs-boards.test.js — round 13 track 4: the subcontractor on a job (JN #15, linked to the work-order
// subcontractors: crew members of kind 'sub') and board visibility by user group (JN #5).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const reports = await import('../src/field/reports.js');
const rb = await import('../src/field/report-builder.js');

let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('subcontractor on the job: only work-order subcontractors, shown in the header, a Report Builder column', async () => {
  const t = await H.tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Sid Sub', address: '1 Fake St' });
  const crew = await t.must('work-orders', { action: 'create-crew', name: 'Gutter subs' });
  const sub = await t.must('work-orders', { action: 'add-member', crew_id: crew.id, name: 'Gus Gutter', company: 'Gus Gutters LLC', kind: 'sub' });
  const emp = await t.must('work-orders', { action: 'add-member', crew_id: crew.id, name: 'Ed Employee', kind: 'employee' });
  const subId = Number(sub.id ?? (await one("SELECT id FROM field_crew_members WHERE name='Gus Gutter'")).id);
  const empId = Number(emp.id ?? (await one("SELECT id FROM field_crew_members WHERE name='Ed Employee'")).id);
  const page = await t.read('job', `&job=${job.id}`);
  assert.deepEqual(page.extra.r13.subcontractors.map(s => s.label), ['Gus Gutter (Gus Gutters LLC)'], 'only kind sub is offered');
  assert.equal((await t.act('job', { action: 'set-job-meta', job_id: job.id, subcontractor_member_id: empId })).statusCode, 404, 'an employee is not a subcontractor');
  await t.must('job', { action: 'set-job-meta', job_id: job.id, subcontractor_member_id: subId });
  assert.equal(Number((await one('SELECT subcontractor_member_id FROM field_jobs WHERE id=?', [job.id])).subcontractor_member_id), subId);
  const html = await t.html(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.match(html, /<span class="chip" title="Subcontractor">Sub: Gus Gutter \(Gus Gutters LLC\)<\/span>/);
  assert.match((await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Subcontractor%'", [job.id])).said, /Subcontractor: Gus Gutter \(Gus Gutters LLC\)/);
  const def = rb.normalizeDefinition({ record_type: 'jobs', columns: ['job_code', 'subcontractor'] }, await reports.caps(t.scope));
  const out = await reports.runReport(t.scope, def, {});
  assert.equal(out.rows.find(r => r.job_code)?.subcontractor, 'Gus Gutter (Gus Gutters LLC)');
  // Another project's sub cannot be named.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', 'other-sub.example']);
  const c2 = await q('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, p2.insertId, 'Far crew']);
  const far = await q("INSERT INTO field_crew_members (workspace_id, project_id, crew_id, name, kind) VALUES (?,?,?,?, 'sub')", [t.workspaceId, p2.insertId, c2.insertId, 'Far Sub']);
  assert.equal((await t.act('job', { action: 'set-job-meta', job_id: job.id, subcontractor_member_id: far.insertId })).statusCode, 404);
  await t.must('job', { action: 'set-job-meta', job_id: job.id, subcontractor_member_id: '' });
  assert.equal((await one('SELECT subcontractor_member_id FROM field_jobs WHERE id=?', [job.id])).subcontractor_member_id, null);
});

test('board visibility by group: a limited board shows only to its groups (owner always); the default board cannot be limited', async () => {
  const t = await H.tenant();
  await t.read('board'); // seeds the Default workflow
  const wf = await t.must('workflows', { action: 'create-workflow', name: 'Facilities', job_type: 'Other' });
  const wfId = Number(wf.id ?? (await one("SELECT id FROM field_workflows WHERE name='Facilities'")).id);
  const dflt = Number((await one('SELECT id FROM field_workflows WHERE project_id=? AND is_default=1', [t.projectId])).id);
  const fac = await t.must('board', { action: 'create', customer_name: 'Fay Facility', address: '9 Fake St', workflow_id: wfId });
  const res = await t.must('board', { action: 'create', customer_name: 'Rae Roof', address: '8 Fake St' });
  const g = await team.createGroup(t.scope, { name: 'CPS team' });
  const inGroup = await H.withRole(t, 'cps@example.com', ['jobs.view', 'jobs.edit'], 'Cee Pee');
  const outside = await H.withRole(t, 'crr@example.com', ['jobs.view', 'jobs.edit'], 'Cee Arr');
  await team.addGroupMember(t.scope, { group_id: g.id, user_id: inGroup.userId });

  assert.equal((await t.act('team', { action: 'set-board-groups', workflow_id: dflt, group_ids: [g.id] })).statusCode, 409, 'the default board is for everyone');
  assert.equal((await inGroup.act('team', { action: 'set-board-groups', workflow_id: wfId, group_ids: [g.id] })).statusCode, 403, 'admin only');
  await t.must('team', { action: 'set-board-groups', workflow_id: wfId, group_ids: [g.id] });
  const teamPage = await t.read('team', '&tab=groups');
  assert.deepEqual(teamPage.extra.boards.find(b => b.id === wfId).group_ids, [g.id]);

  // Outside the group: the Facilities board is not offered, and asking for it opens the default board.
  const o = await outside.read('board');
  assert.deepEqual(o.extra.workflows.map(w => w.id), [dflt]);
  const forced = await outside.read('board', `&workflow=${wfId}`);
  assert.equal(forced.extra.workflow.id, dflt);
  assert.ok(!forced.extra.jobs.some(j => j.id === fac.id), 'no Facilities card');
  assert.ok(forced.extra.jobs.some(j => j.id === res.id));
  // In the group (and the owner): the board and its cards.
  for (const who of [inGroup, t]) {
    const b = await who.read('board', `&workflow=${wfId}`);
    assert.equal(b.extra.workflow.id, wfId);
    assert.deepEqual(b.extra.jobs.map(j => j.id), [fac.id]);
    assert.ok(b.extra.workflows.some(w => w.id === wfId));
  }
  // Deleting the group lifts the limit (no board is left visible to nobody).
  await team.deleteGroup(t.scope, { group_id: g.id });
  assert.ok((await outside.read('board')).extra.workflows.some(w => w.id === wfId));
});
