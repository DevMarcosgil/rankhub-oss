// Harness Stage 2 — Truth plumbing (ladder V113/V117/V118/V132/V138).
// The queue read-view remainder: requester ("mine") scoping on listApprovals +
// V118 post-mortem fields on decided/expired approval rows. The meter split:
// a read-side rollup over harness_work_log (per-key / per-role / agent-vs-human)
// — no migration, no new writer. Outcome verification (V113): verification lands
// as a NEW chained work-log entry referencing the original, never an update.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage2
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage2';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const VFY = await import('../src/harness/verify.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `s2-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `S2 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s2-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}
const mkKey = async (t, name) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name, scopes: ['read', 'run', 'write'] });
  return Number(k.id);
};
const queueFor = (t, apiKeyId, tool = 'crm/email-send') => P.queueApproval(t.workspaceId, {
  projectId: t.projectId, tool, action: 'send', payload: { kind: 'tool', tool, args: {} },
  requester: { api_key_id: apiKeyId, user_id: t.userId, kind: 'api-key', role_id: null }, tier: 3, reason: 'test', facts: ['fact one'],
});
const V0 = { verified: [], not_checked: ['outcome not independently verified'] };
const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const writeLog = (t, over = {}) => W.writeEntry({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/job', actor: { api_key_id: 1, kind: 'api-key' },
  request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'written' }, state: 'written',
  summary: 'stage2 seed entry', costUsd: 0, verified: V0, ...over,
});

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

// ---------------- (a) requester ("mine") scoping ----------------

test('mine scoping: listApprovals returns only the requesting key\'s own queued items', async () => {
  const t = await tenant();
  const k1 = await mkKey(t, 'key one');
  const k2 = await mkKey(t, 'key two');
  const a1 = await queueFor(t, k1);
  const a2 = await queueFor(t, k2);
  const all = await P.listApprovals(t.workspaceId, { projectId: t.projectId });
  assert.equal(all.length, 2, 'unscoped list sees the project queue');
  const mine = await P.listApprovals(t.workspaceId, { projectId: t.projectId, requesterApiKeyId: k1 });
  assert.deepEqual(mine.map((a) => a.id), [a1.id], 'mine returns only key one\'s item');
  const mine2 = await P.listApprovals(t.workspaceId, { projectId: t.projectId, requesterApiKeyId: k2 });
  assert.deepEqual(mine2.map((a) => a.id), [a2.id]);
  const none = await P.listApprovals(t.workspaceId, { projectId: t.projectId, requesterApiKeyId: 999999 });
  assert.equal(none.length, 0, 'an unknown key owns nothing');
});

test('mine scoping: tenant isolation — another workspace\'s items never leak into mine', async () => {
  const t = await tenant();
  const other = await tenant();
  const k1 = await mkKey(t, 'key one');
  await queueFor(other, k1); // same numeric key id value, different workspace
  await queueFor(t, k1);
  const mine = await P.listApprovals(t.workspaceId, { projectId: t.projectId, requesterApiKeyId: k1 });
  assert.equal(mine.length, 1);
  assert.equal(mine[0].workspace_id, t.workspaceId);
});

// ---------------- (b) V118 post-mortem fields ----------------

test('post-mortem: pending rows carry post_mortem null; decided rows carry the full record', async () => {
  const t = await tenant();
  const k1 = await mkKey(t, 'key one');
  const a = await queueFor(t, k1);
  const pending = await P.getApproval(t.workspaceId, a.id);
  assert.equal(pending.post_mortem, null, 'a pending item has no post-mortem yet');

  // Simulate the stored outcome shapes executeApproval/rejectApproval write.
  await q(`UPDATE harness_approvals SET status='executed', decided_at=CURRENT_TIMESTAMP(3),
    decision_json=?, result_json=? WHERE id=? AND workspace_id=?`,
    [JSON.stringify({ decision: 'approved', by: { kind: 'session', user_id: t.userId, api_key_id: null }, at: new Date().toISOString() }),
     JSON.stringify({ state: 'sent', message_id: 42 }), a.id, t.workspaceId]);
  const done = await P.getApproval(t.workspaceId, a.id);
  assert.equal(done.post_mortem.outcome, 'executed');
  assert.equal(done.post_mortem.decision, 'approved');
  assert.equal(done.post_mortem.decided_by.user_id, t.userId);
  assert.ok(done.post_mortem.time_to_decision_ms >= 0, 'time to decision is recorded');
  assert.equal(done.post_mortem.failure, null);
});

