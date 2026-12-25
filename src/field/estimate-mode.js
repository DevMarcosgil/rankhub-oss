// Estimate mode reads a quantity the area already stores. It does not compute a new area.
// A block uses the area_sf already saved on that block. An empty cell stays empty.
import { QUANTITY_SOURCES, ROOM_SOURCES, ROOF_SOURCES } from './estimating-math.js';
import { QUANTITY_LABELS } from './estimating-labels.js';

export const ROOM_MARKERS = [
  { surface: 'WallsSubs', label: 'Wall' },
  { surface: 'Ceiling', label: 'Ceiling' },
  { surface: 'Floor', label: 'Floor' },
  { surface: 'InsideCorners', label: 'Inside corner' },
  { surface: 'OutsideCorners', label: 'Outside corner' },
];

export const WALL_SURFACES = ['Walls', 'WallsSubs', 'WallsSubsCasBsbd'];

export function quantityFromArea(area, surface, blockIndex) {
  if (!area) return { ok: false, error: 'Area not found' };
  const room = area.name || '';
  if (surface === 'block') {
    const blocks = Array.isArray(area.geometry?.blocks) ? area.geometry.blocks : [];
    const i = Number(blockIndex);
    if (!Number.isInteger(i) || i < 0 || i >= blocks.length) return { ok: false, error: 'Block not found' };
    const stored = blocks[i]?.area_sf;
    if (stored == null || stored === '') return { ok: true, quantity: null, room, surface: 'block', block_index: i };
    const n = Number(stored);
    if (!Number.isFinite(n)) return { ok: true, quantity: null, room, surface: 'block', block_index: i };
    return { ok: true, quantity: n, room, surface: 'block', block_index: i };
  }
  if (!QUANTITY_SOURCES.includes(surface) || surface === 'typed') return { ok: false, error: 'Pick a wall, ceiling, floor, corner or block' };
  const raw = area.quantities ? area.quantities[surface] : undefined;
  if (raw == null || raw === '') return { ok: true, quantity: null, room, surface };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { ok: true, quantity: null, room, surface };
  return { ok: true, quantity: n, room, surface };
}

// The quantity a confirm stores. A typed box wins, including a blank box. When the box was not sent, the surface number is used.
export function confirmedQuantity(sent, surfaceQuantity) {
  if (sent === undefined) return surfaceQuantity == null ? null : Number(surfaceQuantity);
  const text = String(sent).trim();
  if (text === '' || text.toLowerCase() === 'blank') return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) return { error: 'Quantity must be a number, or blank.' };
  return n;
}

// Sketch Apply uses saved area links, not matching names or the current client drawing.
const APPLY_KINDS = { floor: ['room', 'room', ROOM_SOURCES], roof: ['roof_face', 'roof', ROOF_SOURCES], exterior: ['wall', 'exterior', ['Exterior', 'ExteriorSubs']] };
const markupsOf = (plan) => Array.isArray(plan?.data?.markups) ? plan.data.markups : [];
const shapeAreaId = (mark) => Number(mark?.appearance?.attrs?.area_id);
export const isPlanApply = (input) => ['apply_plan_id', 'apply_plan_kind', 'apply_plan_revision', 'apply_shape_id', 'apply_quantity_mode'].some((key) => input[key] !== undefined);
export const planTargetKey = (areaId, surface, blockIndex) => [areaId, surface, blockIndex ?? ''].join(':');
export function findSketchApplyTarget(targets, input) {
  const { area_id, surface, block_index, apply_shape_id } = input;
  if (surface === 'block' && !(typeof block_index === 'number' || typeof block_index === 'string')) return null;
  if (surface === 'block' && !/^(0|[1-9]\d*)$/.test(String(block_index))) return null;
  const key = planTargetKey(area_id, surface, block_index);
  return targets.find((target) => target.key === key && target.shape_id === apply_shape_id) || null;
}

export function sketchApplyTargets(plan, allPlans, areas) {
  if (!Object.hasOwn(APPLY_KINDS, plan?.kind || '')) return [];
  const [shapeKind, areaKind, surfaces] = APPLY_KINDS[plan.kind];
  const byId = new Map(areas.filter((a) => a.kind === areaKind).map((a) => [Number(a.id), a]));
  const counts = new Map();
  for (const p of allPlans) for (const m of markupsOf(p)) {
    const id = shapeAreaId(m);
    if (byId.has(id)) counts.set(id, (counts.get(id) || 0) + 1);
  }
  const list = [];
  for (const m of markupsOf(plan)) {
    const areaId = shapeAreaId(m);
    const a = byId.get(areaId);
    const shapeId = typeof m?.id === 'string' ? m.id : '';
    if (!a || !shapeId || m.type !== 'area' || (m.appearance?.attrs?.kind || shapeKind) !== shapeKind ||
        counts.get(areaId) !== 1 || (a.geometry?.shape_id != null && String(a.geometry.shape_id) !== shapeId)) continue;
    const measure = a.geometry?.quantities_from === 'measure' || (!a.geometry?.quantities_from && a.measure_id != null);
    const origin = a.kind === 'roof' && measure ? 'Saved linked roof measurement' : 'Saved area quantity';
    const add = (surface, blockIndex) => {
      const found = quantityFromArea(a, surface, blockIndex);
      if (!found.ok || (found.quantity != null && found.quantity < 0)) return;
      const [label, unit] = surface === 'block' ? [`Block ${blockIndex + 1}`, 'SF'] : QUANTITY_LABELS[surface];
      list.push({ ...found, key: planTargetKey(areaId, surface, blockIndex), area_id: areaId, shape_id: shapeId, label, unit, origin });
    };
    for (const surface of surfaces) {
      if (a.quantities && Object.hasOwn(a.quantities, surface)) add(surface);
    }
    if (areaKind === 'room' && Array.isArray(a.geometry?.blocks)) a.geometry.blocks.forEach((b, index) => {
      if (b && typeof b === 'object') add('block', index);
    });
  }
  return list;
}

export function planApplyQuantity(input, target, unit) {
  if (input.apply_quantity_mode === 'blank') return null;
  if (input.apply_quantity_mode === 'typed') {
    if (typeof input.quantity !== 'string' && typeof input.quantity !== 'number') return { error: 'Enter a quantity or choose Leave blank.' };
    if (!String(input.quantity).trim() || String(input.quantity).trim().toLowerCase() === 'blank') return { error: 'Enter a quantity or choose Leave blank.' };
    return confirmedQuantity(input.quantity, null);
  }
  if (input.apply_quantity_mode === 'saved') {
    if (unit !== target.unit || target.quantity == null) return { error: 'This target has no saved quantity in the item unit. Enter a quantity or leave it blank.' };
    return target.quantity;
  }
  return { error: 'Choose how to set the quantity.' };
}
