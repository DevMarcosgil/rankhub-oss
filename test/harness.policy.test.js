// Harness Wave 3 — Policy Engine + Owner Approval Queue (HARNESS_POLICY). The deterministic
// gateway in the central dispatch: Tier 0-3 classification for every tool/action (never from
// model-supplied fields), per-run budget envelopes, per-role monthly budgets on the 80/100
// rule, and the expiring owner approval queue that executes a stored call exactly once.
// email-out reads its channel gates from the same policy (defaults = the existing chain).
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w3policy
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w3';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const OUT = await import('../src/crm/email-out.js');
const { monthStartUtc } = await import('../src/plans.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w3-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W3 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w3-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w3 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };
const seedRoleCost = (t, roleId, costUsd) => W.writeEntry({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'seo/audit', actor: {}, request: {}, response: {},
  approver: { kind: 'auto' }, resultState: { state: 'spent' }, state: 'spent',
  summary: `seed spend for ${roleId}`, roleId, costUsd, verified: V,
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { OUT.setTransport(null); await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- classification fixtures (pure) ----------------

test('classification fixtures: tiers resolve by kind of action, never by model say-so', () => {
  const c = (tool, action, extra = {}) => P.classifyCall({ tool, action, run: extra.run ?? true, args: extra.args || {} });
  assert.equal(c('harness/worklog', null, { run: false }).tier, 0, 'read = Tier 0');
  assert.equal(c('crm/tasks', null, { run: false }).tier, 0, 'any read = Tier 0');
  const t1 = c('harness/memory-update', null);
  assert.equal(t1.tier, 1, 'own working-memory write = Tier 1');
  assert.equal(t1.reversible, true); assert.equal(t1.external_audience, false);
  assert.equal(c('crm/tasks', 'create').tier, 2, 'bounded internal mutation = Tier 2');
  const send = c('crm/conversations', 'send');
  assert.equal(send.tier, 3, 'send = Tier 3'); assert.equal(send.external_audience, true);
  const pay = c('crm/payments', 'pay');
  assert.equal(pay.tier, 3, 'payment = Tier 3'); assert.equal(pay.moves_money, true);
  assert.equal(c('field/board', 'delete').tier, 3, 'delete = Tier 3');
  assert.equal(c('harness/policy', 'update').tier, 3, 'policy change = Tier 3');
  assert.equal(c('agents/library', 'activate').tier, 3, 'role activation = Tier 3 (hiring is a signing-authority act)');
  assert.equal(c('agents/library', 'update').tier, 3, 'role scope/policy edit = Tier 3');
  assert.equal(c('seo/audit', 'frobnicate').tier, 3, 'unclassified write defaults to Tier 3');
  // a model-supplied tier or confirm:true cannot lower the classified tier
  const dressed = P.classifyCall({ tool: 'crm/conversations', action: 'send', run: true, args: { confirm: true, tier: 0, risk_tier: 0, params: { tier: 0 } } });
  assert.equal(dressed.tier, 3, 'model-supplied tier/confirm never lowers classification');
});

test('Brain fixture classifications resolve as specified in §3.9', async () => {
  const t = await tenant();
  assert.equal(P.classifyCall({ tool: 'harness/brain-search', run: false }).tier, 0, 'brain search = Tier 0');
  assert.equal(P.classifyCall({ tool: 'harness/brain-get', run: false }).tier, 0, 'brain get = Tier 0');
  assert.equal(P.classifyCall({ tool: 'harness/brain-purge', action: 'purge', run: true }).tier, 3, 'brain purge = Tier 3');
  assert.equal(P.classifyCall({ tool: 'harness/brain-connect', action: 'connect', run: true }).tier, 3, 'source connect = Tier 3');
  const { auth } = await keyAuth(t);
  const env = await P.ensureEnvelope(t.workspaceId, { projectId: t.projectId, label: 'brain-run' });
  const inside = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/brain-ingest', action: 'ingest', run: true, args: { envelope_id: env.id }, auth });
  assert.equal(inside.tier, 2, 'scoped ingest inside an envelope = Tier 2');
  assert.equal(inside.decision, 'allow');
  const outside = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/brain-ingest', action: 'ingest', run: true, args: {}, auth });
  assert.equal(outside.tier, 3, 'ingest outside an envelope escalates to Tier 3');
  assert.equal(outside.decision, 'queue');
});

test('Lead Builder classifications: quote is a read; the writes keep their current gates', () => {
  const c = (action) => P.classifyCall({ tool: 'grow/lead-builder', action, run: true, args: {} });
  const quote = c('quote');
  assert.equal(quote.tier, 0, 'lead-builder quote = Tier 0 (computed from the adapter catalog: no fetch, no spend, no write)');
  assert.equal(quote.classified_by, 'lead-builder');
  // Dec 24, 2026 (owner's bottleneck order) supersedes the Dec 22 line below for
  // create-campaign: a spec record that spends nothing is a Tier 2 bounded
  // mutation in the explicit table now — see harness.delegation.pure.test.js.
  assert.equal(c('create-campaign').tier, 2, 'create-campaign = Tier 2 under the Dec 24 explicit classification table');
  assert.equal(c('run').tier, 2, 'run keeps its current Tier 2 gate');
  assert.equal(c('push-crm').tier, 3, 'push-crm keeps its current Tier 3 gate');
});

test('Lead Builder quote executes through the gateway with NO approval queued; writes still queue', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const approvals = async () => Number((await one('SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ?', [t.workspaceId]))?.n || 0);
  const before = await approvals();
  const quote = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'grow/lead-builder', action: 'quote', run: true, args: { project: t.projectId, run: true, action: 'quote', params: { campaign_id: 1 } }, auth });
  assert.equal(quote.tier, 0, 'quote classifies Tier 0 at the gateway');
  assert.equal(quote.decision, 'allow', 'quote executes directly');
  assert.equal(quote.approval, null, 'no approval row is created for a quote');
  assert.equal(await approvals(), before, 'the approval queue is untouched by a quote');
  const create = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'grow/lead-builder', action: 'create-campaign', run: true, args: { project: t.projectId, run: true, action: 'create-campaign', params: { category: 'accountants', geo_label: 'Lexington, KY', cap_usd: 1 } }, auth });
  assert.equal(create.tier, 2, 'create-campaign classifies Tier 2 under the Dec 24 table');
  assert.equal(create.decision, 'allow', 'create-campaign executes directly — no app tap for a spec record');
  assert.equal(create.approval, null, 'no approval row is created for create-campaign');
  const push = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'grow/lead-builder', action: 'push-crm', run: true, args: { project: t.projectId, run: true, action: 'push-crm', params: { run_id: 1 } }, auth });
  assert.equal(push.decision, 'queue', 'push-crm still queues for the owner');
  assert.equal(await approvals(), before + 1, 'only the push-crm write queued an approval');
});

