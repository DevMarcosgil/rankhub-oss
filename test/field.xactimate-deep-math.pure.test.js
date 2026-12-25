// Pure Xactimate + Cotality deep math parity tests:
// 1. remove_replace (R&R / &) action normalization, short/long labels, recap, XML & XLSX output
// 2. Safe zero-eval Xactimate algebraic dimension-variable formula parser & itemQuantity evaluation
// 3. Two-check recoverable depreciation totals (non_recoverable_depreciation_cents & net_claim_if_recovered_cents)
// 4. Polygon / LiDAR / typed floor_sf+perimeter_ft room audit (no false room_no_size error)
// 5. Stairway deterministic geometry suggestions (stairSuggestedQuantities) without overwriting typed stairQuantities
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS, ACTION_LABELS, ACTION_SHORT_LABELS, QUANTITY_SOURCES,
  normalizeActionCode, evaluateQuantityFormula,
  roomQuantities, roofQuantities, stairQuantities, stairSuggestedQuantities,
  normalizeItem, normalizeLayout, itemQuantity, prepareLineSave, lineForCopy,
  estimateTotals, claimTotals, recap, audit,
} from '../src/field/estimating-math.js';
import { ACTION_LABELS as LABEL_ACTIONS, QUANTITY_LABELS } from '../src/field/estimating-labels.js';
import { estimateXml } from '../src/field/estimating-xml.js';
import { estimateTotalLines } from '../src/field/estimate-xlsx.js';
import { estimatePdf } from '../src/field/estimate-pdf.js';

test('remove_replace (R&R) action is first-class across normalization, shorthand codes, recap, and XML', () => {
  assert.ok(ACTIONS.includes('remove_replace'));
  assert.equal(ACTION_LABELS.remove_replace, 'Remove and replace');
  assert.equal(LABEL_ACTIONS.remove_replace, 'Remove and replace');
  assert.equal(ACTION_SHORT_LABELS.remove_replace, 'R&R');
  assert.equal(normalizeActionCode('&'), 'remove_replace');
  assert.equal(normalizeActionCode('R&R'), 'remove_replace');
  assert.equal(normalizeActionCode('rr'), 'remove_replace');
  assert.equal(normalizeActionCode('+'), 'replace');
  assert.equal(normalizeActionCode('-'), 'remove');
  assert.equal(normalizeActionCode('D&R'), 'detach_reset');
  assert.equal(normalizeActionCode('I'), 'install');

  const item = normalizeItem({
    description: 'Laminated comp. shingle rfg - w/ felt',
    action: 'remove_replace',
    unit: 'SQ',
    quantity: 28.5,
    unit_materials_cents: 18500,
    unit_labor_cents: 24500,
  });
  assert.equal(item.action, 'remove_replace');
  const result = estimateTotals([{ item, quantities: {}, area_id: 1, item_id: 1 }], { overhead_pct: 10, profit_pct: 10 });
  const byAction = recap(result, 'action');
  assert.equal(byAction[0].key, 'remove_replace');
  assert.equal(byAction[0].items, 1);

  const xml = estimateXml({
    estimate: { name: 'Storm Scope', kind: 'structure' },
    areas: [{ id: 1, kind: 'roof', name: 'Main Roof' }],
    result,
  });
  assert.match(xml, /<ActionCode>&amp;<\/ActionCode>/);
  assert.match(xml, /<ActionName>Remove &amp; Replace<\/ActionName>/);
});

