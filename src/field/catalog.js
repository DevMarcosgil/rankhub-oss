// src/field/catalog.js — the material and labor catalog (migration 092, Roofr stage B, contracts section 5).
// Every item owns its quantity formula (RF-02, 2026-10-30): the measurement fields it sums (measure_keys, one unit group),
// how much of that unit one purchase unit covers, waste, tax, pitch band and supplier. cost_cents stays NULL until Marcos
// types it or imports a supplier price list: no invented prices. Every change to an item lands in field_catalog_log.
// bandOf, quantityOf and qtyFor are pure (no DB).
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { centsOf, money } from './store.js';
import { jobOffice } from './catalog-offices.js';
import { requireProductOffice, validateOffice } from '../crm/product-locations.js';
import { parseCsv } from '../util/csv.js';
import crypto from 'node:crypto';
import { getProfile } from './workspace-profile.js'; // lane I: workspace defaults for waste and tax
import { sortItems, filterBySupplier } from './settings-core.js';
import { MEASURE_KEYS, MEASURE_GROUPS, MEASURE_FIELDS, GROUP_UNIT, GROUP_LABEL, groupOfKey, normalizeTotals, round2 } from './geometry.js';
import { ACTIONS, UNITS as ESTIMATE_UNITS, QUANTITY_SOURCES, unitPriceCents } from './estimating-math.js';
import { ACTION_LABELS, QUANTITY_LABELS } from './estimating-labels.js';

// The measurement contract lives in public/field-geometry.js (one list for the measure, the catalog and the PDF; RF-01):
// fourteen fields in three unit groups, plus area_sqft / squares as the pitched + flat totals, which stay mappable.
export { MEASURE_KEYS, MEASURE_GROUPS, MEASURE_FIELDS, GROUP_UNIT, GROUP_LABEL, groupOfKey };
export const ITEM_KEYS = [...MEASURE_KEYS, 'each'];
export const MEASURE_LABELS = {
  area_sqft: 'area (sq ft)', squares: 'squares', eave_ft: 'eaves (ft)', rake_ft: 'rakes (ft)', ridge_ft: 'ridges (ft)', hip_ft: 'hips (ft)',
  valley_ft: 'valleys (ft)', step_ft: 'step flashing (ft)', wall_ft: 'wall flashing (ft)', transition_ft: 'transitions (ft)', parapet_ft: 'parapets (ft)',
  curb_ft: 'curb flashing (ft)', area_pitched_sqft: 'pitched roof area (sq ft)', area_flat_sqft: 'flat roof area (sq ft)',
  squares_pitched: 'pitched roof area (squares)', squares_flat: 'flat roof area (squares)', each: 'each',
};
// The mapping picker's groups (catalog editor): an item maps to fields of ONE group; the coverage unit follows the group.
export const MAPPING_GROUPS = Object.keys(MEASURE_GROUPS).map(g => ({ key: g, label: GROUP_LABEL[g], unit: GROUP_UNIT[g], keys: MEASURE_GROUPS[g] }));
export const ITEM_TYPES = ['material', 'labor', 'other'];
export const UNITS = ['bundle', 'roll', 'box', 'lf', 'sq', 'each', 'hour', 'tube', 'sheet', 'pail', 'piece'];
export const PITCH_BANDS = ['any', 'low', 'medium', 'steep'];
// Estimate price (migration 381). These sit beside the purchase cost. Empty stays null. Grades are five steps with our own labels.
export const GRADES = ['1', '2', '3', '4', '5'];
export const GRADE_LABELS = { 1: 'Grade 1', 2: 'Grade 2', 3: 'Grade 3', 4: 'Grade 4', 5: 'Grade 5' };
export const PRICE_CENTS = ['unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents', 'min_charge_cents'];
const PRICE_DOLLARS = { unit_materials_cents: 'unit_materials', unit_labor_cents: 'unit_labor', unit_equipment_cents: 'unit_equipment', unit_market_cents: 'unit_market', min_charge_cents: 'min_charge' };
const PRICE_ITEM_FIELDS = ['item_code', 'long_description', 'estimate_unit', 'default_action', 'grade', 'unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents', 'labor_hours_per_unit', 'trade', 'quantity_source', 'include_subtractions', 'apply_op', 'min_charge_group', 'min_charge_cents', 'debris_volume', 'price_list_name', 'effective_month', 'price_source_note'];
export const EDITABLE = ['name', 'type', 'measure_key', 'measure_keys', 'coverage', 'unit', 'cost_cents', 'waste_pct', 'tax_pct', 'supplier', 'sku', 'pitch_band', 'notes', 'category', 'location_id', ...PRICE_ITEM_FIELDS]; // r13: category (migration 138); measure_keys (migration 322); estimate price (migration 381)
const PRICE_DEFAULTS = Object.fromEntries(PRICE_ITEM_FIELDS.map(k => [k, null]));
export const DEFAULTS = { type: 'material', measure_key: 'each', measure_keys: [], coverage: 1, unit: 'each', cost_cents: null, waste_pct: 0, tax_pct: 0, supplier: null, sku: null, pitch_band: 'any', notes: null, category: null, location_id: null, ...PRICE_DEFAULTS };
const FIELD_LABELS = {
  name: 'Name', type: 'Type', measure_key: 'Measured by', measure_keys: 'Mapping', coverage: 'Coverage', unit: 'Unit', cost_cents: 'Cost', waste_pct: 'Waste %',
  tax_pct: 'Tax %', supplier: 'Supplier', sku: 'SKU', pitch_band: 'Pitch band', notes: 'Notes', created: 'Created', active: 'Active', category: 'Category', tax_rates: 'Named tax rates',
  item_code: 'Item code', long_description: 'Long description', estimate_unit: 'Estimate unit', default_action: 'Action', grade: 'Grade',
  unit_materials_cents: 'Materials', unit_labor_cents: 'Labor', unit_equipment_cents: 'Equipment', unit_market_cents: 'Market conditions',
  labor_hours_per_unit: 'Hours per unit', trade: 'Trade', quantity_source: 'Quantity source', include_subtractions: 'Include subtractions',
  apply_op: 'Apply overhead and profit', min_charge_group: 'Minimum charge group', min_charge_cents: 'Minimum charge', debris_volume: 'Debris volume',
  price_list_name: 'Price list', effective_month: 'Effective month', price_source_note: 'Price source note',
};

// Low 0-4/12, medium 5-8/12, steep 9/12 and up. Accepts 6 or '6/12'. Unknown → null.
export function bandOf(pitch) {
  if (pitch == null || String(pitch).trim() === '') return null;
  const n = typeof pitch === 'number' ? pitch : Number(String(pitch).split('/')[0]);
  if (!Number.isFinite(n) || n < 0) return null;
  return n <= 4 ? 'low' : n <= 8 ? 'medium' : 'steep';
}

