// Insurance Restoration Trades, Price Book, Priced System Batches & Assemblies Seeder tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-ins-pricebook-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';
import { loadInsurancePricebook } from '../src/field/insurance-pricebook.js';
import { ACTIONS, UNITS, QUANTITY_SOURCES } from '../src/field/estimating-math.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
let H;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team });
});
after(async () => {
  await app?.close();
  await closePool();
  fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true });
});
beforeEach(resetTables);

test('insurance price book pack carries 20 trades, 60+ multi-trade priced items, batches, and assemblies with integer cents', () => {
  const pack = loadInsurancePricebook();
  assert.ok(Array.isArray(pack.trades) && pack.trades.length >= 20, `expected >=20 trades, got ${pack.trades?.length}`);
  assert.ok(Array.isArray(pack.items) && pack.items.length >= 60, `expected >=60 items, got ${pack.items?.length}`);
  assert.ok(Array.isArray(pack.batches) && pack.batches.length >= 8, `expected >=8 batches, got ${pack.batches?.length}`);
  assert.ok(Array.isArray(pack.assemblies) && pack.assemblies.length >= 6, `expected >=6 assemblies, got ${pack.assemblies?.length}`);

  const tradeNames = new Set(pack.trades.map((t) => t.name));
  for (const tr of pack.trades) {
    assert.ok(tr.name && tr.name.length <= 60);
    assert.ok(Number.isSafeInteger(tr.hourly_rate_cents) && tr.hourly_rate_cents > 0, `bad rate on ${tr.name}`);
  }

  const codes = new Set();
  const names = new Set();
  for (const it of pack.items) {
    assert.ok(it.item_code && !codes.has(it.item_code), `duplicate or missing item_code: ${it.item_code}`);
    assert.ok(it.name && !names.has(it.name.toLowerCase()), `duplicate or missing name: ${it.name}`);
    codes.add(it.item_code);
    names.add(it.name.toLowerCase());
    assert.ok(UNITS.includes(it.estimate_unit), `bad estimate_unit ${it.estimate_unit} on ${it.item_code}`);
    assert.ok(ACTIONS.includes(it.default_action), `bad default_action ${it.default_action} on ${it.item_code}`);
    assert.ok(!it.quantity_source || QUANTITY_SOURCES.includes(it.quantity_source), `bad quantity_source ${it.quantity_source} on ${it.item_code}`);
    assert.ok(tradeNames.has(it.trade), `item ${it.item_code} references unknown trade ${it.trade}`);
    for (const k of ['unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents']) {
      if (it[k] != null) assert.ok(Number.isSafeInteger(it[k]) && it[k] >= 0, `bad ${k} on ${it.item_code}`);
    }
    const sumCents = (it.unit_materials_cents || 0) + (it.unit_labor_cents || 0) + (it.unit_equipment_cents || 0) + (it.unit_market_cents || 0);
    assert.ok(sumCents > 0, `expected positive unit price on ${it.item_code}`);
  }

  // Includes benchmark roofing items + R&R items
  assert.ok(codes.has('RFG-PNL29'));
  assert.ok(codes.has('RFG-HDZ'));
  assert.ok(codes.has('RFG-TPO'));
  assert.ok(pack.items.some((i) => i.default_action === 'remove_replace'));
});

test('MCP field_trade_seed and field_pricebook_seed enforce confirm=true and route cleanly', () => {
  assert.ok(toRestCall('field_trade_seed', { project: 1 }).local?.isError);
  assert.ok(toRestCall('field_pricebook_seed', { project: 1 }).local?.isError);

  const ts = toRestCall('field_trade_seed', { confirm: true, project: 5 });
  assert.equal(ts.path, '/api/v1/tools/field/trades');
  assert.equal(ts.body.action, 'seed-trades');

  const ps = toRestCall('field_pricebook_seed', { confirm: true, project: 5 });
  assert.equal(ps.path, '/api/v1/tools/field/catalog');
  assert.equal(ps.body.action, 'seed-pricebook');
});

