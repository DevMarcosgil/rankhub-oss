// test/crm.workflow-builder.test.js — CRM workflow canvas editor and wait modes (migration 247), database lane.
//   save-builder: one validation with the form (save-json), roles, tenants, stale revisions.
//   until_date: resumes at the right instant in the workspace time zone, across daylight-saving changes.
//   until_reply / until_event: a waiting run resumes on the event, or takes its timeout path; other contacts,
//   other workspaces and runs that are not waiting are untouched; the open pixel and the click redirect are real events.
//   disabled steps are skipped and a step's own `next` decides the path.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const wf = await import('../src/crm/workflows.js');
const { tx } = await import('../src/crm/store.js');
const { emitEvent } = await import('../src/crm/events.js');
const { recordOpen } = await import('../src/crm/email-out.js');
const { recordClick } = await import('../src/crm/click-track.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/workflows?format=json&project=${projectId}${extra}`;
  return {
    b, userId,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `builder${n}@example.com`, password: 'longenough123', workspaceName: `WS builder ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-builder-${n}.example`]);
  return { workspaceId, projectId: p.insertId, userId, owner: client(userId, workspaceId, p.insertId), scope: { workspaceId, projectId: p.insertId, userId } };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}-${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), role, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function contact(t, name = 'Wanda Wait') {
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, name]);
  return c.insertId;
}
// A published manual-trigger workflow with these steps; returns its id.
async function published(t, name, steps) {
  const w = await t.owner.must({ action: 'create-workflow', name });
  await t.owner.must({ action: 'save-builder', workflow_id: w.id, revision: 1, definition: { trigger: { type: 'manual' }, steps } });
  await t.owner.must({ action: 'publish', workflow_id: w.id });
  return w.id;
}
async function enrollRun(t, workflowId, contactId) {
  await t.owner.must({ action: 'enroll', workflow_id: workflowId, contact_ids: String(contactId) });
  return one('SELECT * FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=? ORDER BY id DESC LIMIT 1', [workflowId, contactId]);
}
const runOf = (id) => one('SELECT * FROM crm_workflow_runs WHERE id=?', [id]);
const tagsOf = async (contactId) => (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [contactId])).map((r) => r.tag);
const logOf = (runId) => q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [runId]);
const emit = (t, type, who, payload = {}) => tx((db) => emitEvent(db, t.scope, type, who, payload));
async function dateField(t, contactId, key, value) {
  const f = await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact',?,?,'date')", [t.workspaceId, t.projectId, key, key]);
  await q('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [f.insertId, contactId, t.workspaceId, t.projectId, value]);
}

test('save-builder: saves the canvas definition with the form\'s validation, returns what is unfinished, refuses the rest', async () => {
  const t = await tenant();
  const w = await t.owner.must({ action: 'create-workflow', name: 'Canvas' });
  const good = { trigger: { type: 'manual' }, steps: [
    { id: 'a', type: 'add_contact_tag', config: { tag: 'x' }, next: 'w', name: 'Tag them' },
    { id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '2', timeout_unit: 'days', timeout_to: 'late' }, next: 'end' },
    { id: 'late', type: 'add_note', config: { body: '' }, disabled: true },
    { id: 'half', type: 'add_contact_tag', config: {} },
  ] };
  const r = await t.owner.must({ action: 'save-builder', workflow_id: w.id, revision: 1, definition: good });
  assert.equal(r.revision, 2);
  assert.deepEqual(r.definition.steps.map((s) => [s.id, s.next, !!s.disabled, s.name || '']), [['a', 'w', false, 'Tag them'], ['w', 'end', false, ''], ['late', undefined, true, ''], ['half', undefined, false, '']]);
  assert.equal(r.problems.length, 1, `only the unfinished, turned-on step: ${r.problems}`);
  assert.match(r.problems[0], /Step 4 \([^)]+\): Tag is empty/);
  // The same definition through save-json lands identically: one format, one validation.
  const w2 = await t.owner.must({ action: 'create-workflow', name: 'Form' });
  await t.owner.must({ action: 'save-json', workflow_id: w2.id, revision: 1, definition: JSON.stringify(good) });
  assert.deepEqual((await wf.readWorkflow(t.scope, w2.id)).draft, (await wf.readWorkflow(t.scope, w.id)).draft);

  const before = await wf.readWorkflow(t.scope, w.id);
  const refuse = async (definition, re, label) => {
    const x = await t.owner.act({ action: 'save-builder', workflow_id: w.id, revision: before.revision, definition });
    assert.equal(x.statusCode, 400, `${label}: ${x.body}`);
    assert.match(x.json().error || x.json().flash, re, label);
    assert.equal((await wf.readWorkflow(t.scope, w.id)).revision, before.revision, `${label}: the draft did not change`);
  };
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'nonsense', config: {} }] }, /Unknown step type/, 'unknown step type');
  const plannedAction = wf.catalogue().actions.find((a) => a.status === 'planned'); // wave 2 made every catalogued action live or blocked, so there may be none left
  if (plannedAction) await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: plannedAction.key, config: {} }] }, /not available yet/, 'planned action');
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_contact_tag', config: { tag: 'x' }, next: 'ghost' }] }, /missing step ghost/, 'a next that points nowhere');
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '1', timeout_to: 'ghost' } }] }, /missing step ghost/, 'a timeout path that points nowhere');
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'w', type: 'wait', config: { mode: 'until_date', date_field: 'whatever' } }] }, /choose a date the CRM holds/, 'a date the CRM does not hold');
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'w', type: 'wait', config: { mode: 'forever' } }] }, /Wait mode/, 'a wait mode that does not exist');
  await refuse({ trigger: { type: 'manual' }, steps: [{ id: 'w', type: 'wait', config: { mode: 'until_event', event: 'contact_deleted', timeout_amount: '1' } }] }, /not one the system records/, 'an event the system does not record');
  await refuse({ trigger: { type: 'nope' }, steps: [] }, /not available yet/, 'a trigger that is not live');
  await refuse({ trigger: { type: 'manual' }, steps: Array.from({ length: 51 }, (_, i) => ({ id: `s${i}`, type: 'add_contact_tag', config: { tag: 'x' } })) }, /up to 50 steps/, 'too many steps');
  await refuse('this is not json', /valid JSON/, 'not JSON');

  assert.equal((await t.owner.act({ action: 'save-builder', workflow_id: w.id, revision: 1, definition: good })).statusCode, 409, 'a stale revision is refused');
  // Roles and tenants.
  for (const role of ['member', 'viewer']) assert.equal((await (await addUser(t, role)).act({ action: 'save-builder', workflow_id: w.id, revision: before.revision, definition: good })).statusCode, 403, role);
  const other = await tenant();
  assert.equal((await other.owner.act({ action: 'save-builder', workflow_id: w.id, revision: before.revision, definition: good })).statusCode, 404, 'another workspace cannot save into this draft');
  assert.deepEqual((await wf.readWorkflow(t.scope, w.id)).draft, before.draft, 'and nothing changed');
});

