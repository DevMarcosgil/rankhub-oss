// src/field/roof-auto.js — the automatic roof measure (plan docs/superpowers/plans/2026-10-30-measure-auto.md). Pure functions,
// no DB, no network: a point cloud [x, y, z, class] in a planar ft frame (EPSG:3089 from the KyFromAbove COPC tiles) and a pin
// [x, y] in the same frame go in; facet rings, a pitch per facet and edge types come out. Steps: ground model (class 2) →
// building mask (points ≥ minHeightFt above ground, the component under or nearest the pin) → sequential RANSAC planes with
// neighbourhood sampling, refined and merged → a label per cell → boundary tracing on the cell lattice with shared arcs
// simplified once (so two facets' common edge has identical endpoints and deriveEdges merges it) → outer edges moved to the
// facet's outermost points plus half the point spacing (the raster boundary alone is biased inward) → pitch/azimuth from a
// least-squares plane per facet → edge types from the planes (ridge/hip/valley/step/wall/transition inside, eave/rake outside).
// Everything a facet or edge carries is recomputed again by src/field/measure.js (facetsOf, recompute) before it is stored.
import { PITCH_MIN, PITCH_MAX } from './geometry.js';

// Production calibration (job field/measure-auto and scripts/measure-auto-bench.mjs), measured on the GAF benchmarks on
// 2026-10-30: on real returns the first point beyond the eave sits in the overhang's shadow, so the midpoint rule lands about
// half a foot outside GAF's roof edge (B1 +5.6 %, B3 +2.9 %, B4 +2.4 % at 0 ft). The synthetic fixtures have no shadow and
// are measured at 0 (docs/measure/auto-bench-2026-10-30.md).
export const AUTO_CALIBRATION = { edgeOffsetFt: -0.5 };
export const AUTO_DEFAULTS = {
  cellFt: 2,              // label raster cell; ~the point spacing of the KY tiles (2–3 pts/m² ≈ 2.2 ft)
  groundCellFt: 10,       // ground model cell (min class-2 z per cell, nearest fill)
  minHeightFt: 7, roughFt: 1.0, outerSimplify: 2.0, notchFill: 2,         // a point this far above ground is a roof candidate
  searchFt: 30,           // the pin may be this far from the nearest building
  planeThresholdFt: 0.4,  // RANSAC inlier distance (KY QL2 vertical accuracy ≈ 0.3 ft RMSE)
  minFacetSqft: 40,       // smaller planar patches are dropped
  minInliers: 20,
  simplifyFt: null,       // Douglas-Peucker tolerance per arc; null = 1.3 × cellFt so one-cell stair-steps straighten
  edgeOffsetFt: 0,        // extra outward move of every outer edge after the point-based refinement (calibration knob)
  edgeRefine: true,       // move each outer edge to its facet's outermost points + half the point spacing
  maxFacets: 60,
  iterations: 300,
  sampleRadiusFt: 6,      // the three RANSAC sample points lie within this distance of each other
  levelFt: 1.0,           // |Δz| along an edge at or under max(levelFt, levelPct × length) = a level edge (eave, ridge, wall)
  levelPct: 0.04,
  jumpFt: 2.5,            // two planes this far apart at a shared edge = a wall / step flashing line, not a ridge
  mergeSlope: 0.06,       // planes whose gradients differ under this (≈ 0.7/12) and meet within mergeFt are one plane
  mergeFt: 0.6,
  seed: 1,
};

const key = (i, j) => `${i},${j}`;
const unkey = k => k.split(',').map(Number);
const N8 = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]];
const N4 = [[0, -1], [-1, 0], [1, 0], [0, 1]];
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const round2 = n => Math.round(n * 100) / 100;
const opt = o => ({ ...AUTO_DEFAULTS, ...o, simplifyFt: o?.simplifyFt ?? AUTO_DEFAULTS.simplifyFt ?? null });
const simplifyOf = o => (o.simplifyFt == null ? 1.3 * o.cellFt : o.simplifyFt);

// ---------- ground ----------
// Class-2 points binned at cellFt, min z per cell; empty cells take the value of the nearest filled cell (multi-source BFS).
export function groundModel(points, cellFt = AUTO_DEFAULTS.groundCellFt) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, n = 0;
  for (const p of points) if (p[3] === 2) { n++; x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]); }
  if (!n) return null;
  const W = Math.floor((x1 - x0) / cellFt) + 1, H = Math.floor((y1 - y0) / cellFt) + 1;
  const z = new Float64Array(W * H).fill(NaN);
  for (const p of points) if (p[3] === 2) { const i = Math.floor((p[0] - x0) / cellFt), j = Math.floor((p[1] - y0) / cellFt), k = j * W + i; if (!(z[k] <= p[2])) z[k] = p[2]; }
  const queue = []; for (let k = 0; k < z.length; k++) if (!Number.isNaN(z[k])) queue.push(k);
  for (let q = 0; q < queue.length; q++) {
    const k = queue[q], i = k % W, j = (k - i) / W;
    for (const [di, dj] of N4) { const ii = i + di, jj = j + dj; if (ii < 0 || jj < 0 || ii >= W || jj >= H) continue; const kk = jj * W + ii; if (Number.isNaN(z[kk])) { z[kk] = z[k]; queue.push(kk); } }
  }
  const clampI = (v, max) => Math.max(0, Math.min(max - 1, v));
  return { cellFt, origin: [x0, y0], W, H, z, zAt(x, y) { return z[clampI(Math.floor((y - y0) / cellFt), H) * W + clampI(Math.floor((x - x0) / cellFt), W)]; } };
}

