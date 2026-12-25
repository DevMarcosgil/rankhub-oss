// Approval delegation (HARNESS_DELEGATION) — DB suite. Owner delegation
// grants let the owner's agent decide QUEUED approvals for named, delegable
// action classes inside named envelopes, through the SAME approval record
// and the SAME execution path the owner uses — never a shadow path, never
// Tier 3. Proven here against fixtures shaped exactly like the three real
// approvals that bottlenecked on Dec 24, 2026: #437 (grow/gtm-harness
// attach-runner, Project 2), #438/#439 (grow/lead-builder
// backfill-contact-locations, Projects 1+2) — all queued at Tier 3 under the
// old unclassified default, all Tier 2 under the new explicit table.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3309/rankhub_test_deleg \
//     node scripts/quiet.mjs -- node --test test/harness.delegation.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_DELEGATION = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-deleg';
process.env.GTM_HARNESS = '1';
process.env.GTM_RUNNERS = '1';
process.env.LEAD_BUILDER = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const { config } = await import('../src/config.js');

// The approval executor is stubbed at the policy boundary: what is under
// test is WHO may decide and through which record — execution re-enters the
// same executePayload path the owner's decision uses (proven end-to-end by
// harness.approval-execution.test.js with the real dispatcher).
const executorCalls = [];
P.setToolExecutor(async ({ approval }) => {
  executorCalls.push({ id: Number(approval.id), tool: approval.tool, action: approval.action });
  return { status: 200, body: { state: 'ok', stub: true } };
});

const INSTRUCTION = 'Marcos, Dec 24 2026: "I say approve you click them"';
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `deleg-${seq}@example.com`, password: 'longenough123', workspaceName: `Deleg Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `deleg-${seq}.example`]);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Second', `deleg2-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), project2Id: Number(p2.insertId), workspace, user };
}
const keyAuth = async (t) => {
  const scopes = ['read', 'run', 'write', 'toolkit:grow', 'toolkit:harness'];
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'deleg test', scopes, maxSpendUsdMonth: 50 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseKeyScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });

// Queue a call the way the pre-fix system queued it: an owner tier override
// raises the tool to Tier 3 for the queue call (the stored record is then
// indistinguishable from #437/#438/#439: tier 3, unclassified-era payload),
// then the override is removed so CURRENT classification governs delegation.
async function queueAsTier3(t, auth, tool, action, params) {
  await P.savePolicy(t.workspaceId, { tier_overrides: { [tool]: 3 } }, { userId: t.userId });
  try {
    const out = await P.evaluateCall({
      workspaceId: t.workspaceId, projectId: t.projectId, tool, action, run: true,
      args: { project: t.projectId, session: `deleg-${seq}-${action}`, run: true, confirm: true, action, params }, auth,
    });
    assert.equal(out.decision, 'queue', `expected ${tool} ${action} to queue under the override, got ${out.decision}`);
    return out.approval;
  } finally {
    await P.savePolicy(t.workspaceId, { tier_overrides: { [tool]: null } }, { userId: t.userId });
  }
}

async function directQueue(t, keyId, { tool, action, tier = 3, projectId = null, args = {} }) {
  const toolkit = String(tool).split('/')[0];
  const slug = String(tool).split('/').slice(1).join('/');
  return P.queueApproval(t.workspaceId, {
    projectId: projectId ?? t.projectId, tool, action, entityRef: `tool:${tool}`,
    payload: { kind: 'tool', toolkit, slug, args: { project: projectId ?? t.projectId, run: true, confirm: true, action, ...args } },
    requester: { api_key_id: keyId, user_id: t.userId, kind: 'api-key', role_id: null, scopes_hash: null },
    tier, reason: 'test fixture shaped like a pre-fix queued approval', facts: [`${tool} (${action}) — Tier ${tier}: test fixture`],
  });
}

const makeGrant = (t, patch = {}) => P.createDelegationGrant(t.workspaceId, {
  label: 'GTM + Lead Builder routine writes',
  classes: [{ tool: 'grow/gtm-harness', actions: ['attach-runner', 'run-waterfall'] }],
  project_ids: [t.projectId], max_amount_usd: null, instruction_ref: INSTRUCTION, ...patch,
}, { auth: ownerAuth(t) });

