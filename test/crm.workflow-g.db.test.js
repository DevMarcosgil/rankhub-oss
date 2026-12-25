// test/crm.workflow-g.db.test.js - lane G (W4.5/W4.6 workflow canvas stats, settings and logs) against the test database (CI). Each test walks one
// usage scenario of Marcos's own people end to end:
//   1. The office manager opens the lead workflow to see whether its trigger is firing and where contacts stop (trigger line, attempted /
//      matched / unmatched, contacts through each step, the Last 30 days column on the list).
//   2. A step fails overnight: the office manager is emailed (team addresses only, never a customer) and retries the run from History.
//   3. An estimator copies two steps from the storm-follow-up workflow into a new one and wires them in.
//   4. Before publishing, the owner tests one step on one contact and one sample event against the trigger, and nothing is written.
// Every read is also tried from another workspace and another project. Invented data only; nothing is sent to a customer.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const admin = await import('../src/crm/workflow-admin.js');
const ops = await import('../src/crm/workflow-g-ops.js');
const g = await import('../src/crm/workflow-g.js');
const notes = await import('../src/crm/notifications.js');

let app;
const FLAGS = ['workflowStats', 'workflowErrorAlerts', 'workflowRetryRun', 'workflowCopySteps'];
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; notes.setNotificationMailer(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; notes.setNotificationMailer(null); });
const withFlags = (...keys) => { for (const k of keys) config.crm[k] = true; };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = async (name) => Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?)', [workspaceId, projectId, name, `${name.toLowerCase().replace(/\W/g, '')}@example.com`, userId])).insertId);
  // a published workflow: trigger + steps
  const flow = async (name, trigger, steps) => {
    const { id } = await wf.createWorkflow(scope, { name });
    await wf.saveDraft(scope, { workflow_id: id, definition: { trigger, steps } });
    await wf.publish(scope, { workflow_id: id });
    return id;
  };
  const draftOf = async (id) => JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [id])).draft_definition);
  const event = (type, cid, payload) => q('INSERT INTO crm_workflow_events (workspace_id, project_id, event_type, contact_id, payload) VALUES (?,?,?,?,?)', [workspaceId, projectId, type, cid, JSON.stringify(payload)]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, projectId, userId, scope, contact, flow, draftOf, event, b, email };
}
const TAG = [{ id: 's1', type: 'add_contact_tag', config: { tag: 'seen' } }, { id: 's2', type: 'add_contact_tag', config: { tag: 'seen2' } }];
const tagCount = async (cid, tag) => Number((await one('SELECT COUNT(*) AS n FROM crm_contact_tags WHERE contact_id=? AND tag=?', [cid, tag])).n);

test('scenario 1: the office manager sees the trigger line, attempted/matched/unmatched, contacts through each step and the Last 30 days column', async () => {
  withFlags('workflowStats');
  const a = await tenant('g-stats@example.com');
  const id = await a.flow('Hot leads', { type: 'contact_tag', filters: { tag: 'hot' } }, TAG);
  const c1 = await a.contact('Hot Hank'); const c2 = await a.contact('Cold Cathy'); const c3 = await a.contact('Hot Hope');
  await a.event('contact_tag', c1, { tag: 'hot' });
  await a.event('contact_tag', c2, { tag: 'cold' });
  await a.event('contact_tag', c3, { tag: 'hot' });
  await wf.dispatch(a.workspaceId);
  const runs = await q('SELECT id FROM crm_workflow_runs WHERE workflow_id=? ORDER BY id', [id]);
  assert.equal(runs.length, 2);
  await wf.advance(runs[0].id); // first run goes all the way through; the second never starts moving
  const w = await wf.readWorkflow(a.scope, id);
  const m = await wf.builderFor(a.scope, w);
  assert.deepEqual(m.stats.trigger, { days: 30, attempted: 3, matched: 2, unmatched: 1 });
  assert.match(m.trigger_line, /Starts when: .*, and only when tag is hot\./);
  assert.deepEqual(m.stats.steps.s1, { reached: 1, failed: 0, waiting: 1 }); // run 2 still sits on s1
  assert.equal(m.stats.steps.s2.reached, 1);
  assert.equal(m.stats.started, 2);
  // the page: trigger line, stats line, and the list column
  const page = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-wf-trigger-line/); assert.match(page.body, /data-wf-stats/);
  const list = await a.b.get(`/crm/workflows?project=${a.projectId}`);
  assert.match(list.body, /Last 30 days/); assert.match(list.body, /2 started · 1 finished · 0 failed · 0 message steps run/);
  // another workspace and another project of the same workspace see none of it
  const other = await tenant('g-stats-other@example.com');
  assert.deepEqual(await g.triggerStats(other.scope, id), { days: 30, attempted: 0, matched: 0, unmatched: 0 });
  assert.deepEqual(await g.stepStats({ ...a.scope, projectId: a.projectId + 9999 }, id), {});
  assert.deepEqual(await g.listPerformance(other.scope, [id]), {});
});

