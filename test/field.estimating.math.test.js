// Estimating arithmetic (src/field/estimating-math.js) and the XML export (src/field/estimating-xml.js), DB-free. The expected
// numbers are worked by hand in the comments; the room case is the reference room measured during the Cotality Estimate
// walk (JARVIS projects/cotality-estimate/FINDINGS.md section 5, Quantities panel), which the vendor shows to the cent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  roomQuantities, roofQuantities, exteriorQuantities, normalizeItem, normalizeLayout, itemTotals, estimateTotals, depreciationPct,
  normalizeDepreciation, minimumChargeAdjustments, recap, audit, QUANTITY_SOURCES,
} from '../src/field/estimating-math.js';
import { estimateXml, XML_ASSUMPTIONS } from '../src/field/estimating-xml.js';

const near = (a, b, eps = 0.02) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('reference room from the vendor walk: 5\'1" x 7\'10" x 8\', door 2\'6" x 2\', window 4 x 8, opening 4.79 SF, one missing wall', () => {
  // Vendor panel: Walls 144.01, Walls-subs 102.22, Doors 5.00, Windows 32.00, Openings 4.79, Missing Walls 62.67, Floor 39.82,
  // Ceiling 39.82, Perim (F) 15.49, Perim (C) 17.99. Ours agrees to the cent except the vendor's inch rounding (0.01-0.02).
  const q = roomQuantities({ length_ft: 5 + 1 / 12, width_ft: 7 + 10 / 12, height_ft: 8, openings: [
    { kind: 'door', width_ft: 2.5, height_ft: 2, to_floor: true }, { kind: 'window', width_ft: 4, height_ft: 8 }, { kind: 'opening', width_ft: 1, height_ft: 4.79, to_floor: false }, { kind: 'missing_wall', width_ft: 7 + 10 / 12 }] });
  near(q.Walls, 144.01); near(q.WallsSubs, 102.22); near(q.Doors, 5); near(q.Windows, 32); near(q.Openings, 4.79); near(q.MissingWalls, 62.67);
  near(q.Floor, 39.82); near(q.Ceiling, 39.82); near(q.PerimeterCeiling, 17.99);
  // CONFLICT, not settled: this room's panel took only the door's width off Perim (F) (18 - 2.5 = 15.49), while the 11/01 room
  // (5 states, every value predicted first) took the width plus both casings (40 - 3.58 = 36.42). Ours follows 11/01; recheck in the app.
  near(q.PerimeterFloor, 15.49 - 2 * 0.292);
});

test('room defaults: a plain door is 3 x 6\'8" and reaches the floor; a window does not', () => {
  const q = roomQuantities({ length_ft: 10, width_ft: 12, height_ft: 8, openings: [{ kind: 'door' }, { kind: 'window' }] });
  assert.equal(q.Walls, 352); assert.equal(q.Doors, 20); assert.equal(q.Windows, 12); assert.equal(q.WallsSubs, 320);
  assert.equal(q.PerimeterCeiling, 44); assert.equal(q.PerimeterFloor, 40.42, 'the door and its two 3.5" casings'); assert.equal(q.Volume, 960);
  const none = roomQuantities({});
  assert.equal(none.Walls, 0); assert.equal(none.Floor, 0);
});

test('roof quantities come from the measure totals; squares = area / 100; soffit = (eaves + rakes) x width', () => {
  const q = roofQuantities({ area_sqft: 2466.4, eave_ft: 120, rake_ft: 40, ridge_ft: 60, hip_ft: 0, valley_ft: 22.5, step_ft: 10, wall_ft: 5, predominant_pitch: 6 }, { soffit_width_ft: 1.5, measure_id: 7 });
  assert.equal(q.RoofFloor, 2466.4); assert.equal(q.Squares, 24.66); assert.equal(q.Eaves, 120); assert.equal(q.Rakes, 40); assert.equal(q.Ridge, 60); assert.equal(q.Valleys, 22.5);
  assert.equal(q.StepFlash, 15); assert.equal(q.Soffits, 240); assert.equal(q.Gutters, 120); assert.equal(q.predominant_pitch, 6); assert.equal(q.measure_id, 7);
  const e = exteriorQuantities({ wall_area_sf: 1200, footprint_sf: 900, perimeter_ft: 120, openings: [{ kind: 'window', width_ft: 3, height_ft: 4, qty: 5 }] });
  assert.equal(e.Exterior, 1200); assert.equal(e.ExteriorSubs, 1140); assert.equal(e.Footprint, 900); assert.equal(e.BuildingPerimeter, 120);
});

