// Job customer picker: search CRM contacts, assign or create one through updateJob (revision, jobs.edit, Job Log).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const crm = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function scopeFor(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Jobs', `${email.split('@')[0]}.example`]);
  return { workspaceId, projectId: p.insertId, userId, scope: { workspaceId, projectId: p.insertId, userId } };
}

test('search, assign, create and a stale revision', async () => {
  const { scope, workspaceId, projectId, userId } = await scopeFor('cust@example.com');
  const pat = await crm.createContactTx(scope, { name: 'Pat Quill', email: 'pat@example.com', phone: '5550100' });
  await crm.createContactTx(scope, { name: 'Other Person' });
  const found = await field.searchJobCustomers(scope, 'quill');
  assert.equal(found.length, 1);
  assert.equal(found[0].id, pat.id);
  const job = await field.createJobTx(scope, { customer_name: 'Unknown walk-in' });
  const rec = await field.readJob(scope, job.id);
  const assigned = await field.updateJob(scope, { job_id: job.id, revision: rec.job.revision, contact_id: pat.id });
  assert.equal(assigned.contact_id, pat.id);
  const after = await field.readJob(scope, job.id);
  assert.equal(after.job.customer_name, 'Pat Quill');
  assert.match(after.log[0].said, /Customer: Unknown walk-in → Pat Quill/);
  await assert.rejects(field.updateJob(scope, { job_id: job.id, revision: rec.job.revision, contact_id: pat.id }), (e) => e.statusCode === 409);
  await crm.ensurePipeline(scope);
  const board = await crm.readPipeline(scope, {});
  const open = board.stages.find((x) => x.kind === 'open');
  const deal = await crm.createOpportunityTx(scope, { contact_id: pat.id, stage_id: open.id, title: 'Quill roof' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [deal.id, job.id]);
  const made = await field.updateJob(scope, { job_id: job.id, revision: after.job.revision, customer_name: 'New Walker', customer_phone: '5550199' });
  assert.ok(made.contact_id && made.contact_id !== pat.id);
  assert.equal((await one('SELECT contact_id FROM crm_opportunities WHERE id=?', [deal.id])).contact_id, made.contact_id);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const page = await b.get(`/field/job?project=${projectId}&job=${job.id}`);
  assert.match(page.body, /id="job-customer"/);
  assert.match(page.body, /New Walker/);
  const search = await b.get(`/field/job?format=json&project=${projectId}&pick=customers&q=pat`);
  assert.equal(search.json().extra.customers[0].name, 'Pat Quill');
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, 'crew@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [workspaceId, 'Crew', JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [workspaceId, uid, role]);
  const crew = createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const denied = await crew.get(`/field/job?format=json&project=${projectId}&pick=customers&q=pat`);
  assert.equal(denied.statusCode, 403);
});
