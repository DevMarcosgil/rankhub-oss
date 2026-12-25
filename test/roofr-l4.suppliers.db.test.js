// test/roofr-l4.suppliers.db.test.js - Roofr RX-w4-28 (migration 500): supplier records with an account number, an
// order email and pickup branches. A branch fills a material order's pickup address; a supplier record fills the To line
// and the account number of the supplier email draft. Nothing is sent. Pages are read through the app with the JSON format.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');
const sup = await import('../src/field/suppliers.js');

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
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, must };
}
async function signed(a, f, option) {
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const token = sent.public_path.slice(3);
  const v = createBrowser(app); await v.get(`/p/${token}?format=json`);
  const r = await v.post(`/p/${token}/sign?format=json`, { ...SIGNER, option, signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  return made.id;
}
const rejects = (p, status, re) => assert.rejects(p, (e) => { assert.equal(e.statusCode, status, e.message); if (re) assert.match(e.message, re); return true; });

test('suppliers: pure field checks', () => {
  assert.throws(() => sup.supplierFields({ name: '' }), /Supplier name is required/);
  assert.throws(() => sup.supplierFields({ name: 'X', order_email: 'nope' }), /not an email/);
  assert.deepEqual(sup.supplierFields({ name: ' Test Supply ', account_number: ' 42 ' }), { name: 'Test Supply', account_number: '42', order_email: null, phone: null, notes: null });
  assert.throws(() => sup.branchFields({ name: 'North' }), /Branch address is required/);
  assert.deepEqual(sup.branchChoice({ name: 'S' }, { id: 3, name: 'B', address: '1 Main' }), { id: 3, supplier: 'S', label: 'S - B', address: '1 Main' });
});

test('suppliers: save, rename clash, branches, archive; another workspace cannot reach them; the catalog page lists them', async () => {
  const a = await tenant('owner-a@example.com');
  const s1 = await a.must('catalog', { action: 'supplier-save', name: 'Test Supply', account_number: 'A-100', order_email: 'orders@test-supply.example' });
  const s2 = await sup.saveSupplier(a.scope, { name: 'Other Supply' });
  await rejects(sup.saveSupplier(a.scope, { supplier_id: s2.id, name: 'Test Supply' }), 409, /already exists/);
  const br = await a.must('catalog', { action: 'branch-add', supplier_id: String(s1.id), name: 'North', address: '10 Depot Rd' });
  const page = await a.read('catalog');
  const listed = page.extra.suppliers.find(x => x.name === 'Test Supply');
  assert.equal(listed.account_number, 'A-100'); assert.deepEqual(listed.branches.map(b => b.address), ['10 Depot Rd']);
  const b = await tenant('owner-b@example.com');
  await rejects(sup.addBranch(b.scope, { supplier_id: s1.id, name: 'x', address: 'y' }), 404, /Supplier not found/);
  await rejects(sup.removeBranch(b.scope, { branch_id: br.id }), 404, /Branch not found/);
  await rejects(sup.branchAddress(b.scope, br.id), 404);
  await sup.archiveSupplier(a.scope, { supplier_id: s2.id });
  assert.deepEqual((await sup.listSuppliers(a.scope)).map(x => x.name), ['Test Supply']);
  assert.equal((await sup.listSuppliers(a.scope, { archived: true })).length, 2);
  await sup.removeBranch(a.scope, { branch_id: br.id });
  assert.deepEqual(await sup.branchChoices(a.scope), []);
});

test('material order: a picked branch fills the pickup address, a typed one wins; the supplier draft gets To and the account number; nothing is sent', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const id = await signed(a, f, 'good');
  const made = await orders.startOrder(a.scope, { proposal_id: id });
  const order0 = await orders.orderFor(a.scope, id);
  const supplierName = order0.groups.map(g => g.supplier).find(n => n && !/no supplier/i.test(n));
  assert.ok(supplierName, 'the seeded order has a supplier group');
  const s1 = await sup.saveSupplier(a.scope, { name: supplierName, account_number: 'ACCT-7', order_email: 'orders@supplier.example' });
  const br = await sup.addBranch(a.scope, { supplier_id: s1.id, name: 'North', address: '10 Depot Rd' });
  await orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'branch', delivery_address: '', branch_id: String(br.id) });
  assert.equal((await orders.orderFor(a.scope, id)).record.delivery_address, '10 Depot Rd');
  await orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'branch', delivery_address: 'Typed Branch', branch_id: String(br.id) });
  assert.equal((await orders.orderFor(a.scope, id)).record.delivery_address, 'Typed Branch');
  const page = await a.read('order', `&proposal=${id}&option=good`);
  const draft = page.extra.supplier_drafts.find(d => d.supplier === supplierName);
  assert.equal(draft.to, 'orders@supplier.example'); assert.match(draft.body, /Account: ACCT-7/);
  assert.deepEqual(page.extra.branch_choices.map(b => b.address), ['10 Depot Rd']);
  assert.equal(Number((await q("SELECT COUNT(*) AS n FROM crm_messages"))[0].n), 0, 'nothing is queued or sent');
});

test('suppliers: another project of the same workspace cannot reach a supplier or branch; branch removal asks first', async () => {
  const a = await tenant('owner-a@example.com');
  const s1 = await sup.saveSupplier(a.scope, { name: 'Test Supply' });
  const br = await sup.addBranch(a.scope, { supplier_id: s1.id, name: 'North', address: '10 Depot Rd' });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const other = { workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId };
  await rejects(sup.saveSupplier(other, { supplier_id: s1.id, name: 'Renamed' }), 404, /Supplier not found/);
  await rejects(sup.archiveSupplier(other, { supplier_id: s1.id }), 404, /Supplier not found/);
  await rejects(sup.addBranch(other, { supplier_id: s1.id, name: 'x', address: 'y' }), 404, /Supplier not found/);
  await rejects(sup.removeBranch(other, { branch_id: br.id }), 404, /Branch not found/);
  await rejects(sup.branchAddress(other, br.id), 404, /Branch not found/);
  assert.deepEqual(await sup.listSuppliers(other), []);
  const row = (await q('SELECT name, archived FROM field_suppliers WHERE id=?', [s1.id]))[0];
  assert.equal(row.name, 'Test Supply'); assert.equal(Number(row.archived), 0);
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../views/tools/field-catalog.ejs', import.meta.url), 'utf8'), /confirm\([^)]*Remove this branch[^)]*\)[^>]*><%- hidden\('branch-remove'\)/);
});
