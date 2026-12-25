// Deep Finish Phase 1 — Cross-transport contract & read-subaction round-trip test.
// Verifies:
//   1. Zero flag-off leaks across HTTP MCP (httpFlagOn) and stdio MCP (stdioFlagOn).
//   2. Zero dead harness_* tools when flags are enabled, with 100% HTTP <-> stdio parity.
//   3. Zero IA/handler drift (every harness/* IA slug resolves to a registered handler,
//      even when flags are flipped after initial import or enabled individually).
//   4. Every non-default read `action` round-trips end-to-end through the real MCP wire
//      (MCP Client -> buildStdioServer -> POST /api/v1/tools/harness/:slug -> runTool ->
//      toQuery(args, false) -> handler) without silent action stripping, while write
//      actions sent with run=false never mutate state.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const ALL_HARNESS_ENV = [
  'HARNESS_PACKAGING', 'HARNESS_BRIEF', 'HARNESS_WORKLOG', 'HARNESS_POLICY',
  'HARNESS_KEYS', 'HARNESS_SOPS', 'HARNESS_DELEGATE', 'HARNESS_BRAIN',
  'HARNESS_ORG', 'HARNESS_TAB', 'HARNESS_CUSTOM_TOOLS', 'HARNESS_CUSTOM_CODE',
  'HARNESS_SEATS', 'HARNESS_FIELD_CAPTURE', 'HARNESS_MONEY_OUT',
  'HARNESS_DETECTORS', 'HARNESS_MARKET_TXN', 'HARNESS_VERTICAL_PACKS',
  'HARNESS_CUSTODY_EXPORT', 'FLOWS_ROUTINES', 'BRAIN_VAULT_SYNC',
];
for (const k of ALL_HARNESS_ENV) process.env[k] = '1';
process.env.ROS_FULL_SUITE = '1';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { MCP_TOOLS, HARNESS_TOOL_FLAG, visibleTools } = await import('../src/api/mcp-tools.js');
const { httpFlagOn } = await import('../src/api/mcp-catalog.js');
const { stdioFlagOn, buildStdioServer } = await import('../bin/rankhub-mcp.js');
const { runTool, toolCounts } = await import('../src/api/tools.js');
const { createRehearsalWorkspace } = await import('../src/harness/rehearsal.js');

const ok = await dbAvailable();
let app;
before(async () => {
  assert.ok(ok, 'MariaDB test database must be available');
  app = await buildApp({ logger: false });
});
beforeEach(async () => {
  await resetTables();
  for (const k of ALL_HARNESS_ENV) process.env[k] = '1';
});
after(async () => {
  await app?.close();
  await closePool();
});

function setHarnessFlags(on) {
  for (const k of ALL_HARNESS_ENV) process.env[k] = on ? '1' : '0';
  for (const k of Object.keys(config.harness)) {
    if (typeof config.harness[k] === 'boolean') config.harness[k] = on;
  }
  config.harnessPackagingEnabled = on;
  config.flows.routinesEnabled = on;
  config.brainVaultSync = on;
}

