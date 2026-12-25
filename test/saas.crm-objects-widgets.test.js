// GHL parity wave 2, lane 18 (database): custom objects (record types, fields, records, links) and custom dashboard widgets
// (tables with custom-field columns, metrics, copy, delete), including workspace isolation, roles and validation.
// Needs the test database (CI).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const PROPERTY = { action: 'create-type', singular: 'Property', plural: 'Properties', name_label: 'Address' };

async function propertyType(a) {
  const t = await a.must('objects', PROPERTY);
  await a.must('objects', { action: 'add-field', type_id: t.id, label: 'Square feet', field_type: 'number' });
  await a.must('objects', { action: 'add-field', type_id: t.id, label: 'Kind', field_type: 'select', options: 'House,Duplex,Shop' });
  await a.must('objects', { action: 'add-field', type_id: t.id, label: 'Owner phone', field_type: 'text', required: '1' });
  return t;
}

test('record types: owner defines one, keys are unique and not built-in, members cannot define, other workspaces see nothing', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const t = await a.must('objects', PROPERTY);
  assert.equal(t.object_key, 'properties');
  assert.equal((await a.act('objects', PROPERTY)).statusCode, 409, 'same key twice');
  assert.equal((await a.act('objects', { ...PROPERTY, singular: 'Contact', plural: 'Contacts' })).statusCode, 400, 'a built-in name');
  assert.equal((await a.act('objects', { ...PROPERTY, object_key: 'Bad Key' })).statusCode, 400);
  assert.equal((await m.act('objects', { ...PROPERTY, plural: 'Vehicles', singular: 'Vehicle' })).statusCode, 403, 'members cannot define record types');
  assert.equal((await m.read('objects')).extra.types.length, 1, 'members can read them');
  assert.deepEqual((await b.read('objects')).extra.types, [], 'another workspace sees none');
  assert.equal((await b.act('objects', { action: 'add-field', type_id: t.id, label: 'Sneaky', field_type: 'text' })).statusCode, 404, 'cannot add a field to a foreign type');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_custom_fields WHERE object_type=?", [`o${t.id}`])).n), 0);
  // The same key is free in another workspace.
  assert.equal((await b.must('objects', PROPERTY)).object_key, 'properties');
});

test('fields reuse the custom-field engine: types, required, dropdown choices, show-if, archived fields keep the record readable', async () => {
  const a = await tenant('owner-a@example.com');
  const t = await propertyType(a);
  const fields = (await a.read('objects', '&type=properties&tab=fields')).extra.fields;
  assert.deepEqual(fields.map((f) => [f.field_key, f.field_type, Number(f.required)]), [['square_feet', 'number', 0], ['kind', 'select', 0], ['owner_phone', 'text', 1]]);
  assert.equal((await a.act('objects', { action: 'add-field', type_id: t.id, label: 'Square feet', field_type: 'number' })).statusCode, 409, 'duplicate key');
  assert.equal((await a.act('objects', { action: 'add-field', type_id: t.id, label: 'Roof', field_type: 'select' })).statusCode, 400, 'a dropdown needs choices');
  assert.equal((await a.act('objects', { action: 'add-field', type_id: 999999, label: 'Nope', field_type: 'text' })).statusCode, 404);
  // The generic custom-field engine refuses a record type that is not this project's.
  assert.equal((await a.act('custom-fields', { action: 'create-field', object_type: 'o999999', label: 'Ghost', field_type: 'text' })).statusCode, 404);
  assert.equal((await a.act('custom-fields', { action: 'create-field', object_type: 'o', label: 'Ghost', field_type: 'text' })).statusCode, 400);
  // Show-if: only for a Duplex.
  await a.must('objects', { action: 'add-field', type_id: t.id, label: 'Unit count', field_type: 'number', show_if_field: 'kind', show_if_value: 'Duplex' });
  const rec = await a.must('objects', { action: 'create-record', type_id: t.id, name: '12 Oak St', cf_owner_phone: '859-555-0101', cf_kind: 'House', cf_unit_count: '2' });
  const vals = (await a.read('objects', `&type=properties&record=${rec.id}`)).extra.record.values;
  assert.equal(vals.kind, 'House'); assert.equal(vals.unit_count, undefined, 'a hidden field keeps no value');
  await a.must('objects', { action: 'update-record', type_id: t.id, record_id: rec.id, name: '12 Oak St', cf_kind: 'Duplex', cf_unit_count: '2', cf_owner_phone: '859-555-0101' });
  assert.equal((await a.read('objects', `&type=properties&record=${rec.id}`)).extra.record.values.unit_count, '2');
  const sf = fields.find((f) => f.field_key === 'owner_phone');
  await a.must('objects', { action: 'update-field', type_id: t.id, field_id: sf.id, label: 'Owner phone', archived: '1' });
  assert.equal((await a.read('objects', `&type=properties&record=${rec.id}`)).extra.record.name, '12 Oak St');
});

