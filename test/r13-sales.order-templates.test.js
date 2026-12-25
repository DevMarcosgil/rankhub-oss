// test/r13-sales.order-templates.test.js — r13 Roofr #38 (2026-10-06): save a material order as a template, start a new
// order record from it scaled to the job's measured squares with the stored waste factor, rounded up to whole units.
// Same harness as test/field.order.test.js. Synthetic data only; TEST prices.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-otpl-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr, PNG_1PX, SIGNER, MEASURE_TOTALS } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const proposals = await import('../src/field/proposals.js');
const orders = await import('../src/field/order.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
async function signProposal(made) {
  const sent = await proposals.sendProposal(made.scope, { id: made.id, revision: (await proposals.readProposal(made.scope, made.id)).revision });
  const token = sent.public_path.slice(3);
  const r = await createBrowser(app).post(`/p/${token}/sign?format=json`, { ...SIGNER, option: 'good', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  return made.id;
}
// A second job on the same project with a final typed measure of `squares`.
async function jobWithSquares(a, squares) {
  const job = await a.must('board', { action: 'create', customer_name: 'Lee Park', customer_email: 'lee@example.com', address: '9 Test Rd, Lexington KY', squares: String(squares) });
  const totals = { ...MEASURE_TOTALS, squares, area_sqft: Math.round(squares * 100 * 100) / 100 };
  const m = await q('INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals, accuracy, waste_pct_recommended, revision) VALUES (?,?,?,?,?,?,?,?,?,?,1)',
    [a.workspaceId, a.projectId, job.id, 'manual', 'final', '[]', '[]', JSON.stringify(totals), 'unverified', 10]);
  return { job, measure_id: m.insertId };
}

test('scaleTemplate (pure): 23.4 sq x (1 + 10% waste) x 3 bundles a square = 77.22 -> 78 whole bundles; "each" lines keep their count; float noise never adds a unit', () => {
  const tpl = { waste_pct: 10, items: [{ name: 'Shingle bundles', unit: 'bundle', per_sq: 3 }, { name: 'Dump fee', unit: 'each', per_sq: null, qty: 1 }, { name: 'Underlayment', unit: 'roll', per_sq: 0.1 }] };
  const out = orders.scaleTemplate(tpl, 23.4);
  assert.deepEqual(out.map(l => [l.name, l.qty]), [['Shingle bundles', 78], ['Dump fee', 1], ['Underlayment', 3]]);
  assert.deepEqual(orders.scaleTemplate(tpl, 23.4), out, 'deterministic');
  // 25 x 1.1 x 2 is 55.00000000000001 in floating point: it must order 55, not 56 (fixture that fails without the rounding).
  assert.equal(orders.scaleTemplate({ waste_pct: 10, items: [{ name: 'x', per_sq: 2 }] }, 25)[0].qty, 55);
  assert.equal(orders.scaleTemplate(tpl, null)[0].qty, null, 'no squares: no quantity, never a guess');
});

test('save a signed order as a template, then start another job\'s order from it: scaled to 23.4 sq with the stored waste, whole units, catalog costs, logged; a second start is 409', async () => {
  const a = await tenant('otpl-owner@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const pid = await signProposal({ ...made, scope: a.scope });
  const order = await orders.orderFor(a.scope, pid);
  const shingles = order.groups.flatMap(g => g.items).find(i => i.name === 'Architectural shingles');
  assert.equal(shingles.qty, 28, '24.6 sq + 10% catalog waste = 27.06 -> 28');

  await assert.rejects(orders.saveOrderTemplate(a.scope, { proposal_id: pid, name: '' }), { statusCode: 400 });
  const saved = await a.must('order', { action: 'save-order-template', proposal: pid, name: 'Asphalt reroof order', waste_pct: '10' });
  assert.deepEqual([saved.base_squares, saved.waste_pct, saved.items], [24.6, 10, 3], "the three material lines of the Good option");
  await assert.rejects(orders.saveOrderTemplate(a.scope, { proposal_id: pid, name: 'Asphalt reroof order', waste_pct: '10' }), { statusCode: 409 });
  const tpl = await orders.readOrderTemplate(a.scope, saved.id);
  const perSq = tpl.items.find(i => i.name === 'Architectural shingles').per_sq;
  assert.equal(perSq, Math.round(28 / (24.6 * 1.1) * 1e6) / 1e6, 'units per square of roof before waste, 6 dp');

  // Another job measured at 23.4 squares, signed from the same proposal template.
  const j2 = await jobWithSquares(a, 23.4);
  const made2 = await proposals.createProposal(a.scope, { job_id: j2.job.id, template_id: f.template_id, measure_id: j2.measure_id });
  const pid2 = await signProposal({ ...made2, scope: a.scope });
  await q('UPDATE field_catalog SET cost_cents=9500 WHERE id=?', [f.catalog['Architectural shingles']]); // catalog moved since
  const started = await a.must('order', { action: 'start-from-template', proposal: pid2, template_id: saved.id });
  assert.deepEqual([started.template_id, started.squares, started.lines], [saved.id, 23.4, 3]);
  const rec = await orders.readOrderRecord(a.scope, pid2);
  const line = rec.lines.find(l => l.name === 'Architectural shingles');
  assert.equal(line.qty, Math.ceil(Number((23.4 * 1.1 * perSq).toFixed(6))), 'scaled by the stored 10% waste and rounded up');
  assert.equal(line.qty, 27);
  assert.equal(line.unit_cost_cents, 9500, 'the catalog cost as it is now, never the template\'s');
  assert.equal(rec.template_id, saved.id);
  for (const l of rec.lines) assert.ok(Number.isInteger(l.qty), `${l.name}: whole units`);
  const log = await one('SELECT said FROM field_log WHERE job_id=? AND said LIKE ?', [j2.job.id, '%started from template "Asphalt reroof order"%']);
  assert.ok(log, 'Job Log line'); assert.match(log.said, /scaled to 23\.4 sq \+ 10% waste/);
  await assert.rejects(orders.startOrderFromTemplate(a.scope, { proposal_id: pid2, template_id: saved.id }), { statusCode: 409 });

  // The order page lists the template and shows the scaled preview on a proposal with no record yet.
  const page = await a.b.get(`/field/order?project=${a.projectId}&proposal=${pid}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Asphalt reroof order/); assert.match(page.body, /Save this order as a template/);
  // Another tenant cannot read or use the template.
  const b = await tenant('otpl-other@example.com');
  await assert.rejects(orders.readOrderTemplate(b.scope, saved.id), { statusCode: 404 });
});

test('Roofr lane 2: an order with no proposal starts from a template on a job + measure, scales to the measured squares, and runs the status chain', async () => {
  const a = await tenant('otpl-nopro@example.com');
  const f = await seedRoofr(a);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const pid = await signProposal({ ...made, scope: a.scope });
  const saved = await a.must('order', { action: 'save-order-template', proposal: pid, name: 'No-proposal template', waste_pct: '10' });
  const j2 = await jobWithSquares(a, 23.4);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_proposals WHERE job_id=?', [j2.job.id])).n), 0, 'the job has no proposal at all');
  const started = await a.must('order', { action: 'start-from-template', job: String(j2.job.id), measure_id: String(j2.measure_id), template_id: String(saved.id) });
  assert.equal(started.proposal_id, null); assert.equal(started.squares, 23.4); assert.equal(started.status, 'draft');
  const rec = await orders.readOrderById(a.scope, started.order_id);
  assert.equal(rec.proposal_id, null); assert.equal(rec.measure_id, j2.measure_id); assert.equal(rec.job_id, j2.job.id);
  assert.equal(rec.lines.find(l => l.name === 'Architectural shingles').qty, 27, '23.4 sq scaled with the template waste, rounded up');
  // a job can hold more than one proposal-less order
  const second = await a.must('order', { action: 'start-from-template', job: String(j2.job.id), template_id: String(saved.id) });
  assert.notEqual(second.order_id, started.order_id);
  assert.equal(second.squares, 23.4, 'no measure picked: the job Squares field');
  assert.equal((await orders.listJobOrders(a.scope, j2.job.id)).length, 2);
  // the page, the CSV and the status chain work off the order id
  const page = await a.b.get(`/field/order?project=${a.projectId}&order=${started.order_id}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /MO-\d+/); assert.match(page.body, /no proposal/);
  const csv = await a.b.get(`/field/job-order/${started.order_id}/order.csv?project=${a.projectId}`);
  assert.equal(csv.statusCode, 200); assert.match(csv.body, /Architectural shingles/);
  const jobPage = await a.b.get(`/field/order?project=${a.projectId}&job=${j2.job.id}`);
  assert.equal(jobPage.statusCode, 200); assert.match(jobPage.body, /Material orders on this job/);
  await a.must('order', { action: 'set-order-status', order: String(started.order_id), status: 'sent' });
  const locked = await a.act('order', { action: 'save-lines', order: String(started.order_id), line_id: [String(rec.lines[0].id)], qty: ['1'] });
  assert.equal(locked.statusCode, 409);
  await a.must('order', { action: 'set-order-status', order: String(started.order_id), status: 'delivered' });
  const inv = await a.must('order', { action: 'set-order-status', order: String(started.order_id), status: 'invoiced' });
  assert.ok(inv.bills.length >= 1);
  const ap = await q('SELECT amount_cents, job_id, material_order_id FROM field_ap WHERE material_order_id=?', [started.order_id]);
  assert.equal(ap.length, inv.bills.length); assert.equal(Number(ap[0].job_id), j2.job.id);
  // another tenant cannot reach the order
  const b = await tenant('otpl-nopro-other@example.com');
  await assert.rejects(orders.readOrderById(b.scope, started.order_id), { statusCode: 404 });
  // a template with per-square lines and no squares anywhere is refused
  const bare = await a.must('board', { action: 'create', customer_name: 'No Sq', customer_email: 'nosq@example.com', address: '1 Bare St' });
  const refused = await a.act('order', { action: 'start-from-template', job: String(bare.id), template_id: String(saved.id) });
  assert.equal(refused.statusCode, 400);
});
