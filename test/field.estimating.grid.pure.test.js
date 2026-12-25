// Line grid rules: grouping, sort, find, locks, originals, paid when incurred. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  arrangeLines, lineMatches, searchCriteria, applyLinePatch, patchHasChange, stampOriginals, prepareLineSave,
  laborCentsFromRate, pwiAllowed, normalizeItem, normalizeLayout, lineForCopy, ACTION_LABELS, withoutMoneySorts,
} from '../public/field-estimating-math.js';

const line = (over) => ({ id: 1, kind: 'item', description: 'Shingles', action: 'replace', category: 'Roofing', trade: 'Roofer', grade: 'Good', note: '', coverage_key: 'A', quantity: 10, unit_price_cents: 500, total_cents: 5000, area_id: 1, provisional: false, apply_op: true, apply_tax: [true, false, false, false], price_lock: { materials: false, labor: false, equipment: false, market: false }, ...over });

test('grouping, three-key sort and action display', () => {
  const areas = [{ id: 1, name: 'Kitchen', kind: 'room' }, { id: 2, name: 'Roof', kind: 'roof' }];
  const items = [
    line({ id: 1, description: 'B', category: 'Roofing', area_id: 1, quantity: 2, unit_price_cents: 20, total_cents: 40 }),
    line({ id: 2, description: 'A', category: 'Paint', area_id: 2, quantity: 1, unit_price_cents: 50, total_cents: 50 }),
    line({ id: 3, description: 'A', category: 'Roofing', area_id: 1, quantity: 2, unit_price_cents: 10, total_cents: 20, kind: 'note' }),
  ];
  const byArea = arrangeLines(items, areas, { keepEmpty: true });
  assert.deepEqual(byArea.groups.map((g) => g.label), ['Kitchen', 'Roof']);
  assert.equal(byArea.groups[0].lines.length, 2);
  const byCat = arrangeLines(items, areas, { group: 'category', sort: 'description', sort2: 'quantity', sort3: 'unit_price', dir: 'asc' });
  assert.deepEqual(byCat.groups.map((g) => g.label), ['Paint', 'Roofing']);
  assert.deepEqual(byCat.groups[1].lines.map((l) => l.id), [3, 1]);
  const desc = arrangeLines(items, areas, { sort: 'total', dir: 'desc' });
  assert.deepEqual(desc.groups.flatMap((g) => g.lines.map((l) => l.id)), [2, 1, 3]);
  const before = line({ action: 'detach_reset' });
  assert.equal(ACTION_LABELS[before.action], 'Detach and reset');
});

test('find matches every filled box and matches nothing when empty', () => {
  const item = normalizeItem({ description: 'Laminated shingles', category: 'Roofing', trade: 'Roofer', action: 'replace', grade: 'Good', note: 'north slope', coverage_key: 'A', provisional: true, apply_op: false, apply_tax: [false, true, false, false] });
  const q = searchCriteria({ q_description: 'lam', q_category: 'roof', q_trade: 'roof', q_action: 'replace', q_grade: 'good', q_note: 'north', q_coverage: 'A', q_provisional: '1', q_op: '0', q_tax: '2' });
  assert.equal(q.active, true);
  assert.equal(lineMatches(item, q), true);
  assert.equal(lineMatches(item, { ...q, trade: 'painter' }), false);
  assert.equal(lineMatches(item, {}), false);
  assert.equal(searchCriteria({}).active, false);
});

