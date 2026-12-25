// Harness Wave 7 — Agent Org (HARNESS_ORG, default off): the Dec 15 Agent Registry
// integrated on the harness stack, per-role budget caps stored on packages/hires so
// the Wave 3 80/100 rule has real data, role stamping from the hired package / key
// role scope into Wave 2 Work Log rows, the Tier 3 hire flow with a pre-hire
// permissions preview, review-only packages holding zero acting power at dispatch,
// the presentation-only heartbeat view, and the per-role rollup (cost vs cap,
// last activity, VERIFIED / NOT_CHECKED posture). Tenant isolation throughout.
// Run with its own database: TEST_DATABASE_URL=<redacted> (repo AGENTS.md rule 12).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_ORG = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w7';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, getPool, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const { createAgentLibraryStore } = await import('../src/agents/library.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');
const KNOWN_TOOL = MCP_TOOLS[0].name;
const { createFlowStore } = await import('../src/flows/flow-store.js');
const ORG = await import('../src/agents/org.js');
const { buildOrgView } = await import('../src/agents/registry.js');
const { monthStartUtc } = await import('../src/plans.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w7-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W7 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w7-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const libStore = () => createAgentLibraryStore({ pool: getPool(), flowStore: createFlowStore({ pool: getPool() }) });
const scopeOf = (t) => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId });
const keyAuth = async (t, scopes) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w7 test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };
const seedRoleCost = (t, roleId, costUsd, verified = V) => W.writeEntry({
  workspaceId: t.workspaceId, projectId: t.projectId, tool: 'seo/audit', actor: {}, request: {}, response: {},
  approver: { kind: 'auto' }, resultState: { state: 'spent' }, state: 'spent',
  summary: `seed spend for ${roleId}`, roleId, costUsd, verified,
});
function pkgInput(over = {}) {
  return {
    name: 'Estimator Agent',
    role: 'Prices roofs',
    brief: { job: 'Price every new roof lead.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never send a quote yourself'], voice: 'Short and plain.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'scoped', scopes: ['crm.read'] },
    done_conditions: { done_when: ['Estimate drafted'], does_not_count: ['A sent quote'] },
    kill_criteria: ['Stop if the customer says STOP'],
    flow_bindings: [], sop_bindings: [],
    budget_cap_cents: 10000,
    ...over,
  };
}

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('org flag is on in this suite and the module loads', () => {
  assert.equal(ORG.orgEnabled(), true);
});

test('budget cap round-trips: package -> hire snapshot, package edits never reach the hire', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput());
  assert.equal(pkg.budget_cap_cents, 10000, 'cap stored on the package (integer cents)');
  const { hire } = await store.hirePackage(scopeOf(t), pkg.id, {});
  assert.equal(hire.budget_cap_cents, 10000, 'hire snapshots the package cap');
  const edited = await store.updatePackage(scopeOf(t), pkg.id, { budget_cap_cents: 25000 });
  assert.equal(edited.budget_cap_cents, 25000);
  const hireAfter = await store.getHire(scopeOf(t), hire.id);
  assert.equal(hireAfter.budget_cap_cents, 10000, 'existing hire keeps its hire-time cap');
  // A hire-time cap confirmed on the hire screen wins for that hire only.
  const pkg2 = await store.createPackage(scopeOf(t), pkgInput({ name: 'Second Agent' }));
  const t2p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Beta', 'w7-beta.example']);
  const { hire: hire2 } = await store.hirePackage({ ...scopeOf(t), projectId: Number(t2p.insertId) }, pkg2.id, { budget_cap_cents: 5000 });
  assert.equal(hire2.budget_cap_cents, 5000, 'hire-time cap override snapshots');
  assert.equal((await store.getPackage(scopeOf(t), pkg2.id)).budget_cap_cents, 10000, 'package cap untouched by the hire override');
});

test('role budgets are data-backed by the package cap: 79% ok, 80% warn, 100% exhausted', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput()); // cap $100/mo
  await seedRoleCost(t, pkg.slug, 79);
  let s = await P.roleBudgetState(t.workspaceId, pkg.slug);
  assert.equal(s.cap_usd_month, 100, 'cap read from the package when the policy record has none');
  assert.equal(s.state, 'ok');
  assert.equal(Math.round(s.pct), 79);
  await seedRoleCost(t, pkg.slug, 1);
  s = await P.roleBudgetState(t.workspaceId, pkg.slug);
  assert.equal(s.state, 'warn', '80% warns');
  await seedRoleCost(t, pkg.slug, 20);
  s = await P.roleBudgetState(t.workspaceId, pkg.slug);
  assert.equal(s.state, 'exhausted', '100% auto-pauses');
  // The policy record remains the owner override: an explicit policy cap wins over the package.
  await P.savePolicy(t.workspaceId, { role_budgets: { [pkg.slug]: { cap_usd_month: 1000 } } }, { userId: t.userId });
  s = await P.roleBudgetState(t.workspaceId, pkg.slug);
  assert.equal(s.cap_usd_month, 1000, 'policy-record cap overrides the package cap');
});

