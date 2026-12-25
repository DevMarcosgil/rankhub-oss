// test/crm.workflow-w45.db.test.js - GHL parity W4.5 against the test database (CI).
// GHL-399 enrollment history filters: flag off, the page has no filter form and the date range is ignored; flag on, the date
// range (UTC days, inclusive, a bad or backwards date ignored) and the status filter narrow the list, and another project or
// workspace never shows.
// GHL-406 Stop on response: a reply ends a run of a workflow whose settings have stop_on_response, when that run already wrote
// to the contact. Not stopped: no message from the run, a call, a wait this reply satisfied, another contact, another project,
// a workflow without the setting. The setting keeps working with its flag off. An error in the check never stops emitEvent.
// Invented data only; nothing is sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const { emitEvent } = await import('../src/crm/events.js');
const wf = await import('../src/crm/workflows.js');
const admin = await import('../src/crm/workflow-admin.js');
const w45 = await import('../src/crm/workflow-w45.js');

let app;
const FLAGS = ['workflowHistoryFilters', 'workflowStopOnReply'];
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); for (const f of FLAGS) config.crm[f] = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const SETTING = { settings: { stop_on_response: true } };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = async (name, pid = projectId, ws = workspaceId) => (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [ws, pid, name, `${name.toLowerCase().replace(/\W/g, '')}@example.com`, userId])).insertId;
  // a workflow with one published version holding `def`; returns { id, versionId }
  const workflow = async (name, def = {}, pid = projectId, ws = workspaceId) => {
    const w = await q("INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, trigger_type) VALUES (?,?,?,?,'published','{}','manual')", [ws, pid, name, 'Leads']);
    const v = await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [ws, pid, w.insertId, JSON.stringify({ trigger: { type: 'manual', filters: {} }, steps: [], ...def })]);
    return { id: w.insertId, versionId: v.insertId };
  };
  const run = async (wf1, cid, { status = 'done', step = 'end', created = null, pid = projectId, ws = workspaceId, wait = null } = {}) => {
    const rid = (await q(
      "INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step, seq, wait_event, wait_result) VALUES (?,?,?,?,?,?,'manual','{}',?,?,2,?,?)",
      [ws, pid, wf1.id, wf1.versionId, cid, `k${Math.random()}`, status, step, wait?.event ?? null, wait?.result ?? null])).insertId;
    if (created) await q('UPDATE crm_workflow_runs SET created_at=? WHERE id=?', [created, rid]);
    return rid;
  };
  const conv = async (cid, pid = projectId, ws = workspaceId) => (await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [ws, pid, cid])).insertId;
  // an outbound message; runId set means the workflow run wrote it
  const message = async (convId, runId = null, pid = projectId, ws = workspaceId) => (await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, workflow_run_id) VALUES (?,?,?,'sms','outbound','+15550100','hi','sent',?)", [ws, pid, convId, runId])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, contact, workflow, run, conv, message, b, histPage: (wid, extra = '') => b.get(`/crm/workflows?project=${projectId}&w=${wid}&tab=history${extra}`) };
}

// ---------- GHL-399 enrollment history filters ----------
test('GHL-399 flag off: no filter form, the date range is ignored and the list is as before', async () => {
  const a = await tenant('w45-hist-off@example.com');
  const wfl = await a.workflow('Nurture');
  const cA = await a.contact('Ada Early');
  const cB = await a.contact('Ben Late');
  await a.run(wfl, cA, { created: '2026-10-01 10:00:00' });
  await a.run(wfl, cB, { created: '2026-11-01 10:00:00' });
  const r = await a.histPage(wfl.id, '&from=2026-10-30&to=2026-11-02');
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /name="from"|name="to"|Clear filters/);
  assert.match(r.body, /Ada Early/);
  assert.match(r.body, /Ben Late/);
  // the status parameter was always read on main, so it still narrows the list with the flag off
  const failedOnly = await a.histPage(wfl.id, '&status=failed');
  assert.doesNotMatch(failedOnly.body, /Ada Early|Ben Late/);
});

