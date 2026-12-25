// test/r13-sales.supplier-defaults.test.js — r13 Roofr #39 (2026-10-06): a default supplier per project and per catalog
// category, used when a material order line has no supplier of its own. A line's own supplier always wins. Synthetic data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r13-supp-'));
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
const catalog = await import('../src/field/catalog.js');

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

test('supplierFor (pure): own supplier wins, then the category default (any case), then the project default, else blank', () => {
  const d = [{ category: '', supplier: 'House Supply' }, { category: 'Ventilation', supplier: 'Vent Co' }];
  assert.equal(catalog.supplierFor('ABC Supply', 'ventilation', d), 'ABC Supply');
  assert.equal(catalog.supplierFor('', 'VENTILATION', d), 'Vent Co');
  assert.equal(catalog.supplierFor(null, 'Shingles', d), 'House Supply');
  assert.equal(catalog.supplierFor('', null, []), '');
});

test('order lines without a supplier take the category default, else the project default; the record keeps it; another project is untouched', async () => {
  const a = await tenant('supp-owner@example.com');
  const f = await seedRoofr(a);
  // Best has the Ridge vent (no supplier in the catalog). Price it, sign Best, then set the category and the defaults.
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=?', [f.catalog['Ridge vent']]);
  const made = await proposals.createProposal(a.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(a.scope, { id: made.id, revision: 1 });
  const r = await createBrowser(app).post(`${sent.public_path}/sign?format=json`, { ...SIGNER, option: 'best', signature_png: PNG_1PX, hash: sent.pdf_sha256 });
  assert.equal(r.statusCode, 200, r.body);
  const before = await orders.orderFor(a.scope, made.id);
  assert.ok(before.groups.some(g => g.supplier === orders.NO_SUPPLIER), 'no defaults yet: "No supplier set"');

  const item = await catalog.readCatalogItem(a.scope, f.catalog['Ridge vent']);
  await a.must('catalog', { action: 'update', item_id: item.id, revision: item.revision, name: 'Ridge vent', category: 'Ventilation' });
  assert.equal((await catalog.readCatalogItem(a.scope, f.catalog['Ridge vent'])).category, 'Ventilation');
  await a.must('catalog', { action: 'supplier-default', category: 'ventilation', supplier: 'Vent Co' });
  await a.must('catalog', { action: 'supplier-default', category: '', supplier: 'House Supply' });
  assert.deepEqual(await catalog.listSupplierDefaults(a.scope), [{ category: '', supplier: 'House Supply' }, { category: 'ventilation', supplier: 'Vent Co' }]);

  let o = await orders.orderFor(a.scope, made.id);
  const where = name => o.groups.find(g => g.items.some(i => i.name === name))?.supplier;
  assert.equal(where('Ridge vent'), 'Vent Co', 'category default');
  assert.equal(where('Drip edge 10 ft'), 'Local lumber yard', 'own supplier wins');
  assert.equal(where('Architectural shingles'), 'ABC Supply');
  assert.ok(!o.groups.some(g => g.supplier === orders.NO_SUPPLIER));

  await a.must('catalog', { action: 'supplier-default', category: 'ventilation', supplier: '' }); // removes it
  o = await orders.orderFor(a.scope, made.id);
  assert.equal(where('Ridge vent'), 'House Supply', 'project default after the category default is removed');

  await orders.startOrder(a.scope, { proposal_id: made.id });
  const rec = await orders.readOrderRecord(a.scope, made.id);
  assert.equal(rec.lines.find(l => l.name === 'Ridge vent').supplier, 'House Supply', 'the record keeps the default it started with');
  const csv = (await orders.orderCsv(a.scope, made.id)).csv;
  assert.match(csv, /House Supply,Ridge vent/);

  // The catalog page shows the defaults; another tenant has none and cannot see these.
  const page = await a.b.get(`/field/catalog?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Default suppliers/); assert.match(page.body, /House Supply/);
  const b = await tenant('supp-other@example.com');
  assert.deepEqual(await catalog.listSupplierDefaults(b.scope), []);
});
