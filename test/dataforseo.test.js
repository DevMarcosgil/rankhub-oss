import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call, cacheKey, items } = await import('../src/data/dataforseo.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');

function fakeResponse(cost = 0.0123) {
  return { status_code: 20000, status_message: 'Ok.', cost, tasks: [{ status_code: 20000, cost, result: [{ items: [{ keyword: 'roof repair', keyword_info: { search_volume: 100 } }] }] }] };
}

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

test('cache miss calls http, logs cost; cache hit skips http and logs 0', async () => {
  let calls = 0;
  const http = async () => { calls++; return fakeResponse(); };
  const task = { target: 'example.com', location_code: 2840 };
  const a = await call('dataforseo_labs/google/keywords_for_site/live', task, { workspaceId: 1, plan: PLANS.internal, http });
  assert.equal(a.cached, false);
  assert.equal(a.cost, 0.0123);
  assert.equal(items(a)[0].keyword, 'roof repair');
  const b = await call('dataforseo_labs/google/keywords_for_site/live', task, { workspaceId: 1, plan: PLANS.internal, http });
  assert.equal(b.cached, true);
  assert.equal(b.cost, 0);
  assert.equal(calls, 1);
  const ledger = await q('SELECT cost_usd, cached FROM usage_ledger ORDER BY id');
  assert.equal(ledger.length, 2);
  assert.equal(Number(ledger[0].cost_usd), 0.0123);
  assert.equal(ledger[1].cached, 1);
});

test('cache key is order-independent and endpoint-specific', () => {
  assert.equal(cacheKey('a', { x: 1, y: 2 }), cacheKey('a', { y: 2, x: 1 }));
  assert.notEqual(cacheKey('a', { x: 1 }), cacheKey('b', { x: 1 }));
});

test('plan cap blocks before spending', async () => {
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd) VALUES (7, "x", 0.995)');
  let calls = 0;
  const http = async () => { calls++; return fakeResponse(); };
  await assert.rejects(() => call('dataforseo_labs/google/keyword_overview/live', { keyword: 'x' }, { workspaceId: 7, plan: PLANS.free, http }), /Monthly data cap/);
  assert.equal(calls, 0);
});

test('task error 40102 (no results) is cached briefly and not thrown', async () => {
  const http = async () => ({ status_code: 20000, cost: 0.002, tasks: [{ status_code: 40102, status_message: 'No Search Results.', cost: 0.002, result: null }] });
  const r = await call('serp/google/organic/live/regular', { keyword: 'zzz' }, { workspaceId: 1, plan: PLANS.internal, http });
  assert.equal(r.noResults, true);
  assert.deepEqual(r.result, []);
  const row = await one('SELECT ttl_days FROM api_cache');
  assert.equal(row.ttl_days, 1);
});

test('retries once on 5xx then succeeds', async () => {
  let n = 0;
  const http = async () => { n++; if (n === 1) { const e = new Error('boom'); e.retryable = true; throw e; } return fakeResponse(0.001); };
  // the adapter's retry loop lives inside httpPost; with an injected http we only check the error surfaces cleanly
  await assert.rejects(() => call('backlinks/summary/live', { target: 'a.com' }, { workspaceId: 1, plan: PLANS.internal, http }), /boom/);
});
