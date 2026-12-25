// Harness Stage 7b — the named detector suite (ladder V76). Always-on checks
// with one-tap fix lists: each detector is a deterministic read that returns
// findings carrying the exact next call that would fix the item — detectors
// NEVER fix anything themselves (a run leaves business state byte-identical;
// its only write is one work-log summary entry, and only when asked to log).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage7b
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_DETECTORS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage7b';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const D = await import('../src/harness/detectors.js');
const STORE = await import('../src/field/store.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s7d-${seq}@example.com`, password: 'longenough123', workspaceName: `S7D Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s7d-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('detectors find the leaks: stale Needs Bid, aging draft estimate, old A/R, expiring approval — each with a fix call', async () => {
  const t = await tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const stale = await STORE.createJobTx(scope, { customer_name: 'Stale Bid', type: 'Repair', said: 'old lead' });
  await q('UPDATE field_jobs SET created_at = DATE_SUB(NOW(), INTERVAL 30 DAY) WHERE id=?', [stale.id]);
  await STORE.createJobTx(scope, { customer_name: 'Fresh Bid', type: 'Repair', said: 'new lead' });
  await q(`INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, layout, created_at)
    VALUES (?,?,?, 'Old draft', 'structure', 'draft', '{}', DATE_SUB(NOW(), INTERVAL 20 DAY))`, [t.workspaceId, t.projectId, stale.id]);
  await q(`INSERT INTO field_ar (workspace_id, project_id, job_id, amount_cents, paid_cents, invoice_date)
    VALUES (?,?,?, 200700, 0, DATE_SUB(CURDATE(), INTERVAL 90 DAY))`, [t.workspaceId, t.projectId, stale.id]);
  const expiring = await P.queueApproval(t.workspaceId, { projectId: t.projectId, tool: 'crm/send-email', payload: { kind: 'tool' }, requester: { api_key_id: 7 }, tier: 3, reason: 'soon', expiresAt: new Date(Date.now() + 3600e3) });

  const out = await D.runDetectors(t.workspaceId, { projectId: t.projectId });
  const byName = Object.fromEntries(out.findings.map((f) => [f.detector, f]));
  assert.ok(byName.stale_needs_bid, 'the 30-day Needs Bid job is found');
  assert.equal(byName.stale_needs_bid.entity.job_id, Number(stale.id));
  assert.ok(byName.stale_needs_bid.age_days >= 29);
  assert.ok(byName.stale_needs_bid.fix?.tool, 'the finding carries its one-tap fix call');
  assert.ok(byName.draft_estimate_aging, 'the 20-day draft estimate is found');
  assert.ok(byName.open_ar_aging, 'the 90-day A/R line is found');
  assert.equal(byName.open_ar_aging.entity.balance_cents, 200700);
  assert.ok(byName.approval_expiry_risk, 'the approval expiring in 1h is found');
  assert.equal(byName.approval_expiry_risk.entity.approval_id, expiring.id);
  assert.equal(out.thresholds.stale_needs_bid_days, 14, 'thresholds are named in the response (V137)');
  // exactly one stale job — the fresh one is not flagged
  assert.equal(out.findings.filter((f) => f.detector === 'stale_needs_bid').length, 1);
});

test('detectors never fix: business state is identical after a run; logging writes exactly one summary entry', async () => {
  const t = await tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const job = await STORE.createJobTx(scope, { customer_name: 'Watch Me', type: 'Repair', said: 'lead' });
  await q('UPDATE field_jobs SET created_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id=?', [job.id]);
  const beforeRow = await one('SELECT status, updated_at FROM field_jobs WHERE id=?', [job.id]);
  const out = await D.runDetectors(t.workspaceId, { projectId: t.projectId, log: true, actor: { user_id: t.userId, kind: 'session' } });
  assert.ok(out.findings.length >= 1);
  const afterRow = await one('SELECT status, updated_at FROM field_jobs WHERE id=?', [job.id]);
  assert.deepEqual(
    { status: afterRow.status, updated_at: String(afterRow.updated_at) },
    { status: beforeRow.status, updated_at: String(beforeRow.updated_at) },
    'the job row is untouched — detectors report, they do not repair');
  const W = await import('../src/harness/worklog.js');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 20 });
  const summaries = entries.filter((e) => e.tool === 'harness/detectors');
  assert.equal(summaries.length, 1, 'one summary entry for the run');
});

test('tenant isolation: a clean tenant reports no findings from another tenant\'s leaks', async () => {
  const t = await tenant();
  const other = await tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const job = await STORE.createJobTx(scope, { customer_name: 'Leaky', type: 'Repair', said: 'lead' });
  await q('UPDATE field_jobs SET created_at = DATE_SUB(NOW(), INTERVAL 40 DAY) WHERE id=?', [job.id]);
  const clean = await D.runDetectors(other.workspaceId, { projectId: other.projectId });
  assert.equal(clean.findings.length, 0);
  assert.deepEqual(clean.detector_errors, []);
});
