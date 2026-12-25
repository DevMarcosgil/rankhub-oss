// test/field.assigned-only.test.js — r10 crew track (2026-10-05):
//   BUG-002: job assignment limits an assigned-only role (the default "Crew" role) everywhere: board, job page,
//            Camera, photo upload and photo reads, checklists, timers, search, map, calendar and REST/MCP.
//   BUG-003: Field Chat refuses at Confirm a money card on a job the login is not assigned to.
//   BUG-009: a Sales/Office member (workspace role 'member') can make a proposal or change order ready to share; the
//            /send/ action name no longer maps it to the owner-only 'publish' permission.
// Harness as test/field.permissions.test.js. Fixture names and addresses are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-assigned-only-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.FILE_DRIVE_PARENT_ID;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { runTool } = await import('../src/api/tools.js');
const { permissionFor } = await import('../src/security.js');
const team = await import('../src/field/team.js');
const proposals = await import('../src/field/proposals.js');
const measureStore = await import('../src/field/measure.js');
const documents = await import('../src/field/documents.js');
const photos = await import('../src/field/photos.js');
const photosDetail = await import('../src/field/photos-detail.js');
const store = await import('../src/field/store.js');
const share = await import('../src/field/share.js');
const tasks = await import('../src/crm/tasks-extra.js');
const budget = await import('../src/field/budget-commissions.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const get = (tool, extra = '') => b.get(url(tool, extra));
  const read = async (tool, extra = '') => { const r = await get(tool, extra); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  const upload = (fields) => {
    const data = Buffer.concat([JPEG.subarray(0, -2), crypto.randomBytes(4), JPEG.subarray(-2)]);
    const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: JPEG }]);
    return b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${projectId}`, payload: m.payload, headers: m.headers });
  };
  const api = (method, u) => b.request({ method, url: u });
  return { b, get, read, act, must, upload, api, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS assigned' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'assigned.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function login(t, email, name = 'Pat Pine') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  return { userId: r.insertId, email, ...client(r.insertId, t.workspaceId, t.projectId) };
}
async function withRole(t, email, permissions) {
  const m = await login(t, email);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: m.userId, role_id: role.id });
  return m;
}
// Two jobs; A is assigned to `who` (directly, or through a group when `group` is set), B to nobody.
async function twoJobs(t) {
  const a = await t.must('board', { action: 'create', customer_name: 'Zinnia Zelda', address: '1 Fake St, Testville, KY' });
  const b = await t.must('board', { action: 'create', customer_name: 'Yarrow Yates', address: '2 Fake St, Testville, KY' });
  await q('UPDATE field_jobs SET lat=37.7, lng=-84.3, date_build_start=CURDATE() WHERE id IN (?,?)', [a.id, b.id]);
  return { a, b };
}

test('BUG-002: the default Crew role is assigned-only; owner, admin and the workspace fallback are not', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const roles = await team.listRoles(t.scope);
  assert.ok(roles.find(r => r.name === 'Crew').permissions.includes('jobs.assigned_only'), 'default Crew carries the restriction');
  assert.ok(!roles.find(r => r.name === 'Owner').permissions.includes('jobs.assigned_only'));
  assert.ok(!roles.find(r => r.name === 'Crew lead').permissions.includes('jobs.assigned_only'));
  assert.equal(await team.can(t.scope, 'jobs.assigned_only'), false, 'the owner is never restricted');
  assert.equal(await team.visibleJobIds(t.scope), null);
  const plain = await login(t, 'plain@example.com');
  assert.equal(await team.visibleJobIds(plain.scope), null, 'a member without a field role keeps the workspace fallback');
  // The Team page offers the restriction as a box, and the form keys round-trip.
  const made = await team.createRole(t.scope, { name: 'Sub crew', perm_jobs_view: '1', perm_jobs_assigned_only: '1' });
  assert.deepEqual(made.permissions, ['jobs.view', 'jobs.assigned_only']);
  const page = await t.read('team', '&tab=roles');
  assert.ok(page.extra.permissions.includes('jobs.assigned_only'));
  assert.match(page.extra.permission_labels['jobs.assigned_only'], /Assigned jobs only/);
});

test('Job Board search finds either job ID within the selected project and crew assignments', async () => {
  const t = await tenant();
  const crew = await withRole(t, 'search-crew@example.com', ['jobs.view', 'jobs.assigned_only']);
  const { a, b } = await twoJobs(t);
  await t.must('job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });

  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [t.workspaceId, 'Other project', 'other-search.example']);
  const peer = client(t.userId, t.workspaceId, project.insertId);
  const other = await peer.must('board', { action: 'create', customer_name: 'Other Project' });
  assert.ok(a.structured_job_code);
  assert.equal(other.structured_job_code, a.structured_job_code, 'each project starts its own sequence');

  const matches = async (actor, term, view = 'board') => {
    const board = await actor.read('board', '&' + new URLSearchParams({ search: term, view }));
    return board.extra.jobs.map(job => job.id);
  };
  for (const view of ['board', 'list']) {
    assert.deepEqual(await matches(t, a.structured_job_code, view), [a.id]);
    assert.deepEqual(await matches(peer, a.structured_job_code, view), [other.id]);
    assert.deepEqual(await matches(crew, a.structured_job_code, view), [a.id]);
    assert.deepEqual(await matches(crew, b.structured_job_code, view), []);
  }

  await q('DELETE FROM field_job_codes WHERE workspace_id=? AND project_id=? AND field_job_id=?',
    [t.workspaceId, t.projectId, a.id]);
  for (const term of [a.job_code, 'Zinnia', '1 Fake St']) {
    assert.deepEqual(await matches(crew, term), [a.id], 'jobs created before structured IDs remain searchable');
  }
});

test('BUG-002: a Crew login sees and acts only on assigned jobs (direct and through a group)', async () => {
  const t = await tenant();
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const crew = await login(t, 'crew@example.com', 'Casey Crew');
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: crewRole.id });
  const { a, b } = await twoJobs(t);
  await t.must('job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });

  // Job page: assigned 200, unassigned 404 (HTML, JSON and REST).
  assert.equal((await crew.get('job', `&job=${a.id}`)).statusCode, 200);
  assert.equal((await crew.get('job', `&job=${b.id}`)).statusCode, 404);
  assert.equal((await crew.b.get(`/field/job?project=${t.projectId}&job=${b.id}`)).statusCode, 404);
  const rest = await runTool({ auth: { user: { id: crew.userId, role: 'member' }, workspace: { id: t.workspaceId, plan: 'internal' } }, toolkit: 'field', slug: 'job', args: { project: t.projectId, job: b.id } });
  assert.equal(rest.body.statusCode, 404, 'REST/MCP: the unassigned job is not found');
  assert.equal(rest.body.extra, undefined, 'and carries no job record');
  // Board, Camera, search, map and calendar list job A only.
  const ids = list => list.map(j => Number(j.id)).sort();
  assert.deepEqual(ids((await crew.read('board')).extra.jobs), [a.id]);
  assert.deepEqual(ids((await crew.read('camera')).extra.jobs), [a.id]);
  assert.deepEqual(ids((await crew.read('search', '&q=Fake')).extra.jobs), [a.id]);
  assert.deepEqual(ids((await crew.read('map')).extra.pins), [a.id]);
  const cal = await crew.read('calendar');
  const calJobs = JSON.stringify(cal.extra);
  assert.ok(calJobs.includes(a.job_code), 'calendar shows the assigned job');
  assert.ok(!calJobs.includes(b.job_code), 'calendar hides the unassigned job');
  // Photo upload: assigned job yes, unassigned job 404, nothing stored for it.
  assert.equal((await crew.upload({ job_id: String(a.id) })).statusCode, 200);
  const refused = await crew.upload({ job_id: String(b.id) });
  assert.equal(refused.statusCode, 404, refused.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos WHERE job_id=?', [b.id])).n), 0);
  // The owner's photo on job B is invisible to the crew in lists and by id.
  const ownerPhoto = (await t.upload({ job_id: String(b.id) })).json();
  assert.equal((await crew.api('GET', `/api/v1/field/photos/${ownerPhoto.id}?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await crew.api('GET', `/api/v1/field/photos/${ownerPhoto.id}/thumb?project=${t.projectId}`)).statusCode, 404);
  const listed = (await crew.api('GET', `/api/v1/field/photos?project=${t.projectId}`)).json();
  assert.ok(listed.items.every(p => Number(p.job_id) === a.id), 'photo list holds only job A photos');
  assert.equal((await crew.api('GET', `/api/v1/field/photos?project=${t.projectId}&job_id=${b.id}`)).statusCode, 404);
  // Checklist and timer on B are refused like a missing job (crew has time.edit).
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Casey Crew', rate: '20', user_id: crew.userId });
  assert.equal((await crew.act('job', { action: 'start-timer', job_id: b.id, worker_id: w.id })).statusCode, 404);
  const started = await crew.must('job', { action: 'start-timer', job_id: a.id, worker_id: w.id });
  assert.ok(started.id);

  // The owner still sees both; a group assignment opens job B to the crew.
  assert.deepEqual(ids((await t.read('board')).extra.jobs), [a.id, b.id]);
  const g = await team.createGroup(t.scope, { name: 'Roof crew 1' });
  await team.addGroupMember(t.scope, { group_id: g.id, user_id: crew.userId });
  assert.equal((await crew.get('job', `&job=${b.id}`)).statusCode, 404, 'membership alone opens nothing');
  await t.must('job', { action: 'assign', job_id: b.id, group_id: g.id, role_label: 'crew' });
  assert.equal((await crew.get('job', `&job=${b.id}`)).statusCode, 200, 'assigned through the group');
  assert.deepEqual(ids((await crew.read('board')).extra.jobs), [a.id, b.id]);
});

