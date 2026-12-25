// test/crm.workflow-w46.pauses.db.test.js - GHL parity W4.6, row D-A3-017 (pause chosen workflows on set dates) against the test
// database (CI). Pure rules: the window (real days, end after start, a year at most, a yearly window inside one year) and the
// cover test (inclusive, and month and day for a yearly pause). Then: flag off has no panel and no key and saves nothing; flag on
// a paused workflow enrolls nobody while the window covers today, another workflow still enrolls, deleting needs the tick, and a
// workflow of another project or workspace cannot be chosen. Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');
const pauses = await import('../src/crm/workflow-pauses.js');
const folders = await import('../src/crm/workflow-folders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowDatePauses = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowDatePauses = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const today = pauses.dayOf();
const shift = (days) => pauses.dayOf(new Date(Date.now() + days * 86400000));

test('D-A3-017 rules: the window is checked, a pause covers its days inclusively, a yearly one by month and day', () => {
  assert.throws(() => pauses.checkWindow('2026-02-30', '2026-03-01', false), (e) => e.statusCode === 400);
  assert.throws(() => pauses.checkWindow('2026-03-10', '2026-03-01', false), (e) => e.statusCode === 400);
  assert.throws(() => pauses.checkWindow('2026-01-01', '2027-06-01', false), (e) => e.statusCode === 400);
  assert.throws(() => pauses.checkWindow('2026-12-20', '2027-01-05', true), (e) => e.statusCode === 400);
  assert.deepEqual(pauses.checkWindow('2026-12-24', '2026-12-26', true), { starts_on: '2026-12-24', ends_on: '2026-12-26', repeat: 1 });
  const once = { starts_on: '2026-07-01', ends_on: '2026-07-03', repeat_yearly: 0 };
  assert.equal(pauses.pauseCovers(once, '2026-07-01'), true);
  assert.equal(pauses.pauseCovers(once, '2026-07-03'), true);
  assert.equal(pauses.pauseCovers(once, '2026-07-04'), false);
  assert.equal(pauses.pauseCovers(once, '2027-07-02'), false);
  const yearly = { starts_on: '2026-12-24', ends_on: '2026-12-26', repeat_yearly: 1 };
  assert.equal(pauses.pauseCovers(yearly, '2030-12-25'), true);
  assert.equal(pauses.pauseCovers(yearly, '2030-12-27'), false);
  assert.match(pauses.dayOf(new Date('2026-11-11T23:30:00Z')), /^2026-11-11$/);
});

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = async (n) => (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [workspaceId, projectId, `Contact ${n}`, `c${n}-${projectId}@example.com`])).insertId;
  const published = async (name, folder = '') => {
    const w = await wf.createWorkflow(scope, { name, folder, definition: { trigger: { type: 'manual', filters: {} }, steps: [{ id: 'tag', type: 'add_contact_tag', config: { tag: 'paused-test' } }] } });
    await wf.publish(scope, { workflow_id: w.id });
    return w.id;
  };
  const runs = async (wid) => Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [wid]))[0].n);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, contact, published, runs, b, page: (extra = '') => b.get(`/crm/workflows?project=${projectId}&tab=admin${extra}`) };
}

test('D-A3-017 flag off: no Date pauses panel, nothing saved, no enrollment changed', async () => {
  const a = await tenant('w46-pause-off@example.com');
  const w = await a.published('Holiday flow');
  const r = await a.page();
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Date pauses|save-pause|delete-pause/);
  await assert.rejects(() => pauses.savePause(a.scope, { name: 'x', starts_on: today, ends_on: today, workflow_ids: [w] }), (e) => e.statusCode === 404);
  assert.equal(pauses.datePausesOn(), false);
  assert.equal(await pauses.pausedFor(null, a.scope, w), null);
  await wf.enrollManual(a.scope, { workflow_id: w, contact_ids: String(await a.contact(1)) });
  assert.equal(await a.runs(w), 1, 'with the flag off a workflow enrolls as before');
});