test('role stamping: a key role scope lands role_id + actor role on the work log row', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput());
  const { auth } = await keyAuth(t, ['read', 'run', 'role:' + pkg.slug]);
  const res = await runTool({ auth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId } });
  assert.equal(res.status, 200);
  const row = await one('SELECT role_id, actor_json FROM harness_work_log WHERE workspace_id=? ORDER BY sequence_no DESC LIMIT 1', [t.workspaceId]);
  assert.equal(row.role_id, pkg.slug, 'array-form role:<slug> scope stamps the row (today it lands as no role)');
  const actor = typeof row.actor_json === 'string' ? JSON.parse(row.actor_json) : row.actor_json;
  assert.equal(actor.role_id, pkg.slug, 'actor identity carries the role');
});

test('hire is Tier 3 in the gateway classification, and the preview matches the hire snapshot', async () => {
  const c = (tool, action) => P.classifyCall({ tool, action, run: true });
  assert.equal(c('agents/library', 'hire').tier, 3, 'hiring is a signing-authority act');
  assert.equal(c('agents/library', 'activate').tier, 3);
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput());
  const preview = ORG.hirePreview(pkg);
  assert.equal(preview.budget_cap_cents, 10000);
  assert.deepEqual(preview.tool_allowlist, pkg.tool_allowlist, 'permissions visible pre-hire');
  assert.ok(preview.gates.some((g) => /review|approv/i.test(g)), 'preview names the approval gates');
  const { hire } = await store.hirePackage(scopeOf(t), pkg.id, {});
  assert.deepEqual(hire.approval_policy, preview.approval_policy, 'hire snapshot = what the preview showed');
  assert.deepEqual(hire.credential_scope, preview.credential_scope);
  assert.deepEqual(hire.kill_criteria, preview.kill_criteria);
  assert.equal(hire.budget_cap_cents, preview.budget_cap_cents);
});

test('review-only package holds zero acting power at dispatch; a scoped role is not refused for that reason', async () => {
  const t = await tenant();
  const store = libStore();
  const ro = await store.createPackage(scopeOf(t), pkgInput({ name: 'Review Only Agent', credential_scope: { mode: 'review_only', scopes: ['crm.write'] } }));
  assert.deepEqual(ro.credential_scope.scopes, [], 'review-only drops acting scopes by construction');
  const roAuth = (await keyAuth(t, ['read', 'run', 'write', 'role:' + ro.slug])).auth;
  const refused = await runTool({ auth: roAuth, toolkit: 'harness', slug: 'memory-update', args: { run: true, project: t.projectId, note_id: 1, body_md: 'x' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'role_review_only');
  const logRow = await one("SELECT state, role_id FROM harness_work_log WHERE workspace_id=? AND state='refused' ORDER BY sequence_no DESC LIMIT 1", [t.workspaceId]);
  assert.ok(logRow, 'the refusal is written to the work log');
  assert.equal(logRow.role_id, ro.slug);
  // Reads still work for the review-only role.
  const read = await runTool({ auth: roAuth, toolkit: 'harness', slug: 'brief', args: { project: t.projectId } });
  assert.equal(read.status, 200, 'review-only can still read');
  // A scoped (acting) package role is not refused on review-only grounds.
  const sc = await store.createPackage(scopeOf(t), pkgInput({ name: 'Acting Agent' }));
  const scAuth = (await keyAuth(t, ['read', 'run', 'write', 'role:' + sc.slug])).auth;
  const acted = await runTool({ auth: scAuth, toolkit: 'harness', slug: 'memory-update', args: { run: true, project: t.projectId, note_id: 1, body_md: 'x' } });
  assert.notEqual(acted.body?.error, 'role_review_only');
});

test('per-role rollup: month cost vs cap, last activity, verified / not-checked posture', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput());
  await seedRoleCost(t, pkg.slug, 25, { verified: ['checked the job record'], not_checked: ['site photos'] });
  await seedRoleCost(t, pkg.slug, 5, { verified: [], not_checked: ['everything'] });
  await seedRoleCost(t, null, 3);
  const rollup = await ORG.getRoleRollup(t.workspaceId);
  const mine = rollup.roles.find((r) => r.role_id === pkg.slug);
  assert.ok(mine, 'rollup carries the hired role');
  assert.equal(mine.month_cost_usd, 30);
  assert.equal(mine.cap_usd_month, 100);
  assert.equal(Math.round(mine.pct), 30);
  assert.equal(mine.entries, 2);
  assert.ok(mine.last_activity, 'last activity present');
  assert.equal(mine.posture.verified_entries, 1, 'entries that verified something');
  assert.equal(mine.posture.not_checked_entries, 2, 'entries that recorded not-checked items');
  assert.ok(rollup.unroled, 'unroled spend stays honestly grouped as no role');
  assert.equal(rollup.unroled.month_cost_usd, 3);
});