test('GHL-399 flag on: the date range (inclusive UTC days) and the status filter narrow the enrollments', async () => {
  config.crm.workflowHistoryFilters = true;
  const a = await tenant('w45-hist-on@example.com');
  const wfl = await a.workflow('Nurture');
  const cA = await a.contact('Ada Early');
  const cB = await a.contact('Ben Mid');
  const cC = await a.contact('Cy Late');
  const cD = await a.contact('Dee Failed');
  await a.run(wfl, cA, { created: '2026-10-01 23:59:59' });
  await a.run(wfl, cB, { created: '2026-10-15 08:00:00' });
  await a.run(wfl, cC, { created: '2026-10-31 23:30:00' });
  await a.run(wfl, cD, { created: '2026-10-15 09:00:00', status: 'failed' });

  let r = await a.histPage(wfl.id, '&from=2026-10-02&to=2026-10-31');
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /name="from" value="2026-10-02"/);
  assert.doesNotMatch(r.body, /Ada Early/);
  assert.match(r.body, /Ben Mid/);
  assert.match(r.body, /Cy Late/); // the last day is included
  assert.match(r.body, /Dee Failed/);

  r = await a.histPage(wfl.id, '&status=failed');
  assert.match(r.body, /Dee Failed/);
  assert.doesNotMatch(r.body, /Ben Mid/);

  r = await a.histPage(wfl.id, '&from=2026-12-01');
  assert.match(r.body, /No enrollments match these filters\./);

  // a bad date is ignored; a backwards range drops its end
  r = await a.histPage(wfl.id, '&from=2026-02-31');
  assert.match(r.body, /Ada Early/);
  r = await a.histPage(wfl.id, '&from=2026-10-20&to=2026-10-02');
  assert.doesNotMatch(r.body, /Ada Early/);
  assert.match(r.body, /Cy Late/);
});

test('GHL-399 the filter is scoped: another project and another workspace never show', async () => {
  config.crm.workflowHistoryFilters = true;
  const a = await tenant('w45-hist-tenant@example.com');
  const other = await tenant('w45-hist-other@example.com');
  const wfl = await a.workflow('Nurture');
  const cA = await a.contact('Ada In Project');
  await a.run(wfl, cA, { created: '2026-10-05 10:00:00' });
  // another project of the same workspace, same workflow id
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const c2 = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [a.workspaceId, p2, 'Eve Second Project', 'eve@example.com', a.userId])).insertId;
  await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step, seq) VALUES (?,?,?,?,?,'k2','manual','{}','done','end',0)", [a.workspaceId, p2, wfl.id, wfl.versionId, c2]);
  const scopeRuns = await wf.listRuns({ ...a.scope }, wfl.id, { ...w45.historyBounds({ from: '2026-10-01', to: '2026-10-31', status: '' }) });
  assert.deepEqual(scopeRuns.map((r) => r.contact_name), ['Ada In Project']);
  const otherScope = { workspaceId: other.workspaceId, projectId: other.projectId, userId: other.userId };
  assert.deepEqual(await wf.listRuns(otherScope, wfl.id, {}), []);
  // the route: the other workspace cannot open this workflow's history
  const r = await other.histPage(wfl.id, '&from=2026-10-01');
  assert.doesNotMatch(r.body, /Ada In Project|Eve Second Project/);
});

test('GHL-399 pure: the filter keeps only valid dates and statuses, and the bounds are the next day exclusive', () => {
  assert.deepEqual(w45.historyFilterOf({ from: '2026-10-02', to: '2026-10-31', status: 'failed' }), { from: '2026-10-02', to: '2026-10-31', status: 'failed' });
  assert.deepEqual(w45.historyFilterOf({ from: '2026-02-30', to: 'soon', status: 'bogus' }), { from: '', to: '', status: '' });
  assert.deepEqual(w45.historyFilterOf({ from: '2026-10-09', to: '2026-10-01' }), { from: '2026-10-09', to: '', status: '' });
  assert.deepEqual(w45.historyBounds({ from: '2026-10-02', to: '2026-10-31' }), { fromTs: '2026-10-02 00:00:00', toTs: '2026-11-01 00:00:00' });
  assert.deepEqual(w45.historyBounds({ from: '', to: '' }), {});
});

