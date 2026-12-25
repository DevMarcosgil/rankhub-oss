// test/crm.lane-f.db.test.js - CRM lane F (2026-11-13) against the test database (CI). One end-to-end walk per usage scenario:
//   1. Office manager routes roof leads with a Router rule that needs two things at once (tag AND tag, or tag OR tag).
//   2. Crew lead / office manager: a lead asked a question; wait for a team reply, else tag it for escalation (team-reply wait).
//   3. Estimator: a Loop repeats three follow-up passes, then carries on.
//   4. Owner: the Custom Webhook delivery log shows what went out and what failed.
// Each is also tried with its flag off, and the log from a second workspace and a second project. Invented data only; nothing is sent.
process.env.CRM_WORKFLOW_ROUTER = '1'; process.env.CRM_WORKFLOW_ROUTER_GROUPS = '1'; process.env.CRM_WORKFLOW_LOOP = '1';
process.env.CRM_WORKFLOW_TEAM_REPLY_WAIT = '1'; process.env.CRM_WEBHOOK_LOG = '1'; process.env.CRM_CUSTOM_WEBHOOK = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { dbAvailable, resetTables } = await import('./helpers.js');

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const w41 = await import('../src/crm/workflow-w41.js');
const { EventEmitter } = await import('node:events');

