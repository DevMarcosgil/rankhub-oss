// test/r12-crm.deletes.test.js — r12 CRM track (2026-10-06), BUG-057: delete for CRM records.
// One test per record type: the allowed delete removes or hides the record from the page, JSON, CSV, REST and MCP;
// refused cases return 400/409 naming the reason; member and viewer get 403; another workspace's id is a 404.
// Every delete writes an activity row naming who deleted what. Names and emails are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  return {
    b, userId, projectId,
    read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (tool, payload) => b.post(url(tool), payload),
    must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${n}@example.com`, password: 'longenough123', workspaceName: `WS del ${n}`, name: `Olive Owner${n}` });
  await q('UPDATE users SET name=? WHERE id=?', [`Olive Owner${n}`, userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-del-${n}.example`]);
  const owner = client(userId, workspaceId, p.insertId);
  const mint = await owner.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'API key minted');
  return { workspaceId, projectId: p.insertId, owner, key, scope: { workspaceId, projectId: p.insertId, userId } };
}
let u = 0;
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${t.workspaceId}-${++u}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
// Where does `marker` show for the owner? page, JSON, CSV (when the record type has one), REST and MCP.
async function surfaces(t, tool, marker, { extra = '', args = {}, csv = null } = {}) {
  const page = await t.owner.b.get(`/crm/${tool}?project=${t.projectId}${extra}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  const json = await t.owner.b.get(`/crm/${tool}?format=json&project=${t.projectId}${extra}`);
  assert.equal(json.statusCode, 200, json.body);
  const auth = { authorization: `Bearer ${t.key}` };
  const rest = await app.inject({ method: 'GET', url: `/api/v1/tools/crm/${tool}?project=${t.projectId}${extra}`, headers: auth });
  assert.equal(rest.statusCode, 200, rest.body);
  const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { ...auth, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: `crm/${tool}`, args: { project: t.projectId, ...args } } } } });
  assert.equal(mcp.statusCode, 200, mcp.body);
  const out = { page: page.body.includes(marker), json: json.body.includes(marker), rest: rest.body.includes(marker), mcp: mcp.body.includes(marker) };
  if (csv) { const c = await t.owner.b.get(`${csv}${csv.includes('?') ? '&' : '?'}project=${t.projectId}`); assert.equal(c.statusCode, 200, c.body); out.csv = c.body.includes(marker); }
  return out;
}
const all = (o, v) => Object.fromEntries(Object.keys(o).map(k => [k, v]));
async function lastActivity(t, action) {
  return one('SELECT a.actor_id, a.detail FROM crm_activity a WHERE a.workspace_id=? AND a.action=? ORDER BY a.id DESC LIMIT 1', [t.workspaceId, action]);
}
async function refusedFor(t, tool, payload) {
  const member = await addUser(t, 'member');
  const viewer = await addUser(t, 'viewer');
  assert.equal((await member.act(tool, payload)).statusCode, 403, 'member gets 403');
  assert.equal((await viewer.act(tool, payload)).statusCode, 403, 'viewer gets 403');
  const other = await tenant();
  assert.equal((await other.owner.act(tool, payload)).statusCode, 404, "another workspace's id is a 404");
}
async function contact(t, name) { return t.owner.must('contacts', { action: 'create', name, email: `${name.toLowerCase().replace(/\W+/g, '')}@rankhub-fixtures.com` }); }
async function firstStage(t) { return (await t.owner.read('opportunities')).extra.stages; }

test('BUG-057 tasks: owner deletes a task and its subtasks; assignee and creator may too; others are refused', async () => {
  const t = await tenant();
  const c = await contact(t, 'Tara Task');
  const task = await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'ZqTaskDel call back' });
  const sub = await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'ZqSubDel bring ladder', parent_task_id: task.id });
  const before = await surfaces(t, 'tasks', 'ZqTaskDel', { csv: '/crm/tasks?format=csv&table=0' });
  assert.deepEqual(before, all(before, true), 'the task shows everywhere first');
  const payload = { action: 'delete-task', task_id: task.id, confirm: '1' };
  await refusedFor(t, 'tasks', payload);
  const noConfirm = await t.owner.act('tasks', { action: 'delete-task', task_id: task.id });
  assert.equal(noConfirm.statusCode, 400);
  assert.match(noConfirm.json().error, /Confirm/);
  assert.deepEqual(await t.owner.must('tasks', payload), { deleted: true, id: task.id, subtasks: 1 });
  const after = await surfaces(t, 'tasks', 'ZqTaskDel', { csv: '/crm/tasks?format=csv&table=0' });
  assert.deepEqual(after, all(after, false), 'gone from page, JSON, CSV, REST and MCP');
  assert.equal(await one('SELECT id FROM crm_tasks WHERE id IN (?,?)', [task.id, sub.id]), null, 'task and subtask removed');
  const act = await lastActivity(t, 'task.deleted');
  assert.equal(act.actor_id, t.owner.userId);
  assert.match(act.detail, /Olive Owner\d+.*ZqTaskDel call back.*1 subtask/);

  // A member may delete a task assigned to them, or one they created; not someone else's.
  const member = await addUser(t, 'member');
  const mine = await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'Assigned to member', assignee_id: member.userId });
  const theirs = await member.must('tasks', { action: 'create', contact_id: c.id, title: 'Made by member' });
  const others = await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'Owner only' });
  assert.equal((await member.act('tasks', { action: 'delete-task', task_id: others.id, confirm: '1' })).statusCode, 403);
  assert.equal((await member.must('tasks', { action: 'delete-task', task_id: mine.id, confirm: '1' })).deleted, true);
  assert.equal((await member.must('tasks', { action: 'delete-task', task_id: theirs.id, confirm: '1' })).deleted, true);

  // API key: the owner's key may delete where the task write already allows a key (REST POST with run).
  const viaKey = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/tasks', headers: { authorization: `Bearer ${t.key}` }, payload: { project: t.projectId, action: 'delete-task', task_id: others.id, confirm: true, run: true } });
  assert.equal(viaKey.statusCode, 200, viaKey.body);
  assert.equal(await one('SELECT id FROM crm_tasks WHERE id=?', [others.id]), null);
});

test('BUG-057 deals: an opportunity with no job deletes; one that became a job is refused (archive instead)', async () => {
  const t = await tenant();
  const c = await contact(t, 'Dana Deal');
  const stages = await firstStage(t);
  const deal = await t.owner.must('opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'ZqDealDel roof', amount_cents: '120000' });
  const before = await surfaces(t, 'opportunities', 'ZqDealDel');
  assert.deepEqual(before, all(before, true));
  await refusedFor(t, 'opportunities', { action: 'delete-deal', opportunity_id: deal.id, confirm: '1' });
  assert.deepEqual(await t.owner.must('opportunities', { action: 'delete-deal', opportunity_id: deal.id, confirm: '1' }), { deleted: true, id: deal.id });
  const after = await surfaces(t, 'opportunities', 'ZqDealDel');
  assert.deepEqual(after, all(after, false));
  assert.match((await lastActivity(t, 'opportunity.deleted')).detail, /Olive Owner\d+.*ZqDealDel roof/);

  const won = stages.find(s => s.kind === 'won');
  const sold = await t.owner.must('opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'Sold deal' });
  await t.owner.must('opportunities', { action: 'move', opportunity_id: sold.id, stage_id: won.id, expected_stage_id: stages[0].id });
  const refused = await t.owner.act('opportunities', { action: 'delete-deal', opportunity_id: sold.id, confirm: '1' });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /job .*Archive it instead/i);
  assert.ok(await one('SELECT id FROM crm_opportunities WHERE id=?', [sold.id]));
});

test('BUG-057 notes: owner deletes a contact note; it leaves the contact page, JSON, REST and MCP', async () => {
  const t = await tenant();
  const c = await contact(t, 'Nora Note');
  await t.owner.must('contacts', { action: 'add-note', contact_id: c.id, body: 'ZqNoteDel gate code is fake' });
  const note = await one('SELECT id FROM crm_notes WHERE contact_id=?', [c.id]);
  const opts = { extra: `&contact=${c.id}`, args: { contact: c.id } };
  const before = await surfaces(t, 'contacts', 'ZqNoteDel', opts);
  assert.deepEqual(before, all(before, true));
  await refusedFor(t, 'contacts', { action: 'delete-note', note_id: note.id, confirm: '1' });
  const noConfirm = await t.owner.act('contacts', { action: 'delete-note', note_id: note.id });
  assert.equal(noConfirm.statusCode, 400);
  assert.deepEqual(await t.owner.must('contacts', { action: 'delete-note', note_id: note.id, confirm: '1' }), { deleted: true, id: note.id });
  const after = await surfaces(t, 'contacts', 'ZqNoteDel', opts);
  assert.deepEqual(after, all(after, false));
  const act = await lastActivity(t, 'note.deleted');
  assert.match(act.detail, /Olive Owner\d+.*note .*Nora Note/);
  assert.ok(!act.detail.includes('ZqNoteDel'), 'the note text is not copied into the activity log');
});

test('BUG-057 contacts: soft delete hides the contact from lists, archive view, exports, counts, REST and MCP; a contact with a job or invoice is refused', async () => {
  const t = await tenant();
  const c = await contact(t, 'ZqContactDel Person');
  await t.owner.must('contacts', { action: 'add-note', contact_id: c.id, body: 'history stays' });
  await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'ZqContactTask' });
  const keep = await contact(t, 'Kept Person');
  const csv = '/crm/export/contacts.csv?status=all';
  // The marker is the email: the activity feed on the same page names the deleted contact on purpose.
  const mark = 'zqcontactdelperson@';
  const before = await surfaces(t, 'contacts', mark, { csv });
  assert.deepEqual(before, all(before, true));
  const kpiBefore = (await t.owner.read('contacts')).kpis.find(k => k.label === 'Contacts').value;
  await refusedFor(t, 'contacts', { action: 'delete-contact', contact_id: c.id, confirm: '1' });
  assert.deepEqual(await t.owner.must('contacts', { action: 'delete-contact', contact_id: c.id, confirm: '1' }), { deleted: true, id: c.id, soft: true });
  const after = await surfaces(t, 'contacts', mark, { csv });
  assert.deepEqual(after, all(after, false));
  // Not in the archived view either (JSON and REST list ids; the store list the GHL-compatible API reads).
  assert.ok(!(await t.owner.read('contacts', '&archived=1')).extra.contacts.some(x => x.id === c.id), 'archived view (JSON)');
  const restArchived = await app.inject({ method: 'GET', url: `/api/v1/tools/crm/contacts?project=${t.projectId}&archived=1`, headers: { authorization: `Bearer ${t.key}` } });
  assert.ok(!restArchived.json().extra.contacts.some(x => x.id === c.id), 'archived view (REST)');
  assert.ok(!(await crm.listContacts(t.scope, { archived: '1' })).items.length, 'archived store list is empty');
  assert.equal((await t.owner.read('contacts')).kpis.find(k => k.label === 'Contacts').value, kpiBefore - 1, 'count drops');
  assert.equal((await t.owner.read('contacts', `&contact=${c.id}`)).extra.selected, null, 'the record no longer opens');
  const tasks = await surfaces(t, 'tasks', 'ZqContactTask');
  assert.deepEqual(tasks, all(tasks, false), "the contact's tasks go with it");
  const row = await one('SELECT deleted_at, deleted_by, archived_at, email FROM crm_contacts WHERE id=?', [c.id]);
  assert.ok(row.deleted_at && row.archived_at, 'soft-deleted, row kept');
  assert.equal(row.deleted_by, t.owner.userId);
  assert.equal(row.email, null, 'email released so the address can be used again');
  assert.ok(await one('SELECT id FROM crm_notes WHERE contact_id=?', [c.id]), 'history (notes) survives');
  assert.match((await lastActivity(t, 'contact.deleted')).detail, /Olive Owner\d+.*ZqContactDel Person/);
  assert.equal((await t.owner.act('contacts', { action: 'delete-contact', contact_id: c.id, confirm: '1' })).statusCode, 404, 'already deleted');
  assert.equal((await t.owner.act('contacts', { action: 'archive', contact_id: c.id, archived: '0' })).statusCode, 404, 'cannot be restored from the archive');
  const api = await crm.listContacts(t.scope, { archived: '1' });
  assert.ok(!api.items.some(x => x.id === c.id), 'GHL-compatible search (store.listContacts) leaves it out');

  // Refused: a contact with a job (a won deal makes one) or an invoice.
  const stages = await firstStage(t);
  const deal = await t.owner.must('opportunities', { action: 'create-deal', contact_id: keep.id, stage_id: stages[0].id, title: 'Won it' });
  await t.owner.must('opportunities', { action: 'move', opportunity_id: deal.id, stage_id: stages.find(s => s.kind === 'won').id, expected_stage_id: stages[0].id });
  const withJob = await t.owner.act('contacts', { action: 'delete-contact', contact_id: keep.id, confirm: '1' });
  assert.equal(withJob.statusCode, 409);
  assert.match(withJob.json().error, /job .*Archive it instead/i);
  const billed = await contact(t, 'Billed Person');
  await t.owner.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: billed.id, title: 'Repair' });
  const withInvoice = await t.owner.act('contacts', { action: 'delete-contact', contact_id: billed.id, confirm: '1' });
  assert.equal(withInvoice.statusCode, 409);
  assert.match(withInvoice.json().error, /invoice/i);
});

test('BUG-057 lost reasons: an unused reason deletes; one in use is refused and can be merged into another', async () => {
  const t = await tenant();
  const unused = await t.owner.must('custom-fields', { action: 'create-lost-reason', name: 'ZqReasonDel too far' });
  const opts = { extra: '&tab=lost-reasons', args: { tab: 'lost-reasons' } };
  const before = await surfaces(t, 'custom-fields', 'ZqReasonDel', opts);
  assert.deepEqual(before, all(before, true));
  await refusedFor(t, 'custom-fields', { action: 'delete-lost-reason', lost_reason_id: unused.id, confirm: '1' });
  // A key never manages the shape of the CRM (creating a reason is owner/admin in the app, so deleting one is too).
  const viaKey = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/custom-fields', headers: { authorization: `Bearer ${t.key}` }, payload: { project: t.projectId, action: 'delete-lost-reason', lost_reason_id: unused.id, confirm: true, run: true } });
  assert.notEqual(JSON.parse(viaKey.body).result?.deleted, true, 'API key refused');
  assert.ok(await one('SELECT id FROM crm_lost_reasons WHERE id=?', [unused.id]));
  assert.deepEqual(await t.owner.must('custom-fields', { action: 'delete-lost-reason', lost_reason_id: unused.id, confirm: '1' }), { deleted: true, id: unused.id });
  const after = await surfaces(t, 'custom-fields', 'ZqReasonDel', opts);
  assert.deepEqual(after, all(after, false));
  assert.match((await lastActivity(t, 'lost_reason.deleted')).detail, /Olive Owner\d+.*ZqReasonDel too far/);

  const used = await t.owner.must('custom-fields', { action: 'create-lost-reason', name: 'Price' });
  const into = await t.owner.must('custom-fields', { action: 'create-lost-reason', name: 'Budget' });
  const c = await contact(t, 'Lou Lost');
  const stages = await firstStage(t);
  const deal = await t.owner.must('opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'Lost one' });
  await t.owner.must('opportunities', { action: 'set-status', opportunity_id: deal.id, status: 'lost', lost_reason_id: used.id });
  const refused = await t.owner.act('custom-fields', { action: 'delete-lost-reason', lost_reason_id: used.id, confirm: '1' });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /used by 1 deal.*merge/i);
  const same = await t.owner.act('custom-fields', { action: 'merge-lost-reason', lost_reason_id: used.id, into_id: used.id, confirm: '1' });
  assert.equal(same.statusCode, 400);
  assert.deepEqual(await t.owner.must('custom-fields', { action: 'merge-lost-reason', lost_reason_id: used.id, into_id: into.id, confirm: '1' }), { merged: true, id: used.id, into_id: into.id, deals: 1 });
  assert.equal((await one('SELECT lost_reason_id FROM crm_opportunities WHERE id=?', [deal.id])).lost_reason_id, into.id);
  assert.equal(await one('SELECT id FROM crm_lost_reasons WHERE id=?', [used.id]), null);
  assert.match((await lastActivity(t, 'lost_reason.merged')).detail, /Price.*Budget/);
});

test('BUG-057 companies: delete detaches its contacts first, then removes the company everywhere', async () => {
  const t = await tenant();
  const co = await t.owner.must('companies', { action: 'create-company', name: 'ZqCompanyDel Property Co' });
  const c = await contact(t, 'Cam Company');
  await t.owner.must('contacts', { action: 'set-company', contact_id: c.id, company_id: co.id });
  const csv = '/crm/export/companies.csv?all=1';
  const before = await surfaces(t, 'companies', 'ZqCompanyDel', { csv });
  assert.deepEqual(before, all(before, true));
  await refusedFor(t, 'companies', { action: 'delete-company', company_id: co.id, confirm: '1' });
  assert.equal((await t.owner.act('companies', { action: 'delete-company', company_id: co.id })).statusCode, 400, 'needs confirm');
  assert.deepEqual(await t.owner.must('companies', { action: 'delete-company', company_id: co.id, confirm: '1' }), { deleted: true, id: co.id, detached: 1 });
  const after = await surfaces(t, 'companies', 'ZqCompanyDel', { csv });
  assert.deepEqual(after, all(after, false));
  assert.equal((await one('SELECT company_id FROM crm_contacts WHERE id=?', [c.id])).company_id, null, 'contact detached');
  assert.match((await lastActivity(t, 'company.deleted')).detail, /Olive Owner\d+.*ZqCompanyDel Property Co.*1 contact/);
});

test('BUG-057 estimates: a draft or declined estimate deletes; a sent one or an invoice is refused', async () => {
  const t = await tenant();
  const c = await contact(t, 'Eve Estimate');
  const est = await t.owner.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'ZqEstimateDel gutters' });
  const opts = { extra: '&tab=estimates', args: { tab: 'estimates' } };
  const before = await surfaces(t, 'payments', 'ZqEstimateDel', opts);
  assert.deepEqual(before, all(before, true));
  await refusedFor(t, 'payments', { action: 'delete-estimate', document_id: est.id, confirm: '1' });
  assert.deepEqual(await t.owner.must('payments', { action: 'delete-estimate', document_id: est.id, confirm: '1' }), { deleted: true, id: est.id });
  const after = await surfaces(t, 'payments', 'ZqEstimateDel', opts);
  assert.deepEqual(after, all(after, false));
  assert.match((await lastActivity(t, 'estimate.deleted')).detail, /Olive Owner\d+.*ZqEstimateDel gutters/);

  const sent = await t.owner.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Sent one' });
  await t.owner.must('payments', { action: 'add-line', document_id: sent.id, description: 'Gutter guard', quantity: '1', unit_price: '100' });
  await t.owner.must('payments', { action: 'finalize', document_id: sent.id });
  const refused = await t.owner.act('payments', { action: 'delete-estimate', document_id: sent.id, confirm: '1' });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /sent.*draft or declined/i);
  await t.owner.must('payments', { action: 'respond', document_id: sent.id, answer: 'declined' });
  assert.equal((await t.owner.must('payments', { action: 'delete-estimate', document_id: sent.id, confirm: '1' })).deleted, true, 'declined deletes');
  const inv = await t.owner.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'An invoice' });
  const notEst = await t.owner.act('payments', { action: 'delete-estimate', document_id: inv.id, confirm: '1' });
  assert.equal(notEst.statusCode, 400);
  assert.match(notEst.json().error, /invoice/i);
});

test('BUG-057 workflows: refused while enrollments are active (pause instead); deletes once none are', async () => {
  const t = await tenant();
  const w = await t.owner.must('workflows', { action: 'create-workflow', name: 'ZqFlowDel nurture' });
  await t.owner.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'manual' }, steps: [{ id: 'w1', type: 'wait', config: { amount: '2', unit: 'days' } }, { id: 't1', type: 'add_contact_tag', config: { tag: 'x' } }] }) });
  await t.owner.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await contact(t, 'Will Workflow');
  await t.owner.must('workflows', { action: 'enroll', workflow_id: w.id, contact_ids: String(c.id) });
  const before = await surfaces(t, 'workflows', 'ZqFlowDel');
  assert.deepEqual(before, all(before, true));
  const payload = { action: 'delete-workflow', workflow_id: w.id, confirm: '1' };
  await refusedFor(t, 'workflows', payload);
  const active = await t.owner.act('workflows', payload);
  assert.equal(active.statusCode, 409);
  assert.match(active.json().error, /1 active enrollment.*Pause/);
  const viaKey = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/workflows', headers: { authorization: `Bearer ${t.key}` }, payload: { project: t.projectId, action: 'delete-workflow', workflow_id: w.id, confirm: true, run: true } });
  assert.notEqual(JSON.parse(viaKey.body).result?.deleted, true, 'API key refused (building workflows is owner/admin in the app)');
  const run = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  await t.owner.must('workflows', { action: 'cancel-run', workflow_id: w.id, run_id: run.id });
  assert.deepEqual(await t.owner.must('workflows', payload), { deleted: true, id: w.id });
  const after = await surfaces(t, 'workflows', 'ZqFlowDel');
  assert.deepEqual(after, all(after, false));
  assert.equal(await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]), null);
  assert.equal(await one('SELECT id FROM crm_workflow_versions WHERE workflow_id=?', [w.id]), null);
  assert.match((await lastActivity(t, 'workflow.deleted')).detail, /Olive Owner\d+.*ZqFlowDel nurture/);
});

test('BUG-057 pages: owners see a Delete button (POST + confirm) on each record type; a viewer sees none', async () => {
  const t = await tenant();
  const c = await contact(t, 'Paige Page');
  await t.owner.must('contacts', { action: 'add-note', contact_id: c.id, body: 'a note' });
  await t.owner.must('tasks', { action: 'create', contact_id: c.id, title: 'A task' });
  const stages = await firstStage(t);
  await t.owner.must('opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'A deal' });
  await t.owner.must('custom-fields', { action: 'create-lost-reason', name: 'Reason one' });
  await t.owner.must('custom-fields', { action: 'create-lost-reason', name: 'Reason two' });
  const co = await t.owner.must('companies', { action: 'create-company', name: 'Page Co' });
  const est = await t.owner.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Est' });
  const w = await t.owner.must('workflows', { action: 'create-workflow', name: 'Flow' });
  const pages = [
    ['tasks', '', 'delete-task'], ['opportunities', '', 'delete-deal'], ['contacts', `&contact=${c.id}`, 'delete-contact'], ['contacts', `&contact=${c.id}`, 'delete-note'],
    ['custom-fields', '&tab=lost-reasons', 'delete-lost-reason'], ['custom-fields', '&tab=lost-reasons', 'merge-lost-reason'], ['companies', `&company=${co.id}`, 'delete-company'],
    ['payments', `&tab=estimates&doc=${est.id}`, 'delete-estimate'], ['workflows', `&w=${w.id}&tab=settings`, 'delete-workflow'],
  ];
  const viewer = await addUser(t, 'viewer');
  for (const [tool, extra, action] of pages) {
    const html = (await t.owner.b.get(`/crm/${tool}?project=${t.projectId}${extra}`)).body;
    const form = html.split('<form').map(f => f.split('</form>')[0]).find(f => f.includes(`value="${action}"`));
    assert.ok(form, `${tool}: owner sees a form for ${action}`);
    assert.match(form, /method="post"/);
    assert.match(form, /(?:data-rh-confirm="|onsubmit="return window\.confirm\()/, 'asks before deleting'); // mixed legacy + CSP confirm contract (82f3f9e6d)
    assert.match(form, /name="confirm" value="1"/);
    assert.match(form, /name="_csrf"/, 'CSRF token injected');
    const v = await viewer.b.get(`/crm/${tool}?project=${t.projectId}${extra}`);
    assert.ok(!v.body.includes(`value="${action}"`), `${tool}: a viewer sees no ${action}`);
  }
});

test('BUG-057 inbound hooks: a soft-deleted contact is never matched by phone or email; a new contact is made instead', async () => {
  const hooks = await import('../src/crm/inbound-hooks.js');
  const t = await tenant();
  const c = await t.owner.must('contacts', { action: 'create', name: 'ZqHookDel Person', email: 'zqhookdel@rankhub-fixtures.com', phone: '(859) 555-0147' });
  const h = await hooks.createHook(t.scope, { name: 'Web form', create_contact: '1' });
  const live = await hooks.receive(h.token, { phone: '859-555-0147' });
  assert.equal(live.body.contact_id, c.id, 'before the delete the phone matches the contact');
  await t.owner.must('contacts', { action: 'delete-contact', contact_id: c.id, confirm: '1' });
  const events = async () => Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='inbound_webhook' AND contact_id=?", [c.id])).n);
  const eventsAtDelete = await events();
  const byPhone = await hooks.receive(h.token, { name: 'New Lead', phone: '859-555-0147' });
  assert.equal(byPhone.status, 200);
  assert.notEqual(byPhone.body.contact_id, c.id, 'phone never matches the deleted contact');
  assert.equal(byPhone.body.contact_created, true, 'a fresh contact is created for the phone');
  // Email is released on delete; a row deleted before that (or with the email restored) must still never match.
  await q('UPDATE crm_contacts SET email=? WHERE id=?', ['zqhookdel@rankhub-fixtures.com', c.id]);
  const matchOnly = await hooks.createHook(t.scope, { name: 'Match only', create_contact: '0' });
  const byEmail = await hooks.receive(matchOnly.token, { name: 'Mail Lead', email: 'zqhookdel@rankhub-fixtures.com' });
  assert.equal(byEmail.status, 200);
  assert.equal(byEmail.body.contact_id, null, 'email never matches the deleted contact');
  assert.equal(await events(), eventsAtDelete, 'no post after the delete raised an event on the deleted contact');
});
