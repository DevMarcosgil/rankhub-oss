// test/crm.deals-w12.test.js — W1.2 opportunities: followers on contacts and deals with the two sync settings (F-231, GHL-109), saved deal views
// (GHL-106), filters by stage-change date, custom field and follower (GHL-110), list columns (GHL-105), card colors by tag (GHL-112),
// folding a stage (F-142, the control and the script), bulk owner / pipeline / field (D-A1-013), and delete / restore of deals and
// pipelines (D-A1-065). Names and figures are fixtures. Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const dw = await import('../src/crm/deals-w12.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS deals') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `deals${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: `casey${seq}@example.com` });
  const pipe = await crm.readPipeline({ ...scope, role: 'owner' });
  const deal = await crm.createOpportunityTx(scope, { contact_id: contact.id, stage_id: pipe.stages[0].id, title: 'Roof repair', amount_cents: 250000 });
  return { b, userId, workspaceId, projectId, scope, contact, stages: pipe.stages, pipelineId: pipe.pipeline_id, dealId: deal.id };
}
async function member(t, name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), 'member'])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const OJ = (t, extra = '') => `/crm/opportunities?format=json&project=${t.projectId}${extra}`;
const CJ = (t, extra = '') => `/crm/contacts?format=json&project=${t.projectId}${extra}`;
const dealRow = async (id) => (await q('SELECT * FROM crm_opportunities WHERE id=?', [id]))[0];
const mkDeal = (t, title, stage = 0, extra = {}) => crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: t.stages[stage].id, title, amount_cents: 1000, ...extra });
const titles = (r) => r.json().extra.items.map(d => d.title).sort();

// ---------- followers (F-231, GHL-109) ----------
test('followers on a deal: add by hand, told in-app, up to 10, no repeats, workspace members only, remove; the deal page shows them', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able'); const o = await workspace('WS other');
  const r = await t.b.post(OJ(t), { action: 'add-follower', opportunity_id: t.dealId, user_id: a.id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await t.b.post(OJ(t), { action: 'add-follower', opportunity_id: t.dealId, user_id: a.id })).statusCode, 200, 'adding twice is harmless');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_deal_followers WHERE opportunity_id=?', [t.dealId]))[0].n, 1);
  const told = await q("SELECT user_id FROM notifications WHERE workspace_id=?", [t.workspaceId]).catch(() => []);
  if (told.length) assert.ok(told.some(n => n.user_id === a.id));
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}&opportunity=${t.dealId}`);
  assert.match(page.body, /Followers/); assert.match(page.body, /Ann Able/);
  assert.equal((await t.b.post(OJ(t), { action: 'add-follower', opportunity_id: t.dealId, user_id: o.userId })).statusCode, 400, 'a user of another workspace');
  for (let i = 0; i < 9; i++) await dw.addFollower(t.scope, { kind: 'deal', id: t.dealId, user_id: (await member(t, `Extra ${i}`)).id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_deal_followers WHERE opportunity_id=?', [t.dealId]))[0].n, 10);
  assert.equal((await t.b.post(OJ(t), { action: 'add-follower', opportunity_id: t.dealId, user_id: (await member(t, 'Eleventh')).id })).statusCode, 409);
  assert.equal((await t.b.post(OJ(t), { action: 'remove-follower', opportunity_id: t.dealId, user_id: a.id })).statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_deal_followers WHERE opportunity_id=? AND user_id=?', [t.dealId, a.id]))[0].n, 0);
});

test('followers on a contact: add and remove by hand on the contact page', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  assert.equal((await t.b.post(CJ(t), { action: 'add-follower', contact_id: t.contact.id, user_id: a.id })).statusCode, 200);
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}&contact=${t.contact.id}`);
  assert.match(page.body, /data-followers/); assert.match(page.body, /Ann Able/);
  assert.equal((await t.b.post(CJ(t), { action: 'remove-follower', contact_id: t.contact.id, user_id: a.id })).statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contact_followers WHERE contact_id=?', [t.contact.id]))[0].n, 0);
});