// ---------------- dispatch: allow paths + log integration ----------------

test('Tier 0 read and Tier 1 write execute; the work log gains live approver + policy hash', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const read = await runTool({ auth, toolkit: 'harness', slug: 'worklog', args: { project: t.projectId } });
  assert.equal(read.status, 200);
  const write = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Carrying: policy wave live-fire test.' } });
  assert.equal(write.status, 200);
  assert.equal(write.body.harness_policy?.tier, 1, 'result metadata carries the gateway tier');
  const { hash } = await P.getPolicy(t.workspaceId);
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  const entry = rows.find((e) => e.tool === 'harness/memory-update');
  assert.ok(entry, 'the write was logged');
  assert.equal(entry.approver?.kind, 'policy', 'approver_json is the live policy identity, not the Wave 2 placeholder');
  assert.equal(entry.approver?.policy_hash, hash, 'policy_hash recorded from the gateway');
});

test('a Tier 2 bounded mutation under threshold executes through dispatch', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const d = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/tasks', action: 'create', run: true, args: { params: { title: 'Call the supplier' } }, auth });
  assert.equal(d.tier, 2); assert.equal(d.decision, 'allow');
  const over = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/tasks', action: 'create', run: true, args: { params: { title: 'Big job', amount_usd: 99999 } }, auth });
  assert.equal(over.decision, 'queue', 'above the approve_above_usd threshold a Tier 2 write queues');
  assert.equal(over.tier, 3); assert.match(over.reason, /threshold/i);
});

