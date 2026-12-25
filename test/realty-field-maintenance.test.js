// test/realty-field-maintenance.test.js — realty field RF2 (spec "Tests", realty-field-maintenance): the seeded request
// form; QR form -> request -> the property's standing Maintenance job reused -> work order with unit, priority, NTE and
// the charge-back flag; a vendor sees only its own work order; the queue and response targets; listed properties only;
// the pages and the NTE money rule. Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const wo = await import('../src/field/work-orders.js');
const pm = await import('../src/pm/properties.js');
const mr = await import('../src/pm/requests.js');
const seeds = await import('../src/pm/seeds.js');
const ls = await import('../src/pm/leases.js'); // realty field RF5
const ch = await import('../src/pm/charges.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-maint@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A member login with its own field role; scope() is a fresh object per call.
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
// A two-unit property (A, B) owned 100% by Olive Owner.
async function duplex(t, name = 'Sample Duplex') {
  const p = await pm.createProperty(t.scope, { name, unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
const submit = (token, answers, who = {}) => crm.capture(token, { name: who.name || 'Rita Renter', email: who.email || 'rita.renter@rankhub-fixtures.com', request_key: crypto.randomUUID(), answers });
const NOT_SURE_LABEL = 'Not sure';

test('setup: the request form is one plain form with seven questions and no deal; Set up on Properties makes it too, once', async () => {
  const t = await tenant();
  const first = await mr.seedIntakeForm(t.scope);
  assert.equal(first.created, true);
  assert.match(first.token, /^[a-f0-9]{64}$/);
  assert.equal(first.path, `/f/${first.token}`);
  const again = await mr.seedIntakeForm(t.scope);
  assert.deepEqual([again.created, again.form_id, again.token], [false, first.form_id, first.token]);
  const f = await one('SELECT title, form_type, create_opportunity, fields, active FROM crm_forms WHERE id=?', [first.form_id]);
  assert.deepEqual([f.title, f.form_type, Number(f.create_opportunity), Number(f.active)], ['Report a maintenance problem', 'form', 0, 1]);
  const fields = crm.formFields(f);
  assert.deepEqual(fields.map((x) => x.key), ['unit_ref', 'description', 'category', 'emergency', 'availability', 'entry_ok', 'pets']);
  assert.equal(fields.find((x) => x.key === 'description').required, true);
  const cat = fields.find((x) => x.key === 'category');
  assert.equal(cat.options.length, mr.TRADES.length + 1);
  assert.ok(cat.options.includes('Plumbing') && cat.options.includes('Not sure'));
  const st = await mr.readSettings(t.scope);
  assert.deepEqual(st.intake, { form_id: first.form_id, token: first.token, path: first.path, active: true });
  assert.deepEqual(st.targets, { emergency: null, urgent: null, routine: null }, 'RankHub sets no response target');
  const other = await tenant('pm-maint-2@example.com');
  const s1 = await seeds.seedPropertyManagement(other.scope);
  assert.equal(s1.intake.created, true);
  const s2 = await seeds.seedPropertyManagement(other.scope);
  assert.equal(s2.intake.created, false);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_forms WHERE project_id=?', [other.projectId])).n), 1, 'a second Set up adds no form');
});

test('a submission of the request form becomes one request on the unit of its link; a replay makes none; no deal is opened', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const input = { name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', phone: '555-0100', request_key: crypto.randomUUID(), answers: {
    unit_ref: units[1].qr_token, description: 'Water under the kitchen sink', category: 'Plumbing', emergency: true,
    availability: 'Weekdays after 3', entry_ok: true, pets: 'One cat, in the bedroom' } };
  assert.deepEqual(await crm.capture(form.token, input).then((r) => r.received), true);
  await crm.capture(form.token, input); // the same request_key again
  const rows = await q('SELECT id FROM pm_requests WHERE project_id=?', [t.projectId]);
  assert.equal(rows.length, 1, 'a replay files no second request');
  const r = await mr.readRequest(t.scope, rows[0].id);
  assert.deepEqual([r.unit_id, r.property_id, r.unit_label, r.property_name], [units[1].id, p.id, 'B', 'Sample Duplex']);
  assert.deepEqual([r.category, r.category_label, r.priority, r.status, r.source], ['plumbing', 'Plumbing', 'emergency', 'new', 'form']);
  assert.deepEqual([r.entry_ok, r.availability, r.pets, r.description], [true, 'Weekdays after 3', 'One cat, in the bedroom', 'Water under the kitchen sink']);
  assert.equal(r.contact_name, 'Rita Renter');
  assert.ok(r.submission_id > 0);
  assert.equal(r.lease_id, 0);
  assert.equal(r.wo, null);
  const c = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.projectId, 'rita.renter@rankhub-fixtures.com']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_opportunities WHERE contact_id=?', [c.id])).n), 0, 'the request form opens no deal');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=?', [c.id])).n), 1, 'staff get one follow-up task (Flow 1 step 2)');
  // A plain CRM form of the same project files no request.
  const pipelineId = await crm.ensurePipeline(t.scope);
  const stage = await one('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position, id LIMIT 1', [pipelineId]);
  const plain = await crm.createForm(t.scope, { title: 'Contact us', stage_id: stage.id });
  await crm.capture(plain.token, { name: 'Pat Example', email: 'pat@rankhub-fixtures.com', request_key: crypto.randomUUID() });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [t.projectId])).n), 1);
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='maintenance'", [t.projectId]);
  assert.ok(log.some((l) => /request #\d+ received from the form for unit B/i.test(l.said)), 'the request is in the Job Log');
});

test('a unit link of another project, of an archived property, malformed or missing files an unplaced request in this project only', async () => {
  const t = await tenant();
  await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const other = await tenant('pm-maint-other@example.com');
  const op = await pm.createProperty(other.scope, { name: 'Other Home' });
  const foreign = (await pm.readProperty(other.scope, op.id)).units[0].qr_token;
  const gone = await pm.createProperty(t.scope, { name: 'Old Home' });
  const archivedQr = (await pm.readProperty(t.scope, gone.id)).units[0].qr_token;
  await pm.archiveProperty(t.scope, { property_id: gone.id });
  for (const ref of [foreign, archivedQr, 'not-a-token', '']) {
    const out = await submit(form.token, { description: 'Door sticks', ...(ref ? { unit_ref: ref } : {}) });
    assert.equal(out.received, true, `no error for ${ref || 'no link'}`);
  }
  const rows = await q('SELECT unit_id, property_id, status FROM pm_requests WHERE project_id=?', [t.projectId]);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.unit_id == null && r.property_id == null && r.status === 'new'), 'all four are unplaced');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [other.projectId])).n), 0, 'never in the other project');
});

