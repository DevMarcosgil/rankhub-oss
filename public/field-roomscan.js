// public/field-roomscan.js - a LiDAR room scan (Apple RoomPlan, from the RankHub iPhone app or a saved scan file) -> one floor-plan room row for
// the estimate Sketch. Pure: no DOM, no network. The Sketch then does what it does with any drawn room (quantities, lines, Recap, XML).
// Plan: docs/superpowers/specs/2026-11-14-cps-insurance-room-scan-plan.md (step 1).
//
// Input (meters, RoomPlan's world space: x right, y up, z toward the viewer; seen from above, z runs down the sheet like the Sketch's y):
//   { walls: [{ id, dims: [w, h, d], t: [16 numbers] }], doors: [...], windows: [...], openings: [...] }
// `t` is the surface's 4x4 transform, column-major (columns 0-3), as RoomPlan's simd_float4x4. Column 0 is the surface's own x axis (its width
// runs along it) and column 3 its centre. A door, window or opening also carries `parent` (the wall's id) when RoomPlan knew it.
// Apple's own CapturedRoom JSON (keys `dimensions`, `transform`, `parentIdentifier`, `identifier`) is read too.
// Output: { row, ceiling_ft, walls, warnings } or { error }. The row is in feet, top-left corner at 0,0, longest wall along x, inch-rounded.
// floorsFromScan reads a RoomPlan structure `{ rooms: [...] }` and keeps every closed room on one plan. Cabinets, toilets,
// tubs, sinks and appliances become blocks on their room (`attrs.blocks`, `attrs.fixtures`). Furniture is ignored.

export const M_TO_FT = 3.280839895;
const JOIN_M = 0.6; // two wall ends this close are one corner
const ON_WALL_M = 0.5; // an opening this far off a wall line belongs to another wall
const MAX_WALLS = 256; // bound the quadratic wall joining/intersection work on imported files
const MAX_OPENINGS = 1024;
const ROUNDING_M = 0.0254; // at most one inch of endpoint/height rounding, not an inferred location
const r2 = (n) => Math.round(n * 100) / 100;
const inch = (ft) => Math.round(ft * 12) / 12;
const r6 = (n) => Math.round(n * 1e6) / 1e6;

function num(v) { return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6 ? v : null; }
// Native UUIDs are strings; imported integer IDs are supported too. Never coerce
// objects supplied by a JSON file (they can override toString or alias a wall).
function identifier(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.length <= 256 ? v : null;
  return Number.isSafeInteger(v) ? String(v) : null;
}
function vec3(v) {
  if (Array.isArray(v) && v.length === 3) { const a = v.map(num); return a.every((x) => x != null) ? a : null; }
  if (v && typeof v === 'object') { const a = [num(v.x), num(v.y), num(v.z)]; return a.every((x) => x != null) ? a : null; }
  return null;
}
// A flat 16 (column-major) or 4 columns of 4.
function mat4(v) {
  if (!Array.isArray(v)) return null;
  const flat = v.length === 4 && v.every((c) => Array.isArray(c) && c.length === 4) ? v.flat() : v;
  if (flat.length !== 16) return null;
  const a = flat.map(num);
  if (!a.every((x) => x != null)) return null;
  // RoomPlan supplies a rigid affine transform, not scale/shear or perspective.
  if ([a[3], a[7], a[11], a[15] - 1].some((x) => Math.abs(x) > 0.001)) return null;
  const axes = [a.slice(0, 3), a.slice(4, 7), a.slice(8, 11)];
  if (axes.some((axis) => Math.abs(Math.hypot(...axis) - 1) > 0.01)) return null;
  for (let i = 0; i < 3; i++) for (let j = i + 1; j < 3; j++) {
    if (Math.abs(axes[i].reduce((sum, x, k) => sum + x * axes[j][k], 0)) > 0.01) return null;
  }
  return a;
}
function surface(s) {
  if (!s || typeof s !== 'object') return null;
  const dims = vec3(s.dims ?? s.dimensions);
  const t = mat4(s.t ?? s.transform);
  const id = identifier(s.id ?? s.identifier);
  const parent = identifier(s.parent ?? s.parentIdentifier);
  if (!dims || !t || id == null || parent == null || dims[0] <= 0 || dims[1] <= 0 || dims[2] < 0) return null;
  const ux = t[0]; const uz = t[2]; const ul = Math.hypot(ux, uz);
  if (!(ul > 1e-6) || Math.abs(t[1]) > 0.05 || Math.abs(t[5] - 1) > 0.05) return null;
  return { id, parent: parent || null, w: dims[0], h: dims[1], cx: t[12], cy: t[13], cz: t[14], ux: ux / ul, uz: uz / ul, open: !!s.open };
}
const ends = (w) => [[w.cx - (w.ux * w.w) / 2, w.cz - (w.uz * w.w) / 2], [w.cx + (w.ux * w.w) / 2, w.cz + (w.uz * w.w) / 2]];
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