test('algebraic Xactimate dimension-variable formulas evaluate deterministically without eval and preserve typed rule', () => {
  assert.ok(QUANTITY_SOURCES.includes('formula'));
  assert.ok(!QUANTITY_SOURCES.includes('FloorSurfaceStairs'));
  assert.equal(evaluateQuantityFormula('STAIRSF + 5', { FloorSurfaceStairs: 42.5 }).value, 47.5);
  assert.ok(QUANTITY_LABELS.formula);

  // Room 12 x 10 x 8 with one 3' x 6'8" door
  const roomQ = roomQuantities({
    length_ft: 12, width_ft: 10, height_ft: 8,
    openings: [{ kind: 'door', width_ft: 3, height_ft: 6 + 8 / 12, qty: 1 }],
  });
  // Gross walls = 44 * 8 = 352; door = 20; WallsSubs = 332; Ceiling = 120; Floor = 120
  assert.equal(roomQ.Walls, 352);
  assert.equal(roomQ.WallsSubs, 332);
  assert.equal(roomQ.Ceiling, 120);

  const wcNet = evaluateQuantityFormula('WC', roomQ, { includeSubtractions: true });
  assert.equal(wcNet.ok, true);
  assert.equal(wcNet.value, 452); // 332 + 120

  const wcGross = evaluateQuantityFormula('WC', roomQ, { includeSubtractions: false });
  assert.equal(wcGross.ok, true);
  assert.equal(wcGross.value, 472); // 352 + 120

  const fwc = evaluateQuantityFormula('FWC', roomQ, { includeSubtractions: true });
  assert.equal(fwc.ok, true);
  assert.equal(fwc.value, 572); // 120 + 332 + 120

  const expr = evaluateQuantityFormula('(W + C) * 1.05 - Doors', roomQ, { includeSubtractions: false });
  assert.equal(expr.ok, true);
  assert.equal(expr.value, 475.6); // 472 * 1.05 - 20 = 495.6 - 20

  // Roof formula: EAVE + RAKE and HIP + RIDG
  const roofQ = roofQuantities({ area_sqft: 2818, eave_ft: 150.5, rake_ft: 74.9, ridge_ft: 42.1, hip_ft: 18.4, valley_ft: 24 });
  assert.equal(evaluateQuantityFormula('EAVE + RAKE', roofQ).value, 225.4);
  assert.equal(evaluateQuantityFormula('PE', roofQ).value, 225.4);
  assert.equal(evaluateQuantityFormula('RIDG + HIP', roofQ).value, 60.5);
  assert.equal(evaluateQuantityFormula('SQ * 3', roofQ).value, 84.54);

  // Malformed / unsafe / unknown tokens are rejected cleanly (never eval, never NaN)
  assert.equal(evaluateQuantityFormula('', roomQ).ok, false);
  assert.equal(evaluateQuantityFormula('W / 0', roomQ).ok, false);
  assert.equal(evaluateQuantityFormula('process.exit(1)', roomQ).ok, false);
  assert.equal(evaluateQuantityFormula('UNKNOWN_VAR + 5', roomQ).ok, false);
  assert.equal(evaluateQuantityFormula('(W + C', roomQ).ok, false);

  // Line item with quantity_source: 'formula'
  const paintLine = normalizeItem({
    description: 'Seal & paint walls and ceiling (2 coats)',
    action: 'paint',
    unit: 'SF',
    quantity_source: 'formula',
    quantity_formula: 'W + C',
    include_subtractions: true,
    quantity: 99, // typed fallback is preserved in storage, not overwritten
    unit_materials_cents: 45,
    unit_labor_cents: 95,
  });
  assert.equal(paintLine.quantity_formula, 'W + C');
  assert.equal(paintLine.quantity, 99);
  assert.equal(itemQuantity(paintLine, roomQ), 452);

  // Partial save preserves quantity_formula when not re-sent
  const saved = prepareLineSave(paintLine, { note: '2 coats eggshell' }, normalizeLayout({}));
  assert.equal(saved.item.quantity_formula, 'W + C');
  assert.equal(saved.item.quantity_source, 'formula');

  // Copying formula line across areas freezes computed quantity to typed
  const copiedOther = lineForCopy(paintLine, roomQ, { sourceAreaId: 10, targetAreaId: 20 });
  assert.equal(copiedOther.quantity_source, 'typed');
  assert.equal(copiedOther.quantity, 452);
  const copiedSame = lineForCopy(paintLine, roomQ, { sourceAreaId: 10, targetAreaId: 10 });
  assert.equal(copiedSame.quantity_source, 'formula');
});

test('two-check recoverable depreciation totals match to the cent across estimateTotals, claimTotals, XLSX, and PDF', async () => {
  const layout = normalizeLayout({
    overhead_pct: 10,
    profit_pct: 10,
    deductible: { mode: 'auto', flat_cents: 0 },
    coverages: [
      { key: 'A', name: 'Dwelling', deductible_cents: 100000 }, // $1,000 deductible
    ],
  });
  const recoverableRoof = normalizeItem({
    description: 'Architectural shingles',
    unit: 'SQ',
    quantity: 20,
    unit_materials_cents: 20000,
    unit_labor_cents: 20000,
    coverage_key: 'A',
    depreciation: { type: 'pct', pct: 25, recoverable: true, apply_to: { materials: true, labor: false, equipment: false, market: false, op: false, taxes: false } },
  }, layout);
  const nonRecFence = normalizeItem({
    description: 'Wood fence panel',
    unit: 'LF',
    quantity: 50,
    unit_materials_cents: 2000,
    unit_labor_cents: 1000,
    coverage_key: 'A',
    depreciation: { type: 'pct', pct: 50, recoverable: false, apply_to: { materials: true, labor: false, equipment: false, market: false, op: false, taxes: false } },
  }, layout);

  const res = estimateTotals([
    { item: recoverableRoof, quantities: {}, area_id: 1, item_id: 1 },
    { item: nonRecFence, quantities: {}, area_id: 1, item_id: 2 },
  ], layout);

  // Roof: mat $4,000 + lab $4,000 = $8,000; recoverable dep = 25% of $4,000 = $1,000 (100000c)
  // Fence: mat $1,000 + lab $500 = $1,500; non-rec dep = 50% of $1,000 = $500 (50000c)
  // Subtotal = $9,500 (950000c); O&P = $950 + $950 = $1,900 (190000c); RCV = $11,400 (1140000c)
  // Total Dep = $1,500 (150000c) -> ACV = $9,900 (990000c)
  // Deductible = $1,000 (100000c) -> Check #1 Net ACV Claim = $8,900 (890000c)
  // Check #2 Recoverable Holdback = $1,000 (100000c) -> Total Net Claim if Recovered = $9,900 (990000c)
  assert.equal(res.totals.rcv_cents, 1140000);
  assert.equal(res.totals.recoverable_depreciation_cents, 100000);
  assert.equal(res.totals.non_recoverable_depreciation_cents, 50000);
  assert.equal(res.totals.acv_cents, 990000);
  assert.equal(res.totals.net_claim_cents, 890000);
  assert.equal(res.totals.net_claim_if_recovered_cents, 990000);
  assert.equal(res.totals.coverages[0].non_recoverable_cents, 50000);
  assert.equal(res.totals.coverages[0].net_if_recovered_cents, 990000);

  const lines = Object.fromEntries(estimateTotalLines(res.totals));
  assert.equal(lines['Recoverable depreciation'], 100000);
  assert.equal(lines['Non-recoverable depreciation'], 50000);
  assert.equal(lines['Net claim'], 890000);
  assert.equal(lines['Net claim if depreciation is recovered'], 990000);

  const ct = claimTotals([{ id: 1, name: 'Structure', status: 'draft', totals: res.totals }]);
  assert.equal(ct.total.recoverable_depreciation_cents, 100000);
  assert.equal(ct.total.non_recoverable_depreciation_cents, 50000);
  assert.equal(ct.total.net_claim_cents, 890000);
  assert.equal(ct.total.net_claim_if_recovered_cents, 990000);

  const pdf = await estimatePdf({
    estimate: { id: 1, name: 'Structure', kind: 'structure', status: 'draft' },
    items: [],
    adjustments: [],
    totals: res.totals,
  });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
});