test('the builder page model offers the engine\'s real catalogue and the workspace\'s lookups', async () => {
  const t = await tenant();
  const w = await t.owner.must({ action: 'create-workflow', name: 'Model' });
  await dateField(t, await contact(t), 'renewal', '2031-03-10');
  const x = (await t.owner.read(`&w=${w.id}`)).extra;
  const b = x.builder;
  assert.equal(b.workflow_id, w.id);
  assert.ok(b.catalogue.actions.some((a) => a.key === 'wait' && a.status === 'live'));
  assert.ok(b.catalogue.actions.some((a) => a.key === 'end'));
  assert.ok(b.catalogue.actions.some((a) => a.status === 'blocked' && a.flag), 'flag-gated actions are offered with their flag');
  assert.ok(!b.catalogue.actions.some((a) => a.status === 'planned'), 'planned actions are not offered');
  assert.deepEqual(b.dateFields.map((f) => f.key), ['custom.renewal']);
  assert.ok(b.stepFields.wait.some(([k]) => k === 'timeout_amount'));
  assert.ok(Object.keys(b.waitEvents).includes('proposal.signed'));
  const page = await t.owner.b.get(`/crm/workflows?project=${t.projectId}&w=${w.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-wf-builder/);
  const embedded = page.body.match(/id="wf-builder-data">([\s\S]*?)<\/script>/)[1];
  assert.ok(!embedded.includes('</'), 'the embedded model cannot close its own script tag');
  assert.equal(JSON.parse(embedded).workflow_id, w.id, 'and it parses back to the same model');
});

test('until a date: resumes at the right instant in the workspace time zone, across both daylight-saving changes', async () => {
  const t = await tenant();
  const day = (extra) => ({ id: 'w', type: 'wait', config: { mode: 'until_date', date_field: 'custom.renewal', offset_amount: '1', offset_unit: 'days', offset_dir: 'before', at_time: '09:00', ...extra }, next: 'tag' });
  const tag = { id: 'tag', type: 'add_contact_tag', config: { tag: 'woke' } };
  const wid = await published(t, 'Renewal reminder', [day(), tag]);
  // 2031-03-10 minus one day is Sunday 2031-03-09, the day the clocks move forward in New York: 09:00 EDT = 13:00Z.
  const spring = await contact(t, 'Spring'); await dateField(t, spring, 'renewal', '2031-03-10');
  let run = await enrollRun(t, wid, spring);
  await wf.advance(run.id);
  run = await runOf(run.id);
  assert.equal(run.status, 'waiting');
  assert.equal(new Date(run.next_run_at).toISOString(), '2031-03-09T13:00:00.000Z');
  assert.equal(run.wait_event, null, 'a date wait is not an event wait');
  assert.deepEqual(await tagsOf(spring), [], 'nothing runs before the date');
  // Autumn: 2031-11-03 minus one day is Sunday 2031-11-02, when the clocks go back: 09:00 EST = 14:00Z.
  const autumn = await contact(t, 'Autumn');
  const fid = (await one("SELECT id FROM crm_custom_fields WHERE project_id=? AND field_key='renewal'", [t.projectId])).id;
  await q('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [fid, autumn, t.workspaceId, t.projectId, '2031-11-03']);
  let run2 = await enrollRun(t, wid, autumn);
  await wf.advance(run2.id);
  assert.equal(new Date((await runOf(run2.id)).next_run_at).toISOString(), '2031-11-02T14:00:00.000Z');
  // The workspace zone is the one that counts: Los Angeles resumes at 09:00 PST/PDT, not 09:00 Eastern.
  await q("UPDATE workspaces SET timezone='America/Los_Angeles' WHERE id=?", [t.workspaceId]);
  const la = await contact(t, 'LA');
  await q('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?)', [fid, la, t.workspaceId, t.projectId, '2031-03-10']);
  const run3 = await enrollRun(t, wid, la);
  await wf.advance(run3.id);
  assert.equal(new Date((await runOf(run3.id)).next_run_at).toISOString(), '2031-03-09T16:00:00.000Z');
  // Due: the parked run wakes, runs the next step and finishes.
  await q('UPDATE crm_workflow_runs SET next_run_at=? WHERE id=?', [new Date(Date.now() - 1000), run.id]);
  await wf.advance(run.id);
  assert.equal((await runOf(run.id)).status, 'done');
  assert.deepEqual(await tagsOf(spring), ['woke']);
});

test('until a date: a date already past continues or ends as chosen; a contact with no date carries on', async () => {
  const t = await tenant();
  const tag = { id: 'tag', type: 'add_contact_tag', config: { tag: 'after' } };
  const mk = (extra) => ({ id: 'w', type: 'wait', config: { mode: 'until_date', date_field: 'custom.renewal', ...extra }, next: 'tag' });
  const past = await contact(t, 'Past'); await dateField(t, past, 'renewal', '2020-01-01');
  const none = await contact(t, 'None');
  const cont = await published(t, 'Continue', [mk({}), tag]);
  const stop = await published(t, 'Stop', [mk({ if_past: 'end' }), tag]);
  let r = await enrollRun(t, cont, past); await wf.advance(r.id);
  assert.equal((await runOf(r.id)).status, 'done'); assert.deepEqual(await tagsOf(past), ['after']);
  await q('DELETE FROM crm_contact_tags WHERE contact_id=?', [past]);
  r = await enrollRun(t, stop, past); await wf.advance(r.id);
  assert.equal((await runOf(r.id)).status, 'done'); assert.deepEqual(await tagsOf(past), [], 'if_past=end finishes without running the rest');
  assert.match((await logOf(r.id))[0].detail, /had passed, workflow ended/);
  r = await enrollRun(t, cont, none); await wf.advance(r.id);
  assert.equal((await runOf(r.id)).status, 'done'); assert.deepEqual(await tagsOf(none), ['after']);
  assert.equal((await logOf(r.id))[0].outcome, 'skipped');
});

test('until reply: the contact\'s reply resumes the run; only that contact, only in that workspace', async () => {
  const t = await tenant();
  const wid = await published(t, 'Chase', [
    { id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '2', timeout_unit: 'days', timeout_to: 'late' }, next: 'ok' },
    { id: 'ok', type: 'add_contact_tag', config: { tag: 'replied' }, next: 'end' },
    { id: 'late', type: 'add_contact_tag', config: { tag: 'no-reply' }, next: 'end' },
  ]);
  const a = await contact(t, 'Ann'); const b = await contact(t, 'Bo');
  const ra = await enrollRun(t, wid, a); const rb = await enrollRun(t, wid, b);
  await wf.advance(ra.id); await wf.advance(rb.id);
  let run = await runOf(ra.id);
  assert.equal(run.status, 'waiting'); assert.equal(run.wait_event, 'customer_replied'); assert.equal(run.wait_timeout_step, 'late'); assert.equal(run.wait_step_id, 'w'); assert.equal(run.wait_result, null);
  assert.ok(new Date(run.next_run_at).getTime() > Date.now() + 47 * 3600000, 'the deadline is two days out');

  // Another workspace with a contact of the same id does nothing here.
  const other = await tenant();
  await tx((db) => emitEvent(db, other.scope, 'customer_replied', a, { channel: 'sms' }));
  assert.equal((await runOf(ra.id)).wait_result, null, 'an event in another workspace never wakes this run');
  // An event of a different kind does nothing either.
  await emit(t, 'proposal.signed', a);
  assert.equal((await runOf(ra.id)).wait_result, null);
  // Ann replies: only Ann's run wakes.
  await emit(t, 'customer_replied', a, { channel: 'sms' });
  assert.equal((await runOf(ra.id)).wait_result, 'event');
  assert.equal((await runOf(rb.id)).wait_result, null, 'Bo is still waiting');
  assert.ok(new Date((await runOf(ra.id)).next_run_at).getTime() <= Date.now() + 1000, 'it is due now');
  await wf.advance(ra.id);
  run = await runOf(ra.id);
  assert.equal(run.status, 'done'); assert.equal(run.wait_event, null);
  assert.deepEqual(await tagsOf(a), ['replied']);
  assert.deepEqual((await logOf(ra.id)).map((l) => [l.step_id, l.outcome]), [['w', 'wait'], ['w', 'resumed'], ['ok', 'ok']]);
  // A later reply finds nothing to wake.
  await emit(t, 'customer_replied', a, {});
  assert.equal((await runOf(ra.id)).status, 'done');
  // Bo never replies: the deadline passes and the timeout path runs.
  await q('UPDATE crm_workflow_runs SET next_run_at=? WHERE id=?', [new Date(Date.now() - 60000), rb.id]);
  await wf.advance(rb.id);
  assert.equal((await runOf(rb.id)).status, 'done');
  assert.deepEqual(await tagsOf(b), ['no-reply']);
  const log = await logOf(rb.id);
  assert.deepEqual(log.map((l) => [l.step_id, l.outcome]), [['w', 'wait'], ['w', 'timeout'], ['late', 'ok']]);
  assert.match(log[1].detail, /Timed out waiting for a reply; took the timeout path/);
});

test('until event: the open pixel and the click redirect resume a run; without a timeout path the run carries on', async () => {
  const t = await tenant();
  const steps = (event) => [
    { id: 'w', type: 'wait', config: { mode: 'until_event', event, timeout_amount: '3', timeout_unit: 'days' }, next: 'tag' },
    { id: 'tag', type: 'add_contact_tag', config: { tag: `after-${event}` }, next: 'end' },
  ];
  const opened = await published(t, 'Opened', steps('email_opened'));
  const clicked = await published(t, 'Clicked', steps('email_clicked'));
  const signed = await published(t, 'Signed', steps('proposal.signed'));
  const c = await contact(t, 'Cy');
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [t.workspaceId, t.projectId, c]);
  const msg = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,'email','outbound','cy@example.com','Hi','Hello','sent','')", [t.workspaceId, t.projectId, conv.insertId]);
  const token = 'ab'.repeat(16);
  await q('UPDATE crm_messages SET open_token=? WHERE id=?', [token, msg.insertId]);
  const r1 = await enrollRun(t, opened, c); const r2 = await enrollRun(t, clicked, c); const r3 = await enrollRun(t, signed, c);
  for (const r of [r1, r2, r3]) await wf.advance(r.id);
  assert.deepEqual([r1, r2, r3].map((r) => r.id).length, 3);
  assert.equal((await runOf(r1.id)).wait_event, 'email_opened');
  assert.equal(await recordOpen(token), true);
  assert.equal((await runOf(r1.id)).wait_result, 'event', 'the open pixel woke the run waiting for an open');
  assert.equal((await runOf(r2.id)).wait_result, null, 'an open does not wake a run waiting for a click');
  await recordClick(msg.insertId);
  assert.equal((await runOf(r2.id)).wait_result, 'event', 'the click redirect woke the run waiting for a click');
  assert.equal((await runOf(r3.id)).wait_result, null);
  await emit(t, 'proposal.signed', c, { proposal_id: 1 });
  assert.equal((await runOf(r3.id)).wait_result, 'event');
  for (const r of [r1, r2, r3]) { await wf.advance(r.id); assert.equal((await runOf(r.id)).status, 'done'); assert.equal((await logOf(r.id))[1].outcome, 'resumed'); }
  assert.deepEqual(await tagsOf(c), ['after-email_clicked', 'after-email_opened', 'after-proposal.signed']);
  // A timeout with no timeout path carries on the same way.
  const c2 = await contact(t, 'Di');
  const r4 = await enrollRun(t, opened, c2); await wf.advance(r4.id);
  await q('UPDATE crm_workflow_runs SET next_run_at=? WHERE id=?', [new Date(Date.now() - 1000), r4.id]);
  await wf.advance(r4.id);
  assert.deepEqual(await tagsOf(c2), ['after-email_opened']);
  assert.equal((await logOf(r4.id))[1].outcome, 'timeout');
});

test('a turned-off step is skipped and a step\'s own next decides the path', async () => {
  const t = await tenant();
  const wid = await published(t, 'Paths', [
    { id: 'a', type: 'add_contact_tag', config: { tag: 'one' }, next: 'c' },
    { id: 'b', type: 'add_contact_tag', config: { tag: 'never' }, next: 'end' },
    { id: 'c', type: 'add_contact_tag', config: { tag: 'three' }, next: 'd' },
    { id: 'd', type: 'add_contact_tag', config: { tag: 'off' }, disabled: true, next: 'e' },
    { id: 'e', type: 'add_contact_tag', config: { tag: 'five' }, next: 'end' },
  ]);
  const c = await contact(t);
  const r = await enrollRun(t, wid, c);
  await wf.advance(r.id);
  assert.equal((await runOf(r.id)).status, 'done');
  assert.deepEqual(await tagsOf(c), ['five', 'one', 'three']);
  assert.deepEqual((await logOf(r.id)).map((l) => [l.step_id, l.outcome]), [['a', 'ok'], ['c', 'ok'], ['d', 'skipped'], ['e', 'ok']]);
  // "Test workflow" walks the same path and does not wait on a reply.
  const w2 = await published(t, 'Test walk', [{ id: 'w', type: 'wait', config: { mode: 'until_reply', timeout_amount: '1', timeout_unit: 'days' }, next: 'end' }]);
  const sim = await wf.simulate(t.scope, { workflow_id: w2, contact_id: c });
  assert.equal(sim.writes, 0);
  assert.match(sim.trace[0].detail, /Wait for a reply, up to 1 days/);
});

test('a step name that tries to close the script tag stays inert in the rendered page', async () => {
  const t = await tenant();
  const w = await t.owner.must({ action: 'create-workflow', name: 'Evil' });
  const evil = '</script><script>alert(1)</script>';
  await t.owner.must({ action: 'save-builder', workflow_id: w.id, revision: 1, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_note', config: { body: evil }, name: evil }] } });
  const page = await t.owner.b.get(`/crm/workflows?project=${t.projectId}&w=${w.id}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('</script><script>alert(1)'), 'the raw payload never reaches the page');
  const embedded = page.body.match(/id="wf-builder-data">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(embedded).definition.steps[0].name, evil, 'the model still carries the text, escaped');
});
