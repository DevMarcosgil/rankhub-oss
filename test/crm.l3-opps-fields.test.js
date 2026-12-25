// Lane 3 (GHL parity, 2026-10-19): color-coded tags (GHL-112), conditional custom fields (GHL-108), custom call
// dispositions + manual call log (GHL-372). Runs against the test database like the other CRM suites.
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
const contact = (t, name, extra = {}) => t.must('contacts', { action: 'create', name, ...extra });
const deal = async (t, title, contactId) => {
  const stage = (await t.read('pipelines')).extra.stages[0].id;
  return t.must('pipelines', { action: 'create-deal', title, contact_id: contactId, stage_id: stage });
};

test('tag colors: owner sets a palette color, members cannot, bad colors refused, color follows rename and goes on delete', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const c = await contact(a, 'Pat Hot');
  await a.must('contacts', { action: 'save-tags', contact_id: c.id, tags: 'hot, storm' });
  assert.equal((await m.act('custom-fields', { action: 'set-tag-color', tag: 'hot', color: 'red' })).statusCode, 403, 'members cannot recolor tags');
  assert.equal((await a.act('custom-fields', { action: 'set-tag-color', tag: 'hot', color: 'url(x)' })).statusCode, 400, 'only a palette color or #rrggbb (W1.2 allows hex, D-A1-046)');
  assert.equal((await a.act('custom-fields', { action: 'set-tag-color', tag: 'hot', color: 'red;x' })).statusCode, 400);
  assert.deepEqual(await a.must('custom-fields', { action: 'set-tag-color', tag: 'Hot', color: 'red' }), { tag: 'hot', color: 'red' });
  const tags = (await a.read('custom-fields', '&tab=tags')).extra.tags;
  assert.equal(tags.find(t => t.tag === 'hot').color, 'red');
  assert.equal(tags.find(t => t.tag === 'storm').color, null);
  // A color can be chosen before anyone uses the tag.
  await a.must('custom-fields', { action: 'set-tag-color', tag: 'vip', color: 'purple' });
  assert.equal(Number((await a.read('custom-fields', '&tab=tags')).extra.tags.find(t => t.tag === 'vip').contacts), 0);
  // Contacts list carries the colors and the page renders the chip class.
  assert.equal((await a.read('contacts')).extra.tagColors.hot, 'red');
  const html = await a.b.get(`/crm/contacts?project=${a.projectId}`);
  assert.match(html.body, /chip tag-c-red/);
  // Rename keeps the color, delete drops it.
  await a.must('custom-fields', { action: 'rename-tag', tag: 'hot', new_tag: 'hot-lead' });
  const renamed = await a.read('custom-fields', '&tab=tags');
  assert.equal(renamed.extra.tags.find(t => t.tag === 'hot-lead').color, 'red');
  assert.equal(renamed.extra.tags.find(t => t.tag === 'hot'), undefined);
  await a.must('custom-fields', { action: 'delete-tag', tag: 'hot-lead' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tag_colors WHERE tag=?', ['hot-lead'])).n), 0);
  // Clearing a color.
  await a.must('custom-fields', { action: 'set-tag-color', tag: 'vip', color: '' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tag_colors WHERE tag=?', ['vip'])).n), 0);
});

test('tag colors: opportunity cards show the contact tags in their colors, and workspaces do not share colors', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const ca = await contact(a, 'Pat Hot'); const cb = await contact(b, 'Other Hot');
  await a.must('contacts', { action: 'save-tags', contact_id: ca.id, tags: 'hot' });
  await b.must('contacts', { action: 'save-tags', contact_id: cb.id, tags: 'hot' });
  await a.must('custom-fields', { action: 'set-tag-color', tag: 'hot', color: 'orange' });
  await deal(a, 'Roof repair', ca.id); await deal(b, 'Gutter job', cb.id);
  const board = await a.read('pipelines');
  assert.deepEqual(board.extra.items[0].tags, ['hot']);
  assert.equal(board.extra.tagColors.hot, 'orange');
  const page = await a.b.get(`/crm/opportunities?project=${a.projectId}`);
  assert.match(page.body, /chip tag-c-orange/);
  const other = await b.read('pipelines');
  assert.deepEqual(other.extra.tagColors, {}, 'workspace B has no colors');
  assert.doesNotMatch((await b.b.get(`/crm/opportunities?project=${b.projectId}`)).body, /tag-c-orange/);
  assert.equal((await b.read('custom-fields', '&tab=tags')).extra.tags.find(t => t.tag === 'hot').color, null);
});

test('conditional fields: rule validation, hidden fields are not required or stored, visible ones are validated', async () => {
  const a = await tenant('owner-a@example.com');
  const svc = await a.must('custom-fields', { action: 'create-field', object_type: 'opportunity', label: 'Service', field_type: 'select', options: 'Roofing, Gutters' });
  assert.equal(svc.field_key, 'service');
  const bad = (extra) => a.act('custom-fields', { action: 'create-field', object_type: 'opportunity', label: 'Roof type', field_type: 'text', ...extra });
  assert.equal((await bad({ show_if_field: 'missing', show_if_value: 'x' })).statusCode, 400, 'unknown controller');
  assert.equal((await bad({ show_if_field: 'service', show_if_value: 'Siding' })).statusCode, 400, 'value must be one of the dropdown choices');
  assert.equal((await bad({ show_if_field: 'service' })).statusCode, 400, 'a value is needed');
  assert.equal((await a.act('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof type', field_type: 'text', show_if_field: 'service', show_if_value: 'Roofing' })).statusCode, 400, 'the controller must be on the same record type');
  const roof = await a.must('custom-fields', { action: 'create-field', object_type: 'opportunity', label: 'Roof type', field_type: 'text', required: '1', show_if_field: 'service', show_if_value: 'Roofing' });
  const listed = (await a.read('custom-fields', '&tab=opportunity')).extra.fields.find(f => f.field_key === roof.field_key);
  assert.equal(listed.show_if_field, 'service'); assert.equal(listed.show_if_value, 'Roofing');
  // No loops, no self-reference.
  assert.equal((await a.act('custom-fields', { action: 'update-field', object_type: 'opportunity', field_id: svc.id, label: 'Service', show_if_field: 'roof_type', show_if_value: 'x' })).statusCode, 400, 'two fields cannot depend on each other');
  assert.equal((await a.act('custom-fields', { action: 'update-field', object_type: 'opportunity', field_id: roof.id, label: 'Roof type', show_if_field: 'roof_type', show_if_value: 'x' })).statusCode, 400);

  const c = await contact(a, 'Jordan Smith'); const d = await deal(a, 'Job', c.id);
  const save = (extra) => a.act('pipelines', { action: 'save-fields', opportunity_id: d.id, ...extra });
  // Service = Gutters: Roof type is hidden, so it is not required and a value sent anyway is dropped.
  assert.equal((await save({ cf_service: 'Gutters', cf_roof_type: '' })).statusCode, 200, 'a hidden required field does not block the save');
  assert.equal((await save({ cf_service: 'Gutters', cf_roof_type: 'Shingle' })).statusCode, 200);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE f.field_key='roof_type'")).n), 0, 'hidden value not stored');
  // Service = Roofing: Roof type is shown, so the required rule applies.
  assert.equal((await save({ cf_service: 'Roofing', cf_roof_type: '' })).statusCode, 400);
  assert.equal((await save({ cf_service: 'Roofing', cf_roof_type: 'TPO' })).statusCode, 200);
  const vals = async () => (await a.read('pipelines')).extra.dealFields[d.id];
  assert.deepEqual(await vals(), { service: 'Roofing', roof_type: 'TPO' });
  // Changing the controller later clears the value the form no longer shows.
  assert.equal((await save({ cf_service: 'Gutters' })).statusCode, 200);
  assert.deepEqual(await vals(), { service: 'Gutters' });
  // A hidden select with a bad choice is not validated (it is not shown); a shown one is.
  await a.must('custom-fields', { action: 'create-field', object_type: 'opportunity', label: 'Roof kind', field_type: 'select', options: 'Flat, Pitched', show_if_field: 'service', show_if_value: 'Roofing' });
  assert.equal((await save({ cf_service: 'Gutters', cf_roof_kind: 'Clay' })).statusCode, 200);
  assert.equal((await save({ cf_service: 'Roofing', cf_roof_type: 'TPO', cf_roof_kind: 'Clay' })).statusCode, 400);
  // Removing the rule shows the field always.
  await a.must('custom-fields', { action: 'update-field', object_type: 'opportunity', field_id: roof.id, label: 'Roof type', show_if_field: '' });
  assert.equal((await save({ cf_service: 'Gutters', cf_roof_type: '' })).statusCode, 400, 'required again once always shown');
});

test('conditional fields: rendered with the rule, contact forms follow it, and another workspace cannot use these fields', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Has leak', field_type: 'checkbox' });
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Leak where', field_type: 'text', show_if_field: 'has_leak', show_if_value: '1' });
  const c = await contact(a, 'Pat Leak');
  const page = await a.b.get(`/crm/contacts?project=${a.projectId}&contact=${c.id}`);
  assert.match(page.body, /data-show-field="has_leak" data-show-value="1" hidden/);
  assert.match(page.body, /crm-field-rules\.js/);
  assert.equal((await a.act('contacts', { action: 'save-fields', contact_id: c.id, cf_has_leak: '0', cf_leak_where: 'Garage' })).statusCode, 200);
  assert.deepEqual((await a.read('contacts', `&contact=${c.id}`)).extra.selectedFields, { has_leak: '0' });
  await a.must('contacts', { action: 'save-fields', contact_id: c.id, cf_has_leak: '1', cf_leak_where: 'Garage' });
  assert.deepEqual((await a.read('contacts', `&contact=${c.id}`)).extra.selectedFields, { has_leak: '1', leak_where: 'Garage' });
  // Workspace B has neither the fields nor access to A's records.
  const cb = await contact(b, 'Other Person');
  assert.equal((await b.act('contacts', { action: 'save-fields', contact_id: cb.id, cf_leak_where: 'x' })).statusCode, 400, 'unknown field in B');
  assert.equal((await b.act('contacts', { action: 'save-fields', contact_id: c.id, cf_has_leak: '1' })).statusCode, 404);
  assert.deepEqual((await b.read('custom-fields', '&tab=contact')).extra.fields, []);
});

