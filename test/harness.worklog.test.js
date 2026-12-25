// Harness Wave 2 — AI Work Log + Working Memory (HARNESS_WORKLOG). The append-only per-call record
// with the five audit fields, hash chain + signed checkpoints, the per-call meter, per-role rollup,
// verified_json enforcement, tenant isolation, working-memory charter semantics, brief integration,
// both shells' surfaces, and the synthetic ingest-job round-trip.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w2worklog
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w2';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const W = await import('../src/harness/worklog.js');
const M = await import('../src/harness/memory.js');
const B = await import('../src/harness/brief.js');
const { aiActivityPanel } = await import('../src/ros/work-log.js');
const { renderAiActivityPanel } = await import('../src/ros/harness-worklog-plugin.js');
const { monthStartUtc } = await import('../src/plans.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w2-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W2 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w2-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w2 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('a run=true write through dispatch produces a log row with all five audit fields + meter', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Carrying: Fortner job needs a pitch check.' } });
  assert.equal(res.status, 200);
  assert.ok(res.body.harness_meter, 'harness_meter present in result metadata');
  assert.ok('remaining_usd' in res.body.harness_meter.workspace, 'workspace remaining cap present');
  assert.ok('remaining_usd' in res.body.harness_meter.key, 'key remaining cap present');
  const rows = await W.listEntries(t.workspaceId, { projectId: t.projectId });
  assert.ok(rows.length >= 1, 'a work-log row was written');
  const e = rows[0];
  assert.ok(e.actor && e.actor.api_key_id, 'audit field 1: actor identity from the credential');
  assert.ok(e.created_at, 'audit field 2: timestamp');
  assert.ok(e.request && e.response, 'audit field 3: canonical request/response stored');
  assert.ok(e.approver && e.approver.kind, 'audit field 4: approver recorded');
  assert.ok(e.result_state && e.result_state.state, 'audit field 5: resulting resource state recorded');
  assert.ok(e.entry_hash && e.prev_hash !== undefined, 'hash chain fields present');
});

test('a refused call logs state=refused', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'worklog', args: { project: 999999 } });
  assert.equal(res.status, 404);
  const rows = await W.listEntries(t.workspaceId, {});
  assert.ok(rows.some((e) => e.state === 'refused'), 'the refusal was logged as refused');
});

test('workspace A log is invisible to workspace B (External User standard)', async () => {
  const a = await tenant(); const b = await tenant();
  await W.writeEntry({ workspaceId: a.workspaceId, projectId: a.projectId, tool: 'field/board', actor: { user_id: a.userId }, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'A only entry', verified: V });
  assert.equal((await W.listEntries(b.workspaceId, {})).length, 0);
  const { auth: authB } = await keyAuth(b);
  const res = await runTool({ auth: authB, toolkit: 'harness', slug: 'worklog', args: { project: a.projectId } });
  assert.equal(res.status, 404, 'foreign project resolves 404 through dispatch');
});

test('role-attributed entry round-trips role_id + cost and appears in the per-role rollup', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'seo/audit', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'spent' }, state: 'spent', summary: 'Estimator run', roleId: 'estimator', costUsd: 12.5, verified: V });
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'Unroled read', costUsd: 0, verified: V });
  const roll = await W.roleRollup(t.workspaceId, monthStartUtc());
  const est = roll.find((r) => r.role_id === 'estimator');
  assert.ok(est && est.entries === 1 && est.cost_usd === 12.5, 'estimator rollup has the entry and month cost');
  const none = roll.find((r) => r.role_id === null);
  assert.ok(none && none.role_label === 'no role', 'unroled entries grouped honestly as "no role"');
});

test('an entry without a verified_json not-checked list is rejected at write time', async () => {
  const t = await tenant();
  await assert.rejects(() => W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'x/y', actor: {}, request: {}, response: {}, resultState: {}, state: 'read', summary: 'no verified' }), (e) => e.code === 'verified_required');
  await assert.rejects(() => W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'x/y', actor: {}, request: {}, response: {}, resultState: {}, state: 'read', summary: 'empty verified', verified: { verified: ['x'] } }), (e) => e.code === 'verified_required');
});

test('hash chain verifies clean and fails when a stored entry is altered', async () => {
  const t = await tenant();
  for (let i = 0; i < 3; i++) await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: { i }, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: `entry ${i}`, verified: V });
  assert.equal((await W.verifyChain(t.workspaceId)).ok, true);
  await q("UPDATE harness_work_log SET summary = 'tampered' WHERE workspace_id = ? AND sequence_no = 2", [t.workspaceId]);
  const v = await W.verifyChain(t.workspaceId);
  assert.equal(v.ok, false); assert.equal(v.at_sequence_no, 2);
});

test('checkpoint signature verifies from the export bundle alone', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'for checkpoint', verified: V });
  await W.createCheckpoint(t.workspaceId);
  const bundle = await W.exportBundle(t.workspaceId);
  assert.equal(bundle.chain.ok, true);
  assert.equal(bundle.checkpoint_signature_valid, true, 'an outsider recomputes the chain and verifies the signature from the bundle');
  assert.equal(W.verifyCheckpointSignature({ workspace_id: bundle.checkpoint.workspace_id, checkpoint_date: bundle.checkpoint.checkpoint_date, head_sequence_no: bundle.checkpoint.head_sequence_no, head_hash: 'deadbeef', entry_count: bundle.checkpoint.entry_count }, bundle.checkpoint.signature), false);
});

