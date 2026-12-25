// R-17 Estimate Aging Chase — DB tests (own database; skip when unavailable).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { getRoutine, estimateAgingDraft, scanEstimateAging } from '../src/flows/routines.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 7 };
let pool = null;
let dbReady = false;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool } = await import('../src/db.js');
    pool = getPool();
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('catalog: R-17 is a daily scan routine', () => {
  const r = getRoutine('R-17');
  assert.ok(r);
  assert.equal(r.kind, 'scan');
  assert.equal(r.cadence, 'daily');
});

test('send text: personalized with job and amount', () => {
  const msg = estimateAgingDraft({ customerName: 'Jo Clark', jobCode: '26-20-Clark', title: 'Bathroom remodel', amountCents: 1152818 });
  assert.match(msg, /Jo Clark/);
  assert.match(msg, /26-20-Clark/);
  assert.match(msg, /\$11,528\.18/);
});

test('scan: only drafts past the threshold, oldest first, with drafts attached', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const W = SCOPE.workspaceId;
  const P = SCOPE.projectId;
  const daysAgo = (d) => new Date(Date.now() - d * 86400000);
  const [c] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)', [W, P, 'Jo Clark', '859-555-0130']);
  const [j] = await pool.query('INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status) VALUES (?, ?, ?, ?, ?)', [W, P, '26-20-Clark', c.insertId, 'Needs Bid']);
  const doc = async (number, status, ageDays, cents) => {
    const [r] = await pool.query(
      'INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, public_token, field_job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [W, P, 'estimate', number, status, c.insertId, 'Bathroom remodel', cents, `tok-r17-${number}`.padEnd(32, '0').slice(0, 32), j.insertId, daysAgo(ageDays)]
    );
    return r.insertId;
  };
  const old = await doc('EST-9', 'draft', 9, 1152818);
  const mid = await doc('EST-10', 'draft', 4, 337279);
  await doc('EST-11', 'draft', 1, 50000); // too young
  await doc('EST-12', 'sent', 9, 50000); // already sent
  await pool.query(
    "INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, public_token, field_job_id, created_at) VALUES (?, ?, 'invoice', 'INV-1', 'draft', ?, 'x', 100, ?, ?, ?)",
    [W, P, c.insertId, 'tok-r17-invoice'.padEnd(32, '0').slice(0, 32), j.insertId, daysAgo(9)]
  );

  const findings = await scanEstimateAging(pool, SCOPE, { now: new Date() });
  assert.equal(findings.length, 2);
  assert.equal(findings[0].detail.document_id, old, 'oldest first');
  assert.equal(findings[0].detail.age_days, 9);
  assert.equal(findings[0].severity, 'warn');
  assert.equal(findings[1].detail.document_id, mid);
  assert.equal(findings[1].severity, 'info');
  assert.match(findings[0].detail.draft_message, /Jo Clark/);
  assert.match(findings[0].title, /\$11,528\.18/);
});