test('BUG-002: roles without the restriction (Office) still see every job', async () => {
  const t = await tenant();
  const office = await withRole(t, 'office@example.com', team.PERMISSIONS.filter(p => p !== 'admin'));
  const { a, b } = await twoJobs(t);
  assert.equal((await office.get('job', `&job=${b.id}`)).statusCode, 200);
  assert.deepEqual((await office.read('board')).extra.jobs.map(j => Number(j.id)).sort(), [a.id, b.id]);
});

test('BUG-003: Field Chat refuses at Confirm a cost on a job the login is not assigned to; nothing is written', async () => {
  const t = await tenant();
  const perms = [...team.PERMISSIONS.filter(p => p !== 'admin'), 'jobs.assigned_only']; // money.edit, but assigned-only
  const rep = await withRole(t, 'sales@example.com', perms);
  const { a, b } = await twoJobs(t);
  await t.must('job', { action: 'assign', job_id: a.id, user_id: rep.userId, role_label: 'sales' });
  const card = async (jobId) => (await q(`INSERT INTO field_chat_proposals (workspace_id, project_id, user_id, kind, input, readback) VALUES (?,?,?,?,?,?)`,
    [t.workspaceId, t.projectId, rep.userId, 'cost', JSON.stringify({ job_id: jobId, materials: '50.00' }), JSON.stringify({ title: 'Cost', lines: [] })])).insertId;
  const costs = async (jobId) => Number((await one('SELECT COUNT(*) AS n FROM field_costs WHERE job_id=?', [jobId])).n);

  const bad = await rep.act('chat', { action: 'confirm', proposal_id: String(await card(b.id)) });
  assert.equal(bad.statusCode, 404, bad.body);
  assert.equal(await costs(b.id), 0, 'no cost row on the unassigned job');
  const good = await rep.act('chat', { action: 'confirm', proposal_id: String(await card(a.id)) });
  assert.equal(good.statusCode, 200, good.body);
  assert.equal(await costs(a.id), 1);
  // Unassigned after the card was made: refused at Confirm.
  const later = await card(a.id);
  const asg = (await team.listAssignments(t.scope, a.id))[0];
  await t.must('job', { action: 'unassign', job_id: a.id, assignment_id: asg.id });
  assert.equal((await rep.act('chat', { action: 'confirm', proposal_id: String(later) })).statusCode, 404);
  assert.equal(await costs(a.id), 1);
});

