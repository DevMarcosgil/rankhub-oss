/**
 * REAL-STORE Integration & Contract Tests for Sketch Pro
 *
 * Exercises the REAL `src/field/estimating.js` store, `src/field/sketch-pro-store.js`,
 * `src/routes/sketch-pro-plugin.js`, and MariaDB tables (`field_estimates`,
 * `field_estimate_sketches`, `field_estimate_items`).
 *
 * Test fixture uses Project 22 naming ("Bluegrass Test Services LLC") only.
 * Run against local MariaDB:
 *   node --test test/field.sketch-pro-store.test.js
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { q, closePool } from '../src/db.js';
import { createWorkspaceWithOwner } from '../src/auth.js';
import { createJobTx } from '../src/field/store.js';
import * as est from '../src/field/estimating.js';
import {
  SKETCH_PRO_KIND,
  loadSketchPro,
  saveSketchPro,
  transferSketchLinesToEstimate,
} from '../src/field/sketch-pro-store.js';
import sketchProPlugin from '../src/routes/sketch-pro-plugin.js';

const ok = await dbAvailable();
before(() => assert.ok(ok, 'private test database must be available'));
beforeEach(resetTables);
after(closePool);

async function setupProject22Estimate(email = 'sketch-pro-p22@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email,
    password: 'long-enough-local-only',
    workspaceName: 'Bluegrass Test Services LLC',
  });
  const p = await q(
    'INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [workspaceId, 'Bluegrass Test Services LLC', 'bluegrasstest.example']
  );
  const scope = { workspaceId, userId, projectId: Number(p.insertId), role: 'owner' };
  const job = await createJobTx(scope, {
    customer_name: 'Bluegrass Test Customer',
    address: '22 Test Lane, Lexington, KY 40507',
  });
  const estimate = await est.createEstimate(scope, {
    job_id: job.id,
    name: 'Sketch Pro P22 Contract Estimate',
    kind: 'structure',
  });
  return { scope, job, estimate };
}

test('S01: Persistence round-trip — save Sketch Pro JSON, read back byte-identical, scoped to workspace/project/estimate', async () => {
  const { scope, estimate } = await setupProject22Estimate('sketch-rt@example.com');
  const other = await setupProject22Estimate('sketch-other@example.com');

  const payload = {
    schemaVersion: 'sketch-pro-2.3',
    projectId: scope.projectId,
    estimateId: estimate.id,
    viewMode: 'ros',
    levels: [{ id: 'lvl_1', name: 'Main Level' }],
    rooms: [
      { id: 'r1', levelId: 'lvl_1', name: 'Kitchen', x: 0, y: 0, wIn: 168, hIn: 144, ceilingIn: 96 },
      { id: 'r2', levelId: 'lvl_1', name: 'Master Bath', x: 168, y: 0, wIn: 120, hIn: 96, ceilingIn: 96 },
    ],
    fixtures: [{ id: 'fx1', roomId: 'r1', key: 'kitchen_sink', x: 24, y: 0, rotationDeg: 0 }],
    wetZones: [{ id: 'wz1', roomId: 'r1', label: 'North Wall Moisture' }],
    photoPins: [{ id: 'pin1', roomId: 'r1', tag: 'Water', caption: 'Under sink leak' }],
  };

  const saved = await saveSketchPro(scope, estimate.id, payload);
  assert.equal(saved.ok, true);
  assert.equal(saved.kind, SKETCH_PRO_KIND);
  assert.equal(saved.revision, 1);
  assert.equal(saved.roomCount, 2);

  // Read back byte-identical
  const loaded = await loadSketchPro(scope, estimate.id);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.found, true);
  assert.equal(loaded.revision, 1);
  assert.equal(JSON.stringify(loaded.payload), JSON.stringify(payload));

  // Verify real DB row lives in field_estimate_sketches under kind='sketch-pro'
  const dbRows = await q(
    'SELECT workspace_id, project_id, estimate_id, kind, revision FROM field_estimate_sketches WHERE estimate_id=?',
    [estimate.id]
  );
  assert.equal(dbRows.length, 1);
  assert.equal(Number(dbRows[0].workspace_id), scope.workspaceId);
  assert.equal(Number(dbRows[0].project_id), scope.projectId);
  assert.equal(dbRows[0].kind, 'sketch-pro');

  // Cross-tenant isolation: another workspace/project gets 404 on estimate lookup
  await assert.rejects(
    () => loadSketchPro(other.scope, estimate.id),
    (err) => err.statusCode === 404
  );

  // Second save updates in place and bumps sketch revision
  const updated = { ...payload, rooms: payload.rooms.slice(0, 1) };
  const saved2 = await saveSketchPro(scope, estimate.id, updated);
  assert.equal(saved2.revision, 2);
  const loaded2 = await loadSketchPro(scope, estimate.id);
  assert.equal(JSON.stringify(loaded2.payload), JSON.stringify(updated));
});

test('S02: Transfer contract against REAL estimating.js store — items, null unit prices, totals & revision match hand-added line', async () => {
  const { scope, estimate } = await setupProject22Estimate('sketch-xfer@example.com');
  const beforeRead = await est.readEstimate(scope, estimate.id);
  assert.equal(beforeRead.items.length, 0);
  const rev0 = beforeRead.estimate.revision;

  const linesToTransfer = [
    { trade: 'Flooring', description: 'LVP Flooring (Kitchen)', qty: 168, unit: 'SF', formula: "14' x 12'", unit_price_cents: 499 },
    { trade: 'Drywall', description: '2ft Flood Cut Drywall', qty: 48, unit: 'SF', formula: '24 LF x 2 ft', unit_price_cents: null },
    { trade: 'Trim', description: 'Baseboard Moulding', qty: 49, unit: 'LF', formula: 'Perimeter minus 3ft door' },
  ];

  const transferred = await transferSketchLinesToEstimate(scope, estimate.id, {
    viewMode: 'ros',
    lines: linesToTransfer,
  });

  assert.equal(transferred.ok, true);
  assert.equal(transferred.insertedCount, 3);
  assert.equal(transferred.zeroInventedPrices, true);
  assert.equal(transferred.revision, rev0 + 1);
  assert.match(transferred.redirectUrl, /&tab=estimate&ui=ros$/);

  // Read back through the REAL estimating.js store
  const afterTransfer = await est.readEstimate(scope, estimate.id);
  assert.equal(afterTransfer.estimate.revision, rev0 + 1);
  assert.equal(afterTransfer.items.length, 3);

  assert.equal(afterTransfer.items[0].description, 'LVP Flooring (Kitchen)');
  assert.equal(afterTransfer.items[0].quantity, 168);
  assert.equal(afterTransfer.items[0].unit, 'SF');
  assert.equal(afterTransfer.items[0].trade, 'Flooring');
  assert.match(afterTransfer.items[0].note, /14' x 12'/);

  // Verify raw field_estimate_items JSON keeps all four unit_*_cents null (zero invented prices)
  const rawRows = await q(
    'SELECT id, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=? ORDER BY id',
    [estimate.id, scope.workspaceId, scope.projectId]
  );
  assert.equal(rawRows.length, 3);
  for (const r of rawRows) {
    const data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
    assert.equal(data.unit_materials_cents ?? null, null);
    assert.equal(data.unit_labor_cents ?? null, null);
    assert.equal(data.unit_equipment_cents ?? null, null);
    assert.equal(data.unit_market_cents ?? null, null);
  }

  // Compare revision & totals behavior against a hand-added unpriced line via est.saveItems
  const handAdded = await est.saveItems(scope, {
    id: estimate.id,
    revision: afterTransfer.estimate.revision,
    item: {
      kind: 'item',
      description: 'Hand-Added Primer Coat',
      trade: 'Paint',
      unit: 'SF',
      quantity_source: 'typed',
      quantity: 320,
      unit_materials_cents: null,
      unit_labor_cents: null,
      unit_equipment_cents: null,
      unit_market_cents: null,
    },
  });
  assert.equal(handAdded.revision, afterTransfer.estimate.revision + 1);
  assert.equal(handAdded.totals.subtotal_cents, afterTransfer.totals.subtotal_cents);
  assert.equal(handAdded.totals.rcv_cents, afterTransfer.totals.rcv_cents);
});

test('S03: Flag-OFF — with SKETCH_PRO unset, sketchProPlugin mounts zero routes (404 on all endpoints)', async () => {
  const prev = process.env.SKETCH_PRO;
  delete process.env.SKETCH_PRO;
  try {
    const Fastify = (await import('fastify')).default;
    const app = Fastify({ logger: false });
    await app.register(sketchProPlugin);

    const r1 = await app.inject({ method: 'GET', url: '/field/estimate/1/sketch?project=22' });
    const r2 = await app.inject({ method: 'POST', url: '/field/estimate/1/sketch?project=22', payload: { rooms: [] } });
    const r3 = await app.inject({ method: 'POST', url: '/field/estimate/1/lines/from-sketch?project=22', payload: { lines: [] } });
    assert.equal(r1.statusCode, 404);
    assert.equal(r2.statusCode, 404);
    assert.equal(r3.statusCode, 404);
    await app.close();
  } finally {
    if (prev !== undefined) process.env.SKETCH_PRO = prev;
  }
});
