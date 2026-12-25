// The estimate item picker. Search, the category tree, action and grade filters, and favourites
// are pure. Picking a priced row is a snapshot built here and stored by src/field/estimating.js.
// A later catalog edit does not flow back through this snapshot. Empty money stays null.
import { ACTIONS, QUANTITY_SOURCES, UNITS, unitPriceCents } from './estimating-math.js';

// Grades live on the catalog module. Importing it here would cycle (catalog imports the math).
// The five steps are the same fixed list the catalog already uses.
const GRADES = ['1', '2', '3', '4', '5'];

const UNIT_ALIAS = { EACH: 'EA', FT: 'LF', FOOT: 'LF', FEET: 'LF', SQFT: 'SF', SQUARE: 'SQ' };

export function categoryPath(category) {
  return String(category || '').split('/').map((s) => s.trim()).filter(Boolean).join(' / ');
}

// A tree of category paths. "Interior / Walls" is Walls under Interior. Blank categories are not nodes.
export function categoryTree(categories) {
  const root = [];
  const nodes = new Map();
  const paths = [...new Set((categories || []).map(categoryPath).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  for (const path of paths) {
    let acc = '';
    let list = root;
    for (const name of path.split(' / ')) {
      acc = acc ? `${acc} / ${name}` : name;
      let node = nodes.get(acc);
      if (!node) {
        node = { name, path: acc, children: [] };
        nodes.set(acc, node);
        list.push(node);
      }
      list = node.children;
    }
  }
  return root;
}

const partOrNull = (v) => (v == null || v === '' ? null : Number(v));

// One priced row is the item's own price, or one child action and grade. The favourite flag is the item's.
export function pricedRows(item) {
  if (!item) return [];
  const path = categoryPath(item.category);
  const own = {
    catalog_id: Number(item.id),
    price_id: null,
    name: item.name || '',
    item_code: item.item_code || '',
    description: item.long_description || '',
    notes: item.notes || '',
    category: item.category || '',
    category_path: path,
    action: item.default_action || '',
    grade: item.grade || '',
    estimate_unit: item.estimate_unit || '',
    unit: item.unit || '',
    favourite: Number(item.favourite) === 1 ? 1 : null,
    quantity_source: item.quantity_source || '',
    trade: item.trade || '',
    labor_hours_per_unit: item.labor_hours_per_unit == null || item.labor_hours_per_unit === '' ? null : Number(item.labor_hours_per_unit),
    include_subtractions: item.include_subtractions == null || item.include_subtractions === '' ? null : (Number(item.include_subtractions) ? 1 : 0),
    apply_op: item.apply_op == null || item.apply_op === '' ? null : (Number(item.apply_op) ? 1 : 0),
    waste_pct: item.waste_pct == null || item.waste_pct === '' ? null : Number(item.waste_pct),
    min_charge_group: item.min_charge_group || '',
    min_charge_cents: partOrNull(item.min_charge_cents),
    debris_volume: partOrNull(item.debris_volume),
    unit_materials_cents: partOrNull(item.unit_materials_cents),
    unit_labor_cents: partOrNull(item.unit_labor_cents),
    unit_equipment_cents: partOrNull(item.unit_equipment_cents),
    unit_market_cents: partOrNull(item.unit_market_cents),
  };
  own.unit_price_cents = unitPriceCents(own);
  own.unit_price_text = own.unit_price_cents == null ? 'no price yet' : null;
  const children = (item.prices || []).map((p) => {
    const row = {
      ...own,
      price_id: Number(p.id),
      action: p.action || '',
      grade: p.grade || '',
      estimate_unit: p.estimate_unit || own.estimate_unit,
      quantity_source: p.quantity_source || own.quantity_source,
      trade: p.trade || own.trade,
      labor_hours_per_unit: p.labor_hours_per_unit == null || p.labor_hours_per_unit === '' ? own.labor_hours_per_unit : Number(p.labor_hours_per_unit),
      include_subtractions: p.include_subtractions == null ? own.include_subtractions : (Number(p.include_subtractions) ? 1 : 0),
      apply_op: p.apply_op == null ? own.apply_op : (Number(p.apply_op) ? 1 : 0),
      min_charge_group: p.min_charge_group || own.min_charge_group,
      min_charge_cents: p.min_charge_cents == null ? own.min_charge_cents : partOrNull(p.min_charge_cents),
      debris_volume: p.debris_volume == null ? own.debris_volume : partOrNull(p.debris_volume),
      unit_materials_cents: partOrNull(p.unit_materials_cents),
      unit_labor_cents: partOrNull(p.unit_labor_cents),
      unit_equipment_cents: partOrNull(p.unit_equipment_cents),
      unit_market_cents: partOrNull(p.unit_market_cents),
    };
    row.unit_price_cents = unitPriceCents(row);
    row.unit_price_text = row.unit_price_cents == null ? 'no price yet' : null;
    return row;
  });
  return [own, ...children];
}

export function filterPriced(rows, { q = '', category = '', action = '', grade = '', favourite = false } = {}) {
  const query = String(q || '').trim().toLowerCase();
  const cat = category === '__none__' ? '__none__' : categoryPath(category);
  const act = String(action || '').trim().toLowerCase();
  const gr = String(grade || '').trim();
  return (rows || []).filter((r) => {
    if (favourite && Number(r.favourite) !== 1) return false;
    if (act && String(r.action || '') !== act) return false;
    if (gr && String(r.grade || '') !== gr) return false;
    const path = categoryPath(r.category_path || r.category);
    if (cat === '__none__') { if (path) return false; }
    else if (cat && path !== cat && !path.startsWith(`${cat} / `)) return false;
    if (!query) return true;
    const hay = [r.name, r.item_code, r.description, r.notes, path, r.category].join('\n').toLowerCase();
    return hay.includes(query);
  });
}

// Automatic drawing quantities need a known unit, not the historical EA line fallback.
export function knownEstimateUnit(row) {
  const raw = String(row.estimate_unit || row.unit || '').trim().toUpperCase();
  if (UNITS.includes(raw)) return raw;
  if (UNIT_ALIAS[raw] && UNITS.includes(UNIT_ALIAS[raw])) return UNIT_ALIAS[raw];
  return null;
}

const estimateUnit = (row) => knownEstimateUnit(row) || 'EA';

// The line a pick stores. Quantity stays the typed default: a surface quantity is a later click.
// The four unit parts and their originals are the catalog numbers, or null when the catalog has none.
export function snapshotFromPriced(row) {
  const materials = partOrNull(row.unit_materials_cents);
  const labor = partOrNull(row.unit_labor_cents);
  const equipment = partOrNull(row.unit_equipment_cents);
  const market = partOrNull(row.unit_market_cents);
  const action = ACTIONS.includes(row.action) ? row.action : 'replace';
  const source = QUANTITY_SOURCES.includes(row.quantity_source) ? row.quantity_source : 'typed';
  const line = {
    kind: 'item',
    description: String(row.name || '').slice(0, 300),
    action,
    grade: GRADES.includes(String(row.grade || '')) ? String(row.grade) : String(row.grade || '').slice(0, 60),
    category: String(row.category_path || categoryPath(row.category) || '').slice(0, 80),
    unit: estimateUnit(row),
    quantity_source: source,
    quantity: 0,
    labor_hours_per_unit: row.labor_hours_per_unit == null || row.labor_hours_per_unit === '' ? 0 : Number(row.labor_hours_per_unit),
    trade: String(row.trade || '').slice(0, 60),
    min_charge_group: String(row.min_charge_group || '').slice(0, 60),
    note: String(row.description || '').slice(0, 1000),
    catalog_id: Number(row.catalog_id),
    catalog_price_id: row.price_id ? Number(row.price_id) : null,
    unit_materials_cents: materials,
    unit_labor_cents: labor,
    unit_equipment_cents: equipment,
    unit_market_cents: market,
    orig_unit_materials_cents: materials,
    orig_unit_labor_cents: labor,
    orig_unit_equipment_cents: equipment,
    orig_unit_market_cents: market,
  };
  if (row.waste_pct != null && row.waste_pct !== '') line.waste_pct = Number(row.waste_pct);
  if (row.include_subtractions === 0 || row.include_subtractions === 1) line.include_subtractions = row.include_subtractions === 1;
  if (row.apply_op === 0 || row.apply_op === 1) line.apply_op = row.apply_op === 1;
  if (row.min_charge_cents != null && row.min_charge_cents !== '') line.min_charge_cents = Number(row.min_charge_cents);
  if (row.debris_volume != null && row.debris_volume !== '') line.debris_qty = Number(row.debris_volume);
  return line;
}

export function pickerQuery(qy = {}) {
  const action = String(qy.pick_action || '').trim().toLowerCase();
  const grade = String(qy.pick_grade || '').trim();
  return {
    q: String(qy.pick_q || '').slice(0, 120),
    category: String(qy.pick_category || '').slice(0, 80),
    action: ACTIONS.includes(action) ? action : '',
    grade: GRADES.includes(grade) ? grade : '',
    favourite: qy.pick_fav === '1' || qy.pick_fav === 1 || qy.pick_fav === true,
  };
}

export const PICKER_GRADES = GRADES;
export { ACTIONS as PICKER_ACTIONS };
