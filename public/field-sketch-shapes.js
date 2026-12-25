// public/field-sketch-shapes.js - the floor plan's shape tools, pure: the room gallery and its outlines, moving a room, moving one wall, mirror,
// flip, rotate, snap to neighbouring walls, copy and paste, and the wall band around a room. No DOM, no network. A vertex is a point in feet, and the
// polygon is the room's INSIDE face: the wall band is drawn outward from it, so Floor and the wall lengths are the inside numbers the app shows.
export const MISSING = 'missing_wall';
export const DEFAULT_WALL_IN = 4; // the band drawn when a room has no thickness of its own (the app's default is 4 in)
export const DEFAULT_ROOM = { w: 12, h: 10 }; // feet: what one click on the sheet drops. Our choice; a drag sets the real size
export const MIN_ROOM_FT = 1;
export const PASTE_OFFSET_FT = 2;

// The app's room-name list, in its order. The box also takes free text.
export const ROOM_NAMES = ['Attic', 'Baby Room', 'Basement', 'Bathroom', 'Bedroom', 'Closet', 'Cold Room', 'Computer Room', 'Deck', 'Den', 'Dining Room', 'Dressing Room', 'Eating Area', 'En Suite Bathroom', 'Family Room', 'Foyer', 'Garage', 'Great Room', 'Guest Room', 'Hallway', 'Junior Bedroom', 'Kids Bedroom', 'Kitchen', 'Laundry Room', 'Living Room', 'Lounge', 'Master Bedroom', 'Mezzanine', 'Mud Room', 'Office', 'Pantry', 'Parlour', 'Porch', 'Powder Room', 'Recreation Room', 'Sitting Room', 'Stairway', 'Storage Room', 'Study', 'Sun Room', 'TV Room', 'Walk-In Closet', 'Workshop'];

const r6 = (n) => Math.round(n * 1e6) / 1e6;
const half = (n) => Math.round(n * 2) / 2;

// The gallery: each outline is corners in a unit box (0 to 1), plus which walls start out missing (their dashed side opens into the next room).
// Proportions read off the app's gallery shapes.
export const ROOM_SHAPES = {
  rect: { label: 'Rectangle', corners: [[0, 0], [1, 0], [1, 1], [0, 1]], missing: [] },
  l: { label: 'L room', corners: [[0, 0], [1, 0], [1, 0.47], [0.47, 0.47], [0.47, 1], [0, 1]], missing: [] },
  t: { label: 'T room', corners: [[0, 0], [1, 0], [1, 0.45], [0.67, 0.45], [0.67, 1], [0.33, 1], [0.33, 0.45], [0, 0.45]], missing: [] },
  bay: { label: 'Bay', corners: [[0, 0], [1, 0], [0.74, 1], [0.26, 1]], missing: [0] },
  alcove: { label: 'Alcove', corners: [[0, 0], [1, 0], [1, 1], [0, 1]], missing: [0] },
};

// The shape dragged from corner a to corner b (any direction), at least MIN_ROOM_FT each way. Inner corners land on the half-foot grid so the
// walls read as clean numbers. Returns null for an unknown shape.
export function shapeOutline(kind, a, b) {
  const def = ROOM_SHAPES[kind];
  if (!def) return null;
  const x0 = Math.min(a[0], b[0]); const y0 = Math.min(a[1], b[1]);
  const w = Math.max(MIN_ROOM_FT, Math.abs(b[0] - a[0])); const h = Math.max(MIN_ROOM_FT, Math.abs(b[1] - a[1]));
  const vertices = def.corners.map(([u, v]) => [r6(u === 0 || u === 1 ? x0 + u * w : x0 + half(u * w)), r6(v === 0 || v === 1 ? y0 + v * h : y0 + half(v * h))]);
  return { vertices, seg_tags: vertices.map((_, i) => (def.missing.includes(i) ? MISSING : null)) };
}
// The wire row for a new room from an outline.
export function roomRow(outline, { id, name, ceiling_ft = 8 }) {
  return { id, type: 'area', vertices_pt: outline.vertices, appearance: { closed: true, seg_tags: outline.seg_tags, attrs: { kind: 'room', name, ceiling_ft, ceiling_type: 'flat' } } };
}
// A wall on the exterior plan. The outline's area is the wall area. No ceiling: this is an elevation, not a room.
export function wallRow(outline, { id, name }) {
  return { id, type: 'area', vertices_pt: outline.vertices, appearance: { closed: true, seg_tags: outline.seg_tags.map(() => null), attrs: { kind: 'wall', name, level: 'drawn' } } };
}

// A stair's plan symbol is a rectangle, the same outline a rectangular room uses. It is not a measurement.
// Stair floor area and Stair edge length are typed later and do not come from these corners.
export function stairOutline(a, b) {
  return shapeOutline('rect', a, b);
}
export function stairRow(outline, { id, name, stair_type }) {
  return { id, type: 'area', vertices_pt: outline.vertices, appearance: { closed: true, seg_tags: outline.seg_tags, attrs: { kind: 'stair', stair_type, name } } };
}
export function nextStairName(markups, label) {
  const names = new Set((markups || []).map((m) => String(m.attrs?.name || m.appearance?.attrs?.name || '')));
  if (!names.has(label)) return label;
  for (let n = 2; n < 500; n++) { const c = `${label} ${n}`; if (!names.has(c)) return c; }
  return label;
}

