// GHL lane batch B4: workflows on the RankHub job queue. Events are written with the change (outbox), the dispatcher
// enrolls, run jobs execute one logged step per transaction, waits hand back to the worker, external steps are blocked,
// drafts are never sent, re-entry rules hold, versions are immutable, the test run writes nothing.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const wf = await import('../src/crm/workflows.js');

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
// Drain the job queue (dispatch + runs) like the worker does.
async function drain(rounds = 6) { for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } }
async function build(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}

test('form submitted -> tag, task, note, opportunity, internal notification run exactly once via the job queue', async () => {
  const a = await tenant('owner-a@example.com');
  const stage = (await a.read('pipelines')).extra.stages[1];
  const form = await a.must('lead-forms', { action: 'create', title: 'Roof quote', stage_id: (await a.read('pipelines')).extra.stages[0].id });
  await a.must('custom-fields', { action: 'save-custom-value', label: 'Office', value_text: 'Richmond' });
  await build(a, 'New lead', { trigger: { type: 'form_submitted', filters: { form_id: String(form.id) } }, steps: [
    { id: 'tag', type: 'add_contact_tag', config: { tag: 'New Lead' } },
    { id: 'task', type: 'add_task', config: { title: 'Call {{contact.first_name}}', due_in_days: '1' } },
    { id: 'note', type: 'add_note', config: { body: 'Routed to {{custom.office}}' } },
    { id: 'deal', type: 'create_update_opportunity', config: { stage_id: String(stage.id) } },
    { id: 'ping', type: 'internal_notification', config: { message: 'New web lead: {{contact.name}}' } },
  ] });
  const visitor = createBrowser(app);
  const r = await visitor.post(`/f/${form.token}`, { name: 'Casey Jones', email: 'casey@rankhub-fixtures.com', request_key: randomUUID() }, { accept: 'application/json' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_workflow_events WHERE event_type='form_submitted'")).n), 1, 'event written with the submission');
  await drain();
  const c = await one("SELECT id FROM crm_contacts WHERE email='casey@rankhub-fixtures.com'");
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=?', [c.id])).map(x => x.tag), ['new lead']);
  assert.ok((await q('SELECT title FROM crm_tasks WHERE contact_id=?', [c.id])).some(t => t.title === 'Call Casey'));
  assert.equal((await one('SELECT body FROM crm_notes WHERE contact_id=?', [c.id])).body, 'Routed to Richmond');
  assert.equal(Number((await one('SELECT stage_id FROM crm_opportunities WHERE contact_id=?', [c.id])).stage_id), stage.id, 'the form deal moved to stage 2 (no duplicate created)');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_opportunities WHERE contact_id=?', [c.id])).n), 1);
  assert.ok(await one("SELECT 1 FROM crm_activity WHERE action='workflow.notification' AND detail='New web lead: Casey Jones'"));
  const run = await one('SELECT * FROM crm_workflow_runs');
  assert.equal(run.status, 'done'); assert.equal(run.seq, 5);
  // Re-running the queue changes nothing (exactly-once per step).
  await q("UPDATE crm_workflow_runs SET status='active', current_step='tag', seq=0 WHERE id=?", [run.id]);
  await assert.rejects(() => wf.advance(run.id), /Duplicate|ER_DUP/, 'a replayed step collides with its log row and rolls back');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks WHERE contact_id=?', [c.id])).n), 2, 'still one workflow task (plus the form follow-up)');
});

test('a workflow that moves or creates a deal in a Won stage creates the field job', async () => {
  const a = await tenant('owner-a@example.com');
  const stages = (await a.read('pipelines')).extra.stages;
  const won = await one("SELECT id FROM crm_stages WHERE workspace_id=? AND kind='won' AND pipeline_id=(SELECT pipeline_id FROM crm_stages WHERE id=?)", [a.workspaceId, stages[0].id]);
  await build(a, 'Close it', { trigger: { type: 'contact_tag', filters: { tag: 'signed', change: 'added' } }, steps: [
    { id: 'deal', type: 'create_update_opportunity', config: { stage_id: String(won.id), title: '{{contact.name}} job' } },
  ] });
  const withDeal = await a.must('contacts', { action: 'create', name: 'Ignatius Bramble' });
  const crm = await import('../src/crm/store.js');
  const deal = await crm.createOpportunityTx(a.scope, { contact_id: withDeal.id, stage_id: stages[0].id, title: 'Bramble roof', amount_cents: 840000 });
  const noDeal = await a.must('contacts', { action: 'create', name: 'Clementine Ashgrove' });
  await a.must('contacts', { action: 'save-tags', contact_id: withDeal.id, tags: 'signed' });
  await a.must('contacts', { action: 'save-tags', contact_id: noDeal.id, tags: 'signed' });
  await drain();
  const moved = await one('SELECT * FROM field_jobs WHERE opportunity_id=?', [deal.id]);
  assert.ok(moved, 'the moved deal has a job');
  assert.equal(moved.status, 'Sold');
  assert.equal(Number(moved.price_cents), 840000, 'the job carries the deal amount');
  const created = await one('SELECT j.* FROM field_jobs j JOIN crm_opportunities o ON o.id=j.opportunity_id WHERE o.contact_id=?', [noDeal.id]);
  assert.ok(created, 'the deal the workflow created in Won has a job');
  assert.equal(created.price_cents, null, 'a $0 deal leaves the price blank');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM field_jobs WHERE workspace_id=?', [a.workspaceId])).n), 2);
});

test('waits hand control back to the worker; if/else branches on tags; external steps are blocked; SMS is drafted, not sent', async () => {
  const a = await tenant('owner-a@example.com');
  await build(a, 'Nurture', { trigger: { type: 'contact_tag', filters: { tag: 'nurture', change: 'added' } }, steps: [
    { id: 'w1', type: 'wait', config: { amount: '2', unit: 'days' } },
    { id: 'check', type: 'if_else', config: { field: 'tag', op: 'has', value: 'vip', then: 'vip', else: 'sms' } },
    { id: 'vip', type: 'add_contact_tag', config: { tag: 'vip-path' } },
    { id: 'stop', type: 'end', config: {} },
    { id: 'sms', type: 'draft_sms', config: { body: 'Hi {{contact.first_name}}' } },
    { id: 'hook', type: 'webhook_custom_webhook', config: {} },
    { id: 'done', type: 'add_contact_tag', config: { tag: 'nurtured' } },
  ] });
  const c = await a.must('contacts', { action: 'create', name: 'Dana Fox', phone: '859-555-0101' });
  await a.must('contacts', { action: 'save-tags', contact_id: c.id, tags: 'nurture' });
  await drain();
  let run = await one('SELECT * FROM crm_workflow_runs');
  assert.equal(run.status, 'waiting'); assert.equal(run.current_step, 'check');
  const job = await one("SELECT * FROM jobs WHERE type='crm_workflow_run'");
  assert.equal(job.state, 'queued', 'the run job is re-queued for after the wait, not busy-looping');
  // Time passes.
  await q('UPDATE crm_workflow_runs SET next_run_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [run.id]);
  await q("UPDATE jobs SET run_after=DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE type='crm_workflow_run'");
  await drain();
  run = await one('SELECT * FROM crm_workflow_runs WHERE id=?', [run.id]);
  assert.equal(run.status, 'done');
  const log = await q('SELECT step_id, outcome, detail FROM crm_workflow_step_log WHERE run_id=? ORDER BY seq', [run.id]);
  // jn106: the custom webhook step is live now; with no active endpoint it is skipped (it never sends anywhere).
  assert.deepEqual(log.map(l => `${l.step_id}:${l.outcome}`), ['w1:wait', 'check:branch', 'sms:blocked', 'hook:skipped', 'done:ok']);
  assert.match(log[2].detail, /not sent/); assert.match(log[3].detail, /No active webhook endpoint/);
  const drafted = await one("SELECT * FROM crm_messages WHERE channel='sms'");
  assert.equal(drafted.status, 'blocked'); assert.equal(drafted.body, 'Hi Dana'); assert.equal(drafted.destination, '+18595550101');
  assert.deepEqual((await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [c.id])).map(x => x.tag), ['nurture', 'nurtured']);
});

test('re-entry off by default, manual and bulk enrollment, pause stops new enrollments, versions are immutable, test writes nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const w = await build(a, 'Welcome', { trigger: { type: 'contact_created' }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: 'welcomed' } }] });
  const c1 = await a.must('contacts', { action: 'create', name: 'One' });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_workflow_runs')).n), 1);
  const again = await a.must('workflows', { action: 'enroll', workflow_id: w.id, contact_ids: String(c1.id) });
  assert.deepEqual(again, { enrolled: 0, skipped: 1 }, 'a contact enters once unless re-entry is on');
  // Draft edits do not change the live version.
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: (await wf.readWorkflow(a.scope, w.id)).revision, definition: JSON.stringify({ trigger: { type: 'contact_created' }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: 'draft-only' } }] }) });
  await a.must('contacts', { action: 'create', name: 'Two' });
  await drain();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contact_tags WHERE tag='draft-only'")).n), 0);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contact_tags WHERE tag='welcomed'")).n), 2);
  // Test run: trace, no writes.
  const before = Number((await one('SELECT COUNT(*) n FROM crm_contact_tags')).n);
  const trace = (await a.must('workflows', { action: 'test', workflow_id: w.id, contact_id: c1.id })).trace;
  assert.match(trace[0].detail, /Would add tag draft-only/);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contact_tags')).n), before);
  // Pause: no new enrollments.
  await a.must('workflows', { action: 'set-status', workflow_id: w.id, status: 'paused' });
  await a.must('contacts', { action: 'create', name: 'Three' });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_workflow_runs')).n), 2);
  assert.equal((await a.act('workflows', { action: 'enroll', workflow_id: w.id, contact_ids: String(c1.id) })).statusCode, 409);
  // Bulk "Add to workflow" from a smart list into a published manual workflow.
  const m = await build(a, 'Manual drip', { trigger: { type: 'manual' }, steps: [{ id: 'x', type: 'add_contact_tag', config: { tag: 'dripped' } }] });
  const list = await a.must('contacts', { action: 'save-list', name: 'Everyone' });
  const bulk = await a.must('contacts', { action: 'bulk', op: 'add-to-workflow', workflow_id: m.id, list_id: list.id });
  assert.equal(bulk.changed, 3);
  await drain();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contact_tags WHERE tag='dripped'")).n), 3);
  assert.equal((await wf.readWorkflow(a.scope, w.id)).versions.length, 1);
});

