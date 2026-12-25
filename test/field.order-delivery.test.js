// test/field.order-delivery.test.js — Roofr lane C, RF-09 against the database: an order from any proposal option
// (the unwon warning acknowledged with continue_anyway, one record per option, the stale flag), the delivery / contact /
// PO / notes / customer-safe details, "received" as a status, template lines imported into a draft, the page and the
// PDF. Same harness and fixture as test/field.order.test.js. Needs TEST_DATABASE_URL (CI has MySQL).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-lane-c-order-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');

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
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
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

test('an order from an unwon proposal: the page warns, startOrder needs continue_anyway (409 without), the record remembers the status; one record per option; a second start returns the same record', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const page = await orders.orderFor(a.scope, draft.id);
  assert.equal(page.record, null); assert.deepEqual(page.warnings.map(w => w.code), ['unwon']); assert.equal(page.proposal.option_key, 'good', 'no chosen option: the first');
  assert.deepEqual(page.proposal.options.map(o => [o.key, o.materials]), [['good', 3], ['better', 4], ['best', 5]]);
  assert.ok(page.groups.length && page.totals.items === 3, 'the material lines of Good, read-only');
  await rejects(orders.startOrder(a.scope, { proposal_id: draft.id }), 409, /not won yet.*Continue anyway/s);
  assert.equal((await one('SELECT COUNT(*) AS n FROM field_material_orders WHERE workspace_id=?', [a.workspaceId])).n, 0, 'the warning gate wrote nothing');
  const made = await orders.startOrder(a.scope, { proposal_id: draft.id, option: 'better', continue_anyway: '1' });
  assert.equal(made.existed, false); assert.equal(made.unwon, true); assert.equal(made.option, 'better'); assert.equal(made.lines, 4);
  const rec = await orders.readOrderRecord(a.scope, draft.id, { option: 'better' });
  assert.equal(rec.option_key, 'better'); assert.equal(rec.source_status, 'draft'); assert.match(rec.source_hash, /^[0-9a-f]{64}$/); assert.equal(rec.delivery_mode, 'job_site'); assert.equal(rec.delivery_address, '12 Test Ln, Richmond KY'); assert.equal(rec.po_number, '12 Test Ln, Richmond KY', 'the PO number defaults to the job address');
  assert.deepEqual(rec.lines.map(l => l.name).sort(), ['Architectural shingles', 'Drip edge 10 ft', 'Ice and water shield', 'Synthetic underlayment'], 'materials of Better only, labor and the dump fee out');
  const again = await orders.startOrder(a.scope, { proposal_id: draft.id, option: 'better', continue_anyway: '1' });
  assert.equal(again.existed, true); assert.equal(again.id, made.id);
  const other = await orders.startOrder(a.scope, { proposal_id: draft.id, option: 'good', continue_anyway: 'on' });
  assert.equal(other.existed, false); assert.notEqual(other.id, made.id, 'another option, another record');
  assert.equal((await orders.listJobOrders(a.scope, f.job.id)).length, 2);
  const shown = await orders.orderFor(a.scope, draft.id, { option: 'good' });
  assert.equal(shown.record.id, other.id); assert.equal(shown.record.unwon, true); assert.equal(shown.record.stale, false); assert.deepEqual(shown.warnings, [], 'a record exists: the warning was already acknowledged');
  assert.equal((await orders.orderFor(a.scope, draft.id)).record.id, other.id, 'no option asked: the newest record');
  await rejects(orders.startOrder(a.scope, { proposal_id: draft.id, option: 'platinum', continue_anyway: '1' }), 404, /not on this proposal/);
});

test('a signed proposal needs no acknowledgement; the stale flag appears when the option changes after the order; the status machine takes "received"', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const id = await signed(a, f, 'best');
  const made = await orders.startOrder(a.scope, { proposal_id: id });
  assert.equal(made.unwon, false); assert.equal(made.option, 'best');
  assert.equal((await orders.orderFor(a.scope, id)).record.stale, false);
  await q('UPDATE field_material_orders SET source_hash=? WHERE id=?', ['0'.repeat(64), made.id]); // the option's lines hash differently now
  const o = await orders.orderFor(a.scope, id);
  assert.equal(o.record.stale, true);
  assert.equal((await orders.orderForRecord(a.scope, made.id)).record.stale, true, 'by order id too');
  const sent = await orders.setOrderStatus(a.scope, { proposal_id: id, status: 'sent' });
  assert.equal(sent.status, 'sent'); assert.deepEqual(sent.checklist, ['Delivery date', 'Point of contact'], 'advisory: the send went through');
  await orders.setOrderStatus(a.scope, { proposal_id: id, status: 'received' });
  const rec = await orders.readOrderRecord(a.scope, id);
  assert.equal(rec.status, 'delivered'); assert.ok(rec.delivered_at);
  assert.equal((await orders.orderFor(a.scope, id)).record.status_label, 'Received');
  await rejects(orders.setOrderStatus(a.scope, { proposal_id: id, status: 'draft' }), 409, /cannot go from delivered to draft/);
});