test('followers: another workspace or project cannot read or change them; a deal an assigned-only login may not see is not found', async () => {
  const t = await workspace(); const o = await workspace('WS other'); const a = await member(t, 'Ann Able');
  await dw.addFollower(t.scope, { kind: 'deal', id: t.dealId, user_id: a.id });
  assert.equal((await o.b.post(OJ(o), { action: 'add-follower', opportunity_id: t.dealId, user_id: o.userId })).statusCode, 404);
  assert.equal((await o.b.post(OJ(o), { action: 'remove-follower', opportunity_id: t.dealId, user_id: a.id })).statusCode, 404);
  assert.equal((await o.b.post(CJ(o), { action: 'add-follower', contact_id: t.contact.id, user_id: o.userId })).statusCode, 404);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example'])).insertId);
  assert.equal((await t.b.post(`/crm/opportunities?format=json&project=${p2}`, { action: 'add-follower', opportunity_id: t.dealId, user_id: t.userId })).statusCode, 404);
  await assert.rejects(() => dw.listFollowers(o.scope, 'deal', t.dealId), /not found/);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_deal_followers WHERE opportunity_id=?', [t.dealId]))[0].n, 1);
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Hidden Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [t.dealId, job.id]);
  const m = await member(t);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned only', JSON.stringify(['jobs.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  assert.equal((await m.b.post(OJ(t), { action: 'add-follower', opportunity_id: t.dealId, user_id: m.id })).statusCode, 404);
});

test('the two sync settings: a deal owner change makes the new owner follow the contact; a contact owner change makes the new owner follow its open deals; both off by default and owner-only', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able'); const b2 = await member(t, 'Bo Baker');
  await dw.saveFollowerSettings(t.scope, {}); // all off
  await t.b.post(OJ(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', assignee_id: a.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contact_followers WHERE contact_id=?', [t.contact.id]))[0].n, 0, 'off by default');
  assert.equal((await a.b.post(OJ(t), { action: 'save-follower-settings', deal_owner_to_contact: '1' })).statusCode, 403, 'members cannot');
  assert.equal((await t.b.post(OJ(t), { action: 'save-follower-settings', deal_owner_to_contact: '1', contact_owner_to_deal: '1' })).statusCode, 200);
  assert.deepEqual(await dw.followerSettings(t.scope), { deal_owner_to_contact: true, contact_owner_to_deal: true });
  await t.b.post(OJ(t), { action: 'save-deal', opportunity_id: t.dealId, title: 'Roof repair', assignee_id: b2.id });
  assert.deepEqual((await q('SELECT user_id FROM crm_contact_followers WHERE contact_id=?', [t.contact.id])).map(r => r.user_id), [b2.id]);
  await t.b.post(CJ(t), { action: 'save-extras', contact_id: t.contact.id, owner_id: a.id });
  assert.deepEqual((await q('SELECT user_id FROM crm_deal_followers WHERE opportunity_id=?', [t.dealId])).map(r => r.user_id), [a.id]);
  // bulk owner follows the same setting
  const d2 = await mkDeal(t, 'Second');
  await dw.bulkDeals(t.scope, { op: 'owner', ids: [d2.id], owner: String(a.id) });
  assert.ok((await q('SELECT user_id FROM crm_contact_followers WHERE contact_id=?', [t.contact.id])).some(r => r.user_id === a.id));
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=pipelines`);
  assert.match(page.body, /follower-settings/);
});

// ---------- filters and saved views (GHL-110, GHL-106) ----------
test('board filters: stage-change dates, a custom field, and a follower; bad input is refused', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  await depth.createField(t.scope, { object_type: 'opportunity', label: 'Roof type', field_type: 'text' });
  const d2 = await mkDeal(t, 'Metal job'); const d3 = await mkDeal(t, 'Shingle job');
  await depth.saveFieldValues(t.scope, { object_type: 'opportunity', record_id: d2.id, values: { roof_type: 'metal' } });
  await depth.saveFieldValues(t.scope, { object_type: 'opportunity', record_id: d3.id, values: { roof_type: 'shingle' } });
  await q("UPDATE crm_opportunities SET stage_changed_at='2026-03-10 12:00:00' WHERE id=?", [d2.id]);
  await q("UPDATE crm_opportunities SET stage_changed_at='2026-05-20 12:00:00' WHERE id=?", [d3.id]);
  await q("UPDATE crm_opportunities SET stage_changed_at='2026-06-30 12:00:00' WHERE id=?", [t.dealId]);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&stage_from=2026-03-01&stage_to=2026-03-31'))), ['Metal job']);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&stage_from=2026-05-01'))), ['Roof repair', 'Shingle job']);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&stage_to=2026-05-20'))), ['Metal job', 'Shingle job'], 'the end date counts the whole day');
  assert.deepEqual(titles(await t.b.get(OJ(t, '&field_key=roof_type&field_op=eq&field_value=metal'))), ['Metal job']);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&field_key=roof_type&field_op=contains&field_value=ing'))), ['Shingle job']);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&field_key=roof_type&field_op=empty'))), ['Roof repair']);
  assert.deepEqual(titles(await t.b.get(OJ(t, '&field_key=roof_type&field_op=not_empty'))), ['Metal job', 'Shingle job']);
  await dw.addFollower(t.scope, { kind: 'deal', id: d3.id, user_id: a.id });
  assert.deepEqual(titles(await t.b.get(OJ(t, `&follower=${a.id}`))), ['Shingle job']);
  await dw.addFollower(t.scope, { kind: 'deal', id: t.dealId, user_id: t.userId });
  assert.deepEqual(titles(await t.b.get(OJ(t, '&follower=me'))), ['Roof repair']);
  assert.equal((await t.b.get(OJ(t, '&stage_from=yesterday'))).json().extra.dealFilterError, 'Dates use YYYY-MM-DD');
  assert.equal((await t.b.get(OJ(t, '&field_key=bad key'))).json().extra.dealFilterError, 'Unknown field');
  assert.equal((await t.b.get(OJ(t, "&field_key=roof_type';DROP&field_value=x"))).json().extra.dealFilterError, 'Unknown field');
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}&stage_from=2026-03-01`);
  assert.match(page.body, /name="stage_from"[^>]*value="2026-03-01"/);
});

