// src/field/estimating-math.js — the insurance-estimate arithmetic (Cotality / Xactimate class), pure and DB-free so the
// same module runs in tests, in the tool handler and later in the browser. Nothing here is copied from a vendor: the rules
// are the ones observed on screen during the Cotality Estimate walk (projects/cotality-estimate/FINDINGS.md in the JARVIS
// repo, section 5) and written in our own words. Every money value is an integer in cents; areas are in square feet,
// lengths in feet, percentages are plain numbers (5 = 5 %).
//
// Vocabulary (ours):
//   area       a diagram object the quantities come from: a room (length x width x height with openings), a roof
//              (a job measure's totals), an exterior (typed wall area) or 'general' (no geometry).
//   item       one estimate line: description, action, quantity source, quantity, waste, four unit-price components
//              (materials, labor, equipment, market conditions), flags (O&P, taxes 1-4, credit, provisional),
//              depreciation and a coverage key. kind title|text|note|photo rows carry no money.
//   layout     the estimate's totals page: overhead %, profit %, up to four taxes, regional factors, discounts,
//              minimum charges, coverages, deductible rule and depreciation defaults.
//
// Rounding: component amounts are rounded to the cent per line (half up on non-negative, mirrored for credits), then
// summed; percentages on totals are rounded once at the total. A tampered browser never changes a stored total because
// the store recomputes everything with this module.

import { polygonArea, perimeter as polygonPerimeter, cornerCounts, roofTotals, lengthOf } from './field-sketch-math.js';

export const AREA_KINDS = ['room', 'roof', 'exterior', 'stair', 'general'];
// Stairway types on a floor plan. The words are ours. No quantity is derived from the type.
export const STAIR_TYPES = ['stairway', 'landing_return', 'landing_second'];
export const STAIR_TYPE_LABELS = {
  stairway: 'Stairway',
  landing_return: 'Stairs with a landing and a return',
  landing_second: 'Stairs with a landing and a second flight',
};
// Typed properties of a stair. floor_surface_sf and floor_perimeter_ft are typed quantities, not results.
export const STAIR_FIELDS = ['risers', 'rise_ft', 'run_ft', 'overhang_ft', 'ceiling_type', 'base_in', 'floor_surface_sf', 'floor_perimeter_ft'];
export const ITEM_KINDS = ['item', 'title', 'text', 'note', 'photo'];
export const PRICE_PARTS = ['materials', 'labor', 'equipment', 'market'];
export const PWI_RELATIONS = ['overlaps', 'replaces'];
export const ACTIONS = ['replace', 'remove', 'remove_replace', 'detach_reset', 'clean', 'paint', 'install', 'repair', 'other'];
export const ACTION_SHORT_LABELS = { replace: '+', remove: '-', remove_replace: 'R&R', detach_reset: 'D&R', clean: 'C', paint: 'P', install: 'I', repair: 'R', other: 'O' };
const ACTION_CODE_MAP = {
  '&': 'remove_replace', 'r&r': 'remove_replace', rr: 'remove_replace', 'remove & replace': 'remove_replace', 'remove and replace': 'remove_replace',
  '+': 'replace', '-': 'remove',
  'd&r': 'detach_reset', dr: 'detach_reset', 'detach & reset': 'detach_reset', 'detach and reset': 'detach_reset',
  c: 'clean', p: 'paint', i: 'install', r: 'repair', o: 'other',
};
export function normalizeActionCode(raw, fallback = 'replace') {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return fallback;
  if (ACTIONS.includes(s)) return s;
  return ACTION_CODE_MAP[s] || fallback;
}
export const UNITS = ['SF', 'LF', 'EA', 'SQ', 'CF', 'CY', 'HR', 'DA', 'LS', 'SY', 'BF', 'GL', 'BX', 'RL', 'PR'];
export const OPENING_KINDS = ['door', 'window', 'opening', 'missing_wall'];
export const CEILING_TYPES = ['flat', 'sloped', 'peaked', 'half_peaked', 'flat_peaked'];
// What a quantity can follow. The first group are room measures, the second roof measures, then exterior; 'typed' is a
// quantity typed by hand and 'formula' evaluates a deterministic algebraic expression over the area's measures.
export const ROOM_SOURCES = ['Walls', 'WallsSubs', 'WallsSubsCasBsbd', 'Floor', 'FloorSubs', 'Ceiling', 'CeilingSubs', 'Volume', 'Doors', 'Windows', 'Openings', 'MissingWalls', 'PerimeterFloor', 'PerimeterCeiling', 'InsideCorners', 'OutsideCorners'];
export const ROOF_SOURCES = ['RoofFloor', 'Squares', 'Eaves', 'Rakes', 'Ridge', 'Hips', 'Valleys', 'StepFlash', 'Soffits', 'Fascia', 'Gutters'];
// The unit each roof measure is stored in. Same units as QUANTITY_LABELS. A drop adds a face only when the line's unit is this one.
export const ROOF_SOURCE_UNIT = {
  RoofFloor: 'SF', Squares: 'SQ', Eaves: 'LF', Rakes: 'LF', Ridge: 'LF', Hips: 'LF', Valleys: 'LF',
  StepFlash: 'LF', Soffits: 'SF', Fascia: 'LF', Gutters: 'LF',
};
export const EXTERIOR_SOURCES = ['Exterior', 'ExteriorSubs', 'Footprint', 'BuildingPerimeter'];
export const QUANTITY_SOURCES = ['typed', 'formula', ...ROOM_SOURCES, ...ROOF_SOURCES, ...EXTERIOR_SOURCES];
export const DEPRECIATION_TYPES = ['none', 'flat', 'pct', 'per_year', 'life_expectancy'];
export const CONDITIONS = ['new', 'above_average', 'average', 'below_average'];
// Our own reading of "condition" in a life-expectancy depreciation: a multiplier on the item's age. New = nothing used up.
export const CONDITION_FACTOR = { new: 0, above_average: 0.75, average: 1, below_average: 1.25 };
export const DEDUCTIBLE_MODES = ['auto', 'none', 'manual'];
export const MIN_CHARGE_MODES = ['total', 'component'];
export const MAX_TAXES = 4;
export const DEFAULT_DOOR = { width_ft: 3, height_ft: 6 + 8 / 12, to_floor: true };
export const DEFAULT_WINDOW = { width_ft: 3, height_ft: 4, to_floor: false };
export const DEFAULT_OPENING = { width_ft: 4, height_ft: 6 + 8 / 12, to_floor: true };

export const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
// Cents rounding, half away from zero (a credit rounds like its positive twin).
export const cents = (n) => (n < 0 ? -Math.round(-n) : Math.round(n));
export const num = (v, fb = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
export const pct = (v) => Math.min(1000, Math.max(0, num(v, 0)));
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// Roof waste on one line: a table of numbers a person types (valley, eave starter, rake starter) plus a waste percent
// they type. Nothing in this module turns a length or a coefficient into a waste percent. Those coefficients are not
// in our notes, so an empty cell stays null. "Use this" (apply: true) copies a typed waste percent onto the line and
// turns the Use switch on. A blank percent is not copied and is never stored as 0.
export const ROOF_WASTE_ROWS = ['valley', 'eave_starter', 'rake_starter'];
const ROOF_WASTE_CELL = 1e9;
function roofCell(v) {
  if (v === undefined || v === null || String(v).trim() === '') return { n: null };
  const n = Number(String(v).replace(/,/g, ''));
  if (!Number.isFinite(n) || Math.abs(n) > ROOF_WASTE_CELL) return { error: 'bad_number' };
  return { n };
}
function roofPctCell(v) {
  const c = roofCell(v);
  if (c.error || c.n == null) return c;
  if (c.n < 0 || c.n > 1000) return { error: 'out_of_range' };
  return c;
}
export function emptyRoofWaste() {
  return {
    use: false, valley_type: '', eave_starter: false, rake_starter: false,
    rows: ROOF_WASTE_ROWS.map((key) => ({ key, length: null, coefficient: null, amount: null })),
    waste_pct: null,
  };
}
export function normalizeRoofWaste(raw) {
  const base = emptyRoofWaste();
  if (raw == null || raw === '') return base;
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...base, error: 'bad_number' };
  let error;
  const take = (cell) => { if (cell.error && !error) error = cell.error; return cell.n ?? null; };
  const byKey = new Map((Array.isArray(raw.rows) ? raw.rows : []).filter((r) => r && typeof r === 'object').map((r) => [r.key, r]));
  const out = {
    use: !!raw.use,
    valley_type: String(raw.valley_type ?? '').replace(/[\u0000-\u001f]/g, '').slice(0, 80),
    eave_starter: !!raw.eave_starter,
    rake_starter: !!raw.rake_starter,
    rows: ROOF_WASTE_ROWS.map((key) => {
      const r = byKey.get(key) || {};
      const length = take(roofCell(r.length));
      const coefficient = take(roofCell(r.coefficient));
      let amount = take(roofCell(r.amount));
      // A typed length times a typed coefficient fills a blank amount. A typed amount is kept.
      // No default coefficient is applied, and this never writes a waste percent.
      if (amount == null && length != null && coefficient != null) {
        const n = Math.round(length * coefficient * 1e6) / 1e6;
        if (Number.isFinite(n)) amount = n;
      }
      return { key, length, coefficient, amount };
    }),
    waste_pct: take(roofPctCell(raw.waste_pct)),
  };
  if (error) out.error = error;
  return out;
}
// Copies the typed table percent onto the line only when apply is true and the percent was typed.
export function applyRoofWaste(item, { apply = false } = {}) {
  const rw = normalizeRoofWaste(item && item.roof_waste);
  const { error, ...clean } = rw;
  const next = { ...item, roof_waste: clean };
  if (error) return { item: next, applied: false, reason: error };
  if (!apply) return { item: next, applied: false, reason: 'not_asked' };
  if (clean.waste_pct == null) return { item: next, applied: false, reason: 'empty' };
  return { item: { ...next, waste_pct: clean.waste_pct, roof_waste: { ...clean, use: true } }, applied: true, reason: 'typed' };
}

// ---------------------------------------------------------------------------------------------------------------------
// Area quantities
// ---------------------------------------------------------------------------------------------------------------------

