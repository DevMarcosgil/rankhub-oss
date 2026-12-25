// /healthz deploy stamp: commit (short sha) and deployedAt come from APP_COMMIT / APP_DEPLOYED_AT, which
// scripts/deploy.py sets; both are null when unset.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { buildInfo } = await import('../src/config.js');

const SHA = '0a6f23c9d1e2f3a4b5c6d7e8f90123456789abcd';
const AT = '2026-10-04T12:34:56Z';
const saved = { c: process.env.APP_COMMIT, d: process.env.APP_DEPLOYED_AT };
function restore() {
  for (const [k, v] of [['APP_COMMIT', saved.c], ['APP_DEPLOYED_AT', saved.d]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { restore(); await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

test('healthz reports commit and deployedAt from env', async () => {
  process.env.APP_COMMIT = SHA;
  process.env.APP_DEPLOYED_AT = AT;
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  const j = res.json();
  assert.equal(j.commit, SHA.slice(0, 7));
  assert.equal(j.deployedAt, AT);
  assert.ok(j.version, 'version still present beside the stamp');
  restore();
});

test('healthz reports commit and deployedAt null when unset', async () => {
  delete process.env.APP_COMMIT;
  delete process.env.APP_DEPLOYED_AT;
  const j = (await app.inject({ method: 'GET', url: '/healthz' })).json();
  assert.ok('commit' in j && 'deployedAt' in j);
  assert.equal(j.commit, null);
  assert.equal(j.deployedAt, null);
  restore();
});

test('buildInfo rejects malformed values', () => {
  assert.deepEqual(buildInfo({ APP_COMMIT: 'not-a-sha', APP_DEPLOYED_AT: 'yesterday' }), { commit: null, deployedAt: null });
  assert.deepEqual(buildInfo({ APP_COMMIT: ` ${SHA.toUpperCase()} `, APP_DEPLOYED_AT: AT }), { commit: SHA.slice(0, 7), deployedAt: AT });
  assert.deepEqual(buildInfo({}), { commit: null, deployedAt: null });
});
