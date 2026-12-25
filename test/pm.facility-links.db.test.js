// PM Facility Links (migration 895): DB + HTTP verification on disposable test properties.
// Covers (a) 7-step onboarding x2 property types, (b) owner AR reconciliation vs the PM charge
// ledger and vs Books project aging, (c) live link updates on charge/payment, (d) worker HTML
// carries no currency, (e) no-session fetch / revoke = 404 / other property unaffected.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.PM_FACILITY_LINKS = '1';
delete process.env.PM_FACILITY_REMINDERS;

const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createContactTx } = await import('../src/crm/store.js');
const { seedPropertyManagement } = await import('../src/pm/seeds.js');
const pm = await import('../src/pm/properties.js');
const { createLease, activateLease } = await import('../src/pm/leases.js');
const { addCharge, postCharge, recordChargePayment } = await import('../src/pm/charges.js');
const { createRequest, makeWorkOrder } = await import('../src/pm/requests.js');
const charts = await import('../src/books/charts.js');
const agings = await import('../src/books/agings.js');
const links = await import('../src/pm/facility-links.js');

let app;
before(async () => { app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function home() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'pmfl@example.org', password: 'longenough123', workspaceName: 'PM Facility Links', plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['pm', 'crm', 'books'], { source: 'owner' });
  const projectId = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rentals','pmfl.example')", [workspaceId])).insertId);
  const scope = { workspaceId, userId, projectId };
  await seedPropertyManagement(scope);
  await tx((db) => charts.seedChart(db, scope, 'contractor'));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const owner = await createContactTx(scope, { name: 'Lynn Owner', email: 'lynn@example.org' });
  const worker = await createContactTx(scope, { name: 'Will Worker', email: 'will@example.org' });
  const staff = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const anon = createBrowser(app);
  return { scope, owner, worker, staff, anon };
}

async function makeProperty(scope, { name, kind = 'residential', units = 'Main' }) {
  const property = await pm.createProperty(scope, { name, kind, unit_labels: units });
  return property;
}

async function runOnboarding(staff, scope, propertyId, { templateKey, ownerId, workerId }) {
  const post = async (step, extra = {}) => {
    const r = await staff.post('/api/pm/facility/onboarding/step', { project_id: scope.projectId, property_id: propertyId, step, ...extra });
    assert.equal(r.statusCode, 200, `${step}: ${r.body}`);
    return r.json();
  };
  await post('property');
  await post('units');
  await post('ownership');
  const tpl = await post('template', { template_key: templateKey });
  await post('cards');
  await post('people', { assignments: { manager_coordinator: null } });
  const done = await post('links', { owner_contact_id: ownerId, worker_contact_id: workerId });
  assert.equal(done.state.completed_count, 7);
  assert.equal(done.state.current_step, 7);
  assert.equal(done.state.total_steps, 7);
  return { tpl, links: done.links };
}

test('(a) two dissimilar properties onboard in the counted 7 steps; templates seed per-property cards', async () => {
  const { scope, owner, worker, staff } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const unit = (await pm.readProperty(scope, rental.id)).units[0];
  const resident = await createContactTx(scope, { name: 'Jordan Resident', email: 'jordan@example.org' });
  const lease = await createLease(scope, { unit_id: unit.id, tenant_contact_id: resident.id, start_on: '2026-01-01', rent: '1250' });
  await activateLease(scope, { lease_id: lease.id });
  const r1 = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  assert.equal(r1.tpl.state.template_key, 'rental_residential');
  const rentalRules = await q('SELECT * FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=?', [scope.workspaceId, scope.projectId, rental.id]);
  assert.equal(rentalRules.length, 8);
  assert.ok(rentalRules.every((r) => r.next_due_on && Number(r.reminder_lead_days) === 7), 'real due dates + 7-day lead');

  const hall = await makeProperty(scope, { name: 'Community Hall', kind: 'commercial', units: 'Hall' });
  await pm.addOwner(scope, { property_id: hall.id, contact_id: owner.id, pct: '100' });
  await runOnboarding(staff, scope, hall.id, { templateKey: 'hall_commercial', ownerId: owner.id, workerId: worker.id });
  const hallRules = await q('SELECT * FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=?', [scope.workspaceId, scope.projectId, hall.id]);
  assert.equal(hallRules.length, 8);
  assert.ok(hallRules.some((r) => String(r.sf_code).startsWith('PMH-')));
  // Cards surface through the existing editor, property-filtered, with a real-date calendar.
  const cards = (await staff.get(`/api/pm/facility/cards?project=${scope.projectId}&property=${rental.id}`)).json();
  assert.equal(cards.rules.length, 8);
  assert.ok(cards.calendar.some((e) => e.source === 'due_date'));
  assert.ok(cards.contacts.some((c) => Number(c.id) === Number(worker.id)), 'CRM assignee contacts via the editor');
});

