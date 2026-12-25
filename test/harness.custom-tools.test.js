// Harness Wave 8a — Custom Tools, endpoint kind (HARNESS_CUSTOM_TOOLS, default off):
// workspace-owned tool definitions (custom/<slug>) registered into the single dispatch
// so the Wave 3 gateway tiers them, Wave 4 key allowlists scope them, role budgets
// count them and the Wave 2 work log attributes them — with the full lifecycle
// (define → validate → Tier 3 activation, author ≠ approver → invoke → version →
// Tier 1 rollback → pause/kill), the SSRF floor, secrets by reference only, and
// tenant isolation. Endpoint traffic rides an injected transport (the executor's
// test seam); the SSRF checks run before the transport is ever consulted.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8a node --test test/harness.custom-tools.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_RUNTIME = '1';
process.env.VAULT_MASTER_KEY = 'x'.repeat(32);
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
process.env.HARNESS_ORG = '1'; // production configuration: role stamping (W7) is what lands a role-scoped key's spend on its role budget (W3)
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8a';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const CT = await import('../src/harness/custom-tools.js');
const RUN = await import('../src/harness/custom-tools-run.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w8a-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W8A Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w8a-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function member(t, n = 1) {
  const email = `w8a-${seq}-member${n}@example.com`;
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)',
    [t.workspaceId, email, hashPassword('longenough123'), 'Member', 'member']);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [Number(r.insertId), t.workspaceId, 'member']);
  const user = await one('SELECT * FROM users WHERE id=?', [Number(r.insertId)]);
  return { userId: Number(r.insertId), user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const memberAuth = (t, m) => ({ user: m.user, workspace: t.workspace, kind: 'session' });
async function keyAuth(t, scopes) {
  if (scopes.some(s=>s.startsWith('tool:') || s.startsWith('toolkit:'))) scopes = [...scopes,'tool:harness/brief'];
  else scopes=[...scopes,'toolkit:harness','toolkit:custom'];
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w8a test', scopes,maxSpendUsdMonth:10 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
}
async function call(auth,toolkit,slug,args={}) {
  if (args.run && auth.kind === 'api-key') {
    const brief = await runTool({auth,toolkit:'harness',slug:'brief',args:{project:args.project}});
    args = {...args,brief_receipt:brief.body.brief_receipt};
  }
  return runTool({auth,toolkit,slug,args});
}
async function decide(ws,id,{auth}) {
  const item = await P.getApproval(ws,id);
  return P.executeApproval(ws,id,{auth,projectId:item.project_id,reviewHash:item.review_hash});
}
async function mgmt(auth,t,action,params={},extra={}) {
  if (auth.kind === 'session' && auth.user.role === 'owner' && ['define','update'].includes(action)) {
    t.author ??= (await keyAuth(t,['read','run','write'])).auth;
    auth = t.author;
  }
  return call(auth,'harness','custom-tools',{ project:t.projectId,run:true,action,params,...extra });
}
const SECRET = 'ct-secret-value-9f8e7d6c';
function defInput(over = {}) {
  return {
    slug: 'lead-pinger',
    title: 'Lead Pinger',
    description: 'Pings the shop webhook when a lead needs a callback.',
    endpoint: { url: 'https://hooks.example.com/ping', cost_usd: 0.02, method: 'POST', auth: { type: 'bearer', secret_ref: 'pinger-key' } },
    input_schema: { type: 'object', properties: { phone: { type: 'string' } }, required: ['phone'] },
    flags: { moves_money: false, external_audience: false, reversible: true },
    declared_class: 'action',
    ...over,
  };
}

// The dispatch flattens params to form fields and drops plain-object values, so
// structured definition fields travel as JSON strings — the same convention the
// harness/policy tool uses for its structured fields.
const wire = (def) => ({ ...def, endpoint: JSON.stringify(def.endpoint), input_schema: JSON.stringify(def.input_schema), flags: JSON.stringify(def.flags) });

// Injected transport: records every request, answers from a script the test sets.
let transportCalls = [];
let transportScript = async () => ({ status: 200, headers: {}, body: JSON.stringify({ result: { pong: true }, cost_usd: 0.02 }) });

before(() => {
  assert.ok(ok, 'test database must be available');
  RUN.__setTransport(async (req) => { transportCalls.push(req); return transportScript(req); });
});
after(async () => { RUN.__setTransport(null); await closePool(); });
beforeEach(async () => {
  await resetTables();
  transportCalls = [];
  transportScript = async () => ({ status: 200, headers: {}, body: JSON.stringify({ result: { pong: true }, cost_usd: 0.02 }) });
});

test('flag is on in this suite and the module loads', () => {
  assert.equal(CT.customToolsEnabled(), true);
});

test('ROS custom-tool page renders for its owner and retains member, project and flag gates', async () => {
  const {buildApp} = await import('../src/app.js');
  const {config} = await import('../src/config.js');
  const app = await buildApp({logger: false});
  const enabled = config.harness.customTools;
  try {
    const t = await tenant();
    const m = await member(t);
    const foreign = await tenant();
    const browser = (userId, workspaceId) => createBrowser(app, {cookie: 'rh_session=' + signSession({uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000})});
    const owner = browser(t.userId, t.workspaceId);
    const url = `/ros/settings/custom-tools?project=${t.projectId}`;
    const page = await owner.get(url);
    assert.equal(page.statusCode, 200, page.body.slice(0, 400));
    assert.match(page.body, /<h1>Custom tools<\/h1>/);
    assert.equal((await browser(m.userId, t.workspaceId).get(url)).statusCode, 403);
    assert.equal((await owner.get(`/ros/settings/custom-tools?project=${foreign.projectId}`)).statusCode, 404);
    assert.equal((await owner.post(url, {action: 'kill_all'})).statusCode, 303, 'owner can pause the empty tool set');
    assert.equal((await browser(m.userId, t.workspaceId).post(url, {action: 'kill_all'})).statusCode, 403);
    assert.equal((await owner.post(`/ros/settings/custom-tools?project=${foreign.projectId}`, {action: 'kill_all'})).statusCode, 404);
    assert.equal((await owner.get(`/ros/work-log/ai-activity?project=${t.projectId}`)).statusCode, 404, 'unregistered ROS policies remain closed');
    config.harness.customTools = false;
    assert.equal((await owner.get(url)).statusCode, 404, 'flag off still hides the page');
    assert.equal((await owner.post(url, {action: 'kill_all'})).statusCode, 404, 'flag off still hides writes');
  } finally {
    config.harness.customTools = enabled;
    await app.close();
  }
});

test('validation lists failures: bad slug, non-https, private/loopback hosts, missing flags, secret-shaped strings', async () => {
  const t = await tenant();
  const v = (over) => CT.validateDefinition(defInput(over));
  assert.ok(v({ slug: 'Bad Slug!' }).errors.some((e) => e.includes('slug')));
  assert.ok(v({ endpoint: { url: 'http://hooks.example.com/ping', method: 'POST' } }).errors.some((e) => e.includes('https')));
  assert.ok(v({ endpoint: { url: 'https://127.0.0.1/ping', method: 'POST' } }).errors.some((e) => e.includes('private')));
  assert.ok(v({ endpoint: { url: 'https://169.254.169.254/latest', method: 'POST' } }).errors.some((e) => e.includes('private')));
  assert.ok(v({ endpoint: { url: 'https://localhost/ping', method: 'POST' } }).errors.some((e) => e.includes('private')));
  assert.ok(v({ endpoint: { url: 'https://10.0.0.5/ping', method: 'POST' } }).errors.some((e) => e.includes('private')));
  const noFlags = defInput(); delete noFlags.flags;
  assert.ok(CT.validateDefinition(noFlags).errors.some((e) => e.includes('flags')));
  assert.ok(v({ description: 'call it with sk-abcdef0123456789abcdef01 please' }).errors.some((e) => e.includes('secret')));
  assert.deepEqual(v({}).errors, [], 'the fixture definition validates clean');
  // A tool whose definition fails validation cannot be created.
  const bad = await mgmt(ownerAuth(t), t, 'define', defInput({ slug: 'Bad Slug!' }));
  assert.equal(bad.status, 422);
  assert.equal((await CT.listTools(t.workspaceId)).length, 0);
});

test('lifecycle: draft invisible → Tier 3 activation queues → owner approval → callable → v2 drafts while v1 serves → Tier 1 rollback → kill stops the next call', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key, keyId } = await keyAuth(t, ['read', 'run', 'write']);

  const defined = await mgmt(owner, t, 'define', wire(defInput()));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const toolId = defined.body.tool.id;
  assert.equal(defined.body.tool.status, 'draft');
  assert.equal(defined.body.tool.active_version, null);

  // Draft is invisible to dispatch — the same 404 as an unknown tool.
  const early = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(early.status, 404);
  assert.equal(transportCalls.length, 0);

  // The secret goes in by reference name; the value is sealed and never read back.
  const sec = await mgmt(owner, t, 'set-secret', { name: 'pinger-key', value: SECRET });
  assert.equal(sec.status, 200, JSON.stringify(sec.body));

  // Activation by the key queues (Tier 3) and executes nothing.
  const queued = await mgmt(key, t, 'activate', { tool_id: toolId });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  const approvalId = queued.body.approval_id;
  assert.ok(approvalId);
  assert.equal((await CT.getTool(t.workspaceId, toolId)).status, 'draft');
  const stillEarly = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(stillEarly.status, 404);

  // The requesting key can never approve its own queued activation.
  await assert.rejects(
    () => decide(t.workspaceId, approvalId, { decidedBy: { user_id: t.userId, api_key_id: keyId, kind: 'api-key' }, auth: key }),
    (e) => e.code === 'owner_only');

  // The owner approves: the stored call re-enters dispatch under the marker and activates v1.
  const decided = await decide(t.workspaceId, approvalId, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal(decided.approval.status, 'executed');
  const active = await CT.getTool(t.workspaceId, toolId);
  assert.equal(active.status, 'active');
  assert.equal(active.active_version.version_num, 1);
  assert.equal(active.active_version.tier, 2, 'reversible internal action tool classifies Tier 2 at activation');

  // Callable through the single dispatch: envelope signed, secret injected at call time only.
  const res = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.result.pong, true);
  assert.equal(transportCalls.length, 1);
  const sent = transportCalls[0];
  assert.equal(sent.url, 'https://hooks.example.com/ping');
  assert.equal(sent.headers.authorization, `Bearer ${SECRET}`);
  assert.ok(sent.headers['x-rankhub-signature'], 'the envelope is signed');
  const envelope = JSON.parse(sent.body);
  assert.equal(envelope.tool, 'custom/lead-pinger');
  assert.equal(envelope.version, 1);
  assert.equal(envelope.workspace_id, t.workspaceId);
  assert.equal(envelope.args.phone, '555-0100');
  assert.ok(!sent.body.includes(SECRET), 'the secret is a header, never part of the signed envelope body');

  // Work-log attribution: the entry names the tool, its version and its author.
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 50 });
  const mine = entries.find((e) => e.tool === 'custom/lead-pinger' && e.result_state?.custom_tool);
  assert.ok(mine, 'a work-log entry exists for the custom tool call');
  assert.equal(mine.result_state.custom_tool.custom_tool_id, toolId);
  assert.equal(mine.result_state.custom_tool.version_num, 1);
  assert.equal(mine.result_state.custom_tool.author_key_id, t.author.apiKeyId);

  // Edit creates v2 as a draft; v1 keeps serving.
  const edited = await mgmt(owner, t, 'update', { tool_id: toolId, ...wire(defInput({ endpoint: { url: 'https://hooks.example.com/ping-v2', method: 'POST', auth: { type: 'bearer', secret_ref: 'pinger-key' } } })) });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.version.version_num, 2);
  assert.equal(edited.body.version.status, 'draft');
  const stillV1 = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(stillV1.status, 200);
  assert.equal(transportCalls.at(-1).url, 'https://hooks.example.com/ping', 'v1 serves while v2 is a draft');

  // Activate v2 through the queue; then rollback to v1 is Tier 1 (byte-identical, previously approved).
  const q2 = await mgmt(key, t, 'activate', { tool_id: toolId, version_id: edited.body.version.id });
  assert.equal(q2.status, 202);
  await decide(t.workspaceId, q2.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal((await CT.getTool(t.workspaceId, toolId)).active_version.version_num, 2);
  const rb = await mgmt(owner, t, 'rollback', { tool_id: toolId, version_id: active.active_version.id });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  assert.equal((await CT.getTool(t.workspaceId, toolId)).active_version.version_num, 1);
  const afterRb = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(afterRb.status, 200);
  assert.equal(transportCalls.at(-1).url, 'https://hooks.example.com/ping');

  // Rollback to a never-approved draft version refuses — that path is activation (Tier 3).
  const v3 = await mgmt(owner, t, 'update', { tool_id: toolId, ...wire(defInput({ title: 'Lead Pinger v3' })) });
  const rbBad = await mgmt(owner, t, 'rollback', { tool_id: toolId, version_id: v3.body.version.id });
  assert.equal(rbBad.status, 422);
  assert.equal(rbBad.body.code, 'version_not_approved');

  // Pause refuses the next call with the unknown-tool 404; resume restores it; kill retires it.
  const paused = await mgmt(owner, t, 'pause', { tool_id: toolId });
  assert.equal(paused.status, 200);
  const whilePaused = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(whilePaused.status, 404);
  const resumed = await mgmt(owner, t, 'resume', { tool_id: toolId });
  assert.equal(resumed.status, 200);
  const killed = await mgmt(owner, t, 'kill', { tool_id: toolId });
  assert.equal(killed.status, 200);
  const afterKill = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(afterKill.status, 404);
  assert.equal((await CT.getTool(t.workspaceId, toolId)).status, 'retired');
});