// Walls end to end, each flipped so it runs on from the last. Null when the walls do not close into one loop.
function loopOf(walls) {
  const left = walls.map((w) => ({ w, e: ends(w) }));
  const first = left.shift();
  const out = [{ w: first.w, a: first.e[0], b: first.e[1] }];
  while (left.length) {
    const end = out[out.length - 1].b;
    let best = -1; let flip = false; let bestD = Infinity;
    left.forEach((x, i) => {
      const d0 = dist(end, x.e[0]); const d1 = dist(end, x.e[1]);
      if (d0 < bestD) { bestD = d0; best = i; flip = false; }
      if (d1 < bestD) { bestD = d1; best = i; flip = true; }
    });
    if (bestD > JOIN_M) return null;
    const [x] = left.splice(best, 1);
    out.push(flip ? { w: x.w, a: x.e[1], b: x.e[0] } : { w: x.w, a: x.e[0], b: x.e[1] });
  }
  if (out.length < 3 || dist(out[out.length - 1].b, out[0].a) > JOIN_M) return null;
  return out;
}
// The corner where wall p (ending) meets wall q (starting): where their lines cross, or halfway between the two ends when they are near
// parallel or the crossing is far from both ends (a scan glitch).
function corner(p, q) {
  const d1 = [p.b[0] - p.a[0], p.b[1] - p.a[1]]; const d2 = [q.b[0] - q.a[0], q.b[1] - q.a[1]];
  const den = d1[0] * d2[1] - d1[1] * d2[0];
  const mid = [(p.b[0] + q.a[0]) / 2, (p.b[1] + q.a[1]) / 2];
  if (Math.abs(den) < 0.05 * Math.hypot(...d1) * Math.hypot(...d2)) return mid;
  const s = ((q.a[0] - p.a[0]) * d2[1] - (q.a[1] - p.a[1]) * d2[0]) / den;
  const x = [p.a[0] + s * d1[0], p.a[1] + s * d1[1]];
  return dist(x, mid) > 1 ? mid : x;
}
// Distance along segment a->b of point pt, and how far off the line it sits.
function onSeg(a, b, pt) {
  const len = dist(a, b); if (!len) return { along: 0, off: Infinity, len };
  const ux = (b[0] - a[0]) / len; const uy = (b[1] - a[1]) / len;
  return { along: (pt[0] - a[0]) * ux + (pt[1] - a[1]) * uy, off: Math.abs((pt[0] - a[0]) * uy - (pt[1] - a[1]) * ux), len };
}