test('records: required and typed values are enforced, edits are revision-checked, archive hides, search finds', async () => {
  const a = await tenant('owner-a@example.com');
  const t = await propertyType(a);
  assert.equal((await a.act('objects', { action: 'create-record', type_id: t.id, name: 'No phone', cf_kind: 'House' })).statusCode, 400, 'required field missing');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_object_records')).n), 0, 'a refused create leaves nothing behind');
  assert.equal((await a.act('objects', { action: 'create-record', type_id: t.id, name: 'Bad num', cf_owner_phone: '1', cf_square_feet: 'lots' })).statusCode, 400);
  assert.equal((await a.act('objects', { action: 'create-record', type_id: t.id, name: 'Bad choice', cf_owner_phone: '1', cf_kind: 'Castle' })).statusCode, 400);
  assert.equal((await a.act('objects', { action: 'create-record', type_id: t.id, name: 'x'.repeat(191), cf_owner_phone: '1' })).statusCode, 400);
  assert.equal((await a.act('objects', { action: 'create-record', type_id: t.id, name: ' ', cf_owner_phone: '1' })).statusCode, 400);
  const r1 = await a.must('objects', { action: 'create-record', type_id: t.id, name: '12 Oak St', cf_owner_phone: '859-555-0101', cf_square_feet: '1800', cf_kind: 'House' });
  await a.must('objects', { action: 'create-record', type_id: t.id, name: '9 Elm Ct', cf_owner_phone: '859-555-0102', cf_square_feet: '2400' });
  let list = (await a.read('objects', '&type=properties')).extra.records;
  assert.deepEqual(list.map((r) => r.name), ['9 Elm Ct', '12 Oak St']);
  assert.equal(list[1].values.square_feet, '1800');
  assert.deepEqual((await a.read('objects', '&type=properties&search=oak')).extra.records.map((r) => r.name), ['12 Oak St']);
  assert.equal((await a.read('objects', '&type=properties&search=%25')).extra.records.length, 0, 'search is not a wildcard');
  const rev = (await a.read('objects', `&type=properties&record=${r1.id}`)).extra.record.revision;
  await a.must('objects', { action: 'update-record', type_id: t.id, record_id: r1.id, revision: String(rev), name: '12 Oak Street', cf_owner_phone: '859-555-0101' });
  assert.equal((await a.act('objects', { action: 'update-record', type_id: t.id, record_id: r1.id, revision: String(rev), name: 'Stale edit' })).statusCode, 409, 'stale revision');
  await a.must('objects', { action: 'update-record', type_id: t.id, record_id: r1.id, name: '12 Oak Street', archived: '1' });
  list = (await a.read('objects', '&type=properties')).extra.records;
  assert.deepEqual(list.map((r) => r.name), ['9 Elm Ct']);
  assert.deepEqual((await a.read('objects', '&type=properties&archived=1')).extra.records.map((r) => r.name), ['12 Oak Street']);
});

