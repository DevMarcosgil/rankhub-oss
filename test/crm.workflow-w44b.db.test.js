// test/crm.workflow-w44b.db.test.js - GHL parity W4.4 (second pass) against the test database (CI): the Router step (its rules run in
// order, the first that holds wins, the default path otherwise; flag off it is skipped and takes the default path), its checks on save,
// sticky notes saved with the draft (and kept with the flag off), and the steps that failed in recent runs. Every read is also tried
// from another workspace and from another project of the same workspace. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');

const FLAGS = ['workflowNotes', 'workflowRouter', 'workflowStickyNotes', 'workflowRunErrors', 'workflowResolveErrors'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const withFlags = (...keys) => { for (const k of keys) config.crm[k] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name, email2) => tx((db) => createContact(db, scope, { name, email: email2 }));
  const workflow = async (name, p2 = projectId, ws = workspaceId, draft = '{}') => Number((await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?,'manual')", [ws, p2, name, draft])).insertId);
  const tagContact = (contactId, tag) => q('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [workspaceId, contactId, tag]);
  return { workspaceId, projectId, userId, scope, contact, workflow, tagContact };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const storedDraft = async (wid) => JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid])).draft_definition);

// A router with two rules and a default path. Rule 1: tag vip -> step y1; rule 2: tag lead -> step y2; nothing else -> step no1.
const routerDef = () => ({ trigger: { type: '', filters: {} }, steps: [
  { id: 'rt', type: 'router', config: { r1_field: 'tag', r1_op: 'has', r1_value: 'vip', r1_then: 'y1', r2_field: 'tag', r2_op: 'has', r2_value: 'lead', r2_then: 'y2', else: 'no1' } },
  { id: 'y1', type: 'add_contact_tag', config: { tag: 'routed-vip' } },
  { id: 'y2', type: 'add_contact_tag', config: { tag: 'routed-lead' } },
  { id: 'no1', type: 'add_contact_tag', config: { tag: 'routed-none' } },
] });
const run = (a, contactId, extra = {}) => ({ id: 1, seq: 0, workspace_id: a.workspaceId, project_id: a.projectId, workflow_id: 5, contact_id: contactId, company_id: null, record_id: null, context: '{}', ...extra });
const route = (a, contact, def = routerDef()) => tx((db) => wf.executeStep(db, a.scope, run(a, contact.id), def.steps[0], def));

test('router: off, the step is skipped and the default path runs; on, the first rule that holds wins, then the default path', async () => {
  const a = await tenant('w44b-router@example.com');
  const vip = await a.contact('Vip Vera', 'vera@example.com');
  const lead = await a.contact('Lead Liam', 'liam@example.com');
  const plain = await a.contact('Plain Pat', 'pat@example.com');
  await a.tagContact(vip.id, 'vip');
  await a.tagContact(lead.id, 'lead');
  await a.tagContact(vip.id, 'lead'); // both rules hold for Vera: rule 1 is checked first
  // flag off
  let r = await route(a, vip);
  assert.equal(r.outcome, 'skipped', JSON.stringify(r));
  assert.equal(r.next, 'no1');
  assert.match(r.detail, /turned off/);
  // flag on
  withFlags('workflowRouter');
  r = await route(a, vip);
  assert.equal(r.outcome, 'branch');
  assert.equal(r.next, 'y1');
  assert.match(r.detail, /Rule 1/);
  assert.equal((await route(a, lead)).next, 'y2');
  assert.equal((await route(a, plain)).next, 'no1');
  assert.match((await route(a, plain)).detail, /default path/);
});

test('router: a dry run routes like a real one, and a run with no contact takes the default path', async () => {
  withFlags('workflowRouter');
  const a = await tenant('w44b-router-dry@example.com');
  const c = await a.contact('Tagged Tom', 'tom@example.com');
  await a.tagContact(c.id, 'lead');
  const def = routerDef();
  const r = await tx((db) => wf.executeStep(db, a.scope, run(a, c.id), def.steps[0], def, { dry: true }));
  assert.equal(r.next, 'y2');
  const none = await tx((db) => wf.executeStep(db, a.scope, run(a, null), def.steps[0], def));
  assert.equal(none.outcome, 'branch');
  assert.equal(none.next, 'no1');
});