test('original prices stay and locks block a later edit', () => {
  const first = prepareLineSave(null, { description: 'Nail', unit_materials_cents: 100, unit_labor_cents: 40, unit_equipment_cents: 10, unit_market_cents: 0 }).item;
  assert.equal(first.orig_unit_materials_cents, 100);
  const second = prepareLineSave(first, { ...first, unit_materials_cents: 180 }).item;
  assert.equal(second.unit_materials_cents, 180);
  assert.equal(second.orig_unit_materials_cents, 100);
  const locked = { ...second, price_lock: { ...second.price_lock, materials: true } };
  const held = prepareLineSave(locked, { ...locked, unit_materials_cents: 999, price_lock: locked.price_lock }).item;
  assert.equal(held.unit_materials_cents, 180);
  const patched = applyLinePatch(locked, { unit_materials_cents: 50, unit_labor_cents: 80, coverage_key: 'B' }, 'bulk');
  assert.equal(patched.skipped, 1);
  assert.equal(patched.item.unit_materials_cents, 180);
  assert.equal(patched.item.unit_labor_cents, 80);
  assert.equal(patched.item.coverage_key, 'B');
  assert.equal(applyLinePatch(locked, { unit_materials_cents: 50, coverage_key: 'B' }, 'replace').item.coverage_key, locked.coverage_key);
  const moved = prepareLineSave(first, { ...first, unit_materials_cents: 200, adjust_in_sync: true });
  assert.deepEqual(moved.notes, []);
  assert.equal(moved.item.unit_materials_cents, 200);
  assert.equal(moved.item.unit_labor_cents, 40);
  assert.equal(moved.item.unit_equipment_cents, 10);
  assert.equal(patchHasChange({}), false);
  assert.equal(patchHasChange({ unit_labor_cents: 1 }), true);
  assert.equal(stampOriginals(first, { ...second, orig_unit_materials_cents: null }).orig_unit_materials_cents, 100);
});

test('hours times a typed rate, part totals, and paid when incurred stay in the area', () => {
  assert.equal(laborCentsFromRate(2, 4500), 9000);
  assert.equal(laborCentsFromRate('', 4500), null);
  const used = prepareLineSave(null, { description: 'Crew', labor_hours_per_unit: 2, trade_rate_cents: 4500, use_labor_rate: '1' });
  assert.equal(used.item.unit_labor_cents, 9000);
  const parts = normalizeItem({ description: 'Felt', unit_materials_cents: 100, components: { materials: [{ description: 'Roll', price_cents: 60 }, { description: 'Nails', price_cents: 30 }] } });
  const summed = prepareLineSave(null, { ...parts, use_materials_sum: true, use_equipment_sum: true });
  assert.equal(summed.item.unit_materials_cents, 100);
  assert.deepEqual(summed.notes, []);
  const areas = new Map([[1, { id: 1, kind: 'room' }], [2, { id: 2, kind: 'room' }], [3, { id: 3, kind: 'general' }]]);
  assert.equal(pwiAllowed(1, 1, areas), true);
  assert.equal(pwiAllowed(null, null, areas), true);
  assert.equal(pwiAllowed(1, 2, areas), false);
  assert.equal(pwiAllowed(1, 3, areas), true);
  assert.equal(normalizeItem({ kind: 'photo', doc_id: 4, description: 'North' }).kind, 'photo');
  assert.equal(normalizeItem({ kind: 'photo', doc_id: 4 }).doc_id, 4);
});

test('a save that omits locks, paid-when-incurred, the trade rate and incidentals keeps the stored values', () => {
  const prev = prepareLineSave(null, {
    description: 'Nail', unit_materials_cents: 180, unit_labor_cents: 40,
    price_lock: { materials: true, labor: false, equipment: false, market: false },
    trade_rate_cents: 4500, incidental_pct: 10, incidental_hours_per_unit: 0.25, productive_hours_per_unit: 1.5,
    paid_when_incurred: true, pwi_item_id: 9, pwi_relation: 'overlaps',
  }).item;
  const partial = prepareLineSave(prev, { description: 'Nail', unit_materials_cents: 999, unit_labor_cents: 40 });
  assert.equal(partial.item.price_lock.materials, true);
  assert.equal(partial.item.unit_materials_cents, 180);
  assert.equal(partial.item.trade_rate_cents, 4500);
  assert.equal(partial.item.incidental_pct, 10);
  assert.equal(partial.item.incidental_hours_per_unit, 0.25);
  assert.equal(partial.item.productive_hours_per_unit, 1.5);
  assert.equal(partial.item.paid_when_incurred, true);
  assert.equal(partial.item.pwi_item_id, 9);
  assert.equal(partial.item.pwi_relation, 'overlaps');
  const cleared = prepareLineSave(prev, {
    description: 'Nail', unit_materials_cents: 180,
    price_lock: { materials: false, labor: false, equipment: false, market: false },
    trade_rate_cents: null, incidental_pct: null, incidental_hours_per_unit: null, productive_hours_per_unit: null,
    paid_when_incurred: false, pwi_item_id: null, pwi_relation: '',
  });
  assert.equal(cleared.item.price_lock.materials, false);
  assert.equal(cleared.item.unit_materials_cents, 180);
  assert.equal(cleared.item.trade_rate_cents, null);
  assert.equal(cleared.item.incidental_pct, null);
  assert.equal(cleared.item.paid_when_incurred, false);
  assert.equal(cleared.item.pwi_item_id, null);
});

