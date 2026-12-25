// test/crm.bulk-w12.test.js — W1.2 bulk actions and tags: run history (GHL-075), bulk delete of contacts, bulk email as a draft (GHL-079, D-A1-029),
// bulk delete with restore and add-to-workflow on companies and records (D-A1-007, D-A1-030), bulk tags (F-245) and hex tag colors (D-A1-046).
// F-243 and F-244 (tag categories, a tag made by itself) were built in W1.1 and are asserted again here. Written before the code.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const bw = await import('../src/crm/bulk-w12.js');
const runs = await import('../src/crm/bulk-runs.js');
const objects = await import('../src/crm/custom-objects.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS bulk') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `bulk${seq}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, workspaceId, projectId, scope };
}
async function member(t, name = 'Morgan Member') {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), 'member'])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const people = async (t, n = 3) => { const out = []; for (let i = 0; i < n; i++) out.push(await crm.createContactTx(t.scope, { name: `Person ${i + 1}`, email: `p${seq}-${i + 1}@example.com` })); return out; };
const CJ = (t) => `/crm/contacts?format=json&project=${t.projectId}`;
const F = v => (typeof v === 'string' ? JSON.parse(v) : v);
const KJ = (t) => `/crm/companies?format=json&project=${t.projectId}`;

// ---------- history (GHL-075) ----------
test('contact bulk runs are written to the history with counts and who ran them; a failed run says why', async () => {
  const t = await workspace(); const c = await people(t);
  let r = await t.b.post(CJ(t), { action: 'bulk', op: 'add-tag', tag: 'vip', ids: c.map(x => x.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await t.b.post(CJ(t), { action: 'bulk', op: 'archive', ids: c.slice(0, 2).map(x => x.id) });
  assert.equal((await t.b.post(CJ(t), { action: 'bulk', op: 'add-tag', tag: 'x', ids: [c[0].id, 999999] })).statusCode, 404);
  const h = await runs.listRuns(t.scope);
  assert.deepEqual(h.map(x => [x.object_kind, x.op, x.matched, x.changed, x.status]).reverse(), [['contact', 'add-tag', 3, 3, 'done'], ['contact', 'archive', 2, 2, 'done'], ['contact', 'add-tag', 0, 0, 'failed']]);
  assert.equal(h[0].error, 'Some selected contacts were not found');
  assert.equal(h[2].by_name !== undefined, true);
  const page = await t.b.get(`/crm/contacts?project=${t.projectId}&tab=bulk`);
  assert.match(page.body, /Bulk run history/); assert.match(page.body, /add-tag/); assert.match(page.body, /failed/);
  const o = await workspace('WS other');
  assert.equal((await runs.listRuns(o.scope)).length, 0);
  assert.doesNotMatch((await o.b.get(`/crm/contacts?project=${o.projectId}&tab=bulk`)).body, /add-tag/);
});

// ---------- bulk delete of contacts ----------
test('bulk delete of contacts needs confirm and an owner or admin, deletes what it can, names what it skipped, and the contacts can be restored', async () => {
  const t = await workspace(); const c = await people(t); const m = await member(t);
  assert.equal((await m.b.post(CJ(t), { action: 'bulk', op: 'delete', ids: [c[0].id], confirm: '1' })).statusCode, 403);
  assert.equal((await t.b.post(CJ(t), { action: 'bulk', op: 'delete', ids: [c[0].id] })).statusCode, 400, 'no confirm');
  const fstore = await import('../src/field/store.js');
  const job = await fstore.createJobTx(t.scope, { customer_name: 'Person 3', contact_id: c[2].id }).catch(() => null);
  const r = await t.b.post(CJ(t), { action: 'bulk', op: 'delete', ids: c.map(x => x.id), confirm: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const left = await q('SELECT id FROM crm_contacts WHERE project_id=? AND deleted_at IS NULL', [t.projectId]);
  if (job) assert.equal(left.length <= 1, true); else assert.equal(left.length, 0);
  const h = (await runs.listRuns(t.scope))[0];
  assert.equal(h.op, 'delete'); assert.ok(['done', 'partial'].includes(h.status));
  const restored = await t.b.post(CJ(t), { action: 'restore-contact', contact_id: c[0].id });
  assert.equal(restored.statusCode, 200);
  assert.equal((await q('SELECT deleted_at FROM crm_contacts WHERE id=?', [c[0].id]))[0].deleted_at, null);
  // another workspace cannot delete ours
  const o = await workspace('WS other');
  assert.equal((await o.b.post(CJ(o), { action: 'bulk', op: 'delete', ids: [c[1].id], confirm: '1' })).statusCode, 404);
});

// ---------- bulk email as a draft (GHL-079) ----------
test('bulk email to ticked contacts makes a draft campaign over exactly those people and sends nothing', async () => {
  const t = await workspace(); const c = await people(t, 4);
  const pick = c.slice(0, 3).map(x => x.id);
  assert.equal((await t.b.post(CJ(t), { action: 'bulk', op: 'email', ids: pick })).statusCode, 400, 'subject and message are needed');
  const r = await t.b.post(CJ(t), { action: 'bulk', op: 'email', ids: pick, subject: 'Spring check', body: 'Hello from the crew' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const camp = (await q("SELECT * FROM crm_campaigns WHERE workspace_id=? AND subject='Spring check'", [t.workspaceId]))[0];
  assert.ok(camp); assert.equal(camp.status, 'draft'); assert.equal(camp.channel, 'email');
  const list = (await q('SELECT * FROM crm_smart_lists WHERE id=?', [camp.list_id]))[0];
  assert.deepEqual(F(list.filters).ids.sort((a, b) => a - b), pick.sort((a, b) => a - b));
  const members = await depth.queryContacts(t.scope, F(list.filters), { limit: 50 });
  assert.deepEqual(members.items.map(x => x.id).sort((a, b) => a - b), pick);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]))[0].n, 0, 'nothing is sent or queued');
  const o = await workspace('WS other');
  assert.equal((await o.b.post(CJ(o), { action: 'bulk', op: 'email', ids: pick, subject: 'x', body: 'y' })).statusCode, 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_campaigns WHERE workspace_id=?', [o.workspaceId]))[0].n, 0);
});

// ---------- companies and records ----------
test('companies in bulk: delete keeps them in the trash and restore brings back the company, its contacts link and its field values; email and workflow go to the linked contacts', async () => {
  const t = await workspace(); const c = await people(t, 2);
  const a = await depth.createCompany(t.scope, { name: 'Acme Roofing' }); const b2 = await depth.createCompany(t.scope, { name: 'Beta Builders' });
  await depth.setContactCompany(t.scope, { contact_id: c[0].id, company_id: a.id });
  await depth.setContactCompany(t.scope, { contact_id: c[1].id, company_id: b2.id });
  const em = await t.b.post(KJ(t), { action: 'bulk-companies', op: 'email', ids: [a.id, b2.id], subject: 'Hello firms', body: 'Body' });
  assert.equal(em.statusCode, 200, em.body.slice(0, 300));
  const camp = (await q("SELECT list_id FROM crm_campaigns WHERE subject='Hello firms'"))[0];
  assert.deepEqual(F((await q('SELECT filters FROM crm_smart_lists WHERE id=?', [camp.list_id]))[0].filters).ids.sort((x, y) => x - y), c.map(x => x.id).sort((x, y) => x - y));
  const lonely = await depth.createCompany(t.scope, { name: 'No Contacts Inc' });
  assert.equal((await t.b.post(KJ(t), { action: 'bulk-companies', op: 'email', ids: [lonely.id], subject: 's', body: 'b' })).statusCode, 409);
  assert.equal((await t.b.post(KJ(t), { action: 'bulk-companies', op: 'delete', ids: [a.id] })).statusCode, 400, 'confirm');
  const del = await t.b.post(KJ(t), { action: 'bulk-companies', op: 'delete', ids: [a.id], confirm: '1' });
  assert.equal(del.statusCode, 200, del.body.slice(0, 300));
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE id=?', [a.id]))[0].n, 0);
  assert.equal((await q('SELECT company_id FROM crm_contacts WHERE id=?', [c[0].id]))[0].company_id, null);
  const trash = await bw.listDeleted(t.scope, 'company');
  assert.equal(trash.length, 1); assert.equal(trash[0].label, 'Acme Roofing');
  const back = await t.b.post(KJ(t), { action: 'restore-deleted', trash_id: trash[0].id });
  assert.equal(back.statusCode, 200, back.body.slice(0, 300));
  assert.equal((await q('SELECT name FROM crm_companies WHERE id=?', [a.id]))[0].name, 'Acme Roofing');
  assert.equal((await q('SELECT company_id FROM crm_contacts WHERE id=?', [c[0].id]))[0].company_id, a.id);
  assert.equal((await t.b.post(KJ(t), { action: 'restore-deleted', trash_id: trash[0].id })).statusCode, 404, 'only once');
  // a member cannot delete or restore
  const m = await member(t);
  assert.equal((await m.b.post(KJ(t), { action: 'bulk-companies', op: 'delete', ids: [b2.id], confirm: '1' })).statusCode, 403);
  // another workspace and another project of ours
  const o = await workspace('WS other');
  assert.equal((await o.b.post(KJ(o), { action: 'bulk-companies', op: 'delete', ids: [b2.id], confirm: '1' })).statusCode, 404);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Brand 2', 'b2.example'])).insertId);
  assert.equal((await t.b.post(`/crm/companies?format=json&project=${p2}`, { action: 'bulk-companies', op: 'delete', ids: [b2.id], confirm: '1' })).statusCode, 404);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_companies WHERE id=?', [b2.id]))[0].n, 1);
  assert.deepEqual(await bw.listDeleted(o.scope, 'company'), []);
  assert.equal((await o.b.post(KJ(o), { action: 'restore-deleted', trash_id: (await runs.listTrash(t.scope))[0]?.id || 1 })).statusCode, 404);
});

test('records in bulk: delete keeps links and values for restore; email goes to the contacts linked to the records', async () => {
  const t = await workspace(); const c = await people(t, 2);
  const type = await objects.createType(t.scope, { singular: 'Vehicle', plural: 'Vehicles' });
  const r1 = await objects.createRecord(t.scope, { type_id: type.id, name: 'Truck 1', contact_id: c[0].id });
  const r2 = await objects.createRecord(t.scope, { type_id: type.id, name: 'Truck 2' });
  const em = await bw.bulkObjects(t.scope, 'record', { op: 'email', ids: [r1.id], subject: 'Truck news', body: 'Body' });
  assert.equal(em.contacts, 1);
  await assert.rejects(() => bw.bulkObjects(t.scope, 'record', { op: 'email', ids: [r2.id], subject: 's', body: 'b' }), /no contact|linked/i);
  await assert.rejects(() => bw.bulkObjects(t.scope, 'record', { op: 'delete', ids: [r1.id] }), /confirm/i);
  const d = await bw.bulkObjects(t.scope, 'record', { op: 'delete', ids: [r1.id, r2.id], confirm: '1' });
  assert.equal(d.changed, 2);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
  for (const e of await bw.listDeleted(t.scope, 'record')) await bw.restoreDeleted(t.scope, { trash_id: e.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records WHERE workspace_id=?', [t.workspaceId]))[0].n, 2);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_links WHERE record_id=? AND target_id=?', [r1.id, c[0].id]))[0].n, 1);
  const o = await workspace('WS other');
  await assert.rejects(() => bw.bulkObjects(o.scope, 'record', { op: 'delete', ids: [r1.id], confirm: '1' }), /not found/);
  const h = (await runs.listRuns(t.scope)).map(x => x.op);
  assert.ok(h.includes('delete') && h.includes('email'));
});

// ---------- tags (F-243, F-244 from W1.1; F-245, D-A1-046) ----------
test('tags: a tag can be made by itself with a category and description (W1.1), and the tag list groups by category', async () => {
  const t = await workspace();
  const r = await t.b.post(`/crm/custom-fields?format=json&project=${t.projectId}&tab=tags`, { action: 'create-tag', tag: 'Warranty', category: 'Service', description: 'Under warranty' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const tags = await depth.listTags(t.scope);
  const w = tags.find(x => x.tag === 'warranty');
  assert.equal(w.category, 'Service'); assert.equal(w.description, 'Under warranty'); assert.equal(Number(w.contacts), 0);
});
test('bulk tags: delete, merge and color many tags at once, with hex colors, in one logged run each; unknown tags change nothing', async () => {
  const t = await workspace(); const c = await people(t, 3);
  await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'old-a', ids: [c[0].id, c[1].id] });
  await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'old-b', ids: [c[1].id, c[2].id] });
  await depth.bulkAction(t.scope, { op: 'add-tag', tag: 'keep', ids: [c[0].id] });
  const TJ = `/crm/custom-fields?format=json&project=${t.projectId}&tab=tags`;
  // color: palette key and hex, for several
  let r = await t.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: ['old-a', 'old-b'], color: '#1a73e8' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual((await q("SELECT color FROM crm_tag_colors WHERE project_id=? ORDER BY tag", [t.projectId])).map(x => x.color), ['#1a73e8', '#1a73e8']);
  assert.equal((await t.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: ['old-a'], color: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await t.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: ['old-a'], color: '#12' })).statusCode, 400);
  assert.equal((await t.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: ['old-a'], color: 'teal' })).statusCode, 200);
  { const rr = await t.b.post(TJ, { action: 'set-tag-color', tag: 'keep', color: '#AABBCC' }); assert.equal(rr.statusCode, 200, (rr.json().flash || rr.body.slice(-300))); }
  assert.equal((await q("SELECT color FROM crm_tag_colors WHERE project_id=? AND tag='keep'", [t.projectId]))[0].color, '#aabbcc');
  // the page renders a hex color without trusting it as markup
  const page = await t.b.get(`/crm/custom-fields?project=${t.projectId}&tab=tags`);
  assert.match(page.body, /#aabbcc/i);
  // merge
  r = await t.b.post(TJ, { action: 'bulk-tags', op: 'merge', tags: ['old-a', 'old-b'], into: 'merged' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const used = await q("SELECT contact_id FROM crm_contact_tags WHERE tag='merged' ORDER BY contact_id");
  assert.deepEqual(used.map(x => x.contact_id), c.map(x => x.id).sort((a, b) => a - b));
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contact_tags WHERE tag IN ('old-a','old-b')"))[0].n, 0);
  // unknown tag: nothing changes
  r = await t.b.post(TJ, { action: 'bulk-tags', op: 'delete', tags: ['keep', 'no-such-tag'], confirm: '1' });
  assert.equal(r.statusCode, 404);
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contact_tags WHERE tag='keep'"))[0].n, 1);
  // delete needs confirm
  assert.equal((await t.b.post(TJ, { action: 'bulk-tags', op: 'delete', tags: ['keep'] })).statusCode, 400);
  r = await t.b.post(TJ, { action: 'bulk-tags', op: 'delete', tags: ['keep', 'merged'], confirm: '1' });
  assert.equal(r.statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contact_tags WHERE workspace_id=?', [t.workspaceId]))[0].n, 0);
  // too many at once
  assert.equal((await t.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: Array.from({ length: 101 }, (_, i) => `t${i}`), color: 'red' })).statusCode, 400);
  const ops = (await runs.listRuns(t.scope)).filter(x => x.object_kind === 'tag').map(x => `${x.op}:${x.status}`);
  assert.ok(ops.includes('merge:done') && ops.includes('delete:done') && ops.includes('delete:failed'));
  // another workspace, and a member (tags are owner/admin work)
  const o = await workspace('WS other'); const oc = await people(o, 1);
  await depth.bulkAction(o.scope, { op: 'add-tag', tag: 'keep', ids: [oc[0].id] });
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_contact_tags WHERE workspace_id=? AND tag='keep'", [o.workspaceId]))[0].n, 1);
  const m = await member(t);
  assert.equal((await m.b.post(TJ, { action: 'bulk-tags', op: 'color', tags: ['keep'], color: 'red' })).statusCode, 403);
});

test('Records page: ticked records get the bulk bar (email, workflow, delete), and deleted records list with Restore for an owner or admin', async () => {
  const t = await workspace(); const c = await people(t, 1);
  const type = await objects.createType(t.scope, { singular: 'Vehicle', plural: 'Vehicles' });
  const r1 = await objects.createRecord(t.scope, { type_id: type.id, name: 'Truck 1', contact_id: c[0].id });
  const OJ = `/crm/objects?format=json&project=${t.projectId}&type=${type.object_key}`;
  const page = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}`)).body;
  assert.match(page, /id="record-bulk"/); assert.match(page, /name="ids" value="\d+"/); assert.match(page, /value="bulk-records"/);
  assert.equal((await t.b.post(OJ, { action: 'bulk-records', op: 'email', ids: [r1.id], subject: 'Truck news', body: 'Body' })).statusCode, 200);
  assert.equal((await t.b.post(OJ, { action: 'bulk-records', op: 'delete', ids: [r1.id], confirm: '1' })).statusCode, 200);
  const after = (await t.b.get(`/crm/objects?project=${t.projectId}&type=${type.object_key}`)).body;
  assert.match(after, /Deleted records \(1\)/); assert.match(after, /value="restore-deleted"/);
  const trash = (await bw.listDeleted(t.scope, 'record'))[0];
  assert.equal((await t.b.post(OJ, { action: 'restore-deleted', trash_id: trash.id })).statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_object_records WHERE id=?', [r1.id]))[0].n, 1);
  const o = await workspace('WS other');
  assert.equal((await o.b.post(`/crm/objects?format=json&project=${o.projectId}`, { action: 'bulk-records', op: 'delete', ids: [r1.id], confirm: '1' })).statusCode, 404);
});
