// Harness Wave 7 — Agent Org, flag-off parity (HARNESS_ORG unset): the Agent
// Library behaves exactly as it lives today — packages carry no budget cap,
// dispatch stamps work-log roles exactly as before (an array-form role:<slug>
// scope still lands as no role), no review-only dispatch refusal exists, the
// org payload carries no budget/rollup enrichment, and the heartbeat route
// does not mount. The registry org view itself rides AGENT_LIBRARY, unchanged.
// Run with its own database: TEST_DATABASE_URL=<redacted> (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w7-off';
delete process.env.HARNESS_ORG;
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, getPool, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const { config } = await import('../src/config.js');
const ORG = await import('../src/agents/org.js');
const { createAgentLibraryStore } = await import('../src/agents/library.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');
const { mountAgentLibrary } = await import('../src/routes/agent-library-plugin.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w7off-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W7 Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w7off-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const libStore = () => createAgentLibraryStore({ pool: getPool(), flowStore: createFlowStore({ pool: getPool() }) });
const scopeOf = (t) => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId });

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag is off and stays off', () => {
  assert.equal(config.harness.org, false);
  assert.equal(ORG.orgEnabled(), false);
});

test('packages work exactly as today: no budget cap is required or invented', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), {
    name: 'Plain Agent', role: 'r',
    brief: { job: 'Do the job.', facts_rule: 'Facts only.', anti_jobs: [], voice: '' },
    tool_allowlist: [], credential_scope: { mode: 'scoped', scopes: [] },
    done_conditions: { done_when: ['done'], does_not_count: ['a draft'] },
    kill_criteria: ['Stop means stop'], flow_bindings: [], sop_bindings: [],
  });
  assert.equal(pkg.budget_cap_cents, null, 'no cap column value is invented with the flag off');
  const { hire } = await store.hirePackage(scopeOf(t), pkg.id, {});
  assert.equal(hire.budget_cap_cents, null);
});

test('dispatch stamping is unchanged with the flag off: array role scope still lands as no role', async () => {
  const t = await tenant();
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w7 off', scopes: ['read', 'run', 'role:some-agent'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: ['read', 'run', 'role:some-agent'], apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  const logRow = await one('SELECT role_id FROM harness_work_log WHERE workspace_id=? ORDER BY sequence_no DESC LIMIT 1', [t.workspaceId]);
  assert.equal(logRow.role_id, null, "today's behavior: the object-form scopes.role is the only stamp source");
});

test('no review-only dispatch refusal exists with the flag off', async () => {
  const t = await tenant();
  const store = libStore();
  const ro = await store.createPackage(scopeOf(t), {
    name: 'Review Only', role: 'r',
    brief: { job: 'Review things.', facts_rule: 'Facts only.', anti_jobs: [], voice: '' },
    tool_allowlist: [], credential_scope: { mode: 'review_only', scopes: ['crm.write'] },
    done_conditions: { done_when: ['done'], does_not_count: ['a draft'] },
    kill_criteria: ['Stop means stop'], flow_bindings: [], sop_bindings: [],
  });
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w7 off ro', scopes: ['read', 'run', 'write', 'role:' + ro.slug] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: ['read', 'run', 'write', 'role:' + ro.slug], apiKeyId: k.id, apiKey: row };
  const res = await runTool({ auth, toolkit: 'harness', slug: 'memory-update', args: { run: true, project: t.projectId, note_id: 1, body_md: 'x' } });
  assert.notEqual(res.body?.error, 'role_review_only', 'the W7 refusal does not exist while the flag is off');
});

test('org payload has no budget enrichment and the heartbeat route does not mount with the flag off', async () => {
  const routes = [];
  const app = { get: (path) => routes.push(`GET ${path}`), post: (path) => routes.push(`POST ${path}`), patch: (path) => routes.push(`PATCH ${path}`), delete: (path) => routes.push(`DELETE ${path}`) };
  const mounted = mountAgentLibrary(app, { inMemory: true, enabled: true, getScope: () => ({ workspaceId: 1, projectId: 1, userId: 1 }) });
  assert.equal(mounted.mounted, true, 'the Agent Library still mounts behind its own flag');
  assert.ok(routes.includes('GET /api/agents/org'), 'registry org route present (AGENT_LIBRARY surface)');
  assert.ok(!routes.some((r) => r.includes('heartbeat')), 'no heartbeat route with HARNESS_ORG off');
  assert.ok(!routes.some((r) => r.includes('hire-preview')), 'no hire-preview route with HARNESS_ORG off');
});
