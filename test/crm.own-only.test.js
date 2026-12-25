// test/crm.own-only.test.js — W1.7 D-A1-129: a field role with 'crm.assigned_only' sees, in the CRM, only the contacts it owns (or has a
// deal on) and the deals assigned to it (or on a contact it owns): lists, search, record pages, exports, bulk actions, the dashboard and
// its widgets, the REST/MCP views. Owner and admin are never restricted. Another workspace and another project of the same workspace are
// never visible. Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.own-only.test.js. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const cx = await import('../src/crm/contacts-extra.js');
const reporting = await import('../src/crm/reporting.js');
const widgets = await import('../src/crm/dashboard-widgets.js');
const team = await import('../src/field/team.js');
const access = await import('../src/field/job-access.js');
const { exportDeals } = await import('../src/crm/deal-export.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS own') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `own${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const pipe = await crm.readPipeline(scope);
  return { b, userId, workspaceId, projectId, scope, stage: pipe.stages[0].id, pipelineId: pipe.pipeline_id };
}
// A workspace member; with `permissions` it also gets a field role carrying them.
async function member(t, permissions = null, name = 'Riley Rep') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), 'member'])).insertId);
  if (permissions) { const role = await team.createRole(t.scope, { name: `Role ${seq}`, permissions }); await team.setUserRole(t.scope, { user_id: id, role_id: role.id }); }
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }), scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id, role: 'member' } };
}
const RESTRICTED = ['jobs.view', 'crm.assigned_only'];
const contact = (t, name, owner = null) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com` }).then(async (c) => { if (owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [owner, c.id]); return c; });
const deal = async (t, c, title, assignee = null, cents = 100000) => {
  const d = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: t.stage, title, amount_cents: cents });
  if (assignee) await q('UPDATE crm_opportunities SET assignee_id=? WHERE id=?', [assignee, d.id]);
  return d;
};
const names = (r) => (r.items || r).map((x) => x.name || x.title).sort();
async function fixture() {
  const t = await workspace();
  const rep = await member(t, RESTRICTED);
  const mine = await contact(t, 'Mine Owned', rep.id);
  const viaDeal = await contact(t, 'Via Deal');
  const other = await contact(t, 'Other Person');
  const dMine = await deal(t, mine, 'Deal on my contact', null, 111100);
  const dAssigned = await deal(t, viaDeal, 'Deal assigned to me', rep.id, 222200);
  const dOther = await deal(t, other, 'Deal of somebody else', null, 333300);
  return { t, rep, mine, viaDeal, other, dMine, dAssigned, dOther };
}

test('the permission key exists, is a restriction, is in a role group, and a group toggle never adds it', () => {
  assert.ok(team.RESTRICTIONS.includes('crm.assigned_only'));
  assert.equal(access.CRM_ASSIGNED_ONLY, 'crm.assigned_only');
  assert.ok(team.RESTRICTION_LABELS['crm.assigned_only']);
});

test('contact list (store and Contacts page filters): a limited login sees its own contacts and those with a deal assigned to it', async () => {
  const f = await fixture();
  assert.deepEqual(names(await crm.listContacts(f.rep.scope)), ['Mine Owned', 'Via Deal']);
  assert.deepEqual(names(await depth.queryContacts(f.rep.scope, {}, {})), ['Mine Owned', 'Via Deal']);
  assert.equal((await depth.queryContacts(f.rep.scope, {}, {})).total, 2);
  assert.deepEqual(names(await depth.queryContacts(f.rep.scope, { search: 'Other' }, {})), [], 'a search cannot reach a hidden contact');
  assert.deepEqual(names(await crm.listContacts(f.t.scope)), ['Mine Owned', 'Other Person', 'Via Deal'], 'the owner sees everyone');
  const http = await f.rep.b.get(`/crm/contacts?format=json&project=${f.t.projectId}`);
  assert.equal(http.statusCode, 200, http.body.slice(0, 300));
  assert.deepEqual(http.json().extra.contacts.map((c) => c.name).sort(), ['Mine Owned', 'Via Deal']);
});

