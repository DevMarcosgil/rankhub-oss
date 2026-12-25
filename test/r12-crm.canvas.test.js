// test/r12-crm.canvas.test.js — r12 CRM track (2026-10-06), BQ-18: the visual workflow canvas on /crm/workflows.
// The canvas draws the draft's step list (nodes + next / yes / no / go-to connectors) and writes back only the step
// ORDER (the run order) and node positions (migration 132). The form builder stays the source of truth; publish still
// checks step config (BUG-029); a blocked step (messages, webhooks, AI) cannot be switched on from the canvas. Phone:
// under 768px the list is the default and the canvas scrolls inside its own box; no sideways page scroll at 390px.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/workflows?format=json&project=${projectId}${extra}`;
  return {
    b, userId,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `canvas${n}@example.com`, password: 'longenough123', workspaceName: `WS canvas ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-canvas-${n}.example`]);
  return { workspaceId, projectId: p.insertId, userId, session: session(userId, workspaceId), owner: client(userId, workspaceId, p.insertId), scope: { workspaceId, projectId: p.insertId, userId } };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}-${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), role, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function draft(t, name, steps, trigger = 'manual') {
  const w = await t.owner.must({ action: 'create-workflow', name });
  await t.owner.must({ action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: trigger }, steps }) });
  return (await t.owner.read(`&w=${w.id}`)).extra;
}

