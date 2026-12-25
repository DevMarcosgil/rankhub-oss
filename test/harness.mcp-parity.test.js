// Harness MCP parity, stdio flag gating, ROS /ros/agents request scope, and on-demand
// harness/shift-review distillation tool.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_PACKAGING = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
process.env.HARNESS_SEATS = '1';
process.env.FLOWS_ROUTINES = '1';
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-mcp-parity';

const { dbAvailable, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { stdioFlagOn, buildStdioServer } = await import('../bin/rankhub-mcp.js');
const { MCP_TOOLS, HARNESS_TOOL_FLAG, visibleTools, toRestCall } = await import('../src/api/mcp-tools.js');
const { httpToolList } = await import('../src/api/mcp-catalog.js');
const { canOpenRosPage } = await import('../src/ros/ros-request-scope.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

const EXPECTED_NAMED = [
  'harness_activity',
  'harness_brief',
  'harness_constitution',
  'harness_agent_bridge',
  'harness_worklog',
  'harness_activity_search',
  'harness_activity_verify',
  'harness_chain_anchor',
  'harness_memory_list',
  'harness_memory_get',
  'harness_memory_update',
  'harness_memory_restore',
  'harness_approvals',
  'harness_policy',
  'harness_sop_list',
  'harness_sop_get',
  'harness_sop_propose',
  'harness_shift_review',
  'harness_delegate',
  'harness_delegate_progress',
  'harness_delegate_evaluate',
  'harness_brain_search',
  'harness_brain_get',
  'harness_brain_ingest',
  'harness_brain_connect',
  'harness_brain',
  'harness_brain_learn',
  'harness_brain_constitution',
  'harness_custom_tools',
  'harness_seats',
  'harness_routines',
];

test('stdioFlagOn honors every Harness flag and hides all named harness tools when flags are off', async () => {
  for (const key of ['brief', 'worklog', 'policy', 'harnessPackagingEnabled', 'sops', 'delegate', 'brain', 'customTools', 'seats', 'routinesEnabled']) {
    assert.equal(stdioFlagOn(key), true, `stdioFlagOn('${key}') should be true when its env var is 1`);
  }
  const offNames = new Set(visibleTools(() => false).map((t) => t.name));
  for (const name of EXPECTED_NAMED) {
    assert.ok(HARNESS_TOOL_FLAG[name], `${name} must register a flag key in HARNESS_TOOL_FLAG`);
    assert.equal(offNames.has(name), false, `${name} must be hidden when flags are off`);
  }
});

test('every named harness_* tool appears in HTTP and stdio MCP lists when enabled and maps to /api/v1/tools/harness/*', async () => {
  const httpNames = new Set(httpToolList({ kind: 'session' }).map((t) => t.name));
  for (const name of EXPECTED_NAMED) {
    assert.ok(httpNames.has(name), `${name} must be visible in httpToolList when its flag is on`);
    assert.ok(MCP_TOOLS.some((t) => t.name === name), `${name} must be defined in MCP_TOOLS`);
  }

  const seen = [];
  const server = buildStdioServer(async (rest) => { seen.push(rest); return { status: 200, body: { ok: true, path: rest.path } }; });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'hermes-test', version: '1.0' });
  await client.connect(ct);
  const stdioListed = new Set((await client.listTools()).tools.map((t) => t.name));
  for (const name of EXPECTED_NAMED) {
    assert.ok(stdioListed.has(name), `${name} must be visible over stdio MCP when env flags are 1`);
  }

  await client.callTool({ name: 'harness_sop_list', arguments: { project: 7 } });
  assert.deepEqual(seen.at(-1), { method: 'POST', path: '/api/v1/tools/harness/sop-list', body: { project: 7 } });

  await client.callTool({
    name: 'harness_delegate',
    arguments: {
      project: 7, run: true, action: 'create', title: 'Follow up leads',
      tool_families: ['crm'], tasks: [{ title: 'Check task', definition_of_done: 'Task exists' }],
    },
  });
  assert.equal(seen.at(-1).path, '/api/v1/tools/harness/delegate');
  assert.equal(seen.at(-1).body.run, true);
  assert.deepEqual(seen.at(-1).body.tool_families, ['crm']);

  const seatCall = toRestCall('harness_seats', { project: 7, run: true, action: 'save', user_id: 3, landing: { lead: 'sops' } });
  assert.equal(seatCall.path, '/api/v1/tools/harness/seats');
  assert.equal(seatCall.body.landing, JSON.stringify({ lead: 'sops' }));
  await client.close();
});

