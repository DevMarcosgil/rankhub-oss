// CRM core, ported from the ghl-clone starter's test/crm.test.js (8 tests, SQLite) to RankHub's MySQL,
// accounts, CSRF and job queue. Same behaviours; RankHub's own auth replaces the starter's sessions.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { allTools } = await import('../src/ia.js');
const { getTool } = await import('../src/tools/registry.js');
const { tick } = await import('../src/jobs.js');
const { config } = await import('../src/config.js');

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
  return { workspaceId, userId, projectId, b, read, act, must };
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const firstStage = async t => (await t.read('pipelines')).extra.stages[0].id;
const submitter = () => createBrowser(app);
const submit = (b, token, payload) => b.post(`/f/${token}`, payload, { accept: 'application/json' });

test('capturing a lead creates durable linked records, retries exactly once, survives an app restart', async () => {
  const a = await tenant('owner-a@example.com');
  const form = await a.must('lead-forms', { action: 'create', title: 'Request a visit', stage_id: await firstStage(a) });
  const payload = { name: 'Synthetic Lead', email: 'LEAD@rankhub-fixtures.com', phone: '555-0100', request_key: randomUUID() };
  const visitor = submitter();
  for (let i = 0; i < 2; i++) { const r = await submit(visitor, form.token, payload); assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { received: true }); }
  assert.equal((await submit(visitor, form.token, { ...payload, name: 'Different request' })).statusCode, 409);
  const kpi = label => (v => v.kpis.find(k => k.label === label).value);
  const contacts = await a.read('contacts');
  assert.equal(kpi('Contacts')(contacts), 1); assert.equal(kpi('Open deals')(contacts), 1); assert.equal(kpi('Open tasks')(contacts), 1);
  const contact = contacts.extra.contacts[0]; assert.equal(contact.email, 'lead@rankhub-fixtures.com'); assert.equal(contact.source, 'form');
  assert.equal((await a.read('pipelines')).extra.items[0].contact_id, contact.id);
  assert.equal((await a.read('follow-ups')).extra.tasks[0].contact_id, contact.id);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE type="crm_followup_due" AND workspace_id=?', [a.workspaceId])).n), 1, 'the follow-up was handed to the worker queue');
  // A fresh app and pool read the same rows back: persistence, not an in-memory response.
  await app.close(); await closePool(); app = await buildApp({ logger: false });
  const again = member(a);
  assert.equal(kpi('Contacts')(await again.read('contacts')), 1);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_submissions')).n), 1);
});

test('tenant isolation applies to lists, IDs, relation changes and project switching', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const contact = await a.must('contacts', { action: 'create', name: 'Private A', email: 'private@rankhub-fixtures.com' });
  assert.equal((await b.read('contacts')).extra.contacts.length, 0);
  assert.equal((await b.act('contacts', { action: 'add-note', contact_id: contact.id, body: 'attack' })).statusCode, 404);
  assert.equal((await b.b.get(`/crm/contacts?format=json&project=${a.projectId}`)).statusCode, 404, 'another workspace project id is refused');
  assert.equal((await b.b.get(`/crm/contacts?format=json&project=${b.projectId}&contact=${contact.id}`)).json().extra.selected, null);
  const foreignStage = await firstStage(b);
  assert.equal((await a.act('pipelines', { action: 'create-deal', title: 'Invalid', contact_id: contact.id, stage_id: foreignStage })).statusCode, 404);
  assert.equal((await b.act('pipelines', { action: 'move', opportunity_id: 1, stage_id: foreignStage, expected_stage_id: foreignStage })).statusCode, 404);
  assert.equal((await a.read('pipelines')).extra.total, 0);
});

test('authentication rejects anonymous, cross-origin, bad CSRF and logged-out requests', async () => {
  const a = await tenant('owner-a@example.com');
  assert.equal((await app.inject({ url: `/crm/contacts?format=json` })).statusCode, 401);
  const cookie = `rh_session=${session(a.userId, a.workspaceId)}`;
  assert.equal((await app.inject({ method: 'POST', url: '/crm/contacts?format=json', headers: { cookie, 'x-csrf-token': 'wrong' }, payload: { action: 'create', name: 'A' } })).statusCode, 403);
  assert.equal((await a.b.post('/crm/contacts?format=json', { action: 'create', name: 'A' }, { origin: 'https://attacker.example' })).statusCode, 403);
  assert.equal((await a.b.post('/logout', {})).statusCode, 302);
  assert.equal((await app.inject({ url: `/crm/contacts?format=json`, headers: { cookie } })).statusCode, 401, 'session_version bump revokes the old cookie');
});