test('queue: open first, then priority, then oldest; a typed response target marks past-target requests, a blank one never does', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const mk = async (unit, priority, hoursAgo, description) => {
    const r = await mr.createRequest(t.scope, { unit_id: unit.id, priority, description });
    await q('UPDATE pm_requests SET created_at=? WHERE id=?', [new Date(Date.now() - hoursAgo * 3600000), r.id]);
    return r;
  };
  const r1 = await mk(units[0], 'routine', 50, 'Loose cabinet hinge');
  const r2 = await mk(units[1], 'emergency', 2, 'No heat');
  const r3 = await mk(units[0], 'routine', 80, 'Dripping faucet');
  const r4 = await mk(units[1], 'urgent', 30, 'Fridge is warm');
  let { rows } = await mr.listRequests(t.scope);
  assert.deepEqual(rows.map((r) => r.id), [r2.id, r4.id, r3.id, r1.id]);
  assert.ok(rows.every((r) => r.target_hours === null && r.overdue === false && r.due_at === null), 'blank targets raise nothing');
  assert.equal(rows.find((r) => r.id === r3.id).age_hours, 80);
  assert.equal(rows.find((r) => r.id === r3.id).source, 'staff');
  await mr.saveTargets(t.scope, { target_emergency: '4', target_urgent: '24', target_routine: '' });
  ({ rows } = await mr.listRequests(t.scope));
  const by = (r) => rows.find((x) => x.id === r.id);
  assert.deepEqual([by(r2).overdue, by(r4).overdue, by(r1).overdue, by(r3).overdue], [false, true, false, false]);
  assert.deepEqual([by(r2).target_hours, by(r4).target_hours, by(r1).target_hours], [4, 24, null]);
  assert.deepEqual((await mr.readSettings(t.scope)).targets, { emergency: 4, urgent: 24, routine: null });
  await assert.rejects(mr.saveTargets(t.scope, { target_urgent: '0' }), { statusCode: 400 });
  await assert.rejects(mr.saveTargets(t.scope, { target_urgent: '1.5' }), { statusCode: 400 });
  await assert.rejects(mr.saveTargets(t.scope, { target_urgent: '721' }), { statusCode: 400 });
  await q("UPDATE pm_requests SET status='closed' WHERE id=?", [r4.id]);
  assert.deepEqual((await mr.listRequests(t.scope)).rows.map((r) => r.id), [r2.id, r3.id, r1.id], 'open is the default filter');
  const all = (await mr.listRequests(t.scope, { status: 'all' })).rows;
  assert.equal(all.at(-1).id, r4.id, 'a closed request sorts last');
  assert.equal(all.at(-1).overdue, false, 'a closed request is never past target');
  assert.deepEqual((await mr.listRequests(t.scope, { priority: 'emergency' })).rows.map((r) => r.id), [r2.id]);
  assert.deepEqual((await mr.listRequests(t.scope, { unit_id: units[0].id })).rows.map((r) => r.id), [r3.id, r1.id]);
  await assert.rejects(mr.listRequests(t.scope, { status: 'lost' }), { statusCode: 400 });
  await assert.rejects(mr.createRequest(t.scope, { unit_id: units[0].id, description: '' }), { statusCode: 400 });
  await assert.rejects(mr.createRequest(t.scope, { unit_id: units[0].id, description: 'x', category: 'castle' }), { statusCode: 400 });
  await assert.rejects(mr.createRequest(t.scope, { unit_id: units[0].id, description: 'x', priority: 'someday' }), { statusCode: 400 });
  await assert.rejects(mr.createRequest(t.scope, { description: 'x' }), { statusCode: 400 });
});

test('listed properties only: a restricted role sees requests on its listed property only and never an unplaced one', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage' });
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const mine = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Smoke detector chirps' });
  const theirs = await mr.createRequest(t.scope, { unit_id: cu.id, description: 'Gutter is loose' });
  const form = await mr.seedIntakeForm(t.scope);
  await submit(form.token, { description: 'A leak somewhere' }, { name: 'Una Placed', email: 'una@rankhub-fixtures.com' });
  const loose = await one('SELECT id FROM pm_requests WHERE project_id=? AND unit_id IS NULL', [t.projectId]);
  const m = await member(t, 'listed@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'properties.assigned_only']);
  await pm.setRoleProperties(t.scope, { role_id: m.roleId, property_ids: [p.id] });
  assert.deepEqual((await mr.listRequests(m.scope(), { status: 'all' })).rows.map((r) => r.id), [mine.id]);
  await assert.rejects(mr.readRequest(m.scope(), theirs.id), { statusCode: 404, message: 'Request not found' });
  await assert.rejects(mr.readRequest(m.scope(), loose.id), { statusCode: 404, message: 'Request not found' });
  await assert.rejects(mr.createRequest(m.scope(), { unit_id: cu.id, description: 'Gutter again' }), { statusCode: 404 });
  assert.equal((await mr.readRequest(m.scope(), mine.id)).id, mine.id);
  assert.equal((await mr.listRequests(t.scope, { status: 'all' })).rows.length, 3, 'the owner sees all three');
});

test('the request form page carries the unit from ?unit in a hidden question; a browser post files the request on that unit', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const anon = createBrowser(app);
  const hidden = (v) => `<input type="hidden" name="q_unit_ref" value="${v}">`;
  let r = await anon.get(`/f/${form.token}?unit=${units[0].qr_token}`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.includes(hidden(units[0].qr_token)), 'the unit link rides in a hidden input');
  assert.doesNotMatch(r.body, /Unit link/, 'the unit question is never shown');
  assert.match(r.body, /What is wrong\?/);
  r = await anon.get(`/f/${form.token}?unit=${encodeURIComponent('<script>')}`);
  assert.ok(r.body.includes(hidden('')), 'anything but a 32-hex link is dropped');
  r = await anon.get(`/f/${form.token}`);
  assert.ok(r.body.includes(hidden('')), 'no link: still hidden, empty');
  const urlenc = { 'content-type': 'application/x-www-form-urlencoded' };
  const body = new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', q_unit_ref: units[0].qr_token, q_description: 'Bath fan is loud', q_category: 'Electrical', q_emergency: 'on' }).toString();
  r = await anon.post(`/f/${form.token}`, body, urlenc);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Thank you/);
  const req = await one('SELECT unit_id, category, priority, entry_ok FROM pm_requests WHERE project_id=?', [t.projectId]);
  assert.deepEqual([Number(req.unit_id), req.category, req.priority, Number(req.entry_ok)], [units[0].id, 'electrical', 'emergency', 0]);
  // A refused post renders the form again with the unit still hidden in it.
  r = await anon.post(`/f/${form.token}`, new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Rita Renter', email: '', q_unit_ref: units[0].qr_token, q_description: 'Bath fan again' }).toString(), urlenc);
  assert.equal(r.statusCode, 400);
  assert.ok(r.body.includes(hidden(units[0].qr_token)));
  // Another form with its own unit_ref question shows it as an ordinary question.
  const pipelineId = await crm.ensurePipeline(t.scope);
  const stage = await one('SELECT id FROM crm_stages WHERE pipeline_id=? ORDER BY position, id LIMIT 1', [pipelineId]);
  const plain = await crm.createForm(t.scope, { title: 'Moving checklist', stage_id: stage.id });
  await crm.updateForm(t.scope, { form_id: plain.id, title: 'Moving checklist', thank_you: 'Thanks.', stage_id: stage.id, fields: [{ key: 'unit_ref', label: 'Unit number', type: 'text' }] });
  r = await anon.get(`/f/${plain.token}?unit=${units[0].qr_token}`);
  assert.match(r.body, /Unit number/);
  assert.doesNotMatch(r.body, /type="hidden" name="q_unit_ref"/);
});

