// src/field/footprints.js — the building-footprint data source for the Instant Estimator (RX-w7-14, migration 525).
//
// Given a geocoded point, it returns the structures on that property — footprint polygons labelled A–E with a
// square footage each — so the homeowner can pick which structures the estimate covers (Roofr's step 2).
//
// Sources, in order (keyless, open data; no key exists for either):
//   1. Microsoft Global ML Building Footprints (ODbL) — the primary source. The dataset is partitioned by
//      Bing level-9 quadkey; the index at dataset-links.csv maps a quadkey to one gzipped GeoJSONL file with
//      every footprint in that tile. We download the one tile, keep the polygons near the point, and cache.
//   2. OpenStreetMap via the Overpass API (ODbL, © OpenStreetMap contributors) — the documented fallback,
//      used when Microsoft has no tile for the quadkey, the tile holds nothing near the point, or it fails.
// Results are cached per property in field_property_footprints: an address is fetched from a provider once.
//
// Square footage: the polygon's plan (ground) area from src/field/geometry.js planAreaSqft — the repo's one
// area implementation (WGS84 local tangent-plane projection to feet, then the shoelace formula), the same math
// the measure tool saves with, so a picked structure and a drawn facet of the same outline agree.
//
// Display imagery: the estimator page draws the polygons over its existing aerial (the Kentucky statewide
// ortho export, src/field/estimator.js aerialJpeg). Outside that coverage the general ortho tile source is
// Esri World Imagery (ORTHO_TILE_TEMPLATE below; keyless tiles, attribution required).
import crypto from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { q, one } from '../db.js';
import { planAreaSqft, centroid } from './geometry.js';
import { distanceM } from './measure-gate.js';

export const MS_LINKS_URL = 'https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv';
export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
export const ORTHO_TILE_TEMPLATE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
export const ATTRIBUTION = { microsoft: 'Building footprints © Microsoft (ODbL)', osm: 'Building footprints © OpenStreetMap contributors (ODbL)', imagery: 'Imagery: Kentucky statewide ortho (KyRaster) / Esri World Imagery' };
export const QUADKEY_LEVEL = 9;          // the level Microsoft partitions the dataset by
export const SEARCH_RADIUS_M = 160;      // a structure belongs to the property when its centroid is this close
export const MIN_SQFT = 50;              // smaller polygons are sheds and noise, not structures
export const MAX_STRUCTURES = 5;         // Roofr labels them A–E
const MAX_TILE_BYTES = 96 * 1024 * 1024; // a level-9 tile is a few MB; anything past this is not a tile we read

// Tests replace fetch (like estimatorDeps); production uses the real one.
export const footprintDeps = { fetch: (...args) => globalThis.fetch(...args) };

// ---------- Bing tile system (pure) ----------
// https://learn.microsoft.com/en-us/bingmaps/articles/bing-maps-tile-system — lat/lng -> tile XY -> quadkey.
export function tileXY(lat, lng, level = QUADKEY_LEVEL) {
  const clippedLat = Math.max(-85.05112878, Math.min(85.05112878, Number(lat)));
  const x = (Number(lng) + 180) / 360;
  const sinLat = Math.sin(clippedLat * Math.PI / 180);
  const y = 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
  const size = 2 ** level;
  const clamp = (v) => Math.max(0, Math.min(size - 1, v));
  return { x: clamp(Math.floor(x * size)), y: clamp(Math.floor(y * size)) };
}
export function quadkeyFor(lat, lng, level = QUADKEY_LEVEL) {
  const { x, y } = tileXY(lat, lng, level);
  let key = '';
  for (let i = level; i > 0; i--) {
    const mask = 1 << (i - 1);
    key += String((x & mask ? 1 : 0) + (y & mask ? 2 : 0));
  }
  return key;
}

