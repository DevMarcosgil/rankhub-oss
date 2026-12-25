// test/ros.store-adapter.db.test.js - ROS v11 + Waves 1-5 store adapter.
// Proves the merged store adapter reads and writes the app's real
// tables through existing stores (field/store, crm/store, crm/payments,
// books/charts, pm/approvals, crm/messaging, field/project-branding) plus
// additive Migration 737 tables (ros_job_change_requests,
// ros_service_followups). Gate note 2026-12-12: Gemini's duplicate service
// tables (its migration 737, renumbered 740 at the gate) were superseded by
// Codex's 737 tables and the migration was dropped before merge.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const fieldStore = await import('../src/field/store.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const { createRosStoreAdapter } = await import('../src/ros/ros-store-adapter.js');

before(async () => { assert.ok(ok, 'test database must be available'); await resetTables(); });
after(async () => { await closePool(); });

let setupSeq = 0;
async function setup() {
  setupSeq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `ros${setupSeq}@example.com`, password: 'longenough123', workspaceName: `ROS Adapter WS ${setupSeq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Adapter Biz', 'ros-adapter.example']);
  const scope = { workspaceId, projectId: p.insertId, userId, role: 'owner' };
  const store = createRosStoreAdapter(scope);
  await store.seedDefaultBooks({ projectId: scope.projectId });
  return { scope, store, userId, workspaceId, projectId: p.insertId };
}

async function seedJob(t, over = {}) {
  return fieldStore.createJobTx(t.scope, {
    customer_name: 'Casey Customer', customer_phone: '859-555-0100',
    address: '12 Main St, Richmond, KY', description: 'Roof repair',
    price: '1000.00', status: 'Needs Bid', ...over,
  });
}

async function seedIssuedInvoice(t, job) {
  const contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [t.workspaceId, t.projectId]);
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: contact.id, title: 'Roof repair invoice', due_date: '2030-01-01', field_job_id: job?.id });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Repair work', quantity: '1', unit_price: '500.00' });
  await pay.finalize(t.scope, { document_id: d.id });
  return d.id;
}

test('adapter provides the complete merged ROS store surface', async () => {
  const t = await setup();
  const implemented = ['getTodayData', 'getJobDetail', 'listJobs', 'getScheduleData', 'listScheduleEvents', 'getCustomersData',
    'getCallsData', 'getCaptureData', 'getMoneyData', 'listPayments', 'getGrowData', 'getAskData', 'getSettingsData',
    'getPortalJobData', 'getJobPhotoReportData', 'getPmPropertiesData', 'getFollowUpJobsData', 'getTaxPackData',
    'getCompletionData', 'get1099Data', 'listOwnerApprovals', 'listTimecardEntries', 'listEquipment',
    'setJobStarred', 'addJobNote', 'advanceJobStage', 'assignJobSchedule', 'createCustomer', 'createQuickLead',
    'createQuickWorkOrder', 'convertCallToJob', 'attachDraftToJob', 'recordPayment', 'startJobInvoice', 'logManualCall',
    'seedDefaultBooks', 'renameBusiness', 'setChecklistItem', 'createExpense', 'logMileage', 'applyWeatherDelay',
    'recordSubPayout', 'addMaterialLine', 'recordClockEvent', 'approvalReview', 'createEquipment',
    'getCompanyProfile', 'saveCompanyProfile',
    'createChangeOrder', 'listChangeOrders', 'updateChangeOrderStatus', 'createRecurringPlan', 'listRecurringPlans',
    'createMaintenanceReminder', 'listMaintenanceReminders', 'getServiceJob', 'listServiceCustomers',
    'customerRows', 'conversationData', 'pipelineData', 'estimateRows', 'approvalRows', 'yearReport', 'receiptsForDay'];
  for (const m of implemented) assert.equal(typeof t.store[m], 'function', `missing store.${m}`);
});

test('getTodayData assembles project, jobs, invoices, calls, drafts and appointments from real tables', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const invoiceId = await seedIssuedInvoice(t, job);
  await t.store.logManualCall({ project: t.projectId, caller_name: 'Casey Customer', phone: '859-555-0100', direction: 'inbound', outcome: 'answered', notes: 'Called about the roof' });
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, storage_path, upload_status, caption) VALUES (?,?,NULL,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'cdd02398-1e47-4cf8-92f6-9b61e501af45', 'photo', 'before', 'test/draft.jpg', 'stored', 'Loose shingles']);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  await t.store.assignJobSchedule({ job_id: job.id, project: t.projectId, date: today, start_time: '09:00', end_time: '11:00', crew_note: 'Bring ladder' });

  const data = await t.store.getTodayData({ projectId: t.projectId });
  assert.equal(data.project.name, 'Adapter Biz');
  const j = data.jobs.find((x) => Number(x.id) === Number(job.id));
  assert.ok(j, 'seeded job present');
  assert.equal(j.stage, 'needs_bid');
  assert.equal(j.amount_cents, 100000);
  assert.equal(j.customer_name, 'Casey Customer');
  const inv = data.invoices.find((x) => Number(x.id) === Number(invoiceId));
  assert.ok(inv, 'issued invoice present');
  assert.equal(inv.balance_cents, 50000);
  assert.equal(data.calls.length, 1);
  assert.equal(data.unattachedDrafts.length, 1);
  assert.equal(data.unattachedDrafts[0].label, 'Loose shingles');
  assert.equal(data.appointments.length, 1);
  assert.equal(data.appointments[0].date, today);
});

test('getJobDetail returns job, customer, documents, photos and notes; star + note writes land', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const invoiceId = await seedIssuedInvoice(t, job);
  await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, storage_path, upload_status, caption) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, job.id, '99a2c305-e80b-4a96-82d1-c6c24569e50e', 'photo', 'after', 'test/after.jpg', 'stored', 'Finished']);
  await t.store.addJobNote({ job_id: job.id, project: t.projectId, body: 'Customer wants Saturday work' });
  await t.store.setJobStarred({ job_id: job.id, project: t.projectId, starred: true });

  const d = await t.store.getJobDetail({ jobId: job.id, projectId: t.projectId });
  assert.equal(d.job.job_code, job.job_code);
  assert.equal(d.job.starred, true);
  assert.equal(d.customer.name, 'Casey Customer');
  assert.equal(d.invoices.length, 1);
  assert.equal(Number(d.invoices[0].id), Number(invoiceId));
  assert.equal(d.photos.length, 1);
  assert.equal(d.photos[0].phase, 'after');
  assert.ok(d.notes.some((n) => n.body.includes('Saturday')), 'note written through field_log shows in detail');
  const logRow = await one("SELECT * FROM field_log WHERE job_id=? AND kind='note'", [job.id]);
  assert.ok(logRow, 'note persisted in field_log');
});

test('recordPayment posts through crm payments and the balance drops; listPayments maps ach back to bank_transfer', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const invoiceId = await seedIssuedInvoice(t, job);
  const out = await t.store.recordPayment({ invoice_id: invoiceId, project: t.projectId, amount_cents: 20000, method: 'bank_transfer', note: 'Deposit' });
  assert.equal(out.status, 'partial');
  assert.equal(out.paid_cents, 20000);
  const payments = await t.store.listPayments({ projectId: t.projectId });
  assert.equal(payments.length, 1);
  assert.equal(payments[0].amount_cents, 20000);
  assert.equal(payments[0].method, 'bank_transfer');
  const money = await t.store.getMoneyData({ projectId: t.projectId });
  const inv = money.invoices.find((x) => Number(x.id) === Number(invoiceId));
  assert.equal(inv.balance_cents, 30000);
  assert.equal(money.hasAccounts, true, 'books seeded in setup');
});

test('advanceJobStage moves the board status through field/store moveJob', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const moved = await t.store.advanceJobStage({ jobId: job.id, projectId: t.projectId, nextStage: 'bid_submitted' });
  assert.equal(moved.stage, 'bid_submitted');
  const row = await one('SELECT status FROM field_jobs WHERE id=?', [job.id]);
  assert.equal(row.status, 'Bid Submitted');
  const follow = await t.store.getFollowUpJobsData({ projectId: t.projectId });
  assert.equal(follow.companyName, 'Adapter Biz');
  assert.ok(follow.jobs.some((j) => Number(j.id) === Number(job.id)));
});

test('quick lead, customer create, and call-to-job conversion create real rows', async () => {
  const t = await setup();
  const customer = await t.store.createCustomer({ project: t.projectId, name: 'New Person', phone: '859-555-0111', email: 'new@example.com', address: '1 Oak St', notes: '' });
  assert.ok(customer.id > 0);
  assert.equal(customer.name, 'New Person');

  const lead = await t.store.createQuickLead({ project: t.projectId, customer_name: 'Lead Larry', phone: '859-555-0122', address: '2 Pine St', title: 'Gutter install', stage: 'needs_bid', source: 'truck_side' });
  assert.ok(lead.id > 0);
  assert.equal(lead.stage, 'needs_bid');

  const call = await t.store.logManualCall({ project: t.projectId, caller_name: 'Caller Carol', phone: '859-555-0133', direction: 'inbound', outcome: 'missed', notes: 'No answer' });
  assert.ok(call.id > 0);
  const job = await t.store.convertCallToJob({ call_id: call.id, project: t.projectId, title: 'Leak check', customer_name: 'Caller Carol', phone: '859-555-0133', address: '3 Elm St', stage: 'needs_bid' });
  assert.ok(job.id > 0);

  const calls = await t.store.getCallsData({ projectId: t.projectId });
  assert.equal(calls.calls.length, 1);
  assert.equal(calls.calls[0].outcome, 'missed');
  const customers = await t.store.getCustomersData({ projectId: t.projectId });
  assert.ok(customers.contacts.some((c) => c.name === 'New Person'));
  const ask = await t.store.getAskData({ projectId: t.projectId });
  assert.ok(ask.jobs.length >= 2 && ask.contacts.length >= 2);
});

test('attachDraftToJob attaches an unattached photo once and refuses a second attach', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const r = await q('INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, kind, stage, storage_path, upload_status, caption) VALUES (?,?,NULL,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, '0dcbd4fb-70ef-499f-a528-7d2cd3e51cf0', 'photo', 'during', 'test/d2.jpg', 'stored', 'Work in progress']);
  await t.store.attachDraftToJob({ draft_id: r.insertId, job_id: job.id, project: t.projectId });
  const photo = await one('SELECT job_id FROM field_photos WHERE id=?', [r.insertId]);
  assert.equal(Number(photo.job_id), Number(job.id));
  await assert.rejects(() => t.store.attachDraftToJob({ draft_id: r.insertId, job_id: job.id, project: t.projectId }), /already attached/);
  const capture = await t.store.getCaptureData({ projectId: t.projectId });
  assert.equal(capture.drafts.length, 0);
  assert.equal(capture.recentPhotos.length, 1);
});

test('schedule reads, weather delay, checklist, completion and unsupported approvals', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  await t.store.assignJobSchedule({ job_id: job.id, project: t.projectId, date: today, start_time: '08:00', end_time: '10:00', crew_note: '' });
  let events = await t.store.listScheduleEvents({ projectId: t.projectId });
  assert.equal(events.length, 1);
  assert.equal(events[0].date, today);
  const delayed = await t.store.applyWeatherDelay({ project: t.projectId, from_date: today, to_date: tomorrow, reason: 'rain' });
  assert.equal(delayed.moved_events, 1);
  events = await t.store.listScheduleEvents({ projectId: t.projectId });
  assert.equal(events[0].date, tomorrow);
  const sched = await t.store.getScheduleData({ projectId: t.projectId });
  assert.equal(sched.events.length, 1);

  const cl = await q('INSERT INTO field_checklists (workspace_id, project_id, job_id, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, job.id, 'Closeout']);
  const item = await q('INSERT INTO field_checklist_items (checklist_id, position, text, done) VALUES (?,1,?,0)', [cl.insertId, 'Final walkthrough']);
  await t.store.setChecklistItem({ job_id: job.id, project: t.projectId, item_id: item.insertId, done: true });
  const completion = await t.store.getCompletionData(t.projectId, job.id);
  assert.ok(completion.completedItems.some((i) => i.text === 'Final walkthrough' && i.done));

  await assert.rejects(t.store.approvalReview({ project: t.projectId, entity_type: 'job', entity_id: job.id }), { statusCode: 409 });
});

test('money writes: expense, mileage, sub payout, material line, tax pack and 1099 reads', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const invoiceId = await seedIssuedInvoice(t, job);
  await t.store.recordPayment({ invoice_id: invoiceId, project: t.projectId, amount_cents: 50000, method: 'cash', note: 'Paid in full' });

  const expense = await t.store.createExpense({ project: t.projectId, job_id: job.id, category: 'materials', vendor: 'ABC Supply', amount_cents: 12500, note: 'Shingles' });
  assert.ok(expense.id > 0);
  const cost = await one('SELECT materials_cents FROM field_costs WHERE id=?', [expense.id]);
  assert.equal(Number(cost.materials_cents), 12500);

  const miles = await t.store.logMileage({ project: t.projectId, job_id: job.id, miles: 42.5, from_place: 'Shop', to_place: 'Site', note: 'Delivery run' });
  assert.ok(miles.id > 0);

  const vendor = await q('INSERT INTO books_vendors (workspace_id, project_id, name, track_1099) VALUES (?,?,?,1)', [t.workspaceId, t.projectId, 'Sub Sam']);
  const payout = await t.store.recordSubPayout({ project: t.projectId, vendor_id: vendor.insertId, job_id: job.id, amount_cents: 70000, method: 'check', note: 'Install labor' });
  assert.ok(payout.id > 0);
  const data1099 = await t.store.get1099Data({ projectId: t.projectId });
  assert.equal(data1099.vendors.length, 1);
  assert.equal(data1099.payouts.length, 1);
  assert.equal(data1099.payouts[0].amount_cents, 70000);

  const line = await t.store.addMaterialLine({ project: t.projectId, job_id: job.id, item: 'Underlayment', qty: 3, unit: 'roll', supplier: 'ABC Supply', ordered: false });
  assert.ok(line.id > 0 && line.order_id > 0);
  const lineRow = await one('SELECT name, qty FROM field_material_order_lines WHERE id=?', [line.id]);
  assert.equal(lineRow.name, 'Underlayment');
  assert.equal(Number(lineRow.qty), 3);

  const year = new Date().getFullYear();
  const tax = await t.store.getTaxPackData(t.projectId, year);
  assert.equal(tax.companyName, 'Adapter Biz');
  assert.equal(tax.subPayouts.length, 1);
  assert.equal(tax.expenses.some(e => e.amount_cents === 70000), false, 'one vendor payout cannot count twice');
  assert.ok(tax.paidInvoices.some((i) => i.amount_cents === 50000), 'paid invoice feeds the tax pack');
  assert.ok(tax.mileageLogs.some((m) => m.miles === 42.5), 'mileage feeds the tax pack');
  assert.equal(tax.mileageRateCents, null, 'no invented IRS rate');
});

test('ROS clocks the linked project worker, prevents duplicate shifts and respects roster visibility', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const crew = createRosStoreAdapter({ ...t.scope, canManageTeam: false });
  const manager = createRosStoreAdapter({ ...t.scope, canManageTeam: true });
  const input = { project: t.projectId, job_id: job.id, action: 'clock_in', timestamp: new Date().toISOString(), note: 'Roof prep' };
  const sibling = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second.example']);
  await fieldStore.createWorker({ ...t.scope, projectId: sibling.insertId }, { name: 'Taylor', user_id: t.userId });
  await assert.rejects(crew.recordClockEvent(input), { statusCode: 409 });
  const other = await fieldStore.createWorker(t.scope, { name: 'Owner' });
  const linked = await fieldStore.createWorker(t.scope, { name: 'Taylor', user_id: t.userId });
  const start = await crew.recordClockEvent(input);
  const row = await one('SELECT worker_id, created_by FROM field_time_entries WHERE workspace_id=? AND project_id=? AND id=?',
    [t.workspaceId, t.projectId, start.id]);
  assert.equal(row.worker_id, linked.id);
  assert.equal(row.created_by, t.userId);
  await assert.rejects(crew.recordClockEvent(input), { statusCode: 409 });
  const second = await manager.recordClockEvent({ ...input, worker_name: 'Owner' });
  assert.equal(second.worker_id, other.id);
  assert.deepEqual((await crew.listTimecardEntries(input)).map(e => e.worker_name), ['Taylor']);
  assert.deepEqual((await manager.listTimecardEntries(input)).map(e => e.worker_name).sort(), ['Owner', 'Taylor']);
  const stop = await crew.recordClockEvent({ ...input, action: 'clock_out', note: '' });
  assert.equal(stop.id, start.id);
  assert.equal((await crew.listTimecardEntries(input))[0].note, 'Roof prep');
  await assert.rejects(crew.recordClockEvent({ ...input, action: 'clock_out' }), { statusCode: 409 });
  await assert.rejects(manager.recordClockEvent({ ...input, worker_name: 'Missing' }), { statusCode: 409 });
  await fieldStore.createWorker(t.scope, { name: 'Taylor', user_id: t.userId });
  await assert.rejects(crew.recordClockEvent(input), { statusCode: 409 });
  await assert.rejects(manager.recordClockEvent({ ...input, worker_name: 'Taylor' }), { statusCode: 409 });
});

test('timecards, equipment, PM work order, portal, photo report, approvals, settings', async () => {
  const t = await setup();
  const job = await seedJob(t);

  await fieldStore.createWorker(t.scope, { name: 'Crew Carl', user_id: t.userId });
  const clockIn = await t.store.recordClockEvent({ project: t.projectId, job_id: job.id, action: 'in', worker_name: 'Crew Carl', timestamp: '2026-12-11T08:00:00', note: '' });
  assert.ok(clockIn.id > 0);
  await t.store.recordClockEvent({ project: t.projectId, job_id: job.id, action: 'out', worker_name: 'Crew Carl', timestamp: '2026-12-11T12:00:00', note: '' });
  const entries = await t.store.listTimecardEntries({ projectId: t.projectId });
  assert.equal(entries.length, 1);
  assert.ok(entries[0].clock_out, 'clock-out recorded');
  assert.equal(entries[0].worker_name, 'Crew Carl');

  const equip = await t.store.createEquipment({ project: t.projectId, name: 'Extension ladder 28ft', kind: 'ladder', assigned_to: 'Truck 1', next_service_date: null, note: 'Bought 2026' });
  assert.ok(equip.id > 0);
  const equipment = await t.store.listEquipment({ projectId: t.projectId });
  assert.equal(equipment.length, 1);
  assert.equal(equipment[0].kind, 'ladder');
  assert.equal(equipment[0].assigned_to, 'Truck 1');

  const prop = await q('INSERT INTO pm_properties (workspace_id, project_id, name, address_line1, city, state, postal) VALUES (?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'Maple Court Apts', '44 Maple Ct', 'Lexington', 'KY', '40502']);
  await q('INSERT INTO pm_units (workspace_id, project_id, property_id, label, qr_token) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, prop.insertId, '4B', 'rosadaptertesttoken000000000004b']);
  const ownerContact = await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [t.workspaceId, t.projectId]);
  await q('INSERT INTO pm_ownerships(workspace_id,project_id,property_id,contact_id,pct_bp,from_on) VALUES (?,?,?,?,10000,CURDATE())',
    [t.workspaceId,t.projectId,prop.insertId,ownerContact.id]);
  const wo = await t.store.createQuickWorkOrder({ project: t.projectId, property_id: prop.insertId, unit_label: '4B', title: 'Leaky faucet', priority: 'high', notes: 'Tenant reported drip' });
  assert.ok(wo.id > 0);
  assert.equal(wo.property_id, Number(prop.insertId));
  assert.ok(wo.unit_id > 0);
  assert.ok(wo.job_id > 0 && wo.request_id > 0);
  assert.equal(wo.priority,'urgent');
  const pm = await t.store.getPmPropertiesData({ projectId: t.projectId });
  assert.equal(pm.properties.length, 1);
  assert.equal(pm.units.length, 1);

  await q('INSERT INTO pm_owner_approvals (workspace_id, project_id, work_order_id, property_id, owner_contact_id, amount_cents, status) VALUES (?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, wo.id, prop.insertId, ownerContact.id, 45000, 'pending']);
  const approvals = await t.store.listOwnerApprovals({ projectId: t.projectId });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].amount_cents, 45000);

  const portal = await t.store.getPortalJobData({ jobId: job.id, projectId: t.projectId });
  assert.equal(portal.job.job_code, job.job_code);
  assert.equal(portal.customer.name, 'Casey Customer');
  const report = await t.store.getJobPhotoReportData({ jobId: job.id, projectId: t.projectId });
  assert.equal(report.job.id, Number(job.id));
  assert.deepEqual(report.photos, []);

  await t.store.renameBusiness({ project: t.projectId, name: 'Adapter Biz Renamed' });
  const settings = await t.store.getSettingsData({ projectId: t.projectId });
  assert.equal(settings.project.name, 'Adapter Biz Renamed');
  assert.equal(settings.projects.length, 1);

  const again = await t.store.seedDefaultBooks({ projectId: t.projectId });
  assert.equal(again.created, 0, 'books seed is idempotent');
});

test('listJobs returns the project job rows in jobShape for the native Jobs list page', async () => {
  const t = await setup();
  const a = await seedJob(t);
  const b = await seedJob(t, { customer_name: 'Second Customer', status: 'In Progress' });
  const jobs = await t.store.listJobs({ projectId: t.projectId });
  assert.equal(jobs.length, 2);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  assert.equal(byId.get(Number(a.id)).customer_name, 'Casey Customer');
  assert.equal(byId.get(Number(a.id)).stage, 'needs_bid');
  assert.equal(byId.get(Number(b.id)).stage, 'in_progress');
  assert.equal(byId.get(Number(a.id)).amount_cents, 100000);
  const t2 = await setup();
  await seedJob(t2);
  const again = await t.store.listJobs({ projectId: t.projectId });
  assert.equal(again.length, 2);
});

test('photo shapes carry a servable original URL for the native Capture gallery', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const ins = await q(
    'INSERT INTO field_photos (workspace_id, project_id, job_id, caption, stage, mime, client_uuid) VALUES (?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, job.id, 'Front elevation', 'before', 'image/jpeg', '11111111-2222-3333-4444-555555555555']);
  const detail = await t.store.getJobDetail({ jobId: job.id, projectId: t.projectId });
  assert.equal(detail.photos.length, 1);
  assert.equal(detail.photos[0].url, `/api/v1/field/photos/${ins.insertId}/original`);
  // thumb_url must be the /thumb route (JPEG bytes). It pointed at /original
  // until 2026-12-12 — /original redirects Drive-backed photos to the Drive
  // viewer page, which an <img> cannot decode (live check: Fortner photos
  // rendered blank in the ROS photo tile while Classic showed them fine).
  assert.equal(detail.photos[0].thumb_url, `/api/v1/field/photos/${ins.insertId}/thumb`);
  const cap = await t.store.getCaptureData({ projectId: t.projectId });
  assert.equal(cap.recentPhotos.length, 1);
  assert.equal(cap.recentPhotos[0].url, `/api/v1/field/photos/${ins.insertId}/original`);
});

test('ROS service records reopen with real IDs, exact amounts, no duplicate retries or automatic billing', async () => {
  const t = await setup();
  const job = await seedJob(t);
  const project = t.projectId;
  const customer_id = Number(job.contact_id);
  const job_id = Number(job.id);
  const change = { project, job_id, description: 'Replace decking', reason: 'Water damage', amount_cents: 12345, request_id: '84b9b2ec-d255-493a-819f-2cd231e041c0' };
  const plan = { project, customer_id, title: 'Clean gutters', cadence: 'quarterly', next_due_date: '2028-02-29', price_cents: 5501, request_id: '85b9b2ec-d255-493a-819f-2cd231e041c1' };
  const reminder = { project, customer_id, job_id, topic: 'Inspect repair', interval_months: 6 };
  const [first, retry] = await Promise.all([t.store.createChangeOrder(change), t.store.createChangeOrder(change)]);
  assert.ok(first.id > 0);
  assert.equal(first.id, retry.id);
  await assert.rejects(t.store.createChangeOrder({ ...change, amount_cents: 999 }), { statusCode: 409 });
  const p = await t.store.createRecurringPlan(plan);
  assert.equal((await t.store.createRecurringPlan(plan)).id, p.id);
  const r = await t.store.createMaintenanceReminder(reminder);
  const store = createRosStoreAdapter(t.scope);
  const orders = await store.listChangeOrders({ project, job_id });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].id, first.id);
  assert.equal(orders[0].status, 'pending_approval');
  assert.equal(orders[0].amount_cents, 12345);
  const [saved] = await store.listRecurringPlans({ project });
  assert.equal(saved.id, p.id);
  assert.equal(saved.next_due_date, '2028-02-29');
  assert.equal(saved.price_cents, 5501);
  assert.equal(saved.customer_name, 'Casey Customer');
  const [actual] = await store.listMaintenanceReminders({ project });
  assert.equal(actual.id, r.id);
  assert.equal(actual.topic, reminder.topic);
  assert.equal(actual.due_date, (await one("SELECT DATE_FORMAT(DATE_ADD(CURDATE(), INTERVAL 6 MONTH), '%Y-%m-%d') AS target")).target);
  assert.equal((await store.getJobDetail({ project, job_id })).job.amount_cents, 100000);
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_documents WHERE workspace_id=? AND project_id=?', [t.workspaceId, project])).n, 0);
  const restricted = createRosStoreAdapter({ ...t.scope, canMoney: false, canEditMoney: false });
  assert.equal((await restricted.listRecurringPlans({ project }))[0].price_cents, null);
  await assert.rejects(restricted.createRecurringPlan(plan), { statusCode: 403 });
  await assert.rejects(restricted.listChangeOrders({ project, job_id }), { statusCode: 403 });
});

test('ROS rejects cross-project and mismatched job/customer saves, including a sibling project', async () => {
  const a = await setup(), b = await setup();
  const j = await seedJob(a), other = await seedJob(b);
  const project = a.projectId;
  const wrong = await seedJob(a, { customer_name: 'Someone Else', customer_phone: '859-555-0101' });
  const reminder = { project, customer_id: j.contact_id, interval_months: 12, topic: 'Check flashing' };
  await assert.rejects(a.store.createMaintenanceReminder({ ...reminder, job_id: wrong.id }), { statusCode: 404 });
  await assert.rejects(a.store.createMaintenanceReminder({ ...reminder, customer_id: other.contact_id }), { statusCode: 404 });
  await assert.rejects(a.store.createChangeOrder({ project, job_id: other.id, description: 'Wrong job', amount_cents: 2500 }), { statusCode: 404 });
  const sibling = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Sibling', 'sibling.example']);
  const s = { ...a.scope, projectId: sibling.insertId };
  const siblingStore = createRosStoreAdapter(s);
  await assert.rejects(siblingStore.createMaintenanceReminder({ ...reminder, project: s.projectId }), { statusCode: 404 });
  await a.store.createMaintenanceReminder(reminder);
  assert.deepEqual(await siblingStore.listMaintenanceReminders({ project: s.projectId }), []);
  assert.deepEqual(await b.store.listMaintenanceReminders({ project: b.projectId }), []);
  await assert.rejects(a.store.listMaintenanceReminders({ project: s.projectId }), { statusCode: 404 });
});

test('crew can reopen jobs without seeing job value, invoices or proposals', async () => {
  const t = await setup();
  const job = await seedJob(t);
  await seedIssuedInvoice(t, job);
  const crew = createRosStoreAdapter({ ...t.scope, canMoney: false });
  const list = await crew.listJobs({ projectId: t.projectId });
  assert.equal(list[0].amount_cents, null);
  const detail = await crew.getJobDetail({ projectId: t.projectId, jobId: job.id });
  assert.equal(detail.job.total_cents, null);
  assert.deepEqual(detail.invoices, []);
  assert.deepEqual(detail.proposals, []);
});

test('merged service records + company profile: change orders, recurring plans, maintenance reminders, and per-project branding persist cleanly', async () => {
  const t = await setup();
  const tOther = await setup();
  const job = await seedJob(t);
  const contact = await one('SELECT * FROM crm_contacts WHERE workspace_id=? AND project_id=? LIMIT 1', [t.workspaceId, t.projectId]);

  const co = await t.store.createChangeOrder({
    project: t.projectId,
    job_id: job.id,
    description: 'Replace 4 sheets rotted decking',
    reason: 'Hidden moisture under valley',
    amount_cents: 38000,
    status: 'pending_approval',
  });
  assert.ok(co.id > 0);
  assert.equal(co.amount_cents, 38000);
  await t.store.updateChangeOrderStatus({ project: t.projectId, job_id: job.id, change_order_id: co.id, status: 'approved' });
  const cos = await t.store.listChangeOrders({ projectId: t.projectId, jobId: job.id });
  assert.equal(cos.length, 1);
  assert.equal(cos[0].status, 'approved');
  assert.equal(cos[0].amount_cents, 38000);

  const plan = await t.store.createRecurringPlan({
    project: t.projectId,
    customer_id: contact.id,
    title: 'Fall Gutter & Roof Checkup',
    cadence: 'annual',
    next_due_date: '2026-12-01',
    price_cents: 19500,
    active: true,
  });
  assert.ok(plan.id > 0);
  const plans = await t.store.listRecurringPlans({ projectId: t.projectId });
  assert.equal(plans.length, 1);
  assert.equal(plans[0].customer_name, 'Casey Customer');
  assert.equal(plans[0].next_due_date, '2026-12-01');
  assert.equal(plans[0].price_cents, 19500);
  assert.deepEqual(await tOther.store.listRecurringPlans({ projectId: tOther.projectId }), []);

  const rem = await t.store.createMaintenanceReminder({
    project: t.projectId,
    customer_id: contact.id,
    job_id: job.id,
    interval_months: 12,
    topic: 'annual roof & gutter check',
  });
  assert.ok(rem.id > 0);
  const rems = await t.store.listMaintenanceReminders({ projectId: t.projectId });
  assert.equal(rems.length, 1);
  assert.equal(rems[0].interval_months, 12);
  assert.match(rems[0].remind_on, /^\d{4}-\d{2}-\d{2}$/);

  const savedProfile = await t.store.saveCompanyProfile({
    project: t.projectId,
    company_name: 'Bluegrass Test Services LLC',
    phone: '859-555-0122',
    email: 'office@bluegrasstest.example',
    address: '100 Main St, Irvine, KY',
    brand_key: 'crr',
    logo_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  });
  assert.equal(savedProfile.company_name, 'Bluegrass Test Services LLC');
  assert.equal(savedProfile.phone, '859-555-0122');
  assert.equal(savedProfile.brand_key, 'crr');
  assert.equal(savedProfile.has_logo, true);

  const otherProfile = await tOther.store.getCompanyProfile({ projectId: tOther.projectId });
  assert.equal(otherProfile.phone, '', 'no cross-project branding bleed');
  assert.equal(otherProfile.has_logo, false);
});