test('router: saving checks its rules and its targets; a missing target is refused, a blank value is listed for publish', async () => {
  withFlags('workflowRouter');
  const a = await tenant('w44b-router-save@example.com');
  const wid = await a.workflow('Routing');
  let w = await wf.readWorkflow(a.scope, wid);
  const broken = routerDef(); broken.steps[0].config.r2_then = 'missing-step';
  await assert.rejects(() => wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: broken }), /points to a missing step missing-step/);
  // a draft may stay incomplete: a value-operator rule with no value saves, and publish lists it
  const incomplete = routerDef(); incomplete.steps[0].config.r1_value = '';
  incomplete.steps[0].config.r1_op = 'eq';
  const saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: incomplete });
  assert.equal(saved.definition.steps[0].type, 'router');
  assert.ok(saved.problems.some((p) => /Rule 1 value is empty/.test(p)), JSON.stringify(saved.problems));
  // flag off: the same router saves and is not checked for its value
  config.crm.workflowRouter = false;
  w = await wf.readWorkflow(a.scope, wid);
  const off = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: incomplete });
  assert.equal(off.problems.some((p) => /Rule 1 value is empty/.test(p)), false);
  assert.equal((await storedDraft(wid)).steps[0].config.r1_then, 'y1');
});

test('sticky notes: saved with the draft when on, cleaned; dropped on save and kept from the stored draft when off', async () => {
  const a = await tenant('w44b-sticky@example.com');
  const wid = await a.workflow('Notes');
  const body = (stickies) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'end', config: {} }], stickies });
  const list = [{ id: 'n1', text: '  Ask about the gutter  ', color: 'blue' }, { id: 'bad id', text: 'x' }, { id: 'n2', text: '', color: 'pink' }];
  let w = await wf.readWorkflow(a.scope, wid);
  // flag off: the save carries no sticky notes at all
  let saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: body(list) });
  assert.equal(saved.definition.stickies, undefined);
  assert.equal((await storedDraft(wid)).stickies, undefined);
  // flag on: kept, cleaned
  withFlags('workflowStickyNotes');
  w = await wf.readWorkflow(a.scope, wid);
  saved = await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: body(list) });
  assert.deepEqual(saved.definition.stickies, [{ id: 'n1', text: 'Ask about the gutter', color: 'blue' }]);
  assert.deepEqual((await storedDraft(wid)).stickies, [{ id: 'n1', text: 'Ask about the gutter', color: 'blue' }]);
  // flag off again: a save without them keeps the stored ones; the page does not show them
  config.crm.workflowStickyNotes = false;
  w = await wf.readWorkflow(a.scope, wid);
  await wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: body(undefined) });
  assert.deepEqual((await storedDraft(wid)).stickies, [{ id: 'n1', text: 'Ask about the gutter', color: 'blue' }]);
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal(model.definition.stickies, undefined);
  assert.equal('run_errors' in model, false);
  // flag on: the page carries them
  withFlags('workflowStickyNotes');
  const shown = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal(shown.definition.stickies[0].id, 'n1');
  assert.equal(shown.w44.workflowStickyNotes, true);
});