// ---------- GHL-406 Stop on response ----------
test('GHL-406 a reply ends a waiting run that already wrote to the contact (and logs it)', async () => {
  const a = await tenant('w45-stop@example.com');
  const wfl = await a.workflow('Follow up', SETTING);
  const cid = await a.contact('Ana Reply');
  const cv = await a.conv(cid);
  const rid = await a.run(wfl, cid, { status: 'waiting', step: 'wait1' });
  await a.message(cv, rid);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms', conversation_id: cv, body: 'yes' }));
  const [row] = await q('SELECT status, wait_event, next_run_at FROM crm_workflow_runs WHERE id=?', [rid]);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.wait_event, null);
  assert.equal(row.next_run_at, null);
  const [log] = await q("SELECT outcome, step_type FROM crm_workflow_step_log WHERE run_id=? ORDER BY id DESC LIMIT 1", [rid]);
  assert.equal(log.outcome, 'stopped');
  assert.equal(log.step_type, 'stop_on_response');
});

test('GHL-406 not stopped: no message from the run, a call, another contact, another project, no setting, a wait the reply satisfied', async () => {
  const a = await tenant('w45-stop-no@example.com');
  const withSetting = await a.workflow('With setting', SETTING);
  const plain = await a.workflow('No setting', {});
  const cid = await a.contact('Bea');
  const other = await a.contact('Cal');
  const cv = await a.conv(cid);
  const otherConv = await a.conv(other);
  // no message written by the run
  const noMsg = await a.run(withSetting, cid, { status: 'waiting' });
  // a message, but the workflow has no setting
  const noSetting = await a.run(plain, cid, { status: 'waiting' });
  await a.message(cv, noSetting);
  // the reply is the one this run waits for: it resumes, it is not stopped
  const satisfied = await a.run(withSetting, cid, { status: 'waiting', step: 'w2', wait: { event: 'customer_replied', result: 'event' } });
  await a.message(cv, satisfied);
  // another contact's run
  const otherRun = await a.run(withSetting, other, { status: 'waiting' });
  await a.message(otherConv, otherRun);
  // another project: its contact and run
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second2.example'])).insertId;
  const c2 = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [a.workspaceId, p2, 'Dan Second', 'dan@example.com', a.userId])).insertId;
  const cv2 = await a.conv(c2, p2);
  const p2Run = await a.run(withSetting, c2, { status: 'waiting', pid: p2 });
  await a.message(cv2, p2Run, p2);

  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms' }));
  const statusOf = async (id) => (await q('SELECT status FROM crm_workflow_runs WHERE id=?', [id]))[0].status;
  assert.equal(await statusOf(noMsg), 'waiting');
  assert.equal(await statusOf(noSetting), 'waiting');
  assert.equal(await statusOf(satisfied), 'waiting');
  assert.equal(await statusOf(otherRun), 'waiting');
  assert.equal(await statusOf(p2Run), 'waiting');

  // a call is not a reply to a message
  const callRun = await a.run(withSetting, cid, { status: 'waiting' });
  await a.message(cv, callRun);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'call' }));
  assert.equal(await statusOf(callRun), 'waiting');
});

