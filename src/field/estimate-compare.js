// src/field/estimate-compare.js — pure supplement / revision line-diff comparison and carrier scope CSV/TSV parser.
// Zero DB imports. All monetary calculations use exact integer cents. Unpriced rows stay null (never invented $0).
import { parseCsv } from '../util/csv.js';
import { normalizeActionCode, UNITS } from './estimating-math.js';

const iCents = (v) => Math.trunc(Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function badInput(message) {
  throw Object.assign(new Error(message), { crm: true, statusCode: 400 });
}

function sigKey(line, withArea = true) {
  const area = withArea ? String(line.area || '').trim().toLowerCase() : '';
  const desc = String(line.description || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const unit = String(line.unit || '').trim().toUpperCase();
  return `${area}|${desc}|${unit}`;
}

function netIfRecovered(totals = {}) {
  if (totals.net_claim_if_recovered_cents != null) return iCents(totals.net_claim_if_recovered_cents);
  return iCents(totals.net_claim_cents) + iCents(totals.recoverable_depreciation_cents);
}

/**
 * Pure line-by-line & financial delta comparison between a baseline estimate and a target/supplement estimate.
 * Matches lines by `copied_from` revision lineage first, then falls back to normalized `(area, description, unit)`
 * so independent carrier CSV baselines and contractor estimates on the same job compare cleanly.
 */
export function compareEstimateDocs(baseDoc = {}, targetDoc = {}) {
  const baseEst = baseDoc.estimate || {};
  const targetEst = targetDoc.estimate || {};
  const baseItems = (baseDoc.items || []).filter((l) => l && l.kind === 'item');
  const targetItems = (targetDoc.items || []).filter((l) => l && l.kind === 'item');

  const baseById = new Map(baseItems.map((l) => [Number(l.id), l]));
  const claimedBase = new Set();
  const claimedTarget = new Set();
  const pairs = [];

  // Pass 1: exact revision lineage via copied_from
  for (const rev of targetItems) {
    const srcId = rev.copied_from ? Number(rev.copied_from) : null;
    if (srcId && baseById.has(srcId) && !claimedBase.has(srcId)) {
      claimedBase.add(srcId);
      claimedTarget.add(Number(rev.id));
      pairs.push([baseById.get(srcId), rev]);
    }
  }

  // Pass 2: exact (area, description, unit) match for independent baseline scopes
  for (const withArea of [true, false]) {
    const pool = new Map();
    for (const b of baseItems) {
      if (claimedBase.has(Number(b.id))) continue;
      const k = sigKey(b, withArea);
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(b);
    }
    for (const rev of targetItems) {
      if (claimedTarget.has(Number(rev.id))) continue;
      const list = pool.get(sigKey(rev, withArea));
      if (list && list.length) {
        const b = list.shift();
        claimedBase.add(Number(b.id));
        claimedTarget.add(Number(rev.id));
        pairs.push([b, rev]);
      }
    }
  }

  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const [b, r] of pairs) {
    const bQty = Number(b.quantity ?? 0);
    const rQty = Number(r.quantity ?? 0);
    const bUnit = iCents(b.unit_price_cents);
    const rUnit = iCents(r.unit_price_cents);
    const bTot = iCents(b.total_cents);
    const rTot = iCents(r.total_cents);
    const bRcv = iCents(b.rcv_cents);
    const rRcv = iCents(r.rcv_cents);
    const row = {
      status: 'unchanged',
      base_id: Number(b.id),
      target_id: Number(r.id),
      area: r.area || b.area || '',
      description: r.description || b.description || '',
      unit: r.unit || b.unit || 'EA',
      base_action: b.action || '',
      target_action: r.action || '',
      base_quantity: b.quantity ?? null,
      target_quantity: r.quantity ?? null,
      delta_quantity: r2(rQty - bQty),
      base_unit_price_cents: bUnit,
      target_unit_price_cents: rUnit,
      delta_unit_price_cents: rUnit - bUnit,
      base_total_cents: bTot,
      target_total_cents: rTot,
      delta_total_cents: rTot - bTot,
      base_rcv_cents: bRcv,
      target_rcv_cents: rRcv,
      delta_rcv_cents: rRcv - bRcv,
    };
    if (bQty !== rQty || bUnit !== rUnit || bRcv !== rRcv || String(b.action || '') !== String(r.action || '')) {
      row.status = 'changed';
      changed.push(row);
    } else {
      unchanged.push(row);
    }
  }

  for (const r of targetItems) {
    if (claimedTarget.has(Number(r.id))) continue;
    const rQty = Number(r.quantity ?? 0);
    const rUnit = iCents(r.unit_price_cents);
    const rTot = iCents(r.total_cents);
    const rRcv = iCents(r.rcv_cents);
    added.push({
      status: 'added',
      base_id: null,
      target_id: Number(r.id),
      area: r.area || '',
      description: r.description || '',
      unit: r.unit || 'EA',
      base_action: '',
      target_action: r.action || '',
      base_quantity: null,
      target_quantity: r.quantity ?? null,
      delta_quantity: r2(rQty),
      base_unit_price_cents: 0,
      target_unit_price_cents: rUnit,
      delta_unit_price_cents: rUnit,
      base_total_cents: 0,
      target_total_cents: rTot,
      delta_total_cents: rTot,
      base_rcv_cents: 0,
      target_rcv_cents: rRcv,
      delta_rcv_cents: rRcv,
    });
  }

  for (const b of baseItems) {
    if (claimedBase.has(Number(b.id))) continue;
    const bQty = Number(b.quantity ?? 0);
    const bUnit = iCents(b.unit_price_cents);
    const bTot = iCents(b.total_cents);
    const bRcv = iCents(b.rcv_cents);
    removed.push({
      status: 'removed',
      base_id: Number(b.id),
      target_id: null,
      area: b.area || '',
      description: b.description || '',
      unit: b.unit || 'EA',
      base_action: b.action || '',
      target_action: '',
      base_quantity: b.quantity ?? null,
      target_quantity: null,
      delta_quantity: r2(-bQty),
      base_unit_price_cents: bUnit,
      target_unit_price_cents: 0,
      delta_unit_price_cents: -bUnit,
      base_total_cents: bTot,
      target_total_cents: 0,
      delta_total_cents: -bTot,
      base_rcv_cents: bRcv,
      target_rcv_cents: 0,
      delta_rcv_cents: -bRcv,
    });
  }

  const bt = baseDoc.totals || {};
  const tt = targetDoc.totals || {};
  const bRec = netIfRecovered(bt);
  const tRec = netIfRecovered(tt);

  return {
    base_estimate: { id: Number(baseEst.id || 0), name: baseEst.name || 'Baseline', revision: Number(baseEst.revision || 1), status: baseEst.status || 'draft' },
    target_estimate: { id: Number(targetEst.id || 0), name: targetEst.name || 'Estimate', revision: Number(targetEst.revision || 1), status: targetEst.status || 'draft' },
    counts: { added: added.length, changed: changed.length, removed: removed.length, unchanged: unchanged.length },
    added,
    changed,
    removed,
    unchanged,
    rows: [...added, ...changed, ...removed],
    summary: {
      base_rcv_cents: iCents(bt.rcv_cents),
      target_rcv_cents: iCents(tt.rcv_cents),
      delta_rcv_cents: iCents(tt.rcv_cents) - iCents(bt.rcv_cents),
      base_depreciation_cents: iCents(bt.depreciation_cents),
      target_depreciation_cents: iCents(tt.depreciation_cents),
      delta_depreciation_cents: iCents(tt.depreciation_cents) - iCents(bt.depreciation_cents),
      base_recoverable_depreciation_cents: iCents(bt.recoverable_depreciation_cents),
      target_recoverable_depreciation_cents: iCents(tt.recoverable_depreciation_cents),
      delta_recoverable_depreciation_cents: iCents(tt.recoverable_depreciation_cents) - iCents(bt.recoverable_depreciation_cents),
      base_acv_cents: iCents(bt.acv_cents),
      target_acv_cents: iCents(tt.acv_cents),
      delta_acv_cents: iCents(tt.acv_cents) - iCents(bt.acv_cents),
      base_deductible_cents: iCents(bt.deductible_cents),
      target_deductible_cents: iCents(tt.deductible_cents),
      delta_deductible_cents: iCents(tt.deductible_cents) - iCents(bt.deductible_cents),
      base_net_claim_cents: iCents(bt.net_claim_cents),
      target_net_claim_cents: iCents(tt.net_claim_cents),
      delta_net_claim_cents: iCents(tt.net_claim_cents) - iCents(bt.net_claim_cents),
      base_net_if_recovered_cents: bRec,
      target_net_if_recovered_cents: tRec,
      delta_net_if_recovered_cents: tRec - bRec,
    },
  };
}

const HEADER_ALIASES = {
  area: ['area', 'room', 'grouping', 'location', 'section'],
  cat: ['cat', 'category'],
  sel: ['sel', 'selector', 'code', 'itemcode', 'sku'],
  act: ['act', 'action', 'activity'],
  description: ['description', 'desc', 'item', 'lineitem', 'itemdescription', 'scope'],
  qty: ['qty', 'quantity', 'calc', 'amountqty'],
  unit: ['unit', 'uom', 'units'],
  unit_price: ['unitprice', 'price', 'rate', 'replaceprice', 'unitcost'],
  materials: ['materials', 'unitmaterials', 'material'],
  labor: ['labor', 'unitlabor'],
  equipment: ['equipment', 'unitequipment'],
  op: ['op', 'o&p', 'applyop', 'overheadprofit'],
  depreciation: ['depreciation', 'dep', 'depreciationpct', 'deppct'],
  recoverable: ['recoverable', 'recov', 'recoverabledepreciation'],
  coverage: ['coverage', 'cov', 'coveragekey'],
  note: ['note', 'notes', 'comment', 'comments'],
};

function normHead(s) {
  return String(s || '').trim().toLowerCase().replace(/[^a-z0-9&]/g, '');
}

function parseTabular(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '');
  if (!raw.trim()) badInput('Paste a CSV or TSV carrier scope table.');
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) || '';
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  if (tabCount > commaCount) {
    return raw
      .split(/\r?\n/)
      .map((line) => line.split('\t').map((c) => c.trim().replace(/^"(.*)"$/, '$1')))
      .filter((r) => r.some((c) => c !== ''));
  }
  try {
    return parseCsv(raw);
  } catch (e) {
    badInput(e.message || 'Invalid CSV format');
  }
}