// ---------------- the approval queue ----------------

test('Tier 3 queues: nothing executes, the queue entry carries tier, policy hash, facts and expiry', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { role_budgets: { estimator: { cap_usd_month: 250 } } } } });
  assert.equal(res.status, 202, 'a Tier 3 call is queued, not executed');
  assert.equal(res.body.state, 'queued');
  assert.ok(res.body.approval_id, 'the caller learns the approval id');
  const { record, hash } = await P.getPolicy(t.workspaceId);
  assert.equal(record.role_budgets?.estimator?.cap_usd_month, undefined, 'the queued change changed nothing');
  const approval = await P.getApproval(t.workspaceId, res.body.approval_id);
  assert.equal(approval.status, 'pending');
  assert.equal(approval.tier, 3);
  assert.equal(approval.policy_hash, hash);
  assert.ok(Array.isArray(approval.facts) && approval.facts.length >= 2, 'the owner sees facts, not a transcript');
  assert.ok(new Date(approval.expires_at) > new Date(), 'the approval carries a future expiry');
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(rows.some((e) => e.state === 'queued' && e.tool === 'harness/policy'), 'the queued outcome is logged as queued');
});

test('confirm:true and a model-supplied tier cannot unqueue a Tier 3 call', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', confirm: true, tier: 0, params: { tier: 0, sends: 'owner_queue' } } });
  assert.equal(res.status, 202, 'still queued: confirm is not the gate any more');
  const { record } = await P.getPolicy(t.workspaceId);
  assert.equal(record.sends, 'confirm', 'policy unchanged');
});

test('a requesting key cannot approve its own queued action; the owner approves and it executes exactly once', async () => {
  const t = await tenant(); const { auth, keyId } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { role_budgets: { estimator: { cap_usd_month: 250 } } } } });
  const approvalId = queued.body.approval_id;
  const selfTry = await runTool({ auth, toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.equal(selfTry.status, 403, 'self-approval is refused');
  assert.equal(selfTry.body.code, 'owner_only');
  assert.equal((await P.getApproval(t.workspaceId, approvalId)).status, 'pending', 'the refused self-approval decided nothing');
  assert.ok(keyId, 'fixture key exists');
  const decided = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.equal(decided.status, 200);
  const after = await P.getPolicy(t.workspaceId);
  assert.equal(after.record.role_budgets.estimator.cap_usd_month, 250, 'the stored call executed on approval');
  assert.equal(after.version, 2, 'exactly one policy write happened');
  assert.equal((await P.getApproval(t.workspaceId, approvalId)).status, 'executed');
  const again = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.notEqual(again.status, 200, 'a second approval cannot re-execute the stored call');
  assert.equal((await P.getPolicy(t.workspaceId)).version, 2, 'still exactly one execution');
});

test('reject discards the stored call; an expired approval cannot execute', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } });
  const rejected = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'reject', params: { approval_id: queued.body.approval_id, review_hash: (await P.getApproval(t.workspaceId, queued.body.approval_id)).review_hash } } });
  assert.equal(rejected.status, 200);
  assert.equal((await P.getApproval(t.workspaceId, queued.body.approval_id)).status, 'rejected');
  assert.equal((await P.getPolicy(t.workspaceId)).record.sends, 'confirm', 'rejection executed nothing');
  const stale = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'harness/policy', action: 'update',
    payload: { kind: 'tool', toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } },
    requester: { api_key_id: null, user_id: t.userId }, tier: 3, reason: 'test fixture', facts: ['fixture'], expiresAt: new Date(Date.now() - 60000),
  });
  await assert.rejects(() => P.executeApproval(t.workspaceId, stale.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: stale.review_hash }), (e) => e.code === 'approval_expired');
  assert.equal((await P.getApproval(t.workspaceId, stale.id)).status, 'expired');
  assert.equal((await P.getPolicy(t.workspaceId)).record.sends, 'confirm', 'the expired approval never executed');
});