test('GHL-406 the stored setting keeps working with its flag off, and the flag only shows the checkbox', async () => {
  config.crm.workflowStopOnReply = false;
  const a = await tenant('w45-stop-flag@example.com');
  const wfl = await a.workflow('Kept', SETTING);
  const cid = await a.contact('Fay');
  const cv = await a.conv(cid);
  const rid = await a.run(wfl, cid, { status: 'active' });
  await a.message(cv, rid);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'email' }));
  assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [rid]))[0].status, 'cancelled');
  // the checkbox is hidden when the flag is off
  const wfl2 = await a.workflow('Plain', {});
  const page = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${wfl2.id}&tab=settings`);
  assert.doesNotMatch(page.body, /name="stop_on_response"/);
});

test('GHL-406 flag on: the settings checkbox shows the saved state; the save form reads the checkbox', () => {
  config.crm.workflowStopOnReply = true;
  const base = { trigger: { type: 'manual', filters: {} }, steps: [], settings: { time_window: undefined } };
  // checked (hidden 0 then checkbox 1), unchecked (only the hidden 0), absent (flag-style no change)
  assert.equal(w45.stopOnReplySetting(base, { stop_on_response: ['0', '1'] }).settings.stop_on_response, true);
  assert.equal(w45.stopOnReplySetting({ ...base, settings: { stop_on_response: true } }, { stop_on_response: '0' }).settings, undefined);
  assert.equal(w45.stopOnReplySetting({ ...base, settings: { stop_on_response: true } }, {}).settings.stop_on_response, true);
  config.crm.workflowStopOnReply = false;
  assert.equal(w45.stopOnReplySetting({ ...base, settings: { stop_on_response: true } }, { stop_on_response: '0' }).settings.stop_on_response, true);
});

test('GHL-406 validateDefinition: with the flag off the setting is kept only when the stored definition already had it; flag on keeps it', () => {
  const d = { trigger: { type: '', filters: {} }, steps: [], settings: { stop_on_response: true } };
  config.crm.workflowStopOnReply = false;
  assert.equal(wf.validateDefinition(d).settings, undefined);
  assert.deepEqual(wf.validateDefinition(d, { stopKept: true }).settings, { stop_on_response: true });
  config.crm.workflowStopOnReply = true;
  assert.deepEqual(wf.validateDefinition(d).settings, { stop_on_response: true });
  assert.equal(wf.validateDefinition({ trigger: { type: '', filters: {} }, steps: [] }).settings, undefined);
  config.crm.workflowStopOnReply = false;
});

test('GHL-406 messages are linked to their run only for a workflow with the setting', async () => {
  const a = await tenant('w45-link@example.com');
  const plain = await a.workflow('Plain', {});
  const cid = await a.contact('Gus');
  const cv = await a.conv(cid);
  const rid = await a.run(plain, cid, { status: 'active' });
  const mid = await a.message(cv, null);
  await tx((db) => w45.linkRunMessage(db, a.workspaceId, mid, { id: rid }, {}));
  assert.equal((await q('SELECT workflow_run_id FROM crm_messages WHERE id=?', [mid]))[0].workflow_run_id, null);
  await tx((db) => w45.linkRunMessage(db, a.workspaceId, mid, { id: rid }, SETTING));
  assert.equal(Number((await q('SELECT workflow_run_id FROM crm_messages WHERE id=?', [mid]))[0].workflow_run_id), rid);
});

test('GHL-406 fails open: the check itself throws on a broken database, and the after-commit wrapper swallows it', async () => {
  const broken = { all: async () => { throw new Error('boom'); } };
  await assert.rejects(() => w45.stopRunsOnReply(broken, { workspaceId: 1, projectId: 1 }, 5, { channel: 'sms' }), /boom/);
  // a call or a reply with no contact is skipped before any read
  assert.equal(await w45.stopOnReplyAfterCommit({}, { workspaceId: 1, projectId: 1 }, null, { channel: 'sms' }), undefined);
  assert.equal(await w45.stopOnReplyAfterCommit({}, { workspaceId: 1, projectId: 1 }, 5, { channel: 'call' }), undefined);
  // the wrapper with no transaction runs its job and reports 0 instead of throwing (no run for this contact in project 1)
  assert.equal(await w45.stopOnReplyAfterCommit({}, { workspaceId: 1, projectId: 1 }, 999999, { channel: 'sms' }), 0);
});

// ---------- D-A3-016 run links on messages ----------
test('D-A3-016 flag off: the message has no run key and no link; flag on: a same-project run links to its step log, another project does not', async () => {
  const { readConversation } = await import('../src/crm/messaging.js');
  const a = await tenant('w45-link-view@example.com');
  const wfl = await a.workflow('Sender', {});
  const cid = await a.contact('Ivy');
  const cv = await a.conv(cid);
  const rid = await a.run(wfl, cid, { status: 'done' });
  const midLinked = await a.message(cv, rid);
  await q('UPDATE crm_messages SET workflow_step_seq=2 WHERE id=?', [midLinked]);
  // a message from another project's run, in this conversation's id space (must never link)
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Other', 'other-link.example'])).insertId;
  const c2 = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [a.workspaceId, p2, 'Jo Other', 'jo@example.com', a.userId])).insertId;
  const wfl2 = await a.workflow('Other sender', {}, p2);
  const rid2 = await a.run(wfl2, c2, { status: 'done', pid: p2 });
  await a.message(cv, rid2, a.projectId); // a bad link on this thread: the run is in project 2

  config.crm.workflowRunLinks = false;
  let view = await readConversation(a.scope, cv, { markRead: false });
  assert.ok(view.messages.every((m) => !('workflow_run_id' in m) && !('run_link' in m)));

  config.crm.workflowRunLinks = true;
  view = await readConversation(a.scope, cv, { markRead: false });
  const linked = view.messages.find((m) => Number(m.workflow_run_id) === rid);
  assert.ok(linked, 'the message from the run is in the thread');
  assert.equal(linked.run_link, `/crm/workflows?project=${a.projectId}&w=${wfl.id}&tab=logs&run_id=${rid}#step-2`);
  const foreign = view.messages.find((m) => Number(m.workflow_run_id) === rid2);
  assert.equal(foreign.run_link, undefined);
  config.crm.workflowRunLinks = false;
});