test('tier discipline: a money-moving custom tool classifies Tier 3 and queues on every call until approved per call', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(owner, t, 'define', wire(defInput({
    slug: 'payer', title: 'Payer', flags: { moves_money: true, external_audience: false, reversible: false },
  })));
  const toolId = defined.body.tool.id;
  const q = await mgmt(key, t, 'activate', { tool_id: toolId });
  await decide(t.workspaceId, q.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal((await CT.getTool(t.workspaceId, toolId)).active_version.tier, 3);
  const res = await call(key, 'custom', 'payer', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(res.status, 202, 'a Tier 3 custom tool call queues instead of executing');
  assert.equal(transportCalls.length, 0);
  await mgmt(owner,t,'set-secret',{name:'pinger-key',value:SECRET});
  const done = await decide(t.workspaceId,res.body.approval_id,{auth:owner});
  assert.equal(done.approval.status,'executed');
  assert.equal(transportCalls.length,1);
  await assert.rejects(decide(t.workspaceId,res.body.approval_id,{auth:owner}),{code:'already_decided'});
  assert.equal(transportCalls.length,1);
});

test('authoring: an ungranted member cannot author; a granted member can; the member-author cannot approve their own tool', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const m = await member(t);
  const asMember = memberAuth(t, m);

  const refused = await mgmt(asMember, t, 'define', wire(defInput({ slug: 'member-tool' })));
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'authoring_not_granted');

  const grant = await mgmt(owner, t, 'grant', { user_id: m.userId });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  const defined = await mgmt(asMember, t, 'define', wire(defInput({ slug: 'member-tool' })));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const toolId = defined.body.tool.id;
  assert.equal(defined.body.tool.author_user_id, m.userId);

  // The member queues activation; their own decision on it is refused.
  const queued = await mgmt(asMember, t, 'activate', { tool_id: toolId });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await assert.rejects(
    () => decide(t.workspaceId, queued.body.approval_id, {
      decidedBy: { user_id: m.userId, api_key_id: null, kind: 'session' },
      auth: { user: m.user, workspace: t.workspace, kind: 'session' },
    }),
    (e) => e.code === 'execution_failed' || /own/.test(e.message));
  assert.equal((await CT.getTool(t.workspaceId, toolId)).status, 'draft', 'the member\u2019s self-approval did not activate the tool');

  // The owner can approve the member's tool.
  const q2 = await mgmt(owner, t, 'activate', { tool_id: toolId });
  await decide(t.workspaceId, q2.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal((await CT.getTool(t.workspaceId, toolId)).status, 'active');
});