test('seeding from /field/estimate or /field/catalog is idempotent, preserves user-edited prices, isolates tenants, and prices dropped batches', async () => {
  const t = await H.tenant('ins-pb-owner@example.com');
  const other = await H.tenant('ins-pb-other@example.com');
  const f = await seedRoofr(t);

  // Non-money role is refused 403
  const crew = await H.withRole(t, 'ins-pb-crew@example.com', ['jobs.view'], 'Crew Only');
  const denied = await crew.b.post(`/field/trades?project=${t.projectId}`, { project: t.projectId, action: 'seed-trades' });
  assert.equal(denied.statusCode, 403);

  // Start an estimate and load the starter price book directly from /field/estimate
  const created = await t.must('estimates', { action: 'create', job_id: f.job.id, name: '100 Main Claim', kind: 'structure' });
  const seeded = await t.must('estimate', { id: created.id, action: 'load-starter-pricebook' });
  assert.ok(seeded.trades.created >= 20);
  assert.ok(seeded.items.created >= 60);
  assert.ok(seeded.batches.created >= 8);
  assert.ok(seeded.assemblies.created >= 6);

  // Zero rows leaked into other tenant
  const otherTrades = await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=?', [other.workspaceId, other.projectId]);
  const otherCatalog = await q('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=?', [other.workspaceId, other.projectId]);
  assert.equal(otherTrades.length, 0);
  assert.equal(otherCatalog.length, 0);

  // User edits Roofer hourly rate and RFG-PNL29 material price; re-seeding preserves user edits
  const roofer = (await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=? AND name=?', [t.workspaceId, t.projectId, 'Roofer']))[0];
  assert.ok(roofer);
  await t.b.post(`/field/trades?project=${t.projectId}`, { project: t.projectId, action: 'save', id: roofer.id, name: 'Roofer', rate: '88.00' });
  const pnl = (await q('SELECT id, revision FROM field_catalog WHERE workspace_id=? AND project_id=? AND item_code=?', [t.workspaceId, t.projectId, 'RFG-PNL29']))[0];
  assert.ok(pnl);
  await q('UPDATE field_catalog SET unit_materials_cents=199 WHERE id=? AND workspace_id=? AND project_id=?', [pnl.id, t.workspaceId, t.projectId]);

  const reseeded = await t.must('catalog', { action: 'seed-pricebook' });
  assert.equal(reseeded.trades.created, 0);
  assert.equal(reseeded.items.created, 0);
  const rooferAfter = (await q('SELECT hourly_rate_cents FROM field_trades WHERE id=? AND workspace_id=? AND project_id=?', [roofer.id, t.workspaceId, t.projectId]))[0];
  const pnlAfter = (await q('SELECT unit_materials_cents FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [pnl.id, t.workspaceId, t.projectId]))[0];
  assert.equal(Number(rooferAfter.hourly_rate_cents), 8800);
  assert.equal(Number(pnlAfter.unit_materials_cents), 199);

  // Attach roof area with measure and drop the 29ga Ribbed Metal Roof System batch -> lines calculate real RCV
  let doc = await t.read('estimate', `&id=${created.id}`);
  const areaRes = await t.must('estimate', {
    id: created.id,
    revision: doc.extra.estimate.revision,
    action: 'area-save',
    area: JSON.stringify({ kind: 'roof', name: 'Main Roof', measure_id: f.measure_id }),
  });
  const roofAreaId = areaRes.area.id;
  doc = await t.read('estimate', `&id=${created.id}`);
  const metalBatch = (doc.extra.batches || []).find((b) => b.name.includes('29ga Ribbed Metal Roof'));
  assert.ok(metalBatch, 'expected 29ga Ribbed Metal Roof batch on estimate view');
  await t.must('estimate', {
    id: created.id,
    revision: doc.extra.estimate.revision,
    action: 'batch-drop',
    batch_id: metalBatch.id,
    area_id: roofAreaId,
  });
  doc = await t.read('estimate', `&id=${created.id}`);
  assert.ok(doc.extra.items.length >= 6);
  assert.ok(doc.extra.totals.rcv_cents > 100000, `expected RCV > $1,000, got ${doc.extra.totals.rcv_cents}`);
});