test('D-A3-016 linkRunMessage links every workflow message only with the flag on', async () => {
  const a = await tenant('w45-link-flag@example.com');
  const plain = await a.workflow('Plain', {});
  const cid = await a.contact('Kit');
  const cv = await a.conv(cid);
  const rid = await a.run(plain, cid, { status: 'active' });
  const mid = await a.message(cv, null);
  config.crm.workflowRunLinks = true;
  await tx((db) => w45.linkRunMessage(db, a.workspaceId, mid, { id: rid }, {}));
  config.crm.workflowRunLinks = false;
  assert.equal(Number((await q('SELECT workflow_run_id FROM crm_messages WHERE id=?', [mid]))[0].workflow_run_id), rid);
});

test('D-A3-016 the step-log row carries its anchor only with the flag on (the page is as before with it off)', async () => {
  const a = await tenant('w45-anchor@example.com');
  const wfl = await a.workflow('Anchored', {});
  const cid = await a.contact('Lou');
  const rid = await a.run(wfl, cid, { status: 'done' });
  await q("INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)", [a.workspaceId, a.projectId, rid, 2, 's1', 'send_email', 'done', 'sent']);
  const url = `/crm/workflows?project=${a.projectId}&w=${wfl.id}&tab=logs&run_id=${rid}`;
  config.crm.workflowRunLinks = false;
  assert.doesNotMatch((await a.b.get(url)).body, /id="step-2"/);
  config.crm.workflowRunLinks = true;
  assert.match((await a.b.get(url)).body, /<tr id="step-2"><td class="mono">/);
  config.crm.workflowRunLinks = false;
});

// ---------- review fixes: stop isolation, failure, blocked, flag-off saves, non-owner ----------
const mustOf = async (a, payload) => { const r = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
const sessionOf = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const draftOf = async (id) => JSON.parse((await q('SELECT draft_definition FROM crm_workflows WHERE id=?', [id]))[0].draft_definition);

test('GHL-406 the stop never crosses a workspace (another workspace run on the same contact id is untouched)', async () => {
  config.crm.workflowStopOnReply = true;
  const a = await tenant('w45-xws-a@example.com');
  const b2 = await tenant('w45-xws-b@example.com');
  const cidA = await a.contact('Xia Same');
  const cv = await a.conv(cidA);
  const runA = await a.run(await a.workflow('A flow', SETTING), cidA, { status: 'waiting' });
  await a.message(cv, runA);
  const wB = await b2.workflow('B flow', SETTING);
  const runB = (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, context, status, current_step, seq) VALUES (?,?,?,?,?,'kx','manual','{}','waiting','w',2)", [b2.workspaceId, b2.projectId, wB.id, wB.versionId, cidA])).insertId;
  const convB = await b2.conv(cidA, b2.projectId, b2.workspaceId);
  await b2.message(convB, runB, b2.projectId, b2.workspaceId);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cidA, { channel: 'sms' }));
  assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [runA]))[0].status, 'cancelled');
  assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [runB]))[0].status, 'waiting');
  config.crm.workflowStopOnReply = false;
});

test('GHL-406 a real database error inside the stop leaves the inbound message committed and the run untouched', async () => {
  const a = await tenant('w45-fail@example.com');
  const cid = await a.contact('Ola Fail');
  const cv = await a.conv(cid);
  const rid = await a.run(await a.workflow('Fails', SETTING), cid, { status: 'waiting' });
  await a.message(cv, rid);
  await q("CREATE TRIGGER w45_fail_stop BEFORE INSERT ON crm_workflow_step_log FOR EACH ROW BEGIN IF NEW.step_type='stop_on_response' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='forced for test'; END IF; END");
  const origErr = console.error; const logged = []; console.error = (...args) => logged.push(args.join(' '));
  try {
    const inbound = await tx(async (db) => {
      const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status) VALUES (?,?,?,'sms','inbound','yes please','received')", [a.workspaceId, a.projectId, cv]);
      await emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms' });
      return r.insertId;
    });
    assert.equal((await q('SELECT id FROM crm_messages WHERE id=?', [inbound])).length, 1, 'the inbound message is committed');
    assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [rid]))[0].status, 'waiting');
    assert.ok(logged.some((l) => /stop-on-response failed/.test(l)), 'the error is logged');
  } finally {
    console.error = origErr;
    await q('DROP TRIGGER IF EXISTS w45_fail_stop');
  }
});

