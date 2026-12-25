// R-23 Photo Completeness Check — DB test (own database; skip when down).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

let pool = null;
let dbReady = false;
let W;
let P;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool, q } = await import('../src/db.js');
    pool = getPool();
    const { createWorkspaceWithOwner } = await import('../src/auth.js');
    const { workspaceId } = await createWorkspaceWithOwner({
      email: 'r23-owner@example.com', password: 'longenough123', workspaceName: 'R23 WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'R23 Business', 'r23.example', 'crr']);
    P = proj.insertId;
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('completed jobs: missing sets named, complete sets silent', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const { createJobTx } = await import('../src/field/store.js');
  const field = { createJob: (scope, input) => createJobTx(scope, input) };
  const scope = { workspaceId: W, projectId: P, userId: null };
  const mk = (input) => field.createJob(scope, { customer_name: 'Photo Tester', ...input });
  const photo = (jobId, stage) => q(
    "INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage) VALUES (?, ?, ?, ?, 'photo', ?)",
    [W, P, jobId, randomUUID(), stage]);

  const noPhotos = await mk({ status: 'Completed', date_completed: '2026-12-14' });
  const partial = await mk({ status: 'Paid', date_completed: '2026-12-14' });
  await photo(partial.id, 'before');
  await photo(partial.id, 'after');
  const complete = await mk({ status: 'Completed', date_completed: '2026-12-14' });
  await photo(complete.id, 'before');
  await photo(complete.id, 'during');
  await photo(complete.id, 'after');
  const old = await mk({ status: 'Completed', date_completed: '2026-11-01' });
  void old;

  const { scanPhotoCompleteness } = await import('../src/flows/routines.js');
  const findings = await scanPhotoCompleteness(pool, { workspaceId: W, projectId: P });
  assert.equal(findings.length, 2);
  const byJob = new Map(findings.map((f) => [f.detail.job_id, f]));
  assert.ok(byJob.get(noPhotos.id).title.includes('NO photos'));
  assert.deepEqual(byJob.get(partial.id).detail.missing, ['during']);
  assert.equal(byJob.get(complete.id), undefined);
});