test('(b)+(c) owner AR reconciles to the cent vs PM ledger and Books aging; live on charge/payment', async () => {
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const unit = (await pm.readProperty(scope, rental.id)).units[0];
  const resident = await createContactTx(scope, { name: 'Jordan Resident', email: 'jordan@example.org' });
  const lease = await createLease(scope, { unit_id: unit.id, tenant_contact_id: resident.id, start_on: '2026-01-01', rent: '1250' });
  await activateLease(scope, { lease_id: lease.id });
  const { links: issued } = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  const finPath = issued.owner_financial.path;

  const c1 = await addCharge(scope, { lease_id: lease.id, kind: 'fee', amount: '100', due_on: '2026-11-01', memo: 'Application fee' });
  await postCharge(scope, { charge_id: c1.id, today: '2026-11-01' });
  const c2 = await addCharge(scope, { lease_id: lease.id, kind: 'fee', amount: '200', due_on: '2026-12-01', memo: 'Parking fee' });
  await postCharge(scope, { charge_id: c2.id, today: '2026-12-01' });
  await recordChargePayment(scope, { charge_id: c1.id, amount: '40', method: 'check', received_on: '2026-12-05', request_key: randomUUID() });

  const ar = await links.ownerArForProperty(scope, rental.id, '2026-12-31');
  assert.equal(ar.total_cents, 26000, 'PM lane: (100-40) + 200');
  assert.deepEqual(ar.buckets, { current: 0, '30': 20000, '60': 6000, '90+': 0 });
  const books = await agings.arAging(scope, { asOf: '2026-12-31' });
  assert.equal(books.total, 26000n, 'Books project aging total reconciles to the cent');

  const view = (await anon.get(`${finPath}?format=json&as_of=2026-12-31`)).json();
  assert.equal(view.tenant_receivables.total_cents, 26000);
  assert.equal(view.owner_statement.rent_collected_cents, 4000);
  assert.ok(!JSON.stringify(view).includes('Jordan Resident'), 'tenant name never on the owner page');

  // (c) a new charge and then a payment move the live link with no regeneration step.
  const c3 = await addCharge(scope, { lease_id: lease.id, kind: 'fee', amount: '50', due_on: '2026-12-15', memo: 'Key fee' });
  await postCharge(scope, { charge_id: c3.id, today: '2026-12-15' });
  assert.equal((await anon.get(`${finPath}?format=json&as_of=2026-12-31`)).json().tenant_receivables.total_cents, 31000);
  await recordChargePayment(scope, { charge_id: c3.id, amount: '50', method: 'check', received_on: '2026-12-20', request_key: randomUUID() });
  assert.equal((await anon.get(`${finPath}?format=json&as_of=2026-12-31`)).json().tenant_receivables.total_cents, 26000);
  assert.equal((await agings.arAging(scope, { asOf: '2026-12-31' })).total, 26000n);
});