test('ROS request scope allowlists /ros/agents and /ros/agents/:id', () => {
  const ctx = {
    apps: new Set(['field', 'crm']),
    seat: null,
    grants: new Set(['jobs.view', 'admin']),
    canMoney: true,
    gateDecision: () => 'allow',
    areaDecision: () => true,
  };
  assert.equal(canOpenRosPage('/ros/agents', ctx), true);
  assert.equal(canOpenRosPage('/ros/agents/:id', ctx), true);
});

test('harness/shift-review previews repeatable patterns on read and files Tier 3 SOP proposals on run=true', { skip: !ok }, async () => {
  const { buildApp } = await import('../src/app.js');
  const { q, one, closePool } = await import('../src/db.js');
  const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
  const { setWorkspaceApps } = await import('../src/entitlements.js');
  const { writeEntry } = await import('../src/harness/worklog.js');
  const { listApprovals } = await import('../src/harness/policy.js');
  const { runTool } = await import('../src/api/tools.js');

  const app = await buildApp({ logger: false });
  try {
    const { workspaceId, userId } = await createWorkspaceWithOwner({
      email: `shift-${Date.now()}@example.com`, password: 'longenough123', workspaceName: 'Shift Co', plan: 'agency',
    });
    await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books']);
    const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Shift Roofing', 'shift.example']);
    const projectId = Number(p.insertId);
    const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
    const user = await one('SELECT * FROM users WHERE id=?', [userId]);
    const auth = { kind: 'session', user, workspace };

    await writeEntry({
      workspaceId, projectId, tool: 'crm/tasks', actor: { kind: 'session', user_id: userId },
      request: { tool: 'crm/tasks', write: true }, response: { status: 200 },
      state: 'written', summary: 'Created roof follow-up task for contact',
      verified: { verified: ['task_created'], not_checked: ['none'] },
    });
    await writeEntry({
      workspaceId, projectId, tool: 'crm/tasks', actor: { kind: 'session', user_id: userId },
      request: { tool: 'crm/tasks', write: true }, response: { status: 200 },
      state: 'written', summary: 'Scheduled 48-hour inspection reminder',
      verified: { verified: ['task_created'], not_checked: ['none'] },
    });

    const preview = await runTool({ auth, toolkit: 'harness', slug: 'shift-review', args: { project: projectId } });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.patterns, 1);
    assert.equal(preview.body.candidates.length, 1);
    assert.equal(preview.body.candidates[0].slug, 'auto-crm-tasks');
    assert.equal((await listApprovals(workspaceId, { status: 'pending', projectId })).length, 0, 'read mode must not file proposals');

    const executed = await runTool({ auth, toolkit: 'harness', slug: 'shift-review', args: { project: projectId, run: true, action: 'run' } });
    assert.equal(executed.status, 200);
    assert.equal(executed.body.patterns, 1);
    assert.equal(executed.body.proposals.length, 1);
    const pending = await listApprovals(workspaceId, { status: 'pending', projectId });
    assert.equal(pending.length, 1);
    assert.equal(pending[0].tool, 'harness/sop-propose');

    const browser = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 86400000 })}` });
    const rosAgents = await browser.get(`/ros/agents?project=${projectId}`);
    assert.equal(rosAgents.statusCode, 200);
  } finally {
    await app.close();
    await closePool();
  }
});
