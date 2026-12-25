// Phase 6.4 (2026-12-25) — Native Change Packets (spec id 6, §3 Lane B,
// §8 phase 6.4). Lane A agents build catalog tools; Lane B work — a
// change to a NATIVE tool, a tool page, or any repo-built surface — is
// filed as a change packet on the factory work item: spec delta, patch
// description, verification plan, evidence. The key gains NO repo/deploy
// reach: a packet is a record on the work item, built later by a
// repo-capable builder under the normal merge/deploy gates.
//   (c1) filing on both transports, with actor + via stamps; the packet
//        is listed on its item and the board read (listitems) carries
//        the packet summary — the board wiring;
//   (c2) argument discipline: missing fields refuse, a bogus item is a
//        404, an item in another project is invisible (scope, not leak);
//   (c3) the state machine: filed → accepted → built → verified, with
//        skips and post-terminal moves refused by name;
//   (c4) classification: packet writes are Tier 2, reads Tier 0.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase64-packets.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG', 'CUSTOM_TOOLS', 'CUSTOM_CODE']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase64-lab-only';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const P = await import('../src/harness/policy.js');

test('phase64 pure: packet writes are Tier 2, packet reads Tier 0', () => {
  assert.equal(P.classifyCall({ tool: 'apps/factory', action: 'filepacket', run: true }).tier, 2);
  assert.equal(P.classifyCall({ tool: 'apps/factory', action: 'updatepacket', run: true }).tier, 2);
  assert.equal(P.classifyCall({ tool: 'apps/factory', action: 'listpackets', run: false }).tier, 0);
});

