// Approve All (bulk decide) for the harness approval queue — DB suite.
// Design (Marcos, Dec 24, 2026, approved via mockup): an "Approve all" /
// "Deny all" action in the approvals section of BOTH shells, scoped to the
// current project + pending view. A confirm modal snapshots the pending ids
// (breakdown by tool/action/tier, soonest expiry, exclusions) — only the
// snapshot is decided. Tier 3 is NEVER bulk-decided: excluded at snapshot
// time in the UI and refused again server-side even in a forged snapshot.
// The run goes through the SAME claimAndExecute path as a single decision,
// one decision record per item, each stamped with the run's bulk_run_id.
// Owner session only: API keys (even the owner's) get owner_only, and
// delegation grants do not cover bulk.
// Proofs P1–P8 from the build brief map to the tests below.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_approveall
//     node scripts/quiet.mjs -- node --test test/harness.approve-all.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'DELEGATE', 'BRAIN', 'CUSTOM_TOOLS', 'SEATS', 'ORG']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_DELEGATION = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-approveall';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');

// Executor stub at the policy boundary (same pattern as the delegation
// suite): what is under test is the bulk decision machinery — execution
// re-enters executePayload → toolExecutor, the exact stub point the owner's
// single decision uses.
const executorCalls = [];
const executorFaults = new Map(); // approval id -> Error to throw
P.setToolExecutor(async ({ approval }) => {
  executorCalls.push(Number(approval.id));
  const fault = executorFaults.get(Number(approval.id));
  if (fault) throw fault;
  return { status: 200, body: { state: 'ok', stub: true } };
});

let app;
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `bulk-${seq}@example.com`, password: 'longenough123', workspaceName: `Bulk Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `bulk-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const keyAuth = async (t) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'bulk test', scopes: ['read', 'run', 'write', 'toolkit:harness', 'toolkit:books'], maxSpendUsdMonth: 50 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row };
};

// Queue a tool approval the no-API-key way automations do: requester is the
// owner's own session, so executionIdentity takes the no-key path and the
// owner's session is the authority — the shape of the live draft-send queue.
async function queueTool(t, { tool = 'books/receivables', action = 'mark-ar-paid', tier = 2, expiresAt = null, projectId = null } = {}) {
  const [toolkit, ...rest] = String(tool).split('/');
  return P.queueApproval(t.workspaceId, {
    projectId: projectId ?? t.projectId, tool, action, entityRef: `tool:${tool}`,
    payload: { kind: 'tool', toolkit, slug: rest.join('/'), args: { project: projectId ?? t.projectId, run: true, confirm: true, action, params: {} } },
    requester: { kind: 'session', user_id: t.userId },
    tier, reason: 'approve-all test fixture', facts: [`${tool} (${action}) — Tier ${tier}: fixture`],
    ...(expiresAt ? { expiresAt } : {}),
  });
}

const bulkViaTool = (t, auth, ids, decision = 'approve', extra = {}) =>
  runTool({ auth, toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'decide-bulk', decision, approval_ids: ids, ...extra } });
const resultFor = (res, id) => (res.body?.results || []).find((r) => Number(r.id) === Number(id));

before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { if (app) await app.close(); await closePool(); });
beforeEach(async () => { await resetTables(); executorCalls.length = 0; executorFaults.clear(); });