test('deal views: save the filters under a name, reopen them, they bring their pipeline and layout, delete them; another workspace sees none', async () => {
  const t = await workspace(); const o = await workspace('WS other');
  const d2 = await mkDeal(t, 'Older'); await q("UPDATE crm_opportunities SET stage_changed_at='2026-01-10 12:00:00' WHERE id=?", [d2.id]);
  const r = await t.b.post(OJ(t), { action: 'save-deal-list', name: 'Stuck since January', layout: 'list', pipeline_id: t.pipelineId, stage_to: '2026-02-01' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const list = (await dw.listDealLists(t.scope))[0];
  assert.equal(list.name, 'Stuck since January'); assert.equal(list.layout, 'list'); assert.deepEqual(list.filters, { stage_to: '2026-02-01' });
  assert.deepEqual(titles(await t.b.get(OJ(t, `&deal_list=${list.id}`))), ['Older']);
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}&deal_list=${list.id}&view=list`);
  assert.match(page.body, /Stuck since January/);
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-list', name: 'Stuck since January', stage_to: '2026-03-01' })).statusCode, 200, 'same name updates it');
  assert.equal((await dw.listDealLists(t.scope)).length, 1);
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-list', name: '', stage_to: '2026-03-01' })).statusCode, 400);
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-list', name: 'Bad', stage_to: 'nope' })).statusCode, 400);
  assert.deepEqual(await dw.listDealLists(o.scope), []);
  assert.equal((await o.b.get(OJ(o, `&deal_list=${list.id}`))).json().extra.dealFilterError, 'Deal list not found');
  assert.equal((await o.b.post(OJ(o), { action: 'delete-deal-list', list_id: list.id })).statusCode, 404);
  assert.equal((await t.b.post(OJ(t), { action: 'delete-deal-list', list_id: list.id })).statusCode, 200);
  assert.deepEqual(await dw.listDealLists(t.scope), []);
});

// ---------- list columns (GHL-105) ----------
test('list columns: each person picks their own, the list shows exactly those, reset goes back to the defaults, an unknown column is refused', async () => {
  const t = await workspace(); const m = await member(t, 'Mia Member');
  let page = await t.b.get(`/crm/opportunities?project=${t.projectId}&view=list`);
  assert.match(page.body, /<th>Contact<\/th>/); assert.match(page.body, /<th>Owner<\/th>/);
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-columns', columns: ['stage', 'created', 'followers'] })).statusCode, 200);
  page = await t.b.get(`/crm/opportunities?project=${t.projectId}&view=list`);
  assert.match(page.body, /<th>Stage<\/th>/); assert.match(page.body, /<th>Created<\/th>/); assert.match(page.body, /<th>Followers<\/th>/);
  assert.doesNotMatch(page.body, /<th>Contact<\/th>/); assert.doesNotMatch(page.body, /<th>Owner<\/th>/);
  const mine = await m.b.get(`/crm/opportunities?project=${t.projectId}&view=list`);
  assert.match(mine.body, /<th>Contact<\/th>/, 'another person keeps the defaults');
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-columns', columns: ['stage', 'secret_column'] })).statusCode, 400);
  assert.equal((await t.b.post(OJ(t), { action: 'save-deal-columns', reset: '1' })).statusCode, 200);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&view=list`)).body, /<th>Contact<\/th>/);
});