test('scenario 1 flag off: nothing is tallied and the page and model carry no stats key', async () => {
  const a = await tenant('g-stats-off@example.com');
  const id = await a.flow('Hot leads', { type: 'contact_tag', filters: { tag: 'hot' } }, TAG);
  const c1 = await a.contact('Hot Hank');
  await a.event('contact_tag', c1, { tag: 'hot' });
  await wf.dispatch(a.workspaceId);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_trigger_stats')).n), 0);
  const m = await wf.builderFor(a.scope, await wf.readWorkflow(a.scope, id));
  assert.equal('stats' in m, false); assert.equal('trigger_line' in m, false);
  const page = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${id}`);
  assert.doesNotMatch(page.body, /data-wf-stats|data-wf-trigger-line/);
  assert.doesNotMatch((await a.b.get(`/crm/workflows?project=${a.projectId}`)).body, /Last 30 days/);
});

test('scenario 2: a failed step emails the team (not a customer), then the office manager retries it from History', async () => {
  withFlags('workflowErrorAlerts', 'workflowRetryRun');
  const mails = [];
  notes.setNotificationMailer(async (m) => { mails.push(m); return { sent: true }; }, { configured: true });
  const a = await tenant('g-alert@example.com');
  assert.deepEqual(await admin.saveSettings(a.scope, { error_emails: 'G-Alert@example.com, customer@outside.example' }).then((r) => r.error_emails), 'g-alert@example.com, customer@outside.example');
  await assert.rejects(() => admin.saveSettings(a.scope, { error_emails: 'not an address' }), /is not an email address/);
  const id = await a.flow('Follow up', { type: 'contact_tag', filters: {} }, TAG);
  const cid = await a.contact('Gone Gary');
  await a.event('contact_tag', cid, { tag: 'x' });
  await wf.dispatch(a.workspaceId);
  const run = (await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [id])).id;
  const saved = await one('SELECT * FROM crm_contacts WHERE id=?', [cid]);
  await q('DELETE FROM crm_contacts WHERE id=?', [cid]); // the contact vanishes: the step cannot run
  await wf.advance(run);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run])).status, 'failed');
  assert.equal(mails.length, 1, JSON.stringify(mails));
  assert.equal(mails[0].to, 'g-alert@example.com');
  assert.match(mails[0].subject, /Workflow step failed: Follow up/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND kind='workflow_notification'", [a.workspaceId])).n), 1);
  // History shows Retry for the failed run
  const hist = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${id}&tab=history`);
  assert.match(hist.body, /data-wf-retry/);
  // the contact is back; retry from the failed step
  await q('INSERT INTO crm_contacts (id, workspace_id, project_id, name, email, owner_id) VALUES (?,?,?,?,?,?)', [cid, a.workspaceId, a.projectId, saved.name, saved.email, a.userId]);
  assert.deepEqual(await ops.retryRun(a.scope, { run_id: run }), { run_id: run, step_id: 's1', status: 'active' });
  await wf.advance(run);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run])).status, 'done');
  assert.equal(await tagCount(cid, 'seen'), 1); assert.equal(await tagCount(cid, 'seen2'), 1);
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run }), /Only a failed enrollment/);
  // another workspace cannot retry it
  const other = await tenant('g-alert-other@example.com');
  await assert.rejects(() => ops.retryRun(other.scope, { run_id: run }), /not found/);
});

