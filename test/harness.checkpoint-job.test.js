// Harness Wave 2 — the daily checkpoint job's queue discipline (regression for the Dec 16 poison
// loop: the handler never returned done:true, so tick() requeued it forever, and ensure passed a
// dedupeKey that enqueue() ignores, so the scheduler minted ~2 copies/min and starved the queue).
// Run with its own database: TEST_DATABASE_URL=<redacted>
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-checkpoint';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');
const W = await import('../src/harness/worklog.js');
const { tick } = await import('../src/jobs.js');
const { ensureHarnessCheckpointJobs, harnessCheckpointDailyHandler } = await import('../src/harness/checkpoint-job.js');

const V = { verified: ['checkpoint job regression'], not_checked: ['nothing else'] };

async function tenantWithLogRow() {
  const { workspaceId } = await createWorkspaceWithOwner({ email: 'ckpt@example.com', password: 'longenough123', workspaceName: 'Ckpt Co', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Ckpt Brand', 'ckpt.example']);
  await W.writeEntry({ workspaceId, projectId: Number(p.insertId), tool: 'field/board', actor: {}, request: {}, response: {}, approver: { kind: 'auto' }, resultState: { state: 'read' }, state: 'read', summary: 'seed row for checkpoint', verified: V });
  return workspaceId;
}
const queuedCount = async () => Number((await one('SELECT COUNT(*) AS c FROM jobs WHERE type = ?', ['harness_checkpoint_daily'])).c);

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.harness.worklog = true; await closePool(); });
beforeEach(async () => { config.harness.worklog = true; await resetTables(); });

test('handler returns done:true on the success path and writes a real checkpoint', async () => {
  const workspaceId = await tenantWithLogRow();
  const out = await harnessCheckpointDailyHandler();
  assert.equal(out.done, true, 'success path must carry done:true or tick() requeues the job forever');
  assert.equal(out.result?.checkpoints, 1, 'one checkpoint for the one workspace with log rows');
  const cp = await one('SELECT * FROM harness_checkpoints WHERE workspace_id = ?', [workspaceId]);
  assert.ok(cp, 'checkpoint row exists');
});

test('handler returns done:true on the flag-off path', async () => {
  config.harness.worklog = false;
  try {
    const out = await harnessCheckpointDailyHandler();
    assert.equal(out.done, true, 'flag-off path must also carry done:true');
  } finally { config.harness.worklog = true; }
});

test('ensure called repeatedly for the same day yields exactly ONE queued job', async () => {
  await ensureHarnessCheckpointJobs();
  await ensureHarnessCheckpointJobs();
  await ensureHarnessCheckpointJobs();
  assert.equal(await queuedCount(), 1, 'dedupe must be honored: one checkpoint job per day');
  const row = await one('SELECT state, dedupe_key FROM jobs WHERE type = ?', ['harness_checkpoint_daily']);
  assert.equal(row.state, 'queued');
  assert.ok(row.dedupe_key, 'the job carries the real dedupe key');
});

test('a tick cycle completes the checkpoint job to done and ensure does not mint another that day', async () => {
  await tenantWithLogRow();
  await ensureHarnessCheckpointJobs();
  const summary = await tick({ limit: 10 });
  assert.equal(summary.done, 1, 'tick reports the job done');
  assert.equal(summary.requeued, 0, 'nothing requeued');
  const row = await one('SELECT state, attempts FROM jobs WHERE type = ?', ['harness_checkpoint_daily']);
  assert.equal(row.state, 'done', 'job reaches done instead of recycling');
  assert.equal(Number(row.attempts), 1, 'exactly one attempt');
  await ensureHarnessCheckpointJobs();
  assert.equal(await queuedCount(), 1, 'still one job total for the day after completion');
});