// A closed walk can still cross itself or collapse when rounded to Sketch inches.
export function simpleOutline(points) {
  const cross = (a, b, p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const between = (a, b, p) => Math.abs(cross(a, b, p)) < 1e-8 && p.every((n, k) => n >= Math.min(a[k], b[k]) - 1e-8 && n <= Math.max(a[k], b[k]) + 1e-8);
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]; const b = points[(i + 1) % points.length];
    if (dist(a, b) < 1e-6) return false;
    area += a[0] * b[1] - b[0] * a[1];
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      const c = points[j]; const d = points[(j + 1) % points.length];
      if ((cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) ||
          between(a, b, c) || between(a, b, d) || between(c, d, a) || between(c, d, b)) return false;
    }
  }
  return Math.abs(area) > 1e-6;
}

// Countable fixtures only. Furniture (bed, sofa, chair, table, television) is ignored.
export const FIXTURE_KIND = {
  storage: 'cabinet', toilet: 'toilet', bathtub: 'tub', sink: 'sink',
  refrigerator: 'appliance', stove: 'appliance', oven: 'appliance', dishwasher: 'appliance', washerDryer: 'appliance',
};
const FIXTURE_NAME = {
  storage: 'Cabinet', toilet: 'Toilet', bathtub: 'Bathtub', sink: 'Sink',
  refrigerator: 'Refrigerator', stove: 'Stove', oven: 'Oven', dishwasher: 'Dishwasher', washerDryer: 'Washer and dryer',
};
const MAX_ROOMS = 24;
const MAX_OBJECTS = 256;

function categoryName(raw) {
  const c = raw?.category ?? raw?.categoryName;
  if (typeof c === 'string') return c.length <= 40 ? c : '';
  if (c && typeof c === 'object' && !Array.isArray(c)) {
    const keys = Object.keys(c);
    if (keys.length === 1 && keys[0].length <= 40) return keys[0];
  }
  return '';
}
function inside(pt, v) {
  let hit = false;
  for (let i = 0; i < v.length; i++) {
    const p = v[i]; const q = v[(i + 1) % v.length];
    if ((p[1] > pt[1]) !== (q[1] > pt[1]) && pt[0] < ((q[0] - p[0]) * (pt[1] - p[1])) / (q[1] - p[1]) + p[0]) hit = !hit;
  }
  return hit;
}
function frameFor(cornerSets) {
  let longest = 0; let ang = 0;
  for (const pts of cornerSets) pts.forEach((p, i) => {
    const q = pts[(i + 1) % pts.length];
    const L = dist(p, q);
    if (L > longest) { longest = L; ang = Math.atan2(q[1] - p[1], q[0] - p[0]); }
  });
  const c = Math.cos(-ang); const s = Math.sin(-ang);
  const rot = (p) => [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
  let minX = Infinity; let minY = Infinity;
  for (const pts of cornerSets) for (const p of pts) {
    const r = rot(p);
    if (r[0] < minX) minX = r[0];
    if (r[1] < minY) minY = r[1];
  }
  return { c, s, minX, minY };
}
// A fixture box, or null when this object is furniture or not a box. { skip: true } when it claimed to be a fixture but cannot be placed.
function fixtureOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const category = categoryName(raw);
  const kind = FIXTURE_KIND[category];
  if (!kind) return null;
  const s = surface(raw);
  const dims = vec3(raw.dims ?? raw.dimensions);
  const t = mat4(raw.t ?? raw.transform);
  if (!s || !dims || !t || !(dims[2] > 0.05)) return { skip: true };
  const dl = Math.hypot(t[8], t[10]);
  if (!(dl > 1e-6)) return { skip: true };
  return { kind, name: FIXTURE_NAME[category], w: s.w, h: s.h, d: dims[2], cx: s.cx, cy: s.cy, cz: s.cz, ux: s.ux, uz: s.uz, dx: t[8] / dl, dz: t[10] / dl };
}
function blocksFor(scan, { id, place, vertices, floorY }) {
  const raw = Array.isArray(scan.objects) ? scan.objects : [];
  const blocks = []; let skipped = 0;
  for (const item of raw) {
    if (blocks.length + skipped >= MAX_OBJECTS) { skipped += 1; continue; }
    const o = fixtureOf(item);
    if (!o) continue;
    if (o.skip) { skipped += 1; continue; }
    const hw = o.w / 2; const hd = o.d / 2;
    const world = [[1, 1], [1, -1], [-1, -1], [-1, 1]].map(([sx, sz]) => place(o.cx + o.ux * hw * sx + o.dx * hd * sz, o.cz + o.uz * hw * sx + o.dz * hd * sz));
    const centre = place(o.cx, o.cz);
    if (!inside(centre, vertices) && !world.some((p) => inside(p, vertices))) { skipped += 1; continue; }
    const h = inch(o.h * M_TO_FT);
    if (!(h > 0)) { skipped += 1; continue; }
    blocks.push({
      id: `${id}-${o.kind}-${blocks.length + 1}`,
      fixture: o.kind,
      name: o.name,
      h_ft: r2(h),
      from_floor_ft: r2(Math.max(0, inch((o.cy - o.h / 2 - floorY) * M_TO_FT))),
      lf_ft: o.kind === 'cabinet' ? r2(inch(o.w * M_TO_FT)) : undefined,
      pts: world.map((p) => [r6(p[0]), r6(p[1])]),
    });
  }
  return { blocks, skipped };
}
function summarize(blocks) {
  const order = ['cabinet', 'toilet', 'tub', 'sink', 'appliance'];
  return order.map((fixture) => {
    const rows = blocks.filter((b) => b.fixture === fixture);
    if (!rows.length) return null;
    const row = { fixture, name: rows[0].name, count: rows.length };
    if (fixture === 'cabinet') row.lf_ft = r2(rows.reduce((n, b) => n + (b.lf_ft || 0), 0));
    return row;
  }).filter(Boolean);
}

