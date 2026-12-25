// test/crm.roofr-j.test.js — Roofr lane J (2026-10-30) against the test database: the status scan raises one event per
// moved work order (and none on first sight), job value / owner actions end to end, "Only once per job" judged per job,
// a saved template drafted into the conversation with the job's merge fields, and the template list search / sort / starters.
// Nothing is sent: draft_email only writes a blocked draft. Every name and address below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const field = await import('../src/field/store.js');
const tt = await import('../src/crm/time-triggers.js');
const et = await import('../src/crm/email-templates.js');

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
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, must };
}
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) { await q("UPDATE jobs SET state='done', active_dedupe_key=NULL WHERE type IN ('crm_webhook_deliver','crm_doc_email') AND state='queued'"); const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
}
async function build(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
const staleJob = async (a, input, days = 3) => {
  const job = await field.createJobTx(a.scope, input);
  await field.listStatuses(a.scope);
  await q('UPDATE field_jobs SET status=?, status_changed_at=DATE_SUB(NOW(), INTERVAL ? DAY) WHERE id=?', ['Needs Bid', days, job.id]);
  return job;
};
const log = async (workflowId) => q('SELECT l.step_type, l.outcome, l.detail FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id WHERE r.workflow_id=? ORDER BY l.id', [workflowId]);

test('status scan: first sight is a baseline, a moved work order raises one event and the workflow runs on its job', async () => {
  const a = await tenant('wo-a@example.com');
  const job = await field.createJobTx(a.scope, { customer_name: 'Lee Example', customer_email: 'lee@example.com' });
  const wo = await q("INSERT INTO field_work_orders (workspace_id, project_id, job_id, title, status) VALUES (?,?,?,?,'sent')", [a.workspaceId, a.projectId, job.id, 'Tear off']);
  const w = await build(a, 'WO accepted', { trigger: { type: 'work_order.status', filters: { status: 'accepted' } }, steps: [{ id: 'n', type: 'add_job_note', config: { body: 'Crew accepted {{job.code}}' } }] });
  assert.equal((await tt.runTimeTriggers()).emitted, 0, 'the first scan only records what is there');
  assert.equal((await tt.runTimeTriggers()).emitted, 0, 'a steady status raises nothing');
  await q("UPDATE field_work_orders SET status='accepted' WHERE id=?", [wo.insertId]);
  assert.equal((await tt.runTimeTriggers()).emitted, 1);
  assert.equal((await tt.runTimeTriggers()).emitted, 0, 'one event per change');
  await drain();
  assert.deepEqual((await log(w.id)).map((l) => l.outcome), ['ok']);
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='note' AND said=?", [job.id, `Crew accepted ${job.job_code}`]));
});

test('set job value and job owner run end to end from a workflow', async () => {
  const a = await tenant('val-a@example.com');
  const job = await staleJob(a, { customer_name: 'Pat Example', customer_email: 'pat@example.com' });
  const doc = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, public_token) VALUES (?,?,'estimate','EST-1','sent',?,?,?)", [a.workspaceId, a.projectId, (await one('SELECT contact_id FROM field_jobs WHERE id=?', [job.id])).contact_id, 900000, 'a'.repeat(32)]);
  await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, chosen_option) VALUES (?,?,?,?,?,'signed','best')", [a.workspaceId, a.projectId, doc.insertId, job.id, JSON.stringify([{ key: 'best', total_cents: 1200000 }])]);
  const w = await build(a, 'Value and owner', { trigger: { type: 'job_stale_status', filters: { status: 'Needs Bid', days: '1' } }, steps: [
    { id: 'v', type: 'set_job_value', config: { rule: 'won_total' } },
    { id: 'o', type: 'set_job_owner', config: { user_id: String(a.userId) } },
  ] });
  assert.equal((await tt.runTimeTriggers()).emitted, 1);
  await drain();
  assert.deepEqual((await log(w.id)).map((l) => l.outcome), ['ok', 'ok'], JSON.stringify(await log(w.id)));
  assert.equal(Number((await one('SELECT price_cents FROM field_jobs WHERE id=?', [job.id])).price_cents), 1200000);
  const owner = await one("SELECT user_id, name FROM field_job_people WHERE job_id=? AND role='sales_rep'", [job.id]);
  assert.equal(Number(owner.user_id), a.userId);
  assert.equal((await one('SELECT sales_rep FROM field_jobs WHERE id=?', [job.id])).sales_rep, owner.name, 'the old text column mirrors the owner');
});