test('GHL-406 a blocked or discarded message is not a message we wrote to the contact', async () => {
  const a = await tenant('w45-blocked@example.com');
  const cid = await a.contact('Ben Blocked');
  const cv = await a.conv(cid);
  const rid = await a.run(await a.workflow('Blocked', SETTING), cid, { status: 'waiting' });
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status, workflow_run_id) VALUES (?,?,?,'sms','outbound','+15550100','hi','blocked',?)", [a.workspaceId, a.projectId, cv, rid]);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms' }));
  assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [rid]))[0].status, 'waiting');
});

test('GHL-406 the step-log row takes its sequence number from the locked run row', async () => {
  const a = await tenant('w45-seq@example.com');
  const cid = await a.contact('Sue Seq');
  const cv = await a.conv(cid);
  const wfl = await a.workflow('Seq', SETTING);
  const rid = await a.run(wfl, cid, { status: 'waiting', step: 'wait9' });
  await q('UPDATE crm_workflow_runs SET seq=7 WHERE id=?', [rid]);
  await a.message(cv, rid);
  await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms' }));
  const [log] = await q("SELECT seq FROM crm_workflow_step_log WHERE run_id=? AND step_type='stop_on_response'", [rid]);
  assert.equal(Number(log.seq), 7);
  assert.equal((await q('SELECT seq FROM crm_workflow_runs WHERE id=?', [rid]))[0].seq, 8);
});

test('GHL-406 flag off: a save cannot switch the setting on; a stored setting survives a later save and the publish', async () => {
  config.crm.workflowStopOnReply = false;
  const a = await tenant('w45-save-off@example.com');
  const id = (await mustOf(a, { action: 'create-workflow', name: 'Off saves' })).id;
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 1, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_note', config: { body: 'Hello' } }], settings: { stop_on_response: true } } });
  assert.equal((await draftOf(id)).settings, undefined, 'flag off: a new setting is not kept');
  config.crm.workflowStopOnReply = true;
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 2, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_note', config: { body: 'Hello' } }], settings: { stop_on_response: true } } });
  config.crm.workflowStopOnReply = false;
  assert.equal((await draftOf(id)).settings.stop_on_response, true);
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 3, definition: { trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'add_note', config: { body: 'Hello' } }] } });
  assert.equal((await draftOf(id)).settings.stop_on_response, true, 'a save without the key keeps it');
  await mustOf(a, { action: 'publish', workflow_id: id });
  const v = (await q('SELECT definition FROM crm_workflow_versions WHERE workflow_id=? ORDER BY id DESC LIMIT 1', [id]))[0];
  assert.equal(JSON.parse(v.definition).settings.stop_on_response, true, 'the published version keeps it');
});

test('GHL-406 flag off: an imported snapshot cannot switch the setting on; flag on it can', async () => {
  const a = await tenant('w45-import@example.com');
  const json = JSON.stringify({ format: 'rankhub-workflows', version: 1, workflows: [{ name: 'Imported', folder: '', allow_reentry: false, definition: { trigger: { type: '', filters: {} }, steps: [], settings: { stop_on_response: true } } }] });
  const scope = { workspaceId: a.workspaceId, projectId: a.projectId, userId: a.userId, role: 'owner', customUrl: true };
  config.crm.workflowStopOnReply = false;
  const off = await admin.importSnapshot(scope, { name: 'Off import', json });
  await admin.applySnapshot(scope, { snapshot_id: off.id });
  const offRow = (await q("SELECT draft_definition FROM crm_workflows WHERE workspace_id=? AND name='Imported' ORDER BY id LIMIT 1", [a.workspaceId]))[0];
  assert.equal(JSON.parse(offRow.draft_definition).settings, undefined);
  await q("DELETE FROM crm_workflows WHERE workspace_id=? AND name='Imported'", [a.workspaceId]);
  config.crm.workflowStopOnReply = true;
  const on = await admin.importSnapshot(scope, { name: 'On import', json });
  await admin.applySnapshot(scope, { snapshot_id: on.id });
  const onRow = (await q("SELECT draft_definition FROM crm_workflows WHERE workspace_id=? AND name='Imported' ORDER BY id LIMIT 1", [a.workspaceId]))[0];
  assert.equal(JSON.parse(onRow.draft_definition).settings.stop_on_response, true);
  config.crm.workflowStopOnReply = false;
});

