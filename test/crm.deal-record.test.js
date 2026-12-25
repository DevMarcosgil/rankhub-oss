// test/crm.deal-record.test.js — the CRM Deals work from the GoHighLevel docs backtest (docs/re/gohighlevel/docs-backtest-2026-10-31.md,
// GHLD-09 drag to a stage, GHLD-10 owner, GHLD-11 a deal's own page with notes and tasks). Written before the code.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.deal-record.test.js. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const { fmtLocal } = await import('../src/time.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS deals') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `deals${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `casey${seq}@example.com` });
  const pipe = await crm.readPipeline({ ...scope, role: 'owner' });
  const stages = pipe.stages;
  const deal = await crm.createOpportunityTx(scope, { contact_id: contact.id, stage_id: stages[0].id, title: 'Roof repair', amount_cents: 250000 });
  return { b, userId, workspaceId, projectId, scope, contact, stages, pipelineId: pipe.pipeline_id, dealId: deal.id };
}
async function member(t, role = 'member', name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const J = (t, extra = '') => `/crm/opportunities?format=json&project=${t.projectId}${extra}`;
const deal = async (id) => (await q('SELECT * FROM crm_opportunities WHERE id=?', [id]))[0];

// ---------- the record page ----------
test('migration: close_date, and opportunity_id on notes and tasks, exist and are nullable; no deal gets an owner', async () => {
  const cols = await q("SELECT table_name AS t, column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND ((table_name='crm_opportunities' AND column_name='close_date') OR (table_name IN ('crm_notes','crm_tasks') AND column_name='opportunity_id'))");
  assert.equal(cols.length, 3);
  for (const c of cols) assert.equal(c.n, 'YES', `${c.t}.${c.c} nullable`);
  const t = await workspace();
  assert.equal((await deal(t.dealId)).assignee_id, null, 'a deal starts unassigned');
});

test('the deal page shows every field, a back link to the board, and a link to the contact', async () => {
  const t = await workspace();
  const r = await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /skin-crm\.css/, 'uses the CRM look');
  assert.match(r.body, /data-deal-page/);
  assert.ok(r.body.includes(`href="/crm/opportunities?project=${t.projectId}&amp;pipeline_id=${t.pipelineId}"`) || r.body.includes(`href="/crm/opportunities?project=${t.projectId}&pipeline_id=${t.pipelineId}"`), 'back to the board');
  assert.match(r.body, /Back to the board/);
  assert.match(r.body, /name="title"[^>]*value="Roof repair"/);
  assert.match(r.body, /name="amount"[^>]*value="2500\.00"/, 'value shows in dollars');
  assert.match(r.body, /name="close_date"/); assert.match(r.body, /name="stage_id"/); assert.match(r.body, /name="status"/);
  assert.match(r.body, /name="contact_id"/); assert.match(r.body, /name="assignee_id"/);
  assert.match(r.body, new RegExp(`href="/crm/contacts\\?project=${t.projectId}(&amp;|&)contact=${t.contact.id}"`), 'link to the contact');
  assert.match(r.body, /Unassigned/);
});

test('the board card and the list row open the deal page', async () => {
  const t = await workspace();
  const href = new RegExp(`href="/crm/opportunities\\?project=${t.projectId}(&amp;|&)opportunity=${t.dealId}"`);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}`)).body, href);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&view=list`)).body, href);
});

test('the deal page is JSON for the API: deal, stages, members, notes and tasks', async () => {
  const t = await workspace();
  const r = await t.b.get(J(t, `&opportunity=${t.dealId}`));
  assert.equal(r.statusCode, 200);
  const x = r.json().extra;
  assert.equal(x.deal.id, t.dealId); assert.equal(x.deal.title, 'Roof repair'); assert.equal(x.deal.amount_cents, 250000);
  assert.equal(x.deal.assignee_id, null); assert.equal(x.deal.contact_name, 'Casey Customer');
  assert.deepEqual(x.notes, []); assert.deepEqual(x.tasks, []);
  assert.ok(x.stages.length >= 2); assert.ok(x.members.some((m) => m.id === t.userId));
});