test('validation, roles and isolation: planned steps refused, members cannot build, other tenants see nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Guarded' });
  const bad = (def) => a.act('workflows', { action: 'save-json', workflow_id: w.id, definition: JSON.stringify(def) });
  const planned = wf.catalogue(); // wave 2 made most of the old planned examples live: refuse whichever ones are still only catalogued
  assert.equal((await bad({ trigger: { type: planned.triggers.find((t) => t.status === 'planned').key }, steps: [] })).statusCode, 400, 'planned trigger refused');
  const plannedAction = planned.actions.find((x) => x.status === 'planned'); // none left after wave 2: every catalogued action is live or blocked
  if (plannedAction) assert.equal((await bad({ trigger: { type: 'contact_created' }, steps: [{ id: 'a', type: plannedAction.key, config: {} }] })).statusCode, 400, 'planned action refused');
  assert.equal((await bad({ trigger: { type: 'contact_created' }, steps: [{ id: 'a', type: 'go_to', config: { target: 'nowhere' } }] })).statusCode, 400, 'dangling target refused');
  assert.equal((await a.act('workflows', { action: 'publish', workflow_id: w.id })).statusCode, 400, 'cannot publish an empty workflow');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('workflows', { action: 'create-workflow', name: 'No' })).statusCode, 403);
  assert.equal((await m.act('workflows', { action: 'publish', workflow_id: w.id })).statusCode, 403);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('workflows')).extra.workflows.length, 0);
  assert.equal((await b.act('workflows', { action: 'publish', workflow_id: w.id })).statusCode, 404);
  // An event in tenant B never enrolls into tenant A's workflow.
  await build(a, 'A only', { trigger: { type: 'contact_created' }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: 'a-only' } }] });
  await b.must('contacts', { action: 'create', name: 'B person' });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_workflow_runs')).n), 0);
});

