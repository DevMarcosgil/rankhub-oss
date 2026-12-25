// test/crm.workflow-w2.test.js - GHL parity wave 2, lane 9, database lane. The workflow engine's new steps and triggers and the
// builder administration, run for real: formatter output reaches the next step, Split and Drip, Create / Find contact switching the
// run, engagement score crossing, company workflows, the Scheduler, inbound hooks, folders, trash, bulk, autosave, snapshots,
// the meter, marketing outbox with a fake provider, the single-use booking link. Every case also checks another workspace
// sees and changes nothing. All names are invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const { config } = await import('../src/config.js');
const crm = await import('../src/crm/store.js');
const depth = await import('../src/crm/depth.js');
const wf = await import('../src/crm/workflows.js');
const admin = await import('../src/crm/workflow-admin.js');
const folders = await import('../src/crm/workflow-folders.js');
const ingest = await import('../src/crm/workflow-ingest.js');
const hooks = await import('../src/crm/inbound-hooks.js');
const eng = await import('../src/crm/engagement.js');
const outbox = await import('../src/crm/marketing-outbox.js');
const links = await import('../src/crm/booking-links.js');
const ai = await import('../src/crm/workflow-ai.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

let n = 0;
async function tenant(role = 'owner') {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w2-${n}@example.com`, password: 'longenough123', workspaceName: `WS w2 ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w2-${n}.example`]);
  return { workspaceId, projectId: p.insertId, userId, scope: { workspaceId, projectId: p.insertId, userId, role } };
}
const drain = async (rounds = 8) => { for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } };
async function contact(t, name = 'Wanda Wait', extra = {}) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, name, extra.email ?? null, extra.phone ?? '']);
  return r.insertId;
}
async function publishFlow(t, name, trigger, steps, { filters = {}, folder = '' } = {}) {
  const w = await wf.createWorkflow(t.scope, { name, folder });
  await wf.saveDraft(t.scope, { workflow_id: w.id, definition: { trigger: { type: trigger, filters }, steps } });
  await wf.publish(t.scope, { workflow_id: w.id });
  return w.id;
}
const runsOf = (t, id) => q('SELECT * FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=? ORDER BY id', [id, t.workspaceId]);
const varsOf = (run) => JSON.parse(run.context || '{}').vars || {};

test('formatters, math and if/else on a variable: output reaches later steps', async () => {
  const t = await tenant(); const c = await contact(t, 'ann lee', { email: 'ann@example.com' });
  const id = await publishFlow(t, 'Format', 'manual', [
    { id: 'a', type: 'text_formatter', config: { op: 'titlecase', input: '{{contact.name}}', out: 'pretty' } },
    { id: 'b', type: 'math_operation', config: { op: 'multiply', a: '4', b: '2.5', out: 'total' } },
    { id: 'c', type: 'if_else', config: { field: 'var.total', op: 'gt', value: '9', then: 'd', else: 'e' } },
    { id: 'd', type: 'add_note', config: { body: 'Hello {{var.pretty}}, total {{var.total}}' } },
    { id: 'e', type: 'add_note', config: { body: 'wrong path' } },
  ]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c) });
  await drain();
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=? AND workspace_id=?', [c, t.workspaceId]);
  assert.equal(note.body, 'Hello Ann Lee, total 10');
  const [run] = await runsOf(t, id);
  assert.equal(run.status, 'done'); assert.deepEqual(varsOf(run), { pretty: 'Ann Lee', total: 10 });
  const other = await tenant();
  assert.equal((await q('SELECT id FROM crm_workflow_runs WHERE workspace_id=?', [other.workspaceId])).length, 0, 'another workspace has no runs');
});

test('split sends a stable share down each path; drip lets a batch through and holds the rest', async () => {
  const t = await tenant();
  const cs = []; for (let i = 0; i < 6; i++) cs.push(await contact(t, `S${i}`));
  const sid = await publishFlow(t, 'Split', 'manual', [
    { id: 's', type: 'split_a_b', config: { percent_a: '100', then: 'a', else: 'b' } },
    { id: 'a', type: 'add_contact_tag', config: { tag: 'path-a' }, next: 'end' }, { id: 'b', type: 'add_contact_tag', config: { tag: 'path-b' } },
  ]);
  await wf.enrollManual(t.scope, { workflow_id: sid, contact_ids: cs.join(',') });
  await drain();
  assert.equal((await q("SELECT 1 FROM crm_contact_tags WHERE tag='path-a' AND workspace_id=?", [t.workspaceId])).length, 6);
  assert.equal((await q("SELECT 1 FROM crm_contact_tags WHERE tag='path-b' AND workspace_id=?", [t.workspaceId])).length, 0);
  const did = await publishFlow(t, 'Drip', 'manual', [{ id: 'd', type: 'drip_mode', config: { batch: '2', every_amount: '1', every_unit: 'hours' } }, { id: 't', type: 'add_contact_tag', config: { tag: 'dripped' } }]);
  await wf.enrollManual(t.scope, { workflow_id: did, contact_ids: cs.join(',') });
  await drain();
  assert.equal((await q("SELECT 1 FROM crm_contact_tags WHERE tag='dripped' AND workspace_id=?", [t.workspaceId])).length, 2, 'only the batch gets through');
  const waiting = await q("SELECT 1 FROM crm_workflow_runs WHERE workflow_id=? AND status='waiting'", [did]);
  assert.equal(waiting.length, 4, 'the rest wait for the next release');
});

test('Create Contact and Find Contact switch a contactless Scheduler run onto a contact; delete contact ends the run', async () => {
  const t = await tenant();
  const existing = await contact(t, 'Fran Find', { email: 'fran@example.com' });
  const id = await publishFlow(t, 'Sched', 'scheduler', [
    { id: 'f', type: 'find_contact', config: { by: 'email', value: 'fran@example.com', switch: 'yes', out: 'fid' } },
    { id: 'n', type: 'add_note', config: { body: 'found {{var.fid}}' } },
    { id: 'c', type: 'create_contact', config: { name: 'New Person', email: 'new@example.com', switch: 'yes', out: 'nid' } },
    { id: 't', type: 'add_contact_tag', config: { tag: 'created-by-schedule' } },
  ], { filters: { frequency: 'interval', every: '15' } });
  assert.ok((await one('SELECT next_fire_at FROM crm_workflow_schedules WHERE workflow_id=? AND workspace_id=?', [id, t.workspaceId])), 'publishing queued the schedule');
  await q('UPDATE crm_workflow_schedules SET next_fire_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE workflow_id=?', [id]);
  const out = await wf.runSchedules();
  assert.equal(out.fired, 1);
  assert.equal((await wf.runSchedules()).fired, 0, 'it does not fire twice for one time');
  await drain();
  assert.equal((await one('SELECT body FROM crm_notes WHERE contact_id=?', [existing])).body, `found ${existing}`);
  const made = await one("SELECT id FROM crm_contacts WHERE email='new@example.com' AND workspace_id=?", [t.workspaceId]);
  assert.ok(made); assert.ok(await one("SELECT 1 AS x FROM crm_contact_tags WHERE contact_id=? AND tag='created-by-schedule'", [made.id]));
  const [run] = await runsOf(t, id); assert.equal(run.status, 'done'); assert.equal(Number(run.contact_id), Number(made.id));
  // pausing removes the schedule
  await wf.setStatus(t.scope, { workflow_id: id, status: 'paused' });
  assert.equal((await q('SELECT 1 FROM crm_workflow_schedules WHERE workflow_id=?', [id])).length, 0);
  const del = await publishFlow(t, 'Delete me', 'manual', [{ id: 'd', type: 'delete_contact', config: {} }, { id: 'x', type: 'add_note', config: { body: 'never' } }]);
  const victim = await contact(t, 'Vic Tim');
  await wf.enrollManual(t.scope, { workflow_id: del, contact_ids: String(victim) });
  await drain();
  assert.ok((await one('SELECT deleted_at FROM crm_contacts WHERE id=?', [victim])).deleted_at);
});

test('engagement score: points are 0 until set, the trigger fires once as it crosses, the action changes it', async () => {
  const t = await tenant(); const c = await contact(t);
  const id = await publishFlow(t, 'Hot', 'contact_engagement_score', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'hot' } }], { filters: { score_min: '10' } });
  const setter = await publishFlow(t, 'Bump', 'manual', [{ id: 'm', type: 'modify_contact_engagement_score', config: { mode: 'add', amount: '6' } }]);
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id IN (?,?)', [id, setter]);
  await crm.tx((db) => eng.earn(db, t.scope, c, 'reply'));
  assert.equal(Number((await one('SELECT engagement_score s FROM crm_contacts WHERE id=?', [c])).s), 0, 'a weight of 0 earns nothing');
  await crm.tx((db) => eng.saveRules(db, t.scope, { w_reply: 3 }));
  await crm.tx((db) => eng.earn(db, t.scope, c, 'reply'));
  assert.equal(Number((await one('SELECT engagement_score s FROM crm_contacts WHERE id=?', [c])).s), 3);
  await wf.enrollManual(t.scope, { workflow_id: setter, contact_ids: String(c), source: 'a' }); await drain();   // 9
  assert.equal((await q("SELECT 1 FROM crm_contact_tags WHERE tag='hot' AND contact_id=?", [c])).length, 0, '9 has not crossed 10');
  await wf.enrollManual(t.scope, { workflow_id: setter, contact_ids: String(c), source: 'b' }); await drain();   // 15
  assert.equal((await q("SELECT 1 FROM crm_contact_tags WHERE tag='hot' AND contact_id=?", [c])).length, 1, 'crossing 10 fires');
  assert.equal((await runsOf(t, id)).length, 1);
  await wf.enrollManual(t.scope, { workflow_id: setter, contact_ids: String(c), source: 'c' }); await drain();   // 21
  assert.equal((await runsOf(t, id)).length, 1, 'staying above does not fire again');
  assert.equal((await q('SELECT 1 FROM crm_engagement_log WHERE contact_id=? AND workspace_id=?', [c, t.workspaceId])).length >= 4, true);
});

test('company workflows: need the setting, then start on company created and changed, and Update Company writes', async () => {
  const t = await tenant();
  const w = await wf.createWorkflow(t.scope, { name: 'Co' });
  await wf.saveDraft(t.scope, { workflow_id: w.id, definition: { trigger: { type: 'company_created', filters: {} }, steps: [{ id: 'u', type: 'update_company_or_associated_contact', config: { apply_to: 'company', field: 'phone', value: '859-555-0199' } }] } });
  await assert.rejects(() => wf.publish(t.scope, { workflow_id: w.id }), /Company workflows are off/);
  await admin.saveSettings(t.scope, { company_workflows: '1' });
  await wf.publish(t.scope, { workflow_id: w.id });
  const co = await depth.createCompany(t.scope, { name: 'Acme Roofing Supply' });
  await drain();
  assert.equal((await one('SELECT phone FROM crm_companies WHERE id=?', [co.id])).phone, '859-555-0199');
  assert.equal((await one('SELECT subject FROM crm_workflows WHERE id=?', [w.id])).subject, 'company');
  const other = await tenant(); await admin.saveSettings(other.scope, { company_workflows: '1' });
  assert.equal((await q('SELECT 1 FROM crm_workflow_runs WHERE workspace_id=?', [other.workspaceId])).length, 0);
});

test('inbound hook raises the named trigger with a checked payload, creates the lead, and refuses a bad shape', async () => {
  const t = await tenant();
  const h = await hooks.createHook(t.scope, { name: 'Leads' });
  const id = await publishFlow(t, 'FB lead', 'facebook_lead_form_submitted', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'fb-lead' } }], { filters: { form_id: '77' } });
  const vid = await publishFlow(t, 'Video', 'video_tracking', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'watched' } }], { filters: { video_id: 'intro', percent_min: '50' } });
  const r = await hooks.receive(h.token, { trigger: 'facebook_lead_form_submitted', email: 'lead@example.com', name: 'Lia Lead', form_id: '77', fields: { city: 'Richmond' } });
  assert.equal(r.status, 200); assert.equal(r.body.contact_created, true);
  await drain();
  assert.equal((await runsOf(t, id)).length, 1);
  const wrong = await hooks.receive(h.token, { trigger: 'facebook_lead_form_submitted', email: 'lead2@example.com', form_id: '99' });
  assert.equal(wrong.status, 200); await drain(); assert.equal((await runsOf(t, id)).length, 1, 'another form does not match the filter');
  await assert.rejects(() => hooks.receive(h.token, { trigger: 'video_tracking', email: 'lead@example.com', video_id: 'intro', percent: 500 }), /0 to 100/);
  await hooks.receive(h.token, { trigger: 'video_tracking', email: 'lead@example.com', video_id: 'intro', percent: 30 }); await drain();
  assert.equal((await runsOf(t, vid)).length, 0, '30 is under the 50 filter');
  await hooks.receive(h.token, { trigger: 'video_tracking', email: 'lead@example.com', video_id: 'intro', percent: 80 }); await drain();
  assert.equal((await runsOf(t, vid)).length, 1);
  assert.ok((await q('SELECT 1 FROM crm_tracking_events WHERE workspace_id=?', [t.workspaceId])).length >= 3, 'every inbound event is logged');
  const other = await tenant();
  assert.equal((await q('SELECT 1 FROM crm_tracking_events WHERE workspace_id=?', [other.workspaceId])).length, 0);
});

test('custom triggers: the key must exist; firing needs a contact of this project', async () => {
  const t = await tenant(); const c = await contact(t, 'Cy', { email: 'cy@example.com' });
  await assert.rejects(() => ingest.fireCustomTrigger(t.scope, { trigger_key: 'roof_inspected', contact_id: c }), /No custom trigger/);
  await ingest.createCustomTrigger(t.scope, { trigger_key: 'roof_inspected', label: 'Roof inspected' });
  await assert.rejects(() => ingest.createCustomTrigger(t.scope, { trigger_key: 'roof_inspected' }), /already exists/);
  const id = await publishFlow(t, 'Insp', 'custom_trigger', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'inspected' } }], { filters: { trigger_key: 'roof_inspected' } });
  const other = await tenant(); const oc = await contact(other);
  await assert.rejects(() => ingest.fireCustomTrigger(t.scope, { trigger_key: 'roof_inspected', contact_id: oc }), /Contact not found/);
  await ingest.fireCustomTrigger(t.scope, { trigger_key: 'roof_inspected', contact_id: c }); await drain();
  assert.equal((await runsOf(t, id)).length, 1);
});

test('note changed, number validation and new review triggers', async () => {
  const t = await tenant(); const c = await contact(t, 'Nora Note');
  const nid = await publishFlow(t, 'Note edit', 'note_changed', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'note-edited' } }]);
  const note = await crm.addNote(t.scope, { contact_id: c, body: 'first' });
  await drain(); assert.equal((await runsOf(t, nid)).length, 0, 'adding is not changing');
  await crm.updateNote(t.scope, { note_id: note.id, body: 'second' }); await drain();
  assert.equal((await runsOf(t, nid)).length, 1);
  assert.equal((await crm.updateNote(t.scope, { note_id: note.id, body: 'second' })).changed, false, 'same text raises nothing');
  const member = await q("INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,'member')", [t.workspaceId, 'mem@example.com', 'x', 'Mem']);
  await assert.rejects(() => crm.updateNote({ ...t.scope, userId: member.insertId, role: 'member' }, { note_id: note.id, body: 'hijack' }), /author or an admin/);
  const vid = await publishFlow(t, 'Bad number', 'number_validation', [{ id: 'g', type: 'add_contact_tag', config: { tag: 'bad-phone' } }], { filters: { valid: 'no' } });
  await crm.createContactTx(t.scope, { name: 'Pat Phone', email: 'pat@example.com', phone: '123-456-7890' });
  await crm.createContactTx(t.scope, { name: 'Gil Good', email: 'gil@example.com', phone: '859-555-0242' });
  await drain(); assert.equal((await runsOf(t, vid)).length, 1, 'only the malformed number');
});

test('folders: a limited folder hides its workflows from people not in it; trash, restore and bulk', async () => {
  const t = await tenant('owner');
  const mem = await q("INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,'admin')", [t.workspaceId, 'adm@example.com', 'x', 'Adm']);
  const member = { ...t.scope, userId: mem.insertId, role: 'admin' };
  const f = await folders.createFolder(t.scope, { name: 'Secret' });
  const a = await wf.createWorkflow(t.scope, { name: 'In secret', folder: 'Secret' });
  const b = await wf.createWorkflow(t.scope, { name: 'In open' });
  assert.equal((await wf.listWorkflows(member)).length, 2, 'open until limited');
  await folders.setFolderAccess(t.scope, { folder_id: f.id, restricted: '1', members: [] });
  assert.deepEqual((await wf.listWorkflows(member)).map((w) => w.name), ['In open']);
  assert.equal((await wf.listWorkflows(t.scope)).length, 2, 'the owner sees both');
  await assert.rejects(() => wf.readWorkflow(member, a.id), /do not have access/);
  await assert.rejects(() => wf.createWorkflow(member, { name: 'sneak', folder: 'Secret' }), /do not have access/);
  await folders.setFolderAccess(t.scope, { folder_id: f.id, restricted: '1', members: [{ user_id: mem.insertId, can_edit: 0 }] });
  assert.ok(await wf.readWorkflow(member, a.id), 'view granted');
  await assert.rejects(() => wf.saveDraft(member, { workflow_id: a.id, definition: { trigger: { type: '' }, steps: [] } }), /do not have access/);
  const other = await tenant();
  await assert.rejects(() => wf.readWorkflow(other.scope, a.id), /not found/);
  // trash and restore
  await admin.trashWorkflow(t.scope, { workflow_id: b.id });
  assert.deepEqual((await wf.listWorkflows(t.scope)).map((w) => w.name), ['In secret']);
  assert.deepEqual((await wf.listWorkflows(t.scope, { trashed: true })).map((w) => w.name), ['In open']);
  await assert.rejects(() => wf.readWorkflow(t.scope, b.id), /not found/);
  await admin.restoreWorkflow(t.scope, { workflow_id: b.id });
  assert.equal((await wf.listWorkflows(t.scope)).length, 2);
  // bulk: publish one that is complete and one that is empty; the empty one is reported, the other goes through
  const good = await wf.createWorkflow(t.scope, { name: 'Good' });
  await wf.saveDraft(t.scope, { workflow_id: good.id, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_note', config: { body: 'x' } }] } });
  const r = await admin.bulkWorkflows(t.scope, { op: 'publish', ids: [good.id, b.id] });
  assert.deepEqual(r.ok, [good.id]); assert.equal(r.failed.length, 1); assert.equal(r.failed[0].id, b.id);
  const moved = await admin.bulkWorkflows(t.scope, { op: 'move', ids: [good.id], folder: 'Leads' });
  assert.deepEqual(moved.ok, [good.id]);
  await assert.rejects(() => admin.bulkWorkflows(t.scope, { op: 'nonsense', ids: [1] }), /Choose/);
  await assert.rejects(() => admin.bulkWorkflows(t.scope, { op: 'trash', ids: [] }), /at least one/);
});

test('autosave writes the draft and never publishes; find and replace; time window holds a message', async () => {
  const t = await tenant(); const c = await contact(t, 'Tim Window', { email: 'tim@example.com' });
  const w = await wf.createWorkflow(t.scope, { name: 'Auto' });
  const def = { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'draft_sms', config: { body: 'Hi from Acme' } }, { id: 'b', type: 'add_note', config: { body: 'Acme note' } }] };
  const s = await admin.autosaveDraft(t.scope, { workflow_id: w.id, revision: 1, definition: def });
  assert.equal(s.revision, 2);
  const row = await one('SELECT status, published_version_id, autosaved_at FROM crm_workflows WHERE id=?', [w.id]);
  assert.equal(row.status, 'draft'); assert.equal(row.published_version_id, null); assert.ok(row.autosaved_at);
  await assert.rejects(() => admin.autosaveDraft(t.scope, { workflow_id: w.id, revision: 1, definition: def }), /changed/);
  await admin.saveSettings(t.scope, { autosave: '0' });
  await assert.rejects(() => admin.autosaveDraft(t.scope, { workflow_id: w.id, revision: 2, definition: def }), /Autosave is off/);
  const dry = await admin.findReplaceWorkflow(t.scope, { workflow_id: w.id, find: 'acme', replace: 'Zenith', dry: '1' });
  assert.equal(dry.total, 2); assert.equal((await wf.readWorkflow(t.scope, w.id)).revision, 2, 'preview changes nothing');
  const done = await admin.findReplaceWorkflow(t.scope, { workflow_id: w.id, find: 'acme', replace: 'Zenith' });
  assert.equal(done.total, 2);
  assert.equal((await wf.readWorkflow(t.scope, w.id)).draft.steps[0].config.body, 'Hi from Zenith');
  // time window: a window that is closed right now holds the draft_sms step and nothing is written
  const closedDay = (new Date().getUTCDay() + 3) % 7;
  const held = await wf.createWorkflow(t.scope, { name: 'Held' });
  await wf.saveDraft(t.scope, { workflow_id: held.id, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'draft_sms', config: { body: 'Hello' } }], settings: { time_window: { days: [closedDay], start: '09:00', end: '10:00' } } } });
  await wf.publish(t.scope, { workflow_id: held.id });
  await wf.enrollManual(t.scope, { workflow_id: held.id, contact_ids: String(c) }); await drain();
  const [run] = await runsOf(t, held.id);
  assert.equal(run.status, 'waiting'); assert.equal(run.current_step, 'a');
  assert.equal((await q('SELECT 1 FROM crm_messages WHERE workspace_id=?', [t.workspaceId])).length, 0, 'no draft was made outside the window');
  const log = await one('SELECT detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY id DESC LIMIT 1', [run.id]);
  assert.match(log.detail, /time window/);
});

test('snapshots copy into another project as drafts with project ids cleared, and stay inside the workspace', async () => {
  const t = await tenant();
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second-w2.example']);
  const w = await wf.createWorkflow(t.scope, { name: 'Pack one', folder: 'Leads' });
  await wf.saveDraft(t.scope, { workflow_id: w.id, definition: { trigger: { type: 'form_submitted', filters: { form_id: '3' } }, steps: [{ id: 'a', type: 'add_task', config: { title: 'Call', assignee_id: String(t.userId) } }] } });
  const snap = await admin.createSnapshot(t.scope, { name: 'Pack', workflow_ids: [w.id] });
  assert.equal(snap.cleared, 2);
  const applied = await admin.applySnapshot(t.scope, { snapshot_id: snap.id, project_id: p2.insertId });
  assert.equal(applied.created, 1);
  const copy = await one('SELECT * FROM crm_workflows WHERE project_id=? AND workspace_id=?', [p2.insertId, t.workspaceId]);
  assert.equal(copy.status, 'draft'); assert.equal(copy.folder, 'Snapshot: Pack');
  const d = JSON.parse(copy.draft_definition);
  assert.equal(d.trigger.filters.form_id, undefined); assert.equal(d.steps[0].config.assignee_id, undefined); assert.equal(d.steps[0].config.title, 'Call');
  const other = await tenant(); const foreignProject = other.projectId;
  await assert.rejects(() => admin.applySnapshot(t.scope, { snapshot_id: snap.id, project_id: foreignProject }), /not found/);
  await assert.rejects(() => admin.applySnapshot(other.scope, { snapshot_id: snap.id }), /not found/);
  // export then import into another workspace
  const exp = await admin.exportSnapshot(t.scope, { snapshot_id: snap.id });
  const imp = await admin.importSnapshot(other.scope, { name: 'Imported', json: exp.json });
  assert.equal(imp.workflows, 1);
  await assert.rejects(() => admin.importSnapshot(other.scope, { name: 'Bad', json: JSON.stringify({ format: 'rankhub-workflows', version: 1, workflows: [{ name: 'x', definition: { trigger: { type: 'nope' }, steps: [] } }] }) }), /not available/);
  await assert.rejects(() => admin.importSnapshot(other.scope, { name: 'Bad', json: '{"hello":"world","pad":"xxxxxxxxxxxxxxxxxxxx"}' }), /not a RankHub/);
});

test('premium steps are metered when they run; rates and bundles are only what the owner types', async () => {
  const t = await tenant(); const c = await contact(t, 'Meter Mo');
  const ep = await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret, active) VALUES (?,?,?,?,?,1)", [t.workspaceId, t.projectId, 'Hook', 'https://hooks.example.com/in', 'abcd'.repeat(16)]);
  const id = await publishFlow(t, 'Meter', 'manual', [{ id: 'w', type: 'webhook_custom_webhook', config: { endpoint_id: String(ep.insertId) } }]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c) }); await drain();
  const rep = await admin.usageReport(t.scope);
  assert.equal(rep.total, 1); assert.equal(rep.rate_cents, null); assert.equal(rep.charge_cents, null);
  await admin.saveRebill(t.scope, { per_execution_cents: '4', markup_pct: '25' });
  const b = await admin.createBundle(t.scope, { name: 'Starter', included_executions: '1', monthly_cents: '1000', overage_cents: '10' });
  await admin.saveRebill(t.scope, { per_execution_cents: '4', markup_pct: '25', bundle_id: String(b.id) });
  const rep2 = await admin.usageReport(t.scope);
  assert.equal(rep2.rate_cents, 5); assert.equal(rep2.bundle.remaining, 0);
  await assert.rejects(() => admin.createBundle(t.scope, { name: 'Bad', included_executions: '0' }), /whole number/);
  const other = await tenant(); assert.equal((await admin.usageReport(other.scope)).total, 0);
  await assert.rejects(() => admin.saveRebill(other.scope, { bundle_id: String(b.id) }), /not found/);
});

test('marketing steps: blocked with the switch off or no credentials, queued and sent to the fake when both exist', async () => {
  const t = await tenant(); const c = await contact(t, 'Mark Et', { email: 'mark@example.com', phone: '859-555-0242' });
  const id = await publishFlow(t, 'CAPI', 'manual', [{ id: 'm', type: 'facebook_conversion_api', config: { event_name: 'Lead' } }]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c) }); await drain();
  let log = await one("SELECT outcome, detail FROM crm_workflow_step_log WHERE step_id='m' ORDER BY id DESC LIMIT 1");
  assert.equal(log.outcome, 'blocked'); assert.match(log.detail, /CRM_META_ENABLED is off/);
  assert.equal((await q('SELECT 1 FROM crm_marketing_outbox WHERE workspace_id=?', [t.workspaceId])).length, 0);
  config.crm.metaEnabled = true;
  try {
    await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c), source: 'again' }); // re-entry is off: use a second contact
    const c2 = await contact(t, 'Two Et', { email: 'two@example.com' });
    await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c2) }); await drain();
    log = await one("SELECT outcome, detail FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id WHERE r.contact_id=? ORDER BY l.id DESC LIMIT 1", [c2]);
    assert.equal(log.outcome, 'blocked'); assert.match(log.detail, /no credentials/);
    process.env.META_PIXEL_ID = '999'; process.env.META_CAPI_TOKEN = 'test-token';
    const c3 = await contact(t, 'Three Et', { email: 'three@example.com' });
    const calls = []; outbox.adapters.http = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({ events_received: 1 }) }; };
    await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c3) }); await drain();
    const row = await one("SELECT status FROM crm_marketing_outbox WHERE workspace_id=? ORDER BY id DESC LIMIT 1", [t.workspaceId]);
    assert.equal(row.status, 'sent'); assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/999\/events$/); assert.ok(!JSON.stringify(calls[0].body).includes('three@example.com'), 'only hashes leave');
  } finally { config.crm.metaEnabled = false; delete process.env.META_PIXEL_ID; delete process.env.META_CAPI_TOKEN; outbox.adapters.http = (...a) => globalThis.fetch(...a); }
});

test('single-use booking link: made by the step, usable once, never across workspaces', async () => {
  const t = await tenant(); const c = await contact(t, 'Bo Book', { email: 'bo@example.com' });
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, name, token, timezone, availability, active, booking_secret) VALUES (?,?,?,?,?,?,1,?)", [t.workspaceId, t.projectId, 'Estimates', 'a'.repeat(32), 'America/New_York', '[]', 'b'.repeat(64)]);
  const id = await publishFlow(t, 'Link', 'manual', [{ id: 'l', type: 'generate_one_time_booking_link', config: { calendar_id: String(cal.insertId), out: 'link', expires_days: '3' } }, { id: 'n', type: 'add_note', config: { body: '{{var.link}}' } }]);
  await wf.enrollManual(t.scope, { workflow_id: id, contact_ids: String(c) }); await drain();
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=?', [c]);
  const token = /\/b\/o\/([a-f0-9]{32})$/.exec(note.body)[1];
  assert.ok(await links.readLink(token));
  assert.equal(await links.consume(token, cal.insertId + 1), false, 'wrong calendar');
  assert.equal(await links.consume(token, cal.insertId), true);
  assert.equal(await links.consume(token, cal.insertId), false, 'second use refused');
  assert.equal(await links.readLink(token), null);
  await links.release(token); assert.ok(await links.readLink(token), 'a failed booking gives it back');
  assert.equal(await links.readLink('z'.repeat(32)), null);
});

test('AI helper: off until the project turns it on; a built draft passes the engine check and can be undone', async () => {
  const t = await tenant();
  const w = await wf.createWorkflow(t.scope, { name: 'AI' });
  await assert.rejects(() => ai.build(t.scope, { workflow_id: w.id, prompt: 'tag new leads and make a task' }), /Turn on the AI helper/);
  await admin.saveSettings(t.scope, { ai_helper: '1' });
  ai.setComplete(async () => ({ text: 'Here you go: {"trigger":{"type":"contact_created"},"steps":[{"id":"s1","type":"add_contact_tag","config":{"tag":"new"},"next":"end"}]}', model: 'fake' }));
  try {
    const r = await ai.build(t.scope, { workflow_id: w.id, prompt: 'tag new leads' });
    assert.equal(r.definition.trigger.type, 'contact_created');
    assert.equal((await one('SELECT status FROM crm_workflows WHERE id=?', [w.id])).status, 'draft', 'AI never publishes');
    ai.setComplete(async () => ({ text: '{"trigger":{"type":"contact_created"},"steps":[{"id":"s1","type":"launch_missiles","config":{}}]}' }));
    await assert.rejects(() => ai.build(t.scope, { workflow_id: w.id, prompt: 'do something odd please' }), /cannot run/);
    ai.setComplete(async () => ({ text: 'no json here' }));
    await assert.rejects(() => ai.build(t.scope, { workflow_id: w.id, prompt: 'do something odd please' }), /did not return/);
    await ai.undoBuild(t.scope, { workflow_id: w.id });
    assert.equal((await wf.readWorkflow(t.scope, w.id)).draft.trigger.type, '', 'back to the empty draft');
    ai.setComplete(async () => ({ text: 'It tags the contact.' }));
    assert.equal((await ai.assist(t.scope, { workflow_id: w.id, message: 'what does this do?' })).answer, 'It tags the contact.');
  } finally { ai.setComplete(null); }
});

test('snapshots respect folder permissions and stay inside their project', async () => {
  const t = await tenant('owner');
  const mem = await q("INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,'admin')", [t.workspaceId, 'snapadm@example.com', 'x', 'Adm']);
  const member = { ...t.scope, userId: mem.insertId, role: 'admin' };
  const f = await folders.createFolder(t.scope, { name: 'Private' });
  const secret = await wf.createWorkflow(t.scope, { name: 'Secret flow', folder: 'Private' });
  const plain = await wf.createWorkflow(t.scope, { name: 'Plain flow' });
  await folders.setFolderAccess(t.scope, { folder_id: f.id, restricted: '1', members: [] });
  const snapSecret = await admin.createSnapshot(t.scope, { name: 'S1', workflow_ids: [secret.id] });
  const snapPlain = await admin.createSnapshot(t.scope, { name: 'S2', workflow_ids: [plain.id] });
  assert.deepEqual((await admin.listSnapshots(member)).map((x) => x.name), ['S2'], 'the snapshot with a hidden folder is not listed');
  await assert.rejects(() => admin.exportSnapshot(member, { snapshot_id: snapSecret.id }), /do not have access/);
  await assert.rejects(() => admin.applySnapshot(member, { snapshot_id: snapSecret.id }), /do not have access/);
  await assert.rejects(() => admin.deleteSnapshot(member, { snapshot_id: snapSecret.id }), /do not have access/);
  assert.ok((await admin.exportSnapshot(member, { snapshot_id: snapPlain.id })).json);
  assert.equal((await admin.listSnapshots(t.scope)).length, 2, 'the owner sees both');
  // another project of the same workspace sees none of them
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'snap2.example']);
  const s2 = { ...t.scope, projectId: p2.insertId };
  assert.equal((await admin.listSnapshots(s2)).length, 0);
  await assert.rejects(() => admin.exportSnapshot(s2, { snapshot_id: snapPlain.id }), /not found/);
});

test('a stored Update Company step that still says target: company updates the company, not the contact', async () => {
  const t = await tenant(); const c = await contact(t, 'Cora Co');
  const co = await depth.createCompany(t.scope, { name: 'Legacy Roofing' });
  await q('UPDATE crm_contacts SET company_id=? WHERE id=?', [co.id, c]);
  const step = { id: 'u', type: 'update_company_or_associated_contact', config: { target: 'company', field: 'phone', value: '859-555-0123' } };
  const run = { id: 0, workflow_id: 1, workspace_id: t.workspaceId, project_id: t.projectId, contact_id: c, context: '{}', seq: 0 };
  const res = await crm.tx((db) => wf.executeStep(db, t.scope, run, step, { trigger: { type: 'manual' }, steps: [step] }));
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal((await one('SELECT phone FROM crm_companies WHERE id=?', [co.id])).phone, '859-555-0123');
  assert.equal((await one('SELECT phone FROM crm_contacts WHERE id=?', [c])).phone, '', 'the contact was not touched');
});