test('BQ-18 canvas model: nodes in run order, yes/no branches for if/else, go-to, end; blocked steps carry their reason', async () => {
  const t = await tenant();
  const x = await draft(t, 'Branchy', [
    { id: 'chk', type: 'if_else', config: { field: 'tag', op: 'has', value: 'vip', then: 'vip', else: 'sms' } },
    { id: 'vip', type: 'add_contact_tag', config: { tag: 'gold' } },
    { id: 'sms', type: 'draft_sms', config: { body: 'Hi' } },
    { id: 'ai', type: 'conversation_ai', config: {} },
    { id: 'back', type: 'go_to', config: { target: 'vip' } },
    { id: 'stop', type: 'end', config: {} },
  ]);
  const cv = x.canvas;
  assert.ok(cv, 'the open workflow JSON carries the canvas');
  assert.deepEqual(cv.nodes.map(nd => [nd.id, nd.order]), [['chk', 1], ['vip', 2], ['sms', 3], ['ai', 4], ['back', 5], ['stop', 6]]);
  const edge = (from, kind) => cv.edges.find(e => e.from === from && e.kind === kind);
  assert.equal(edge('chk', 'yes').to, 'vip');
  assert.equal(edge('chk', 'no').to, 'sms');
  assert.equal(edge('vip', 'next').to, 'sms');
  assert.equal(edge('back', 'goto').to, 'vip');
  assert.ok(!cv.edges.some(e => e.from === 'stop'), 'end has no way out');
  const ai = cv.nodes.find(nd => nd.id === 'ai');
  assert.equal(ai.blocked, true);
  assert.match(ai.reason, /not sent, CRM_WORKFLOW_AI_ENABLED is off and no adapter is installed/);
  assert.match(cv.nodes.find(nd => nd.id === 'sms').reason, /not sent \(Sending is off/);
  assert.equal(cv.nodes.find(nd => nd.id === 'vip').blocked, false);
  // 2026-10-17: the canvas is the editor (public/workflow-builder.js). The page embeds the builder model with < escaped,
  // loads the graph and builder scripts, and keeps the form builder below as the fallback.
  const page = await t.owner.b.get(`/crm/workflows?project=${t.projectId}&w=${x.workflow.id}`);
  assert.match(page.body, /data-wf-builder data-can-edit="1"/);
  assert.match(page.body, /<script type="application\/json" id="wf-builder-data">\{/);
  assert.match(page.body, /<script src="\/static\/workflow-graph.js\?v=[^"]+" defer><\/script>/);
  assert.match(page.body, /<script src="\/static\/workflow-builder.js\?v=[^"]+" defer><\/script>/);
  assert.match(page.body, /<section class="panel"><h3>Steps<\/h3>/, 'the form builder stays as the fallback');
  for (const f of ['workflow-graph.js', 'workflow-builder.js']) {
    const js = await app.inject({ method: 'GET', url: `/static/${f}` });
    assert.equal(js.statusCode, 200, f);
    assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(js.body), `no color literals in ${f} (tokens only)`);
  }
  assert.match((await app.inject({ method: 'GET', url: '/static/workflow-builder.js' })).body, /save-builder/);
});

test('BQ-18 reorder through the canvas endpoint changes the run order; positions persist; publish still checks config', async () => {
  const t = await tenant();
  const x = await draft(t, 'Order', [
    { id: 'a', type: 'add_contact_tag', config: { tag: 'first' } },
    { id: 'b', type: 'add_contact_tag', config: { tag: 'second' } },
  ]);
  const w = x.workflow;
  // Refusals: a missing step, a stale revision, members and viewers.
  assert.equal((await t.owner.act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, order: JSON.stringify(['b']) })).statusCode, 400);
  assert.equal((await t.owner.act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision - 1, order: JSON.stringify(['b', 'a']) })).statusCode, 409);
  for (const role of ['member', 'viewer']) assert.equal((await (await addUser(t, role)).act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, order: JSON.stringify(['b', 'a']) })).statusCode, 403, role);
  const other = await tenant();
  assert.equal((await other.owner.act({ action: 'save-canvas', workflow_id: w.id, order: JSON.stringify(['b', 'a']) })).statusCode, 404);

  const r = await t.owner.must({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, order: JSON.stringify(['b', 'a']), positions: JSON.stringify({ a: { x: 300, y: 400 }, b: { x: 40, y: 110 } }) });
  assert.deepEqual(r.order, ['b', 'a']);
  assert.equal(r.revision, w.revision + 1);
  const after = (await t.owner.read(`&w=${w.id}`)).extra;
  assert.deepEqual(after.workflow.draft.steps.map(s => s.id), ['b', 'a'], 'the form builder shows the same new order');
  assert.deepEqual(after.canvas.nodes.map(nd => [nd.id, nd.x, nd.y, nd.placed]), [['b', 40, 110, true], ['a', 300, 400, true]]);
  // A positions-only save keeps the revision, so an open form builder is not invalidated.
  const moved = await t.owner.must({ action: 'save-canvas', workflow_id: w.id, revision: after.workflow.revision, positions: JSON.stringify({ a: { x: 310, y: 420 } }) });
  assert.equal(moved.revision, after.workflow.revision);

  await t.owner.must({ action: 'publish', workflow_id: w.id });
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Ora Order']);
  await t.owner.must({ action: 'enroll', workflow_id: w.id, contact_ids: String(c.insertId) });
  const run = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  await wf.advance(run.id);
  const log = await q('SELECT seq, step_id FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [run.id]);
  assert.deepEqual(log.map(l => l.step_id), ['b', 'a'], 'runs in the canvas order');

  // BUG-029 still guards publish after a canvas edit.
  const bad = await draft(t, 'Bad', [{ id: 'x', type: 'add_contact_tag', config: {} }, { id: 'y', type: 'add_note', config: { body: 'ok' } }]);
  await t.owner.must({ action: 'save-canvas', workflow_id: bad.workflow.id, revision: bad.workflow.revision, order: JSON.stringify(['y', 'x']) });
  const pub = await t.owner.act({ action: 'publish', workflow_id: bad.workflow.id });
  assert.equal(pub.statusCode, 400);
  assert.match(pub.json().error, /Step 2 \([^)]+\): Tag is empty/);
});

test('BQ-18 blocked steps cannot be switched on from the canvas; settings changes go through the form builder', async () => {
  const t = await tenant();
  const x = await draft(t, 'Blocked', [
    { id: 'ai', type: 'conversation_ai', config: {} },
    { id: 'tag', type: 'add_contact_tag', config: { tag: 'x' } },
  ]);
  const w = x.workflow;
  const viaEnable = await t.owner.act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, enable: 'ai' });
  assert.equal(viaEnable.statusCode, 409);
  assert.match(viaEnable.json().error, /Step 1 \(ai\) stays blocked .*CRM_WORKFLOW_AI_ENABLED is off/);
  const viaNode = await t.owner.act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, steps: JSON.stringify([{ id: 'ai', x: 10, y: 10, enabled: true }]) });
  assert.equal(viaNode.statusCode, 409);
  const viaType = await t.owner.act({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, steps: JSON.stringify([{ id: 'ai', type: 'add_note' }]) });
  assert.equal(viaType.statusCode, 400);
  assert.match(viaType.json().error, /form below/);
  assert.equal((await wf.readWorkflow(t.scope, w.id)).draft.steps[0].type, 'conversation_ai', 'draft unchanged');
  // Enabling a live step is a no-op, positions from nodes are kept.
  const fine = await t.owner.must({ action: 'save-canvas', workflow_id: w.id, revision: w.revision, steps: JSON.stringify([{ id: 'tag', x: 50, y: 300, enabled: true }]) });
  assert.deepEqual(fine.positions.tag, { x: 50, y: 300 });
  // Published and run: the AI step is still blocked in the run log.
  await t.owner.must({ action: 'publish', workflow_id: w.id });
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Bo Blocked']);
  await t.owner.must({ action: 'enroll', workflow_id: w.id, contact_ids: String(c.insertId) });
  const run = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  await wf.advance(run.id);
  assert.equal((await one('SELECT outcome FROM crm_workflow_step_log WHERE run_id=? AND step_id=?', [run.id, 'ai'])).outcome, 'blocked');
});