test('item totals: waste grows the materials price by default, or the quantity when the layout says so; credits are negative', () => {
  const room = roomQuantities({ length_ft: 10, width_ft: 12, height_ft: 8, openings: [{ kind: 'door' }] }); // WallsSubs 332
  const paint = normalizeItem({ description: 'Paint walls', unit: 'SF', quantity_source: 'WallsSubs', waste_pct: 10, unit_materials_cents: 50, unit_labor_cents: 100 });
  let t = itemTotals(paint, room, normalizeLayout({}));
  // 332 SF; materials 0.50 x 1.10 = 0.55 -> 182.60; labor 332.00; unit price 1.55
  assert.equal(t.quantity, 332); assert.equal(t.materials_cents, 18260); assert.equal(t.labor_cents, 33200); assert.equal(t.total_cents, 51460); assert.equal(t.unit_price_cents, 155);
  t = itemTotals(paint, room, normalizeLayout({ waste_mode: 'quantity' }));
  assert.equal(t.quantity, 365.2); assert.equal(t.materials_cents, 18260); assert.equal(t.labor_cents, 36520); // labor grows with the quantity in this mode
  // include_subtractions=false keeps the gross wall area; a regional factor scales a component
  const gross = normalizeItem({ ...paint, include_subtractions: false });
  assert.equal(itemTotals(gross, room, normalizeLayout({})).quantity, 352);
  assert.equal(itemTotals(paint, room, normalizeLayout({ factors: { labor: 120 } })).labor_cents, 39840);
  const credit = normalizeItem({ description: 'Credit', unit: 'EA', quantity: 1, unit_labor_cents: 1000, credit: true });
  assert.equal(itemTotals(credit, {}, normalizeLayout({})).total_cents, -1000);
  // a title row carries no money; an unknown source is typed
  assert.equal(itemTotals(normalizeItem({ kind: 'title', description: 'Kitchen' }), room, normalizeLayout({})).total_cents, 0);
  assert.equal(normalizeItem({ quantity_source: 'Bogus' }).quantity_source, 'typed');
  assert.ok(QUANTITY_SOURCES.includes('Walls') && QUANTITY_SOURCES.includes('RoofFloor'));
});

test('depreciation rules: percent, per year with a cap, life expectancy with condition, flat', () => {
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'pct', pct: 20 })), 20);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'per_year', age: 5, first_year_pct: 10, additional_year_pct: 5, max_pct: 50 })), 30); // 10 + 4 x 5
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'per_year', age: 20, first_year_pct: 10, additional_year_pct: 5, max_pct: 50 })), 50); // capped
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'per_year', age: 0, first_year_pct: 10 })), 0);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'life_expectancy', age: 5, useful_life: 20, condition: 'average' })), 25);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'life_expectancy', age: 5, useful_life: 20, condition: 'below_average' })), 31.25);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'life_expectancy', age: 5, useful_life: 20, condition: 'new' })), 0);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'life_expectancy', age: 30, useful_life: 20, max_pct: 80 })), 80);
  assert.equal(depreciationPct(normalizeDepreciation({ type: 'flat', flat_cents: 500 })), 0); // flat is an amount, not a rate
  const d = normalizeDepreciation({ type: 'pct', pct: 10 }, { max_pct: 60, recoverable: false });
  assert.equal(d.max_pct, 60); assert.equal(d.recoverable, false); assert.equal(d.apply_to.op, false);
});

