import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { dbAvailable, resetTables } from './helpers.js';

const available = await dbAvailable();
if (!available) throw new Error('test DB unavailable');
const { q, one, migrate, closePool, withAdvisoryLock } = await import('../src/db.js');
const { enqueue, tick, registerJob, recordHeartbeat, runtimeStatus } = await import('../src/jobs.js');
const { enqueueDaily } = await import('../src/jobs/schedule.js');
beforeEach(resetTables);
after(closePool);

test('concurrent enqueue produces one active job; completion permits an intentional rerun', async () => {
  const ids = await Promise.all(Array.from({ length: 16 }, () => enqueue('runtime_dedupe', { key: 'same' }, { dedupe: true })));
  assert.equal(new Set(ids).size, 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), 1);
  registerJob('runtime_dedupe', async () => ({ done: true }));
  await tick();
  assert.notEqual(await enqueue('runtime_dedupe', { key: 'same' }, { dedupe: true }), ids[0]);
});

test('two workers never execute the same claim concurrently', async () => {
  let calls = 0;
  registerJob('runtime_claim', async () => { calls++; await pause(75); return { done: true }; });
  await enqueue('runtime_claim');
  await Promise.all([tick(), tick()]);
  assert.equal(calls, 1);
  assert.equal((await one('SELECT state FROM jobs')).state, 'done');
});

test('an active handler renews its lease; an expired lease is reclaimed', async () => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  registerJob('runtime_lease', async () => { entered(); await pause(3300); return { done: true }; });
  const id = await enqueue('runtime_lease');
  const first = tick({ leaseSeconds: 2 });
  await started;
  await pause(2300);
  const other = await tick({ leaseSeconds: 2 });
  assert.equal(other.ran, 0);
  assert.equal((await first).done, 1);
  await q('UPDATE jobs SET state = "running", lease_token = "abandoned", lease_expires_at = NOW() - INTERVAL 1 SECOND WHERE id = ?', [id]);
  registerJob('runtime_lease', async () => ({ done: true }));
  assert.equal((await tick()).done, 1);
  assert.equal(Number((await one('SELECT failures FROM jobs WHERE id = ?', [id])).failures), 1);
});

test('completion from a superseded lease cannot overwrite a newer worker', async () => {
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  registerJob('runtime_fence', async () => { entered(); await new Promise((resolve) => { release = resolve; }); return { done: true, result: 'stale' }; });
  const id = await enqueue('runtime_fence');
  const first = tick();
  await started;
  await q('UPDATE jobs SET lease_token = "replacement", result = ? WHERE id = ?', [JSON.stringify('newer'), id]);
  release();
  assert.equal((await first).done, 0);
  const row = await one('SELECT state, result, lease_token FROM jobs WHERE id = ?', [id]);
  assert.equal(row.state, 'running');
  assert.equal(row.lease_token, 'replacement');
  assert.equal(row.result, 'newer');
});

test('successful chunks do not exhaust five actual retries', async () => {
  let calls = 0;
  registerJob('runtime_chunks', async () => { calls++; if (calls > 6) throw new Error('retryable'); return { done: false }; });
  const id = await enqueue('runtime_chunks');
  for (let i = 0; i < 7; i++) await tick();
  let row = await one('SELECT * FROM jobs WHERE id = ?', [id]);
  assert.equal(row.state, 'queued');
  assert.equal(Number(row.failures), 1);
  for (let i = 0; i < 4; i++) { await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [id]); await tick(); }
  row = await one('SELECT state, failures FROM jobs WHERE id = ?', [id]);
  assert.equal(row.state, 'failed');
  assert.equal(Number(row.failures), 5);
});

test('customer paid rank checks require explicit opt-in; weekly means Monday UTC', async () => {
  const w = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("Customer", "runtime-customer", "pro")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, "Site", "example.com")', [w.insertId]);
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "example")', [p.insertId]);
  assert.equal((await enqueueDaily({ date: '2026-10-05' })).enqueued, 0);
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ rank_schedule: 'weekly' }), p.insertId]);
  assert.equal((await enqueueDaily({ date: '2026-10-06' })).enqueued, 0);
  assert.equal((await enqueueDaily({ date: '2026-10-05' })).enqueued, 1);
  await q('UPDATE jobs SET state = "done"');
  assert.equal((await enqueueDaily({ date: '2026-10-05' })).enqueued, 0);
});

