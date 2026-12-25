// A role with jobs.view but not money.view opens an estimate page: the structure stays, every amount goes. The HTML page
// and the JSON/MCP reply share the handler, so this redaction runs in the handler itself, not only in the Field money net.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactMoney } from '../src/tools/field-estimating.js';

const vm = () => ({
  state: 'ok',
  kpis: [{ label: 'RCV', value: '$1,234.00' }, { label: 'Estimates', value: 2 }],
  tabs: [{ key: 'estimate' }, { key: 'recap' }, { key: 'summary' }, { key: 'totals' }, { key: 'audit' }],
  tables: [
    { title: 'Lines', columns: [{ key: 'description' }, { key: 'quantity' }, { key: 'total', kind: 'usd' }, { key: 'acv', kind: 'usd' }], rows: [{ description: 'Paint', quantity: 320, total: '$496.00', acv: '$396.80' }], totals: [{ label: 'RCV', value: '$496.00' }] },
    { title: 'Areas', columns: [{ key: 'name' }, { key: 'walls' }], rows: [{ name: 'Kitchen', walls: 320 }] },
    { title: 'Recap by area', columns: [{ key: 'key' }, { key: 'total', kind: 'usd' }], rows: [{ key: 'Kitchen', total: '$496.00' }] },
    { title: 'Totals', columns: [{ key: 'label' }, { key: 'value' }], rows: [{ label: 'RCV', value: '$496.00' }] },
    { title: 'Audit', columns: [{ key: 'code' }], rows: [{ code: 'no_price' }] },
  ],
  actions: [{ label: 'Download XML', href: '/field/estimate/3.xml?project=1' }, { label: 'Back', href: '/field/estimates?project=1' }],
  extra: {
    estimate: { id: 3, name: 'Hail', revision: 2, layout: { overhead_pct: 10, coverages: [{ deductible_cents: 100000 }] }, totals: { rcv_cents: 49600 } },
    insurance: { carrier: 'X', claim_number: 'C1', deductible_cents: 100000 },
    areas: [{ id: 1, name: 'Kitchen', quantities: { WallsSubs: 320 } }],
    items: [{ id: 9, area_id: 1, kind: 'item', description: 'Paint', unit: 'SF', quantity: 320, unit_materials_cents: 50, total_cents: 49600, depreciation: { pct: 20 } }],
    totals: { rcv_cents: 49600 }, recap: { by: 'area', rows: [{ key: 'Kitchen', total_cents: 49600 }] }, summary: { materials_cents: 16000 }, adjustments: [],
    audit: [{ code: 'no_price' }], xml_url: '/field/estimate/3.xml', xml: { xml: '<Estimate/>' },
    estimates: [{ id: 3, totals: { rcv_cents: 49600 } }],
  },
});

test('redactMoney keeps the structure and removes every amount, the layout, the insurance record and the XML', () => {
  const v = redactMoney(vm());
  assert.deepEqual(v.kpis.map((k) => k.label), ['Estimates']);
  assert.deepEqual(v.tabs.map((x) => x.key), ['estimate', 'audit']);
  assert.deepEqual(v.tables.map((x) => x.title), ['Lines', 'Areas', 'Audit']);
  const lines = v.tables[0];
  assert.deepEqual(lines.columns.map((c) => c.key), ['description', 'quantity']);
  assert.deepEqual(lines.rows[0], { description: 'Paint', quantity: 320 });
  assert.equal(lines.totals, undefined);
  assert.deepEqual(v.tables[1].rows[0], { name: 'Kitchen', walls: 320 });
  assert.deepEqual(v.actions.map((a) => a.label), ['Back']);
  for (const k of ['insurance', 'totals', 'recap', 'summary', 'adjustments', 'xml', 'xml_url']) assert.ok(!(k in v.extra), `${k} gone`);
  assert.equal(v.extra.estimate.layout, undefined); assert.equal(v.extra.estimate.totals, undefined); assert.equal(v.extra.estimate.name, 'Hail');
  assert.deepEqual(Object.keys(v.extra.items[0]).filter((k) => /cents|depreciation/.test(k)), []);
  assert.equal(v.extra.items[0].quantity, 320);
  assert.equal(v.extra.estimates[0].totals, undefined);
  assert.equal(v.extra.areas[0].quantities.WallsSubs, 320, 'quantities are not money');
  assert.equal(v.extra.money_hidden, true);
  assert.ok(!JSON.stringify(v).includes('496'), 'no amount survives anywhere');
});

test('claim totals drops coverage, deductibles and tax columns when money is hidden', () => {
  const v = redactMoney({
    state: 'ok',
    kpis: [{ label: 'Estimates', value: 1 }, { label: 'RCV', value: '$154.00' }],
    tables: [
      { title: 'Estimate summary', columns: [{ key: 'name', label: 'Estimate' }, { key: 'subtotal_cents', label: 'Subtotal' }, { key: 'tax:State', label: 'State', kind: 'usd' }], rows: [{ name: 'Hail', subtotal_cents: '$125.00', 'tax:State': '$4.00' }], totals: [{ label: 'Total', value: '$154.00' }] },
      { title: 'Coverage summary', columns: [{ key: 'name', label: 'Coverage' }, { key: 'rcv', label: 'RCV' }, { key: 'deductible', label: 'Deductible' }, { key: 'net', label: 'Net' }], rows: [{ name: 'Dwelling', rcv: '$154.00', deductible: '$10.00', net: '$130.00' }] },
      { title: 'Deductibles used', columns: [{ key: 'estimate', label: 'Estimate' }, { key: 'deductible', label: 'Deductible' }], rows: [{ estimate: 'Hail', deductible: '$10.00' }] },
    ],
    actions: [{ label: 'Download PDF', href: '/field/estimate/3.pdf?project=1' }, { label: 'Download spreadsheet', href: '/field/estimate/3.xlsx?project=1' }, { label: 'Back', href: '/field/estimates?project=1' }],
    extra: { claim: { total: { rcv_cents: 15400, net_claim_cents: 13000 }, coverages: [{ name: 'Dwelling', deductible_cents: 1000 }], deductibles: [{ deductible_cents: 1000 }] }, pdf_url: '/field/estimate/3.pdf', xlsx_url: '/field/estimate/3.xlsx', pdf: { base64: 'abc' } },
  });
  assert.deepEqual(v.tables.map((t) => t.title), ['Estimate summary']);
  assert.deepEqual(v.tables[0].columns.map((c) => c.key), ['name']);
  assert.deepEqual(v.tables[0].rows[0], { name: 'Hail' });
  assert.equal(v.tables[0].totals, undefined);
  assert.deepEqual(v.actions.map((a) => a.label), ['Back']);
  assert.equal(v.extra.pdf_url, undefined);
  assert.equal(v.extra.xlsx_url, undefined);
  assert.equal(v.extra.pdf, undefined);
  assert.equal(v.extra.claim.total.rcv_cents, null);
  assert.equal(v.extra.claim.coverages[0].deductible_cents, null);
  assert.ok(!JSON.stringify(v).includes('$'), 'no dollar string');
  assert.ok(!JSON.stringify(v).includes('154'), 'no cent amount');
});