const FLAGS = ['workflowRouter', 'workflowRouterGroups', 'workflowLoop', 'workflowTeamReplyWait', 'webhookLog', 'customWebhook'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const k of FLAGS) config.crm[k] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const k of FLAGS) config.crm[k] = false; });
const withFlags = (...keys) => { for (const k of keys) config.crm[k] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name, email2) => tx((db) => createContact(db, scope, { name, email: email2 }));
  const tag = (contactId, t) => q('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [workspaceId, contactId, t]);
  const hasTag = async (contactId, t) => Number((await one('SELECT COUNT(*) AS n FROM crm_contact_tags WHERE workspace_id=? AND contact_id=? AND tag=?', [workspaceId, contactId, t])).n) === 1;
  // Saves a definition as a published workflow version and starts a run for the contact at the first step.
  const start = async (name, def, contactId) => {
    const clean = wf.validateDefinition(def, { routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all' });
    const wid = Number((await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','manual')", [workspaceId, projectId, name])).insertId);
    const vid = Number((await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [workspaceId, projectId, wid, JSON.stringify(clean)])).insertId);
    const rid = Number((await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, current_step, context) VALUES (?,?,?,?,?,?,'manual','active',?,'{}')", [workspaceId, projectId, wid, vid, contactId, `t:${wid}:${contactId}`, clean.steps[0].id])).insertId);
    return { wid, rid };
  };
  const runRow = (rid) => one('SELECT * FROM crm_workflow_runs WHERE id=?', [rid]);
  const log = (rid) => q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY id', [rid]);
  return { workspaceId, projectId, userId, scope, contact, tag, hasTag, start, runRow, log };
}
const tagStep = (id, t) => ({ id, type: 'add_contact_tag', config: { tag: t } });

// ---- scenario 1: the router with two checks ----
const routerDef = () => ({ trigger: { type: '', filters: {} }, steps: [
  { id: 'rt', type: 'router', config: { r1_field: 'tag', r1_op: 'has', r1_value: 'insurance-claim', r1_field2: 'tag', r1_op2: 'has', r1_value2: 'roof-leak', r1_join: 'and', r1_then: 'urgent', r2_field: 'tag', r2_op: 'has', r2_value: 'tpo', r2_field2: 'tag', r2_op2: 'has', r2_value2: 'pvc', r2_join: 'or', r2_then: 'flat', else: 'normal' } },
  tagStep('urgent', 'route-urgent'), tagStep('flat', 'route-flat'), tagStep('normal', 'route-normal'),
] });

test('scenario 1: the office manager routes leads by two checks (AND, OR); a bad second check is refused at publish; flag off the second check is ignored', async () => {
  withFlags('workflowRouter', 'workflowRouterGroups');
  const a = await tenant('lf-router@example.com');
  const both = await a.contact('Claim Carla', 'carla@example.com'); await a.tag(both.id, 'insurance-claim'); await a.tag(both.id, 'roof-leak');
  const onlyOne = await a.contact('Claim Cal', 'cal@example.com'); await a.tag(onlyOne.id, 'insurance-claim');
  const pvc = await a.contact('Flat Fran', 'fran@example.com'); await a.tag(pvc.id, 'pvc');
  const nobody = await a.contact('Plain Pete', 'pete@example.com');
  const expect = { [both.id]: 'route-urgent', [onlyOne.id]: 'route-normal', [pvc.id]: 'route-flat', [nobody.id]: 'route-normal' };
  for (const c of [both, onlyOne, pvc, nobody]) {
    const { rid } = await a.start(`Router ${c.id}`, routerDef(), c.id);
    await wf.advance(rid);
    assert.equal((await a.runRow(rid)).status, 'done');
    assert.equal(await a.hasTag(c.id, expect[c.id]), true, `${c.name} -> ${expect[c.id]}`);
  }
  const { rid } = await a.start('Router detail', routerDef(), both.id);
  await wf.advance(rid);
  assert.match((await a.log(rid))[0].detail, /AND tag has roof-leak: matched/);
  // an empty second value is caught by the publish check
  const bad = routerDef(); bad.steps[0].config.r1_op2 = 'eq'; bad.steps[0].config.r1_value2 = '';
  assert.ok(wf.stepConfigErrors(bad).some((m) => /Rule 1 second check value is empty/.test(m)));
  // flag off: a rule with a stored second check does not match on its first check alone (review fix), so a contact with just insurance-claim falls through to the default path
  config.crm.workflowRouterGroups = false;
  const off = await a.start('Router off', routerDef(), onlyOne.id);
  await wf.advance(off.rid);
  assert.equal(await a.hasTag(onlyOne.id, 'route-urgent'), false);
  assert.equal(await a.hasTag(onlyOne.id, 'route-normal'), true);
  assert.equal(wf.stepConfigErrors(bad).some((m) => /second check/.test(m)), false);
});

// ---- scenario 2: wait for a team reply ----
const replyDef = (extra = {}) => ({ trigger: { type: '', filters: {} }, steps: [
  { id: 'w', type: 'wait', config: { mode: 'until_team_reply', timeout_amount: '2', timeout_unit: 'hours', timeout_to: 'esc', ...extra } },
  tagStep('ok', 'team-replied'),
  { id: 'fin', type: 'end', config: {} },
  tagStep('esc', 'needs-escalation'),
] });
// Make the "ok" path end before the escalation step: ok -> fin (end).
const replyDefFixed = (extra) => { const d = replyDef(extra); d.steps[1].next = 'end'; return d; };

test('scenario 2: a lead waits for a team reply; a released reply carries on, silence takes the escalation path; another workspace cannot wake it', async () => {
  withFlags('workflowTeamReplyWait');
  const a = await tenant('lf-reply@example.com'); const b = await tenant('lf-reply-b@example.com');
  const answered = await a.contact('Asked Amy', 'amy@example.com');
  const ignored = await a.contact('Ignored Ian', 'ian@example.com');
  const r1 = await a.start('Reply SLA', replyDefFixed(), answered.id);
  const r2 = await a.start('Reply SLA 2', replyDefFixed(), ignored.id);
  for (const r of [r1, r2]) { const out = await wf.advance(r.rid); assert.equal(out.done, false); }
  const parked = await a.runRow(r1.rid);
  assert.equal(parked.status, 'waiting');
  assert.equal(parked.wait_event, 'team_replied');
  // a teammate in ANOTHER workspace replying to a same-numbered contact does not wake it
  const other = await b.contact('Other Olga', 'olga@example.com');
  const conv0 = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [b.workspaceId, b.projectId, other.id]);
  const m0 = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status) VALUES (?,?,?,'sms','outbound','+15025550100','hi','sent')", [b.workspaceId, b.projectId, conv0.insertId]);
  await w41.emitUserReplied(b.scope, m0.insertId);
  assert.equal((await a.runRow(r1.rid)).wait_result, null);
  // Amy's lead gets a reply from a signed-in person
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, answered.id]);
  const m = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status) VALUES (?,?,?,'sms','outbound','+15025550123','We can be out Monday','sent')", [a.workspaceId, a.projectId, conv.insertId]);
  await w41.emitUserReplied(a.scope, m.insertId); // returns false when no workflow starts on the event; the waiting run still wakes
  assert.equal((await a.runRow(r1.rid)).wait_result, 'event');
  await wf.advance(r1.rid);
  assert.equal((await a.runRow(r1.rid)).status, 'done');
  assert.equal(await a.hasTag(answered.id, 'team-replied'), true);
  assert.equal(await a.hasTag(answered.id, 'needs-escalation'), false);
  // Ian's lead gets no reply: the deadline passes, the escalation path runs
  await q('UPDATE crm_workflow_runs SET next_run_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [r2.rid]);
  await wf.advance(r2.rid);
  assert.equal(await a.hasTag(ignored.id, 'needs-escalation'), true);
  assert.equal(await a.hasTag(ignored.id, 'team-replied'), false);
  const entries = await a.log(r2.rid);
  assert.ok(entries.some((e) => e.outcome === 'timeout' && /team reply/.test(e.detail)), JSON.stringify(entries));
});