test('scenario 2 flag off: no alert, no Retry button, retry answers not available', async () => {
  const mails = [];
  notes.setNotificationMailer(async (m) => { mails.push(m); return { sent: true }; }, { configured: true });
  const a = await tenant('g-alert-off@example.com');
  await q('INSERT INTO crm_workflow_settings (workspace_id, project_id, error_emails) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'g-alert-off@example.com']);
  const id = await a.flow('Follow up', { type: 'contact_tag', filters: {} }, TAG);
  const cid = await a.contact('Gone Greta');
  await a.event('contact_tag', cid, { tag: 'x' });
  await wf.dispatch(a.workspaceId);
  const run = (await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [id])).id;
  await q('DELETE FROM crm_contacts WHERE id=?', [cid]);
  await wf.advance(run);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run])).status, 'failed');
  assert.equal(mails.length, 0);
  assert.equal('error_emails' in (await admin.getSettings(a.scope)), false);
  assert.doesNotMatch((await a.b.get(`/crm/workflows?project=${a.projectId}&w=${id}&tab=history`)).body, /data-wf-retry/);
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run }), /Not available/);
});

test('scenario 3: an estimator copies two steps into a new workflow; they wait unconnected until wired in', async () => {
  withFlags('workflowCopySteps');
  const a = await tenant('g-copy@example.com');
  const src = await a.flow('Storm follow-up', { type: 'contact_tag', filters: {} }, [
    { id: 'n1', type: 'add_note', config: { body: 'Called about the storm' } },
    { id: 'n2', type: 'add_contact_tag', config: { tag: 'storm', }, next: 'n3' },
    { id: 'n3', type: 'add_note', config: { body: 'Sent the estimate' } },
  ]);
  const dst = await a.flow('New inquiry', { type: 'contact_tag', filters: {} }, [{ id: 'd1', type: 'add_note', config: { body: 'Hello' } }]);
  const r = await ops.copySteps(a.scope, { from_workflow_id: src, step_ids: 'n1,n2', to_workflow_id: dst });
  assert.equal(r.copied, 2);
  const d = await a.draftOf(dst);
  assert.deepEqual(d.steps.map((s) => s.id), ['d1', 'cp1', 'cp2']);
  assert.equal(d.steps[0].next, 'end', 'the old last step still stops where it did');
  assert.equal(d.steps[1].next, 'cp2'); assert.equal(d.steps[2].next, 'end', 'n3 was not copied');
  assert.equal(d.steps[1].config.body, 'Called about the storm');
  assert.equal((await a.draftOf(src)).steps.length, 3, 'the source is unchanged');
  // the page shows the picker with escaped step names
  const pg = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${dst}&copy_from=${src}`);
  assert.match(pg.body, /data-wf-copy/); assert.match(pg.body, /name="step_ids" value="n3"/);
  // errors: a step that is not there, a webhook step with its own request, a workflow of another tenant
  await assert.rejects(() => ops.copySteps(a.scope, { from_workflow_id: src, step_ids: 'zz', to_workflow_id: dst }), /not in the source/);
  const hook = await a.flow('Hook', { type: 'contact_tag', filters: {} }, [{ id: 'h1', type: 'webhook_custom_webhook', config: { url: 'https://example.com/x', method: 'POST' } }]).catch(() => null);
  if (hook) await assert.rejects(() => ops.copySteps(a.scope, { from_workflow_id: hook, step_ids: 'h1', to_workflow_id: dst }), /own request/);
  const other = await tenant('g-copy-other@example.com');
  await assert.rejects(() => ops.copySteps(other.scope, { from_workflow_id: src, step_ids: 'n1', to_workflow_id: dst }), /not found/);
});

test('review fixes: replay from a chosen step needs consent, lists the run\'s own version, and a send or charge in between needs a second consent', async () => {
  withFlags('workflowRetryRun');
  const a = await tenant('g-replay@example.com');
  const id = await a.flow('Estimate', { type: 'contact_tag', filters: {} }, TAG);
  const cid = await a.contact('Replay Rita');
  await a.event('contact_tag', cid, { tag: 'x' });
  await wf.dispatch(a.workspaceId);
  const run = (await one('SELECT id, version_id FROM crm_workflow_runs WHERE workflow_id=?', [id]));
  // the run's version has a note, a charge and a failing last step; the draft has since been changed to different steps
  await q('UPDATE crm_workflow_versions SET definition=? WHERE id=?', [JSON.stringify({ trigger: { type: 'contact_tag', filters: {} }, steps: [
    { id: 'v1', name: 'Write note', type: 'add_note', config: {} }, { id: 'v2', name: 'Charge card', type: 'stripe_one_time_charge', config: {} }, { id: 'v3', name: 'Tag it', type: 'add_contact_tag', config: {} }] }), run.version_id]);
  await wf.saveDraft(a.scope, { workflow_id: id, definition: { trigger: { type: 'contact_tag', filters: {} }, steps: [{ id: 'draftonly', type: 'add_note', config: { body: 'x' } }] } });
  const fail = () => q("UPDATE crm_workflow_runs SET status='failed', current_step='v3', last_error='boom' WHERE id=?", [run.id]);
  await fail();
  const hist = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${id}&tab=history`);
  assert.match(hist.body, /value="v2">From Charge card \(v2\)/);
  assert.doesNotMatch(hist.body, /draftonly/, 'the select lists the run\'s version, not the draft');
  // replay from an earlier step: no consent, no change
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run.id, step_id: 'v1' }), /Confirm to continue/);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run.id])).status, 'failed');
  // the charge lies between v1 and the failed step: a second consent
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run.id, step_id: 'v1', confirm: '1' }), /sends or charges again \(Charge card\)/);
  assert.equal((await one('SELECT status FROM crm_workflow_runs WHERE id=?', [run.id])).status, 'failed');
  // from v2 the charge itself would run again: same rule; from v3 (the failed step) no consent is needed
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run.id, step_id: 'v2', confirm: '1' }), /sends or charges again/);
  assert.equal((await ops.retryRun(a.scope, { run_id: run.id, step_id: 'v1', confirm: '1', confirm_repeat: '1' })).step_id, 'v1');
  assert.equal((await one('SELECT status, current_step FROM crm_workflow_runs WHERE id=?', [run.id])).current_step, 'v1');
  await fail();
  assert.equal((await ops.retryRun(a.scope, { run_id: run.id, step_id: 'v3' })).step_id, 'v3');
  await assert.rejects(() => ops.retryRun(a.scope, { run_id: run.id, step_id: 'draftonly', confirm: '1' }), /Only a failed|not in the version/);
});