test('post-mortem: failed rows expose the stored failure; expired rows say unacted', async () => {
  const t = await tenant();
  const k1 = await mkKey(t, 'key one');
  const f = await queueFor(t, k1);
  await q(`UPDATE harness_approvals SET status='failed', decided_at=CURRENT_TIMESTAMP(3),
    decision_json=?, result_json=? WHERE id=? AND workspace_id=?`,
    [JSON.stringify({ decision: 'approved', by: { kind: 'session', user_id: t.userId, api_key_id: null }, at: new Date().toISOString() }),
     JSON.stringify({ code: 'execution_failed', message: 'SMTP refused the send', status: 502, tool: 'crm/email-send', at: new Date().toISOString() }), f.id, t.workspaceId]);
  const failed = await P.getApproval(t.workspaceId, f.id);
  assert.equal(failed.post_mortem.outcome, 'failed');
  assert.equal(failed.post_mortem.failure.code, 'execution_failed');
  assert.match(failed.post_mortem.failure.message, /SMTP refused/);

  const x = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'crm/email-send', action: 'send', payload: { kind: 'tool', args: {} },
    requester: { api_key_id: k1, user_id: t.userId, kind: 'api-key' }, tier: 3, reason: 'test', facts: [], expiresAt: new Date(Date.now() - 60000),
  });
  const expired = await P.getApproval(t.workspaceId, x.id);
  assert.equal(expired.status, 'expired');
  assert.equal(expired.post_mortem.outcome, 'expired_unacted');
  assert.equal(expired.post_mortem.decision, null);
});

// ---------------- (c) meter split rollup (V132/V138) ----------------

test('meter rollup: per-key, per-role and agent-vs-human split from the work log alone', async () => {
  const t = await tenant();
  const since = new Date(Date.now() - 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  await writeLog(t, { actor: { api_key_id: 11, key_id: 11, kind: 'api-key' }, roleId: 'estimator', costUsd: 1.5, tokenCount: 100, summary: 'agent entry one' });
  await writeLog(t, { actor: { api_key_id: 11, key_id: 11, kind: 'api-key' }, roleId: 'estimator', costUsd: 0.5, tokenCount: 40, summary: 'agent entry two' });
  await writeLog(t, { actor: { api_key_id: 22, key_id: 22, kind: 'api-key' }, roleId: null, costUsd: 0.25, tokenCount: 10, summary: 'second key entry' });
  await writeLog(t, { actor: { user_id: t.userId, kind: 'session' }, roleId: null, costUsd: 2.0, tokenCount: 0, summary: 'human session entry' });
  const other = await tenant();
  await writeLog(other, { actor: { api_key_id: 11, key_id: 11, kind: 'api-key' }, costUsd: 99, summary: 'other tenant spend' });

  const roll = await W.meterRollup(t.workspaceId, { projectId: t.projectId, since });
  // actor.api_key_id is redacted at write time by the log's secret screen; the
  // surviving attribution is actor.key_id, which is what by_key groups on.
  const key11 = roll.by_key.find((r) => r.key_id === 11);
  assert.equal(key11.entries, 2);
  assert.equal(key11.cost_usd, 2.0);
  assert.equal(key11.token_count, 140);
  const key22 = roll.by_key.find((r) => r.key_id === 22);
  assert.equal(key22.entries, 1);
  assert.equal(roll.totals.agent_cost_usd, 2.25, 'api-key actors are agent spend');
  assert.equal(roll.totals.human_cost_usd, 2.0, 'session actors are human spend');
  assert.equal(roll.totals.cost_usd, 4.25, 'the other tenant\'s spend is not in the totals');
  const est = roll.by_role.find((r) => r.role_id === 'estimator');
  assert.equal(est.cost_usd, 2.0);
});

// ---------------- (d) outcome verification (V113) ----------------

test('verify: a written entry gains a NEW chained verification entry; the original is untouched', async () => {
  const t = await tenant();
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, description) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'S2-VERIFY-1', 'Verify me roof']);
  const jobId = Number(job.insertId);
  const entry = await writeLog(t, { request: { job_id: jobId }, summary: 'created a job' });
  const before = await one('SELECT * FROM harness_work_log WHERE workspace_id=? AND id=?', [t.workspaceId, entry.id]);

  const out = await VFY.verifyEntry(t.workspaceId, entry.sequence_no, { actor: { user_id: t.userId, kind: 'session' } });
  assert.equal(out.outcome, 'confirmed');
  assert.ok(out.verified.some((s) => /field_jobs/.test(s)), 'the job re-read is named in verified');

  const after = await one('SELECT * FROM harness_work_log WHERE workspace_id=? AND id=?', [t.workspaceId, entry.id]);
  assert.equal(after.entry_hash, before.entry_hash, 'the original entry is never rewritten');
  assert.deepEqual(pj(after.verified_json).verified, [], 'the original verified list stays as written');

  const rows = await q('SELECT * FROM harness_work_log WHERE workspace_id=? AND tool=? ORDER BY sequence_no', [t.workspaceId, 'harness/verify']);
  assert.equal(rows.length, 1, 'exactly one verification entry was appended');
  const v = pj(rows[0].verified_json);
  assert.ok(v.verified.length > 0, 'the verification entry carries a populated verified list');
  assert.equal(pj(rows[0].request_json).verifies_sequence_no, entry.sequence_no);
  const chain = await W.verifyChain(t.workspaceId);
  assert.equal(chain.ok, true, 'the chain still verifies with the verification entry in it');
});

