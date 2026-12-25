// test/field.jumpstart-wizard.pure.test.js - RX-w6-42, no database. The Jumpstart wizard's data: the 11 brands and 109 items are the ones
// already carried from Roofr's material list; SKUs are the list's own; no price, SKU or supplier is made up; the plan marks what is already there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const R = await import('../src/field/roof-parts.js');
const { BRAND_ROWS } = await import('../src/field/roof-parts-brands.js');
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the wizard offers the 11 brands of the source list, in its order, over its 109 items', () => {
  assert.deepEqual(R.JUMPSTART_BRANDS, ['Atlas', 'CertainTeed', 'GAF', 'IKO', 'Lomanco', 'Malarkey', 'Owens Corning', 'Tamko', 'Topshield', 'TRI-BUILT', 'Generic']);
  assert.equal(R.JUMPSTART_ITEMS.length, 109);
  assert.equal(R.JUMPSTART_ITEMS.length, BRAND_ROWS.length);
  const list = R.jumpstartBrandList(new Set());
  assert.equal(list.reduce((n, b) => n + b.count, 0), 109);
  assert.deepEqual(list.find((b) => b.brand === 'GAF'), { brand: 'GAF', count: 12, loaded: 0 });
});

test('every SKU is the source list SKU; nothing is invented: no price, no supplier, no SKU where the source has none', () => {
  const gaf = R.JUMPSTART_ITEMS.find((i) => i.name === 'GAF Timberline HDZ Shingles SG');
  assert.deepEqual([gaf.abc, gaf.qxo, gaf.srs], ['02GASTZ3CH', '729646', 'GAF0433070SF']);
  const noSrs = R.JUMPSTART_ITEMS.find((i) => i.name === "CertainTeed Roofing 12\" x 4' Filtered Ridge Vent");
  assert.equal(noSrs.srs, '', 'a blank SKU in the source stays blank');
  BRAND_ROWS.forEach((r, i) => {
    const it = R.JUMPSTART_ITEMS[i];
    assert.deepEqual([it.brand, it.name, it.abc, it.qxo, it.srs], [r[0], r[1], r[4] || '', r[5] || '', r[6] || '']);
    const row = R.partRow(it.part);
    assert.equal(row.cost_cents, null, `${it.name} has no price`);
    assert.equal(row.supplier, null, `${it.name} has no supplier`);
    assert.ok(!row.sku || [r[4], r[5], r[6]].includes(row.sku), `${it.name} SKU comes from the source`);
  });
});

test('brandsFromInput: an array, a pipe or comma list, any case; unknown names are dropped; list order, each once', () => {
  assert.deepEqual(R.brandsFromInput(['iko', 'GAF', 'iko']), ['GAF', 'IKO']);
  assert.deepEqual(R.brandsFromInput('GAF|Owens Corning, tamko'), ['GAF', 'Owens Corning', 'Tamko']);
  assert.deepEqual(R.brandsFromInput('Nope|<script>'), []);
  assert.deepEqual(R.brandsFromInput(undefined), []);
  assert.deepEqual(R.brandsFromInput(''), []);
});

test('jumpstartPlan: only the picked brands, every price empty, already-present names are marked and never counted as new', () => {
  const have = new Set(['gaf pro-start starter shingles']);
  const plan = R.jumpstartPlan(['GAF'], have);
  assert.deepEqual(plan.brands, ['GAF']);
  assert.equal(plan.items.length, 12);
  assert.ok(plan.items.every((i) => i.brand === 'GAF' && i.price === null));
  assert.equal(plan.existing_count, 1); assert.equal(plan.new_count, 11);
  assert.equal(plan.items.find((i) => i.name === 'GAF Pro-Start Starter Shingles').already, true);
  assert.ok(!('part' in plan.items[0]), 'the internal catalog part is not part of the preview');
  assert.deepEqual(R.jumpstartPlan([], have).items, []);
  assert.equal(R.jumpstartParts(['GAF', 'IKO']).length, 22);
  assert.equal(R.jumpstartBrandList(have).find((b) => b.brand === 'GAF').loaded, 1);
});

test('the wizard panel: read-only preview by GET, a separate POST to save, values escaped, the source is named, no price is shown', () => {
  const v = read('views/tools/field-catalog.ejs');
  const at = v.indexOf('id="jumpstart"');
  assert.ok(at > 0);
  const panel = v.slice(at, v.indexOf('<% if (x.i) {', at));
  assert.match(panel, /<form method="get" action="\/field\/catalog"/);
  assert.match(panel, /name="jbrand"/);
  assert.match(panel, /hidden\('jumpstart-save'\)/);
  assert.match(panel, /Nothing is saved yet/);
  assert.match(panel, /i.price == null/);
  assert.match(panel, /Roofr's own brand material list as read on 2026-10-30/);
  assert.deepEqual([...panel.matchAll(/<%-([\s\S]*?)%>/g)].map(m => m[1].trim()), ["hidden('jumpstart-preview')", "hidden('jumpstart-save')"], 'only the known hidden fields use raw output');
  assert.doesNotMatch(panel, /\$\d/, 'no price anywhere in the panel');
});
