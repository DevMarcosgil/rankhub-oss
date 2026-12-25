import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const dbReady = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool, q, one } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createPortalLink, revokePortalLink } = await import('../src/field/portal.js');
const { config } = await import('../src/config.js');
const { createRole, setUserRole } = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(dbReady); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function tenant(label) {
  const owner = await createWorkspaceWithOwner({ plan: 'pro', email: label + '@example.test', password: 'fixture-password', workspaceName: label });
  const { insertId } = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, label, label + '.example.test']);
  return { ...owner, projectId: Number(insertId) };
}
async function job(scope, code, contact = null) {
  const args = [scope.workspaceId, scope.projectId];
  const cid = contact || (await q('INSERT INTO crm_contacts (workspace_id,project_id,name) VALUES (?,?,?)', [...args, code])).insertId;
  const id = (await q('INSERT INTO field_jobs (workspace_id,project_id,job_code,contact_id) VALUES (?,?,?,?)', [...args, code, cid])).insertId;
  return { id, cid };
}
async function quote(scope, j, number, status = 'sent') {
  const args = [scope.workspaceId, scope.projectId];
  const document = await q("INSERT INTO crm_documents (workspace_id,project_id,kind,number,status,contact_id,public_token) VALUES (?,?,'proposal',?,'sent',?,?)",
    [...args, number, j.cid, randomUUID().replaceAll('-', '')]);
  return Number((await q("INSERT INTO field_proposals (workspace_id,project_id,document_id,job_id,options,status) VALUES (?,?,?,?,'[]',?)",
    [...args, document.insertId, j.id, status])).insertId);
}
function staff(s) {
  const session = signSession({ uid: s.userId, wid: s.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return createBrowser(app, { cookie: 'rh_session=' + session });
}

test('Client Hub shows the linked contact’s service requests and only the current job’s open quotes', async t => {
  const a = await tenant('alpha'), b = await tenant('beta');
  const current = await job(a, 'current'), sibling = await job(a, 'sibling', current.cid), neighbor = await job(a, 'neighbor');
  const foreign = await job(b, 'foreign');
  const p = await quote(a, current, 'P-1');
  await quote(a, current, 'P-2', 'draft');
  await quote(a, sibling, 'P-3');
  await quote(a, neighbor, 'P-4');
  await quote(b, foreign, 'P-5');
  const old = config.crm.fieldRequests;
  config.crm.fieldRequests = true;
  t.after(() => { config.crm.fieldRequests = old; });
  for (const [s, j, service] of [[a, sibling, 'Roof inspection'], [a, neighbor, 'Wrong customer service'], [b, foreign, 'Wrong workspace service']]) {
    await q("INSERT INTO field_requests (workspace_id,project_id,name,service,preferred_times,contact_id,job_id,archive_note) VALUES (?,?,?,?,'Friday',?,?,'private notes')",
      [s.workspaceId, s.projectId, 'Private customer name', service, j.cid, j.id]);
  }
  const { path } = await createPortalLink(a, { job_id: current.id });
  const page = await app.inject({ method: 'GET', url: path, headers: { accept: 'application/json' } });
  assert.equal(page.statusCode, 200, page.body);
  assert.deepEqual(page.json().openProposals.map(row => row.id), [p]);
  assert.deepEqual(page.json().clientHub.requests.map(row => row.title), ['Roof inspection']);
  assert.doesNotMatch(page.body, /private notes|Private customer name|Wrong customer|Wrong workspace|P-[2345]/);
  const html = await app.inject({ method: 'GET', url: path });
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Send change request/);
  assert.match(html.body, /Roof inspection/);
});

test('a change request, its office task and its resolution stay with the authorized job', async () => {
  const a = await tenant('owner-a'), b = await tenant('owner-b');
  const current = await job(a, 'current'), other = await job(a, 'other'), foreign = await job(b, 'foreign');
  const p = await quote(a, current, 'A-1');
  const sameWorkspace = await quote(a, other, 'A-2');
  const otherWorkspace = await quote(b, foreign, 'B-1');
  const closed = await quote(a, current, 'A-3', 'signed');
  const { path } = await createPortalLink(a, { job_id: current.id });
  const visitor = createBrowser(app);
  const submit = proposal_id => visitor.post(path + '/change-request?format=json', { proposal_id, requester_name: 'Customer', message: 'Change the gutter color.' });
  for (const id of [sameWorkspace, otherWorkspace]) assert.equal((await submit(id)).statusCode, 404);
  assert.equal((await submit(closed)).statusCode, 409);
  const form = { message: 'Please review.' };
  const missing = await visitor.post(path + '/change-request', { ...form, proposal_id: sameWorkspace }, { accept: 'text/html' });
  assert.equal(missing.statusCode, 404);
  assert.doesNotMatch(missing.body, /id="hub-change-request"|Change the gutter color/);
  const closedForm = await visitor.post(path + '/change-request', { ...form, proposal_id: closed }, { accept: 'text/html' });
  assert.equal(closedForm.statusCode, 409);
  assert.match(closedForm.body, /This quote is no longer open/);
  assert.doesNotMatch(closedForm.body, /href="\/login"/);
  const posted = await submit(p);
  assert.equal(posted.statusCode, 200, posted.body);
  const id = posted.json().id;
  const replay = await submit(p);
  assert.equal(replay.json().id, id);
  const records = await q('SELECT * FROM field_quote_change_requests');
  assert.equal(records.length, 1);
  const [record] = records;
  assert.equal(Number(record.field_job_id), Number(current.id));
  const tasks = await q('SELECT * FROM crm_tasks WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  assert.equal(tasks.length, 1);
  assert.equal(Number(tasks[0].id), Number(record.task_id));
  assert.equal(Number(tasks[0].contact_id), Number(current.cid));
  assert.equal(Number(tasks[0].job_id), Number(current.id));
  const resolveUrl = project => `/field/proposals/change-requests/${id}/resolve?format=json&project=${project}`;
  assert.equal((await staff(b).post(resolveUrl(b.projectId), { status: 'resolved' })).statusCode, 404);
  const memberId = (await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?,?,?,'Viewer','viewer',NOW())", [a.workspaceId, 'viewer@example.test', hashPassword('fixture-password')])).insertId;
  assert.equal((await staff({ ...a, userId: memberId }).post(resolveUrl(a.projectId), { status: 'resolved' })).statusCode, 403);
  const owner = staff(a);
  const proposalPage = await owner.get(`/field/proposal?project=${a.projectId}&id=${p}`);
  assert.equal(proposalPage.statusCode, 200, proposalPage.body.slice(0, 1000));
  assert.match(proposalPage.body, /data-quote-change-requests/);
  assert.match(proposalPage.body, /Mark resolved/);
  const jobPage = await owner.get(`/field/job?project=${a.projectId}&job=${current.id}`);
  assert.equal(jobPage.statusCode, 200, jobPage.body.slice(0, 1000));
  assert.match(jobPage.body, /data-quote-change-requests/);
  const limited = (await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?,?,?,'Assigned','member',NOW())", [a.workspaceId, 'assigned@example.test', hashPassword('fixture-password')])).insertId;
  const role = await createRole(a, { name: 'Assigned estimator', permissions: ['jobs.view', 'money.view', 'money.edit', 'jobs.assigned_only'] });
  await setUserRole(a, { user_id: limited, role_id: role.id });
  assert.equal((await staff({ ...a, userId: limited }).post(resolveUrl(a.projectId), { status: 'resolved' })).statusCode, 404);
  const reviewed = await owner.post(resolveUrl(a.projectId), { status: 'reviewed' });
  assert.equal(reviewed.statusCode, 200, reviewed.body);
  const resolved = await owner.post(resolveUrl(a.projectId), { status: 'resolved', resolution_note: 'office-only review' });
  assert.equal(resolved.statusCode, 200, resolved.body);
  assert.equal(Number((await one('SELECT resolved_by FROM field_quote_change_requests WHERE id=?', [id])).resolved_by), Number(a.userId));
  assert.ok((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [record.task_id])).completed_at);
  assert.equal((await owner.post(resolveUrl(a.projectId), { status: 'reviewed' })).statusCode, 409);
  const refreshed = await visitor.get(path + '?format=json');
  assert.equal(refreshed.json().clientHub.changeRequests[0].status, 'resolved');
  assert.doesNotMatch(refreshed.body, /office-only review/);
  await revokePortalLink(a, { job_id: current.id });
  assert.equal((await submit(p)).statusCode, 404);
});

test('a document associated with another project cannot appear on a portal or accept a change request', async () => {
  const a = await tenant('project-test');
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other project', 'second.example.test']);
  const b = { ...a, projectId: Number(project.insertId) };
  const j = await job(a, 'project-one'), other = await job(b, 'project-two');
  const p = await quote(a, j, 'Q-ONE'), otherP = await quote(b, other, 'Q-PRIVATE');
  const otherDoc = await one('SELECT document_id FROM field_proposals WHERE id=?', [otherP]);
  await q('UPDATE field_proposals SET document_id=? WHERE workspace_id=? AND project_id=? AND id=?', [otherDoc.document_id, a.workspaceId, a.projectId, p]);
  const { path } = await createPortalLink(a, { job_id: j.id });
  const visitor = createBrowser(app);
  const vm = (await visitor.get(path + '?format=json')).json();
  assert.deepEqual(vm.proposals, []);
  assert.deepEqual(vm.openProposals, []);
  assert.equal((await visitor.get(path + '/open/' + otherDoc.document_id)).statusCode, 404);
  const result = await visitor.post(path + '/change-request?format=json', { proposal_id: p, message: 'Please review.' });
  assert.equal(result.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_quote_change_requests')).n), 0);
});
