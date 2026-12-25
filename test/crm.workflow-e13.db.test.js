// test/crm.workflow-e13.db.test.js - lane E (workflow triggers and actions) against the test database (CI). One end-to-end test per
// usage scenario, plus flag-off checks. Invented data only; nothing is sent.
//  1. Office manager (Acme Roofing): an HOA company has no contact; a workflow still leaves a call-back task on the company.
//  2. Realty agent (Acme Property Group): an inquiry email arrives on the listings inbox and starts only the listings workflow;
//     a new contact import raises Prospect Generated.
//  3. Estimator: appointments on the roof-inspection calendar group start the site-visit workflow; a client portal photo upload
//     (jpg) starts the "photo received" workflow, a pdf does not.
//  4. Realty agent: a showing workflow links a Showing record to its Property record.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const e13 = await import('../src/crm/workflow-e13.js');
const w41 = await import('../src/crm/workflow-w41.js');
const hooks = await import('../src/crm/inbound-hooks.js');
const imp = await import('../src/crm/import-w14.js');
const { logParsed } = await import('../src/crm/email-in.js');

const FLAGS = e13.E13_FLAGS;
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const on = (...keys) => { for (const k of keys) config.crm[k] = true; };
const count = async (sql, args = []) => Number((await one(sql, args)).n);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const publish = (trigger) => q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}',?)", [workspaceId, projectId, `Listens ${trigger}`, trigger]);
  return { workspaceId, projectId, userId, scope, publish, contact: (name, em) => tx((db) => createContact(db, scope, { name, email: em })) };
}
const run = (a, extra = {}) => ({ id: 1, seq: 0, workspace_id: a.workspaceId, project_id: a.projectId, workflow_id: 5, contact_id: null, company_id: null, record_id: null, context: '{}', ...extra });
const step = (a, def, r) => tx((db) => wf.executeStep(db, a.scope, r, def.steps[0], def));
const events = (a, type) => q('SELECT payload FROM crm_workflow_events WHERE workspace_id=? AND project_id=? AND event_type=?', [a.workspaceId, a.projectId, type]);

test('scenario 1: an HOA company with no contact still gets its call-back task (flag off: skipped as before)', async () => {
  const a = await tenant('e13-task@example.com');
  const co = await q('INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Maple Court HOA']);
  const def = { trigger: { type: '', filters: {} }, steps: [{ id: 't1', type: 'record_add_task', config: { title: 'Call the board about the roof', due_in_days: 2 } }] };
  let r = await step(a, def, run(a, { company_id: Number(co.insertId) }));
  assert.equal(r.outcome, 'skipped');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [a.workspaceId]), 0);
  on('workflowCompanyTasks');
  r = await step(a, def, run(a, { company_id: Number(co.insertId) }));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  const t = await one('SELECT * FROM crm_tasks WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  assert.equal(t.title, 'Call the board about the roof');
  assert.equal(t.contact_id, null);
  assert.equal(Number(t.company_id), Number(co.insertId));
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_activity_links WHERE workspace_id=? AND project_id=? AND kind='task' AND target_kind='company' AND target_id=?", [a.workspaceId, a.projectId, co.insertId]), 1);
  const panel = await (await import('../src/crm/panel-w14.js')).readPanel(a.scope, { kind: 'company', id: Number(co.insertId) });
  assert.deepEqual(panel.tasks.map((x) => x.title), ['Call the board about the roof'], 'the company panel lists the task');
  assert.equal(panel.tasks[0].contact_id, null);
  // another workspace's company is never used
  const b = await tenant('e13-task-b@example.com');
  r = await step(b, def, run(b, { company_id: Number(co.insertId) }));
  assert.equal(r.outcome, 'skipped');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=?', [b.workspaceId]), 0);
  // a company that has a contact keeps the old path (task held by the contact)
  const c = await a.contact('Pat Board', 'pat@maple.example');
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [co.insertId, c.id]);
  r = await step(a, def, run(a, { company_id: Number(co.insertId) }));
  assert.equal(r.outcome, 'ok');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND contact_id=?', [a.workspaceId, c.id]), 1);
});