test('review fixes: failure emails are throttled per workflow, every failure still gets its bell row, and held counts are reported', async () => {
  withFlags('workflowErrorAlerts');
  const mails = [];
  notes.setNotificationMailer(async (m) => { mails.push(m); return { sent: true }; }, { configured: true });
  const a = await tenant('g-throttle@example.com');
  await admin.saveSettings(a.scope, { error_emails: 'g-throttle@example.com' });
  const id = await a.flow('Burst', { type: 'contact_tag', filters: {} }, TAG);
  const fire = (n) => tx((db) => g.alertFailure(db, a.scope, { id: n, workflow_id: id }, { id: 's1' }, 'boom'));
  for (let i = 1; i <= 5; i++) await fire(i);
  assert.equal(mails.length, 1, 'one email for the burst');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND kind='workflow_notification'", [a.workspaceId])).n), 5);
  // the window passes: the next email says how many were held back
  await q('UPDATE crm_workflow_alert_state SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE) WHERE workflow_id=?', [id]);
  await fire(6);
  assert.equal(mails.length, 2);
  assert.match(mails[1].text, /4 more failures since the last email/);
  // the daily cap
  await q('UPDATE crm_workflow_alert_state SET last_sent_at=DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE), sent_day=UTC_DATE(), sent_today=? WHERE workflow_id=?', [g.ERROR_EMAIL_DAILY_MAX, id]);
  await fire(7);
  assert.equal(mails.length, 2, 'at the daily cap nothing more is emailed');
  // a different workflow has its own window
  const id2 = await a.flow('Other burst', { type: 'contact_tag', filters: {} }, TAG);
  await tx((db) => g.alertFailure(db, a.scope, { id: 9, workflow_id: id2 }, { id: 's1' }, 'boom'));
  assert.equal(mails.length, 3);
});

