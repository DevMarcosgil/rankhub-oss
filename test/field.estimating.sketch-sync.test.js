// Sketch -> estimate sync (Missing Features Register row 909): saving a sketch moves the quantities of the lines that
// follow the sketch (quantity_source set, attached to the room's area), never a quantity typed by hand; a partition
// wall drawn inside a room feeds its wall quantity (row 907); a room removed from the drawing removes its area.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { q, closePool } from '../src/db.js';
import { createWorkspaceWithOwner } from '../src/auth.js';
import { createJobTx } from '../src/field/store.js';
import * as est from '../src/field/estimating.js';
const ok = await dbAvailable();
before(() => assert.ok(ok, 'private test database must be available'));
beforeEach(resetTables);
after(closePool);

const roomRow = (w, partitions) => ({
  id: 'r1', type: 'area', vertices_pt: [[0, 0], [w, 0], [w, 10], [0, 10]],
  appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'room', name: 'Living', ceiling_ft: 8, ...(partitions ? { partitions } : {}) } },
});

async function setup(email = 'sync@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'long-enough-local-only', workspaceName: 'Sync test' });
  const p = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Local sync', 'sync.example']);
  const scope = { workspaceId, userId, projectId: Number(p.insertId), role: 'owner' };
  const job = await createJobTx(scope, { customer_name: 'Synthetic', address: '1 Test Road' });
  const estimate = await est.createEstimate(scope, { job_id: job.id, name: 'Sync', kind: 'structure' });
  return { scope, estimate };
}

async function line(scope, id, revision, item) {
  const r = await est.saveItems(scope, { id, revision, item: { kind: 'item', description: 'Line', action: 'replace', unit: 'SF', unit_materials_cents: 100, ...item } });
  return r;
}

test('a sketch-linked line follows a room resize on sketch save; a typed line does not move', async () => {
  const { scope, estimate: e } = await setup();
  const s1 = await est.saveSketch(scope, { id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomRow(10)] } });
  const areaId = s1.areas[0].id;
  assert.equal(s1.areas[0].quantities.Floor, 100);
  assert.equal(s1.areas[0].quantities.Walls, 320); // 40 ft perimeter x 8 ft
  let rev = s1.revision;
  rev = (await line(scope, e.id, rev, { description: 'Flooring', area_id: areaId, quantity_source: 'Floor' })).revision;
  rev = (await line(scope, e.id, rev, { description: 'Drywall', area_id: areaId, quantity_source: 'Walls' })).revision;
  rev = (await line(scope, e.id, rev, { description: 'Typed', area_id: areaId, quantity_source: 'typed', quantity: 55 })).revision;
  // The page saves the drawing it loaded (the server writes each room's area_id back into the stored
  // drawing and the page adopts it), so the resize goes out on that same markup, only wider.
  const stored = await est.getSketch(scope, { id: e.id, kind: 'floor' });
  const resized = { ...stored.sketch.data.markups[0], vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]] };
  const s2 = await est.saveSketch(scope, { id: e.id, revision: rev, kind: 'floor', data: { markups: [resized] } });
  assert.equal(s2.areas[0].quantities.Floor, 120);
  const read = await est.readEstimate(scope, e.id);
  const byDesc = Object.fromEntries(read.items.map((i) => [i.description, i]));
  assert.equal(byDesc.Flooring.quantity, 120);
  assert.equal(byDesc.Drywall.quantity, 352); // 44 ft perimeter x 8 ft
  assert.equal(byDesc.Typed.quantity, 55);
});

test('a partition wall inside the room feeds the wall quantities on save', async () => {
  const { scope, estimate: e } = await setup();
  const s1 = await est.saveSketch(scope, { id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomRow(20, [{ id: 'w1', a: [5, 0], b: [5, 10], height_ft: 8 }])] } });
  assert.equal(s1.areas[0].quantities.Partitions, 160); // 10 ft x 8 ft, both faces
  assert.equal(s1.areas[0].quantities.Walls, 640); // 480 room walls + 160 partition
  const saved = await est.getSketch(scope, { id: e.id, kind: 'floor' });
  assert.equal(saved.sketch.data.markups[0].appearance.attrs.partitions[0].height_ft, 8);
});

test('a bad partition is refused at save, and the sketch is unchanged', async () => {
  const { scope, estimate: e } = await setup();
  await assert.rejects(
    () => est.saveSketch(scope, { id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomRow(10, [{ id: 'w1', a: [1, 1], b: [2, 2], height_ft: 99 }])] } }),
    (err) => err.statusCode === 400,
  );
  const read = await est.readEstimate(scope, e.id);
  assert.equal(read.areas.length, 0);
});

test('a room removed from the drawing removes its area and unlinks its lines', async () => {
  const { scope, estimate: e } = await setup();
  const s1 = await est.saveSketch(scope, { id: e.id, revision: e.revision, kind: 'floor', data: { markups: [roomRow(10)] } });
  const areaId = s1.areas[0].id;
  const rev = (await line(scope, e.id, s1.revision, { description: 'Flooring', area_id: areaId, quantity_source: 'Floor' })).revision;
  const s2 = await est.saveSketch(scope, { id: e.id, revision: rev, kind: 'floor', data: { markups: [] } });
  assert.equal(s2.areas.length, 0);
  const read = await est.readEstimate(scope, e.id);
  assert.equal(read.areas.length, 0);
  assert.equal(read.items[0].area_id, null);
});