test('order details: PO, delivery mode and address (job site locked, branch and custom need an address, office uses the business address), contact (must be a login), date, window, notes, show_costs; invoiced is final', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const id = await signed(a, f, 'good');
  const made = await orders.startOrder(a.scope, { proposal_id: id });
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'branch', delivery_address: '' }), 400, /supplier branch/);
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'custom', delivery_address: '' }), 400, /delivery address/);
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, contact_user_id: 999999 }), 404, /point of contact/i);
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_date: 'next tuesday' }), 400, /Delivery date/);
  const saved = await orders.saveOrderDetails(a.scope, { order_id: made.id, po_number: 'PO-2026-001', delivery_mode: 'branch', delivery_address: 'ABC Supply, Richmond', contact_user_id: String(a.userId), contact_method: 'text', delivery_date: '2026-11-03', delivery_window: '7-9 am', notes_to_supplier: 'Call the office when it ships.', show_costs: '1' });
  assert.deepEqual(saved.checklist, []); assert.equal(saved.delivery_address, 'ABC Supply, Richmond');
  let rec = await orders.readOrderById(a.scope, made.id);
  assert.equal(rec.po_number, 'PO-2026-001'); assert.equal(rec.delivery_mode, 'branch'); assert.equal(rec.contact_user_id, a.userId); assert.equal(rec.contact_method, 'text'); assert.equal(rec.delivery_date, '2026-11-03'); assert.equal(rec.delivery_window, '7-9 am'); assert.equal(rec.notes_to_supplier, 'Call the office when it ships.'); assert.equal(rec.show_costs, true);
  // job site locks the address to the job's; the typed address is ignored
  await orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'job_site', delivery_address: 'somewhere else', revision: String(rec.revision) });
  rec = await orders.readOrderById(a.scope, made.id);
  assert.equal(rec.delivery_address, '12 Test Ln, Richmond KY'); assert.equal(rec.po_number, 'PO-2026-001', 'a field left out keeps its value');
  // office: the business address from the payment settings
  await q('INSERT INTO crm_payment_settings (workspace_id, project_id, business_name, business_address) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, 'Test Roofing', '1 Office Way, Lexington KY']).catch(async () => q('UPDATE crm_payment_settings SET business_address=? WHERE project_id=?', ['1 Office Way, Lexington KY', a.projectId]));
  await orders.saveOrderDetails(a.scope, { order_id: made.id, delivery_mode: 'office' });
  assert.equal((await orders.readOrderById(a.scope, made.id)).delivery_address, '1 Office Way, Lexington KY');
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, revision: '1' }), 409, /changed since/);
  // the page carries the details, labels and the contact's name; the record's checklist is empty
  const page = await orders.orderForRecord(a.scope, made.id);
  assert.equal(page.record.delivery_mode_label, 'Our office'); assert.equal(page.record.contact_method_label, 'Text message'); assert.ok(page.record.contact_name, 'the point of contact is named'); assert.deepEqual(page.record.checklist, []);
  assert.match(orders.supplierEmailDrafts(page)[0].subject, /^PO PO-2026-001/);
  // invoiced is final for details too
  await orders.setOrderStatus(a.scope, { order_id: made.id, status: 'sent' }); await orders.setOrderStatus(a.scope, { order_id: made.id, status: 'delivered' });
  await orders.setOrderStatus(a.scope, { order_id: made.id, status: 'invoiced', skip_bill: '1' });
  await rejects(orders.saveOrderDetails(a.scope, { order_id: made.id, po_number: 'late' }), 409, /invoiced and final/);
});