test('scenario 2 (flag off): the wait is skipped and the run carries on, as an unknown mode never held anyone', async () => {
  const a = await tenant('lf-reply-off@example.com');
  const c = await a.contact('Quiet Quinn', 'quinn@example.com');
  const { rid } = await a.start('Reply SLA off', replyDefFixed(), c.id);
  await wf.advance(rid);
  assert.equal((await a.runRow(rid)).status, 'done');
  assert.match((await a.log(rid))[0].detail, /CRM_WORKFLOW_TEAM_REPLY_WAIT/);
  assert.equal(await a.hasTag(c.id, 'team-replied'), true);
});

// ---- scenario 3: the loop ----
const loopDef = (cfg = {}) => ({ trigger: { type: '', filters: {} }, steps: [
  { id: 'lp', type: 'loop', config: { mode: 'range', from: '1', to: '3', body: 'pass', done: 'after', ...cfg } },
  { id: 'pass', type: 'add_note', config: { body: 'Follow-up pass {{var.loop_index}}' } },
  { id: 'back', type: 'go_to', config: { target: 'lp' } },
  tagStep('after', 'loop-finished'),
] });

test('scenario 3: the estimator\'s loop makes three passes with the counter set, then takes the done path; a second contact keeps its own count', async () => {
  withFlags('workflowLoop');
  const a = await tenant('lf-loop@example.com');
  const c1 = await a.contact('Loop Lee', 'lee@example.com'); const c2 = await a.contact('Loop Liz', 'liz@example.com');
  const r1 = await a.start('Loop 1', loopDef(), c1.id);
  const r2 = await a.start('Loop 2', loopDef({ mode: 'list', items: 'kitchen, attic' }), c2.id);
  await wf.advance(r1.rid); await wf.advance(r2.rid);
  assert.equal((await a.runRow(r1.rid)).status, 'done');
  assert.equal((await a.runRow(r2.rid)).status, 'done');
  const l1 = await a.log(r1.rid);
  assert.equal(l1.filter((e) => e.step_id === 'pass').length, 3);
  assert.deepEqual(l1.filter((e) => e.step_id === 'lp').map((e) => e.detail), ['Loop pass 1 of 3: 1', 'Loop pass 2 of 3: 2', 'Loop pass 3 of 3: 3', 'Loop finished after 3 passes']);
  assert.equal(await a.hasTag(c1.id, 'loop-finished'), true);
  assert.equal((await a.log(r2.rid)).filter((e) => e.step_id === 'pass').length, 2);
  const notes = await q("SELECT COUNT(*) AS n FROM crm_notes WHERE workspace_id=? AND body LIKE 'Follow-up pass %'", [a.workspaceId]).catch(() => null);
  if (notes) assert.ok(Number(notes[0].n) >= 5, 'the merged counter reached the notes');
  // a loop whose list is empty fails with a plain reason instead of spinning
  const bad = await a.start('Loop bad', loopDef({ mode: 'list', items: '' }), c1.id);
  await wf.advance(bad.rid);
  assert.equal((await a.runRow(bad.rid)).status, 'failed');
  assert.match((await a.runRow(bad.rid)).last_error, /list is empty/);
});

