// test/crm.review-first-job.test.js — recipe first_job_review_request end to end against the test database: a
// customer's first job sitting in Completed, Invoiced or Paid plans ONE email review request (drafted with the
// review link; sent only when Outbound email is on) and tags the contact review-requested; a later job for the
// same customer never asks again; a contact already tagged (an existing client) is skipped; a job in any other
// status never enrolls; the daily re-scan re-enrolls nobody. No real customer data: every name below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const wf = await import('../src/crm/workflows.js');
const rep = await import('../src/crm/reputation.js');
const tt = await import('../src/crm/time-triggers.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const REVIEW_URL = 'https://search.google.com/local/writereview?placeid=TESTPLACEID';
const DAY = 86400000;

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}
// Only workflow and review jobs run here: a queued webhook or document email is never run by drain (no network).
const parkOutbound = () => q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'");
async function drain(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await parkOutbound(); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
  await parkOutbound();
}
async function setup() {
  const a = await tenant('owner@crr.example');
  await rep.saveSettings(a.scope, { review_url: REVIEW_URL, channel: 'email', delay_hours: '0', max_reminders: '0', reminder_days: '3', daily_cap: '20',
    email_subject: 'How did we do, {{contact.first_name}}?', email_text: 'Hi {{contact.first_name}}, a short review helps neighbors find us: {{review_link}}', sms_text: 'Review: {{review_link}}', widget_min_rating: '4' });
  const w = await wf.createFromRecipe(a.scope, { recipe: 'first_job_review_request' });
  await wf.publish(a.scope, { workflow_id: w.id });
  return { a, w };
}
// A job for a (new or existing) customer, in a status, that has sat there for two days.
async function job(a, customer, email, status) {
  const j = await crm.tx((db) => field.createJob(db, a.scope, { customer_name: customer, customer_email: email, status }));
  await q('UPDATE field_jobs SET status_changed_at=DATE_SUB(NOW(3), INTERVAL 2 DAY) WHERE id=?', [j.id]);
  return j;
}
async function move(a, j, status) {
  await field.moveJob(a.scope, { job_id: j.id, status, expected_status: j.status });
  await q('UPDATE field_jobs SET status_changed_at=DATE_SUB(NOW(3), INTERVAL 2 DAY) WHERE id=?', [j.id]);
  return one('SELECT * FROM field_jobs WHERE id=?', [j.id]);
}
// One daily scan, dated `day` days from now so the per-day marks never collide, then the queue runs.
async function scan(day) { await tt.runTimeTriggers({ now: new Date(Date.now() + day * DAY) }); await drain(); }
const runs = (workflowId) => q('SELECT * FROM crm_workflow_runs WHERE workflow_id=? ORDER BY id', [workflowId]);
const steps = (workflowId, contactId) => q('SELECT l.step_type, l.outcome, l.detail FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id WHERE r.workflow_id=? AND r.contact_id=? ORDER BY l.id', [workflowId, contactId]);
const requests = (contactId) => q('SELECT * FROM crm_review_requests WHERE contact_id=? ORDER BY id', [contactId]);
const tags = async (contactId) => (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [contactId])).map((r) => r.tag);
const messages = (contactId) => q('SELECT m.subject, m.body, m.status, m.blocked_reason, m.destination, m.channel FROM crm_messages m JOIN crm_conversations c ON c.id=m.conversation_id WHERE c.contact_id=? ORDER BY m.id', [contactId]);

test('published from the recipe: trigger filters kept, re-entry off', async () => {
  const { a, w } = await setup();
  const row = await one('SELECT w.allow_reentry, w.status, w.trigger_type, v.definition FROM crm_workflows w JOIN crm_workflow_versions v ON v.id=w.published_version_id WHERE w.id=?', [w.id]);
  assert.equal(row.status, 'published'); assert.equal(row.trigger_type, 'job_stale_status'); assert.equal(Number(row.allow_reentry), 0);
  assert.deepEqual(JSON.parse(row.definition).trigger.filters, { status: 'Completed|Invoiced|Paid', days: '1' });
  assert.equal(a.projectId > 0, true);
});