test('estimate totals: O&P, a materials tax, depreciation, ACV, coverage deductible capped at ACV', () => {
  const layout = { overhead_pct: 10, profit_pct: 10, taxes: [{ name: 'Sales tax', rate_pct: 6, on: { materials: true } }], coverages: [{ key: 'A', name: 'Dwelling', deductible_cents: 100000 }], deductible: { mode: 'auto' } };
  const room = roomQuantities({ length_ft: 10, width_ft: 12, height_ft: 8, openings: [{ kind: 'door' }] });
  const entries = [
    { item: normalizeItem({ description: 'Paint walls', unit: 'SF', quantity_source: 'WallsSubs', waste_pct: 10, unit_materials_cents: 50, unit_labor_cents: 100, apply_tax: [true], coverage_key: 'A', depreciation: { type: 'pct', pct: 20 }, min_charge_group: 'PAINT', min_charge_cents: 50000 }), quantities: room, area_id: 1, item_id: 1 },
    { item: normalizeItem({ description: 'Credit', unit: 'EA', quantity: 1, unit_labor_cents: 1000, credit: true, apply_op: false, coverage_key: 'A' }), quantities: {}, area_id: null, item_id: 2 },
  ];
  const r = estimateTotals(entries, layout);
  const t = r.totals;
  // Line 1 514.60, credit -10.00: subtotal 504.60. O&P base 514.60 -> overhead 51.46, profit 51.46. Tax 6 % of 182.60 = 10.96.
  // RCV 618.48. Depreciation 20 % of 514.60 = 102.92 (recoverable). ACV 515.56. Deductible 1,000 capped at the ACV -> net 0.
  assert.equal(t.subtotal_cents, 50460); assert.equal(t.overhead_cents, 5146); assert.equal(t.profit_cents, 5146); assert.equal(t.tax_cents, 1096);
  assert.equal(t.rcv_cents, 61848); assert.equal(t.depreciation_cents, 10292); assert.equal(t.recoverable_depreciation_cents, 10292); assert.equal(t.acv_cents, 51556);
  assert.equal(t.deductible_cents, 51556); assert.equal(t.net_claim_cents, 0);
  assert.equal(r.adjustments.length, 0, 'PAINT group total 514.60 is over its 500.00 minimum');
  assert.equal(t.coverages[0].name, 'Dwelling'); assert.equal(t.coverages[0].rcv_cents, 61848);
  assert.equal(r.lines[0].op_cents, 10292); assert.equal(r.lines[0].tax_cents, 1096); assert.equal(r.lines[1].op_cents, 0);
  // recap by coverage: one row, everything on A
  const byCov = recap(r, 'coverage');
  assert.equal(byCov.length, 1); assert.equal(byCov[0].key, 'A'); assert.equal(byCov[0].items, 2); assert.equal(byCov[0].rcv_cents, 61848);
});

test('minimum charge adjustments, cumulative O&P, op on taxes, discounts, manual deductible, limits', () => {
  const layout = normalizeLayout({ overhead_pct: 10, profit_pct: 10, cumulative_op: true, op_on_taxes: true, taxes: [{ name: 'T', rate_pct: 10, on: { materials: true, labor: true } }],
    discounts: { before_tax: [{ description: 'Promo', flat_cents: 1000 }], after_tax: [{ description: 'Pct', pct: 10 }] }, min_charges: { use: true, mode: 'total', apply_op: true },
    coverages: [{ key: 'B', name: 'Other', limit_cents: 20000, deductible_cents: 50000 }], apply_limits: true, deductible: { mode: 'manual', manual: [{ coverage_key: 'B', amount_cents: 2500 }] } });
  const entries = [{ item: normalizeItem({ description: 'Service call', unit: 'EA', quantity: 1, unit_labor_cents: 10000, apply_tax: [true], coverage_key: 'B', min_charge_group: 'ELEC', min_charge_cents: 25000 }), quantities: {}, area_id: null, item_id: 1 }];
  const r = estimateTotals(entries, layout);
  // Minimum charge: 100.00 of work against a 250.00 minimum -> 150.00 LS adjustment, O&P applies to it.
  assert.equal(r.adjustments.length, 1); assert.equal(r.adjustments[0].total_cents, 15000); assert.equal(r.adjustments[0].unit, 'LS');
  const t = r.totals;
  assert.equal(t.subtotal_cents, 25000);
  // O&P base 250.00: overhead 25.00; cumulative profit 10 % of 275.00 = 27.50. Tax 10 % of the line's 100.00 = 10.00 (the adjustment carries no tax flags).
  assert.equal(t.overhead_cents, 2500); assert.equal(t.profit_cents, 2750); assert.equal(t.tax_cents, 1000);
  assert.equal(t.op_on_taxes_cents, 200); // 20 % of the 10.00 tax
  // before-tax discount 10.00; after-tax 10 % of (250 + 25 + 27.5 + 2 + 10 - 10 = 304.50) = 30.45; RCV 274.05
  assert.equal(t.discount_before_tax_cents, 1000); assert.equal(t.discount_after_tax_cents, 3045); assert.equal(t.rcv_cents, 27405);
  assert.equal(t.deductible_cents, 2500, 'manual deductible as typed');
  assert.equal(t.coverages[0].over_limit_cents > 0, true, 'RCV over the 200.00 limit');
  assert.equal(minimumChargeAdjustments([], layout).length, 0);
  const off = estimateTotals(entries, { ...layout, min_charges: { use: false } });
  assert.equal(off.adjustments.length, 0); assert.equal(off.totals.subtotal_cents, 10000);
});

