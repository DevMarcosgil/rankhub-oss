// test/crm.jn106.test.js — JobNimbus batch 4 (migration 106) against the test database: time-based triggers (once per
// object per day, `days` as at-least, one enrollment per object), job-aware conditions and actions, the outbound webhook
// step and its delivery log (the POST itself is faked: no network), the public inbound hook, the outbound-email gate
// (off = blocked, nothing written or sent), recipes as drafts, and the API skip_automations / actor flags.
// No real customer data: every name and address below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const wf = await import('../src/crm/workflows.js');
const tt = await import('../src/crm/time-triggers.js');
const hooks = await import('../src/crm/webhooks.js');
const docEmail = await import('../src/crm/doc-email.js');
const { withFlags } = await import('../src/context.js');
const { runTool } = await import('../src/api/tools.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, must };
}
// Only workflow jobs: a queued webhook or email job is never run by drain (no network, no SMTP).
const parkOutbound = () => q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'");
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) { await parkOutbound(); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  await parkOutbound();
}
async function build(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
async function contact(a, name, email = '') { return crm.createContactTx(a.scope, { name, email }); }
async function invoice(a, contactId, { status = 'issued', due = '2026-09-01', total = 120000, paid = 0, number = 'INV-0001' } = {}) {
  const r = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, paid_cents, due_date, public_token) VALUES (?,?,'invoice',?,?,?,?,?,?,?)",
    [a.workspaceId, a.projectId, number, status, contactId, total, paid, due, Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)]);
  return r.insertId;
}
const steps = async (workflowId) => q('SELECT l.step_type, l.outcome, l.detail FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id WHERE r.workflow_id=? ORDER BY l.id', [workflowId]);

test('migration 106 tables and columns exist; outbound email defaults off', async () => {
  const cols = async (t) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map((r) => r.c);
  for (const t of ['crm_time_trigger_marks', 'crm_webhook_endpoints', 'crm_webhook_deliveries', 'crm_inbound_hooks', 'crm_workspace_settings']) assert.ok((await cols(t)).length, t);
  assert.ok((await cols('crm_workflow_events')).includes('actor'));
  assert.ok((await cols('crm_workspace_settings')).includes('outbound_email'));
  const a = await tenant('owner-a@example.com');
  assert.equal(await docEmail.outboundEmailOn(null, a.workspaceId), false);
});

test('invoice_overdue fires once per invoice per day, honours days as at-least, and enrolls one invoice once', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await contact(a, 'Pat Sample', 'pat@example.com');
  const late = await invoice(a, c.id, { due: '2026-09-01', number: 'INV-0001' });
  await invoice(a, c.id, { due: '2099-01-01', number: 'INV-0002' }); // not due
  await invoice(a, c.id, { due: '2026-09-01', number: 'INV-0003', status: 'paid', paid: 120000 }); // paid
  const w = await build(a, 'Overdue', { trigger: { type: 'invoice_overdue', filters: { days: '7' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Chase invoice' } }] });
  const now = new Date('2026-10-04T15:00:00Z');
  const first = await tt.runTimeTriggers({ now });
  assert.equal(first.emitted, 1);
  assert.equal((await tt.runTimeTriggers({ now })).emitted, 0, 'same Eastern day: no second event');
  const ev = await one("SELECT * FROM crm_workflow_events WHERE event_type='invoice_overdue'");
  const payload = JSON.parse(ev.payload);
  assert.equal(payload.document_id, late);
  assert.equal(payload.days, 33);
  assert.equal(payload.amount_due_cents, 120000);
  assert.equal(ev.actor, 'system');
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=? AND title=?', [c.id, 'Chase invoice'])).n), 1);
  // Next day: a new event, but the same invoice never enrolls this workflow twice (object_key).
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [w.id]);
  assert.equal((await tt.runTimeTriggers({ now: new Date('2026-10-05T15:00:00Z') })).emitted, 1);
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n), 1);
  // A higher threshold filters it out.
  const w2 = await build(a, 'Very late', { trigger: { type: 'invoice_overdue', filters: { days: '60' } }, steps: [{ id: 't', type: 'add_task', config: { title: 'Very late' } }] });
  await tt.runTimeTriggers({ now: new Date('2026-10-06T15:00:00Z') });
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w2.id])).n), 0);
});