test('abuse limits of the public form carry over: honeypot, size, unknown questions, the per-form rate limit and idempotent double submit', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const anon = createBrowser(app);
  const urlenc = { 'content-type': 'application/x-www-form-urlencoded' };
  const post = (fields) => anon.post(`/f/${form.token}`, new URLSearchParams({ request_key: crypto.randomUUID(), name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', q_unit_ref: units[0].qr_token, ...fields }).toString(), urlenc);
  const count = async () => Number((await one('SELECT COUNT(*) AS n FROM pm_requests WHERE project_id=?', [t.projectId])).n);
  // Honeypot: a bot that fills "website" is thanked and files nothing.
  let r = await post({ q_description: 'Buy cheap pills', website: 'http://spam.example' });
  assert.equal(r.statusCode, 200);
  assert.equal(await count(), 0, 'a honeypot post files no request');
  // Missing description, oversized description, a category outside the list, an unknown question: nothing filed.
  r = await post({ q_description: '' });
  assert.equal(r.statusCode, 400);
  r = await post({ q_description: 'x'.repeat(4001) });
  assert.equal(r.statusCode, 400);
  r = await post({ q_description: 'Leak', q_category: 'Castle building' });
  assert.equal(r.statusCode, 400);
  await assert.rejects(crm.capture(form.token, { name: 'Rita', email: 'rita@rankhub-fixtures.com', request_key: crypto.randomUUID(), answers: { description: 'Leak', unit_id: String(units[0].id) } }), { statusCode: 400 }, 'a question the form does not have is refused');
  assert.equal(await count(), 0);
  // A maximum-size description is accepted and kept whole.
  r = await post({ q_description: 'y'.repeat(4000) });
  assert.equal(r.statusCode, 200);
  assert.equal((await one('SELECT CHAR_LENGTH(description) AS n FROM pm_requests WHERE project_id=?', [t.projectId])).n, 4000);
  // Double submit: the same key and body twice is one request; the same key with another body is refused and files nothing.
  const key = crypto.randomUUID();
  const same = new URLSearchParams({ request_key: key, name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', q_unit_ref: units[0].qr_token, q_description: 'Tap runs' }).toString();
  assert.equal((await anon.post(`/f/${form.token}`, same, urlenc)).statusCode, 200);
  assert.equal((await anon.post(`/f/${form.token}`, same, urlenc)).statusCode, 200);
  assert.equal(await count(), 2, 'the double submit filed one request');
  const other = new URLSearchParams({ request_key: key, name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', q_unit_ref: units[0].qr_token, q_description: 'Another problem' }).toString();
  assert.equal((await anon.post(`/f/${form.token}`, other, urlenc)).statusCode, 409);
  assert.equal(await count(), 2);
  // The per-form, per-address rate limit (20 posts per 15 minutes) answers 429 and files nothing more.
  const before = await count();
  let limited = 0;
  for (let i = 0; i < 25; i += 1) if ((await post({ q_description: `Request ${i}` })).statusCode === 429) limited += 1;
  assert.ok(limited >= 1, 'the form is rate limited');
  assert.ok((await count()) - before <= 20, 'no more than the limit gets through');
  // A suspended form (active = 0) takes nothing.
  await q('UPDATE crm_forms SET active=0 WHERE id=?', [form.form_id]);
  const n0 = await count();
  r = await anon.post(`/f/${form.token}`, same.replace(key, crypto.randomUUID()), urlenc);
  assert.notEqual(r.statusCode, 200);
  assert.equal(await count(), n0);
});

test('work order: the first one on a property makes the standing Maintenance job; a request on another unit reuses it; a trashed one is not reused; no owner is refused', async () => {
  const t = await tenant();
  const { p, owner, units } = await duplex(t);
  await pm.updateProperty(t.scope, { property_id: p.id, approval_limit: '1000000' }); // RF3: a typed limit, so RF2's prices need no owner
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Kitchen sink drips', category: 'plumbing' });
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Bedroom outlet is dead', category: 'electrical', priority: 'urgent' });
  const crew = await wo.createCrew(t.scope, { name: 'Sample Plumbing' });
  const w1 = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '250', chargeback: '1', dispatch: '1' });
  const w2 = await mr.makeWorkOrder(t.scope, { request_id: b.id });
  assert.equal(w1.job_id, w2.job_id, 'one standing job per property');
  const job = await one('SELECT type, property_id, unit_id, contact_id FROM field_jobs WHERE id=?', [w1.job_id]);
  assert.deepEqual([job.type, Number(job.property_id), job.unit_id, Number(job.contact_id)], ['Maintenance', p.id, null, owner.id]);
  const rows = await q('SELECT unit_id, priority, nte_cents, chargeback, status, approval, title FROM field_work_orders WHERE id IN (?,?) ORDER BY id', [w1.work_order_id, w2.work_order_id]);
  assert.deepEqual(rows.map((r) => [Number(r.unit_id), r.priority, r.nte_cents == null ? null : Number(r.nte_cents), Number(r.chargeback), r.status, r.approval]),
    [[units[0].id, 'routine', 25000, 1, 'dispatched', 'none'], [units[1].id, 'urgent', null, 0, 'draft', 'none']]);
  assert.equal(rows[0].title, 'Plumbing: Sample Duplex, unit A');
  const ra = await mr.readRequest(t.scope, a.id);
  assert.deepEqual([ra.status, ra.job_id, ra.work_order_id, ra.wo.nte_cents, ra.wo.chargeback, ra.wo.crew_name], ['scheduled', w1.job_id, w1.work_order_id, 25000, true, 'Sample Plumbing']);
  assert.ok(ra.triaged_at, 'making the work order counts as triage');
  assert.equal((await mr.readRequest(t.scope, b.id)).status, 'triaged');
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: a.id }), { statusCode: 409 }, 'one work order per request');
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: b.id, dispatch: '1' }), { statusCode: 409 });
  // A trashed standing job is never reused.
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [w1.job_id]);
  const c = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Garbage disposal hums' });
  const w3 = await mr.makeWorkOrder(t.scope, { request_id: c.id });
  assert.notEqual(w3.job_id, w1.job_id);
  // No owner: refused, nothing written.
  const bare = await pm.createProperty(t.scope, { name: 'Sample Bungalow' });
  const bu = (await pm.readProperty(t.scope, bare.id)).units[0];
  const d = await mr.createRequest(t.scope, { unit_id: bu.id, description: 'Back step is loose' });
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: d.id }), { statusCode: 400 });
  assert.equal((await mr.readRequest(t.scope, d.id)).work_order_id, null);
  assert.equal((await mr.readRequest(t.scope, d.id)).wo, null);
  const bad = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Mailbox lock' });
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: bad.id, nte: '12,34' }), { statusCode: 400 });
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: bad.id, dispatch: '1' }), { statusCode: 400 }, 'dispatching needs a crew');
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='maintenance'", [t.projectId]);
  assert.ok(log.some((l) => /standing Maintenance job of "Sample Duplex"/.test(l.said)));
  assert.ok(log.every((l) => !/\$|250\.00/.test(l.said)), 'no amount in the Job Log');
});

