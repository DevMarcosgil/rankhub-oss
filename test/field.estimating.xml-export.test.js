// Synthetic export check: app preview, download bytes and stored hash must use
// the same quantity-mode calculation and estimate revision.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const est = await import('../src/field/estimating.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('XML exports typed and geometry quantities from the same computation as the estimate', async () => {
  const t = await H.tenant('estimate-xml-export@example.com');
  const job = await t.must('board', { action: 'create', customer_name: 'Synthetic XML', customer_email: 'fixture@example.com', address: '12 Test Lane' });
  const made = await est.createEstimate(t.scope, { job_id: job.id, name: 'XML quantity fixture', layout: { waste_mode: 'quantity' } });
  const room = await est.saveArea(t.scope, { id: made.id, revision: made.revision, area: {
    kind: 'room', name: 'Fixture room', geometry: { length_ft: 10, width_ft: 10, height_ft: 8 },
  } });
  const saved = await est.saveItems(t.scope, { id: made.id, revision: room.revision, items: [
    { description: 'Typed waste', unit: 'SF', quantity: 10, waste_pct: 10, unit_materials_cents: 200 },
    { area_id: room.area.id, description: 'Room waste', unit: 'SF', quantity_source: 'Floor', quantity_multiplier: 0.5, waste_pct: 10, unit_materials_cents: 200 },
  ] });

  const visible = await est.readEstimate(t.scope, made.id);
  const [typed, geometry] = ['Typed waste', 'Room waste'].map(description => visible.items.find(l => l.description === description));
  assert.equal(typed.quantity, 11);
  assert.equal(geometry.quantity, 55); // 100 SF × 0.5 × 1.10, not the raw room area.
  assert.equal(typed.total_cents, 2200);
  assert.equal(geometry.total_cents, 11000);

  const response = await t.b.get(`/field/estimate/${made.id}.xml?project=${t.projectId}`);
  assert.equal(response.statusCode, 200, response.body);
  assert.match(response.headers['content-type'], /^application\/xml/);
  const lines = response.body.match(/<Item>[\s\S]*?<\/Item>/g) || [];
  assert.equal(lines.length, 2);
  for (const expected of [typed, geometry]) {
    const item = lines.find(x => x.includes(`<ItemDescription>${expected.description}</ItemDescription>`));
    assert.ok(item, expected.description);
    assert.ok(item.includes(`<Quantity>${expected.quantity}</Quantity>`), item);
    assert.ok(item.includes('<UnitMaterials>2.00</UnitMaterials>'), item);
  }
  const hash = createHash('sha256').update(response.body).digest('hex');
  assert.equal(response.headers['x-content-sha256'], hash);
  const row = await one('SELECT revision, status, xml_sha256 FROM field_estimates WHERE id = ?', [made.id]);
  assert.equal(Number(row.revision), saved.revision);
  assert.equal(row.status, 'draft');
  assert.equal(row.xml_sha256, hash);
});