test('task_due and job_stale_status emit with Eastern days; stale job moves, gets a note and a job task', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Lee Example', customer_email: 'lee@example.com' });
  await field.listStatuses(a.scope);
  await q('UPDATE field_jobs SET status=?, status_changed_at=DATE_SUB(NOW(), INTERVAL 20 DAY) WHERE id=?', ['Bid Submitted', job.id]);
  const w = await build(a, 'Stale bid', { trigger: { type: 'job_stale_status', filters: { status: 'Bid Submitted', days: '14' } }, steps: [
    { id: 'c', type: 'if_else', config: { field: 'job.days_in_status', op: 'gt', value: '13', then: 'n', else: 'end' } },
    { id: 'n', type: 'add_job_note', config: { body: 'Stale {{job.code}}' } },
    { id: 't', type: 'create_job_task', config: { title: 'Call about {{job.code}}' } },
    { id: 'm', type: 'change_job_status', config: { status: 'sold', from_status: 'Bid Submitted' } },
  ] });
  const r = await tt.runTimeTriggers();
  assert.equal(r.emitted, 1);
  await drain();
  const log = await steps(w.id);
  assert.deepEqual(log.map((l) => l.outcome), ['branch', 'ok', 'ok', 'ok'], JSON.stringify(log));
  const after = await one('SELECT status, status_changed_at FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(after.status, 'Sold');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='note' AND said=?", [job.id, `Stale ${job.job_code}`]));
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='status'", [job.id]));
  const task = await one('SELECT * FROM crm_tasks WHERE title=?', [`Call about ${job.job_code}`]);
  assert.ok(task);
  if (await tt.tasksHaveJob()) assert.equal(Number(task.job_id), job.id);
  // Sold now: the stale filter no longer matches (status filter), and a fresh status resets the clock.
  assert.equal((await tt.runTimeTriggers({ now: new Date(Date.now() + 86400000) })).emitted, 0);

  // task_due: an overdue open task fires; a completed one does not.
  const c = await contact(a, 'Kim Example');
  await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at) VALUES (?,?,?,?,DATE_SUB(NOW(), INTERVAL 3 DAY))', [a.workspaceId, a.projectId, c.id, 'Late task']);
  await q('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, completed_at) VALUES (?,?,?,?,DATE_SUB(NOW(), INTERVAL 3 DAY), NOW())', [a.workspaceId, a.projectId, c.id, 'Done task']);
  await build(a, 'Task late', { trigger: { type: 'task_due', filters: { days: '2' } }, steps: [{ id: 'n', type: 'internal_notification', config: { message: 'late' } }] });
  assert.equal((await tt.runTimeTriggers()).emitted, 1);
});

test('change_job_status leaves archived jobs alone and refuses a status outside the job workflow', async () => {
  const a = await tenant('owner-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Ash Example', customer_email: 'ash@example.com' });
  await field.listStatuses(a.scope);
  const run = (id, cfg) => ({ id, workflow_id: 1, workspace_id: a.workspaceId, project_id: a.projectId, contact_id: null, job_id: job.id, context: '{}', seq: 0 });
  const def = (cfg) => ({ steps: [{ id: 's', type: 'change_job_status', config: cfg }] });
  const exec = (cfg) => crm.tx((db) => wf.executeStep(db, { workspaceId: a.workspaceId, projectId: a.projectId, userId: null }, run(1), def(cfg).steps[0], def(cfg)));
  assert.equal((await exec({ status: 'Somewhere' })).outcome, 'skipped');
  assert.equal((await exec({ status: 'Sold', from_status: 'Scheduled' })).outcome, 'skipped');
  assert.equal((await exec({ status: 'Sold' })).outcome, 'ok');
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'Sold');
  const boards = await import('../src/field/boards.js');
  const target = await boards.createWorkflow(a.scope, { name: 'Service work' });
  await boards.addStatus(a.scope, { workflow_id: target.id, label: 'On call', kind: 'open', journey_step: 'scheduled' });
  assert.equal((await exec({ status: 'On call', job_workflow: 'Service work', from_status: 'Sold' })).outcome, 'ok');
  const moved = await one('SELECT workflow_id,status FROM field_jobs WHERE id=?', [job.id]);
  assert.deepEqual([Number(moved.workflow_id), moved.status], [target.id, 'On call']);
  assert.equal((await exec({ status: 'Sold', job_workflow: 'Unknown workflow' })).outcome, 'skipped');
  await q('UPDATE field_jobs SET archived_at=NOW() WHERE id=?', [job.id]);
  const r = await exec({ status: 'Scheduled' });
  assert.equal(r.outcome, 'skipped');
  assert.match(r.detail, /archived or merged/);
  assert.equal((await one('SELECT status FROM field_jobs WHERE id=?', [job.id])).status, 'On call');
});