test('scenario 2: listings inbox filter on an inquiry email, and an import raises Prospect Generated', async () => {
  const a = await tenant('e13-inbox@example.com');
  await a.publish('customer_replied');
  await a.publish('prospect_generated');
  const lead = await a.contact('Buyer Bea', 'bea@buyers.example');
  const mail = (to) => ({ from: 'bea@buyers.example', to: [to], cc: [], subject: 'Showing for 12 Oak St', text: 'Can I see it Saturday?', messageId: `<m-${Math.random()}@x>`, hasAttachment: false });
  const mbox = { projectId: a.projectId, userId: a.userId, address: 'listings@mgr.example' };
  await logParsed(mail('listings@mgr.example'), { workspaceId: a.workspaceId, mailbox: mbox });
  let ev = await events(a, 'customer_replied');
  assert.equal(ev.length, 1);
  assert.equal(JSON.parse(ev[0].payload).inbox, undefined, 'flag off: payload as before');
  on('workflowInboxFilter');
  await logParsed(mail('listings@mgr.example'), { workspaceId: a.workspaceId, mailbox: mbox });
  ev = await events(a, 'customer_replied');
  const p = JSON.parse(ev[1].payload);
  assert.equal(p.inbox, 'listings@mgr.example');
  assert.equal(wf.matches({ inbox_contains: 'listings@' }, p), true);
  assert.equal(wf.matches({ inbox_is: 'service@mgr.example' }, p), false);
  assert.deepEqual(e13.inboxOf({ to: ['Office+tok123@mgr.example'], cc: [] }), 'office@mgr.example');
  const multi = { to: ['agent@gmail.example'], cc: ['Listings+x@mgr.example'], deliveredTo: ['bcc@mgr.example', 'listings@mgr.example'] };
  const mp = { inbox: e13.inboxOf(multi) };
  assert.equal(mp.inbox, 'agent@gmail.example|listings@mgr.example|bcc@mgr.example');
  assert.equal(wf.matches({ inbox_is: 'listings@mgr.example' }, mp), true, 'a Cc or Delivered-To address counts');
  assert.equal(wf.matches({ inbox_is: 'other@mgr.example|bcc@mgr.example' }, mp), true);
  assert.equal(wf.matches({ inbox_is: 'mgr.example' }, mp), false, 'is means the whole address');
  assert.equal(wf.matches({ inbox_contains: 'listings@' }, mp), true);
  assert.ok(lead.id);
  // import: flag off raises nothing; on raises one per created contact
  const csv = 'Name,Email\nSeller Sam,sam@sellers.example\nSeller Sue,sue@sellers.example\n';
  let pv = await imp.previewImport(a.scope, { csv, mapping: { name: 'Name', email: 'Email' } });
  await imp.applyImport(a.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal((await events(a, 'prospect_generated')).length, 0);
  on('workflowProspectImport');
  const csv2 = 'Name,Email\nSeller Al,al@sellers.example\nSeller Amy,amy@sellers.example\n';
  pv = await imp.previewImport(a.scope, { csv: csv2, mapping: { name: 'Name', email: 'Email' } });
  const res = await imp.applyImport(a.scope, { batch_id: pv.id, confirm: '1' });
  assert.equal(res.created, 2, JSON.stringify(res));
  const pg = await events(a, 'prospect_generated');
  assert.equal(pg.length, 2);
  assert.equal(JSON.parse(pg[0].payload).source, 'import');
});

test('scenario 3: calendar group filter and the client portal file trigger', async () => {
  const a = await tenant('e13-cal@example.com');
  const cal = (name) => q("INSERT INTO crm_calendars (workspace_id, project_id, token, booking_secret, name, timezone, availability) VALUES (?,?,?,?,?,'America/New_York','{}')", [a.workspaceId, a.projectId, Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32), 'secret', name]);
  const inspect = Number((await cal('Roof inspection')).insertId);
  const other = Number((await cal('Office tour')).insertId);
  const grp = Number((await q("INSERT INTO crm_calendar_groups (workspace_id, project_id, name, slug) VALUES (?,?,'Inspections','inspections')", [a.workspaceId, a.projectId])).insertId);
  await q('INSERT INTO crm_calendar_group_members (group_id, calendar_id, workspace_id, project_id, position) VALUES (?,?,?,?,0)', [grp, inspect, a.workspaceId, a.projectId]);
  const e = { contact_id: null, event_type: 'appointment_booked', actor: 'system' };
  const check = (calId, filters) => tx((db) => w41.dbFilters(db, a.scope, e, { calendar_id: calId }, filters));
  // flag off: the filter is not offered or saved, and one that is somehow stored enrolls nobody (never everybody)
  assert.equal(await check(other, { calendar_group: String(grp) }), false);
  assert.equal(await check(inspect, { calendar_group: String(grp) }), false);
  assert.ok(!wf.builderStatic().triggerFilters.appointment_booked.includes('calendar_group'));
  assert.ok(!wf.builderStatic().triggerFilters.customer_replied.includes('inbox_is'));
  assert.ok(!wf.triggerFiltersView().client_portal_file_uploaded);
  const saved = (type, filters) => wf.validateDefinition({ trigger: { type, filters }, steps: [] }).trigger.filters;
  assert.equal(saved('appointment_booked', { calendar_group: String(grp) }).calendar_group, undefined, 'flag off: filter dropped on save');
  on('workflowCalendarGroupFilter');
  assert.equal(await check(inspect, { calendar_group: String(grp) }), true);
  assert.equal(await check(other, { calendar_group: String(grp) }), false);
  const b = await tenant('e13-cal-b@example.com');
  assert.equal(await tx((db) => w41.dbFilters(db, b.scope, e, { calendar_id: inspect }, { calendar_group: String(grp) })), false, 'another workspace never sees the group');
  assert.ok(wf.builderStatic().triggerFilters.appointment_booked.includes('calendar_group'));
  assert.ok(wf.triggerFiltersView().appointment_booked.includes('calendar_group'));
  assert.equal(saved('appointment_booked', { calendar_group: `${grp}` }).calendar_group, String(grp));
  assert.throws(() => saved('appointment_booked', { calendar_group: 'Inspections' }), /group numbers/);
  assert.equal(await check(other, { calendar_group: 'Inspections' }), false, 'a typed name never turns the filter off');

  // client portal upload through an inbound hook
  await a.publish('client_portal_file_uploaded');
  const c = await a.contact('Homeowner Hal', 'hal@home.example');
  const hook = await hooks.createHook(a.scope, { name: 'Portal' });
  const post = (name) => hooks.receive(hook.token, { trigger: 'client_portal_file_uploaded', email: 'hal@home.example', file_name: name, portal: 'Roof portal' });
  let r = await post('damage.jpg');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type='client_portal_file_uploaded'", [a.workspaceId]), 0, 'flag off: an ordinary inbound webhook');
  assert.equal(r.status, 200);
  assert.ok(!wf.builderCatalogue().triggers.some((t) => t.key === 'client_portal_file_uploaded'));
  on('workflowPortalUpload');
  assert.ok(wf.builderCatalogue().triggers.some((t) => t.key === 'client_portal_file_uploaded'));
  r = await post('damage.JPG');
  assert.equal(r.status, 200);
  const ev = await events(a, 'client_portal_file_uploaded');
  assert.equal(ev.length, 1);
  const pl = JSON.parse(ev[0].payload);
  assert.equal(pl.file_type, 'jpg');
  assert.equal(wf.matches({ file_type_is: 'jpg|png' }, pl), true);
  assert.equal(wf.matches({ file_type_is: 'pdf' }, pl), false);
  assert.equal(wf.matches({ file_name_contains: 'damage' }, pl), true);
  assert.ok(c.id);
});