test('viewer can read but cannot create, move, annotate or change forms; members cannot edit pipelines', async () => {
  const a = await tenant('owner-a@example.com');
  const viewer = await addUser(a, 'viewer', 'viewer@example.com');
  const staff = await addUser(a, 'member', 'staff@example.com');
  const stage = await firstStage(a);
  assert.equal((await viewer.b.get(`/crm/contacts?project=${a.projectId}`)).statusCode, 200);
  assert.equal((await viewer.act('contacts', { action: 'create', name: 'Unauthorized' })).statusCode, 403);
  assert.equal((await viewer.act('lead-forms', { action: 'create', title: 'Unauthorized', stage_id: stage })).statusCode, 403);
  assert.equal((await viewer.act('follow-ups', { action: 'complete', task_id: 1, completed: true })).statusCode, 403);
  assert.equal((await viewer.act('pipelines', { action: 'move', opportunity_id: 1, stage_id: stage, expected_stage_id: stage })).statusCode, 403);
  assert.equal((await staff.act('contacts', { action: 'create', name: 'Staff can' })).statusCode, 200);
  assert.equal((await staff.act('pipelines', { action: 'create-pipeline', name: 'Nope' })).statusCode, 403);
});

test('deal moves are tenant checked, audited and protect against stale writes', async () => {
  const a = await tenant('owner-a@example.com');
  const contact = await a.must('contacts', { action: 'create', name: 'Lead' });
  const [first, second] = (await a.read('pipelines')).extra.stages;
  const deal = await a.must('pipelines', { action: 'create-deal', title: 'Roof visit', contact_id: contact.id, stage_id: first.id, amount_cents: 12345 });
  assert.equal((await a.act('pipelines', { action: 'move', opportunity_id: deal.id, stage_id: second.id, expected_stage_id: first.id })).statusCode, 200);
  assert.equal((await a.act('pipelines', { action: 'move', opportunity_id: deal.id, stage_id: first.id, expected_stage_id: first.id })).statusCode, 409);
  const row = (await a.read('pipelines')).extra.items[0]; assert.equal(row.stage_id, second.id); assert.equal(Number(row.amount_cents), 12345);
  const moves = await q('SELECT detail FROM crm_activity WHERE workspace_id=? AND action="opportunity.moved"', [a.workspaceId]);
  assert.equal(moves.length, 1); assert.match(moves[0].detail, /New lead → Contacted/);
});

test('public forms reject tenant injection, paused forms and excess submissions; matching does not overwrite contacts', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  await a.must('contacts', { action: 'create', name: 'Existing record', email: 'match@rankhub-fixtures.com' });
  const form = await a.must('lead-forms', { action: 'create', title: 'Contact us', stage_id: await firstStage(a) });
  const visitor = submitter();
  const payload = { name: 'Changed name', email: 'match@rankhub-fixtures.com', request_key: randomUUID() };
  assert.equal((await submit(visitor, form.token, { ...payload, workspace_id: b.workspaceId })).statusCode, 400);
  assert.equal((await submit(visitor, form.token, payload)).statusCode, 200);
  const list = (await a.read('contacts')).extra;
  assert.equal(list.total, 1); assert.equal(list.contacts[0].name, 'Existing record');
  assert.equal((await b.read('contacts')).extra.total, 0);
  await a.must('lead-forms', { action: 'activate', form_id: form.id, active: false });
  assert.equal((await submit(visitor, form.token, { ...payload, request_key: randomUUID() })).statusCode, 404);
  assert.equal((await app.inject({ url: `/f/${form.token}` })).statusCode, 404);
  let last;
  for (let i = 0; i < 21; i++) last = await submit(visitor, form.token, payload);
  assert.equal(last.statusCode, 429);
});

test('invalid input and storage errors roll back the entire capture transaction', async () => {
  const a = await tenant('owner-a@example.com');
  assert.equal((await a.act('contacts', { action: 'create', name: '   ' })).statusCode, 400);
  assert.equal((await a.act('contacts', { action: 'create', name: 'A', email: 'not-an-email' })).statusCode, 400);
  const form = await a.must('lead-forms', { action: 'create', title: 'Rollback test', stage_id: await firstStage(a) });
  await q('DROP TRIGGER IF EXISTS crm_simulate_failure');
  await q("CREATE TRIGGER crm_simulate_failure BEFORE INSERT ON crm_tasks FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'simulated disk failure'");
  try {
    const r = await submit(submitter(), form.token, { name: 'Synthetic', email: 'rollback@rankhub-fixtures.com', request_key: randomUUID() });
    assert.equal(r.statusCode, 500); assert.equal(r.body.includes('disk'), false);
  } finally { await q('DROP TRIGGER IF EXISTS crm_simulate_failure'); }
  for (const t of ['crm_contacts', 'crm_opportunities', 'crm_tasks', 'crm_submissions']) assert.equal(Number((await one(`SELECT COUNT(*) n FROM ${t}`)).n), 0, t);
});