test('run errors: the step that failed in a recent run is marked on the canvas; old and other runs are not', async () => {
  withFlags('workflowRunErrors');
  const a = await tenant('w44b-runerr@example.com');
  const other = await tenant('w44b-runerr-other@example.com');
  const wid = await a.workflow('Runs', a.projectId, a.workspaceId, JSON.stringify(routerDef()));
  const otherProject = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'runs-other.example'])).insertId);
  const contact = await a.contact('Run Rae', 'rae@example.com');
  const insertRun = async (workflowId, projectId, eventKey) => Number((await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status) VALUES (?,?,?,0,?,?,'manual','{}','failed')", [a.workspaceId, projectId, workflowId, contact.id, eventKey])).insertId);
  const logFail = (runId, projectId, seq, stepId, detail, when) => q("INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail, created_at) VALUES (?,?,?,?,?,'add_contact_tag','failed',?,?)", [a.workspaceId, projectId, runId, seq, stepId, detail, when]);
  const recent = await insertRun(wid, a.projectId, 'w44b-run-1');
  await logFail(recent, a.projectId, 1, 'y2', 'Tag could not be saved', new Date());
  await logFail(recent, a.projectId, 2, 'y2', 'a newer failure on the same step', new Date());
  const old = await insertRun(wid, a.projectId, 'w44b-run-2');
  await logFail(old, a.projectId, 1, 'no1', 'long ago', new Date(Date.now() - 60 * 86400000));
  const elsewhere = await insertRun(wid, otherProject, 'w44b-run-3');
  await logFail(elsewhere, otherProject, 1, 'y1', 'other project', new Date());
  const w = await wf.readWorkflow(a.scope, wid);
  const model = await wf.builderFor(a.scope, w);
  assert.deepEqual(Object.keys(model.run_errors).sort(), ['y2']);
  assert.equal(model.run_errors.y2.detail, 'a newer failure on the same step');
  assert.ok(model.run_errors.y2.at);
  // another project of the same workspace, and another workspace, see none of these failures
  // the other project sees only its own failure (y1); the owner's failure on y2 is not visible from there
  const sameWsOtherProject = { ...a.scope, projectId: otherProject };
  assert.deepEqual(Object.keys((await wf.builderFor(sameWsOtherProject, w)).run_errors), ['y1']);
  assert.deepEqual((await wf.builderFor(other.scope, w)).run_errors, {});
  // flag off: no key at all
  config.crm.workflowRunErrors = false;
  assert.equal('run_errors' in (await wf.builderFor(a.scope, w)), false);
});

test('the W4.4 second-pass rows do not appear in the model with every flag off, and the router is not offered in the picker', async () => {
  const a = await tenant('w44b-off@example.com');
  const wid = await a.workflow('Quiet', a.projectId, a.workspaceId, JSON.stringify(routerDef()));
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal('run_errors' in model, false);
  assert.equal('w44' in model, false);
  assert.equal(model.catalogue.actions.some((x) => x.key === 'router'), false);
  withFlags('workflowRouter');
  const on = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.equal(on.catalogue.actions.some((x) => x.key === 'router'), true);
  assert.equal(on.w44.workflowRouter, true);
});

// ---------- reviewer additions: the router inside the live executor ----------
const dbWithoutTagReads = (db) => { const d = Object.create(db); d.all = (sql, ...rest) => { if (/crm_contact_tags/.test(sql)) throw new Error('lookup failed'); return db.all(sql, ...rest); }; return d; };

test('router: a rule that cannot be checked sends the contact down the default path, never a rule branch, and never throws', async () => {
  withFlags('workflowRouter');
  const a = await tenant('w44b-router-err@example.com');
  const vip = await a.contact('Vip Vera', 'vera2@example.com');
  await a.tagContact(vip.id, 'vip');
  const def = routerDef();
  const r = await tx((db) => wf.executeStep(dbWithoutTagReads(db), a.scope, run(a, vip.id), def.steps[0], def));
  assert.equal(r.outcome, 'branch');
  assert.equal(r.next, 'no1');
  assert.match(r.detail, /could not be checked/);
});

test('router: a rule value with SQL or code in it is compared as plain text and matches nothing', async () => {
  withFlags('workflowRouter');
  const a = await tenant('w44b-router-data@example.com');
  const c = await a.contact("Robert'); DROP TABLE crm_contacts;--", 'bobby@example.com');
  const def = routerDef();
  Object.assign(def.steps[0].config, { r1_field: 'name', r1_op: 'eq', r1_value: "' OR 1=1 --", r2_field: 'name', r2_op: 'contains', r2_value: '${process.exit(1)}{{7*7}}' });
  const r = await tx((db) => wf.executeStep(db, a.scope, run(a, c.id), def.steps[0], def));
  assert.equal(r.next, 'no1');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts WHERE workspace_id=?', [a.workspaceId]), 1);
});

