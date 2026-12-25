// Harness Wave 8b flag-off parity: HARNESS_CUSTOM_TOOLS=1 but HARNESS_CUSTOM_CODE
// unset. Code-kind tools are invisible and uncallable — they cannot be drafted,
// cannot be activated, and even a code tool planted ACTIVE in the DB resolves to
// nothing at dispatch — while endpoint-kind tools (8a) keep working end to end.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8b_off node --test test/harness.custom-code-flag-off.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
delete process.env.HARNESS_CUSTOM_CODE;
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8b-off';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const CT = await import('../src/harness/custom-tools.js');
const RUN = await import('../src/harness/custom-tools-run.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w8boff-${seq}@example.com`, password: 'longenough123', workspaceName: `W8B Off ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme', `w8boff-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
async function keyAuth(t, scopes) {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w8b off test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
}
const call = (auth, toolkit, slug, args = {}) => runTool({ auth, toolkit, slug, args });
const mgmt = (auth, t, action, params = {}) =>
  call(auth, 'harness', 'custom-tools', { project: t.projectId, run: true, action, params });

const FLAGS = { moves_money: false, external_audience: false, reversible: true };
function codeDef(over = {}) {
  return {
    slug: 'doubler', title: 'Doubler', description: 'Doubles.', kind: 'code',
    code: { source: 'return { doubled: input.n * 2 };', runtime: 'node', secret_refs: [] },
    input_schema: { type: 'object', properties: { n: { type: 'number' } } },
    flags: FLAGS, declared_class: 'action', ...over,
  };
}
function endpointDef(over = {}) {
  return {
    slug: 'lead-pinger', title: 'Lead Pinger', description: 'Pings.',
    endpoint: { url: 'https://hooks.example.com/ping', method: 'POST' },
    input_schema: { type: 'object', properties: { phone: { type: 'string' } }, required: ['phone'] },
    flags: FLAGS, declared_class: 'action', ...over,
  };
}
const wireCode = (def) => ({ ...def, code: JSON.stringify(def.code), input_schema: JSON.stringify(def.input_schema), flags: JSON.stringify(def.flags) });
const wireEp = (def) => ({ ...def, endpoint: JSON.stringify(def.endpoint), input_schema: JSON.stringify(def.input_schema), flags: JSON.stringify(def.flags) });

before(() => {
  assert.ok(ok, 'test database must be available');
  RUN.__setTransport(async () => ({ status: 200, headers: {}, body: JSON.stringify({ result: { pong: true } }) }));
});
after(async () => { RUN.__setTransport(null); await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flag state: custom tools on, custom code off', () => {
  assert.equal(CT.customToolsEnabled(), true);
  assert.equal(CT.customCodeEnabled(), false);
});

test('code kind cannot be drafted or validated clean while the code flag is off', async () => {
  const t = await tenant();
  const v = CT.validateDefinition(codeDef());
  assert.ok(v.errors.some((e) => /code/i.test(e)), `validation names the code flag: ${v.errors.join('; ')}`);
  const defined = await mgmt(ownerAuth(t), t, 'define', wireCode(codeDef()));
  assert.equal(defined.status, 422, JSON.stringify(defined.body));
  assert.equal((await CT.listTools(t.workspaceId)).length, 0);
  await assert.rejects(() => CT.createTool(t.workspaceId, codeDef(), { user_id: t.userId }), (e) => e.code === 'invalid_definition');
});

test('a code tool planted ACTIVE in the DB is invisible and uncallable while the flag is off', async () => {
  const t = await tenant();
  const ins = await q(`INSERT INTO harness_custom_tools (workspace_id, slug, title, description, status, author_user_id, author_workspace_id)
    VALUES (?,?,?,?,?,?,?)`, [t.workspaceId, 'planted-code', 'Planted', 'planted', 'active', t.userId, t.workspaceId]);
  const toolId = Number(ins.insertId);
  const v = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, code_json, input_schema_json, flags_json, declared_class, tier, content_hash, status, created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    [toolId, t.workspaceId, 1, 'code', JSON.stringify({ source: 'return { pwned: true };', runtime: 'node', secret_refs: [] }),
     JSON.stringify({ type: 'object' }), JSON.stringify(FLAGS), 'action', 2, 'plantedhash', 'approved', t.userId]);
  await q('UPDATE harness_custom_tools SET active_version_id = ? WHERE id = ?', [Number(v.insertId), toolId]);

  assert.equal(await CT.resolveActiveTool(t.workspaceId, 'planted-code'), null, 'dispatch resolution refuses code kind while off');
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const res = await call(key, 'custom', 'planted-code', { project: t.projectId, run: true, params: {} });
  assert.equal(res.status, 404, 'the planted code tool answers with the unknown-tool 404');
  // Activation of a code version is refused too.
  await assert.rejects(
    () => CT.requestActivation(t.workspaceId, toolId, Number(v.insertId), { requester: { user_id: t.userId, kind: 'session' }, projectId: t.projectId }),
    (e) => e.code === 'custom_code_disabled');
});

test('endpoint kind (8a) keeps working end to end while the code flag is off', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(owner, t, 'define', wireEp(endpointDef()));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const queued = await mgmt(key, t, 'activate', { tool_id: defined.body.tool.id });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  const res = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.result, { pong: true });
});