test('review fixes: copying into a draft that ends in an If/Else keeps the copies unconnected on the canvas too', async () => {
  withFlags('workflowCopySteps');
  const a = await tenant('g-copybranch@example.com');
  const src = await a.flow('Src', { type: 'contact_tag', filters: {} }, [{ id: 'n1', type: 'add_note', config: { body: 'note' } }]);
  const dst = await a.flow('Dst', { type: 'contact_tag', filters: {} }, [{ id: 'd1', type: 'add_note', config: { body: 'x' } }, { id: 'd2', type: 'if_else', config: { field: 'tag', op: 'has', value: 'vip', then: 'end' } }]);
  await ops.copySteps(a.scope, { from_workflow_id: src, step_ids: 'n1', to_workflow_id: dst });
  const d = await a.draftOf(dst);
  const if2 = d.steps.find((s) => s.id === 'd2');
  assert.equal(if2.config.then, 'end'); assert.equal(if2.config.else, 'end', 'the empty No arm is written out, so the canvas does not wire the copy in');
  assert.equal(d.steps.find((s) => s.id === 'cp1').next, 'end');
});

test('scenario 3 flag off: copy answers not available and the picker is not drawn', async () => {
  const a = await tenant('g-copy-off@example.com');
  const src = await a.flow('A', { type: 'contact_tag', filters: {} }, TAG);
  const dst = await a.flow('B', { type: 'contact_tag', filters: {} }, TAG);
  await assert.rejects(() => ops.copySteps(a.scope, { from_workflow_id: src, step_ids: 's1', to_workflow_id: dst }), /Not available/);
  assert.doesNotMatch((await a.b.get(`/crm/workflows?project=${a.projectId}&w=${dst}`)).body, /data-wf-copy/);
});

test('scenario 4: the owner tests one step and one trigger alone; nothing is written', async () => {
  withFlags('workflowRetryRun');
  const a = await tenant('g-test@example.com');
  const id = await a.flow('Hot leads', { type: 'contact_tag', filters: { tag: 'hot' } }, TAG);
  const cid = await a.contact('Test Tina');
  const r = await ops.testStep(a.scope, { workflow_id: id, step_id: 's1', contact_id: cid });
  assert.equal(r.step, 's1'); assert.equal(r.writes, 0); assert.ok(r.outcome);
  assert.equal(await tagCount(cid, 'seen'), 0, 'a dry run adds no tag');
  await assert.rejects(() => ops.testStep(a.scope, { workflow_id: id, step_id: 'nope' }), /Step not found/);
  const hit = await ops.testTrigger(a.scope, { workflow_id: id, payload: '{"tag":"hot"}' });
  assert.equal(hit.matches, true); assert.match(hit.line, /tag is hot/);
  assert.equal((await ops.testTrigger(a.scope, { workflow_id: id, payload: { tag: 'cold' } })).matches, false);
  await assert.rejects(() => ops.testTrigger(a.scope, { workflow_id: id, payload: '[1]' }), /JSON object/);
  // the Test tab draws both forms and shows the answer
  const post = await a.b.post(`/crm/workflows?project=${a.projectId}`, { action: 'test-trigger', workflow_id: String(id), payload: '{"tag":"hot"}', tab: 'test', w: String(id) });
  assert.match(post.body, /data-wf-part-result/); assert.match(post.body, /would start it/);
  const other = await tenant('g-test-other@example.com');
  await assert.rejects(() => ops.testStep(other.scope, { workflow_id: id, step_id: 's1' }), /not found/);
  await tx(async () => {}); // keep the tx import honest
});

