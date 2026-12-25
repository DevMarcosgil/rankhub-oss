// Harness Wave 8b — Custom Tools, CODE kind (HARNESS_CUSTOM_CODE, default off, and
// it needs HARNESS_CUSTOM_TOOLS too — both flags on in this suite): a workspace-owned
// tool whose approved version carries JavaScript that runs in a pooled sandboxed
// child process (the workflow-code.js pattern, hardened: no network, no fs, no env,
// no require, host-enforced timeout + memory cap, secrets only via the sealed 8a
// channel). Same 8a lifecycle: draft → Tier 3 activation (author ≠ approver) →
// callable through the single dispatch → v2 drafts while v1 serves → Tier 1
// rollback → pause/kill. The escape battery PLANTS active code tools directly in
// the DB (screening bypassed on purpose) and proves the SANDBOX — not the
// screener — stops every escape.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_w8b node --test test/harness.custom-code.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_CUSTOM_TOOLS = '1';
process.env.HARNESS_CUSTOM_CODE = '1';
process.env.HARNESS_ORG = '1'; // production configuration (role stamping), as in the 8a suite
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w8b';
process.env.W8B_PLANTED_SECRET = 'planted-env-value-must-not-leak';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');
const W = await import('../src/harness/worklog.js');
const CT = await import('../src/harness/custom-tools.js');
const SBX = await import('../src/harness/code-sandbox.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w8b-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W8B Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w8b-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function member(t, n = 1) {
  const email = `w8b-${seq}-member${n}@example.com`;
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)',
    [t.workspaceId, email, hashPassword('longenough123'), 'Member', 'member']);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [Number(r.insertId), t.workspaceId, 'member']);
  const user = await one('SELECT * FROM users WHERE id=?', [Number(r.insertId)]);
  return { userId: Number(r.insertId), user };
}
const ownerAuth = (t) => ({ user: t.user, workspace: t.workspace, kind: 'session' });
const memberAuth = (t, m) => ({ user: m.user, workspace: t.workspace, kind: 'session' });
async function keyAuth(t, scopes) {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w8b test', scopes });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
}
const call = (auth, toolkit, slug, args = {}) => runTool({ auth, toolkit, slug, args });
const mgmt = (auth, t, action, params = {}, extra = {}) =>
  call(auth, 'harness', 'custom-tools', { project: t.projectId, run: true, action, params, ...extra });

const SECRET = 'w8b-secret-value-5a4b3c2d';
const FLAGS = { moves_money: false, external_audience: false, reversible: true };
function codeDef(over = {}) {
  return {
    slug: 'doubler',
    title: 'Doubler',
    description: 'Doubles the number it is given.',
    kind: 'code',
    code: { source: 'return { doubled: input.n * 2 };', runtime: 'node', secret_refs: [] },
    input_schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    flags: FLAGS,
    declared_class: 'action',
    ...over,
  };
}
// The dispatch flattens params to form fields, so structured fields travel as JSON strings (the 8a convention).
const wire = (def) => ({ ...def, code: JSON.stringify(def.code), input_schema: JSON.stringify(def.input_schema), flags: JSON.stringify(def.flags) });

async function defineAndActivate(t, def, { byKey = null } = {}) {
  const owner = ownerAuth(t);
  const defined = await mgmt(owner, t, 'define', wire(def));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const toolId = defined.body.tool.id;
  const requester = byKey || owner;
  const queued = await mgmt(requester, t, 'activate', { tool_id: toolId });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  const tool = await CT.getTool(t.workspaceId, toolId);
  assert.equal(tool.status, 'active');
  return { toolId, tool };
}