test('D-A3-017 flag on: a paused workflow enrolls nobody while the window covers today; the others still enroll; the tick is needed to delete', async () => {
  config.crm.workflowDatePauses = true;
  const a = await tenant('w46-pause@example.com');
  const paused = await a.published('Closed days');
  const open = await a.published('Always on');
  const c1 = await a.contact(1);
  const saved = await pauses.savePause(a.scope, { name: 'Closure', starts_on: shift(-1), ends_on: shift(1), repeat: '', workflow_ids: [String(paused)] });
  await wf.enrollManual(a.scope, { workflow_id: paused, contact_ids: String(c1) });
  await wf.enrollManual(a.scope, { workflow_id: open, contact_ids: String(c1) });
  assert.equal(await a.runs(paused), 0, 'no enrollment while paused');
  assert.equal(await a.runs(open), 1, 'a workflow that is not paused enrolls');
  // a window that is over (or not yet started) does not pause
  await pauses.savePause(a.scope, { name: 'Later', starts_on: shift(10), ends_on: shift(12), repeat: '', workflow_ids: [String(open)] });
  assert.equal((await pauses.listPauses(a.scope)).find((p) => p.name === 'Closure').active_now, true);
  assert.equal((await pauses.listPauses(a.scope)).find((p) => p.name === 'Later').active_now, false);
  // the page shows it as paused now
  const r = await a.page();
  assert.match(r.body, /paused now/);
  assert.match(r.body, /Closed days/);
  // delete: a missing tick is refused; with the tick it is gone and the workflow is untouched
  await assert.rejects(() => pauses.deletePause(a.scope, { pause_id: saved.id }), (e) => e.statusCode === 400);
  await pauses.deletePause(a.scope, { pause_id: saved.id, confirm: '1' });
  await wf.enrollManual(a.scope, { workflow_id: paused, contact_ids: String(c1) });
  assert.equal(await a.runs(paused), 1, 'after the pause is deleted the workflow enrolls again');
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_workflows WHERE id=? AND deleted_at IS NULL', [paused]))[0].n), 1);
});

