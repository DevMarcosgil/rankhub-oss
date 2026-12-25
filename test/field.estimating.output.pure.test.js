// Part 5 output arithmetic, with no database: claim totals, the revision tree, audit rules, the spreadsheet rows and a PDF header.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  claimTotals, revisionView, audit, auditReport, auditCorrections, normalizeItem, normalizeLayout, estimateTotals, normalizeAuditRules,
} from '../src/field/estimating-math.js';
import { estimateSheets, estimateTotalLines } from '../src/field/estimate-xlsx.js';
import { estimatePdf } from '../src/field/estimate-pdf.js';
import { PDFDocument } from '@cantoo/pdf-lib';

const est = (id, over = {}) => ({
  id, name: `Estimate ${id}`, status: 'draft',
  totals: {
    materials_cents: 10000, labor_cents: 2000, equipment_cents: 0, market_cents: 500, subtotal_cents: 12500,
    overhead_cents: 1250, profit_cents: 1250, tax_cents: 400, rcv_cents: 15400, acv_cents: 14000, deductible_cents: 1000, net_claim_cents: 13000,
    taxes: [{ name: 'State', amount_cents: 400 }],
    coverages: [{ name: 'Dwelling', coverage_key: 'A', rcv_cents: 15400, acv_cents: 14000, deductible_cents: 1000, net_cents: 13000 }],
    ...over,
  },
});

test('claim totals add the ticked estimates and leave an unticked one out', () => {
  const out = claimTotals([est(1), est(2, { materials_cents: 500 }), est(3)], { ids: [1, 3] });
  assert.equal(out.rows.find((r) => r.id === 2).included, false);
  assert.equal(out.total.materials_cents, 20000);
  assert.equal(out.total.subtotal_cents, 25000);
  assert.equal(out.total.deductible_cents, 2000);
  assert.equal(out.total.net_claim_cents, 26000);
  assert.equal(out.deductible_mode, 'stored');
  assert.deepEqual(out.coverages.map((c) => c.deductible_cents), [2000]);
});

test('claim totals with no ids add only estimates that have nothing newer under them', () => {
  const parent = { ...est(1), parent_id: null };
  const child = { ...est(2, { materials_cents: 500, subtotal_cents: 3000, rcv_cents: 4000, acv_cents: 3500, deductible_cents: 200, net_claim_cents: 3300 }), parent_id: 1 };
  const other = { ...est(3), parent_id: null };
  const out = claimTotals([parent, child, other]);
  assert.equal(out.rows.find((r) => r.id === 1).included, false);
  assert.equal(out.rows.find((r) => r.id === 2).included, true);
  assert.equal(out.rows.find((r) => r.id === 3).included, true);
  assert.equal(out.total.materials_cents, 10500);
  const picked = claimTotals([parent, child], { ids: [1] });
  assert.equal(picked.rows.find((r) => r.id === 1).included, true);
  assert.equal(picked.rows.find((r) => r.id === 2).included, false);
  assert.equal(picked.included, 1);
});