// ---- RF-03: the quantity formula (docs/re/roofr/walk-2026-10-30/HOW-IT-WORKS-estimator.md 1c, verified on two Roofr proposals) ----
//   quantity = Σ mapped fields ÷ coverage             unrounded (2 dp for display)
//   adjusted = ceil(quantity × (1 + waste))           with the proposal's "Round quantities" switch on (the default)
//            = quantity × (1 + waste) at 2 dp         with it off
//   cost of goods = adjusted × unit cost              (templates.priceOption)
// The product is rounded to 6 decimals before ceil: 50 × 1.1 is 55.00000000000001 in floating point and must order 55, not 56.
// An item with no mapping takes the typed quantity (override) or 1, waste untouched; a typed quantity on a mapped item wins
// too (it is the estimator's own number). A mapped field missing from totals → null ("not measured", never 0): a sparse
// preview stays sparse, while an older stored measure is read on the current contract (geometry.normalizeTotals).
// waste: a number replaces the item's own waste % (the proposal's waste, see wasteFor); null keeps the item's.
// The mapping of an item: measure_keys (array, or the JSON string MariaDB returns), else the older single measure_key.
export const itemKeysOf = (item) => {
  let keys = item?.measure_keys;
  if (typeof keys === 'string') { try { keys = JSON.parse(keys); } catch { keys = null; } }
  if (Array.isArray(keys)) return keys.filter(k => MEASURE_KEYS.includes(k));
  const k = item?.measure_key;
  return k && k !== 'each' && MEASURE_KEYS.includes(k) ? [k] : [];
};
export const groupOfItem = (item) => groupOfKey(itemKeysOf(item)[0]) || null;
const ceil6 = n => Math.ceil(Number(Number(n).toFixed(6)));
const fmtN = (n, dp = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dp });
export function quantityOf(item, totals = {}, { override = null, waste = null, round = true } = {}) {
  const keys = itemKeysOf(item);
  const group = groupOfKey(keys[0]) || null;
  const unit = group ? GROUP_UNIT[group] : null;
  const coverage = Number(item?.coverage);
  const wastePct = waste == null || String(waste).trim() === '' || !Number.isFinite(Number(waste)) ? Number(item?.waste_pct || 0) : Number(waste);
  const base = { keys, labels: keys.map(k => MEASURE_LABELS[k] || k), group, unit, coverage, waste_pct: wastePct, round: !!round, purchase_unit: item?.unit || 'each', missing: [] };
  if (override != null && String(override).trim() !== '') {
    const o = Number(override);
    if (!Number.isFinite(o) || o < 0) return null;
    return { ...base, each: true, sum: null, quantity: o, quantity_2dp: round2(o), adjusted: o, text: `Quantity typed by hand: ${fmtN(o)}` };
  }
  if (!keys.length) return { ...base, each: true, sum: null, quantity: 1, quantity_2dp: 1, adjusted: 1, text: 'Quantity typed by hand (no measurement mapping): 1' };
  const t = normalizeTotals(totals) || {};
  const missing = keys.filter(k => t[k] == null || String(t[k]).trim() === '' || !Number.isFinite(Number(t[k])));
  if (missing.length || !(coverage > 0)) return null;
  const parts = keys.map(k => Number(t[k]));
  const sum = round2(parts.reduce((a, b) => a + b, 0));
  const quantity = sum / coverage;
  const q2 = round2(quantity);
  const withWaste = quantity * (1 + wastePct / 100);
  const adjusted = round ? ceil6(withWaste) : round2(withWaste);
  const sumText = parts.length > 1 ? `${parts.map(p => fmtN(p)).join(' + ')} = ${fmtN(sum)} ${unit}` : `${fmtN(sum)} ${unit}`;
  let text = `Mapped to: ${base.labels.join(' + ')} · Coverage: ${fmtN(coverage, 4)} ${unit} per ${base.purchase_unit} · ${sumText} ÷ ${fmtN(coverage, 4)} = ${fmtN(q2)}`;
  if (wastePct) text += ` · + ${fmtN(wastePct)}% waste = ${fmtN(round2(withWaste))}`;
  text += round ? ` → rounded up to ${fmtN(adjusted)}` : ` (not rounded: ${fmtN(adjusted)})`;
  return { ...base, each: false, sum, quantity, quantity_2dp: q2, adjusted, text };
}
// The quantity a proposal orders and costs: quantityOf(...).adjusted (whole units, or 2 dp with rounding off); null when a
// mapped field is not measured. Older callers keep (item, totals, override, wasteOverride).
export function qtyFor(item, totals = {}, override = null, wasteOverride = null, { round = true } = {}) {
  const r = quantityOf(item, totals, { override, waste: wasteOverride, round });
  return r == null ? null : r.adjusted;
}

// The waste % a proposal applies to one item: only material priced by roof area (the square-feet and squares groups), because
// the measure's recommended waste is roof-surface waste. Labor, linear items (ridge, eave, flashing) and "each" items keep their own.
export const WASTE_GROUPS = ['sqft', 'squares'];
export const WASTE_KEYS = [...MEASURE_GROUPS.sqft, ...MEASURE_GROUPS.squares];
export const wasteFor = (item, proposalWaste) => (!item.waste_typed && proposalWaste != null && item.type === 'material' && WASTE_GROUPS.includes(groupOfItem(item)) ? Number(proposalWaste) : null);

// RF-02: the mapping list. Accepts an array, a JSON array string, or a '+' / '|' / ';' / ',' delimited string
// ('eave_ft+rake_ft'); blank → [] (no mapping: the quantity is typed). Every key is a contract field, all of one unit group.
export function measureKeysOf(v) {
  let list = v;
  if (typeof list === 'string') {
    const s = list.trim();
    if (s.startsWith('[')) { try { list = JSON.parse(s); } catch { fail(400, 'Mapping must be a list of measurement fields'); } }
    else list = s.split(/[+|;,]/);
  }
  if (list == null) return [];
  if (!Array.isArray(list)) list = [list];
  const keys = [...new Set(list.map(x => String(x ?? '').trim().toLowerCase()).filter(Boolean))];
  const bad = keys.filter(k => !MEASURE_KEYS.includes(k) && k !== 'each');
  if (bad.length) fail(400, `Mapping: unknown measurement field ${bad.join(', ')} (one of ${MEASURE_KEYS.join(', ')})`);
  const out = keys.filter(k => k !== 'each');
  const groups = [...new Set(out.map(groupOfKey))];
  if (groups.length > 1) fail(400, `Mapping must stay in one unit group (${groups.map(g => GROUP_LABEL[g]).join(' and ')} were mixed)`);
  return out;
}

function pickIn(v, list, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
function numberIn(v, { label, min = 0, max, above = false, places }) {
  const s = String(v ?? '').trim().replace(/%$/, '');
  const n = Number(s);
  const f = 10 ** places;
  const r = Math.round(n * f) / f;
  if (s === '' || !Number.isFinite(n) || (above ? r <= min : r < min) || r > max) fail(400, `${label} must be a number ${above ? `more than ${min}` : `from ${min} to ${max}`}`);
  return r;
}
const blankTo = (v, d) => (v == null || String(v).trim() === '' ? d : v);
const optionalNumber = (v, opts) => (v == null || String(v).trim() === '' ? null : numberIn(v, opts));
function optionalExact(v, list, label) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!list.includes(s)) fail(400, `${label} must be blank or one of: ${list.join(', ')}`);
  return s;
}
export function actionOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (ACTIONS.includes(low)) return low;
  const fromLabel = ACTIONS.find(a => ACTION_LABELS[a].toLowerCase() === low);
  if (fromLabel) return fromLabel;
  fail(400, `Action must be blank or one of: ${ACTIONS.map(a => ACTION_LABELS[a]).join(', ')}`);
}
export function gradeOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = s.replace(/^grade\s*/i, '');
  if (!GRADES.includes(n)) fail(400, 'Grade must be blank or Grade 1, Grade 2, Grade 3, Grade 4 or Grade 5');
  return n;
}
function estimateUnitOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const up = s.toUpperCase();
  if (!ESTIMATE_UNITS.includes(up)) fail(400, `Estimate unit must be blank or one of: ${ESTIMATE_UNITS.join(', ')}`);
  return up;
}
function tri(v, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return null;
  if (['1', 'yes', 'y', 'true'].includes(s)) return 1;
  if (['0', 'no', 'n', 'false'].includes(s)) return 0;
  fail(400, `${label} must be yes, no, or blank`);
}
function monthOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) fail(400, 'Effective month must be blank or YYYY-MM');
  return s;
}
const CHECK = {
  location_id: v => v == null || v === '' ? null : idOf(v, 'Office'),
  name: v => str(v, { max: 120, min: 1, label: 'Name' }),
  type: v => pickIn(blankTo(v, 'material'), ITEM_TYPES, 'Type'),
  measure_key: v => pickIn(v, ITEM_KEYS, 'Measure'),
  measure_keys: v => measureKeysOf(v),
  coverage: v => numberIn(v, { label: 'Coverage', min: 0, max: 100000, above: true, places: 4 }),
  unit: v => pickIn(v, UNITS, 'Unit'),
  cost_cents: v => centsOf(v, 'Cost'),
  waste_pct: v => numberIn(blankTo(v, 0), { label: 'Waste %', min: 0, max: 50, places: 2 }),
  tax_pct: v => numberIn(blankTo(v, 0), { label: 'Tax %', min: 0, max: 25, places: 2 }),
  supplier: v => str(v, { max: 80, label: 'Supplier' }) || null,
  sku: v => str(v, { max: 60, label: 'SKU' }) || null,
  pitch_band: v => pickIn(blankTo(v, 'any'), PITCH_BANDS, 'Pitch band'),
  notes: v => str(v, { max: 2000, label: 'Notes' }) || null,
  category: v => str(v, { max: 40, label: 'Category' }) || null, // r13 Roofr #39: default supplier per category
  item_code: v => str(v, { max: 60, label: 'Item code' }) || null,
  long_description: v => str(v, { max: 4000, label: 'Long description' }) || null,
  estimate_unit: estimateUnitOf,
  default_action: actionOf,
  grade: gradeOf,
  unit_materials_cents: v => centsOf(v, 'Materials'),
  unit_labor_cents: v => centsOf(v, 'Labor'),
  unit_equipment_cents: v => centsOf(v, 'Equipment'),
  unit_market_cents: v => centsOf(v, 'Market conditions'),
  min_charge_cents: v => centsOf(v, 'Minimum charge'),
  labor_hours_per_unit: v => optionalNumber(v, { label: 'Hours per unit', min: 0, max: 99999999.9999, places: 4 }),
  debris_volume: v => optionalNumber(v, { label: 'Debris volume', min: 0, max: 99999999.9999, places: 4 }),
  trade: v => str(v, { max: 60, label: 'Trade' }) || null,
  quantity_source: v => optionalExact(v, QUANTITY_SOURCES, 'Quantity source'),
  include_subtractions: v => tri(v, 'Include subtractions'),
  apply_op: v => tri(v, 'Apply overhead and profit'),
  min_charge_group: v => str(v, { max: 60, label: 'Minimum charge group' }) || null,
  price_list_name: v => str(v, { max: 120, label: 'Price list' }) || null,
  effective_month: monthOf,
  price_source_note: v => str(v, { max: 255, label: 'Price source note' }) || null,
};
// The form sends cost in dollars ('cost'); the API may send whole cents ('cost_cents'). Both end as centsOf.
// The four estimate parts and the minimum charge use the same pair of names (unit_materials / unit_materials_cents).
function rawOf(input, k) {
  // The page button is also named action (create, update, price-save). Only an estimate action is the price's action.
  if (k === 'default_action' && input.default_action === undefined && ACTIONS.includes(String(input.action || '').trim().toLowerCase())) return input.action;
  const dollar = k === 'cost_cents' ? 'cost' : PRICE_DOLLARS[k];
  if (!dollar) return input[k];
  if (input[dollar] !== undefined) return input[dollar];
  if (input[k] === undefined) return undefined;
  if (input[k] === null || String(input[k]).trim() === '') return '';
  const n = Number(input[k]);
  if (!Number.isSafeInteger(n) || n < 0) fail(400, `${FIELD_LABELS[k] || k} must be a whole number of cents`);
  return (n / 100).toFixed(2);
}