function parseOptDollarsToCents(raw, label) {
  const s = String(raw ?? '').trim();
  if (!s || s === '-' || s === '—') return null;
  const clean = s.replace(/[$,\s]/g, '').replace(/^\((.*)\)$/, '-$1');
  const n = Number(clean);
  if (!Number.isFinite(n) || n < 0) badInput(`${label} must be a non-negative dollar amount (got "${s}").`);
  return Math.round(n * 100);
}

function parseOptFlag(raw, dflt = true) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return dflt;
  if (['1', 'y', 'yes', 'true', 'on', 'rec', 'recoverable'].includes(s)) return true;
  if (['0', 'n', 'no', 'false', 'off', 'nonrec', 'non-recoverable'].includes(s)) return false;
  return dflt;
}

/**
 * Parses a pasted CSV or TSV carrier scope schedule into clean RankHub estimate line snapshots.
 * Blank unit prices stay `null` across all four price components (never invented `$0`).
 */
export function parseCarrierScopeCsv(text) {
  const rows = parseTabular(text);
  if (rows.length < 2) badInput('Carrier scope CSV/TSV needs a header row and at least one line item.');
  const head = rows[0].map(normHead);
  const col = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const idx = head.findIndex((h) => aliases.includes(h));
    if (idx >= 0) col[field] = idx;
  }
  if (col.description === undefined) {
    badInput('Carrier scope CSV/TSV must include a Description (or Item) column header.');
  }

  const get = (r, k) => (col[k] === undefined ? '' : String(r[col[k]] ?? '').trim());
  const lines = [];
  const areaSet = new Set();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const desc = get(r, 'description');
    if (!desc) continue;
    const areaName = get(r, 'area');
    if (areaName) areaSet.add(areaName);

    const cat = get(r, 'cat');
    const sel = get(r, 'sel');
    const action = normalizeActionCode(get(r, 'act'), 'replace');

    const rawUnit = get(r, 'unit').replace(/\.$/, '').toUpperCase();
    let unit = UNITS.includes(rawUnit) ? rawUnit : '';
    let qty = null;
    const rawQty = get(r, 'qty');
    if (rawQty) {
      const m = /^([+-]?\d[\d,]*(?:\.\d+)?)\s*([A-Za-z]+)?$/.exec(rawQty.trim());
      if (!m) badInput(`Row ${i + 1}: invalid quantity "${rawQty}".`);
      const parsedQty = Number(m[1].replace(/,/g, ''));
      if (!Number.isFinite(parsedQty) || parsedQty < 0) badInput(`Row ${i + 1}: quantity must be zero or positive.`);
      qty = parsedQty;
      if (!unit && m[2] && UNITS.includes(m[2].toUpperCase())) unit = m[2].toUpperCase();
    }
    if (!unit) unit = 'EA';

    let matCents = parseOptDollarsToCents(get(r, 'materials'), `Row ${i + 1} materials`);
    let labCents = parseOptDollarsToCents(get(r, 'labor'), `Row ${i + 1} labor`);
    let eqpCents = parseOptDollarsToCents(get(r, 'equipment'), `Row ${i + 1} equipment`);
    const unitCents = parseOptDollarsToCents(get(r, 'unit_price'), `Row ${i + 1} unit price`);
    if (matCents == null && labCents == null && eqpCents == null && unitCents != null) {
      labCents = unitCents;
    }

    const recoverable = parseOptFlag(get(r, 'recoverable'), true);
    const rawDep = get(r, 'depreciation');
    let depreciation = { type: 'none', recoverable };
    if (rawDep) {
      if (rawDep.endsWith('%') || (col.depreciation !== undefined && head[col.depreciation].includes('pct'))) {
        const p = Number(rawDep.replace(/%/g, '').trim());
        if (!Number.isFinite(p) || p < 0 || p > 100) badInput(`Row ${i + 1}: depreciation percent must be 0 to 100.`);
        if (p > 0) depreciation = { type: 'pct', pct: p, recoverable };
      } else {
        const flatCents = parseOptDollarsToCents(rawDep, `Row ${i + 1} depreciation`);
        if (flatCents != null && flatCents > 0) depreciation = { type: 'flat', flat_cents: flatCents, recoverable };
      }
    }

    const codeTag = [cat, sel].filter(Boolean).join(' ').trim();
    const rawNote = get(r, 'note');
    const note = [codeTag ? `[${codeTag}]` : '', rawNote].filter(Boolean).join(' ').slice(0, 1000);

    lines.push({
      area_name: areaName,
      kind: 'item',
      description: desc.slice(0, 300),
      category: cat.slice(0, 80),
      action,
      unit,
      quantity_source: 'typed',
      quantity: qty,
      unit_materials_cents: matCents,
      unit_labor_cents: labCents,
      unit_equipment_cents: eqpCents,
      unit_market_cents: null,
      apply_op: parseOptFlag(get(r, 'op'), true),
      coverage_key: get(r, 'coverage').slice(0, 40),
      depreciation,
      note,
    });
  }

  if (!lines.length) badInput('No line items with descriptions were found in the CSV/TSV.');
  if (lines.length > 500) badInput('Import at most 500 lines at a time.');

  const pricedCount = lines.filter((l) => l.unit_materials_cents != null || l.unit_labor_cents != null || l.unit_equipment_cents != null).length;
  return {
    lines,
    areas: [...areaSet],
    summary: {
      count: lines.length,
      priced_count: pricedCount,
      unpriced_count: lines.length - pricedCount,
      areas_count: areaSet.size,
    },
  };
}