test('claim totals: no deductible, a typed deductible capped at ACV, and hidden zero components', () => {
  const none = claimTotals([est(1)], { deductible_mode: 'none' });
  assert.equal(none.rows[0].deductible_cents, 0);
  assert.equal(none.rows[0].net_claim_cents, 14000);
  assert.equal(none.deductibles.length, 0);
  const manual = claimTotals([est(1)], { deductible_mode: 'manual', manual: [{ estimate_id: 1, amount_cents: 999999 }] });
  assert.equal(manual.rows[0].deductible_cents, 14000);
  assert.equal(manual.rows[0].net_claim_cents, 0);
  assert.equal(manual.coverages[0].deductible_cents, 14000);
  assert.equal(manual.coverages[0].net_cents, 0);
  const typed = claimTotals([est(1, {
    coverages: [
      { name: 'Dwelling', coverage_key: 'A', rcv_cents: 8000, acv_cents: 8000, deductible_cents: 1000, net_cents: 7000 },
      { name: 'Other', coverage_key: 'B', rcv_cents: 6000, acv_cents: 6000, deductible_cents: 0, net_cents: 6000 },
    ],
  })], { ids: [1], deductible_mode: 'manual', manual: [{ estimate_id: 1, amount_cents: 7000 }] });
  assert.equal(typed.rows[0].deductible_cents, 7000);
  assert.equal(typed.rows[0].net_claim_cents, 7000);
  assert.deepEqual(typed.coverages.map((c) => c.deductible_cents), [4000, 3000]);
  assert.deepEqual(typed.coverages.map((c) => c.net_cents), [4000, 3000]);
  assert.equal(typed.deductibles.reduce((a, d) => a + d.deductible_cents, 0), 7000);
  const hidden = claimTotals([est(1), est(2)], { hide_zero: true, hide_components: false });
  assert.ok(hidden.columns.some((c) => c.key === 'materials_cents'));
  assert.ok(!hidden.columns.some((c) => c.key === 'equipment_cents'));
  const names = claimTotals([est(1)], { hide_components: true, include_tax_op: true, hide_separate_taxes: false });
  assert.deepEqual(names.columns.map((c) => c.key), ['name', 'subtotal_cents', 'overhead_cents', 'profit_cents', 'tax:State', 'rcv_cents']);
  assert.equal(names.taxOf(names.rows[0], 'State'), 400);
});

test('revision views: separate does not add, merged is the leaf, and combined is not a view', () => {
  const nodes = [
    { id: 1, parent_id: null, name: 'Original', status: 'locked', totals: { materials_cents: 100, rcv_cents: 100, net_claim_cents: 100 } },
    { id: 2, parent_id: 1, name: 'Original', status: 'draft', totals: { materials_cents: 40, rcv_cents: 40, net_claim_cents: 40 } },
    { id: 3, parent_id: 1, name: 'Original', status: 'locked', totals: { materials_cents: 7, rcv_cents: 7, net_claim_cents: 7 } },
  ];
  assert.equal(revisionView(nodes, 'separate').total, null);
  assert.deepEqual(revisionView(nodes, 'separate').sections.map((s) => s.id), [1, 2, 3]);
  const gone = revisionView(nodes, 'combined');
  assert.equal(gone.mode, 'separate');
  assert.equal(gone.total, null);
  assert.ok(!gone.sections.some((s) => s.lines && s.lines.length));
  const merged = revisionView(nodes, 'merged');
  assert.deepEqual(merged.sections.map((s) => s.id), [2, 3]);
  assert.equal(merged.total, null);
  const one = revisionView(nodes.slice(0, 2), 'merged');
  assert.equal(one.sections[0].id, 2);
  assert.equal(one.total.rcv_cents, 40);
});

test('audit rules: a typed waste percent is a finding, turning a check off drops it, and auto-correct only changes waste', () => {
  const layout = normalizeLayout({ coverages: [{ key: 'A', name: 'Dwelling' }] });
  const item = normalizeItem({ description: 'Shingles', unit: 'SQ', quantity: 10, waste_pct: 8, unit_materials_cents: 5000 }, layout);
  const result = estimateTotals([{ item, quantities: {}, area_id: null, item_id: 9 }], layout);
  const rules = normalizeAuditRules({ expected_waste_pct: 10, max_unit_materials_cents: 1000, off: ['item_no_price'] });
  const findings = audit([], [{ item, area_id: null, item_id: 9 }], result, rules);
  assert.ok(findings.some((f) => f.code === 'waste_differs' && f.group === 'line_checks'));
  assert.ok(findings.some((f) => f.code === 'materials_over'));
  assert.ok(!findings.some((f) => f.code === 'item_no_price'));
  const summary = auditReport(findings, { ...rules, acked: [{ code: 'waste_differs', item_id: 9 }] }, { view: 'summary' });
  assert.ok(!summary.rows.some((r) => r.code === 'waste_differs'));
  const detailed = auditReport(findings, { ...rules, acked: [{ code: 'waste_differs', item_id: 9 }] }, { view: 'detailed', q: 'waste' });
  assert.equal(detailed.rows.length, 1);
  assert.equal(detailed.rows[0].acked, true);
  const patches = auditCorrections([{ item, item_id: 9 }], rules);
  assert.deepEqual(patches, [{ item_id: 9, description: 'Shingles', from_waste_pct: 8, waste_pct: 10 }]);
  assert.equal(auditCorrections([{ item, item_id: 9 }], { expected_waste_pct: null }).length, 0);
});