// ---------- building mask ----------
// Cells (cellFt) holding points ≥ minHeightFt above ground; a 3×3 closing fills a hole with ≥ 5 occupied neighbours; the
// 8-connected component holding the pin's cell wins, else the nearest one whose cell centre is within searchFt of the pin.
export function buildingCells(points, ground, pin, opts = {}) {
  const o = opt(opts); const cell = o.cellFt;
  if (!ground) return { reason: 'no_ground', cells: new Map() };
  let x0 = Infinity, y0 = Infinity;
  for (const p of points) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); }
  x0 = Math.floor(x0 / cell) * cell; y0 = Math.floor(y0 / cell) * cell;
  const occ = new Map();
  points.forEach((p, idx) => {
    if (p[3] === 2 || p[3] === 7 || p[3] === 9 || p[3] === 18) return;
    if (p[2] - ground.zAt(p[0], p[1]) < o.minHeightFt) return;
    const i = Math.floor((p[0] - x0) / cell), j = Math.floor((p[1] - y0) / cell), k = key(i, j);
    let c = occ.get(k); if (!c) { c = { i, j, x: x0 + (i + 0.5) * cell, y: y0 + (j + 0.5) * cell, idx: [] }; occ.set(k, c); }
    c.idx.push(idx);
  });
  // Smoothness: a cell whose 3 × 3 window (≥ 4 points) fits a plane with rms over roughFt is vegetation. A canopy scatters
  // returns many feet apart in height; a roof sits on a plane within tenths, and even a 12/12 ridge fold inside the window
  // stays under 0.9 ft rms. Rough cells leave the mask before closing, so a tree over the eave neither bridges the house to a
  // neighbour nor becomes a fake facet.
  const rough = new Map(); // cells the filter drops, with their points: a plane found later may grow back through them
  if (o.roughFt > 0) {
    const smooth = new Map(); const sparse = [];
    for (const [k, c] of occ) {
      const win = []; for (const [di, dj] of [[0, 0], ...N8]) { const n = occ.get(key(c.i + di, c.j + dj)); if (n) for (const idx of n.idx) win.push(points[idx]); }
      if (win.length < 4) { sparse.push(k); continue; } // a 3-point plane proves nothing: judged against a neighbour below
      const m = lsqPlane(win); if (!m) continue;
      let ss = 0; for (const p of win) ss += resid(p, m) ** 2;
      if (Math.sqrt(ss / win.length) <= o.roughFt) smooth.set(k, m);
    }
    // A sparse cell (a roof corner at low density, or a canopy edge) stays only when every one of its points lies on a
    // smooth neighbour's plane; a canopy point at a random height does not.
    for (const k of sparse) {
      const c = occ.get(k); let ok = false;
      for (const [di, dj] of N8) { const m = smooth.get(key(c.i + di, c.j + dj)); if (m && c.idx.every(idx => Math.abs(resid(points[idx], m)) <= 3 * o.planeThresholdFt)) { ok = true; break; } }
      if (ok) smooth.set(k, null);
    }
    for (const k of [...occ.keys()]) if (!smooth.has(k)) { rough.set(k, occ.get(k)); occ.delete(k); }
  }
  // Morphological closing (dilate k, erode k; k = ceil(point spacing / cell)): fills the dents and holes that jittered
  // points leave on a grid finer than their spacing, without growing the outer envelope.
  let nPts = 0; for (const c of occ.values()) nPts += c.idx.length;
  const spacing = nPts ? Math.sqrt((occ.size * cell * cell) / nPts) : cell;
  const k = Math.max(1, Math.min(3, Math.ceil(spacing / cell)));
  let mask = new Set(occ.keys());
  for (let r = 0; r < k; r++) { const next = new Set(mask); for (const kk of mask) { const [i, j] = unkey(kk); for (const [di, dj] of N8) next.add(key(i + di, j + dj)); } mask = next; }
  for (let r = 0; r < k; r++) { const next = new Set(); for (const kk of mask) { const [i, j] = unkey(kk); if (N8.every(([di, dj]) => mask.has(key(i + di, j + dj)))) next.add(kk); } mask = next; }
  for (const kk of mask) if (!occ.has(kk)) { const [i, j] = unkey(kk); occ.set(kk, { i, j, x: x0 + (i + 0.5) * cell, y: y0 + (j + 0.5) * cell, idx: [] }); }
  for (const kk of [...occ.keys()]) if (!mask.has(kk)) occ.delete(kk);
  squareCorners(occ, [x0, y0], cell, 0);
  const comp = new Map(); const comps = [];
  for (const [k0, c0] of occ) {
    if (comp.has(k0)) continue;
    const id = comps.length; const members = [c0]; comp.set(k0, id);
    for (let q = 0; q < members.length; q++) { const c = members[q]; for (const [di, dj] of N8) { const k = key(c.i + di, c.j + dj); if (occ.has(k) && !comp.has(k)) { comp.set(k, id); members.push(occ.get(k)); } } }
    comps.push(members);
  }
  if (!comps.length) return { reason: 'no_building', cells: new Map() };
  const pi = Math.floor((pin[0] - x0) / cell), pj = Math.floor((pin[1] - y0) / cell);
  let chosen = comp.has(key(pi, pj)) ? comp.get(key(pi, pj)) : -1;
  if (chosen < 0) {
    let best = Infinity;
    comps.forEach((members, id) => { for (const c of members) { const d = Math.hypot(c.x - pin[0], c.y - pin[1]); if (d < best) { best = d; chosen = id; } } });
    if (best > o.searchFt) return { reason: 'no_building', cells: new Map(), nearest_ft: round2(best) };
  }
  const cells = new Map(); for (const c of comps[chosen]) cells.set(key(c.i, c.j), c);
  // Closing of the chosen component alone (notchFill cells): fills the notches a rough or sparse patch (a branch over the
  // eave, thinning returns at a gutter) cuts into the outline, and cannot bridge to another structure because only this
  // component is dilated. Filled cells carry no points; the labelling takes them from their neighbours.
  closeCells(cells, [x0, y0], cell, Math.max(0, Math.round(o.notchFill)));
  return { cells, origin: [x0, y0], cellFt: cell, components: comps.length, spacing: round2(spacing), rough };
}

// Morphological closing of one cell set by k cells (dilate k, erode k) in place; a filled cell carries no points.
function closeCells(cells, [x0, y0], cell, k) {
  if (k <= 0) return;
  let m = new Set(cells.keys());
  for (let r = 0; r < k; r++) { const next = new Set(m); for (const kk of m) { const [i, j] = unkey(kk); for (const [di, dj] of N8) next.add(key(i + di, j + dj)); } m = next; }
  for (let r = 0; r < k; r++) { const next = new Set(); for (const kk of m) { const [i, j] = unkey(kk); if (N8.every(([di, dj]) => m.has(key(i + di, j + dj)))) next.add(kk); } m = next; }
  for (const kk of m) if (!cells.has(kk)) { const [i, j] = unkey(kk); cells.set(kk, { i, j, x: x0 + (i + 0.5) * cell, y: y0 + (j + 0.5) * cell, idx: [] }); }
}