// A rectangular room with flat ceiling and its openings. Rules checked against the Cotality Quantities panel on one room
// (5'1" x 7'10" x 8', one door 2'6" x 2', one window, one opening, one missing wall): Walls = perimeter x height minus the
// missing walls; Walls-subs = Walls minus doors, windows and openings; Floor = Ceiling = length x width; Perim (C) =
// perimeter minus the missing walls; Perim (F) = Perim (C) minus the widths of doors and openings that reach the floor.
// Checked again 11/01 on a 10' x 10' x 8' room in five states (no opening; door; door + window; door + window + opening; then
// base 5.5" and door casing 6"), every number written down before it was read:
//   a door also takes its two casings off Perim (F): w + 2c;
//   Walls-subs-cas-bsbd = Walls-subs - b x Perim (F) - each door's casing (w + 2c)(h + c) - wh - each window's (w + 2c)(h + 2c) - wh,
//   b = base molding height and c = casing width in feet, each rounded to 3 places (3.5" -> 0.292, which the app's 308.32 needs);
//   an opening takes no casing (the app's opening casing defaults to 0; a typed one was not tried, so it is not counted);
//   a full-height opening also comes off Perim (C);
//   a block standing on the floor takes its footprint off Floor-subs, and off Ceiling-subs too when it reaches the ceiling.
// The app agreed to 0.01 in four states and 0.02 in the fifth; its own rounding is not known.
const r3 = (n) => Math.round(n * 1000) / 1000;
export function roomQuantities(geo = {}) {
  const L = Math.max(0, num(geo.length_ft)); const W = Math.max(0, num(geo.width_ft)); const H = Math.max(0, num(geo.height_ft, 8));
  // A drawn room (geometry.polygon, feet) takes its floor and perimeter from the polygon; floor_sf with perimeter_ft are the same
  // numbers typed; else the rectangle L x W.
  const poly = Array.isArray(geo.polygon) && geo.polygon.length >= 3 && geo.polygon.every((p) => Array.isArray(p) && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))) ? geo.polygon.map((p) => [Number(p[0]), Number(p[1])]) : null;
  const typed = !poly && num(geo.floor_sf) > 0 && num(geo.perimeter_ft) > 0;
  const perimeter = poly ? polygonPerimeter(poly) : typed ? num(geo.perimeter_ft) : 2 * (L + W);
  const floor = poly ? polygonArea(poly) : typed ? num(geo.floor_sf) : L * W;
  const corners = poly ? cornerCounts(poly) : { inside: 4, outside: 0 };
  // A missing wall drawn on a segment is a missing_wall opening as wide as the segment.
  const openings = [...(Array.isArray(geo.openings) ? geo.openings : []), ...(Array.isArray(geo.missing_walls) ? geo.missing_walls : []).map((m) => ({ kind: 'missing_wall', width_ft: num(m.width_ft), qty: 1 }))].map(openingOf);
  const by = (kind) => openings.filter((o) => o.kind === kind);
  const area = (list) => sum(list.map((o) => o.width_ft * o.height_ft * o.qty));
  const widths = (list) => sum(list.map((o) => o.width_ft * o.qty));
  const missing = by('missing_wall').map((o) => ({ ...o, height_ft: H }));
  const missingSf = Math.min(perimeter * H, area(missing));
  const walls = Math.max(0, perimeter * H - missingSf);
  const doors = area(by('door')); const windows = area(by('window')); const opens = area(by('opening'));
  const wallsSubs = Math.max(0, walls - doors - windows - opens);
  // An opening as tall as the room leaves no wall above it, so it comes off the ceiling perimeter too (the app: 2'6" x 8' in an 8' room, 40 -> 37.50).
  const perimC = Math.max(0, perimeter - widths(missing) - widths(by('opening').filter((o) => o.height_ft >= H - 1e-9)));
  const doorsDown = by('door').filter((o) => o.to_floor);
  const opensDown = by('opening').filter((o) => o.to_floor && o.height_ft < H - 1e-9); // a full-height one is already off Perim (C)
  const footOf = (o) => (o.kind === 'door' ? o.width_ft + 2 * o.casing_ft : o.width_ft) * o.qty;
  const perimF = Math.max(0, perimC - sum([...doorsDown, ...opensDown].map(footOf)));
  // Base molding: the room's height, or a wall's own where the wall has one and the opening rows say which wall they are on.
  const baseFt = r3(Math.max(0, num(geo.base_in, 3.5)) / 12);
  const segLens = Array.isArray(geo.segment_ft) ? geo.segment_ft.map((l) => Math.max(0, num(l))) : [];
  const wallBase = Array.isArray(geo.wall_base_in) ? geo.wall_base_in : [];
  let baseSf = baseFt * perimF;
  segLens.forEach((len, seg) => {
    const own = wallBase[seg];
    if (own === undefined || own === null || own === '') return;
    if (missing.some((o) => o.seg === seg)) return;
    const onWall = sum([...doorsDown, ...opensDown].filter((o) => o.seg === seg).map(footOf));
    baseSf += (r3(Math.max(0, num(own)) / 12) - baseFt) * Math.max(0, len - onWall);
  });
  const casingSf = sum(by('door').map((o) => ((o.width_ft + 2 * o.casing_ft) * (o.height_ft + o.casing_ft) - o.width_ft * o.height_ft) * o.qty))
    + sum(by('window').map((o) => ((o.width_ft + 2 * o.casing_ft) * (o.height_ft + 2 * o.casing_ft) - o.width_ft * o.height_ft) * o.qty));
  const wallsCasBsbd = Math.max(0, wallsSubs - baseSf - casingSf);
  const blocks = (Array.isArray(geo.blocks) ? geo.blocks : []).map((b) => ({ area_sf: Math.max(0, num(b.area_sf)), h_ft: Math.max(0, num(b.h_ft)), from_floor_ft: Math.max(0, num(b.from_floor_ft)) }));
  const onFloor = sum(blocks.filter((b) => b.from_floor_ft === 0).map((b) => b.area_sf));
  const toCeiling = sum(blocks.filter((b) => b.from_floor_ft + b.h_ft >= H - 1e-9).map((b) => b.area_sf));
  // Partition walls drawn inside the room: new wall surface, both faces (a partition is finished on two sides).
  // No openings, base or casing are taken off a partition; it adds the same area to every wall measure.
  const partitionSf = 2 * sum((Array.isArray(geo.partitions) ? geo.partitions : []).map((p) => Math.max(0, num(p.length_ft)) * Math.max(0, num(p.height_ft, 8))));
  const ceiling = CEILING_TYPES.includes(geo.ceiling_type) && geo.ceiling_type !== 'flat' && num(geo.ceiling_area_sf) > 0 ? num(geo.ceiling_area_sf) : floor;
  return {
    Walls: r2(walls + partitionSf), WallsSubs: r2(wallsSubs + partitionSf), WallsSubsCasBsbd: r2(wallsCasBsbd + partitionSf), Partitions: r2(partitionSf), Floor: r2(floor), FloorSubs: r2(Math.max(0, floor - onFloor)),
    Ceiling: r2(ceiling), CeilingSubs: r2(Math.max(0, ceiling - toCeiling)), Volume: r2(floor * H),
    Doors: r2(doors), Windows: r2(windows), Openings: r2(opens), MissingWalls: r2(missingSf),
    PerimeterFloor: r2(perimF), PerimeterCeiling: r2(perimC),
    InsideCorners: corners.inside, OutsideCorners: corners.outside,
    length_ft: r2(L), width_ft: r2(W), height_ft: r2(H),
  };
}
export function openingOf(o = {}) {
  const kind = OPENING_KINDS.includes(o.kind) ? o.kind : 'opening';
  const d = kind === 'door' ? DEFAULT_DOOR : kind === 'window' ? DEFAULT_WINDOW : DEFAULT_OPENING;
  return {
    kind, qty: Math.max(1, Math.min(50, Math.round(num(o.qty, 1)))),
    width_ft: Math.max(0, num(o.width_ft, d.width_ft)), height_ft: Math.max(0, num(o.height_ft, d.height_ft)),
    casing_ft: kind === 'door' || kind === 'window' ? r3(Math.max(0, num(o.casing_in, 3.5)) / 12) : 0,
    seg: Number.isInteger(o.seg) ? o.seg : null,
    to_floor: kind === 'missing_wall' ? true : o.to_floor === undefined ? d.to_floor : !!o.to_floor,
    wall: ['N', 'E', 'S', 'W', ''].includes(o.wall) ? o.wall : '',
  };
}

// A roof from a job measure's totals (src/field/geometry.js totalsOf shape) plus two typed widths for the soffit and
// fascia. Squares = area / 100, as on the Recap page.
export function roofQuantities(totals = {}, geo = {}) {
  const area = Math.max(0, num(totals.area_sqft)); const eaves = Math.max(0, num(totals.eave_ft)); const rakes = Math.max(0, num(totals.rake_ft));
  const soffitW = Math.max(0, num(geo.soffit_width_ft)); const fasciaH = Math.max(0, num(geo.fascia_height_ft));
  return {
    RoofFloor: r2(area), Squares: r2(area / 100), Eaves: r2(eaves), Rakes: r2(rakes), Ridge: r2(num(totals.ridge_ft)), Hips: r2(num(totals.hip_ft)), Valleys: r2(num(totals.valley_ft)),
    StepFlash: r2(num(totals.step_ft) + num(totals.wall_ft)), Soffits: r2((eaves + rakes) * soffitW), Fascia: r2((eaves + rakes) * (fasciaH > 0 ? 1 : 0)), Gutters: r2(eaves),
    predominant_pitch: totals.predominant_pitch ?? null, measure_id: geo.measure_id ?? null,
  };
}
// A drawn roof: the same roofQuantities, fed by the sketch totals. Soffit and fascia stay the typed widths on the plan
// (Soffits = (eaves + rakes) x width; Fascia = eaves + rakes when a fascia height is set, else 0). Nothing here picks a width.
export function roofPlanQuantities(shapes, props = {}) {
  const totals = roofTotals(Array.isArray(shapes) ? shapes : []).totals;
  return roofQuantities(totals, { soffit_width_ft: props.soffit_width_ft, fascia_height_ft: props.fascia_height_ft });
}

// An exterior elevation typed as gross wall area and its openings, plus footprint and building perimeter.
export function exteriorQuantities(geo = {}) {
  const gross = Math.max(0, num(geo.wall_area_sf)); const openings = (Array.isArray(geo.openings) ? geo.openings : []).map(openingOf);
  const subs = sum(openings.filter((o) => o.kind !== 'missing_wall').map((o) => o.width_ft * o.height_ft * o.qty));
  return { Exterior: r2(gross), ExteriorSubs: r2(Math.max(0, gross - subs)), Footprint: r2(num(geo.footprint_sf)), BuildingPerimeter: r2(num(geo.perimeter_ft)) };
}

// A blank typed field stays null. A bad string stays invalid (ok: false) and is never turned into 0.
function blank(v) { return v === undefined || v === null || (typeof v === 'string' && v.trim() === ''); }
function optNumber(v, hi) {
  if (blank(v)) return { ok: true, value: null };
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > hi) return { ok: false };
  return { ok: true, value: r2(n) };
}
function optLength(v, hi) {
  if (blank(v)) return { ok: true, value: null };
  const n = typeof v === 'string' ? lengthOf(v, NaN) : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > hi) return { ok: false };
  return { ok: true, value: r2(n) };
}
// Check a stair's typed properties. Does not read the polygon and does not produce Floor Surface or Floor Perimeter.
export function normalizeStairGeometry(geo = {}) {
  if (!STAIR_TYPES.includes(geo.stair_type)) return { ok: false, error: `Stair type must be one of ${STAIR_TYPES.join(', ')}` };
  const out = { stair_type: geo.stair_type };
  if (blank(geo.risers)) out.risers = null;
  else {
    const n = typeof geo.risers === 'string' ? Number(geo.risers.trim()) : Number(geo.risers);
    if (!Number.isInteger(n) || n < 0 || n > 500) return { ok: false, error: 'Risers must be a whole number from 0 to 500, or empty' };
    out.risers = n;
  }
  for (const [key, label] of [['rise_ft', 'Rise'], ['run_ft', 'Run'], ['overhang_ft', 'Overhang']]) {
    const r = optLength(geo[key], 60);
    if (!r.ok) return { ok: false, error: `${label} must be a length from 0 to 60 ft, or empty` };
    out[key] = r.value;
  }
  if (blank(geo.ceiling_type)) out.ceiling_type = null;
  else if (!CEILING_TYPES.includes(geo.ceiling_type)) return { ok: false, error: `Ceiling type must be one of ${CEILING_TYPES.join(', ')}` };
  else out.ceiling_type = geo.ceiling_type;
  const base = optNumber(geo.base_in, 60);
  if (!base.ok) return { ok: false, error: 'Base molding must be from 0 to 60 inches, or empty' };
  out.base_in = base.value;
  for (const [key, label] of [['floor_surface_sf', 'Stair floor area'], ['floor_perimeter_ft', 'Stair edge length']]) {
    const r = optNumber(geo[key], 1e7);
    if (!r.ok) return { ok: false, error: `${label} must be a number you type, or empty` };
    out[key] = r.value;
  }
  return { ok: true, geometry: out };
}

// Stair floor area and Stair edge length are typed. There is no formula in our notes, so risers, rise,
// run, overhang and the plan symbol never change these. Empty stays null, not 0.
export function stairQuantities(geo = {}) {
  const one = (v) => {
    if (blank(v)) return null;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    return r2(n);
  };
  return { FloorSurfaceStairs: one(geo.floor_surface_sf), FloorPerimeterStairs: one(geo.floor_perimeter_ft) };
}

