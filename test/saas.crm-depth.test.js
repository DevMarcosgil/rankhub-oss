// GHL lane batch B1: companies, custom fields + values, custom values, tags, smart lists, bulk actions, duplicates +
// merge, lost reasons, forecast, and the GoHighLevel-style page layout (title + sub-tabs, stage count + $ total).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const depth = await import('../src/crm/depth.js');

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
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const contact = (t, name, extra = {}) => t.must('contacts', { action: 'create', name, ...extra });

test('companies: create, unique name, link a contact, list counts, filter contacts by company, formula-safe CSV', async () => {
  const a = await tenant('owner-a@example.com');
  const co = await a.must('companies', { action: 'create-company', name: 'Acme Property Management', domain: 'https://acme.example/about', phone: '859-555-0100' });
  assert.equal((await a.act('companies', { action: 'create-company', name: 'Acme Property Management' })).statusCode, 409);
  const c = await contact(a, 'Pat Manager');
  await contact(a, 'Other Person');
  await a.must('contacts', { action: 'set-company', contact_id: c.id, company_id: co.id });
  const list = await a.read('companies');
  assert.equal(list.extra.companies[0].domain, 'acme.example');
  assert.equal(Number(list.extra.companies[0].contacts), 1);
  const filtered = await a.read('contacts', `&company_id=${co.id}`);
  assert.equal(filtered.extra.total, 1); assert.equal(filtered.extra.contacts[0].company_name, 'Acme Property Management');
  await a.must('companies', { action: 'create-company', name: '=HYPERLINK("x")' });
  const csv = await a.b.get(`/crm/export/companies.csv?project=${a.projectId}&all=1`);
  assert.equal(csv.statusCode, 200); assert.match(csv.body, /"'=HYPERLINK/);
  const page = await a.b.get(`/crm/companies?project=${a.projectId}&company=${co.id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Pat Manager/);
});

test('custom fields: owner defines, member fills, values are validated and render as merge fields', async () => {
  const a = await tenant('owner-a@example.com');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof type', field_type: 'select', options: 'Shingle, Metal' })).statusCode, 403, 'members cannot change the schema');
  const f = await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof type', field_type: 'select', options: 'Shingle, Metal, TPO' });
  assert.equal(f.field_key, 'roof_type');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Move-in date', field_type: 'date' });
  assert.equal((await a.act('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Email', field_key: 'email', field_type: 'text' })).statusCode, 400, 'built-in keys are reserved');
  const c = await contact(a, 'Jordan Smith', { email: 'jordan@rankhub-fixtures.com' });
  await m.must('contacts', { action: 'save-fields', contact_id: c.id, cf_roof_type: 'Metal', cf_move_in_date: '2026-11-01' });
  assert.equal((await m.act('contacts', { action: 'save-fields', contact_id: c.id, cf_roof_type: 'Clay' })).statusCode, 400, 'choice must be one of the options');
  assert.equal((await m.act('contacts', { action: 'save-fields', contact_id: c.id, cf_move_in_date: '2026-02-30' })).statusCode, 400, 'impossible date refused');
  assert.equal((await m.act('contacts', { action: 'save-fields', contact_id: c.id, values: JSON.stringify({ nope: 'x' }) })).statusCode, 400, 'unknown key refused');
  const view = await a.read('contacts', `&contact=${c.id}`);
  assert.deepEqual(view.extra.selectedFields, { roof_type: 'Metal', move_in_date: '2026-11-01' });
  await a.must('custom-fields', { action: 'save-custom-value', label: 'Office phone', value_text: '859-555-0199' });
  const text = await depth.renderMergeFields(a.scope, 'Hi {{contact.first_name}}, your {{contact.roof_type}} roof. Call {{custom.office_phone}}.{{custom.missing}}', c.id);
  assert.equal(text, 'Hi Jordan, your Metal roof. Call 859-555-0199.');
  // Clearing a value deletes it.
  await m.must('contacts', { action: 'save-fields', contact_id: c.id, cf_roof_type: '' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_custom_field_values')).n), 1);
});

test('smart lists: saved filters on tags, company, custom field and open deals; bulk actions on a list and on ticked ids', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Lead temp', field_type: 'select', options: 'Hot, Cold' });
  const hot = await contact(a, 'Hot Lead'); const cold = await contact(a, 'Cold Lead'); const third = await contact(a, 'Third');
  await a.must('contacts', { action: 'save-tags', contact_id: hot.id, tags: 'roof, storm' });
  await a.must('contacts', { action: 'save-tags', contact_id: cold.id, tags: 'roof' });
  await a.must('contacts', { action: 'save-fields', contact_id: hot.id, cf_lead_temp: 'Hot' });
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  await a.must('pipelines', { action: 'create-deal', title: 'Roof', contact_id: hot.id, stage_id: stage, amount_cents: 500000 });
  const list = await a.must('contacts', { action: 'save-list', name: 'Hot roof leads', tag: 'roof', field_key: 'lead_temp', field_op: 'eq', field_value: 'Hot', deal: 'open' });
  const view = await a.read('contacts', `&list=${list.id}`);
  assert.equal(view.extra.total, 1); assert.equal(view.extra.contacts[0].id, hot.id); assert.equal(view.extra.activeList.name, 'Hot roof leads');
  const roof = await a.must('contacts', { action: 'save-list', name: 'Roof', tag: 'roof' });
  const r1 = await a.must('contacts', { action: 'bulk', op: 'add-tag', tag: 'campaign-oct', list_id: roof.id });
  assert.deepEqual([r1.matched, r1.changed], [2, 2]);
  const again = await a.must('contacts', { action: 'bulk', op: 'add-tag', tag: 'campaign-oct', list_id: roof.id });
  assert.equal(again.changed, 0, 'adding the same tag twice changes nothing');
  const r2 = await a.must('contacts', { action: 'bulk', op: 'add-task', title: 'Call about the storm', ids: [hot.id, third.id] });
  assert.equal(r2.changed, 2);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks')).n), 2);
  await a.must('contacts', { action: 'bulk', op: 'archive', ids: [third.id] });
  assert.equal((await a.read('contacts')).extra.total, 2);
  assert.equal((await a.act('contacts', { action: 'bulk', op: 'archive' })).statusCode, 400, 'no target, no action');
  assert.equal((await a.act('contacts', { action: 'bulk', op: 'explode', ids: [hot.id] })).statusCode, 400);
  // Another workspace can neither read nor run this list or touch these ids.
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('contacts', { action: 'bulk', op: 'archive', list_id: roof.id })).statusCode, 404);
  assert.equal((await b.act('contacts', { action: 'bulk', op: 'archive', ids: [hot.id] })).statusCode, 404);
  assert.equal((await b.read('contacts', `&list=${roof.id}`)).extra.activeList, null);
  // Tag manager: rename moves every contact, delete removes it.
  const renamed = await a.must('custom-fields', { action: 'rename-tag', tag: 'roof', new_tag: 'roofing' });
  assert.equal(renamed.contacts, 2);
  assert.deepEqual((await a.read('custom-fields', '&tab=tags')).extra.tags.map(t => t.tag).sort(), ['campaign-oct', 'roofing', 'storm']);
  await a.must('custom-fields', { action: 'delete-tag', tag: 'storm' });
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contact_tags WHERE tag='storm'")).n), 0);
});

test('duplicates are found by phone or name+company; merge moves notes, deals, tasks, tags and fields, then frees the email', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Gate code', field_type: 'text' });
  const keep = await contact(a, 'Sam Rivera', { phone: '(859) 555-0142' });
  const drop = await contact(a, 'Samuel Rivera', { phone: '859.555.0142', email: 'sam@rankhub-fixtures.com' });
  await a.must('contacts', { action: 'add-note', contact_id: drop.id, body: 'Prefers mornings' });
  await a.must('contacts', { action: 'save-tags', contact_id: drop.id, tags: 'vip' });
  await a.must('contacts', { action: 'save-fields', contact_id: drop.id, cf_gate_code: '1234' });
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  await a.must('pipelines', { action: 'create-deal', title: 'Gutter job', contact_id: drop.id, stage_id: stage });
  const dups = (await a.read('contacts', '&tab=bulk')).extra.duplicates;
  assert.equal(dups.length, 1); assert.equal(dups[0].reason, 'Same phone number');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('contacts', { action: 'merge', keep_id: keep.id, merge_id: drop.id })).statusCode, 403, 'only owner/admin merges');
  await a.must('contacts', { action: 'merge', keep_id: keep.id, merge_id: drop.id });
  const kept = await a.read('contacts', `&contact=${keep.id}`);
  assert.equal(kept.extra.selected.email, 'sam@rankhub-fixtures.com', 'blank email filled from the merged contact');
  assert.deepEqual(kept.extra.selected.tags, ['vip']);
  assert.equal(kept.extra.notes.length, 1);
  assert.deepEqual(kept.extra.selectedFields, { gate_code: '1234' });
  assert.equal(Number((await one('SELECT contact_id FROM crm_opportunities')).contact_id), keep.id);
  assert.equal((await a.read('contacts')).extra.total, 1);
  assert.equal((await a.read('contacts', '&archived=true')).extra.total, 0, 'merged contacts are hidden even from the archive');
  assert.equal((await a.act('contacts', { action: 'merge', keep_id: keep.id, merge_id: drop.id })).statusCode, 409, 'merging twice is refused');
});

test('opportunities: lost needs a reason, bulk move stays in one pipeline, forecast and stage headers show count and $ total', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await contact(a, 'Deal Contact');
  const board = (await a.read('pipelines')).extra;
  const [s1, s2] = board.stages;
  const d1 = await a.must('pipelines', { action: 'create-deal', title: 'Roof A', contact_id: c.id, stage_id: s1.id, amount_cents: 1250000 });
  const d2 = await a.must('pipelines', { action: 'create-deal', title: 'Roof B', contact_id: c.id, stage_id: s1.id, amount_cents: 250000 });
  assert.equal((await a.act('pipelines', { action: 'set-status', opportunity_id: d1.id, status: 'lost' })).statusCode, 400, 'lost needs a reason');
  const reason = await a.must('custom-fields', { action: 'create-lost-reason', name: 'Price' });
  await a.must('pipelines', { action: 'set-status', opportunity_id: d1.id, status: 'lost', lost_reason_id: reason.id });
  const other = await a.must('pipelines', { action: 'create-pipeline', name: 'Repairs' });
  const otherStage = (await a.read('pipelines', `&pipeline_id=${other.id}`)).extra.stages[0].id;
  assert.equal((await a.act('pipelines', { action: 'bulk-deals', op: 'move', stage_id: otherStage, ids: [d1.id, d2.id] })).statusCode, 400, 'cannot bulk-move into another pipeline');
  const moved = await a.must('pipelines', { action: 'bulk-deals', op: 'move', stage_id: s2.id, ids: [d2.id] });
  assert.equal(moved.changed, 1);
  const fc = (await a.read('pipelines', '&tab=forecast')).extra.forecast;
  assert.equal(fc.stages.find(s => s.id === s2.id).cents, 250000);
  assert.equal(fc.byStatus.lost.deals, 1); assert.equal(fc.lostReasons[0].name, 'Price');
  const view = await a.read('pipelines');
  assert.deepEqual(view.extra.stageTotals[s1.id], { count: 1, cents: 1250000, label: '$12,500.00' });
  const html = await a.b.get(`/crm/opportunities?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /<span class="kanban-meta"><span>1 opportunity<\/span><span class="kanban-total mono">\$12,500\.00<\/span><\/span>/);
  for (const label of ['Opportunities', 'Forecast', 'Pipelines', 'Bulk Actions', '\\+ Add opportunity']) assert.match(html.body, new RegExp(label));
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('pipelines', { action: 'set-status', opportunity_id: d2.id, status: 'won' })).statusCode, 404);
  assert.equal((await b.act('pipelines', { action: 'bulk-deals', op: 'archive', ids: [d2.id] })).statusCode, 404);
});

