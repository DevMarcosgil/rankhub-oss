// src/field/estimating-form.js — the estimate page's forms, turned into the same objects the MCP tools send. A browser form
// posts flat fields (a_* for an area, i_* for a line, l_* for the totals page; dollars, not cents; repeated names for rows);
// this module builds the `area`, `item` and `layout` objects the actions already take, so the page and MCP share one code
// path in src/field/estimating.js. A form carries its marker (a_form, i_form, l_form): without it nothing is built here and
// the action sees exactly what it was sent. Pure; no DB.
import { MAX_TAXES, ROOF_WASTE_ROWS } from './estimating-math.js';

const arr = (v) => (v === undefined || v === null ? [] : [].concat(v));
const str = (v) => (v === undefined || v === null ? '' : String(v).trim());
const last = (v) => { const a = arr(v); return a.length ? a[a.length - 1] : undefined; };
// A checkbox: present and not "0"/"false" is on. A form lists a hidden "0" first when it wants an unchecked box to read false.
export const flag = (v) => { const x = last(v); return x !== undefined && !['', '0', 'false', 'off', 'no'].includes(String(x).toLowerCase()); };
const numOrU = (v) => { const s = str(last(v)); if (s === '') return undefined; const n = Number(s.replace(/,/g, '')); return Number.isFinite(n) ? n : undefined; };
// Dollars typed by a person to whole cents; blank is undefined so the action's own default stays.
export const cents = (v) => { const s = str(last(v)).replace(/[$,\s]/g, ''); if (s === '') return undefined; const n = Number(s); return Number.isFinite(n) ? Math.round(n * 100) : undefined; };
// Aligned repeated fields -> [{ name: value }]; a row whose every field is blank is dropped.
const rows = (b, names) => {
  const cols = names.map((n) => arr(b[n]));
  const len = Math.max(0, ...cols.map((c) => c.length));
  const out = [];
  for (let i = 0; i < len; i++) { const r = {}; let any = false; names.forEach((n, j) => { const v = str(cols[j][i]); r[n] = v; if (v !== '') any = true; }); if (any) out.push(r); }
  return out;
};
const put = (o, k, v) => { if (v !== undefined) o[k] = v; return o; };

function openingsOf(b) {
  return rows(b, ['a_op_kind', 'a_op_w', 'a_op_h', 'a_op_qty', 'a_op_floor', 'a_op_wall']).filter((r) => r.a_op_kind).map((r) => {
    const o = { kind: r.a_op_kind };
    put(o, 'width_ft', numOrU(r.a_op_w)); put(o, 'height_ft', numOrU(r.a_op_h)); put(o, 'qty', numOrU(r.a_op_qty));
    if (r.a_op_floor === '1') o.to_floor = true; else if (r.a_op_floor === '0') o.to_floor = false;
    if (r.a_op_wall) o.wall = r.a_op_wall;
    return o;
  });
}

export function areaFromForm(b) {
  const kind = str(b.a_kind);
  const area = { kind, name: str(b.a_name) };
  if (str(b.a_id)) area.id = Number(b.a_id);
  if (str(b.a_parent_id)) area.parent_id = Number(b.a_parent_id);
  put(area, 'sort_order', numOrU(b.a_sort_order));
  const geo = {};
  if (kind === 'room') {
    put(geo, 'length_ft', numOrU(b.a_length)); put(geo, 'width_ft', numOrU(b.a_width)); put(geo, 'height_ft', numOrU(b.a_height));
    if (str(b.a_ceiling_type)) geo.ceiling_type = str(b.a_ceiling_type);
    put(geo, 'ceiling_area_sf', numOrU(b.a_ceiling_area));
    geo.openings = openingsOf(b);
  } else if (kind === 'roof') {
    if (str(b.a_measure_id)) area.measure_id = Number(b.a_measure_id);
    put(geo, 'soffit_width_ft', numOrU(b.a_soffit_width)); put(geo, 'fascia_height_ft', numOrU(b.a_fascia_height));
  } else if (kind === 'exterior') {
    put(geo, 'wall_area_sf', numOrU(b.a_wall_area)); put(geo, 'footprint_sf', numOrU(b.a_footprint)); put(geo, 'perimeter_ft', numOrU(b.a_perimeter));
    geo.openings = openingsOf(b);
  } else if (kind === 'stair') {
    geo.stair_type = str(b.a_stair_type);
    const typed = (key, field) => { geo[key] = numOrU(b[field]) === undefined ? null : numOrU(b[field]); };
    typed('risers', 'a_risers'); typed('rise_ft', 'a_rise'); typed('run_ft', 'a_run'); typed('overhang_ft', 'a_overhang');
    typed('base_in', 'a_stair_base'); typed('floor_surface_sf', 'a_floor_surface'); typed('floor_perimeter_ft', 'a_floor_perimeter');
    geo.ceiling_type = str(b.a_stair_ceiling) || null;
  }
  area.geometry = geo;
  return area;
}

