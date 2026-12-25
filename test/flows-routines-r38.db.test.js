// R-38 Review Ask After Paid Job — DB test (own database; skip when down).
// A freshly Paid job with a customer-safe description produces a finding
// whose detail carries the engine-built draft; a job whose description is
// not customer-safe produces nothing.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

let pool = null;
let dbReady = false;
let W;
let P;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool, q } = await import('../src/db.js');
    pool = getPool();
    const { createWorkspaceWithOwner } = await import('../src/auth.js');
    const { workspaceId } = await createWorkspaceWithOwner({
      email: 'r38-owner@example.com', password: 'longenough123', workspaceName: 'R38 WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'Acme Roofing', 'r38.example', 'crr']);
    P = proj.insertId;
    await q('INSERT INTO crm_review_settings (workspace_id, project_id, review_url, widget_token) VALUES (?, ?, ?, ?)',
      [W, P, 'https://g.page/r/TESTREVIEW/review', 'r38widgettoken0000000000000000ab']);
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('paid job -> drafted review ask finding; unsafe description -> silence', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const c1 = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?, ?, ?, ?)',
    [W, P, 'Pat Payer', 'pat@example.com']);
  const c2 = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?, ?, ?, ?)',
    [W, P, 'Sam Secret', 'sam@example.com']);
  const { createJobTx } = await import('../src/field/store.js');
  const field = { createJob: (scope, input) => createJobTx(scope, input) };
  const scope = { workspaceId: W, projectId: P, userId: null };
  const good = await field.createJob(scope, {
    customer_name: 'Pat Payer', contact_id: c1.insertId, status: 'Paid',
    description: 'Shingle roof repair over the garage',
  });
  await field.createJob(scope, {
    customer_name: 'Sam Secret', contact_id: c2.insertId, status: 'Paid',
    description: 'Roof repair $500 internal margin notes',
  });
  const { scanReviewAsks } = await import('../src/flows/routines.js');
  const findings = await scanReviewAsks(pool, { workspaceId: W, projectId: P });
  assert.equal(findings.length, 1);
  const f = findings[0];
  assert.equal(f.detail.job_id, good.id);
  assert.ok(f.detail.draft_email_body.includes('a repair'), 'engine wording: a repair');
  assert.ok(f.detail.draft_email_body.includes('https://g.page/r/TESTREVIEW/review'), 'review link present');
  assert.ok(f.detail.composer.includes(`/ros/jobs/${good.id}/review`), 'composer path present');
});