const hasChrome = fs.existsSync(DEFAULT_CHROME);
test('canvas editor in a browser: phone width has no sideways scroll and the picker opens; desktop adds a step through the picker and saves it', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await tenant();
  const steps = Array.from({ length: 6 }, (_, i) => ({ id: `s${i + 1}`, type: 'add_contact_tag', config: { tag: `tag-${i + 1}` } }));
  steps.splice(2, 0, { id: 'chk', type: 'if_else', config: { field: 'tag', op: 'has', value: 'vip', then: 's5', else: 's6' } });
  const x = await draft(t, 'Browser canvas with a long name to test wrapping on a phone', steps);
  const w = x.workflow;
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const url = `${base}/crm/workflows?project=${t.projectId}&w=${w.id}`;
  const appUrl = config.appUrl; config.appUrl = base; // the page's own fetch carries this Origin (checked against APP_URL)
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
    const m = await phone.open(url);
    assert.equal(m.overflow, false, `/crm/workflows at 390px scrolls sideways (${m.sw}px) ${JSON.stringify(m.offenders)}`);
    const nodes = await phone.evaluate("document.querySelectorAll('[data-wf-builder] .wf-b-node').length");
    assert.equal(nodes, 6, 'the trigger and the five connected steps are drawn on the phone too (s3 and s4 are skipped by the If/Else, so they are listed as not connected)');
    assert.equal(await phone.evaluate("document.querySelectorAll('.wf-b-orphans li').length"), 2);
    assert.ok(await phone.evaluate("!!document.querySelector('.wf-steps') && document.querySelector('.wf-steps').checkVisibility()"), 'the form builder stays below as the fallback');
    assert.equal(await phone.evaluate("(() => { document.querySelector('.wf-b-plus').click(); return !document.querySelector('[data-wf-panel]').hidden && document.querySelectorAll('.wf-b-pick').length > 20; })()"), true, 'the picker opens and lists the catalogue');
    assert.equal(await phone.evaluate("document.documentElement.scrollWidth <= window.innerWidth"), true, 'the open picker does not scroll the page sideways');

    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
    await phone.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await phone.open(url);
    assert.equal(await phone.evaluate("document.querySelectorAll('.wf-b-arms .wf-b-arm').length"), 2, 'the If/Else is drawn as two branches');
    // Add "Add Contact Tag" right after the trigger: pick it, fill the drawer, save the action, then Save.
    const added = await phone.evaluate(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.wf-b-plus').click(); await wait(50);
      const pick = [...document.querySelectorAll('.wf-b-pick')].find((e) => e.querySelector('.wf-b-pickname').textContent === 'Add Contact Tag');
      pick.click(); await wait(50);
      document.querySelector('.wf-b-pbody input[data-key="tag"]').value = 'from-canvas';
      [...document.querySelectorAll('.wf-b-pfoot .btn')].find((b) => /Save action/.test(b.textContent)).click(); await wait(50);
      document.querySelector('[data-wf-save]').click();
      return true;
    })()`);
    assert.equal(added, true);
    let saved = [];
    for (let i = 0; i < 40; i++) { saved = (await wf.readWorkflow(t.scope, w.id)).draft.steps; if (saved.length === 8) break; await new Promise((r) => setTimeout(r, 150)); }
    assert.equal(saved.length, 8, 'the canvas saved the new step');
    assert.equal(saved[0].config.tag, 'from-canvas', 'it is the first step, right after the trigger');
    assert.equal(saved[0].next, 's1', 'and runs before the old first step');
  } finally { config.appUrl = appUrl; await phone.close(); }
});