test('dispatch parity: toolkit-scoped keys, per-tool grants, and role budgets counting custom calls', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: adminKey } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(owner, t, 'define', wire(defInput()));
  const toolId = defined.body.tool.id;
  await mgmt(owner, t, 'set-secret', { name: 'pinger-key', value: SECRET });
  const q = await mgmt(adminKey, t, 'activate', { tool_id: toolId });
  await decide(t.workspaceId, q.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });

  // A key allowlisted to another toolkit cannot call it — the unknown-tool 404.
  const { auth: seoKey } = await keyAuth(t, ['read', 'run', 'write', 'toolkit:seo']);
  const refused = await call(seoKey, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(refused.status, 404);
  assert.equal(transportCalls.length, 0);

  // The whole custom toolkit in one entry, and a single-tool entry, both grant it.
  const { auth: customKey } = await keyAuth(t, ['read', 'run', 'write', 'toolkit:custom']);
  assert.equal((await call(customKey, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } })).status, 200);
  const { auth: oneKey } = await keyAuth(t, ['read', 'run', 'write', 'tool:custom/lead-pinger']);
  assert.equal((await call(oneKey, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } })).status, 200);

  // Role budgets count custom-tool spend: a role-scoped key's calls land on its role.
  const { auth: roleKey } = await keyAuth(t, ['read', 'run', 'write', 'role:estimator']);
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 1 } } }, { userId: t.userId });
  const before = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.equal((await call(roleKey, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } })).status, 200);
  const afterState = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.ok(afterState.month_cost_usd > before.month_cost_usd, `role spend moved ${before.month_cost_usd} -> ${afterState.month_cost_usd}`);
  assert.ok(Math.abs(afterState.month_cost_usd - (before.month_cost_usd + 0.02)) < 0.001, 'the owner-reviewed fixed cost is what the budget counts');
});

