// R-101 Board Cleanup Sweep — DB tests on a dedicated test database.
// Seeds a small board in one project (plus noise in another project and
// another workspace that must never leak in), runs the sweep, and checks the
// findings and their persistence/resolution semantics.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { ensureTestDb, resetTables } from './helpers.js';
import { scanBoardCleanup, runRoutineScan, createRoutineFindingsStore, getRoutine } from '../src/flows/routines.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 7 };
let pool;
let dbReady = false;

before(async () => {
  try {
    await ensureTestDb();
    await resetTables();
    const { getPool } = await import('../src/db.js');
    pool = getPool();
    dbReady = !!pool;
  } catch {
    dbReady = false;
  }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

async function seed() {
  const W = SCOPE.workspaceId;
  const P = SCOPE.projectId;
  const now = Date.now();
  const daysAgo = (d) => new Date(now - d * 86400000);
  // Contacts: one with a phone, one without, one idle.
  const [c1] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, created_at) VALUES (?, ?, ?, ?, ?)', [W, P, 'Pat Payer', '859-555-0100', daysAgo(60)]);
  const [c2] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, created_at) VALUES (?, ?, ?, ?, ?)', [W, P, 'No Phone Ned', '', daysAgo(60)]);
  const [c3] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone, created_at) VALUES (?, ?, ?, ?, ?)', [W, P, 'Idle Irene', '859-555-0101', daysAgo(45)]);
  const job = async (code, status, extra = {}) => {
    const cols = { contact_id: c1.insertId, address: `${code} address`, date_contract: null, date_completed: null, created_at: daysAgo(5), ...extra };
    const [r] = await pool.query(
      'INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, address, date_contract, date_completed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [W, P, code, cols.contact_id, status, cols.address, cols.date_contract, cols.date_completed, cols.created_at]
    );
    return r.insertId;
  };
  const wonId = await job('26-01-Won', 'Bid Submitted', { date_contract: daysAgo(2) });
  const agingId = await job('26-02-Aging', 'Needs Bid', { created_at: daysAgo(20) });
  const dupA = await job('26-03-DupA', 'Needs Bid', { address: '9 Oak Ave' });
  const dupB = await job('26-04-DupB', 'Scheduled', { address: '9 Oak Ave' });
  const missingId = await job('26-05-Missing', 'Needs Bid', { contact_id: c2.insertId, address: '' });
  const doneId = await job('26-06-Done', 'Completed', { date_completed: daysAgo(1) });
  const canceledId = await job('26-07-Cancel', 'Canceled');
  const cleanId = await job('26-08-Clean', 'Needs Bid');
  // A draft estimate (unsent, 5 days old) on the clean job + an invoice for nobody.
  const [doc] = await pool.query(
    "INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, public_token, field_job_id, created_at) VALUES (?, ?, 'estimate', 'EST-1', 'draft', ?, 'Roof repair', 125000, ?, ?, ?)",
    [W, P, c1.insertId, 'tok-r101-draft-estimate-00000001', cleanId, daysAgo(5)]
  );
  // Unlinked photo + overdue task.
  await pool.query("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid) VALUES (?, ?, NULL, 'r101-unlinked-photo-uuid-00000001')", [W, P]);
  await pool.query('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at) VALUES (?, ?, ?, ?, ?)', [W, P, c1.insertId, 'Call the supplier', daysAgo(3)]);
  // Noise in another project + workspace: same shapes, must not appear.
  await pool.query('INSERT INTO field_jobs (workspace_id, project_id, job_code, status, created_at) VALUES (?, ?, ?, ?, ?)', [W, 99, '99-01-Noise', 'Needs Bid', daysAgo(30)]);
  await pool.query('INSERT INTO field_jobs (workspace_id, project_id, job_code, status, created_at) VALUES (?, ?, ?, ?, ?)', [9, P, '09-01-Noise', 'Needs Bid', daysAgo(30)]);
  return { wonId, agingId, dupA, dupB, missingId, doneId, canceledId, cleanId, docId: doc.insertId, idleId: c3.insertId };
}

test('catalog: R-101 is a weekly scan routine', () => {
  const r = getRoutine('R-101');
  assert.ok(r);
  assert.equal(r.kind, 'scan');
  assert.equal(r.cadence, 'weekly');
});

test('sweep finds every defect class, scoped to the one project', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const ids = await seed();
  const findings = await scanBoardCleanup(pool, SCOPE, { now: new Date() });
  const byCheck = new Map();
  for (const f of findings) {
    if (!byCheck.has(f.check_key)) byCheck.set(f.check_key, []);
    byCheck.get(f.check_key).push(f);
  }
  assert.equal(byCheck.get('won_still_bid_submitted')?.length, 1);
  assert.equal(byCheck.get('won_still_bid_submitted')[0].detail.job_id, ids.wonId);
  assert.equal(byCheck.get('needs_bid_aging')?.length, 1, 'only the 20-day Needs Bid job, not the noise projects');
  assert.equal(byCheck.get('needs_bid_aging')[0].detail.age_days, 20);
  assert.equal(byCheck.get('duplicate_jobs')?.length, 1);
  assert.deepEqual(byCheck.get('duplicate_jobs')[0].detail.job_ids.sort(), [ids.dupA, ids.dupB].sort());
  assert.equal(byCheck.get('missing_data')?.length, 1);
  assert.deepEqual(byCheck.get('missing_data')[0].detail.missing.sort(), ['address', 'phone']);
  assert.equal(byCheck.get('draft_estimate_unsent')?.length, 1);
  assert.equal(byCheck.get('draft_estimate_unsent')[0].detail.total_cents, 125000);
  assert.equal(byCheck.get('completed_not_invoiced')?.length, 1);
  assert.equal(byCheck.get('canceled_on_board')?.length, 1);
  assert.equal(byCheck.get('idle_contact')?.length, 1);
  assert.equal(byCheck.get('idle_contact')[0].detail.contact_id, ids.idleId);
  assert.equal(byCheck.get('unlinked_photos')?.length, 1);
  assert.equal(byCheck.get('unlinked_photos')[0].detail.count, 1);
  assert.equal(byCheck.get('overdue_task')?.length, 1);
});

test('run persists findings; fixing the board resolves them on the next run', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const store = createRoutineFindingsStore({ pool });
  const first = await runRoutineScan(pool, SCOPE, 'board-cleanup-sweep', {});
  assert.ok(first.recorded >= 10, `expected the full defect set, got ${first.recorded}`);
  let open = await store.listFindings(SCOPE, { routineKey: 'board-cleanup-sweep', status: 'open' });
  assert.equal(open.length, first.recorded);
  // Owner fixes two: archives the canceled job and sends the draft estimate.
  await pool.query('UPDATE field_jobs SET archived_at = NOW() WHERE workspace_id = ? AND project_id = ? AND status = ?', [SCOPE.workspaceId, SCOPE.projectId, 'Canceled']);
  await pool.query("UPDATE crm_documents SET status = 'sent' WHERE workspace_id = ? AND project_id = ? AND kind = 'estimate'", [SCOPE.workspaceId, SCOPE.projectId]);
  const second = await runRoutineScan(pool, SCOPE, 'board-cleanup-sweep', {});
  assert.equal(second.resolved, 2);
  open = await store.listFindings(SCOPE, { routineKey: 'board-cleanup-sweep', status: 'open' });
  assert.equal(open.length, first.recorded - 2);
  const resolved = await store.listFindings(SCOPE, { routineKey: 'board-cleanup-sweep', status: 'resolved' });
  assert.equal(resolved.length, 2);
});
