// R-01 finish — adapter DB test: getTodayData feeds the brief real routine
// findings and real callback state (own database; skip when unavailable).
process.env.FLOWS_ROUTINES = '1';

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

let pool = null;
let dbReady = false;
let scope;
let store;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool, q } = await import('../src/db.js');
    pool = getPool();
    const { createWorkspaceWithOwner } = await import('../src/auth.js');
    const { workspaceId, userId } = await createWorkspaceWithOwner({
      email: 'r01-owner@example.com', password: 'longenough123', workspaceName: 'R01 WS',
    });
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [workspaceId, 'R01 Business', 'r01.example', 'crr']);
    scope = { workspaceId, projectId: proj.insertId, userId, role: 'owner' };
    const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');
    store = createRosStoreAdapter(scope);
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('getTodayData: findings feed in, returned callback drops off', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const W = scope.workspaceId;
  const P = scope.projectId;
  // One open routine finding.
  await q(`INSERT INTO va_routine_findings (workspace_id, project_id, routine_key, finding_key, check_key, severity, title, status)
           VALUES (?, ?, 'bid-followup-cadence', 'job:1:bid-followup:day7', 'bid_followup_due', 'warn', 'Bid 26-12 is at day 9 — follow-up drafted', 'open')`, [W, P]);
  // Two missed calls: one later called back (outbound log), one still waiting.
  const { createJobTx } = await import('../src/field/store.js').catch(() => ({}));
  void createJobTx;
  const disp = await q('INSERT INTO crm_call_dispositions (workspace_id, project_id, label) VALUES (?, ?, ?)', [W, P, 'Missed']);
  const carl = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)', [W, P, 'Called Back Carl', '859-555-0101']);
  const wanda = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)', [W, P, 'Waiting Wanda', '859-555-0102']);
  await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, disposition_id, direction, called_at) VALUES (?, ?, ?, ?, 'inbound', NOW() - INTERVAL 3 HOUR)", [W, P, carl.insertId, disp.insertId]);
  await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, direction, called_at) VALUES (?, ?, ?, 'outbound', NOW() - INTERVAL 2 HOUR)", [W, P, carl.insertId]);
  await q("INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, disposition_id, direction, called_at) VALUES (?, ?, ?, ?, 'inbound', NOW() - INTERVAL 1 HOUR)", [W, P, wanda.insertId, disp.insertId]);

  const data = await store.getTodayData({ projectId: P });
  assert.equal(data.routineFindings.length, 1);
  assert.equal(data.routineFindings[0].routine_key, 'bid-followup-cadence');
  const missed = data.calls.filter((c) => c.outcome === 'missed');
  assert.equal(missed.length, 2);
  assert.equal(missed.find((c) => c.caller_name === 'Called Back Carl').returned, true);
  assert.equal(missed.find((c) => c.caller_name === 'Waiting Wanda').returned, false);

  const { buildTodayBriefViewModel } = await import('../src/ros/ros-today-engine.js');
  const vm = buildTodayBriefViewModel({ ...data, project: data.project });
  assert.equal(vm.routines.open_count, 1);
  assert.equal(vm.kpis.find((k) => k.id === 'missed_calls').value, '1');
});