test('spreadsheet sheets and the PDF use the figures passed in', async () => {
  const doc = {
    estimate: { id: 4, name: 'Hail', kind: 'structure', status: 'draft' },
    job: { job_code: 'J-1' },
    areas: [{ name: 'Roof', kind: 'roof', item_count: 1 }],
    items: [{ area: 'Roof', kind: 'item', description: 'Shingles', action: 'replace', quantity: 10, unit: 'SQ', unit_price_cents: 5000, total_cents: 50000, materials_cents: 50000, labor_cents: 0, equipment_cents: 0, market_cents: 0, op_cents: 0, tax_cents: 0, depreciation_cents: 0, acv_cents: 50000, rcv_cents: 50000, coverage_key: '', note: '' }],
    adjustments: [],
    totals: {
      materials_cents: 40000, labor_cents: 10000, equipment_cents: 0, market_cents: 0, subtotal_cents: 50000,
      overhead_cents: 5000, profit_cents: 5000, op_on_taxes_cents: 200,
      taxes: [{ name: 'State', rate_pct: 6, amount_cents: 3000 }], tax_cents: 3000,
      discount_before_tax_cents: 1000, discount_after_tax_cents: 500,
      rcv_cents: 61700, depreciation_cents: 1700, recoverable_depreciation_cents: 1700, acv_cents: 60000, deductible_cents: 500, net_claim_cents: 59500,
    },
  };
  const lines = estimateTotalLines(doc.totals);
  const byLabel = Object.fromEntries(lines);
  assert.equal(byLabel.Materials + byLabel.Labor + byLabel.Equipment + byLabel['Market conditions'], byLabel.Subtotal);
  assert.equal(byLabel.Subtotal + byLabel.Overhead + byLabel.Profit + byLabel['Overhead and profit on taxes'] + byLabel['State 6 %'] + byLabel['Discounts before tax'] + byLabel['Discounts after tax'], byLabel['Replacement cost (RCV)']);
  assert.equal(byLabel['Replacement cost (RCV)'] + byLabel.Depreciation, byLabel['Actual cash value (ACV)']);
  assert.equal(byLabel['Actual cash value (ACV)'] + byLabel.Deductible, byLabel['Net claim']);
  assert.equal(byLabel['Overhead and profit on taxes'], 200);
  assert.equal(byLabel['Discounts before tax'], -1000);
  assert.equal(byLabel['Discounts after tax'], -500);
  const sheets = estimateSheets(doc);
  assert.equal(sheets[0].rows[0].description, 'Shingles');
  assert.equal(sheets[0].rows[0].total_cents, 50000);
  assert.equal(sheets[1].rows.find((r) => r.label === 'Net claim').cents, 59500);
  assert.equal(sheets[1].rows.find((r) => r.label === 'Overhead and profit on taxes').cents, 200);
  assert.equal(sheets[1].rows.find((r) => r.label === 'Discounts before tax').cents, -1000);
  const pdf = await estimatePdf(doc);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  const loaded = await PDFDocument.load(pdf);
  assert.equal(loaded.getPageCount(), 1);
  assert.equal(loaded.getTitle(), 'Hail');
  const text = pdfStreams(pdf);
  assert.ok(text.includes('Overhead and profit on taxes'));
  assert.ok(text.includes('Discounts before tax'));
  assert.ok(text.includes('Discounts after tax'));
  assert.ok(text.includes('State 6 %'));
});

function pdfStreams(buf) {
  const s = buf.toString('latin1');
  const parts = [];
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m;
  while ((m = re.exec(s))) {
    const raw = Buffer.from(m[1], 'latin1');
    try { parts.push(zlib.inflateSync(raw).toString('latin1')); } catch { parts.push(m[1]); }
  }
  return parts.join('\n').replace(/<([0-9A-Fa-f]+)>/g, (_, hex) => {
    let out = '';
    for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
    return out;
  });
}