test('BUG-009: send-proposal and send-change-order are writes, not owner-only publish', async () => {
  const req = (action, url = '/field/proposal') => ({ url, method: 'POST', body: { action }, query: {} });
  assert.equal(permissionFor(req('send-proposal')), 'write');
  assert.equal(permissionFor(req('send-change-order')), 'write');
  assert.equal(permissionFor(req('send-proposal', '/field/proposals')), 'write');
  assert.equal(permissionFor(req('send-campaign', '/crm/campaigns')), 'publish', 'other sends stay publish');
  assert.equal(permissionFor(req('send-proposal', '/crm/whatever')), 'publish', 'only the Jobs proposal pages');

  // End to end: a Sales/Office member makes a real draft proposal ready to share (it was a raw 403 permission_denied).
  const t = await tenant();
  const f = await seedRoofr(t);
  await q("UPDATE field_catalog SET cost_cents=500 WHERE project_id=? AND name='Ridge vent'", [t.projectId]); // every option priced
  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const draft = await proposals.readProposal(t.scope, made.id);
  // A role without money.edit is refused by the Jobs gate, with the permission named, and the proposal stays a draft.
  const crew = await withRole(t, 'crew2@example.com', ['jobs.view', 'money.view']);
  const c = await crew.act('proposal', { action: 'send-proposal', id: String(made.id), revision: String(draft.revision) });
  assert.equal(c.statusCode, 403, c.body);
  assert.match(c.json().flash || c.json().error || '', /money\.edit/);
  assert.equal((await proposals.readProposal(t.scope, made.id)).status, 'draft');
  const office = await withRole(t, 'office2@example.com', team.PERMISSIONS.filter(p => p !== 'admin'));
  const r = await office.act('proposal', { action: 'send-proposal', id: String(made.id), revision: String(draft.revision) });
  assert.equal(r.statusCode, 200, r.body);
  assert.notEqual((await proposals.readProposal(t.scope, made.id)).status, 'draft', 'the member made it ready to share');
});

