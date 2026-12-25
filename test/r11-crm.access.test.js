// test/r11-crm.access.test.js — r11 CRM track (2026-10-05), P1 follow-up to BUG-002 (#83 assigned-only crews):
// the CRM Tasks list (page, JSON, CSV, REST) and the Opportunities board leave out every task and deal tied to a job
// the assigned-only login may not see. Tasks with no job stay. Fixture names and addresses are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { runTool } = await import('../src/api/tools.js');
const team = await import('../src/field/team.js');
const crm = await import('../src/crm/store.js');
const tk = await import('../src/crm/tasks-extra.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (kit, tool, extra = '') => `/${kit}/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (kit, tool, extra = '') => { const r = await b.get(url(kit, tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (kit, tool, payload) => { const r = await b.post(url(kit, tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, read, must, userId, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm access' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-access.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function crewLogin(t) {
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: crewRole.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}

test('P1 follow-up: an assigned-only Crew sees no CRM task or deal tied to an unassigned job (page, JSON, CSV, REST)', async () => {
  const t = await tenant();
  const crew = await crewLogin(t);
  const a = await t.must('field', 'board', { action: 'create', customer_name: 'Zinnia Zelda', address: '1 Fake St, Testville, KY' });
  const b = await t.must('field', 'board', { action: 'create', customer_name: 'Yarrow Yates', address: '2 Fake St, Testville, KY' });
  await t.must('field', 'job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });
  const c = await crm.createContactTx(t.scope, { name: 'Lena Lead', email: 'lena@example.com' });
  const onA = await tk.createTaskFull(t.scope, { contact_id: c.id, title: 'Task on job A', job_id: a.id });
  const onB = await tk.createTaskFull(t.scope, { contact_id: c.id, title: 'Task on job B secret', job_id: b.id });
  const loose = await tk.createTaskFull(t.scope, { contact_id: c.id, title: 'Loose task' });
  const mineOnB = await tk.createTaskFull(t.scope, { contact_id: c.id, title: 'Crew task on job B secret', job_id: b.id, assignee_id: crew.userId });
  const sub = await tk.createTaskFull(t.scope, { contact_id: c.id, title: 'Sub of B', parent_task_id: onB.id });

  // Owner sees everything.
  const ownerIds = (await t.read('crm', 'tasks')).extra.flat.map(x => x.id).sort((x, y) => x - y);
  assert.deepEqual(ownerIds, [onA.id, onB.id, loose.id, mineOnB.id, sub.id].sort((x, y) => x - y));

  // Crew: JSON, HTML, CSV and REST list only job A's task and the loose one.
  const json = await crew.read('crm', 'tasks', '&status=all');
  assert.deepEqual(json.extra.flat.map(x => x.id).sort((x, y) => x - y), [onA.id, loose.id].sort((x, y) => x - y));
  assert.ok(!JSON.stringify(json).includes('secret'), 'no hidden task title in the JSON');
  assert.ok(!JSON.stringify(json).includes('Sub of B'), 'no subtask under a hidden job task');
  const html = await crew.b.get(`/crm/tasks?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.ok(!html.body.includes('secret'), 'no hidden task on the page');
  assert.ok(html.body.includes('Task on job A'));
  const csv = await crew.b.get(`/crm/tasks?format=csv&table=0&project=${t.projectId}`);
  assert.equal(csv.statusCode, 200, csv.body);
  assert.match(csv.body, /Task on job A/);
  assert.ok(!csv.body.includes('secret'), 'no hidden task in the CSV');
  const ownerCsv = await t.b.get(`/crm/tasks?format=csv&table=0&project=${t.projectId}`);
  assert.match(ownerCsv.body, /Task on job B secret/, 'the owner CSV has every task');
  const rest = await runTool({ auth: { user: { id: crew.userId, role: 'member' }, workspace: { id: t.workspaceId, plan: 'internal' } }, toolkit: 'crm', slug: 'tasks', args: { project: t.projectId } });
  assert.ok(!JSON.stringify(rest.body).includes('secret'), 'REST/MCP leaks nothing');
  // The plain store list (GHL API) follows the same rule.
  const plain = await crm.listTasks(crew.scope, { status: 'all' });
  assert.deepEqual(plain.map(x => x.id).sort((x, y) => x - y), [onA.id, loose.id, sub.id].sort((x, y) => x - y), 'store.listTasks: the loose subtask has no job of its own');
  assert.ok(!plain.some(x => /secret/.test(x.title)));

  // Deals: a deal whose won job is unassigned is hidden from the board; one on job A and one with no job stay.
  const stage = (await crm.readPipeline(t.scope, {})).stages[0].id;
  // journey (140): every job has a deal. Jobs A and B already carry their own journey deals, so those are the deals
  // tied to the two jobs (re-pointing the jobs at new deals would leave the journey deals loose and visible).
  const dealOf = async (jobId) => ({ id: (await q('SELECT opportunity_id FROM field_jobs WHERE id=?', [jobId]))[0].opportunity_id });
  const dA = await dealOf(a.id);
  const dB = await dealOf(b.id);
  assert.ok(dA.id && dB.id, 'each job has its journey deal');
  const dN = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stage, title: 'Deal none' });
  const board = await crew.read('crm', 'opportunities');
  assert.deepEqual(board.extra.items.map(x => x.id).sort((x, y) => x - y), [dA.id, dN.id].sort((x, y) => x - y));
  assert.equal(board.extra.total, 2);
  assert.equal((await t.read('crm', 'opportunities')).extra.total, 3, 'the owner sees every deal');
});