test('triage places an unplaced request, sets category and priority; a priority change follows onto its work order', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  await submit(form.token, { description: 'Water spot on the ceiling', category: NOT_SURE_LABEL });
  const id = Number((await one('SELECT id FROM pm_requests WHERE project_id=?', [t.projectId])).id);
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: id }), { statusCode: 409, message: /Place this request/ });
  let r = await mr.readRequest(t.scope, id);
  assert.deepEqual([r.unit_id, r.category, r.priority, r.status], [null, '', 'routine', 'new']);
  await assert.rejects(mr.triageRequest(t.scope, { request_id: id, revision: r.revision + 1, priority: 'urgent' }), { statusCode: 409 });
  await assert.rejects(mr.triageRequest(t.scope, { request_id: id, category: 'castle' }), { statusCode: 400 });
  await assert.rejects(mr.triageRequest(t.scope, { request_id: id, priority: 'someday' }), { statusCode: 400 });
  await mr.triageRequest(t.scope, { request_id: id, revision: r.revision, unit_id: units[1].id, category: 'Roofing', priority: 'urgent' });
  r = await mr.readRequest(t.scope, id);
  assert.deepEqual([r.unit_id, r.unit_label, r.category, r.priority, r.status], [units[1].id, 'B', 'roofing', 'urgent', 'triaged']);
  assert.ok(r.triaged_at);
  const w = await mr.makeWorkOrder(t.scope, { request_id: id });
  await mr.triageRequest(t.scope, { request_id: id, priority: 'emergency' });
  assert.equal((await one('SELECT priority FROM field_work_orders WHERE id=?', [w.work_order_id])).priority, 'emergency');
  await assert.rejects(mr.triageRequest(t.scope, { request_id: id, unit_id: units[0].id }), { statusCode: 409 }, 'a request with a work order stays on its unit');
});

test('a vendor sees only its own work order; its moves carry the request to scheduled and done', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const crewA = await wo.createCrew(t.scope, { name: 'Vendor A' });
  const crewB = await wo.createCrew(t.scope, { name: 'Vendor B' });
  const v = await member(t, 'vendor-a@example.com', ['jobs.view']);
  await wo.addMember(t.scope, { crew_id: crewA.id, user_id: v.userId, kind: 'sub' });
  const ra = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Toilet runs' });
  const rb = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Shower drain slow' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: ra.id, crew_id: crewA.id, dispatch: '1' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: rb.id, crew_id: crewB.id, dispatch: '1' });
  const seen = await wo.listWorkOrders(v.scope());
  assert.deepEqual(seen.rows.map((r) => r.id), [wa.work_order_id]);
  assert.equal(seen.visibility.sub, true);
  await assert.rejects(wo.readWorkOrder(v.scope(), wb.work_order_id), { statusCode: 404 });
  await assert.rejects(wo.setWorkOrderStatus(v.scope(), { work_order_id: wb.work_order_id, status: 'accepted' }), { statusCode: 404 });
  await wo.setWorkOrderStatus(v.scope(), { work_order_id: wa.work_order_id, status: 'accepted' });
  assert.equal((await mr.readRequest(t.scope, ra.id)).status, 'scheduled');
  await wo.setWorkOrderStatus(v.scope(), { work_order_id: wa.work_order_id, status: 'in_progress' });
  await wo.setWorkOrderStatus(v.scope(), { work_order_id: wa.work_order_id, status: 'done' });
  const done = await mr.readRequest(t.scope, ra.id);
  assert.deepEqual([done.status, done.wo.status, done.open], ['done', 'done', false]);
  assert.equal((await mr.readRequest(t.scope, rb.id)).status, 'scheduled', 'the other request did not move');
  assert.deepEqual((await mr.listRequests(t.scope)).rows.map((r) => r.id), [rb.id], 'done leaves the open queue');
});

test('charge-back: the flag is stored once on the work order, a repeat changes nothing, and nothing is billed before leases', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Hole in the bedroom wall' });
  await assert.rejects(mr.setChargeback(t.scope, { request_id: a.id, chargeback: '1' }), { statusCode: 409, message: /no work order/ });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id });
  let r = await mr.setChargeback(t.scope, { request_id: a.id, chargeback: '1' });
  assert.deepEqual([r.chargeback, r.unchanged], [true, undefined]);
  r = await mr.setChargeback(t.scope, { request_id: a.id, chargeback: '1' });
  assert.equal(r.unchanged, true);
  assert.equal(Number((await one('SELECT chargeback FROM field_work_orders WHERE id=?', [w.work_order_id])).chargeback), 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE project_id=? AND kind='maintenance' AND said LIKE '%charge-back to the tenant on%'", [t.projectId])).n), 1, 'logged once');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE project_id=?', [t.projectId])).n), 0, 'no invoice: leases and charges are RF5');
  await mr.setChargeback(t.scope, { request_id: a.id, chargeback: '0' });
  assert.equal(Number((await one('SELECT chargeback FROM field_work_orders WHERE id=?', [w.work_order_id])).chargeback), 0);
  const stale = (await mr.readRequest(t.scope, a.id)).wo.revision - 1;
  await assert.rejects(mr.setChargeback(t.scope, { request_id: a.id, chargeback: '1', wo_revision: stale }), { statusCode: 409 });
  await mr.setNte(t.scope, { request_id: a.id, nte: '1,200.50' });
  assert.equal((await mr.readRequest(t.scope, a.id)).wo.nte_cents, 120050);
  await mr.setNte(t.scope, { request_id: a.id, nte: '' });
  assert.equal((await mr.readRequest(t.scope, a.id)).wo.nte_cents, null, 'blank clears the price');
});

test('a canceled or removed work order sends the request back to triaged; closing needs no open work order; reopen', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Blinds broken' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id });
  await assert.rejects(mr.closeRequest(t.scope, { request_id: a.id }), { statusCode: 409 });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'canceled' });
  let r = await mr.readRequest(t.scope, a.id);
  assert.deepEqual([r.status, r.work_order_id, r.wo], ['triaged', null, null]);
  const w2 = await mr.makeWorkOrder(t.scope, { request_id: a.id });
  assert.notEqual(w2.work_order_id, w.work_order_id, 'a new work order is allowed');
  await wo.removeWorkOrder(t.scope, { work_order_id: w2.work_order_id });
  r = await mr.readRequest(t.scope, a.id);
  assert.deepEqual([r.status, r.work_order_id], ['triaged', null]);
  await mr.closeRequest(t.scope, { request_id: a.id, note: 'The tenant fixed it' });
  r = await mr.readRequest(t.scope, a.id);
  assert.deepEqual([r.status, r.status_note, r.open], ['closed', 'The tenant fixed it', false]);
  assert.equal((await mr.closeRequest(t.scope, { request_id: a.id })).unchanged, true);
  await assert.rejects(mr.triageRequest(t.scope, { request_id: a.id, priority: 'urgent' }), { statusCode: 409 });
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: a.id }), { statusCode: 409 });
  await mr.reopenRequest(t.scope, { request_id: a.id });
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'triaged');
  await assert.rejects(mr.reopenRequest(t.scope, { request_id: a.id }), { statusCode: 409 });
  // A restricted role cannot reach an unplaced request through a write either.
  const form = await mr.seedIntakeForm(t.scope);
  await submit(form.token, { description: 'Somewhere a draft' }, { name: 'Una Placed', email: 'una@rankhub-fixtures.com' });
  const loose = await one('SELECT id FROM pm_requests WHERE project_id=? AND unit_id IS NULL', [t.projectId]);
  const m = await member(t, 'listed-2@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'properties.assigned_only']);
  await assert.rejects(mr.triageRequest(m.scope(), { request_id: loose.id, unit_id: units[0].id }), { statusCode: 404, message: 'Request not found' });
  await assert.rejects(mr.closeRequest(m.scope(), { request_id: loose.id }), { statusCode: 404 });
});