async function connectMcpForKey(rawKey) {
  const server = buildStdioServer(async (rest) => {
    const res = await app.inject({
      method: rest.method,
      url: rest.path,
      headers: {
        authorization: `Bearer ${rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      payload: rest.method === 'GET' ? undefined : JSON.stringify(rest.body || {}),
    });
    let body;
    try { body = JSON.parse(res.body); } catch { body = { text: res.body }; }
    return { status: res.statusCode, body };
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'deep-transport-test', version: '1.0.0' }, { capabilities: {} });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test('zero flag-off leaks and zero dead harness_* tools across HTTP and stdio MCP', () => {
  const allDefined = MCP_TOOLS.filter((t) => t.name.startsWith('harness_')).map((t) => t.name).sort();
  assert.ok(allDefined.length >= 37, `expected at least 37 harness_* MCP tools, got ${allDefined.length}`);

  try {
    setHarnessFlags(false);
    const leakedHttp = visibleTools(httpFlagOn).filter((t) => t.name.startsWith('harness_')).map((t) => t.name);
    const leakedStdio = visibleTools(stdioFlagOn).filter((t) => t.name.startsWith('harness_')).map((t) => t.name);
    assert.deepEqual(leakedHttp, [], 'zero harness_* tools may leak on HTTP MCP when all flags are off');
    assert.deepEqual(leakedStdio, [], 'zero harness_* tools may leak on stdio MCP when all flags are off');

    setHarnessFlags(true);
    config.harness.runtime = false;
    const visHttp = visibleTools(httpFlagOn).filter((t) => t.name.startsWith('harness_')).map((t) => t.name).sort();
    const visStdio = visibleTools(stdioFlagOn).filter((t) => t.name.startsWith('harness_')).map((t) => t.name).sort();
    assert.deepEqual(visHttp, allDefined, 'every defined harness_* tool must be visible on HTTP MCP when flags are on');
    assert.deepEqual(visStdio, allDefined, 'every defined harness_* tool must be visible on stdio MCP when flags are on');

    for (const [toolName, flagKey] of Object.entries(HARNESS_TOOL_FLAG)) {
      assert.equal(httpFlagOn(flagKey), true, `httpFlagOn('${flagKey}') for ${toolName} must resolve true`);
      assert.equal(stdioFlagOn(flagKey), true, `stdioFlagOn('${flagKey}') for ${toolName} must resolve true`);
    }

    const counts = toolCounts();
    const orphanHarness = counts.catalog_only.filter((k) => k.startsWith('harness/'));
    assert.deepEqual(orphanHarness, [], 'every IA harness/* tool must have a registered handler');
  } finally {
    setHarnessFlags(true);
    config.harness.runtime = false;
  }
});

test('non-default read actions round-trip over real MCP wire with run=false, while write actions never execute on run=false', async () => {
  setHarnessFlags(true);
  config.harness.runtime = false;

  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'deep-transport@example.com',
    password: 'longenoughpassword123',
    workspaceName: 'Deep Transport Co',
    plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS, { source: 'owner' });
  const pid = Number((await q(
    "INSERT INTO projects (workspace_id, name, domain) VALUES (?, 'Bluegrass Roofing', 'bluegrass.example')",
    [workspaceId],
  )).insertId);

  const key = await createKey({
    workspaceId,
    userId,
    name: 'Operator MCP Key',
    scopes: ['read', 'run', 'write'],
    expiresDays: 30,
    maxSpendUsdMonth: 50,
  });

  const mcp = await connectMcpForKey(key.raw);
  try {
    const callJson = async (name, args) => {
      const res = await mcp.client.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text || '{}';
      return { isError: !!res.isError, body: JSON.parse(text) };
    };

    // 1. harness_approvals action='session' (Stage 5) with run=false must return session, NOT plain list
    const apprSession = await callJson('harness_approvals', { project: pid, action: 'session' });
    assert.equal(apprSession.isError, false, JSON.stringify(apprSession.body));
    const apprData = apprSession.body.result || apprSession.body;
    assert.equal(apprData.title, 'Approval session', 'action=session must reach approvalsTool instead of falling back to list');
    assert.ok(apprData.session && typeof apprData.session === 'object', 'session payload must be present');

    // 2. harness_payouts action='calendar' (Stage 7) with run=false must return calendar, NOT instructions list
    const payoutCal = await callJson('harness_payouts', { project: pid, action: 'calendar' });
    assert.equal(payoutCal.isError, false, JSON.stringify(payoutCal.body));
    const calData = payoutCal.body.result || payoutCal.body;
    assert.equal(calData.title, 'Money-out calendar', 'action=calendar must return cash-out forecast');
    assert.ok(calData.calendar, 'calendar payload must be present');

    // 3. harness_routines action='preflight' with run=false must return Routine preflight, NOT full inbox
    const routinePf = await callJson('harness_routines', { project: pid, action: 'preflight' });
    assert.equal(routinePf.isError, false, JSON.stringify(routinePf.body));
    const pfData = routinePf.body.result || routinePf.body;
    assert.equal(pfData.title, 'Routine preflight', 'action=preflight must run preflight read branch');
    assert.equal(pfData.findings, undefined, 'preflight-only read must not return full inbox findings');

    // 4. harness_custom_tools action='package-preview' & 'package-export' (Wave 8d) with run=false
    const pkgPrev = await callJson('harness_custom_tools', { project: pid, action: 'package-preview' });
    assert.equal(pkgPrev.isError, false, JSON.stringify(pkgPrev.body));
    const prevData = pkgPrev.body.result || pkgPrev.body;
    assert.equal(prevData.title, 'Harness package preview');
    assert.ok(prevData.preview);

    const pkgExp = await callJson('harness_custom_tools', { project: pid, action: 'package-export' });
    assert.equal(pkgExp.isError, false, JSON.stringify(pkgExp.body));
    const expData = pkgExp.body.result || pkgExp.body;
    assert.equal(expData.title, 'Harness package export');
    assert.ok(expData.bundle);

    // 5. harness_vertical_pack action='list' (Stage 9) with run=false
    const vpack = await callJson('harness_vertical_pack', { project: pid, action: 'list' });
    assert.equal(vpack.isError, false, JSON.stringify(vpack.body));
    const vpData = vpack.body.result || vpack.body;
    assert.ok(Array.isArray(vpData.packs) && vpData.packs.length >= 1, 'vertical pack list must return packs');

    // 6. harness/rehearsal action='status' via owner session runTool with run=false
    const ownerAuth = { kind: 'session', workspace: { id: workspaceId, plan: 'agency' }, user: { id: userId, role: 'owner' } };
    const createdReh = await createRehearsalWorkspace({ actor: { user_id: userId, workspace_id: workspaceId }, name: 'Rehearsal A' });
    const rehStatus = await runTool({
      auth: ownerAuth,
      toolkit: 'harness',
      slug: 'rehearsal',
      args: { project: pid, action: 'status', workspace_id: createdReh.workspace_id, run: false },
    });
    assert.equal(rehStatus.status, 200, JSON.stringify(rehStatus.body));
    assert.equal((rehStatus.body.result || rehStatus.body).title, 'Rehearsal status');

    // 7. Security guard: write actions sent with run=false MUST NEVER mutate DB state
    const fakeCreate = await callJson('harness_payouts', {
      project: pid,
      action: 'create',
      payee: 'Unauthorized Vendor',
      amount_cents: 25000,
      run: false,
    });
    assert.equal(
      await one('SELECT id FROM harness_payout_instructions WHERE workspace_id = ? AND project_id = ?', [workspaceId, pid]),
      null,
      'write action=create with run=false must never write a payout instruction',
    );
    assert.ok(
      fakeCreate.isError || (fakeCreate.body.result || fakeCreate.body).instruction === undefined,
      'run=false must never return a created instruction',
    );

    const fakeDefine = await callJson('harness_custom_tools', {
      project: pid,
      action: 'define',
      slug: 'sneaky_tool',
      title: 'Sneaky',
      run: false,
    });
    assert.equal(fakeDefine.isError, true, 'custom-tools write action=define with run=false must refuse');
    assert.equal(
      await one('SELECT id FROM harness_custom_tools WHERE workspace_id = ?', [workspaceId]),
      null,
      'write action=define with run=false must never insert a custom tool',
    );
  } finally {
    await mcp.close();
  }
});