test('P1: bulk approve executes every pending Tier-2 item in the snapshot; each decision record carries the same bulk_run_id', async () => {
  const t = await tenant();
  const items = [];
  for (let i = 0; i < 5; i++) items.push(await queueTool(t));
  const res = await bulkViaTool(t, ownerAuth(t), items.map((a) => a.id), 'approve', { bulk_run_id: 'bulk_p1_run' });
  assert.equal(res.status, 200, `bulk approve answers 200, got ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  assert.equal(res.body.bulk_run_id, 'bulk_p1_run');
  assert.equal(res.body.counts.approved, 5);
  assert.equal(res.body.counts.failed, 0);
  assert.equal(executorCalls.length, 5, 'the executor ran once per item — no shortcut around per-item execution');
  for (const a of items) {
    const after = await P.getApproval(t.workspaceId, a.id);
    assert.equal(after.status, 'executed');
    assert.equal(after.decision?.bulk_run_id, 'bulk_p1_run', 'the decision record is stamped with the bulk run id');
    assert.equal(resultFor(res, a.id)?.outcome, 'approved');
  }
});

test('P1b: bulk deny rejects the snapshot items and stamps the same bulk_run_id', async () => {
  const t = await tenant();
  const a = await queueTool(t); const b = await queueTool(t);
  const res = await bulkViaTool(t, ownerAuth(t), [a.id, b.id], 'deny', { bulk_run_id: 'bulk_p1b_run' });
  assert.equal(res.status, 200);
  assert.equal(res.body.counts.denied, 2);
  assert.equal(executorCalls.length, 0, 'a deny never executes the payload');
  for (const item of [a, b]) {
    const after = await P.getApproval(t.workspaceId, item.id);
    assert.equal(after.status, 'rejected');
    assert.equal(after.decision?.bulk_run_id, 'bulk_p1b_run');
  }
});

test('P2: a forged snapshot containing a Tier 3 id — the Tier 3 item is refused, the rest execute', async () => {
  const t = await tenant();
  const a = await queueTool(t);
  const tier3 = await queueTool(t, { action: 'delete-thing', tier: 3 });
  const b = await queueTool(t);
  const res = await bulkViaTool(t, ownerAuth(t), [a.id, tier3.id, b.id], 'approve', { bulk_run_id: 'bulk_p2_run' });
  assert.equal(res.status, 200);
  const r3 = resultFor(res, tier3.id);
  assert.equal(r3?.outcome, 'refused', 'Tier 3 is refused by the bulk run');
  assert.equal(r3?.code, 'tier3_not_bulk_decidable');
  assert.equal((await P.getApproval(t.workspaceId, tier3.id)).status, 'pending', 'the Tier 3 item stays queued for a single owner decision');
  assert.equal((await P.getApproval(t.workspaceId, a.id)).status, 'executed');
  assert.equal((await P.getApproval(t.workspaceId, b.id)).status, 'executed');
  assert.ok(!executorCalls.includes(Number(tier3.id)), 'the Tier 3 payload never executed');
});

test('P3: an approval created after the snapshot is not decided by the run', async () => {
  const t = await tenant();
  const a = await queueTool(t); const b = await queueTool(t);
  const snapshot = [a.id, b.id]; // the modal snapshot
  const late = await queueTool(t); // arrives after the snapshot was taken
  const res = await bulkViaTool(t, ownerAuth(t), snapshot, 'approve', { bulk_run_id: 'bulk_p3_run' });
  assert.equal(res.status, 200);
  assert.equal(res.body.counts.approved, 2);
  assert.equal((await P.getApproval(t.workspaceId, late.id)).status, 'pending', 'the late arrival is untouched');
  assert.ok(!res.body.results.some((r) => Number(r.id) === Number(late.id)), 'the late arrival is not in the run results');
});

test('P4: an expired item in the snapshot is skipped with a reason; the run completes', async () => {
  const t = await tenant();
  const stale = await queueTool(t, { expiresAt: new Date(Date.now() - 60000) });
  const good = await queueTool(t);
  const res = await bulkViaTool(t, ownerAuth(t), [stale.id, good.id], 'approve', { bulk_run_id: 'bulk_p4_run' });
  assert.equal(res.status, 200);
  const rs = resultFor(res, stale.id);
  assert.equal(rs?.outcome, 'skipped');
  assert.match(rs?.reason || '', /expired/i);
  assert.equal((await P.getApproval(t.workspaceId, stale.id)).status, 'expired');
  assert.equal((await P.getApproval(t.workspaceId, good.id)).status, 'executed');
});

test('P5: an already-decided item in the snapshot is skipped — no double execution; re-running the snapshot is idempotent', async () => {
  const t = await tenant();
  const a = await queueTool(t); const b = await queueTool(t);
  await P.executeApproval(t.workspaceId, a.id, { auth: ownerAuth(t), projectId: t.projectId });
  assert.equal(executorCalls.filter((id) => id === Number(a.id)).length, 1);
  const res = await bulkViaTool(t, ownerAuth(t), [a.id, b.id], 'approve', { bulk_run_id: 'bulk_p5_run' });
  assert.equal(res.status, 200);
  assert.equal(resultFor(res, a.id)?.outcome, 'skipped');
  assert.equal(resultFor(res, b.id)?.outcome, 'approved');
  assert.equal(executorCalls.filter((id) => id === Number(a.id)).length, 1, 'the decided item did not execute twice');
  const again = await bulkViaTool(t, ownerAuth(t), [a.id, b.id], 'approve', { bulk_run_id: 'bulk_p5_run2' });
  assert.equal(again.body.counts.approved, 0);
  assert.equal(again.body.counts.skipped, 2);
});

test('P6: an executor failure is recorded per item and the run continues; retry-failed re-runs only the failed id and succeeds once the fault clears', async () => {
  const t = await tenant();
  const bad = await queueTool(t); const good = await queueTool(t);
  executorFaults.set(Number(bad.id), Object.assign(new Error('stub executor boom'), { code: 'execution_failed' }));
  const res = await bulkViaTool(t, ownerAuth(t), [bad.id, good.id], 'approve', { bulk_run_id: 'bulk_p6_run' });
  assert.equal(res.status, 200);
  const rb = resultFor(res, bad.id);
  assert.equal(rb?.outcome, 'failed');
  assert.match(rb?.reason || '', /stub executor boom/);
  assert.equal(resultFor(res, good.id)?.outcome, 'approved', 'the run continues past the failure');
  const failedRow = await P.getApproval(t.workspaceId, bad.id);
  assert.equal(failedRow.status, 'failed');
  assert.equal(failedRow.decision?.bulk_run_id, 'bulk_p6_run', 'the failed item carries the bulk stamp — that is what makes it retryable');
  executorFaults.clear();
  const retry = await bulkViaTool(t, ownerAuth(t), [bad.id], 'approve', { bulk_run_id: 'bulk_p6_retry' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.results.length, 1, 'the retry run covers only the failed id');
  assert.equal(resultFor(retry, bad.id)?.outcome, 'approved');
  assert.equal((await P.getApproval(t.workspaceId, bad.id)).status, 'executed');
});

test('P7: bulk decide via an API key is refused owner_only and decides nothing — grants do not cover bulk either', async () => {
  const t = await tenant();
  const a = await queueTool(t);
  const auth = await keyAuth(t);
  const res = await bulkViaTool(t, auth, [a.id], 'approve', { bulk_run_id: 'bulk_p7_run' });
  assert.equal(res.status, 403, `an API key bulk decide is refused, got ${res.status}: ${JSON.stringify(res.body).slice(0, 200)}`);
  assert.match(JSON.stringify(res.body), /owner_only/);
  assert.equal((await P.getApproval(t.workspaceId, a.id)).status, 'pending');
  await assert.rejects(
    () => P.decideApprovalsBulk(t.workspaceId, [a.id], { decision: 'approve', auth, projectId: t.projectId }),
    (e) => e.code === 'owner_only',
  );
  assert.equal((await P.getApproval(t.workspaceId, a.id)).status, 'pending');
});

test('P7b: a chunk larger than the per-call cap is refused by name, not silently truncated', async () => {
  const t = await tenant();
  const a = await queueTool(t);
  const ids = Array.from({ length: P.BULK_CHUNK_MAX + 1 }, (_, i) => Number(a.id) + i + 1000);
  await assert.rejects(
    () => P.decideApprovalsBulk(t.workspaceId, ids, { decision: 'approve', auth: ownerAuth(t), projectId: t.projectId }),
    (e) => e.code === 'bulk_chunk_too_large',
  );
});

test('P8: both shells render the Approve all / Deny all bar, the snapshot, and the bulk wiring', async () => {
  const t = await tenant();
  await queueTool(t);
  await queueTool(t, { action: 'delete-thing', tier: 3 });
  const cookie = 'rh_session=' + signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const b = createBrowser(app, { cookie });
  const classic = await b.get(`/harness/approvals?project=${t.projectId}`);
  assert.equal(classic.statusCode, 200, `Classic approvals page loads, got ${classic.statusCode}`);
  assert.match(classic.body, /Approve all/, 'Classic shows Approve all');
  assert.match(classic.body, /Deny all/, 'Classic shows Deny all');
  assert.match(classic.body, /decide-bulk/, 'Classic is wired to the bulk endpoint');
  assert.match(classic.body, /data-bulk-snapshot/, 'Classic embeds the snapshot');
  assert.match(classic.body, /decided one by one/, 'Classic names the Tier 3 exclusion');
  const ros = await b.get(`/ros/settings/ai-permissions?project=${t.projectId}`);
  assert.equal(ros.statusCode, 200, `ROS permissions page loads, got ${ros.statusCode}`);
  assert.match(ros.body, /Approve all/, 'ROS shows Approve all');
  assert.match(ros.body, /Deny all/, 'ROS shows Deny all');
  assert.match(ros.body, /decide-bulk/, 'ROS is wired to the bulk endpoint');
  assert.match(ros.body, /data-bulk-snapshot/, 'ROS embeds the snapshot');
  assert.match(ros.body, /decided one by one/, 'ROS names the Tier 3 exclusion');
});
