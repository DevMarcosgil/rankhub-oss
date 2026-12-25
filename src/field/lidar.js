// src/field/lidar.js — pitch from the public KyFromAbove point clouds (contracts §2 "LiDAR pitch", §4 "LiDAR"). Pure functions +
// HTTP range reads, no DB: the job in src/jobs/measure-pitch.js owns the row. Steps: tileFor() finds the COPC tile for a lng/lat
// in the 46,160-row EPSG:3857 index; pointsInFacets() opens the file by HTTP range request (copc + laz-perf), confirms the header
// CRS is EPSG:3089 (US survey feet; measured 2026-10-04 on N113E313), projects the drawn rings into that frame, decodes only the
// octree nodes whose bounds touch the rings' bbox (each node once for all facets), drops ground/water/noise classes and keeps the
// points inside each ring; fitPlane() fits a plane by RANSAC and turns its gradient into rise per 12 and a downslope azimuth.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Copc, Bounds, Key } from 'copc';
import { toKySingleZoneFt, crsOf } from './proj.js';
import { openRing, PITCH_MIN, PITCH_MAX } from './geometry.js';

export const S3_BASE = 'https://kyfromabove.s3.us-west-2.amazonaws.com/';
// ASPRS classes never part of a roof plane: 2 ground, 7 low noise, 9 water, 18 high noise. The KY tiles carry no building class.
export const KEEP_OUT_CLASSES = new Set([2, 7, 9, 18]);
export const lidarDeps = { Copc }; // tests swap in a fake Copc
const R = 6378137;

let grid = null;
export function loadGrid() {
  if (grid) return grid;
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'ky-pointcloud-grid.json.gz');
  const g = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  grid = { crs: g.crs, tiles: g.tiles.map(([tilename, xmin, ymin, xmax, ymax, key, copc]) => ({ tilename, xmin, ymin, xmax, ymax, key, copc: Number(copc) })) };
  return grid;
}
export function toWebMercator(lng, lat) {
  return [R * lng * Math.PI / 180, R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))];
}
// EPSG:3089 square [xmin, ymin, xmax, ymax] (ftUS) of a KyFromAbove tile name such as N113E313, or null for another name.
export function gridSquare(tilename) {
  const m = /^N(\d+)E(\d+)$/.exec(String(tilename || ''));
  if (!m) return null;
  const x0 = 3775000 + 5000 * Number(m[2]), y0 = 4360000 - 5000 * Number(m[1]);
  return [x0, y0, x0 + 5000, y0 + 5000];
}
const phaseOf = key => Number((String(key).match(/Phase(\d)/) || [])[1] || 0);
export function tileFor(lng, lat) {
  const [x, y] = toWebMercator(Number(lng), Number(lat));
  const hits = loadGrid().tiles.filter(t => x >= t.xmin && x <= t.xmax && y >= t.ymin && y <= t.ymax);
  if (!hits.length) return null;
  // The index rows are EPSG:3857 bounding boxes of 5,000 ft EPSG:3089 squares, so neighbours overlap by ~30 m along their
  // shared edge. Inside that strip the tile whose own EPSG:3089 square holds the point wins (tile names encode the grid:
  // X from 3,775,000 + 5,000·E, Y from 4,360,000 − 5,000·N ftUS — checked against all 46,160 rows and the live N113E313
  // header, 2026-10-04); then the newest phase, COPC first (the index is already deduped per tile name).
  const [e, n] = hits.length > 1 ? toKySingleZoneFt(Number(lng), Number(lat)) : [0, 0];
  const owns = t => { const b = gridSquare(t.tilename); return b ? (e >= b[0] && e < b[2] && n >= b[1] && n < b[3] ? 1 : 0) : 0; };
  hits.sort((a, b) => (hits.length > 1 ? owns(b) - owns(a) : 0) || phaseOf(b.key) - phaseOf(a.key) || b.copc - a.copc);
  const t = hits[0];
  return { tilename: t.tilename, key: t.key, copc: t.copc };
}
// Ray casting; ring is an open list of [x, y] in any planar frame.
export function pointInRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export function makeGetter(url, { fetch = globalThis.fetch, signal } = {}) {
  return async (begin, end) => {
    const r = await fetch(url, { headers: { Range: `bytes=${begin}-${end - 1}` }, signal });
    // Only 206 is a range answer. A 200 means the server ignored Range and is sending the whole tile (60+ MB): drop it.
    if (r.status !== 206) { try { await r.body?.cancel(); } catch { /* already closed */ } throw new Error(`range read failed: HTTP ${r.status}`); }
    return new Uint8Array(await r.arrayBuffer());
  };
}
export class CrsUnsupportedError extends Error {
  constructor(wkt) { super('LiDAR tile is not in EPSG:3089 (Kentucky Single Zone ftUS)'); this.code = 'crs_unsupported'; this.wkt = String(wkt || '').slice(0, 200); }
}
const abortError = () => { const e = new Error('LiDAR read aborted'); e.name = 'AbortError'; return e; };
const bboxOf = (ring, pad = 0) => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (const [x, y] of ring) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } return [x0 - pad, y0 - pad, x1 + pad, y1 + pad]; };
const touches = (b, n) => n[0] <= b[2] && n[3] >= b[0] && n[1] <= b[3] && n[4] >= b[1]; // node bounds [minx,miny,minz,maxx,maxy,maxz]