test('scenario 3: Test workflow does not repeat; flag off the loop is skipped to its done path; publish needs its two paths', async () => {
  withFlags('workflowLoop');
  const a = await tenant('lf-loop-dry@example.com');
  const c = await a.contact('Dry Dan', 'dan@example.com');
  const def = loopDef();
  const run = { id: 1, seq: 0, workspace_id: a.workspaceId, project_id: a.projectId, workflow_id: 5, contact_id: c.id, company_id: null, record_id: null, context: '{}' };
  const clean = wf.validateDefinition(def);
  const dry = await tx((db) => wf.executeStep(db, a.scope, run, clean.steps[0], clean, { dry: true }));
  assert.equal(dry.next, 'after');
  assert.match(dry.detail, /Would repeat 3 times/);
  assert.ok(wf.stepConfigErrors({ steps: [{ id: 'lp', type: 'loop', config: { mode: 'range', from: '1', to: '3' } }] }).some((m) => /Each time, go to step is empty/.test(m)));
  assert.throws(() => wf.validateDefinition({ steps: [{ id: 'lp', type: 'loop', config: { mode: 'range', from: '1', to: '3', body: 'lp', done: 'lp' } }] }), /points to itself/);
  assert.ok(wf.catalogue().actions.some((x) => x.key === 'loop'));
  config.crm.workflowLoop = false;
  assert.equal(wf.catalogue().actions.some((x) => x.key === 'loop'), false, 'not offered with the flag off');
  const off = await tx((db) => wf.executeStep(db, a.scope, run, clean.steps[0], clean));
  assert.equal(off.outcome, 'skipped');
  assert.equal(off.next, 'after');
});

// ---- scenario 4: the webhook delivery log ----
function fakeRequest(status = 200) {
  const calls = [];
  const fn = (opts, cb) => {
    calls.push(opts);
    const req = new EventEmitter(); req.destroy = () => {};
    req.end = () => setImmediate(() => { const res = new EventEmitter(); res.statusCode = status; res.headers = {}; res.resume = () => {}; res.destroy = () => {}; cb(res); res.emit('close'); });
    return req;
  };
  fn.calls = calls;
  return fn;
}
const HOOK = { url: 'https://hooks.example.com/in/secret-path-token', method: 'POST', headers: 'X-Key: key-test-value', query: 'src=rankhub', body: '{"n":"{{contact.first_name}}"}' };

