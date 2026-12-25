// test/crm.w47-lists.test.js — GHL parity W4.7, written before the code. Three rows, each behind its own flag (default off):
//   D-A3-100  a task linked to a company (CRM_TASK_COMPANY): create, filter, tenant checks
//   D-A3-097  contact CSV export with a field picker and export from the ticked rows (CRM_CONTACT_EXPORT_PICK)
//   D-A3-093  bulk run history: filter by status and kind, and a downloadable error log (CRM_BULK_RUN_LOG)
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.w47-lists.test.js. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const crm = await import('../src/crm/store.js');
const tk = await import('../src/crm/tasks-extra.js');
const runs = await import('../src/crm/bulk-runs.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

function setFlags(on) {
  config.crm.taskCompany = on;
  config.crm.contactExportPick = on;
  config.crm.bulkRunLog = on;
}

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS w47') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner-w47-${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w47-${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Riley Pick', email: `riley-${seq}@example.com`, phone: '(859) 555-0101' });
  const other = await crm.createContactTx(scope, { name: 'Other Person', email: `other-${seq}@example.com` });
  return { b, userId, workspaceId, projectId, scope, contact, other };
}
const company = async (t, name, projectId = t.projectId, workspaceId = t.workspaceId) =>
  Number((await q('INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, projectId, name])).insertId);

// ---------- D-A3-100: a task linked to a company ----------
test('task company: flag off ignores company_id, the column stays empty and the Tasks page has no company picker', async () => {
  const t = await workspace();
  const co = await company(t, 'Fixture Property Group');
  const task = await tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'Send the bid', company_id: co });
  assert.equal(task.company_id, null, 'flag off: no company is stored');
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}&add=1`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.doesNotMatch(page.body, /name="company_id"/);
});

test('task company: a company of the same project links; another project or another workspace is refused', async () => {
  setFlags(true);
  const t = await workspace();
  const mine = await company(t, 'Fixture Property Group');
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Sibling', 'sib-w47.example'])).insertId);
  const otherProject = await company(t, 'Sibling Co', sibling);
  const { workspaceId } = await createWorkspaceWithOwner({ plan: 'pro', email: `stranger-w47-${seq}@example.com`, password: 'longenough123', workspaceName: `Stranger ${seq}` });
  const foreign = await company(t, 'Foreign Co', 1, workspaceId);
  const task = await tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'Call the manager', company_id: mine });
  assert.equal(Number(task.company_id), mine);
  await assert.rejects(tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'x', company_id: otherProject }), { statusCode: 400 });
  await assert.rejects(tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'x', company_id: foreign }), { statusCode: 400 });
  const row = (await q('SELECT company_id FROM crm_tasks WHERE id=?', [task.id]))[0];
  assert.equal(Number(row.company_id), mine);
});

test('task company: the list filters by company inside the caller project; update sets and clears it', async () => {
  setFlags(true);
  const t = await workspace();
  const a = await company(t, 'Alpha Co');
  const b2 = await company(t, 'Beta Co');
  const t1 = await tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'One', company_id: a });
  await tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'Two', company_id: b2 });
  await tk.createTaskFull(t.scope, { contact_id: t.contact.id, title: 'Three' });
  const onlyA = await tk.listTasksFull(t.scope, { status: 'all', company_id: a });
  assert.deepEqual(onlyA.map(x => x.title), ['One']);
  assert.equal((await tk.listTasksFull(t.scope, { status: 'all' })).length, 3, 'no company filter lists everything');
  await tk.updateTaskFull(t.scope, { task_id: t1.id, company_id: b2 });
  assert.equal((await tk.listTasksFull(t.scope, { status: 'all', company_id: b2 })).length, 2);
  await tk.updateTaskFull(t.scope, { task_id: t1.id, company_id: '' });
  assert.equal((await tk.listTasksFull(t.scope, { status: 'all', company_id: b2 })).length, 1);
  // another project of the same workspace sees none of it
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Sibling', 'sib2-w47.example'])).insertId);
  assert.deepEqual(await tk.listTasksFull({ ...t.scope, projectId: sibling }, { status: 'all', company_id: a }), []);
});

test('task company: the Tasks page create form has a company picker and a company filter when the flag is on', async () => {
  setFlags(true);
  const t = await workspace();
  const co = await company(t, 'Picker Co');
  const page = await t.b.get(`/crm/tasks?project=${t.projectId}&add=1`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /name="company_id"/);
  assert.match(page.body, new RegExp(`<option value="${co}">Picker Co</option>`));
  const filtered = await t.b.get(`/crm/tasks?project=${t.projectId}&company=${co}`);
  assert.equal(filtered.statusCode, 200);
});

// ---------- D-A3-097: contact CSV with a field picker and the ticked rows ----------
const PICK = (t, extra = '') => `/crm/export/contacts-picked.csv?project=${t.projectId}${extra}`;

test('contact export: flag off means no route (404)', async () => {
  const t = await workspace();
  assert.equal((await t.b.get(PICK(t, `&ids=${t.contact.id}`))).statusCode, 404);
});

test('contact export: the ticked rows only, with the columns picked, in the header order', async () => {
  setFlags(true);
  const t = await workspace();
  const r = await t.b.get(PICK(t, `&ids=${t.contact.id}&cols=name,email`));
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.headers['content-type'], /text\/csv/);
  const lines = r.body.trim().split(/\r?\n/);
  assert.equal(lines[0], 'Name,Email');
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^Riley Pick,riley-\d+@example\.com$/);
  assert.doesNotMatch(r.body, /Other Person/);
});

test('contact export: no ticked rows exports every contact of the project; no columns picked means all of them', async () => {
  setFlags(true);
  const t = await workspace();
  const r = await t.b.get(PICK(t));
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.trim().split(/\r?\n/).length, 3, 'header plus two contacts');
  assert.match(r.body.split(/\r?\n/)[0], /^Name,/);
  assert.match(r.body.split(/\r?\n/)[0], /Phone/);
});

test('selected CSV form requires rows and permitted columns; empty selection never downloads all contacts', async () => {
  setFlags(true);
  const t = await workspace();
  for (const extra of [
    '&selected=1&cols=name',
    '&selected=1&ids=bogus&cols=name',
    `&selected=1&ids=${t.contact.id}`,
    `&selected=1&ids=${t.contact.id}&cols=name&cols=not_a_column`,
  ]) {
    const r = await t.b.get(PICK(t, extra));
    assert.equal(r.statusCode, 400);
    assert.doesNotMatch(r.body, /Riley Pick|Other Person/);
  }
  const ok = await t.b.get(PICK(t, `&selected=1&ids=${t.contact.id}&cols=name&cols=type`));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['cache-control'], 'private, no-store');
  assert.match(ok.body, /^Name,Type\r?\nRiley Pick,/);
  assert.doesNotMatch(ok.body, /Other Person/);
});

test('selected CSV form never widens to another project or bypasses the current filter', async () => {
  setFlags(true);
  const t = await workspace();
  const stranger = await workspace('Stranger');
  const r = await t.b.get(PICK(t, `&selected=1&ids=${stranger.contact.id}&cols=name`));
  assert.equal(r.statusCode, 404);
  const filtered = await t.b.get(PICK(t, `&selected=1&ids=${t.contact.id}&cols=name&search=NO_MATCH_097`));
  assert.equal(filtered.statusCode, 404);
  assert.doesNotMatch(filtered.body, /Riley Pick/);
});

test('contact export: ids from another workspace or another project are ignored', async () => {
  setFlags(true);
  const t = await workspace();
  const stranger = await workspace('Stranger');
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Sibling', 'sib3-w47.example'])).insertId);
  const sibContact = await crm.createContactTx({ ...t.scope, projectId: sibling }, { name: 'Sibling Only', email: `sib-${seq}@example.com` });
  const r = await t.b.get(PICK(t, `&ids=${stranger.contact.id},${sibContact.id},${t.contact.id}&cols=name`));
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Sibling Only/);
  assert.equal(r.body.trim().split(/\r?\n/).length, 2, 'header plus the one contact of this project');
});

test('contact export: a login without jobs.view gets 403 and no rows', async () => {
  setFlags(true);
  const t = await workspace();
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, `books-w47-${seq}@example.com`, await hashPassword('longenough123'), 'member']);
  const role = await team.createRole(t.scope, { name: 'Books only', permissions: ['books.view'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  const res = await b.get(PICK(t, `&ids=${t.contact.id}`));
  assert.equal(res.statusCode, 403);
  assert.doesNotMatch(res.body, /Riley Pick/);
});

// ---------- D-A3-093: bulk run history filters and the error log ----------
test('bulk run history: filters by status and kind; an unknown filter value is ignored', async () => {
  const t = await workspace();
  await runs.logRun({ run: q }, t.scope, { kind: 'contact', op: 'delete', matched: 3, changed: 2, status: 'partial', detail: 'skipped: Riley Pick' });
  await runs.logRun({ run: q }, t.scope, { kind: 'contact', op: 'tag', matched: 2, changed: 2, status: 'done' });
  await runs.logRun({ run: q }, t.scope, { kind: 'company', op: 'delete', matched: 1, changed: 0, status: 'failed', error: 'boom' });
  assert.equal((await runs.listRuns(t.scope)).length, 3);
  assert.deepEqual((await runs.listRuns(t.scope, { status: 'failed' })).map(r => r.op), ['delete']);
  assert.equal((await runs.listRuns(t.scope, { status: 'partial', kind: 'contact' })).length, 1);
  assert.equal((await runs.listRuns(t.scope, { kind: 'company' })).length, 1);
  assert.equal((await runs.listRuns(t.scope, { status: 'drop table' })).length, 3, 'a value outside the list is ignored');
});

test('bulk error log: flag off means no route; flag on lists only the runs that did not finish, for an admin', async () => {
  const t = await workspace();
  await runs.logRun({ run: q }, t.scope, { kind: 'contact', op: 'delete', matched: 3, changed: 2, status: 'partial', detail: 'skipped: Riley Pick' });
  await runs.logRun({ run: q }, t.scope, { kind: 'contact', op: 'tag', matched: 2, changed: 2, status: 'done' });
  await runs.logRun({ run: q }, t.scope, { kind: 'company', op: 'delete', matched: 1, changed: 0, status: 'failed', error: 'boom' });
  const off = await t.b.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`);
  assert.equal(off.statusCode, 404);
  setFlags(true);
  const r = await t.b.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.match(r.headers['content-type'], /text\/csv/);
  const lines = r.body.trim().split(/\r?\n/);
  assert.equal(lines[0], 'When,On,Action,Matched,Changed,Status,By,Error,Detail');
  assert.equal(lines.length, 3, 'the partial and the failed run, not the done one');
  assert.match(r.body, /partial/);
  assert.match(r.body, /boom/);
  assert.doesNotMatch(r.body, /,done,/);
});

