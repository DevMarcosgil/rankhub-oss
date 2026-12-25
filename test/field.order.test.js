// test/field.order.test.js — material order for the signed option (contracts §8): src/field/order.js. Same harness and
// fixture as test/field.proposals.test.js.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-roofr3-order-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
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
// Prices the fixture, sends a proposal and signs the given option as the customer; returns the proposal id.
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

test('orderFor on an unwon proposal warns instead of blocking (lane C); startOrder needs the acknowledgement (409); a signed proposal lists the material lines of the signed option grouped by supplier, with known totals', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const unwon = await orders.orderFor(a.scope, draft.id);
  assert.deepEqual(unwon.warnings.map(w => w.code), ['unwon']); assert.equal(unwon.record, null);
  await assert.rejects(orders.startOrder(a.scope, { proposal_id: draft.id }), (e) => { assert.equal(e.statusCode, 409); assert.match(e.message, /not won yet/); return true; });
  const id = await signed(a, f, 'best');
  const o = await orders.orderFor(a.scope, id);
  assert.equal(o.proposal.number, 'P-0001', 'the unsent draft never touched the counter'); assert.equal(o.proposal.option_label, 'Best'); assert.equal(o.proposal.job_code, f.job.job_code); assert.equal(o.proposal.customer_name, 'Dana Ross'); assert.ok(o.proposal.signed_at);
  assert.deepEqual(o.groups.map(g => g.supplier), ['ABC Supply', 'Local lumber yard', orders.NO_SUPPLIER]);
  assert.deepEqual(o.groups[0].items.map(i => [i.name, i.sku, i.qty, i.unit, i.unit_cost_cents, i.total_cents]), [
    ['Architectural shingles', 'TST-SHG', 28, 'sq', 9000, 252000],
    ['Synthetic underlayment', 'TST-UL', 3, 'roll', 7000, 21000],
    ['Ice and water shield', 'TST-IW', 2, 'roll', 9500, 19000],
  ]);
  assert.deepEqual(o.groups[1].items.map(i => [i.name, i.sku, i.qty, i.total_cents]), [['Drip edge 10 ft', 'TST-DE', 12, 14400]]);
  assert.deepEqual(o.groups[2].items.map(i => [i.name, i.sku, i.qty, i.unit_cost_cents, i.total_cents]), [['Ridge vent', null, 10, 2000, 20000]]);
  assert.deepEqual(o.groups.map(g => g.subtotal_cents), [292000, 14400, 20000]);
  assert.deepEqual(o.totals, { known_cents: 326400, unknown_items: 0, items: 5, purchase_tax_cents: 0, delivery_fee_cents: 0, total_cents: 326400 });
  assert.ok(!o.groups.flatMap(g => g.items).some(i => /labor|Dump/i.test(i.name)), 'labor and other lines are not materials');
  assert.equal(o.drive_note, proposals.DRIVE_NOTE);
  const b = await tenant('owner-b@example.com');
  await assert.rejects(orders.orderFor(b.scope, id), { statusCode: 404 });
  await assert.rejects(orders.orderFor(a.scope, 999999), { statusCode: 404 });
});