test('secrets are redacted before storage', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'x/y', actor: {}, request: { api_key: 'sk-live-123', note: 'ok' }, response: {}, approver: { kind: 'auto' }, resultState: {}, state: 'read', summary: 'redaction check', verified: V });
  const [e] = await W.listEntries(t.workspaceId, {});
  assert.equal(e.request.api_key, '[redacted]'); assert.equal(e.request.note, 'ok');
});

test('memory edit snapshots first, restore creates a new revision, malformed edit leaves prior current', async () => {
  const t = await tenant();
  const n1 = await M.updateNote(t.workspaceId, t.projectId, { body: 'First version of the note.' });
  assert.equal(n1.current_revision, 1);
  const n2 = await M.updateNote(t.workspaceId, t.projectId, { noteId: n1.id, body: 'Second version, tightened.' });
  assert.equal(n2.current_revision, 2);
  const snap = await one('SELECT * FROM harness_memory_revisions WHERE note_id = ? AND revision = 1', [n1.id]);
  assert.match(snap.body_md, /First version/);
  await assert.rejects(() => M.updateNote(t.workspaceId, t.projectId, { noteId: n1.id, body: '   ' }), (e) => e.code === 'malformed_edit');
  const afterBad = await M.getNote(t.workspaceId, t.projectId, n1.id);
  assert.equal(afterBad.current_revision, 2, 'malformed edit left the prior revision current');
  assert.match(afterBad.body_md, /Second version/);
  const restored = await M.restoreNote(t.workspaceId, t.projectId, n1.id, 1);
  assert.equal(restored.current_revision, 3, 'restore creates a NEW revision');
  assert.match(restored.body_md, /First version/);
});

test('memory charter: canonical mutation, durable writes and secrets are refused', async () => {
  const t = await tenant();
  await assert.rejects(() => M.updateNote(t.workspaceId, t.projectId, { body: 'Please update the invoice total to $500.' }), (e) => e.code === 'canonical_refused');
  await assert.rejects(() => M.updateNote(t.workspaceId, t.projectId, { body: 'A new standing rule for everyone.', kind: 'durable' }), (e) => e.code === 'durable_proposal_only');
  await assert.rejects(() => M.updateNote(t.workspaceId, t.projectId, { body: 'the api_key: sk-abcdefghijklmnop1234 lives here' }), (e) => e.code === 'secret_refused');
  assert.equal((await M.listNotes(t.workspaceId, t.projectId)).length, 0, 'refused writes stored nothing');
});

test('memory tools cannot mutate a canonical job record', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  const job = await q("INSERT INTO field_jobs (workspace_id, project_id, job_code, status, company) VALUES (?,?,?,'Needs Bid','Canon LLC')", [t.workspaceId, t.projectId, '26-W2']);
  const beforeRow = await one('SELECT * FROM field_jobs WHERE id = ?', [job.insertId]);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { project: t.projectId, run: true, body_md: 'Update the job status to Paid and change the invoice.' } });
  assert.notEqual(res.body.state, 'ok');
  const afterRow = await one('SELECT * FROM field_jobs WHERE id = ?', [job.insertId]);
  assert.deepEqual(String(afterRow.status), String(beforeRow.status));
});

test('a synthetic ingest-job entry round-trips manifest totals without storing ingested content', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'harness/brain-ingest', actor: { user_id: t.userId }, request: { source: 'drive-fixture' }, response: { job: 'ingest-1' }, approver: { kind: 'auto' }, resultState: { state: 'written', ingest: { files_seen: 40, files_ingested: 37, files_skipped: 2, files_failed: 1, total_bytes: 123456, indexed_tokens: 8900, document_ids: [11, 12] } }, state: 'written', summary: 'Brain ingest job ingest-1: 37/40 files', costUsd: 0.42, verified: V });
  const [e] = await W.listEntries(t.workspaceId, {});
  assert.equal(e.result_state.ingest.files_ingested, 37);
  assert.equal(e.result_state.ingest.total_bytes, 123456);
  assert.ok(!JSON.stringify(e).includes('chunk text'), 'no ingested content in the log entry');
});

test('brief gains since-you-were-last-here + working-memory digest inside the ceiling', async () => {
  const t = await tenant(); const { auth } = await keyAuth(t);
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'written' }, state: 'written', summary: 'Moved a job', verified: V });
  await M.updateNote(t.workspaceId, t.projectId, { body: 'Carrying forward: the Fortner pitch check.' });
  const brief = await B.assembleBrief({ workspaceId: t.workspaceId, projectId: t.projectId, auth: { ...auth, clientHint: '' } });
  assert.equal(brief.since_last_here.available, true);
  assert.ok(brief.since_last_here.entries.length >= 1 && brief.since_last_here.entries.length <= 5);
  assert.equal(brief.working_memory.available, true);
  assert.match(brief.working_memory.entries[0].digest, /Fortner/);
});

test('ROS panel projection + Classic render carry the rows', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'Panel row summary', roleId: 'estimator', costUsd: 3.25, verified: V });
  const panel = await aiActivityPanel({ workspaceId: t.workspaceId, projectId: t.projectId });
  assert.equal(panel.entries.length, 1); assert.match(panel.entries[0].summary, /Panel row/);
  const html = renderAiActivityPanel(panel);
  assert.match(html, /Panel row summary/); assert.match(html, /AI activity/);
  const htmlClassic = renderAiActivityPanel(panel, { classic: true });
  assert.match(htmlClassic, /Panel row summary/);
});

test('activity search finds entries by summary text', async () => {
  const t = await tenant();
  await W.writeEntry({ workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'written' }, state: 'written', summary: 'Fortner job moved to Scheduled', verified: V });
  const found = await W.searchEntries(t.workspaceId, { projectId: t.projectId, query: 'Fortner' });
  assert.ok(found.length >= 1);
});