// ---------- geometry shaping (pure) ----------
// One outer ring per polygon, as [lng, lat] pairs (the measure facet format). Holes are dropped: a courtyard
// does not change the roof outline the homeowner picks.
export function ringsOfGeometry(geometry) {
  if (!geometry || typeof geometry !== 'object') return [];
  const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
  const rings = [];
  for (const poly of polys) {
    const outer = Array.isArray(poly) ? poly[0] : null;
    if (!Array.isArray(outer) || outer.length < 3) continue;
    const ring = outer.map((p) => [Number(p[0]), Number(p[1])]).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}
export function parseGeojsonl(text) {
  const rings = [];
  for (const line of String(text || '').split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let feature;
    try { feature = JSON.parse(t); } catch { continue; }
    rings.push(...ringsOfGeometry(feature.geometry || feature));
  }
  return rings;
}
export function parseOverpass(json) {
  const rings = [];
  for (const el of json?.elements || []) {
    if (el.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 3) continue;
    rings.push(el.geometry.map((p) => [Number(p.lon), Number(p.lat)]));
  }
  return rings;
}
// Rings -> labelled structures near the point: big enough to be a building, close enough to be this property,
// nearest first (ties: larger first), at most A–E.
export function labelStructures(rings, { lat, lng }) {
  const found = [];
  for (const ring of rings) {
    const sqft = Math.round(planAreaSqft(ring));
    if (!(sqft >= MIN_SQFT)) continue;
    const c = centroid(ring);
    const dist = distanceM(lat, lng, c[1], c[0]);
    if (!(dist <= SEARCH_RADIUS_M)) continue;
    found.push({ ring, sqft, dist_m: Math.round(dist) });
  }
  found.sort((a, b) => a.dist_m - b.dist_m || b.sqft - a.sqft);
  return found.slice(0, MAX_STRUCTURES).map((s, i) => ({ label: String.fromCharCode(65 + i), sqft: s.sqft, dist_m: s.dist_m, ring: s.ring }));
}
// Where a ring falls on the estimator's aerial image, as percent coordinates. The aerial (aerialJpeg) is a
// Web-Mercator square of half-width pad metres around the job pin, so the same projection maps a point to a
// percent of the image; y is flipped (image rows run top-down).
const R = 6378137;
export function overlayPoints(ring, { lat, lng }, pad = 80) {
  const mx = (lo) => R * lo * Math.PI / 180;
  const my = (la) => R * Math.log(Math.tan(Math.PI / 4 + la * Math.PI / 360));
  const cx = mx(lng); const cy = my(lat);
  return ring.map(([lo, la]) => ({
    x: Math.round(((mx(lo) - (cx - pad)) / (2 * pad)) * 1000) / 10,
    y: Math.round((1 - (my(la) - (cy - pad)) / (2 * pad)) * 1000) / 10,
  }));
}
// The inverse of overlayPoints for a single point: a corner tapped on the estimator's aerial (percent
// x/y over the same Web-Mercator square) back to the [lng, lat] pair the measure lane saves, so the
// homeowner's traced planes land on the same ring contract as a drawn measure in the app.
export function pointFromOverlay(x, y, { lat, lng }, pad = 80) {
  const cx = R * lng * Math.PI / 180;
  const cy = R * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const px = cx - pad + (Number(x) / 100) * 2 * pad;
  const py = cy + pad - (Number(y) / 100) * 2 * pad;
  const lo = px / R * 180 / Math.PI;
  const la = (2 * Math.atan(Math.exp(py / R)) - Math.PI / 2) * 180 / Math.PI;
  return [Math.round(lo * 1e7) / 1e7, Math.round(la * 1e7) / 1e7];
}

// The image tracer's rotate turns every stored corner with the picture (field-measure-image.js
// rotatePoints: a right turn maps [x, y] to [size - y, x] in the square frame). A corner saved from a
// rotated view has to be turned back before it maps onto the photo it was traced on.
export function unrotatePoint(x, y, rotation, size = 640) {
  switch (((Number(rotation) % 360) + 360) % 360) {
    case 90: return [y, size - x];
    case 180: return [size - x, size - y];
    case 270: return [size - y, x];
    default: return [x, y];
  }
}

// ---------- providers ----------
let linksCache = { at: 0, byQuadkey: new Map() };
export async function microsoftTileUrl(quadkey, fetchImpl = footprintDeps.fetch) {
  if (Date.now() - linksCache.at > 24 * 3600 * 1000) {
    const res = await fetchImpl(MS_LINKS_URL, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'RankHub/1.0 (+https://ops.example.com)' } });
    if (!res.ok) throw new Error(`footprint index answered ${res.status}`);
    const text = await res.text();
    const byQuadkey = new Map();
    for (const line of text.split('\n').slice(1)) {
      const t = line.trim();
      if (!t) continue;
      const m = /^"([^"]*)",(\d+),(https?:\/\/[^,]+),/.exec(t);
      const key = m ? m[2] : (t.split(',')[1] || '');
      const url = m ? m[3] : (t.split(',')[2] || '');
      if (/^\d{9}$/.test(key) && url.startsWith('http') && !byQuadkey.has(key)) byQuadkey.set(key, url);
    }
    linksCache = { at: Date.now(), byQuadkey };
  }
  return linksCache.byQuadkey.get(String(quadkey)) || null;
}
export async function microsoftStructures(lat, lng, fetchImpl = footprintDeps.fetch) {
  const quadkey = quadkeyFor(lat, lng);
  const url = await microsoftTileUrl(quadkey, fetchImpl);
  if (!url) return { source: 'microsoft', quadkey, structures: [] };
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'RankHub/1.0 (+https://ops.example.com)' } });
  if (!res.ok) throw new Error(`footprint tile answered ${res.status}`);
  const gz = Buffer.from(await res.arrayBuffer());
  const text = gunzipSync(gz, { maxOutputLength: MAX_TILE_BYTES }).toString('utf8');
  return { source: 'microsoft', quadkey, structures: labelStructures(parseGeojsonl(text), { lat, lng }) };
}
export async function osmStructures(lat, lng, fetchImpl = footprintDeps.fetch) {
  const query = `[out:json][timeout:25];way["building"](around:${SEARCH_RADIUS_M},${lat},${lng});out geom;`;
  const res = await fetchImpl(OVERPASS_URL, {
    method: 'POST', body: `data=${encodeURIComponent(query)}`, signal: AbortSignal.timeout(30000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'RankHub/1.0 (+https://ops.example.com)' },
  });
  if (!res.ok) throw new Error(`overpass answered ${res.status}`);
  return { source: 'osm', quadkey: quadkeyFor(lat, lng), structures: labelStructures(parseOverpass(await res.json()), { lat, lng }) };
}
// The chain: Microsoft first; the OSM fallback when Microsoft has nothing near the point or fails outright.
// Both empty is an honest empty (a rural property may simply have no mapped footprint yet).
export async function footprintsForPoint(lat, lng, fetchImpl = footprintDeps.fetch) {
  try {
    const ms = await microsoftStructures(lat, lng, fetchImpl);
    if (ms.structures.length) return ms;
  } catch { /* fall through to the fallback */ }
  try { return await osmStructures(lat, lng, fetchImpl); } catch { return { source: '', quadkey: quadkeyFor(lat, lng), structures: [] }; }
}