test('phase64: packets file on the work item, wire into the board read, and walk their state machine', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p64@example.com', password: 'longenough123', workspaceName: 'Phase64 test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox64.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod64.example')", [workspaceId])).insertId);

  const devScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'], projects: [sandbox] });
  const dev = await K.createKey({ workspaceId, userId, name: 'p64-dev', scopes: devScopes, maxSpendUsdMonth: 5 });
  const HD = { authorization: 'Bearer ' + dev.raw };

  const rest = (url, payload, headers = HD) => app.inject({ method: 'POST', url, headers, payload });
  const rpc = async (method, params, headers = HD) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(r.statusCode, 200);
    return r.json().result;
  };
  const mcpCall = async (name, args, headers = HD) => {
    const result = await rpc('tools/call', { name, arguments: args }, headers);
    const text = result.content?.[0]?.text || '';
    let body = null;
    try { body = JSON.parse(text); } catch { body = { text }; }
    return { isError: result.isError === true, body };
  };
  let rid = 0;
  const briefFor = async (project, session) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    return r.json().brief_receipt;
  };
  const factoryWrite = async (project, session, action, params) => {
    const receipt = await briefFor(project, session);
    return rest('/api/v1/tools/apps/factory', {
      project, action, run: true, session, brief_receipt: receipt, request_id: `p64-${++rid}`, ...params,
    });
  };

  // The work item (DB factory store), filed by the confined key.
  const madeItem = await factoryWrite(sandbox, 'p64-dev', 'createitem', { kind: 'phase', title: 'P64 native change target' });
  assert.equal(madeItem.statusCode, 200, madeItem.body.slice(0, 300));
  const itemId = madeItem.json().item.id;

  // ---- (c1) file on REST ---------------------------------------------------
  const filed = await factoryWrite(sandbox, 'p64-dev', 'filepacket', {
    item_id: itemId,
    spec_delta: 'harness/brief gains a `depth` argument (shallow | full); shallow is the default and byte-identical to today.',
    patch_description: 'src/tools/harness.js briefTool reads params.depth; src/harness/brief.js snapshot builder takes {depth}; shallow path untouched.',
    verification_plan: 'harness.brief suite green; new fixture proves shallow output byte-identical and full output additive; gates ok.',
    evidence: [{ kind: 'note', ref: 'spec id 6 §3 Lane B', note: 'filed as a packet because the change is native code, not a Lane-A tool' }],
  });
  assert.equal(filed.statusCode, 200, filed.body.slice(0, 500));
  const packet = filed.json().packet;
  assert.ok(packet.id);
  assert.equal(packet.item_id, itemId);
  assert.equal(packet.state, 'filed');
  assert.equal(packet.created_by_api_key_id, dev.id);
  assert.equal(packet.via, 'rest');
  assert.equal(packet.evidence.length, 1);
  assert.equal(packet.evidence[0].kind, 'note');

  // ---- (c1) file on MCP ------------------------------------------------------
  const mcpReceipt = await briefFor(sandbox, 'p64-dev-mcp');
  const filedMcp = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: {
      project: sandbox, action: 'filepacket', session: 'p64-dev-mcp', brief_receipt: mcpReceipt, request_id: 'p64-mcp-1',
      item_id: itemId, spec_delta: 'Second packet: ROS brief card shows the depth chip.',
      patch_description: 'ROS brief view only; no API change.', verification_plan: 'visual check in both shells.',
      evidence: [],
    },
  });
  assert.equal(filedMcp.isError, false, JSON.stringify(filedMcp.body).slice(0, 400));
  assert.equal(filedMcp.body.packet.via, 'mcp', 'the MCP-filed packet stamps its transport');
  const packet2 = filedMcp.body.packet;

  // ---- (c1) reads + board wiring ----------------------------------------------
  const listed = await rest('/api/v1/tools/apps/factory', { project: sandbox, action: 'listpackets', item_id: itemId });
  assert.equal(listed.statusCode, 200, listed.body.slice(0, 300));
  assert.equal(listed.json().packets.length, 2);
  const got = await rest('/api/v1/tools/apps/factory', { project: sandbox, action: 'getpacket', packet_id: packet.id });
  assert.equal(got.json().packet.spec_delta, packet.spec_delta);
  const board = await rest('/api/v1/tools/apps/factory', { project: sandbox, action: 'listitems' });
  const boardItem = board.json().items.find((i) => i.id === itemId);
  assert.deepEqual(boardItem.change_packets, { count: 2, open: 2 }, 'the board read carries the packet summary for the item');

  // ---- (c2) argument discipline -------------------------------------------------
  const missing = await factoryWrite(sandbox, 'p64-dev', 'filepacket', { item_id: itemId, spec_delta: 'x' });
  assert.equal(missing.json().state, 'error');
  assert.match(missing.json().message, /patch_description/, 'the refusal names the missing field');
  const bogus = await factoryWrite(sandbox, 'p64-dev', 'filepacket', {
    item_id: 999999, spec_delta: 'x', patch_description: 'y', verification_plan: 'z',
  });
  assert.equal(bogus.statusCode, 404, bogus.body.slice(0, 300));
  // The sandbox item is invisible from the production project scope: a
  // packet naming it there is a 404, and the production board lists none.
  const cross = await rest('/api/v1/tools/apps/factory', { project: prod, action: 'listpackets', item_id: itemId }, { authorization: 'Bearer ' + (await K.createKey({ workspaceId, userId, name: 'p64-open', scopes: K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'] }), maxSpendUsdMonth: 50 })).raw });
  assert.equal(cross.json().packets.length, 0, 'packets are project-scoped: the production project sees none of the sandbox item\'s packets');

  // ---- (c3) the state machine -----------------------------------------------------
  const skip = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet.id, state: 'verified' });
  assert.equal(skip.json().state, 'error');
  assert.match(skip.json().message, /filed.*accepted/s, 'a skip names the legal next states');
  const accepted = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet.id, state: 'accepted', note: 'builder picked it up' });
  assert.equal(accepted.json().packet.state, 'accepted');
  assert.equal(accepted.json().packet.state_note, 'builder picked it up');
  const built = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet.id, state: 'built' });
  assert.equal(built.json().packet.state, 'built');
  const verified = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet.id, state: 'verified' });
  assert.equal(verified.json().packet.state, 'verified');
  const zombie = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet.id, state: 'accepted' });
  assert.equal(zombie.json().state, 'error', 'a terminal packet does not move again');
  const rejected = await factoryWrite(sandbox, 'p64-dev', 'updatepacket', { packet_id: packet2.id, state: 'rejected', note: 'superseded by the first packet' });
  assert.equal(rejected.json().packet.state, 'rejected', 'rejection is legal from filed');
  const boardAfter = await rest('/api/v1/tools/apps/factory', { project: sandbox, action: 'listitems' });
  assert.deepEqual(boardAfter.json().items.find((i) => i.id === itemId).change_packets, { count: 2, open: 0 }, 'the board summary tracks terminal states');
});