// ---------- geometry ----------
export function signedArea(v) {
  let a = 0;
  for (let i = 0; i < v.length; i++) { const p = v[i]; const q = v[(i + 1) % v.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a / 2;
}
export function boxOf(points) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const p of points) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  return { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
}
// Where a label goes: the middle of the room's widest band, so an L or T room's name sits on its floor and never on a wall or an inside corner.
export function labelPoint(v) {
  const b = boxOf(v);
  const STEPS = 41;
  const runs = [];
  for (let k = 1; k < STEPS; k++) {
    const y = b.y0 + ((b.y1 - b.y0) * k) / STEPS;
    const xs = [];
    v.forEach((p, i) => {
      const q = v[(i + 1) % v.length];
      if ((p[1] <= y) !== (q[1] <= y)) xs.push(p[0] + ((y - p[1]) / (q[1] - p[1])) * (q[0] - p[0]));
    });
    xs.sort((m, n) => m - n);
    for (let i = 0; i + 1 < xs.length; i += 2) runs.push({ width: xs[i + 1] - xs[i], at: [(xs[i] + xs[i + 1]) / 2, y] });
  }
  if (!runs.length) return [b.cx, b.cy];
  const widest = Math.max(...runs.map((r) => r.width));
  const band = runs.filter((r) => r.width >= widest * 0.95);
  return band[Math.floor(band.length / 2)].at;
}
// The unit normal of edge a -> b that points away from the polygon's inside.
function outwardOf(a, b, area) {
  const dx = b[0] - a[0]; const dy = b[1] - a[1];
  const d = Math.hypot(dx, dy) || 1;
  return area >= 0 ? [dy / d, -dx / d] : [-dy / d, dx / d];
}
// Where the lines p + t*u and q + s*w cross, or null when they are parallel.
function crossing(p, u, q, w) {
  const det = u[0] * w[1] - u[1] * w[0];
  if (Math.abs(det) < 1e-9) return null;
  const t = ((q[0] - p[0]) * w[1] - (q[1] - p[1]) * w[0]) / det;
  return [p[0] + u[0] * t, p[1] + u[1] * t];
}
// The polygon pushed outward by d feet with mitred corners. A very sharp corner stops at 4 x d so a spike never crosses the sheet.
export function offsetPolygon(v, d) {
  const n = v.length;
  if (n < 3) return v.map((p) => [p[0], p[1]]);
  const area = signedArea(v);
  return v.map((p, i) => {
    const prev = v[(i - 1 + n) % n]; const next = v[(i + 1) % n];
    const n1 = outwardOf(prev, p, area); const n2 = outwardOf(p, next, area);
    const a = [prev[0] + n1[0] * d, prev[1] + n1[1] * d];
    const b = [p[0] + n2[0] * d, p[1] + n2[1] * d];
    const hit = crossing(a, [p[0] - prev[0], p[1] - prev[1]], b, [next[0] - p[0], next[1] - p[1]]);
    const out = hit || [p[0] + n1[0] * d, p[1] + n1[1] * d];
    const far = Math.hypot(out[0] - p[0], out[1] - p[1]);
    if (far <= 4 * d || far === 0) return out;
    const k = (4 * d) / far;
    return [p[0] + (out[0] - p[0]) * k, p[1] + (out[1] - p[1]) * k];
  });
}
// One four-corner band per wall, between the inside face and the outside face.
export function wallBands(v, d) {
  const o = offsetPolygon(v, d);
  return v.map((p, i) => { const j = (i + 1) % v.length; return [p, v[j], o[j], o[i]]; });
}
export const wallThicknessFt = (attrs) => (Number(attrs?.wall_in) > 0 ? Number(attrs.wall_in) : DEFAULT_WALL_IN) / 12;

// ---------- a room and the subrooms joined to it move as one ----------
export function groupIds(markups, id) {
  const m = markups.find((x) => x.id === id);
  if (!m) return [];
  const rootId = m.attrs?.subroom_of && markups.some((x) => x.id === m.attrs.subroom_of) ? m.attrs.subroom_of : id;
  const root = markups.find((x) => x.id === rootId);
  const g = root.attrs?.group_id;
  const roots = g ? markups.filter((x) => x.attrs?.group_id === g && !x.attrs?.subroom_of).map((x) => x.id) : [rootId];
  return [...roots, ...markups.filter((x) => roots.includes(x.attrs?.subroom_of)).map((x) => x.id)];
}
// Everything a selection carries with it: each picked room, its subrooms and the rooms grouped with it, once each.
export function selectionIds(markups, ids) {
  return [...new Set((Array.isArray(ids) ? ids : [ids]).flatMap((id) => groupIds(markups, id)))];
}
// fn(point) -> point over the selection; the whole of it is then shifted back onto the sheet if it left over the top or left edge.
function mapGroup(state, sel, fn) {
  const ids = new Set(selectionIds(state.markups, sel));
  if (!ids.size) return state;
  const mapPt = (p) => { const q = fn(p); return [r6(q[0]), r6(q[1])]; };
  const moved = state.markups.map((m) => (ids.has(m.id) ? { ...m, vertices_pt: m.vertices_pt.map(mapPt), ...(m.attrs?.blocks?.length ? { attrs: { ...m.attrs, blocks: m.attrs.blocks.map((b) => ({ ...b, pts: b.pts.map(mapPt) })) } } : {}) } : m));
  const b = boxOf(moved.filter((m) => ids.has(m.id)).flatMap((m) => m.vertices_pt));
  const sx = b.x0 < 0 ? -b.x0 : 0; const sy = b.y0 < 0 ? -b.y0 : 0;
  const shift = (p) => [r6(p[0] + sx), r6(p[1] + sy)];
  const markups = sx || sy ? moved.map((m) => (ids.has(m.id) ? { ...m, vertices_pt: m.vertices_pt.map(shift), ...(m.attrs?.blocks?.length ? { attrs: { ...m.attrs, blocks: m.attrs.blocks.map((b) => ({ ...b, pts: b.pts.map(shift) })) } } : {}) } : m)) : moved;
  return { ...state, markups, dirty: true };
}
const groupBox = (state, sel) => { const ids = new Set(selectionIds(state.markups, sel)); return boxOf(state.markups.filter((m) => ids.has(m.id)).flatMap((m) => m.vertices_pt)); };
export const moveGroup = (state, sel, dx, dy) => mapGroup(state, sel, (p) => [p[0] + dx, p[1] + dy]);
export function mirrorGroup(state, sel) { const b = groupBox(state, sel); return mapGroup(state, sel, (p) => [2 * b.cx - p[0], p[1]]); }
export function flipGroup(state, sel) { const b = groupBox(state, sel); return mapGroup(state, sel, (p) => [p[0], 2 * b.cy - p[1]]); }
// Clockwise on screen for positive degrees (screen y runs down). Square turns stay exact.
export function rotateGroup(state, sel, deg = 90) {
  const b = groupBox(state, sel);
  const t = ((deg % 360) + 360) % 360;
  const c = t === 90 ? 0 : t === 180 ? -1 : t === 270 ? 0 : Math.cos((t * Math.PI) / 180);
  const s = t === 90 ? 1 : t === 180 ? 0 : t === 270 ? -1 : Math.sin((t * Math.PI) / 180);
  return mapGroup(state, sel, (p) => { const x = p[0] - b.cx; const y = p[1] - b.cy; return [b.cx + x * c - y * s, b.cy + x * s + y * c]; });
}
const withAttrs = (state, ids, fn) => { const set = new Set(ids); return { ...state, dirty: true, markups: state.markups.map((m) => (set.has(m.id) ? { ...m, attrs: fn(m.attrs || {}) } : m)) }; };
const rootsOf = (markups, ids) => [...new Set(ids.map((id) => { const m = markups.find((x) => x.id === id); return m?.attrs?.subroom_of && markups.some((x) => x.id === m.attrs.subroom_of) ? m.attrs.subroom_of : id; }))];
// Rooms that select and move together. Needs two or more rooms; returns the same state otherwise.
export function groupRooms(state, ids, groupId) {
  const roots = rootsOf(state.markups, ids);
  return roots.length < 2 ? state : withAttrs(state, roots, (a) => ({ ...a, group_id: groupId }));
}
export function ungroupRooms(state, ids) {
  const gs = new Set(rootsOf(state.markups, ids).map((id) => state.markups.find((x) => x.id === id)?.attrs?.group_id).filter(Boolean));
  if (!gs.size) return state;
  return withAttrs(state, state.markups.filter((m) => gs.has(m.attrs?.group_id)).map((m) => m.id), ({ group_id: _g, ...a }) => a);
}
// Join Subrooms: the first picked room stays a room, the others become its subrooms, and their own subrooms move up to it (one level).
export function joinSubrooms(state, ids) {
  const roots = rootsOf(state.markups, ids);
  if (roots.length < 2) return state;
  const [parent, ...rest] = roots;
  const under = state.markups.filter((m) => rest.includes(m.id) || rest.includes(m.attrs?.subroom_of)).map((m) => m.id);
  return withAttrs(state, under, ({ group_id: _g, ...a }) => ({ ...a, subroom_of: parent }));
}
// Merge two rooms into one (true merge, not subrooms): only when both are rectangles
// sharing a full wall and their union is one bigger rectangle. The first room keeps its
// id (estimate lines stay linked); fixtures and partitions come along; openings and wall
// tags are remapped onto the new outline by matching wall endpoints — anything that sat
// on the shared wall is gone with it. Returns null when the rooms cannot merge.
export function mergeRooms(state, ids) {
  const roots = rootsOf(state.markups, ids);
  if (roots.length !== 2) return null;
  const [A, B] = roots.map((id) => state.markups.find((m) => m.id === id));
  if (!A || !B || A.type !== 'area' || B.type !== 'area') return null;
  const rectOf = (m) => {
    if (!Array.isArray(m.vertices_pt) || m.vertices_pt.length !== 4) return null;
    const xs = m.vertices_pt.map((p) => p[0]); const ys = m.vertices_pt.map((p) => p[1]);
    const r = { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
    const corner = (x, y) => m.vertices_pt.some((p) => Math.abs(p[0] - x) < 1e-9 && Math.abs(p[1] - y) < 1e-9);
    if (!corner(r.minX, r.minY) || !corner(r.maxX, r.minY) || !corner(r.maxX, r.maxY) || !corner(r.minX, r.maxY)) return null;
    r.area = (r.maxX - r.minX) * (r.maxY - r.minY);
    return r;
  };
  const ra = rectOf(A); const rb = rectOf(B);
  if (!ra || !rb) return null;
  const U = { minX: Math.min(ra.minX, rb.minX), maxX: Math.max(ra.maxX, rb.maxX), minY: Math.min(ra.minY, rb.minY), maxY: Math.max(ra.maxY, rb.maxY) };
  if (Math.abs((U.maxX - U.minX) * (U.maxY - U.minY) - (ra.area + rb.area)) > 0.02) return null;
  const verts = [[U.minX, U.minY], [U.maxX, U.minY], [U.maxX, U.maxY], [U.minX, U.maxY]];
  const samePt = (p, q) => Math.abs(p[0] - q[0]) < 1e-9 && Math.abs(p[1] - q[1]) < 1e-9;
  const findSeg = (a, b) => { for (let i = 0; i < 4; i++) { const c = verts[i]; const d = verts[(i + 1) % 4]; if (samePt(a, c) && samePt(b, d)) return { seg: i, rev: false }; if (samePt(a, d) && samePt(b, c)) return { seg: i, rev: true }; } return null; };
  const remapOpenings = (m) => (m.attrs?.openings || []).flatMap((o) => {
    const a = m.vertices_pt[o.seg]; const b = m.vertices_pt[(o.seg + 1) % m.vertices_pt.length];
    if (!a || !b) return [];
    const hit = findSeg(a, b);
    if (!hit) return []; // the opening sat on the shared wall — gone with it
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const out = { ...o, seg: hit.seg };
    if (hit.rev && Number.isFinite(o.at_ft)) out.at_ft = Math.round((len - o.at_ft - (o.w_ft || 0)) * 100) / 100;
    return [out];
  });
  const segTagFor = (a, b) => { for (const m of [A, B]) { for (let i = 0; i < m.vertices_pt.length; i++) { const c = m.vertices_pt[i]; const d = m.vertices_pt[(i + 1) % m.vertices_pt.length]; if ((samePt(a, c) && samePt(b, d)) || (samePt(a, d) && samePt(b, c))) { const tag = (m.seg_tags || [])[i]; if (tag) return tag; } } } return null; };
  const kept = {
    ...A,
    vertices_pt: verts,
    seg_tags: verts.map((v, i) => segTagFor(v, verts[(i + 1) % 4])),
    attrs: {
      ...A.attrs,
      blocks: [...(A.attrs?.blocks || []), ...(B.attrs?.blocks || [])],
      partitions: [...(A.attrs?.partitions || []), ...(B.attrs?.partitions || [])],
      openings: [...remapOpenings(A), ...remapOpenings(B)],
    },
  };
  const markups = state.markups
    .filter((m) => m.id !== B.id)
    .map((m) => (m.id === A.id ? kept : (m.attrs?.subroom_of === B.id ? { ...m, attrs: { ...m.attrs, subroom_of: A.id } } : m)));
  return { ...state, dirty: true, selectedId: A.id, markups };
}

// Rooms wholly inside a box dragged on the sheet (subrooms come along with their room when the selection is used).
export function roomsInBox(markups, a, b) {
  const x0 = Math.min(a[0], b[0]); const x1 = Math.max(a[0], b[0]); const y0 = Math.min(a[1], b[1]); const y1 = Math.max(a[1], b[1]);
  return markups.filter((m) => m.type === 'area' && m.attrs?.kind === 'room' && m.vertices_pt.every((p) => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1)).map((m) => m.id);
}

// Nudge a move so a wall lines up with a neighbour: inside face on inside face, or wall against wall (one thickness apart). Per axis, the
// nearest candidate within tol feet wins. Returns the adjusted [dx, dy].
export function snapMove(moving, others, dx, dy, { tol = 0.5, wallFt = DEFAULT_WALL_IN / 12 } = {}) {
  const axis = (k, delta) => {
    let best = null;
    for (const p of moving) {
      const at = p[k] + delta;
      for (const q of others) {
        for (const target of [q[k], q[k] + wallFt, q[k] - wallFt]) {
          const gap = target - at;
          if (Math.abs(gap) <= tol && (best === null || Math.abs(gap) < Math.abs(best))) best = gap;
        }
      }
    }
    return best === null ? delta : delta + best;
  };
  return [r6(axis(0, dx)), r6(axis(1, dy))];
}

// ---------- one wall ----------
export function wallMidpoints(v) { return v.map((p, i) => { const q = v[(i + 1) % v.length]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]; }); }
// Slide wall `seg` so it passes through pt, keeping its own direction; the two neighbouring walls keep their directions and change length.
// Returns the new vertex list. A move that would turn the room inside out (the wall crossing its neighbours' far ends) returns null.
export function moveWall(v, seg, pt) {
  const n = v.length;
  if (n < 3) return null;
  const i = seg; const j = (seg + 1) % n;
  const a = v[i]; const b = v[j];
  const prev = v[(i - 1 + n) % n]; const next = v[(j + 1) % n];
  const dir = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(dir[0], dir[1]);
  if (!len) return null;
  const nrm = [-dir[1] / len, dir[0] / len];
  const d = (pt[0] - a[0]) * nrm[0] + (pt[1] - a[1]) * nrm[1];
  const through = [a[0] + nrm[0] * d, a[1] + nrm[1] * d];
  const na = crossing(prev, [a[0] - prev[0], a[1] - prev[1]], through, dir) || [a[0] + nrm[0] * d, a[1] + nrm[1] * d];
  const nb = crossing(next, [b[0] - next[0], b[1] - next[1]], through, dir) || [b[0] + nrm[0] * d, b[1] + nrm[1] * d];
  const out = v.map((p, k) => (k === i ? [r6(na[0]), r6(na[1])] : k === j ? [r6(nb[0]), r6(nb[1])] : p));
  const before = signedArea(v); const after = signedArea(out);
  if (Math.abs(after) < 0.25 || Math.sign(before) !== Math.sign(after)) return null;
  return out;
}

// The inside angle at each corner, in degrees.
export function cornerAngles(v) {
  const n = v.length;
  const sign = signedArea(v) >= 0 ? 1 : -1;
  return v.map((p, i) => {
    const a = v[(i - 1 + n) % n]; const b = v[(i + 1) % n];
    const e1 = [p[0] - a[0], p[1] - a[1]]; const e2 = [b[0] - p[0], b[1] - p[1]];
    const turn = Math.atan2(e1[0] * e2[1] - e1[1] * e2[0], e1[0] * e2[0] + e1[1] * e2[1]) * sign;
    return Math.round((180 - (turn * 180) / Math.PI) * 10) / 10;
  });
}
// Vertex mode: the wall from the previous corner to pt swings to the nearest whole step of inc degrees and keeps its length.
export function snapCornerAngle(v, i, pt, inc = 5) {
  const a = v[(i - 1 + v.length) % v.length];
  const dx = pt[0] - a[0]; const dy = pt[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (!len || !(inc > 0)) return pt;
  const deg = Math.round(((Math.atan2(dy, dx) * 180) / Math.PI) / inc) * inc;
  const t = (deg * Math.PI) / 180;
  const exact = deg % 90 === 0;
  const c = exact ? [1, 0, -1, 0][((deg / 90) % 4 + 4) % 4] : Math.cos(t);
  const s = exact ? [0, 1, 0, -1][((deg / 90) % 4 + 4) % 4] : Math.sin(t);
  return [r6(a[0] + c * len), r6(a[1] + s * len)];
}
// Build Out: the middle third of a wall moves out to pt, with two new side walls. The two ends stay. A door or window goes with the piece its middle
// was on, and walls after this one keep their doors under their new numbers. Null when the wall is too short or the push too small to read.
export const BUILD_OUT_MIN_FT = 0.5;
export function buildOut(m, seg, pt) {
  const v = m.vertices_pt;
  const a = v[seg]; const b = v[(seg + 1) % v.length];
  const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (L < 3) return null;
  const u = [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
  const out = outwardOf(a, b, signedArea(v));
  const d = (pt[0] - a[0]) * out[0] + (pt[1] - a[1]) * out[1];
  if (Math.abs(d) < BUILD_OUT_MIN_FT) return null;
  const at = (t, k) => [r6(a[0] + u[0] * t + out[0] * k), r6(a[1] + u[1] * t + out[1] * k)];
  const piece = L / 3;
  const added = [at(piece, 0), at(piece, d), at(2 * piece, d), at(2 * piece, 0)];
  const tag = m.seg_tags?.[seg] ?? null;
  const tags = v.map((_, i) => m.seg_tags?.[i] ?? null);
  tags.splice(seg + 1, 0, null, tag, null, tag);
  const openings = (Array.isArray(m.attrs?.openings) ? m.attrs.openings : []).map((o) => {
    if (o.seg > seg) return { ...o, seg: o.seg + 4 };
    if (o.seg !== seg) return o;
    const from = Number.isFinite(o.at_ft) ? o.at_ft : (L - o.w_ft) / 2;
    const k = Math.min(2, Math.max(0, Math.floor((from + o.w_ft / 2) / piece)));
    return { ...o, seg: seg + k * 2, at_ft: r6(Math.max(0, from - k * piece)) };
  });
  return { vertices_pt: [...v.slice(0, seg + 1), ...added, ...v.slice(seg + 1)], seg_tags: tags, attrs: { ...m.attrs, openings } };
}

// ---------- blocks: a free-standing box in a room (a chimney breast, a cabinet run). Four corners in feet, so it turns with the room. ----------
export const BLOCK_DEFAULT_FT = 3; // the app's new block is 3 by 3 by 3
export function makeBlock(center, { id, w = BLOCK_DEFAULT_FT, d = BLOCK_DEFAULT_FT, h = BLOCK_DEFAULT_FT, from_floor = 0 } = {}) {
  const [x, y] = center;
  return { id, h_ft: h, from_floor_ft: from_floor, pts: [[r6(x - w / 2), r6(y - d / 2)], [r6(x + w / 2), r6(y - d / 2)], [r6(x + w / 2), r6(y + d / 2)], [r6(x - w / 2), r6(y + d / 2)]] };
}
export function blockSize(b) {
  const [p, q, , s] = b.pts;
  return { w: r6(Math.hypot(q[0] - p[0], q[1] - p[1])), d: r6(Math.hypot(s[0] - p[0], s[1] - p[1])) };
}
// New width and depth about the block's own middle, along its own sides.
export function resizeBlock(b, { w, d }) {
  const [p, q, , s] = b.pts;
  const now = blockSize(b);
  const W = w > 0 ? w : now.w; const D = d > 0 ? d : now.d;
  const u = [(q[0] - p[0]) / (now.w || 1), (q[1] - p[1]) / (now.w || 1)];
  const v = [(s[0] - p[0]) / (now.d || 1), (s[1] - p[1]) / (now.d || 1)];
  const c = boxOf(b.pts);
  const at = (a, e) => [r6(c.cx + u[0] * a * W + v[0] * e * D), r6(c.cy + u[1] * a * W + v[1] * e * D)];
  return { ...b, pts: [at(-0.5, -0.5), at(0.5, -0.5), at(0.5, 0.5), at(-0.5, 0.5)] };
}
export const moveBlock = (b, dx, dy) => ({ ...b, pts: b.pts.map((p) => [r6(p[0] + dx), r6(p[1] + dy)]) });
export function insidePolygon(pt, v) {
  let inside = false;
  v.forEach((p, i) => {
    const q = v[(i + 1) % v.length];
    if ((p[1] > pt[1]) !== (q[1] > pt[1]) && pt[0] < ((q[0] - p[0]) * (pt[1] - p[1])) / (q[1] - p[1]) + p[0]) inside = !inside;
  });
  return inside;
}
// The block under a point: { room, block } or null. A later room paints on top, so it is tried first.
export function blockAt(markups, pt) {
  for (const m of [...markups].reverse()) for (const b of [...(m.attrs?.blocks || [])].reverse()) if (insidePolygon(pt, b.pts)) return { room: m, block: b };
  return null;
}

// ---------- copy and paste ----------
// A name not taken yet: "Kitchen" -> "Kitchen 2", "Kitchen 2" -> "Kitchen 3".
export function copyName(name, taken) {
  const base = String(name || 'Room').replace(/ \d+$/, '');
  const used = new Set(taken);
  for (let k = 2; k < 10000; k++) { const c = `${base} ${k}`; if (!used.has(c)) return c; }
  return base;
}
// A saved shape dropped on this plan: new ids, its own name when that name is free, its top-left corner moved to origin.
export function placeSaved(rows, existing, { idgen, origin } = {}) {
  let minX = null; let minY = null;
  for (const r of rows || []) for (const p of r.vertices_pt || []) {
    const x = Number(p[0]); const y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    minX = minX == null ? x : Math.min(minX, x);
    minY = minY == null ? y : Math.min(minY, y);
  }
  const ox = Array.isArray(origin) && Number.isFinite(Number(origin[0])) ? Number(origin[0]) : 10;
  const oy = Array.isArray(origin) && Number.isFinite(Number(origin[1])) ? Number(origin[1]) : 10;
  const dx = minX == null ? 0 : ox - minX;
  const dy = minY == null ? 0 : oy - minY;
  const taken = (existing || []).map((m) => m.attrs?.name || m.appearance?.attrs?.name).filter((n) => n);
  return pasteRows(rows || [], { idgen, taken, dx, dy, keepName: true });
}
// Wire rows of a copied group -> rows for the sheet: new ids, new opening ids, subroom links kept inside the copy, no link to the old estimate area
// (saving makes a new area), moved so a paste never lands exactly on the original.
export function pasteRows(rows, { idgen, taken = [], dx = PASTE_OFFSET_FT, dy = PASTE_OFFSET_FT, keepName = false } = {}) {
  const ids = new Map(rows.map((r) => [r.id, idgen()]));
  const names = [...taken];
  const groups = new Map();
  return rows.map((r) => {
    const { area_id: _old, ...attrs } = r.appearance.attrs || {};
    const rawName = attrs.name;
    const name = keepName && rawName && !names.includes(rawName) ? rawName : copyName(rawName, names);
    names.push(name);
    if (attrs.subroom_of) { if (ids.has(attrs.subroom_of)) attrs.subroom_of = ids.get(attrs.subroom_of); else delete attrs.subroom_of; }
    if (attrs.parent) { if (ids.has(attrs.parent)) attrs.parent = ids.get(attrs.parent); else delete attrs.parent; }
    if (attrs.group_id) { if (!groups.has(attrs.group_id)) groups.set(attrs.group_id, idgen()); attrs.group_id = groups.get(attrs.group_id); }
    if (Array.isArray(attrs.openings)) attrs.openings = attrs.openings.map((o) => ({ ...o, id: idgen() }));
    if (Array.isArray(attrs.blocks)) attrs.blocks = attrs.blocks.map((b) => ({ ...moveBlock(b, dx, dy), id: idgen() }));
    return { ...r, id: ids.get(r.id), vertices_pt: r.vertices_pt.map((p) => [r6(p[0] + dx), r6(p[1] + dy)]), appearance: { ...r.appearance, attrs: { ...attrs, name } } };
  });
}

// ---------- doors, windows, openings ----------
// The values the app's lists showed in the study. The door type and opening shape lists were only seen closed and the window type list scrolls, so the boxes also take free text.
export const DOOR_TYPES = ['Exterior/entry'];
export const WINDOW_TYPES = ['Half Round', 'Picture', 'Quarter Round', 'Round', 'Single Hung', 'Sliding'];
export const WINDOW_MATERIALS = ['Aluminium window', 'Vinyl window', 'Wood window'];
export const OPENING_SHAPES = ['Square'];
export const DEFAULT_CASING_IN = 3.5;
export const OPENING_DEFAULT_KEYS = ['w_ft', 'h_ft', 'casing_in', 'from_floor_ft', 'type', 'material', 'shape'];

function wallOf(vertices, seg) {
  const a = vertices[seg]; const b = vertices[(seg + 1) % vertices.length];
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return { a, b, len, ux: len ? (b[0] - a[0]) / len : 0, uy: len ? (b[1] - a[1]) / len : 0 };
}
const openingAtFt = (o, len) => (Number.isFinite(o.at_ft) ? o.at_ft : Math.max(0, (len - (o.w_ft || 0)) / 2));
// The distance along wall `seg` of a point.
export function alongWallFt(vertices, seg, pt) {
  const { a, ux, uy } = wallOf(vertices, seg);
  return (pt[0] - a[0]) * ux + (pt[1] - a[1]) * uy;
}
// The room and opening under a point (feet). `tolFt` is the reach either side of the wall line, added to the wall's own thickness on the outside.
export function openingAt(markups, pt, tolFt = 0.75) {
  for (let i = markups.length - 1; i >= 0; i -= 1) {
    const m = markups[i];
    const rows = m && m.attrs && Array.isArray(m.attrs.openings) ? m.attrs.openings : [];
    for (const o of rows) {
      if (!(o.seg >= 0 && o.seg < m.vertices_pt.length)) continue;
      const { a, len, ux, uy } = wallOf(m.vertices_pt, o.seg);
      if (!len) continue;
      const along = (pt[0] - a[0]) * ux + (pt[1] - a[1]) * uy;
      const off = Math.abs((pt[0] - a[0]) * uy - (pt[1] - a[1]) * ux);
      const at = openingAtFt(o, len);
      if (along >= at - 0.1 && along <= at + (o.w_ft || 0) + 0.1 && off <= tolFt + wallThicknessFt(m.attrs)) return { room: m, opening: o };
    }
  }
  return null;
}
// The room and partition wall under a point (feet): the nearest partition segment within `tolFt` of the tap.
// Partitions live in the room's attrs.partitions as { id, a, b, height_ft } (the draw-a-wall tool).
export function partitionAt(markups, pt, tolFt = 0.75) {
  let best = null;
  for (let i = markups.length - 1; i >= 0; i -= 1) {
    const m = markups[i];
    const rows = m && m.attrs && Array.isArray(m.attrs.partitions) ? m.attrs.partitions : [];
    for (const p of rows) {
      const a = p.a; const b = p.b;
      if (!Array.isArray(a) || !Array.isArray(b)) continue;
      const dx = b[0] - a[0]; const dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy;
      if (!l2) continue;
      const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / l2));
      const d = Math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy));
      if (d <= tolFt && (!best || d < best.dist)) best = { room: m, partition: p, dist: d };
    }
  }
  return best;
}
// The room left on the wall either side of an opening, in feet.
export function openingEnds(vertices, o) {
  const { len } = wallOf(vertices, o.seg);
  const at = openingAtFt(o, len);
  return { before: Math.max(0, at), after: Math.max(0, len - at - (o.w_ft || 0)), len };
}
// The row after a drag along its wall: `grab` is where along the opening the press landed, `step` rounds the offset (0 for none). It stays inside the wall.
export function slideOpening(vertices, o, pt, { grab = 0, step = 0 } = {}) {
  const { len } = wallOf(vertices, o.seg);
  let at = alongWallFt(vertices, o.seg, pt) - grab;
  if (step > 0) at = Math.round(at / step) * step;
  at = Math.max(0, Math.min(Math.max(0, len - (o.w_ft || 0)), at));
  return { ...o, at_ft: Math.round(at * 100) / 100 };
}
// The row after a typed change: a wider opening keeps its near edge unless that would run it off the wall.
export function patchOpening(vertices, o, patch) {
  const next = { ...o, ...patch };
  const { len } = wallOf(vertices, o.seg);
  next.w_ft = Math.min(next.w_ft > 0 ? next.w_ft : o.w_ft, len || next.w_ft);
  next.at_ft = Math.round(Math.max(0, Math.min(Math.max(0, len - next.w_ft), openingAtFt(next, len))) * 100) / 100;
  return next;
}
// The two door switches: hinge at the wall's first or second end, leaf opening into the room or out of it.
export const switchHinge = (o) => ({ ...o, hinge: o.hinge === 'b' ? 'a' : 'b' });
export const switchSwing = (o) => ({ ...o, swing: o.swing === 'out' ? 'in' : 'out' });
// What Set as Default keeps from a row; `fromDefault` lays those values under what a new row was given.
export function openingDefaultsOf(o) {
  const out = {};
  for (const k of OPENING_DEFAULT_KEYS) if (o[k] !== undefined && o[k] !== '') out[k] = o[k];
  return out;
}

