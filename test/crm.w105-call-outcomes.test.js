// test/crm.w105-call-outcomes.test.js — GHL-256 custom call outcomes: an outcome logged on a call starts a workflow
// with a Call Details trigger filtered to that outcome, a member logs it by API and MCP, a read-only key and another
// workspace are refused. Names and contacts are made-up example.com fixtures.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.w105-call-outcomes.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { R14_TOOLS, MCP_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const { config } = await import('../src/config.js');
const calls = await import('../src/crm/calls.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); const { buildApp: b } = await import('../src/app.js'); app = await b({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let n = 0;
async function tenant(role = 'owner') {
  n += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w105o${n}@example.com`, password: 'longenough123', workspaceName: `WS w105 ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w105-${n}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, b, role };
}
async function contact(t, name) {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, name]);
  return Number(c.insertId);
}
async function workflowOn(t, outcome) {
  const url = `/crm/workflows?format=json&project=${t.projectId}`;
  const made = (await t.b.post(url, { action: 'create-workflow', name: `Estimate follow-up ${n}` })).json().result;
  const def = { trigger: { type: 'call_details', filters: { outcome } }, steps: [{ id: 'tag', type: 'add_contact_tag', config: { tag: 'w105-estimate' }, next: 'end' }] };
  const saved = await t.b.post(url, { action: 'save-builder', workflow_id: made.id, revision: 1, definition: def });
  assert.equal(saved.statusCode, 200, saved.body);
  const pub = await t.b.post(url, { action: 'publish', workflow_id: made.id });
  assert.equal(pub.statusCode, 200, pub.body);
  return made.id;
}

test('an outcome logged on a call starts the workflow filtered to that outcome, and no other', async () => {
  const t = await tenant();
  await calls.ensureDefaults(t.scope);
  const booked = (await calls.listDispositions(t.scope)).find(d => d.label === 'Booked estimate').id;
  const voicemail = (await calls.listDispositions(t.scope)).find(d => d.label === 'Left voicemail');
  const wid = await workflowOn(t, 'Booked estimate');
  const a = await contact(t, 'Ann Example'); const b = await contact(t, 'Bo Example');
  await calls.logCall(t.scope, { contact_id: a, disposition_id: voicemail.id });
  await calls.logCall(t.scope, { contact_id: b, disposition_id: booked });
  await wf.dispatch(t.workspaceId, { limit: 50 });
  const runs = await q('SELECT contact_id FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=?', [wid, t.workspaceId]);
  assert.deepEqual(runs.map(r => Number(r.contact_id)), [b], 'only the booked-estimate call starts the run');
});

test('API: a member logs a call with an outcome; a read-only key, another workspace and a bad outcome are refused', async () => {
  const t = await tenant();
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'write key minted');
  const readMint = await t.b.post('/settings/api-keys', { name: 'reader', scopes: ['read'], expires_days: '90' });
  const readKey = (readMint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(readKey, 'read-only key minted');
  await calls.ensureDefaults(t.scope);
  const voicemail = (await calls.listDispositions(t.scope)).find(d => d.label === 'Left voicemail');
  const c = await contact(t, 'Cal Example');
  const path = '/api/v1/tools/crm/contacts';
  const body = { project: t.projectId, run: true, confirm: true, action: 'log-call', contact_id: c, disposition_id: voicemail.id, direction: 'outbound', duration_minutes: 2, note: 'Left a message' };
  const ok1 = await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${key}` }, payload: body });
  assert.equal(ok1.statusCode, 200, ok1.body);
  assert.equal(ok1.json().ok ?? true, true, ok1.body);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE contact_id=? AND workspace_id=? AND project_id=?', [c, t.workspaceId, t.projectId])).n, 1);
  const denied = await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${readKey}` }, payload: body });
  assert.equal(denied.statusCode, 403, 'a read-only key cannot log a call');
  const other = await tenant();
  const oc = await contact(other, 'Other Example');
  const cross = await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${key}` }, payload: { ...body, contact_id: oc } });
  assert.equal(cross.statusCode, 404, 'a contact of another workspace is not found');
  const badOutcome = await app.inject({ method: 'POST', url: path, headers: { authorization: `Bearer ${key}` }, payload: { ...body, disposition_id: 999999 } });
  assert.equal(badOutcome.statusCode, 404, 'an outcome that does not exist is refused');
});

test('MCP: crm_call_log is off unless CRM_CALL_LOG_TOOL, needs an idempotency_key, and is a confirmed write when on', async () => {
  assert.equal(MCP_TOOLS.some(x => x.name === 'crm_call_log'), false, 'not listed while the flag is off');
  const off = toRestCall('crm_call_log', { contact_id: 7, disposition_id: 3, idempotency_key: 'k', confirm: true });
  assert.equal(JSON.parse(off.local.content[0].text).error, 'not_enabled');
  config.crm.callLogTool = true;
  try {
    assert.ok(R14_TOOLS.crm_call_log, 'crm_call_log is registered');
    assert.equal(R14_TOOLS.crm_call_log[3].readOnlyHint, false);
    assert.equal(toRestCall('crm_call_log', { contact_id: 1, idempotency_key: 'k' }).method, undefined, 'no confirm, nothing is sent');
    assert.equal(JSON.parse(toRestCall('crm_call_log', { contact_id: 1, confirm: true }).local.content[0].text).error, 'idempotency_key_required');
    const rest = toRestCall('crm_call_log', { contact_id: 7, disposition_id: 3, direction: 'inbound', idempotency_key: 'call-1', confirm: true, project: 2 });
    assert.equal(rest.method, 'POST');
    assert.equal(rest.path, '/api/v1/tools/crm/contacts');
    assert.equal(rest.body.action, 'log-call');
    assert.equal(rest.body.params.contact_id, 7);
    assert.equal(rest.body.params.idempotency_key, 'call-1');
  } finally {
    config.crm.callLogTool = false;
  }
});

test('the same idempotency key twice logs one call, emits one call_details event and enrols one run', async () => {
  const t = await tenant();
  await calls.ensureDefaults(t.scope);
  const booked = (await calls.listDispositions(t.scope)).find(d => d.label === 'Booked estimate').id;
  const wid = await workflowOn(t, 'Booked estimate');
  const c = await contact(t, 'Retry Example');
  const first = await calls.logCall(t.scope, { contact_id: c, disposition_id: booked, idempotency_key: 'retry-1' });
  const second = await calls.logCall(t.scope, { contact_id: c, disposition_id: booked, idempotency_key: 'retry-1' });
  assert.equal(second.id, first.id, 'the repeat returns the first call');
  assert.equal(second.replayed, true);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE contact_id=? AND workspace_id=?', [c, t.workspaceId])).n, 1, 'one call row');
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type='call_details' AND contact_id=?", [t.workspaceId, c])).n, 1, 'one event');
  await wf.dispatch(t.workspaceId, { limit: 50 });
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=? AND workspace_id=?', [wid, c, t.workspaceId])).n, 1, 'one enrolment');
  const other = await tenant();
  await assert.rejects(() => calls.logCall(other.scope, { contact_id: c, disposition_id: booked, idempotency_key: 'retry-1' }), 'another workspace cannot log on this contact, same key or not');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_call_logs WHERE workspace_id=?', [other.workspaceId])).n, 0);
});