test('approvals are workspace-isolated: another workspace cannot see or decide them', async () => {
  const a = await tenant(); const b = await tenant();
  const { auth } = await keyAuth(a);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: a.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } });
  assert.equal(await P.getApproval(b.workspaceId, queued.body.approval_id), null, 'foreign approval reads as absent');
  assert.equal((await P.listApprovals(b.workspaceId, {})).length, 0);
  const foreign = await runTool({ auth: ownerAuth(b), toolkit: 'harness', slug: 'approvals', args: { project: b.projectId, run: true, action: 'approve', params: { approval_id: queued.body.approval_id } } });
  assert.equal(foreign.status, 404, 'deciding a foreign approval is a 404, never a leak');
  assert.equal((await P.getApproval(a.workspaceId, queued.body.approval_id)).status, 'pending');
});

// ---------------- per-role budgets: the 80/100 rule ----------------

test('role budgets: 79% clean, 80% warns in result metadata, 100% auto-pauses until the owner raises the cap', async () => {
  const t = await tenant();
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 100 } } }, { userId: t.userId });
  const { auth } = await keyAuth(t, ['read', 'run', 'write', 'role:estimator']);
  await seedRoleCost(t, 'estimator', 79);
  let state = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.equal(state.state, 'ok'); assert.equal(state.pct, 79);
  const clean = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Budget probe at 79%.' } });
  assert.equal(clean.status, 200); assert.equal(clean.body.harness_policy?.budget_warning, undefined, 'no warning at 79%');
  await seedRoleCost(t, 'estimator', 1);
  state = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.equal(state.state, 'warn'); assert.equal(state.pct, 80);
  const warned = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Budget probe at 80%.' } });
  assert.equal(warned.status, 200, 'a warning does not block');
  assert.ok(warned.body.harness_policy?.budget_warning, 'the 80% warning rides in result metadata');
  await seedRoleCost(t, 'estimator', 20);
  state = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.equal(state.state, 'exhausted'); assert.equal(state.pct, 100);
  const refused = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Budget probe at 100%.' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'role_budget_exhausted');
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(rows.some((e) => e.state === 'refused'), 'the budget refusal is written to the work log');
  // a model request to raise its own cap queues as Tier 3 and changes nothing
  const raise = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { role_budgets: { estimator: { cap_usd_month: 500 } } } } });
  assert.equal(raise.status, 202);
  assert.equal((await P.roleBudgetState(t.workspaceId, 'estimator')).cap_usd_month, 100, 'cap unchanged by the model request');
  const still = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Still paused.' } });
  assert.equal(still.status, 403, 'the role stays paused');
  // only the owner's own save unpauses it
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 500 } } }, { userId: t.userId });
  const freed = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Owner raised the cap.' } });
  assert.equal(freed.status, 200);
});

// ---------------- per-run budget envelopes ----------------

test('a workspace cannot spend against a different workspace’s AI budget', async () => {
  const t = await tenant();
  const env = await P.ensureEnvelope(t.workspaceId, {projectId:t.projectId,label:'budget-isolation'});
  assert.equal(await P.chargeEnvelope(t.workspaceId+1,env.id,{calls:3,costUsd:1}),false);
  assert.equal((await P.getEnvelope(t.workspaceId,env.id)).calls_used,0);
  assert.equal(await P.chargeEnvelope(t.workspaceId,env.id,{calls:2,costUsd:0.0002}),true);
  const saved=await P.getEnvelope(t.workspaceId,env.id);
  assert.equal(saved.calls_used,2);
  assert.equal(saved.cost_used,0.0002);
});