async function nodesIntersecting(getter, copc, bbox, minDepth) {
  const cube = copc.info.cube; const out = [];
  const hit = k => touches(bbox, Bounds.stepTo(cube, Key.parse(k)));
  const walk = async page => {
    const { nodes, pages } = await lidarDeps.Copc.loadHierarchyPage(getter, page);
    for (const [k, n] of Object.entries(nodes)) if (n && n.pointCount > 0 && Key.parse(k)[0] >= minDepth && hit(k)) out.push({ key: k, depth: Key.parse(k)[0], node: n });
    for (const [k, p] of Object.entries(pages)) if (p && hit(k)) await walk(p);
  };
  await walk(copc.info.rootHierarchyPage);
  return out.sort((a, b) => a.depth - b.depth || a.key.localeCompare(b.key));
}

// All facets of one roof against one tile: every intersecting node is decoded exactly once. Points come back as [x, y, z] in
// EPSG:3089 US survey feet, one array per input ring, in ring order.
export async function pointsInFacets(key, rings, { fetch = globalThis.fetch, signal, minDepth = Number(process.env.LIDAR_MIN_DEPTH || 0) } = {}) {
  if (signal?.aborted) throw abortError();
  const url = key.startsWith('http') ? key : S3_BASE + key;
  const stats = { calls: 0, bytes: 0 };
  const base = makeGetter(url, { fetch, signal });
  const getter = async (b, e) => { stats.calls++; stats.bytes += e - b; return base(b, e); };
  const copc = await lidarDeps.Copc.create(getter);
  const crs = crsOf(copc.wkt);
  if (crs !== 'EPSG:3089') throw new CrsUnsupportedError(copc.wkt);
  const ftRings = rings.map(r => openRing(r).map(([lng, lat]) => toKySingleZoneFt(lng, lat)));
  const boxes = ftRings.map(r => bboxOf(r, 1));
  const all = [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))];
  const nodes = await nodesIntersecting(getter, copc, all, minDepth);
  const out = ftRings.map(() => []);
  let decoded = 0;
  for (const { node } of nodes) {
    if (signal?.aborted) throw abortError();
    const view = await lidarDeps.Copc.loadPointDataView(getter, copc, node, { include: ['X', 'Y', 'Z', 'Classification'] });
    const [gx, gy, gz, gc] = ['X', 'Y', 'Z', 'Classification'].map(view.getter);
    decoded += view.pointCount;
    for (let i = 0; i < view.pointCount; i++) {
      const x = gx(i), y = gy(i);
      if (x < all[0] || x > all[2] || y < all[1] || y > all[3]) continue;
      if (KEEP_OUT_CLASSES.has(gc(i))) continue;
      for (let f = 0; f < ftRings.length; f++) {
        const b = boxes[f];
        if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) continue;
        if (pointInRing(x, y, ftRings[f])) out[f].push([x, y, gz(i)]);
      }
    }
  }
  return { crs, points: out, nodes: nodes.length, decoded, calls: stats.calls, bytes: stats.bytes, header: { pointCount: copc.header.pointCount, min: copc.header.min, max: copc.header.max } };
}
// Every point of every class inside one EPSG:3089 box [xmin, ymin, xmax, ymax] (ftUS), each as [x, y, z, class]: the automatic
// roof measure (src/field/roof-auto.js) needs the ground (class 2) for its height model and the whole neighbourhood of a pin,
// not points under a drawn ring. Same tile open, CRS check, node walk and range accounting as pointsInFacets.
export const MAX_BOX_POINTS = 400000; // a 300 × 300 ft box at Phase 3 density is ~50k; anything past this is a bad box or a bad tile
export async function pointsInBox(key, box, { fetch = globalThis.fetch, signal, minDepth = Number(process.env.LIDAR_MIN_DEPTH || 0), maxPoints = MAX_BOX_POINTS } = {}) {
  if (!Array.isArray(box) || box.length !== 4 || box.some(v => !Number.isFinite(Number(v))) || box[2] <= box[0] || box[3] <= box[1]) throw new Error('pointsInBox needs a box [xmin, ymin, xmax, ymax] in EPSG:3089 feet');
  if (signal?.aborted) throw abortError();
  const url = key.startsWith('http') ? key : S3_BASE + key;
  const stats = { calls: 0, bytes: 0 };
  const base = makeGetter(url, { fetch, signal });
  const getter = async (b, e) => { stats.calls++; stats.bytes += e - b; return base(b, e); };
  const copc = await lidarDeps.Copc.create(getter);
  const crs = crsOf(copc.wkt);
  if (crs !== 'EPSG:3089') throw new CrsUnsupportedError(copc.wkt);
  const all = box.map(Number);
  const nodes = await nodesIntersecting(getter, copc, all, minDepth);
  const points = []; let decoded = 0;
  for (const { node } of nodes) {
    if (signal?.aborted) throw abortError();
    const view = await lidarDeps.Copc.loadPointDataView(getter, copc, node, { include: ['X', 'Y', 'Z', 'Classification'] });
    const [gx, gy, gz, gc] = ['X', 'Y', 'Z', 'Classification'].map(view.getter);
    decoded += view.pointCount;
    for (let i = 0; i < view.pointCount; i++) {
      const x = gx(i), y = gy(i);
      if (x < all[0] || x > all[2] || y < all[1] || y > all[3]) continue;
      points.push([x, y, gz(i), gc(i)]);
      if (points.length > maxPoints) { const e = new Error(`pointsInBox: more than ${maxPoints} points in the box`); e.code = 'too_many_points'; throw e; }
      if ((points.length & 4095) === 0 && signal?.aborted) throw abortError();
    }
  }
  return { crs, points, nodes: nodes.length, decoded, calls: stats.calls, bytes: stats.bytes, header: { pointCount: copc.header.pointCount, min: copc.header.min, max: copc.header.max } };
}
export async function pointsInFacet(key, ring, opts = {}) {
  return (await pointsInFacets(key, [ring], opts)).points[0];
}