// Validated column values. A key the caller did not send keeps base[key] (or the default on create).
// collect=true returns { f, errors } with every field's message instead of throwing on the first (CSV preview).
export function itemFields(input, base = null, { collect = false } = {}) {
  const f = {};
  const errors = [];
  for (const k of EDITABLE) {
    try {
      const raw = rawOf(input, k);
      f[k] = raw === undefined ? (base ? base[k] : DEFAULTS[k]) : CHECK[k](raw);
    } catch (e) {
      if (!e.crm || !collect) throw e;
      errors.push(e.message);
    }
  }
  if (!f.name && !errors.some(m => /^Name/.test(m))) {
    if (!collect) fail(400, 'Name is required');
    errors.push('Name is required');
  }
  // RF-02: the list and the single key stay in step. A sent list drives the key (its first field, else 'each'); a key sent
  // alone (older API calls, CSV rows) becomes a one-element list; neither sent keeps the base row's list, derived from its
  // key when the row predates migration 322.
  if (!errors.some(m => /^(Mapping|Measure)/.test(m))) {
    if (input.measure_keys !== undefined) f.measure_key = f.measure_keys[0] || 'each';
    else if (input.measure_key !== undefined) f.measure_keys = f.measure_key === 'each' ? [] : [f.measure_key];
    else if (!Array.isArray(f.measure_keys)) f.measure_keys = itemKeysOf(base || f);
  }
  return collect ? { f, errors } : f;
}

const intOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
};
const decOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const flagOrNull = (v) => (v == null || v === '' ? null : (Number(v) ? 1 : 0));
const textOrNull = (v) => (v == null || String(v).trim() === '' ? null : String(v));
export const priceText = (cents) => (cents == null ? 'no price yet' : money(cents));
const pairKey = (action, grade) => `${action || ''}\0${grade || ''}`;
function shape(r) {
  if (!r) return null;
  const measure_keys = itemKeysOf(r);
  const unit_group = groupOfKey(measure_keys[0]) || null;
  const parts = {
    unit_materials_cents: intOrNull(r.unit_materials_cents), unit_labor_cents: intOrNull(r.unit_labor_cents),
    unit_equipment_cents: intOrNull(r.unit_equipment_cents), unit_market_cents: intOrNull(r.unit_market_cents),
  };
  const unit_price_cents = unitPriceCents(parts);
  return {
    ...r, id: Number(r.id), coverage: Number(r.coverage), waste_pct: Number(r.waste_pct), tax_pct: Number(r.tax_pct),
    cost_cents: r.cost_cents == null ? null : Number(r.cost_cents), active: Number(r.active), revision: Number(r.revision),
    measure_keys, unit_group, coverage_unit: unit_group ? GROUP_UNIT[unit_group] : null, // RF-02: the mapping and the unit its coverage is in
    ...parts, labor_hours_per_unit: decOrNull(r.labor_hours_per_unit), debris_volume: decOrNull(r.debris_volume),
    min_charge_cents: intOrNull(r.min_charge_cents), include_subtractions: flagOrNull(r.include_subtractions), apply_op: flagOrNull(r.apply_op),
    item_code: textOrNull(r.item_code), long_description: textOrNull(r.long_description), estimate_unit: textOrNull(r.estimate_unit),
    default_action: textOrNull(r.default_action), grade: textOrNull(r.grade), trade: textOrNull(r.trade),
    quantity_source: textOrNull(r.quantity_source), min_charge_group: textOrNull(r.min_charge_group),
    price_list_name: textOrNull(r.price_list_name), effective_month: textOrNull(r.effective_month), price_source_note: textOrNull(r.price_source_note),
    unit_price_cents, unit_price_text: priceText(unit_price_cents), prices: [],
    favourite: Number(r.favourite) === 1 ? 1 : null,
    catalog_comment: textOrNull(r.catalog_comment),
    catalog_image_path: textOrNull(r.catalog_image_path),
  };
}
function shapePrice(r) {
  const row = {
    id: Number(r.id), catalog_id: Number(r.catalog_id), action: textOrNull(r.action), grade: textOrNull(r.grade),
    estimate_unit: textOrNull(r.estimate_unit), trade: textOrNull(r.trade), quantity_source: textOrNull(r.quantity_source),
    min_charge_group: textOrNull(r.min_charge_group),
    unit_materials_cents: intOrNull(r.unit_materials_cents), unit_labor_cents: intOrNull(r.unit_labor_cents),
    unit_equipment_cents: intOrNull(r.unit_equipment_cents), unit_market_cents: intOrNull(r.unit_market_cents),
    min_charge_cents: intOrNull(r.min_charge_cents), labor_hours_per_unit: decOrNull(r.labor_hours_per_unit), debris_volume: decOrNull(r.debris_volume),
    include_subtractions: flagOrNull(r.include_subtractions), apply_op: flagOrNull(r.apply_op),
  };
  const unit_price_cents = unitPriceCents(row);
  return { ...row, unit_price_cents, unit_price_text: priceText(unit_price_cents) };
}
async function pricesFor(db, scope, ids) {
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const out = new Map();
  if (!list.length) return out;
  const rows = await db.all('SELECT * FROM field_catalog_prices WHERE workspace_id=? AND project_id=? AND catalog_id IN (?) ORDER BY action, grade, id', [scope.workspaceId, scope.projectId, list]);
  for (const r of rows) {
    const k = Number(r.catalog_id);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(shapePrice(r));
  }
  return out;
}
async function withPrices(db, scope, row) {
  if (!row) return row;
  row.prices = (await pricesFor(db, scope, [row.id])).get(row.id) || [];
  return row;
}
export function priceChoices() {
  return {
    actions: ACTIONS.map(a => ({ value: a, label: ACTION_LABELS[a] })),
    grades: GRADES.map(g => ({ value: g, label: GRADE_LABELS[g] })),
    units: [...ESTIMATE_UNITS],
    sources: QUANTITY_SOURCES.map(s => ({ value: s, label: QUANTITY_LABELS[s]?.[0] || s })),
  };
}
const norm = v => (v == null || v === '' ? '' : Array.isArray(v) ? v.join('+') : String(v));
// A JSON column takes a string; everything else goes as it is.
const colVal = (k, v) => (k === 'measure_keys' ? JSON.stringify(Array.isArray(v) ? v : itemKeysOf({ measure_keys: v })) : v);
export function changesOf(row, f) {
  const rowKeys = { ...row, measure_keys: itemKeysOf(row) };
  return EDITABLE.filter(k => norm(rowKeys[k]) !== norm(f[k])).map(k => ({ field: k, old: Array.isArray(rowKeys[k]) ? norm(rowKeys[k]) || null : rowKeys[k] ?? null, new: Array.isArray(f[k]) ? norm(f[k]) || null : f[k] ?? null }));
}
const showVal = (k, v) => (k === 'cost_cents' ? (v == null || v === '' ? 'no cost yet' : money(v)) : PRICE_CENTS.includes(k) ? (v == null || v === '' ? 'no price yet' : money(v)) : v == null || v === '' ? '(blank)' : String(v));
export const changeText = c => `${FIELD_LABELS[c.field] || c.field}: ${showVal(c.field, c.old)} → ${showVal(c.field, c.new)}`;