test('scenario 4: the owner sees each webhook request in the builder model (host, method, outcome), never its headers or path, and only in their own workspace and project', async () => {
  withFlags('customWebhook', 'webhookLog');
  const a = await tenant('lf-log@example.com'); const b = await tenant('lf-log-b@example.com');
  const c = await a.contact('Hook Hana', 'hana@example.com');
  const { wid, rid } = await a.start('Hooks', { trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: HOOK }, tagStep('s2', 'hooked')] }, c.id);
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  const payload = { runId: rid, stepId: 's1', projectId: a.projectId };
  const good = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload }, { lookup, request: fakeRequest(200) });
  assert.equal(good.result.ok, true);
  const bad = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload }, { lookup, request: fakeRequest(500) });
  assert.equal(bad.result.ok, false);
  const rows = await wf.webhookDeliveries(a.scope, wid);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.ok, r.status_code]), [[false, 500], [true, 200]], 'newest first');
  assert.equal(rows[0].host, 'hooks.example.com');
  assert.equal(rows[0].method, 'POST');
  const text = JSON.stringify(rows);
  for (const secret of ['key-test-value', 'secret-path-token', 'Hana', 'rankhub']) assert.equal(text.includes(secret), false, secret);
  // another workspace, and another project of this workspace, see nothing
  assert.equal((await wf.webhookDeliveries(b.scope, wid)).length, 0);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  assert.equal((await wf.webhookDeliveries({ ...a.scope, projectId: Number(p2.insertId) }, wid)).length, 0);
  // flag off: nothing more is logged
  config.crm.webhookLog = false;
  await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload }, { lookup, request: fakeRequest(200) });
  assert.equal((await wf.webhookDeliveries(a.scope, wid)).length, 2);
});

// ---- review fixes ----
test('review: a Conversation AI or bulk SMS send never wakes a team-reply wait; a person\'s send does; silence still escalates', async () => {
  withFlags('workflowTeamReplyWait');
  const a = await tenant('lf-bot@example.com');
  const lead = await a.contact('Bot Bea', 'bea@example.com');
  const r = await a.start('Reply SLA bot', replyDefFixed(), lead.id);
  await wf.advance(r.rid);
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'sms')", [a.workspaceId, a.projectId, lead.id]);
  const msg = (body) => q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, body, status) VALUES (?,?,?,'sms','outbound','+15025550111',?,'sent')", [a.workspaceId, a.projectId, conv.insertId, body]);
  // Conversation AI: its scope has no user
  const bot = await msg('Bot answer');
  await w41.emitUserReplied({ ...a.scope, userId: null }, bot.insertId);
  assert.equal((await a.runRow(r.rid)).wait_result, null, 'AI scope with no user');
  // bulk SMS: a user created the run but the send is automated
  const blast = await msg('Spring special');
  await w41.emitUserReplied(a.scope, blast.insertId, { automated: true });
  assert.equal((await a.runRow(r.rid)).wait_result, null, 'automated send');
  assert.equal((await a.runRow(r.rid)).status, 'waiting');
  // the timeout path still runs
  await q('UPDATE crm_workflow_runs SET next_run_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [r.rid]);
  await wf.advance(r.rid);
  assert.equal(await a.hasTag(lead.id, 'needs-escalation'), true);
  assert.equal(await a.hasTag(lead.id, 'team-replied'), false);
  // a person's send wakes it
  const r2 = await a.start('Reply SLA person', replyDefFixed(), lead.id);
  await wf.advance(r2.rid);
  const human = await msg('We can come Monday');
  await w41.emitUserReplied(a.scope, human.insertId);
  assert.equal((await a.runRow(r2.rid)).wait_result, 'event');
});

