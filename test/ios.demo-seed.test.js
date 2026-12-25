// test/ios.demo-seed.test.js — the App Review demo workspace (M7): fictional data only, no prices, refuses production by
// default, refuses a second run, and the crew login sees only its assigned job.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const demo = await import('../src/demo-seed.js');
const access = await import('../src/field/job-access.js');

before(() => assert.ok(ok, 'test database must be available'));
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('seeds a fictional workspace once; crew sees its assignment only; production refused unless allowed', async () => {
  const r = await demo.seedDemo({ email: 'review-demo@example.com' });
  assert.equal((await one('SELECT name, plan FROM workspaces WHERE id = ?', [r.workspaceId])).name, 'RankHub Demo Roofing');
  const jobs = await q('SELECT job_code, address, status, price_cents FROM field_jobs WHERE workspace_id = ?', [r.workspaceId]);
  assert.equal(jobs.length, 6);
  const { DEFAULT_STATUSES } = await import('../src/field/boards.js');
  for (const j of jobs) {
    assert.match(j.address, /Example|Sample|Fictional|Demo/);
    assert.ok(DEFAULT_STATUSES.some(([label]) => label === j.status), j.status);
    assert.ok(j.price_cents == null || Number(j.price_cents) === 0, 'the demo carries no prices');
  }
  const contacts = await q('SELECT phone, email FROM crm_contacts WHERE workspace_id = ?', [r.workspaceId]);
  assert.equal(contacts.length, 6);
  for (const c of contacts) { assert.match(c.phone, /^859-555-01\d\d$/); assert.match(c.email, /@example\.com$/); }
  const crew = await one('SELECT id FROM users WHERE email = ?', [r.crewEmail]);
  const visible = await access.visibleJobIds({ workspaceId: r.workspaceId, projectId: r.projectId, userId: crew.id });
  assert.equal(visible.size, 1);
  // The assignment above reached the crew login as a notification: the demo has the kind switched on, nothing else in the system does.
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE user_id = ? AND kind = 'job_assigned'", [crew.id])).n), 1);
  await assert.rejects(() => demo.seedDemo({ email: 'review-demo@example.com' }), /already exists/);
  const real = config.isProd; config.isProd = () => true;
  try { await assert.rejects(() => demo.seedDemo({ email: 'x@example.com' }), /production/); } finally { config.isProd = real; }
});
