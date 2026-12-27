// G-13 MCP surface reconciliation — anti-drift contract.
//
// The split this guards: /healthz advertised tool_counts.mcp_named as the
// session-maximum named-tool count (visibleTools(httpFlagOn)), while a real
// external MCP client — a Bearer api-key caller, the only remote MCP auth —
// under HARNESS_RUNTIME receives exactly the strict-runtime discovery set
// (list_tools, run_tool, harness_brief) from tools/list. Production showed
// 431 advertised vs 3 actual (live read, Dec 27, 2026).
//
// The strict-runtime collapse is by design (see
// test/harness.runtime-discovery.test.js): named shortcuts are refused for
// runtime keys and the full catalog stays reachable through run_tool. So the
// ADVERTISED count is the wrong side, and this contract pins it: healthz
// mcp_named must always equal the tools/list length for the canonical
// external api-key caller (externalMcpAuth), in both runtime modes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_KEYS = '1';

const { dbAvailable } = await import('./helpers.js');
const ok = await dbAvailable();
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { buildMcpServer } = await import('../src/api/mcp.js');
const { httpToolList, externalMcpAuth, mcpNamedCount, mcpNamedSessionCount } = await import('../src/api/mcp-catalog.js');
const { visibleTools } = await import('../src/api/mcp-tools.js');
const { httpFlagOn } = await import('../src/api/mcp-catalog.js');
const { config } = await import('../src/config.js');

async function actualToolsList(auth) {
  const server = buildMcpServer(async () => ({ status: 200, body: { ok: true } }), auth);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'g13-contract', version: '1.0' });
  await client.connect(ct);
  try {
    return (await client.listTools()).tools.map((t) => t.name);
  } finally {
    await client.close();
    await server.close();
  }
}

test('advertised mcp_named equals the actual tools/list of an external api-key caller (runtime ON)', async () => {
  assert.equal(config.harness.runtime, true, 'this suite runs with HARNESS_RUNTIME=1');
  const actual = await actualToolsList(externalMcpAuth);
  assert.deepEqual(actual.sort(), ['harness_brief', 'list_tools', 'run_tool'],
    'strict runtime discovery for api-key callers is exactly the 3 meta-tools, by design');
  assert.equal(mcpNamedCount(), actual.length,
    `healthz mcp_named (${mcpNamedCount()}) must equal the actual external tools/list (${actual.length}), not the session maximum (${visibleTools(httpFlagOn).length})`);
  assert.ok(mcpNamedSessionCount() > mcpNamedCount(),
    'the session-maximum count stays available separately as mcp_named_session');
  assert.equal(mcpNamedSessionCount(), visibleTools(httpFlagOn).length);
});

test('advertised mcp_named equals the actual tools/list of an external api-key caller (runtime OFF)', async () => {
  config.harness.runtime = false;
  try {
    const actual = await actualToolsList(externalMcpAuth);
    assert.ok(actual.length > 3, 'with the runtime off the full named surface is listed');
    assert.equal(mcpNamedCount(), actual.length);
    assert.equal(mcpNamedCount(), httpToolList(externalMcpAuth).length);
    assert.equal(mcpNamedCount(), mcpNamedSessionCount(),
      'runtime off: external and session callers see the same named surface');
  } finally {
    config.harness.runtime = true;
  }
});

let app;
before(async () => {
  if (!ok) return;
  const { buildApp } = await import('../src/app.js');
  app = await buildApp({ logger: false });
});
after(async () => {
  await app?.close();
  const { closePool } = await import('../src/db.js');
  await closePool();
});

test('healthz tool_counts.mcp_named matches the advertised external surface', { skip: !ok }, async () => {
  const res = await app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(res.statusCode, 200);
  const j = res.json();
  const actual = await actualToolsList(externalMcpAuth);
  assert.equal(j.tool_counts.mcp_named, actual.length,
    `healthz mcp_named (${j.tool_counts.mcp_named}) diverged from the actual external tools/list (${actual.length})`);
  assert.equal(j.tool_counts.mcp_named, mcpNamedCount());
  assert.equal(j.tool_counts.mcp_named_session, mcpNamedSessionCount());
});