function roomCore(scan, { id = 'scan', name = 'Scanned room', frame = null } = {}) {

  if (!scan || typeof scan !== 'object' || Array.isArray(scan)) return { error: 'That is not a room scan.' };
  if (scan.units != null && !['m', 'meters'].includes(scan.units)) return { error: 'Room scan measurements must be in meters.' };
  if (!Array.isArray(scan.walls) || scan.walls.length > MAX_WALLS ||
      ['doors', 'windows', 'openings'].some((key) => scan[key] != null && !Array.isArray(scan[key])) ||
      ['doors', 'windows', 'openings'].reduce((n, key) => n + (scan[key]?.length || 0), 0) > MAX_OPENINGS) {
    return { error: 'Invalid or oversized room scan. Import one room with at most 256 walls and 1024 openings.' };
  }
  const walls = scan.walls.map(surface);
  if (walls.some((w) => !w)) return { error: 'A scanned wall has an invalid identifier, dimensions, or nonvertical transform. Check the scan or draw the room by hand.' };
  const ids = walls.map((w) => w.id).filter(Boolean);
  if (new Set(ids).size !== ids.length) return { error: 'Scanned wall identifiers must be unique.' };
  if (walls.length < 3) return { error: `The scan has ${walls.length} wall${walls.length === 1 ? '' : 's'}; a room needs at least 3. Scan again and walk the whole room.` };
  const loop = loopOf(walls);
  if (!loop) return { error: 'The scanned walls do not close into one room. Scan again and finish where you started, or draw the room by hand.' };
  const warnings = [];
  // Vertex i is where wall i starts, so segment i is wall i.
  let pts = loop.map((s, i) => corner(loop[(i + loop.length - 1) % loop.length], s));
  // One room turns so its longest wall runs along x. A floor passes one frame so every room keeps its place.
  const frameNow = frame || frameFor([pts]);
  const c = frameNow.c; const s = frameNow.s;
  const rot = (p) => [p[0] * c - p[1] * s, p[0] * s + p[1] * c];
  pts = pts.map(rot);
  const minX = frame ? frame.minX : Math.min(...pts.map((p) => p[0])); const minY = frame ? frame.minY : Math.min(...pts.map((p) => p[1]));
  const ft = (p) => [r6(inch((p[0] - minX) * M_TO_FT)), r6(inch((p[1] - minY) * M_TO_FT))];
  const vertices = pts.map(ft);
  if (!simpleOutline(vertices)) return { error: 'The scanned outline crosses itself or collapses at inch precision. Check the scan or draw the room by hand.' };
  const place = (x, z) => ft(rot([x, z]));

  // Height: the median wall height; the floor sits at the lowest wall bottom.
  const hs = walls.map((w) => w.h).filter((h) => h > 0).sort((a, b) => a - b);
  const ceiling_ft = r2(inch(hs[Math.floor(hs.length / 2)] * M_TO_FT));
  if (!(ceiling_ft > 0)) return { error: 'The scanned wall height is too small at inch precision.' };
  const floorY = Math.min(...walls.map((w) => w.cy - w.h / 2));
  if (hs.length && hs[hs.length - 1] - hs[0] > 0.3) warnings.push('Wall heights differ by more than 1 ft; the room uses the middle height. Check the ceiling.');

  const segOfWall = new Map(loop.map((x, i) => [x.w.id, i]).filter(([wallId]) => wallId));
  const openings = [];
  let skipped = 0;
  for (const [key, kind] of [['doors', 'door'], ['windows', 'window'], ['openings', 'opening']]) {
    for (const raw of Array.isArray(scan[key]) ? scan[key] : []) {
      const o = surface(raw);
      if (!o) { skipped += 1; continue; }
      const centre = place(o.cx, o.cz);
      let seg = o.parent != null && segOfWall.has(o.parent) ? segOfWall.get(o.parent) : -1;
      if (seg < 0) {
        let bestOff = Infinity;
        vertices.forEach((a, i) => { const g = onSeg(a, vertices[(i + 1) % vertices.length], centre); if (g.along >= 0 && g.along <= g.len && g.off < bestOff) { bestOff = g.off; seg = i; } });
        if (bestOff > ON_WALL_M * M_TO_FT) seg = -1;
      }
      if (seg < 0) { skipped += 1; continue; }
      const g = onSeg(vertices[seg], vertices[(seg + 1) % vertices.length], centre);
      const w = inch(o.w * M_TO_FT); const h = inch(o.h * M_TO_FT);
      const wall = loop[seg].w;
      const rounding = ROUNDING_M * M_TO_FT;
      if (!(w > 0 && h > 0) || g.off > ON_WALL_M * M_TO_FT ||
          w > g.len + rounding || g.along - w / 2 < -rounding || g.along + w / 2 > g.len + rounding ||
          Math.abs(o.ux * wall.ux + o.uz * wall.uz) < Math.cos(Math.PI / 12) ||
          o.cy - o.h / 2 < wall.cy - wall.h / 2 - ROUNDING_M ||
          o.cy + o.h / 2 > wall.cy + wall.h / 2 + ROUNDING_M) { skipped += 1; continue; }
      const at = Math.max(0, Math.min(Math.max(0, g.len - w), g.along - w / 2));
      const row = { id: `${id}-${kind}-${openings.length + 1}`, seg, kind, w_ft: r2(w), h_ft: r2(h), at_ft: r2(at), count: 1 };
      if (kind === 'window') row.from_floor_ft = r2(Math.max(0, inch((o.cy - o.h / 2 - floorY) * M_TO_FT)));
      openings.push(row);
    }
  }
  if (skipped) warnings.push(`${skipped} door${skipped === 1 ? '' : 's'} or window${skipped === 1 ? '' : 's'} could not be placed on a wall; add ${skipped === 1 ? 'it' : 'them'} by hand.`);

  const attrs = { kind: 'room', name, ceiling_ft, ceiling_type: 'flat', openings, source: 'scan' };
  const placed = blocksFor(scan, { id, place, vertices, floorY });
  if (placed.blocks.length) {
    attrs.blocks = placed.blocks;
    attrs.fixtures = summarize(placed.blocks);
  }
  if (placed.skipped) warnings.push(`${placed.skipped} fixture${placed.skipped === 1 ? '' : 's'} could not be placed in this room; add ${placed.skipped === 1 ? 'it' : 'them'} by hand.`);
  const row = { id, type: 'area', vertices_pt: vertices, appearance: { closed: true, seg_tags: vertices.map(() => null), attrs } };
  return { row, ceiling_ft, walls: vertices.length, warnings };
}

