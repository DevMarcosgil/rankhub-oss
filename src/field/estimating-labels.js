// src/field/estimating-labels.js — the words and units the estimate page puts on an area's quantities (the strip above a
// group of lines, W18), kept pure so the page and its tests read the same list. Keys are the quantity sources of
// src/field/estimating-math.js; labels are ours.
export const QUANTITY_LABELS = {
  Walls: ['Walls', 'SF'], WallsSubs: ['Walls (net of openings)', 'SF'], WallsSubsCasBsbd: ['Walls (net of openings, casing, base)', 'SF'], Floor: ['Floor', 'SF'], FloorSubs: ['Floor (net of blocks)', 'SF'],
  Ceiling: ['Ceiling', 'SF'], CeilingSubs: ['Ceiling (net of blocks)', 'SF'], Volume: ['Volume', 'CF'],
  Doors: ['Doors', 'SF'], Windows: ['Windows', 'SF'], Openings: ['Openings', 'SF'], MissingWalls: ['Missing walls', 'SF'],
  Partitions: ['Partition walls', 'SF'],
  PerimeterFloor: ['Perimeter (floor)', 'LF'], PerimeterCeiling: ['Perimeter (ceiling)', 'LF'], InsideCorners: ['Inside corners', 'EA'], OutsideCorners: ['Outside corners', 'EA'],
  RoofFloor: ['Roof area', 'SF'], Squares: ['Squares', 'SQ'], Eaves: ['Eaves', 'LF'], Rakes: ['Rakes', 'LF'], Ridge: ['Ridge', 'LF'], Hips: ['Hips', 'LF'], Valleys: ['Valleys', 'LF'],
  StepFlash: ['Step flashing', 'LF'], Soffits: ['Soffit', 'SF'], Fascia: ['Fascia', 'LF'], Gutters: ['Gutters', 'LF'],
  Exterior: ['Exterior walls', 'SF'], ExteriorSubs: ['Exterior walls (net)', 'SF'], Footprint: ['Footprint', 'SF'], BuildingPerimeter: ['Building perimeter', 'LF'],
  FloorSurfaceStairs: ['Stair floor area', 'SF'], FloorPerimeterStairs: ['Stair edge length', 'LF'],
  formula: ['Formula', ''],
};
// The strip's order per area kind and the keys that always show (the rest show when they are above zero).
const STRIP = {
  room: { keys: ['Walls', 'WallsSubs', 'WallsSubsCasBsbd', 'Floor', 'FloorSubs', 'Ceiling', 'CeilingSubs', 'PerimeterFloor', 'PerimeterCeiling', 'Volume', 'Doors', 'Windows', 'Openings', 'MissingWalls', 'Partitions'], always: ['Walls', 'WallsSubs', 'Floor', 'Ceiling', 'PerimeterFloor'] },
  roof: { keys: ['RoofFloor', 'Squares', 'Eaves', 'Rakes', 'Ridge', 'Hips', 'Valleys', 'StepFlash', 'Soffits', 'Fascia', 'Gutters'], always: ['RoofFloor', 'Squares', 'Eaves', 'Rakes', 'Ridge', 'Hips', 'Valleys'] },
  exterior: { keys: ['Exterior', 'ExteriorSubs', 'Footprint', 'BuildingPerimeter'], always: ['Exterior', 'ExteriorSubs'] },
  stair: { keys: ['FloorSurfaceStairs', 'FloorPerimeterStairs'], always: ['FloorSurfaceStairs', 'FloorPerimeterStairs'] },
};
export function quantityStrip(area = {}) {
  const spec = STRIP[area.kind]; const qty = area.quantities || {};
  if (!spec) return [];
  if (area.kind === 'stair') {
    return spec.keys.map((k) => {
      const raw = qty[k];
      const empty = raw === undefined || raw === null || raw === '';
      const n = Number(raw);
      const value = empty || !Number.isFinite(n) ? '' : n;
      return { key: k, label: QUANTITY_LABELS[k][0], value, unit: value === '' ? '' : QUANTITY_LABELS[k][1] };
    });
  }
  const out = spec.keys.filter((k) => spec.always.includes(k) || Number(qty[k]) > 0).map((k) => ({ key: k, label: QUANTITY_LABELS[k][0], value: Number(qty[k] || 0), unit: QUANTITY_LABELS[k][1] }));
  if (area.kind === 'roof' && qty.predominant_pitch) out.push({ key: 'predominant_pitch', label: 'Pitch', value: String(qty.predominant_pitch), unit: '' });
  return out;
}
export const AREA_KIND_LABELS = { room: 'Room', roof: 'Roof', exterior: 'Exterior', stair: 'Stairway', general: 'General' };
export const ACTION_LABELS = { replace: 'Replace', remove: 'Remove', remove_replace: 'Remove and replace', detach_reset: 'Detach and reset', clean: 'Clean', paint: 'Paint', install: 'Install', repair: 'Repair', other: 'Other' };
export const OPENING_LABELS = { door: 'Door', window: 'Window', opening: 'Opening', missing_wall: 'Missing wall' };
export const CEILING_LABELS = { flat: 'Flat', sloped: 'Sloped', peaked: 'Peaked', half_peaked: 'Half peaked', flat_peaked: 'Flat and peaked' };
export const DEPRECIATION_LABELS = { none: 'None', flat: 'Flat amount', pct: 'Percent of value', per_year: 'Percent per year', life_expectancy: 'Life expectancy' };
export const CONDITION_LABELS = { new: 'New', above_average: 'Above average', average: 'Average', below_average: 'Below average' };
