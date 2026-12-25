// test/roofr-l5.job-contacts.test.js - Roofr RX-w1-41 (migration 501) and RX-w5-17: extra contacts on a job with a label,
// and an automation email step that reaches the job's contacts by role (their contact type). Outbound email stays off,
// so every message is a blocked draft: nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const crm = await import('../src/crm/store.js');
const jc = await import('../src/field/job-contacts.js');
const tt = await import('../src/crm/time-triggers.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const post = async (path, payload) => { const r = await b.post(`${path}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const get = async (path, extra = '') => { const r = await b.get(`${path}?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, post, get };
}
const typed = async (t, name, email, type) => {
  const c = await crm.createContactTx(t.scope, { name, email });
  if (type) await q('INSERT INTO crm_contact_profile (contact_id, workspace_id, project_id, contact_type) VALUES (?,?,?,?)', [c.id, t.workspaceId, t.projectId, type]);
  return c;
};
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) { await q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'"); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
}
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

test('recipientsFor: each role reaches the right people', () => {
  const people = [{ contact_id: 1, type: 'Customer', primary: true }, { contact_id: 2, type: 'Insurance' }, { contact_id: 3, type: 'Crew lead' }, { contact_id: 4, type: 'Customer' }, { contact_id: 5, type: 'Supplier' }];
  assert.deepEqual(jc.recipientsFor('primary', people), [1]);
  assert.deepEqual(jc.recipientsFor('all_customers', people), [1, 4]);
  assert.deepEqual(jc.recipientsFor('insurance', people), [2]);
  assert.deepEqual(jc.recipientsFor('crew_lead', people), [3]);
  assert.deepEqual(jc.recipientsFor('supplier', people), [5]);
  assert.deepEqual(jc.recipientsFor('vendor', people), []);
  assert.deepEqual(jc.recipientsFor('all', people), [1, 2, 3, 4, 5]);
  assert.deepEqual(jc.recipientsFor('nope', people), []);
});

test('job contacts: add by email with a label, listed on the job page, removed; the primary customer and strangers are refused', async () => {
  const a = await tenant('jc-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pat Owner', customer_email: 'pat@example.com' });
  await typed(a, 'Ada Adjuster', 'ada@example.com', 'Insurance');
  await a.post('/field/job', { action: 'job-contact-add', job: String(job.id), email: 'ADA@example.com', label: 'Adjuster' });
  const page = await a.get('/field/job', `&job=${job.id}`);
  assert.deepEqual(page.extra.job_contacts.map(p => [p.name, p.type, p.label, p.primary]), [['Pat Owner', 'Customer', '', true], ['Ada Adjuster', 'Insurance', 'Adjuster', false]]);
  await rejects(jc.addJobContact(a.scope, { job_id: job.id, email: 'pat@example.com' }), 409, /primary customer/);
  await rejects(jc.addJobContact(a.scope, { job_id: job.id, email: 'nobody@example.com' }), 404, /No contact/);
  const b = await tenant('jc-b@example.com');
  await rejects(jc.addJobContact(b.scope, { job_id: job.id, email: 'ada@example.com' }), 404, /Job not found/);
  const ada = page.extra.job_contacts[1].contact_id;
  await jc.removeJobContact(a.scope, { job_id: job.id, contact_id: ada });
  assert.equal((await jc.listJobContacts(a.scope, job.id)).length, 1);
});

test('automation email to the insurance contacts of the job: one blocked draft each, the customer is not emailed', async () => {
  const a = await tenant('jc-c@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pat Owner', customer_email: 'pat@example.com' });
  await typed(a, 'Ada Adjuster', 'ada@example.com', 'Insurance');
  await typed(a, 'Ian Insurer', 'ian@example.com', 'Insurance');
  await typed(a, 'Cal Crew', 'cal@example.com', 'Crew lead');
  for (const e of ['ada@example.com', 'ian@example.com', 'cal@example.com']) await jc.addJobContact(a.scope, { job_id: job.id, email: e });
  const w = await a.post('/crm/workflows', { action: 'create-workflow', name: 'Tell insurance' });
  const def = { trigger: { type: 'job_stale_status', filters: { days: '2' } }, steps: [{ id: 'e', type: 'draft_email', config: { to_role: 'insurance', subject: 'Inspection set', body: 'Hello {{contact.first_name}}, the inspection for {{job.code}} is booked.' } }] };
  await a.post('/crm/workflows', { action: 'save-json', workflow_id: w.result.id, revision: 1, definition: JSON.stringify(def) });
  await a.post('/crm/workflows', { action: 'publish', workflow_id: w.result.id });
  await field.listStatuses(a.scope);
  await q('UPDATE field_jobs SET status=?, status_changed_at=DATE_SUB(NOW(), INTERVAL 3 DAY) WHERE id=?', ['Needs Bid', job.id]);
  assert.equal((await tt.runTimeTriggers()).emitted, 1);
  await drain();
  const rows = await q("SELECT destination, subject, body, status FROM crm_messages WHERE channel='email' ORDER BY destination");
  assert.deepEqual(rows.map(r => [r.destination, r.status]), [['ada@example.com', 'blocked'], ['ian@example.com', 'blocked']]);
  assert.match(rows[0].body, /Hello Ada,/); assert.match(rows[0].body, new RegExp(job.job_code));
});

async function publishedEmailFlow(t, name, trigger, config) {
  const w = await t.post('/crm/workflows', { action: 'create-workflow', name });
  const def = { trigger, steps: [{ id: 'e', type: 'draft_email', config: { subject: 'Hello', body: 'For the insurer only', ...config } }] };
  await t.post('/crm/workflows', { action: 'save-json', workflow_id: w.result.id, revision: 1, definition: JSON.stringify(def) });
  await t.post('/crm/workflows', { action: 'publish', workflow_id: w.result.id });
  return w.result.id;
}

test('a role email never falls back to the run\'s own contact: a run with no job sends and drafts nothing', async () => {
  const a = await tenant('jc-d@example.com');
  await publishedEmailFlow(a, 'Insurer note, no job', { type: 'contact_created', filters: {} }, { to_role: 'insurance' });
  await typed(a, 'Pat Owner', 'pat@example.com');
  await drain();
  assert.deepEqual(await q("SELECT destination FROM crm_messages WHERE channel='email'"), [], 'a contact run has no job: the customer is not emailed the insurer text');
});

test('job people are read inside the job\'s project, and removing a contact is scoped to the project', async () => {
  const a = await tenant('jc-e@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Pat Owner', customer_email: 'pat@example.com' });
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other brand', 'other-brand.example'])).insertId;
  const foreign = await crm.createContactTx({ workspaceId: a.workspaceId, projectId: p2, userId: a.userId }, { name: 'Zed Foreign', email: 'zed@example.com' });
  await q('INSERT INTO field_job_contacts (workspace_id, project_id, job_id, contact_id) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, job.id, foreign.id]);
  assert.deepEqual((await jc.jobPeople(a.workspaceId, job.id, undefined, a.projectId)).map(p => p.name), ['Pat Owner'], 'a contact of another brand is never reached through the job');
  await rejects(jc.removeJobContact({ workspaceId: a.workspaceId, projectId: p2, userId: a.userId }, { job_id: job.id, contact_id: foreign.id }), 404, /Job not found/);
  assert.equal((await q('SELECT 1 FROM field_job_contacts WHERE job_id=?', [job.id])).length, 1);
});
