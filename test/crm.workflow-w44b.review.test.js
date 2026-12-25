// Review of #483 (2026-11-13): with CRM_WORKFLOW_ROUTER off a NEW router step is refused on save, as before the router
// existed, while a router the stored draft already has stays editable; and the form's delete-step clears router rule
// targets (r1_then..r5_then) that pointed at the deleted step, like the canvas does.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowRouter = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowRouter = false; });

let n = 0;
async function owner() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w44b-review${n}@example.com`, password: 'longenough123', workspaceName: `WS review ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w44b-review-${n}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = `/crm/workflows?format=json&project=${p.insertId}`;
  const post = (payload) => b.post(url, payload);
  const wid = Number((await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft','{}','')", [workspaceId, p.insertId, 'Routing'])).insertId);
  const revision = async () => Number((await one('SELECT revision FROM crm_workflows WHERE id=?', [wid])).revision);
  const draft = async () => JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);
  return { post, wid, revision, draft };
}
const routerDef = (extra = {}) => ({ trigger: { type: 'manual', filters: {} }, steps: [
  { id: 'rt', type: 'router', config: { r1_field: 'tag', r1_op: 'has', r1_value: 'vip', r1_then: 's3', else: 's2', ...extra } },
  { id: 's2', type: 'add_contact_tag', config: { tag: 'routed-none' } },
  { id: 's3', type: 'add_contact_tag', config: { tag: 'routed-vip' } },
] });
const saveJson = async (t, def) => t.post({ action: 'save-json', workflow_id: t.wid, revision: await t.revision(), definition: JSON.stringify(def) });

test('router flag off: a new router is refused on save; one already stored stays editable', async () => {
  const t = await owner();
  const refused = await saveJson(t, routerDef());
  assert.equal(refused.statusCode, 400, refused.body);
  assert.match(refused.body, /Unknown step type router/);
  assert.equal((await t.draft()).steps, undefined);

  config.crm.workflowRouter = true;
  const saved = await saveJson(t, routerDef());
  assert.equal(saved.statusCode, 200, saved.body);
  config.crm.workflowRouter = false;
  // The stored router is kept when another step is edited with the flag off.
  const def = routerDef(); def.steps[1].config.tag = 'renamed';
  const kept = await saveJson(t, def);
  assert.equal(kept.statusCode, 200, kept.body);
  assert.equal((await t.draft()).steps[1].config.tag, 'renamed');
  // A second router added with the flag off is still refused.
  const two = routerDef(); two.steps.push({ id: 'rt2', type: 'router', config: { else: 's2' } });
  const refused2 = await saveJson(t, two);
  assert.equal(refused2.statusCode, 400, refused2.body);
});

test('delete-step clears a router rule target that pointed at the deleted step', async () => {
  config.crm.workflowRouter = true;
  const t = await owner();
  assert.equal((await saveJson(t, routerDef())).statusCode, 200);
  const res = await t.post({ action: 'delete-step', workflow_id: t.wid, revision: await t.revision(), step_id: 's3' });
  assert.equal(res.statusCode, 200, res.body);
  const d = await t.draft();
  assert.deepEqual(d.steps.map((s) => s.id), ['rt', 's2']);
  assert.equal(d.steps[0].config.r1_then, undefined);
  assert.equal(d.steps[0].config.else, 's2');
});