test('review: flag off, a NEW loop or team-reply wait is refused on save, a stored one is kept, and the models do not offer them', async () => {
  const bad = (d, opts) => assert.throws(() => wf.validateDefinition(d, opts), (e) => e.status === 400 || /Unknown|Wait mode/.test(e.message));
  const loop = loopDef(); const wait = replyDefFixed();
  bad(loop, {}); bad(wait, {});
  assert.throws(() => wf.validateDefinition(loop, {}), /Unknown step type loop/);
  assert.throws(() => wf.validateDefinition(wait, {}), (e) => /Wait mode is/.test(e.message) && !/until_team_reply/.test(e.message));
  // what the stored draft already had is kept
  const keptLoop = wf.validateDefinition(loop, { loopsKept: new Set(['lp']) });
  assert.equal(keptLoop.steps[0].config.done, 'after');
  const keptWait = wf.validateDefinition(wait, { teamWaitsKept: new Set(['w']) });
  assert.equal(keptWait.steps[0].config.timeout_to, 'esc');
  assert.equal(wf.builderCatalogue().actions.some((x) => x.key === 'loop'), false);
  assert.equal(Object.keys(wf.builderStatic().waitModes).includes('until_team_reply'), false);
  // flags on: both are accepted
  withFlags('workflowLoop', 'workflowTeamReplyWait');
  wf.validateDefinition(loop, {}); wf.validateDefinition(wait, {});
});

test('review: flag off, a stored second check survives validate and a save, and the rule does not fire on its first check alone', async () => {
  const a = await tenant('lf-keep@example.com');
  const saved = wf.validateDefinition(routerDef(), { routersKept: 'all' });
  const cfg = saved.steps[0].config;
  assert.equal(cfg.r1_field2, 'tag'); assert.equal(cfg.r1_op2, 'has'); assert.equal(cfg.r1_value2, 'roof-leak'); assert.equal(cfg.r1_join, 'and');
  // a save from a page that does not know the second check (the canvas panel) gets it back from the stored draft
  const lf = await import('../src/crm/workflow-lane-f.js');
  const fromPanel = routerDef(); for (const k of ['r1_field2', 'r1_op2', 'r1_value2', 'r1_join']) delete fromPanel.steps[0].config[k];
  const carried = lf.carryRouterSecond(wf.validateDefinition(fromPanel, { routersKept: 'all' }), saved);
  assert.equal(carried.steps[0].config.r1_value2, 'roof-leak');
  // through a real saveDraft, flag off
  const wid = Number((await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?, 'manual')", [a.workspaceId, a.projectId, 'Keep', JSON.stringify(saved)])).insertId);
  await wf.saveDraft(a.scope, { workflow_id: wid, definition: fromPanel });
  const row = await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid]);
  const stored = typeof row.draft_definition === 'string' ? JSON.parse(row.draft_definition) : row.draft_definition;
  assert.equal(stored.steps[0].config.r1_value2, 'roof-leak');
});

test('round 2: flag off, saving a stored loop through update-step style save, the canvas style save and save-json keeps its settings', async () => {
  const a = await tenant('lf-loopkeep@example.com');
  const saved = wf.validateDefinition(loopDef({ mode: 'range', from: '1', to: '3' }), { loopsKept: 'all' });
  const wid = Number((await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'draft',?, 'manual')", [a.workspaceId, a.projectId, 'KeepLoop', JSON.stringify(saved)])).insertId);
  const read = async () => { const r = await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [wid]); return typeof r.draft_definition === 'string' ? JSON.parse(r.draft_definition) : r.draft_definition; };
  // list view: update-step sets config = pick(b, []) = {}
  const emptied = structuredClone(saved); emptied.steps[0].config = {};
  await wf.saveDraft(a.scope, { workflow_id: wid, definition: emptied });
  assert.deepEqual((await read()).steps[0].config, saved.steps[0].config);
  // canvas: body and done rebuilt wrongly
  const canvas = structuredClone(saved); canvas.steps[0].config = { body: 'pass', done: 'end' };
  await wf.saveDraft(a.scope, { workflow_id: wid, definition: JSON.stringify(canvas) });
  assert.deepEqual((await read()).steps[0].config, saved.steps[0].config);
  // a new loop is still refused
  const fresh = structuredClone(saved); fresh.steps[0].id = 'lp2'; fresh.steps[2].config.target = 'lp2';
  await assert.rejects(() => wf.saveDraft(a.scope, { workflow_id: wid, definition: fresh }), /Unknown step type loop/);
});
