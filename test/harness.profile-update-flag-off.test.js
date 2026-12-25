// Business profile write path with the Wave 3 policy gateway OFF (HARNESS_POLICY
// unset): calls reach the harness/profile-update handler directly, and the handler
// itself carries the governance — the same dual path as sop-propose / brain-connect.
// An owner session applies immediately (that is the owner's own write); an API key
// can NEVER apply: the handler files the Tier 3 proposal itself and the live
// constitution stays untouched. Validation refusals (unknown field, a price inside
// a service entry) also live in the handler, so they are exercised here.
// Run with its own database: TEST_DATABASE_URL=mysql://…/rankhub_test_profile_update_off
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
delete process.env.HARNESS_POLICY;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-profile-off';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const CONST = await import('../src/harness/constitution.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `proff-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Profile Off Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `proff-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'profile off test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });

const PATCH = {
  business: { phone: '(555) 010-2030', email: 'hello@acme.example' },
  services: ['Roof Leak Repair', 'Gutter Cleaning'],
  service_areas: { cities: ['Richmond', 'Lexington'], zips: ['40475'] },
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('an owner session writes directly — no approval is created', async () => {
  const t = await tenant();
  const res = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: PATCH } });
  assert.equal(res.body.state, 'ok', `owner write applies, got ${JSON.stringify(res.body).slice(0, 300)}`);
  assert.equal(res.body.profile.business.phone, '(555) 010-2030');
  assert.deepEqual(res.body.profile.services, ['Roof Leak Repair', 'Gutter Cleaning']);
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.record.business.email, 'hello@acme.example');
  assert.equal(stored.source, 'owner');
  const rows = await q('SELECT * FROM harness_approvals WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(rows.length, 0, 'no approval row for a direct owner write');
});

test('an API key write files the proposal itself and mutates nothing', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: PATCH } });
  // The handler's queued result surfaces through dispatch with state 'queued'
  // (the true HTTP 202 is the gateway's own queue return, gateway-on file).
  assert.equal(res.body.state, 'queued', `handler queues the key's write, got ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  assert.ok(res.body.approval_id);
  const row = await one('SELECT * FROM harness_approvals WHERE id = ?', [res.body.approval_id]);
  assert.equal(row.tool, 'harness/profile-update');
  assert.equal(row.status, 'pending');
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.version, 0, 'the live constitution is untouched');
  assert.equal(stored.record.business.phone, null);
});

test('unknown fields are refused by the handler and write nothing', async () => {
  const t = await tenant();
  const bad1 = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: { business: { shoe_size: 9 } } } });
  assert.equal(bad1.body.state, 'error');
  assert.equal(bad1.body.code, 'unknown_field', JSON.stringify(bad1.body).slice(0, 300));
  const bad2 = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: { nonsense: 1 } } });
  assert.equal(bad2.body.code, 'unknown_field');
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.version, 0, 'nothing was written');
});

test('a price inside a service entry is refused by the handler', async () => {
  const t = await tenant();
  const res = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: { services: [{ name: 'Roof Repair', price_cents: 50000 }] } } });
  assert.equal(res.body.state, 'error');
  assert.equal(res.body.code, 'price_not_allowed', JSON.stringify(res.body).slice(0, 300));
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.deepEqual(stored.record.services, [], 'no service was written');
});

test('services upsert by name: a repeat (any case) updates in place, never duplicates; removal is by name', async () => {
  const t = await tenant();
  const write = (params) => runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params } });
  await write({ services: ['Roof Repair'] });
  await write({ services: ['Roof Repair', 'Gutter Cleaning'] });
  const third = await write({ services: ['roof repair'] });
  assert.equal(third.body.state, 'ok');
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.record.services.length, 2, `expected exactly 2 services, got ${JSON.stringify(stored.record.services)}`);
  assert.equal(stored.record.services.filter((s) => s.toLowerCase() === 'roof repair').length, 1);
  assert.ok(stored.record.services.some((s) => s === 'Gutter Cleaning'));
  const rm = await write({ services_remove: ['Gutter Cleaning', 'Not There'] });
  assert.equal(rm.body.state, 'ok');
  const afterRm = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.deepEqual(afterRm.record.services.map((s) => s.toLowerCase()), ['roof repair']);
});

test('a partial business patch merges: untouched identity fields survive', async () => {
  const t = await tenant();
  const write = (params) => runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params } });
  await write({ business: { name: 'Acme Roofing LLC', phone: '(555) 111-2222' } });
  const res = await write({ business: { email: 'ops@acme.example' } });
  assert.equal(res.body.state, 'ok');
  assert.equal(res.body.profile.business.name, 'Acme Roofing LLC', 'the earlier field survives a later partial patch');
  assert.equal(res.body.profile.business.phone, '(555) 111-2222');
  assert.equal(res.body.profile.business.email, 'ops@acme.example');
});
