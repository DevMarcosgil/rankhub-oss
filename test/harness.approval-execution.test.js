// Approval execution path fix (Dec 20, 2026) — FM1–FM5 from
// goals/vertical-agent-the-business-harness/files/approval-execution-fix-2026-12-20.md.
// The decide path used to re-validate the requester's RUN CONTEXT (envelope liveness,
// delegated-run status, role budget, bit-identical policy hash) as if it were the
// action's authority, refuse pre-claim with one generic message, store nothing, and
// leave items pending forever (RC1); it queued payloads it never validated (RC2);
// and it discarded every failure reason (RC3). These tests pin the fixed contract:
// owner approval supersedes run context, authority refusals carry specific codes and
// are recorded on the record, queue-time payload validation refuses unexecutable
// actions before they reach the queue, execution failures store + render the real
// reason, and a repeated decide reports the decided state instead of erroring.
// Run with its own database (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ae';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, parseKeyScopes } = await import('../src/api/keys.js');
const { canonical } = await import('../src/harness/worklog.js');
await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const UI = await import('../src/ros/harness-policy-plugin.js');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `ae-${seq}@example.com`, password: 'longenough123', workspaceName: `AE Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ae-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ae test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id, keyRow: row };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const decide = (t, approval) => P.executeApproval(t.workspaceId, approval.id, { auth: ownerAuth(t), projectId: t.projectId, reviewHash: approval.review_hash });

// A Tier 3 call that executes cleanly end-to-end (a policy save), queued through the
// real gateway exactly the way dispatch queues it.
const queuePolicyUpdate = async (t, auth, extraArgs = {}) => {
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/policy', action: 'update', run: true, args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' }, ...extraArgs }, auth });
  assert.equal(out.decision, 'queue', `expected the call to queue, got ${out.decision} (${out.reason || ''})`);
  return out.approval;
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- FM1: run context is not authority ----------------

test('FM1: an approval queued inside a session envelope stays decidable after the envelope wall clock dies', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth, { session: 'ae-run-1' });
  assert.ok(approval.envelope_id, 'the session label bound an envelope');
  await q('UPDATE harness_run_envelopes SET started_at = DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id = ?', [approval.envelope_id]);
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'owner signature supersedes the dead envelope');
});

test('FM1: a delegated run that completed does not kill its pending approvals', async () => {
  const t = await tenant();
  const { auth, keyId, keyRow } = await keyAuth(t);
  const env = await P.ensureEnvelope(t.workspaceId, { projectId: t.projectId, label: 'ae-del-1' });
  const run = await q('INSERT INTO harness_delegated_runs (workspace_id, project_id, title, envelope_id, status, actor_json) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'delegated', env.id, 'completed', JSON.stringify({ api_key_id: keyId })]);
  const scopesHash = sha(canonical(parseKeyScopes(keyRow.scopes).entries));
  const approval = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'harness/policy', action: 'update',
    payload: { kind: 'tool', toolkit: 'harness', slug: 'policy', args: { project: t.projectId, run: true, action: 'update', params: { sends: 'owner_queue' } } },
    requester: { api_key_id: keyId, user_id: t.userId, kind: 'api-key', role_id: null, delegated_run_id: Number(run.insertId), scopes_hash: scopesHash },
    tier: 3, reason: 'test', envelopeId: env.id,
  });
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed');
  void auth;
});

test('FM1+FM4: a revoked requester key refuses with its specific code, recorded on the record', async () => {
  const t = await tenant();
  const { auth, keyId } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth);
  await q('UPDATE api_keys SET revoked_at = NOW() WHERE workspace_id = ? AND id = ?', [t.workspaceId, keyId]);
  await assert.rejects(decide(t, approval), (e) => e.code === 'key_revoked');
  const after = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(after.status, 'pending', 'an authority refusal never decides the item');
  const attempts = after.decision?.attempts || [];
  assert.equal(attempts.at(-1)?.code, 'key_revoked', 'the refusal is recorded on the record');
  const html = UI.renderApprovalsQueue([after], { decidePath: '/x' });
  assert.match(html, /revoked/i, 'the queue tile shows the recorded reason');
});

// ---------------- FM2: policy comparison scoped to material fields ----------------

test('FM2: an unrelated policy save after queueing does not invalidate the approval', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth);
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 100 } } }, { userId: t.userId });
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed', 'version/hash drift alone is not a refusal');
});

test('FM2: a policy change that raises the queued action tier refuses, naming the field', async () => {
  const t = await tenant();
  const approval = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'crm/tasks', action: 'create',
    payload: { kind: 'tool', toolkit: 'crm', slug: 'tasks', args: { project: t.projectId, run: true, action: 'create', params: { title: 'x' } } },
    requester: { api_key_id: null, user_id: t.userId, kind: 'session', role_id: null },
    tier: 2, reason: 'test fixture: queued at Tier 2',
  });
  await P.savePolicy(t.workspaceId, { tier_overrides: { 'crm/tasks': 3 } }, { userId: t.userId });
  await assert.rejects(decide(t, approval), (e) => e.code === 'policy_tier_raised' && /tier/i.test(e.message));
  const after = await P.getApproval(t.workspaceId, approval.id);
  assert.equal(after.status, 'pending');
  assert.equal(after.decision?.attempts?.at(-1)?.code, 'policy_tier_raised');
});

// ---------------- FM3: payload fidelity at queue time ----------------

async function seedInvoice(t) {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Dana Sample', 'dana@example.com']);
  const inv = await q('INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, public_token, total_cents) VALUES (?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'invoice', 'INV-T1', 'issued', Number(c.insertId), `tok${String(seq).padStart(29, '0')}`, 20000]);
  return Number(inv.insertId);
}
async function seedAr(t) {
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code) VALUES (?,?,?)', [t.workspaceId, t.projectId, `AE-${seq}`]);
  const ar = await q('INSERT INTO field_ar (workspace_id, project_id, job_id, amount_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, Number(job.insertId), 15000]);
  return Number(ar.insertId);
}
async function seedArAndInvoice(t) {
  const invoiceId = await seedInvoice(t);
  const arId = await seedAr(t);
  return { invoiceId, arId };
}

test('FM3: mark-ar-paid with a CRM invoice id is refused at queue time; a real A/R line queues', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  // The two id spaces overlap numerically (both tables auto-increment from 1),
  // so the wrong-entity case is exercised BEFORE any field_ar row exists —
  // exactly the #249 shape: the id names an invoice and no A/R line.
  const invoiceId = await seedInvoice(t);
  const bad = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid', run: true, args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: invoiceId } }, auth });
  assert.equal(bad.decision, 'refuse', 'an unexecutable action never reaches the queue');
  assert.equal(bad.code, 'payload_wrong_entity');
  assert.match(bad.reason, /invoice/i);
  const missing = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid', run: true, args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: 999999 } }, auth });
  assert.equal(missing.decision, 'refuse');
  assert.equal(missing.code, 'payload_entity_not_found');
  const pending = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.equal(pending.filter((a) => a.tool === 'books/receivables').length, 0, 'no approval row was created for the refused calls');
  const arId = await seedAr(t);
  const good = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid', run: true, args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: arId } }, auth });
  assert.equal(good.decision, 'queue', 'a real field_ar line still queues for the owner');
});

test('FM3: a Tier 3 payload missing a required input is refused at queue time naming the field', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const bad = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/brain', action: 'reconcile', run: true, args: { project: t.projectId, run: true, action: 'reconcile', params: {} }, auth });
  assert.equal(bad.decision, 'refuse');
  assert.equal(bad.code, 'payload_incomplete');
  assert.match(bad.reason, /ingest_job_id/);
  const pending = await P.listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.equal(pending.filter((a) => a.tool === 'harness/brain').length, 0);
  const good = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/brain', action: 'reconcile', run: true, args: { project: t.projectId, run: true, action: 'reconcile', params: { ingest_job_id: 5 } }, auth });
  assert.equal(good.decision, 'queue', 'the same call with its required input queues normally');
});

// ---------------- FM4: real reasons, stored and rendered ----------------

test('FM4: an execution failure stores the handler\u2019s real message and the queue tile renders it', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const { arId } = await seedArAndInvoice(t);
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid', run: true, args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: arId } }, auth });
  assert.equal(out.decision, 'queue');
  await q('DELETE FROM field_ar WHERE id = ? AND workspace_id = ?', [arId, t.workspaceId]);
  await assert.rejects(decide(t, out.approval));
  const after = await P.getApproval(t.workspaceId, out.approval.id);
  assert.equal(after.status, 'failed');
  assert.match(after.result?.message || '', /Receivable not found/, 'result_json carries the handler\u2019s message, not a bare code');
  const html = UI.renderApprovalsQueue([after], { decidePath: '/x' });
  assert.match(html, /Receivable not found/, 'the queue tile renders the stored reason');
});

// ---------------- FM5: idempotent decide ----------------

// ---------------- FM6: queued alias action names execute ----------------
// The classifier queues an unrecognized action name verbatim as Tier 3, and the
// executor used to do a literal table lookup with no name translation, so
// owner-approved items filed as 'add-contact', 'create_opportunity',
// 'new_opportunity' and 'add-deal' executed to "Unknown action" and wrote
// nothing. The aliases are registered next to their canonical actions in
// src/tools/crm.js; these cases pin that an owner approval filed under each
// alias actually writes the record, and that classification is unchanged
// (each alias still queues for the owner first).

async function seedPipelineStage(t) {
  const pipe = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales']);
  const stage = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'New',0,'open')", [t.workspaceId, Number(pipe.insertId)]);
  return { pipelineId: Number(pipe.insertId), stageId: Number(stage.insertId) };
}

test('FM6: an approval filed as crm/contacts add-contact creates the contact when the owner approves', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/contacts', action: 'add-contact', run: true, args: { project: t.projectId, run: true, action: 'add-contact', params: { name: 'Alias Add', email: 'alias-add@acme-roofing.com' } }, auth });
  assert.equal(out.decision, 'queue', 'the alias still queues for the owner (classification unchanged)');
  const done = await decide(t, out.approval);
  assert.equal(done.approval.status, 'executed');
  const row = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? AND email=?', [t.workspaceId, t.projectId, 'alias-add@acme-roofing.com']);
  assert.ok(row, 'the contact was written by the approved add-contact call');
  assert.equal(row.name, 'Alias Add');
});

for (const action of ['create_opportunity', 'new_opportunity', 'add-deal']) {
  test(`FM6: an approval filed as crm/opportunities ${action} creates the opportunity when the owner approves`, async () => {
    const t = await tenant();
    const { auth } = await keyAuth(t);
    const { stageId } = await seedPipelineStage(t);
    const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Deal Person', `deal-${action}@example.com`]);
    const out = await P.evaluateCall({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'crm/opportunities', action, run: true, args: { project: t.projectId, run: true, action, params: { title: `Alias deal ${action}`, contact_id: Number(c.insertId), stage_id: stageId, amount_cents: 4999 } }, auth });
    assert.equal(out.decision, 'queue', 'the alias still queues for the owner (classification unchanged)');
    const done = await decide(t, out.approval);
    assert.equal(done.approval.status, 'executed');
    const row = await one('SELECT * FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND title=?', [t.workspaceId, t.projectId, `Alias deal ${action}`]);
    assert.ok(row, 'the opportunity was written by the approved call');
    assert.equal(Number(row.amount_cents), 4999);
  });
}

test('FM5: a second approve reports the decided state instead of a generic error, and never re-executes', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const approval = await queuePolicyUpdate(t, auth);
  const before = (await P.getPolicy(t.workspaceId)).version;
  const done = await decide(t, approval);
  assert.equal(done.approval.status, 'executed');
  const mid = (await P.getPolicy(t.workspaceId)).version;
  assert.equal(mid, before + 1, 'the stored action executed exactly once');
  await assert.rejects(decide(t, approval), (e) => e.code === 'already_decided' && /already executed/i.test(e.message));
  assert.equal((await P.getPolicy(t.workspaceId)).version, mid, 'the second decide did not re-execute');
});