test('orderCsv has the contract header and one row per item in supplier order; a line without a cost shows blank cells and counts in unknown_items; orderPdf writes Order-<id>.pdf', async () => {
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  const id = await signed(a, f, 'best');
  const { csv, filename } = await orders.orderCsv(a.scope, id);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'Supplier,Item,SKU,Qty,Unit,Unit cost,Total');
  assert.equal(lines.length, 6);
  assert.equal(lines[1], 'ABC Supply,Architectural shingles,TST-SHG,28,sq,90.00,2520.00');
  assert.equal(lines[2], 'ABC Supply,Synthetic underlayment,TST-UL,3,roll,70.00,210.00');
  assert.equal(lines[3], 'ABC Supply,Ice and water shield,TST-IW,2,roll,95.00,190.00');
  assert.equal(lines[4], 'Local lumber yard,Drip edge 10 ft,TST-DE,12,each,12.00,144.00');
  assert.equal(lines[5], `${orders.NO_SUPPLIER},Ridge vent,,10,each,20.00,200.00`);
  assert.equal(filename, 'Order-P-0001.csv');
  // A material whose cost was unknown when the proposal was frozen (simulated on the frozen JSON: Best's 7th line is the ridge vent).
  await q("UPDATE field_proposals SET options = JSON_SET(options, '$[2].lines[6].unit_cost_cents', NULL) WHERE id=?", [id]);
  const o2 = await orders.orderFor(a.scope, id);
  assert.deepEqual(o2.totals, { known_cents: 306400, unknown_items: 1, items: 5, purchase_tax_cents: 0, delivery_fee_cents: 0, total_cents: 306400 });
  assert.deepEqual(o2.groups[2].items[0], { name: 'Ridge vent', sku: null, qty: 10, unit: 'each', unit_cost_cents: null, total_cents: null });
  assert.equal((await orders.orderCsv(a.scope, id)).csv.trim().split('\r\n')[5], `${orders.NO_SUPPLIER},Ridge vent,,10,each,,`);
  const out = await orders.orderPdf(a.scope, id);
  assert.equal(out.path, `${a.workspaceId}/${f.job.job_code}/Order-${id}.pdf`); assert.match(out.sha256, /^[a-f0-9]{64}$/); assert.equal(out.filename, 'Order-P-0001.pdf');
  assert.ok(fs.existsSync(path.join(config.fileStorageDir, out.path)));
  assert.equal(Buffer.from(out.bytes).subarray(0, 5).toString(), '%PDF-');
  // Staff routes.
  const pdfR = await a.b.get(`/field/order/${id}/order.pdf?project=${a.projectId}`); assert.equal(pdfR.statusCode, 200); assert.match(String(pdfR.headers['content-type']), /application\/pdf/);
  const csvR = await a.b.get(`/field/order/${id}/order.csv?project=${a.projectId}`); assert.equal(csvR.statusCode, 200); assert.match(String(csvR.headers['content-type']), /text\/csv/); assert.equal(csvR.body.split('\r\n')[0], 'Supplier,Item,SKU,Qty,Unit,Unit cost,Total');
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.b.get(`/field/order/${id}/order.pdf?project=${b.projectId}`)).statusCode, 404);
  assert.equal((await createBrowser(app).get(`/field/order/${id}/order.csv`)).statusCode, 302, 'anonymous → login');
});

test('Material Order page: the unwon warning before signing (lane C); table, KPIs, CSV and PDF after; no "Order now"; empty without a proposal; money.view gate; tenant scope (fixtures that must fail)', async () => {
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const a = await tenant('owner-a@example.com'); const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const draft = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const unwonPage = await a.b.get(`/field/order?format=json&project=${a.projectId}&proposal=${draft.id}`);
  assert.equal(unwonPage.statusCode, 200, 'not signed yet: the page shows the option with a warning, no longer a 409');
  assert.deepEqual(unwonPage.json().extra.order.warnings.map(w => w.code), ['unwon']);
  const id = await signed(a, f, 'good');
  const ord = await a.read('order', `&proposal=${id}`);
  assert.equal(ord.state, 'ok');
  assert.deepEqual(ord.kpis.map(k => [k.label, k.value]), [['Items', 3], ['Suppliers', 2], ['Known cost', '$2,874.00'], ['Items without a cost', 0]]);
  assert.equal(ord.tables[0].rows[0].supplier, 'ABC Supply'); assert.equal(ord.tables[0].rows[0].total, '2520.00'); assert.equal(ord.tables[0].rows[2].supplier, 'Local lumber yard');
  const csv = await a.b.get(`/field/order?project=${a.projectId}&proposal=${id}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200); assert.match(String(csv.headers['content-type']), /text\/csv/);
  assert.equal(csv.body.split('\r\n')[0], 'Supplier,Item,SKU,Qty,Unit,Unit cost,Total'); assert.equal(csv.body.trim().split('\r\n').length, 4);
  const html = await a.b.get(`/field/order?project=${a.projectId}&proposal=${id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Download CSV/); assert.match(html.body, new RegExp(`/field/order/${id}/order.pdf\\?project=${a.projectId}`)); assert.match(html.body, /no supplier connection and no live pricing/); assert.doesNotMatch(html.body, /Order now/);
  assert.equal((await a.read('order')).state, 'empty');
  const { findToolkit } = await import('../src/ia.js');
  assert.ok(findToolkit('field').sections.flatMap(s => s.tools).some(t => t.slug === 'order' && t.title === 'Material Order'));
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.b.get(`/field/order?format=json&project=${b.projectId}&proposal=${id}`)).statusCode, 404);
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  await team.setUserRole(a.scope, { user_id: r.insertId, role_id: (await team.listRoles(a.scope)).find(x => x.name === 'Crew').id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(r.insertId, a.workspaceId)}` });
  const denied = await crew.get(`/field/order?format=json&project=${a.projectId}&proposal=${id}`);
  assert.equal(denied.statusCode, 403); assert.equal(denied.json().denied, 'money.view');
  assert.equal((await crew.get(`/field/order/${id}/order.csv?project=${a.projectId}`)).statusCode, 403, 'the staff CSV route is gated too');
});