test('envelope charges require the owning workspace and retain sub-cent vendor costs', async () => {
  const owner = await tenant();
  const other = await tenant();
  const envelope = await P.ensureEnvelope(owner.workspaceId, { label: 'scoped-spend', defaults: { max_cost_usd: 0.0003 } });
  await P.chargeEnvelope(other.workspaceId, envelope.id, { calls: 7, costUsd: 0.05, tokens: 50 });
  const untouched = await P.getEnvelope(owner.workspaceId, envelope.id);
  assert.equal(untouched.calls_used, 0);
  assert.equal(untouched.cost_used, 0);
  assert.equal(untouched.tokens_used, 0);
  await P.chargeEnvelope(owner.workspaceId, envelope.id, { calls: 1, costUsd: 0.0001, tokens: 3 });
  await P.chargeEnvelope(owner.workspaceId, envelope.id, { calls: 1, costUsd: 0.0002, tokens: 4 });
  const charged = await P.getEnvelope(owner.workspaceId, envelope.id);
  assert.equal(charged.calls_used, 2);
  assert.equal(charged.cost_used, 0.0003);
  assert.equal(charged.tokens_used, 7);
  assert.match(P.envelopeExhaustion(charged), /money ceiling reached/);
});

test('envelope exhaustion stops a session-labelled run mid-flight and logs it', async () => {
  const t = await tenant();
  await P.savePolicy(t.workspaceId, { envelope_defaults: { max_calls: 2, max_cost_usd: null, max_wall_ms: 3600000, max_tokens: null } }, { userId: t.userId });
  const { auth } = await keyAuth(t);
  const call = () => runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, session: 'estimate-run-1', body_md: 'Envelope probe.' } });
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 200);
  const third = await call();
  assert.equal(third.status, 403);
  assert.equal(third.body.error, 'envelope_exhausted');
  const env = await P.getEnvelopeByLabel(t.workspaceId, 'estimate-run-1');
  assert.equal(env.status, 'exhausted');
  assert.equal(env.calls_used, 2, 'the envelope never silently raises its own ceiling');
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(rows.some((e) => /envelope/i.test(e.summary) && e.state === 'refused'), 'the exhaustion is written to the work log');
});

// ---------------- email-out: the gateway's first channel consumer ----------------

