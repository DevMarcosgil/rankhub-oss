// Phase 6.2 (2026-12-24) — sandbox draft test-runs for custom tools:
// a DRAFT version can be executed before the gate, confined to the call's
// project, with results recorded on the version — never an activation,
// never a spend reservation, never a usage/health mutation.
//   (d1) a code draft test-runs on fixture input and returns its output
//        (declared secret refs resolve from the sealed store);
//   (d2) an endpoint draft test-runs through the pinned transport with a
//        test_run envelope — and reserves NO spend despite a priced def;
//   (d3) the draft stays a draft: not active, not callable, no usage rows;
//   (d4) a project-confined developer key test-runs in its sandbox project
//        and is refused (unknown_project) in the production project, with
//        no test-run record written for the refused call;
//   (d5) an approved version refuses test-run (not_a_draft) — approved
//        bytes are called through their own tool, never re-tested here;
//   (d6) authorship stamps: versions record created_via (rest vs mcp).
// Run with its own database: TEST_DATABASE_URL=... node --test test/harness.phase62-testrun.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG', 'CUSTOM_TOOLS', 'CUSTOM_CODE']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase62-tr-lab-only';

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const CT = await import('../src/harness/custom-tools.js');
const RUN = await import('../src/harness/custom-tools-run.js');

const FLAGS = { moves_money: false, external_audience: false, reversible: true };
const codeDef = (over = {}) => ({
  slug: 'doubler62', title: 'Doubler 62', description: 'Doubles the number it is given.',
  kind: 'code',
  code: { source: 'return { doubled: input.n * 2 };', runtime: 'node', secret_refs: [] },
  input_schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  flags: FLAGS, declared_class: 'action', ...over,
});

