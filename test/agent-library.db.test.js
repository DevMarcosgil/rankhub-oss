// Agent Library v1 (flag AGENT_LIBRARY, migration 830) — DB suite against the full
// app: package CRUD over the API, validation errors, hire materialization into a
// second project (bound flow copied as a draft, missing binding reported, hire
// rows + va_work_log entries with VERIFIED / NOT_CHECKED payloads), the External User
// isolation pattern (a second workspace gets 404s, never data), a member-role
// 403, both shell pages, and flag-off invisibility (routes never mount).
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_agentlib node --test test/agent-library.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, getPool, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.agentLibrary = true; app = await buildApp({ logger: false }); });
after(async () => { config.agentLibrary = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const mk = async (name) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}-${email.split('@')[0]}.example`])).insertId;
  const projectId = await mk('Alpha');
  const project2Id = await mk('Beta');
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, project2Id, b };
}

function payload(over = {}) {
  return {
    name: 'Lead Intake Agent',
    role: 'Answers new leads',
    brief: { job: 'Answer every new lead within 5 minutes.', facts_rule: 'Facts only from the job record.', anti_jobs: ['Never quote a price'], voice: 'Short and warm.' },
    tool_allowlist: [KNOWN_TOOL],
    credential_scope: { mode: 'review_only', scopes: ['crm.write'] },
    done_conditions: { done_when: ['Lead answered'], does_not_count: ['An unapproved draft'] },
    kill_criteria: ['Stop if the lead says STOP'],
    flow_bindings: [],
    ...over,
  };
}
const json = (res) => JSON.parse(res.body);

test('API: package CRUD, reserved classes forced, review-only holds no acting scopes', async () => {
  const a = await tenant('lib-crud@example.com');
  const created = await a.b.post(`/api/agents/packages?project=${a.projectId}`, payload());
  assert.equal(created.statusCode, 201);
  const pkg = json(created).package;
  assert.equal(pkg.status, 'draft');
  assert.equal(pkg.version_num, 1);
  for (const c of ['delete', 'spend', 'send', 'credentials', 'legal']) assert.ok(pkg.approval_policy.reserved_always.includes(c));
  assert.deepEqual(pkg.credential_scope.scopes, []); // review_only drops acting scopes by construction
  assert.equal(pkg.credential_scope.can_act, false);

  const bad = await a.b.post(`/api/agents/packages?project=${a.projectId}`, payload({ tool_allowlist: ['nope_not_a_tool'] }));
  assert.equal(bad.statusCode, 400);
  assert.equal(json(bad).error, 'unknown_tool');
  const noDc = payload(); delete noDc.done_conditions.does_not_count;
  const bad2 = await a.b.post(`/api/agents/packages?project=${a.projectId}`, noDc);
  assert.equal(bad2.statusCode, 400);
  assert.equal(json(bad2).error, 'does_not_count_required');

  const patched = await a.b.request({ method: 'PATCH', url: `/api/agents/packages/${pkg.id}?project=${a.projectId}`, payload: { role: 'Answers leads and books visits' } });
  assert.equal(patched.statusCode, 200);
  assert.equal(json(patched).package.version_num, 2);

  const armed = await a.b.post(`/api/agents/packages/${pkg.id}/status?project=${a.projectId}`, { status: 'armed' });
  assert.equal(json(armed).package.status, 'armed');
  const back = await a.b.post(`/api/agents/packages/${pkg.id}/status?project=${a.projectId}`, { status: 'draft' });
  assert.equal(back.statusCode, 400);
  assert.equal(json(back).error, 'invalid_transition');

  const dup = await a.b.post(`/api/agents/packages/${pkg.id}/duplicate?project=${a.projectId}`, {});
  assert.equal(dup.statusCode, 201);
  assert.equal(json(dup).package.source_package_id, pkg.id);

  const list = await a.b.get(`/api/agents/packages?project=${a.projectId}&search=lead`);
  assert.equal(json(list).packages.length, 2);
  const del = await a.b.request({ method: 'DELETE', url: `/api/agents/packages/${pkg.id}?project=${a.projectId}` });
  assert.equal(del.statusCode, 200);
  const gone = await a.b.get(`/api/agents/packages/${pkg.id}?project=${a.projectId}`);
  assert.equal(gone.statusCode, 404);
});

test('hire: bound flow is copied as a draft into the target project, missing binding is reported, work log is written', async () => {
  const a = await tenant('lib-hire@example.com');
  const flowStore = createFlowStore({ pool: getPool() });
  const srcScope = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  const { workflow } = await flowStore.createWorkflow(srcScope, {
    name: 'Missed-call text back', status: 'active', trigger_kind: 'rankhub_event', trigger_event_key: 'call.missed',
    graph: { nodes: [{ id: 'n1', type: 'draft_sms' }], connections: {} },
  });
  const created = await a.b.post(`/api/agents/packages?project=${a.projectId}`, payload({
    flow_bindings: [
      { flow_id: workflow.id, project_id: a.projectId, label: 'Missed-call flow' },
      { flow_id: 987654, project_id: a.projectId, label: 'Gone flow' },
    ],
  }));
  const pkg = json(created).package;
  const hireRes = await a.b.post(`/api/agents/packages/${pkg.id}/hire?project=${a.projectId}`, { project_id: a.project2Id });
  assert.equal(hireRes.statusCode, 201);
  const { hire, flows } = json(hireRes);
  assert.equal(hire.project_id, a.project2Id);
  assert.equal(hire.status, 'draft');
  assert.deepEqual(hire.kill_criteria, ['Stop if the lead says STOP']);
  assert.equal(flows.find((f) => f.label === 'Missed-call flow').state, 'materialized');
  assert.equal(flows.find((f) => f.label === 'Gone flow').state, 'missing');

  const copies = await q('SELECT name, status FROM va_flow_workflows WHERE workspace_id = ? AND project_id = ?', [a.workspaceId, a.project2Id]);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].name, 'Missed-call text back');
  assert.equal(copies[0].status, 'draft');

  const again = await a.b.post(`/api/agents/packages/${pkg.id}/hire?project=${a.projectId}`, { project_id: a.project2Id });
  assert.equal(again.statusCode, 409);
  assert.equal(json(again).error, 'already_hired');

  const log = await q('SELECT category, payload_json FROM va_work_log WHERE workspace_id = ? ORDER BY id', [a.workspaceId]);
  const cats = log.map((r) => r.category);
  assert.ok(cats.includes('agent_package_created') && cats.includes('agent_hired'));
  const hireLog = log.find((r) => r.category === 'agent_hired');
  const payloadJson = JSON.parse(hireLog.payload_json);
  assert.ok(payloadJson.verified.length > 0);
  assert.ok(payloadJson.not_checked.some((s) => /not executed/.test(s)));
});

test('isolation (External User pattern): another workspace gets 404s and an empty library', async () => {
  const a = await tenant('lib-owner@example.com');
  const created = await a.b.post(`/api/agents/packages?project=${a.projectId}`, payload());
  const pkg = json(created).package;
  const g = await tenant('lib-extuser@example.com');
  const read = await g.b.get(`/api/agents/packages/${pkg.id}?project=${g.projectId}`);
  assert.equal(read.statusCode, 404);
  const hire = await g.b.post(`/api/agents/packages/${pkg.id}/hire?project=${g.projectId}`, {});
  assert.equal(hire.statusCode, 404);
  const list = await g.b.get(`/api/agents/packages?project=${g.projectId}`);
  assert.equal(json(list).packages.length, 0);
  const page = await g.b.get(`/agents?project=${g.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Lead Intake Agent/);
});