async function emailFixture(t, n = 1) {
  const addr = `pat${n}@example.com`;
  await q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, sender_name, sender_email, email_daily_cap, quiet_start, quiet_end, quiet_tz, track_opens)
    VALUES (?,1,'Acme','owner@example.com',200,'00:00','00:00','UTC',0)
    ON DUPLICATE KEY UPDATE outbound_email=1, sender_email='owner@example.com', quiet_start='00:00', quiet_end='00:00', quiet_tz='UTC'`, [t.workspaceId]);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Pat Customer', addr]);
  const v = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.projectId, Number(c.insertId)]);
  const m = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','outbound',?,'Hello','Body text','draft')", [t.workspaceId, t.projectId, Number(v.insertId), addr]);
  return Number(m.insertId);
}

test('email-out: default policy sends as before; draft_only queues an approval and sends nothing', async () => {
  const t = await tenant();
  const sent = [];
  OUT.setTransport(async (msg) => { sent.push(msg); return { sent: true, response: '250 ok' }; }, { configured: true });
  const m1 = await emailFixture(t);
  const d1 = await OUT.deliver(t.workspaceId, m1, { projectId: t.projectId });
  assert.equal(d1.status, 'sent', 'default policy = the existing chain, unchanged');
  assert.equal(sent.length, 1);
  await P.savePolicy(t.workspaceId, { sends: 'draft_only' }, { userId: t.userId });
  const m2 = await emailFixture(t, 2);
  const d2 = await OUT.deliver(t.workspaceId, m2, { projectId: t.projectId });
  assert.notEqual(d2.status, 'sent');
  assert.match(d2.reason || '', /draft-only|owner approval/i, 'the block names the policy');
  assert.equal(sent.length, 1, 'nothing was sent under draft_only');
  const pending = await P.listApprovals(t.workspaceId, { status: 'pending' });
  const forMessage = pending.find((a) => a.payload?.kind === 'email_send' && Number(a.payload?.message_id) === m2);
  assert.ok(forMessage, 'the held send is in the owner approval queue with its manifest');
  const done = await P.executeApproval(t.workspaceId, forMessage.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: forMessage.review_hash });
  assert.equal(done.approval.status, 'executed');
  assert.equal(sent.length, 2, 'owner approval released the stored send exactly once');
  OUT.setTransport(null);
});

// ---------------- both shells' surfaces ----------------

test('ROS + Classic renderers carry the policy, the role bars and the queue facts', async () => {
  const t = await tenant();
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 100 } } }, { userId: t.userId });
  await seedRoleCost(t, 'estimator', 85);
  const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } });
  const UI = await import('../src/ros/harness-policy-plugin.js');
  const policy = await P.getPolicy(t.workspaceId);
  const { states, unroled } = await P.roleBudgetStates(t.workspaceId);
  const routing = await P.approverRouting(t.workspaceId);
  const summary = UI.renderPolicySummary({ policy, roles: states, unroled, routing });
  assert.match(summary, /AI permissions/);
  assert.match(summary, /estimator/);
  assert.match(summary, /85%/, 'the month-to-date bar shows the role at 85%');
  const pending = await P.listApprovals(t.workspaceId, { status: 'pending' });
  const queueHtml = UI.renderApprovalsQueue(pending, { decidePath: '/harness/approvals/decide?project=' + t.projectId });
  assert.match(queueHtml, new RegExp(`#${queued.body.approval_id}`));
  assert.match(queueHtml, /Tier 3/, 'the owner sees the tier and the facts, not a transcript');
  assert.match(queueHtml, /Approve &amp; run it/);
});

// ---------------- policy record + approver routing ----------------

test('the policy record versions and hashes; approver routing reads the owner profile', async () => {
  const t = await tenant();
  const beforeP = await P.getPolicy(t.workspaceId);
  assert.equal(beforeP.version, 1);
  assert.equal(beforeP.record.sends, 'confirm', 'the default sends rule is the existing confirm chain');
  assert.equal(beforeP.record.approve_above_usd, 500);
  const { saveOwnerProfile } = await import('../src/harness/constitution.js');
  await saveOwnerProfile(t.workspaceId, { approver_name: 'Workspace Owner', approver_email: 'marcos@example.com', decision_style: 'facts first' });
  const routing = await P.approverRouting(t.workspaceId);
  assert.equal(routing.approver_name, 'Workspace Owner');
  const saved = await P.savePolicy(t.workspaceId, { approve_above_usd: 750 }, { userId: t.userId });
  assert.equal(saved.version, 2);
  assert.notEqual(saved.hash, beforeP.hash, 'the policy hash moves with the version');
  assert.equal(saved.record.approve_above_usd, 750);
  assert.equal(saved.record.sends, 'confirm', 'a patch merges, it does not reset the record');
});