const decideGrant = (t, auth, approval, extra = {}) => P.decideApprovalUnderGrant(t.workspaceId, approval.id, { auth, projectId: approval.project_id, ...extra });
const refusal = async (promise, code) => {
  try { await promise; } catch (e) { assert.equal(e.code, code, `expected refusal ${code}, got ${e.code}: ${e.message}`); return e; }
  assert.fail(`expected refusal ${code}, but the call succeeded`);
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); executorCalls.length = 0; });

test('(a)+(f) a pre-fix-shaped attach-runner approval (#437) executes under a covering grant — through the approvals tool, on the same record, with the full audit trail', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const approval = await queueAsTier3(t, auth, 'grow/gtm-harness', 'attach-runner', { campaign_id: 1, item_id: 12 });
  assert.equal(approval.tier, 3, 'the fixture stored Tier 3, like #437');
  const grant = await makeGrant(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve-under-grant', approval_id: approval.id, instruction_ref: 'chat: approve' } });
  assert.equal(res.status, 200, `the agent click executes, got ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  const after = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(after.status, 'executed', 'the SAME approval record executed — no shadow path');
  assert.equal(after.decision?.by?.via, 'delegation_grant', 'the decision is marked agent-decided-under-grant');
  assert.equal(after.decision?.grant_id, grant.id, 'the decision names the grant');
  assert.equal(after.decision?.instruction_ref, 'chat: approve', 'the decision names the owner instruction for this click');
  assert.equal(after.delegated_decision?.grant_id, grant.id, 'the read model surfaces the delegated decision for both shells');
  assert.equal(executorCalls.length, 1, 'the stored payload executed exactly once');
  assert.equal(executorCalls[0].id, approval.id);
  const audit = await W.listEntries(t.workspaceId, { projectId: t.projectId, state: 'agent_decided' });
  assert.ok(audit.some((e) => String(e.summary || '').includes(grant.id) && String(e.summary || '').includes(`#${approval.id}`)), 'a work-log audit entry names the grant, the action and the approval');
});

test('(f) pre-fix-shaped backfill approvals (#438/#439) execute under a covering grant in both projects', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  const a1 = await directQueue(t, keyId, { tool: 'grow/lead-builder', action: 'backfill-contact-locations', projectId: t.projectId });
  const a2 = await directQueue(t, keyId, { tool: 'grow/lead-builder', action: 'backfill-contact-locations', projectId: t.project2Id });
  await makeGrant(t, { classes: [{ tool: 'grow/lead-builder', actions: ['backfill-contact-locations'] }], project_ids: [t.projectId, t.project2Id] });
  for (const a of [a1, a2]) {
    const out = await decideGrant(t, auth, a);
    assert.equal(out.approval.status, 'executed', `backfill in project ${a.project_id} executed under the grant`);
    assert.equal(out.approval.decision?.by?.via, 'delegation_grant');
    assert.equal(out.approval.decision?.instruction_ref, INSTRUCTION, 'with no per-click instruction, the grant carries the owner instruction reference');
  }
  assert.equal(executorCalls.length, 2);
});

test('(b) with NO grant, the same write still queues for the owner — and the owner path decides it exactly as before', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const approval = await queueAsTier3(t, auth, 'grow/gtm-harness', 'attach-runner', { campaign_id: 1, item_id: 12 });
  await refusal(decideGrant(t, auth, approval), 'no_covering_grant');
  let now = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(now.status, 'pending', 'no grant → still queued for the owner');
  assert.equal(executorCalls.length, 0, 'nothing executed');
  const done = await P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });
  assert.equal(done.approval.status, 'executed', 'the owner decision path is unchanged');
  assert.equal(done.approval.decision?.by?.kind, 'session', 'an owner decision reads as an owner decision, not a delegated one');
});