// ---------- plan properties ----------
// The app's Floorplan Properties defaults, as read off its dialog.
export const PLAN_DEFAULTS = { ceiling_ft: 8, base_in: 3.5, casing_in: 3.5, door_h_ft: 80 / 12, int_wall_in: 4, ext_wall_in: 4 };
export const planValue = (props, key) => { const v = props && props[key]; return v === undefined || v === null || v === '' ? PLAN_DEFAULTS[key] : v; };
export const isPlanLocked = (props, key) => !!(props && Array.isArray(props.locks) && props.locks.includes(key));
export function togglePlanLock(props, key) {
  const locks = props && Array.isArray(props.locks) ? props.locks : [];
  return { ...props, locks: locks.includes(key) ? locks.filter((k) => k !== key) : [...locks, key] };
}
// Reset all: every room (and every door and opening where the value is theirs) takes this value. A locked row changes nothing. Exterior wall thickness has no per-room home yet.
export function resetAllRooms(markups, props, key) {
  if (isPlanLocked(props, key)) return markups;
  const v = planValue(props, key);
  return markups.map((m) => {
    if (!m.attrs || m.attrs.kind !== 'room') return m;
    const rows = Array.isArray(m.attrs.openings) ? m.attrs.openings : [];
    if (key === 'ceiling_ft') return { ...m, attrs: { ...m.attrs, ceiling_ft: v } };
    if (key === 'base_in') { const { wall_base: _gone, ...rest } = m.attrs; return { ...m, attrs: { ...rest, base_in: v } }; }
    if (key === 'int_wall_in') return { ...m, attrs: { ...m.attrs, wall_in: v } };
    if (key === 'casing_in') return { ...m, attrs: { ...m.attrs, openings: rows.map((o) => ({ ...o, casing_in: v })) } };
    if (key === 'door_h_ft') return { ...m, attrs: { ...m.attrs, openings: rows.map((o) => (o.kind === 'window' ? o : { ...o, h_ft: v })) } };
    return m;
  });
}
// The attributes a new room starts with from the plan's defaults.
export function newRoomAttrs(props) {
  return { ceiling_ft: planValue(props, 'ceiling_ft'), base_in: planValue(props, 'base_in'), wall_in: planValue(props, 'int_wall_in') };
}
// The base molding of one wall: its own value, else the room's, else the plan's.
export function wallBaseIn(attrs, seg, props) {
  const own = attrs && attrs.wall_base ? attrs.wall_base[seg] : undefined;
  if (own !== undefined && own !== null && own !== '') return Number(own);
  return attrs && attrs.base_in !== undefined && attrs.base_in !== '' ? Number(attrs.base_in) : planValue(props, 'base_in');
}