test('bulk error log: a run of another workspace never appears, and a member without admin gets 403', async () => {
  setFlags(true);
  const t = await workspace();
  const stranger = await workspace('Other tenant');
  await runs.logRun({ run: q }, stranger.scope, { kind: 'contact', op: 'delete', matched: 1, changed: 0, status: 'failed', error: 'foreign-error' });
  const r = await t.b.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /foreign-error/);
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, `member-w47-${seq}@example.com`, await hashPassword('longenough123'), 'member']);
  const member = createBrowser(app, { cookie: `rh_session=${session(m.insertId, t.workspaceId)}` });
  assert.equal((await member.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`)).statusCode, 403);
});

// ---------- reviewer additions ----------
test('contact export: ticked ids that are all unusable export nothing, not the whole list', async () => {
  setFlags(true);
  const t = await workspace();
  const r = await t.b.get(PICK(t, '&ids=abc,-1,0&cols=name'));
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.trim().split(/\r?\n/).length, 1, 'header only');
  assert.doesNotMatch(r.body, /Riley Pick|Other Person/);
});

test('contact export: a cell that starts like a formula is written as text', async () => {
  setFlags(true);
  const t = await workspace();
  const evil = await crm.createContactTx(t.scope, { name: '=HYPERLINK("http://evil.example","x")', email: `evil-${seq}@example.com` });
  const r = await t.b.get(PICK(t, `&ids=${evil.id}&cols=name,email`));
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /\r?\n"'=HYPERLINK/, 'a leading apostrophe defuses the formula');
  assert.doesNotMatch(r.body, /\r?\n"?=HYPERLINK/);
});

test('contact export: a login limited to its own contacts gets only those, even when it ticks another', async () => {
  setFlags(true);
  const t = await workspace();
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, `own-w47-${seq}@example.com`, await hashPassword('longenough123'), 'member']);
  const role = await team.createRole(t.scope, { name: 'Own only', permissions: ['jobs.view', 'crm.assigned_only'] });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, t.other.id, t.workspaceId, t.projectId]);
  const res = await b.get(PICK(t, `&ids=${t.contact.id},${t.other.id}&cols=name`));
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  assert.match(res.body, /Other Person/);
  assert.doesNotMatch(res.body, /Riley Pick/);
});

test('bulk error log: a run of a sibling project in the same workspace never appears', async () => {
  setFlags(true);
  const t = await workspace();
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Sibling', 'sib4-w47.example'])).insertId);
  await runs.logRun({ run: q }, { ...t.scope, projectId: sibling }, { kind: 'contact', op: 'delete', matched: 1, changed: 0, status: 'failed', error: 'sibling-error' });
  const r = await t.b.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /sibling-error/);
});

test('bulk error log: a note that starts like a formula is written as text', async () => {
  setFlags(true);
  const t = await workspace();
  await runs.logRun({ run: q }, t.scope, { kind: 'contact', op: 'delete', matched: 1, changed: 0, status: 'failed', error: '=cmd|calc' });
  const r = await t.b.get(`/crm/contacts/bulk-error-log.csv?project=${t.projectId}`);
  assert.match(r.body, /'=cmd\|calc/);
  assert.doesNotMatch(r.body, /,=cmd/);
});