test('(d)+(e) worker link: no currency anywhere, no-session fetch, revoke = 404, other property unaffected', async () => {
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const hall = await makeProperty(scope, { name: 'Community Hall', kind: 'commercial', units: 'Hall' });
  await pm.addOwner(scope, { property_id: hall.id, contact_id: owner.id, pct: '100' });
  const a = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  const b = await runOnboarding(staff, scope, hall.id, { templateKey: 'hall_commercial', ownerId: owner.id, workerId: worker.id });

  // A work order on the rental, from the same source the owner portal reads.
  const unit = (await pm.readProperty(scope, rental.id)).units[0];
  const req = await createRequest(scope, { unit_id: unit.id, description: 'Sink is clogged' });
  await makeWorkOrder(scope, { request_id: req.id, nte: '225' });

  const workerPath = a.links.worker.path;
  const html = (await anon.get(workerPath)).body;
  assert.ok(html.includes('Sink is clogged') || html.includes('Maintenance'), 'worker page renders');
  assert.ok(!html.includes('$'), 'no currency symbol in worker HTML');
  assert.ok(!/\b\d+\.\d{2}\b/.test(html.replace(/Due: \d{4}-\d{2}-\d{2}/g, '')), 'no currency amounts in worker HTML');
  assert.ok(html.includes('Picture Coming Soon'), 'photo placeholder pattern');
  const vm = (await anon.get(`${workerPath}?format=json`)).json();
  assert.equal(vm.work_orders.length, 1);
  const keys = [];
  (function walk(v) { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { keys.push(k); walk(x); } })(vm);
  assert.ok(!keys.some((k) => /(cent|cost|price|amount|nte|fee|rent|balance|paid|credit|total)/i.test(k)), `money key leaked: ${keys}`);
  assert.ok(!JSON.stringify(vm).includes('Jordan'), 'no tenant data');

  // Report-a-problem + card completion through the worker link.
  const rep = await anon.post(`${workerPath}/report?format=json`, { unit_id: unit.id, description: 'Gate latch is broken' });
  assert.equal(rep.statusCode, 200, rep.body);
  const reported = await one('SELECT * FROM pm_requests WHERE workspace_id=? AND project_id=? AND property_id=? AND description=?', [scope.workspaceId, scope.projectId, rental.id, 'Gate latch is broken']);
  assert.ok(reported, 'report landed as a PM request');
  const rule = await one('SELECT * FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, rental.id]);
  const beforeDue = String(rule.next_due_on).slice(0, 10);
  const comp = await anon.post(`${workerPath}/cards/${rule.id}/complete?format=json`, { notes: 'Done' });
  assert.equal(comp.statusCode, 200, comp.body);
  const after = await one('SELECT * FROM field_maintenance_rules WHERE id=?', [rule.id]);
  assert.ok(String(after.next_due_on).slice(0, 10) > beforeDue, 'due date advanced');
  const completions = await q('SELECT * FROM pm_facility_card_completions WHERE rule_id=?', [rule.id]);
  assert.equal(completions.length, 1);

  // (e) minting a replacement worker link kills the old one immediately; the hall links are unaffected.
  const remint = (await staff.post('/api/pm/facility/links', { project_id: scope.projectId, property_id: rental.id, kind: 'worker', contact_id: worker.id })).json();
  assert.equal((await anon.get(workerPath)).statusCode, 404, 'old worker token revoked by remint');
  assert.equal((await anon.get(remint.link.path)).statusCode, 200, 'new worker token works');
  assert.equal((await anon.get(b.links.worker.path)).statusCode, 200, 'other property worker link unaffected');
  assert.equal((await anon.get(b.links.owner_financial.path)).statusCode, 200, 'other property owner link unaffected');
  const rev = await staff.post('/api/pm/facility/links/revoke', { project_id: scope.projectId, property_id: rental.id, kind: 'worker', contact_id: worker.id });
  assert.equal(rev.statusCode, 200, rev.body);
  assert.equal((await anon.get(remint.link.path)).statusCode, 404, 'revoked token 404s immediately');
});

test('reminders: dry-run by default, send-capable with an injected sender, idempotent per due date', async () => {
  const { scope, owner, worker, staff } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  const rule = await one('SELECT * FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, rental.id]);
  await q('UPDATE field_maintenance_rules SET contact_id=?, next_due_on=? WHERE id=?', [worker.id, '2026-12-25', rule.id]);
  const dry = await links.sendDueReminders(scope, { asOf: '2026-12-20', env: { PM_FACILITY_LINKS: '1' } });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.sent, 0);
  assert.ok(dry.messages.some((m) => m.to === 'will@example.org' && m.rule_id === Number(rule.id)));
  const sentTo = [];
  const sent = await links.sendDueReminders(scope, { asOf: '2026-12-20', env: { PM_FACILITY_LINKS: '1' }, send: async (m) => { sentTo.push(m); } });
  assert.ok(sent.sent >= 1 && sentTo[0].to === 'will@example.org');
  const again = await links.sendDueReminders(scope, { asOf: '2026-12-20', env: { PM_FACILITY_LINKS: '1' }, send: async () => {} });
  assert.ok(!again.messages.some((m) => m.rule_id === Number(rule.id)), 'already reminded for this due date');
  const off = await links.sendDueReminders(scope, { asOf: '2026-12-20', env: {}, send: async () => {} });
  assert.equal(off.skipped, 'flag_off');
});

test('flag OFF = 404 everywhere; malformed scope = 400; unresolved scope = 404', async () => {
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const { links: issued } = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  assert.equal((await anon.get(issued.owner_financial.path)).statusCode, 200);
  const page = await staff.get('/pm/facility/onboarding?project=' + scope.projectId + '&property=' + rental.id);
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /7 of 7 steps complete/);
  assert.match(page.body, /Step 7 of 7: Links issued/);
  assert.equal((await staff.get(`/api/pm/facility/onboarding?project=abc&property=${rental.id}`)).statusCode, 400);
  assert.equal((await staff.get(`/api/pm/facility/onboarding?project=999999&property=${rental.id}`)).statusCode, 404);
  assert.equal((await staff.get(`/api/pm/facility/onboarding?project=${scope.projectId}&property=999999`)).statusCode, 404);
  process.env.PM_FACILITY_LINKS = '0';
  try {
    assert.equal((await anon.get(issued.owner_financial.path)).statusCode, 404);
    assert.equal((await anon.get(issued.worker.path)).statusCode, 404);
    assert.equal((await staff.get(`/api/pm/facility/onboarding?project=${scope.projectId}&property=${rental.id}`)).statusCode, 404);
  } finally { process.env.PM_FACILITY_LINKS = '1'; }
});

