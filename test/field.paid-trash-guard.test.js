import { grantTestApps } from './helpers.js';
// Stress #20 regression (owner decision, Dec 8, 2026): trashing or archiving a job with
// recorded payments or a paid invoice is a hard 409 cannot_trash_paid_job, and the job
// stays fully intact. An unpaid job trashes normally.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

async function account(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: 'Owner', workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'guard.example.com', name: 'Guard', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['field']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  return { H: { authorization: `Bearer ${key}` }, user, project };
}

async function makeJob(a, name) {
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/field/board', headers: a.H, payload: { project: a.project.id, action: 'create', run: true, confirm: true, params: { customer_name: name } } });
  assert.equal(r.statusCode, 200, r.body);
  const job = await one('SELECT * FROM field_jobs WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [a.user.workspace_id, a.project.id]);
  assert.ok(job, 'job created');
  return job;
}

const act = (a, action, jobId) => app.inject({ method: 'POST', url: '/api/v1/tools/field/job', headers: a.H, payload: { project: a.project.id, action, run: true, confirm: true, job_id: jobId } });

test('#20: a job with a recorded A/R payment refuses trash and archive with 409', async () => {
  const a = await account('p20@example.com');
  const job = await makeJob(a, 'Paid Customer');
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, amount_cents, paid_cents) VALUES (?,?,?,?,?,?)',
    [a.user.workspace_id, a.project.id, job.id, 'INV-1', 100000, 40000]);
  const trash = await act(a, 'trash', job.id);
  assert.equal(trash.statusCode, 409, trash.body);
  assert.equal(trash.json().error_code, 'cannot_trash_paid_job');
  const archive = await act(a, 'archive', job.id);
  assert.equal(archive.statusCode, 409, archive.body);
  assert.equal(archive.json().error_code, 'cannot_trash_paid_job');
  const after = await one('SELECT deleted_at, archived_at FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(after.deleted_at, null, 'job not trashed');
  assert.equal(after.archived_at, null, 'job not archived');
});

test('#20: a job with a paid invoice refuses trash with 409', async () => {
  const a = await account('p20b@example.com');
  const job = await makeJob(a, 'Invoiced Customer');
  await q('INSERT INTO crm_documents (workspace_id, project_id, kind, status, contact_id, field_job_id, total_cents, paid_cents, public_token) VALUES (?,?,?,?,?,?,?,?,?)',
    [a.user.workspace_id, a.project.id, 'invoice', 'paid', job.contact_id, job.id, 50000, 50000, 't'.repeat(32)]);
  const trash = await act(a, 'trash', job.id);
  assert.equal(trash.statusCode, 409, trash.body);
  assert.equal(trash.json().error_code, 'cannot_trash_paid_job');
  const after = await one('SELECT deleted_at FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(after.deleted_at, null, 'job not trashed');
});

test('#20: an unpaid job trashes normally', async () => {
  const a = await account('p20c@example.com');
  const job = await makeJob(a, 'Unpaid Customer');
  await q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, amount_cents, paid_cents) VALUES (?,?,?,?,?,?)',
    [a.user.workspace_id, a.project.id, job.id, 'INV-2', 100000, 0]);
  const trash = await act(a, 'trash', job.id);
  assert.equal(trash.statusCode, 200, trash.body);
  const after = await one('SELECT deleted_at FROM field_jobs WHERE id=?', [job.id]);
  assert.ok(after.deleted_at, 'job trashed');
});