// Deterministic PRNG so a fit is reproducible for the same points (mulberry32).
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// Least squares z = a·x + b·y + c over the given points. Coordinates are centred on their mean first: EPSG:3089 values are
// ~5,000,000 ft, and raw x² sums (~1e15 per point) would swamp the 3×3 normal equations in double precision. With centred
// data the system splits into a 2×2 for (a, b) and c = z̄ − a·x̄ − b·ȳ. Returns null when the points are collinear.
function lsqPlane(pts) {
  const n = pts.length; if (n < 3) return null;
  let mx = 0, my = 0, mz = 0;
  for (const [x, y, z] of pts) { mx += x; my += y; mz += z; }
  mx /= n; my /= n; mz /= n;
  let sxx = 0, sxy = 0, syy = 0, sxz = 0, syz = 0;
  for (const [x, y, z] of pts) { const dx = x - mx, dy = y - my, dz = z - mz; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; sxz += dx * dz; syz += dy * dz; }
  const det = sxx * syy - sxy * sxy;
  if (!(det > 1e-12 * Math.max(1, sxx * syy))) return null;
  const a = (sxz * syy - syz * sxy) / det;
  const b = (syz * sxx - sxz * sxy) / det;
  return { a, b, c: mz - a * mx - b * my };
}
const resid = (p, m) => p[2] - (m.a * p[0] + m.b * p[1] + m.c);
const rmsOf = (pts, m) => Math.sqrt(pts.reduce((s, p) => s + resid(p, m) ** 2, 0) / pts.length);
function fromGradient(a, b) {
  const slope = Math.hypot(a, b), slope12 = 12 * slope;
  const pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, Math.round(slope12)));
  const azimuth_deg = slope12 < 0.5 ? null : (Math.round((((Math.atan2(-a, -b) * 180) / Math.PI + 360) % 360) * 10) / 10) % 360; // downslope = −gradient; x east, y north; 359.96 rounds to 0, never 360
  return { pitch, slope12: Math.round(slope12 * 100) / 100, azimuth_deg };
}
// RANSAC: 200 random 3-point planes, inliers within `threshold` ft, keep the biggest set, refit it by least squares. A facet with
// fewer than `minInliers` inliers, or whose refit RMS is above the threshold, is `unverified` — never a guessed pitch.
export async function fitPlane(points, { iterations = 200, threshold = 0.15, minInliers = 30, seed = 1 } = {}) {
  const pts = (points || []).filter(p => p && p.length >= 3 && [p[0], p[1], p[2]].every(Number.isFinite));
  const unverified = (reason, extra = {}) => ({ pitch: null, pitch_source: 'unverified', reason, rms_ft: null, points: pts.length, inliers: 0, ...extra });
  if (pts.length < minInliers) return unverified('too_few_points');
  const rand = rng(seed); let best = null;
  for (let it = 0; it < iterations; it++) {
    const i = Math.floor(rand() * pts.length), j = Math.floor(rand() * pts.length), k = Math.floor(rand() * pts.length);
    if (i === j || j === k || i === k) continue;
    const p = pts[i], q = pts[j], r = pts[k];
    const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const len = Math.hypot(nx, ny, nz);
    if (len < 1e-9 || Math.abs(nz / len) < 0.1) continue; // degenerate or near-vertical (a wall, a tree edge)
    const m = { a: -nx / nz, b: -ny / nz, c: p[2] + (nx * p[0] + ny * p[1]) / nz };
    let count = 0;
    for (const s of pts) if (Math.abs(resid(s, m)) <= threshold) count++;
    if (!best || count > best.count) best = { m, count };
  }
  if (!best || best.count < minInliers) return unverified('poor_fit', { inliers: best ? best.count : 0 });
  const inliers = pts.filter(s => Math.abs(resid(s, best.m)) <= threshold);
  const refit = lsqPlane(inliers) || best.m;
  const rms = rmsOf(inliers, refit);
  if (rms > threshold) return unverified('poor_fit', { rms_ft: Math.round(rms * 1000) / 1000, inliers: inliers.length });
  const { pitch, slope12, azimuth_deg } = fromGradient(refit.a, refit.b);
  return { pitch, slope12, azimuth_deg, rms_ft: Math.round(rms * 1000) / 1000, points: pts.length, inliers: inliers.length, pitch_source: 'lidar' };
}