// Deterministic suggested stair surface & edge perimeter from typed risers, rise, run, overhang and width (default 3 ft
// or polygon minor axis). Never alters stairQuantities; offered for an explicit "Use suggested" click only.
export function stairSuggestedQuantities(geo = {}) {
  const risers = Number(geo.risers);
  const runFt = Number(geo.run_ft);
  if (!Number.isFinite(risers) || risers <= 0 || !Number.isFinite(runFt) || runFt <= 0) return null;
  const riseFt = Math.max(0, num(geo.rise_ft));
  const overhangFt = Math.max(0, num(geo.overhang_ft));
  let widthFt = Number(geo.width_ft);
  if (!(Number.isFinite(widthFt) && widthFt > 0)) {
    const poly = Array.isArray(geo.polygon) && geo.polygon.length >= 3 ? geo.polygon : null;
    if (poly) {
      const xs = poly.map((p) => Number(p[0])).filter(Number.isFinite);
      const ys = poly.map((p) => Number(p[1])).filter(Number.isFinite);
      const span = Math.min(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      widthFt = span > 0 ? r2(span) : 3;
    } else widthFt = 3;
  }
  const hasLanding = geo.stair_type === 'landing_return' || geo.stair_type === 'landing_second';
  const stepSurface = risers * (riseFt + runFt + overhangFt) * widthFt;
  const landingSurface = hasLanding ? widthFt * widthFt : 0;
  const stringerRun = 2 * risers * Math.hypot(riseFt, runFt);
  const treadEdges = risers * widthFt + (hasLanding ? 2 * widthFt : 0);
  return {
    width_ft: r2(widthFt),
    suggested_floor_surface_sf: r2(stepSurface + landingSurface),
    suggested_floor_perimeter_ft: r2(stringerRun + treadEdges),
  };
}

export function areaQuantities(area = {}, measureTotals = null) {
  const geo = area.geometry || {};
  switch (area.kind) {
    case 'room': return roomQuantities(geo);
    case 'roof': return roofQuantities(measureTotals || geo.totals || {}, geo);
    case 'exterior': return exteriorQuantities(geo);
    case 'stair': return stairQuantities(geo);
    default: return {};
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------------------------------

export function normalizeTaxFlags(v) {
  const out = [false, false, false, false];
  if (Array.isArray(v)) v.forEach((x, i) => { if (i < MAX_TAXES) out[i] = !!x; });
  else if (v && typeof v === 'object') for (let i = 0; i < MAX_TAXES; i++) out[i] = !!(v[i] ?? v[`tax${i + 1}`]);
  return out;
}

export function normalizeDepreciation(d = {}, defaults = {}) {
  const type = DEPRECIATION_TYPES.includes(d.type) ? d.type : 'none';
  const applyTo = { materials: true, labor: true, equipment: true, market: true, op: false, taxes: false, ...(d.apply_to || {}) };
  return {
    type, age: Math.max(0, num(d.age)), first_year_pct: pct(d.first_year_pct), additional_year_pct: pct(d.additional_year_pct),
    max_pct: Math.min(100, pct(d.max_pct ?? defaults.max_pct ?? 100)), useful_life: Math.max(0, num(d.useful_life)),
    condition: CONDITIONS.includes(d.condition) ? d.condition : 'average', flat_cents: Math.max(0, cents(num(d.flat_cents))), pct: Math.min(100, pct(d.pct)),
    recoverable: d.recoverable === undefined ? defaults.recoverable !== false : !!d.recoverable,
    apply_to: Object.fromEntries(Object.entries(applyTo).map(([k, v]) => [k, !!v])),
  };
}

// The depreciation percentage an item carries, from its rule. Life expectancy: age x condition factor over useful life.
export function depreciationPct(dep) {
  switch (dep.type) {
    case 'pct': return Math.min(dep.max_pct, dep.pct);
    case 'per_year': { if (dep.age <= 0) return 0; return Math.min(dep.max_pct, dep.first_year_pct + dep.additional_year_pct * Math.max(0, dep.age - 1)); }
    case 'life_expectancy': { if (dep.useful_life <= 0) return 0; return Math.min(dep.max_pct, (100 * dep.age * (CONDITION_FACTOR[dep.condition] ?? 1)) / dep.useful_life); }
    default: return 0;
  }
}

function resolveFormulaVariable(ident, quantities = {}, includeSubtractions = true) {
  const k = String(ident || '').toUpperCase();
  const q = quantities || {};
  const walls = includeSubtractions && q.WallsSubs != null ? num(q.WallsSubs) : num(q.Walls);
  const ceiling = includeSubtractions && q.CeilingSubs != null ? num(q.CeilingSubs) : num(q.Ceiling);
  const floor = includeSubtractions && q.FloorSubs != null ? num(q.FloorSubs) : num(q.Floor);
  const ext = includeSubtractions && q.ExteriorSubs != null ? num(q.ExteriorSubs) : num(q.Exterior);
  const map = {
    W: walls, WALLS: walls, WG: num(q.Walls), WALLSGROSS: num(q.Walls), WS: num(q.WallsSubs), WALLSSUBS: num(q.WallsSubs),
    WCB: num(q.WallsSubsCasBsbd), WALLSSUBSCASBSBD: num(q.WallsSubsCasBsbd),
    C: ceiling, CEILING: ceiling, CG: num(q.Ceiling), CEILINGGROSS: num(q.Ceiling), CS: num(q.CeilingSubs), CEILINGSUBS: num(q.CeilingSubs),
    F: floor, FLOOR: floor, FG: num(q.Floor), FLOORGROSS: num(q.Floor), FS: num(q.FloorSubs), FLOORSUBS: num(q.FloorSubs),
    WC: walls + ceiling, FWC: floor + walls + ceiling,
    PF: num(q.PerimeterFloor), PERIMETERFLOOR: num(q.PerimeterFloor),
    PC: num(q.PerimeterCeiling), PERIMETERCEILING: num(q.PerimeterCeiling),
    V: num(q.Volume), VOL: num(q.Volume), VOLUME: num(q.Volume),
    L: num(q.length_ft), LL: num(q.length_ft), WI: num(q.width_ft), SW: num(q.width_ft), H: num(q.height_ft), HH: num(q.height_ft),
    DOORS: num(q.Doors), WINDOWS: num(q.Windows), OPENINGS: num(q.Openings), MISSINGWALLS: num(q.MissingWalls),
    PARTITIONS: num(q.Partitions),
    IC: num(q.InsideCorners), INSIDECORNERS: num(q.InsideCorners), OC: num(q.OutsideCorners), OUTSIDECORNERS: num(q.OutsideCorners),
    SF: num(q.RoofFloor), ROOFFLOOR: num(q.RoofFloor), R: num(q.RoofFloor),
    SQ: num(q.Squares), SQUARES: num(q.Squares),
    EAVE: num(q.Eaves), EAVES: num(q.Eaves),
    RAKE: num(q.Rakes), RAKES: num(q.Rakes),
    PE: num(q.Eaves) + num(q.Rakes), PERIMROOF: num(q.Eaves) + num(q.Rakes),
    RIDG: num(q.Ridge), RIDGE: num(q.Ridge), RIDGES: num(q.Ridge),
    HIP: num(q.Hips), HIPS: num(q.Hips),
    HR: num(q.Ridge) + num(q.Hips), HIPRIDGE: num(q.Ridge) + num(q.Hips),
    VAL: num(q.Valleys), VALLEY: num(q.Valleys), VALLEYS: num(q.Valleys),
    STEP: num(q.StepFlash), STEPFLASH: num(q.StepFlash),
    SOFFIT: num(q.Soffits), SOFFITS: num(q.Soffits),
    FASCIA: num(q.Fascia), GUTTER: num(q.Gutters), GUTTERS: num(q.Gutters),
    EXT: ext, EXTERIOR: ext, EXTGROSS: num(q.Exterior), EXTSUBS: num(q.ExteriorSubs), EXTERIORSUBS: num(q.ExteriorSubs),
    FOOTPRINT: num(q.Footprint), BP: num(q.BuildingPerimeter), BUILDINGPERIMETER: num(q.BuildingPerimeter),
    STAIRSF: num(q.FloorSurfaceStairs), FLOORSURFACESTAIRS: num(q.FloorSurfaceStairs),
    STAIRLF: num(q.FloorPerimeterStairs), FLOORPERIMETERSTAIRS: num(q.FloorPerimeterStairs),
  };
  if (!Object.prototype.hasOwnProperty.call(map, k)) return { ok: false, error: `Unknown dimension variable "${ident}"` };
  return { ok: true, value: map[k] };
}

// Safe zero-eval recursive-descent evaluator for Xactimate/Cotality dimension formulas (WC, FWC, W+C, EAVE+RAKE, PF*1.05, etc.).
export function evaluateQuantityFormula(expr, quantities = {}, { includeSubtractions = true } = {}) {
  const src = String(expr ?? '').trim();
  if (!src) return { ok: false, error: 'Quantity formula is blank.' };
  if (src.length > 160) return { ok: false, error: 'Quantity formula is too long.' };
  const tokens = [];
  let idx = 0;
  while (idx < src.length) {
    const ch = src[idx];
    if (/\s/.test(ch)) { idx += 1; continue; }
    if ('+-*/()'.includes(ch)) { tokens.push({ type: 'op', value: ch }); idx += 1; continue; }
    const numMatch = src.slice(idx).match(/^(?:\d+(?:\.\d+)?|\.\d+)/);
    if (numMatch) {
      const rest = src.slice(idx + numMatch[0].length);
      if (rest.startsWith('.')) return { ok: false, error: `Unexpected "." in formula "${src}"` };
      tokens.push({ type: 'num', value: Number(numMatch[0]) });
      idx += numMatch[0].length;
      continue;
    }
    const idMatch = src.slice(idx).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (idMatch) {
      tokens.push({ type: 'id', value: idMatch[0] });
      idx += idMatch[0].length;
      continue;
    }
    return { ok: false, error: `Unexpected character "${ch}" in formula "${src}"` };
  }
  if (!tokens.length) return { ok: false, error: 'Quantity formula is blank.' };
  let pos = 0;
  let err = null;
  function parseExpr() {
    let left = parseTerm();
    while (!err && pos < tokens.length && tokens[pos].type === 'op' && (tokens[pos].value === '+' || tokens[pos].value === '-')) {
      const op = tokens[pos++].value;
      const right = parseTerm();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }
  function parseTerm() {
    let left = parseFactor();
    while (!err && pos < tokens.length && tokens[pos].type === 'op' && (tokens[pos].value === '*' || tokens[pos].value === '/')) {
      const op = tokens[pos++].value;
      const right = parseFactor();
      if (op === '/') {
        if (right === 0) { err = 'Division by zero in quantity formula.'; return 0; }
        left /= right;
      } else left *= right;
    }
    return left;
  }
  function parseFactor() {
    if (err) return 0;
    if (pos >= tokens.length) { err = 'Incomplete quantity formula.'; return 0; }
    const tok = tokens[pos];
    if (tok.type === 'op' && (tok.value === '+' || tok.value === '-')) {
      pos += 1;
      const v = parseFactor();
      return tok.value === '-' ? -v : v;
    }
    if (tok.type === 'op' && tok.value === '(') {
      pos += 1;
      const v = parseExpr();
      if (pos >= tokens.length || tokens[pos].type !== 'op' || tokens[pos].value !== ')') {
        err = 'Unbalanced parentheses in quantity formula.';
        return 0;
      }
      pos += 1;
      return v;
    }
    if (tok.type === 'num') { pos += 1; return tok.value; }
    if (tok.type === 'id') {
      pos += 1;
      if (pos < tokens.length && tokens[pos].type === 'op' && tokens[pos].value === '(') {
        err = `Function calls are not allowed in quantity formulas ("${tok.value}").`;
        return 0;
      }
      const resolved = resolveFormulaVariable(tok.value, quantities, includeSubtractions);
      if (!resolved.ok) { err = resolved.error; return 0; }
      return resolved.value;
    }
    err = `Unexpected token "${tok.value}" in quantity formula.`;
    return 0;
  }
  const rawVal = parseExpr();
  if (!err && pos < tokens.length) err = `Unexpected trailing token "${tokens[pos].value}" in quantity formula.`;
  if (err || !Number.isFinite(rawVal)) return { ok: false, error: err || 'Quantity formula did not evaluate to a finite number.' };
  return { ok: true, value: r2(Math.max(0, rawVal)), expression: src };
}

const FORMULA_PROBE = Object.freeze({
  Walls: 1, WallsSubs: 1, WallsSubsCasBsbd: 1, Ceiling: 1, CeilingSubs: 1, Floor: 1, FloorSubs: 1,
  PerimeterFloor: 1, PerimeterCeiling: 1, Volume: 1, length_ft: 1, width_ft: 1, height_ft: 1,
  Doors: 1, Windows: 1, Openings: 1, MissingWalls: 1, Partitions: 1, InsideCorners: 1, OutsideCorners: 1,
  RoofFloor: 100, Squares: 1, Eaves: 1, Rakes: 1, Ridge: 1, Hips: 1, Valleys: 1, StepFlash: 1, Soffits: 1, Fascia: 1, Gutters: 1,
  Exterior: 1, ExteriorSubs: 1, Footprint: 1, BuildingPerimeter: 1, FloorSurfaceStairs: 1, FloorPerimeterStairs: 1,
});
export function validateQuantityFormula(expr) {
  return evaluateQuantityFormula(expr, FORMULA_PROBE, { includeSubtractions: true });
}

// The quantity an item carries: its source measure of the area (times the waste factor only when the layout says waste
// grows the quantity) or the typed quantity. include_subtractions=false on a wall item keeps the gross wall area.
export function itemQuantity(item, quantities = {}) {
  const src = QUANTITY_SOURCES.includes(item.quantity_source) ? item.quantity_source : 'typed';
  if (src === 'typed') return Math.max(0, num(item.quantity));
  const mult = Math.max(0, num(item.quantity_multiplier, 1)); // "apply to N walls" / partial height, as a plain factor
  if (src === 'formula') {
    const res = evaluateQuantityFormula(item.quantity_formula, quantities, { includeSubtractions: item.include_subtractions !== false });
    const base = res.ok ? res.value : 0;
    return r2(base * mult);
  }
  let key = src;
  if (src === 'WallsSubs' && item.include_subtractions === false) key = 'Walls';
  if (src === 'Walls' && item.include_subtractions === true && quantities.WallsSubs != null) key = 'WallsSubs';
  if (src === 'ExteriorSubs' && item.include_subtractions === false) key = 'Exterior';
  const base = Math.max(0, num(quantities[key]));
  return r2(base * mult);
}

// The roof measure a drop may add. A roof quantity source is used only when the line's unit is that measure's unit.
// A typed line uses Squares for SQ and roof area for SF. Any other unit has no single matching measure.
function facetMeasure(item) {
  const unit = String(item.unit || '').toUpperCase();
  if (ROOF_SOURCES.includes(item.quantity_source)) {
    const key = item.quantity_source;
    if (ROOF_SOURCE_UNIT[key] !== unit) return { error: "This line's unit does not match the roof face." };
    return { key };
  }
  if (unit === 'SQ') return { key: 'Squares' };
  if (unit === 'SF') return { key: 'RoofFloor' };
  return { error: "This line's unit does not match the roof face." };
}

// One roof face dropped onto one line. A typed quantity (including 0) is left alone.
// An empty quantity stays empty when the face has no number for this line.
// Waste percent is not calculated here; the stored percent is applied again when totals are recomputed.
/**
 * @param {any} item
 * @param {{ areaId?: unknown, faceQuantities?: Record<string, unknown>, lineAreaId?: unknown, lineQuantities?: Record<string, unknown> | null }} [opts]
 */
export function applyFacetDrop(item, { areaId, faceQuantities = {}, lineAreaId = null, lineQuantities = null } = {}) {
  const id = Number(areaId);
  if (!id) return { error: 'Choose a roof face.' };
  const drops = (Array.isArray(item.facet_drops) ? item.facet_drops : []).map((d) => Number(d.area_id || d)).filter((n) => n);
  if (drops.includes(id)) return { error: 'This roof face is already on this line.' };
  const measure = facetMeasure(item);
  if (measure.error) return { error: measure.error };
  const facet_drops = [...drops, id].map((area_id) => ({ area_id }));
  const typedLocked = item.quantity_source === 'typed' && item.quantity != null && item.quantity !== '' && item.quantity_from_facets !== true;
  if (typedLocked) return { item: { ...item, facet_drops }, quantity_changed: false };
  const rawAdd = faceQuantities?.[measure.key];
  const add = rawAdd == null || rawAdd === '' || !Number.isFinite(Number(rawAdd)) ? null : Number(rawAdd);
  if (add == null) return { item: { ...item, facet_drops }, quantity_changed: false };
  const sameArea = ROOF_SOURCES.includes(item.quantity_source) && !item.quantity_from_facets && Number(lineAreaId || 0) === id;
  if (sameArea) {
    const q = itemQuantity(item, lineQuantities || faceQuantities);
    return { item: { ...item, quantity_source: 'typed', quantity: q, quantity_from_facets: true, facet_drops }, quantity_changed: false };
  }
  let base = null;
  if (item.quantity_from_facets) base = item.quantity == null || item.quantity === '' ? null : Number(item.quantity);
  else if (ROOF_SOURCES.includes(item.quantity_source)) base = itemQuantity(item, lineQuantities || {});
  else if (item.quantity == null || item.quantity === '') base = null;
  else base = Number(item.quantity);
  const quantity = r2((base == null || !Number.isFinite(base) ? 0 : base) + add);
  return { item: { ...item, quantity_source: 'typed', quantity, quantity_from_facets: true, facet_drops }, quantity_changed: true };
}

// Labor unit price from hours per unit times a trade's hourly rate, both already known.
// A missing hours or rate (null, undefined, or '') returns null. A typed 0 is a real zero.
// The result is whole cents. This does not write a price; a click does that.
// Bounds: hours per unit 0 to 10,000; rate 0 to 1,000,000 cents ($10,000 an hour). Outside them, null.
export const LABOR_MAX_HOURS = 10000;
export const LABOR_MAX_RATE_CENTS = 1000000;
export function laborFromHours(hoursPerUnit, hourlyRateCents) {
  if (hoursPerUnit == null || hoursPerUnit === '') return null;
  if (hourlyRateCents == null || hourlyRateCents === '') return null;
  const hours = Number(hoursPerUnit);
  const rate = Number(hourlyRateCents);
  if (!Number.isFinite(hours) || !Number.isFinite(rate) || hours < 0 || rate < 0) return null;
  if (hours > LABOR_MAX_HOURS || rate > LABOR_MAX_RATE_CENTS) return null;
  return cents(hours * rate);
}

// What to show beside a labor price. Nothing is offered unless there are hours above 0 AND a trade whose rate is
// set and above 0. An empty rate, a zero rate, or hours of 0 (the empty default on a line) return null: no
// labor price is computed, shown or filled, and no $0 appears. Otherwise the offer carries the cents Use this may write.
export function laborOffer(hoursPerUnit, trade) {
  const hours = Number(hoursPerUnit);
  if (!(hours > 0)) return null;
  if (!trade || trade.hourly_rate_cents == null || trade.hourly_rate_cents === '') return null;
  const rate = Number(trade.hourly_rate_cents);
  if (!(rate > 0) || rate > LABOR_MAX_RATE_CENTS || hours > LABOR_MAX_HOURS) return null;
  const labor_cents = laborFromHours(hours, rate);
  if (labor_cents == null) return null;
  return { state: 'ready', hours, hourly_rate_cents: rate, labor_cents };
}

// A line whose quantity comes from an area, copied onto a different area (or onto no area), keeps the quantity
// already computed and is stored as typed. The destination's walls are not this line's walls. The same area
// keeps the measure so a later change to that area still moves the line.
export function lineForCopy(item, sourceQuantities = {}, { sourceAreaId = null, targetAreaId = null } = {}) {
  const src = QUANTITY_SOURCES.includes(item?.quantity_source) ? item.quantity_source : 'typed';
  if (src === 'typed') return item;
  if (Number(sourceAreaId || 0) === Number(targetAreaId || 0)) return item;
  return { ...item, quantity_source: 'typed', quantity_formula: '', quantity: itemQuantity(item, sourceQuantities || {}) };
}

export function normalizeItem(raw = {}, layout = {}) {
  const kind = ITEM_KINDS.includes(raw.kind) ? raw.kind : 'item';
  const components = raw.components && typeof raw.components === 'object' ? raw.components : {};
  const comp = (list, keys) => (Array.isArray(list) ? list : []).slice(0, 40).map((c) => Object.fromEntries(keys.map((k) => [k, k.endsWith('_cents') ? cents(num(c[k])) : typeof c[k] === 'number' ? c[k] : String(c[k] ?? '').slice(0, 160)])));
  return {
    kind,
    description: String(raw.description ?? '').slice(0, 300),
    action: normalizeActionCode(raw.action, 'replace'),
    grade: String(raw.grade ?? '').slice(0, 60),
    category: String(raw.category ?? '').slice(0, 80),
    unit: UNITS.includes(String(raw.unit || '').toUpperCase()) ? String(raw.unit).toUpperCase() : 'EA',
    quantity_source: QUANTITY_SOURCES.includes(raw.quantity_source) ? raw.quantity_source : 'typed',
    quantity_formula: String(raw.quantity_formula ?? '').trim().slice(0, 160),
    // A missing quantity is 0, as on lines saved before an empty quantity was kept. An explicit blank stays empty.
    quantity: raw.quantity === undefined ? 0 : (raw.quantity === null || raw.quantity === '' ? null : Math.max(0, num(raw.quantity))),
    quantity_multiplier: Math.max(0, num(raw.quantity_multiplier, 1)),
    include_subtractions: raw.include_subtractions === undefined ? true : !!raw.include_subtractions,
    waste_pct: pct(raw.waste_pct),
    // A missing key is 0, the same as a line saved before empty prices were kept. An explicit null or blank stays empty.
    unit_materials_cents: partCents(raw.unit_materials_cents), unit_labor_cents: partCents(raw.unit_labor_cents),
    unit_equipment_cents: partCents(raw.unit_equipment_cents), unit_market_cents: partCents(raw.unit_market_cents),
    labor_hours_per_unit: Math.max(0, num(raw.labor_hours_per_unit)), trade: String(raw.trade ?? '').slice(0, 60),
    components: {
      materials: comp(components.materials, ['description', 'price_cents', 'gross_coverage', 'waste_pct', 'per']),
      labor: comp(components.labor, ['work', 'trade', 'rate_cents', 'hourly_productivity', 'waste_pct']),
      equipment: comp(components.equipment, ['description', 'price_cents', 'gross_coverage', 'waste_pct', 'per']),
    },
    apply_op: raw.apply_op === undefined ? true : !!raw.apply_op,
    apply_tax: normalizeTaxFlags(raw.apply_tax),
    credit: !!raw.credit, provisional: !!raw.provisional,
    coverage_key: String(raw.coverage_key ?? '').slice(0, 40),
    depreciation: normalizeDepreciation(raw.depreciation, layout.depreciation || {}),
    min_charge_group: String(raw.min_charge_group ?? '').slice(0, 60),
    min_charge_cents: Math.max(0, cents(num(raw.min_charge_cents))),
    note: String(raw.note ?? '').slice(0, 1000),
    catalog_id: raw.catalog_id ? Number(raw.catalog_id) : null,
    catalog_price_id: raw.catalog_price_id ? Number(raw.catalog_price_id) : null,
    copied_from: raw.copied_from ? Number(raw.copied_from) : null,
    sort_order: Math.max(0, Math.round(num(raw.sort_order))),
    // Originals stay null until stampOriginals. A missing price is not zero: zero would look like a typed price.
    orig_unit_materials_cents: optCents(raw.orig_unit_materials_cents), orig_unit_labor_cents: optCents(raw.orig_unit_labor_cents),
    orig_unit_equipment_cents: optCents(raw.orig_unit_equipment_cents), orig_unit_market_cents: optCents(raw.orig_unit_market_cents),
    price_lock: { materials: !!raw.price_lock?.materials, labor: !!raw.price_lock?.labor, equipment: !!raw.price_lock?.equipment, market: !!raw.price_lock?.market },
    incidental_pct: raw.incidental_pct == null || raw.incidental_pct === '' ? null : pct(raw.incidental_pct),
    incidental_hours_per_unit: raw.incidental_hours_per_unit == null || raw.incidental_hours_per_unit === '' ? null : Math.max(0, num(raw.incidental_hours_per_unit)),
    productive_hours_per_unit: raw.productive_hours_per_unit == null || raw.productive_hours_per_unit === '' ? null : Math.max(0, num(raw.productive_hours_per_unit)),
    debris_qty: raw.debris_qty == null || raw.debris_qty === '' ? null : Math.max(0, num(raw.debris_qty)),
    debris_unit: String(raw.debris_unit ?? '').slice(0, 8).toUpperCase(),
    trade_rate_cents: optCents(raw.trade_rate_cents),
    paid_when_incurred: !!raw.paid_when_incurred,
    pwi_item_id: raw.pwi_item_id ? Number(raw.pwi_item_id) : null,
    pwi_relation: PWI_RELATIONS.includes(raw.pwi_relation) ? raw.pwi_relation : '',
    doc_id: raw.doc_id ? Number(raw.doc_id) : null,
    wall_height_ft: raw.wall_height_ft == null || raw.wall_height_ft === '' ? null : Math.max(0, num(raw.wall_height_ft)),
    quantity_from_facets: raw.quantity_from_facets === true || raw.quantity_from_facets === 1 || raw.quantity_from_facets === '1',
    facet_drops: (Array.isArray(raw.facet_drops) ? raw.facet_drops : []).slice(0, 200).map((d) => ({ area_id: Number(d?.area_id || d) })).filter((d) => d.area_id),
    ...(raw.roof_waste === undefined ? {} : { roof_waste: normalizeRoofWaste(raw.roof_waste) }),
  };
}
const optCents = (v) => (v == null || v === '' ? null : cents(num(v)));
// undefined (the key was not sent) stays 0 so an older partial save still stores a number. null and '' stay empty.
const partCents = (v) => (v === undefined ? 0 : optCents(v));
const on = (v) => v === true || v === 1 || v === '1';

// A parent key must name another coverage on this page. A self link or a loop is dropped. Money is not rolled up.
function linkSubcoverages(list) {
  const keys = new Set(list.map((c) => c.key));
  const out = list.map((c) => ({ ...c, parent_key: c.parent_key && c.parent_key !== c.key && keys.has(c.parent_key) ? c.parent_key : '' }));
  const parentOf = () => Object.fromEntries(out.map((c) => [c.key, c.parent_key]));
  for (const c of out) {
    const seen = new Set([c.key]);
    let p = c.parent_key;
    const parents = parentOf();
    while (p) {
      if (seen.has(p)) { c.parent_key = ''; break; }
      seen.add(p);
      p = parents[p] || '';
    }
  }
  return out;
}

// A persisted discount keeps the typed flat amount and does not also add the percent.
// A discount that is not persisted adds the flat amount and the percent, as before.
// No amount is calculated and then stored.
export function discountCents(d, base) {
  const flat = Math.max(0, cents(num(d?.flat_cents)));
  if (d?.persist) return flat;
  return flat + cents((num(base) * num(d?.pct)) / 100);
}

export function normalizeLayout(raw = {}) {
  const taxes = (Array.isArray(raw.taxes) ? raw.taxes : []).slice(0, MAX_TAXES).map((t) => ({
    name: String(t?.name ?? 'Tax').slice(0, 40), rate_pct: Math.min(100, pct(t?.rate_pct)),
    on: { materials: true, labor: false, equipment: false, market: false, op: false, ...(t?.on || {}) },
  }));
  const factors = raw.factors || {};
  const disc = (list) => (Array.isArray(list) ? list : []).slice(0, 10).map((d) => ({ description: String(d?.description ?? 'Discount').slice(0, 120), flat_cents: Math.max(0, cents(num(d?.flat_cents))), pct: Math.min(100, pct(d?.pct)), persist: d?.persist === true || d?.persist === 1 || d?.persist === '1' }));
  const coverages = linkSubcoverages((Array.isArray(raw.coverages) ? raw.coverages : []).slice(0, 20).map((c) => ({
    key: String(c?.key ?? '').slice(0, 40), name: String(c?.name ?? c?.key ?? 'Coverage').slice(0, 80), type: String(c?.type ?? '').slice(0, 40),
    parent_key: String(c?.parent_key ?? '').slice(0, 40),
    limit_cents: c?.limit_cents == null ? null : Math.max(0, cents(num(c.limit_cents))), deductible_cents: Math.max(0, cents(num(c?.deductible_cents))), reserve_cents: c?.reserve_cents == null ? null : cents(num(c.reserve_cents)),
  })).filter((c) => c.key));
  const ded = raw.deductible || {};
  const minc = raw.min_charges || {};
  const dep = raw.depreciation || {};
  const fin = raw.finalization || {};
  return {
    overhead_pct: Math.min(100, pct(raw.overhead_pct ?? 10)), profit_pct: Math.min(100, pct(raw.profit_pct ?? 10)),
    cumulative_op: !!raw.cumulative_op, op_on_taxes: !!raw.op_on_taxes,
    taxes, cumulative_taxes: !!raw.cumulative_taxes,
    factors: { materials: Math.max(0, num(factors.materials, 100)), labor: Math.max(0, num(factors.labor, 100)), equipment: Math.max(0, num(factors.equipment, 100)), market: Math.max(0, num(factors.market, 100)) },
    waste_mode: raw.waste_mode === 'quantity' ? 'quantity' : 'materials_price',
    discounts: { before_tax: disc(raw.discounts?.before_tax), after_tax: disc(raw.discounts?.after_tax) },
    min_charges: { use: minc.use === undefined ? true : !!minc.use, mode: MIN_CHARGE_MODES.includes(minc.mode) ? minc.mode : 'total', apply_op: !!minc.apply_op },
    coverages, apply_limits: !!raw.apply_limits,
    deductible: { mode: DEDUCTIBLE_MODES.includes(ded.mode) ? ded.mode : 'auto', flat_cents: Math.max(0, cents(num(ded.flat_cents))), manual: Array.isArray(ded.manual) ? ded.manual.slice(0, 20).map((m) => ({ coverage_key: String(m?.coverage_key ?? ''), amount_cents: Math.max(0, cents(num(m?.amount_cents))) })) : [] },
    depreciation: { max_pct: Math.min(100, pct(dep.max_pct ?? 100)), recoverable: dep.recoverable === undefined ? true : !!dep.recoverable, hide_recoverable_when_unused: !!dep.hide_recoverable_when_unused },
    finalization: { mode: ['none', 'cash_settled', 'invoiced'].includes(fin.mode) ? fin.mode : 'none', reference: String(fin.reference ?? '').slice(0, 80), date: fin.date ? String(fin.date).slice(0, 10) : null },
    comments: String(raw.comments ?? '').slice(0, 4000),
    print_comments: raw.print_comments === true || raw.print_comments === 1 || raw.print_comments === '1',
  };
}

// A totals-tab edit that leaves every other layout field as stored. A blank overhead or profit percent is not a
// change (the stored percent stays, including the layout default). A typed 0 is a real zero. Comments are replaced
// only when the patch carries the key. An empty comment string stays empty.
export function mergeTotalsEdit(layout, patch = {}) {
  const base = normalizeLayout(layout || {});
  const next = { ...base };
  if (Object.prototype.hasOwnProperty.call(patch, 'comments')) next.comments = patch.comments;
  if (Object.prototype.hasOwnProperty.call(patch, 'print_comments')) next.print_comments = patch.print_comments;
  const setPct = (key, v) => {
    if (v === undefined || v === null || String(v).trim() === '') return;
    const n = typeof v === 'number' ? v : Number(String(v).trim().replace(/%$/, '').trim());
    if (!Number.isFinite(n)) return; // not a number: the stored percent stays (the server refuses it first)
    next[key] = n;
  };
  setPct('overhead_pct', patch.overhead_pct);
  setPct('profit_pct', patch.profit_pct);
  return normalizeLayout(next);
}

// One line's money. Waste grows the materials price (the default, as the vendor's option reads) or the quantity.
export function itemTotals(item, quantities = {}, layout = {}) {
  const lay = layout.factors ? layout : normalizeLayout(layout);
  if (item.kind !== 'item') return { quantity: 0, unit_price_cents: 0, materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0, total_cents: 0, hours: 0 };
  const sign = item.credit ? -1 : 1;
  const wasteFactor = 1 + item.waste_pct / 100;
  const q0 = itemQuantity(item, quantities);
  const qty = lay.waste_mode === 'quantity' ? r2(q0 * wasteFactor) : q0;
  const f = lay.factors;
  // An empty part adds nothing. It is not a typed zero; the caller still stores null.
  const priced = (v) => (v == null || v === '' ? 0 : v);
  const unitM = (priced(item.unit_materials_cents) * f.materials) / 100; const unitL = (priced(item.unit_labor_cents) * f.labor) / 100;
  const unitE = (priced(item.unit_equipment_cents) * f.equipment) / 100; const unitK = (priced(item.unit_market_cents) * f.market) / 100;
  const materials = cents(sign * qty * unitM * (lay.waste_mode === 'quantity' ? 1 : wasteFactor));
  const labor = cents(sign * qty * unitL); const equipment = cents(sign * qty * unitE); const market = cents(sign * qty * unitK);
  const total = materials + labor + equipment + market;
  const unitPrice = cents(unitM * (lay.waste_mode === 'quantity' ? 1 : wasteFactor) + unitL + unitE + unitK);
  return { quantity: qty, unit_price_cents: unitPrice, materials_cents: materials, labor_cents: labor, equipment_cents: equipment, market_cents: market, total_cents: total, hours: r2(qty * item.labor_hours_per_unit) };
}

// The four parts of a catalog unit price. A missing part is empty, not zero: the unit price is the sum of the parts
// that have a number, and it is empty when every part is empty. A typed 0 is a real zero and is included.
export const PRICE_PART_KEYS = ['unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents'];
export function unitPriceCents(parts = {}) {
  let any = false;
  let total = 0;
  for (const k of PRICE_PART_KEYS) {
    const v = parts?.[k];
    if (v == null || v === '') continue;
    const n = typeof v === 'number' ? v : Number(String(v).trim());
    if (!Number.isSafeInteger(n)) return null;
    any = true;
    total += n;
  }
  return any ? total : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Estimate totals
// ---------------------------------------------------------------------------------------------------------------------

// Minimum charges: items sharing a min_charge_group are compared against the largest minimum charge in the group; the
// shortfall becomes one LS adjustment line per group (the vendor's auto "Minimum Charge Adjustments" section).
export function minimumChargeAdjustments(lines, layout) {
  if (!layout.min_charges.use) return [];
  const groups = new Map();
  for (const l of lines) {
    if (l.item.kind !== 'item' || !l.item.min_charge_group || l.item.min_charge_cents <= 0) continue;
    const g = groups.get(l.item.min_charge_group) || { group: l.item.min_charge_group, min_cents: 0, total_cents: 0, materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0, coverage_key: l.item.coverage_key };
    g.min_cents = Math.max(g.min_cents, l.item.min_charge_cents);
    for (const k of ['total_cents', 'materials_cents', 'labor_cents', 'equipment_cents', 'market_cents']) g[k] += l.totals[k];
    groups.set(l.item.min_charge_group, g);
  }
  const out = [];
  for (const g of groups.values()) {
    // 'total': the group's whole total must reach the minimum; 'component': only the labor part is lifted (a trip charge).
    const have = layout.min_charges.mode === 'component' ? g.labor_cents : g.total_cents;
    const short = g.min_cents - have;
    if (short > 0) out.push({ group: g.group, description: `Minimum charge adjustment: ${g.group}`, unit: 'LS', quantity: 1, total_cents: short, labor_cents: short, materials_cents: 0, equipment_cents: 0, market_cents: 0, apply_op: layout.min_charges.apply_op, coverage_key: g.coverage_key });
  }
  return out;
}

// Taxes on an amount set. Cumulative taxes: tax n is also charged on taxes 1..n-1.
function taxesOn(parts, flags, layout, opCents) {
  const out = []; let cumulative = 0;
  layout.taxes.forEach((t, i) => {
    if (!flags[i] || t.rate_pct <= 0) { out.push(0); return; }
    let base = 0;
    for (const k of ['materials', 'labor', 'equipment', 'market']) if (t.on[k]) base += parts[`${k}_cents`];
    if (t.on.op) base += opCents;
    if (layout.cumulative_taxes) base += cumulative;
    const tax = cents((base * t.rate_pct) / 100);
    out.push(tax); cumulative += tax;
  });
  return out;
}

// Full estimate arithmetic. items = normalized items each with its area's quantities ({ item, quantities, area_id }).
export function estimateTotals(entries, layoutRaw = {}) {
  const layout = normalizeLayout(layoutRaw);
  const lines = entries.map((e) => ({ ...e, totals: itemTotals(e.item, e.quantities || {}, layout) }));
  const adjustments = minimumChargeAdjustments(lines, layout);
  const money = lines.filter((l) => l.item.kind === 'item');
  const subtotal = sum(money.map((l) => l.totals.total_cents)) + sum(adjustments.map((a) => a.total_cents));
  const parts = { materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0 };
  for (const l of money) for (const k of Object.keys(parts)) parts[k] += l.totals[k];
  for (const a of adjustments) for (const k of Object.keys(parts)) parts[k] += a[k];
  // O&P on the lines that carry the flag. Cumulative: profit is figured on the overhead too.
  const opBase = sum(money.filter((l) => l.item.apply_op).map((l) => l.totals.total_cents)) + sum(adjustments.filter((a) => a.apply_op).map((a) => a.total_cents));
  const overhead = cents((opBase * layout.overhead_pct) / 100);
  const profit = cents(((opBase + (layout.cumulative_op ? overhead : 0)) * layout.profit_pct) / 100);
  // Taxes per line (flags) with the line's share of O&P when a tax applies to O&P.
  const taxTotals = layout.taxes.map(() => 0);
  const perLine = [];
  for (const l of money) {
    const share = opBase > 0 && l.item.apply_op ? ((overhead + profit) * l.totals.total_cents) / opBase : 0;
    const taxes = taxesOn(l.totals, l.item.apply_tax, layout, share);
    taxes.forEach((t, i) => { taxTotals[i] += t; });
    perLine.push({ line: l, op_cents: cents(share), tax_cents: sum(taxes) });
  }
  const taxTotal = sum(taxTotals);
  const opOnTaxes = layout.op_on_taxes ? cents((taxTotal * (layout.overhead_pct + layout.profit_pct)) / 100) : 0;
  const beforeDiscount = subtotal + overhead + profit + opOnTaxes;
  const discBefore = sum(layout.discounts.before_tax.map((d) => discountCents(d, subtotal)));
  const discAfter = sum(layout.discounts.after_tax.map((d) => discountCents(d, beforeDiscount + taxTotal - discBefore)));
  const rcv = beforeDiscount + taxTotal - discBefore - discAfter;
  // Depreciation per line on the parts its rule names (plus its O&P and taxes share when flagged).
  let depRecoverable = 0; let depNonRecoverable = 0;
  const byCoverage = new Map();
  const addCov = (key, field, v) => { const c = byCoverage.get(key) || { coverage_key: key, rcv_cents: 0, depreciation_cents: 0, recoverable_cents: 0, acv_cents: 0, deductible_cents: 0, net_cents: 0 }; c[field] += v; byCoverage.set(key, c); };
  const lineOut = perLine.map(({ line, op_cents, tax_cents }) => {
    const dep = line.item.depreciation; const p = depreciationPct(dep);
    let base = 0;
    for (const k of ['materials', 'labor', 'equipment', 'market']) if (dep.apply_to[k]) base += line.totals[`${k}_cents`];
    if (dep.apply_to.op) base += op_cents; if (dep.apply_to.taxes) base += tax_cents;
    let depC = dep.type === 'flat' ? Math.min(Math.abs(base), dep.flat_cents) * (base < 0 ? -1 : 1) : cents((base * p) / 100);
    if (dep.type === 'none') depC = 0;
    if (dep.recoverable) depRecoverable += depC; else depNonRecoverable += depC;
    const rcvLine = line.totals.total_cents + op_cents + tax_cents;
    addCov(line.item.coverage_key || '', 'rcv_cents', rcvLine); addCov(line.item.coverage_key || '', 'depreciation_cents', depC); if (dep.recoverable) addCov(line.item.coverage_key || '', 'recoverable_cents', depC);
    return { ...line, op_cents, tax_cents, depreciation_pct: r2(p), depreciation_cents: depC, acv_cents: rcvLine - depC, rcv_cents: rcvLine };
  });
  for (const a of adjustments) addCov(a.coverage_key || '', 'rcv_cents', a.total_cents + (a.apply_op && opBase > 0 ? cents(((overhead + profit) * a.total_cents) / opBase) : 0));
  const depreciation = depRecoverable + depNonRecoverable;
  const acv = rcv - depreciation;
  // Deductibles: auto = the layout's flat deductible, or each coverage's own, taken from that coverage's ACV; manual = typed per coverage.
  let deductible = 0;
  const coverages = layout.coverages.map((c) => {
    const row = byCoverage.get(c.key) || { coverage_key: c.key, rcv_cents: 0, depreciation_cents: 0, recoverable_cents: 0, acv_cents: 0, deductible_cents: 0, net_cents: 0 };
    row.non_recoverable_cents = row.depreciation_cents - row.recoverable_cents;
    row.acv_cents = row.rcv_cents - row.depreciation_cents;
    if (layout.deductible.mode === 'auto') row.deductible_cents = Math.min(Math.max(0, row.acv_cents), c.deductible_cents);
    else if (layout.deductible.mode === 'manual') row.deductible_cents = Math.min(Math.max(0, row.acv_cents), sum(layout.deductible.manual.filter((m) => m.coverage_key === c.key).map((m) => m.amount_cents)));
    row.over_limit_cents = layout.apply_limits && c.limit_cents != null ? Math.max(0, row.rcv_cents - c.limit_cents) : 0;
    row.net_cents = row.acv_cents - row.deductible_cents - (layout.apply_limits ? row.over_limit_cents : 0);
    row.net_if_recovered_cents = row.net_cents + row.recoverable_cents;
    row.name = c.name; row.limit_cents = c.limit_cents; row.parent_key = c.parent_key || '';
    deductible += row.deductible_cents;
    return row;
  });
  const unassigned = byCoverage.get('');
  if (layout.deductible.mode === 'auto' && layout.deductible.flat_cents > 0 && !layout.coverages.length) deductible = Math.min(Math.max(0, acv), layout.deductible.flat_cents);
  const net = acv - deductible;
  return {
    layout, lines: lineOut, adjustments,
    totals: {
      ...parts, subtotal_cents: subtotal, overhead_cents: overhead, profit_cents: profit, op_on_taxes_cents: opOnTaxes,
      taxes: layout.taxes.map((t, i) => ({ name: t.name, rate_pct: t.rate_pct, amount_cents: taxTotals[i] })), tax_cents: taxTotal,
      discount_before_tax_cents: discBefore, discount_after_tax_cents: discAfter,
      rcv_cents: rcv, depreciation_cents: depreciation, recoverable_depreciation_cents: depRecoverable, non_recoverable_depreciation_cents: depNonRecoverable,
      acv_cents: acv, deductible_cents: deductible, net_claim_cents: net, net_claim_if_recovered_cents: net + depRecoverable,
      hours: r2(sum(money.map((l) => l.totals.hours))),
      coverages, unassigned_rcv_cents: unassigned ? unassigned.rcv_cents : 0,
    },
  };
}

// Recap: totals grouped one way (area, category, coverage, action, trade), the vendor's Recap tab.
export function recap(result, by = 'area', areasById = new Map()) {
  const keyOf = (l) => by === 'category' ? (l.item.category || 'Uncategorized') : by === 'coverage' ? (l.item.coverage_key || 'No coverage') : by === 'action' ? l.item.action : by === 'trade' ? (l.item.trade || 'No trade') : (areasById.get(l.area_id)?.name || 'Estimate');
  const rows = new Map();
  for (const l of result.lines) {
    const k = keyOf(l); const r = rows.get(k) || { key: k, items: 0, materials_cents: 0, labor_cents: 0, equipment_cents: 0, market_cents: 0, total_cents: 0, op_cents: 0, tax_cents: 0, rcv_cents: 0, depreciation_cents: 0, acv_cents: 0, hours: 0 };
    r.items += 1; for (const f of ['materials_cents', 'labor_cents', 'equipment_cents', 'market_cents', 'total_cents']) r[f] += l.totals[f];
    r.op_cents += l.op_cents; r.tax_cents += l.tax_cents; r.rcv_cents += l.rcv_cents; r.depreciation_cents += l.depreciation_cents; r.acv_cents += l.acv_cents; r.hours = r2(r.hours + l.totals.hours);
    rows.set(k, r);
  }
  return [...rows.values()].sort((a, b) => b.total_cents - a.total_cents);
}

// Audit groups: room_checks (the rooms and the estimate as a whole) and line_checks (the values on one line).
// A rule is on unless this estimate's audit_rules.off lists its code. Two item-value checks run only when someone typed
// a number on this estimate: expected waste, and a unit-materials ceiling. Nothing here invents a price or a waste percent.
const AUDIT_GROUP = {
  room_no_entry: 'room_checks', room_no_size: 'room_checks', area_no_items: 'room_checks', items_without_coverage: 'room_checks', coverage_over_limit: 'room_checks',
  item_no_description: 'line_checks', item_zero_quantity: 'line_checks', item_no_price: 'line_checks', item_fully_depreciated: 'line_checks', item_unknown_coverage: 'line_checks',
  waste_differs: 'line_checks', materials_over: 'line_checks',
};
export const AUDIT_BUILTIN = ['room_no_entry', 'room_no_size', 'area_no_items', 'items_without_coverage', 'coverage_over_limit', 'item_no_description', 'item_zero_quantity', 'item_no_price', 'item_fully_depreciated', 'item_unknown_coverage'];
export const AUDIT_GROUPS = ['room_checks', 'line_checks'];
const AUDIT_CODE = new Set(Object.keys(AUDIT_GROUP));

export function normalizeAuditRules(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const off = [...new Set((Array.isArray(src.off) ? src.off : []).map((c) => String(c)).filter((c) => AUDIT_BUILTIN.includes(c)))].slice(0, 20);
  const waste = src.expected_waste_pct == null || src.expected_waste_pct === '' ? null : Math.min(1000, Math.max(0, num(src.expected_waste_pct)));
  const maxMat = src.max_unit_materials_cents == null || src.max_unit_materials_cents === '' ? null : Math.max(0, cents(num(src.max_unit_materials_cents)));
  const acked = (Array.isArray(src.acked) ? src.acked : []).slice(0, 500).map((a) => ({
    code: String(a?.code ?? ''),
    item_id: a?.item_id == null || a?.item_id === '' ? null : Number(a.item_id),
    area_id: a?.area_id == null || a?.area_id === '' ? null : Number(a.area_id),
    coverage_key: String(a?.coverage_key ?? '').slice(0, 40),
  })).filter((a) => AUDIT_CODE.has(a.code));
  return { off, expected_waste_pct: waste, max_unit_materials_cents: maxMat, acked };
}

// Audit: the checks run on an estimate. Each violation names the record it is about.
export function audit(areas, entries, result, rules) {
  const rule = normalizeAuditRules(rules);
  const out = [];
  const add = (row) => { if (!rule.off.includes(row.code)) out.push({ ...row, group: AUDIT_GROUP[row.code] || 'room_checks' }); };
  const itemsByArea = new Map();
  for (const e of entries) { const k = e.area_id ?? 0; itemsByArea.set(k, (itemsByArea.get(k) || 0) + 1); }
  for (const a of areas) {
    if (a.kind === 'room') {
      const ops = (a.geometry?.openings || []);
      if (!ops.some((o) => ['door', 'opening', 'missing_wall'].includes(o.kind))) add({ level: 'warn', code: 'room_no_entry', area_id: a.id, message: `${a.name}: a room should have at least one door, opening or missing wall.` });
      const rq = roomQuantities(a.geometry || {});
      if (!((num(a.geometry?.length_ft) > 0 && num(a.geometry?.width_ft) > 0) || rq.Floor > 0)) add({ level: 'error', code: 'room_no_size', area_id: a.id, message: `${a.name}: length and width are needed.` });
    }
    if (a.kind !== 'general' && !(itemsByArea.get(a.id) > 0)) add({ level: 'warn', code: 'area_no_items', area_id: a.id, message: `${a.name}: no line items.` });
  }
  for (const l of result.lines) {
    const it = l.item;
    if (it.kind !== 'item') continue;
    if (!it.description) add({ level: 'error', code: 'item_no_description', item_id: l.item_id, message: 'A line item has no description.' });
    if (l.totals.quantity <= 0) add({ level: 'error', code: 'item_zero_quantity', item_id: l.item_id, message: `${it.description || 'Item'}: quantity is zero.` });
    if (l.totals.unit_price_cents === 0 && !it.provisional) add({ level: 'warn', code: 'item_no_price', item_id: l.item_id, message: `${it.description || 'Item'}: no unit price (mark it provisional if the price comes later).` });
    if (it.depreciation.type !== 'none' && depreciationPct(it.depreciation) >= 100) add({ level: 'warn', code: 'item_fully_depreciated', item_id: l.item_id, message: `${it.description}: depreciation reaches 100 %.` });
    if (it.coverage_key && !result.layout.coverages.some((c) => c.key === it.coverage_key)) add({ level: 'error', code: 'item_unknown_coverage', item_id: l.item_id, message: `${it.description}: coverage "${it.coverage_key}" is not on the totals page.` });
    if (rule.expected_waste_pct != null && r2(it.waste_pct) !== r2(rule.expected_waste_pct)) add({ level: 'warn', code: 'waste_differs', item_id: l.item_id, waste_pct: it.waste_pct, expected_waste_pct: rule.expected_waste_pct, message: `${it.description || 'Item'}: waste is ${r2(it.waste_pct)} %. The rule typed on this estimate says ${r2(rule.expected_waste_pct)} %.` });
    if (rule.max_unit_materials_cents != null && it.unit_materials_cents > rule.max_unit_materials_cents) add({ level: 'warn', code: 'materials_over', item_id: l.item_id, unit_materials_cents: it.unit_materials_cents, max_unit_materials_cents: rule.max_unit_materials_cents, message: `${it.description || 'Item'}: unit materials are above the limit typed on this estimate.` });
  }
  for (const c of result.totals.coverages) if (c.over_limit_cents > 0) add({ level: 'warn', code: 'coverage_over_limit', coverage_key: c.coverage_key, message: `${c.name}: RCV is over the coverage limit.` });
  if (result.layout.coverages.length && result.totals.unassigned_rcv_cents > 0) add({ level: 'warn', code: 'items_without_coverage', message: 'Some line items have no coverage while the estimate uses coverages.' });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Line grid (grouping, sort, find, bulk, locks, originals). No price is invented: a blank stays blank.
// ---------------------------------------------------------------------------------------------------------------------

export const GRID_GROUPS = ['area', 'category', 'coverage', 'action', 'trade', 'none'];
export const SORT_KEYS = ['description', 'action', 'quantity', 'unit_price', 'total', 'category', 'trade', 'coverage', 'grade'];
// Sort keys that show an amount. A caller without money.view gets these dropped before any sort or group runs.
export const MONEY_SORT_KEYS = ['unit_price', 'total'];
export function withoutMoneySorts(raw = {}) {
  const keep = (v) => (MONEY_SORT_KEYS.includes(v) ? '' : v);
  return { ...raw, sort: keep(raw.sort), sort2: keep(raw.sort2), sort3: keep(raw.sort3) };
}
export const ACTION_SHOWS = ['column', 'short', 'before'];
export const ACTION_LABELS = { replace: 'Replace', remove: 'Remove', remove_replace: 'Remove and replace', detach_reset: 'Detach and reset', clean: 'Clean', paint: 'Paint', install: 'Install', repair: 'Repair', other: 'Other' };

export function gridOptions(raw = {}) {
  const one = (v) => (SORT_KEYS.includes(v) ? v : '');
  return {
    group: GRID_GROUPS.includes(raw.group) ? raw.group : 'area',
    sort: one(raw.sort), sort2: one(raw.sort2), sort3: one(raw.sort3),
    dir: raw.dir === 'desc' ? 'desc' : 'asc',
    action_show: ACTION_SHOWS.includes(raw.action_show) ? raw.action_show : 'column',
  };
}

const sortValue = (line, key) => {
  if (key === 'unit_price') return Number(line.unit_price_cents) || 0;
  if (key === 'total') return Number(line.total_cents) || 0;
  if (key === 'quantity') return Number(line.quantity) || 0;
  if (key === 'coverage') return String(line.coverage_key || '');
  return String(line[key] || '');
};

// Groups follow the area list when nothing is sorted, so an empty area still has a header. A search drops empty groups.
export function arrangeLines(items, areas, raw = {}) {
  const o = gridOptions(raw);
  const keys = [o.sort, o.sort2, o.sort3].filter(Boolean);
  const lines = [...items];
  if (keys.length) lines.sort((a, b) => {
    for (const k of keys) {
      const av = sortValue(a, k); const bv = sortValue(b, k);
      const c = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), 'en', { sensitivity: 'base' });
      if (c) return o.dir === 'desc' ? -c : c;
    }
    return Number(a.id) - Number(b.id);
  });
  const areaById = new Map((areas || []).map((a) => [a.id, a]));
  const index = new Map(); const groups = [];
  const push = (key, label, area, line) => {
    if (!index.has(key)) { const g = { key, label, area, lines: [] }; index.set(key, g); groups.push(g); }
    if (line) index.get(key).lines.push(line);
  };
  for (const l of lines) {
    if (o.group === 'none') push('', 'Lines', null, l);
    else if (o.group === 'area') { const a = l.area_id ? areaById.get(l.area_id) : null; push(a ? `a${a.id}` : 'none', a ? a.name : 'No area', a, l); }
    else if (o.group === 'category') push(l.category || '', l.category || 'No category', null, l);
    else if (o.group === 'coverage') push(l.coverage_key || '', l.coverage_key || 'No coverage', null, l);
    else if (o.group === 'action') { const k = l.kind === 'item' ? l.action : l.kind; push(k, l.kind === 'item' ? (ACTION_LABELS[l.action] || l.action) : l.kind, null, l); }
    else if (o.group === 'trade') push(l.trade || '', l.trade || 'No trade', null, l);
  }
  if (o.group === 'area' && !keys.length && raw.keepEmpty !== false) {
    const ordered = (areas || []).map((a) => index.get(`a${a.id}`) || { key: `a${a.id}`, label: a.name, area: a, lines: [] });
    const loose = index.get('none'); if (loose) ordered.push(loose);
    return { ...o, groups: ordered };
  }
  return { ...o, groups };
}

export function actionText(line, show) {
  if (!line || line.kind !== 'item') return '';
  if (show === 'short') return line.action;
  if (show === 'before') return '';
  return ACTION_LABELS[line.action] || line.action;
}
export function descriptionText(line, show) {
  if (!line) return '';
  if (line.kind === 'item' && show === 'before') return `${ACTION_LABELS[line.action] || line.action} — ${line.description}`;
  if (line.kind === 'item') return line.description;
  return `[${line.kind}] ${line.description || line.note || ''}`;
}

export function searchCriteria(raw = {}) {
  const c = {};
  const take = (from, to = from) => { const v = raw[`q_${from}`]; if (v != null && String(v).trim() !== '') c[to] = String(v).trim(); };
  take('description'); take('category'); take('trade'); take('action'); take('grade'); take('note'); take('coverage', 'coverage_key');
  if (raw.q_provisional === '1' || raw.q_provisional === '0') c.provisional = raw.q_provisional === '1';
  if (raw.q_op === '1' || raw.q_op === '0') c.apply_op = raw.q_op === '1';
  if (['1', '2', '3', '4'].includes(String(raw.q_tax || ''))) c.tax = Number(raw.q_tax);
  c.active = Object.keys(c).length > 0;
  return c;
}

export function lineMatches(item, criteria = {}) {
  let any = false;
  for (const key of ['description', 'category', 'trade', 'action', 'grade', 'note', 'coverage_key']) {
    if (criteria[key] == null || String(criteria[key]).trim() === '') continue;
    any = true;
    if (!String(item[key] || '').toLowerCase().includes(String(criteria[key]).trim().toLowerCase())) return false;
  }
  if (criteria.provisional === true || criteria.provisional === false) { any = true; if (!!item.provisional !== criteria.provisional) return false; }
  if (criteria.apply_op === true || criteria.apply_op === false) { any = true; if (!!item.apply_op !== criteria.apply_op) return false; }
  if (criteria.tax != null && criteria.tax !== '') {
    any = true;
    const i = Number(criteria.tax) - 1;
    if (!(i >= 0 && i < 4 && item.apply_tax?.[i])) return false;
  }
  return any;
}

// Hours times the typed hourly rate, in cents. Either side blank means there is nothing to use.
export function laborCentsFromRate(hours, rateCents) {
  if (hours == null || hours === '' || rateCents == null || rateCents === '') return null;
  const h = Number(hours); const r = Number(rateCents);
  if (!Number.isFinite(h) || !Number.isFinite(r) || h < 0 || r < 0) return null;
  return cents(h * r);
}

// The first stored price is the original. A later edit keeps it. A new line records the price being saved.
export function stampOriginals(prev, next) {
  const out = { ...next };
  for (const k of PRICE_PARTS) {
    const key = `orig_unit_${k}_cents`;
    const unitKey = `unit_${k}_cents`;
    const asOrig = (v) => (v == null || v === '' ? null : cents(num(v)));
    if (next[key] != null && next[key] !== '') out[key] = cents(num(next[key]));
    else if (prev && prev[key] != null && prev[key] !== '') out[key] = cents(num(prev[key]));
    else if (prev) out[key] = asOrig(prev[unitKey]);
    else out[key] = asOrig(next[unitKey]);
  }
  return out;
}

// A partial save (the API or MCP sending only the fields it is changing) must not wipe a lock, a
// paid-when-incurred link, a trade rate or the incidental hours. A key that is absent stays as stored.
// A key that is present, including null or false, is the new value, so a lock can still be turned off.
const KEPT_WHEN_ABSENT = ['price_lock', 'paid_when_incurred', 'pwi_item_id', 'pwi_relation', 'trade_rate_cents', 'incidental_pct', 'incidental_hours_per_unit', 'productive_hours_per_unit', 'catalog_id', 'catalog_price_id', 'copied_from', 'wall_height_ft', 'quantity', 'quantity_source', 'quantity_formula', 'quantity_from_facets', 'facet_drops'];

export function prepareLineSave(prev, raw, layout) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...src };
  if (prev) for (const k of KEPT_WHEN_ABSENT) if (!Object.prototype.hasOwnProperty.call(src, k)) merged[k] = prev[k];
  // Editing the quantity box clears the face mark, so a later face is recorded and does not add. A drop sets the mark again after this.
  if (prev && Object.prototype.hasOwnProperty.call(src, 'quantity')) {
    const sentQ = src.quantity === '' || src.quantity == null ? null : Number(src.quantity);
    const prevQ = prev.quantity == null || prev.quantity === '' ? null : Number(prev.quantity);
    if (sentQ !== prevQ) merged.quantity_from_facets = false;
  }
  // A price key that was not sent keeps the stored part, including an empty one. A sent null stays empty. A sent number, including 0, is the new price.
  if (prev) for (const k of PRICE_PARTS) {
    const key = `unit_${k}_cents`;
    if (!Object.prototype.hasOwnProperty.call(src, key)) merged[key] = prev[key];
  }
  let data = normalizeItem(merged, layout);
  const notes = [];
  if (prev) for (const k of PRICE_PARTS) if (prev.price_lock?.[k] && data.price_lock?.[k]) data[`unit_${k}_cents`] = prev[`unit_${k}_cents`];
  if (on(src.use_labor_rate)) {
    if (data.price_lock.labor) notes.push('Labor is locked.');
    else {
      const n = laborCentsFromRate(data.labor_hours_per_unit, data.trade_rate_cents);
      if (n == null) notes.push('Type hours and a trade rate before using them for labor.');
      else data.unit_labor_cents = n;
    }
  }
  return { item: stampOriginals(prev, data), notes };
}

const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

// mode bulk may set coverage, O&P, tax, provisional, depreciation and unit prices. mode replace sets prices and depreciation only.
// A locked part is left as it was.
export function applyLinePatch(item, patch = {}, mode = 'bulk') {
  const next = { ...item, depreciation: { ...item.depreciation }, price_lock: { ...(item.price_lock || {}) }, apply_tax: [...(item.apply_tax || [false, false, false, false])] };
  let skipped = 0;
  for (const k of PRICE_PARTS) {
    const key = `unit_${k}_cents`;
    if (patch[key] == null || patch[key] === '') continue;
    if (next.price_lock[k]) { skipped += 1; continue; }
    next[key] = cents(num(patch[key]));
  }
  if (patch.depreciation && typeof patch.depreciation === 'object') next.depreciation = { ...next.depreciation, ...defined(patch.depreciation) };
  if (mode === 'bulk') {
    if (patch.coverage_key !== undefined) next.coverage_key = String(patch.coverage_key);
    if (patch.apply_op !== undefined) next.apply_op = !!patch.apply_op;
    if (patch.provisional !== undefined) next.provisional = !!patch.provisional;
    if (Array.isArray(patch.apply_tax)) next.apply_tax = patch.apply_tax;
  }
  return { item: normalizeItem(next), skipped };
}

export function patchHasChange(patch = {}) {
  if (patch.coverage_key !== undefined || patch.apply_op !== undefined || patch.provisional !== undefined || Array.isArray(patch.apply_tax)) return true;
  if (patch.depreciation && Object.keys(defined(patch.depreciation)).length) return true;
  return PRICE_PARTS.some((k) => patch[`unit_${k}_cents`] != null && patch[`unit_${k}_cents`] !== '');
}

// Same area, or either area is the general bin. A room line cannot point at a line in a different room or at a line with no area.
export function pwiAllowed(lineAreaId, otherAreaId, areaById) {
  if (Number(lineAreaId || 0) === Number(otherAreaId || 0)) return true;
  const a = lineAreaId ? areaById.get(Number(lineAreaId)) : null;
  const b = otherAreaId ? areaById.get(Number(otherAreaId)) : null;
  return a?.kind === 'general' || b?.kind === 'general';
}

const ackKey = (f) => `${f.code}:${f.item_id ?? ''}:${f.area_id ?? ''}:${f.coverage_key ?? ''}`;

// Summary counts findings that are not checked off. Detailed lists every finding, checked or not. Search matches the message.
export function auditReport(findings, rules, { view = 'detailed', q = '', group = '' } = {}) {
  const rule = normalizeAuditRules(rules);
  const ack = new Set(rule.acked.map(ackKey));
  let rows = (findings || []).map((f) => ({ ...f, acked: ack.has(ackKey(f)) }));
  if (AUDIT_GROUPS.includes(group)) rows = rows.filter((f) => f.group === group);
  const query = String(q || '').trim().toLowerCase();
  if (query) rows = rows.filter((f) => `${f.message || ''} ${f.code || ''}`.toLowerCase().includes(query));
  if (view === 'summary') {
    const by = new Map();
    for (const f of rows) {
      if (f.acked) continue;
      const r = by.get(f.code) || { code: f.code, group: f.group, level: f.level, count: 0, message: f.message };
      r.count += 1;
      by.set(f.code, r);
    }
    return { view: 'summary', rows: [...by.values()] };
  }
  return { view: 'detailed', rows };
}

// The only automatic change: set a line's waste to the percent typed on this estimate. A materials limit is a warning only.
export function auditCorrections(entries, rules) {
  const rule = normalizeAuditRules(rules);
  if (rule.expected_waste_pct == null) return [];
  return (entries || []).filter((e) => e.item?.kind === 'item' && r2(e.item.waste_pct) !== r2(rule.expected_waste_pct)).map((e) => ({
    item_id: e.item_id, description: e.item.description || '', from_waste_pct: r2(e.item.waste_pct), waste_pct: r2(rule.expected_waste_pct),
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Claim totals and the revision tree. Display arithmetic only: nothing here writes an estimate's stored totals.
// ---------------------------------------------------------------------------------------------------------------------

export const CLAIM_DEDUCTIBLE_MODES = ['stored', 'none', 'manual'];
export const REVISION_VIEWS = ['separate', 'merged'];
const CLAIM_KEYS = ['materials_cents', 'labor_cents', 'equipment_cents', 'market_cents', 'subtotal_cents', 'overhead_cents', 'profit_cents', 'tax_cents', 'rcv_cents', 'depreciation_cents', 'recoverable_depreciation_cents', 'non_recoverable_depreciation_cents', 'acv_cents', 'deductible_cents', 'net_claim_cents', 'net_claim_if_recovered_cents'];
const zeroMoney = () => Object.fromEntries(CLAIM_KEYS.map((k) => [k, 0]));
const addMoney = (a, b) => { const o = zeroMoney(); for (const k of CLAIM_KEYS) o[k] = cents(num(a?.[k])) + cents(num(b?.[k])); return o; };

// An estimate is a leaf when nothing in this list was copied from it. Old copies stay in the list so a person can tick them.
function leafIds(list) {
  const ids = new Set(list.map((e) => Number(e.id)));
  const parents = new Set();
  for (const e of list) {
    const parent = e.parent_id != null ? e.parent_id : e.parent_estimate_id;
    if (parent != null && ids.has(Number(parent))) parents.add(Number(parent));
  }
  return list.filter((e) => !parents.has(Number(e.id))).map((e) => e.id);
}

// stored keeps each coverage's own deductible and net. none clears the deductible and the net is the ACV.
// manual spreads the estimate's typed deductible across its coverages by ACV, and the net is ACV minus that share.
function coveragesForMode(coverages, mode, deductible) {
  const rows = (Array.isArray(coverages) ? coverages : []).map((c) => ({
    name: c.name || c.coverage_key || '',
    rcv_cents: cents(num(c.rcv_cents)),
    recoverable_cents: cents(num(c.recoverable_cents)),
    acv_cents: Math.max(0, cents(num(c.acv_cents))),
    deductible_cents: cents(num(c.deductible_cents)),
    net_cents: cents(num(c.net_cents)),
  }));
  if (mode === 'none') return rows.map((r) => ({ ...r, deductible_cents: 0, net_cents: r.acv_cents, net_if_recovered_cents: r.acv_cents + r.recoverable_cents }));
  if (mode !== 'manual') return rows.map((r) => ({ ...r, net_if_recovered_cents: r.net_cents + r.recoverable_cents }));
  const totalAcv = rows.reduce((a, r) => a + r.acv_cents, 0);
  const budget = Math.max(0, cents(num(deductible)));
  let left = budget;
  return rows.map((r, i) => {
    const share = i === rows.length - 1 ? Math.min(r.acv_cents, left) : Math.min(r.acv_cents, totalAcv > 0 ? Math.floor((budget * r.acv_cents) / totalAcv) : 0);
    left -= share;
    const net = r.acv_cents - share;
    return { ...r, deductible_cents: share, net_cents: net, net_if_recovered_cents: net + r.recoverable_cents };
  });
}

// One row per estimate. stored keeps the deductible the estimate already computed. none shows no deductible.
// manual uses the typed cents, capped at the estimate's ACV when that ACV is positive. Net = ACV minus that deductible.
// With no ids, only leaves are included: each revision is a full copy, so adding the older copies counts the same work again.
export function claimTotals(estimates, options = {}) {
  const list = Array.isArray(estimates) ? estimates : [];
  const picked = Array.isArray(options.ids);
  const selected = new Set((picked ? options.ids : leafIds(list)).map((id) => Number(id)));
  const mode = CLAIM_DEDUCTIBLE_MODES.includes(options.deductible_mode) ? options.deductible_mode : 'stored';
  const manual = new Map((options.manual || []).map((m) => [Number(m.estimate_id), Math.max(0, cents(num(m.amount_cents)))]));
  const rows = list.map((e) => {
    const t = e.totals || {};
    const acv = cents(num(t.acv_cents));
    const dep = cents(num(t.depreciation_cents));
    const recDep = cents(num(t.recoverable_depreciation_cents));
    const nonRecDep = t.non_recoverable_depreciation_cents != null ? cents(num(t.non_recoverable_depreciation_cents)) : Math.max(0, dep - recDep);
    let deductible = cents(num(t.deductible_cents));
    if (mode === 'none') deductible = 0;
    else if (mode === 'manual') deductible = Math.min(Math.max(0, acv), manual.get(Number(e.id)) || 0);
    const net = acv - deductible;
    return {
      id: Number(e.id), name: String(e.name || ''), status: e.status || '', included: selected.has(Number(e.id)),
      materials_cents: cents(num(t.materials_cents)), labor_cents: cents(num(t.labor_cents)), equipment_cents: cents(num(t.equipment_cents)), market_cents: cents(num(t.market_cents)),
      subtotal_cents: cents(num(t.subtotal_cents)), overhead_cents: cents(num(t.overhead_cents)), profit_cents: cents(num(t.profit_cents)), tax_cents: cents(num(t.tax_cents)),
      rcv_cents: cents(num(t.rcv_cents)), depreciation_cents: dep, recoverable_depreciation_cents: recDep, non_recoverable_depreciation_cents: nonRecDep,
      acv_cents: acv, deductible_cents: deductible, net_claim_cents: net, net_claim_if_recovered_cents: net + recDep,
      taxes: Array.isArray(t.taxes) ? t.taxes : [], coverages: Array.isArray(t.coverages) ? t.coverages : [],
    };
  });
  const on = rows.filter((r) => r.included);
  const total = on.reduce((a, r) => addMoney(a, r), zeroMoney());
  const includeTax = !!options.include_tax_op;
  const hideComponents = !!options.hide_components;
  const hideZero = !!options.hide_zero;
  const kept = [
    ['materials_cents', 'Materials'], ['labor_cents', 'Labor'], ['equipment_cents', 'Equipment'], ['market_cents', 'Market conditions'],
  ].filter(([key]) => !hideComponents && !(hideZero && on.length > 0 && on.every((r) => r[key] === 0)));
  let columns = [{ key: 'name', label: 'Estimate' }, ...kept.map(([key, label]) => ({ key, label })), { key: 'subtotal_cents', label: 'Subtotal' }];
  if (includeTax) {
    columns.push({ key: 'overhead_cents', label: 'Overhead' }, { key: 'profit_cents', label: 'Profit' });
    if (options.hide_separate_taxes) columns.push({ key: 'tax_cents', label: 'Tax' });
    else {
      const names = [];
      for (const r of on) for (const t of r.taxes) if (t?.name && !names.includes(t.name)) names.push(t.name);
      for (const name of names) columns.push({ key: `tax:${name}`, label: name });
      if (!names.length) columns.push({ key: 'tax_cents', label: 'Tax' });
    }
    columns.push({ key: 'rcv_cents', label: 'Total' });
  }
  const taxOf = (r, name) => cents(num((r.taxes.find((t) => t.name === name) || {}).amount_cents));
  const coverages = options.hide_coverage ? [] : (() => {
    const by = new Map();
    for (const r of on) for (const c of coveragesForMode(r.coverages, mode, r.deductible_cents)) {
      const row = by.get(c.name) || { name: c.name, rcv_cents: 0, recoverable_cents: 0, acv_cents: 0, deductible_cents: 0, net_cents: 0, net_if_recovered_cents: 0 };
      row.rcv_cents += c.rcv_cents; row.recoverable_cents += c.recoverable_cents; row.acv_cents += c.acv_cents; row.deductible_cents += c.deductible_cents; row.net_cents += c.net_cents; row.net_if_recovered_cents += c.net_if_recovered_cents;
      by.set(c.name, row);
    }
    return [...by.values()];
  })();
  const deductibles = [];
  if (mode !== 'none') {
    for (const r of on) {
      if (mode === 'manual') { if (r.deductible_cents) deductibles.push({ estimate_id: r.id, estimate: r.name, coverage: '', deductible_cents: r.deductible_cents }); continue; }
      const parts = (r.coverages || []).filter((c) => cents(num(c.deductible_cents)) > 0);
      if (parts.length) for (const c of parts) deductibles.push({ estimate_id: r.id, estimate: r.name, coverage: c.name || c.coverage_key || '', deductible_cents: cents(num(c.deductible_cents)) });
      else if (r.deductible_cents) deductibles.push({ estimate_id: r.id, estimate: r.name, coverage: '', deductible_cents: r.deductible_cents });
    }
  }
  return { rows, total, columns, taxOf, coverages, deductibles, deductible_mode: mode, included: on.length };
}

// separate: each revision keeps its own totals (no sum). merged: each revision starts as a full copy, so the leaves
// (no newer copy under them) are the current result. One leaf carries that leaf's totals. Two leaves are two branches
// and are not added together. There is no combined sum: adding full copies counts the same work more than once.
export function orderRevisions(nodes) {
  const list = (Array.isArray(nodes) ? nodes : []).map((n) => ({ ...n, id: Number(n.id), parent_id: n.parent_id == null ? null : Number(n.parent_id) }));
  const ids = new Set(list.map((n) => n.id));
  const kids = new Map();
  for (const n of list) kids.set(n.parent_id, [...(kids.get(n.parent_id) || []), n]);
  for (const arr of kids.values()) arr.sort((a, b) => a.id - b.id);
  const roots = list.filter((n) => n.parent_id == null || !ids.has(n.parent_id)).sort((a, b) => a.id - b.id);
  const out = [];
  const walk = (n) => { out.push(n); for (const c of kids.get(n.id) || []) walk(c); };
  for (const r of roots) walk(r);
  return out;
}

export function revisionView(nodes, mode = 'separate') {
  const ordered = orderRevisions(nodes);
  const view = REVISION_VIEWS.includes(mode) ? mode : 'separate';
  const section = (n) => ({ id: n.id, parent_id: n.parent_id, name: n.name || '', status: n.status || '', lines: n.lines || [], totals: n.totals || zeroMoney() });
  if (view === 'merged') {
    const leaves = ordered.filter((n) => !ordered.some((c) => c.parent_id === n.id));
    return { mode: view, sections: leaves.map(section), total: leaves.length === 1 ? (leaves[0].totals || zeroMoney()) : null };
  }
  return { mode: 'separate', sections: ordered.map(section), total: null };
}
