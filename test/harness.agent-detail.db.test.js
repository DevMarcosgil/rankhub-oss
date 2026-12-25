// Harness Step 7 — Deepened Per-Agent Detail Pages in Classic & ROS + JSON API:
//   - getAgentDetail assembles package definition, structured brief, done_conditions + does_not_count,
//     kill_criteria, hirePreview gates, active hires across projects, resolved SOP & Flow bindings,
//     team topology, monthly role budget & verified/not-checked posture, active API keys carrying
//     role:<slug> (safe prefix/name/scopes metadata — NEVER raw key or key_hash!), and recent
//     hash-chained harness_work_log entries for role_id = pkg.slug
//   - Strict tenant isolation: foreign workspace package returns 404 on JSON API, Classic /agents/:id,
//     and ROS /ros/agents/:id
//   - Linked from /agents, /ros/agents, and the Harness Tab Agent Org section
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'ORG']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.AGENT_LIBRARY = '1';
process.env.RANKHUB_FLOWS = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-agent-detail';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { migrate, q, one, getPool, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, composeKeyScopes } = await import('../src/api/keys.js');
const { publishSop } = await import('../src/harness/sops.js');
const { writeEntry } = await import('../src/harness/worklog.js');
const { createAgentLibraryStore } = await import('../src/agents/library.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');
const ORG = await import('../src/agents/org.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `agent-detail-${seq}@example.com`, password: 'longenough123', workspaceName: `Detail Co ${seq}`, plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Detail Roofing', `detail-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => {
  assert.ok(ok, 'test database must be available');
  await migrate();
  app = await buildApp({ logger: false });
});
after(async () => {
  if (app) await app.close();
  await closePool();
});
beforeEach(async () => { await resetTables(); });

test('getAgentDetail and GET /api/agents/packages/:id/detail assemble full governed agent dossier without leaking secrets', async () => {
  const a = await tenant();
  const b = await tenant();
  const flowStore = createFlowStore({ pool: getPool() });
  const libStore = createAgentLibraryStore({ pool: getPool(), flowStore });
  const scopeA = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };

  // Seed a bound SOP and a bound Flow in workspace A
  await publishSop(a.workspaceId, a.projectId, {
    slug: 'hail-photo-standard',
    title: 'Hail Photo Standard',
    description: 'Four slopes + chalk test square photos',
    body_md: 'Take 4 directional slope photos and 10x10 test square.',
  }, { updatedBy: `user:${a.userId}`, via: 'owner' });

  const createdFlow = await flowStore.createWorkflow(scopeA, {
    name: 'Morning Hail Triage',
    slug: 'morning-hail-triage',
    trigger_kind: 'manual',
    status: 'draft',
    graph: { nodes: [{ id: 'n1', type: 'trigger.manual', name: 'Start', position: [100, 100], parameters: {} }], connections: {} },
  });

  const pkg = await libStore.createPackage(scopeA, {
    name: 'Hail Damage Inspector',
    role: 'Inspects storm leads and drafts scope',
    brief: {
      job: 'Inspect new hail leads and prepare draft scope notes.',
      facts_rule: 'Use only field photos and KyFromAbove measurements.',
      anti_jobs: ['Never promise insurance coverage', 'Never email homeowner directly'],
      voice: 'Calm, thorough Kentucky roofing inspector.',
    },
    tool_allowlist: ['harness_brief', 'harness_sop_list', 'harness_worklog'],
    credential_scope: { mode: 'scoped', scopes: ['read', 'run'] },
    done_conditions: {
      done_when: ['4 slope photos verified', 'Draft scope note attached to job'],
      does_not_count: ['Verbal summary without photo IDs'],
    },
    kill_criteria: ['Stop immediately if roof is active leak hazard'],
    flow_bindings: [{ flow_id: createdFlow.workflow.id, project_id: a.projectId, label: 'Hail Triage Flow' }],
    sop_bindings: [{ ref: 'hail-photo-standard', reason: 'Required photo checklist' }],
    budget_cap_cents: 15000,
  });

  // Hire into project A
  await libStore.hirePackage(scopeA, pkg.id, {});

  // Mint an API key carrying role:<pkg.slug>
  const key = await createKey({
    workspaceId: a.workspaceId,
    userId: a.userId,
    name: 'Inspector Hermes Key',
    scopes: [...composeKeyScopes({ scopes: ['read', 'run'], toolkits: ['harness', 'field'], label: 'hail-inspector' }), `role:${pkg.slug}`],
    maxSpendUsdMonth: 50,
  });

  // Seed role work-log activity
  await writeEntry({
    workspaceId: a.workspaceId,
    projectId: a.projectId,
    tool: 'harness/sop-get',
    actor: { kind: 'api-key', key_id: key.id, role_id: pkg.slug },
    request: { slug: 'hail-photo-standard' },
    response: { state: 'ok' },
    approver: { kind: 'auto' },
    resultState: { state: 'ok' },
    state: 'read',
    summary: 'Loaded Hail Photo Standard SOP for job #104',
    roleId: pkg.slug,
    costUsd: 12.5,
    verified: { verified: ['SOP load recorded'], not_checked: ['field photos not yet uploaded'] },
  });

  const detail = await ORG.getAgentDetail(a.workspaceId, libStore, scopeA, pkg.id, [{ id: a.projectId, name: 'Detail Roofing' }]);
  assert.ok(detail);
  assert.equal(detail.package.name, 'Hail Damage Inspector');
  assert.equal(detail.hires.length, 1);
  assert.equal(detail.bound_sops.length, 1);
  assert.equal(detail.bound_sops[0].resolved, true);
  assert.equal(detail.bound_sops[0].title, 'Hail Photo Standard');
  assert.equal(detail.bound_flows.length, 1);
  assert.equal(detail.bound_flows[0].resolved, true);
  assert.equal(detail.bound_flows[0].name, 'Morning Hail Triage');
  assert.equal(detail.budget.cap_usd_month, 150);
  assert.equal(detail.budget.month_cost_usd, 12.5);
  assert.equal(detail.role_keys.length, 1);
  assert.equal(detail.role_keys[0].name, 'Inspector Hermes Key');
  assert.ok(!JSON.stringify(detail).includes(key.raw), 'raw bearer key must never appear');
  assert.ok(!('key_hash' in detail.role_keys[0]), 'key_hash must never appear');
  assert.equal(detail.recent_activity.length, 1);
  assert.match(detail.recent_activity[0].summary, /Hail Photo Standard/);

  // JSON API endpoint + foreign workspace 404 isolation
  const bA = browser(a);
  const apiRes = await bA.get(`/api/agents/packages/${pkg.id}/detail?project=${a.projectId}`);
  assert.equal(apiRes.statusCode, 200);
  const apiBody = JSON.parse(apiRes.body);
  assert.equal(apiBody.ok, true);
  assert.equal(apiBody.detail.package.slug, pkg.slug);

  const bB = browser(b);
  const foreignApi = await bB.get(`/api/agents/packages/${pkg.id}/detail?project=${b.projectId}`);
  assert.equal(foreignApi.statusCode, 404);
});

test('Classic /agents/:id, ROS /ros/agents/:id, Library cards, and Harness Tab link and render in parity with 404 tenant isolation', async () => {
  const a = await tenant();
  const b = await tenant();
  const libStore = createAgentLibraryStore({ pool: getPool(), flowStore: createFlowStore({ pool: getPool() }) });
  const scopeA = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };

  const pkg = await libStore.createPackage(scopeA, {
    name: 'Roof Quote Auditor',
    role: 'Audits margin and line items before owner sign-off',
    brief: {
      job: 'Verify shingle waste factor and flashing lines on every draft estimate.',
      facts_rule: 'Compare against project spec library only.',
      anti_jobs: ['Never send estimate to customer'],
      voice: 'Precise, factual estimator.',
    },
    tool_allowlist: ['harness_brief'],
    credential_scope: { mode: 'review_only', scopes: [] },
    done_conditions: { done_when: ['Margin check logged'], does_not_count: ['Unchecked line totals'] },
    kill_criteria: ['Stop if template revision mismatches'],
    budget_cap_cents: 8000,
  });

  const bA = browser(a);
  // Index pages + Harness Tab link to the detail pages
  const classicList = await bA.get(`/agents?project=${a.projectId}`);
  assert.equal(classicList.statusCode, 200);
  assert.ok(classicList.body.includes(`/agents/${pkg.id}?project=${a.projectId}`));

  const rosList = await bA.get(`/ros/agents?project=${a.projectId}`);
  assert.equal(rosList.statusCode, 200);
  assert.ok(rosList.body.includes(`/ros/agents/${pkg.id}?project=${a.projectId}`));

  const rosTab = await bA.get(`/ros/harness?project=${a.projectId}`);
  assert.equal(rosTab.statusCode, 200);
  assert.ok(rosTab.body.includes(`/ros/agents/${pkg.id}?project=${a.projectId}`));

  // Both Classic and ROS detail pages render full dossier
  for (const detailUrl of [`/agents/${pkg.id}?project=${a.projectId}`, `/ros/agents/${pkg.id}?project=${a.projectId}`]) {
    const res = await bA.get(detailUrl);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Roof Quote Auditor/);
    assert.match(res.body, /Verify shingle waste factor/);
    assert.match(res.body, /Unchecked line totals/);
    assert.match(res.body, /Review-only/);
  }

  // Foreign workspace gets 404 on both Classic and ROS detail pages
  const bB = browser(b);
  assert.equal((await bB.get(`/agents/${pkg.id}?project=${b.projectId}`)).statusCode, 404);
  assert.equal((await bB.get(`/ros/agents/${pkg.id}?project=${b.projectId}`)).statusCode, 404);
});