test('verify: a claim the record contradicts is reported as contradicted, not confirmed', async () => {
  const t = await tenant();
  const entry = await writeLog(t, { request: { job_id: 987654 }, summary: 'claimed a job that does not exist' });
  const out = await VFY.verifyEntry(t.workspaceId, entry.sequence_no, { actor: { user_id: t.userId, kind: 'session' } });
  assert.equal(out.outcome, 'contradicted');
  const rows = await q('SELECT * FROM harness_work_log WHERE workspace_id=? AND tool=?', [t.workspaceId, 'harness/verify']);
  assert.equal(rows.length, 1);
  const rs = pj(rows[0].result_state_json);
  assert.equal(rs.outcome, 'contradicted');
});

test('verify: batch run skips already-verified entries and respects the limit', async () => {
  const t = await tenant();
  const job = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, description) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'S2-BATCH-1', 'Batch job']);
  const jobId = Number(job.insertId);
  await writeLog(t, { request: { job_id: jobId }, summary: 'batch one' });
  await writeLog(t, { request: { job_id: jobId }, summary: 'batch two' });
  const first = await VFY.verifyRecentOutcomes(t.workspaceId, { projectId: t.projectId, limit: 1, actor: { user_id: t.userId, kind: 'session' } });
  assert.equal(first.verified_count, 1);
  const second = await VFY.verifyRecentOutcomes(t.workspaceId, { projectId: t.projectId, limit: 10, actor: { user_id: t.userId, kind: 'session' } });
  assert.equal(second.verified_count, 1, 'the already-verified entry is not verified twice');
  const third = await VFY.verifyRecentOutcomes(t.workspaceId, { projectId: t.projectId, limit: 10, actor: { user_id: t.userId, kind: 'session' } });
  assert.equal(third.verified_count, 0);
});

test('verify: tenant isolation — a sequence number from another workspace is not found', async () => {
  const t = await tenant();
  const other = await tenant();
  const entry = await writeLog(other, { summary: 'other tenant entry' });
  await assert.rejects(() => VFY.verifyEntry(t.workspaceId, entry.sequence_no, { actor: {} }), /not found/i);
});