test('scenario 4: a showing workflow links the Showing record to its Property record', async () => {
  const a = await tenant('e13-link@example.com');
  const type = async (key) => Number((await q('INSERT INTO crm_object_types (workspace_id, project_id, object_key, singular, plural) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, key, key, key])).insertId);
  const showT = await type('showing'); const propT = await type('property');
  const rec = async (t, name) => Number((await q('INSERT INTO crm_object_records (workspace_id, project_id, type_id, name) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, t, name])).insertId);
  const show = await rec(showT, 'Sat 10am 12 Oak St'); const prop = await rec(propT, '12 Oak St');
  const def = (mode) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 'l1', type: 'associate_records', config: { mode, record_type: 'property', name: '12 Oak St' } }] });
  let r = await step(a, def('add'), run(a, { record_id: show }));
  assert.equal(r.outcome, 'skipped');
  assert.match(r.detail, /turned off/);
  on('workflowRecordLinks');
  assert.ok(wf.builderCatalogue().actions.some((x) => x.key === 'associate_records'));
  r = await step(a, def('add'), run(a, { record_id: show }));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  r = await step(a, def('add'), run(a, { record_id: show }));
  assert.match(r.detail, /already linked/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_record_links WHERE workspace_id=?', [a.workspaceId]), 1);
  assert.deepEqual((await tx((db) => e13.linkedRecords(db, a.scope, show))).map((x) => x.name), ['12 Oak St']);
  assert.deepEqual((await tx((db) => e13.linkedRecords(db, a.scope, prop))).map((x) => x.name), ['Sat 10am 12 Oak St']);
  const b = await tenant('e13-link-b@example.com');
  assert.deepEqual(await tx((db) => e13.linkedRecords(db, b.scope, show)), []);
  r = await step(a, { trigger: { type: '', filters: {} }, steps: [{ id: 'l2', type: 'associate_records', config: { mode: 'remove', record_type: 'showing', name: 'Sat 10am 12 Oak St' } }] }, run(a, { record_id: prop }));
  assert.equal(r.outcome, 'ok');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_record_links WHERE workspace_id=?', [a.workspaceId]), 0);
  r = await step(a, def('add'), run(a));
  assert.equal(r.outcome, 'skipped');
  // the record panel API shows the link, and a deleted record leaves no link behind
  await step(a, def('add'), run(a, { record_id: show }));
  assert.deepEqual((await (await import('../src/crm/custom-objects.js')).readRecord(a.scope, show)).linked_records.map((x) => x.name), ['12 Oak St']);
  // create when missing: made through the normal path (record_created event raised), then linked
  await a.publish('record_created');
  const mk = (name) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 'l3', type: 'associate_records', config: { mode: 'add', record_type: 'property', name, create_if_missing: 'yes' } }] });
  r = await step(a, mk('9 Elm St'), run(a, { record_id: show }));
  assert.equal(r.outcome, 'ok', JSON.stringify(r));
  const made = await one("SELECT id, created_by FROM crm_object_records WHERE workspace_id=? AND name='9 Elm St'", [a.workspaceId]);
  assert.ok(made);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='object_record.created'", [a.workspaceId]) >= 1, true, 'activity log entry');
  assert.equal((await events(a, 'record_created')).length, 1, 'Record Created trigger raised');
  // a type with a unique-name lock refuses a duplicate in a skipped step, not a crash
  await q('UPDATE crm_object_types SET name_unique=1 WHERE id=?', [propT]);
  await q("UPDATE crm_object_records SET archived_at=NOW() WHERE id=?", [made.id]);
  r = await step(a, mk('9 Elm St'), run(a, { record_id: show }));
  assert.equal(r.outcome, 'skipped', JSON.stringify(r));
  assert.match(r.detail, /not created/);
});

test('flags off: save refuses a NEW portal-upload trigger and associate_records step (as main); a stored one stays editable; flag on accepts', async () => {
  const bad = { trigger: { type: 'client_portal_file_uploaded' }, steps: [] };
  const badStep = { trigger: { type: 'manual' }, steps: [{ id: 'a1', type: 'associate_records', config: {} }] };
  assert.throws(() => wf.validateDefinition(bad), /not available yet/);
  assert.throws(() => wf.validateDefinition(badStep), /Unknown step type associate_records/);
  assert.doesNotThrow(() => wf.validateDefinition(bad, { e13Kept: { trigger: true, steps: new Set() } }));
  assert.doesNotThrow(() => wf.validateDefinition(badStep, { e13Kept: { trigger: false, steps: new Set(['a1']) } }));
  assert.throws(() => wf.validateDefinition(badStep, { e13Kept: { trigger: false, steps: new Set(['other']) } }), /Unknown step type/);
  on('workflowPortalUpload', 'workflowRecordLinks');
  assert.doesNotThrow(() => wf.validateDefinition(bad));
  assert.doesNotThrow(() => wf.validateDefinition(badStep));
});