test('(f) seeding regression: same starter template on TWO properties in one project, then re-applied', async () => {
  const { scope, staff } = await home();
  const applyTemplate = async (propertyId) => {
    const r = await staff.post('/api/pm/facility/onboarding/step', { project_id: scope.projectId, property_id: propertyId, step: 'template', template_key: 'rental_residential' });
    assert.equal(r.statusCode, 200, `template step: ${r.body}`);
    return r.json();
  };
  const rulesOf = (propertyId) => q('SELECT * FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY sf_code', [scope.workspaceId, scope.projectId, propertyId]);

  const first = await makeProperty(scope, { name: 'Seed One' });
  const second = await makeProperty(scope, { name: 'Seed Two' });
  await applyTemplate(first.id);
  const firstRules = await rulesOf(first.id);
  assert.equal(firstRules.length, 8, 'first property seeds 8 cards');
  assert.ok(firstRules.every((r) => r.next_due_on), 'first property cards carry real due dates');

  // Pre-fix this 409'd: Template "Change the HVAC filter" already exists (job templates
  // are unique per workspace+project+name, and the first property created them).
  await applyTemplate(second.id);
  const secondRules = await rulesOf(second.id);
  assert.equal(secondRules.length, 8, 'second property in the same project also seeds 8 cards');
  assert.ok(secondRules.every((r) => r.next_due_on), 'second property cards carry real due dates');
  assert.deepEqual(secondRules.map((r) => String(r.sf_code)), firstRules.map((r) => String(r.sf_code)), 'same starter codes on both properties');

  // The backing job templates were reused, not duplicated per property.
  const tplCount = await q("SELECT COUNT(*) AS n FROM field_job_templates WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND name IN (SELECT title FROM field_maintenance_rules WHERE workspace_id=? AND project_id=? AND property_id=?)", [scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId, first.id]);
  assert.equal(Number(tplCount[0].n), 8, 'exactly one backing job template per starter title in the project');

  // Re-applying to the SAME property is a no-op for its cards: no error, still exactly 8.
  await applyTemplate(first.id);
  const after = await rulesOf(first.id);
  assert.equal(after.length, 8, 're-apply does not duplicate cards');
  assert.deepEqual(after.map((r) => Number(r.id)), firstRules.map((r) => Number(r.id)), 're-apply reuses the same rule rows');
});