test('outbound webhook: endpoint SSRF check, step queues one signed delivery, retries are logged per attempt', async () => {
  const a = await tenant('owner-a@example.com');
  await assert.rejects(hooks.createEndpoint(a.scope, { url: 'http://127.0.0.1/hook' }), /Private/);
  await assert.rejects(hooks.createEndpoint(a.scope, { url: 'http://localhost/hook' }), /Local/);
  await a.must('workflows', { action: 'add-endpoint', name: 'Zap', url: 'https://hooks.example.invalid/catch/1' });
  const ep = await one('SELECT * FROM crm_webhook_endpoints WHERE project_id=?', [a.projectId]);
  assert.match(ep.secret, /^[a-f0-9]{64}$/);
  const w = await build(a, 'To Zapier', { trigger: { type: 'contact_created', filters: {} }, steps: [{ id: 'h', type: 'webhook_custom_webhook', config: {} }] });
  const c = await contact(a, 'Dana Example', 'dana@example.com');
  // Dispatch and run the step directly (no worker tick: the delivery job must not reach the network).
  await wf.dispatch(a.workspaceId);
  const runRow = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [w.id]);
  await wf.advance(runRow.id);
  const queued = await one("SELECT * FROM jobs WHERE type='crm_webhook_deliver' ORDER BY id DESC LIMIT 1");
  assert.ok(queued, 'delivery job queued after the step committed');
  const payload = typeof queued.payload === 'string' ? JSON.parse(queued.payload) : queued.payload; // jobs.payload is JSON: an object on some drivers
  const body = JSON.parse(payload.body);
  assert.equal(body.event, 'contact_created');
  assert.equal(body.contact.id, c.id);
  assert.equal(body.job, null);
  assert.equal((await steps(w.id))[0].outcome, 'ok');
  // Deliver with a fake POST: 500 three times then 200 -> four attempt rows, last ok.
  const seen = [];
  const post = async (o) => { seen.push(o); return seen.length < 4 ? { ok: false, statusCode: 500, ms: 12, error: 'HTTP 500' } : { ok: true, statusCode: 200, ms: 9, error: '' }; };
  let job = { workspace_id: a.workspaceId, payload };
  for (let i = 0; i < 4; i++) {
    const out = await hooks.deliver(job, { post });
    if (i < 3) { assert.equal(out.done, false); job = { ...job, payload: out.payload }; } else assert.equal(out.done, true);
  }
  assert.equal(seen[0].secret, ep.secret);
  assert.equal(seen[0].body, payload.body, 'the snapshot taken at step time is what is posted');
  assert.equal(seen[0].url, ep.url);
  const rows = await q('SELECT attempt, status, status_code FROM crm_webhook_deliveries WHERE delivery_key=? ORDER BY attempt', [payload.deliveryKey]);
  assert.deepEqual(rows.map((r) => [r.attempt, r.status, r.status_code]), [[1, 'retrying', 500], [2, 'retrying', 500], [3, 'retrying', 500], [4, 'ok', 200]]);
  // Four failures end as failed; a turned-off endpoint is skipped and nothing is posted.
  const always = async () => ({ ok: false, statusCode: 503, ms: 5, error: 'HTTP 503' });
  const last = await hooks.deliver({ workspace_id: a.workspaceId, payload: { ...payload, deliveryKey: 'run:x:1', attempt: 4 } }, { post: always });
  assert.equal(last.done, true);
  assert.equal((await one("SELECT status FROM crm_webhook_deliveries WHERE delivery_key='run:x:1'")).status, 'failed');
  await q('UPDATE crm_webhook_endpoints SET active=0 WHERE id=?', [ep.id]);
  let posted = 0;
  await hooks.deliver({ workspace_id: a.workspaceId, payload: { ...payload, deliveryKey: 'run:y:1', attempt: 1 } }, { post: async () => { posted++; return { ok: true }; } });
  assert.equal(posted, 0);
});