test('"Only once per job": a customer with two jobs gets the automation on each job, never twice on one', async () => {
  const a = await tenant('once-a@example.com');
  const j1 = await field.createJobTx(a.scope, { customer_name: 'Sam Example', customer_email: 'sam@example.com' });
  const j2 = await field.createJobTx(a.scope, { customer_name: 'Sam Example', customer_email: 'sam@example.com' });
  await q('UPDATE field_jobs SET contact_id=(SELECT contact_id FROM (SELECT contact_id FROM field_jobs WHERE id=?) x) WHERE id=?', [j1.id, j2.id]);
  const mk = async (job, title) => (await q("INSERT INTO field_work_orders (workspace_id, project_id, job_id, title, status) VALUES (?,?,?,?,'sent')", [a.workspaceId, a.projectId, job.id, title])).insertId;
  const wo1 = await mk(j1, 'Tear off'); const wo2 = await mk(j2, 'Repair');
  const w = await build(a, 'Per job', { trigger: { type: 'work_order.status', filters: { status: 'accepted' } }, steps: [{ id: 'n', type: 'add_job_note', config: { body: 'Nudge' } }] });
  await tt.runTimeTriggers(); // baseline
  await q("UPDATE field_work_orders SET status='accepted' WHERE id IN (?,?)", [wo1, wo2]);
  assert.equal((await tt.runTimeTriggers()).emitted, 2);
  await drain();
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n, 2, 'one run on each of the customer jobs');
  await q("UPDATE field_work_orders SET status='sent' WHERE id=?", [wo1]); await tt.runTimeTriggers();
  await q("UPDATE field_work_orders SET status='accepted' WHERE id=?", [wo1]); await tt.runTimeTriggers();
  await drain();
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n, 2, 'the same job never runs twice');
});

test('draft email from a saved plain-text template: job and customer fields filled, no brand HTML, still not sent', async () => {
  const a = await tenant('tpl-a@example.com');
  const job = await staleJob(a, { customer_name: 'Alex Example', customer_email: 'alex@example.com', address: '12 Oak Street' });
  const t = await et.saveTemplate(a.scope, { name: 'Check-in', subject: 'About {{job.address}}', category: 'New leads', content_style: 'plain', blocks: JSON.stringify([{ type: 'text', text: 'Hi {{customer.first_name}}, still need help at {{job.address}}?', align: 'left' }]) });
  const w = await build(a, 'Template draft', { trigger: { type: 'job_stale_status', filters: { status: 'Needs Bid', days: '1' } }, steps: [{ id: 'd', type: 'draft_email', config: { template_id: String(t.id) } }] });
  assert.equal((await tt.runTimeTriggers()).emitted, 1);
  await drain();
  assert.equal((await log(w.id))[0].outcome, 'blocked');
  const m = await one("SELECT subject, body, status, body_html FROM crm_messages WHERE channel='email' AND direction='outbound' ORDER BY id DESC LIMIT 1");
  assert.equal(m.status, 'blocked');
  const addr = (await one('SELECT address FROM field_jobs WHERE id=?', [job.id])).address;
  assert.equal(m.subject, `About ${addr}`);
  assert.match(m.body, /Hi Alex, still need help at /);
  assert.ok(m.body_html && !m.body_html.includes('background:#f4f4f5'), 'plain text style carries no frame');
  assert.equal((await et.previewTemplate(a.scope, { template_id: t.id, job_id: job.id })).content_style, 'plain');
});