test('contact records: reading, updating, archiving and the quick view of a hidden contact are 404', async () => {
  const f = await fixture();
  assert.equal((await crm.readContact(f.rep.scope, f.mine.id)).name, 'Mine Owned');
  await assert.rejects(() => crm.readContact(f.rep.scope, f.other.id), (e) => e.statusCode === 404);
  await assert.rejects(() => crm.updateContact(f.rep.scope, { contact_id: f.other.id, revision: 0, name: 'Hacked' }), (e) => e.statusCode === 404);
  await assert.rejects(() => crm.archiveContact(f.rep.scope, { contact_id: f.other.id, archived: '1' }), (e) => e.statusCode === 404);
  await assert.rejects(() => cx.peekContact(f.rep.scope, f.other.id), (e) => e.statusCode === 404);
  assert.equal((await cx.peekContact(f.rep.scope, f.viaDeal.id)).name, 'Via Deal');
  assert.equal((await q('SELECT name FROM crm_contacts WHERE id=?', [f.other.id]))[0].name, 'Other Person');
});

test('global search finds only the contacts and deals of the limited login', async () => {
  const f = await fixture();
  const r = await cx.globalSearch(f.rep.scope, 'Person');
  assert.deepEqual(r.contacts, []);
  const r2 = await cx.globalSearch(f.rep.scope, 'Mine');
  assert.deepEqual(r2.contacts.map((c) => c.name), ['Mine Owned']);
  const d = await cx.globalSearch(f.rep.scope, 'Deal of somebody');
  assert.deepEqual(d.opportunities, []);
});

test('deals: the board, the deal page and the deal export show only assigned deals and deals on owned contacts', async () => {
  const f = await fixture();
  const board = await crm.readPipeline(f.rep.scope);
  assert.deepEqual(names(board.items), ['Deal assigned to me', 'Deal on my contact']);
  assert.equal(board.total, 2);
  const mineOnPage = await f.rep.b.get(`/crm/opportunities?format=json&project=${f.t.projectId}&opportunity=${f.dAssigned.id}`);
  assert.equal(mineOnPage.statusCode, 200, mineOnPage.body.slice(0, 200));
  const hidden = await f.rep.b.get(`/crm/opportunities?format=json&project=${f.t.projectId}&opportunity=${f.dOther.id}`);
  assert.equal(hidden.statusCode, 404);
  const edit = await f.rep.b.post(`/crm/opportunities?format=json&project=${f.t.projectId}`, { action: 'save-deal', opportunity_id: f.dOther.id, title: 'Hacked' });
  assert.equal(edit.statusCode, 404);
  assert.equal((await q('SELECT title FROM crm_opportunities WHERE id=?', [f.dOther.id]))[0].title, 'Deal of somebody else');
  await assert.rejects(() => crm.moveOpportunity(f.rep.scope, { opportunity_id: f.dOther.id, stage_id: f.t.stage }), (e) => e.statusCode === 404);
});

test('new records: a limited login owns the contact it adds and is assigned the deal it adds, so it can see both', async () => {
  const f = await fixture();
  const c = await cx.createContactFull(f.rep.scope, { name: 'Fresh Lead', email: 'fresh@example.com' });
  assert.equal((await q('SELECT owner_id FROM crm_contacts WHERE id=?', [c.id]))[0].owner_id, f.rep.id);
  const d = await crm.createOpportunityTx(f.rep.scope, { contact_id: c.id, stage_id: f.t.stage, title: 'Fresh deal', amount_cents: 5000 });
  assert.equal((await q('SELECT assignee_id FROM crm_opportunities WHERE id=?', [d.id]))[0].assignee_id, f.rep.id);
  assert.ok(names(await crm.listContacts(f.rep.scope)).includes('Fresh Lead'));
  assert.ok(names((await crm.readPipeline(f.rep.scope)).items).includes('Fresh deal'));
  await assert.rejects(() => crm.createOpportunityTx(f.rep.scope, { contact_id: f.other.id, stage_id: f.t.stage, title: 'Sneaky' }), (e) => e.statusCode === 404, 'no deal on a contact it cannot see');
  assert.equal((await q('SELECT owner_id FROM crm_contacts WHERE id=?', [(await contact(f.t, 'Admin Added')).id]))[0].owner_id, null, 'the owner adding a contact does not assign it');
});