test('call dispositions: starter labels, owner-defined labels, members log calls, report filters by outcome', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  const starter = (await a.read('custom-fields', '&tab=dispositions')).extra.dispositions;
  assert.ok(starter.length >= 3 && starter.some(d => d.label === 'Left voicemail'), 'starter outcomes exist');
  assert.equal((await m.act('custom-fields', { action: 'create-disposition', label: 'Needs second visit' })).statusCode, 403, 'members cannot define outcomes');
  const mine = await a.must('custom-fields', { action: 'create-disposition', label: 'Needs second visit', color: 'blue' });
  assert.equal((await a.act('custom-fields', { action: 'create-disposition', label: 'Needs second visit' })).statusCode, 409);
  const voicemail = starter.find(d => d.label === 'Left voicemail');
  const c = await contact(a, 'Pat Caller'); const c2 = await contact(a, 'Sam Caller');
  const logged = await m.must('contacts', { action: 'log-call', contact_id: c.id, disposition_id: mine.id, direction: 'outbound', duration_minutes: '4.5', note: 'Wants a visit Friday' });
  assert.ok(logged.id);
  await m.must('contacts', { action: 'log-call', contact_id: c.id, disposition_id: voicemail.id, direction: 'outbound' });
  await m.must('contacts', { action: 'log-call', contact_id: c2.id, disposition_id: voicemail.id, direction: 'inbound', duration_minutes: 1 });
  await m.must('contacts', { action: 'log-call', contact_id: c2.id });
  assert.equal((await m.act('contacts', { action: 'log-call', contact_id: c.id, duration_minutes: '9999' })).statusCode, 400);
  const all = (await a.read('contacts', '&tab=calls')).extra.callReport;
  assert.equal(all.total, 4);
  assert.deepEqual(Object.fromEntries(all.byOutcome.map(r => [r.label, r.calls])), { 'Left voicemail': 2, 'Needs second visit': 1, 'No outcome': 1 });
  assert.equal(all.byOutcome.find(r => r.label === 'Needs second visit').seconds, 270);
  const onlyMine = (await a.read('contacts', `&tab=calls&disposition=${mine.id}`)).extra.callReport;
  assert.equal(onlyMine.calls.length, 1); assert.equal(onlyMine.calls[0].note, 'Wants a visit Friday'); assert.equal(onlyMine.calls[0].disposition, 'Needs second visit');
  assert.equal((await a.read('contacts', '&tab=calls&direction=inbound')).extra.callReport.total, 1);
  assert.equal((await a.read('contacts', '&tab=calls&direction=outbound')).extra.callReport.total, 3);
  assert.equal((await a.read('contacts', `&tab=calls&direction=outbound&disposition=${voicemail.id}`)).extra.callReport.total, 1);
  assert.equal((await a.read('contacts', '&tab=calls&disposition=none')).extra.callReport.total, 1);
  assert.equal((await a.read('contacts', `&contact=${c.id}`)).extra.selectedCalls.length, 2, 'calls show on the contact');
  const html = await a.b.get(`/crm/contacts?project=${a.projectId}&tab=calls`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /Needs second visit/);
  // An archived outcome stays on old calls but cannot be picked again.
  await a.must('custom-fields', { action: 'update-disposition', disposition_id: mine.id, archived: '1' });
  assert.equal((await m.act('contacts', { action: 'log-call', contact_id: c.id, disposition_id: mine.id })).statusCode, 404);
  assert.equal((await a.read('contacts', `&tab=calls&disposition=${mine.id}`)).extra.callReport.total, 1, 'old calls still report under it');
  // Rename keeps its calls.
  await a.must('custom-fields', { action: 'update-disposition', disposition_id: voicemail.id, label: 'Voicemail left' });
  assert.ok((await a.read('contacts', '&tab=calls')).extra.callReport.byOutcome.some(r => r.label === 'Voicemail left' && r.calls === 2));
});

test('call dispositions: workspaces do not see or use each other outcomes, contacts or calls', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const ca = await contact(a, 'Pat A'); const cb = await contact(b, 'Pat B');
  const dispA = await a.must('custom-fields', { action: 'create-disposition', label: 'A only' });
  await a.must('contacts', { action: 'log-call', contact_id: ca.id, disposition_id: dispA.id });
  assert.equal((await b.act('contacts', { action: 'log-call', contact_id: ca.id })).statusCode, 404, 'cannot log on a contact of workspace A');
  assert.equal((await b.act('contacts', { action: 'log-call', contact_id: cb.id, disposition_id: dispA.id })).statusCode, 404, 'cannot use an outcome of workspace A');
  assert.equal((await b.act('custom-fields', { action: 'update-disposition', disposition_id: dispA.id, label: 'Hijacked' })).statusCode, 404);
  assert.equal((await b.read('contacts', '&tab=calls')).extra.callReport.total, 0);
  assert.ok(!(await b.read('custom-fields', '&tab=dispositions')).extra.dispositions.some(d => d.label === 'A only'));
  assert.equal((await a.read('contacts', '&tab=calls')).extra.callReport.total, 1);
});
