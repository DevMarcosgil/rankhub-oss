// Session-binding refusal fix (Dec 20, 2026) — the decide path's
// executionIdentity() bound an approval with NO requesting API key to the
// exact session that queued it: requester kind had to be 'session' and
// requester.user_id had to equal the decider's. But the decider has already
// passed reviewedDecision() → humanOwner(auth, ws) — a direct owner session
// of the OWNING workspace — before executionIdentity runs. The extra binding
// made every approval queued by the workspace's own automations undecidable
// by its owner: the shift-review routine queues SOP proposals with
// requester {kind:'routine', routine:'shift-review'} and no api_key_id
// (src/harness/shift-review.js → proposeSop), and the owner's own taps on
// live approvals #214 (Project 1) and #221 (Project 22) were refused with
// "This approval was requested in a different owner session than the one
// deciding it. Queue the action again."
// The contract pinned here: when no API key requested the action, a direct
// owner session of the owning workspace decides regardless of requester
// kind/session — requester identity is provenance, not authority. The
// API-key path below it (key_revoked / key_expired / key_not_ready /
// key_scope_changed / scopes_changed / requester_inactive / the
// key-principal requester_mismatch checks) is untouched, and a foreign
// workspace's owner still cannot decide the item.
// Run with its own database (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-asb';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const SOPS = await import('../src/harness/sops.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `asb-${seq}@example.com`, password: 'longenough123', workspaceName: `ASB Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `asb-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'asb test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });

// The #214 draft, verbatim shape: shift-review's SOP for harness/routines.
const ROUTINE_DRAFT = {
  slug: 'auto-harness-routines',
  title: 'How harness/routines work gets done here',
  description: 'Distilled by shift review from 124 harness/routines actions in the last 24h.',
  body_md: '# How harness/routines work gets done here\n\nDistilled by shift review from 124 recorded harness/routines actions in the last 24h.\n\n1. Routine scan sweep (6 routine(s)): 2 finding(s) recorded, 1 resolved\n',
  references: [],
};
const queueRoutineProposal = (t) => SOPS.proposeSop(t.workspaceId, t.projectId, ROUTINE_DRAFT,
  { requester: { kind: 'routine', routine: 'shift-review' }, source: 'shift-review routine' });

const queuePolicyUpdateAs = (t, requester) => P.queueApproval(t.workspaceId, {
  projectId: t.projectId, tool: 'harness/policy', action: 'update',
  payload: { kind: 'tool', toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } },
  requester, tier: 3, reason: 'test fixture',
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- the #214 shape: a routine queued it, the owner decides ----------------

test('SB1: an SOP proposal queued by the shift-review routine is decidable by the workspace owner', async () => {
  const t = await tenant();
  const approval = await queueRoutineProposal(t);
  assert.equal(approval.status, 'pending');
  assert.equal(approval.tool, 'harness/sop-propose');
  assert.equal(approval.requester?.kind, 'routine', 'the stored requester is the routine, as on #214');
  assert.equal(approval.requester?.api_key_id ?? null, null, 'no API key requested this action');
  assert.equal((await SOPS.listSops(t.workspaceId, t.projectId)).length, 0, 'the draft is not live before the decision');
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'owner signature decides a routine-queued item');
  const sops = await SOPS.listSops(t.workspaceId, t.projectId);
  assert.equal(sops.length, 1, 'approval publishes the SOP');
  assert.equal(sops[0].slug, 'auto-harness-routines');
});

test('SB2: a session-queued item naming a different user is decidable by the workspace owner', async () => {
  const t = await tenant();
  const approval = await queuePolicyUpdateAs(t, { api_key_id: null, user_id: t.userId + 424242, kind: 'session', role_id: null });
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'the requester session identity is provenance, not authority');
});

test('SB3: a session-queued item from the owner themselves still decides (no regression)', async () => {
  const t = await tenant();
  const approval = await queuePolicyUpdateAs(t, { api_key_id: null, user_id: t.userId, kind: 'session', role_id: null });
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed');
});

// ---------------- negatives: the fix widens nothing else ----------------

test('SB4: the owner of a DIFFERENT workspace cannot decide the routine-queued item', async () => {
  const a = await tenant();
  const b = await tenant();
  const approval = await queueRoutineProposal(a);
  await assert.rejects(
    P.executeApproval(b.workspaceId, approval.id, { auth: ownerAuth(b), projectId: b.projectId, reviewHash: approval.review_hash }),
    (e) => ['not_found', 'owner_only'].includes(e.code),
    'a foreign workspace owner is refused before identity is even compared');
  const after = await P.getApproval(a.workspaceId, approval.id);
  assert.equal(after.status, 'pending', 'the item stays pending and undecided');
  assert.equal((await SOPS.listSops(a.workspaceId, a.projectId)).length, 0, 'nothing published');
});

test('SB5: a revoked requester key still refuses key_revoked (API-key path untouched)', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t);
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } }, auth });
  assert.equal(out.decision, 'queue');
  await q('UPDATE api_keys SET revoked_at = NOW() WHERE workspace_id = ? AND id = ?', [t.workspaceId, keyId]);
  await assert.rejects(decide(t, out.approval), (e) => e.code === 'key_revoked');
  const after = await P.getApproval(t.workspaceId, out.approval.id);
  assert.equal(after.status, 'pending', 'an authority refusal never decides the item');
  assert.equal(after.decision?.attempts?.at(-1)?.code, 'key_revoked', 'the refusal is recorded on the record');
});