test('a line saved without depreciation uses the layout cap and recoverable flag', () => {
  const layout = normalizeLayout({ depreciation: { max_pct: 80, recoverable: false } });
  const saved = prepareLineSave(null, { description: 'Shingle' }, layout).item;
  assert.equal(saved.depreciation.max_pct, 80);
  assert.equal(saved.depreciation.recoverable, false);
  const bare = prepareLineSave(null, { description: 'Shingle' }).item;
  assert.equal(bare.depreciation.max_pct, 100);
  assert.equal(bare.depreciation.recoverable, true);
});

test('a copied Walls, Floor or Squares line becomes typed with the source quantity when the area changes', () => {
  const qty = { Walls: 320, Floor: 100, Squares: 24.66 };
  const walls = normalizeItem({ description: 'Paint', unit: 'SF', quantity_source: 'Walls', quantity: 0, unit_materials_cents: 50 });
  const copied = lineForCopy(walls, qty, { sourceAreaId: 4, targetAreaId: null });
  assert.equal(copied.quantity_source, 'typed');
  assert.equal(copied.quantity, 320);
  assert.equal(copied.unit_materials_cents, 50);
  const floor = lineForCopy(normalizeItem({ description: 'Tile', quantity_source: 'Floor', quantity_multiplier: 2 }), qty, { sourceAreaId: 4, targetAreaId: 9 });
  assert.equal(floor.quantity_source, 'typed');
  assert.equal(floor.quantity, 200);
  const squares = lineForCopy(normalizeItem({ description: 'Shingles', quantity_source: 'Squares' }), qty, { sourceAreaId: 4, targetAreaId: 8 });
  assert.equal(squares.quantity_source, 'typed');
  assert.equal(squares.quantity, 24.66);
  const same = lineForCopy(walls, qty, { sourceAreaId: 4, targetAreaId: 4 });
  assert.equal(same.quantity_source, 'Walls');
  const typed = lineForCopy(normalizeItem({ description: 'Nail', quantity_source: 'typed', quantity: 3 }), qty, { sourceAreaId: 4, targetAreaId: null });
  assert.equal(typed.quantity, 3);
  assert.equal(typed.quantity_source, 'typed');
  const unassigned = lineForCopy(walls, qty, { sourceAreaId: null, targetAreaId: null });
  assert.equal(unassigned.quantity_source, 'Walls');
});

test('a bulk edit or a replace keeps the estimate depreciation cap and the recoverable flag', () => {
  const layout = normalizeLayout({ depreciation: { max_pct: 50, recoverable: false } });
  const stored = normalizeItem({ description: 'Roof', kind: 'item', quantity: 10, unit_materials_cents: 100, depreciation: { type: 'pct', pct: 20 } }, layout);
  assert.equal(stored.depreciation.max_pct, 50);
  assert.equal(stored.depreciation.recoverable, false);
  for (const mode of ['bulk', 'replace']) {
    const patched = applyLinePatch(stored, { unit_materials_cents: 200, depreciation: { type: 'flat', flat_cents: 500 } }, mode).item;
    assert.equal(patched.depreciation.max_pct, 50, `${mode}: cap kept`);
    assert.equal(patched.depreciation.recoverable, false, `${mode}: recoverable kept`);
    assert.equal(patched.depreciation.type, 'flat', `${mode}: the new type applied`);
    const priceOnly = applyLinePatch(stored, { unit_labor_cents: 90 }, mode).item;
    assert.equal(priceOnly.depreciation.max_pct, 50, `${mode}: cap kept on a price-only edit`);
    assert.equal(priceOnly.depreciation.recoverable, false, `${mode}: recoverable kept on a price-only edit`);
  }
});

test('withoutMoneySorts drops the amount sort keys and keeps the rest', () => {
  assert.deepEqual(withoutMoneySorts({ sort: 'total', sort2: 'description', sort3: 'unit_price', group: 'area' }), { sort: '', sort2: 'description', sort3: '', group: 'area' });
});
