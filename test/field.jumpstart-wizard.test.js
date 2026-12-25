// test/field.jumpstart-wizard.test.js - RX-w6-42: the Jumpstart wizard on the Catalog page against the database. Preview writes nothing,
// Save adds the picked brands' items with no price, twice is the same as once, an existing item is never touched, another workspace is
// never read or changed, and a role without money.edit is refused. Real app, real test database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-jumpstart-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const R = await import('../src/field/roof-parts.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const count = async (t) => Number((await one('SELECT COUNT(*) AS n FROM field_catalog WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n);

test('preview by GET lists the picked brands and writes nothing', async () => {
  const t = await H.tenant();
  const page = await t.read('catalog', '&jbrand=GAF&jbrand=IKO');
  const js = page.extra.jumpstart;
  assert.equal(js.brands.length, 11);
  assert.deepEqual(js.selected, ['GAF', 'IKO']);
  assert.equal(js.preview.items.length, 22);
  assert.ok(js.preview.items.every((i) => i.price === null && i.already === false));
  assert.equal(await count(t), 0, 'a preview saves nothing');
  const none = await t.read('catalog');
  assert.equal(none.extra.jumpstart.preview, null);
  const html = await t.html(`/field/catalog?project=${t.projectId}&jbrand=GAF`);
  assert.match(html, /Jumpstart wizard/); assert.match(html, /Save 12 items to the catalog/); assert.match(html, /GAF Timberline HDZ Shingles SG/); assert.match(html, /02GASTZ3CH/);
});

test('Save adds the picked brands with no price, keeps the source SKUs, and twice is the same as once', async () => {
  const t = await H.tenant();
  const r = await t.must('catalog', { action: 'jumpstart-save', brands: 'GAF|IKO' });
  assert.deepEqual([r.created, r.skipped, r.total], [22, 0, 22]);
  assert.equal(await count(t), 22);
  const rows = await q('SELECT name, cost_cents, supplier, sku, notes FROM field_catalog WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]);
  assert.ok(rows.every((x) => x.cost_cents === null && x.supplier === null), 'no price and no supplier');
  const hdz = rows.find((x) => x.name === 'GAF Timberline HDZ Shingles SG');
  assert.equal(hdz.sku, '02GASTZ3CH'); assert.match(hdz.notes, /^Brand: GAF\./); assert.match(hdz.notes, /ABC 02GASTZ3CH/);
  const again = await t.must('catalog', { action: 'jumpstart-save', brands: 'GAF|IKO' });
  assert.equal(again.created, 0); assert.equal(await count(t), 22);
  const after = (await t.read('catalog', '&jbrand=GAF')).extra.jumpstart;
  assert.equal(after.brands.find((b) => b.brand === 'GAF').loaded, 12);
  assert.equal(after.preview.new_count, 0);
});

test('an item that exists is never touched: its price, coverage and supplier stay the owner\'s', async () => {
  const t = await H.tenant();
  await t.must('catalog', { action: 'create', name: 'GAF Pro-Start Starter Shingles', unit: 'bundle', coverage: '99', cost: '41.25', supplier: 'My yard' });
  const r = await t.must('catalog', { action: 'jumpstart-save', brands: 'GAF' });
  assert.equal(r.created, 11); assert.equal(r.skipped, 1);
  const mine = await one("SELECT cost_cents, coverage, supplier FROM field_catalog WHERE workspace_id=? AND project_id=? AND name='GAF Pro-Start Starter Shingles'", [t.workspaceId, t.projectId]);
  assert.deepEqual([Number(mine.cost_cents), Number(mine.coverage), mine.supplier], [4125, 99, 'My yard']);
});

test('refusals: no brand, an unknown brand, and a role with money.view but not money.edit change nothing', async () => {
  const t = await H.tenant();
  assert.equal((await t.act('catalog', { action: 'jumpstart-save' })).statusCode, 400);
  assert.equal((await t.act('catalog', { action: 'jumpstart-save', brands: 'Nope|<b>x</b>' })).statusCode, 400);
  const viewer = await H.withRole(t, 'viewer@example.com', ['jobs.view', 'money.view']);
  const denied = await viewer.act('catalog', { action: 'jumpstart-save', brands: 'GAF' });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(await count(t), 0);
  assert.equal((await viewer.read('catalog', '&jbrand=GAF')).extra.jumpstart.preview.items.length, 12, 'money.view may preview');
});

test('tenant isolation: another workspace sees none of this one catalog and keeps its own', async () => {
  const a = await H.tenant('a@jumpstart.test');
  const b = await H.tenant('b@jumpstart.test');
  await a.must('catalog', { action: 'jumpstart-save', brands: 'GAF' });
  assert.equal(await count(b), 0);
  const bv = (await b.read('catalog', '&jbrand=GAF')).extra.jumpstart;
  assert.equal(bv.brands.find((x) => x.brand === 'GAF').loaded, 0, 'the other workspace\'s items are not counted');
  assert.equal(bv.preview.new_count, 12);
  await b.must('catalog', { action: 'jumpstart-save', brands: ['GAF'] });
  assert.equal(await count(a), 12); assert.equal(await count(b), 12);
  assert.equal(R.JUMPSTART_ITEMS.filter((i) => i.brand === 'GAF').length, 12);
});

test('supplier CSV matches the selected supplier SKU and purchase unit, previews without writing, and concurrent saves preserve existing costs', async () => {
  const t = await H.tenant();
  const sheet = { brands: 'GAF', supplier: 'QXO', price_csv: 'sku,unit,cost\n729646,bundle,41.25\n353731,bundle,0\n10643,bundle,999\n' };
  const preview = await t.must('catalog', { action: 'jumpstart-preview', ...sheet });
  const byName = name => preview.items.find(i => i.name === name);
  assert.equal(byName('GAF Timberline HDZ Shingles SG').price, 4125);
  assert.equal(byName('GAF Pro-Start Starter Shingles').price, 0);
  assert.equal(byName('GAF WeatherWatch Ice and Water Shield').price, null);
  assert.equal(await count(t), 0);
  const attempts = await Promise.all([1,2].map(() => t.must('catalog', { action: 'jumpstart-save', ...sheet })));
  assert.deepEqual(attempts.map(r => r.created).sort((a,b)=>a-b), [0,12]);
  const saved = await one("SELECT sku,supplier,cost_cents FROM field_catalog WHERE workspace_id=? AND project_id=? AND name='GAF Timberline HDZ Shingles SG'", [t.workspaceId,t.projectId]);
  assert.deepEqual([saved.sku,saved.supplier,Number(saved.cost_cents)], ['729646','QXO',4125]);
  const invalid = await t.act('catalog', { action: 'jumpstart-save', ...sheet, price_csv: 'sku,unit,cost\n729646,bundle,40\n729646,bundle,50' });
  assert.equal(invalid.statusCode, 400);
  assert.equal(await count(t), 12);
});
