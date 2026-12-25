// test/r11-crm.workflows.test.js — r11 CRM track (2026-10-05):
//   BUG-029: publishing refuses a workflow whose steps have empty or invalid config, naming each step.
//   BUG-060: /crm/workflows?w=<id>&format=json carries the enrollment runs list.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm wf' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-wf.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${p.insertId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, read, act, must, scope: { workspaceId, projectId: p.insertId, userId } };
}
async function draft(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  return w;
}

test('BUG-029: publish refuses steps with empty config and names every one; a fixed draft publishes', async () => {
  const a = await tenant();
  const w = await draft(a, 'Broken', { trigger: { type: 'manual' }, steps: [
    { id: 'tag', type: 'add_contact_tag', config: {} },
    { id: 'sms', type: 'draft_sms', config: { body: '' } },
    { id: 'task', type: 'add_task', config: { title: 'Call back', due_in_days: 'soon' } },
    { id: 'chk', type: 'if_else', config: { field: 'tag', op: 'eq', then: 'tag', else: 'end' } },
  ] });
  const r = await a.act('workflows', { action: 'publish', workflow_id: w.id });
  assert.equal(r.statusCode, 400, r.body);
  const msg = r.json().error || r.json().flash;
  assert.match(msg, /Step 1 \([^)]+\): Tag is empty/);
  assert.match(msg, /Step 2 \([^)]+\): Text is empty/);
  assert.match(msg, /Step 3 \([^)]+\): Due in must be a whole number/);
  assert.match(msg, /Step 4 \([^)]+\): Value is empty/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_versions WHERE workflow_id=?', [w.id])).n), 0, 'nothing published');
  assert.equal((await one('SELECT status FROM crm_workflows WHERE id=?', [w.id])).status, 'draft');
  // Drafts may stay incomplete: saving the broken draft worked above. Fix it and publish.
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: (await wf.readWorkflow(a.scope, w.id)).revision, definition: JSON.stringify({ trigger: { type: 'manual' }, steps: [
    { id: 'tag', type: 'add_contact_tag', config: { tag: 'lead' } },
    { id: 'sms', type: 'draft_sms', config: { body: 'Hi {{contact.first_name}}' } },
    { id: 'task', type: 'add_task', config: { title: 'Call back', due_in_days: '2' } },
  ] }) });
  assert.deepEqual(await a.must('workflows', { action: 'publish', workflow_id: w.id }), { id: w.id, version: 1 });
  // The pure checker.
  assert.deepEqual(wf.stepConfigErrors({ steps: [{ type: 'end', config: {} }, { type: 'remove_opportunity', config: {} }] }), []);
  assert.equal(wf.stepConfigErrors({ steps: [{ type: 'draft_email', config: { body: 'x' } }] }).length, 1, 'email needs a subject');
});

test('BUG-060: the open workflow JSON includes its enrollment runs', async () => {
  const a = await tenant();
  const w = await draft(a, 'Manual drip', { trigger: { type: 'manual' }, steps: [{ id: 'x', type: 'add_contact_tag', config: { tag: 'dripped' } }] });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await a.must('contacts', { action: 'create', name: 'Run Rita' });
  await a.must('workflows', { action: 'enroll', workflow_id: w.id, contact_ids: String(c.id) });
  const json = await a.read('workflows', `&w=${w.id}`);
  assert.ok(Array.isArray(json.extra.runs), 'runs array present on the builder tab JSON');
  assert.equal(json.extra.runs.length, 1);
  assert.equal(json.extra.runs[0].contact_name, 'Run Rita');
});