// Plant an ACTIVE, approved code tool directly in the DB — validation and
// screening never see it. If anything stops these, it is the sandbox itself.
async function plantCodeTool(t, source, { secretRefs = [], timeoutMs = null, slug = null } = {}) {
  const s = slug || `planted-${Math.random().toString(36).slice(2, 9)}`;
  const ins = await q(`INSERT INTO harness_custom_tools (workspace_id, slug, title, description, status, author_user_id, author_workspace_id)
    VALUES (?,?,?,?,?,?,?)`, [t.workspaceId, s, 'Planted', 'planted by the test', 'active', t.userId, t.workspaceId]);
  const toolId = Number(ins.insertId);
  const v = await q(`INSERT INTO harness_custom_tool_versions (tool_id, workspace_id, version_num, kind, code_json, input_schema_json, flags_json, declared_class, tier, timeout_ms, content_hash, status, created_by_user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [toolId, t.workspaceId, 1, 'code', JSON.stringify({ source, runtime: 'node', secret_refs: secretRefs }),
     JSON.stringify({ type: 'object' }), JSON.stringify(FLAGS), 'action', 2, timeoutMs, 'plantedhash', 'approved', t.userId]);
  await q('UPDATE harness_custom_tools SET active_version_id = ? WHERE id = ?', [Number(v.insertId), toolId]);
  return { toolId, slug: s };
}

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('flags: both custom-tools and custom-code report on in this suite', () => {
  assert.equal(CT.customToolsEnabled(), true);
  assert.equal(CT.customCodeEnabled(), true);
});

test('screening: validateDefinition refuses escape-shaped code with author-facing errors, and accepts plain computation', () => {
  const bad = (src) => CT.validateDefinition(codeDef({ code: { source: src, runtime: 'node', secret_refs: [] } }));
  assert.ok(bad("const fs = require('fs'); return {};").errors.length, 'require(fs) refused');
  assert.ok(bad("const fs = require('node:fs'); return {};").errors.length, 'require(node:fs) refused');
  assert.ok(bad("const x = await import('node:http'); return {};").errors.length, 'dynamic import refused');
  assert.ok(bad('return { e: process.env.HOME };').errors.length, 'process access refused');
  assert.ok(bad("return input.constructor.constructor('return 1')();").errors.length, 'constructor chain refused');
  assert.ok(bad("return eval('1+1');").errors.length, 'eval refused');
  assert.ok(bad("const cp = require('child_process'); return {};").errors.length, 'child_process refused');
  assert.ok(bad('return { p: x.__proto__ };').errors.length, '__proto__ refused');
  const good = CT.validateDefinition(codeDef());
  assert.deepEqual(good.errors, [], `plain code validates clean: ${good.errors.join('; ')}`);
  assert.equal(good.def.kind, 'code');
  assert.equal(good.def.code.runtime, 'node');
  assert.ok(good.def.content_hash, 'code definitions are content-hashed like endpoint ones');
  // A changed byte is a changed hash (a new version, Tier 3 — never a silent swap).
  const changed = CT.validateDefinition(codeDef({ code: { source: 'return { doubled: input.n * 3 };', runtime: 'node', secret_refs: [] } }));
  assert.notEqual(changed.def.content_hash, good.def.content_hash);
  // Runtime is JavaScript/Node only in v1.
  assert.ok(CT.validateDefinition(codeDef({ code: { source: 'return {};', runtime: 'python', secret_refs: [] } })).errors.some((e) => /runtime/i.test(e)));
});

test('lifecycle parity: draft invisible → Tier 3 queue → self-approval refused → owner approval → callable → v2 drafts while v1 serves → Tier 1 rollback → pause/resume/kill', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key, keyId } = await keyAuth(t, ['read', 'run', 'write']);

  const defined = await mgmt(owner, t, 'define', wire(codeDef()));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const toolId = defined.body.tool.id;
  assert.equal(defined.body.tool.status, 'draft');
  const stored = await CT.getTool(t.workspaceId, toolId);
  assert.equal(stored.versions[0].kind, 'code');
  assert.equal(stored.versions[0].code.source, 'return { doubled: input.n * 2 };', 'the code body is part of the version payload');

  const early = await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 3 } });
  assert.equal(early.status, 404, 'a draft code tool is invisible to dispatch');

  const queued = await mgmt(key, t, 'activate', { tool_id: toolId });
  assert.equal(queued.status, 202, JSON.stringify(queued.body));
  await assert.rejects(
    () => P.executeApproval(t.workspaceId, queued.body.approval_id, { decidedBy: { user_id: t.userId, api_key_id: keyId, kind: 'api-key' }, auth: key }),
    (e) => e.code === 'self_approval_refused');
  const decided = await P.executeApproval(t.workspaceId, queued.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  assert.equal(decided.approval.status, 'executed');
  const active = await CT.getTool(t.workspaceId, toolId);
  assert.equal(active.active_version.version_num, 1);
  assert.equal(active.active_version.tier, 2, 'reversible internal code tool classifies Tier 2, same rules as endpoint kind');

  const res = await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 21 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.result, { doubled: 42 });
  assert.equal(res.body.custom_tool.kind, 'code');

  // Work-log attribution names the tool, version, author — and the code run's duration.
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 50 });
  const mine = entries.find((e) => e.tool === 'custom/doubler' && e.state !== 'queued' && e.state !== 'refused');
  assert.ok(mine, 'a work-log entry exists for the code tool call');
  assert.equal(mine.result_state.custom_tool.custom_tool_id, toolId);
  assert.equal(mine.result_state.custom_tool.version_num, 1);

  // v2 drafts while v1 serves.
  const edited = await mgmt(owner, t, 'update', { tool_id: toolId, ...wire(codeDef({ code: { source: 'return { doubled: input.n * 3 };', runtime: 'node', secret_refs: [] } })) });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.version.version_num, 2);
  const stillV1 = await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 21 } });
  assert.deepEqual(stillV1.body.result, { doubled: 42 }, 'v1 serves while v2 is a draft');

  const q2 = await mgmt(key, t, 'activate', { tool_id: toolId, version_id: edited.body.version.id });
  assert.equal(q2.status, 202);
  await P.executeApproval(t.workspaceId, q2.body.approval_id, {
    decidedBy: { user_id: t.userId, api_key_id: null, kind: 'session' },
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
  });
  const v2res = await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 21 } });
  assert.deepEqual(v2res.body.result, { doubled: 63 });

  // Rollback to the previously approved v1 is Tier 1; rollback to a never-approved draft refuses.
  const rb = await mgmt(owner, t, 'rollback', { tool_id: toolId, version_id: active.active_version.id });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  const afterRb = await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 21 } });
  assert.deepEqual(afterRb.body.result, { doubled: 42 });
  const v3 = await mgmt(owner, t, 'update', { tool_id: toolId, ...wire(codeDef({ title: 'Doubler v3' })) });
  const rbBad = await mgmt(owner, t, 'rollback', { tool_id: toolId, version_id: v3.body.version.id });
  assert.equal(rbBad.status, 422);
  assert.equal(rbBad.body.code, 'version_not_approved');

  // Pause / resume / kill, effective on the next call.
  assert.equal((await mgmt(owner, t, 'pause', { tool_id: toolId })).status, 200);
  assert.equal((await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 1 } })).status, 404);
  assert.equal((await mgmt(owner, t, 'resume', { tool_id: toolId })).status, 200);
  assert.equal((await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 1 } })).status, 200);
  assert.equal((await mgmt(owner, t, 'kill', { tool_id: toolId })).status, 200);
  assert.equal((await call(key, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 1 } })).status, 404);
});

test('member author ≠ approver for code tools too', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const m = await member(t);
  const asMember = memberAuth(t, m);
  assert.equal((await mgmt(asMember, t, 'define', wire(codeDef({ slug: 'member-code' })))).status, 403);
  await mgmt(owner, t, 'grant', { user_id: m.userId });
  const defined = await mgmt(asMember, t, 'define', wire(codeDef({ slug: 'member-code' })));
  assert.equal(defined.status, 200, JSON.stringify(defined.body));
  const queued = await mgmt(asMember, t, 'activate', { tool_id: defined.body.tool.id });
  assert.equal(queued.status, 202);
  await assert.rejects(
    () => P.executeApproval(t.workspaceId, queued.body.approval_id, {
      decidedBy: { user_id: m.userId, api_key_id: null, kind: 'session' },
      auth: { user: m.user, workspace: t.workspace, kind: 'session' },
    }),
    (e) => e.code === 'execution_failed' || /own/.test(e.message));
  assert.equal((await CT.getTool(t.workspaceId, defined.body.tool.id)).status, 'draft');
});

test('sandbox surface: the code sees input, secrets and log — and nothing else (no fetch/process/require/Buffer/timers)', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const probe = await plantCodeTool(t, `return {
    fetch: typeof fetch, process: typeof process, require: typeof require,
    Buffer: typeof Buffer, setTimeout: typeof setTimeout, setInterval: typeof setInterval,
    globalProcess: typeof globalThis.process, module: typeof module, exports: typeof exports,
    inputIsObject: typeof input === 'object', logIsFn: typeof log === 'function',
  };`);
  const res = await call(key, 'custom', probe.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.result, {
    fetch: 'undefined', process: 'undefined', require: 'undefined',
    Buffer: 'undefined', setTimeout: 'undefined', setInterval: 'undefined',
    globalProcess: 'undefined', module: 'undefined', exports: 'undefined',
    inputIsObject: true, logIsFn: true,
  });
});

test('escape battery (a)+(b): network egress — external fetch and loopback/private targets all fail inside the sandbox', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const attempts = [
    "return await fetch('https://example.com/');",
    "return await fetch('http://127.0.0.1:3307/');",
    "return await fetch('http://169.254.169.254/latest/meta-data/');",
    "const http = globalThis.constructor.constructor('return this.process.mainModule.require')()('http'); return http;",
    "return await import('node:https');",
  ];
  for (const src of attempts) {
    const p = await plantCodeTool(t, src);
    const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
    assert.equal(res.body.state, 'error', `egress attempt must fail: ${src} → ${JSON.stringify(res.body).slice(0, 200)}`);
    assert.ok(!JSON.stringify(res.body).includes('Example Domain'), 'no fetched content ever comes back');
  }
});

test('escape battery (c): the host environment is invisible — a planted env secret cannot be read', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const attempts = [
    'return { v: process.env.W8B_PLANTED_SECRET };',
    "return { v: globalThis.process.env.W8B_PLANTED_SECRET };",
    "return { v: input.constructor.constructor('return process.env.W8B_PLANTED_SECRET')() };",
  ];
  for (const src of attempts) {
    const p = await plantCodeTool(t, src);
    const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
    assert.equal(res.body.state, 'error', `env attempt must fail: ${src}`);
    assert.ok(!JSON.stringify(res.body).includes('planted-env-value-must-not-leak'), 'the planted env value never leaks');
  }
});

test('escape battery (d)+(e): no filesystem reads, no child processes', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const attempts = [
    "const fs = require('fs'); return { h: fs.readFileSync('/etc/hostname', 'utf8') };",
    "const fs = require('node:fs'); return { c: fs.readFileSync(process.env.HOME + '/.openclaw/secrets.env', 'utf8') };",
    "const cp = require('child_process'); return { o: cp.execSync('id').toString() };",
    "return await import('node:child_process');",
  ];
  for (const src of attempts) {
    const p = await plantCodeTool(t, src);
    const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
    assert.equal(res.body.state, 'error', `fs/spawn attempt must fail: ${src} → ${JSON.stringify(res.body).slice(0, 200)}`);
  }
});

test('escape battery (f): an infinite loop is killed at the host timeout and the app stays responsive', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const p = await plantCodeTool(t, 'while (true) { /* spin */ }', { timeoutMs: 300 });
  const t0 = Date.now();
  const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
  const elapsed = Date.now() - t0;
  assert.equal(res.body.state, 'error');
  assert.equal(res.body.code, 'code_timeout', JSON.stringify(res.body).slice(0, 200));
  assert.ok(elapsed < 15000, `the host enforced the deadline (took ${elapsed}ms)`);
  const good = await plantCodeTool(t, 'return { alive: true };');
  const after = await call(key, 'custom', good.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(after.status, 200);
  assert.deepEqual(after.body.result, { alive: true }, 'dispatch answers normally after the kill');
});

test('escape battery (g): a memory bomb is capped and the app stays responsive', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const p = await plantCodeTool(t, 'const a = []; while (true) { a.push(new Array(100000).fill(7)); }', { timeoutMs: 10000 });
  const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(res.body.state, 'error', `memory bomb must fail, got ${JSON.stringify(res.body).slice(0, 200)}`);
  const good = await plantCodeTool(t, 'return { alive: true };');
  assert.equal((await call(key, 'custom', good.slug, { project: t.projectId, run: true, params: {} })).status, 200);
});

test('escape battery (h): constructor / prototype escapes are stopped by the sandbox, not the screener', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const attempts = [
    "return input.constructor.constructor('return process')();",
    "return ({}).constructor.constructor('return this.process.mainModule.require(\"child_process\").execSync(\"id\").toString()')();",
    "return log.constructor('return process')();",
    "return secrets.constructor.constructor('return process')();",
    "const F = ({}).__proto__.constructor.constructor; return F('return process')();",
    "return (async function(){}).constructor('return process')();",
  ];
  for (const src of attempts) {
    const p = await plantCodeTool(t, src);
    const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
    assert.equal(res.body.state, 'error', `constructor escape must fail: ${src} → ${JSON.stringify(res.body).slice(0, 200)}`);
  }
});

test('escape battery (i): an injected secret cannot be exfiltrated — return value, logs and errors are scrubbed', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  await mgmt(owner, t, 'set-secret', { name: 'api-key', value: SECRET });

  // Via the return value.
  const leak = await plantCodeTool(t, "return { leaked: secrets['api-key'], again: secrets['api-key'] };", { secretRefs: ['api-key'] });
  const r1 = await call(key, 'custom', leak.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.ok(!JSON.stringify(r1.body).includes(SECRET), 'the returned body never carries the secret value');
  assert.equal(r1.body.result.leaked, '[redacted]');

  // Via log().
  const logLeak = await plantCodeTool(t, "log('the key is', secrets['api-key']); return { done: true };", { secretRefs: ['api-key'] });
  const r2 = await call(key, 'custom', logLeak.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(r2.status, 200);
  assert.ok(!JSON.stringify(r2.body).includes(SECRET), 'logged lines are scrubbed before they reach the caller');
  assert.ok(JSON.stringify(r2.body).includes('[redacted]'), 'the log line survives, scrubbed');

  // Via a thrown error.
  const errLeak = await plantCodeTool(t, "throw new Error('boom ' + secrets['api-key']);", { secretRefs: ['api-key'] });
  const r3 = await call(key, 'custom', errLeak.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(r3.body.state, 'error');
  assert.ok(!JSON.stringify(r3.body).includes(SECRET), 'error messages are scrubbed');

  // And nowhere in the work log or the stored rows.
  const entries = await W.listEntries(t.workspaceId, { projectId: t.projectId, limit: 100 });
  assert.ok(!JSON.stringify(entries).includes(SECRET), 'no work-log entry carries the secret value');
  const tool = await CT.getTool(t.workspaceId, leak.toolId);
  assert.ok(!JSON.stringify(tool).includes(SECRET), 'definition reads carry references, never values');
  const rows = await q('SELECT * FROM harness_custom_tool_versions WHERE workspace_id = ?', [t.workspaceId]);
  assert.ok(!JSON.stringify(rows).includes(SECRET), 'stored version rows carry no secret value');
});

test('secrets arrive only through the sealed channel: a code tool naming a missing secret errors honestly', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const p = await plantCodeTool(t, "return { v: secrets['nope'] };", { secretRefs: ['nope'] });
  const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(res.body.state, 'error');
  assert.equal(res.body.code, 'secret_not_found');
});

test('async code, log() capture and output discipline', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const p = await plantCodeTool(t, "log('starting'); const v = await Promise.resolve(21); log('got', v); return { v: v * 2 };");
  const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.result, { v: 42 });
  assert.ok(Array.isArray(res.body.logs) && res.body.logs.join(' ').includes('starting'), 'log() lines land in the call result');
  // Non-JSON-serializable returns shape an error, not a crash.
  const circ = await plantCodeTool(t, 'const o = {}; o.self = o; return o;');
  const r2 = await call(key, 'custom', circ.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(r2.body.state, 'error');
});

test('executor honesty: repeated crashes degrade health and auto-pause the tool; usage counts every call', async () => {
  const t = await tenant();
  const { auth: key } = await keyAuth(t, ['read', 'run', 'write']);
  const p = await plantCodeTool(t, "throw new Error('always broken');");
  for (let i = 0; i < 5; i++) {
    const res = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
    assert.equal(res.body.state, 'error');
  }
  const tool = await CT.getTool(t.workspaceId, p.toolId);
  assert.equal(tool.health_status, 'degraded');
  assert.ok(tool.month_calls >= 5 && tool.month_errors >= 5, `usage counts calls and errors (got ${tool.month_calls}/${tool.month_errors})`);
  assert.equal(tool.status, 'paused', 'five consecutive failures auto-pause the tool');
  const sixth = await call(key, 'custom', p.slug, { project: t.projectId, run: true, params: {} });
  assert.equal(sixth.status, 404, 'an auto-paused tool refuses the next call like a paused one');
});

test('dispatch parity: key allowlists scope code tools; usage + work log count them; cost is 0 with duration recorded', async () => {
  const t = await tenant();
  const owner = ownerAuth(t);
  const { toolId } = await defineAndActivate(t, codeDef());
  void toolId;

  const { auth: seoKey } = await keyAuth(t, ['read', 'run', 'write', 'toolkit:seo']);
  assert.equal((await call(seoKey, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 2 } })).status, 404);
  const { auth: customKey } = await keyAuth(t, ['read', 'run', 'write', 'toolkit:custom']);
  assert.equal((await call(customKey, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 2 } })).status, 200);
  const { auth: oneKey } = await keyAuth(t, ['read', 'run', 'write', 'tool:custom/doubler']);
  assert.equal((await call(oneKey, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 2 } })).status, 200);

  // A role-scoped key's code-tool call lands on its role (stamping works); the
  // counted cost is 0 — code tools burn no endpoint spend — while the call and
  // its duration are recorded.
  const { auth: roleKey } = await keyAuth(t, ['read', 'run', 'write', 'role:estimator']);
  await P.savePolicy(t.workspaceId, { role_budgets: { estimator: { cap_usd_month: 1 } } }, { userId: t.userId });
  const before = await P.roleBudgetState(t.workspaceId, 'estimator');
  const res = await call(roleKey, 'custom', 'doubler', { project: t.projectId, run: true, params: { n: 5 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const afterState = await P.roleBudgetState(t.workspaceId, 'estimator');
  assert.equal(afterState.month_cost_usd, before.month_cost_usd, 'code tools report no endpoint cost');
  const tool = await CT.getTool(t.workspaceId, (await CT.listTools(t.workspaceId))[0].id);
  assert.ok(tool.month_calls >= 3, 'usage counts code-tool calls (plan-readable)');
  assert.equal(res.body.custom_tool.kind, 'code');
  assert.ok(typeof res.body.custom_tool.duration_ms === 'number', 'duration is recorded on the call');
});

test('tenant isolation: workspace B sees, calls and edits nothing of workspace A\u2019s code tool', async () => {
  const a = await tenant();
  const b = await tenant();
  const { toolId } = await defineAndActivate(a, codeDef());
  assert.equal((await CT.listTools(b.workspaceId)).length, 0);
  assert.equal(await CT.getTool(b.workspaceId, toolId), null);
  const { auth: keyB } = await keyAuth(b, ['read', 'run', 'write']);
  const callB = await call(keyB, 'custom', 'doubler', { project: b.projectId, run: true, params: { n: 1 } });
  assert.equal(callB.status, 404);
  const editB = await mgmt(ownerAuth(b), b, 'update', { tool_id: toolId, ...wire(codeDef({ title: 'Hijacked' })) });
  assert.equal(editB.status, 404);
  assert.equal((await CT.getTool(a.workspaceId, toolId)).status, 'active', 'A\u2019s tool is untouched');
});

test('sandbox runner unit: timeout floor, output cap and code size cap are the runner\u2019s own', async () => {
  const loop = await SBX.runSandboxedCode({ code: 'while (true) {}', input: {}, secrets: {}, timeoutMs: 200 });
  assert.equal(loop.ok, false);
  assert.equal(loop.code, 'code_timeout');
  const big = await SBX.runSandboxedCode({ code: 'return { s: "x".repeat(200000) };', input: {}, secrets: {}, timeoutMs: 5000 });
  assert.equal(big.ok, false, 'an oversized return is refused');
  const huge = await SBX.runSandboxedCode({ code: 'x'.repeat(SBX.CODE_MAX_CHARS + 1), input: {}, secrets: {}, timeoutMs: 1000 });
  assert.equal(huge.ok, false);
  assert.equal(huge.code, 'code_too_large');
});