test('migration 119 gives an existing "Crew" role the restriction once, and leaves other roles alone', async () => {
  const t = await tenant();
  const crewId = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Crew', JSON.stringify(['jobs.view', 'time.edit', 'documents.view'])])).insertId;
  const leadId = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Crew lead', JSON.stringify(['jobs.view', 'jobs.edit'])])).insertId;
  const sql = fs.readFileSync(new URL('../migrations/119_crew_assigned_only.sql', import.meta.url), 'utf8').replace(/^\s*--.*$/gm, '').trim().replace(/;\s*$/, '');
  await q(sql); await q(sql); // replay-safe
  const perms = async id => team.parsePermissions((await one('SELECT permissions FROM field_roles WHERE id=?', [id])).permissions);
  assert.deepEqual(await perms(crewId), ['jobs.view', 'time.edit', 'documents.view', 'jobs.assigned_only']);
  assert.deepEqual(await perms(leadId), ['jobs.view', 'jobs.edit']);
});

// PR #113 review (r11): every path that takes a job or a job-linked id goes through the assignment check. An
// assigned-only role WITH money.edit (the bypass the reviewer found) still gets 404 on job B's proposal, change order,
// order, measure, documents, photos, time, share links, tasks and commissions, and works normally on its own job A.
// The owner and an unrestricted Office role are unaffected.
test('r11: an assigned-only role with money.edit cannot reach proposals, orders, measures, documents, photos or time on an unassigned job', async () => {
  const t = await tenant();
  const f = await seedRoofr(t); // job B: unassigned (proposal + measure)
  await q("UPDATE field_catalog SET cost_cents=500 WHERE project_id=? AND name='Ridge vent'", [t.projectId]);
  const jobB = f.job;
  const jobA = await t.must('board', { action: 'create', customer_name: 'Quinn Quill', customer_email: 'quinn@example.com', address: '9 Fake Rd, Testville, KY', squares: '20' });
  const mA = (await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, revision) SELECT workspace_id, project_id, ?, source, status, facets, edges, totals, accuracy, 1 FROM field_measures WHERE id=?', [jobA.id, f.measure_id])).insertId;
  const pA = await proposals.createProposal(t.scope, { job_id: jobA.id, template_id: f.template_id, measure_id: mA });
  const pB = await proposals.createProposal(t.scope, { job_id: jobB.id, template_id: f.template_id, measure_id: f.measure_id });
  // A signed proposal on B with a draft change order (signed straight in the table: the signing flow is tested elsewhere).
  const pS = await proposals.createProposal(t.scope, { job_id: jobB.id, template_id: f.template_id, measure_id: f.measure_id });
  await q("UPDATE field_proposals SET status='signed', chosen_option='good' WHERE id=?", [pS.id]);
  const coB = await proposals.createChangeOrder(t.scope, { proposal_id: pS.id, description: 'Extra decking', lines: [{ description: 'Decking', qty: 2, unit_price: '75.00' }] });

  const rep = await withRole(t, 'rep@example.com', [...team.PERMISSIONS.filter(p => p !== 'admin'), 'jobs.assigned_only']);
  await t.must('job', { action: 'assign', job_id: jobA.id, user_id: rep.userId, role_label: 'sales' });
  const s = rep.scope;
  const is404 = async (p, label) => assert.rejects(p, (e) => { assert.equal(e.statusCode, 404, `${label}: ${e.message}`); return true; }, label);

  // Proposals: the reviewer's bypass first, over HTTP (Ready to share on job B), then every store path.
  const draftB = await proposals.readProposal(t.scope, pB.id);
  const send = await rep.act('proposal', { action: 'send-proposal', id: String(pB.id), revision: String(draftB.revision) });
  assert.equal(send.statusCode, 404, send.body);
  assert.equal((await proposals.readProposal(t.scope, pB.id)).status, 'draft', 'job B proposal stays a draft');
  assert.equal((await rep.get('proposal', `&id=${pB.id}`)).statusCode, 404);
  assert.equal((await rep.b.get(`/field/proposal/${pB.id}/proposal.pdf?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await rep.b.get(`/field/order/${pS.id}/order.csv?project=${t.projectId}`)).statusCode, 404);
  await is404(proposals.sendProposal(s, { id: pB.id }), 'sendProposal');
  await is404(proposals.updateProposal(s, { id: pB.id, title: 'x' }), 'updateProposal');
  await is404(proposals.readProposal(s, pB.id), 'readProposal');
  await is404(proposals.createProposal(s, { job_id: jobB.id, template_id: f.template_id }), 'createProposal on job B');
  await is404(proposals.createChangeOrder(s, { proposal_id: pS.id, description: 'x', lines: [{ description: 'Decking', qty: 1, unit_price: '1.00' }] }), 'createChangeOrder');
  await is404(proposals.sendChangeOrder(s, { id: coB.id }), 'sendChangeOrder');
  await is404(proposals.readChangeOrder(s, coB.id), 'readChangeOrder');
  await is404(proposals.listChangeOrders(s, pS.id), 'listChangeOrders');
  const co = await rep.act('proposal', { action: 'send-change-order', id: String(pS.id), co_id: String(coB.id) });
  assert.equal(co.statusCode, 404, co.body);
  assert.equal((await one('SELECT status FROM field_change_orders WHERE id=?', [coB.id])).status, 'draft');
  assert.deepEqual((await proposals.listProposals(s, {})).map(p => p.id), [pA.id], 'the proposal list holds job A only');
  // Measures (store, page and the PDF/CSV routes).
  await is404(measureStore.readMeasure(s, f.measure_id), 'readMeasure');
  await is404(measureStore.listMeasures(s, { job_id: jobB.id }), 'listMeasures');
  await is404(measureStore.setManualTotals(s, { id: f.measure_id, revision: 1, totals: {} }), 'setManualTotals');
  assert.equal((await rep.b.get(`/field/measure/${f.measure_id}.pdf?project=${t.projectId}`)).statusCode, 404);
  assert.equal((await rep.b.get(`/field/measure/${f.measure_id}.csv?project=${t.projectId}`)).statusCode, 404);
  // Documents, photos, time, share links, tasks, commissions, budget.
  await is404(documents.countForJob(s, jobB.id), 'documents countForJob');
  await is404(documents.listFolders(s, { job_id: jobB.id }), 'documents listFolders');
  const ownerPhoto = (await t.upload({ job_id: String(jobB.id) })).json();
  await photos.addComment(t.scope, { photo_id: ownerPhoto.id, author: String(t.userId), body: 'Owner note' });
  await is404(photos.listComments(s, ownerPhoto.id), 'listComments');
  await is404(photos.storagePathOf(s, ownerPhoto.id), 'storagePathOf');
  await is404(photosDetail.originalFile(s, ownerPhoto.id), 'originalFile');
  await is404(photosDetail.savePhoto(s, { id: ownerPhoto.id, caption: 'x' }), 'savePhoto');
  await is404(store.timeForJob(s, jobB.id), 'timeForJob');
  await is404(store.checklistsForJob(s, jobB.id), 'checklistsForJob');
  const link = await share.createShareLink(t.scope, { kind: 'timeline', job_id: jobB.id });
  assert.ok(!(await share.listShareLinks(s)).some(l => Number(l.id) === Number(link.id)), 'no live token of job B');
  await is404(share.revokeShareLink(s, { id: link.id }), 'revokeShareLink');
  await is404(share.createShareLink(s, { kind: 'gallery', photo_ids: [ownerPhoto.id] }), 'share a job B photo');
  await is404(tasks.tasksForJob(s, jobB.id), 'tasksForJob');
  await is404(budget.commissionsForJob(s, jobB.id), 'commissionsForJob');
  await is404(budget.budgetForJob(s, jobB.id), 'budgetForJob');
  await is404(team.listCollaborators(s, jobB.id), 'listCollaborators');
  assert.ok((await store.jobProfit(s)).rows.every(r => Number(r.id) === jobA.id), 'Job Profit holds job A only');
  assert.deepEqual((await store.listCustomers(s)).map(c => c.name), ['Quinn Quill'], 'Customers: job A customer only');
  assert.deepEqual((await store.listCustomers(t.scope)).map(c => c.name).sort(), ['Dana Ross', 'Quinn Quill']);
  const contactB = (await one('SELECT contact_id FROM field_jobs WHERE id=?', [jobB.id])).contact_id;
  const { jobsForContact } = await import('../src/crm/contacts-extra.js');
  assert.deepEqual(await jobsForContact(s, contactB), [], 'CRM contact page: no job B row');
  assert.equal((await jobsForContact(t.scope, contactB)).length, 1);

  // Job A works for the same login: its proposal can be made ready to share.
  const draftA = await proposals.readProposal(s, pA.id);
  const okA = await rep.act('proposal', { action: 'send-proposal', id: String(pA.id), revision: String(draftA.revision) });
  assert.equal(okA.statusCode, 200, okA.body);
  assert.equal((await proposals.readProposal(s, pA.id)).status, 'sent');
  assert.ok((await measureStore.readMeasure(s, mA)).id);

  // The owner and an unrestricted Office role are unaffected on job B.
  const office = await withRole(t, 'office3@example.com', team.PERMISSIONS.filter(p => p !== 'admin'));
  assert.equal((await proposals.readChangeOrder(office.scope, coB.id)).id, coB.id);
  const r = await office.act('proposal', { action: 'send-proposal', id: String(pB.id), revision: String(draftB.revision) });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await proposals.readProposal(t.scope, pB.id)).status, 'sent');
  assert.equal((await t.b.get(`/field/measure/${f.measure_id}.csv?project=${t.projectId}`)).statusCode, 200);
  assert.equal((await proposals.listChangeOrders(t.scope, pS.id)).length, 1);
  assert.ok((await share.listShareLinks(t.scope)).some(l => Number(l.id) === Number(link.id)));
});

test('r11: migration 119 changes only "Crew" roles; Owner and admin access is untouched even if they hold a Crew role', async () => {
  const t = await tenant();
  const ownerRoleId = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Owner', JSON.stringify(team.PERMISSIONS)])).insertId;
  const crewId = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Crew', JSON.stringify(['jobs.view'])])).insertId;
  const admin = await login(t, 'admin@example.com', 'Ada Admin');
  await q("UPDATE users SET role='admin' WHERE id=?", [admin.userId]);
  // Worst case: the owner and an admin sit on the Crew role (written straight to the table).
  for (const uid of [t.userId, admin.userId]) await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, crewId]);
  const before = (await one('SELECT permissions FROM field_roles WHERE id=?', [ownerRoleId])).permissions;
  const sql = fs.readFileSync(new URL('../migrations/119_crew_assigned_only.sql', import.meta.url), 'utf8').replace(/^\s*--.*$/gm, '').trim().replace(/;\s*$/, '');
  assert.match(sql, /^UPDATE field_roles SET permissions = [\s\S]*\sWHERE name = 'Crew'/, 'the migration is one UPDATE of roles named Crew');
  assert.doesNotMatch(sql, /\busers\b|field_user_roles|workspace_members/, 'it never touches logins or role assignments');
  await q(sql);
  assert.deepEqual((await one('SELECT permissions FROM field_roles WHERE id=?', [ownerRoleId])).permissions, before, 'the Owner role is unchanged');
  assert.ok(team.parsePermissions((await one('SELECT permissions FROM field_roles WHERE id=?', [crewId])).permissions).includes('jobs.assigned_only'));
  const { a, b } = await twoJobs(t);
  for (const who of [t, admin]) {
    assert.equal(await team.visibleJobIds(who.scope), null, 'owner/admin are never restricted');
    assert.deepEqual((await who.read('board')).extra.jobs.map(j => Number(j.id)).sort(), [a.id, b.id]);
  }
});