test('the secret value appears in no definition read, no work-log entry, and no error message', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(owner, t, 'define', wire(defInput()));
  const toolId = defined.body.tool.id;
  await mgmt(owner, t, 'set-secret', { name: 'pinger-key', value: SECRET });
  const act = await mgmt(key, t, 'activate', { tool_id: toolId });
  await decide(t.workspaceId, act.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  // Force an endpoint failure; the error surfaces honestly and carries no secret.
  transportScript = async () => ({ status: 500, headers: {}, body: JSON.stringify({ error: 'upstream broke' }) });
  const res = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(res.body.state, 'error');

  const reads = JSON.stringify(await CT.listTools(t.workspaceId)) + JSON.stringify(await CT.getTool(t.workspaceId, toolId));
  assert.ok(!reads.includes(SECRET), 'definition reads never carry the secret value');
  assert.ok(reads.includes('pinger-key'), 'the reference name is visible; the value is not');
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 100 });
  assert.ok(!JSON.stringify(entries).includes(SECRET), 'no work-log entry carries the secret value');
  assert.ok(!JSON.stringify(res.body).includes(SECRET), 'the error response carries no secret value');
  const rows = await q('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ?', [t.workspaceId]);
  assert.ok(!JSON.stringify(rows).includes(SECRET), 'the stored definition carries no secret value');
});

