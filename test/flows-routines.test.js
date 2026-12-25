// Routines panel + findings store (own database; skips when unavailable).
// Restored on the R-38 branch: the original file was written with the R-09
// commit but never landed in it, and the working copy was lost.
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
      email: 'routines-owner@example.com', password: 'longenough123', workspaceName: 'Routines WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'Routines Business', 'routines.example', 'crr']);
    P = proj.insertId;
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('catalog: routines are defined, flag-gated, approval-draft only', async () => {
  const { ROUTINE_CATALOG, isRoutinesEnabled, getRoutine } = await import('../src/flows/routines.js');
  assert.equal(isRoutinesEnabled({}), false);
  assert.equal(isRoutinesEnabled({ FLOWS_ROUTINES: '1' }), true);
  assert.equal(ROUTINE_CATALOG.length, 12);
  for (const r of ROUTINE_CATALOG) {
    // Every entry is flag-gated: the shared FLOWS_ROUTINES flag, or its own
    // additional flag (R-102 / FLOWS_RSI_SEO_AEO, default OFF on top).
    assert.ok(['FLOWS_ROUTINES', 'FLOWS_RSI_SEO_AEO'].includes(r.flag), `${r.key}:${r.flag}`);
    assert.ok(['flow', 'scan'].includes(r.kind));
    assert.ok(getRoutine(r.key), r.key);
  }
  const r09 = getRoutine('speed-to-lead-first-text');
  assert.equal(r09.blueprint.graph.nodes.filter((n) => n.type.startsWith('external.')).length, 1);
  assert.equal(r09.blueprint.graph.nodes.find((n) => n.type.startsWith('external.')).type, 'external.sms_draft');
});

test('findings store: record, persist across runs, resolve when gone', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { createRoutineFindingsStore } = await import('../src/flows/routines.js');
  const store = createRoutineFindingsStore({ pool });
  const scope = { workspaceId: W, projectId: P };
  const finding = {
    finding_key: 'job:1:needs-bid-aging', check_key: 'needs_bid_aging', severity: 'warn',
    title: 'Job 26-1 has sat in Needs Bid for 20 days', detail: { job_id: 1 },
  };
  let out = await store.recordScan(scope, 'board-cleanup-sweep', [finding]);
  assert.deepEqual(out, { recorded: 1, resolved: 0 });
  out = await store.recordScan(scope, 'board-cleanup-sweep', [finding]);
  assert.deepEqual(out, { recorded: 1, resolved: 0 });
  const open = await store.listFindings(scope, { routineKey: 'board-cleanup-sweep' });
  assert.equal(open.length, 1);
  assert.equal(open[0].detail.job_id, 1);
  out = await store.recordScan(scope, 'board-cleanup-sweep', []);
  assert.deepEqual(out, { recorded: 0, resolved: 1 });
  assert.equal((await store.listFindings(scope, { routineKey: 'board-cleanup-sweep' })).length, 0);
  assert.equal((await store.listFindings(scope, { routineKey: 'board-cleanup-sweep', status: 'resolved' })).length, 1);
});