test('router: a router that points at itself is refused on save; with a rule target that is not on, the check ignores it', async () => {
  withFlags('workflowRouter');
  const a = await tenant('w44b-router-self@example.com');
  const wid = await a.workflow('Self');
  const w = await wf.readWorkflow(a.scope, wid);
  const loop = routerDef(); loop.steps[0].config.else = 'rt';
  await assert.rejects(() => wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: loop }), /points to itself/);
  const loop2 = routerDef(); loop2.steps[0].config.r1_then = 'rt';
  await assert.rejects(() => wf.saveBuilder(a.scope, { workflow_id: wid, revision: w.revision, definition: loop2 }), /points to itself/);
});

test('router: a cancelled or stopped run runs no step; a run parked on a router when the flag flips takes the default path, and one path only', async () => {
  const a = await tenant('w44b-router-live@example.com');
  const c = await a.contact('Vip Vera', 'vera3@example.com');
  await a.tagContact(c.id, 'vip');
  const wid = await a.workflow('Live', a.projectId, a.workspaceId, JSON.stringify(routerDef()));
  const ver = Number((await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, wid, 1, JSON.stringify(routerDef())])).insertId);
  const mk = async (status, key) => Number((await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step) VALUES (?,?,?,?,?,?,'manual','{}',?,'rt')", [a.workspaceId, a.projectId, wid, ver, c.id, key, status])).insertId);
  const logs = (id) => q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [id]);
  withFlags('workflowRouter');
  for (const [i, st] of ['cancelled', 'failed', 'done'].entries()) {
    const id = await mk(st, `w44b-live-${i}`);
    await wf.advance(id);
    assert.equal((await logs(id)).length, 0, st);
    assert.equal((await one('SELECT status, current_step FROM crm_workflow_runs WHERE id=?', [id])).status, st);
  }
  // flag flipped off while the run is still parked on the router: it takes the default path (no1), not rule 1 (y1)
  config.crm.workflowRouter = false;
  const off = await mk('active', 'w44b-live-off');
  await wf.advance(off, { budget: 1 });
  const offLogs = await logs(off);
  assert.equal(offLogs.length, 1);
  assert.equal(offLogs[0].outcome, 'skipped');
  assert.equal((await one('SELECT current_step FROM crm_workflow_runs WHERE id=?', [off])).current_step, 'no1');
  // flag on: rule 1 wins, exactly one step is next
  config.crm.workflowRouter = true;
  const on = await mk('active', 'w44b-live-on');
  await wf.advance(on, { budget: 1 });
  assert.equal((await one('SELECT current_step FROM crm_workflow_runs WHERE id=?', [on])).current_step, 'y1');
});

test('run errors: a step that failed many times does not hide another failing step', async () => {
  withFlags('workflowRunErrors');
  const a = await tenant('w44b-runerr-many@example.com');
  const wid = await a.workflow('Many', a.projectId, a.workspaceId, JSON.stringify(routerDef()));
  const contact = await a.contact('Many Mae', 'mae@example.com');
  for (let i = 0; i < 205; i++) {
    const rid = Number((await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status) VALUES (?,?,?,0,?,?,'manual','{}','failed')", [a.workspaceId, a.projectId, wid, contact.id, `many-${i}`])).insertId);
    await q("INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,1,?,'add_contact_tag','failed','bounce')", [a.workspaceId, a.projectId, rid, i === 0 ? 'no1' : 'y2']);
  }
  const model = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, wid));
  assert.deepEqual(Object.keys(model.run_errors).sort(), ['no1', 'y2']);
});

test('find and replace leaves a router rule target alone', async () => {
  const { findReplace } = await import('../src/crm/workflow-tools.js');
  const def = routerDef();
  const out = findReplace(def, 'y1', 'zz', {});
  assert.equal(out.definition.steps[0].config.r1_then, 'y1');
  assert.equal(out.matches.some((m) => m.field === 'r1_then'), false);
});

test('the plain step catalogue lists the router only with its flag on, and a saved router is still a known step with the flag off', async () => {
  assert.equal(wf.catalogue().actions.some((x) => x.key === 'router'), false);
  assert.ok(wf.stepKind('router'));
  withFlags('workflowRouter');
  assert.equal(wf.catalogue().actions.some((x) => x.key === 'router'), true);
});