test('inbound hook: public POST without session or CSRF, contact match/create, scope, size cap, actor', async () => {
  const a = await tenant('owner-a@example.com');
  const w = await build(a, 'Web lead', { trigger: { type: 'inbound_webhook', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'Call web lead {{contact.name}}' } }] });
  const other = await build(a, 'Other hook flow', { trigger: { type: 'inbound_webhook', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'Other' } }] });
  const created = await a.must('workflows', { action: 'add-hook', name: 'Lead site', workflow_id: String(w.id), create_contact: '1' });
  const hook = await one('SELECT * FROM crm_inbound_hooks WHERE id=?', [created.id]);
  assert.match(hook.token, /^[a-f0-9]{32}$/);
  const post = (payload, token = hook.token, headers = {}) => app.inject({ method: 'POST', url: `/hooks/in/${token}`, payload, headers });
  let r = await post({ name: 'Robin Example', email: 'Robin@example.com', phone: '859-555-0101', roof: 'shingle' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().contact_created, true);
  const cid = r.json().contact_id;
  r = await post({ phone: '(859) 555-0101' });
  assert.equal(r.json().contact_id, cid, 'matched by phone digits');
  assert.equal(r.json().contact_created, false);
  const ev = await one("SELECT * FROM crm_workflow_events WHERE event_type='inbound_webhook' ORDER BY id LIMIT 1");
  assert.equal(ev.actor, `hook:${hook.id}`);
  assert.equal(JSON.parse(ev.payload).data.roof, 'shingle');
  await drain();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n), 1, 'reentry off: one run per contact');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [other.id])).n), 0, 'hook scoped to its workflow');
  assert.equal((await post({ x: 1 }, 'f'.repeat(32))).statusCode, 404);
  assert.equal((await post({ x: 'y'.repeat(70000) })).statusCode, 413);
  assert.equal((await app.inject({ method: 'POST', url: `/hooks/in/${hook.token}`, payload: '[1,2]', headers: { 'content-type': 'application/json' } })).statusCode, 400);
  // Match-only hook: an unknown email creates nothing.
  const m = await a.must('workflows', { action: 'add-hook', name: 'Match only' });
  const mh = await one('SELECT token FROM crm_inbound_hooks WHERE id=?', [m.id]);
  r = await post({ email: 'nobody@example.com' }, mh.token);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().contact_id, null);
  assert.ok(!await one("SELECT id FROM crm_contacts WHERE email='nobody@example.com'"));
  await q('UPDATE crm_inbound_hooks SET active=0 WHERE id=?', [hook.id]);
  assert.equal((await post({ email: 'robin@example.com' })).statusCode, 404);
});

test('Connections over JSON: an inbound hook token (its credential) shows to owners/admins only', async () => {
  const a = await tenant('owner-hooks@example.com');
  await a.must('workflows', { action: 'add-hook', name: 'Lead site' });
  const own = await a.read('workflows', '&tab=connections');
  assert.match(own.extra.hooks[0].token, /^[a-f0-9]{32}$/);
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'member-hooks@example.com', 'x', 'Pat Pine', 'member']);
  const mb = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const r = await mb.get(`/crm/workflows?format=json&project=${a.projectId}&tab=connections`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().extra.hooks[0].token, '');
  assert.doesNotMatch(r.body, new RegExp(own.extra.hooks[0].token));
});