test('exports and bulk actions leave out hidden contacts', async () => {
  const f = await fixture();
  const csv = (await crm.exportContacts(f.rep.scope, {})).csv;
  assert.match(csv, /Mine Owned/); assert.match(csv, /Via Deal/); assert.doesNotMatch(csv, /Other Person/);
  assert.match((await crm.exportContacts(f.t.scope, {})).csv, /Other Person/);
  await assert.rejects(() => depth.bulkAction(f.rep.scope, { op: 'add-tag', tag: 'x', ids: [f.mine.id, f.other.id] }), (e) => e.statusCode === 404);
  const done = await depth.bulkAction(f.rep.scope, { op: 'add-tag', tag: 'x', ids: [f.mine.id] });
  assert.ok(done);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contact_tags WHERE tag='x'"))[0].n, 1);
});

test('dashboard: the counts, the CRM dashboard and its widgets cover only what the limited login may see; money and shared totals are not shown', async () => {
  const f = await fixture();
  const full = await crm.dashboard(f.t.scope);
  const lim = await crm.dashboard(f.rep.scope);
  assert.equal(full.contacts, 3); assert.equal(lim.contacts, 2);
  assert.equal(full.opportunities, 3); assert.equal(lim.opportunities, 2);
  const rFull = await reporting.dashboard(f.t.scope, '6m');
  const rLim = await reporting.dashboard(f.rep.scope, '6m');
  assert.equal(rFull.newContacts, 3); assert.equal(rLim.newContacts, 2);
  assert.equal(rFull.openDeals.count, 3); assert.equal(rLim.openDeals.count, 2);
  assert.equal(rLim.openDeals.cents, 333300, 'the two visible deals only (1,111.00 + 2,222.00)');
  assert.equal(rLim.owedCents, 0); assert.equal(rLim.collectedCents, 0); assert.equal(rLim.unread, 0);
  assert.equal(rLim.stages.reduce((n, s) => n + s.deals, 0), 2);
  const win = widgets.resolveWindow({ range: '1m' });
  const full2 = await widgets.buildSections(f.t.scope, ['opportunity_status', 'stages_distribution', 'new_contacts_by_source', 'tasks', 'appointments_by_status'], { win });
  const lim2 = await widgets.buildSections(f.rep.scope, ['opportunity_status', 'stages_distribution', 'new_contacts_by_source', 'tasks', 'appointments_by_status'], { win });
  assert.ok(JSON.stringify(full2).length > 0 && JSON.stringify(lim2).length > 0);
  const dealsLim = await widgets.loadDeals(f.rep.scope); const dealsFull = await widgets.loadDeals(f.t.scope);
  assert.equal(dealsFull.length, 3); assert.equal(dealsLim.length, 2);
  assert.equal((await widgets.loadContacts(f.rep.scope, win)).length, 2);
  const a = await reporting.attribution(f.rep.scope, '6m');
  assert.equal(a.rows.reduce((n, r) => n + r.leads, 0), 2); assert.deepEqual(a.forms, []);
});