test('worker health distinguishes missing, live, stale and stopped workers', async () => {
  assert.equal((await runtimeStatus()).healthy, false);
  await recordHeartbeat('test-worker', { scheduled: true });
  assert.equal((await runtimeStatus()).healthy, true);
  await q('UPDATE runtime_heartbeats SET heartbeat_at = NOW() - INTERVAL 200 SECOND');
  assert.equal((await runtimeStatus()).healthy, false);
  await recordHeartbeat('test-worker', { stopped: true });
  assert.equal((await runtimeStatus()).healthy, false);
});

test('scheduler advisory lock excludes another process and releases on error', async () => {
  const result = await withAdvisoryLock('runtime-test', async () => {
    assert.equal((await withAdvisoryLock('runtime-test', async () => assert.fail('must not acquire'), { waitSeconds: 0 })).acquired, false);
    throw new Error('expected callback failure');
  }).catch((error) => error);
  assert.equal(result.message, 'expected callback failure');
  assert.equal((await withAdvisoryLock('runtime-test', async () => 'released')).value, 'released');
});

test('parallel migrations apply once and partial DDL failures block replay', async () => {
  const dir = await fs.mkdtemp(path.resolve('test/.runtime-migration-'));
  const name = '999_runtime_fixture.sql';
  try {
    await fs.writeFile(path.join(dir, name), 'CREATE TABLE runtime_fixture (id INT);\n');
    const results = await Promise.all([migrate(dir), migrate(dir)]);
    assert.equal(results.reduce((n, result) => n + result.applied.length, 0), 1);
    await fs.writeFile(path.join(dir, '999_runtime_failure.sql'), 'CREATE TABLE runtime_partial (id INT);\nSELECT * FROM runtime_missing_table;\n');
    await assert.rejects(migrate(dir), /runtime_missing_table/);
    await assert.rejects(migrate(dir), /Incomplete migration/);
  } finally {
    await q('DROP TABLE IF EXISTS runtime_fixture');
    await q('DROP TABLE IF EXISTS runtime_partial');
    await q('DELETE FROM schema_migrations WHERE name LIKE "999_runtime_%"');
    await q('DELETE FROM schema_migration_runs WHERE name LIKE "999_runtime_%"');
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function socialTenant(label) {
  const workspace = await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, "pro")', [label, `social-${label}`]);
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [workspace.insertId, label, `${label}.example`]);
  const { saveProjectConnection } = await import('../src/connections.js');
  await saveProjectConnection(workspace.insertId, project.insertId, 'ghl', { token: `stub-${label}`, locationId: `location-${label}` });
  await saveProjectConnection(workspace.insertId, project.insertId, 'meta', { token: `stub-${label}`, pageId: '12345' });
  return { workspaceId: workspace.insertId, projectId: project.insertId };
}

const response = (body) => ({ ok: true, status: 200, json: async () => body });

test('GBP account cache and submitted polling isolate tenant credentials', async () => {
  const a = await socialTenant('one');
  const b = await socialTenant('two');
  const { withContext } = await import('../src/context.js');
  const { gbpStatus, pollSubmitted, clearCache } = await import('../src/social/gbp.js');
  clearCache();
  const seen = [];
  const http = async (url, options) => {
    seen.push({ url, token: options.headers.Authorization });
    const label = url.includes('location-one') ? 'one' : 'two';
    return url.endsWith('/accounts')
      ? response({ accounts: [{ id: `account-${label}`, name: `Company ${label}`, platform: 'google' }] })
      : response({ post: { id: `post-${label}`, status: 'published' } });
  };
  const statusA = await withContext(a, () => gbpStatus({ project: { name: 'Company one' }, http }));
  const statusB = await withContext(b, () => gbpStatus({ project: { name: 'Company two' }, http }));
  assert.equal(statusA.account.id, 'account-one');
  assert.equal(statusB.account.id, 'account-two');
  assert.equal(seen.length, 2, 'same profile alias must not reuse another tenant cache');
  for (const [label, tenant] of [['one', a], ['two', b]]) await q('INSERT INTO social_posts (project_id, channel, body, status, external_id, location_key) VALUES (?, "gbp", "Example", "submitted", ?, "crr")', [tenant.projectId, `post-${label}`]);
  seen.length = 0;
  const result = await pollSubmitted({ http, workspaceId: a.workspaceId });
  assert.equal(result.polled, 1);
  assert.equal(seen[0].token, 'Bearer stub-one');
  assert.match(seen[0].url, /location-one/);
  assert.equal((await one('SELECT status FROM social_posts WHERE project_id = ?', [b.projectId])).status, 'submitted');
  seen.length = 0;
  await pollSubmitted({ http });
  assert.equal(seen[0].token, 'Bearer stub-two');
  assert.match(seen[0].url, /location-two/);
});

test('GBP submission is claimed once; lost responses remain held without resend', async () => {
  const tenant = await socialTenant('post');
  const { withContext } = await import('../src/context.js');
  const { publishGbpPost } = await import('../src/social/gbp.js');
  const inserted = await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "gbp", "Checking roof flashing before autumn rain", "draft")', [tenant.projectId]);
  const post = await one('SELECT * FROM social_posts WHERE id = ?', [inserted.insertId]);
  let creates = 0;
  const http = async (url) => {
    if (url.endsWith('/accounts')) return response({ accounts: [{ id: 'account-post', name: 'Our business', platform: 'google' }] });
    creates++;
    await pause(50);
    throw new Error('stub connection lost after server accepted request');
  };
  await Promise.all([withContext(tenant, () => publishGbpPost(post, { http })), withContext(tenant, () => publishGbpPost(post, { http }))]);
  assert.equal(creates, 1);
  assert.equal((await one('SELECT status FROM social_posts WHERE id = ?', [post.id])).status, 'submitting');
  await withContext(tenant, () => publishGbpPost(post, { http }));
  assert.equal(creates, 1, 'ambiguous outcomes must not be automatically reposted');
});