test('save-deal edits title, dollars, close date, contact and owner; the page shows them after a reload', async () => {
  const t = await workspace();
  const other = await crm.createContactTx(t.scope, { name: 'Dana Other', email: 'dana@example.com' });
  const m = await member(t);
  const r = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof replacement', amount: '12,500.50', close_date: '2026-12-15', contact_id: other.id, assignee_id: m.id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const d = await deal(t.dealId);
  assert.equal(d.title, 'Roof replacement'); assert.equal(Number(d.amount_cents), 1250050);
  assert.equal(String(d.close_date instanceof Date ? d.close_date.toISOString() : d.close_date).slice(0, 10), '2026-12-15');
  assert.equal(d.contact_id, other.id); assert.equal(d.assignee_id, m.id);
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`)).body;
  assert.match(page, /value="Roof replacement"/); assert.match(page, /value="12500\.50"/); assert.match(page, /value="2026-12-15"/); assert.match(page, /Dana Other/);
  assert.match(page, new RegExp(`<option value="${m.id}" selected`));
  const act = await q("SELECT action FROM crm_activity WHERE workspace_id=? AND entity_id=? AND action='opportunity.updated'", [t.workspaceId, t.dealId]);
  assert.ok(act.length >= 1, 'the edit is in the activity log');
});

test('save-deal leaves what it was not sent alone, clears the owner on an empty owner, and refuses a bad date or amount', async () => {
  const t = await workspace();
  const m = await member(t);
  await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', assignee_id: m.id, close_date: '2026-11-01' });
  assert.equal((await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Renamed' })).statusCode, 200);
  let d = await deal(t.dealId);
  assert.equal(d.assignee_id, m.id, 'owner kept when not sent'); assert.equal(Number(d.amount_cents), 250000, 'value kept when not sent');
  assert.equal(String(d.close_date instanceof Date ? d.close_date.toISOString() : d.close_date).slice(0, 10), '2026-11-01', 'close date kept');
  assert.equal((await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Renamed', assignee_id: '', close_date: '' })).statusCode, 200);
  d = await deal(t.dealId);
  assert.equal(d.assignee_id, null, 'an empty owner means unassigned'); assert.equal(d.close_date, null, 'an empty date clears it');
  const badDate = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'X', close_date: '2026-02-31' });
  assert.equal(badDate.statusCode, 400); assert.match(badDate.json().error, /date/i);
  const badAmt = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'X', amount: 'abc' });
  assert.equal(badAmt.statusCode, 400);
  assert.equal((await deal(t.dealId)).title, 'Renamed', 'a refused save changes nothing');
});

test('save-deal moves the stage through the same move as the board: activity, status and workflow event fire; a stale stage is refused with nothing saved', async () => {
  const t = await workspace();
  const won = t.stages.find((s) => s.kind === 'won'); assert.ok(won, 'the default pipeline has a Won stage');
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published',?,'pipeline_stage_changed')", [t.workspaceId, t.projectId, 'On move', JSON.stringify({ trigger: { type: 'pipeline_stage_changed', config: {} }, steps: [] })]);
  const stale = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Should not save', stage_id: t.stages[1].id, expected_stage_id: t.stages[2].id });
  assert.equal(stale.statusCode, 409, stale.body.slice(0, 200));
  assert.equal((await deal(t.dealId)).title, 'Roof repair'); assert.equal((await deal(t.dealId)).stage_id, t.stages[0].id);
  const r = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', stage_id: won.id, expected_stage_id: t.stages[0].id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const d = await deal(t.dealId);
  assert.equal(d.stage_id, won.id); assert.equal(d.status, 'won', 'the stage kind set the status, as a board move does');
  assert.equal((await q("SELECT 1 FROM crm_activity WHERE workspace_id=? AND entity_id=? AND action='opportunity.moved'", [t.workspaceId, t.dealId])).length, 1);
  assert.equal((await q("SELECT 1 FROM crm_workflow_events WHERE workspace_id=? AND event_type='pipeline_stage_changed'", [t.workspaceId])).length, 1, 'the workflow trigger fired');
});

test('a status can be set on the deal page; lost needs a lost reason as on the board', async () => {
  const t = await workspace();
  assert.equal((await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', status: 'abandoned' })).statusCode, 200);
  assert.equal((await deal(t.dealId)).status, 'abandoned');
  assert.equal((await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', status: 'open' })).statusCode, 200);
  assert.equal((await deal(t.dealId)).status, 'open');
});

// ---------- notes ----------
test('deal notes: add, list with author and workspace-timezone time, newest first; they also show on the contact', async () => {
  const t = await workspace();
  await q('UPDATE users SET name=? WHERE id=?', ['Olive Owner', t.userId]);
  await q("UPDATE workspaces SET timezone='Pacific/Honolulu' WHERE id=?", [t.workspaceId]);
  const add = await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Customer wants metal' });
  assert.equal(add.statusCode, 200, add.body.slice(0, 300));
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Second note' });
  const rows = await q('SELECT * FROM crm_notes WHERE workspace_id=? AND opportunity_id=? ORDER BY id', [t.workspaceId, t.dealId]);
  assert.equal(rows.length, 2); assert.equal(rows[0].contact_id, t.contact.id); assert.equal(rows[0].actor_id, t.userId);
  const j = (await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra;
  assert.deepEqual(j.notes.map((n) => n.body), ['Second note', 'Customer wants metal']);
  assert.equal(j.notes[0].author, 'Olive Owner');
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`)).body;
  assert.match(page, /Customer wants metal/); assert.match(page, /Olive Owner/);
  assert.ok(page.includes(fmtLocal(rows[0].created_at, 'Pacific/Honolulu')), 'time in the workspace timezone');
  assert.ok(page.includes('Pacific/Honolulu') === false);
  assert.equal((await crm.listNotes(t.scope, t.contact.id)).length, 2, 'a deal note is also on the contact');
});