test('first job done: one email review request with the link, contact tagged; the second job never asks again', async () => {
  const { a, w } = await setup();
  // A new customer's job is only Scheduled: the daily scan sees it and enrolls nobody.
  const j1 = await job(a, 'Ada Example', 'ada@example.test', 'Scheduled');
  await scan(0);
  assert.equal((await runs(w.id)).length, 0, 'Scheduled never enrolls');
  // The job reaches Paid; one day later the scan enrolls the customer once.
  await move(a, j1, 'Paid');
  await scan(1);
  const r = await runs(w.id);
  assert.equal(r.length, 1, 'one enrollment');
  assert.equal(r[0].contact_id, j1.contact_id);
  assert.deepEqual((await steps(w.id, j1.contact_id)).map((s) => [s.step_type, s.outcome]), [['if_else', 'branch'], ['send_review_request', 'ok'], ['add_contact_tag', 'ok'], ['end', 'end']]);
  const reqs = await requests(j1.contact_id);
  assert.equal(reqs.length, 1); assert.equal(reqs[0].channel, 'email'); assert.equal(reqs[0].kind, 'review'); assert.equal(reqs[0].source, 'workflow');
  assert.deepEqual(await tags(j1.contact_id), ['review-requested']);
  // Delay 0: the request job already drafted the email in the conversation, with the link; Outbound email is off here, so it is blocked, not sent.
  const m = await messages(j1.contact_id);
  assert.equal(m.length, 1); assert.equal(m[0].channel, 'email'); assert.equal(m[0].destination, 'ada@example.test');
  assert.equal(m[0].subject, 'How did we do, Ada?');
  assert.ok(m[0].body.includes(REVIEW_URL), m[0].body); assert.ok(m[0].body.startsWith('Hi Ada,'), m[0].body);
  assert.equal(m[0].status, 'blocked'); assert.ok(m[0].blocked_reason, 'the reason is recorded');
  // A second job for the same customer reaches Paid: no new run, no new request, no new email.
  const j2 = await job(a, 'Ada Example', 'ada@example.test', 'Scheduled');
  assert.equal(j2.contact_id, j1.contact_id, 'same customer by email');
  await move(a, j2, 'Paid');
  await scan(2);
  assert.equal((await runs(w.id)).length, 1, 'still one enrollment');
  assert.equal((await requests(j1.contact_id)).length, 1); assert.equal((await messages(j1.contact_id)).length, 1);
  // The daily scan keeps running; nothing changes.
  await scan(3); await scan(4);
  assert.equal((await runs(w.id)).length, 1); assert.equal((await requests(j1.contact_id)).length, 1);
});

test('an existing client tagged review-requested is never asked; Invoiced and Completed count as done', async () => {
  const { a, w } = await setup();
  const old = await job(a, 'Old Client', 'old@example.test', 'Scheduled');
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [a.workspaceId, old.contact_id, 'review-requested']);
  await move(a, old, 'Paid');
  const inv = await job(a, 'Ivy Invoiced', 'ivy@example.test', 'Invoiced');
  const done = await job(a, 'Cole Completed', 'cole@example.test', 'Completed');
  await scan(0);
  const r = await runs(w.id);
  assert.deepEqual(r.map((x) => x.contact_id).sort(), [old.contact_id, inv.contact_id, done.contact_id].sort(), 'all three enrolled');
  assert.deepEqual((await steps(w.id, old.contact_id)).map((s) => [s.step_type, s.outcome]), [['if_else', 'branch'], ['end', 'end']], 'the tag ends the run before any ask');
  assert.equal((await requests(old.contact_id)).length, 0); assert.equal((await messages(old.contact_id)).length, 0);
  assert.deepEqual(await tags(old.contact_id), ['review-requested']);
  for (const c of [inv, done]) {
    assert.equal((await requests(c.contact_id)).length, 1, 'asked once');
    assert.deepEqual(await tags(c.contact_id), ['review-requested']);
    assert.ok((await messages(c.contact_id))[0].body.includes(REVIEW_URL));
  }
  // The next day's scan re-emits every stale job and enrolls nobody twice.
  await scan(1);
  assert.equal((await runs(w.id)).length, 3);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_review_requests')).n), 2);
});

test('no review link in Reputation settings: publishing is refused; once the link is set it publishes and asks', async () => {
  const a = await tenant('owner2@crr.example');
  await rep.settings(a.scope); // defaults, no link
  const w = await wf.createFromRecipe(a.scope, { recipe: 'first_job_review_request' });
  await assert.rejects(() => wf.publish(a.scope, { workflow_id: w.id }), /add your review link in Reviews/);
  assert.equal((await one('SELECT status FROM crm_workflows WHERE id=?', [w.id])).status, 'draft');
  await rep.saveSettings(a.scope, { review_url: REVIEW_URL, channel: 'email', delay_hours: '0', max_reminders: '0', reminder_days: '3', daily_cap: '20', email_subject: 'Thanks', email_text: '{{review_link}}', sms_text: 'x', widget_min_rating: '4' });
  await wf.publish(a.scope, { workflow_id: w.id });
  const j = await job(a, 'Nolan Nowlinked', 'nolan@example.test', 'Paid');
  await scan(0);
  assert.equal((await requests(j.contact_id)).length, 1);
  assert.deepEqual(await tags(j.contact_id), ['review-requested']);
});