// ---------- per-property cache ----------
export const addressKeyOf = (lat, lng) => crypto.createHash('sha256').update(`${Number(lat).toFixed(5)},${Number(lng).toFixed(5)}`).digest('hex');
const jsonOf = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
export async function cachedFootprints(scope, addressKey) {
  const row = await one('SELECT source, structures, fetched_at FROM field_property_footprints WHERE workspace_id=? AND project_id=? AND address_key=?', [scope.workspaceId, scope.projectId, addressKey]);
  if (!row) return null;
  return { source: row.source, structures: row.structures ? jsonOf(row.structures) : [], fetched_at: row.fetched_at, cached: true };
}
export async function footprintsForProperty(scope, { address = '', lat, lng }) {
  const key = addressKeyOf(lat, lng);
  const hit = await cachedFootprints(scope, key);
  if (hit) return hit;
  const fresh = await footprintsForPoint(lat, lng);
  await q('INSERT INTO field_property_footprints (workspace_id, project_id, address_key, address, lat, lng, quadkey, source, structures) VALUES (?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE source=VALUES(source), structures=VALUES(structures), fetched_at=NOW(3)',
    [scope.workspaceId, scope.projectId, key, String(address).slice(0, 255), lat, lng, fresh.quadkey, fresh.source, JSON.stringify(fresh.structures)]);
  return { ...fresh, fetched_at: new Date().toISOString(), cached: false };
}