test('not-to-exceed math: dollars become whole cents without float drift; zero, negative, fractions of a cent and huge values are refused; exceedsNte compares cents', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  await pm.updateProperty(t.scope, { property_id: p.id, approval_limit: '1000000' }); // RF3: a typed limit, so RF2's prices need no owner
  const stored = async (nte) => {
    const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: `NTE ${nte}` });
    const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, nte });
    return (await one('SELECT nte_cents FROM field_work_orders WHERE id=?', [w.work_order_id])).nte_cents;
  };
  for (const [typed, cents] of [['0.29', 29], ['19.99', 1999], ['0.1', 10], ['1,200.50', 120050], ['$75', 7500], ['1000000', 100000000]]) {
    assert.equal(Number(await stored(typed)), cents, `${typed} -> ${cents} cents`);
  }
  assert.equal(await stored(''), null, 'blank = no cap');
  const r = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Bad prices' });
  for (const bad of ['0', '0.00', '-5', '12.345', '1e3', 'abc', '1,2,3', '999999999999']) {
    await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: r.id, nte: bad }), { statusCode: 400 }, `${bad} is refused`);
  }
  assert.equal((await mr.readRequest(t.scope, r.id)).work_order_id, null, 'a refused price makes no work order');
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, nte: '10' });
  await assert.rejects(mr.setNte(t.scope, { request_id: r.id, nte: '0' }), { statusCode: 400 });
  assert.equal((await mr.readRequest(t.scope, r.id)).wo.nte_cents, 1000, 'a refused change keeps the price');
  assert.equal(w.status, 'triaged');
  // exceedsNte: whole cents only; no cap is never exceeded; the cap itself is allowed; one cent over is not.
  assert.equal(mr.exceedsNte(null, 99999999), false);
  assert.equal(mr.exceedsNte(25000, 25000), false);
  assert.equal(mr.exceedsNte(25000, 25001), true);
  assert.equal(mr.exceedsNte(25000, 0), false);
  assert.equal(mr.exceedsNte(1999, 1998), false);
  assert.equal(mr.exceedsNte(Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER), true);
  assert.equal(mr.exceedsNte(10n, 11n), true);
  for (const bad of [[100, 0.5], [100, -1], [100, '12'], [100, NaN], [-1, 5], [1.5, 1]]) assert.throws(() => mr.exceedsNte(...bad), TypeError, JSON.stringify(bad));
});

test('another workspace cannot read or change a request, its work order or its settings; nothing leaks through ids', async () => {
  const a = await tenant('pm-maint-a@example.com');
  const b = await tenant('pm-maint-b@example.com');
  const { units } = await duplex(a);
  const req = await mr.createRequest(a.scope, { unit_id: units[0].id, description: 'Private matter' });
  const w = await mr.makeWorkOrder(a.scope, { request_id: req.id, nte: '100' });
  await assert.rejects(mr.readRequest(b.scope, req.id), { statusCode: 404 });
  for (const fn of ['triageRequest', 'makeWorkOrder', 'setNte', 'setChargeback', 'closeRequest', 'reopenRequest']) {
    await assert.rejects(mr[fn](b.scope, { request_id: req.id, priority: 'urgent', nte: '1', chargeback: '1' }), { statusCode: 404 }, `${fn} from another workspace`);
  }
  await assert.rejects(mr.createRequest(b.scope, { unit_id: units[0].id, description: 'Plant one on A' }), { statusCode: 404 });
  assert.deepEqual((await mr.listRequests(b.scope, { status: 'all' })).rows, []);
  assert.deepEqual((await mr.listRequests(b.scope, { status: 'all', unit_id: units[0].id })).rows, []);
  // B's own project has its own settings and form; A's are untouched.
  await mr.saveTargets(b.scope, { target_emergency: '1' });
  await mr.seedIntakeForm(b.scope);
  assert.deepEqual((await mr.readSettings(a.scope)).targets, { emergency: null, urgent: null, routine: null });
  assert.equal((await mr.readSettings(a.scope)).intake, null);
  // The work order still belongs to A, unchanged.
  const row = await one('SELECT nte_cents, chargeback, priority FROM field_work_orders WHERE id=?', [w.work_order_id]);
  assert.deepEqual([Number(row.nte_cents), Number(row.chargeback), row.priority], [10000, 0, 'routine']);
  // A second project in the SAME workspace is a separate scope too.
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  const scope2 = { workspaceId: a.workspaceId, projectId: p2, userId: a.userId };
  await assert.rejects(mr.readRequest(scope2, req.id), { statusCode: 404 });
  await assert.rejects(mr.triageRequest(scope2, { request_id: req.id, priority: 'urgent' }), { statusCode: 404 });
  assert.deepEqual((await mr.listRequests(scope2, { status: 'all' })).rows, []);
});