test('registry lists the CRM tools (GHL names and order) with handlers; reading them never writes activity', async () => {
  const a = await tenant('owner-a@example.com');
  const tools = allTools().filter(t => t.toolkit === 'crm');
  assert.deepEqual(tools.map(t => t.slug), ['launchpad', 'dashboard', 'conversations', 'manual-actions', 'calendars', 'calendar-tools', 'calendar-setup', 'contacts', 'companies', 'tasks', 'objects', 'opportunities', 'payments', 'contracts', 'bulk-sms', 'campaigns', 'email-health', 'email-delivery', 'email-sequences', 'email-library', 'email-stats', 'email-trust', 'email-system', 'email-reputation', 'whatsapp-templates', 'social-dm', 'sender-setup', 'email-dashboard', 'brand-boards', 'countdown-timers', 'affiliates', 'workflows', 'ai-employee', 'forms', 'sites', 'site-builder', 'reputation', 'memberships', 'phone', 'channels', 'call-report', 'ads-report', 'dashboard-widgets', 'dashboards', 'attribution', 'leads', 'appointment-report', 'audit-log', 'trigger-links', 'qr-codes', 'url-redirects', 'custom-fields'] /* r13-crm: + manual-actions, contracts, audit-log; journey: the four utilities moved to the Tools group at the end; #645: + leads (Lead Tracking, migration 530) after attribution */);
  const before = Number((await one('SELECT COUNT(*) n FROM crm_activity')).n);
  for (const t of tools) {
    assert.ok(getTool(`crm/${t.slug}`), `${t.slug} has a handler`);
    const html = await a.b.get(`${t.path}?project=${a.projectId}`);
    assert.equal(html.statusCode, 200, t.slug); assert.match(html.body, /CRM/);
    assert.equal((await a.b.get(`${t.path}?format=json&project=${a.projectId}`)).json().state, 'ok');
  }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_activity')).n), before);
  const nav = await a.b.get(`/crm/contacts?project=${a.projectId}`);
  for (const label of ['Contacts', 'Smart Lists', 'Bulk Actions', 'Custom Fields', 'Tasks', 'Companies', 'Opportunities', 'Forms']) assert.match(nav.body, new RegExp(label));
});

test('follow-ups run on the job queue: due tasks are flagged once, completed ones are skipped, nothing is sent', async () => {
  const a = await tenant('owner-a@example.com');
  assert.equal(config.crm.twilioEnabled, false); assert.equal(config.crm.svixEnabled, false);
  const contact = await a.must('contacts', { action: 'create', name: 'Due lead' });
  const due = await a.must('follow-ups', { action: 'create', contact_id: contact.id, title: 'Call back', due_date: '2026-01-05' });
  const later = await a.must('follow-ups', { action: 'create', contact_id: contact.id, title: 'Later', due_date: '2099-01-05' });
  const done = await a.must('follow-ups', { action: 'create', contact_id: contact.id, title: 'Already done', due_date: '2026-01-05' });
  await a.must('follow-ups', { action: 'complete', task_id: done.id, completed: true });
  await tick({ budgetMs: 10000 });
  const row = id => one('SELECT reminded_at FROM crm_tasks WHERE id=?', [id]);
  assert.ok((await row(due.id)).reminded_at, 'due follow-up flagged');
  assert.equal((await row(later.id)).reminded_at, null, 'future follow-up waits');
  assert.equal((await row(done.id)).reminded_at, null, 'completed follow-up skipped');
  const jobs = await q('SELECT state, result FROM jobs WHERE type="crm_followup_due" AND workspace_id=? ORDER BY id', [a.workspaceId]);
  assert.deepEqual(jobs.map(j => j.state), ['done', 'queued', 'done']);
  const result = typeof jobs[0].result === 'string' ? JSON.parse(jobs[0].result) : jobs[0].result;
  assert.deepEqual(result.delivery, { sms: 'disabled', webhooks: 'disabled' });
  await q('UPDATE jobs SET state="queued", run_after=NOW() WHERE type="crm_followup_due" AND state="done"');
  await tick({ budgetMs: 10000 });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_activity WHERE action="task.due"')).n), 1, 'a replayed job never flags twice');
});