// ---------- planes ----------
function lsqPlane(pts) {
  const n = pts.length; if (n < 3) return null;
  let mx = 0, my = 0, mz = 0;
  for (const [x, y, z] of pts) { mx += x; my += y; mz += z; }
  mx /= n; my /= n; mz /= n;
  let sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0;
  for (const [x, y, z] of pts) { const dx = x - mx, dy = y - my, dz = z - mz; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; sxz += dx * dz; syz += dy * dz; }
  const det = sxx * syy - sxy * sxy;
  if (!(det > 1e-12 * Math.max(1, sxx * syy))) return null;
  const a = (sxz * syy - syz * sxy) / det, b = (syz * sxx - sxz * sxy) / det;
  return { a, b, c: mz - a * mx - b * my };
}
const resid = (p, m) => p[2] - (m.a * p[0] + m.b * p[1] + m.c);
const zAt = (m, x, y) => m.a * x + m.b * y + m.c;
export function fromGradient(a, b) {
  const slope = Math.hypot(a, b), slope12 = 12 * slope;
  const pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(slope12)));
  const azimuth_deg = slope12 < 0.5 ? null : (Math.round((((Math.atan2(-a, -b) * 180) / Math.PI + 360) % 360) * 10) / 10) % 360;
  return { pitch, slope12: Math.round(slope12 * 100) / 100, azimuth_deg };
}
function largestCluster(cellKeys, cellPts) {
  const set = new Set(cellKeys); const seen = new Set(); let best = null;
  for (const k0 of set) {
    if (seen.has(k0)) continue;
    const members = [k0]; seen.add(k0); let pts = 0;
    for (let q = 0; q < members.length; q++) {
      const [i, j] = unkey(members[q]); pts += (cellPts.get(members[q]) || []).length;
      for (let di = -2; di <= 2; di++) for (let dj = -2; dj <= 2; dj++) { const k = key(i + di, j + dj); if (set.has(k) && !seen.has(k)) { seen.add(k); members.push(k); } }
    }
    if (!best || pts > best.pts) best = { keys: members, pts };
  }
  return best;
}
// Sequential RANSAC over the building's points. The best 3-point plane (three points sampled within sampleRadiusFt of each
// other) is refit twice on its inliers; the largest cell cluster (cells within two cells of each other) of the final inliers is the facet; its points are
// removed and the search repeats. Stops after three consecutive candidates below minInliers / minFacetSqft or at maxFacets.
// Planes with the same gradient that meet within mergeFt are merged (one roof plane found twice is one facet, not two).
export function segmentPlanes(points, building, opts = {}) {
  const o = opt(opts); const cell = building.cellFt; const [x0, y0] = building.origin;
  const cellOf = idx => key(Math.floor((points[idx][0] - x0) / cell), Math.floor((points[idx][1] - y0) / cell));
  let remaining = []; for (const c of building.cells.values()) remaining.push(...c.idx);
  const total = remaining.length;
  const rand = rng(o.seed); let planes = []; let failures = 0; const trace = [];
  const rad = Math.ceil(o.sampleRadiusFt / cell);
  while (remaining.length >= o.minInliers && planes.length < o.maxFacets && failures < 3) {
    const byCell = new Map(); for (const idx of remaining) { const k = cellOf(idx); let l = byCell.get(k); if (!l) { l = []; byCell.set(k, l); } l.push(idx); }
    let best = null;
    for (let it = 0; it < o.iterations; it++) {
      const p0 = remaining[Math.floor(rand() * remaining.length)];
      const [ci, cj] = unkey(cellOf(p0)); const pool = [];
      for (let di = -rad; di <= rad; di++) for (let dj = -rad; dj <= rad; dj++) { const l = byCell.get(key(ci + di, cj + dj)); if (l) for (const idx of l) if (idx !== p0 && Math.hypot(points[idx][0] - points[p0][0], points[idx][1] - points[p0][1]) <= o.sampleRadiusFt) pool.push(idx); }
      if (pool.length < 2) continue;
      const p1 = pool[Math.floor(rand() * pool.length)]; const p2 = pool[Math.floor(rand() * pool.length)];
      if (p2 === p1) continue;
      const p = points[p0], q = points[p1], r = points[p2];
      const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const len = Math.hypot(nx, ny, nz);
      if (len < 1e-9 || Math.abs(nz / len) < 0.45) continue; // degenerate or steeper than ~24/12: a wall or a tree edge
      const m = { a: -nx / nz, b: -ny / nz, c: p[2] + (nx * p[0] + ny * p[1]) / nz };
      let count = 0; for (const idx of remaining) if (Math.abs(resid(points[idx], m)) <= o.planeThresholdFt) count++;
      if (!best || count > best.count) best = { m, count };
    }
    if (!best || best.count < o.minInliers) { trace.push({ remaining: remaining.length, best: best ? best.count : 0, stop: 'below_min_inliers' }); break; }
    let m = best.m, inl = [];
    for (let r = 0; r < 3; r++) { inl = remaining.filter(idx => Math.abs(resid(points[idx], m)) <= o.planeThresholdFt); if (inl.length < 3) break; m = lsqPlane(inl.map(i => points[i])) || m; }
    const cellPts = new Map(); for (const idx of inl) { const k = cellOf(idx); let l = cellPts.get(k); if (!l) { l = []; cellPts.set(k, l); } l.push(idx); }
    const cluster = largestCluster([...cellPts.keys()], cellPts);
    trace.push({ remaining: remaining.length, best: best.count, inliers: inl.length, cluster: cluster ? cluster.pts : 0, cells: cluster ? cluster.keys.length : 0 });
    if (!cluster || cluster.pts < o.minInliers || cluster.keys.length * cell * cell < o.minFacetSqft) {
      failures++; // drop this candidate's inliers from the pool so the next round cannot find the same plane again
      const drop = new Set(cluster ? cluster.keys.flatMap(k => cellPts.get(k)) : inl); remaining = remaining.filter(i => !drop.has(i)); continue;
    }
    const idxs = cluster.keys.flatMap(k => cellPts.get(k));
    const mc = lsqPlane(idxs.map(i => points[i])) || m;
    planes.push({ ...mc, idx: idxs, cells: new Set(cluster.keys) });
    const used = new Set(idxs); remaining = remaining.filter(i => !used.has(i)); failures = 0;
  }
  // merge duplicates
  for (let changed = true; changed;) {
    changed = false;
    outer: for (let i = 0; i < planes.length; i++) for (let j = i + 1; j < planes.length; j++) {
      const A = planes[i], B = planes[j];
      if (Math.hypot(A.a - B.a, A.b - B.b) > o.mergeSlope) continue;
      let cx = 0, cy = 0; for (const idx of B.idx) { cx += points[idx][0]; cy += points[idx][1]; } cx /= B.idx.length; cy /= B.idx.length;
      if (Math.abs(zAt(A, cx, cy) - zAt(B, cx, cy)) > o.mergeFt) continue;
      const idx = A.idx.concat(B.idx); const m = lsqPlane(idx.map(k => points[k])) || A;
      planes[i] = { a: m.a, b: m.b, c: m.c, idx, cells: new Set([...A.cells, ...B.cells]) };
      planes.splice(j, 1); changed = true; break outer;
    }
  }
  return { planes, points: total, trace };
}

// ---------- under the canopy ----------
// A tree over the roof (Marcos's Richmond job, 2026-10-30) makes the cells under its branches rough, so the mask drops them
// and the measure bites a notch out of the roof. The roof's own returns are still there beneath the branches: each fitted
// plane grows from its cells into adjacent dropped cells (8-connected, repeating from every cell it wins) and a cell joins the
// building with only the returns within 2 × planeThresholdFt of that plane; branch returns fail the test. A roof is the
// floor of its cell (nothing returns from beneath a roof), so a cell with returns more than that far below the plane, over a
// quarter of those on it, is a canopy beside the eave or a lower wing a foot under the plane, not this roof. And a facet
// grows only between the building's lowest eave and its own ridge (± planeThresholdFt at the cell centre): one cell past
// the eave the extended plane is already 0.5–0.7 ft under it, past the ridge as far over it, and there a low tree's
// returns straddle it by chance (benchmark B4 grew a 15-ft spike into a low tree without this; the minimum-height filter
// had already removed the returns under the plane that would have told). The eave bound is the building's, not the
// plane's own: under a tree over the lower half of a slope (benchmark B7) the plane's clear cells sit near the ridge, and a
// band from those alone stopped the recovery one row under them, 8 % of the roof gone. Growth has to be contiguous, so
// a canopy past a rake that happens to hold one return at roof height cannot chain far. The notch closing
// then runs again so a one- or two-cell gap under a branch is filled from its neighbours like any other gap. A cell with no
// return on the plane at all stays out: a wider gap is filled by nothing (the gate's Richmond roof has a deck cut into
// the roof under its tree, and GAF does not count it; a fill bounded by the same plane on both sides counted it, +10 %).
export function recoverUnderCanopy(points, building, planes, opts = {}) {
  const o = opt(opts); const lim = 2 * o.planeThresholdFt; const cell = building.cellFt; const [x0, y0] = building.origin;
  const rough = building.rough;
  if (!rough || !rough.size || !planes.length) return { ...building, recovered: 0 };
  const cells = new Map(building.cells); const tried = new Set(); const queue = []; const band = []; const tol = o.planeThresholdFt;
  planes.forEach((m, i) => { let lo = Infinity, hi = -Infinity; for (const k of m.cells) { queue.push([k, i]); const c = cells.get(k); if (c) { const z = zAt(m, c.x, c.y); lo = Math.min(lo, z); hi = Math.max(hi, z); } } band.push([lo - tol, hi + tol]); });
  const eave = Math.min(...band.map(b => b[0])); for (const b of band) b[0] = eave; // every plane may grow down to the building's lowest eave
  let recovered = 0;
  for (let q = 0; q < queue.length; q++) {
    const [k, i] = queue[q]; const [ci, cj] = unkey(k);
    for (const [di, dj] of N8) {
      const nk = key(ci + di, cj + dj); const t = `${nk}:${i}`;
      if (tried.has(t)) continue; tried.add(t);
      const r = rough.get(nk); if (!r) continue;
      const zc = zAt(planes[i], r.x, r.y); if (zc < band[i][0] || zc > band[i][1]) continue;
      const on = []; let below = 0;
      for (const idx of r.idx) { const v = resid(points[idx], planes[i]); if (Math.abs(v) <= lim) on.push(idx); else if (v < -lim) below++; }
      if (!on.length || below * 4 > on.length) continue;
      let c = cells.get(nk);
      if (!c) { c = { i: r.i, j: r.j, x: r.x, y: r.y, idx: [] }; cells.set(nk, c); recovered++; }
      const have = new Set(c.idx); for (const idx of on) if (!have.has(idx)) c.idx.push(idx);
      queue.push([nk, i]);
    }
  }
  if (recovered) closeCells(cells, [x0, y0], cell, Math.max(0, Math.round(o.notchFill)));
  return { ...building, cells, recovered };
}

