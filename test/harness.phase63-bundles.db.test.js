// Phase 6.3 (2026-12-25) — Gate Bundle + Activation Loop (spec id 6, §2
// step 6/8, §8 phase 6.3). A bundle is the gate's evidence object:
// validate output + the version's recorded draft test-runs (the ONLY
// citable test evidence) + a diff against the serving/previous version,
// attached to the work item AND to the activation approval. After the
// owner activates, the agent smoke-invokes on both transports and files
// the outcome — which this suite proves is read back from the hash-chained
// work log, not taken on the filer's word.
//   (b1) bundle build: validate + fixtures + diff, work-item attachment,
//        honest fixture summary (a failed run is cited, not hidden);
//   (b2) a non-draft version refuses bundling (not_a_draft);
//   (b3) queueing activation auto-attaches the newest open bundle, and
//        the approval read surfaces it; explicit bundle-attach validates
//        the pairing (wrong tool's approval refuses);
//   (b4) file-outcome before activation refuses; after activation it
//        files from work-log evidence — REST-only smoke files partial
//        (missing mcp named), the MCP smoke completes the loop;
//   (b5) confinement: the sandbox key cannot bundle in the production
//        project (unknown_project), classification stays Tier 2 while
//        activation stays Tier 3.
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase63-bundles.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG', 'CUSTOM_TOOLS', 'CUSTOM_CODE']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase63-lab-only';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const CT = await import('../src/harness/custom-tools.js');
const P = await import('../src/harness/policy.js');

const FLAGS = { moves_money: false, external_audience: false, reversible: true };
const codeDef = (over = {}) => ({
  slug: 'bundler63', title: 'Bundler 63', description: 'Adds one to the number it is given.',
  kind: 'code',
  code: { source: 'return { plus: input.n + 1 };', runtime: 'node', secret_refs: [] },
  input_schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  flags: FLAGS, declared_class: 'action', ...over,
});

test('phase63 pure: bundle + outcome actions are Tier 2; activation stays Tier 3', () => {
  for (const action of ['bundle', 'bundle-attach', 'file-outcome']) {
    assert.equal(P.classifyCall({ tool: 'harness/custom-tools', action, run: true }).tier, 2, `${action} is a bounded Tier 2 write`);
  }
  assert.equal(P.classifyCall({ tool: 'harness/custom-tools', action: 'activate', run: true }).tier, 3);
});

