// Battery Fail 1 (type 199) regression — /harness/* PAGE-route reads must write
// harness_work_log entries the way dispatch reads do. The page hook in src/app.js
// historically fired only under HARNESS_RUNTIME (the Codex strict runtime, dark in
// production), so with the production flag set (WORKLOG on, RUNTIME off) page reads
// wrote ZERO entries while dispatch reads logged. This suite runs the production
// flag set — every harness wave on, RUNTIME off — and asserts page reads land in
// the log, scoped, with no query data recorded.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_harness_pagelog
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'BRAIN', 'CUSTOM_TOOLS', 'SEATS', 'ORG', 'DELEGATE']) {
  process.env['HARNESS_' + flag] = '1';
}
delete process.env.HARNESS_RUNTIME; // production posture: the strict runtime is OFF
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.HARNESS_SIGNING_KEY = randomUUID();

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { worklogEnabled } = await import('../src/harness/worklog.js');
const { config } = await import('../src/config.js');

let app, ws, uid, pid;
before(async () => {
  assert.ok(ok, 'test database must be available');
  assert.equal(worklogEnabled(), true, 'worklog must be on for this suite');
  assert.equal(!!config.harness.runtime, false, 'runtime must be OFF for this suite (production posture)');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); await closePool(); });
beforeEach(async () => {
  await resetTables();
  ({ workspaceId: ws, userId: uid } = await createWorkspaceWithOwner({
    email: randomUUID() + '@example.com', password: randomUUID(), workspaceName: 'Page Log Co', plan: 'agency',
  }));
  await setWorkspaceApps(ws, APP_KEYS);
  pid = Number((await q('INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,?)',
    [ws, 'Page Log Roofing', 'pagelog.example'])).insertId);
});

const sessionHeaders = () => ({
  cookie: 'rh_session=' + signSession({ uid, wid: ws, sv: 0, exp: Date.now() + 600000 }) + '; rh_project=' + pid,
  accept: 'text/html',
});
const pageRows = () => q(
  "SELECT * FROM harness_work_log WHERE workspace_id=? AND tool='harness/page' ORDER BY id", [ws]);

test('Classic /harness page read writes a scoped harness/page work-log entry (runtime off)', async () => {
  const res = await app.inject({ headers: sessionHeaders(), url: '/harness?project=' + pid });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const rows = await pageRows();
  assert.equal(rows.length, 1, 'exactly one page entry for one page read');
  assert.equal(Number(rows[0].project_id), pid, 'entry is scoped to the page project');
  assert.equal(rows[0].state, 'read');
});

test('ROS /ros/harness page read writes a scoped harness/page work-log entry (runtime off)', async () => {
  const res = await app.inject({ headers: sessionHeaders(), url: '/ros/harness?project=' + pid });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const rows = await pageRows();
  assert.equal(rows.length, 1, 'exactly one page entry for one page read');
  assert.equal(Number(rows[0].project_id), pid);
  assert.equal(rows[0].state, 'read');
});

test('page entries record the registered route only — never query data', async () => {
  const res = await app.inject({ headers: sessionHeaders(), url: '/harness?project=' + pid + '&leak=privateTestText' });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const rows = await pageRows();
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows[0].request_json).includes('privateTestText'), 'query data must not reach the log');
  assert.ok(!JSON.stringify(rows[0].request_json).includes('leak'), 'query keys must not reach the log');
});

test('API-key page read records key attribution on the harness/page entry (friction batch)', async () => {
  const { createKey } = await import('../src/api/keys.js');
  const k = await createKey({ workspaceId: ws, userId: uid, name: 'page-log key', scopes: ['read', 'run', 'write'] });
  // Bearer keys are allowed on read-only ?format=json GETs (src/auth.js bearerAllowed);
  // the entry must name the key the way dispatch entries do: api_key_id present
  // (redacted to [redacted] by the work-log redactor) plus the readable key_id twin.
  const res = await app.inject({ headers: { authorization: 'Bearer ' + k.raw, accept: 'application/json' }, url: '/harness?project=' + pid + '&format=json' });
  const rows = await pageRows();
  assert.equal(rows.length, 1, 'exactly one page entry for the API-key read (HTTP ' + res.statusCode + ')');
  const actor = typeof rows[0].actor_json === 'string' ? JSON.parse(rows[0].actor_json) : rows[0].actor_json; // the driver returns JSON columns parsed
  assert.equal(actor.kind, 'api-key');
  assert.equal(actor.key_id, k.id, 'the readable key twin carries the key id');
  assert.equal(actor.api_key_id, '[redacted]', 'api_key_id is recorded and redacted, exactly like dispatch entries');
});