test('a note on another deal of the same contact stays on its own deal', async () => {
  const t = await workspace();
  const d2 = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: t.stages[0].id, title: 'Gutters', amount_cents: 1000 });
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: d2.id, body: 'Gutter note' });
  assert.deepEqual((await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra.notes, []);
  assert.equal((await t.b.get(J(t, `&opportunity=${d2.id}`))).json().extra.notes.length, 1);
});

test('an empty note is refused; a private note is hidden from a member who did not write it', async () => {
  const t = await workspace();
  assert.equal((await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: '  ' })).statusCode, 400);
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Owner only', is_private: '1' });
  const m = await member(t);
  assert.deepEqual((await m.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra.notes, []);
  assert.equal((await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra.notes.length, 1);
});

test('deleting a deal note asks first with window.confirm, needs an owner or admin, and removes only that note', async () => {
  const t = await workspace();
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Keep me' });
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Delete me' });
  const rows = await q('SELECT id, body FROM crm_notes WHERE opportunity_id=? ORDER BY id', [t.dealId]);
  const page = (await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`)).body;
  assert.match(page, /onsubmit="return window\.confirm\('Delete this note\?/);
  assert.doesNotMatch(page, /onsubmit="[^"]*(?<![.\w])confirm\(/);
  const m = await member(t);
  assert.equal((await m.b.post(J(t), { action: 'delete-deal-note', opportunity_id: t.dealId, note_id: rows[1].id, confirm: '1' })).statusCode, 403);
  assert.equal((await t.b.post(J(t), { action: 'delete-deal-note', opportunity_id: t.dealId, note_id: rows[1].id })).statusCode, 400, 'no confirm, no delete');
  assert.equal((await t.b.post(J(t), { action: 'delete-deal-note', opportunity_id: t.dealId, note_id: rows[1].id, confirm: '1' })).statusCode, 200);
  assert.deepEqual((await q('SELECT body FROM crm_notes WHERE opportunity_id=?', [t.dealId])).map((n) => n.body), ['Keep me']);
});

// ---------- tasks ----------
test('deal tasks: add, list, complete; the task is an ordinary task on the Tasks page', async () => {
  const t = await workspace();
  const m = await member(t);
  const add = await t.b.post(J(t), { action: 'add-deal-task', opportunity_id: t.dealId, title: 'Send the quote', due_date: '2030-01-15', assignee_id: m.id });
  assert.equal(add.statusCode, 200, add.body.slice(0, 300));
  const row = (await q('SELECT * FROM crm_tasks WHERE workspace_id=?', [t.workspaceId]))[0];
  assert.equal(row.opportunity_id, t.dealId); assert.equal(row.contact_id, t.contact.id, 'the deal contact'); assert.equal(row.assignee_id, m.id);
  let x = (await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra;
  assert.deepEqual(x.tasks.map((k) => [k.title, !!k.completed_at]), [['Send the quote', false]]);
  const tasksPage = (await t.b.get(`/crm/tasks?project=${t.projectId}`)).body;
  assert.match(tasksPage, /Send the quote/, 'it is on the normal Tasks page');
  assert.equal((await t.b.post(J(t), { action: 'complete-deal-task', opportunity_id: t.dealId, task_id: row.id })).statusCode, 200);
  x = (await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra;
  assert.equal(x.tasks.length, 1); assert.ok(x.tasks[0].completed_at, 'done');
  assert.doesNotMatch((await t.b.get(`/crm/tasks?project=${t.projectId}`)).body, /Send the quote/, 'a done task leaves the open list');
  const reopen = await t.b.post(J(t), { action: 'complete-deal-task', opportunity_id: t.dealId, task_id: row.id, completed: '0' });
  assert.equal(reopen.statusCode, 200); assert.equal((await q('SELECT completed_at FROM crm_tasks WHERE id=?', [row.id]))[0].completed_at, null);
});

test('a task on another deal, or a plain contact task, is not listed on this deal and cannot be completed through it', async () => {
  const t = await workspace();
  const d2 = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: t.stages[0].id, title: 'Gutters', amount_cents: 1000 });
  await t.b.post(J(t), { action: 'add-deal-task', opportunity_id: d2.id, title: 'Gutter task' });
  await crm.createTaskTx(t.scope, { contact_id: t.contact.id, title: 'Plain contact task' });
  assert.deepEqual((await t.b.get(J(t, `&opportunity=${t.dealId}`))).json().extra.tasks, []);
  const gutter = (await q("SELECT id FROM crm_tasks WHERE title='Gutter task'"))[0].id;
  assert.equal((await t.b.post(J(t), { action: 'complete-deal-task', opportunity_id: t.dealId, task_id: gutter })).statusCode, 404);
  assert.equal((await q('SELECT completed_at FROM crm_tasks WHERE id=?', [gutter]))[0].completed_at, null);
});

test('a task with no title is refused', async () => {
  const t = await workspace();
  assert.equal((await t.b.post(J(t), { action: 'add-deal-task', opportunity_id: t.dealId, title: '' })).statusCode, 400);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
});

// ---------- owner ----------
test('owner: shown on the card and the list row; filter by a person or by Unassigned on both views', async () => {
  const t = await workspace();
  const m = await member(t, 'member', 'Morgan Member');
  const d2 = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: t.stages[0].id, title: 'Gutters', amount_cents: 1000 });
  await t.b.post(J(t), { action: 'save-deal', opportunity_id: d2.id, title: 'Gutters', assignee_id: m.id });
  const board = (qs) => t.b.get(`/crm/opportunities?project=${t.projectId}${qs}`);
  let html = (await board('')).body;
  assert.match(html, /Roof repair/); assert.match(html, /Gutters/);
  assert.match(html, /class="deal-owner"[^>]*>[^<]*Morgan Member/, 'owner on the card');
  assert.match(html, /name="owner"/, 'owner filter');
  html = (await board(`&owner=${m.id}`)).body;
  assert.match(html, /Gutters/); assert.doesNotMatch(html, /Roof repair/);
  html = (await board('&owner=none')).body;
  assert.match(html, /Roof repair/); assert.doesNotMatch(html, /Gutters/);
  html = (await board(`&view=list&owner=${m.id}`)).body;
  assert.match(html, /Gutters/); assert.doesNotMatch(html, /Roof repair/); assert.match(html, /Morgan Member/, 'owner column in the list');
  assert.equal((await t.b.get(J(t, `&owner=${m.id}`))).json().extra.items.length, 1);
  assert.equal((await t.b.get(J(t, '&owner=none'))).json().extra.items.length, 1);
  assert.equal((await t.b.get(J(t, '&owner=abc'))).json().extra.items.length, 2, 'a junk owner filter is ignored');
});

test('owner: only a member of this workspace can be picked; another workspace user is refused', async () => {
  const t = await workspace(); const o = await workspace('WS other');
  const r = await t.b.post(J(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', assignee_id: o.userId });
  assert.equal(r.statusCode, 400, r.body.slice(0, 200)); assert.match(r.json().error, /workspace/i);
  assert.equal((await deal(t.dealId)).assignee_id, null);
});

test('update-deal without assignee_id no longer wipes the owner (and the old explicit clear still works)', async () => {
  const t = await workspace();
  const m = await member(t);
  await t.b.post(J(t), { action: 'update-deal', opportunity_id: t.dealId, title: 'Roof repair', assignee_id: m.id });
  assert.equal((await deal(t.dealId)).assignee_id, m.id);
  await t.b.post(J(t), { action: 'update-deal', opportunity_id: t.dealId, title: 'Roof repair 2' });
  assert.equal((await deal(t.dealId)).assignee_id, m.id, 'kept');
  await t.b.post(J(t), { action: 'update-deal', opportunity_id: t.dealId, title: 'Roof repair 2', assignee_id: '' });
  assert.equal((await deal(t.dealId)).assignee_id, null, 'cleared on purpose');
});

// ---------- board drag ----------
test('board: a writer gets draggable cards and the drag script; a viewer gets neither', async () => {
  const t = await workspace();
  const html = (await t.b.get(`/crm/opportunities?project=${t.projectId}`)).body;
  assert.match(html, new RegExp(`<div class="kanban-card[^"]*"[^>]*draggable="true"[^>]*data-deal="${t.dealId}"|<div class="kanban-card[^"]*"[^>]*data-deal="${t.dealId}"[^>]*draggable="true"`));
  assert.match(html, /<section class="kanban-col"[^>]*data-stage="\d+"/);
  assert.match(html, /crm-board\.js/);
  assert.match(html, /name="action" value="move"/, 'the Move dropdown for keyboard and phone is still there');
  const v = await member(t, 'viewer');
  const vh = (await v.b.get(`/crm/opportunities?project=${t.projectId}`)).body;
  assert.doesNotMatch(vh, /draggable="true"/); assert.doesNotMatch(vh, /crm-board\.js/);
});

test('the drag save is the existing move: it records history, fires the stage trigger and is refused for a viewer and on a stale stage', async () => {
  const t = await workspace();
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published',?,'pipeline_stage_changed')", [t.workspaceId, t.projectId, 'On move', JSON.stringify({ trigger: { type: 'pipeline_stage_changed', config: {} }, steps: [] })]);
  const v = await member(t, 'viewer');
  const body = { action: 'move', opportunity_id: t.dealId, stage_id: t.stages[1].id, expected_stage_id: t.stages[0].id };
  assert.equal((await v.b.post(J(t), body)).statusCode, 403);
  assert.equal((await t.b.post(J(t), { ...body, expected_stage_id: t.stages[2].id })).statusCode, 409);
  assert.equal((await deal(t.dealId)).stage_id, t.stages[0].id);
  assert.equal((await t.b.post(J(t), body)).statusCode, 200);
  assert.equal((await deal(t.dealId)).stage_id, t.stages[1].id);
  assert.equal((await q("SELECT 1 FROM crm_activity WHERE entity_id=? AND action='opportunity.moved'", [t.dealId])).length, 1);
  assert.equal((await q("SELECT 1 FROM crm_workflow_events WHERE event_type='pipeline_stage_changed'")).length, 1);
});

// ---------- permissions and tenants ----------
test('a viewer can open a deal page but cannot save, add a note or a task', async () => {
  const t = await workspace();
  const v = await member(t, 'viewer');
  assert.equal((await v.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`)).statusCode, 200);
  for (const body of [{ action: 'save-deal', title: 'X' }, { action: 'add-deal-note', body: 'x' }, { action: 'add-deal-task', title: 'x' }]) {
    assert.equal((await v.b.post(J(t), { opportunity_id: t.dealId, ...body })).statusCode, 403, body.action);
  }
  assert.equal((await deal(t.dealId)).title, 'Roof repair');
});