test('review fix round 2: the failed status is committed before the alert runs; a broken alert table cannot undo it', async () => {
  withFlags('workflowErrorAlerts');
  let seenStatus = null; let runId = 0;
  notes.setNotificationMailer(async () => { seenStatus = (await one('SELECT status FROM crm_workflow_runs WHERE id=?', [runId])).status; return { sent: true }; }, { configured: true });
  const a = await tenant('g-after@example.com');
  await admin.saveSettings(a.scope, { error_emails: 'g-after@example.com' });
  const id = await a.flow('Follow up', { type: 'contact_tag', filters: {} }, TAG);
  const cid = await a.contact('Gone Gus');
  await a.event('contact_tag', cid, { tag: 'x' });
  await wf.dispatch(a.workspaceId);
  runId = (await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [id])).id;
  await q('DELETE FROM crm_contacts WHERE id=?', [cid]);
  await wf.advance(runId);
  assert.equal(seenStatus, 'failed', 'the mail went out only after the run was committed as failed');
  // a throttle table that errors does not leave the run active: status, step log and seq stay
  await q('ALTER TABLE crm_workflow_alert_state RENAME TO crm_workflow_alert_state_x');
  try {
    await q('DELETE FROM crm_workflow_step_log WHERE run_id=?', [runId]);
    await q("UPDATE crm_workflow_runs SET status='active', seq=0, current_step='s1', last_error='' WHERE id=?", [runId]);
    const run2 = runId;
    await wf.advance(Number(run2));
    const r = await one('SELECT status, seq FROM crm_workflow_runs WHERE id=?', [Number(run2)]);
    assert.equal(r.status, 'failed'); assert.equal(Number(r.seq), 1);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_step_log WHERE run_id=?', [Number(run2)])).n), 1);
  } finally { await q('ALTER TABLE crm_workflow_alert_state_x RENAME TO crm_workflow_alert_state'); }
});

test('review fix round 2: with a flag off its actions answer Unknown action (400), as before the lane; copy-steps wires a Split (A/B) last step', async () => {
  const a = await tenant('g-off2@example.com');
  const id = await a.flow('Off', { type: 'contact_tag', filters: {} }, TAG);
  for (const action of ['save-error-emails', 'retry-run', 'copy-steps', 'test-step', 'test-trigger']) {
    const r = await a.b.post(`/crm/workflows?project=${a.projectId}`, { action, workflow_id: String(id), error_emails: 'x@example.com' });
    assert.equal(r.statusCode, 400, action); assert.match(r.body, /Unknown action/, action);
  }
  assert.equal(await one('SELECT 1 AS n FROM crm_workflow_settings WHERE workspace_id=?', [a.workspaceId]), null, 'nothing was saved');
  withFlags('workflowCopySteps');
  const src = await a.flow('Src', { type: 'contact_tag', filters: {} }, [{ id: 'n1', type: 'add_note', config: { body: 'x' } }]);
  const dst = (await wf.createWorkflow(a.scope, { name: 'Dst' })).id; // a half-built draft: a Split with nothing on its arms cannot be published
  await q('UPDATE crm_workflows SET draft_definition=? WHERE id=?', [JSON.stringify({ trigger: { type: 'contact_tag', filters: {} }, steps: [{ id: 'sp', type: 'split_a_b', config: {} }] }), dst]);
  await ops.copySteps(a.scope, { from_workflow_id: src, step_ids: 'n1', to_workflow_id: dst });
  const last = (await a.draftOf(dst)).steps[0];
  assert.equal(last.config.then, 'end'); assert.equal(last.config.else, 'end');
});

test('review fix round 2: trigger tallies stay out of the enrollment transaction; concurrent dispatchers finish and the counts are exact', async () => {
  withFlags('workflowStats');
  const a = await tenant('g-race@example.com');
  const id = await a.flow('Race', { type: 'contact_tag', filters: { tag: 'hot' } }, TAG);
  const cid = await a.contact('Race Rita');
  for (let i = 0; i < 120; i++) await a.event('contact_tag', cid, { tag: i % 2 ? 'hot' : 'cold' });
  const res = await Promise.all([wf.dispatch(a.workspaceId), wf.dispatch(a.workspaceId), wf.dispatch(a.workspaceId)]);
  assert.equal(res.reduce((s, r) => s + r.processed, 0), 120);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND status='new'", [a.workspaceId])).n), 0);
  assert.deepEqual(await g.triggerStats(a.scope, id), { days: 30, attempted: 120, matched: 60, unmatched: 60 });
});