test('links: a record links to a contact, opportunity and company of the same project only; both sides list it; unlinking works', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const t = await propertyType(a);
  const rec = await a.must('objects', { action: 'create-record', type_id: t.id, name: '12 Oak St', cf_owner_phone: '859-555-0101' });
  const c = await a.must('contacts', { action: 'create', name: 'Dee Owner', email: 'dee@example.com' });
  const co = await a.must('companies', { action: 'create-company', name: 'Oak Holdings' });
  const stages = (await a.read('pipelines')).extra.stages;
  const deal = await a.must('pipelines', { action: 'create-deal', title: 'Oak re-roof', contact_id: c.id, stage_id: stages[0].id, amount_cents: 500000 });
  const bc = await b.must('contacts', { action: 'create', name: 'Foreign Person', email: 'f@example.com' });
  for (const [kind, id] of [['contact', c.id], ['opportunity', deal.id], ['company', co.id]]) await a.must('objects', { action: 'add-link', type_id: t.id, record_id: rec.id, target_kind: kind, target_id: id });
  assert.equal((await a.act('objects', { action: 'add-link', type_id: t.id, record_id: rec.id, target_kind: 'contact', target_id: bc.id })).statusCode, 404, 'a contact of another workspace');
  assert.equal((await a.act('objects', { action: 'add-link', type_id: t.id, record_id: rec.id, target_kind: 'invoice', target_id: 1 })).statusCode, 400);
  await a.must('objects', { action: 'add-link', type_id: t.id, record_id: rec.id, target_kind: 'contact', target_id: c.id });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_object_links WHERE record_id=?', [rec.id])).n), 3, 'linking twice keeps one row');
  const shown = (await a.read('objects', `&type=properties&record=${rec.id}`)).extra.record.links;
  assert.deepEqual(shown.map((l) => [l.kind, l.label]), [['contact', 'Dee Owner'], ['opportunity', 'Oak re-roof'], ['company', 'Oak Holdings']]);
  const { recordsLinkedTo, listRecords } = await import('../src/crm/custom-objects.js');
  const scope = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  assert.deepEqual((await recordsLinkedTo(scope, 'contact', c.id)).map((r) => r.name), ['12 Oak St']);
  assert.deepEqual((await listRecords(scope, 'properties', { link: { kind: 'company', id: co.id } })).items.map((r) => r.name), ['12 Oak St']);
  assert.deepEqual((await listRecords(scope, 'properties', { link: { kind: 'company', id: co.id + 1000 } })).items, []);
  // Another workspace cannot link, unlink or edit this record.
  assert.equal((await b.act('objects', { action: 'remove-link', record_id: rec.id, target_kind: 'contact', target_id: c.id })).statusCode, 404);
  assert.equal((await b.act('objects', { action: 'update-record', record_id: rec.id, name: 'Hijacked' })).statusCode, 404);
  assert.equal((await b.act('objects', { action: 'create-record', type_id: t.id, name: 'Into a foreign type' })).statusCode, 404);
  assert.equal((await one('SELECT name FROM crm_object_records WHERE id=?', [rec.id])).name, '12 Oak St');
  await a.must('objects', { action: 'remove-link', type_id: t.id, record_id: rec.id, target_kind: 'company', target_id: co.id });
  assert.equal((await a.read('objects', `&type=properties&record=${rec.id}`)).extra.record.links.length, 2);
  // A member can add and link records but not define a type.
  const m = await addUser(a, 'member', 'member@example.com');
  await m.must('objects', { action: 'create-record', type_id: t.id, name: 'Member entry', cf_owner_phone: '1' });
  assert.equal((await m.act('objects', { action: 'update-type', type_id: t.id, singular: 'Thing' })).statusCode, 403);
});

test('pages render: record types, fields, records and the widget builder', async () => {
  const a = await tenant('owner-a@example.com');
  const t = await propertyType(a);
  await a.must('objects', { action: 'create-record', type_id: t.id, name: '<b>12 Oak</b>', cf_owner_phone: '859-555-0101' });
  for (const [path, text] of [['', 'New record type'], ['&type=properties', '12 Oak'], ['&type=properties&tab=fields', 'Add a field to Properties']]) {
    const r = await a.b.get(`/crm/objects?project=${a.projectId}${path}`);
    assert.equal(r.statusCode, 200, path); assert.ok(r.body.includes(text), `${path} shows ${text}`);
  }
  const html = (await a.b.get(`/crm/objects?project=${a.projectId}&type=properties`)).body;
  assert.ok(!html.includes('<b>12 Oak</b>') && html.includes('&lt;b&gt;12 Oak&lt;/b&gt;'), 'record names are escaped');
  const w = await a.b.get(`/crm/dashboard-widgets?project=${a.projectId}&source=o${t.id}`);
  assert.equal(w.statusCode, 200); assert.ok(w.body.includes('New widget') && w.body.includes('Square feet'));
});

