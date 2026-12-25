// CEO-operability B1 + B3 (2026-12-20, Claude) — DB half. Run one file at a time with
// its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_ceo1 node --test test/harness.ceo-approvals.test.js
// B1: the approval queue an agent writes to must be READABLE by a project-scoped API
// key (list/get, with the decision facts), while approve/reject stay owner-session-only
// (audit F6/G5/N5: list returned 403 owner_only even with the owner's master key).
// B3: harness/policy is in the catalog but its read answered unknown_tool at dispatch
// (audit F7/N6): the handler's owner refusal was state 'empty' + 403, which dispatch
// hides as a 404 unknown_tool (Stress #56 shape). The policy read must dispatch and
// answer for an owner/admin key, and refuse lesser keys with a structured owner_only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-ceo1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const P = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'agency', email: `ceo1-${seq}@example.com`, password: 'longenough123', workspaceName: `CEO B1B3 ${seq}` });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `ceo1-${seq}.example`])).insertId);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  const k = await createKey({ workspaceId, userId, name: 'ceo test', scopes: ['read', 'run', 'write'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const auth = { user, workspace, kind: 'api-key', scopes: ['read', 'run', 'write'], apiKeyId: k.id, apiKey: keyRow };
  const ownerAuth = { user, workspace, kind: 'session' };
  return { workspaceId, userId, projectId, workspace, user, auth, ownerAuth };
}
const call = (auth, slug, args) => runTool({ auth, toolkit: 'harness', slug, args, log: { error() {} } });

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('B1: an API key can list and get its own project approval queue, with decision facts', async () => {
  const t = await tenant();
  const queued = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid', entityRef: 'INV-0001',
    payload: { kind: 'tool', toolkit: 'books', slug: 'receivables', args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: 143 } } },
    requester: { kind: 'api-key', api_key_id: t.auth.apiKeyId }, tier: 3,
    reason: 'mark-ar-paid moves money', facts: ['Mark INV-0001 paid', '$200.00', 'Test Customer — Dana Sample'],
  });
  const list = await call(t.auth, 'approvals', { project: t.projectId, action: 'list', status: 'pending' });
  assert.equal(list.status, 200, `list via API key must answer 200, got ${list.status}: ${JSON.stringify(list.body).slice(0, 300)}`);
  const row = (list.body.approvals || []).find((a) => Number(a.id) === Number(queued.id));
  assert.ok(row, 'the queued approval appears in the key-readable list');
  assert.equal(row.status, 'pending');
  assert.ok(row.expires_at, 'expiry is carried');
  assert.ok(Array.isArray(row.decision_facts) && row.decision_facts.length >= 2, `decision facts ride along, got ${JSON.stringify(row.decision_facts)}`);
  assert.match(row.decision_facts.join(' '), /INV-0001/);
  const got = await call(t.auth, 'approvals', { project: t.projectId, action: 'get', approval_id: queued.id });
  assert.equal(got.status, 200);
  assert.equal(Number(got.body.approval.id), Number(queued.id));
});

test('B1: approve and reject via an API key still refuse owner_only and decide nothing', async () => {
  const t = await tenant();
  const queued = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'books/receivables', action: 'mark-ar-paid',
    payload: { kind: 'tool', toolkit: 'books', slug: 'receivables', args: { project: t.projectId, run: true, action: 'mark-ar-paid', params: { id: 143 } } },
    requester: { kind: 'api-key', api_key_id: t.auth.apiKeyId }, tier: 3, reason: 'money move', facts: ['Mark INV-0001 paid', '$200.00'],
  });
  for (const action of ['approve', 'reject']) {
    const r = await call(t.auth, 'approvals', { project: t.projectId, run: true, action, approval_id: queued.id });
    assert.equal(r.status, 403, `${action} via key must be 403, got ${r.status}`);
    assert.equal(r.body.code || r.body.error, 'owner_only', `${action} via key must answer owner_only, got ${JSON.stringify(r.body).slice(0, 200)}`);
    const after = await P.getApproval(t.workspaceId, queued.id);
    assert.equal(after.status, 'pending', `${action} via key decided nothing`);
  }
});