// ---------- background blueprint ----------
// A new blueprint lands centred on what the user is looking at, 40 ft wide, until the user sets its scale from a line of known length.
export const BLUEPRINT_START_W_FT = 40;
export function placeBlueprint(docId, naturalW, naturalH, center = [BLUEPRINT_START_W_FT / 2, BLUEPRINT_START_W_FT / 2]) {
  const aspect = naturalW > 0 && naturalH > 0 ? naturalH / naturalW : 1;
  const h = Math.round(BLUEPRINT_START_W_FT * aspect * 1000) / 1000;
  const r = (n) => Math.round(n * 1000) / 1000;
  return { doc_id: docId, x_ft: r(center[0] - BLUEPRINT_START_W_FT / 2), y_ft: r(center[1] - h / 2), w_ft: BLUEPRINT_START_W_FT, h_ft: h };
}
// Two points tapped on the image and the real length between them: the image grows or shrinks around the first point, so that point stays put.
export function scaleBlueprint(bp, a, b, realFt) {
  const drawn = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(drawn > 0) || !(realFt > 0)) return null;
  const k = realFt / drawn;
  const r = (n) => Math.round(n * 1000) / 1000;
  return { ...bp, x_ft: r(a[0] - (a[0] - bp.x_ft) * k), y_ft: r(a[1] - (a[1] - bp.y_ft) * k), w_ft: r(bp.w_ft * k), h_ft: r(bp.h_ft * k) };
}