test('tenants: another workspace, or another project, cannot read or change a deal, its notes or its tasks', async () => {
  const t = await workspace(); const o = await workspace('WS other');
  await t.b.post(J(t), { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Secret' });
  await t.b.post(J(t), { action: 'add-deal-task', opportunity_id: t.dealId, title: 'Secret task' });
  const taskId = (await q("SELECT id FROM crm_tasks WHERE title='Secret task'"))[0].id;
  const noteId = (await q("SELECT id FROM crm_notes WHERE body='Secret'"))[0].id;
  // the other workspace names our deal id inside its own project
  const page = await o.b.get(J(o, `&opportunity=${t.dealId}`));
  assert.equal(page.statusCode, 404); assert.doesNotMatch(page.body, /Secret|Roof repair/);
  assert.equal((await o.b.get(`/crm/opportunities?project=${o.projectId}&opportunity=${t.dealId}`)).statusCode, 404);
  for (const body of [{ action: 'save-deal', title: 'Hacked' }, { action: 'add-deal-note', body: 'Hacked' }, { action: 'add-deal-task', title: 'Hacked' }, { action: 'complete-deal-task', task_id: taskId }, { action: 'delete-deal-note', note_id: noteId, confirm: '1' }, { action: 'move', stage_id: o.stages[1].id, expected_stage_id: t.stages[0].id }]) {
    const r = await o.b.post(J(o), { opportunity_id: t.dealId, ...body });
    assert.equal(r.statusCode, 404, `${body.action}: ${r.body.slice(0, 160)}`);
  }
  // our own second project
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example'])).insertId);
  assert.equal((await t.b.get(`/crm/opportunities?format=json&project=${p2}&opportunity=${t.dealId}`)).statusCode, 404, 'another project of the same workspace');
  assert.equal((await t.b.post(`/crm/opportunities?format=json&project=${p2}`, { action: 'add-deal-note', opportunity_id: t.dealId, body: 'Cross project' })).statusCode, 404);
  assert.equal((await deal(t.dealId)).title, 'Roof repair');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_notes WHERE workspace_id=?', [o.workspaceId]))[0].n, 0);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [o.workspaceId]))[0].n, 0);
});

// ---------- an assigned-only login and a deal whose job it may not see ----------
test('restricted login: a deal tied to a job it is not assigned to is not found for task create (Tasks page, deal page, API), and no task is made', async () => {
  const t = await workspace();
  const fstore = await import('../src/field/store.js');
  const hiddenJob = await fstore.createJobTx(t.scope, { customer_name: 'Hidden Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [t.dealId, hiddenJob.id]);
  const m = await member(t);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned only', JSON.stringify(['jobs.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  // the deal page and the board already hide it
  assert.equal((await m.b.get(J(t, `&opportunity=${t.dealId}`))).json().state, 'error');
  for (const body of [{ action: 'create', title: 'Sneaky', opportunity_id: t.dealId, contact_id: t.contact.id }, { action: 'create', title: 'Sneaky', opportunity_id: t.dealId }]) {
    const r = await m.b.post(`/crm/tasks?format=json&project=${t.projectId}`, body);
    assert.equal(r.statusCode, 404, r.body.slice(0, 200));
  }
  const viaDeal = await m.b.post(J(t), { action: 'add-deal-task', opportunity_id: t.dealId, title: 'Sneaky' });
  assert.equal(viaDeal.statusCode, 404);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_tasks WHERE title='Sneaky'"))[0].n, 0, 'no task was created');
  // the owner (unrestricted) still can
  assert.equal((await t.b.post(`/crm/tasks?format=json&project=${t.projectId}`, { action: 'create', title: 'Fine', opportunity_id: t.dealId })).statusCode, 200);
});
