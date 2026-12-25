// The estimate as a spreadsheet: Lines, Totals, Areas. Money columns are cents in, dollars in the sheet (src/util/xlsx.js).
// Cell text is formula-safe in that writer. No figure is computed here.
import { xlsxBuffer } from '../util/xlsx.js';

const usdCols = (pairs) => pairs.map(([key, label]) => ({ key, label, kind: key.endsWith('_cents') ? 'money' : undefined }));
const n = (v) => Number(v) || 0;

// Every figure the stored total uses, in the order a person adds them. Components add to the subtotal.
// Subtotal, overhead, profit, overhead and profit on taxes, each tax, and the two discounts (as negatives) add to RCV.
// Depreciation and the deductible are negatives, so RCV plus depreciation is ACV, and ACV plus the deductible is the net claim.
export function estimateTotalLines(totals = {}) {
  const t = totals;
  const taxes = Array.isArray(t.taxes) && t.taxes.length
    ? t.taxes.map((x) => [`${x.name || 'Tax'}${x.rate_pct != null && x.rate_pct !== '' ? ` ${x.rate_pct} %` : ''}`, n(x.amount_cents)])
    : [['Tax', n(t.tax_cents)]];
  return [
    ['Materials', n(t.materials_cents)], ['Labor', n(t.labor_cents)], ['Equipment', n(t.equipment_cents)], ['Market conditions', n(t.market_cents)],
    ['Subtotal', n(t.subtotal_cents)], ['Overhead', n(t.overhead_cents)], ['Profit', n(t.profit_cents)], ['Overhead and profit on taxes', n(t.op_on_taxes_cents)],
    ...taxes,
    ['Discounts before tax', -n(t.discount_before_tax_cents)], ['Discounts after tax', -n(t.discount_after_tax_cents)],
    ['Replacement cost (RCV)', n(t.rcv_cents)], ['Depreciation', -n(t.depreciation_cents)], ['Recoverable depreciation', n(t.recoverable_depreciation_cents)],
    ...(n(t.non_recoverable_depreciation_cents) > 0 ? [['Non-recoverable depreciation', n(t.non_recoverable_depreciation_cents)]] : []),
    ['Actual cash value (ACV)', n(t.acv_cents)], ['Deductible', -n(t.deductible_cents)], ['Net claim', n(t.net_claim_cents)],
    ...(n(t.recoverable_depreciation_cents) > 0 ? [['Net claim if depreciation is recovered', n(t.net_claim_if_recovered_cents ?? (n(t.net_claim_cents) + n(t.recoverable_depreciation_cents)))]] : []),
  ];
}

export function estimateSheets({ estimate, areas = [], items = [], adjustments = [], totals, compare }) {
  const t = totals || {};
  const lineCols = [
    ['area', 'Area'], ['description', 'Description'], ['action', 'Action'], ['quantity', 'Quantity'], ['unit', 'Unit'],
    ['unit_price_cents', 'Unit price'], ['materials_cents', 'Materials'], ['labor_cents', 'Labor'], ['equipment_cents', 'Equipment'], ['market_cents', 'Market conditions'],
    ['total_cents', 'Total'], ['op_cents', 'Overhead and profit'], ['tax_cents', 'Tax'], ['depreciation_cents', 'Depreciation'], ['acv_cents', 'ACV'], ['rcv_cents', 'RCV'],
    ['coverage_key', 'Coverage'], ['note', 'Note'],
  ];
  const lines = items.map((l) => ({
    area: l.area || '', description: l.kind && l.kind !== 'item' ? `[${l.kind}] ${l.description || l.note || ''}` : (l.description || ''),
    action: l.action || '', quantity: l.quantity ?? '', unit: l.unit || '',
    unit_price_cents: l.unit_price_cents ?? 0, materials_cents: l.materials_cents ?? 0, labor_cents: l.labor_cents ?? 0,
    equipment_cents: l.equipment_cents ?? 0, market_cents: l.market_cents ?? 0, total_cents: l.total_cents ?? 0,
    op_cents: l.op_cents ?? 0, tax_cents: l.tax_cents ?? 0, depreciation_cents: l.depreciation_cents ?? 0,
    acv_cents: l.acv_cents ?? 0, rcv_cents: l.rcv_cents ?? 0, coverage_key: l.coverage_key || '', note: l.note || '',
  }));
  for (const a of adjustments) lines.push({ area: 'Minimum charge', description: a.description || a.group || 'Adjustment', quantity: a.quantity ?? 1, unit: a.unit || 'LS', total_cents: a.total_cents ?? 0, materials_cents: a.materials_cents ?? 0, labor_cents: a.labor_cents ?? 0, equipment_cents: 0, market_cents: 0, unit_price_cents: a.total_cents ?? 0, op_cents: 0, tax_cents: 0, depreciation_cents: 0, acv_cents: 0, rcv_cents: a.total_cents ?? 0, action: '', coverage_key: a.coverage_key || '', note: '' });
  const totalRows = estimateTotalLines(t).map(([label, cents]) => ({ label, cents }));
  const sheets = [
    { name: 'Lines', columns: usdCols(lineCols), rows: lines },
    { name: 'Totals', columns: [{ key: 'label', label: estimate?.name || 'Estimate' }, { key: 'cents', label: 'Amount', kind: 'money' }], rows: totalRows },
    { name: 'Areas', columns: [{ key: 'name', label: 'Area' }, { key: 'kind', label: 'Kind' }, { key: 'lines', label: 'Lines' }], rows: areas.map((a) => ({ name: a.name, kind: a.kind, lines: a.item_count ?? '' })) },
  ];
  if (compare && Array.isArray(compare.rows)) {
    const deltaCols = [
      ['status', 'Status'], ['area', 'Area'], ['description', 'Description'], ['unit', 'Unit'],
      ['base_quantity', 'Baseline Qty'], ['target_quantity', 'Current Qty'], ['delta_quantity', 'Delta Qty'],
      ['base_rcv_cents', 'Baseline RCV'], ['target_rcv_cents', 'Current RCV'], ['delta_rcv_cents', 'Delta RCV'],
    ];
    const deltaRows = compare.rows.map((r) => ({
      status: r.status, area: r.area || '', description: r.description || '', unit: r.unit || '',
      base_quantity: r.base_quantity ?? '', target_quantity: r.target_quantity ?? '', delta_quantity: r.delta_quantity ?? 0,
      base_rcv_cents: n(r.base_rcv_cents), target_rcv_cents: n(r.target_rcv_cents), delta_rcv_cents: n(r.delta_rcv_cents),
    }));
    if (compare.summary) {
      deltaRows.push({
        status: 'TOTAL DELTA', area: '', description: `vs ${compare.base_estimate?.name || 'Baseline'} (#${compare.base_estimate?.id || ''})`, unit: '',
        base_quantity: '', target_quantity: '', delta_quantity: '',
        base_rcv_cents: n(compare.summary.base_rcv_cents), target_rcv_cents: n(compare.summary.target_rcv_cents), delta_rcv_cents: n(compare.summary.delta_rcv_cents),
      });
    }
    sheets.push({ name: 'Supplement Delta', columns: usdCols(deltaCols), rows: deltaRows });
  }
  return sheets;
}

export function estimateXlsx(doc) {
  return xlsxBuffer(estimateSheets(doc));
}