test('an API key cannot substitute a second key, an admin, a stale review or a revoked origin', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t);
  const second = await keyAuth(t);
  const queued = await runTool({ auth, toolkit:'harness', slug:'policy', args:{project:t.projectId,run:true,action:'update',params:{sends:'owner_queue'}} });
  const approval = await P.getApproval(t.workspaceId, queued.body.approval_id);
  const opts = {auth:ownerAuth(t), projectId:t.projectId, reviewHash:approval.review_hash};
  for (const impostor of [auth, second.auth, {...ownerAuth(t), user:{...t.user, role:'admin'}}, {...ownerAuth(t), impersonator:{}}]) {
    await assert.rejects(P.executeApproval(t.workspaceId, approval.id, {...opts, auth:impostor}), {code:'owner_only'});
    await assert.rejects(P.rejectApproval(t.workspaceId, approval.id, {...opts, auth:impostor}), {code:'owner_only'});
  }
  await assert.rejects(P.executeApproval(t.workspaceId, approval.id, {...opts,projectId:t.projectId+1}), {code:'not_found'});
  await assert.rejects(P.executeApproval(t.workspaceId, approval.id, {...opts,reviewHash:'changed'}), {code:'approval_changed'});
  await q('UPDATE api_keys SET revoked_at=NOW() WHERE workspace_id=? AND id=?', [t.workspaceId,keyId]);
  // FM1 (approval execution fix, Dec 20 2026): authority refusals carry their
  // specific code — a revoked requester key is 'key_revoked', not the old
  // generic 'approval_changed'.
  await assert.rejects(P.executeApproval(t.workspaceId, approval.id, opts), {code:'key_revoked'});
  assert.equal((await P.getApproval(t.workspaceId, approval.id)).status,'pending');
});

test('confirmation and tier overrides cannot downgrade sends or money moves', async () => {
  const t = await tenant();
  const {auth} = await keyAuth(t);
  await P.savePolicy(t.workspaceId,{sends:'confirm',tier_overrides:{'crm/conversations':1}});
  for (const action of ['send','refund']) {
    const outcome = await P.evaluateCall({workspaceId:t.workspaceId, projectId:t.projectId, tool:'crm/conversations', action, run:true, args:{confirm:true}, auth});
    assert.equal(outcome.tier,3);
    assert.equal(outcome.decision,'queue');
  }
});

test('email approval refuses changed content and runtime emergency stops before transport', async () => {
  const { config } = await import('../src/config.js');
  const previous = config.harness.runtime;
  const t = await tenant();
  let calls = 0;
  OUT.setTransport(async () => { calls++; return { sent:true }; }, {configured:true});
  try {
    await P.savePolicy(t.workspaceId, {sends:'owner_queue'}, {userId:t.userId});
    const messageId = await emailFixture(t);
    const options = {projectId:t.projectId};
    await OUT.deliver(t.workspaceId, messageId, options);
    const [approval] = await P.listApprovals(t.workspaceId, {...options, status:'pending'});
    assert.equal(approval.payload.preview, 'Body text');
    await q('UPDATE crm_messages SET body=? WHERE id=? AND workspace_id=? AND project_id=?', ['Edited after review', messageId, t.workspaceId, t.projectId]);
    await assert.rejects(P.executeApproval(t.workspaceId, approval.id, {...options, auth:ownerAuth(t), reviewHash:approval.review_hash}), {code:'execution_failed'});
    const nextId = await emailFixture(t, 2);
    await OUT.deliver(t.workspaceId, nextId, options);
    const [next] = await P.listApprovals(t.workspaceId, {...options, status:'pending'});
    await q("INSERT INTO harness_controls (workspace_id,project_id,kind,target,mode,changed_by) VALUES (?,0,'all','','stop',?)", [t.workspaceId,t.userId]);
    config.harness.runtime = true;
    await assert.rejects(P.executeApproval(t.workspaceId, next.id, {...options, auth:ownerAuth(t), reviewHash:next.review_hash}), {code:'harness_paused'});
    assert.equal(calls,0);
  } finally {
    config.harness.runtime = previous;
    OUT.setTransport(null);
  }
});

test('explicit missing and foreign project envelopes refuse writes before a handler runs', async () => {
  const t = await tenant();
  const {auth} = await keyAuth(t);
  const envelope = await P.ensureEnvelope(t.workspaceId,{projectId:t.projectId, label:'explicit'});
  for (const [projectId,envelope_id] of [[t.projectId,999999999],[t.projectId+1,envelope.id]]) {
    const outcome = await P.evaluateCall({workspaceId:t.workspaceId,projectId,tool:'crm/conversations',action:'update',run:true,args:{envelope_id},auth});
    assert.equal(outcome.decision,'refuse');
    assert.equal(outcome.code,'envelope_scope');
  }
});
