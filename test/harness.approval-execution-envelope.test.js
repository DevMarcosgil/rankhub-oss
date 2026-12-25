// Approval execution vs run envelope — the envelope_exhausted defect
// (Dec 22, 2026, launch day). Workbook-import approvals #396-#402 were
// queued under the session envelope 'wb-import-2026-12-22'; when the owner
// decided #400-#402 about five hours later, every decide failed with
// "Result: envelope_exhausted" and the rows were marked failed. Root cause:
// policy.js FM1 already separates AUTHORITY from RUN CONTEXT at decide time
// (executionIdentity checks envelope existence + project only), but the
// real dispatch in src/api/tools.js still RESERVED a call against the
// proposer's envelope for approval executions — and the default envelope
// wall clock is one hour (envelope_defaults.max_wall_ms), so any approval
// decided more than an hour after queueing was unexecutable even though
// approvals live 24 hours. test/harness.approval-execution.test.js pins
// FM1 with HARNESS_RUNTIME off, where dispatch never reaches the reserve
// (strict=false); this suite runs with HARNESS_RUNTIME=1 — the production
// shape — through the real executor, with a runtime-ready key like the
// connector key that queued the workbook imports.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_envelope_fix
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-env-fix';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `envfix-${seq}@example.com`, password: 'longenough123', workspaceName: `EnvFix Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `envfix-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
// A runtime-ready key (monthly budget + explicit toolkit list), the shape
// of the connector key that queued the workbook imports.
const keyAuth = async (t) => {
  const scopes = ['read', 'run', 'write', 'toolkit:harness'];
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'envfix test', scopes, maxSpendUsdMonth: 50 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });

const queuePolicyUpdate = async (t, auth, extraArgs = {}) => {
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' }, ...extraArgs }, auth });
  assert.equal(out.decision, 'queue', `expected the call to queue, got ${out.decision} (${out.reason || ''})`);
  return out.approval;
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('an approval queued in a session envelope still executes after the envelope wall clock dies (runtime on, real dispatch)', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth, { session: 'envfix-run-1' });
  assert.ok(approval.envelope_id, 'the session label bound an envelope');
  await q('UPDATE harness_run_envelopes SET started_at = DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id = ?', [approval.envelope_id]);
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', `owner signature supersedes the dead envelope (got ${done.approval.status}: ${JSON.stringify(done.approval.result || {})})`);
});

test('an approval still executes when its envelope is already marked exhausted', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth, { session: 'envfix-run-2' });
  await q("UPDATE harness_run_envelopes SET status = 'exhausted', exhausted_reason = 'call ceiling reached (500/500)' WHERE id = ?", [approval.envelope_id]);
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'envelope state is run context, not the owner\u2019s authority');
});

test('executing an approval does not consume the proposer\u2019s envelope', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth, { session: 'envfix-run-3' });
  const beforeEnv = await P.getEnvelope(t.workspaceId, approval.envelope_id);
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed');
  const afterEnv = await P.getEnvelope(t.workspaceId, approval.envelope_id);
  assert.equal(afterEnv.calls_used, beforeEnv.calls_used, 'no call was reserved or charged against the envelope');
  assert.equal(afterEnv.cost_used, beforeEnv.cost_used, 'no cost was charged against the envelope');
});
