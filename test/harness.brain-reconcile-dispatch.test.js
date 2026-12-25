// Brain reconcile — DISPATCH-level regression for approval #250 (Dec 20, 2026).
// The conformance fix shipped reconcileIngestJob + a handler branch, tested
// handler-direct. Live, the owner approved #250 and its execution FAILED with
// no reason shown: the stored approval payload was
//   {project:1, run:true, action:"reconcile"}
// — ingest_job_id never arrived. Root cause chain, each link pinned below:
//   1. The MCP definition of harness_brain did not declare action 'reconcile'
//      or an ingest_job_id argument at all.
//   2. Its REST-call builder copied only ['action','document_id','source_id']
//      from the caller's args, silently dropping ingest_job_id BEFORE the
//      call reached dispatch — so the Tier 3 queue stored a payload that
//      could never name its job.
//   3. The handler passed Number(0) into reconcileIngestJob, which threw a
//      generic 'ingest job not found' — no named ingest_job_id_required
//      refusal like brain-ingest's job_id_required guard.
// These tests go through the exact queue → approve → replay path
// (toRestCall → runTool → policy.executeApproval), never handler-direct.
// Run with its own database: TEST_DATABASE_URL=<redacted>
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w6recon';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { toRestCall, MCP_TOOLS } = await import('../src/api/mcp-tools.js');
const SOURCES = await import('../src/harness/brain/sources.js');
const CONN = await import('../src/harness/brain/connectors.js');
const INGEST = await import('../src/harness/brain/ingest.js');
const P = await import('../src/harness/policy.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w6recon-${seq}@example.com`, password: 'longenough123', workspaceName: `W6 Recon ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Recon Project', `w6recon-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'recon test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerOf = (t) => ({ user_id: t.userId, kind: 'session' });

async function ingestedJobWithStaleTally(t) {
  const adapter = CONN.createFixtureAdapter([1, 2, 3].map((n) => ({
    external_id: `r${n}`, title: `Recon ${n}`, collection: 'knowledge',
    modified_at: '2026-01-01T00:00:00Z', text: `Recon body ${n} about roofing.\n`,
  })));
  CONN.registerAdapter(`fixture-${t.workspaceId}`, adapter);
  const src = await SOURCES.connectSource(t.workspaceId, {
    projectId: t.projectId, type: `fixture-${t.workspaceId}`, name: 'Fixture Drive',
    scope: { folders: ['/'] }, mode: 'snapshot', consentBy: ownerOf(t),
  });
  const job = await INGEST.startIngest(t.workspaceId, { projectId: t.projectId, sourceId: src.id, actor: ownerOf(t) });
  await INGEST.runIngest(t.workspaceId, job.id);
  const done = await INGEST.getIngestJob(t.workspaceId, job.id);
  assert.equal(done.counts.ingested, 3, 'precondition: 3 documents ingested');
  // The Dec 19 muddle, same as production job #1: the record disagrees with the Brain.
  await q("UPDATE brain_ingest_jobs SET ingested_count = 99, document_ids_json = '[]' WHERE id = ?", [job.id]);
  return job.id;
}

test('the MCP definition of harness_brain declares the reconcile action and its job argument', () => {
  const tool = MCP_TOOLS.find((x) => x.name === 'harness_brain');
  assert.ok(tool, 'harness_brain is defined');
  const props = tool.inputSchema?.properties || tool.parameters?.properties || {};
  assert.ok((props.action?.enum || []).includes('reconcile'), "action enum declares 'reconcile'");
  assert.ok(props.ingest_job_id, 'ingest_job_id is a declared argument');
});

test('dispatch: an MCP reconcile call keeps ingest_job_id through queue → approve → replay and reconciles the job', async () => {
  const t = await tenant();
  const jobId = await ingestedJobWithStaleTally(t);
  const { auth } = await keyAuth(t);

  // Build the call exactly as the MCP layer does, then hand its REST body to dispatch.
  const rest = toRestCall('harness_brain', { project: t.projectId, action: 'reconcile', ingest_job_id: jobId, run: true });
  assert.equal(rest.body.ingest_job_id, jobId, 'the REST body still names the ingest job (the #250 drop point)');
  assert.equal(rest.body.action, 'reconcile');

  const queued = await runTool({ auth, toolkit: 'harness', slug: 'brain', args: { ...rest.body } });
  assert.equal(queued.status, 202, JSON.stringify(queued.body).slice(0, 300));
  assert.ok(queued.body.approval_id, 'reconcile queues as a Tier 3 approval');
  const approval = await P.getApproval(t.workspaceId, queued.body.approval_id);
  assert.equal(approval.payload?.args?.ingest_job_id, jobId, 'the STORED approval payload names the job');
  assert.equal((await INGEST.getIngestJob(t.workspaceId, jobId)).counts.ingested, 99, 'nothing reconciles before the approval executes');

  const { result } = await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal(result.body.state, 'ok', JSON.stringify(result.body).slice(0, 300));
  assert.equal(result.body.job?.id, jobId, 'the executed reconcile returns its job');
  const fixed = await INGEST.getIngestJob(t.workspaceId, jobId);
  assert.equal(fixed.counts.ingested, 3, 'ingested is rebuilt from provenance ground truth');
  assert.equal(fixed.state?.reconciled?.previous?.ingested, 99, 'the superseded tally is preserved on the record');
});

test('dispatch: a reconcile WITHOUT ingest_job_id fails with a named refusal, never a silent or generic one', async () => {
  const t = await tenant();
  await ingestedJobWithStaleTally(t);
  const { auth } = await keyAuth(t);
  const queued = await runTool({ auth, toolkit: 'harness', slug: 'brain',
    args: { project: t.projectId, run: true, action: 'reconcile' } });
  // FM3 (approval-execution fix, already in main): queue-time payload validation
  // refuses the job-less reconcile BEFORE anything is queued \u2014 403
  // payload_incomplete, naming ingest_job_id. That named, never-silent refusal
  // is the guarantee this test exists to demand; it now fires one layer earlier
  // than the handler's ingest_job_id_required guard (which still backstops any
  // path that reaches it).
  assert.equal(queued.status, 403, JSON.stringify(queued.body).slice(0, 300));
  assert.ok(JSON.stringify(queued.body).includes('payload_incomplete'),
    'the queue-time refusal is the named payload_incomplete code');
  assert.ok(JSON.stringify(queued.body).includes('ingest_job_id'),
    'the queue-time refusal names the missing argument: ingest_job_id');
  assert.ok(!queued.body.approval_id, 'nothing was queued for a job-less reconcile');
});