test('template lines import into a draft (lines already on the order skipped, per-square lines scaled); not into a sent order', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const id = await signed(a, f, 'best');
  await orders.startOrder(a.scope, { proposal_id: id });
  const tpl = await orders.saveOrderTemplate(a.scope, { proposal_id: id, name: 'Best reroof' });
  assert.equal(tpl.items, 5);
  const same = await orders.importTemplateLines(a.scope, { proposal_id: id, template_id: tpl.id });
  assert.deepEqual([same.added, same.skipped], [0, 5], 'every template line is already on the order');
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const good = await orders.startOrder(a.scope, { proposal_id: draft.id, option: 'good', continue_anyway: '1' });
  const before = (await orders.readOrderById(a.scope, good.id)).lines.length;
  assert.equal(before, 3);
  const imp = await orders.importTemplateLines(a.scope, { order_id: good.id, template_id: tpl.id });
  assert.deepEqual([imp.added, imp.skipped], [2, 3], 'Ice and water shield and Ridge vent come in; the three on the order are skipped');
  const after = await orders.readOrderById(a.scope, good.id);
  assert.equal(after.lines.length, 5); assert.equal(after.revision, 2);
  const iw = after.lines.find(l => l.name === 'Ice and water shield');
  assert.ok(iw && iw.qty >= 1 && Number.isInteger(iw.qty), 'scaled to the measured squares and rounded up to whole rolls');
  assert.equal(iw.signed_qty, null, 'an imported line has no signed quantity');
  await orders.setOrderStatus(a.scope, { order_id: good.id, status: 'sent' });
  await rejects(orders.importTemplateLines(a.scope, { order_id: good.id, template_id: tpl.id }), 409, /Set it back to draft/);
  await orders.archiveOrderTemplate(a.scope, { template_id: tpl.id });
  await rejects(orders.importTemplateLines(a.scope, { proposal_id: id, template_id: tpl.id }), 409, /archived/);
});

test('page and PDF: the unwon warning on GET, the start gate on POST, options by ?option=, zero-quantity lines by ?zero=1, details saved through the tool, the customer-safe PDF by default and the costed one with show_costs', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const page = await a.read('order', `&proposal=${draft.id}`);
  assert.equal(page.state, 'ok'); assert.deepEqual(page.extra.order.warnings.map(w => w.code), ['unwon']); assert.equal(page.extra.order.record, null);
  const better = await a.read('order', `&proposal=${draft.id}&option=better`);
  assert.equal(better.extra.order.proposal.option_label, 'Better'); assert.equal(better.tables[0].rows.length, 4); assert.match(better.tables[0].title, /Better/);
  assert.equal((await a.read('order', `&proposal=${draft.id}&option=good&zero=1`)).extra.show_zero, true);
  const blocked = await a.act('order', { action: 'start-order', proposal: draft.id, option: 'better' });
  assert.equal(blocked.statusCode, 409, blocked.body); assert.match(blocked.json().error, /not won yet/);
  const made = await a.must('order', { action: 'start-order', proposal: draft.id, option: 'better', continue_anyway: '1' });
  assert.equal(made.existed, false); assert.equal(made.option, 'better');
  const saved = await a.must('order', { action: 'save-order-details', proposal: draft.id, option: 'better', po_number: 'PO-9', delivery_mode: 'custom', delivery_address: '9 Elm St', delivery_date: '2026-11-05', contact_user_id: a.userId, contact_method: 'email', show_costs: '0' });
  assert.deepEqual(saved.checklist, []);
  const shown = await a.read('order', `&proposal=${draft.id}&option=better`);
  assert.equal(shown.extra.order.record.po_number, 'PO-9'); assert.equal(shown.extra.order.record.delivery_address, '9 Elm St'); assert.equal(shown.extra.order.record.show_costs, false); assert.equal(shown.extra.order.record.unwon, true);
  assert.deepEqual(shown.extra.delivery_modes, orders.DELIVERY_MODES); assert.ok(shown.extra.logins.some(l => Number(l.id) === a.userId));
  const pdf = await a.b.get(`/field/order/${draft.id}/order.pdf?project=${a.projectId}`);
  assert.equal(pdf.statusCode, 200); assert.match(String(pdf.headers['content-type']), /application\/pdf/);
  const safe = await orders.orderPdf(a.scope, draft.id);
  const full = await orders.orderPdf(a.scope, draft.id, { full: true });
  assert.notEqual(safe.sha256, full.sha256, 'the customer-safe copy (costs hidden) differs from the staff copy');
  await orders.saveOrderDetails(a.scope, { proposal_id: draft.id, show_costs: '1' });
  const costed = await orders.orderPdf(a.scope, draft.id);
  assert.equal(costed.sha256, (await orders.orderPdf(a.scope, draft.id, { full: true })).sha256, 'show_costs on: the default copy is the costed one');
  // tenant scope: another workspace sees nothing
  const b = await tenant('owner-b@example.com');
  await rejects(orders.readOrderById(b.scope, made.id), 404);
  assert.equal((await b.b.get(`/field/order?format=json&project=${b.projectId}&proposal=${draft.id}`)).statusCode, 404);
});