test('D-A3-017: a yearly pause covers the same days each year; another project, another workspace and a restricted folder are not used', async () => {
  config.crm.workflowDatePauses = true;
  const a = await tenant('w46-pause-iso@example.com');
  const b = await tenant('w46-pause-iso-b@example.com');
  const wOpen = await a.published('Open');
  const wSecret = await a.published('Secret', 'Restricted');
  const fid = (await folders.createFolder(a.scope, { name: 'Restricted' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [fid]);
  const bw = await b.published('Other workspace');
  // another workspace's workflow cannot be chosen
  await assert.rejects(() => pauses.savePause(a.scope, { name: 'x', starts_on: today, ends_on: today, workflow_ids: [String(bw)] }), (e) => e.statusCode === 404);
  // another project of this workspace cannot be chosen either
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const wOther = (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,'Elsewhere','live','{}','manual')", [a.workspaceId, p2])).insertId;
  await assert.rejects(() => pauses.savePause(a.scope, { name: 'x', starts_on: today, ends_on: today, workflow_ids: [String(wOther)] }), (e) => e.statusCode === 404);
  // yearly: a window of 2 days on this month and day, and the same days a year later
  const md = today.slice(5);
  const yearly = { name: 'Every year', starts_on: `2026-${md}`, ends_on: `2026-${md}`, repeat: '1', workflow_ids: [String(wOpen)] };
  const y = await pauses.savePause(a.scope, yearly);
  assert.ok(y.id > 0);
  const row = (await pauses.listPauses(a.scope)).find((p) => p.id === y.id);
  assert.equal(row.repeat_yearly, 1);
  assert.equal(pauses.pauseCovers({ starts_on: `2026-${md}`, ends_on: `2026-${md}`, repeat_yearly: 1 }, `2041-${md}`), true);
  // a member who may not open the restricted folder sees the pause with a count, not the name
  await pauses.savePause(a.scope, { name: 'Mixed', starts_on: today, ends_on: today, workflow_ids: [String(wOpen), String(wSecret)] });
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-pause-m@example.com', 'x', 'Member', 'member']);
  const member = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  const mixed = (await pauses.listPauses(member)).find((p) => p.name === 'Mixed');
  assert.deepEqual(mixed.workflows.map((w) => w.name), ['Open']);
  assert.equal(mixed.hidden_count, 1);
  assert.deepEqual((await pauses.pauseOptions(member)).map((w) => w.name), ['Open']);
});

test('D-A3-017: a pause on a workflow in a folder the person cannot edit is refused, not listed; with edit rights it works', async () => {
  config.crm.workflowDatePauses = true;
  const a = await tenant('w46-pause-acl@example.com');
  const wOpen = await a.published('Open flow');
  const wSecret = await a.published('Locked flow', 'Locked');
  const fid = (await folders.createFolder(a.scope, { name: 'Locked' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [fid]);
  const owned = await pauses.savePause(a.scope, { name: 'Owner pause', starts_on: today, ends_on: today, workflow_ids: [String(wSecret), String(wOpen)] });
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-pause-nomember@example.com', 'x', 'No access', 'member']);
  const noAccess = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  // create: covering a workflow in the locked folder is "not found"
  await assert.rejects(() => pauses.savePause(noAccess, { name: 'Sneaky', starts_on: today, ends_on: today, workflow_ids: [String(wSecret)] }), (e) => e.statusCode === 404);
  // delete: refused, and the pause stays
  await assert.rejects(() => pauses.deletePause(noAccess, { pause_id: owned.id, confirm: '1' }), (e) => e.statusCode === 404);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_pauses WHERE id=?', [owned.id]))[0].n), 1);
  // read: the list shows neither the name nor the id of the locked workflow
  const list = await pauses.listPauses(noAccess);
  const mine = list.find((p) => p.id === owned.id);
  assert.deepEqual(mine.workflows.map((w) => w.name), ['Open flow']);
  assert.equal(JSON.stringify(list).includes('Locked flow'), false);
  assert.equal(JSON.stringify(list).includes(`"id":${wSecret}`), false);
  assert.equal((await pauses.pauseOptions(noAccess)).some((w) => w.id === wSecret), false);
  // with edit rights on the folder the same person can create and delete
  const withEdit = { ...noAccess };
  await q('INSERT INTO crm_workflow_folder_members (workspace_id, project_id, folder_id, user_id, can_edit) VALUES (?,?,?,?,1)', [a.workspaceId, a.projectId, fid, m.insertId]);
  const made = await pauses.savePause(withEdit, { name: 'Allowed', starts_on: today, ends_on: today, workflow_ids: [String(wSecret)] });
  assert.ok(made.id > 0);
  await pauses.deletePause(withEdit, { pause_id: owned.id, confirm: '1' });
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_pauses WHERE id=?', [owned.id]))[0].n), 0);
});

// ---- review fixes (PR #459 round 2) ----
test('D-A3-017 review: a viewer and a read-only API key cannot create or delete a pause; the page says what a pause does', async () => {
  config.crm.workflowDatePauses = true;
  const a = await tenant('w46-pause-roles@example.com');
  const w = await a.published('Role flow');
  const saved = await pauses.savePause(a.scope, { name: 'Owner closure', starts_on: today, ends_on: today, workflow_ids: [String(w)] });
  const v = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-pause-viewer@example.com', 'x', 'Viewer', 'viewer']);
  const vb = createBrowser(app, { cookie: `rh_session=${session(v.insertId, a.workspaceId)}` });
  const before = Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_pauses WHERE project_id=?', [a.projectId]))[0].n);
  const r1 = await vb.request({ method: 'POST', url: `/crm/workflows?project=${a.projectId}`, payload: { action: 'save-pause', name: 'Viewer closure', starts_on: today, ends_on: today, workflow_ids: String(w) } });
  assert.ok(r1.statusCode >= 400, `viewer save-pause refused, got ${r1.statusCode}`);
  const r2 = await vb.request({ method: 'POST', url: `/crm/workflows?project=${a.projectId}`, payload: { action: 'delete-pause', pause_id: String(saved.id), confirm: '1' } });
  assert.ok(r2.statusCode >= 400, `viewer delete-pause refused, got ${r2.statusCode}`);
  // a read-only API key of the owner
  const key = (await (await import('../src/api/keys.js')).createKey({ workspaceId: a.workspaceId, userId: a.userId, name: 'read only', scopes: ['read'] })).raw;
  const kb = createBrowser(app, {});
  const r3 = await kb.request({ method: 'POST', url: `/crm/workflows?project=${a.projectId}`, headers: { authorization: `Bearer ${key}` }, payload: { action: 'save-pause', name: 'Key closure', starts_on: today, ends_on: today, workflow_ids: String(w) } });
  assert.ok(r3.statusCode >= 400, `read-only key save-pause refused, got ${r3.statusCode}`);
  const r4 = await kb.request({ method: 'POST', url: `/crm/workflows?project=${a.projectId}`, headers: { authorization: `Bearer ${key}` }, payload: { action: 'delete-pause', pause_id: String(saved.id), confirm: '1' } });
  assert.ok(r4.statusCode >= 400, `read-only key delete-pause refused, got ${r4.statusCode}`);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_workflow_pauses WHERE project_id=?', [a.projectId]))[0].n), before, 'nothing created or deleted by the refused calls');
  // the owner's page carries the plain sentence
  const page = await a.page();
  assert.match(page.body, /A pause blocks new enrolments only: contacts already inside a workflow carry on\./);
});

test('D-A3-017 review: a pause check that cannot be read fails open: the workflow enrolls, the error code is logged', async () => {
  config.crm.workflowDatePauses = true;
  const logged = [];
  const orig = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const broken = { all: async () => { const e = new Error('lost connection'); e.code = 'ER_TEST_FAIL'; throw e; } };
    const out = await pauses.pausedFor(broken, { workspaceId: 1, projectId: 1 }, 42);
    assert.equal(out, null, 'a failed read does not pause the workflow');
    assert.equal(logged.length, 1);
    assert.match(logged[0], /ER_TEST_FAIL/);
    assert.match(logged[0], /workflow 42/);
  } finally { console.error = orig; }
});