// ---------- labels ----------
// Each point votes for the plane it is closest to (if within 1.5 × threshold); a mask cell takes the plane with most votes
// (a cell straddling a ridge still goes to the side most of its points are on), else −1. Then two majority passes (an empty
// cell takes 3 agreeing neighbours, a labelled one flips only for 6 of 8), remaining empty cells with a labelled neighbour
// take the neighbourhood's majority (the closed mask's point-free rim and holes), diagonal pinches are removed, each label
// is split into 4-connected components and components under minFacetSqft are dropped. Returns Map cellKey → facet index
// and facets[i] = { plane: index into planes, cells: [keys] }.
export function labelCells(points, building, planes, opts = {}) {
  const o = opt(opts); const cell = building.cellFt; const lim = 1.5 * o.planeThresholdFt;
  const label = new Map();
  for (const [k, c] of building.cells) {
    const votes = new Map();
    for (const idx of c.idx) {
      let bestI = -1, bestV = Infinity;
      planes.forEach((m, i) => { const v = Math.abs(resid(points[idx], m)); if (v < bestV) { bestV = v; bestI = i; } });
      if (bestV <= lim) votes.set(bestI, (votes.get(bestI) || 0) + 1);
    }
    let top = -1, n = 0; for (const [l, v] of votes) if (v > n) { n = v; top = l; }
    label.set(k, top);
  }
  // A cell with points only takes a label whose plane fits at least half of them (within 1.5 × threshold): a porch roof, a
  // chimney or a canopy patch inside the mask stays unlabelled instead of being absorbed into a neighbour and bending its
  // plane. Cells the closing filled (no points) take any neighbour's label.
  const fits = (k, l) => { const c = building.cells.get(k); if (!c || !c.idx.length) return true; let n = 0; for (const idx of c.idx) if (Math.abs(resid(points[idx], planes[l])) <= lim) n++; return n * 2 >= c.idx.length; };
  const majority = (k, need) => { const [i, j] = unkey(k); const votes = new Map(); for (const [di, dj] of N8) { const l = label.get(key(i + di, j + dj)); if (l != null && l >= 0) votes.set(l, (votes.get(l) || 0) + 1); } const ranked = [...votes].sort((a, b) => b[1] - a[1]); for (const [l, n] of ranked) { if (n < need) break; if (fits(k, l)) return l; } return null; };
  for (let pass = 0; pass < 2; pass++) {
    const next = new Map(label);
    for (const [k, l] of label) { const m = majority(k, l < 0 ? 3 : 6); if (m != null && m !== l) next.set(k, m); }
    for (const [k, l] of next) label.set(k, l);
  }
  for (let pass = 0; pass < 20; pass++) {
    let changed = 0; const next = new Map(label);
    for (const [k, l] of label) { if (l >= 0) continue; const m = majority(k, 1); if (m != null) { next.set(k, m); changed++; } }
    for (const [k, l] of next) label.set(k, l);
    if (!changed) break;
  }
  // Lenient last pass: a cell still unlabelled whose labelled neighbours all agree joins them when half its points lie within
  // 4 × threshold of that plane (gutter and fascia returns sit a foot under the eave plane; a chimney or a unit sits feet off).
  const near = (k, l) => { const c = building.cells.get(k); if (!c || !c.idx.length) return true; let n = 0; for (const idx of c.idx) if (Math.abs(resid(points[idx], planes[l])) <= 4 * o.planeThresholdFt) n++; return n * 2 >= c.idx.length; };
  for (let pass = 0; pass < 2; pass++) { // two cells at most: a gutter line, not a lower wing a foot under the plane
    let changed = 0; const next = new Map(label);
    for (const [k, l] of label) {
      if (l >= 0) continue; const [i, j] = unkey(k); const seen = new Set();
      for (const [di, dj] of N8) { const n = label.get(key(i + di, j + dj)); if (n != null && n >= 0) seen.add(n); }
      if (seen.size !== 1) continue; const only = [...seen][0];
      if (near(k, only)) { next.set(k, only); changed++; }
    }
    for (const [k, l] of next) label.set(k, l);
    if (!changed) break;
  }
  for (let pass = 0; pass < 10; pass++) {
    let changed = 0;
    for (const [k, l] of label) {
      if (l < 0) continue; const [i, j] = unkey(k);
      for (const [di, dj] of [[1, 1], [1, -1]]) {
        const kd = key(i + di, j + dj), ka = key(i + di, j), kb = key(i, j + dj);
        if (label.get(kd) !== l || label.get(ka) === l || label.get(kb) === l) continue;
        const cnt = kk => { const [a, b] = unkey(kk); let n = 0; for (const [ei, ej] of N4) if (label.get(key(a + ei, b + ej)) === l) n++; return n; };
        label.set(cnt(k) <= cnt(kd) ? k : kd, -1); changed++;
      }
    }
    if (!changed) break;
  }
  const facets = []; const out = new Map(); const seen = new Set();
  for (const [k0, l] of label) {
    if (l < 0 || seen.has(k0)) continue;
    const members = [k0]; seen.add(k0);
    for (let q = 0; q < members.length; q++) { const [i, j] = unkey(members[q]); for (const [di, dj] of N4) { const k = key(i + di, j + dj); if (label.get(k) === l && !seen.has(k)) { seen.add(k); members.push(k); } } }
    if (members.length * cell * cell < o.minFacetSqft) continue;
    const id = facets.length; facets.push({ plane: l, cells: members });
    for (const k of members) out.set(k, id);
  }
  return { labels: out, facets };
}