test('roles: a workspace member cannot create packages (owner/admin only)', async () => {
  const a = await tenant('lib-roles@example.com');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [a.workspaceId, 'member@example.com', 'x', 'Member', 'member']);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.insertId, a.workspaceId, 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const res = await mb.post(`/api/agents/packages?project=${a.projectId}`, payload());
  assert.equal(res.statusCode, 403);
  assert.equal(json(res).error, 'owner_or_admin_required');
});

test('pages: Classic /agents and ROS /ros/agents render with the teaching empty state', async () => {
  const a = await tenant('lib-pages@example.com');
  const classic = await a.b.get(`/agents?project=${a.projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.match(classic.body, /Agent Library/);
  assert.match(classic.body, /saved agent/i);
  const ros = await a.b.get(`/ros/agents?project=${a.projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.match(ros.body, /Agent Library/);
});

test('flag off: the plugin mounts nothing — pages and API are 404', async () => {
  config.agentLibrary = false;
  const app2 = await buildApp({ logger: false });
  try {
    const a = await tenant('lib-off@example.com');
    const b2 = createBrowser(app2, { cookie: `rh_session=${session(a.userId, a.workspaceId)}` });
    assert.equal((await b2.get(`/agents?project=${a.projectId}`)).statusCode, 404);
    assert.equal((await b2.get(`/api/agents/packages?project=${a.projectId}`)).statusCode, 404);
    assert.equal((await b2.get(`/ros/agents?project=${a.projectId}`)).statusCode, 404);
  } finally {
    await app2.close();
    config.agentLibrary = true;
  }
});