test('GHL-style pages: every CRM page renders the header with sub-tabs, actions and an empty state; viewers can read, not write', async () => {
  const a = await tenant('owner-a@example.com');
  const pages = {
    '/crm/contacts': ['Smart Lists', 'Bulk Actions', 'Custom Fields', 'Tasks', 'Companies', '\\+ Add contact', 'Import', 'No contacts yet'],
    '/crm/contacts?tab=bulk': ['No smart lists yet', 'Possible duplicates'],
    '/crm/companies': ['No companies yet', '\\+ Add company'],
    '/crm/custom-fields': ['No contact fields yet'],
    '/crm/custom-fields?tab=values': ['No custom values yet'],
    '/crm/tasks': ['\\+ Add task'],
    '/crm/opportunities?tab=pipelines': ['Pipelines and stages'],
    '/crm/forms': ['Forms', '\\+ Add form'],
  };
  for (const [path, labels] of Object.entries(pages)) {
    const r = await a.b.get(`${path}${path.includes('?') ? '&' : '?'}project=${a.projectId}`);
    assert.equal(r.statusCode, 200, `${path}: ${r.body.slice(0, 300)}`);
    assert.match(r.body, /class="crm-head"/, path);
    for (const l of labels) assert.match(r.body, new RegExp(l), `${path} shows ${l}`);
  }
  const v = await addUser(a, 'viewer', 'viewer@example.com');
  assert.equal((await v.b.get(`/crm/companies?format=json&project=${a.projectId}`)).statusCode, 200);
  assert.equal((await v.act('companies', { action: 'create-company', name: 'Nope' })).statusCode, 403);
  assert.equal((await v.act('contacts', { action: 'save-list', name: 'Nope' })).statusCode, 403);
});

test('migration 070 keeps every new row scoped to workspace and project', async () => {
  for (const t of ['crm_companies', 'crm_custom_fields', 'crm_custom_field_values', 'crm_custom_values', 'crm_smart_lists', 'crm_lost_reasons']) {
    const cols = (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [t])).map(r => r.c || r.COLUMN_NAME);
    assert.ok(cols.includes('workspace_id') && cols.includes('project_id'), `${t} has workspace_id and project_id`);
  }
});