// ---------- dashboard widgets ----------
async function seedWidgetData(a) {
  const t = await propertyType(a);
  for (const [name, sf, kind] of [['12 Oak St', '1800', 'House'], ['9 Elm Ct', '2400', 'House'], ['4 Pine Rd', '1000', 'Duplex'], ['No size', '', 'Shop']]) {
    await a.must('objects', { action: 'create-record', type_id: t.id, name, cf_owner_phone: '859-555-0100', cf_square_feet: sf, cf_kind: kind });
  }
  return t;
}
const section = (vm, key) => vm.extra.sections.find((s) => s.key === key);

test('widgets: a custom-object metric, split by a dropdown, shows only this workspace\'s numbers', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const t = await seedWidgetData(a);
  const other = await propertyType(b);
  await b.must('objects', { action: 'create-record', type_id: other.id, name: 'Foreign', cf_owner_phone: '1', cf_square_feet: '99999' });
  const w = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Total square feet', source: `o${t.id}`, agg: 'sum', field: 'square_feet', group_by: 'kind' });
  assert.match(w.key, /^cw_\d+$/);
  await a.must('dashboard', { action: 'add-widget', widget: w.key });
  const vm = await a.read('dashboard', '&range=1m');
  const sec = section(vm, w.key);
  assert.equal(sec.title, 'Total square feet');
  assert.equal(sec.kpis[0].value, '5,200', 'sum of 1800 + 2400 + 1000; the record with no size adds nothing');
  assert.match(sec.kpis[0].sub, /4 properties/);
  assert.deepEqual(sec.tables[0].rows.map((r) => [r.group, r.rows, r.shown]), [['House', 2, '4,200'], ['Duplex', 1, '1,000'], ['Shop', 1, '0']]);
  const avg = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Average size', source: `o${t.id}`, agg: 'avg', field: 'square_feet' });
  await a.must('dashboard', { action: 'add-widget', widget: avg.key });
  assert.equal(section(await a.read('dashboard', '&range=1m'), avg.key).kpis[0].value, '1,733.33', 'average of the three that have a size');
  // The other workspace's dashboard never shows this widget, and it cannot add it.
  assert.equal(section(await b.read('dashboard', '&range=1m'), w.key), undefined);
  await b.act('dashboard', { action: 'add-widget', widget: w.key });
  assert.equal(section(await b.read('dashboard', '&range=1m'), w.key), undefined, 'a foreign widget key is dropped on read');
  assert.equal((await b.act('dashboard-widgets', { action: 'duplicate-widget', widget_id: w.id })).statusCode, 404);
  assert.equal((await b.act('dashboard-widgets', { action: 'delete-widget', widget_id: w.id })).statusCode, 404);
});