export function itemFromForm(b) {
  const it = { kind: str(b.i_kind) || 'item' };
  if (str(b.i_id)) it.id = Number(b.i_id);
  if (str(b.i_area_id)) it.area_id = Number(b.i_area_id);
  if (str(b.i_catalog_id)) it.catalog_id = Number(b.i_catalog_id);
  if (b.i_trade_id !== undefined) { const tv = String(last(b.i_trade_id) ?? '').trim(); it.trade_id = tv === '' ? null : tv; } // the trade by id; blank = no trade
  for (const k of ['description', 'action', 'grade', 'category', 'unit', 'quantity_source', 'quantity_formula', 'trade', 'coverage_key', 'min_charge_group', 'note']) if (b[`i_${k}`] !== undefined) it[k] = String(last(b[`i_${k}`]) ?? '');
  for (const k of ['quantity', 'quantity_multiplier', 'waste_pct', 'labor_hours_per_unit', 'sort_order']) put(it, k, numOrU(b[`i_${k}`]));
  for (const k of ['materials', 'labor', 'equipment', 'market']) put(it, `unit_${k}_cents`, cents(b[`i_unit_${k}`]));
  put(it, 'min_charge_cents', cents(b.i_min_charge));
  for (const k of ['credit', 'include_subtractions', 'apply_op', 'provisional']) it[k] = flag(b[`i_${k}`]);
  it.apply_tax = [1, 2, 3, 4].map((n) => flag(b[`i_tax${n}`]));
  const d = { type: str(b.i_dep_type) || 'none', recoverable: flag(b.i_dep_recoverable) };
  for (const k of ['age', 'first_year_pct', 'additional_year_pct', 'max_pct', 'useful_life', 'pct']) put(d, k, numOrU(b[`i_dep_${k}`]));
  if (str(b.i_dep_condition)) d.condition = str(b.i_dep_condition);
  put(d, 'flat_cents', cents(b.i_dep_flat));
  d.apply_to = Object.fromEntries(['materials', 'labor', 'equipment', 'market', 'op', 'taxes'].map((k) => [k, flag(b[`i_dep_to_${k}`])]));
  it.depreciation = d;
  const comp = (names, map) => rows(b, names).map(map);
  it.components = {
    materials: comp(['i_cm_desc', 'i_cm_price', 'i_cm_cov', 'i_cm_waste', 'i_cm_per'], (r) => put(put(put({ description: r.i_cm_desc, per: r.i_cm_per }, 'price_cents', cents(r.i_cm_price)), 'gross_coverage', numOrU(r.i_cm_cov)), 'waste_pct', numOrU(r.i_cm_waste))),
    labor: comp(['i_cl_work', 'i_cl_trade', 'i_cl_rate', 'i_cl_prod', 'i_cl_waste'], (r) => put(put(put({ work: r.i_cl_work, trade: r.i_cl_trade }, 'rate_cents', cents(r.i_cl_rate)), 'hourly_productivity', numOrU(r.i_cl_prod)), 'waste_pct', numOrU(r.i_cl_waste))),
    equipment: comp(['i_ce_desc', 'i_ce_price', 'i_ce_cov', 'i_ce_waste', 'i_ce_per'], (r) => put(put(put({ description: r.i_ce_desc, per: r.i_ce_per }, 'price_cents', cents(r.i_ce_price)), 'gross_coverage', numOrU(r.i_ce_cov)), 'waste_pct', numOrU(r.i_ce_waste))),
  };
  it.price_lock = { materials: flag(b.i_lock_materials), labor: flag(b.i_lock_labor), equipment: flag(b.i_lock_equipment), market: flag(b.i_lock_market) };
  // A blank box is null, not a missing key: a missing key means "leave the stored value" on a partial save.
  for (const k of ['incidental_pct', 'incidental_hours_per_unit', 'productive_hours_per_unit', 'debris_qty']) if (b[`i_${k}`] !== undefined) it[k] = numOrU(b[`i_${k}`]) ?? null;
  if (b.i_debris_unit !== undefined) it.debris_unit = str(b.i_debris_unit);
  if (b.i_trade_rate !== undefined) it.trade_rate_cents = cents(b.i_trade_rate) ?? null;
  it.paid_when_incurred = flag(b.i_paid_when);
  if (b.i_pwi_item !== undefined) it.pwi_item_id = str(b.i_pwi_item) ? Number(b.i_pwi_item) : null;
  if (b.i_pwi_relation !== undefined) it.pwi_relation = str(b.i_pwi_relation);
  if (str(b.i_doc_id)) it.doc_id = Number(b.i_doc_id);
  it.use_labor_rate = flag(b.i_use_labor_rate);
  // Present only when the line form sent the roof waste table. A save that never had those fields leaves the line alone.
  const rwKeys = ['i_rw_use', 'i_rw_valley_type', 'i_rw_eave', 'i_rw_rake', 'i_rw_len', 'i_rw_coef', 'i_rw_amt', 'i_rw_waste', 'i_rw_apply'];
  if (rwKeys.some((k) => b[k] !== undefined)) {
    const len = arr(b.i_rw_len); const coef = arr(b.i_rw_coef); const amt = arr(b.i_rw_amt);
    it.roof_waste = {
      use: flag(b.i_rw_use), valley_type: str(last(b.i_rw_valley_type)), eave_starter: flag(b.i_rw_eave), rake_starter: flag(b.i_rw_rake),
      rows: ROOF_WASTE_ROWS.map((key, i) => { const row = { key }; put(row, 'length', numOrU(len[i])); put(row, 'coefficient', numOrU(coef[i])); put(row, 'amount', numOrU(amt[i])); return row; }),
    };
    put(it.roof_waste, 'waste_pct', numOrU(b.i_rw_waste));
    if (flag(b.i_rw_apply)) it.roof_waste_apply = true;
  }
  return it;
}