async function logChanges(db, scope, itemId, changes) {
  for (const c of changes) {
    await db.run('INSERT INTO field_catalog_log (workspace_id, project_id, item_id, field_name, old_value, new_value, changed_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, itemId, c.field, c.old == null ? null : String(c.old).slice(0, 255), c.new == null ? null : String(c.new).slice(0, 255), scope.userId ?? null]);
  }
}
async function lockItem(db, scope, id) {
  const row = await db.get('SELECT * FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Item'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Catalog item not found');
  return shape(row);
}
export async function insertItem(db, scope, f) {
  await validateOffice(db, scope, f.location_id);
  if (await db.get('SELECT id FROM field_catalog WHERE project_id=? AND name=?', [scope.projectId, f.name])) fail(409, `${f.name} is already in the catalog`);
  let r;
  try {
    r = await db.run(`INSERT INTO field_catalog (workspace_id, project_id, public_id, ${EDITABLE.join(', ')}) VALUES (?,?,?,${EDITABLE.map(() => '?').join(',')})`,
      [scope.workspaceId, scope.projectId, crypto.randomUUID(), ...EDITABLE.map(k => colVal(k, f[k]))]);
  } catch (e) { if (e.errno === 1062) fail(409, `${f.name} is already in the catalog`); throw e; }
  await logChanges(db, scope, r.insertId, [{ field: 'created', old: null, new: f.name }]);
  return r.insertId;
}
export async function updateItem(db, scope, row, f, changes) {
  await validateOffice(db, scope, f.location_id, row.location_id);
  if (f.name.toLowerCase() !== row.name.toLowerCase() && await db.get('SELECT id FROM field_catalog WHERE project_id=? AND name=? AND id<>?', [scope.projectId, f.name, row.id])) {
    fail(409, `${f.name} is already in the catalog`);
  }
  await db.run(`UPDATE field_catalog SET ${EDITABLE.map(k => `${k}=?`).join(', ')}, revision=revision+1 WHERE id=?`, [...EDITABLE.map(k => colVal(k, f[k])), row.id]);
  await logChanges(db, scope, row.id, changes);
}

// Lane I (RX-w6-40): a new item that does not say its own waste % or tax % starts from the workspace defaults (Settings > Company).
export async function withWorkspaceDefaults(scope, input) {
  const p = await getProfile(scope.workspaceId).catch(() => null);
  if (!p) return input;
  const out = { ...input };
  if (out.waste_pct === undefined && p.catalog_default_waste_pct) out.waste_pct = p.catalog_default_waste_pct;
  if (out.tax_pct === undefined && p.catalog_default_tax_pct) out.tax_pct = p.catalog_default_tax_pct;
  return out;
}
// No id → create. With id (or item_id) → update guarded by revision (409 when stale); an update that changes nothing
// returns the row as it is (no new revision, no log row).
export async function upsertCatalogItem(scope, input = {}) {
  const id = input.id !== undefined ? input.id : input.item_id;
  if (id === undefined || id === null || id === '') {
    const f = itemFields(await withWorkspaceDefaults(scope, input));
    return tx(async db => shape(await db.get('SELECT * FROM field_catalog WHERE id=?', [await insertItem(db, scope, f)])));
  }
  return tx(async db => {
    const row = await lockItem(db, scope, id);
    if (row.revision !== Number(input.revision)) fail(409, 'This item changed. Refresh before saving.');
    const f = itemFields(input, row);
    const changes = changesOf(row, f);
    if (!changes.length) return row;
    await updateItem(db, scope, row, f, changes);
    return shape(await db.get('SELECT * FROM field_catalog WHERE id=?', [row.id]));
  });
}

export async function archiveCatalogItem(scope, input = {}) {
  return tx(async db => {
    const row = await lockItem(db, scope, input.id ?? input.item_id);
    const active = input.restore ? 1 : 0;
    if (row.active !== active) {
      await db.run('UPDATE field_catalog SET active=?, revision=revision+1 WHERE id=?', [active, row.id]);
      await logChanges(db, scope, row.id, [{ field: 'active', old: row.active, new: active }]);
    }
    return { id: row.id, active };
  });
}

// Roof parts, "add a price later": the cost of one item typed where the item is used (a proposal line). Same validation, the
// same field_catalog_log row and revision bump as the item editor; no revision is asked for because the page only offers it
// while the cost is empty. A blank cost is refused (it would change nothing). Needs money.edit at the caller.
export async function setItemCost(scope, input = {}) {
  const raw = input.cost !== undefined ? input.cost : input.cost_cents !== undefined && input.cost_cents !== null && input.cost_cents !== '' ? (Number(input.cost_cents) / 100).toFixed(2) : '';
  if (String(raw ?? '').trim() === '') fail(400, 'Type the price per unit');
  return tx(async db => {
    const row = await lockItem(db, scope, input.catalog_id ?? input.item_id ?? input.id);
    if (input.job_id) requireProductOffice(row, await jobOffice(scope, input.job_id, db));
    if (row.cost_cents != null) fail(409, `${row.name} already has a price. Change it on the Catalog page.`); // two open tabs must not overwrite a typed price
    const f = itemFields({ cost: raw }, row);
    const changes = changesOf(row, f);
    if (changes.length) await updateItem(db, scope, row, f, changes);
    return { id: row.id, name: row.name, cost_cents: f.cost_cents, changed: changes.length > 0 };
  });
}

// active: '1' live (default), '0' archived, 'all' both. type filters one ITEM_TYPES value. search matches name, SKU, supplier.
export async function listCatalog(scope, { type = '', active = '1', search = '', sort = '', supplier = '', office } = {}) {
  let where = 'workspace_id=? AND project_id=?';
  const args = [scope.workspaceId, scope.projectId];
  if (office !== undefined) { where += ' AND (location_id IS NULL OR location_id=?)'; args.push(office); }
  if (String(active) !== 'all') { where += ' AND active=?'; args.push(String(active) === '0' ? 0 : 1); }
  if (type) { where += ' AND type=?'; args.push(pickIn(type, ITEM_TYPES, 'Type')); }
  const s = String(search || '').trim();
  if (s) { where += ' AND (name LIKE ? OR sku LIKE ? OR supplier LIKE ? OR item_code LIKE ?)'; args.push(`%${s}%`, `%${s}%`, `%${s}%`, `%${s}%`); }
  const rows = (await q(`SELECT * FROM field_catalog WHERE ${where} ORDER BY type, name, id LIMIT 2000`, args)).map(shape);
  const taxes = await itemTaxRates(scope, rows.map(r => r.id)); // r13 Roofr #47
  const prices = await pricesFor({ all: q }, scope, rows.map(r => r.id));
  const withTax = rows.map(r => ({ ...r, tax_rates: taxes.get(r.id) || [], prices: prices.get(r.id) || [] }));
  return sort ? sortItems(filterBySupplier(withTax, supplier), sort) : filterBySupplier(withTax, supplier); // lane I: sort and supplier filter
}
export async function readCatalogItem(scope, id) {
  const row = await one('SELECT * FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Item'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Catalog item not found');
  return withPrices({ all: q }, scope, shape(row));
}
export async function listCatalogLog(scope, itemId) {
  return q(`SELECT l.field_name, l.old_value, l.new_value, l.changed_by, u.name AS changed_by_name, l.changed_at
    FROM field_catalog_log l LEFT JOIN users u ON u.id=l.changed_by
    WHERE l.workspace_id=? AND l.project_id=? AND l.item_id=? ORDER BY l.id LIMIT 500`, [scope.workspaceId, scope.projectId, idOf(itemId, 'Item')]);
}
// id → item for the ids that belong to this scope (others are silently absent; callers treat absent as an error).
export async function catalogById(scope, ids) {
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!list.length) return new Map();
  const rows = await q('SELECT * FROM field_catalog WHERE workspace_id=? AND project_id=? AND id IN (?)', [scope.workspaceId, scope.projectId, list]);
  const taxes = await itemTaxRates(scope, list); // r13 Roofr #47: named purchase tax rates, frozen into proposal lines
  const prices = await pricesFor({ all: q }, scope, list);
  return new Map(rows.map(r => { const s = shape(r); return [Number(r.id), { ...s, tax_rates: taxes.get(Number(r.id)) || [], prices: prices.get(s.id) || [] }]; }));
}
// ---------- Jumpstart (contracts section 5: the asphalt reroof list and the flat-roof list, every cost NULL) ----------
// Every item starts measured in its own unit with coverage 1, which is true by definition (one square of underlayment
// covers one square). No supplier pack size is guessed: Marcos changes unit and coverage to how ABC Supply sells it.
const UNIT_NOTE = 'Starts in its measured unit with coverage 1. Change the unit and coverage to how your supplier sells it.';
const BAND_NOTE = 'Pitch bands: low is 0-4/12, medium 5-8/12, steep 9/12 and up. Templates pick the band from the roof\'s predominant pitch.';
const mat = (name, measure_key, unit, extra = {}) => ({ name, type: 'material', measure_key, measure_keys: measure_key === 'each' ? [] : [measure_key], unit, coverage: 1, pitch_band: 'any', supplier: 'ABC Supply', notes: UNIT_NOTE, ...extra });
const labor = (name, pitch_band, extra = {}) => ({ name, type: 'labor', measure_key: 'squares', measure_keys: ['squares'], unit: 'sq', coverage: 1, pitch_band, supplier: null, notes: BAND_NOTE, ...extra });
const other = (name, notes) => ({ name, type: 'other', measure_key: 'each', measure_keys: [], unit: 'each', coverage: 1, pitch_band: 'any', supplier: null, notes });
export const JUMPSTART = [
  // Asphalt shingle reroof
  mat('Architectural shingles', 'squares', 'sq'),
  mat('Starter strip', 'eave_ft', 'lf'),
  mat('Hip and ridge cap - ridges', 'ridge_ft', 'lf'),
  mat('Hip and ridge cap - hips', 'hip_ft', 'lf'),
  mat('Synthetic underlayment', 'squares', 'sq'),
  mat('Ice and water shield - valleys', 'valley_ft', 'lf'),
  mat('Drip edge - eaves', 'eave_ft', 'lf'),
  mat('Drip edge - rakes', 'rake_ft', 'lf'),
  mat('Step flashing', 'step_ft', 'lf'),
  mat('Pipe boots', 'each', 'each', { notes: 'One per pipe. Set the count as a quantity override on the template line.' }),
  mat('Ridge vent', 'ridge_ft', 'lf'),
  mat('Roofing nails', 'squares', 'sq'),
  mat('Roof sealant', 'each', 'tube', { notes: 'Set the count as a quantity override on the template line.' }),
  labor('Tear-off labor - low pitch', 'low'),
  labor('Tear-off labor - medium pitch', 'medium'),
  labor('Tear-off labor - steep pitch', 'steep'),
  labor('Install labor - low pitch', 'low'),
  labor('Install labor - medium pitch', 'medium'),
  labor('Install labor - steep pitch', 'steep'),
  other('Dump fee', 'One per job unless the template line sets a quantity.'),
  other('Permit', 'One per job where the city or county requires it.'),
  // Flat roof systems
  mat('TPO membrane', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  mat('PVC membrane', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  mat('EPDM membrane', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  mat('Insulation board', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  mat('Membrane adhesive', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  mat('Termination bar', 'parapet_ft', 'lf', { notes: `Flat roof, along parapets and walls. ${UNIT_NOTE}` }),
  mat('Fasteners and plates', 'squares', 'sq', { notes: `Flat roof. ${UNIT_NOTE}` }),
  labor('Flat roof install labor', 'any', { notes: 'Per square of flat roof.' }),
];

// Adds every Jumpstart item whose name is not already in the catalog (live or archived), with cost_cents NULL.
export async function seedJumpstart(scope) {
  return tx(async db => {
    const have = new Set((await db.all('SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map(r => r.name.toLowerCase()));
    const names = [];
    for (const s of JUMPSTART) {
      if (have.has(s.name.toLowerCase())) continue;
      await insertItem(db, scope, { ...DEFAULTS, ...s, cost_cents: null });
      names.push(s.name);
    }
    return { created: names.length, skipped: JUMPSTART.length - names.length, names };
  });
}

// ---------- CSV import (supplier price list or a typed sheet) ----------
// New columns are appended. `unit` stays the purchase unit. The estimate unit is `estimate_unit`.
export const CSV_PRICE_COLUMNS = ['item_code', 'long_description', 'estimate_unit', 'default_action', 'grade', 'unit_materials', 'unit_labor', 'unit_equipment', 'unit_market', 'labor_hours_per_unit', 'trade', 'quantity_source', 'include_subtractions', 'apply_op', 'min_charge_group', 'min_charge', 'debris_volume', 'price_list_name', 'effective_month', 'price_source_note'];
export const CSV_COLUMNS = ['name', 'type', 'measure_key', 'measure_keys', 'coverage', 'unit', 'cost', 'waste_pct', 'tax_pct', 'supplier', 'sku', 'pitch_band', 'category', 'uuid', ...CSV_PRICE_COLUMNS]; // uuid (lane I): the item id from the CSV download, matched before the name; measure_keys: fields joined with +, e.g. eave_ft+rake_ft
const BLANK_KEEP = ['cost', ...CSV_PRICE_COLUMNS];
const CHILD_KEYS = ['estimate_unit', 'unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents', 'labor_hours_per_unit', 'trade', 'quantity_source', 'include_subtractions', 'apply_op', 'min_charge_group', 'min_charge_cents', 'debris_volume'];

function collectChecked(input, keys, base) {
  const errors = [];
  const out = {};
  for (const k of keys) {
    const raw = k === 'action' ? (input.default_action !== undefined ? input.default_action : input.action) : k === 'grade' ? input.grade : rawOf(input, k);
    const fn = k === 'action' ? actionOf : k === 'grade' ? gradeOf : CHECK[k];
    try { out[k] = raw === undefined ? (base ? base[k] : null) : fn(raw); }
    catch (e) { if (!e.crm) throw e; errors.push(e.message); }
  }
  return { fields: out, errors };
}
function priceSummary(fields) {
  const who = `${fields.action ? ACTION_LABELS[fields.action] || fields.action : '(no action)'} / ${fields.grade ? GRADE_LABELS[fields.grade] || fields.grade : '(no grade)'}`;
  return `${who}: ${priceText(unitPriceCents(fields))}`;
}
async function writePrice(db, scope, catalogId, fields, existing) {
  const action = fields.action || '';
  const grade = fields.grade || '';
  const vals = [fields.estimate_unit, fields.unit_materials_cents, fields.unit_labor_cents, fields.unit_equipment_cents, fields.unit_market_cents, fields.labor_hours_per_unit, fields.trade, fields.quantity_source, fields.include_subtractions, fields.apply_op, fields.min_charge_group, fields.min_charge_cents, fields.debris_volume];
  if (!existing) {
    try {
      await db.run(`INSERT INTO field_catalog_prices (workspace_id, project_id, catalog_id, action, grade, estimate_unit, unit_materials_cents, unit_labor_cents, unit_equipment_cents, unit_market_cents, labor_hours_per_unit, trade, quantity_source, include_subtractions, apply_op, min_charge_group, min_charge_cents, debris_volume) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [scope.workspaceId, scope.projectId, catalogId, action, grade, ...vals]);
    } catch (e) { if (e.errno === 1062) fail(409, 'That action and grade already has a price'); throw e; }
  } else {
    const hit = await db.run(`UPDATE field_catalog_prices SET action=?, grade=?, estimate_unit=?, unit_materials_cents=?, unit_labor_cents=?, unit_equipment_cents=?, unit_market_cents=?, labor_hours_per_unit=?, trade=?, quantity_source=?, include_subtractions=?, apply_op=?, min_charge_group=?, min_charge_cents=?, debris_volume=? WHERE id=? AND workspace_id=? AND project_id=? AND catalog_id=?`,
      [action, grade, ...vals, existing.id, scope.workspaceId, scope.projectId, catalogId]);
    if (!hit.affectedRows) fail(404, 'Price row not found');
  }
  await db.run('UPDATE field_catalog SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [catalogId, scope.workspaceId, scope.projectId]);
  await logChanges(db, scope, catalogId, [{ field: 'price_row', old: existing ? priceSummary(existing) : null, new: priceSummary(fields) }]);
}

// Rows match existing items by name (case-insensitive). Preview (apply false) writes nothing; apply writes the new and
// update rows in one transaction and skips rejects. A blank cost cell leaves an existing item's cost as it is and leaves
// a new item with no cost. The same is true of every estimate-price cell: blank stays empty and does not write 0.
// A later row of the same name with a different action or grade is another price of that item, not a second item.
// A rejected row is not written at all. Revisions are not checked: the import is a bulk edit, and every change is logged.
export async function importCatalogCsv(scope, { text, apply = false } = {}) {
  let cells;
  try { cells = parseCsv(String(text ?? '')); } catch (e) { fail(400, e.message); }
  if (!cells.length) fail(400, 'Paste a CSV with a header row');
  const head = cells[0].map(h => String(h).trim().toLowerCase());
  const unknown = head.filter(h => h && !CSV_COLUMNS.includes(h));
  if (unknown.length) fail(400, `Unknown column: ${unknown.join(', ')}. Columns: ${CSV_COLUMNS.join(',')}`);
  if (!head.includes('name')) fail(400, 'The header needs a name column');
  if (cells.length - 1 > 2000) fail(400, 'Import at most 2000 rows at a time');
  const hasPriceCols = head.includes('default_action') || head.includes('grade');
  const work = async (db) => {
    const existing = new Map((await db.all(`SELECT * FROM field_catalog WHERE workspace_id=? AND project_id=?${apply ? ' FOR UPDATE' : ''}`, [scope.workspaceId, scope.projectId])).map(r => { const s = shape(r); return [s.name.toLowerCase(), s]; }));
    const byUuid = new Map([...existing.values()].filter(r => r.public_id).map(r => [String(r.public_id).toLowerCase(), r]));
    const priceMap = new Map();
    for (const p of await db.all(`SELECT * FROM field_catalog_prices WHERE workspace_id=? AND project_id=?${apply ? ' FOR UPDATE' : ''}`, [scope.workspaceId, scope.projectId])) {
      const s = shapePrice(p);
      if (!priceMap.has(s.catalog_id)) priceMap.set(s.catalog_id, new Map());
      priceMap.get(s.catalog_id).set(pairKey(s.action, s.grade), s);
    }
    const seen = new Map();
    const rows = [];
    const counts = { new: 0, update: 0, same: 0, reject: 0 };
    const push = (row) => { counts[row.disposition]++; rows.push(row); };
    for (let i = 1; i < cells.length; i++) {
      const line = i + 1;
      const input = {};
      head.forEach((h, j) => { if (h) input[h] = cells[i][j] ?? ''; });
      const name = String(input.name ?? '').trim();
      const key = name.toLowerCase();
      const uuid = String(input.uuid ?? '').trim().toLowerCase();
      if (uuid && !byUuid.has(uuid) && !/^[0-9a-f-]{36}$/.test(uuid)) { push({ line, name, disposition: 'reject', reasons: ['uuid is not a catalog item id (leave it blank for a new item)'], changes: [] }); continue; }
      const base = (uuid && byUuid.get(uuid)) || existing.get(key) || null;
      const prior = name ? seen.get(key) : null;
      const namedAction = head.includes('default_action') && String(input.default_action ?? '').trim() !== '';
      const namedGrade = head.includes('grade') && String(input.grade ?? '').trim() !== '';
      let cellAction = null; let cellGrade = null; const cellErrors = [];
      if (namedAction) { try { cellAction = actionOf(input.default_action); } catch (e) { cellErrors.push(e.message); } }
      if (namedGrade) { try { cellGrade = gradeOf(input.grade); } catch (e) { cellErrors.push(e.message); } }
      if (prior && hasPriceCols && !prior.rejected && (namedAction || namedGrade) && pairKey(cellAction, cellGrade) !== prior.pair) {
        if (cellErrors.length || prior.rejected) { push({ line, name, disposition: 'reject', reasons: cellErrors.length ? cellErrors : [`The item on line ${prior.line} was rejected`], changes: [] }); continue; }
        const itemId = prior.id || base?.id;
        if (apply && !itemId) { push({ line, name, disposition: 'reject', reasons: [`The item on line ${prior.line} was rejected`], changes: [] }); continue; }
        const have = itemId ? priceMap.get(itemId)?.get(pairKey(cellAction, cellGrade)) : null;
        if (have) for (const h of BLANK_KEEP) if (head.includes(h) && String(input[h] ?? '').trim() === '') delete input[h];
        const got = collectChecked(input, ['action', 'grade', ...CHILD_KEYS], have);
        if (got.errors.length || cellErrors.length) { push({ line, name, disposition: 'reject', reasons: [...cellErrors, ...got.errors], changes: [] }); continue; }
        const before = have || { action: null, grade: null };
        const bits = ['action', 'grade', ...CHILD_KEYS].filter(k => norm(before[k]) !== norm(got.fields[k])).map(k => `${FIELD_LABELS[k === 'action' ? 'default_action' : k] || k}: ${showVal(k === 'action' ? 'default_action' : k, before[k])} → ${showVal(k === 'action' ? 'default_action' : k, got.fields[k])}`);
        const disposition = !have ? 'new' : bits.length ? 'update' : 'same';
        const changes = !have ? [`Price row ${priceSummary(got.fields)}`] : bits;
        if (apply && disposition !== 'same') {
          await writePrice(db, scope, itemId, got.fields, have);
          if (!priceMap.has(itemId)) priceMap.set(itemId, new Map());
          priceMap.get(itemId).set(pairKey(got.fields.action, got.fields.grade), { ...got.fields, id: have?.id || 0, catalog_id: itemId });
        }
        push({ line, name, disposition, reasons: [], changes });
        continue;
      }
      if (base) for (const h of BLANK_KEEP) if (head.includes(h) && String(input[h] ?? '').trim() === '') delete input[h];
      const { f, errors } = itemFields(base ? input : await withWorkspaceDefaults(scope, input), base, { collect: true });
      if (name && prior) errors.push(`Duplicate name in this file (line ${prior.line})`);
      else if (name) seen.set(key, { line, pair: null, id: base?.id || null, rejected: false });
      let disposition;
      let changes = [];
      if (errors.length) {
        disposition = 'reject';
        if (name && seen.get(key)?.line === line) seen.get(key).rejected = true;
      } else if (!base) {
        disposition = 'new';
        changes = [`New item, ${f.cost_cents == null ? 'no cost yet' : `cost ${money(f.cost_cents)}`}`];
        if (apply) {
          const id = await insertItem(db, scope, f);
          const saved = { ...f, id, name: f.name, public_id: null };
          existing.set(key, saved);
          if (seen.get(key)) seen.get(key).id = id;
        }
        if (seen.get(key)) seen.get(key).pair = pairKey(f.default_action, f.grade);
      } else {
        const c = changesOf(base, f);
        changes = c.map(changeText);
        disposition = c.length ? 'update' : 'same';
        if (apply && c.length) await updateItem(db, scope, base, f, c);
        if (seen.get(key)) { seen.get(key).pair = pairKey(f.default_action, f.grade); seen.get(key).id = base.id; }
      }
      push({ line, name, disposition, reasons: errors, changes });
    }
    return { applied: Boolean(apply), counts, rows };
  };
  return apply ? tx(work) : work({ all: q, get: one });
}

async function loadPriced(db, scope, id) {
  const row = shape(await db.get('SELECT * FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]));
  return withPrices(db, scope, row);
}
// Mark or clear this user's favourite. Empty is not a favourite. This does not change a price or the purchase cost.
// The answer is the flag only: the estimate page sends this for a role without money.view, so no item price goes back.
const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp' };


function uploadFromBase64(input = {}) {
  let raw = input.content_base64;
  let mime = '';
  if (input.data_url) {
    const m = String(input.data_url).match(/^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/\s=]+)$/i);
    if (!m) fail(400, 'Use a JPEG, PNG, GIF or WebP image.');
    mime = m[1].toLowerCase();
    raw = m[2];
  }
  if (raw == null || String(raw).trim() === '') fail(400, 'Send the image as content_base64 or data_url.');
  let buffer;
  try { buffer = Buffer.from(String(raw).replace(/\s+/g, ''), 'base64'); } catch { fail(400, 'The image was not valid base64.'); }
  if (!buffer.length) fail(400, 'That image is empty.');
  if (buffer.length > 8 * 1024 * 1024) fail(400, 'That image is larger than 8 MB.');
  if (!mime) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50) mime = 'image/png';
    else if (buffer[0] === 0xff && buffer[1] === 0xd8) mime = 'image/jpeg';
    else if (buffer[0] === 0x47 && buffer[1] === 0x49) mime = 'image/gif';
    else if (buffer[0] === 0x52 && buffer[1] === 0x49) mime = 'image/webp';
  }
  const ext = IMAGE_EXT[mime];
  if (!ext) fail(400, 'Use a JPEG, PNG, GIF or WebP image.');
  const filename = String(input.filename || `catalog${ext}`).slice(0, 120);
  return { upload: true, filename, mimetype: mime, buffer };
}

// Comment and image for a catalog item. An empty comment is stored as NULL. An image is a file this person uploaded.
export async function saveCatalogNote(scope, input = {}) {
  const id = idOf(input.catalog_id ?? input.item_id, 'Item');
  const row = await one('SELECT id, catalog_comment, catalog_image_path FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Catalog item not found');
  const comment = input.comment === undefined ? undefined : (String(input.comment).trim() === '' ? null : String(input.comment).trim().slice(0, 4000));
  let image = row.catalog_image_path || null;
  const clear = input.clear_image === true || input.clear_image === 1 || input.clear_image === '1' || input.clear_image === 'yes';
  if (clear) image = null;
  let upload = input.upload;
  if ((!upload || !upload.buffer) && (input.content_base64 || input.data_url)) {
    upload = uploadFromBase64(input);
  }
  if (clear && upload && upload.buffer) fail(400, 'Clear the image or send a new one, not both.');
  if (upload && (upload.upload === true || upload.buffer) && Buffer.isBuffer(upload.buffer) && upload.buffer.length && String(upload.filename || 'x') !== '') {
    const ext = IMAGE_EXT[String(upload.mimetype || '')];
    if (!ext) fail(400, 'Use a JPEG, PNG, GIF or WebP image.');
    if (!upload.buffer.length) fail(400, 'That image is empty.');
    const { putBytes } = await import('./files.js');
    const stored = await putBytes(scope, upload.buffer);
    image = stored.storage_key;
  }
  if (comment === undefined && image === (row.catalog_image_path || null) && !clear) fail(400, 'Type a comment or choose an image.');
  await q('UPDATE field_catalog SET catalog_comment=?, catalog_image_path=? WHERE id=? AND workspace_id=? AND project_id=?', [comment === undefined ? row.catalog_comment ?? null : comment, image, id, scope.workspaceId, scope.projectId]);
  const saved = await one('SELECT catalog_comment, catalog_image_path FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  return { id, catalog_id: id, catalog_comment: saved.catalog_comment || null, has_image: !!saved.catalog_image_path };
}

// The comment and image a line shows. Empty stays empty. The storage path is not returned.
export async function notesForLines(scope, lines = []) {
  const ids = [...new Set(lines.map((l) => Number(l.catalog_id)).filter((n) => n))];
  if (!ids.length) return lines;
  const rows = await q(`SELECT id, catalog_comment, catalog_image_path FROM field_catalog WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
  const by = new Map(rows.map((r) => [Number(r.id), r]));
  return lines.map((l) => {
    const n = by.get(Number(l.catalog_id));
    if (!n) return l;
    return { ...l, catalog_comment: n.catalog_comment || '', catalog_has_image: !!n.catalog_image_path };
  });
}

export async function catalogImageFile(scope, catalogId) {
  const id = idOf(catalogId, 'Item');
  const row = await one('SELECT catalog_image_path FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row?.catalog_image_path) return null;
  const parts = String(row.catalog_image_path).split('/');
  if (Number(parts[0]) !== Number(scope.workspaceId) || Number(parts[1]) !== Number(scope.projectId)) return null;
  const { readLocal } = await import('./files.js');
  let bytes;
  try { bytes = await readLocal(row.catalog_image_path); } catch { return null; }
  if (!bytes) return null;
  const type = bytes[0] === 0x89 ? 'image/png' : bytes[0] === 0xff ? 'image/jpeg' : bytes[0] === 0x47 ? 'image/gif' : 'image/webp';
  return { bytes, type };
}

export async function favouriteCatalogIds(scope) {
  if (!scope.userId) return [];
  const rows = await q('SELECT catalog_id FROM field_catalog_favourites WHERE workspace_id=? AND project_id=? AND user_id=? ORDER BY catalog_id', [scope.workspaceId, scope.projectId, scope.userId]);
  return rows.map((r) => Number(r.catalog_id));
}

export async function withUserFavourites(scope, items = []) {
  const ids = new Set(await favouriteCatalogIds(scope));
  return (items || []).map((i) => ({ ...i, favourite: ids.has(Number(i.id)) ? 1 : null }));
}

export async function setCatalogFavourite(scope, input = {}) {
  const id = idOf(input.catalog_id ?? input.item_id, 'Item');
  const on = input.favourite === true || input.favourite === 1 || input.favourite === '1' || input.favourite === 'yes';
  if (!scope.userId) fail(400, 'Sign in to mark a favourite.');
  const row = await one('SELECT id FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Catalog item not found');
  if (on) {
    await q('INSERT IGNORE INTO field_catalog_favourites (workspace_id, project_id, user_id, catalog_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, id]);
  } else {
    await q('DELETE FROM field_catalog_favourites WHERE workspace_id=? AND project_id=? AND user_id=? AND catalog_id=?', [scope.workspaceId, scope.projectId, scope.userId, id]);
  }
  return { id, catalog_id: id, favourite: on ? 1 : null };
}

// The item's own price, or another action and grade stored as a child row. Empty money stays null.
// remove needs confirm_text REMOVE; without that word nothing is deleted.
export async function saveCatalogPrice(scope, input = {}) {
  return tx(async (db) => {
    const row = await lockItem(db, scope, input.catalog_id ?? input.item_id);
    if (input.revision !== undefined && input.revision !== '' && row.revision !== Number(input.revision)) fail(409, 'This item changed. Refresh before saving.');
    if (input.remove === '1' || input.remove === true || input.remove === 'true') {
      if (String(input.confirm_text || '') !== 'REMOVE') fail(400, 'Type REMOVE to remove this price. Nothing was removed.');
      const price = await db.get('SELECT * FROM field_catalog_prices WHERE id=? AND catalog_id=? AND workspace_id=? AND project_id=?', [idOf(input.price_id, 'Price'), row.id, scope.workspaceId, scope.projectId]);
      if (!price) fail(404, 'Price row not found');
      const shaped = shapePrice(price);
      await db.run('DELETE FROM field_catalog_prices WHERE id=? AND catalog_id=? AND workspace_id=? AND project_id=?', [shaped.id, row.id, scope.workspaceId, scope.projectId]);
      await db.run('UPDATE field_catalog SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
      await logChanges(db, scope, row.id, [{ field: 'price_row', old: priceSummary(shaped), new: null }]);
      return loadPriced(db, scope, row.id);
    }
    const priceId = input.price_id === undefined || input.price_id === '' || input.price_id === null ? null : idOf(input.price_id, 'Price');
    let existing = null;
    if (priceId) {
      const hit = await db.get('SELECT * FROM field_catalog_prices WHERE id=? AND catalog_id=? AND workspace_id=? AND project_id=?', [priceId, row.id, scope.workspaceId, scope.projectId]);
      if (!hit) fail(404, 'Price row not found');
      existing = shapePrice(hit);
    }
    const estimateActionRaw = input.default_action !== undefined ? input.default_action : (ACTIONS.includes(String(input.action || '').trim().toLowerCase()) ? input.action : undefined);
    const actionSent = estimateActionRaw !== undefined;
    const gradeSent = input.grade !== undefined;
    const action = actionSent ? actionOf(estimateActionRaw) : (existing ? existing.action : row.default_action);
    const grade = gradeSent ? gradeOf(input.grade) : (existing ? existing.grade : row.grade);
    const asChild = input.as_child === '1' || input.as_child === 1 || input.as_child === true;
    const onItem = !priceId && !asChild;
    if (onItem) {
      const f = itemFields(input, row);
      const changes = changesOf(row, f);
      if (changes.length) await updateItem(db, scope, row, f, changes);
      return loadPriced(db, scope, row.id);
    }
    if (pairKey(action, grade) === pairKey(row.default_action, row.grade)) fail(400, "That action and grade are this item's own price. Edit them on the item.");
    if (!existing) {
      const hit = await db.get('SELECT * FROM field_catalog_prices WHERE catalog_id=? AND action=? AND grade=? AND workspace_id=? AND project_id=?', [row.id, action || '', grade || '', scope.workspaceId, scope.projectId]);
      if (hit) existing = shapePrice(hit);
    }
    const got = collectChecked({ ...input, default_action: actionSent ? estimateActionRaw : (existing ? existing.action : action), grade: gradeSent ? input.grade : (existing ? existing.grade : grade) }, ['action', 'grade', ...CHILD_KEYS], existing);
    if (got.errors.length) fail(400, got.errors[0]);
    const clash = await db.get('SELECT id FROM field_catalog_prices WHERE catalog_id=? AND action=? AND grade=? AND workspace_id=? AND project_id=? AND id<>?', [row.id, got.fields.action || '', got.fields.grade || '', scope.workspaceId, scope.projectId, existing?.id || 0]);
    if (clash) fail(409, 'That action and grade already has a price');
    const changed = !existing || ['action', 'grade', ...CHILD_KEYS].some(k => norm(existing[k]) !== norm(got.fields[k]));
    if (changed) await writePrice(db, scope, row.id, got.fields, existing);
    return loadPriced(db, scope, row.id);
  });
}

// ---- r13-sales ----
// Roofr #47: named purchase tax rates (field_tax_rates, migration 138). An item may carry several (state + local, say);
// each applies to the item's cost (qty x unit cost, before margin or markup), the same side as the older single tax_pct.
// A proposal line freezes { name, rate_bp, cents } per rate when it is priced, so a later edit never moves a sent total.
export const MAX_TAX_RATE_BP = 2500;
export async function itemTaxRates(scope, itemIds) {
  const ids = [...new Set((itemIds || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  let rows = [];
  try {
    rows = await q(`SELECT c.item_id, t.id, t.name, t.rate_bp FROM field_item_tax_rates c JOIN field_tax_rates t ON t.id=c.tax_rate_id
      WHERE c.workspace_id=? AND c.project_id=? AND c.item_id IN (?) AND t.archived_at IS NULL ORDER BY t.name, t.id`, [scope.workspaceId, scope.projectId, ids]);
  } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return out; throw e; } // a database that has not run 138 yet
  for (const r of rows) {
    const k = Number(r.item_id);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push({ id: Number(r.id), name: r.name, rate_bp: Number(r.rate_bp) });
  }
  return out;
}
// Pure: the tax cents of one line. base = round(qty x unit cost); each named rate is rounded on its own (half up), so the
// line's cost is base + the sum of its tax cents exactly, and an option's cost is the sum of its lines.
export function lineTaxes(baseCents, rates = []) {
  const base = Number(baseCents);
  return (rates || []).map(r => ({ name: String(r.name), rate_bp: Number(r.rate_bp), cents: Math.round(base * Number(r.rate_bp) / 10000) }));
}
function bpOfPct(v, label) {
  const s = String(v ?? '').trim().replace(/%$/, '');
  const n = Number(s);
  if (s === '' || !Number.isFinite(n) || n < 0 || n * 100 > MAX_TAX_RATE_BP) fail(400, `${label} must be a percent from 0 to ${MAX_TAX_RATE_BP / 100}`);
  return Math.round(n * 100);
}
export async function listTaxRates(scope, { archived = false } = {}) {
  try {
    return (await q(`SELECT id, name, rate_bp, archived_at FROM field_tax_rates WHERE workspace_id=? AND project_id=? AND archived_at ${archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY name, id`, [scope.workspaceId, scope.projectId]))
      .map(r => ({ id: Number(r.id), name: r.name, rate_bp: Number(r.rate_bp), archived_at: r.archived_at }));
  } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }
}
// Create (no id) or change a named rate. Changing a rate changes the price of drafts repriced afterwards, never a sent one.
export async function saveTaxRate(scope, input = {}) {
  const name = str(input.name, { max: 80, min: 1, label: 'Tax name' });
  const bp = input.rate_bp != null && input.rate_bp !== '' ? Number(input.rate_bp) : bpOfPct(input.pct ?? input.rate_pct, 'Tax rate');
  if (!Number.isInteger(bp) || bp < 0 || bp > MAX_TAX_RATE_BP) fail(400, `Tax rate must be from 0 to ${MAX_TAX_RATE_BP / 100}%`);
  return tx(async db => {
    const id = input.tax_rate_id ?? input.id;
    if (id != null && id !== '') {
      const row = await db.get('SELECT * FROM field_tax_rates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Tax rate'), scope.workspaceId, scope.projectId]);
      if (!row) fail(404, 'Tax rate not found');
      if (await db.get('SELECT id FROM field_tax_rates WHERE project_id=? AND name=? AND id<>?', [scope.projectId, name, row.id])) fail(409, `${name} already exists`);
      await db.run('UPDATE field_tax_rates SET name=?, rate_bp=? WHERE id=?', [name, bp, row.id]);
      return { id: Number(row.id), name, rate_bp: bp };
    }
    if (await db.get('SELECT id FROM field_tax_rates WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, `${name} already exists`);
    const r = await db.run('INSERT INTO field_tax_rates (workspace_id, project_id, name, rate_bp) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, bp]);
    return { id: Number(r.insertId), name, rate_bp: bp };
  });
}
export async function archiveTaxRate(scope, input = {}) {
  const id = idOf(input.tax_rate_id ?? input.id, 'Tax rate');
  const r = await q(`UPDATE field_tax_rates SET archived_at=${input.restore ? 'NULL' : 'CURRENT_TIMESTAMP(3)'} WHERE id=? AND workspace_id=? AND project_id=?`, [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Tax rate not found');
  return { id, archived: !input.restore };
}
// The named rates of one item: tax_rate_id repeated (form checkboxes) or tax_rate_ids [ ... ] (API). Logged as one change.
export async function setItemTaxRates(scope, input = {}) {
  const raw = input.tax_rate_ids ?? input.tax_rate_id ?? [];
  const list = typeof raw === 'string' && raw.includes(',') ? raw.split(',') : [].concat(raw);
  const wanted = [...new Set(list.filter(v => v !== '' && v != null).map(v => idOf(v, 'Tax rate')))];
  if (wanted.length > 10) fail(400, 'At most 10 named tax rates per item');
  return tx(async db => {
    const item = await lockItem(db, scope, input.item_id ?? input.id);
    const valid = wanted.length ? await db.all('SELECT id, name FROM field_tax_rates WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (?)', [scope.workspaceId, scope.projectId, wanted]) : [];
    if (valid.length !== wanted.length) fail(404, 'Tax rate not found');
    const before = await db.all('SELECT t.name FROM field_item_tax_rates c JOIN field_tax_rates t ON t.id=c.tax_rate_id WHERE c.item_id=? ORDER BY t.name', [item.id]);
    await db.run('DELETE FROM field_item_tax_rates WHERE item_id=? AND workspace_id=?', [item.id, scope.workspaceId]);
    for (const t of valid) await db.run('INSERT INTO field_item_tax_rates (workspace_id, project_id, item_id, tax_rate_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, item.id, t.id]);
    const oldNames = before.map(r => r.name).join(', '); const newNames = valid.map(r => r.name).sort().join(', ');
    if (oldNames !== newNames) {
      await db.run('UPDATE field_catalog SET revision=revision+1 WHERE id=?', [item.id]);
      await logChanges(db, scope, item.id, [{ field: 'tax_rates', old: oldNames || null, new: newNames || null }]);
    }
    return { id: item.id, tax_rate_ids: valid.map(t => Number(t.id)), changed: oldNames !== newNames };
  });
}

// Roofr #39: default supplier per project (category '') and per catalog category (field_supplier_defaults).
export async function listSupplierDefaults(scope) {
  try {
    return (await q('SELECT category, supplier FROM field_supplier_defaults WHERE workspace_id=? AND project_id=? ORDER BY category', [scope.workspaceId, scope.projectId]))
      .map(r => ({ category: r.category || '', supplier: r.supplier }));
  } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }
}
// A blank supplier removes that default.
export async function setSupplierDefault(scope, input = {}) {
  const category = str(input.category ?? '', { max: 40, label: 'Category' }) || '';
  const supplier = str(input.supplier ?? '', { max: 80, label: 'Supplier' }) || '';
  if (!supplier) {
    await q('DELETE FROM field_supplier_defaults WHERE workspace_id=? AND project_id=? AND category=?', [scope.workspaceId, scope.projectId, category]);
    return { category, supplier: null, removed: true };
  }
  await q('INSERT INTO field_supplier_defaults (workspace_id, project_id, category, supplier, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE supplier=VALUES(supplier), updated_by=VALUES(updated_by)',
    [scope.workspaceId, scope.projectId, category, supplier, scope.userId ?? null]);
  return { category, supplier };
}
// Pure: the supplier an order line uses. Its own supplier wins; else the default for its catalog category (matched
// case-insensitively); else the project default; else ''.
export function supplierFor(own, category, defaults = []) {
  if (own && String(own).trim()) return String(own).trim();
  const cat = String(category || '').trim().toLowerCase();
  const byCat = cat ? defaults.find(d => d.category && d.category.toLowerCase() === cat) : null;
  if (byCat) return byCat.supplier;
  return defaults.find(d => !d.category)?.supplier || '';
}

// Roofr #47: CSV file upload with a column mapping. csvMapping reads the header row of any price list and suggests a
// RankHub column for each header (exact name, then a few common synonyms); remapCsv rewrites the file under the RankHub
// header so importCatalogCsv previews and applies it as before. Mapping: { <header index>: <RankHub column or ''> }.
export const MAX_CSV_BYTES = 2 * 1024 * 1024;
const SYNONYMS = {
  name: ['item', 'item name', 'product', 'product name', 'description', 'material'], cost: ['price', 'unit cost', 'unit price', 'cost each', 'net price'],
  sku: ['item #', 'item number', 'part', 'part number', 'product code', 'code'], supplier: ['vendor', 'distributor'], unit: ['uom', 'unit of measure'],
  category: ['group', 'product group', 'class'], coverage: ['coverage per unit'], waste_pct: ['waste', 'waste %'], tax_pct: ['tax', 'tax %'],
  measure_key: ['measured by', 'measure'], measure_keys: ['mapping', 'mapped to', 'measurement mapping'], pitch_band: ['pitch'], type: ['kind'],
};
export function csvTextOf(input = {}) {
  const f = input.file ?? input.csv_file;
  if (f && typeof f === 'object' && Buffer.isBuffer(f.buffer)) {
    if (f.buffer.length > MAX_CSV_BYTES) fail(413, `The CSV file must be ${MAX_CSV_BYTES / 1048576} MB or less`);
    if (f.buffer.includes(0)) fail(400, 'That file is not a CSV text file');
    return f.buffer.toString('utf8').replace(/^﻿/, '');
  }
  return String(input.csv ?? '').replace(/^﻿/, '');
}
export function csvMapping(text) {
  let cells;
  try { cells = parseCsv(String(text ?? '')); } catch (e) { fail(400, e.message); }
  if (!cells.length) fail(400, 'The CSV is empty: it needs a header row');
  const headers = cells[0].map(h => String(h ?? '').trim());
  const used = new Set();
  const suggest = headers.map(h => {
    const k = h.toLowerCase();
    let hit = CSV_COLUMNS.find(c => c === k) || Object.keys(SYNONYMS).find(c => SYNONYMS[c].includes(k)) || '';
    if (hit && used.has(hit)) hit = '';
    if (hit) used.add(hit);
    return hit;
  });
  return { headers, suggest, rows: cells.length - 1, sample: cells.slice(1, 4) };
}
export function remapCsv(text, mapping = {}) {
  let cells;
  try { cells = parseCsv(String(text ?? '')); } catch (e) { fail(400, e.message); }
  if (!cells.length) fail(400, 'The CSV is empty: it needs a header row');
  const n = cells[0].length;
  const target = Array.from({ length: n }, (_, i) => String(mapping[i] ?? mapping[String(i)] ?? '').trim().toLowerCase());
  for (const t of target) if (t && !CSV_COLUMNS.includes(t)) fail(400, `Unknown RankHub column: ${t}`);
  const seen = new Set();
  for (const t of target) { if (!t) continue; if (seen.has(t)) fail(400, `Two CSV columns are mapped to ${t}`); seen.add(t); }
  if (!seen.has('name')) fail(400, 'Map one CSV column to name');
  const keep = target.map((t, i) => (t ? i : -1)).filter(i => i >= 0);
  const esc = v => (/[",\r\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [keep.map(i => target[i]), ...cells.slice(1).map(r => keep.map(i => r[i] ?? ''))].map(r => r.map(esc).join(',')).join('\n');
}
// ---- end r13-sales ----
