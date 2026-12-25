// GHL lane batch B5: products, estimates, invoices, exact money math, numbering, frozen snapshots, public accept link,
// estimate -> invoice, recorded payments (idempotent, no overpay), void rules, workflow trigger, roles and isolation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'internal' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}

test('a Payments form submits its tab once and returns to that tab after saving', async () => {
  const actor = await tenant('pay-tax@example.com');
  const page = await actor.b.get(`/crm/payments?project=${actor.projectId}&tab=taxes`);
  assert.equal(page.statusCode, 200, page.body);
  const $ = load(page.body);
  const form = $('input[name="action"][value="save-tax-options"]').parents('form').first();
  assert.deepEqual(form.find('input[name="tab"]').map((_, el) => $(el).val()).get(), ['taxes']);
  const saved = await actor.b.post(form.attr('action'), { project: actor.projectId, tab: 'taxes', action: 'save-tax-options', tax_inclusive: '1', auto_tax: '0' });
  assert.equal(saved.statusCode, 302, saved.body);
  assert.equal(new URL(saved.headers.location, 'http://rankhub.local').searchParams.get('tab'), 'taxes');
});
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}

test('money math: thousandth quantities, half-up rounding, tax only on taxable lines after the discount share', () => {
  const t = pay.totals([
    { quantity_milli: 24500, unit_price_cents: 45000, taxable: 1 }, // 24.5 sq x $450 = $11,025.00
    { quantity_milli: 3333, unit_price_cents: 1999, taxable: 0 },   // 3.333 x $19.99 = $66.627 -> $66.63
  ], 109163, 600); // $1,091.63 discount, 6% tax
  assert.deepEqual(t.lines.map(l => l.line_total_cents), [1102500n, 6663n]);
  assert.equal(t.subtotal, 1109163n);
  // taxable share of discount = 109163 * 1102500 / 1109163 = 108507.2 -> 108507; tax = (1102500-108507)*0.06 = 59639.58 -> 59640
  assert.equal(t.tax, 59640n);
  assert.equal(t.total, 1109163n - 109163n + 59640n);
  assert.throws(() => pay.totals([{ quantity_milli: 1000, unit_price_cents: 100, taxable: 1 }], 101, 0), /Discount cannot be larger/);
  assert.equal(pay.centsOf('1,250.5'), 125050n);
  assert.throws(() => pay.centsOf('12.345'), /dollar amount/);
  assert.throws(() => pay.milliOf('0'), /more than 0/);
});

test('estimate: products to lines, send numbers and freezes it, customer accepts on the public link, convert once to an invoice', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('payments', { action: 'save-settings', business_name: 'Acme Roofing', tax_rate: '6', estimate_prefix: 'Q-', invoice_prefix: 'CRR-' });
  const prod = await a.must('payments', { action: 'save-product', name: 'Shingle install', price: '450', unit: 'sq', taxable: '1' });
  const c = await a.must('contacts', { action: 'create', name: 'Lee Owner', email: 'lee@example.com' });
  const est = await a.must('payments', { action: 'create-document', kind: 'estimate', contact_id: c.id, title: 'Roof replacement' });
  await a.must('payments', { action: 'add-line', document_id: est.id, product_id: prod.id, quantity: '24.5' });
  await a.must('payments', { action: 'add-line', document_id: est.id, description: 'Dumpster', quantity: '1', unit_price: '395', taxable: '0' });
  let doc = await pay.readDocument(a.scope, est.id);
  assert.equal(Number(doc.subtotal_cents), 1102500 + 39500); assert.equal(Number(doc.tax_cents), 66150); assert.equal(doc.tax_rate_bp, 600);
  assert.equal((await createBrowser(app).get((await docPath(doc)))).statusCode, 404, 'drafts are never public');
  const sent = await a.must('payments', { action: 'finalize', document_id: est.id });
  assert.equal(sent.number, 'Q-0001'); assert.equal(sent.status, 'sent');
  // Edits after sending are refused, and later contact/product edits do not change the frozen copy.
  assert.equal((await a.act('payments', { action: 'add-line', document_id: est.id, description: 'x', quantity: '1', unit_price: '1' })).statusCode, 409);
  await a.must('contacts', { action: 'update', contact_id: c.id, revision: 1, name: 'Lee Renamed' });
  await a.must('payments', { action: 'save-product', product_id: prod.id, name: 'Shingle install', price: '999', unit: 'sq', taxable: '1' });
  doc = await pay.readDocument(a.scope, est.id);
  assert.equal(doc.snapshot.customer.name, 'Lee Owner'); assert.equal(Number(doc.lines[0].unit_price_cents), 45000);
  const visitor = createBrowser(app);
  const page = await visitor.get((await docPath(doc)));
  assert.equal(page.statusCode, 200); assert.match(page.body, /Estimate Q-0001/); assert.match(page.body, /Acme Roofing/); assert.match(page.body, /Accept estimate/);
  const acc = await visitor.post((await docPath(doc)), { answer: 'accepted' }, { accept: 'application/json' });
  assert.equal(acc.statusCode, 200, acc.body); assert.equal(acc.json().status, 'accepted');
  assert.equal((await visitor.post((await docPath(doc)), { answer: 'declined' }, { accept: 'application/json' })).statusCode, 409, 'a decided estimate cannot flip');
  const inv = await a.must('payments', { action: 'convert', document_id: est.id });
  const again = await a.must('payments', { action: 'convert', document_id: est.id });
  assert.equal(again.id, inv.id, 'converting twice returns the same invoice');
  const invDoc = await pay.readDocument(a.scope, inv.id);
  assert.equal(invDoc.kind, 'invoice'); assert.equal(invDoc.status, 'draft'); assert.equal(Number(invDoc.total_cents), Number(doc.total_cents));
  assert.equal((await pay.readDocument(a.scope, est.id)).status, 'invoiced');
});