test('B1: the queue read is project-scoped — another project of the same workspace stays invisible', async () => {
  const t = await tenant();
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', `ceo1-other-${seq}.example`])).insertId);
  const queued = await P.queueApproval(t.workspaceId, {
    projectId: p2, tool: 'books/receivables', action: 'mark-ar-paid',
    payload: { kind: 'tool', toolkit: 'books', slug: 'receivables', args: { project: p2 } },
    requester: { kind: 'api-key', api_key_id: t.auth.apiKeyId }, tier: 3, reason: 'money move', facts: ['x'],
  });
  const list = await call(t.auth, 'approvals', { project: t.projectId, action: 'list' });
  assert.equal(list.status, 200);
  assert.ok(!(list.body.approvals || []).some((a) => Number(a.id) === Number(queued.id)), 'an approval of another project is not listed');
  const got = await call(t.auth, 'approvals', { project: t.projectId, action: 'get', approval_id: queued.id });
  assert.equal(got.body.statusCode, 404, 'get of another project\'s approval is a 404');
  assert.equal(got.body.state, 'empty');
  assert.ok(!got.body.approval, 'no approval record leaks across projects');
});

test('B3: harness_policy read dispatches for an owner API key and returns the policy record', async () => {
  const t = await tenant();
  const r = await call(t.auth, 'policy', { project: t.projectId, action: 'get' });
  assert.notEqual(r.body.error, 'unknown_tool', 'policy read must never answer unknown_tool');
  assert.equal(r.status, 200, `policy read via owner key must answer 200, got ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
  assert.ok(r.body.policy, 'the policy record rides along');
  assert.ok('sends' in r.body.policy.record && 'approve_above_usd' in r.body.policy.record, 'the promised fields are present (sends rule, approval threshold)');
});

test('B3: catalog↔dispatch sweep — no catalogued tool with a handler answers unknown_tool', async () => {
  const t = await tenant();
  const { toolList } = await import('../src/api/tools.js');
  const catalog = toolList().filter((x) => x.handler);
  assert.ok(catalog.length > 300, `catalog carries handlers (${catalog.length})`);
  // Named exemptions, each with its reason — the same disposition pattern as
  // HANDLER_ONLY_DISPOSITIONS (src/ui/app-registry.js). Anything NOT listed here
  // that answers unknown_tool fails this test: that is the B3 guard.
  const EXEMPT = {
    // Session-only owner/admin page tool over the lux-photo service (its catalog
    // blurb says "Owner and admins only"); `can(auth,'admin')` is session-only by
    // design and its refusal keeps the deliberate Stress #56 hide. Not an agent
    // surface — agents reach listing photos through the pm tools, not this page.
    'pm/listing-photos': 'session-only owner/admin page tool; API refusal is the deliberate Stress #56 hide',
  };
  const offenders = [];
  for (const entry of catalog) {
    if (EXEMPT[entry.key]) continue;
    const [toolkit, slug] = entry.key.split('/');
    const r = await runTool({ auth: t.ownerAuth, toolkit, slug, args: { project: t.projectId }, log: { error() {} } }).catch((e) => ({ status: 0, body: { error: `threw:${e.code || e.message}` } }));
    if (r.body?.error === 'unknown_tool') offenders.push(entry.key);
  }
  assert.deepEqual(offenders, [], `catalogued tools that dispatch as unknown_tool: ${offenders.join(', ')}`);
});

test('B3: harness_policy read for a non-owner key refuses with a structured owner_only, never unknown_tool', async () => {
  const t = await tenant();
  // A staff user (not owner/admin) with a key of their own.
  const staff = await q('INSERT INTO users (workspace_id, email, password_hash, role, name) VALUES (?,?,?,?,?)', [t.workspaceId, `ceo1-staff-${seq}@example.com`, 'x', 'staff', 'Staff']);
  const staffUser = await one('SELECT * FROM users WHERE id=?', [Number(staff.insertId)]);
  await q('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?,?,?)', [t.workspaceId, staffUser.id, 'staff']).catch(() => {});
  const k = await createKey({ workspaceId: t.workspaceId, userId: staffUser.id, name: 'staff key', scopes: ['read'] });
  const keyRow = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  const staffAuth = { user: staffUser, workspace: t.workspace, kind: 'api-key', scopes: ['read'], apiKeyId: k.id, apiKey: keyRow };
  const r = await call(staffAuth, 'policy', { project: t.projectId, action: 'get' });
  // The refusal must be the structured owner_only shape — never the unknown_tool
  // hiding. (Read-mode dispatch carries the handler's statusCode in the body, the
  // platform's view-model convention; the shape is the contract here.)
  assert.notEqual(r.body.error, 'unknown_tool');
  assert.equal(r.body.state, 'error');
  assert.equal(r.body.statusCode, 403, `staff key policy read must carry a 403, got ${JSON.stringify(r.body).slice(0, 200)}`);
  assert.equal(r.body.code || r.body.error, 'owner_only');
  assert.ok(!r.body.policy, 'no policy record leaks to a lesser key');
});