test('phase63: bundle builds, attaches to the approval, and the outcome loop closes from work-log evidence', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p63@example.com', password: 'longenough123', workspaceName: 'Phase63 test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox63.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod63.example')", [workspaceId])).insertId);
  const ownerUser = await one('SELECT * FROM users WHERE id = ?', [userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [workspaceId]);
  const ownerAuth = { user: ownerUser, workspace, kind: 'session' };

  // The tool: grant is the platform's per-tool invocation scope (the
  // custom-tools suite's pattern): a toolkit allowlist never covers
  // custom/<slug> — the key may invoke exactly the tool it is building.
  const devScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'], tools: ['custom/bundler63'], projects: [sandbox] });
  const dev = await K.createKey({ workspaceId, userId, name: 'p63-dev', scopes: devScopes, maxSpendUsdMonth: 5 });
  const ownerScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'] });
  const owner = await K.createKey({ workspaceId, userId, name: 'p63-owner', scopes: ownerScopes, maxSpendUsdMonth: 50 });
  const HD = { authorization: 'Bearer ' + dev.raw };
  const HO = { authorization: 'Bearer ' + owner.raw };

  const rest = (url, payload, headers) => app.inject({ method: 'POST', url, headers, payload });
  const rpc = async (method, params, headers) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(r.statusCode, 200);
    return r.json().result;
  };
  const mcpCall = async (name, args, headers) => {
    const result = await rpc('tools/call', { name, arguments: args }, headers);
    const text = result.content?.[0]?.text || '';
    let body = null;
    try { body = JSON.parse(text); } catch { body = { text }; }
    return { isError: result.isError === true, body };
  };
  let rid = 0;
  const briefFor = async (headers, project, session) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session }, headers);
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    return r.json().brief_receipt;
  };
  const ctCall = async (headers, project, session, action, params, extra = {}) => {
    const receipt = await briefFor(headers, project, session);
    return rest('/api/v1/tools/harness/custom-tools', {
      project, run: true, action, session, brief_receipt: receipt, request_id: `p63-${++rid}`, params, ...extra,
    }, headers);
  };

  // A board item in the sandbox project (the DB factory store), made by the
  // confined key — the work item the bundle attaches to.
  const itemReceipt = await briefFor(HD, sandbox, 'p63-dev');
  const madeItem = await rest('/api/v1/tools/apps/factory', {
    project: sandbox, action: 'createitem', run: true, session: 'p63-dev', brief_receipt: itemReceipt, request_id: 'p63-item-1',
    kind: 'phase', title: 'P63 board item',
  }, HD);
  assert.equal(madeItem.statusCode, 200, madeItem.body.slice(0, 300));
  const itemId = madeItem.json().item.id;

  // ---- define + test-run fixtures (2 pass, 1 refused fixture) ------------
  const tool = (await ctCall(HO, sandbox, 'p63-owner', 'define', codeDef())).json().tool;
  const v1 = tool.versions[0];
  assert.equal((await ctCall(HO, sandbox, 'p63-owner', 'test-run', { tool_id: tool.id, input: { n: 1 } })).json().test_run.state, 'ok');
  assert.equal((await ctCall(HO, sandbox, 'p63-owner', 'test-run', { tool_id: tool.id, input: { n: 2 } })).json().test_run.state, 'ok');
  const badRun = await ctCall(HO, sandbox, 'p63-owner', 'test-run', { tool_id: tool.id, input: { n: 'x' } });
  assert.equal(badRun.json().test_run.state, 'error', 'the refused fixture is recorded too — and the bundle must cite it honestly');

  // ---- (b1) bundle build ---------------------------------------------------
  const bundleRes = await ctCall(HD, sandbox, 'p63-dev', 'bundle', { tool_id: tool.id, item_id: itemId });
  assert.equal(bundleRes.statusCode, 200, bundleRes.body.slice(0, 500));
  const bundle = bundleRes.json().bundle;
  assert.ok(bundle.id, 'the bundle has an id');
  assert.equal(bundle.tool_id, tool.id);
  assert.equal(bundle.version_id, v1.id);
  assert.deepEqual(bundle.work_item, { kind: 'item', id: itemId }, 'the bundle is attached to the work item');
  assert.equal(bundle.validate.valid, true, 'validate output rides the bundle');
  assert.deepEqual(bundle.validate.errors, []);
  assert.equal(bundle.fixtures.total, 3);
  assert.equal(bundle.fixtures.passed, 2);
  assert.equal(bundle.fixtures.failed, 1, 'the failed fixture is counted, not hidden');
  assert.equal(bundle.fixtures.runs.length, 3, 'every recorded run is cited');
  assert.equal(bundle.diff.base, null, 'a first version diffs against nothing');
  assert.equal(bundle.state, 'open');
  assert.equal(bundle.approval_id, null);
  assert.equal(bundle.created_by_api_key_id, dev.id);
  assert.equal(bundle.via, 'rest');

  // A bogus work item refuses.
  const bogus = await ctCall(HD, sandbox, 'p63-dev', 'bundle', { tool_id: tool.id, item_id: 999999 });
  assert.equal(bogus.statusCode, 404, bogus.body.slice(0, 300));
  assert.equal(bogus.json().code, 'work_item_not_found');

  // ---- v2: the diff gains a base -------------------------------------------
  const v2res = await ctCall(HO, sandbox, 'p63-owner', 'update', { ...codeDef({ code: { source: 'return { plus: input.n + 2 };', runtime: 'node', secret_refs: [] } }), tool_id: tool.id });
  assert.equal(v2res.statusCode, 200, v2res.body.slice(0, 300));
  const v2 = v2res.json().version;
  assert.equal((await ctCall(HO, sandbox, 'p63-owner', 'test-run', { tool_id: tool.id, version_id: v2.id, input: { n: 1 } })).json().test_run.state, 'ok');
  const bundle2 = (await ctCall(HD, sandbox, 'p63-dev', 'bundle', { tool_id: tool.id, version_id: v2.id, item_id: itemId })).json().bundle;
  assert.equal(bundle2.diff.base.version_id, v1.id, 'v2 diffs against v1 (no active version yet — the previous version is the base)');
  assert.ok(bundle2.diff.changes.some((c) => c.field === 'code.source' && c.to?.changed === true), 'the diff names the code change');
  assert.equal(bundle2.fixtures.total, 1, 'fixtures cite the target version only, not v1 runs');

  // ---- (b2) a non-draft version refuses bundling ----------------------------
  const planted = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, code_json, input_schema_json, flags_json, declared_class, tier, content_hash, status, created_by_api_key_id)
    SELECT tool_id, workspace_id, 98, kind, code_json, input_schema_json, flags_json, declared_class, tier, content_hash, 'approved', ? FROM harness_custom_tool_versions WHERE id = ?`, [owner.id, v1.id]);
  const notDraft = await ctCall(HD, sandbox, 'p63-dev', 'bundle', { tool_id: tool.id, version_id: Number(planted.insertId) });
  assert.equal(notDraft.statusCode, 409, notDraft.body.slice(0, 300));
  assert.equal(notDraft.json().code, 'not_a_draft');

  // ---- (b3) queueing activation auto-attaches the bundle --------------------
  const actReceipt = await briefFor(HD, sandbox, 'p63-dev');
  const queued = await rest('/api/v1/tools/harness/custom-tools', {
    project: sandbox, run: true, action: 'activate', session: 'p63-dev', brief_receipt: actReceipt, request_id: 'p63-act-1',
    params: { tool_id: tool.id, version_id: v2.id },
  }, HD);
  assert.equal(queued.statusCode, 202, queued.body.slice(0, 400));
  const approvalId = queued.json().approval_id;
  assert.ok(approvalId, 'activation queued as a Tier 3 approval');
  const bundle2After = (await rest('/api/v1/tools/harness/custom-tools', { project: sandbox, action: 'bundles', params: { bundle_id: bundle2.id } }, HD)).json().bundle;
  assert.equal(bundle2After.approval_id, approvalId, 'the newest open bundle for the version attached to the approval at queue time');
  assert.equal(bundle2After.state, 'attached');
  // The approval read surfaces the bundle (the owner's evidence at decide time).
  const apRead = await rest('/api/v1/tools/harness/approvals', { project: sandbox, approval_id: approvalId }, HD);
  assert.equal(apRead.statusCode, 200, apRead.body.slice(0, 300));
  assert.equal(apRead.json().approval.gate_bundle?.id, bundle2.id, 'the approval read carries its gate bundle');
  assert.equal(apRead.json().approval.gate_bundle?.fixtures?.passed, 1);

  // ---- explicit attach: pairing is validated --------------------------------
  const tool2 = (await ctCall(HD, sandbox, 'p63-dev', 'define', codeDef({ slug: 'bundler63b', title: 'Bundler 63 B' }))).json().tool;
  const bundle3 = (await ctCall(HD, sandbox, 'p63-dev', 'bundle', { tool_id: tool2.id })).json().bundle;
  const wrongPair = await ctCall(HD, sandbox, 'p63-dev', 'bundle-attach', { bundle_id: bundle3.id, approval_id: approvalId });
  assert.equal(wrongPair.statusCode, 409, wrongPair.body.slice(0, 300));
  assert.equal(wrongPair.json().code, 'bundle_approval_mismatch', 'a bundle cannot attach to another tool\'s activation approval');

  // ---- (b4) outcome before activation refuses --------------------------------
  const early = await ctCall(HD, sandbox, 'p63-dev', 'file-outcome', { bundle_id: bundle2.id });
  assert.equal(early.statusCode, 409, early.body.slice(0, 300));
  assert.equal(early.json().code, 'not_activated');

  // ---- the owner decides (the one human hand) --------------------------------
  const approval = await P.getApproval(workspaceId, approvalId);
  const done = await P.executeApproval(workspaceId, approvalId, { auth: ownerAuth, projectId: sandbox, reviewHash: approval.review_hash });
  assert.equal(done.approval.status, 'executed');
  const activeTool = await CT.getTool(workspaceId, tool.id);
  assert.equal(activeTool.status, 'active');
  assert.equal(activeTool.active_version.id, v2.id);

  // ---- smoke: REST only → partial outcome; MCP completes it -------------------
  const smokeReceipt = await briefFor(HD, sandbox, 'p63-dev');
  const smokeRest = await rest('/api/v1/tools/custom/bundler63', {
    project: sandbox, run: true, session: 'p63-dev', brief_receipt: smokeReceipt, request_id: 'p63-smoke-rest', params: { n: 40 },
  }, HD);
  assert.equal(smokeRest.statusCode, 200, smokeRest.body.slice(0, 400));
  const partial = await ctCall(HD, sandbox, 'p63-dev', 'file-outcome', { bundle_id: bundle2.id });
  assert.equal(partial.statusCode, 200, partial.body.slice(0, 400));
  assert.equal(partial.json().bundle.outcome.complete, false, 'one transport is not the loop');
  assert.deepEqual(partial.json().bundle.outcome.missing, ['mcp']);
  assert.ok(partial.json().bundle.outcome.smoke.rest, 'the REST smoke is evidenced from the work log');
  assert.equal(partial.json().bundle.state, 'outcome_partial');

  const smokeMcp = await mcpCall('run_tool', {
    tool: 'custom/bundler63', run: true,
    args: { project: sandbox, session: 'p63-dev', brief_receipt: smokeReceipt, request_id: 'p63-smoke-mcp', params: { n: 41 } },
  }, HD);
  assert.equal(smokeMcp.isError, false, JSON.stringify(smokeMcp.body).slice(0, 400));
  const closed = await ctCall(HD, sandbox, 'p63-dev', 'file-outcome', { bundle_id: bundle2.id, note: 'both doors answered' });
  assert.equal(closed.statusCode, 200, closed.body.slice(0, 400));
  assert.equal(closed.json().bundle.outcome.complete, true, 'both transports smoked — the loop is closed');
  assert.equal(closed.json().bundle.outcome.smoke.mcp.state, 'returned', 'the MCP runtime gate logs a successful call as returned (the REST meter path logs written)');
  assert.equal(closed.json().bundle.state, 'closed');
  assert.equal(closed.json().bundle.outcome.note, 'both doors answered');

  // Read back by id: bundle + outcome persist.
  const reread = (await rest('/api/v1/tools/harness/custom-tools', { project: sandbox, action: 'bundles', params: { bundle_id: bundle2.id } }, HD)).json().bundle;
  assert.equal(reread.outcome.complete, true);
  assert.equal(reread.approval_id, approvalId);

  // ---- (b5) confinement -------------------------------------------------------
  const prodBundle = await rest('/api/v1/tools/harness/custom-tools', {
    project: prod, run: true, action: 'bundle', session: 'p63-dev', request_id: 'p63-prod-bundle', params: { tool_id: tool.id },
  }, HD);
  assert.equal(prodBundle.statusCode, 404, prodBundle.body.slice(0, 300));
  assert.equal(prodBundle.json().error, 'unknown_project');
});