// The bulk and replace forms. A price box left blank is not a change. Coverage, O&P, tax and provisional change only when their switch is on.
export function bulkPatchFromForm(b) {
  const patch = {};
  if (flag(b.b_set_coverage)) patch.coverage_key = str(b.b_coverage);
  if (flag(b.b_set_op)) patch.apply_op = flag(b.b_apply_op);
  if (flag(b.b_set_provisional)) patch.provisional = flag(b.b_provisional);
  if (flag(b.b_set_tax)) patch.apply_tax = [1, 2, 3, 4].map((n) => flag(b[`b_tax${n}`]));
  if (flag(b.b_set_dep)) {
    const d = { type: str(b.b_dep_type) || 'none' };
    put(d, 'pct', numOrU(b.b_dep_pct));
    patch.depreciation = d;
  }
  for (const k of ['materials', 'labor', 'equipment', 'market']) {
    const c = cents(b[`b_unit_${k}`]);
    if (c !== undefined) patch[`unit_${k}_cents`] = c;
  }
  return patch;
}

export function layoutFromForm(b) {
  const lay = {};
  put(lay, 'overhead_pct', numOrU(b.l_overhead)); put(lay, 'profit_pct', numOrU(b.l_profit));
  lay.cumulative_op = flag(b.l_cumulative_op); lay.op_on_taxes = flag(b.l_op_on_taxes); lay.cumulative_taxes = flag(b.l_cumulative_taxes);
  const taxes = [];
  for (let n = 1; n <= MAX_TAXES; n++) {
    const name = str(b[`l_tax${n}_name`]); const rate = numOrU(b[`l_tax${n}_rate`]);
    taxes.push({ blank: !name && rate === undefined, name: name || 'Tax', rate_pct: rate ?? 0, on: Object.fromEntries(['materials', 'labor', 'equipment', 'market', 'op'].map((k) => [k, flag(b[`l_tax${n}_on_${k}`])])) });
  }
  while (taxes.length && taxes[taxes.length - 1].blank) taxes.pop(); // trailing blanks go; a blank in the middle stays so each line's tax flags keep their slot
  lay.taxes = taxes.map(({ blank, ...t }) => t);
  lay.factors = {}; for (const k of ['materials', 'labor', 'equipment', 'market']) put(lay.factors, k, numOrU(b[`l_factor_${k}`]));
  lay.waste_mode = str(b.l_waste_mode) === 'quantity' ? 'quantity' : 'materials_price';
  const disc = (p) => rows(b, [`${p}_desc`, `${p}_flat`, `${p}_pct`, `${p}_persist`]).map((r) => {
    const d = put(put({ description: r[`${p}_desc`] || 'Discount', persist: r[`${p}_persist`] === '1' }, 'flat_cents', cents(r[`${p}_flat`])), 'pct', numOrU(r[`${p}_pct`]));
    return d;
  });
  lay.discounts = { before_tax: disc('l_db'), after_tax: disc('l_da') };
  lay.min_charges = { use: flag(b.l_mc_use), mode: str(b.l_mc_mode) || 'total', apply_op: flag(b.l_mc_op) };
  lay.coverages = rows(b, ['l_cov_key', 'l_cov_name', 'l_cov_type', 'l_cov_limit', 'l_cov_ded', 'l_cov_reserve', 'l_cov_parent']).filter((r) => r.l_cov_key).map((r) => {
    const c = { key: r.l_cov_key, name: r.l_cov_name || r.l_cov_key, type: r.l_cov_type, parent_key: r.l_cov_parent || '' };
    if (cents(r.l_cov_limit) !== undefined) c.limit_cents = cents(r.l_cov_limit); // blank = no limit
    put(c, 'deductible_cents', cents(r.l_cov_ded)); if (cents(r.l_cov_reserve) !== undefined) c.reserve_cents = cents(r.l_cov_reserve);
    return c;
  });
  lay.apply_limits = flag(b.l_apply_limits);
  lay.deductible = { mode: str(b.l_ded_mode) || 'auto', manual: rows(b, ['l_dm_key', 'l_dm_amt']).filter((r) => r.l_dm_key).map((r) => ({ coverage_key: r.l_dm_key, amount_cents: cents(r.l_dm_amt) ?? 0 })) };
  put(lay.deductible, 'flat_cents', cents(b.l_ded_flat));
  lay.depreciation = { recoverable: flag(b.l_dep_recoverable), hide_recoverable_when_unused: flag(b.l_dep_hide_recoverable) };
  put(lay.depreciation, 'max_pct', numOrU(b.l_dep_max));
  lay.finalization = { mode: str(b.l_fin_mode) || 'none', reference: str(b.l_fin_reference), date: str(b.l_fin_date) || null };
  lay.comments = str(b.l_comments).slice(0, 4000);
  lay.print_comments = flag(b.l_print_comments);
  return lay;
}

// The action's own object when the caller sent one (MCP, REST); else the form's. `marker` is the form's hidden flag.
export const objectOrForm = (b, key, marker, build) => (b[key] !== undefined && b[key] !== '' ? b[key] : b[marker] ? build(b) : b[key]);