test('phase62: draft test-runs execute confined, record on the version, never activate or spend', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); RUN.__setTransport(null); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'p62tr@example.com', password: 'longenough123', workspaceName: 'Phase62 TR', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const sandbox = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sb62.example')", [workspaceId])).insertId);
  const prod = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Production','prod62tr.example')", [workspaceId])).insertId);

  const devScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'], projects: [sandbox] });
  const dev = await K.createKey({ workspaceId, userId, name: 'p62-dev', scopes: devScopes, maxSpendUsdMonth: 5 });
  const ownerScopes = K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness', 'apps'] });
  const owner = await K.createKey({ workspaceId, userId, name: 'p62-owner', scopes: ownerScopes, maxSpendUsdMonth: 50 });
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
  const briefFor = async (headers, project, session) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session }, headers);
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    return r.json().brief_receipt;
  };
  let rid = 0;
  const define = async (headers, project, session, def) => {
    const receipt = await briefFor(headers, project, session);
    const r = await rest('/api/v1/tools/harness/custom-tools', {
      project, run: true, action: 'define', session, brief_receipt: receipt, request_id: `p62tr-def-${++rid}`, params: def,
    }, headers);
    assert.equal(r.statusCode, 200, r.body.slice(0, 400));
    return r.json().tool;
  };
  const testRun = async (headers, project, session, toolId, input, versionId = null) => {
    const receipt = await briefFor(headers, project, session);
    return rest('/api/v1/tools/harness/custom-tools', {
      project, run: true, action: 'test-run', session, brief_receipt: receipt, request_id: `p62tr-run-${++rid}`,
      params: { tool_id: toolId, ...(versionId ? { version_id: versionId } : {}), input },
    }, headers);
  };

  // ---- (d6) authorship via stamps ---------------------------------------
  const tool = await define(HO, sandbox, 'p62tr-owner', codeDef());
  assert.equal(tool.status, 'draft');
  const v1 = tool.versions[0];
  assert.equal(v1.created_via, 'rest', 'a REST-authored version records created_via=rest');
  assert.equal(v1.created_by_api_key_id, owner.id);

  const mcpReceipt = await briefFor(HD, sandbox, 'p62tr-dev');
  const mcpDefined = await mcpCall('run_tool', {
    tool: 'harness/custom-tools', run: true,
    args: {
      project: sandbox, action: 'define', session: 'p62tr-dev', brief_receipt: mcpReceipt, request_id: 'p62tr-def-mcp',
      params: codeDef({ slug: 'tripler62', title: 'Tripler 62', code: { source: 'return { tripled: input.n * 3 };', runtime: 'node', secret_refs: [] } }),
    },
  }, HD);
  assert.equal(mcpDefined.isError, false, JSON.stringify(mcpDefined.body).slice(0, 400));
  const mcpTool = await CT.getTool(workspaceId, 'tripler62');
  assert.equal(mcpTool.versions[0].created_via, 'mcp', 'an MCP-authored version records created_via=mcp');
  assert.equal(mcpTool.versions[0].created_by_api_key_id, dev.id);

  // ---- (d1) code draft test-run ------------------------------------------
  const run1 = await testRun(HO, sandbox, 'p62tr-owner', tool.id, { n: 21 });
  assert.equal(run1.statusCode, 200, run1.body.slice(0, 400));
  const tr1 = run1.json().test_run;
  assert.equal(tr1.state, 'ok');
  assert.deepEqual(tr1.result, { doubled: 42 });
  assert.equal(tr1.project_id, sandbox);
  assert.equal(tr1.version_id, v1.id);
  assert.equal(tr1.via, 'rest');

  // Declared secret refs resolve inside the sandbox, values never returned.
  await CT.setSecret(workspaceId, 'greeting62', 's3cr3t-greeting', { byUserId: userId });
  const secretTool = await define(HO, sandbox, 'p62tr-owner', codeDef({
    slug: 'secretlen62', title: 'Secret length', description: 'Reports the length of its named secret.',
    code: { source: 'return { len: String(secrets.greeting62 || "").length };', runtime: 'node', secret_refs: ['greeting62'] },
    input_schema: { type: 'object', properties: {}, required: [] },
  }));
  const runSecret = await testRun(HO, sandbox, 'p62tr-owner', secretTool.id, {});
  assert.equal(runSecret.statusCode, 200, runSecret.body.slice(0, 400));
  assert.equal(runSecret.json().test_run.result.len, 15, 'the sealed secret reached the sandbox (length only, never the value)');
  assert.ok(!runSecret.body.includes('s3cr3t-greeting'), 'the secret value never appears in the response');

  // A schema-violating fixture is refused before anything executes.
  const badRun = await testRun(HO, sandbox, 'p62tr-owner', tool.id, { n: 'not-a-number' });
  assert.equal(badRun.statusCode, 422, badRun.body.slice(0, 400));
  assert.equal(badRun.json().test_run.state, 'error');
  assert.equal(badRun.json().test_run.code, 'invalid_args');

  // ---- (d3) nothing activated, nothing metered ---------------------------
  const after = await CT.getTool(workspaceId, tool.id);
  assert.equal(after.status, 'draft', 'the tool is still a draft after test-runs');
  assert.equal(after.active_version, null);
  assert.equal(await CT.resolveActiveTool(workspaceId, 'doubler62'), null, 'the draft is not callable as a tool');
  const usage = await one('SELECT COUNT(*) AS c FROM harness_custom_tool_usage WHERE workspace_id = ? AND tool_id = ?', [workspaceId, tool.id]);
  assert.equal(Number(usage.c), 0, 'test-runs write no usage rows');
  const toolRow = await one('SELECT health_status, health_failures, last_called_at FROM harness_custom_tools WHERE id = ?', [tool.id]);
  assert.equal(toolRow.last_called_at, null, 'test-runs do not touch the tool health/last-called state');
  const spend = await one('SELECT COUNT(*) AS c FROM spend_reservations WHERE workspace_id = ?', [workspaceId]);
  assert.equal(Number(spend.c), 0, 'test-runs reserve no spend');
  // The runs ARE recorded, on the version.
  const v1After = after.versions.find((v) => v.id === v1.id);
  assert.ok(v1After.test_runs?.count >= 1, 'the version carries its test-run record');
  assert.equal(v1After.test_runs.last.state, 'error', 'the latest recorded run is the refused fixture (state recorded honestly)');
  const runRows = await q('SELECT * FROM harness_custom_tool_test_runs WHERE workspace_id = ? AND tool_id = ? ORDER BY id', [workspaceId, tool.id]);
  assert.equal(runRows.length, 2, 'both the passing and the refused-fixture runs are recorded');
  assert.equal(Number(runRows[0].project_id), sandbox);
  assert.equal(runRows[0].actor_api_key_id, owner.id);
  assert.equal(runRows[0].via, 'rest');

  // ---- (d2) endpoint draft: pinned transport, test envelope, no spend ----
  const epTool = await define(HO, sandbox, 'p62tr-owner', {
    slug: 'hook62', title: 'Hook 62', description: 'Posts to a fixture endpoint.',
    kind: 'endpoint', endpoint: { url: 'https://example.com/hook', method: 'POST', cost_usd: 0.5 },
    input_schema: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
    flags: FLAGS, declared_class: 'action',
  });
  let captured = null;
  RUN.__setTransport(async (input) => { captured = input; return { status: 200, body: JSON.stringify({ result: { echoed: true } }) }; });
  const runEp = await testRun(HO, sandbox, 'p62tr-owner', epTool.id, { msg: 'hello' });
  RUN.__setTransport(null);
  assert.equal(runEp.statusCode, 200, runEp.body.slice(0, 400));
  assert.equal(runEp.json().test_run.state, 'ok');
  assert.deepEqual(runEp.json().test_run.result, { echoed: true });
  assert.ok(captured, 'the endpoint was called through the transport seam');
  const envelope = JSON.parse(captured.body);
  assert.equal(envelope.test_run, true, 'the envelope is marked as a test run');
  assert.equal(envelope.project_id, sandbox);
  const spend2 = await one('SELECT COUNT(*) AS c FROM spend_reservations WHERE workspace_id = ?', [workspaceId]);
  assert.equal(Number(spend2.c), 0, 'a priced endpoint draft still reserves NO spend on a test-run');

  // ---- (d4) the confined developer key: sandbox yes, production no -------
  const devRun = await testRun(HD, sandbox, 'p62tr-dev', mcpTool.id, { n: 5 });
  assert.equal(devRun.statusCode, 200, devRun.body.slice(0, 400));
  assert.deepEqual(devRun.json().test_run.result, { tripled: 15 });
  const devDenied = await rest('/api/v1/tools/harness/custom-tools', {
    project: prod, run: true, action: 'test-run', session: 'p62tr-dev', request_id: 'p62tr-denied',
    params: { tool_id: mcpTool.id, input: { n: 5 } },
  }, HD);
  assert.equal(devDenied.statusCode, 404, devDenied.body.slice(0, 300));
  assert.equal(devDenied.json().error, 'unknown_project', 'a test-run naming a confined-out project is the unknown-project refusal');
  const prodRuns = await one('SELECT COUNT(*) AS c FROM harness_custom_tool_test_runs WHERE workspace_id = ? AND project_id = ?', [workspaceId, prod]);
  assert.equal(Number(prodRuns.c), 0, 'no test-run record exists for the refused call');

  // ---- (d5) an approved version refuses test-run --------------------------
  const planted = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, code_json, input_schema_json, flags_json, declared_class, tier, content_hash, status, created_by_api_key_id)
    SELECT tool_id, workspace_id, 99, kind, code_json, input_schema_json, flags_json, declared_class, tier, content_hash, 'approved', ? FROM harness_custom_tool_versions WHERE id = ?`, [owner.id, v1.id]);
  const approvedVersionId = Number(planted.insertId);
  const runApproved = await testRun(HO, sandbox, 'p62tr-owner', tool.id, { n: 1 }, approvedVersionId);
  assert.equal(runApproved.statusCode, 409, runApproved.body.slice(0, 400));
  assert.equal(runApproved.json().code, 'not_a_draft');
  const approvedRuns = await one('SELECT COUNT(*) AS c FROM harness_custom_tool_test_runs WHERE workspace_id = ? AND version_id = ?', [workspaceId, approvedVersionId]);
  assert.equal(Number(approvedRuns.c), 0, 'the refused test-run recorded nothing');
});