test('Automation pages render: list, catalogue with live/blocked/planned counts, builder tabs', async () => {
  const a = await tenant('owner-a@example.com');
  const list = await a.b.get(`/crm/workflows?project=${a.projectId}`);
  assert.equal(list.statusCode, 200);
  for (const l of ['class="crm-head"', 'Workflows', 'Triggers &amp; Actions', 'No workflows yet', '\\+ Create workflow']) assert.match(list.body, new RegExp(l));
  const cat = await a.read('workflows', '&tab=catalogue');
  const t = cat.extra.catalogue.triggers; const ac = cat.extra.catalogue.actions;
  assert.ok(t.length >= 90 && ac.length >= 85, `catalogue has ${t.length} triggers and ${ac.length} actions`);
  assert.ok(t.filter(x => x.status === 'live').length >= 13);
  assert.ok(ac.some(x => x.key === 'messenger' && x.status === 'blocked' && x.flag === 'CRM_META_ENABLED') && ac.some(x => x.key === 'send_slack_message' && x.status === 'live' && x.flag === 'CRM_SLACK_ENABLED') /* lane 16: Slack is built, gated by its flag + a webhook */);
  assert.equal((await a.b.get(`/crm/workflows?project=${a.projectId}&tab=catalogue`)).statusCode, 200);
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Pages', trigger_type: 'contact_created' });
  for (const tab of ['', '&tab=settings', '&tab=history', '&tab=logs', '&tab=test', '&add_type=add_task', '&add_type=if_else']) {
    const r = await a.b.get(`/crm/workflows?project=${a.projectId}&w=${w.id}${tab}`);
    assert.equal(r.statusCode, 200, `${tab}: ${r.body.slice(0, 300)}`);
  }
});