test('document emails are blocked while outbound email is off; on = queued, sent through mail.js, re-checked', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await contact(a, 'Sam Example', 'sam@example.com');
  await invoice(a, c.id, { status: 'issued', due: '2026-09-01' });
  const w = await build(a, 'Send invoice', { trigger: { type: 'contact_tag', filters: {} }, steps: [{ id: 'e', type: 'send_invoice', config: {} }] });
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [w.id]);
  await wf.enrollManual(a.scope, { workflow_id: w.id, contact_ids: String(c.id) });
  await drain();
  let log = await steps(w.id);
  assert.equal(log[0].outcome, 'blocked');
  assert.equal(log[0].detail, 'Outbound email is off (Settings)');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [a.workspaceId])).n), 0, 'nothing written while off');

  await a.must('workflows', { action: 'save-outbound-email', outbound_email: '1' });
  assert.equal(await docEmail.outboundEmailOn(null, a.workspaceId), true);
  await wf.enrollManual(a.scope, { workflow_id: w.id, contact_ids: String(c.id) });
  await drain();
  log = await steps(w.id);
  assert.equal(log[1].outcome, 'ok', JSON.stringify(log));
  const msg = await one("SELECT * FROM crm_messages WHERE workspace_id=? AND status='queued'", [a.workspaceId]);
  assert.equal(msg.destination, 'sam@example.com');
  assert.match(msg.subject, /^Invoice INV-0001/);
  assert.match(msg.body, /\/d\/[0-9a-f]{32}/);
  const sent = [];
  assert.deepEqual(await docEmail.sendQueued(msg.id, { send: async (m) => { sent.push(m); return { sent: true }; } }), { sent: true, reason: undefined });
  assert.equal(sent.length, 1);
  assert.equal((await one('SELECT status FROM crm_messages WHERE id=?', [msg.id])).status, 'sent');
  assert.deepEqual(await docEmail.sendQueued(msg.id, { send: async () => { sent.push(1); return { sent: true }; } }), { skipped: true }, 'never twice');
  // Switch off after queueing: the job blocks it instead of sending.
  const m2 = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,'email','outbound','sam@example.com','s','b','queued','')", [a.workspaceId, a.projectId, msg.conversation_id]);
  await docEmail.setOutboundEmail(a.scope, '0');
  assert.deepEqual(await docEmail.sendQueued(m2.insertId, { send: async () => { sent.push(2); return { sent: true }; } }), { blocked: true });
  assert.equal(sent.length, 1);
  // No SMTP configured: mail.js refuses and the message ends failed with its reason.
  await docEmail.setOutboundEmail(a.scope, '1');
  const m3 = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,'email','outbound','sam@example.com','s','b','queued','')", [a.workspaceId, a.projectId, msg.conversation_id]);
  const r3 = await docEmail.sendQueued(m3.insertId, { send: async () => ({ sent: false, reason: 'SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS).' }) });
  assert.equal(r3.sent, false);
  assert.equal((await one('SELECT status FROM crm_messages WHERE id=?', [m3.insertId])).status, 'failed');
});

test('recipes create drafts only; every recipe creates through the page', async () => {
  const a = await tenant('owner-a@example.com');
  for (const r of wf.RECIPES) {
    const out = await a.must('workflows', { action: 'from-recipe', recipe: r.key });
    const w = await one('SELECT * FROM crm_workflows WHERE id=?', [out.id]);
    assert.equal(w.status, 'draft', r.key);
    assert.equal(w.published_version_id, null, r.key);
    assert.equal(w.folder, 'Recipes');
    assert.equal(JSON.parse(w.draft_definition).trigger.type, r.definition.trigger.type);
  }
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflows WHERE status='published'")).n), 0);
  const r = await a.b.post(`/crm/workflows?format=json&project=${a.projectId}`, { action: 'from-recipe', recipe: 'nope' });
  assert.equal(r.statusCode, 404);
});

test('skip_automations raises no events; actor is recorded (user, API key)', async () => {
  const a = await tenant('owner-a@example.com');
  await build(a, 'On create', { trigger: { type: 'contact_created', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'x' } }] });
  await contact(a, 'Plain Example');
  assert.equal((await one("SELECT actor FROM crm_workflow_events WHERE event_type='contact_created' ORDER BY id DESC LIMIT 1")).actor, `user:${a.userId}`);
  await withFlags({ skipAutomations: true }, () => contact(a, 'Skipped Example'));
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='contact_created'")).n), 1);
  const user = await one('SELECT * FROM users WHERE id=?', [a.userId]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [a.workspaceId]);
  const auth = { kind: 'api-key', apiKeyId: 77, scopes: ['read', 'run', 'write', 'publish'], user, workspace };
  let r = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: a.projectId, run: true, action: 'create', params: { name: 'Api Example', email: 'api@rankhub-fixtures.com' } }, log: { error() {} } });
  assert.equal(r.status, 200);
  assert.equal(r.body.automations, 'on');
  assert.equal((await one("SELECT actor FROM crm_workflow_events WHERE event_type='contact_created' ORDER BY id DESC LIMIT 1")).actor, 'key:77');
  r = await runTool({ auth, toolkit: 'crm', slug: 'contacts', args: { project: a.projectId, run: true, action: 'create', skip_automations: true, params: { name: 'Quiet Example', email: 'quiet@rankhub-fixtures.com' } }, log: { error() {} } });
  assert.equal(r.body.automations, 'skipped');
  assert.ok(await one("SELECT id FROM crm_contacts WHERE email='quiet@rankhub-fixtures.com'"), 'the write itself happened');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE event_type='contact_created'")).n), 2);
});