// ---------- vectorize ----------
function douglasPeucker(pts, tol) {
  const keep = new Set([0, pts.length - 1]);
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop(); if (e - s < 2) continue;
    const [ax, ay] = pts[s], [bx, by] = pts[e]; const dx = bx - ax, dy = by - ay; const L = Math.hypot(dx, dy) || 1;
    let far = -1, fd = -1;
    for (let i = s + 1; i < e; i++) { const d = Math.abs(dx * (pts[i][1] - ay) - dy * (pts[i][0] - ax)) / L; if (d > fd) { fd = d; far = i; } }
    if (fd > tol) { keep.add(far); stack.push([s, far], [far, e]); }
  }
  return keep;
}
// Squares the staircase that a sparse eave row leaves at a convex corner: an empty cell whose two perpendicular N4
// neighbours and the diagonal between them are occupied, while the two cells across (i+di, j-dj) and (i-di, j+dj) are
// empty, is filled. A concave (L-shaped house) corner has those two cells occupied, so it is left alone.
function squareCorners(occ, origin, cell, passes) {
  const [x0, y0] = origin;
  for (let pass = 0; pass < passes; pass++) {
    const add = []; const seen = new Set();
    for (const c of occ.values()) for (const [di, dj] of N8) {
      const i = c.i + di, j = c.j + dj, k = key(i, j);
      if (occ.has(k) || seen.has(k)) continue; seen.add(k);
      for (const [ei, ej] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        if (occ.has(key(i + ei, j)) && occ.has(key(i, j + ej)) && occ.has(key(i + ei, j + ej)) && !occ.has(key(i + ei, j - ej)) && !occ.has(key(i - ei, j + ej))) { add.push([i, j]); break; }
      }
    }
    if (!add.length) break;
    for (const [i, j] of add) occ.set(key(i, j), { i, j, x: x0 + (i + 0.5) * cell, y: y0 + (j + 0.5) * cell, idx: [] });
  }
}
// Facet rings traced on the cell lattice. Boundary unit edges are oriented with the facet on the left; after pinch removal every
// lattice vertex has at most one outgoing edge per facet, so loops close; the loop with the largest signed area is the outer
// ring (holes are dropped). Junction vertices (≥ 3 distinct labels around them, outside = −1) split loops into arcs; each arc
// is simplified with Douglas-Peucker and the kept vertices go into ONE global set, so a neighbour sharing the arc keeps the
// same vertices. The lattice only decides WHICH vertices exist; WHERE they sit comes from lines: an outer segment's line is the
// raster segment moved out to the facet's outermost on-plane points (plus edgeOffsetFt); a segment shared by two facets whose
// planes differ in gradient is the intersection line of those two planes (a ridge, hip or valley is exactly where the two fitted
// planes meet, which LiDAR fixes far better than a 2 ft lattice); any other segment keeps its raster line. Each vertex moves to
// the least-squares intersection of its segments' lines (one line, or near-parallel lines: the mean projection), capped at three
// cells. Segments that collapse are merged and a vertex between two segments of the same kind that turns under 8° is dropped,
// both globally, so shared vertices stay shared. Returns [{ facet, ring: [[x, y], …] (open, counter-clockwise), outer: [bool per segment] }].
export function vectorize(labels, building, facets, points, opts = {}, planes = null) {
  const o = opt(opts); const cell = building.cellFt; const [x0, y0] = building.origin; const tol = simplifyOf(o);
  const lab = k => { const l = labels.get(k); return l == null ? -1 : l; };
  const vkey = (i, j) => `${i},${j}`;
  const isJunction = (i, j) => new Set([lab(key(i - 1, j - 1)), lab(key(i, j - 1)), lab(key(i - 1, j)), lab(key(i, j))]).size >= 3;
  const loops = [];
  for (let f = 0; f < facets.length; f++) {
    const edges = new Map();
    for (const [k, l] of labels) {
      if (l !== f) continue; const [i, j] = unkey(k);
      if (lab(key(i, j - 1)) !== f) edges.set(vkey(i, j), [i + 1, j]);
      if (lab(key(i + 1, j)) !== f) edges.set(vkey(i + 1, j), [i + 1, j + 1]);
      if (lab(key(i, j + 1)) !== f) edges.set(vkey(i + 1, j + 1), [i, j + 1]);
      if (lab(key(i - 1, j)) !== f) edges.set(vkey(i, j + 1), [i, j]);
    }
    const visited = new Set(); let best = null;
    for (const start of edges.keys()) {
      if (visited.has(start)) continue;
      const verts = []; let cur = start;
      while (cur && !visited.has(cur)) { visited.add(cur); const [i, j] = unkey(cur); verts.push([i, j]); const to = edges.get(cur); cur = to ? vkey(to[0], to[1]) : null; }
      let area = 0; for (let i = 0; i < verts.length; i++) { const [ax, ay] = verts[i], [bx, by] = verts[(i + 1) % verts.length]; area += ax * by - bx * ay; }
      if (!best || area > best.area) best = { area, verts };
    }
    if (best && best.verts.length >= 4) loops.push({ facet: f, verts: best.verts });
  }
  const kept = new Set();
  for (const { verts } of loops) {
    const n = verts.length; let js = verts.map(([i, j], idx) => (isJunction(i, j) ? idx : -1)).filter(i => i >= 0);
    if (js.length < 2) {
      let a = 0, b = 0, d = -1; for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) { const dd = (verts[i][0] - verts[j][0]) ** 2 + (verts[i][1] - verts[j][1]) ** 2; if (dd > d) { d = dd; a = i; b = j; } }
      js = [a, b];
    }
    for (let a = 0; a < js.length; a++) {
      const s = js[a], e = js[(a + 1) % js.length]; const arc = []; let i = s;
      do { arc.push(verts[i]); i = (i + 1) % n; } while (i !== e); arc.push(verts[e]);
      // An outer arc (the mask edge, ragged at the 2–3 cell scale where returns thin out at the eave) is simplified with a
      // wider tolerance than an arc between two facets (a plane boundary, sharp to a cell). Junctions bound every arc.
      const [vi, vj] = arc[0], [vi2, vj2] = arc[1];
      const other = vi2 > vi ? key(vi, vj - 1) : vi2 < vi ? key(vi - 1, vj) : vj2 > vj ? key(vi, vj) : key(vi - 1, vj - 1);
      const arcTol = lab(other) < 0 ? o.outerSimplify * cell : tol;
      const pts = arc.map(([ai, aj]) => [ai * cell, aj * cell]);
      for (const idx of douglasPeucker(pts, arcTol)) kept.add(vkey(arc[idx][0], arc[idx][1]));
    }
  }
  const coord = new Map(); // lattice vertex key → [x, y] (one object per vertex, shared by every ring that uses it)
  const at = (i, j) => { const k = vkey(i, j); let c = coord.get(k); if (!c) { c = [x0 + i * cell, y0 + j * cell]; coord.set(k, c); } return c; };
  const rings = loops.map(({ facet, verts }) => {
    const n = verts.length; const vkeys = []; for (let i = 0; i < n; i++) if (kept.has(vkey(verts[i][0], verts[i][1]))) { at(verts[i][0], verts[i][1]); vkeys.push(vkey(verts[i][0], verts[i][1])); }
    return { facet, vkeys };
  });
  const facetPts = new Map();
  // every non-ground point on the facet's plane, wherever it is: the mask may have dropped a sparse eave row or a corner cell,
  // but the points are still there and they are what fixes the edge
  const ptsOf = ri => { if (!facetPts.has(ri)) { const f = facets[rings[ri].facet]; const m = planes ? planes[f.plane] : null; facetPts.set(ri, m ? points.filter(p => p[3] !== 2 && p[3] !== 7 && p[3] !== 9 && p[3] !== 18 && Math.abs(resid(p, m)) <= 2 * o.planeThresholdFt) : f.cells.flatMap(k => building.cells.get(k)?.idx || []).map(i => points[i])); } return facetPts.get(ri); };
  const planeOf = ri => (planes ? planes[facets[rings[ri].facet].plane] : null);
  const segKey = (k1, k2) => (k1 < k2 ? `${k1}|${k2}` : `${k2}|${k1}`);
  // segments → lines
  const segs = new Map();
  rings.forEach((r, ri) => { const n = r.vkeys.length; for (let s = 0; s < n; s++) { const k1 = r.vkeys[s], k2 = r.vkeys[(s + 1) % n]; const sk = segKey(k1, k2); let e = segs.get(sk); if (!e) { e = { k1, k2, facets: [] }; segs.set(sk, e); } e.facets.push(ri); } });
  const orig = new Map(); for (const [k, c] of coord) orig.set(k, [c[0], c[1]]); // lattice positions, for the chamfer test
  const QUARTER = Math.PI / 2;
  // 1. shared segments: the intersection line of the two planes (when it runs near the raster segment)
  for (const e of segs.values()) {
    const A = coord.get(e.k1), B = coord.get(e.k2); const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy) || 1;
    e.len = L; e.line = null; e.level = false;
    if (e.facets.length === 2 && planes) {
      const m1 = planeOf(e.facets[0]), m2 = planeOf(e.facets[1]);
      const na = m1.a - m2.a, nb = m1.b - m2.b, g = Math.hypot(na, nb); const mid = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
      if (g > o.mergeSlope && Math.abs(zAt(m1, mid[0], mid[1]) - zAt(m2, mid[0], mid[1])) < o.jumpFt) {
        const dsg = (na * mid[0] + nb * mid[1] + m1.c - m2.c) / g; // signed distance from the raster segment's midpoint to the intersection line
        if (Math.abs(dsg) <= 1.5 * cell) { e.line = { p: [mid[0] - (na / g) * dsg, mid[1] - (nb / g) * dsg], n: [na / g, nb / g] }; e.level = Math.abs(m1.a * (-nb / g) + m1.b * (na / g)) < 0.05; }
      }
    }
  }
  // 2. the building's main axis: ridges (level plane intersections) when there are enough of them, else the outer raster
  //    chords; 90°-periodic, length-weighted. Most roofs are rectilinear, so outer edges within 15° of the axis (or its
  //    perpendicular) are turned onto it; a raster chord alone can be a cell off over its length.
  const axisOf = list => { let sx = 0, sy = 0, sw = 0; for (const [th, w] of list) { sx += w * Math.cos(4 * th); sy += w * Math.sin(4 * th); sw += w; } return sw && Math.hypot(sx, sy) / sw >= 0.5 ? Math.atan2(sy, sx) / 4 : null; };
  const ridgeDirs = [], outerDirs = [];
  for (const e of segs.values()) { const A = coord.get(e.k1), B = coord.get(e.k2); if (e.len < 1e-9) continue; if (e.line && e.level) ridgeDirs.push([Math.atan2(-e.line.n[0], e.line.n[1]), e.len]); else if (e.facets.length === 1) outerDirs.push([Math.atan2(B[1] - A[1], B[0] - A[0]), e.len]); }
  const axis = (ridgeDirs.reduce((s, [, w]) => s + w, 0) >= 4 * cell ? axisOf(ridgeDirs) : null) ?? axisOf(outerDirs);
  // 3. outer segments: the raster chord turned onto the axis, moved out to the facet's outermost on-plane point
  for (const e of segs.values()) {
    if (e.facets.length !== 1) continue;
    const A = coord.get(e.k1), B = coord.get(e.k2); const dx = B[0] - A[0], dy = B[1] - A[1], L = e.len || 1;
    const nx = dy / L, ny = -dx / L; // right of the facet's traversal = outward
    let rot = 0;
    if (axis != null) { const th = Math.atan2(dy, dx); const delta = ((((th - axis + QUARTER / 2) % QUARTER) + QUARTER) % QUARTER) - QUARTER / 2; if (Math.abs(delta) <= (15 * Math.PI) / 180) rot = -delta; }
    const c = Math.cos(rot), sn = Math.sin(rot); const ux = (dx / L) * c - (dy / L) * sn, uy = (dx / L) * sn + (dy / L) * c; const px = uy, py = -ux;
    let shift = 0;
    if (o.edgeRefine) {
      // The edge lies between the last roof return and the first return beyond it (ground, or anything off this plane):
      // per cell-wide bin along the segment, the midpoint of the two when the next return is within two spacings, else the
      // last roof return plus half a spacing; the segment's offset is the 15 %-trimmed mean over the bins (a median
      // would pick whichever side of the edge the denser return row fell on). Taking the outermost roof
      // point alone sits up to one point spacing inside the true edge.
      const sp = building.spacing || cell; const m = planeOf(e.facets[0]);
      const roofMax = new Map(), outMin = new Map(); const cand = [];
      for (const p of points) {
        if (p[3] === 7 || p[3] === 18) continue;
        const t = ((p[0] - A[0]) * dx + (p[1] - A[1]) * dy) / (L * L); if (t < -0.05 || t > 1.05) continue;
        const d = (p[0] - A[0]) * nx + (p[1] - A[1]) * ny; if (d < -2 * cell || d > 3 * cell) continue;
        const d2 = (p[0] - A[0]) * px + (p[1] - A[1]) * py; // distance from the regularised line through A
        const b = Math.floor((t * L) / cell); const on = m ? Math.abs(resid(p, m)) <= 2 * o.planeThresholdFt : p[3] !== 2;
        if (on) { if (!(roofMax.get(b) >= d2)) roofMax.set(b, d2); } else cand.push([b, d2]);
      }
      for (const [b, d2] of cand) { const r = roofMax.get(b); if (r == null || d2 <= r) continue; if (!(outMin.get(b) <= d2)) outMin.set(b, d2); }
      const edges = [];
      for (const [b, r] of roofMax) { const out = outMin.get(b); edges.push(out != null && out - r <= 2 * sp ? (r + out) / 2 : r + sp / 2); }
      edges.sort((a, b) => a - b); const trim = Math.floor(edges.length * 0.15); const mid = edges.slice(trim, edges.length - trim);
      shift = mid.length ? mid.reduce((a, b) => a + b, 0) / mid.length : 0;
    }
    shift += o.edgeOffsetFt;
    e.line = { p: [A[0] + px * shift, A[1] + py * shift], n: [px, py] };
  }
  for (const e of segs.values()) if (!e.line) { const A = coord.get(e.k1), B = coord.get(e.k2); const L = e.len || 1; e.line = { p: [A[0], A[1]], n: [(B[1] - A[1]) / L, -(B[0] - A[0]) / L] }; }
  // 4. one physical edge, one line: consecutive outer segments that turn under 10° at their common vertex (the same eave
  //    seen by two facets, or a facet's sliver along a neighbour's eave) share the outermost of their lines
  const incident = new Map();
  for (const e of segs.values()) for (const k of [e.k1, e.k2]) { const l = incident.get(k) || []; l.push(e); incident.set(k, l); }
  {
    const chain = new Map(); const find = e => { while (chain.has(e)) e = chain.get(e); return e; };
    for (const [, es] of incident) {
      const outer = es.filter(e => e.facets.length === 1); if (outer.length !== 2) continue;
      const [a, b] = outer; const dot = a.line.n[0] * b.line.n[0] + a.line.n[1] * b.line.n[1];
      if (dot >= Math.cos((10 * Math.PI) / 180)) { const ra = find(a), rb = find(b); if (ra !== rb) chain.set(rb, ra); }
    }
    const groups = new Map(); for (const e of segs.values()) if (e.facets.length === 1) { const r = find(e); const l = groups.get(r) || []; l.push(e); groups.set(r, l); }
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      let best = null, bestC = -Infinity; const n = members.reduce((a, e) => (a.len > e.len ? a : e)).line.n; // the longest member's direction
      for (const e of members) { const c = n[0] * e.line.p[0] + n[1] * e.line.p[1]; if (c > bestC) { bestC = c; best = e; } }
      for (const e of members) e.line = { p: best.line.p, n };
    }
  }
  // 5. vertices → length-weighted least-squares intersection of their lines
  const cap = 3 * cell + Math.abs(o.edgeOffsetFt);
  const moves = [];
  for (const [k, es] of incident) {
    const v = coord.get(k); let sxx = 0, sxy = 0, syy = 0, bx = 0, by = 0, sw = 0;
    for (const e of es) { const [nx, ny] = e.line.n; const w = e.len || 1; const c = nx * e.line.p[0] + ny * e.line.p[1]; sxx += w * nx * nx; sxy += w * nx * ny; syy += w * ny * ny; bx += w * nx * c; by += w * ny * c; sw += w; }
    const det = sxx * syy - sxy * sxy; let p;
    if (det > 0.1 * (sw / 2) ** 2) p = [(bx * syy - by * sxy) / det, (by * sxx - bx * sxy) / det];
    else { let mx = 0, my = 0; for (const e of es) { const [nx, ny] = e.line.n; const w = e.len || 1; const d = nx * (v[0] - e.line.p[0]) + ny * (v[1] - e.line.p[1]); mx -= w * nx * d; my -= w * ny * d; } p = [v[0] + mx / sw, v[1] + my / sw]; }
    if (Math.hypot(p[0] - v[0], p[1] - v[1]) <= cap) moves.push([v, p]);
  }
  for (const [v, p] of moves) { v[0] = p[0]; v[1] = p[1]; }
  // 6. chamfers: a short outer lattice segment turning ≥ 20° away from two outer neighbours is a raster corner cut; its two
  //    endpoints become the neighbours' intersection
  const alias = new Map(); const root = k => { while (alias.has(k)) k = alias.get(k); return k; };
  const segOf = (k1, k2) => segs.get(segKey(k1, k2));
  const ang = (k1, k2) => { const A = orig.get(k1), B = orig.get(k2); return Math.atan2(B[1] - A[1], B[0] - A[0]); };
  const turn = (a, b) => { const d = Math.abs(a - b) % Math.PI; return Math.min(d, Math.PI - d); };
  for (const r of rings) {
    const n = r.vkeys.length; if (n < 4) continue;
    for (let i = 0; i < n; i++) {
      const k0 = r.vkeys[(i + n - 1) % n], k1 = r.vkeys[i], k2 = r.vkeys[(i + 1) % n], k3 = r.vkeys[(i + 2) % n];
      if (root(k1) === root(k2)) continue;
      const e = segOf(k1, k2), e0 = segOf(k0, k1), e3 = segOf(k2, k3); if (!e || !e0 || !e3 || e.facets.length !== 1 || e0.facets.length !== 1 || e3.facets.length !== 1) continue;
      const A0 = orig.get(k1), B0 = orig.get(k2); if (Math.hypot(B0[0] - A0[0], B0[1] - A0[1]) >= 3.5 * cell) continue;
      const a = ang(k1, k2); if (turn(a, ang(k0, k1)) < (20 * Math.PI) / 180 || turn(a, ang(k2, k3)) < (20 * Math.PI) / 180) continue;
      const [n0x, n0y] = e0.line.n, [n3x, n3y] = e3.line.n; const det = n0x * n3y - n0y * n3x; if (Math.abs(det) < 0.5) continue; // neighbours meet at ≥ 30°
      const c0 = n0x * e0.line.p[0] + n0y * e0.line.p[1], c3 = n3x * e3.line.p[0] + n3y * e3.line.p[1];
      const q = [(c0 * n3y - c3 * n0y) / det, (n0x * c3 - n3x * c0) / det];
      if (Math.hypot(q[0] - (A0[0] + B0[0]) / 2, q[1] - (A0[1] + B0[1]) / 2) > 2.5 * cell) continue;
      const A = coord.get(k1); A[0] = q[0]; A[1] = q[1]; alias.set(k2, k1);
    }
  }
  // collapse segments shorter than a cell (both endpoints become one vertex: the junction survives), then drop vertices that only continue a
  // segment of the same kind
  const degree = k => (incident.get(k) || []).length;
  for (const e of segs.values()) {
    const a = root(e.k1), b = root(e.k2); if (a === b) continue; const A = coord.get(a), B = coord.get(b);
    if (Math.hypot(B[0] - A[0], B[1] - A[1]) >= cell) continue;
    const da = degree(e.k1), db = degree(e.k2);
    if (da > db) alias.set(b, a); else if (db > da) alias.set(a, b); else { A[0] = (A[0] + B[0]) / 2; A[1] = (A[1] + B[1]) / 2; alias.set(b, a); }
  }
  for (const r of rings) { const out = []; for (const k of r.vkeys) { const rk = root(k); if (out[out.length - 1] !== rk) out.push(rk); } while (out.length > 1 && out[0] === out[out.length - 1]) out.pop(); r.vkeys = out; }
  const segs2 = new Map(); rings.forEach((r, ri) => { const n = r.vkeys.length; for (let s = 0; s < n; s++) { const sk = segKey(r.vkeys[s], r.vkeys[(s + 1) % n]); let e = segs2.get(sk); if (!e) { e = { facets: [] }; segs2.set(sk, e); } e.facets.push(ri); } });
  const kind = e => e.facets.slice().sort((a, b) => a - b).join(',');
  const inc2 = new Map(); for (const [sk, e] of segs2) for (const k of sk.split('|')) { const l = inc2.get(k) || []; l.push(e); inc2.set(k, l); }
  const drop = new Set();
  for (const r of rings) {
    const n = r.vkeys.length;
    for (let s = 0; s < n; s++) {
      const k = r.vkeys[s]; const es = inc2.get(k) || []; if (es.length !== 2 || kind(es[0]) !== kind(es[1])) continue;
      const P = coord.get(r.vkeys[(s + n - 1) % n]), V = coord.get(k), N = coord.get(r.vkeys[(s + 1) % n]);
      const a1 = Math.atan2(V[1] - P[1], V[0] - P[0]), a2 = Math.atan2(N[1] - V[1], N[0] - V[0]); let d = Math.abs(a2 - a1) % (2 * Math.PI); if (d > Math.PI) d = 2 * Math.PI - d;
      if (d < (8 * Math.PI) / 180) drop.add(k);
    }
  }
  for (const r of rings) r.vkeys = r.vkeys.filter(k => !drop.has(k));
  const segs3 = new Map(); rings.forEach((r) => { const n = r.vkeys.length; for (let s = 0; s < n; s++) { const sk = segKey(r.vkeys[s], r.vkeys[(s + 1) % n]); segs3.set(sk, (segs3.get(sk) || 0) + 1); } });
  // A ring the vertex moves twisted (a narrow facet whose two sides crossed) falls back to its lattice outline; one that is
  // still not simple is dropped rather than written (facetsOf would refuse the whole measure).
  const out = [];
  for (const r of rings) {
    if (r.vkeys.length < 3) continue;
    let ring = r.vkeys.map(k => { const c = coord.get(k); return [c[0], c[1]]; });
    if (!simplePlanar(ring)) ring = r.vkeys.map(k => { const c = orig.get(k) || coord.get(k); return [c[0], c[1]]; });
    if (!simplePlanar(ring)) continue;
    out.push({ facet: r.facet, ring, outer: r.vkeys.map((k, s) => segs3.get(segKey(k, r.vkeys[(s + 1) % r.vkeys.length])) === 1) });
  }
  return out;
}
function cross2(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function segsCross(p1, p2, p3, p4) {
  const d1 = cross2(p3, p4, p1), d2 = cross2(p3, p4, p2), d3 = cross2(p1, p2, p3), d4 = cross2(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}
function simplePlanar(r) {
  const n = r.length; if (n < 3) return false;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    if (j === i + 1 || (i === 0 && j === n - 1)) continue;
    if (segsCross(r[i], r[(i + 1) % n], r[j], r[(j + 1) % n])) return false;
  }
  return true;
}

// ---------- edge types ----------
// For every unique ring segment: shared by two facets → ridge (level, both slope away), hip (sloped, both away), valley (both
// toward), wall / step (the two planes are jumpFt apart there: a lower roof meeting a taller section), transition (one facet
// flat or the slopes disagree); outer → eave (level) or rake (sloped). Returns [{ a, b, type }].
export function classifyEdges(rings, planesByFacet, opts = {}) {
  const o = opt(opts);
  const k = p => `${p[0].toFixed(4)},${p[1].toFixed(4)}`;
  const segs = new Map();
  rings.forEach((r, fi) => { const n = r.ring.length; for (let s = 0; s < n; s++) { const a = r.ring[s], b = r.ring[(s + 1) % n]; const sk = [k(a), k(b)].sort().join('|'); let e = segs.get(sk); if (!e) { e = { a, b, facets: [] }; segs.set(sk, e); } e.facets.push(fi); } });
  // Level = the edge runs within 30° of the plane's contour direction (|cos| to the gradient under 0.5): a direction test,
  // so a steep roof whose eave sits a few degrees off the grid still reads as an eave, where a height-difference test would
  // call it a rake. A near-flat plane (under 1/12) is level in every direction.
  const level = (m, a, b) => { const g = Math.hypot(m.a, m.b); if (g * 12 < 1) return true; const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1; return Math.abs(dx * m.a + dy * m.b) / (L * g) < 0.5; };
  const flat = m => Math.hypot(m.a, m.b) * 12 < 1;
  const out = [];
  for (const e of segs.values()) {
    const [a, b] = [e.a, e.b]; const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
    if (e.facets.length < 2) { out.push({ a, b, type: level(planesByFacet[e.facets[0]], a, b) ? 'eave' : 'rake' }); continue; }
    const [f1, f2] = e.facets; const m1 = planesByFacet[f1], m2 = planesByFacet[f2];
    const z1 = zAt(m1, mid[0], mid[1]), z2 = zAt(m2, mid[0], mid[1]);
    if (Math.abs(z1 - z2) >= o.jumpFt) { const low = z1 < z2 ? m1 : m2; out.push({ a, b, type: level(low, a, b) ? 'wall' : 'step' }); continue; }
    const r1 = rings[f1].ring; const n1 = r1.length; let fwd = false;
    for (let s = 0; s < n1; s++) if (k(r1[s]) === k(a) && k(r1[(s + 1) % n1]) === k(b)) fwd = true;
    const left1 = fwd ? [-dy / L, dx / L] : [dy / L, -dx / L]; const left2 = [-left1[0], -left1[1]];
    const away = (m, left) => { const g = Math.hypot(m.a, m.b); if (g * 12 < 1) return 0; return ((-m.a) * left[0] + (-m.b) * left[1]) / g; };
    const s1 = away(m1, left1), s2 = away(m2, left2);
    let type;
    if (flat(m1) || flat(m2)) type = 'transition';
    else if (s1 > 0.2 && s2 > 0.2) type = level(m1, a, b) && level(m2, a, b) ? 'ridge' : 'hip';
    else if (s1 < -0.2 && s2 < -0.2) type = 'valley';
    else type = 'transition';
    out.push({ a, b, type });
  }
  return out;
}

// ---------- the whole measure ----------
export function autoMeasure(points, pin, opts = {}) {
  const o = opt(opts); const t0 = Date.now();
  const ground = groundModel(points, o.groundCellFt);
  const building = buildingCells(points, ground, pin, o);
  const stats = { points: points.length, ms: 0 };
  if (building.reason) return { facets: [], edgeTypes: [], stats: { ...stats, ms: Date.now() - t0 }, reason: building.reason };
  const { planes, points: roofPoints } = segmentPlanes(points, building, o);
  stats.roof_points = roofPoints; stats.cells = building.cells.size; stats.planes = planes.length;
  if (!planes.length) return { facets: [], edgeTypes: [], stats: { ...stats, ms: Date.now() - t0 }, reason: 'no_planes' };
  const grown = recoverUnderCanopy(points, building, planes, o);
  stats.recovered = grown.recovered; stats.cells = grown.cells.size;
  const { labels, facets } = labelCells(points, grown, planes, o);
  const rings = vectorize(labels, grown, facets, points, o, planes).filter(r => r.ring.length >= 3);
  if (!rings.length) return { facets: [], edgeTypes: [], stats: { ...stats, ms: Date.now() - t0 }, reason: 'no_planes' };
  const outFacets = []; const planesByFacet = [];
  for (const r of rings) {
    const f = facets[r.facet]; const all = f.cells.flatMap(k => grown.cells.get(k)?.idx || []).map(i => points[i]);
    const inl = all.filter(p => Math.abs(resid(p, planes[f.plane])) <= 2 * o.planeThresholdFt); // the facet's own returns, not a chimney's
    const pts = inl.length >= 3 ? inl : all;
    const m = lsqPlane(pts) || planes[f.plane];
    const rms = pts.length ? Math.sqrt(pts.reduce((s, p) => s + resid(p, m) ** 2, 0) / pts.length) : null;
    const { pitch, slope12, azimuth_deg } = fromGradient(m.a, m.b);
    planesByFacet.push(m);
    outFacets.push({ ring: r.ring, pitch, pitch_source: 'lidar', azimuth_deg, lidar: { rms_ft: rms == null ? null : Math.round(rms * 1000) / 1000, points: all.length, inliers: pts.length, slope12, tile: null, crs: null, reason: null } });
  }
  const edgeTypes = classifyEdges(rings, planesByFacet, o);
  stats.facets = outFacets.length; stats.ms = Date.now() - t0;
  return { facets: outFacets, edgeTypes, stats };
}