test('heartbeat view: presentation over dispatcher + scheduler state, honest when empty', async () => {
  const t = await tenant();
  const flowStore = createFlowStore({ pool: getPool() });
  const wf = await flowStore.createWorkflow(scopeOf(t), { name: 'Morning Round', status: 'active', trigger_kind: 'schedule', graph: { nodes: [], connections: {} } });
  const exec = await flowStore.recordExecution(scopeOf(t), { workflow_id: wf.workflow?.id || wf.id, status: 'succeeded', trigger_source: 'schedule' });
  assert.ok(exec?.id);
  const view = await ORG.getHeartbeatView(t.workspaceId);
  assert.ok(Array.isArray(view.lines));
  const flowLine = view.lines.find((l) => l.kind === 'flow');
  assert.ok(flowLine, 'a status line per recent flow run');
  assert.equal(flowLine.status, 'succeeded');
  assert.ok(flowLine.label.includes('Morning Round'), 'line names the flow');
  assert.ok(view.lines.some((l) => l.kind === 'queue'), 'queue line from the durable jobs state');
  assert.ok(view.lines.some((l) => l.kind === 'worker'), 'worker line from runtime heartbeats');
  for (const l of view.lines) {
    assert.ok(l.kind && l.label && l.status, 'every line is one status line: kind, label, status');
  }
  const other = await tenant();
  const emptyView = await ORG.getHeartbeatView(other.workspaceId);
  assert.ok(!emptyView.lines.some((l) => l.kind === 'flow'), "another workspace's runs never appear");
});

test('org view (registry) carries budget bars data once caps exist', async () => {
  const t = await tenant();
  const store = libStore();
  const pkg = await store.createPackage(scopeOf(t), pkgInput());
  await store.hirePackage(scopeOf(t), pkg.id, {});
  await seedRoleCost(t, pkg.slug, 40);
  const org = await ORG.getOrgRollup(t.workspaceId, store, scopeOf(t), [{ id: t.projectId, name: 'Acme Roofing' }]);
  const card = org.byLifecycle.armed.concat(org.byLifecycle.draft, org.byLifecycle.paused).find((p) => p.slug === pkg.slug) || org.allPackages?.find((p) => p.slug === pkg.slug);
  assert.ok(card, 'org view lists the package');
  assert.equal(card.budget_cap_cents, 10000);
  const budget = (org.budgets || []).find((b) => b.role_id === pkg.slug);
  assert.ok(budget, 'org view carries the role budget state');
  assert.equal(budget.month_cost_usd, 40);
  assert.equal(Math.round(budget.pct), 40);
});

test('tenant isolation: workspace B cannot see, hire, or be governed by workspace A packages', async () => {
  const a = await tenant();
  const b = await tenant();
  const storeA = libStore();
  const storeB = libStore();
  const pkg = await storeA.createPackage(scopeOf(a), pkgInput({ credential_scope: { mode: 'review_only', scopes: [] } }));
  assert.equal(await storeB.getPackage(scopeOf(b), pkg.id), null, "A's package is invisible from B");
  assert.equal(await storeB.hirePackage(scopeOf(b), pkg.id, {}), null, "A's package is unhireable from B (404 discipline)");
  const orgB = buildOrgView(await storeB.listPackages(scopeOf(b), { includeRetired: true }), []);
  assert.equal(orgB.totals.packages, 0, "B's org view contains none of A's registry");
  // B's own key stamped with A's slug string is governed by B's registry only:
  // A's review_only mode must not refuse B's writes.
  const bAuth = (await keyAuth(b, ['read', 'run', 'write', 'role:' + pkg.slug])).auth;
  const res = await runTool({ auth: bAuth, toolkit: 'harness', slug: 'memory-update', args: { run: true, project: b.projectId, note_id: 1, body_md: 'x' } });
  assert.notEqual(res.body?.error, 'role_review_only', "A's review-only package does not govern B");
});
