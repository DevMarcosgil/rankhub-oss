// test/field.job-autosave.db.test.js — Roofr L5 RX-w1-31: "Changes auto-saved" on the job page Overview form, against the database.
// POST /field/job/:id/autosave saves the edited fields through updateJob (the Save job button's store call). Needs
// TEST_DATABASE_URL (the pure and markup parts are in test/field.job-autosave.render.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const save = (id, payload, project = projectId, who = b) => who.post(`/field/job/${id}/autosave?project=${project}`, payload);
  return { workspaceId, userId, projectId, scope, b, save };
}
const newJob = (a, extra = {}) => field.createJobTx(a.scope, { customer_name: 'Rita Roof', address: '1427 Maple Lane, Richmond, KY 40475', ...extra });
const row = (id) => one('SELECT * FROM field_jobs WHERE id=?', [id]);
async function memberBrowser(a, email, roleInput) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  const role = roleInput.id ? roleInput : (await team.listRoles(a.scope)).find(r => r.name === roleInput.name);
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, browser: createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` }) };
}

test('RX-w1-31 autosave: edited fields save, the answer carries the new revision, and the next save needs it', async () => {
  const a = await tenant('ja1@example.com'); const job = await newJob(a);
  const r = await a.save(job.id, { revision: job.revision, company: 'Maple Homes', description: 'Autosaved note', squares: '24.5', date_sales: '2026-11-20' });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json(); assert.equal(j.ok, true); assert.equal(j.revision, Number(job.revision) + 1); assert.deepEqual([...j.saved].sort(), ['company', 'date_sales', 'description', 'squares']);
  const after = await row(job.id);
  assert.equal(after.company, 'Maple Homes'); assert.equal(after.description, 'Autosaved note'); assert.equal(Number(after.squares), 24.5);
  assert.equal(after.address, job.address, 'a field that was not sent is untouched');
  assert.equal(Number(after.revision), Number(job.revision) + 1);
  const next = await a.save(job.id, { revision: j.revision, address: '2 Oak St, Richmond, KY 40475' });
  assert.equal(next.statusCode, 200, next.body);
  assert.equal((await row(job.id)).address, '2 Oak St, Richmond, KY 40475');
});

test('RX-w1-31 autosave: a stale revision (another tab or user saved first) is refused with 409 and nothing is written', async () => {
  const a = await tenant('ja2@example.com'); const job = await newJob(a);
  const first = await a.save(job.id, { revision: job.revision, description: 'Tab one.' });
  assert.equal(first.statusCode, 200);
  const stale = await a.save(job.id, { revision: job.revision, description: 'Tab two.', company: 'Tab Two Co' });
  assert.equal(stale.statusCode, 409, stale.body); assert.equal(stale.json().ok, false);
  const after = await row(job.id);
  assert.equal(after.description, 'Tab one.'); assert.notEqual(after.company, 'Tab Two Co'); assert.equal(Number(after.revision), Number(job.revision) + 1);
});

test('RX-w1-31 autosave: a blank revision, nothing to save, and a bad value are refused and write nothing', async () => {
  const a = await tenant('ja3@example.com'); const job = await newJob(a);
  assert.equal((await a.save(job.id, { description: 'No revision' })).statusCode, 400);
  assert.equal((await a.save(job.id, { revision: '', description: 'Blank revision' })).statusCode, 400);
  assert.equal((await a.save(job.id, { revision: job.revision })).statusCode, 400, 'no field named');
  assert.equal((await a.save(job.id, { revision: job.revision, notes_unknown: 'x' })).statusCode, 400, 'an unknown field is not saved');
  const bad = await a.save(job.id, { revision: job.revision, squares: 'lots' });
  assert.equal(bad.statusCode, 400, bad.body);
  const after = await row(job.id);
  assert.equal(Number(after.revision), Number(job.revision)); assert.ok(!after.description);
});

test('RX-w1-31 autosave: status, workflow, Sales Rep, Crew and the customer are refused (400): no move, no trigger, nothing written', async () => {
  const a = await tenant('ja4@example.com'); const job = await newJob(a);
  const before = await row(job.id);
  for (const extra of [{ status: 'Completed' }, { workflow_id: '1' }, { sales_rep: 'Sam Seller' }, { crew: 'Crew A' }, { contact_id: '1' }, { customer_name: 'Someone Else' }]) {
    const r = await a.save(job.id, { revision: job.revision, description: 'Rides along', ...extra });
    assert.equal(r.statusCode, 400, JSON.stringify(extra) + r.body); assert.equal(r.json().ok, false);
  }
  const after = await row(job.id);
  assert.equal(after.status, before.status); assert.equal(after.sales_rep, before.sales_rep); assert.equal(after.crew, before.crew);
  assert.ok(!after.description, 'the whole request is refused, the other field is not saved either');
  assert.equal(Number(after.revision), Number(job.revision));
  const logs = await q("SELECT id FROM field_log WHERE job_id=? AND kind='status'", [job.id]);
  assert.equal(logs.length, 0, 'no status line');
  const runs = await q('SELECT id FROM crm_workflow_runs').catch(() => []);
  assert.equal(runs.length, 0, 'no workflow run was started');
});

test('RX-w1-31 autosave: another workspace, and another project of the same workspace, cannot save (404, nothing written)', async () => {
  const a = await tenant('ja5a@example.com'); const b = await tenant('ja5b@example.com'); const job = await newJob(a);
  const other = await a.save(job.id, { revision: job.revision, description: 'Stolen.' }, b.projectId, b.b);
  assert.equal(other.statusCode, 404, other.body);
  const noProject = await b.save(job.id, { revision: job.revision, description: 'Stolen.' });
  assert.equal(noProject.statusCode, 404, noProject.body);
  const second = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example'])).insertId;
  const sib = await a.save(job.id, { revision: job.revision, description: 'Stolen.' }, second);
  assert.equal(sib.statusCode, 404, sib.body);
  const after = await row(job.id);
  assert.ok(!after.description); assert.equal(Number(after.revision), Number(job.revision));
});

test('RX-w1-31 autosave: a role without jobs.edit gets 403; a role without money.edit cannot autosave a price (403); both write nothing', async () => {
  const a = await tenant('ja6@example.com'); const job = await newJob(a);
  const crew = await memberBrowser(a, 'ja6-crew@example.com', { name: 'Crew' });
  const denied = await a.save(job.id, { revision: job.revision, description: 'Crew edit.' }, a.projectId, crew.browser);
  assert.equal(denied.statusCode, 403, denied.body);
  const lead = await memberBrowser(a, 'ja6-lead@example.com', { name: 'Crew lead' });
  const okText = await a.save(job.id, { revision: job.revision, description: 'Lead edit.' }, a.projectId, lead.browser);
  assert.equal(okText.statusCode, 200, okText.body);
  const price = await a.save(job.id, { revision: okText.json().revision, price: '9999' }, a.projectId, lead.browser);
  assert.equal(price.statusCode, 403, price.body);
  const after = await row(job.id);
  assert.equal(after.description, 'Lead edit.'); assert.ok(after.price_cents == null || Number(after.price_cents) !== 999900);
  const owner = await a.save(job.id, { revision: okText.json().revision, price: '1234.50' });
  assert.equal(owner.statusCode, 200, owner.body);
  assert.equal(Number((await row(job.id)).price_cents), 123450);
});

test('RX-w1-31 autosave: an assigned-only role cannot autosave a job it is not assigned to (404), and an archived job is refused (409)', async () => {
  const a = await tenant('ja7@example.com'); const job = await newJob(a);
  await team.seedDefaultRoles(a.scope);
  const role = await team.createRole(a.scope, { name: 'Own jobs editor', perm_jobs_view: '1', perm_jobs_edit: '1', perm_jobs_assigned_only: '1' });
  const m = await memberBrowser(a, 'ja7-own@example.com', role);
  const hidden = await a.save(job.id, { revision: job.revision, description: 'Not mine.' }, a.projectId, m.browser);
  assert.equal(hidden.statusCode, 404, hidden.body);
  assert.ok(!(await row(job.id)).description);
  await field.archiveJob(a.scope, { job_id: job.id });
  const frozen = await a.save(job.id, { revision: Number(job.revision) + 1, description: 'Too late.' });
  assert.equal(frozen.statusCode, 409, frozen.body);
  assert.ok(!(await row(job.id)).description);
});

test('RX-w1-31: the job page carries the status line, the script and the Save job button; an archived job gets no autosave', async () => {
  const a = await tenant('ja8@example.com'); const job = await newJob(a);
  const html = (await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=overview`)).body;
  assert.match(html, /data-job-autosave-status data-job-autosave-url="\/field\/job\/\d+\/autosave\?project=\d+"/);
  assert.ok(html.includes('field-job-autosave.js') && html.includes('data-job-autosave') && html.includes('Save job'));
  await field.archiveJob(a.scope, { job_id: job.id });
  const arch = (await a.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=overview`)).body;
  assert.ok(!arch.includes('field-job-autosave.js') && !arch.includes('data-job-autosave-status'), 'archived: read-only');
});