test('widgets: a table shows custom fields as columns, honors limit and order, drops an archived field instead of breaking', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof type', field_type: 'select', options: 'Shingle,Metal,TPO' });
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Sq ft', field_type: 'number' });
  const names = ['Cy', 'Al', 'Bo'];
  for (const [i, n] of names.entries()) {
    const c = await a.must('contacts', { action: 'create', name: n, email: `${n.toLowerCase()}@example.com` });
    await a.must('contacts', { action: 'save-fields', contact_id: c.id, cf_roof_type: ['Metal', 'TPO', 'Shingle'][i], cf_sq_ft: String((i + 1) * 100) });
  }
  const w = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'table', title: 'Roofs', source: 'contacts', columns: ['name', 'cf:roof_type', 'cf:sq_ft'], limit: '2', sort: 'name' });
  await a.must('dashboard', { action: 'add-widget', widget: w.key });
  let sec = section(await a.read('dashboard', '&range=1m'), w.key);
  assert.deepEqual(sec.tables[0].columns.map((c) => c.label), ['Name', 'Roof type', 'Sq ft']);
  assert.deepEqual(sec.tables[0].rows.map((r) => [r.name, r.c_roof_type, r.c_sq_ft]), [['Al', 'TPO', '200'], ['Bo', 'Shingle', '300']], 'two rows, by name');
  assert.equal((await a.act('dashboard-widgets', { action: 'create-widget', kind: 'table', title: 'Bad', source: 'contacts', columns: ['cf:nope'] })).statusCode, 400);
  assert.equal((await a.act('dashboard-widgets', { action: 'create-widget', kind: 'table', title: 'Bad', source: 'contacts', columns: ['password_hash'] })).statusCode, 400);
  assert.equal((await a.act('dashboard-widgets', { action: 'create-widget', kind: 'table', title: '', source: 'contacts' })).statusCode, 400);
  const f = (await a.read('custom-fields', '&tab=contact')).extra.fields.find((x) => x.field_key === 'sq_ft');
  await a.must('custom-fields', { action: 'update-field', field_id: f.id, label: 'Sq ft', archived: '1' });
  sec = section(await a.read('dashboard', '&range=1m'), w.key);
  assert.deepEqual(sec.tables[0].columns.map((c) => c.label), ['Name', 'Roof type'], 'the archived field drops out');
});

test('widgets: money is hidden from a role without money.view; opportunity metrics read the real amounts', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Dee' });
  const stages = (await a.read('pipelines')).extra.stages;
  await a.must('pipelines', { action: 'create-deal', title: 'One', contact_id: c.id, stage_id: stages[0].id, amount_cents: 100000 });
  await a.must('pipelines', { action: 'create-deal', title: 'Two', contact_id: c.id, stage_id: stages[0].id, amount_cents: 250050 });
  const w = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Pipeline value', source: 'opportunities', agg: 'sum', field: 'amount', group_by: 'status' });
  await a.must('dashboard', { action: 'add-widget', widget: w.key });
  assert.equal(section(await a.read('dashboard', '&range=1m'), w.key).kpis[0].value, '$3,500.50');
  const count = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Open deals', source: 'opportunities', agg: 'count', status: 'open' });
  await a.must('dashboard', { action: 'add-widget', widget: count.key });
  assert.equal(section(await a.read('dashboard', '&range=1m'), count.key).kpis[0].value, '2');
  await q("UPDATE crm_opportunities SET status='won' WHERE title='One' AND workspace_id=?", [a.workspaceId]);
  assert.equal(section(await a.read('dashboard', '&range=1m'), count.key).kpis[0].value, '1');
  assert.equal((await a.act('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Bad', source: 'contacts', agg: 'sum', field: 'amount' })).statusCode, 400);
  const tbl = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'table', title: 'Deals', source: 'opportunities', columns: ['title', 'amount'] });
  await a.must('dashboard', { action: 'add-widget', widget: tbl.key });
  assert.deepEqual(section(await a.read('dashboard', '&range=1m'), tbl.key).tables[0].rows.map((r) => r.amount).sort(), ['$1,000.00', '$2,500.50']);
  // A role that cannot see money gets counts, never sums or amounts.
  const team = await import('../src/field/team.js');
  const crew = await addUser(a, 'member', 'crew@example.com');
  const sc = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId };
  await team.seedDefaultRoles(sc);
  const role = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [a.workspaceId]);
  await team.setUserRole(sc, { user_id: crew.userId, role_id: role.id });
  for (const key of [w.key, count.key, tbl.key]) await crew.must('dashboard', { action: 'add-widget', widget: key });
  const r = await crew.b.get(`/crm/dashboard?format=json&project=${a.projectId}&range=1m`);
  assert.equal(r.statusCode, 200, r.body);
  const vm = r.json();
  assert.equal(section(vm, w.key).kpis[0].value, 'Hidden');
  assert.equal(section(vm, count.key).kpis[0].value, '1', 'a count is not money');
  assert.deepEqual(section(vm, tbl.key).tables[0].columns.map((c) => c.label), ['Title'], 'the amount column is left out');
  assert.doesNotMatch(JSON.stringify(section(vm, w.key)) + JSON.stringify(section(vm, tbl.key)), /\$\d/);
});