test('pages: Maintenance sets up the form and targets and adds a request; the request page triages, makes the work order, changes NTE and charge-back', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  await pm.updateProperty(t.scope, { property_id: p.id, approval_limit: '1000000' }); // RF3: a typed limit, so RF2's prices need no owner
  const json = (path) => `${path}?format=json&project=${t.projectId}`;
  let r = await t.b.get(`/pm/unit?project=${t.projectId}&id=${units[0].id}`);
  assert.match(r.body, /Set up the request form/, 'no QR before the form exists');
  r = await t.b.post(json('/pm/maintenance'), { action: 'setup-intake' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(r.json().result.created, true);
  r = await t.b.post(json('/pm/maintenance'), { action: 'targets', target_emergency: '4', target_urgent: '', target_routine: '72' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await t.b.post(json('/pm/maintenance'), { action: 'add-request', unit_id: String(units[0].id), description: 'Porch light is out', category: 'electrical', priority: 'routine' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const rid = r.json().result.id;
  let x = (await t.b.get(json('/pm/maintenance'))).json();
  assert.equal(x.kpis.find((k) => k.label === 'Open requests').value, 1);
  assert.deepEqual(x.extra.settings.targets, { emergency: 4, urgent: null, routine: 72 });
  assert.match(x.extra.intake_url, /\/f\/[a-f0-9]{64}$/);
  assert.deepEqual(x.extra.requests.map((q0) => [q0.id, q0.target_hours]), [[rid, 72]]);
  const props = (await t.b.get(json('/pm/properties'))).json();
  assert.equal(props.extra.properties.find((y) => y.id === p.id).requests, 1, 'the properties list counts open requests');
  const unitJson = (await t.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`)).json();
  assert.ok(unitJson.extra.report_url.endsWith(`?unit=${units[0].qr_token}`));
  assert.deepEqual(unitJson.extra.requests.map((q0) => q0.id), [rid]);
  assert.ok(unitJson.tables.some((tb) => tb.title === 'Requests'));
  r = await t.b.get(`/pm/unit?project=${t.projectId}&id=${units[0].id}`);
  assert.match(r.body, /Report a problem/);
  assert.match(r.body, /<svg/);
  r = await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${rid}`);
  assert.equal(r.statusCode, 200);
  for (const re of [/Triage/, /Make the work order/, /Porch light is out/, /Close the request/]) assert.match(r.body, re);
  r = await t.b.post(json('/pm/maintenance-request'), { action: 'triage', id: String(rid), priority: 'urgent', category: 'electrical' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const crew = await wo.createCrew(t.scope, { name: 'Sample Electric' });
  r = await t.b.post(json('/pm/maintenance-request'), { action: 'make-work-order', id: String(rid), crew_id: String(crew.id), nte: '300', chargeback: '1', dispatch: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  x = (await t.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=${rid}`)).json();
  assert.deepEqual([x.extra.request.status, x.extra.request.priority, x.extra.request.wo.nte_cents, x.extra.request.wo.chargeback], ['scheduled', 'urgent', 30000, true]);
  assert.match(x.extra.photos_href, /^\/field\/photos\?project=\d+&job=\d+$/);
  r = await t.b.post(json('/pm/maintenance-request'), { action: 'nte', id: String(rid), nte: '350' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await t.b.post(`/pm/maintenance-request?project=${t.projectId}`, { action: 'chargeback', id: String(rid), chargeback: '0' });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/pm/maintenance-request?project=${t.projectId}&id=${rid}&saved=chargeback`);
  r = await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${rid}`);
  assert.match(r.body, /not to exceed \$350\.00/);
  assert.match(r.body, /Charge it back to the tenant/);
  r = await t.b.post(json('/pm/maintenance-request'), { action: 'close', id: String(rid) });
  assert.equal(r.statusCode, 409, 'an open work order blocks closing');
  r = await t.b.post(`/pm/maintenance?project=${t.projectId}`, { action: 'add-request', unit_id: String(units[1].id), description: 'Doorbell is quiet' });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, new RegExp(`^/pm/maintenance-request\\?project=${t.projectId}&id=\\d+&saved=add-request$`));
  r = await t.b.get(`/pm/maintenance?project=${t.projectId}`);
  for (const re of [/Add a request/, /Response targets/, /Porch light is out/, /Doorbell is quiet/]) assert.match(r.body, re);
  r = await t.b.get(`/pm/maintenance-request?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Open a request from Maintenance/);
  assert.equal((await t.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=999999`)).statusCode, 404);
  const csv = await t.b.get(`/pm/maintenance?format=csv&table=0&project=${t.projectId}`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Porch light/);
});

test('money: the not-to-exceed price leaves JSON without money.view; typing one needs money.edit; a blank one does not and never wipes it', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  await pm.updateProperty(t.scope, { property_id: p.id, approval_limit: '1000000' }); // RF3: a typed limit, so RF2's prices need no owner
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Window will not latch' });
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Closet door is off its track' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, nte: '125' });
  const m = await member(t, 'pm-nomoney@example.com', ['jobs.view', 'jobs.edit', 'properties.view', 'properties.edit']);
  const json = `/pm/maintenance-request?format=json&project=${t.projectId}`;
  let r = await m.b.get(`${json}&id=${a.id}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.request.wo.nte_cents, null);
  assert.equal(r.json().extra.money_hidden, true);
  r = await m.b.get(`/pm/maintenance?format=json&project=${t.projectId}`);
  assert.ok(r.json().extra.requests.every((x) => !x.wo || x.wo.nte_cents === null));
  r = await m.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${units[0].id}`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().extra.requests.every((x) => !x.wo || x.wo.nte_cents === null), 'the unit page hides the price too');
  assert.doesNotMatch(r.body, /12500/);
  r = await m.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${a.id}`);
  assert.doesNotMatch(r.body, /125\.00/);
  assert.doesNotMatch(r.body, /name="nte"/);
  r = await m.b.post(json, { action: 'nte', id: String(a.id), nte: '200' });
  assert.equal(r.statusCode, 403);
  r = await m.b.post(json, { action: 'make-work-order', id: String(b.id), nte: '90' });
  assert.equal(r.statusCode, 403);
  r = await m.b.post(json, { action: 'make-work-order', id: String(b.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await m.b.post(json, { action: 'chargeback', id: String(a.id), chargeback: '1' });
  assert.equal(r.statusCode, 200, 'the charge-back flag is not an amount');
  assert.equal(Number((await one('SELECT nte_cents FROM field_work_orders WHERE id=?', [wa.work_order_id])).nte_cents), 12500, 'never wiped');
  const viewer = await member(t, 'pm-viewer@example.com', ['properties.view']);
  r = await viewer.b.get(`${json}&id=${a.id}`);
  assert.equal(r.statusCode, 200);
  r = await viewer.b.post(json, { action: 'triage', id: String(a.id), priority: 'urgent' });
  assert.equal(r.statusCode, 403);
  const none = await member(t, 'pm-none@example.com', ['jobs.view']);
  r = await none.b.get(`/pm/maintenance?format=json&project=${t.projectId}`);
  assert.deepEqual([r.json().state, r.json().denied], ['empty', 'properties.view'], r.body.slice(0, 200));
});

test('listed properties only over HTTP: the queue shows the listed property only; another request answers 404', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage' });
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const mine = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Faucet drips' });
  const theirs = await mr.createRequest(t.scope, { unit_id: cu.id, description: 'Fence board loose' });
  const m = await member(t, 'listed-http@example.com', ['properties.view', 'properties.assigned_only']);
  await pm.setRoleProperties(t.scope, { role_id: m.roleId, property_ids: [p.id] });
  let r = await m.b.get(`/pm/maintenance?format=json&project=${t.projectId}`);
  assert.deepEqual(r.json().extra.requests.map((x) => x.id), [mine.id]);
  r = await m.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=${theirs.id}`);
  assert.equal(r.statusCode, 404);
  r = await m.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${theirs.id}`);
  assert.equal(r.statusCode, 404);
  assert.doesNotMatch(r.body, /Fence board/);
});

test('permission gates: every internal action is refused (403) for a role without its permission, and nothing changes', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Gate probe A' });
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Gate probe B' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, nte: '50' });
  const path = (p) => `${p}?format=json&project=${t.projectId}`;
  const snap = async () => JSON.stringify([
    await q('SELECT id, status, priority, category, revision FROM pm_requests ORDER BY id'),
    await q('SELECT id, nte_cents, chargeback, priority, status FROM field_work_orders ORDER BY id'),
    await q('SELECT target_emergency_hours, target_urgent_hours, target_routine_hours, intake_form_id FROM pm_settings'),
  ]);
  const actions = [
    ['/pm/maintenance', { action: 'add-request', unit_id: String(units[0].id), description: 'Planted' }],
    ['/pm/maintenance', { action: 'targets', target_emergency: '1', target_urgent: '2', target_routine: '3' }],
    ['/pm/maintenance', { action: 'setup-intake' }],
    ['/pm/maintenance-request', { action: 'triage', id: String(b.id), priority: 'emergency', category: 'plumbing' }],
    ['/pm/maintenance-request', { action: 'make-work-order', id: String(b.id) }],
    ['/pm/maintenance-request', { action: 'nte', id: String(a.id), nte: '1' }],
    ['/pm/maintenance-request', { action: 'chargeback', id: String(a.id), chargeback: '1' }],
    ['/pm/maintenance-request', { action: 'close', id: String(b.id) }],
    ['/pm/maintenance-request', { action: 'reopen', id: String(b.id) }],
  ];
  const viewer = await member(t, 'gate-viewer@example.com', ['properties.view', 'jobs.view', 'jobs.edit', 'money.view', 'money.edit']);
  const none = await member(t, 'gate-none@example.com', ['jobs.view', 'jobs.edit', 'money.edit']);
  const before = await snap();
  for (const who of [viewer, none]) for (const [p, body] of actions) {
    const r = await who.b.post(path(p), body);
    assert.equal(r.statusCode, 403, `${p} ${body.action}: ${r.body.slice(0, 160)}`);
  }
  assert.equal(await snap(), before, 'a refused action changes nothing');
  // properties.edit alone: triage, add, charge-back and close work; the work order needs jobs.edit, the form and targets admin.
  const editor = await member(t, 'gate-editor@example.com', ['properties.view', 'properties.edit']);
  let r = await editor.b.post(path('/pm/maintenance-request'), { action: 'make-work-order', id: String(b.id) });
  assert.equal(r.statusCode, 403, 'making a work order needs jobs.edit');
  for (const body of [{ action: 'targets', target_emergency: '1' }, { action: 'setup-intake' }]) {
    r = await editor.b.post(path('/pm/maintenance'), body);
    assert.equal(r.statusCode, 403, `${body.action} needs admin`);
  }
  r = await editor.b.post(path('/pm/maintenance-request'), { action: 'nte', id: String(a.id), nte: '9' });
  assert.equal(r.statusCode, 403, 'a typed price needs money.edit');
  r = await editor.b.post(path('/pm/maintenance-request'), { action: 'triage', id: String(b.id), priority: 'urgent' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  r = await editor.b.post(path('/pm/maintenance-request'), { action: 'chargeback', id: String(a.id), chargeback: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  r = await editor.b.post(path('/pm/maintenance-request'), { action: 'close', id: String(b.id), note: 'Handled' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  // The direct HTTP reads: no properties.view is a denial page, never a request body.
  r = await none.b.get(`${path('/pm/maintenance-request')}&id=${a.id}`);
  assert.equal(r.json().state, 'empty');
  assert.doesNotMatch(r.body, /Gate probe/);
  // Signed out: no page, no data.
  const anon = createBrowser(app);
  for (const p of ['/pm/maintenance', '/pm/maintenance-request']) {
    r = await anon.get(`${path(p)}&id=${a.id}`);
    assert.ok([401, 302, 303].includes(r.statusCode), `${p} signed out: ${r.statusCode}`);
    assert.doesNotMatch(r.body, /Gate probe/);
  }
  // The form token is public by design, but it exposes no request, unit or property (only the questions).
  r = await anon.get(`/f/${form.token}?unit=${units[0].qr_token}`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Gate probe|Sample Duplex/);
  assert.equal(Number((await one('SELECT nte_cents FROM field_work_orders WHERE id=?', [w.work_order_id])).nte_cents), 5000);
});

test('free text from a tenant is escaped on every page that shows it', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const form = await mr.seedIntakeForm(t.scope);
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  await crm.capture(form.token, { name: 'Rita Renter', email: 'rita.renter@rankhub-fixtures.com', request_key: crypto.randomUUID(), answers: {
    unit_ref: units[0].qr_token, description: evil, availability: evil, pets: evil } });
  const id = Number((await one('SELECT id FROM pm_requests WHERE project_id=?', [t.projectId])).id);
  for (const url of [`/pm/maintenance?project=${t.projectId}`, `/pm/maintenance-request?project=${t.projectId}&id=${id}`, `/pm/unit?project=${t.projectId}&id=${units[0].id}`]) {
    const r = await t.b.get(url);
    assert.equal(r.statusCode, 200, url);
    assert.doesNotMatch(r.body, /<script>alert\(1\)|<img src=x onerror/, `${url} escapes tenant text`);
  }
  assert.match((await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${id}`)).body, /&lt;script&gt;alert\(1\)/);
});

// ---------- the five findings of REVIEW-170-171-2026-10-10.md, "PR #171 findings that survived the refuters" ----------
test('review: a request on an archived property is not triaged, and the page never moves it to another property', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage' });
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Loose railing' });
  await pm.archiveProperty(t.scope, { property_id: p.id });
  const before = await one('SELECT unit_id, property_id, priority, revision FROM pm_requests WHERE id=?', [r.id]);
  await assert.rejects(mr.triageRequest(t.scope, { request_id: r.id, priority: 'urgent' }), { statusCode: 409, message: /archived/ });
  await assert.rejects(mr.triageRequest(t.scope, { request_id: r.id, unit_id: cu.id }), { statusCode: 409, message: /archived/ });
  assert.deepEqual(await one('SELECT unit_id, property_id, priority, revision FROM pm_requests WHERE id=?', [r.id]), before, 'nothing moved');
  const read = await mr.readRequest(t.scope, r.id);
  assert.deepEqual([read.property_archived, read.unit_id], [true, units[0].id]);
  const page = await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${r.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /This property is archived/);
  assert.doesNotMatch(page.body, /name="unit_id"/, 'no unit picker that could post another property');
  assert.doesNotMatch(page.body, /Make the work order/);
  const post = await t.b.post(`/pm/maintenance-request?format=json&project=${t.projectId}`, { action: 'triage', id: String(r.id), unit_id: String(cu.id) });
  assert.equal(post.statusCode, 409);
  await pm.archiveProperty(t.scope, { property_id: p.id, restore: '1' });
  await mr.triageRequest(t.scope, { request_id: r.id, priority: 'urgent' });
  assert.equal((await mr.readRequest(t.scope, r.id)).priority, 'urgent');
  // The unit picker of a live request always carries its own unit selected, so the list alone can never move it.
  const live = await t.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${r.id}`);
  assert.match(live.body, new RegExp(`<option value="${units[0].id}" selected>`));
});

test('review: moving a request to another property drops the old standing job; a move within the property keeps it', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const cottage = await pm.createProperty(t.scope, { name: 'Sample Cottage' });
  const co = await contact(t, 'Cal Cottageowner');
  await pm.addOwner(t.scope, { property_id: cottage.id, contact_id: co.id, pct: '100' });
  const cu = (await pm.readProperty(t.scope, cottage.id)).units[0];
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Wrong house' });
  const w1 = await mr.makeWorkOrder(t.scope, { request_id: r.id });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w1.work_order_id, status: 'canceled' });
  await mr.triageRequest(t.scope, { request_id: r.id, unit_id: units[1].id });
  assert.equal((await mr.readRequest(t.scope, r.id)).job_id, w1.job_id, 'a move within the property keeps its standing job');
  await mr.triageRequest(t.scope, { request_id: r.id, unit_id: cu.id });
  const read = await mr.readRequest(t.scope, r.id);
  assert.deepEqual([read.property_id, read.unit_id, read.job_id, read.work_order_id], [cottage.id, cu.id, null, null]);
  const line = await one("SELECT job_id FROM field_log WHERE project_id=? AND kind='maintenance' AND said LIKE ? ORDER BY id DESC LIMIT 1", [t.projectId, `Request #${r.id} triaged%placed on "Sample Cottage"%`]);
  assert.equal(line.job_id, null, "the move is not written into the old property's Job Log");
  const x = (await t.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=${r.id}`)).json();
  assert.deepEqual([x.extra.job_href, x.extra.photos_href], [null, null]);
  const w2 = await mr.makeWorkOrder(t.scope, { request_id: r.id });
  assert.notEqual(w2.job_id, w1.job_id);
  assert.equal(Number((await one('SELECT property_id FROM field_jobs WHERE id=?', [w2.job_id])).property_id), cottage.id);
});

test('review: reopen puts the request where its work order is: sent and viewed are Scheduled, rejected is Triaged, completed is Done', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Fence gate' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, crew_id: crew.id, dispatch: '1' });
  for (const status of ['dispatched', 'viewed']) {
    await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'declined', note: 'Too far' });
    assert.equal((await mr.readRequest(t.scope, r.id)).status, 'triaged');
    await mr.closeRequest(t.scope, { request_id: r.id, note: 'Parked' });
    await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status });
    assert.equal((await mr.readRequest(t.scope, r.id)).status, 'closed', 'a closed request does not follow its work order');
    assert.deepEqual(await mr.reopenRequest(t.scope, { request_id: r.id }), { id: r.id, status: 'scheduled' });
  }
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'declined', note: 'Still too far' });
  await mr.closeRequest(t.scope, { request_id: r.id });
  assert.equal((await mr.reopenRequest(t.scope, { request_id: r.id })).status, 'triaged');
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'done' });
  await mr.closeRequest(t.scope, { request_id: r.id });
  assert.equal((await mr.reopenRequest(t.scope, { request_id: r.id })).status, 'done');
});

test('review: a jobs.assigned_only login with properties.edit and jobs.edit makes the work order on a standing job it is not assigned to', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const m = await member(t, 'assigned-only@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'jobs.assigned_only']);
  const a = await mr.createRequest(m.scope(), { unit_id: units[0].id, description: 'First on the duplex' });
  const w1 = await mr.makeWorkOrder(m.scope(), { request_id: a.id });
  assert.ok(w1.work_order_id > 0 && w1.job_id > 0, 'the brand-new standing job is no 404');
  const b = await mr.createRequest(m.scope(), { unit_id: units[1].id, description: 'Second on the duplex' });
  const w2 = await mr.makeWorkOrder(m.scope(), { request_id: b.id });
  assert.equal(w2.job_id, w1.job_id, 'the existing standing job is reused although the login is not assigned to it');
  const x = (await m.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=${a.id}`)).json();
  assert.equal(x.extra.job_href, null, 'the login still may not see the job itself');
  assert.equal((await mr.readRequest(t.scope, a.id)).wo.title, 'Maintenance: Sample Duplex, unit A');
});

test('review: job and work-order details leave the request for a role without jobs.view, or assigned-only and not assigned; the page prints no crew, price or link', async () => {
  const t = await tenant();
  const { p, units } = await duplex(t);
  await pm.updateProperty(t.scope, { property_id: p.id, approval_limit: '1000000' }); // RF3: a typed limit, so RF2's prices need no owner
  const crew = await wo.createCrew(t.scope, { name: 'Sample Plumbing' });
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Sink again', category: 'plumbing' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, crew_id: crew.id, nte: '80', dispatch: '1' });
  const bare = { id: w.work_order_id, status: 'dispatched', status_label: 'Sent', open: true };
  const noJobs = await member(t, 'no-jobs@example.com', ['properties.view', 'properties.edit', 'money.view']);
  const unassigned = await member(t, 'unassigned@example.com', ['properties.view', 'jobs.view', 'jobs.assigned_only', 'money.view']);
  for (const m of [noJobs, unassigned]) {
    const read = await mr.readRequest(m.scope(), r.id);
    assert.deepEqual([read.wo, read.job_id, read.work_order_id], [bare, null, w.work_order_id]);
    assert.deepEqual((await mr.listRequests(m.scope())).rows.map((x) => x.wo), [bare]);
    const x = (await m.b.get(`/pm/maintenance-request?format=json&project=${t.projectId}&id=${r.id}`)).json();
    assert.deepEqual([x.extra.request.wo, x.extra.wo_href, x.extra.job_href, x.extra.photos_href], [bare, null, null, null]);
    const html = (await m.b.get(`/pm/maintenance-request?project=${t.projectId}&id=${r.id}`)).body;
    // The page chrome names Work Orders and the blurb says "standing Maintenance job" for every login; the request's own
    // crew, price and links are what must be missing.
    assert.doesNotMatch(html, /Sample Plumbing|>The standing Maintenance job<|\/field\/work-orders\?[^"]*wo=|\/field\/job\?|\/field\/photos\?[^"]*job=|80\.00/);
    assert.match(html, /Work order #\d+ · Sent/);
  }
  await team.assign(t.scope, { job_id: w.job_id, user_id: unassigned.userId });
  const full = await mr.readRequest(unassigned.scope(), r.id);
  assert.deepEqual([full.job_id, full.wo.crew_name, full.wo.nte_cents], [w.job_id, 'Sample Plumbing', 8000]);
  const res = await noJobs.b.post(`/pm/maintenance-request?format=json&project=${t.projectId}`, { action: 'chargeback', id: String(r.id), chargeback: '1' });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
});

test('a charge-back work order drafts one charge on the unit\'s live lease when it is done, for staff to type and post; finishing it again makes none; no live lease charges nothing', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const l = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: rita.id, start_on: '2026-01-01', rent: '1000' });
  await ls.activateLease(t.scope, { lease_id: l.id });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Hole in the bedroom wall' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, chargeback: '1' });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'done' });
  const rows = await q('SELECT id, lease_id, kind, seq, status, amount_cents, source_work_order_id FROM pm_charges');
  assert.deepEqual(rows.map((r) => [Number(r.lease_id), r.kind, Number(r.seq), r.status, Number(r.amount_cents), Number(r.source_work_order_id)]), [[l.id, 'chargeback', w.work_order_id, 'draft', 0, w.work_order_id]]);
  await assert.rejects(ch.postCharge(t.scope, { charge_id: rows[0].id }), { statusCode: 409, message: /Type the amount/ });
  await ch.updateCharge(t.scope, { charge_id: rows[0].id, amount: '180' });
  assert.equal((await ch.postCharge(t.scope, { charge_id: rows[0].id })).status, 'posted');
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'in_progress' });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'done' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_charges')).n), 1, 'one charge per work order');
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Broken blind' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, chargeback: '1' });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: wb.work_order_id, status: 'done' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_charges')).n), 1, 'unit B has no lease: nothing is charged');
  assert.ok(await one("SELECT id FROM field_log WHERE project_id=? AND kind='maintenance' AND said LIKE '%no live lease: nothing is charged%'", [t.projectId]));
});

test('review fix: a charge-back lands on the lease of the tenant who reported the problem, even after the unit turns over', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const rita = await contact(t, 'Rita Renter');
  const dana = await contact(t, 'Dana Next');
  const a = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: rita.id, start_on: '2026-01-01', rent: '1000' });
  await ls.activateLease(t.scope, { lease_id: a.id });
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Hole in the bedroom wall' });
  await q('UPDATE pm_requests SET lease_id=? WHERE id=?', [a.id, r.id]); // filed from Rita's tenant portal
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, chargeback: '1' });
  await ls.endLease(t.scope, { lease_id: a.id });
  const b = await ls.createLease(t.scope, { unit_id: units[0].id, tenant_contact_id: dana.id, start_on: '2026-11-01', rent: '1100' });
  await ls.activateLease(t.scope, { lease_id: b.id });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'done' });
  const rows = await q("SELECT lease_id FROM pm_charges WHERE kind='chargeback'");
  assert.deepEqual(rows.map((x) => Number(x.lease_id)), [a.id], 'Rita\'s lease, not Dana\'s');
});