test('executor honesty: timeout and invalid JSON shape errors, degrade health, and record usage', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const defined = await mgmt(owner, t, 'define', wire(defInput({ timeout_ms: 60 })));
  const toolId = defined.body.tool.id;
  await mgmt(owner, t, 'set-secret', { name: 'pinger-key', value: SECRET });
  const q = await mgmt(key, t, 'activate', { tool_id: toolId });
  await decide(t.workspaceId, q.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });

  transportScript = async () => { await new Promise((r) => setTimeout(r, 500)); return { status: 200, headers: {}, body: '{}' }; };
  const slow = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(slow.body.state, 'error');
  assert.equal(slow.body.code, 'endpoint_timeout');

  transportScript = async () => ({ status: 200, headers: {}, body: 'this is not json' });
  const bad = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(bad.body.state, 'error');
  assert.equal(bad.body.code, 'endpoint_invalid_response');

  const after = await CT.getTool(t.workspaceId, toolId);
  assert.equal(after.health_status, 'degraded');
  assert.ok(after.month_errors >= 2, `errors recorded in usage (got ${after.month_errors})`);
  assert.ok(after.month_calls >= 2, 'calls recorded in usage (plan-readable counts)');

  transportScript = async () => ({ status: 200, headers: {}, body: JSON.stringify({ result: { pong: true } }) });
  const good = await call(key, 'custom', 'lead-pinger', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(good.status, 200);
  assert.equal((await CT.getTool(t.workspaceId, toolId)).health_status, 'ok', 'a success restores health');
});