test('(c) Tier 3 NEVER executes under a grant — not at creation, not with a forged grant, not for sends', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  await refusal(P.createDelegationGrant(t.workspaceId, {
    label: 'money', classes: [{ tool: 'harness/payouts', actions: ['create'] }], instruction_ref: INSTRUCTION,
  }, { auth: ownerAuth(t) }), 'grant_covers_tier3');
  // A forged grant written straight into the policy record still cannot decide a Tier 3 item.
  await P.savePolicy(t.workspaceId, { delegation_grants: [{
    id: 'dg_forged', label: 'forged', classes: [{ tool: 'harness/payouts', actions: ['create'] }],
    project_ids: null, max_amount_usd: null, instruction_ref: 'forged', created_by: t.userId, created_at: new Date().toISOString(), expires_at: null, revoked_at: null,
  }] }, { userId: t.userId });
  const money = await directQueue(t, keyId, { tool: 'harness/payouts', action: 'create', args: { params: { amount_cents: 100 } } });
  await refusal(decideGrant(t, auth, money), 'tier3_not_delegable');
  assert.equal((await P.getApproval(t.workspaceId, money.id)).status, 'pending', 'the money item still waits for the owner');
  const send = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'crm/email-out', action: 'send', entityRef: 'email_message:1',
    payload: { kind: 'email_send', message_id: 1, email_digest: 'x' },
    requester: { api_key_id: keyId, user_id: t.userId, kind: 'api-key' }, tier: 3, reason: 'send fixture', facts: ['send fixture'],
  });
  await refusal(decideGrant(t, auth, send), 'not_delegable_kind');
  assert.equal((await P.getApproval(t.workspaceId, send.id)).status, 'pending', 'a send still waits for the owner');
  assert.equal(executorCalls.length, 0, 'nothing executed');
});

test('(d) out-of-envelope attempts refuse: wrong project, and amount over the grant cap', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  await makeGrant(t, { project_ids: [t.project2Id] });
  const wrongProject = await directQueue(t, keyId, { tool: 'grow/gtm-harness', action: 'attach-runner', projectId: t.projectId });
  await refusal(decideGrant(t, auth, wrongProject), 'no_covering_grant');
  assert.equal((await P.getApproval(t.workspaceId, wrongProject.id)).status, 'pending');
  await makeGrant(t, { label: 'capped runs', classes: [{ tool: 'grow/lead-builder', actions: ['run'] }], project_ids: [t.projectId], max_amount_usd: 5 });
  const overCap = await directQueue(t, keyId, { tool: 'grow/lead-builder', action: 'run', args: { amount_usd: 50, params: { campaign_id: 1 } } });
  const e = await refusal(decideGrant(t, auth, overCap), 'no_covering_grant');
  assert.match(e.message, /cap|envelope/i, 'the refusal names the envelope it broke');
  assert.equal(executorCalls.length, 0, 'nothing executed');
});

test('(e) revocation is immediate, and grants are owner-only to create and revoke', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  await refusal(P.createDelegationGrant(t.workspaceId, {
    label: 'agent-made', classes: [{ tool: 'grow/gtm-harness', actions: ['attach-runner'] }], instruction_ref: INSTRUCTION,
  }, { auth }), 'owner_only');
  const grant = await makeGrant(t);
  await refusal(P.revokeDelegationGrant(t.workspaceId, grant.id, { auth }), 'owner_only');
  const approval = await directQueue(t, keyId, { tool: 'grow/gtm-harness', action: 'attach-runner' });
  const okOut = await decideGrant(t, auth, approval);
  assert.equal(okOut.approval.status, 'executed', 'the grant decides while it stands');
  const grant2 = await makeGrant(t, { label: 'second' });
  await P.revokeDelegationGrant(t.workspaceId, grant.id, { auth: ownerAuth(t) });
  await P.revokeDelegationGrant(t.workspaceId, grant2.id, { auth: ownerAuth(t) });
  const approval2 = await directQueue(t, keyId, { tool: 'grow/gtm-harness', action: 'attach-runner' });
  await refusal(decideGrant(t, auth, approval2), 'no_covering_grant');
  assert.equal((await P.getApproval(t.workspaceId, approval2.id)).status, 'pending', 'after revocation the next decision refuses and the item waits for the owner');
});

test('guards: an owner session cannot use the grant path, and the flag off refuses every grant decision', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  await makeGrant(t);
  const approval = await directQueue(t, keyId, { tool: 'grow/gtm-harness', action: 'attach-runner' });
  await refusal(P.decideApprovalUnderGrant(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId }), 'agent_credential_required');
  config.harness.delegation = false;
  try {
    await refusal(decideGrant(t, auth, approval), 'delegation_disabled');
  } finally { config.harness.delegation = true; }
  assert.equal((await P.getApproval(t.workspaceId, approval.id)).status, 'pending', 'nothing decided while the flag is off');
  assert.equal(executorCalls.length, 0);
});
