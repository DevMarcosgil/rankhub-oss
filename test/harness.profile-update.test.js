// Business profile write path (harness/profile-update): the constitution — business
// identity fields, services, service areas — gains an API/MCP write path WITHOUT
// breaking the owner-maintained principle. An API key's write files as a Tier 3
// proposal in the owner approval queue and mutates nothing; the owner's approval
// executes it through the same dispatch (approval marker) and the write lands; an
// owner session writes directly. Services upsert by name (idempotent), prices are
// refused inside service entries, unknown fields are refused, and a project in
// another workspace is not reachable through this surface.
// Run with its own database: TEST_DATABASE_URL=mysql://…/rankhub_test_profile_update
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-profile';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const CONST = await import('../src/harness/constitution.js');
const PROFILE = await import('../src/harness/profile-update.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `prof-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `Profile Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `prof-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'profile test', scopes });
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

// ---------------- the gate: a key proposes, never writes ----------------

test('an API key write queues a Tier 3 approval and does NOT mutate the constitution', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const before0 = await CONST.getConstitution(t.workspaceId, t.projectId);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: PATCH } });
  assert.equal(res.status, 202, `the gateway queues the profile write (Tier 3), got ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`);
  assert.equal(res.body.state, 'queued');
  assert.ok(res.body.approval_id, 'an approval row was created');
  const approval = await P.getApproval(t.workspaceId, res.body.approval_id);
  assert.equal(approval.tool, 'harness/profile-update');
  assert.equal(approval.status, 'pending');
  const after0 = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(after0.version, before0.version, 'constitution version unchanged');
  assert.equal(after0.record.business.phone, before0.record.business.phone, 'phone untouched');
  assert.deepEqual(after0.record.services, before0.record.services, 'services untouched');
});

test('owner approval executes the queued write; the stored profile reads back', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: PATCH } });
  const approvalId = res.body.approval_id;
  const decided = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.equal(decided.body.state, 'ok', `approval executes, got ${JSON.stringify(decided.body).slice(0, 300)}`);
  const approval = await P.getApproval(t.workspaceId, approvalId);
  assert.equal(approval.status, 'executed');
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.source, 'owner');
  assert.ok(stored.version >= 1, 'version bumped');
  assert.equal(stored.record.business.phone, '(555) 010-2030');
  assert.equal(stored.record.business.email, 'hello@acme.example');
  assert.deepEqual(stored.record.services, ['Roof Leak Repair', 'Gutter Cleaning']);
  assert.deepEqual(stored.record.service_areas.cities, ['Richmond', 'Lexington']);
  assert.deepEqual(stored.record.service_areas.zips, ['40475']);
  // The tool's own read returns the stored profile (verify-by-effect).
  const read = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId } });
  assert.equal(read.body.state, 'ok');
  assert.equal(read.body.profile.business.phone, '(555) 010-2030');
  assert.equal(read.body.profile.version, stored.version);
});

test('an owner session call also queues under the gateway (Tier 3 always requires a human decision), then the owner\u2019s approval executes it', async () => {
  const t = await tenant();
  const res = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'profile-update', args: { project: t.projectId, run: true, action: 'update', params: PATCH } });
  assert.equal(res.status, 202, `Tier 3 queues even for a session caller while the gateway is on, got ${res.status}`);
  assert.equal(res.body.state, 'queued');
  const stored0 = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored0.version, 0, 'nothing written before the decision');
  const approvalId = res.body.approval_id;
  const decided = await runTool({ auth: ownerAuth(t), toolkit: 'harness', slug: 'approvals', args: { project: t.projectId, run: true, action: 'approve', params: { approval_id: approvalId, review_hash: (await P.getApproval(t.workspaceId, approvalId)).review_hash } } });
  assert.equal(decided.body.state, 'ok', `the owner\u2019s decision executes it, got ${JSON.stringify(decided.body).slice(0, 300)}`);
  const stored = await CONST.getConstitution(t.workspaceId, t.projectId);
  assert.equal(stored.record.business.phone, '(555) 010-2030');
  assert.equal(stored.record.business.email, 'hello@acme.example');
});

// ---------------- validation (module level; handler-level refusals are covered
// by the gateway-off companion file, where calls reach the handler) ----------------

test('validation: unknown fields and prices inside service entries are refused by the patch validator', async () => {
  assert.throws(() => PROFILE.normalizeProfilePatch({ business: { fax: '1' } }), (e) => e.code === 'unknown_field');
  assert.throws(() => PROFILE.normalizeProfilePatch({ nonsense: 1 }), (e) => e.code === 'unknown_field');
  assert.throws(() => PROFILE.normalizeProfilePatch({ services: [{ name: 'X', price: 10 }] }), (e) => e.code === 'price_not_allowed');
  assert.throws(() => PROFILE.normalizeProfilePatch({ services: [{ name: 'X', price_cents: 50000 }] }), (e) => e.code === 'price_not_allowed');
  assert.throws(() => PROFILE.normalizeProfilePatch({ services: [{ name: 'X', description: 'd' }] }), (e) => e.code === 'unknown_field');
  assert.throws(() => PROFILE.normalizeProfilePatch({}), (e) => e.code === 'invalid_patch');
  const { patch, facts } = PROFILE.normalizeProfilePatch(PATCH);
  assert.equal(patch.business.phone, '(555) 010-2030');
  assert.deepEqual(patch.services, ['Roof Leak Repair', 'Gutter Cleaning']);
  assert.ok(facts.length >= 3, 'owner-facing facts are produced for the approval queue');
});

// ---------------- isolation ----------------

test('cross-project write is refused: a key cannot reach another workspace’s project', async () => {
  const a = await tenant();
  const b = await tenant();
  const { auth } = await keyAuth(a);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: { project: b.projectId, run: true, action: 'update', params: PATCH } });
  assert.ok([400, 403, 404].includes(res.status), `refused, got ${res.status}`);
  const storedB = await CONST.getConstitution(b.workspaceId, b.projectId);
  assert.equal(storedB.version, 0, 'the other workspace’s constitution is untouched');
  assert.equal(storedB.record.business.phone, null);
  await assert.rejects(
    () => PROFILE.applyProfilePatch(a.workspaceId, b.projectId, PROFILE.normalizeProfilePatch(PATCH).patch, { userId: a.userId }),
    (e) => e.code === 'not_found',
  );
});

// ---------------- idempotency ----------------

test('request_id makes a write retry-safe: the replay returns the original queued result and queues nothing twice', async () => {
  const t = await tenant();
  const { auth } = await keyAuth(t);
  const mkArgs = () => ({ project: t.projectId, run: true, action: 'update', request_id: 'profile-write-0001', params: { ...PATCH } });
  const first = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: mkArgs() });
  assert.equal(first.body.state, 'queued', JSON.stringify(first.body).slice(0, 300));
  const second = await runTool({ auth, toolkit: 'harness', slug: 'profile-update', args: mkArgs() });
  assert.equal(second.body.idempotent_replay, true, 'the retry is answered from the stored result');
  assert.equal(second.body.approval_id, first.body.approval_id, 'the same single approval');
  const rows = await q('SELECT * FROM harness_approvals WHERE workspace_id = ?', [t.workspaceId]);
  assert.equal(rows.length, 1, 'exactly one approval was queued');
});