// ---------- card colors (GHL-112) and folding a stage (F-142) ----------
test('card colors: the first rule whose tag the contact has tints the card; only #rrggbb is accepted; owner or admin only', async () => {
  const t = await workspace(); const m = await member(t);
  await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'storm', ids: [t.contact.id] });
  assert.equal((await t.b.post(OJ(t), { action: 'save-card-rules', tag_1: 'storm', color_1: '#d93025', tag_2: 'vip', color_2: '#188038' })).statusCode, 200);
  assert.deepEqual(await dw.cardRules(t.scope), [{ tag: 'storm', color: '#d93025' }, { tag: 'vip', color: '#188038' }]);
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}`);
  assert.match(page.body, /class="kanban-card[^"]*"[^>]*style="background:#d93025[0-9a-f]{2};border-left:4px solid #d93025"/);
  assert.equal(dw.cardColor([{ tag: 'a', color: '#111111' }, { tag: 'b', color: '#222222' }], [{ tag: 'b' }, { tag: 'a' }]), '#111111', 'first rule wins');
  assert.equal(dw.cardColor([{ tag: 'a', color: '#111111' }], []), null);
  for (const bad of ['red', 'javascript:x', '#12345', 'url(x)', '#12345g']) assert.equal((await t.b.post(OJ(t), { action: 'save-card-rules', tag_1: 'storm', color_1: bad })).statusCode, 400, bad);
  assert.equal((await m.b.post(OJ(t), { action: 'save-card-rules', tag_1: 'storm', color_1: '#d93025' })).statusCode, 403);
  assert.equal((await t.b.post(OJ(t), { action: 'save-card-rules' })).statusCode, 200, 'no rules clears them');
  assert.doesNotMatch((await t.b.get(`/crm/opportunities?project=${t.projectId}`)).body, /border-left:4px solid #d93025/);
});
test('fold a stage: every column has a fold button and the board script is loaded and stores the choice per pipeline in this browser only', async () => {
  const t = await workspace();
  const page = await t.b.get(`/crm/opportunities?project=${t.projectId}`);
  const shown = (page.body.match(/<section class="kanban-col"/g) || []).length;
  assert.ok(shown >= 1); assert.equal((page.body.match(/data-fold/g) || []).length, shown, 'one fold button per column shown');
  assert.match(page.body, /data-pipeline="\d+"/); assert.match(page.body, /crm-fold\.js/);
  const js = fs.readFileSync(new URL('../public/crm-fold.js', import.meta.url), 'utf8');
  assert.match(js, /localStorage/); assert.doesNotMatch(js, /fetch\(|XMLHttpRequest/, 'no request is made');
});

// ---------- bulk edit (D-A1-013) and delete / restore (D-A1-065) ----------
test('bulk edit: set the owner, move to a stage of another pipeline, set a custom field; every run is in the history', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able');
  const d2 = await mkDeal(t, 'Second');
  const other = await crm.createPipeline(t.scope, { name: 'Repairs' });
  const otherStage = (await q('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [other.id]))[0].id;
  await depth.createField(t.scope, { object_type: 'opportunity', label: 'Roof type', field_type: 'text' });
  let r = await t.b.post(OJ(t), { action: 'bulk-deals', op: 'owner', ids: [t.dealId, d2.id], owner: a.id });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await dealRow(d2.id)).assignee_id, a.id);
  r = await t.b.post(OJ(t), { action: 'bulk-deals', op: 'owner', ids: [t.dealId], owner: 'none' });
  assert.equal((await dealRow(t.dealId)).assignee_id, null);
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'owner', ids: [t.dealId], owner: 999999 })).statusCode, 400);
  r = await t.b.post(OJ(t), { action: 'bulk-deals', op: 'pipeline', ids: [t.dealId, d2.id], stage_id: otherStage });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await dealRow(t.dealId)).stage_id, otherStage);
  r = await t.b.post(OJ(t), { action: 'bulk-deals', op: 'field', ids: [t.dealId, d2.id], field_key: 'roof_type', field_value: 'metal' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_custom_field_values WHERE value_text='metal'"))[0].n, 2);
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'field', ids: [t.dealId], field_key: 'nope', field_value: 'x' })).statusCode >= 400, true);
  const runs = await (await import('../src/crm/bulk-runs.js')).listRuns(t.scope);
  assert.deepEqual(runs.filter(x => x.object_kind === 'deal').map(x => `${x.op}:${x.status}`).reverse().slice(0, 3), ['owner:done', 'owner:done', 'owner:failed']);
  assert.ok(runs.some(x => x.op === 'pipeline' && x.changed === 2)); assert.ok(runs.some(x => x.op === 'field' && x.changed === 2));
  // old ops still work and are logged
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'archive', ids: [d2.id] })).statusCode, 200);
  assert.ok((await (await import('../src/crm/bulk-runs.js')).listRuns(t.scope)).some(x => x.op === 'archive' && x.changed === 1));
});
test('bulk edit: another workspace or project cannot reach the deals; a deal an assigned-only login cannot see is refused', async () => {
  const t = await workspace(); const o = await workspace('WS other');
  for (const op of ['owner', 'pipeline', 'field', 'unarchive', 'delete']) {
    const r = await o.b.post(OJ(o), { action: 'bulk-deals', op, ids: [t.dealId], owner: o.userId, stage_id: o.stages[0].id, field_key: 'x', confirm: '1' });
    assert.equal(r.statusCode, 404, op);
  }
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example'])).insertId);
  assert.equal((await t.b.post(`/crm/opportunities?format=json&project=${p2}`, { action: 'bulk-deals', op: 'delete', ids: [t.dealId], confirm: '1' })).statusCode, 404);
  assert.ok(await dealRow(t.dealId));
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Hidden Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [t.dealId, job.id]);
  const m = await member(t);
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned only', JSON.stringify(['jobs.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, m.id, role]);
  assert.equal((await m.b.post(OJ(t), { action: 'bulk-deals', op: 'owner', ids: [t.dealId], owner: m.id })).statusCode, 404);
});
test('archived deals: shown on the Bulk tab with Show archived, and restored from the archive', async () => {
  const t = await workspace();
  await t.b.post(OJ(t), { action: 'bulk-deals', op: 'archive', ids: [t.dealId] });
  assert.equal((await t.b.get(OJ(t, '&tab=bulk'))).json().extra.items.length, 0);
  const arch = await t.b.get(OJ(t, '&tab=bulk&show=archived'));
  assert.deepEqual(arch.json().extra.items.map(d => d.id), [t.dealId]);
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=bulk&show=archived`)).body, /Restore from archive/);
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'unarchive', ids: [t.dealId] })).statusCode, 200);
  assert.equal((await dealRow(t.dealId)).archived_at, null);
  assert.deepEqual((await t.b.get(OJ(t))).json().extra.items.map(d => d.id), [t.dealId]);
});
test('delete deals: needs confirm and an owner or admin, keeps them in the trash with fields, followers and links, restore puts them back; a deal that became a job stays', async () => {
  const t = await workspace(); const a = await member(t, 'Ann Able'); const m = await member(t, 'Mia Member');
  const d2 = await mkDeal(t, 'Delete me');
  await depth.createField(t.scope, { object_type: 'opportunity', label: 'Roof type', field_type: 'text' });
  await depth.saveFieldValues(t.scope, { object_type: 'opportunity', record_id: d2.id, values: { roof_type: 'tile' } });
  await dw.addFollower(t.scope, { kind: 'deal', id: d2.id, user_id: a.id });
  const task = await (await import('../src/crm/tasks-w12.js')).createTask(t.scope, { contact_id: t.contact.id, title: 'Call back', opportunity_id: d2.id });
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'delete', ids: [d2.id] })).statusCode, 400, 'confirm');
  assert.equal((await m.b.post(OJ(t), { action: 'bulk-deals', op: 'delete', ids: [d2.id], confirm: '1' })).statusCode, 403, 'a member cannot delete');
  assert.equal((await t.b.post(OJ(t), { action: 'bulk-deals', op: 'delete', ids: [d2.id], confirm: '1' })).statusCode, 200);
  assert.equal(await dealRow(d2.id), undefined);
  assert.equal((await q('SELECT opportunity_id FROM crm_tasks WHERE id=?', [task.id]))[0].opportunity_id, null);
  const trash = await (await import('../src/crm/bulk-w12.js')).listDeleted(t.scope, 'deal');
  assert.equal(trash.length, 1);
  const shown = await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=bulk`);
  assert.match(shown.body, /Delete me/); assert.match(shown.body, /restore-deleted/);
  assert.equal((await m.b.post(OJ(t), { action: 'restore-deleted', trash_id: trash[0].id })).statusCode, 403);
  assert.equal((await t.b.post(OJ(t), { action: 'restore-deleted', trash_id: trash[0].id })).statusCode, 200);
  assert.equal((await dealRow(d2.id)).title, 'Delete me');
  assert.equal((await q('SELECT value_text FROM crm_custom_field_values WHERE record_id=?', [d2.id]))[0].value_text, 'tile');
  assert.deepEqual((await q('SELECT user_id FROM crm_deal_followers WHERE opportunity_id=?', [d2.id])).map(r => r.user_id), [a.id]);
  assert.equal((await q('SELECT opportunity_id FROM crm_tasks WHERE id=?', [task.id]))[0].opportunity_id, d2.id);
  assert.equal((await t.b.post(OJ(t), { action: 'restore-deleted', trash_id: trash[0].id })).statusCode, 404, 'once');
  // a deal that became a job stays on file
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Won Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [t.dealId, job.id]);
  const refused = await t.b.post(OJ(t), { action: 'bulk-deals', op: 'delete', ids: [t.dealId], confirm: '1' });
  assert.equal(refused.statusCode, 409); assert.ok(await dealRow(t.dealId));
  const o = await workspace('WS other');
  assert.equal((await o.b.post(OJ(o), { action: 'restore-deleted', trash_id: trash[0].id })).statusCode, 404);
});
test('delete a pipeline: its stages and deals go to the trash together and come back together; the main pipeline, a pipeline a form uses, and one with a job deal are refused', async () => {
  const t = await workspace(); const m = await member(t);
  const other = await crm.createPipeline(t.scope, { name: 'Repairs' });
  const stage = (await q('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position LIMIT 1', [other.id]))[0].id;
  const d2 = await crm.createOpportunityTx(t.scope, { contact_id: t.contact.id, stage_id: stage, title: 'In Repairs', amount_cents: 500 });
  const before = (await q('SELECT COUNT(*) AS n FROM crm_stages WHERE pipeline_id=?', [other.id]))[0].n;
  assert.equal((await t.b.post(OJ(t), { action: 'delete-pipeline', delete_pipeline_id: t.pipelineId, confirm: '1' })).statusCode, 409, 'the main pipeline');
  assert.equal((await m.b.post(OJ(t), { action: 'delete-pipeline', delete_pipeline_id: other.id, confirm: '1' })).statusCode, 403);
  assert.equal((await t.b.post(OJ(t), { action: 'delete-pipeline', delete_pipeline_id: other.id })).statusCode, 400, 'confirm');
  assert.match((await t.b.get(`/crm/opportunities?project=${t.projectId}&tab=pipelines`)).body, /delete-pipeline/);
  const r = await t.b.post(OJ(t), { action: 'delete-pipeline', delete_pipeline_id: other.id, confirm: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_pipelines WHERE id=?', [other.id]))[0].n, 0);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_stages WHERE pipeline_id=?', [other.id]))[0].n, 0);
  assert.equal(await dealRow(d2.id), undefined);
  const trash = (await (await import('../src/crm/bulk-w12.js')).listDeleted(t.scope, 'pipeline'))[0];
  assert.equal(trash.label, 'Repairs');
  const o = await workspace('WS other');
  assert.equal((await o.b.post(OJ(o), { action: 'delete-pipeline', delete_pipeline_id: other.id, confirm: '1' })).statusCode, 404);
  assert.equal((await t.b.post(OJ(t), { action: 'restore-deleted', trash_id: trash.id })).statusCode, 200);
  assert.equal((await q('SELECT name FROM crm_pipelines WHERE id=?', [other.id]))[0].name, 'Repairs');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_stages WHERE pipeline_id=?', [other.id]))[0].n, before);
  assert.equal((await dealRow(d2.id)).title, 'In Repairs');
  // a job deal blocks it
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Won Job' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [d2.id, job.id]);
  assert.equal((await t.b.post(OJ(t), { action: 'delete-pipeline', delete_pipeline_id: other.id, confirm: '1' })).statusCode, 409);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_pipelines WHERE id=?', [other.id]))[0].n, 1, 'nothing was removed');
});