test('customer GBP selection requires an explicit id when multiple profiles are connected', async () => {
  const tenant = await socialTenant('profiles');
  const { withContext } = await import('../src/context.js');
  const { saveProjectConnection } = await import('../src/connections.js');
  const { gbpStatus } = await import('../src/social/gbp.js');
  const http = async () => response({ accounts: [{ id: 'a', originId: 'oa', name: 'Acme Roofing', platform: 'google' }, { id: 'b', originId: 'ob', name: 'Another Company', platform: 'google' }] });
  const status = () => withContext(tenant, () => gbpStatus({ project: { name: 'Acme Roofing' }, http }));
  assert.equal((await status()).state, 'needs_account', 'operator brand hints cannot choose a customer account');
  await saveProjectConnection(tenant.workspaceId, tenant.projectId, 'ghl', { token: 'stub-profiles', locationId: 'location-profiles', gbpAccountId: 'ob' });
  assert.equal((await status()).account.id, 'b');
});

test('Facebook ambiguous submission remains held across manual and scheduled job retries', async () => {
  const tenant = await socialTenant('facebook');
  const publisher = await import('../src/jobs/social_publish.js');
  const inserted = await q('INSERT INTO social_posts (project_id, channel, body, status) VALUES (?, "facebook", "Inspecting roof flashing before autumn rain", "draft")', [tenant.projectId]);
  let creates = 0;
  publisher.deps.http = async () => { creates++; throw new Error('stub network response lost'); };
  try {
    await enqueue('social_publish', { postId: inserted.insertId }, { workspaceId: tenant.workspaceId });
    await tick();
    assert.equal(creates, 1);
    assert.equal((await one('SELECT status FROM social_posts WHERE id = ?', [inserted.insertId])).status, 'submitting');
    await enqueue('social_publish', { postId: inserted.insertId }, { workspaceId: tenant.workspaceId });
    await tick();
    assert.equal(creates, 1);
  } finally { publisher.deps.http = undefined; }
});
