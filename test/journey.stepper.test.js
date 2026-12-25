import { grantTestApps } from './helpers.js';
// test/journey.stepper.test.js: the same record shows the same step on the job page and the contact page.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const field = await import('../src/field/store.js');
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('job page and contact page show the current step (Scheduled) in the stepper', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 's@example.com', password: 'longenough123', name: 'S', workspace: 'Roof Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "pro"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT * FROM projects'); const u = await one('SELECT * FROM users');
  await grantTestApps(p.workspace_id, ['crm', 'field']);
  const s = { workspaceId: p.workspace_id, projectId: p.id, userId: u.id };
  const job = await field.createJobTx(s, { customer_name: 'Step Person', status: 'Scheduled' });
  const jp = await app.inject({ method: 'GET', url: `/field/job?project=${p.id}&job=${job.id}`, headers: { cookie } });
  assert.match(jp.body, /class="journey-stepper"[\s\S]*?aria-current="step"[^>]*>Scheduled/);
  assert.match(jp.body, /Step 6 of 12: Scheduled/);
  const cp = await app.inject({ method: 'GET', url: `/crm/contacts?project=${p.id}&contact=${job.contact_id}`, headers: { cookie } });
  assert.match(cp.body, /Step 6 of 12: Scheduled/);
});
