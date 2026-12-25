// Owner-decide vs requester key-state fix (Dec 21, 2026) — the decide path's
// executionIdentity() refused an owner-session decision with key_not_ready
// whenever the REQUESTING API key was not runtime-ready, even though the
// decider had already passed reviewedDecision() → humanOwner(auth, ws): a
// direct owner session of the OWNING workspace. Live shape: approvals
// #257/#258 (Project 22, crm/opportunities create-deal, Tier 3) were queued
// Dec 20, 2026 by the pre-runtime MASTER key. A master key is never
// runtime-ready (runtimeKeyReady() refuses is_master outright, and a master
// carries no per-key budget/tool list), so every owner tap on those items
// was refused pre-claim with "The requesting API key is not runtime-ready.
// Queue the action again with a ready key." — the owner clicks Approve and
// the tile stays pending: "not approved."
// Runtime-readiness is a CONFIGURATION property of a live key (budget and
// explicit tool list set, or not), not a liveness or authority revocation.
// What still refuses, unchanged: a revoked or expired requester key
// (key_revoked / key_expired — affirmative owner/security acts), the key's
// scope narrowing or drift (key_scope_changed / scopes_changed), a
// deactivated requester (requester_inactive), a key that changed hands
// (requester_mismatch), FM2 material policy changes, payload validation,
// FM5 idempotency, cross-workspace decisions, and the delegated-run path in
// full (a run's approvals re-enter as the run's worker; runs are only ever
// started by runtime-ready keys, src/harness/delegated-worker.js).
// Execution identity: dispatch refuses a non-runtime-ready api-key actor
// outright (src/api/tools.js runtime_key_required gate), so a not-ready
// requester cannot be the execution vehicle. The reviewed action executes
// under the OWNER's session authority with the approval as provenance (the
// harnessApproval marker carries the approval id and the decider) — the
// same actor the no-API-key path returns, live-proven by #214/#267.
// Run with its own database (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-aod';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `aod-${seq}@example.com`, password: 'longenough123', workspaceName: `AOD Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `aod-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });

// The #257/#258 queueing shape: a Tier 3 action queued through the gateway by
// the workspace's master key (the pre-runtime key). harness/policy update is
// the executable stand-in (same fixture as the FM / session-binding suites);
// the refusal under test sits in executionIdentity, before dispatch, and is
// tool-independent.
const POLICY_UPDATE_ARGS = (t) => ({ project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } });
async function queueAsMasterKey(t) {
  const mk = await K.createMasterKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'aod master' });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [mk.id]);
  assert.equal(Number(row.is_master), 1, 'fixture key is the master key');
  assert.equal(K.runtimeKeyReady(row), false, 'a master key is never runtime-ready — the #257/#258 shape');
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: K.parseKeyScopes(row.scopes), apiKeyId: mk.id, apiKey: row };
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: POLICY_UPDATE_ARGS(t), auth });
  assert.equal(out.decision, 'queue', 'the master-key call queues a Tier 3 approval');
  assert.equal(out.approval.requester?.api_key_id, mk.id, 'the stored requester is the master key');
  return { approval: out.approval, keyId: mk.id, row };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- the bug: owner click, live-but-not-ready requester key ----------------

test('OD1: an approval queued by the master key is decidable and executes on the owner\u2019s tap', async () => {
  const t = await tenant();
  const { approval } = await queueAsMasterKey(t);
  assert.equal(approval.status, 'pending');
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'owner signature executes a master-key-queued item under runtime');
  const after = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(after.status, 'executed');
});

test('OD2: a live scoped key without a budget (not runtime-ready) does not block the owner either', async () => {
  const t = await tenant();
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'aod no-budget', scopes: ['read', 'run', 'write'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  assert.equal(K.runtimeKeyReady(row), false, 'no monthly budget set: not runtime-ready');
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: K.parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: POLICY_UPDATE_ARGS(t), auth });
  assert.equal(out.decision, 'queue');
  const done = await decide(t, out.approval);
  assert.equal(done.approval.status, 'executed');
});

// ---------------- negatives: the fix widens nothing else ----------------

test('OD3: the owner of a DIFFERENT workspace cannot decide the master-key-queued item', async () => {
  const a = await tenant();
  const b = await tenant();
  const { approval } = await queueAsMasterKey(a);
  await assert.rejects(
    P.executeApproval(b.workspaceId, approval.id, { auth: ownerAuth(b), projectId: b.projectId, reviewHash: approval.review_hash }),
    (e) => ['not_found', 'owner_only'].includes(e.code));
  assert.equal((await P.getApproval(a.workspaceId, approval.id)).status, 'pending');
});

test('OD4: an API-key decider is still refused owner_only — keys never decide', async () => {
  const t = await tenant();
  const { approval, row } = await queueAsMasterKey(t);
  const keyAuth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: K.parseKeyScopes(row.scopes), apiKeyId: row.id, apiKey: row };
  await assert.rejects(
    P.executeApproval(t.workspaceId, approval.id, { auth: keyAuth, projectId: t.projectId, reviewHash: approval.review_hash }),
    (e) => e.code === 'owner_only');
  assert.equal((await P.getApproval(t.workspaceId, approval.id)).status, 'pending');
});

test('OD5: a REVOKED requester key still refuses key_revoked for an owner decider', async () => {
  const t = await tenant();
  const { approval, keyId } = await queueAsMasterKey(t);
  await q('UPDATE api_keys SET revoked_at = NOW() WHERE workspace_id = ? AND id = ?', [t.workspaceId, keyId]);
  await assert.rejects(decide(t, approval), (e) => e.code === 'key_revoked');
  const after = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(after.status, 'pending', 'an authority refusal never decides the item');
  assert.equal(after.decision?.attempts?.at(-1)?.code, 'key_revoked', 'the refusal is recorded on the record');
});

test('OD6: an EXPIRED requester key still refuses key_expired for an owner decider', async () => {
  const t = await tenant();
  const { approval, keyId } = await queueAsMasterKey(t);
  await q('UPDATE api_keys SET expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE workspace_id = ? AND id = ?', [t.workspaceId, keyId]);
  await assert.rejects(decide(t, approval), (e) => e.code === 'key_expired');
  assert.equal((await P.getApproval(t.workspaceId, approval.id)).status, 'pending');
});

test('OD7: a requester key whose scopes no longer allow the tool still refuses key_scope_changed', async () => {
  const t = await tenant();
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'aod scoped', scopes: ['read', 'run', 'write', 'toolkit:harness'], maxSpendUsdMonth: 10 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  assert.equal(K.runtimeKeyReady(row), true, 'fixture key starts runtime-ready');
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: K.parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row };
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: POLICY_UPDATE_ARGS(t), auth });
  assert.equal(out.decision, 'queue');
  // Narrow the key after queueing: the harness toolkit grant is removed.
  const narrowed = JSON.stringify(['read', 'run', 'write', 'toolkit:crm']);
  await q('UPDATE api_keys SET scopes = ? WHERE workspace_id = ? AND id = ?', [narrowed, t.workspaceId, k.id]);
  await assert.rejects(decide(t, out.approval), (e) => e.code === 'key_scope_changed');
  assert.equal((await P.getApproval(t.workspaceId, out.approval.id)).status, 'pending');
});

test('OD8: FM5 — a second decide on the executed item reports already_decided with its state', async () => {
  const t = await tenant();
  const { approval } = await queueAsMasterKey(t);
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed');
  await assert.rejects(decide(t, approval), (e) => e.code === 'already_decided' && e.approval_status === 'executed');
});