test('template list: search, category, sort; a starter is copied into the account as an editable template', async () => {
  const a = await tenant('list-a@example.com');
  await et.saveTemplate(a.scope, { name: 'Alpha roof', subject: 'Roof news', category: 'Proposals' });
  await et.saveTemplate(a.scope, { name: 'Beta gutters', subject: 'Gutter note', category: 'General' });
  assert.deepEqual((await et.listTemplates(a.scope, { sort: 'name_desc' })).map((t) => t.name), ['Beta gutters', 'Alpha roof']);
  assert.deepEqual((await et.listTemplates(a.scope, { search: 'gutter' })).map((t) => t.name), ['Beta gutters']);
  assert.deepEqual((await et.listTemplates(a.scope, { category: 'Proposals' })).map((t) => t.name), ['Alpha roof']);
  assert.deepEqual((await et.listTemplates(a.scope, { search: '100%' })).map((t) => t.name), [], 'a percent sign is text, not a wildcard');
  const added = await et.addStarterTemplate(a.scope, { key: 'proposal_ready' });
  const row = await one('SELECT name, category, content_style FROM crm_email_templates WHERE id=?', [added.id]);
  assert.deepEqual([row.name, row.category, row.content_style], ['Proposal ready', 'Proposals', 'marketing']);
  await assert.rejects(et.addStarterTemplate(a.scope, { key: 'nope' }), /not found/);
});

test('job merge uses the selected job, keeps values literal and refuses another project or workspace', async () => {
  const a = await tenant('merge-scope@example.com');
  const b = await tenant('merge-other@example.com');
  const otherProject = (await q("INSERT INTO projects (workspace_id, name, domain) VALUES (?, 'Other', 'other.example')", [a.workspaceId])).insertId;
  const job = await field.createJobTx(a.scope, { customer_name: 'Ava Example', address: '12 Oak {{contact.name}}' });
  const other = await field.createJobTx({ ...a.scope, projectId: otherProject }, { customer_name: 'Hidden', address: 'Other project' });
  const foreign = await field.createJobTx(b.scope, { customer_name: 'Private', address: 'Other workspace' });
  const { contact_id } = await one('SELECT contact_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [a.workspaceId, a.projectId, job.id]);
  const template = '{{job.code}} / {{job.address | default: "unknown"}}';
  const { mergeFor } = await import('../src/crm/workflows.js');
  const fillStep = id => mergeFor({ get: one, all: q }, a.scope, {
    workspace_id: a.workspaceId, project_id: a.projectId, contact_id, context: JSON.stringify({ job_id: id }),
  }, { id: contact_id, name: 'Ava Example' });
  const cache = {};
  const merge = await et.mergerFor(a.scope, contact_id, cache, job.id);
  assert.equal(await merge(template), job.job_code + ' / 12 Oak {{contact.name}}');
  assert.equal(await fillStep(job.id)(template), job.job_code + ' / 12 Oak {{contact.name}}');
  for (const hidden of [other, foreign]) {
    const denied = await et.mergerFor(a.scope, contact_id, cache, hidden.id);
    assert.equal(await denied(template), ' / unknown');
    assert.equal(await fillStep(hidden.id)(template), ' / unknown');
  }
  await q("UPDATE field_jobs SET date_completed='2026-09-12', description='Finished roof' WHERE workspace_id=? AND project_id=? AND id=?", [a.workspaceId, a.projectId, job.id]);
  const newer = await field.createJobTx(a.scope, { contact_id, address: '16 Oak Street', description: 'New estimate' });
  assert.equal(await fillStep(undefined)('{{job.description}}'), 'Finished roof');
  assert.equal(await fillStep(newer.id)('{{job.description}}'), 'New estimate');
});
