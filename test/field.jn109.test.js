// test/field.jn109.test.js — JobNimbus batch 6 (migration 109) against the test database: insurance claim on a job
// (tab, revision 409, Job Log, A/R import), credit memos, payment reversal and move, estimate void, named tax rates,
// financing on the public estimate, locations + board filter, feature toggles, branding, /status, workspace switch.
// Fixture names are fake. Run alone: node --test --test-concurrency=1 test/field.jn109.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { applySheetImport } = await import('../src/field/import.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (path, extra = '') => `/${path}?format=json&project=${projectId}${extra}`;
  const read = async (path, extra = '') => { const r = await b.get(url(path, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (path, payload) => b.post(url(path), payload);
  const must = async (path, payload) => { const r = await act(path, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant(email, { plan = 'pro' } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const newJob = async (t, name = 'Pat Fakename') => t.must('field/board', { action: 'create', customer_name: name, price: '15000' });

// ---------- A. insurance ----------
test('insurance: save on the tab, figures computed, stale revision is 409, every save is a Job Log line', async () => {
  const a = await tenant('ins1@example.com');
  const job = await newJob(a);
  const first = await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-100', date_of_loss: '2026-09-01', loss_type: 'hail', claim_status: 'approved', rcv: '15,000.00', acv: '11000', deductible: '1000', depreciation_received: '1500' });
  assert.equal(first.revision, 1);
  const vm = await a.read('field/job', `&job=${job.id}&tab=insurance`);
  assert.equal(vm.extra.tab, 'insurance');
  assert.equal(vm.extra.insurance.claim.carrier, 'Fake Mutual');
  assert.equal(vm.extra.insurance.math.rcv_less_deductible, 1400000);
  assert.equal(vm.extra.insurance.math.depreciation_outstanding, 250000);
  const stale = await a.act('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Other' });
  assert.equal(stale.statusCode, 409);
  await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '1', supplement: '1200', supplement_status: 'approved' });
  const row = await one('SELECT * FROM field_job_insurance WHERE job_id=?', [job.id]);
  assert.equal(Number(row.supplement_cents), 120000);
  assert.equal(row.revision, 2);
  const log = await q("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Insurance:%' ORDER BY id", [job.id]);
  assert.equal(log.length, 2);
  assert.match(log[0].said, /carrier: \(blank\) → Fake Mutual/);
  const bad = await a.act('field/job', { action: 'save-insurance', job_id: job.id, revision: '2', claim_status: 'lost' });
  assert.equal(bad.statusCode, 400);
});

test('#83 insurance: a role without money.view reads the claim (carrier, number, status) but no amount, JSON or HTML', async () => {
  const a = await tenant('ins83@example.com');
  const job = await newJob(a);
  await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-183', claim_status: 'approved', rcv: '15,432.00', acv: '11000', deductible: '1000' });
  const crew = await addUser(a, 'member', 'crew-ins83@example.com');
  const role = await team.createRole(a.scope, { name: 'Crew ins', permissions: ['jobs.view', 'jobs.edit'] });
  await team.setUserRole(a.scope, { user_id: crew.userId, role_id: role.id });
  const vm = await crew.read('field/job', `&job=${job.id}&tab=insurance`);
  assert.equal(vm.extra.insurance.claim.carrier, 'Fake Mutual');
  assert.equal(vm.extra.insurance.claim.claim_status, 'approved');
  assert.equal(vm.extra.insurance.math, null);
  for (const [k, v] of Object.entries(vm.extra.insurance.claim)) if (/_cents$/.test(k)) assert.equal(v, null, k);
  const html = await crew.b.get(`/field/job?project=${a.projectId}&job=${job.id}&tab=insurance`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /15,432|1543200/);
  assert.match(html.body, /CLM-183/);
  assert.equal((await crew.act('field/job', { action: 'save-insurance', job_id: job.id, revision: '1', carrier: 'X' })).statusCode, 403);
});

test('insurance: the toggle hides the tab; a viewer cannot save; another workspace cannot read the claim', async () => {
  const a = await tenant('ins2@example.com');
  const job = await newJob(a);
  await a.must('field/settings', { action: 'set-feature', key: 'jobs.insurance_tab', on: '0' });
  const vm = await a.read('field/job', `&job=${job.id}&tab=insurance`);
  assert.notEqual(vm.extra.tab, 'insurance');
  await a.must('field/settings', { action: 'set-feature', key: 'jobs.insurance_tab', on: '1' });
  const v = await addUser(a, 'viewer', 'viewer-ins2@example.com');
  assert.equal((await v.act('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'X' })).statusCode, 403);
  const other = await tenant('ins2b@example.com');
  const r = await other.b.get(`/field/job?format=json&project=${other.projectId}&job=${job.id}&tab=insurance`);
  assert.notEqual(r.statusCode, 200);
});

test('insurance: A/R import with the raw insurance headers fills the claim; paid totals unchanged; re-paste adds nothing', async () => {
  const a = await tenant('ins3@example.com');
  await applySheetImport(a.scope, { tab: 'master', csv: ['Job ID,Customer Name,Status,Repair Price', '26-10-Thistle,Rosemary Thistle,Completed,"$9,000.00"', '26-11-Plain,Walter Plain,Invoiced,100'].join('\n') });
  const raw = 'Job ID,Column 4,Status,Billing Company,Total Contract Price,First Payment / ACV Received,Deductible Collected,Final Payment / Depreciation,Balance Due,Insurance Company,Claim #';
  const csv = [raw, '26-10-Thistle,9/14/2025,,,"$9,000.00","$4,000.00","$1,000.00","$2,500.00","$1,500.00",Fake Mutual,CLM-9'].join('\r\n');
  assert.equal((await applySheetImport(a.scope, { tab: 'ar', csv })).counts.create, 1);
  const ar = await one("SELECT a.paid_cents FROM field_ar a JOIN field_jobs j ON j.id=a.job_id WHERE j.job_code='26-10-Thistle'");
  assert.equal(Number(ar.paid_cents), 750000, 'payments received still count as paid');
  const ins = await one("SELECT i.* FROM field_job_insurance i JOIN field_jobs j ON j.id=i.job_id WHERE j.job_code='26-10-Thistle'");
  assert.deepEqual([Number(ins.acv_cents), Number(ins.deductible_cents), Number(ins.depreciation_received_cents), ins.carrier, ins.claim_number], [400000, 100000, 250000, 'Fake Mutual', 'CLM-9']);
  assert.equal((await applySheetImport(a.scope, { tab: 'ar', csv })).counts.skip, 1);
  assert.equal(Number((await one('SELECT acv_cents FROM field_job_insurance WHERE id=?', [ins.id])).acv_cents), 400000, 'a skipped row adds nothing');
  const plain = ['Job ID,Date,Status,Billing Company,Total Contract Price,First Payment,Deductible,Final Payment,Balance Due', '26-11-Plain,10/1/2025,,,100,50,,,50'].join('\r\n');
  await applySheetImport(a.scope, { tab: 'ar', csv: plain });
  assert.equal(await one("SELECT i.id FROM field_job_insurance i JOIN field_jobs j ON j.id=i.job_id WHERE j.job_code='26-11-Plain'"), null, 'plain headers are not insurance');
});

test('insurance: the Job Board exports every job with its claim as CSV, without customer names', async () => {
  const a = await tenant('ins4@example.com');
  const job = await newJob(a, 'Hidden Fakename');
  await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Fake Mutual', rcv: '100' });
  const board = await a.read('field/board');
  const r = await a.b.get(`/field/board?project=${a.projectId}&format=csv&table=${board.extra.jobs_csv_table}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Fake Mutual/);
  assert.match(r.body, /100\.00/);
  assert.doesNotMatch(r.body, /Hidden Fakename/);
});

// ---------- B. documents money ----------
async function issuedInvoice(a, contactId, price = '1000') {
  const inv = await a.must('crm/payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: contactId, title: 'Repair' });
  await a.must('crm/payments', { action: 'add-line', document_id: inv.id, description: 'Labor', quantity: '1', unit_price: price, taxable: '0' });
  await a.must('crm/payments', { action: 'finalize', document_id: inv.id });
  return inv;
}
test('credit memo: numbered CR-, applied to an invoice of the same customer, never past either balance; void rules', async () => {
  const a = await tenant('cr1@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Lee Fakename', email: 'lee@example.com' });
  const other = await a.must('crm/contacts', { action: 'create', name: 'Kim Fakename', email: 'kim@example.com' });
  const inv = await issuedInvoice(a, c.id, '1000');
  const cr = await a.must('crm/payments', { action: 'create-document', kind: 'credit', contact_id: c.id, title: 'Unused materials' });
  await a.must('crm/payments', { action: 'add-line', document_id: cr.id, description: 'Returned shingles', quantity: '1', unit_price: '300', taxable: '0' });
  const fin = await a.must('crm/payments', { action: 'finalize', document_id: cr.id });
  assert.equal(fin.number, 'CR-0001');
  assert.equal(fin.status, 'issued');
  assert.equal((await a.act('crm/payments', { action: 'apply-credit', credit_id: cr.id, invoice_id: inv.id, amount: '300.01' })).statusCode, 400);
  const applied = await a.must('crm/payments', { action: 'apply-credit', credit_id: cr.id, invoice_id: inv.id, amount: '200' });
  assert.equal(applied.balance_cents, 80000);
  assert.equal(applied.credit_status, 'partial');
  const otherInv = await issuedInvoice(a, other.id, '50');
  assert.equal((await a.act('crm/payments', { action: 'apply-credit', credit_id: cr.id, invoice_id: otherInv.id, amount: '10' })).statusCode, 400, 'another customer');
  const doc = await a.read('crm/payments', `&doc=${inv.id}`);
  assert.equal(doc.extra.doc.balance_cents, 80000);
  assert.equal(doc.extra.doc.credits.length, 1);
  assert.equal((await a.act('crm/payments', { action: 'void', document_id: inv.id })).statusCode, 409, 'a credited invoice cannot be voided');
  assert.equal((await a.act('crm/payments', { action: 'void', document_id: cr.id })).statusCode, 409, 'an applied credit cannot be voided');
  await a.must('crm/payments', { action: 'record-payment', document_id: inv.id, amount: '800', method: 'check', request_key: randomUUID() });
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [inv.id])).status, 'paid');
  const sum = await a.read('crm/payments');
  assert.equal(sum.kpis.find(k => k.label === 'Outstanding').value, '$50.00');
});

test('estimate void: allowed until a live invoice is made from it', async () => {
  const a = await tenant('ev1@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Ann Fakename' });
  const est = await a.must('crm/payments', { action: 'create-document', kind: 'estimate', contact_id: c.id });
  await a.must('crm/payments', { action: 'add-line', document_id: est.id, description: 'Patch', quantity: '1', unit_price: '100' });
  await a.must('crm/payments', { action: 'finalize', document_id: est.id });
  const inv = await a.must('crm/payments', { action: 'convert', document_id: est.id });
  assert.equal((await a.act('crm/payments', { action: 'void', document_id: est.id })).statusCode, 409);
  await a.must('crm/payments', { action: 'void', document_id: inv.id });
  assert.equal((await a.must('crm/payments', { action: 'void', document_id: est.id })).status, 'void');
  const m = await addUser(a, 'member', 'm-ev1@example.com');
  assert.equal((await m.act('crm/payments', { action: 'void', document_id: est.id })).statusCode, 403);
});

test('payment reversal and move: negative rows, nothing deleted, admin only, same customer only', async () => {
  const a = await tenant('rv1@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Bo Fakename' });
  const inv1 = await issuedInvoice(a, c.id, '500');
  const inv2 = await issuedInvoice(a, c.id, '500');
  await a.must('crm/payments', { action: 'record-payment', document_id: inv1.id, amount: '200', method: 'check', reference: '#1', request_key: randomUUID() });
  const [p] = await q('SELECT * FROM crm_manual_payments WHERE document_id=?', [inv1.id]);
  const m = await addUser(a, 'member', 'm-rv1@example.com');
  assert.equal((await m.act('crm/payments', { action: 'reverse-payment', document_id: inv1.id, payment_id: p.id })).statusCode, 403);
  const moved = await a.must('crm/payments', { action: 'move-payment', document_id: inv1.id, payment_id: p.id, to_document_id: inv2.id });
  assert.equal(moved.from_status, 'issued');
  assert.equal(moved.status, 'partial');
  const rows1 = await q('SELECT amount_cents, reversal_of, reversed_at FROM crm_manual_payments WHERE document_id=? ORDER BY id', [inv1.id]);
  assert.deepEqual(rows1.map(r => [Number(r.amount_cents), r.reversal_of == null ? null : Number(r.reversal_of), !!r.reversed_at]), [[20000, null, true], [-20000, Number(p.id), false]]);
  assert.equal(Number((await one('SELECT paid_cents FROM crm_documents WHERE id=?', [inv2.id])).paid_cents), 20000);
  assert.equal((await a.act('crm/payments', { action: 'reverse-payment', document_id: inv1.id, payment_id: p.id })).statusCode, 409, 'already reversed');
  const [p2] = await q('SELECT * FROM crm_manual_payments WHERE document_id=? AND amount_cents>0', [inv2.id]);
  const rev = await a.must('crm/payments', { action: 'reverse-payment', document_id: inv2.id, payment_id: p2.id, reason: 'refund by check #2031' });
  assert.equal(rev.status, 'issued');
  assert.equal(rev.paid_cents, 0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_manual_payments')).n), 4, 'four rows, none deleted');
});

test('named tax rates: default feeds new documents; a draft picks a rate; financing shows on the public estimate only when on', async () => {
  const a = await tenant('tx1@example.com');
  await a.must('crm/payments', { action: 'save-tax-rate', name: 'KY sales tax', rate: '6', is_default: '1' });
  const ex = await a.must('crm/payments', { action: 'save-tax-rate', name: 'Exempt', rate: '0' });
  const c = await a.must('crm/contacts', { action: 'create', name: 'Cy Fakename' });
  const est = await a.must('crm/payments', { action: 'create-document', kind: 'estimate', contact_id: c.id });
  assert.equal((await one('SELECT tax_rate_bp FROM crm_documents WHERE id=?', [est.id])).tax_rate_bp, 600);
  await a.must('crm/payments', { action: 'add-line', document_id: est.id, description: 'Roof', quantity: '1', unit_price: '12000', taxable: '1' });
  const set = await a.must('crm/payments', { action: 'set-tax-rate', document_id: est.id, tax_rate_id: ex.id });
  assert.equal(set.total_cents, 1200000);
  await a.must('crm/payments', { action: 'save-financing', label: 'Same as cash', apr: '0', months: '12' });
  await a.must('crm/payments', { action: 'finalize', document_id: est.id });
  const token = (await docPath(est)).slice(3); // hashed links (migration 253)
  const off = await app.inject({ method: 'GET', url: `/d/${token}` });
  assert.doesNotMatch(off.body, /as low as/);
  await a.must('field/settings', { action: 'set-feature', key: 'jobs.financing_calc', on: '1' });
  const on = await app.inject({ method: 'GET', url: `/d/${token}` });
  const financing = load(on.body)('.doc-financing');
  assert.equal(financing.length, 1);
  assert.match(financing.find('li').text(), /^Same as cash: as low as \$1,000\.00 a month for 12 months at 0\.00% APR$/);
  assert.match(on.body, /not an offer of credit/);
});

// ---------- C. settings ----------
test('location branding follows a job on the calendar and freezes on estimates for the matching customer only', async () => {
  const a = await tenant('location-brand@example.com');
  await a.must('field/settings', { action: 'save-branding', brand_color: '#555555', secondary_color: '#666666' });
  const loc = await a.must('field/settings', { action: 'save-location', name: 'Branch', location_code: 'KY1', brand_color: '#112233', secondary_color: '#224466', logo_url: 'https://example.com/branch.png' });
  const customer = await a.must('crm/contacts', { action: 'create', name: 'Client One' });
  const other = await a.must('crm/contacts', { action: 'create', name: 'Client Two' });
  const job = await newJob(a);
  await q("UPDATE field_jobs SET location_id=?, contact_id=?, date_build_start='2026-11-20' WHERE id=? AND project_id=? AND workspace_id=?", [loc.id, customer.id, job.id, a.projectId, a.workspaceId]);
  const calendar = await a.b.get(`/field/calendar?project=${a.projectId}&month=2026-11&cal_color=location`);
  assert.match(calendar.body, /#112233/);
  assert.match(calendar.body, /#224466/);
  const make = async (contactId) => {
    const estimate = await a.must('crm/payments', { action: 'create-document', kind: 'estimate', contact_id: contactId, title: 'Repair' });
    await q('UPDATE crm_documents SET field_job_id=? WHERE id=? AND project_id=? AND workspace_id=?', [job.id, estimate.id, a.projectId, a.workspaceId]);
    await a.must('crm/payments', { action: 'add-line', document_id: estimate.id, description: 'Work', quantity: '1', unit_price: '10' });
    await a.must('crm/payments', { action: 'finalize', document_id: estimate.id });
    return docPath(estimate);
  };
  const url = await make(customer.id);
  const wrong = await make(other.id);
  await a.must('field/settings', { action: 'save-location', location_id: loc.id, name: 'Branch', brand_color: '#aaaaaa' });
  const publicPage = await app.inject({ method: 'GET', url });
  assert.match(publicPage.body, /branch\.png/);
  assert.match(publicPage.body, /#112233/);
  assert.match(publicPage.body, /#224466/);
  const wrongPage = await app.inject({ method: 'GET', url: wrong });
  assert.doesNotMatch(wrongPage.body, /branch\.png|#112233/);
  assert.match(wrongPage.body, /#555555/);
  const { documentBrand } = await import('../src/crm/doc-brand.js');
  const b = await tenant('other-location@example.com');
  const cross = await documentBrand({ workspace_id: b.workspaceId, project_id: b.projectId, field_job_id: job.id, contact_id: customer.id });
  assert.notEqual(cross.color, '#aaaaaa');
  assert.equal(cross.logo, '');
});

test('locations: admin adds one, a job names it, the board filters by it; members cannot add', async () => {
  const a = await tenant('loc1@example.com', { plan: 'pro' });
  const loc = await a.must('field/settings', { action: 'save-location', name: 'Richmond office', phone: '555-0100', timezone: 'America/New_York' });
  const j1 = await newJob(a, 'Al Fakename'); await newJob(a, 'Bo Fakename');
  const jv = await a.read('field/job', `&job=${j1.id}`);
  await a.must('field/job', { action: 'set-location', job_id: j1.id, location_id: loc.id, revision: jv.extra.record.job.revision });
  const board = await a.read('field/board', `&view=list&location=${loc.id}`);
  assert.deepEqual(board.extra.jobs.map(j => Number(j.id)), [Number(j1.id)]);
  assert.deepEqual(board.extra.list_grid.rows.map(j => Number(j.id)), [Number(j1.id)]);
  assert.equal(board.extra.columns.reduce((sum, col) => sum + col.count, 0), 1);
  assert.equal((await a.read('field/board', '&location=0')).extra.jobs.length, 1, 'no-location filter');
  assert.equal((await a.read('field/board')).extra.jobs.length, 2);
  const m = await addUser(a, 'member', 'm-loc1@example.com');
  assert.equal((await m.act('field/settings', { action: 'save-location', name: 'Lexington' })).statusCode, 403);
  assert.equal((await a.act('field/settings', { action: 'save-location', name: 'Richmond office' })).statusCode, 409, 'duplicate name');
  assert.equal((await a.act('field/settings', { action: 'save-location', location_id: loc.id, revision: '99', name: 'X' })).statusCode, 409, 'stale revision');
});

test('time zones and branding: the workspace zone is workspaces.timezone (110); branding shows on the public invoice as token overrides only', async () => {
  const a = await tenant('tz1@example.com');
  let vm = await a.read('field/settings', '&tab=timezone');
  assert.equal(vm.extra.tz.workspace, 'America/New_York', '110 default');
  await a.must('field/settings', { action: 'set-workspace-tz', timezone: 'America/Chicago' });
  vm = await a.read('field/settings', '&tab=timezone');
  assert.equal(vm.extra.tz.workspace, 'America/Chicago');
  assert.equal((await one('SELECT timezone FROM workspaces WHERE id=?', [a.workspaceId])).timezone, 'America/Chicago', 'one zone: the 110 column');
  assert.equal((await one("SELECT COUNT(*) AS n FROM field_workspace_kv WHERE k='tz.default'")).n, 0, 'no parallel kv zone');
  assert.equal((await a.act('field/settings', { action: 'set-workspace-tz', timezone: 'Mars/Olympus' })).statusCode, 400);
  assert.equal((await a.act('field/settings', { action: 'set-my-tz', timezone: 'America/Denver' })).statusCode, 400, 'no per-user zone');
  assert.equal((await a.act('field/settings', { action: 'save-branding', brand_color: 'red;}' })).statusCode, 400);
  await a.must('field/settings', { action: 'save-branding', brand_color: '#0F6B5C', logo_url: 'https://example.com/logo.png' });
  const c = await a.must('crm/contacts', { action: 'create', name: 'Di Fakename' });
  const inv = await issuedInvoice(a, c.id, '10');
  const token = (await docPath(inv)).slice(3); // hashed links (migration 253)
  const page = await app.inject({ method: 'GET', url: `/d/${token}` });
  assert.match(page.body, /<style>:root\{--accent:#0f6b5c;--link:#0f6b5c;\}<\/style>/);
  assert.match(page.body, /src="https:\/\/example\.com\/logo\.png"/);
});

test('status page is public and shows facts only; what is new and mobile pages render for a member', async () => {
  const r = await app.inject({ method: 'GET', url: '/status?format=json' });
  assert.equal(r.statusCode, 200);
  const s = r.json();
  assert.equal(s.db, true);
  assert.ok(s.migrations > 50);
  assert.ok(s.queue && 'queued' in s.queue);
  assert.doesNotMatch(r.body, /password|secret|DATABASE_URL|mysql:\/\//i);
  const html = await app.inject({ method: 'GET', url: '/status' });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Migrations run/);
  assert.match(html.body, /Scheduled maintenance/);
  assert.ok(Array.isArray(s.notices.history));
  const a = await tenant('st1@example.com', { plan: 'pro' });
  const whatsNew = await a.b.get('/field/whats-new');
  assert.equal(whatsNew.statusCode, 200);
  assert.equal((whatsNew.body.match(/<h1\b/g) || []).length, 1);
  assert.match(whatsNew.body, /Insurance tab on every job/);
  assert.match((await a.b.get('/field/mobile')).body, /Add to Home Screen/);
  assert.equal((await a.b.get('/help/mobile')).statusCode, 302);
});

test('workspace switch: only to a workspace the user is a member of; role follows the membership; switching back restores it', async () => {
  const a = await tenant('sw1@example.com');
  const b = await tenant('sw2@example.com');
  assert.equal((await a.b.post('/account/workspace', { workspace_id: b.workspaceId })).statusCode, 403);
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, b.workspaceId, 'member']);
  const r = await a.b.post('/account/workspace', { workspace_id: b.workspaceId });
  assert.equal(r.statusCode, 303);
  const u = await one('SELECT workspace_id, role FROM users WHERE id=?', [a.userId]);
  assert.deepEqual([u.workspace_id, u.role], [b.workspaceId, 'member']);
  const ws = await a.b.get('/field/settings?format=json');
  assert.equal(ws.statusCode, 200, 'the new session cookie works');
  await a.b.post('/account/workspace', { workspace_id: a.workspaceId });
  assert.equal((await one('SELECT role FROM users WHERE id=?', [a.userId])).role, 'owner');
  const noCsrf = await app.inject({ method: 'POST', url: '/account/workspace', headers: { cookie: `rh_session=${session(a.userId, a.workspaceId)}` }, payload: { workspace_id: b.workspaceId } });
  assert.equal(noCsrf.statusCode, 403, 'CSRF required');
});

test('workspace switch + #83 roles (096): the target workspace field role applies, never the old one; a deactivated login cannot switch', async () => {
  const a = await tenant('swr1@example.com');
  const b = await tenant('swr2@example.com');
  // A member of B with B's Crew role (no money.view), whose home workspace is A where they are the owner.
  const crewB = await team.createRole(b.scope, { name: 'Crew B', permissions: ['jobs.view'] });
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, b.workspaceId, 'member']);
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [b.workspaceId, a.userId, crewB.id]);
  assert.equal(await team.can(a.scope, 'money.view'), true, 'owner at home');
  const r = await a.b.post('/account/workspace', { workspace_id: b.workspaceId });
  assert.equal(r.statusCode, 303, r.body);
  const inB = { workspaceId: b.workspaceId, projectId: b.projectId, userId: a.userId };
  assert.equal(await team.can(inB, 'money.view'), false, "B's Crew role applies");
  assert.equal(await team.can(inB, 'jobs.view'), true);
  assert.equal(await team.can(a.scope, 'money.view'), false, 'nothing from A while away (users.workspace_id is B)');
  await b.must('field/board', { action: 'create', customer_name: 'Pat Probe', price: '2,500' });
  const asB = createBrowser(app, { cookie: `rh_session=${session(a.userId, b.workspaceId)}` });
  const board = await asB.get(`/field/board?format=json&project=${b.projectId}`);
  assert.equal(board.statusCode, 200, board.body);
  assert.doesNotMatch(board.body, /250000|2,500/, 'no price for the Crew role after the switch');
  // Back home: owner again.
  assert.equal((await asB.post('/account/workspace', { workspace_id: a.workspaceId })).statusCode, 303);
  assert.equal(await team.can(a.scope, 'money.view'), true);
  // Deactivated: no switch, even with a membership.
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [a.userId]);
  const settings = await import('../src/field/settings.js');
  await assert.rejects(settings.switchWorkspace(a.userId, b.workspaceId), e => e.statusCode === 403);
  assert.equal((await one('SELECT workspace_id FROM users WHERE id=?', [a.userId])).workspace_id, a.workspaceId);
});

test('#83 insurance: money.view without money.edit may change the claim text but not its amounts (403, nothing written)', async () => {
  const a = await tenant('ins83me@example.com');
  const job = await newJob(a);
  await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '0', carrier: 'Fake Mutual', claim_number: 'CLM-184', rcv: '15,432.00' });
  const office = await addUser(a, 'member', 'office-ins83@example.com');
  const role = await team.createRole(a.scope, { name: 'Office ins', permissions: ['jobs.view', 'jobs.edit', 'money.view'] });
  await team.setUserRole(a.scope, { user_id: office.userId, role_id: role.id });
  const refused = await office.act('field/job', { action: 'save-insurance', job_id: job.id, revision: '1', rcv: '99,999.00' });
  assert.equal(refused.statusCode, 403, refused.body);
  const row = await one('SELECT rcv_cents, carrier, revision FROM field_job_insurance WHERE job_id=?', [job.id]);
  assert.equal(Number(row.rcv_cents), 1543200); assert.equal(Number(row.revision), 1);
  // Same amount re-sent with a text change is fine (no amount changes).
  await office.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '1', carrier: 'Other Mutual', rcv: '15,432.00' });
  assert.equal((await one('SELECT carrier FROM field_job_insurance WHERE job_id=?', [job.id])).carrier, 'Other Mutual');
  // The owner (money.edit) changes the amount.
  await a.must('field/job', { action: 'save-insurance', job_id: job.id, revision: '2', rcv: '16,000' });
  assert.equal(Number((await one('SELECT rcv_cents FROM field_job_insurance WHERE job_id=?', [job.id])).rcv_cents), 1600000);
});

// ---------- PR #97 review fixes (2026-10-05) ----------
const settingsMod = await import('../src/field/settings.js');
const boardsMod = await import('../src/field/boards.js');
const membershipCache = await import('../src/field/membership-cache.js');
const pngDataUrl = (bytes) => `data:image/png;base64,${Buffer.alloc(bytes, 7).toString('base64')}`;
async function roleUser(a, email, permissions) {
  const u = await addUser(a, 'member', email);
  const role = await team.createRole(a.scope, { name: `R ${email}`, permissions });
  await team.setUserRole(a.scope, { user_id: u.userId, role_id: role.id });
  return u;
}

test('review 1: a 150 KB logo saves and shows on the public invoice; over 200 KB is a 400, never a 500', async () => {
  const a = await tenant('logo1@example.com');
  const logo = pngDataUrl(150 * 1024);
  await a.must('field/settings', { action: 'save-branding', brand_color: '#123456', logo_data: logo });
  assert.equal((await one("SELECT v FROM field_workspace_kv WHERE workspace_id=? AND k='branding.logo'", [a.workspaceId])).v.length, logo.length, 'stored whole (113 MEDIUMTEXT)');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Lo Fakename' });
  const inv = await issuedInvoice(a, c.id, '10');
  const token = (await docPath(inv)).slice(3); // hashed links (migration 253)
  assert.ok((await app.inject({ method: 'GET', url: `/d/${token}` })).body.includes(logo.slice(0, 200)));
  const big = await a.act('field/settings', { action: 'save-branding', brand_color: '#123456', logo_data: pngDataUrl(210 * 1024) });
  assert.equal(big.statusCode, 400, big.body.slice(0, 200));
});

test('review 2+8: membership rows for every new login; B removes a member only from B; only the home workspace deactivates', async () => {
  const a = await tenant('home1@example.com');
  const b = await tenant('other1@example.com');
  assert.ok(await one('SELECT 1 AS ok FROM workspace_members WHERE user_id=? AND workspace_id=?', [a.userId, a.workspaceId]), 'createWorkspaceWithOwner writes the membership');
  // Invite acceptance writes one too.
  const inv = await team.inviteMember(a.scope, { email: 'invitee1@example.com', workspace_role: 'member' });
  const { acceptInvitation } = await import('../src/accounts.js');
  const joined = await acceptInvitation(new URL(inv.link).searchParams.get('token'), { name: 'In Vitee', password: 'longenough123' });
  assert.ok(joined?.id);
  assert.equal((await one('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', [joined.id, a.workspaceId])).role, 'member');
  // A home-A member who also belongs to B, active in A right now: B's Team list shows them.
  const u = await addUser(a, 'member', 'roamer1@example.com');
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.userId, b.workspaceId, 'member']);
  const row = (await team.listMembers(b.scope)).find(m => Number(m.id) === Number(u.userId));
  assert.ok(row, "B's Team list shows a member via workspace_members");
  assert.equal(row.home, false);
  // B's owner cannot deactivate the login; "deactivate" from B removes the membership in B only.
  const removed = await b.must('field/team', { action: 'deactivate', user_id: u.userId });
  assert.equal(removed.status, 'removed');
  const after = await one('SELECT deactivated_at, workspace_id FROM users WHERE id=?', [u.userId]);
  assert.equal(after.deactivated_at, null, 'the login stays active');
  assert.equal(Number(after.workspace_id), a.workspaceId);
  assert.equal(await one('SELECT 1 AS ok FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.userId, b.workspaceId]), null);
  assert.equal((await team.listMembers(b.scope)).some(m => Number(m.id) === Number(u.userId)), false);
  // Active in B when removed: moved home and signed out.
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.userId, b.workspaceId, 'member']);
  await settingsMod.switchWorkspace(u.userId, b.workspaceId);
  assert.equal(Number((await one('SELECT home_workspace_id FROM users WHERE id=?', [u.userId])).home_workspace_id), a.workspaceId, 'home recorded on switch');
  const sv0 = Number((await one('SELECT session_version FROM users WHERE id=?', [u.userId])).session_version);
  await b.must('field/team', { action: 'remove-member', user_id: u.userId });
  const back = await one('SELECT workspace_id, role, session_version, deactivated_at FROM users WHERE id=?', [u.userId]);
  assert.deepEqual([Number(back.workspace_id), back.role, back.deactivated_at], [a.workspaceId, 'member', null]);
  assert.equal(Number(back.session_version), sv0 + 1, 'sessions in B end');
  // A (home) can deactivate; B cannot reactivate.
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [u.userId, b.workspaceId, 'member']);
  assert.equal((await a.must('field/team', { action: 'deactivate', user_id: u.userId })).status, 'deactivated');
  assert.ok((await one('SELECT deactivated_at FROM users WHERE id=?', [u.userId])).deactivated_at);
  assert.equal((await b.act('field/team', { action: 'reactivate', user_id: u.userId })).statusCode, 403);
  await a.must('field/team', { action: 'reactivate', user_id: u.userId });
  assert.equal((await b.act('field/team', { action: 'remove-member', user_id: b.userId })).statusCode, 409, 'not the owner, not yourself');
});

test('review 11: the switcher list is cached per user + workspace + session version', async () => {
  membershipCache.clearMemberships();
  const a = await tenant('cache1@example.com');
  await a.read('field/settings');
  assert.ok(membershipCache.getCached(`${a.userId}:${a.workspaceId}:0`), 'first request fills the cache');
  const b = await tenant('cache2@example.com');
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [a.userId, b.workspaceId, 'member']);
  membershipCache.clearMemberships(a.userId);
  await a.read('field/settings');
  assert.equal(membershipCache.getCached(`${a.userId}:${a.workspaceId}:0`).length, 2);
  await a.must('field/settings', { action: 'set-feature', key: 'labs.workspace_switcher', on: '0' });
  assert.equal(membershipCache.getCached(`${a.userId}:${a.workspaceId}:0`), null, 'a toggle clears the cache');
});

test('review 3+4: credits lower owed and the job documents balance; a moved payment keeps its received date on both rows', async () => {
  const a = await tenant('cred3@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Cee Fakename' });
  const job = await newJob(a, 'Cee Fakename');
  const inv = await issuedInvoice(a, c.id, '1000');
  await q('UPDATE crm_documents SET field_job_id=? WHERE id=?', [job.id, inv.id]);
  const cr = await a.must('crm/payments', { action: 'create-document', kind: 'credit', contact_id: c.id });
  await a.must('crm/payments', { action: 'add-line', document_id: cr.id, description: 'Credit', quantity: '1', unit_price: '250', taxable: '0' });
  await a.must('crm/payments', { action: 'finalize', document_id: cr.id });
  await a.must('crm/payments', { action: 'apply-credit', credit_id: cr.id, invoice_id: inv.id, amount: '250' });
  const docs = await boardsMod.documentsForJob(a.scope, job.id);
  assert.equal(docs.find(d => Number(d.id) === Number(inv.id)).balance_cents, 75000);
  const { dashboard } = await import('../src/crm/reporting.js');
  assert.match(JSON.stringify(await dashboard(a.scope)), /75000|750/, 'owed is net of credits');
  const inv2 = await issuedInvoice(a, c.id, '500');
  await a.must('crm/payments', { action: 'record-payment', document_id: inv.id, amount: '100', method: 'check', received_on: '2026-09-01', request_key: randomUUID() });
  const [p] = await q('SELECT id FROM crm_manual_payments WHERE document_id=? AND amount_cents>0', [inv.id]);
  await a.must('crm/payments', { action: 'move-payment', document_id: inv.id, payment_id: p.id, to_document_id: inv2.id });
  const rows = await q("SELECT DATE_FORMAT(received_on, '%Y-%m-%d') AS d FROM crm_manual_payments WHERE id<>?", [p.id]);
  assert.deepEqual(rows.map(r => r.d), ['2026-09-01', '2026-09-01'], 'reversal and new row stay on the original date');
});

test('review 5: a location-filtered board counts open jobs by workflow status kind, like the base board', async () => {
  const a = await tenant('kind5@example.com', { plan: 'pro' });
  const loc = await a.must('field/settings', { action: 'save-location', name: 'Berea' });
  const j1 = await newJob(a, 'Open Fakename'); const j2 = await newJob(a, 'Lost Fakename');
  await boardsMod.ensureWorkflows(a.scope);
  const [wf] = await boardsMod.listWorkflows(a.scope);
  await boardsMod.addStatus(a.scope, { workflow_id: wf.id, label: 'Lost bid', kind: 'lost', journey_step: 'lost' });
  await q("UPDATE field_jobs SET status='Lost bid', location_id=? WHERE id=?", [loc.id, j2.id]);
  await q('UPDATE field_jobs SET location_id=? WHERE id=?', [loc.id, j1.id]);
  const all = await a.read('field/board');
  const filtered = await a.read('field/board', `&location=${loc.id}`);
  assert.equal(filtered.extra.jobs.length, 2);
  assert.equal(filtered.kpis.find(k => k.label === 'Open jobs').value, all.kpis.find(k => k.label === 'Open jobs').value);
  assert.equal(filtered.kpis.find(k => k.label === 'Open jobs').value, 1, 'a lost-kind status is not open');
});

test('review 6+7: tax rate names (rename 409, archived listed and unarchived), archiving the default clears it, 2 decimals; location rename 409', async () => {
  const a = await tenant('tax6@example.com');
  const ky = await a.must('crm/payments', { action: 'save-tax-rate', name: 'KY', rate: '6.25', is_default: '1' });
  assert.equal((await one('SELECT rate_bp FROM crm_tax_rates WHERE id=?', [ky.id])).rate_bp, 625);
  assert.equal((await a.act('crm/payments', { action: 'save-tax-rate', name: 'Odd', rate: '6.125' })).statusCode, 400, '3 decimals refused');
  const ex = await a.must('crm/payments', { action: 'save-tax-rate', name: 'Exempt', rate: '0' });
  assert.equal((await a.act('crm/payments', { action: 'save-tax-rate', tax_rate_id: ex.id, name: 'KY', rate: '0' })).statusCode, 409, 'rename onto a taken name');
  assert.equal(Number((await one('SELECT tax_rate_bp FROM crm_payment_settings WHERE project_id=?', [a.projectId])).tax_rate_bp), 625);
  await a.must('crm/payments', { action: 'save-tax-rate', tax_rate_id: ky.id, name: 'KY', rate: '6.25', archived: '1' });
  assert.equal(Number((await one('SELECT tax_rate_bp FROM crm_payment_settings WHERE project_id=?', [a.projectId])).tax_rate_bp), 0, 'archived default no longer feeds new documents');
  const dup = await a.act('crm/payments', { action: 'save-tax-rate', name: 'KY', rate: '6' });
  assert.equal(dup.statusCode, 409); assert.match(dup.body, /archived/i);
  const vm = await a.read('crm/payments', '&tab=settings');
  assert.ok(vm.extra.allTaxRates.find(t => Number(t.id) === Number(ky.id) && t.archived_at), 'archived rate is listed');
  assert.equal(vm.extra.taxRates.some(t => Number(t.id) === Number(ky.id)), false, 'not in the draft picker');
  await a.must('crm/payments', { action: 'save-tax-rate', tax_rate_id: ky.id, name: 'KY', rate: '6.25' });
  assert.equal((await one('SELECT archived_at FROM crm_tax_rates WHERE id=?', [ky.id])).archived_at, null, 'unarchived');
  const l1 = await a.must('field/settings', { action: 'save-location', name: 'One' });
  await a.must('field/settings', { action: 'save-location', name: 'Two' });
  assert.equal((await a.act('field/settings', { action: 'save-location', location_id: l1.id, name: 'Two' })).statusCode, 409);
});

test('review 12: /crm/payments needs money.view to read and money.edit to write', async () => {
  const a = await tenant('pay12@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Pe Fakename' });
  const inv = await issuedInvoice(a, c.id, '400');
  const crew = await roleUser(a, 'crew-pay12@example.com', ['jobs.view']);
  const r = await crew.b.get(`/crm/payments?format=json&project=${a.projectId}`);
  assert.equal(r.statusCode, 403); assert.doesNotMatch(r.body, /400\.00|40000/);
  const office = await roleUser(a, 'office-pay12@example.com', ['jobs.view', 'money.view']);
  assert.equal((await office.b.get(`/crm/payments?format=json&project=${a.projectId}`)).statusCode, 200);
  for (const payload of [
    { action: 'record-payment', document_id: inv.id, amount: '10', method: 'cash', request_key: randomUUID() },
    { action: 'apply-credit', credit_id: inv.id, invoice_id: inv.id, amount: '1' },
    { action: 'set-tax-rate', document_id: inv.id, tax_rate_id: '' },
    { action: 'move-payment', payment_id: '1', to_document_id: inv.id },
  ]) assert.equal((await office.act('crm/payments', payload)).statusCode, 403, payload.action);
  assert.equal(Number((await one('SELECT paid_cents FROM crm_documents WHERE id=?', [inv.id])).paid_cents), 0, 'nothing written');
});

test('review 13: task titles masked without money.view (tasks, calendar, ICS, search); job tasks need jobs.view; Job Log mentions need jobs.view; report.xlsx needs jobs.view', async () => {
  const a = await tenant('r5@example.com');
  const c = await a.must('crm/contacts', { action: 'create', name: 'Tee Fakename' });
  const job = await newJob(a, 'Tee Fakename');
  const due = new Date(Date.now() + 86400000).toISOString();
  await a.must('crm/tasks', { action: 'create', contact_id: c.id, title: 'Collect $1,500 deposit', job_id: job.id, due_at: due });
  await a.must('crm/tasks', { action: 'create', contact_id: c.id, title: 'Call about $200 credit', due_at: due });
  const none = await roleUser(a, 'none-r5@example.com', []);
  const t = await none.read('crm/tasks');
  assert.deepEqual(t.extra.flat.map(x => x.title), ['Call about $*** credit'], 'job task hidden, amount masked');
  assert.equal(t.extra.jobs.length, 0, 'no job picker without jobs.view');
  const crew = await roleUser(a, 'crew-r5@example.com', ['jobs.view']);
  const ct = await crew.read('crm/tasks');
  assert.equal(ct.extra.flat.length, 2);
  assert.ok(ct.extra.flat.every(x => !/\$\d/.test(x.title)));
  const month = new Date(Date.now() + 86400000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 7); // the calendar groups by business time, not UTC
  const calRes = await crew.b.get(`/field/calendar?format=json&project=${a.projectId}&month=${month}`);
  assert.equal(calRes.statusCode, 200, calRes.body.slice(0, 200));
  assert.doesNotMatch(calRes.body, /\$1,500|\$200/);
  assert.match(calRes.body, /Collect \$\*\*\* deposit/);
  const cal = await import('../src/field/calendar.js');
  const feed = await cal.createIcsToken(crew.scope, { label: 'phone' });
  const ics = await app.inject({ method: 'GET', url: feed.path });
  assert.equal(ics.statusCode, 200);
  assert.doesNotMatch(ics.body, /\$1\\?,500/); assert.match(ics.body, /SUMMARY:.*\$\*\*\*/);
  const s = await crew.read('field/search', '&q=Collect');
  assert.equal(s.extra.tasks[0].title, 'Collect $*** deposit');
  // Job Log @mention: the no-jobs.view user is not notified, the crew user is.
  await q("UPDATE users SET name='Nora None' WHERE id=?", [none.userId]);
  await q("UPDATE users SET name='Cris Crew' WHERE id=?", [crew.userId]);
  const store = await import('../src/field/store.js');
  await store.addNote(a.scope, { job_id: job.id, said: 'Ask @Nora and @Cris to check the flashing' });
  const notified = await q('SELECT user_id FROM crm_notifications WHERE workspace_id=? AND kind=?', [a.workspaceId, 'mention']).catch(() => []);
  assert.equal(notified.some(n => Number(n.user_id) === Number(none.userId)), false, 'no mention for a role without jobs.view');
  assert.equal(notified.some(n => Number(n.user_id) === Number(crew.userId)), true, 'jobs.view holder is notified');
  // report.xlsx: jobs.view first.
  const x = await none.b.get(`/x/field/report.xlsx?project=${a.projectId}&record_type=jobs`);
  assert.equal(x.statusCode, 403); assert.match(x.body, /jobs\.view/);
});
