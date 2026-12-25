// test/r13-crm.timeline.test.js — r13 CRM track (2026-10-06), GHL #24: one unified timeline on the contact.
// Notes, tasks, deals, jobs (Job Log), proposals, invoices and payments, messages, form submissions, contracts and manual
// actions in one list. Rules at the source: amounts are masked for a login without money.view; an assigned-only login
// sees no row from a job it is not assigned to (tasks, invoices, proposals, Job Log); rep B never reads rep A's
// commission amount. Names and amounts are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const contracts = await import('../src/crm/contracts.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const must = async (path, payload) => { const r = await b.post(`${path}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, `${path} ${payload.action}: ${r.body}`); return r.json().result; };
  const read = async (path, extra = '') => { const r = await b.get(`${path}?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { b, must, read, userId, scope: { workspaceId, projectId, userId } };
}
async function login(t, email, name, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, 'member']);
  if (permissions) {
    const role = await team.createRole(t.owner.scope, { name: `Role ${email}`, permissions });
    await team.setUserRole(t.owner.scope, { user_id: r.insertId, role_id: role.id });
  }
  return client(r.insertId, t.workspaceId, t.projectId);
}
const feedOf = async (c, contactId, extra = '') => (await c.read('/crm/contacts', `&contact=${contactId}${extra}`)).extra.feed;

test('GHL #24: every source in one timeline; money mask, assigned-only and commission privacy at the source', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'tl-owner@example.com', password: 'longenough123', workspaceName: 'WS timeline' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-timeline.example']);
  const t = { workspaceId, projectId: p.insertId, owner: client(userId, workspaceId, p.insertId) };
  const W = workspaceId; const P = p.insertId;
  const c = await t.owner.must('/crm/contacts', { action: 'create', name: 'Tess Timeline', email: 'tess@example.com' });
  await t.owner.must('/crm/contacts', { action: 'add-note', contact_id: c.id, body: 'ZqNote prefers mornings' });
  // Two jobs for the contact: A (assigned to the crew login) and B (nobody).
  const a = await t.owner.must('/field/board', { action: 'create', customer_name: 'Tess Timeline', address: '1 Fake St, Testville, KY' });
  const b = await t.owner.must('/field/board', { action: 'create', customer_name: 'Tess Timeline', address: '2 Fake St, Testville, KY' });
  await q('UPDATE field_jobs SET contact_id=? WHERE id IN (?,?)', [c.id, a.id, b.id]);
  await q("UPDATE field_log SET said=CONCAT('ZqJobB ', said) WHERE job_id=?", [b.id]);
  const crew = await login(t, 'crew@example.com', 'Casey Crew', ['jobs.view', 'documents.view', 'jobs.assigned_only']);
  await t.owner.must('/field/job', { action: 'assign', job_id: a.id, user_id: crew.userId, role_label: 'crew' });
  await t.owner.must('/crm/tasks', { action: 'create', contact_id: c.id, title: 'ZqTaskOnB', job_id: b.id });
  await t.owner.must('/crm/tasks', { action: 'create', contact_id: c.id, title: 'ZqTaskOnA', job_id: a.id });
  await t.owner.must('/crm/tasks', { action: 'create', contact_id: c.id, title: 'ZqTaskNoJob' });
  // A deal with a value, an invoice with no job and one on job B, a payment, a proposal on job B.
  const stages = (await t.owner.read('/crm/opportunities')).extra.stages;
  await t.owner.must('/crm/opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'ZqDeal roof', amount_cents: '990000' });
  // r13 review blocker: a second deal whose won job is job B (not assigned to the crew login). /crm/opportunities hides
  // it from an assigned-only login, so the timeline must too (r11-crm dealVisibilitySql).
  const dealB = await t.owner.must('/crm/opportunities', { action: 'create-deal', contact_id: c.id, stage_id: stages[0].id, title: 'ZqDealOnJobB', amount_cents: '120000' });
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [dealB.id, b.id]);
  const inv = await t.owner.must('/crm/payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Repair' });
  const invB = await t.owner.must('/crm/payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Job B work' });
  await q('UPDATE crm_documents SET total_cents=125000, status=? WHERE id=?', ['sent', inv.id]);
  await q('UPDATE crm_documents SET total_cents=777700, field_job_id=?, number=? WHERE id=?', [b.id, 'ZQB-1', invB.id]);
  await q("INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key) VALUES (?,?,?,?, 'check', CURDATE(), ?)", [W, P, inv.id, 40000, crypto.randomUUID()]);
  await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status) VALUES (?,?,?,?, '[]', 'sent')", [W, P, invB.id, b.id]);
  // A message, a form submission, a contract and a manual action.
  const conv = await q("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [W, P, c.id]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status) VALUES (?,?,?,'email','outbound','tess@example.com','ZqSubject','Draft body','draft')", [W, P, conv.insertId]);
  const form = await q("INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id) VALUES (?,?,?,'ZqForm Free inspection',?)", [crypto.randomBytes(32).toString('hex'), W, P, stages[0].id]);
  await q("INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, answers) VALUES (?,?,?,?,?,?,0,'{}')", [form.insertId, W, P, crypto.randomUUID(), 'a'.repeat(64), c.id]);
  const tpl = await contracts.saveTemplate(t.owner.scope, { name: 'Service agreement', body: 'Agreement with {{contact.name}}' });
  await contracts.createContract(t.owner.scope, { template_id: tpl.id, contact_id: c.id, title: 'ZqContract 2026' });
  await q("INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, kind, assignee_id, script, due_at) VALUES (?,?,?,'call',?,'Call back',NOW())", [W, P, c.id, userId]);
  // Commission lines on job A for rep A, written the way budget-commissions writes them (subject_worker_id = rep A).
  const repA = await login(t, 'ava@example.com', 'Ava Aster', ['jobs.view', 'money.view', 'documents.view']);
  const repB = await login(t, 'ben@example.com', 'Ben Birch', ['jobs.view', 'money.view', 'documents.view']);
  const wA = await q('INSERT INTO field_workers (workspace_id, project_id, name, user_id) VALUES (?,?,?,?)', [W, P, 'Ava Aster', repA.userId]);
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, subject_worker_id) VALUES (?,?,?,'commission',?,?)", [W, P, a.id, 'Commission for Ava Aster on plan "Standard": $1,234.00 (Revenue $12,340.00 x 10.00%), pending', wA.insertId]);

  // Owner: every kind, real amounts.
  const ownerFeed = await feedOf(t.owner, c.id);
  const kinds = new Set(ownerFeed.map(i => i.kind));
  for (const k of ['activity', 'note', 'task', 'job', 'deal', 'proposal', 'invoice', 'message', 'form', 'contract', 'manual']) assert.ok(kinds.has(k), `owner timeline has ${k}`);
  const text = (feed) => feed.map(i => `${i.title} ${i.text}`).join('\n');
  const ot = text(ownerFeed);
  for (const s of ['ZqNote', 'ZqTaskOnB', 'ZqDeal roof', 'ZqDealOnJobB', '$9,900.00', '$1,250.00', '$400.00', 'ZQB-1', 'ZqSubject', 'ZqForm Free inspection', 'ZqContract 2026', 'Manual call open', '$1,234.00', 'ZqJobB']) assert.ok(ot.includes(s), `owner sees ${s}`);
  assert.ok(ownerFeed.some(i => i.kind === 'proposal' && /Proposal sent/.test(i.text)), 'proposal row');
  // Filter by kind: only that kind comes back.
  assert.ok((await feedOf(t.owner, c.id, '&feed=invoice')).every(i => i.kind === 'invoice'));
  assert.equal((await feedOf(t.owner, c.id, '&feed=form')).length, 1);

  // Crew (assigned-only, no money.view): nothing from job B, no amounts anywhere.
  const crewFeed = await feedOf(crew, c.id);
  const ct = text(crewFeed);
  for (const s of ['ZqTaskOnB', 'ZQB-1', 'ZqJobB', 'ZqDealOnJobB']) assert.ok(!ct.includes(s), `crew must not see ${s}`);
  assert.ok(!crewFeed.some(i => i.kind === 'deal' && Number(i.id) === Number(dealB.id)), 'no deal row for the deal on job B');
  assert.ok(!(await feedOf(crew, c.id, '&feed=deal')).some(i => Number(i.id) === Number(dealB.id)), 'deal filter hides it too');
  const crewDeals = (await crew.read('/crm/opportunities')).extra.items || [];
  assert.ok(!crewDeals.some(d => Number(d.id) === Number(dealB.id)), 'the deal list agrees: crew cannot see the deal on job B');
  assert.ok(!/\$\s?\d/.test(ct), 'no dollar figure reaches a login without money.view');
  assert.ok(ct.includes('$***'), 'amounts show as masked');
  assert.ok(!crewFeed.some(i => i.kind === 'proposal'), 'the only proposal is on job B');
  assert.ok(!crewFeed.some(i => Number(i.job_id) === Number(b.id)), 'no row carries job B');
  for (const s of ['ZqTaskOnA', 'ZqTaskNoJob', 'ZqDeal roof', 'Invoice']) assert.ok(ct.includes(s), `crew still sees ${s}`);
  // A dollar search cannot find a masked line either.
  assert.equal((await feedOf(crew, c.id, '&feed_q=9%2C900')).length, 0);

  // Rep B (money.view, no money.edit): rep A's commission line without its amount; rep A and the owner see it.
  const bt = text(await feedOf(repB, c.id));
  assert.ok(bt.includes('Commission for Ava Aster: amount hidden'), 'rep B reads the redacted line');
  assert.ok(!bt.includes('1,234') && !bt.includes('12,340'), 'rep B never sees rep A\'s amount or basis');
  assert.ok(bt.includes('$9,900.00'), 'rep B has money.view, so other amounts show');
  assert.ok(text(await feedOf(repA, c.id)).includes('$1,234.00'), 'rep A sees their own commission');
  assert.equal((await feedOf(repB, c.id, '&feed_q=1%2C234')).length, 0, 'searching rep A\'s amount finds nothing for rep B');

  // The page renders the timeline with the new filters.
  const page = await t.owner.b.get(`/crm/contacts?project=${P}&contact=${c.id}`);
  assert.equal(page.statusCode, 200);
  for (const s of ['Invoices and payments', 'Form submissions', 'Contracts', 'Manual actions', 'ZqContract 2026']) assert.ok(page.body.includes(s), `page shows ${s}`);
});