test('widgets: copy, rename, delete; a copy is independent; delete removes it from every saved layout', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const w = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'All contacts', source: 'contacts' });
  await a.must('dashboard', { action: 'add-widget', widget: w.key });
  assert.equal((await m.act('dashboard-widgets', { action: 'duplicate-widget', widget_id: w.id })).statusCode, 403, 'members cannot build widgets');
  assert.equal((await m.act('dashboard', { action: 'duplicate-widget', widget: w.key })).statusCode, 403);
  const dup = await a.must('dashboard', { action: 'duplicate-widget', widget: w.key });
  assert.ok(dup.widgets.includes(w.key));
  const rows = await q('SELECT id, title FROM crm_custom_widgets WHERE workspace_id=? ORDER BY id', [a.workspaceId]);
  assert.deepEqual(rows.map((r) => r.title), ['All contacts', 'All contacts (copy)']);
  const copyKey = `cw_${rows[1].id}`;
  assert.deepEqual(dup.widgets.slice(dup.widgets.indexOf(w.key), dup.widgets.indexOf(w.key) + 2), [w.key, copyKey], 'the copy sits next to the original');
  await a.must('dashboard-widgets', { action: 'update-widget', widget_id: rows[1].id, title: 'Renamed copy' });
  assert.equal((await one('SELECT title FROM crm_custom_widgets WHERE id=?', [rows[1].id])).title, 'Renamed copy');
  assert.equal((await one('SELECT title FROM crm_custom_widgets WHERE id=?', [rows[0].id])).title, 'All contacts', 'the original is untouched');
  await a.must('dashboard-widgets', { action: 'delete-widget', widget_id: rows[0].id });
  const vm = await a.read('dashboard', '&range=1m');
  assert.equal(section(vm, w.key), undefined);
  assert.ok(section(vm, copyKey), 'the copy stays');
  assert.ok(!JSON.parse((await one('SELECT widgets FROM crm_dashboard_layouts WHERE workspace_id=?', [a.workspaceId])).widgets).includes(w.key));
  assert.equal((await a.act('dashboard', { action: 'add-widget', widget: 'cw_0' })).statusCode, 400);
  assert.equal((await a.act('dashboard', { action: 'duplicate-widget', widget: 'tasks' })).statusCode, 400, 'built-in widgets are not copied');
});

test('saved metrics: named once, shown as a widget, deleted; the builder refuses a number field that is not one', async () => {
  const a = await tenant('owner-a@example.com');
  const t = await seedWidgetData(a);
  const mm = await a.must('dashboard-widgets', { action: 'save-metric', name: 'Average size', source: `o${t.id}`, agg: 'avg', field: 'square_feet' });
  assert.equal((await a.act('dashboard-widgets', { action: 'save-metric', name: 'Average size', source: `o${t.id}`, agg: 'count' })).statusCode, 409);
  assert.equal((await a.act('dashboard-widgets', { action: 'save-metric', name: 'Bad', source: `o${t.id}`, agg: 'sum', field: 'kind' })).statusCode, 400);
  const w = await a.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: 'Average size', metric_id: mm.id });
  await a.must('dashboard', { action: 'add-widget', widget: w.key });
  assert.equal(section(await a.read('dashboard', '&range=1m'), w.key).kpis[0].value, '1,733.33');
  await a.must('dashboard-widgets', { action: 'delete-metric', metric_id: mm.id });
  assert.equal((await a.read('dashboard-widgets')).extra.metrics.length, 0);
  assert.equal(section(await a.read('dashboard', '&range=1m'), w.key).kpis[0].value, '1,733.33', 'a widget keeps its own copy of the calculation');
  // Archiving the record type's field a widget uses says so instead of failing the page.
  const f = (await a.read('objects', '&type=properties&tab=fields')).extra.fields.find((x) => x.field_key === 'square_feet');
  await a.must('objects', { action: 'update-field', type_id: t.id, field_id: f.id, label: 'Square feet', archived: '1' });
  const sec = section(await a.read('dashboard', '&range=1m'), w.key);
  assert.match(sec.note, /was removed/);
});