test('(g) owner-statement PDF snapshot: same totals as the live page; worker link has no PDF', async () => {
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Oak Place' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const unit = (await pm.readProperty(scope, rental.id)).units[0];
  const resident = await createContactTx(scope, { name: 'Jordan Resident', email: 'jordan@example.org' });
  const lease = await createLease(scope, { unit_id: unit.id, tenant_contact_id: resident.id, start_on: '2026-01-01', rent: '1250' });
  await activateLease(scope, { lease_id: lease.id });
  const { links: issued } = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  const finPath = issued.owner_financial.path;
  const workerPath = issued.worker.path;

  const c1 = await addCharge(scope, { lease_id: lease.id, kind: 'fee', amount: '100', due_on: '2026-11-01', memo: 'Application fee' });
  await postCharge(scope, { charge_id: c1.id, today: '2026-11-01' });
  const c2 = await addCharge(scope, { lease_id: lease.id, kind: 'fee', amount: '200', due_on: '2026-12-01', memo: 'Parking fee' });
  await postCharge(scope, { charge_id: c2.id, today: '2026-12-01' });
  await recordChargePayment(scope, { charge_id: c1.id, amount: '40', method: 'check', received_on: '2026-12-05', request_key: randomUUID() });

  // The live page offers the snapshot and shows $260.00 outstanding.
  const page = await anon.get(`${finPath}?as_of=2026-12-31`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.ok(page.body.includes('$260.00'), 'live page total $260.00');
  assert.ok(page.body.includes(`${finPath}/pdf`), 'owner page links the PDF snapshot');

  // The PDF document is built from the same view model: totals match the page exactly.
  const view = (await anon.get(`${finPath}?format=json&as_of=2026-12-31`)).json();
  const doc = links.buildOwnerStatementPdfDoc(view, '2026-12-31T00:00:00.000Z');
  const kpi = Object.fromEntries(doc.sections[0].kpis.map((k) => [k.label, k.value]));
  assert.equal(kpi['Total outstanding'], '$260.00');
  assert.equal(kpi['30 days'], '$200.00');
  assert.equal(kpi['60 days'], '$60.00');
  assert.equal(doc.sections[0].tables[0].rows.length, view.tenant_receivables.lines.length, 'PDF rows == page lines');
  assert.equal(doc.sections[1].tables[0].rows.at(-1).amount, '$40.00', 'statement closing balance matches collected $40');

  // The HTTP route serves a real PDF through the shipped engine.
  const pdf = await anon.get(`${finPath}/pdf?as_of=2026-12-31`);
  assert.equal(pdf.statusCode, 200, String(pdf.body).slice(0, 200));
  assert.match(pdf.headers['content-type'] || '', /application\/pdf/);
  const buf = Buffer.from(pdf.body, 'latin1');
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const loaded = await PDFDocument.load(buf, { updateMetadata: false });
  assert.ok(loaded.getPageCount() >= 1);
  assert.equal(doc.title, 'Owner statement', 'snapshot document title (metadata title is not carried through inject)');

  // The worker link gets NO pdf: no route, and its page offers no download.
  const wpdf = await anon.get(`${workerPath}/pdf`);
  assert.equal(wpdf.statusCode, 404, `worker pdf must 404, got ${wpdf.statusCode}`);
  const whtml = (await anon.get(workerPath)).body;
  assert.ok(!whtml.includes('Download PDF'), 'worker page offers no PDF download');
  assert.ok(!whtml.includes('$'), 'worker page still carries no currency');
});

test('(h) LIVE-CONDITION regression: zero charges/statements property still shows the PDF link and serves the PDF', async () => {
  // Reproduces the 2026-12-20 live spot-check failure condition exactly: an
  // owner-financial link for a property with NO lease, NO charges and NO
  // statements (every total $0.00). A $0.00 statement is still a statement:
  // the page must offer the snapshot and the route must serve a real PDF.
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Zero Balance House' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const { links: issued } = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });
  const finPath = issued.owner_financial.path;

  const page = await anon.get(finPath);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.ok(page.body.includes('$0.00'), 'zero-data page shows $0.00 totals');
  assert.ok(page.body.includes('Nothing outstanding.'), 'zero-data page shows the empty state');
  assert.ok(page.body.includes('Download PDF statement'), 'zero-data page still offers the PDF snapshot link');
  assert.ok(page.body.includes(`${finPath}/pdf`), 'zero-data page links the PDF route');

  const pdf = await anon.get(`${finPath}/pdf`);
  assert.equal(pdf.statusCode, 200, String(pdf.body).slice(0, 200));
  assert.match(pdf.headers['content-type'] || '', /application\/pdf/);
  const buf = Buffer.from(pdf.body, 'latin1');
  assert.equal(buf.subarray(0, 5).toString(), '%PDF-');
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const loaded = await PDFDocument.load(buf, { updateMetadata: false });
  assert.ok(loaded.getPageCount() >= 1, 'zero-data PDF has at least one page');

  const view = (await anon.get(`${finPath}?format=json`)).json();
  const doc = links.buildOwnerStatementPdfDoc(view, '2026-12-31T00:00:00.000Z');
  const kpi = Object.fromEntries(doc.sections[0].kpis.map((k) => [k.label, k.value]));
  assert.equal(kpi['Total outstanding'], '$0.00', 'zero-data PDF total is $0.00, matching the page');
});

test('(i) DONE-property link issuing: second contact gets a link, first link untouched, same-contact re-issue replaces (never duplicates)', async () => {
  // The Links step is an action, not a one-time checkbox: after onboarding completes,
  // staff must still be able to issue a link to ANOTHER contact, and re-issuing for
  // the SAME contact must replace that contact's earlier link (mint revokes the prior
  // row for property+kind+contact first) - exactly one live link per contact+kind.
  const { scope, owner, worker, staff, anon } = await home();
  const rental = await makeProperty(scope, { name: 'Two Owners House' });
  await pm.addOwner(scope, { property_id: rental.id, contact_id: owner.id, pct: '100' });
  const { links: first } = await runOnboarding(staff, scope, rental.id, { templateKey: 'rental_residential', ownerId: owner.id, workerId: worker.id });

  // The done property's onboarding page must still OFFER the issue form - that form
  // is the only UI path to the step POSTs below. On the pre-fix tree formFor()
  // suppressed every done step's form, so this page showed only the revoke form
  // and the second issuing could never be driven from the UI at all.
  const stepper = await staff.get(`/pm/facility/onboarding?project=${scope.projectId}&property=${rental.id}`);
  assert.equal(stepper.statusCode, 200, stepper.body);
  assert.ok(stepper.body.includes('name="step" value="links"'), 'done property still renders the link issue form');
  assert.ok(stepper.body.includes('name="owner_contact_id"'), 'issue form still takes an owner contact id');

  const owner2 = await createContactTx(scope, { name: 'Second Owner', email: 'second@example.org' });
  const postLinks = async (ownerId) => {
    const r = await staff.post('/api/pm/facility/onboarding/step', { project_id: scope.projectId, property_id: rental.id, step: 'links', owner_contact_id: ownerId, worker_contact_id: worker.id });
    assert.equal(r.statusCode, 200, `links step (owner ${ownerId}): ${r.body}`);
    return r.json().links;
  };

  // Issue to a SECOND owner on the already-done property: succeeds, and the first
  // owner's link keeps working (a different contact's mint never touches it).
  const second = await postLinks(owner2.id);
  assert.notEqual(second.owner_financial.token, first.owner_financial.token, 'second owner gets a distinct token');
  assert.equal((await anon.get(first.owner_financial.path)).statusCode, 200, 'first owner link still live after second owner is issued');
  assert.equal((await anon.get(second.owner_financial.path)).statusCode, 200, 'second owner link works');
  // The worker was re-minted by the second call (same contact): old token is off,
  // new token works - replaced, not duplicated.
  assert.equal((await anon.get(first.worker.path)).statusCode, 404, 'worker earlier link replaced by the re-issue');
  assert.equal((await anon.get(second.worker.path)).statusCode, 200, 'worker current link works');

  // Re-issue for the FIRST owner again: replaces their original link, leaves the
  // second owner's link live.
  const third = await postLinks(owner.id);
  assert.equal((await anon.get(first.owner_financial.path)).statusCode, 404, 'first owner original link replaced on re-issue');
  assert.equal((await anon.get(third.owner_financial.path)).statusCode, 200, 'first owner replacement link works');
  assert.equal((await anon.get(second.owner_financial.path)).statusCode, 200, 'second owner link unaffected by first owner re-issue');

  // Exactly one live link per (property, kind, contact); two live owner links total.
  const live = await q('SELECT kind, contact_id, COUNT(*) AS n FROM pm_facility_links WHERE workspace_id=? AND project_id=? AND property_id=? AND revoked_at IS NULL GROUP BY kind, contact_id ORDER BY kind, contact_id', [scope.workspaceId, scope.projectId, rental.id]);
  assert.equal(live.length, 3, `expected 3 live (kind, contact) pairs, got ${JSON.stringify(live)}`);
  assert.ok(live.every((r) => Number(r.n) === 1), 'no contact+kind ever holds two live links');
});