test('invoice: issue, record payments idempotently, refuse overpayment, paid status, void rules, outstanding totals', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await a.must('contacts', { action: 'create', name: 'Pat Payer' });
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id, title: 'Gutter repair' });
  assert.equal((await a.act('payments', { action: 'finalize', document_id: inv.id })).statusCode, 400, 'no lines, no invoice');
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Gutter repair', quantity: '1', unit_price: '1000.00', taxable: '0' });
  assert.equal((await a.act('payments', { action: 'record-payment', document_id: inv.id, amount: '10', method: 'cash', request_key: randomUUID() })).statusCode, 409, 'issue first');
  const issued = await a.must('payments', { action: 'finalize', document_id: inv.id });
  assert.equal(issued.number, 'INV-0001');
  const key = randomUUID();
  const p1 = await a.must('payments', { action: 'record-payment', document_id: inv.id, amount: '400', method: 'check', reference: '#1042', request_key: key });
  assert.equal(p1.status, 'partial');
  const replay = await a.must('payments', { action: 'record-payment', document_id: inv.id, amount: '400', method: 'check', request_key: key });
  assert.equal(replay.replay, true);
  assert.equal((await a.act('payments', { action: 'record-payment', document_id: inv.id, amount: '600.01', method: 'cash', request_key: randomUUID() })).statusCode, 400, 'no overpayment');
  assert.equal((await a.read('payments')).kpis.find(k => k.label === 'Outstanding').value, '$600.00');
  const p2 = await a.must('payments', { action: 'record-payment', document_id: inv.id, amount: '600', method: 'card', request_key: randomUUID() });
  assert.equal(p2.status, 'paid');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_manual_payments')).n), 2);
  assert.equal((await a.act('payments', { action: 'void', document_id: inv.id })).statusCode, 409, 'cannot void a paid invoice');
  const t = (await a.read('payments', '&tab=transactions')).extra.transactions;
  assert.equal(t.length, 2);
  // Second invoice numbers sequentially; a member cannot void; the owner can void an unpaid one.
  const inv2 = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id });
  await a.must('payments', { action: 'add-line', document_id: inv2.id, description: 'Inspection', quantity: '1', unit_price: '150' });
  assert.equal((await a.must('payments', { action: 'finalize', document_id: inv2.id })).number, 'INV-0002');
  const m = await addUser(a, 'member', 'member@example.com');
  assert.equal((await m.act('payments', { action: 'void', document_id: inv2.id })).statusCode, 403);
  assert.equal((await a.must('payments', { action: 'void', document_id: inv2.id })).status, 'void');
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('payments', { action: 'record-payment', document_id: inv2.id, amount: '1', method: 'cash', request_key: randomUUID() })).statusCode, 404);
  assert.equal((await b.read('payments')).extra.documents.length, 0);
});

test('payment received fires a published workflow; pages render with GHL-style tabs and empty states', async () => {
  const a = await tenant('owner-a@example.com');
  const w = await a.must('workflows', { action: 'create-workflow', name: 'Thank you' });
  await a.must('workflows', { action: 'save-json', workflow_id: w.id, definition: JSON.stringify({ trigger: { type: 'payment_received' }, steps: [{ id: 't', type: 'add_contact_tag', config: { tag: 'paid-customer' } }] }) });
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  const c = await a.must('contacts', { action: 'create', name: 'Quinn' });
  const inv = await a.must('payments', { action: 'create-document', kind: 'invoice', due_date: '2026-12-31', contact_id: c.id });
  await a.must('payments', { action: 'add-line', document_id: inv.id, description: 'Repair', quantity: '1', unit_price: '50' });
  await a.must('payments', { action: 'finalize', document_id: inv.id });
  await a.must('payments', { action: 'record-payment', document_id: inv.id, amount: '50', method: 'cash', request_key: randomUUID() });
  const { tick } = await import('../src/jobs.js');
  for (let i = 0; i < 4; i++) await tick({ budgetMs: 10000, limit: 50 });
  assert.ok(await one("SELECT 1 FROM crm_contact_tags WHERE tag='paid-customer' AND contact_id=?", [c.id]));
  for (const tab of ['invoices', 'estimates', 'products', 'transactions', 'settings']) {
    const r = await a.b.get(`/crm/payments?project=${a.projectId}&tab=${tab}`);
    assert.equal(r.statusCode, 200, tab); assert.equal(load(r.body)('header.crm-head h1').text(), 'Payments');
  }
  const est = await a.b.get(`/crm/payments?project=${a.projectId}&tab=estimates`);
  for (const l of ['Invoices', 'Estimates', 'Products', 'Transactions', 'Settings', 'No estimates yet', '\\+ New invoice']) assert.match(est.body, new RegExp(l));
  assert.equal((await a.b.get(`/crm/payments?project=${a.projectId}&doc=${inv.id}`)).statusCode, 200);
});
