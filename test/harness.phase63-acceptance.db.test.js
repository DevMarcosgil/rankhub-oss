// Phase 6.3 (2026-12-25) — the spec §7 ACCEPTANCE PROOF, run end to end.
// A fresh least-privilege developer key (read/run/write; toolkits harness
// + apps; project allowlist = the sandbox project ONLY; $5/mo cap) is
// handed nothing but the key and the catalog. With zero chat-side help it
// must: pick a Phase 6 board item → write its spec via apps/factory →
// build one small real improvement as a Lane-A code tool → validate →
// draft-test-run 3 fixtures (pass) → attach the gate bundle → submit to
// the gate → owner decides → on activation, smoke-invoke via MCP and
// REST → file the outcome.
// PASS = every agent step is an MCP/API call under that key (asserted
// from the work log's key stamps); the transcript includes the sandbox
// key's refused production read; spend ≤ cap (it is $0 — every step is
// zero-cost by construction); approval, bundle and outcome read back by
// id. The ONLY non-key act is the owner's decision, executed through the
// same executeApproval the owner's session click calls.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase63-acceptance.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG', 'CUSTOM_TOOLS', 'CUSTOM_CODE']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase63-acc-lab-only';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const CT = await import('../src/harness/custom-tools.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');

test('phase63 acceptance (§7): a least-privilege key runs the whole developer loop', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p63acc@example.com', password: 'longenough123', workspaceName: 'Phase63 acceptance', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox63acc.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod63acc.example')", [workspaceId])).insertId);
  const ownerUser = await one('SELECT * FROM users WHERE id = ?', [userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
  const ownerAuth = { user: ownerUser, workspace, kind: 'session' };

  // The fresh least-privilege developer key — the ONLY credential the
  // agent side of this proof ever holds.
  // Spec §7's key: read/run/write, toolkits harness + apps, sandbox only,
  // $5/mo. Invoking the built tool rides the platform's per-tool scope
  // (tool:custom/<slug> — the custom-tools suite's established pattern);
  // a toolkit allowlist alone never covers a custom tool.
  const devScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'], tools: ['custom/tally63'], projects: [sandbox] });
  const dev = await K.createKey({ workspaceId, userId, name: 'p63-acc-dev', scopes: devScopes, maxSpendUsdMonth: 5 });
  const HD = { authorization: 'Bearer ' + dev.raw };
  const S = 'p63-acc';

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
  const brief = async (project = sandbox) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session: S });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    return r.json().brief_receipt;
  };
  const tool = async (key, action, params = {}, via = 'rest') => {
    const receipt = await brief();
    if (via === 'mcp') {
      const out = await mcpCall('run_tool', { tool: key, run: true, args: { project: sandbox, action, session: S, brief_receipt: receipt, request_id: `acc-${++rid}`, ...params } });
      assert.equal(out.isError, false, `${key} ${action} via MCP: ${JSON.stringify(out.body).slice(0, 400)}`);
      return out.body;
    }
    const r = await rest(`/api/v1/tools/${key}`, { project: sandbox, action, run: true, session: S, brief_receipt: receipt, request_id: `acc-${++rid}`, ...params });
    assert.equal(r.statusCode, 200, `${key} ${action} via REST: ${r.body.slice(0, 400)}`);
    return r.json();
  };

  // ---- the transcript opens with the refused production read --------------
  const denied = await rest('/api/v1/tools/harness/brief', { project: prod, session: S });
  assert.equal(denied.statusCode, 404);
  assert.equal(denied.json().error, 'unknown_project', 'the sandbox key\'s production read is refused — and is part of the transcript');

  // ---- step 1: pick the board item, write its spec --------------------------
  const item = (await tool('apps/factory', 'createitem', { kind: 'phase', title: 'Phase 6 acceptance: word tally tool' })).item;
  assert.ok(item.id);
  const spec = (await tool('apps/factory', 'createspec', {
    title: 'Word tally (Lane-A code tool)', idea_id: null,
    content: 'A code tool custom/tally63: input {text} → {words, chars}. Built by the acceptance key, gated by a bundle, smoked on both transports.',
  }, 'mcp')).spec;
  assert.ok(spec.id, 'the spec was written over MCP under the same key');

  // ---- step 2: build the improvement as a Lane-A code tool -------------------
  const DEF = {
    slug: 'tally63', title: 'Word Tally 63', description: 'Counts the words and characters in a piece of text.',
    kind: 'code',
    code: { source: 'const text = String(input.text || ""); const words = text.trim() ? text.trim().split(/\\s+/).length : 0; return { words, chars: text.length };', runtime: 'node', secret_refs: [] },
    input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    flags: { moves_money: false, external_audience: false, reversible: true }, declared_class: 'action',
  };
  const validation = await tool('harness/custom-tools', 'validate', DEF);
  assert.equal(validation.valid, true, `the definition validates: ${JSON.stringify(validation.errors || [])}`);
  const defined = await tool('harness/custom-tools', 'define', DEF);
  const toolId = defined.tool.id;
  const versionId = defined.tool.versions[0].id;

  // ---- step 3: three draft test-run fixtures, all pass ------------------------
  for (const [text, words] of [['one two three', 3], ['hello', 1], ['', 0]]) {
    const runBody = await tool('harness/custom-tools', 'test-run', { tool_id: toolId, input: { text } }, 'mcp');
    assert.equal(runBody.test_run.state, 'ok');
    assert.equal(runBody.test_run.result.words, words, `fixture ${JSON.stringify(text)} tallies ${words}`);
  }

  // ---- step 4: the gate bundle, attached to the work item ----------------------
  // (Over MCP run_tool — in runtime mode run_tool IS the MCP door for a
  // key caller; named shortcut mappers are refused by design there. The
  // named harness_custom_tools mapper's 6.3 field whitelist is proven
  // separately in harness.phase63-mapper.pure.test.js.)
  const bundled = await tool('harness/custom-tools', 'bundle', { tool_id: toolId, item_id: item.id }, 'mcp');
  assert.ok(bundled.bundle, JSON.stringify(bundled).slice(0, 400));
  const bundle = bundled.bundle;
  assert.ok(bundle.id);
  assert.equal(bundle.validate.valid, true);
  assert.deepEqual([bundle.fixtures.total, bundle.fixtures.passed, bundle.fixtures.failed], [3, 3, 0], 'the bundle cites exactly the three passing fixtures');
  assert.deepEqual(bundle.work_item, { kind: 'item', id: item.id });

  // ---- step 5: submit to the gate ------------------------------------------------
  const receipt5 = await brief();
  const queued = await rest('/api/v1/tools/harness/custom-tools', {
    project: sandbox, run: true, action: 'activate', session: S, brief_receipt: receipt5, request_id: `acc-${++rid}`,
    params: { tool_id: toolId, version_id: versionId },
  });
  assert.equal(queued.statusCode, 202, queued.body.slice(0, 400));
  const approvalId = queued.json().approval_id;
  const bundleAfter = (await rest('/api/v1/tools/harness/custom-tools', { project: sandbox, action: 'bundles', params: { bundle_id: bundle.id } })).json().bundle;
  assert.equal(bundleAfter.approval_id, approvalId, 'the bundle rode the submission onto the approval');
  assert.equal(bundleAfter.state, 'attached');

  // The key cannot decide its own gate — the refusal is part of the proof.
  const approval = await P.getApproval(workspaceId, approvalId);
  const selfDecide = await rest('/api/v1/tools/harness/approvals', {
    project: sandbox, action: 'approve', run: true, approval_id: approvalId, review_hash: approval.review_hash, session: S, request_id: `acc-${++rid}`,
  });
  assert.notEqual(selfDecide.json().state, 'ok', 'a key never decides its own activation');
  assert.equal((await P.getApproval(workspaceId, approvalId)).status, 'pending', 'the approval is still the owner\'s to decide');

  // ---- step 6: the owner decides (the one human hand) ------------------------------
  const done = await P.executeApproval(workspaceId, approvalId, { auth: ownerAuth, projectId: sandbox, reviewHash: approval.review_hash });
  assert.equal(done.approval.status, 'executed');
  assert.equal((await CT.getTool(workspaceId, toolId)).status, 'active');

  // ---- step 7: smoke-invoke on BOTH transports, then file the outcome ----------------
  const smokeRest = await tool('custom/tally63', null, { params: { text: 'the gate is closed' } });
  assert.match(JSON.stringify(smokeRest), /"words":4/, 'the REST smoke returns the tally');
  const smokeMcp = await mcpCall('run_tool', {
    tool: 'custom/tally63', run: true,
    args: { project: sandbox, session: S, brief_receipt: await brief(), request_id: `acc-${++rid}`, params: { text: 'the gate is closed' } },
  });
  assert.equal(smokeMcp.isError, false, JSON.stringify(smokeMcp.body).slice(0, 400));

  const filed = await tool('harness/custom-tools', 'file-outcome', { bundle_id: bundle.id, note: 'acceptance smoke complete' });
  assert.equal(filed.bundle.outcome.complete, true, 'both transports evidenced in the work log');
  assert.equal(filed.bundle.state, 'closed');
  assert.ok(filed.bundle.outcome.smoke.rest && filed.bundle.outcome.smoke.mcp);

  // ---- read-backs by id + the spend + the transcript ----------------------------------
  const bundleFinal = (await rest('/api/v1/tools/harness/custom-tools', { project: sandbox, action: 'bundles', params: { bundle_id: bundle.id } })).json().bundle;
  assert.equal(bundleFinal.outcome.complete, true);
  assert.equal(bundleFinal.approval_id, approvalId);
  const approvalFinal = await P.getApproval(workspaceId, approvalId);
  assert.equal(approvalFinal.status, 'executed');
  const spend = await one('SELECT COALESCE(SUM(COALESCE(actual_usd, estimated_usd, 0)), 0) AS s FROM spend_reservations WHERE workspace_id = ? AND api_key_id = ?', [workspaceId, dev.id]);
  assert.ok(Number(spend.s) <= 5, 'spend is within the $5 cap');
  assert.equal(Number(spend.s), 0, 'every step was zero-cost by construction');
  const entries = await W.listEntries(workspaceId, { limit: 200 });
  const mine = entries.filter((e) => e.actor?.key_id === dev.id);
  assert.ok(mine.some((e) => e.tool === 'harness/brief' && e.state === 'refused' && e.actor?.via === 'rest'), 'the refused production read is in the transcript under the key');
  assert.ok(mine.some((e) => e.tool === 'apps/factory' && e.state === 'written'), 'the factory writes are in the transcript under the key');
  assert.ok(mine.some((e) => e.tool === 'harness/custom-tools' && e.state === 'written'), 'the build steps are in the transcript under the key');
  assert.ok(mine.some((e) => e.tool === 'custom/tally63' && e.actor?.via === 'rest') && mine.some((e) => e.tool === 'custom/tally63' && e.actor?.via === 'mcp'), 'both smoke transports are in the transcript under the key');
});