test('GHL-406 a member or viewer cannot save the setting (the owner-only builder save refuses them)', async () => {
  config.crm.workflowStopOnReply = true;
  const a = await tenant('w45-nonowner@example.com');
  const wf1 = (await mustOf(a, { action: 'create-workflow', name: 'Owner only' })).id;
  for (const role of ['member', 'viewer']) {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, `${role}-w45@example.com`, 'x', role, role]);
    const b = createBrowser(app, { cookie: `rh_session=${sessionOf(r.insertId, a.workspaceId)}` });
    const res = await b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'save-builder', workflow_id: wf1, revision: 1, definition: { trigger: { type: 'manual' }, steps: [], settings: { stop_on_response: true } } });
    assert.equal(res.statusCode, 403, role);
  }
  assert.equal((await draftOf(wf1)).settings, undefined);
  config.crm.workflowStopOnReply = false;
});

test('GHL-406 the stop is retried when the first attempt gets a retryable 1020 (snapshot isolation), and then stops the run', async () => {
  const a = await tenant('w45-retry@example.com');
  const cid = await a.contact('Ria Retry');
  const cv = await a.conv(cid);
  const rid = await a.run(await a.workflow('Retry', SETTING), cid, { status: 'waiting' });
  await a.message(cv, rid);
  // a non-transactional marker, so it survives the rollback of the failed first attempt
  await q('CREATE TABLE IF NOT EXISTS w45_attempts (n INT) ENGINE=MyISAM');
  await q('DELETE FROM w45_attempts');
  await q("CREATE TRIGGER w45_retry_once BEFORE INSERT ON crm_workflow_step_log FOR EACH ROW BEGIN IF NEW.step_type='stop_on_response' AND (SELECT COUNT(*) FROM w45_attempts) = 0 THEN INSERT INTO w45_attempts VALUES (1); SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Record has changed since last read', MYSQL_ERRNO=1020; END IF; END");
  const origErr = console.error; console.error = () => {};
  try {
    await tx((db) => emitEvent(db, a.scope, 'customer_replied', cid, { channel: 'sms' }));
    assert.equal((await q('SELECT COUNT(*) AS n FROM w45_attempts'))[0].n, 1, 'the first attempt failed with 1020');
    assert.equal((await q('SELECT status FROM crm_workflow_runs WHERE id=?', [rid]))[0].status, 'cancelled', 'the retry stopped the run');
    assert.equal((await q("SELECT COUNT(*) AS n FROM crm_workflow_step_log WHERE run_id=? AND step_type='stop_on_response'", [rid]))[0].n, 1);
  } finally {
    console.error = origErr;
    await q('DROP TRIGGER IF EXISTS w45_retry_once');
    await q('DROP TABLE IF EXISTS w45_attempts');
  }
});

test('GHL-406 flag off: an owner can turn a stored setting off (true to false), but cannot switch it on (false to true)', async () => {
  config.crm.workflowStopOnReply = false;
  const a = await tenant('w45-off-toggle@example.com');
  const id = (await mustOf(a, { action: 'create-workflow', name: 'Toggle' })).id;
  const step = [{ id: 'a', type: 'add_note', config: { body: 'Hello' } }];
  config.crm.workflowStopOnReply = true;
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 1, definition: { trigger: { type: 'manual' }, steps: step, settings: { stop_on_response: true } } });
  config.crm.workflowStopOnReply = false;
  assert.equal((await draftOf(id)).settings.stop_on_response, true);
  // true to false, flag off: allowed
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 2, definition: { trigger: { type: 'manual' }, steps: step, settings: { stop_on_response: false } } });
  assert.equal((await draftOf(id)).settings, undefined, 'turned off');
  // false to true, flag off: refused
  await mustOf(a, { action: 'save-builder', workflow_id: id, revision: 3, definition: { trigger: { type: 'manual' }, steps: step, settings: { stop_on_response: true } } });
  assert.equal((await draftOf(id)).settings, undefined, 'not switched on with the flag off');
});