export function roomFromScan(scan, opts = {}) {
  return roomCore(scan, opts);
}

function roomLabel(raw, index, total) {
  const sections = Array.isArray(raw?.sections) ? raw.sections : [];
  for (const section of sections) {
    const label = section?.label;
    const text = typeof label === 'string' ? label : (label && typeof label === 'object' && !Array.isArray(label) ? Object.keys(label)[0] : '');
    if (typeof text === 'string' && /^[A-Za-z][A-Za-z0-9 .'-]{0,40}$/.test(text)) {
      return text.replace(/\b\w/g, (ch) => ch.toUpperCase());
    }
  }
  if (typeof raw?.name === 'string') {
    const name = raw.name.trim();
    if (name && name.length <= 80 && !/[\u0000-\u001f]/.test(name)) return name;
  }
  return total === 1 ? 'Scanned room' : `Scanned room ${index + 1}`;
}

// One RoomPlan structure: every closed room on one plan, in the scan's own layout. A file with no `rooms` list is one room.
export function floorsFromScan(scan, { id = 'floor' } = {}) {
  if (!scan || typeof scan !== 'object' || Array.isArray(scan)) return { error: 'That is not a room scan.' };
  if (!Array.isArray(scan.rooms)) return roomFromScan(scan, { id, name: roomLabel(scan, 0, 1) });
  if (!scan.rooms.length || scan.rooms.length > MAX_ROOMS) return { error: `A floor scan needs 1 to ${MAX_ROOMS} rooms.` };
  if (scan.units != null && !['m', 'meters'].includes(scan.units)) return { error: 'Room scan measurements must be in meters.' };
  const prepared = [];
  const warnings = [];
  scan.rooms.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { warnings.push(`Room ${index + 1} was not a scan and was left out.`); return; }
    const core = roomCore(raw, { id: `${id}-r${index + 1}`, name: 'measure' });
    if (core.error) { warnings.push(`Room ${index + 1}: ${core.error}`); return; }
    prepared.push({ raw, index });
  });
  if (!prepared.length) return { error: warnings[0] || 'None of the scanned rooms closed.' };
  // Corners are recovered by scanning each room in its own frame only to learn the world outline.
  const outlines = prepared.map(({ raw }) => {
    const walls = raw.walls.map(surface);
    const loop = loopOf(walls);
    return loop.map((s, i) => corner(loop[(i + loop.length - 1) % loop.length], s));
  });
  const frame = frameFor(outlines);
  const used = new Set();
  const rooms = prepared.map(({ raw, index }) => {
    let name = roomLabel(raw, index, prepared.length);
    if (used.has(name)) {
      let n = 2;
      while (used.has(`${name} ${n}`)) n += 1;
      name = `${name} ${n}`;
    }
    used.add(name);
    const one = roomCore({ ...raw, units: raw.units ?? scan.units }, { id: `${id}-r${index + 1}`, name, frame });
    if (one.warnings?.length) warnings.push(...one.warnings.map((w) => `${name}: ${w}`));
    return one;
  }).filter((one) => !one.error);
  if (!rooms.length) return { error: 'None of the scanned rooms closed.' };
  return { rooms, warnings };
}