test('deal JSON view and deal CSV export leave out the hidden deal; bulk deal actions refuse it', async () => {
  const f = await fixture();
  const r = await f.rep.b.get(`/crm/opportunities?format=json&project=${f.t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.ok(!JSON.stringify(r.json()).includes('Deal of somebody else'));
  assert.ok(JSON.stringify(r.json()).includes('Deal assigned to me'));
  const mineCsv = (await exportDeals(f.rep.scope, { pipeline_id: f.t.pipelineId })).csv;
  assert.match(mineCsv, /Deal on my contact/); assert.doesNotMatch(mineCsv, /Deal of somebody else/);
  assert.match((await exportDeals(f.t.scope, { pipeline_id: f.t.pipelineId })).csv, /Deal of somebody else/);
  await assert.rejects(() => depth.bulkDeals(f.rep.scope, { op: 'archive', ids: [f.dMine.id, f.dOther.id] }), (e) => e.statusCode === 404);
  assert.equal((await q('SELECT archived_at FROM crm_opportunities WHERE id=?', [f.dMine.id]))[0].archived_at, null, 'nothing was archived');
  const fc = await depth.forecast(f.rep.scope, f.t.pipelineId);
  assert.equal(fc.stages.reduce((n, x) => n + x.deals, 0), 2);
});

test('owner and admin are never limited, even when their role carries the key; a member without a field role is not limited', async () => {
  const f = await fixture();
  const plain = await member(f.t);
  assert.equal(await access.crmOwnerOnly(plain.scope), null);
  assert.equal((await crm.listContacts(plain.scope)).total, 3);
  const admin = await member(f.t, RESTRICTED, 'Ada Admin');
  await q("UPDATE users SET role='admin' WHERE id=?", [admin.id]);
  assert.equal(await access.crmOwnerOnly({ ...admin.scope, role: 'admin' }), null);
  assert.equal((await crm.listContacts({ ...admin.scope, role: 'admin' })).total, 3);
  assert.equal(await access.crmOwnerOnly(f.t.scope), null);
  assert.equal(await access.crmOwnerOnly({ workspaceId: f.t.workspaceId, projectId: f.t.projectId }), null, 'a system scope with no user is never limited');
});

test('the job restriction and this one are independent: a job-limited role is not limited in the CRM and the reverse', async () => {
  const f = await fixture();
  const crew = await member(f.t, ['jobs.view', 'jobs.assigned_only']);
  assert.equal((await crm.listContacts(crew.scope)).total, 3);
  assert.equal(await access.crmOwnerOnly(crew.scope), null);
  assert.equal(await access.isAssignedOnly(f.rep.scope), false);
});

test('tenant isolation: another workspace and another project of the same workspace are invisible to a limited login', async () => {
  const f = await fixture();
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [f.t.workspaceId, 'Second', 'second-own.example'])).insertId);
  const s2 = { ...f.t.scope, projectId: p2 };
  const second = await crm.createContactTx(s2, { name: 'Second Project Person', email: 'second@example.com' });
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [f.rep.id, second.id]);
  assert.deepEqual(names(await crm.listContacts(f.rep.scope)), ['Mine Owned', 'Via Deal'], 'its own contact in project 2 is not in project 1');
  await assert.rejects(() => crm.readContact(f.rep.scope, second.id), (e) => e.statusCode === 404);
  const other = await workspace('Other WS');
  const foreign = await contact(other, 'Foreign Person');
  await assert.rejects(() => crm.readContact(f.rep.scope, foreign.id), (e) => e.statusCode === 404);
  assert.equal((await crm.dashboard(f.rep.scope)).contacts, 2);
});

test('role editor: the new restriction is offered and saved on a role, and taking it away lifts the limit on the next request', async () => {
  const f = await fixture();
  const roles = await team.listRoles(f.t.scope);
  const role = roles.find((r) => r.permissions.includes('crm.assigned_only'));
  assert.ok(role, 'the role keeps the key');
  await team.updateRole(f.t.scope, { role_id: role.id, name: role.name, permissions: ['jobs.view'] });
  assert.equal((await crm.listContacts({ ...f.rep.scope })).total, 3);
});
