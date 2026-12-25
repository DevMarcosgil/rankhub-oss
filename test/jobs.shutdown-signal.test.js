// test/jobs.shutdown-signal.test.js - tick() hands every handler the shutdown signal it was given as `shutdown` (separate from the
// per-job `signal`, which only a lost lease aborts), so a long job can stop starting new paid calls when a deploy begins.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { enqueue, tick, registerJob } = await import('../src/jobs.js');
const { closePool } = await import('../src/db.js');
before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

test('tick passes the shutdown signal to the handler as `shutdown` and keeps `signal` per job', async () => {
  let seen = null;
  registerJob('test/shutdown-probe', async (job, opts) => { seen = opts; return { done: true }; });
  await enqueue('test/shutdown-probe', {}, {});
  const stop = new AbortController();
  const summary = await tick({ budgetMs: 5000, signal: stop.signal });
  assert.equal(summary.done, 1);
  assert.equal(seen.shutdown, stop.signal);
  assert.notEqual(seen.signal, stop.signal, 'the per-job signal is unchanged');
  assert.equal(typeof seen.deadline, 'number');
  stop.abort();
  assert.equal(seen.shutdown.aborted, true);
  assert.equal(seen.signal.aborted, false, 'a shutdown does not abort the job in flight (that would count as a job failure)');
});