test('audit does not fire false room_no_size on polygon or LiDAR/typed floor_sf rooms, while still catching empty rooms', () => {
  const layout = normalizeLayout({});
  const item = normalizeItem({ description: 'Paint', unit: 'SF', quantity: 100, unit_materials_cents: 100 }, layout);
  const polyRoom = {
    id: 1, kind: 'room', name: 'Polygon Kitchen',
    geometry: {
      length_ft: 0, width_ft: 0, height_ft: 8,
      polygon: [[0, 0], [14, 0], [14, 10], [8, 10], [8, 14], [0, 14]],
      openings: [{ kind: 'door', width_ft: 3, height_ft: 6.67, qty: 1 }],
    },
  };
  const lidarRoom = {
    id: 2, kind: 'room', name: 'LiDAR Bath',
    geometry: {
      length_ft: 0, width_ft: 0, height_ft: 8,
      floor_sf: 65, perimeter_ft: 34,
      openings: [{ kind: 'door', width_ft: 2.5, height_ft: 6.67, qty: 1 }],
    },
  };
  const emptyRoom = {
    id: 3, kind: 'room', name: 'Unmeasured Room',
    geometry: { length_ft: 0, width_ft: 0, height_ft: 8, openings: [{ kind: 'door', width_ft: 3, height_ft: 6.67, qty: 1 }] },
  };
  const entries = [
    { item, quantities: roomQuantities(polyRoom.geometry), area_id: 1, item_id: 1 },
    { item, quantities: roomQuantities(lidarRoom.geometry), area_id: 2, item_id: 2 },
    { item, quantities: roomQuantities(emptyRoom.geometry), area_id: 3, item_id: 3 },
  ];
  const res = estimateTotals(entries, layout);
  const findings = audit([polyRoom, lidarRoom, emptyRoom], entries, res, {});
  const noSizeIds = findings.filter((f) => f.code === 'room_no_size').map((f) => f.area_id);
  assert.deepEqual(noSizeIds, [3]);
});

test('stairSuggestedQuantities computes deterministic stair surface & perimeter without mutating stairQuantities', () => {
  const geo = { stair_type: 'stairway', risers: 13, rise_ft: 0.62, run_ft: 0.83, overhang_ft: 0.08, width_ft: 3 };
  // stairQuantities stays strictly typed-only (null until user types/accepts)
  assert.deepEqual(stairQuantities(geo), { FloorSurfaceStairs: null, FloorPerimeterStairs: null });

  const sug = stairSuggestedQuantities(geo);
  assert.ok(sug);
  // 13 steps * (0.62 + 0.83 + 0.08) * 3 = 13 * 1.53 * 3 = 59.67 SF
  assert.equal(sug.suggested_floor_surface_sf, 59.67);
  assert.ok(sug.suggested_floor_perimeter_ft > 60);
  assert.equal(sug.width_ft, 3);

  // Landing stairway adds 3x3 = 9 SF landing
  const withLanding = stairSuggestedQuantities({ ...geo, stair_type: 'landing_return' });
  assert.equal(withLanding.suggested_floor_surface_sf, 68.67);

  // Missing risers or run returns null (no invented suggestion)
  assert.equal(stairSuggestedQuantities({ stair_type: 'stairway', risers: null, run_ft: null }), null);
});
