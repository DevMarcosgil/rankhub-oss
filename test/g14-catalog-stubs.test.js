// G-14: the five catalog-only stubs (crm/notifications, crm/email-settings, crm/lsa,
// field/agents, field/flows) get real handlers over the stores their standalone pages
// already use — no placeholder view model may answer for them again.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, ensureTestDb } from './helpers.js';

const ok = await dbAvailable();
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { toolCounts } = await import('../src/api/tools.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');

const STUBS = ['crm/notifications', 'crm/email-settings', 'crm/lsa', 'field/agents', 'field/flows'];

test('the five G-14 stubs are no longer catalog-only', () => {
  for (const key of STUBS) assert.ok(getTool(key), `${key} must have a registered handler`);
  const left = toolCounts().catalog_only;
  for (const key of STUBS) assert.ok(!left.includes(key), `${key} must not stay catalog-only`);
  // The only catalog-only entries left are the two pre-existing flag-gated registrations
  // (field/brand-kit behind BRAND_KIT, field/shelf behind MERCH): their handlers register
  // when their flag is on, exactly like the harness waves.
  assert.deepEqual(left, ['field/brand-kit', 'field/shelf']);
});

let ws;
before(async () => { if (ok) { await ensureTestDb(); } });
after(async () => { await closePool(); });
beforeEach(async () => {
  if (!ok) return;
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'g14@example.com', password: 'longenough123', workspaceName: 'G14 WS' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'g14.example']);
  ws = { workspaceId, userId, projectId: p.insertId };
});

const ctxFor = (method = 'GET', query = {}) => ({
  req: { method, query, auth: { user: { id: ws.userId, role: 'owner' }, workspace: { id: ws.workspaceId } } },
  user: { id: ws.userId, role: 'owner' },
  workspace: { id: ws.workspaceId },
  project: { id: ws.projectId },
  projects: [{ id: ws.projectId }],
  input: {},
});
const call = (key, method, query) => getTool(key).handler(ctxFor(method, query));

test('crm/notifications handler returns the caller\'s real notifications and prefs', { skip: !ok }, async () => {
  await q('INSERT INTO crm_notifications (workspace_id, project_id, user_id, kind, title, body, url) VALUES (?,?,?,?,?,?,?)',
    [ws.workspaceId, ws.projectId, ws.userId, 'job', 'Roof finished', 'Crew wrapped up', '/field/board']);
  const vm = await call('crm/notifications');
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.unread, 1);
  assert.equal(vm.extra.items.length, 1);
  assert.equal(vm.extra.items[0].title, 'Roof finished');
  assert.ok(Array.isArray(vm.extra.prefs) && vm.extra.prefs.length > 0, 'per-kind prefs ride along');
  const done = await call('crm/notifications', 'POST', { action: 'mark-all' });
  assert.equal(done.extra.result.marked, 1);
  const afterVm = await call('crm/notifications');
  assert.equal(afterVm.extra.unread, 0);
});

test('crm/email-settings handler returns the real workspace email status', { skip: !ok }, async () => {
  const vm = await call('crm/email-settings');
  assert.equal(vm.state, 'ok');
  assert.ok('on' in vm.extra && 'settings' in vm.extra, 'status + settings from emailStatus()');
  assert.ok(vm.kpis.some((k) => k.label === 'Sending'));
});

test('crm/lsa handler returns settings, gmail state and lead counts', { skip: !ok }, async () => {
  const vm = await call('crm/lsa');
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.imported, 0);
  assert.ok(vm.extra.settings && 'enabled' in vm.extra.settings);
  const saved = await call('crm/lsa', 'POST', { action: 'save-settings', customer_ids: '123-456-7890', enabled: '0' });
  assert.notEqual(saved.statusCode, 400);
  const again = await call('crm/lsa');
  assert.deepEqual(again.extra.settings.customer_ids, ['123-456-7890']);
});

test('field/agents handler lists the workspace agent packages and this project\'s hires', { skip: !ok }, async () => {
  const vm = await call('field/agents');
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.extra.packages, []);
  assert.deepEqual(vm.extra.hires, []);
  assert.ok(vm.kpis.some((k) => k.label === 'Agent packages'));
});

test('field/flows handler lists this project\'s flows and recent runs', { skip: !ok }, async () => {
  const vm = await call('field/flows');
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.extra.flows, []);
  assert.ok(vm.kpis.some((k) => k.label === 'Flows'));
});
