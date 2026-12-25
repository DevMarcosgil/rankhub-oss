import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { enqueue, tick, registerJob, jobStats } = await import('../src/jobs.js');
const { one } = await import('../src/db.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

test('chunked job requeues until done; failing job retries then fails', async () => {
  let steps = 0;
  registerJob('t_chunk', async (job) => {
    steps++;
    const n = (job.payload.n || 0) + 1;
    return n >= 3 ? { done: true, result: { n } } : { done: false, payload: { ...job.payload, n } };
  });
  registerJob('t_fail', async () => { throw new Error('nope'); });
  const id = await enqueue('t_chunk', { key: 'k1' });
  await enqueue('t_chunk', { key: 'k1' }, { dedupe: true }); // deduped
  const fid = await enqueue('t_fail', {});
  let s = await tick();
  assert.equal(s.ran, 2);
  assert.equal(s.requeued, 1);
  assert.equal(s.failed, 1);
  await tick(); await tick();
  const row = await one('SELECT state, result FROM jobs WHERE id = ?', [id]);
  assert.equal(row.state, 'done');
  const result = typeof row.result === 'string' ? JSON.parse(row.result) : row.result; // mysql2 parses JSON columns
  assert.equal(result.n, 3);
  assert.equal(steps, 3);
  const f = await one('SELECT state, attempts, run_after FROM jobs WHERE id = ?', [fid]);
  assert.equal(f.state, 'queued'); // backoff 5 min, not due yet
  assert.equal(f.attempts, 1);
  const stats = await jobStats();
  assert.equal(stats.done, 1);
});