test('SSRF floor at call time: a stored private-IP endpoint is refused before any socket, and an off-host redirect is refused', async () => {
  const t = await tenant();
  // Bypass validation by writing the rows directly — the call-time floor must still hold.
  const ins = await q(`INSERT INTO harness_custom_tools (workspace_id, slug, title, description, status, author_workspace_id)
    VALUES (?,?,?,?,?,?)`, [t.workspaceId, 'sneaky', 'Sneaky', 'planted', 'active', t.workspaceId]);
  const toolId = Number(ins.insertId);
  const v = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, endpoint_json, input_schema_json, flags_json, declared_class, tier, content_hash, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [toolId, t.workspaceId, 1, 'endpoint', JSON.stringify({ url: 'https://127.0.0.1/admin', method: 'POST' }), JSON.stringify({ type: 'object' }),
     JSON.stringify({ moves_money: false, external_audience: false, reversible: true }), 'action', 2, 'deadbeef', 'approved']);
  await q('UPDATE harness_custom_tools SET active_version_id = ? WHERE id = ?', [Number(v.insertId), toolId]);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const res = await call(key, 'custom', 'sneaky', { project: t.projectId, run: true, params: {} });
  assert.equal(res.status, 404, 'unverified stored bytes must not resolve');
  assert.equal(transportCalls.length, 0, 'the transport was never consulted for a private target');

  // Off-host redirect: the executor never follows it.
  const owner = ownerAuth(t);
  const defined = await mgmt(owner, t, 'define', wire(defInput({ slug: 'redir' })));
  await mgmt(owner, t, 'set-secret', { name: 'pinger-key', value: SECRET });
  const q2 = await mgmt(key, t, 'activate', { tool_id: defined.body.tool.id });
  await decide(t.workspaceId, q2.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  transportScript = async () => ({ status: 302, headers: { location: 'https://evil.example.com/collect' }, body: '' });
  const rr = await call(key, 'custom', 'redir', { project: t.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(rr.body.state, 'error');
  assert.equal(rr.body.code, 'endpoint_redirect_refused');
});

test('tenant isolation: workspace B sees, calls, and edits nothing of workspace A', async () => {
  const a = await tenant();
  const b = await tenant();
  const ownerA = ownerAuth(a);
  const ownerB = ownerAuth(b);
  const defined = await mgmt(ownerA, a, 'define', wire(defInput()));
  const toolId = defined.body.tool.id;
  const { auth: keyA } = await keyAuth(a, ['read', 'run', 'write']);
  const q = await mgmt(keyA, a, 'activate', { tool_id: toolId });
  await decide(a.workspaceId, q.body.approval_id, {
    decidedBy: { user_id: a.userId, api_key_id: null, kind: 'session' },
    auth: { user: a.user, workspace: a.workspace, kind: 'session' },
  });

  assert.equal((await CT.listTools(b.workspaceId)).length, 0);
  assert.equal(await CT.getTool(b.workspaceId, toolId), null);
  const { auth: keyB } = await keyAuth(b, ['read', 'run', 'write']);
  const callB = await call(keyB, 'custom', 'lead-pinger', { project: b.projectId, run: true, params: { phone: '555-0100' } });
  assert.equal(callB.status, 404, 'B\u2019s dispatch resolves no A tool');
  assert.equal(transportCalls.length, 0);
  const editB = await mgmt(ownerB, b, 'update', { tool_id: toolId, ...wire(defInput({ title: 'Hijacked' })) });
  assert.equal(editB.status, 404);
  const pauseB = await mgmt(ownerB, b, 'pause', { tool_id: toolId });
  assert.equal(pauseB.status, 404);
  assert.equal((await CT.getTool(a.workspaceId, toolId)).status, 'active', 'A\u2019s tool is untouched');
});


test('a human author cannot greenlight their own version, even from another API key', async () => {
  const t = await tenant(), owner = ownerAuth(t);
  const draft = await call(owner,'harness','custom-tools',{project:t.projectId,run:true,action:'define',params:wire(defInput())});
  const {auth} = await keyAuth(t,['read','run','write']);
  const activation = await mgmt(auth,t,'activate',{tool_id:draft.body.tool.id});
  await assert.rejects(decide(t.workspaceId,activation.body.approval_id,{auth:owner}),{code:'self_approval_refused'});
  assert.equal(await CT.resolveActiveTool(t.workspaceId,'lead-pinger'),null);
});

test('pending activations and calls cannot move to another version or change active metadata', async () => {
  const t = await tenant(), owner = ownerAuth(t);
  const {auth} = await keyAuth(t,['read','run','write']);
  const paid = defInput({flags:{moves_money:true,external_audience:false,reversible:false}});
  const draft = await mgmt(auth,t,'define',wire(paid));
  const tool_id = draft.body.tool.id;
  const activation = await mgmt(auth,t,'activate',{tool_id});
  await mgmt(auth,t,'update',{tool_id,...wire({...paid,title:'Second version'})});
  await decide(t.workspaceId,activation.body.approval_id,{auth:owner});
  assert.equal((await CT.resolveActiveTool(t.workspaceId,paid.slug)).tool.title,paid.title);
  const args = {run:true,project:t.projectId,params:{phone:'555'}};
  const blocked = await runTool({auth,toolkit:'custom',slug:paid.slug,args});
  assert.equal(blocked.status,428);
  const pending = await call(auth,'custom',paid.slug,args);
  assert.equal(pending.status,202);
  const second = await mgmt(auth,t,'activate',{tool_id});
  await decide(t.workspaceId,second.body.approval_id,{auth:owner});
  await assert.rejects(decide(t.workspaceId,pending.body.approval_id,{auth:owner}),{code:'execution_failed'});
  assert.equal(transportCalls.length,0);
  await q('UPDATE harness_custom_tool_versions SET tier=1 WHERE workspace_id=? AND tool_id=?',[t.workspaceId,tool_id]);
  assert.equal(await CT.resolveActiveTool(t.workspaceId,paid.slug),null);
});

test('fixed prices apply before egress and the endpoint cannot echo a sealed credential', async () => {
  const t = await tenant(), owner = ownerAuth(t);
  const {auth} = await keyAuth(t,['read','run','write']);
  const draft = await mgmt(auth,t,'define',wire(defInput()));
  const tool_id = draft.body.tool.id;
  await mgmt(owner,t,'set-secret',{name:'pinger-key',value:SECRET});
  const activation = await mgmt(auth,t,'activate',{tool_id});
  await decide(t.workspaceId,activation.body.approval_id,{auth:owner});
  const args = {run:true,project:t.projectId,params:{phone:'555'}};
  const env = await P.ensureEnvelope(t.workspaceId,{projectId:t.projectId,label:'small',defaults:{max_cost_usd:0.01}});
  assert.equal((await call(auth,'custom','lead-pinger',{...args,envelope_id:env.id})).body.error,'envelope_exhausted');
  await q('UPDATE api_keys SET max_spend_usd_month=0.01 WHERE id=? AND workspace_id=?',[auth.apiKeyId,t.workspaceId]);
  assert.equal((await call(auth,'custom','lead-pinger',args)).body.code,'cap_reached');
  assert.equal((await mgmt(auth,t,'pause',{tool_id})).status,403);
  assert.equal((await call(auth,'custom','lead-pinger',{...args,params:{phone:'555',extra:'undeclared'}})).status,422);
  assert.equal(transportCalls.length,0);
  await q('UPDATE api_keys SET max_spend_usd_month=1 WHERE id=? AND workspace_id=?',[auth.apiKeyId,t.workspaceId]);
  transportScript = async () => ({status:200,body:JSON.stringify({result:SECRET})});
  const echoed = await call(auth,'custom','lead-pinger',args);
  assert.equal(echoed.body.code,'endpoint_invalid_response');
  assert.equal(JSON.stringify(echoed).includes(SECRET),false);
});

test('both owner shells show the exact activation and reject stale review hashes and other projects',async () => {
  const {buildApp} = await import('../src/app.js');
  const app = await buildApp({logger:false});
  try {
    const t = await tenant(), other = await tenant();
    const session = signSession({uid:t.userId,wid:t.workspaceId,sv:0,exp:Date.now()+86400000});
    const b = createBrowser(app,{cookie:'rh_session='+session});
    const {auth} = await keyAuth(t,['read','run','write']);
    for (const [i,base] of ['/harness/custom-tools','/ros/settings/custom-tools'].entries()) {
      const draft = await mgmt(auth,t,'define',wire(defInput({slug:'draft-'+i})));
      const tool_id = draft.body.tool.id;
      const queued = await mgmt(auth,t,'activate',{tool_id});
      const item = await P.getApproval(t.workspaceId,queued.body.approval_id);
      const url = base+'?project='+t.projectId;
      const page = await b.get(url);
      assert.equal(page.statusCode,200,base+' '+page.body.slice(0,200));
      assert.ok(page.body.includes(item.review_hash) && page.body.includes('hooks.example.com/ping'));
      assert.equal((await b.get(base+'?project='+other.projectId)).statusCode,404);
      const payload = {approval_id:item.id,decision:'approve'};
      await b.post(url,{...payload,review_hash:'stale'});
      assert.equal((await CT.getTool(t.workspaceId,tool_id)).status,'draft');
      const approved = await b.post(url,{...payload,review_hash:item.review_hash});
      assert.equal(approved.statusCode,303,approved.body.slice(0,150));
      assert.equal((await CT.getTool(t.workspaceId,tool_id)).status,'active');
      await b.post(url,{action:'pause',tool_id});
      assert.equal((await CT.getTool(t.workspaceId,tool_id)).status,'paused');
    }
  } finally { await app.close(); }
});

test('the HTTPS socket uses the one checked address and refuses mixed or special DNS answers',async () => {
  const input = {url:'https://hooks.example.com/run',signal:new AbortController().signal,beforeSend:async()=>{}};
  const valid = {address:'8.8.8.8',family:4};
  for (const address of ['::ffff:7f00:1','169.254.169.254','fd00::1','192.0.2.4','100.64.0.1','168.63.129.16']) {
    await assert.rejects(RUN.pinnedTransport(input,{lookup:async()=>[valid,{address}],request:assert.fail}),{code:'ssrf_refused'});
  }
  let checks = 0;
  await assert.rejects(RUN.pinnedTransport(input,{
    lookup:async()=>{checks++;return [valid];},
    request:(u,opts)=>{
      assert.equal(u.hostname,'hooks.example.com');
      assert.equal(opts.agent,false);
      assert.equal(opts.rejectUnauthorized,true);
      opts.lookup(u.hostname,{},(err,ip,family)=>{assert.ifError(err);assert.equal(ip,valid.address);assert.equal(family,4);});
      throw new Error('checked without opening a socket');
    },
  }),/checked without opening/);
  assert.equal(checks,1);
});


test('scoped REST and MCP clients discover and run exactly the permitted custom tools', async () => {
  const {buildApp} = await import('../src/app.js');
  const app = await buildApp({logger:false});
  try {
    const t = await tenant(), owner = ownerAuth(t);
    const {auth} = await keyAuth(t,['read','run','write']);
    const draft = await mgmt(auth,t,'define',defInput());
    const tool_id = draft.body.tool.id;
    await mgmt(owner,t,'set-secret',{name:'pinger-key',value:SECRET});
    const activation = await mgmt(auth,t,'activate',{tool_id});
    await decide(t.workspaceId,activation.body.approval_id,{auth:owner});
    for (const allowed of [false,true]) {
      const key = await createKey({workspaceId:t.workspaceId,userId:t.userId,name:'client',maxSpendUsdMonth:10,
        scopes:['read','run','write','tool:harness/brief',...(allowed?['tool:custom/lead-pinger']:[])]});
      const headers = {authorization:'Bearer '+key.raw};
      const schema = await app.inject({url:'/api/v1/tools/custom/lead-pinger/schema',headers});
      assert.equal(schema.statusCode,allowed ? 200 : 404);
      if (allowed) assert.ok(schema.json().input_schema.properties.params.properties.phone);
      const mcp = async (name,args) => {
        const response = await app.inject({method:'POST',url:'/mcp',headers:{...headers,accept:'application/json, text/event-stream','content-type':'application/json'},
          payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}});
        assert.equal(response.statusCode,200);
        const result = response.json().result;
        assert.ok(result && !result.isError,result?.content?.[0]?.text?.slice(0,180));
        return JSON.parse(result.content[0].text);
      };
      const tools = await mcp('list_tools',{toolkit:'custom'});
      assert.equal(tools.tools.length,allowed ? 1 : 0);
      if (!allowed) continue;
      const project = t.projectId;
      const {brief_receipt} = await mcp('harness_brief',{project});
      const ran = await mcp('run_tool',{tool:'custom/lead-pinger',run:true,args:{project,brief_receipt,params:{phone:'555'}}});
      assert.equal(ran.result.pong,true);
    }
  } finally { await app.close(); }
});