test('audit names the vendor-style checks: a room without an entry, areas without lines, zero quantity, unknown coverage', () => {
  const areas = [{ id: 1, kind: 'room', name: 'Kitchen', geometry: { length_ft: 10, width_ft: 12, openings: [] } }, { id: 2, kind: 'room', name: 'Bath', geometry: { openings: [{ kind: 'door' }] } }];
  const entries = [{ item: normalizeItem({ description: 'Tile', unit: 'SF', quantity: 0, unit_materials_cents: 100, coverage_key: 'Z' }), quantities: {}, area_id: 1, item_id: 1 }];
  const r = estimateTotals(entries, { coverages: [{ key: 'A', name: 'Dwelling' }] });
  const codes = audit(areas, entries, r).map((v) => v.code).sort();
  assert.deepEqual(codes, ['area_no_items', 'item_unknown_coverage', 'item_zero_quantity', 'room_no_entry', 'room_no_size']);
});

test('XML export uses the importer\'s field names, escapes text, and states its assumptions', () => {
  const room = roomQuantities({ length_ft: 10, width_ft: 12, height_ft: 8, openings: [{ kind: 'door' }] });
  const entries = [{ item: normalizeItem({ description: 'Paint <walls> & trim', unit: 'SF', quantity_source: 'WallsSubs', waste_pct: 5, unit_materials_cents: 50, unit_labor_cents: 100, apply_tax: [true, false, false, true], coverage_key: 'A', depreciation: { type: 'per_year', age: 3, first_year_pct: 10, additional_year_pct: 5, max_pct: 60, recoverable: false }, note: 'Two coats' }), quantities: room, area_id: 1, item_id: 1 }];
  const r = estimateTotals(entries, {});
  const xml = estimateXml({ estimate: { name: 'Interior', kind: 'structure' }, areas: [{ id: 1, kind: 'room', name: 'Kitchen' }, { id: 2, kind: 'roof', name: 'Main roof' }], result: r, job: { job_code: '26-77', address: '12 Test Ln', claim_number: 'CL-1' } });
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  for (const el of ['<ItemDescription>Paint &lt;walls&gt; &amp; trim</ItemDescription>', '<ActionName>Replace</ActionName>', '<ContainerName>Kitchen</ContainerName>', '<Coverage>A</Coverage>', '<Quantity>332</Quantity>', '<Waste>5</Waste>',
    '<UnitMaterials>0.50</UnitMaterials>', '<UnitLabor>1.00</UnitLabor>', '<ApplyTax1>true</ApplyTax1>', '<ApplyTax2>false</ApplyTax2>', '<ApplyTax4>true</ApplyTax4>', '<ApplyOverheadAndProfit>true</ApplyOverheadAndProfit>',
    '<DepreciationType>PerYear</DepreciationType>', '<DepreciationAge>3</DepreciationAge>', '<DepreciationFirstYear>10</DepreciationFirstYear>', '<DepreciationAdditionalYear>5</DepreciationAdditionalYear>', '<DepreciationMaximum>60</DepreciationMaximum>', '<RecoverableDepreciation>false</RecoverableDepreciation>',
    '<Walls>332</Walls>', '<Note>Two coats</Note>', '<Diagram><Name>Main roof</Name><Type>RoofPlan</Type></Diagram>', '<ClaimNumber>CL-1</ClaimNumber>', '<Name>Interior</Name>']) assert.ok(xml.includes(el), el);
  assert.ok(!xml.includes('<Diagram><Name>Kitchen'), 'a room is not a diagram of its own');
  assert.ok(XML_ASSUMPTIONS.length >= 2);
});

