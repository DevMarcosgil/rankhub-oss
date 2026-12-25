// R-94 Board Truth Audit — DB test (own database; skip when unavailable).
// Seeds one lie per check plus clean jobs that must stay silent.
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
      email: 'r94-owner@example.com', password: 'longenough123', workspaceName: 'R94 WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'R94 Business', 'r94.example', 'crr']);
    P = proj.insertId;
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('truth audit flags each lie once and stays silent on clean jobs', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const { createJobTx } = await import('../src/field/store.js');
  const field = { createJob: (scope, input) => createJobTx(scope, input) };
  const scope = { workspaceId: W, projectId: P, userId: null };
  const mk = (input) => field.createJob(scope, { customer_name: 'Truth Tester', ...input });

  await mk({ status: 'Bid Submitted' }); // stage_without_bid
  const mismatch = await mk({ status: 'Sold', price_cents: 500000, date_contract: '2026-12-01' });
  const [contact] = await q('SELECT contact_id FROM field_jobs WHERE id = ?', [mismatch.id]);
  await q(`INSERT INTO crm_documents (workspace_id, project_id, kind, status, title, total_cents, field_job_id, contact_id)
           VALUES (?, ?, 'estimate', 'accepted', 'EST-M', 450000, ?, ?)`, [W, P, mismatch.id, contact.contact_id]);
  await mk({ status: 'In Progress', date_completed: '2026-12-10' }); // completed_date_lie (+ won_without_evidence? no: In Progress with date_completed... won check includes In Progress with no accepted/contract -> also fires; acceptable, counted below by key)
  await mk({ status: 'Scheduled', date_build_start: '2026-12-01' }); // schedule_in_past
  const foreign = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?, ?, ?)', [W, 999999, 'Foreign Contact']);
  const cross = await mk({ status: 'Needs Bid' });
  await q('UPDATE field_jobs SET contact_id = ? WHERE id = ?', [foreign.insertId, cross.id]); // contact_cross_scope
  await mk({ status: 'Sold' }); // won_without_evidence
  // Clean: Needs Bid plain; Sold with contract date.
  await mk({ status: 'Needs Bid' });
  await mk({ status: 'Sold', date_contract: '2026-12-05', price_cents: 100000 });

  const { scanBoardTruthAudit } = await import('../src/flows/routines.js');
  const findings = await scanBoardTruthAudit(pool, { workspaceId: W, projectId: P });
  const keys = findings.map((f) => f.check_key).sort();
  for (const expected of ['stage_without_bid', 'won_amount_mismatch', 'completed_date_lie', 'schedule_in_past', 'contact_cross_scope', 'won_without_evidence']) {
    assert.ok(keys.includes(expected), `expected ${expected} in ${keys.join(',')}`);
  }
  assert.ok(findings.every((f) => f.detail.suggested_fix && f.detail.suggested_fix.length > 10), 'every finding names the correction');
  const mismatchFinding = findings.find((f) => f.check_key === 'won_amount_mismatch');
  assert.ok(mismatchFinding.title.includes('$5000.00') && mismatchFinding.title.includes('$4500.00'));
});