// The 11/01 room in the vendor app: 10' x 10' x 8', base 3.5", door 3' x 6'8" (casing 3.5"), window 4' x 4' (casing 3.5"),
// opening 2'6" x 8'. Each pair is [vendor, ours]; the vendor's own rounding is not known, so ours must sit within 0.02.
test('casing and base: the vendor room in six states', () => {
  const P = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const room = { polygon: P, height_ft: 8, base_in: 3.5 };
  const door = { kind: 'door', width_ft: 3, height_ft: 80 / 12, casing_in: 3.5, seg: 2 };
  const win = { kind: 'window', width_ft: 4, height_ft: 4, casing_in: 3.5, seg: 0 };
  const op = { kind: 'opening', width_ft: 2.5, height_ft: 8, seg: 1 };
  const cases = [
    [{ ...room, openings: [] }, { WallsSubs: 320, WallsSubsCasBsbd: 308.32, PerimeterFloor: 40, PerimeterCeiling: 40 }],
    [{ ...room, openings: [door] }, { WallsSubs: 300, WallsSubsCasBsbd: 284.43, PerimeterFloor: 36.42, PerimeterCeiling: 40 }],
    [{ ...room, openings: [door, win] }, { WallsSubs: 284, WallsSubsCasBsbd: 263.42, PerimeterFloor: 36.42, PerimeterCeiling: 40 }],
    [{ ...room, openings: [door, win, op] }, { WallsSubs: 264, WallsSubsCasBsbd: 244.16, PerimeterFloor: 33.92, PerimeterCeiling: 37.5 }],
    [{ ...room, base_in: 5.5, openings: [door, win, op] }, { WallsSubsCasBsbd: 238.52 }],
    [{ ...room, base_in: 5.5, openings: [{ ...door, casing_in: 6 }, win, op] }, { WallsSubsCasBsbd: 234.97, PerimeterFloor: 33.5 }],
  ];
  for (const [geo, want] of cases) {
    const q = roomQuantities(geo);
    for (const [k, v] of Object.entries(want)) near(q[k], v, 0.0201);
  }
});

test('casing and base: an opening takes no casing, a missing wall no base, and a wall can carry its own base height', () => {
  const P = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const plain = roomQuantities({ polygon: P, height_ft: 8, base_in: 3.5, openings: [] });
  const withOpening = roomQuantities({ polygon: P, height_ft: 8, base_in: 3.5, openings: [{ kind: 'opening', width_ft: 4, height_ft: 6, seg: 0, casing_in: 6 }] });
  near(withOpening.WallsSubsCasBsbd, 320 - 24 - 0.292 * 36, 0.005);
  const missing = roomQuantities({ polygon: P, height_ft: 8, base_in: 3.5, missing_walls: [{ seg: 0, width_ft: 10 }] });
  near(missing.WallsSubsCasBsbd, 240 - 0.292 * 30, 0.005);
  const ownWall = roomQuantities({ polygon: P, height_ft: 8, base_in: 3.5, segment_ft: [10, 10, 10, 10], wall_base_in: [null, 6, null, null], openings: [] });
  near(ownWall.WallsSubsCasBsbd, 320 - 0.292 * 30 - 0.5 * 10, 0.005);
  assert.equal(plain.WallsSubsCasBsbd, 308.32);
});

test('blocks: on the floor they come off Floor-subs; reaching the ceiling, off Ceiling-subs too (vendor: 3x3x3 -> 91 / 100, 3x3x8 -> 91 / 91)', () => {
  const P = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const low = roomQuantities({ polygon: P, height_ft: 8, blocks: [{ area_sf: 9, h_ft: 3 }] });
  assert.equal(low.Floor, 100); assert.equal(low.FloorSubs, 91); assert.equal(low.CeilingSubs, 100);
  const tall = roomQuantities({ polygon: P, height_ft: 8, blocks: [{ area_sf: 9, h_ft: 8 }] });
  assert.equal(tall.FloorSubs, 91); assert.equal(tall.CeilingSubs, 91);
  const hung = roomQuantities({ polygon: P, height_ft: 8, blocks: [{ area_sf: 9, h_ft: 2, from_floor_ft: 6 }] });
  assert.equal(hung.FloorSubs, 100, 'a block off the floor leaves the floor'); assert.equal(hung.CeilingSubs, 91);
});
