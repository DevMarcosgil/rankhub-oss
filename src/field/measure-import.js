// src/field/measure-import.js - Roofr lane 4: read a GAF QuickMeasure DATA_EXPORT XML file into a measure. Pure (bytes in, plain
// objects out; the database half is importMeasure in src/field/measure.js).
//
// An imported measure is its own source ('import_gaf'), never 'draw' or 'draw+lidar', so the accuracy gate
// (src/field/measure-gate.js GATE_SOURCES) can never count it and accuracy stays 'unverified'. Its totals are the vendor's: the
// area of a facet is the file's own `size`, edge lengths are the 3D length between the file's points. The report says so.
//
// File shape this reads (as described by the lane brief; no vendor spec or sample was available, so every element is found by
// name anywhere in the tree and the unverified assumptions are listed here, not hidden):
//   POINT    id, data="x,y,z"        local feet; x = east, y = north, z = up (ASSUMED)
//   LINE     id, path="p1,p2", type  EAVE RAKE RIDGE HIP VALLEY STEPFLASH FLASHING BEND INVISIBLE CHIMNEY (type names as in LINE_MAP)
//   FACE     id, with POLYGON children (or the same attributes on the FACE itself)
//   POLYGON  path="l1,l2,..." line ids in order, pitch (rise per 12, "6" or "6/12"), size (sq ft on the roof plane),
//            parent="<id>" = this polygon is a hole in that face, holes="<id>,<id>" = those polygons are holes in this one.
//            In the real export (111 Bob O Link Dr, 2026-06-24) parent and holes name the FACE id (F6), not the POLYGON id
//            (P6), a hole's size is NEGATIVE (-8, -9), and a chimney is its own FACE whose lines are all CHIMNEY (pitch 0,
//            size 9) that the vendor's report leaves out of "Roof Facets" and "Roof Area" (3 facets, 2,817 sq ft =
//            1667 + 282 + 885 - 8 - 9). Both ids resolve, a hole's size is read as its magnitude, and a chimney face is
//            kept out of the facets and counted in meta.counts.chimneys.
//   LOCATION lat, long               where local 0,0 sits (lat/lng/lon and latitude/longitude spellings are read too)
// EagleView EAGLEVIEW_EXPORT uses the same POINT / LINE / FACE / POLYGON names as the GAF export. Proven on the file
// posted at sketchucation.com topic 142890 (2013-09-11): POINT data="x,y,z" in feet, pitch is rise per 12, size is the
// facet square feet. A LINE whose type is OTHER has no edge name here, so it stays on the face and is listed in
// skipped_lines. The reader does not use the schema-location attribute.
//
// XML safety: the parser below is a small strict reader written for this file, not a general one. It never reads a DTD, an
// entity declaration, a processing instruction (other than the leading <?xml?> declaration) or an external reference, and
// the only entities it expands are &amp; &lt; &gt; &quot; &apos; and numeric references, so a "billion laughs" or XXE file
// is refused with a 400 instead of being expanded. Size, depth and node count are capped.
import crypto from 'node:crypto';
import { fail } from '../crm/store.js';
import { LINE_MAP } from './measure-gate.js';
import { offsetLngLat, openRing, planAreaSqft, trueArea, azimuthDeg, edgeKey, round2, totalsOf, wasteTable, PITCH_MIN, PITCH_MAX } from './geometry.js';

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
export const MAX_XML_DEPTH = 24;
export const MAX_XML_NODES = 100000;
export const MAX_IMPORT_POINTS = 20000;
export const MAX_IMPORT_LINES = 20000;
export const MAX_IMPORT_FACES = 60; // same cap as a drawn measure (MAX_FACETS)
export const IMPORT_VENDORS = { gaf: 'import_gaf', eagleview: 'import_eagleview' };
export const GAF_LINE_TYPES = ['EAVE', 'RAKE', 'RIDGE', 'HIP', 'VALLEY', 'STEPFLASH', 'FLASHING', 'BEND', 'INVISIBLE', 'CHIMNEY'];
export const DEFAULT_ORIGIN = { lng: -84.39, lat: 37.9 }; // same fallback the image tracer uses (Madison/Fayette area)

const bad = (msg) => fail(400, `Not a readable GAF QuickMeasure XML file: ${msg}`);
const NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s, what) {
  if (!s.includes('&')) return s;
  return s.replace(/&(?:(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[A-Za-z]+);)?/g, (m, e) => {
    if (!e) return bad(`a stray "&" in ${what}`);
    if (e[0] === '#') {
      const cp = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!(cp === 9 || cp === 10 || cp === 13 || (cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)))) bad(`a character reference in ${what} is not allowed`);
      return String.fromCodePoint(cp);
    }
    if (!Object.prototype.hasOwnProperty.call(ENTITIES, e)) bad('it uses an entity that is not one of the five XML ones (entities are not expanded)');
    return ENTITIES[e];
  });
}

// Strict minimal XML reader. Returns the root node { name, attrs, children, text } with lower-cased names.
export function parseXml(input) {
  let src = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  if (!src.trim()) bad('the file is empty');
  if (src.includes('\u0000') || src.includes('�')) bad('it is not UTF-8 text');
  let i = 0, nodes = 0, root = null;
  const stack = [];
  const n = src.length;
  const ws = (c) => c === ' ' || c === '\n' || c === '\r' || c === '\t';
  // The only processing instruction allowed is the XML declaration at the very start.
  if (src.startsWith('<?xml') && ws(src[5] || '')) {
    const end = src.indexOf('?>');
    if (end < 0) bad('the XML declaration is not closed');
    i = end + 2;
  }
  const readName = () => { const m = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(src.slice(i, i + 80)); if (!m) bad(`a tag name is missing near character ${i}`); i += m[0].length; return m[0]; };
  while (i < n) {
    if (src[i] !== '<') {
      const j = src.indexOf('<', i);
      const raw = src.slice(i, j < 0 ? n : j);
      i = j < 0 ? n : j;
      if (!raw.trim()) continue;
      if (!stack.length) bad('text outside the root element');
      stack[stack.length - 1].text += decode(raw, 'text');
      continue;
    }
    if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i + 4); if (e < 0) bad('a comment is not closed'); i = e + 3; continue; }
    if (src.startsWith('<![CDATA[', i)) {
      const e = src.indexOf(']]>', i + 9); if (e < 0) bad('a CDATA section is not closed');
      if (!stack.length) bad('CDATA outside the root element');
      stack[stack.length - 1].text += src.slice(i + 9, e); i = e + 3; continue;
    }
    if (src.startsWith('<!', i)) bad('it declares a DTD or entity (DOCTYPE and ENTITY are not accepted)');
    if (src.startsWith('<?', i)) bad('it holds a processing instruction (not accepted)');
    if (src.startsWith('</', i)) {
      i += 2; const name = readName().toLowerCase();
      while (i < n && ws(src[i])) i++;
      if (src[i] !== '>') bad('a closing tag is malformed');
      i++;
      const top = stack.pop();
      if (!top || top.name !== name) bad(`closing tag </${name}> does not match its opening tag`);
      continue;
    }
    i++; // '<'
    const name = readName().toLowerCase();
    if (++nodes > MAX_XML_NODES) fail(413, `The XML file has more than ${MAX_XML_NODES} elements`);
    const node = { name, attrs: Object.create(null), children: [], text: '' };
    for (;;) {
      while (i < n && ws(src[i])) i++;
      if (i >= n) bad(`the tag <${name}> is not closed`);
      if (src[i] === '>' || src[i] === '/') break;
      const an = readName().toLowerCase();
      while (i < n && ws(src[i])) i++;
      if (src[i] !== '=') bad(`attribute ${an} has no value`);
      i++;
      while (i < n && ws(src[i])) i++;
      const q = src[i];
      if (q !== '"' && q !== "'") bad(`attribute ${an} is not quoted`);
      const e = src.indexOf(q, i + 1);
      if (e < 0) bad(`attribute ${an} is not closed`);
      const raw = src.slice(i + 1, e);
      if (raw.includes('<')) bad(`attribute ${an} holds a "<"`);
      if (an in node.attrs) bad(`attribute ${an} repeats on <${name}>`);
      node.attrs[an] = decode(raw, `attribute ${an}`);
      i = e + 1;
      if (i < n && !ws(src[i]) && src[i] !== '>' && src[i] !== '/') bad(`attributes on <${name}> are not separated`);
    }
    let selfClose = false;
    if (src[i] === '/') { if (src[i + 1] !== '>') bad(`the tag <${name}> ends badly`); selfClose = true; i += 2; } else i++;
    if (stack.length) stack[stack.length - 1].children.push(node);
    else { if (root) bad('more than one root element'); root = node; }
    if (!selfClose) { if (stack.length >= MAX_XML_DEPTH) fail(413, `The XML file nests deeper than ${MAX_XML_DEPTH} levels`); stack.push(node); }
  }
  if (stack.length) bad(`the tag <${stack[stack.length - 1].name}> is never closed`);
  if (!root) bad('it has no root element');
  return root;
}

function walk(node, fn) { fn(node); for (const c of node.children) walk(c, fn); }
const all = (root, name) => { const out = []; walk(root, (nd) => { if (nd.name === name) out.push(nd); }); return out; };
const idList = (s) => String(s ?? '').split(/[\s,;]+/).map(x => x.trim()).filter(Boolean);
const numOf = (v, label) => { const x = Number(String(v ?? '').trim()); if (!Number.isFinite(x)) bad(`${label} is not a number`); return x; };

// GAF pitch: rise per 12 as "6", "6.0" or "6/12". Whole number 0..18 (the measure model's range) or the file is refused.
export function gafPitch(v, label) {
  const raw = String(v ?? '').trim();
  if (!raw) bad(`${label} has no pitch`);
  const x = Number(raw.split('/')[0]);
  if (!Number.isFinite(x)) bad(`${label} pitch "${raw.slice(0, 12)}" is not a number`);
  const p = Math.round(x);
  if (p < PITCH_MIN || p > PITCH_MAX) bad(`${label} pitch ${p}/12 is outside ${PITCH_MIN}-${PITCH_MAX}`);
  return p;
}

// Parse the file into { location, points, lines, polygons, counts } with every reference checked.
export function parseGaf(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  if (!buf.length) bad('the file is empty');
  if (buf.length > MAX_IMPORT_BYTES) fail(413, `The XML file must be ${MAX_IMPORT_BYTES / 1048576} MB or less`);
  const root = parseXml(buf);
  const points = new Map();
  const pts = all(root, 'point');
  if (!pts.length) bad('it has no POINT elements');
  if (pts.length > MAX_IMPORT_POINTS) fail(413, `At most ${MAX_IMPORT_POINTS} points per file`);
  for (const p of pts) {
    const id = String(p.attrs.id ?? '').trim();
    if (!id) bad('a POINT has no id');
    if (points.has(id)) bad(`POINT id ${id.slice(0, 20)} repeats`);
    const xyz = String(p.attrs.data ?? '').split(',').map(s => s.trim());
    if (xyz.length !== 3) bad(`POINT ${id.slice(0, 20)} data must be "x,y,z"`);
    const [x, y, z] = xyz.map((s, k) => numOf(s, `POINT ${id.slice(0, 20)} ${'xyz'[k]}`));
    if ([x, y, z].some(v => Math.abs(v) > 100000)) bad(`POINT ${id.slice(0, 20)} is more than 100,000 ft from the origin`);
    points.set(id, [x, y, z]);
  }
  const lines = new Map();
  const lns = all(root, 'line');
  if (lns.length > MAX_IMPORT_LINES) fail(413, `At most ${MAX_IMPORT_LINES} lines per file`);
  for (const l of lns) {
    const id = String(l.attrs.id ?? '').trim();
    if (!id) bad('a LINE has no id');
    if (lines.has(id)) bad(`LINE id ${id.slice(0, 20)} repeats`);
    const ends = idList(l.attrs.path);
    if (ends.length !== 2) bad(`LINE ${id.slice(0, 20)} path must name two points`);
    for (const e of ends) if (!points.has(e)) bad(`LINE ${id.slice(0, 20)} names point ${e.slice(0, 20)}, which is not in the file`);
    const type = String(l.attrs.type ?? '').trim().toUpperCase() || 'UNKNOWN';
    lines.set(id, { id, a: ends[0], b: ends[1], type });
  }
  // Faces: each POLYGON under a FACE (or the FACE itself when it carries a path).
  const polygons = [];
  const faces = all(root, 'face');
  for (const f of faces) {
    const polys = f.children.flatMap(c => (c.name === 'polygon' ? [c] : all(c, 'polygon')));
    const parts = polys.length ? polys : (f.attrs.path ? [f] : []);
    for (const p of parts) {
      const faceId = String(f.attrs.id ?? '').trim();
      const own = String(p.attrs.id ?? '').trim();
      const key = own || faceId;
      if (!key) bad('a FACE or POLYGON has no id');
      const pick = (k) => (p.attrs[k] !== undefined ? p.attrs[k] : f.attrs[k]);
      const path = idList(p.attrs.path !== undefined ? p.attrs.path : f.attrs.path);
      if (path.length < 3) bad(`face ${key.slice(0, 20)} needs at least three lines`);
      for (const lid of path) if (!lines.has(lid)) bad(`face ${key.slice(0, 20)} names line ${lid.slice(0, 20)}, which is not in the file`);
      const parent = String(pick('parent') ?? '').trim();
      polygons.push({ key, face_id: faceId, path, pitch_raw: pick('pitch'), size_raw: pick('size'), parent: parent && parent !== '0' && parent !== '-1' ? parent : '', holes: idList(pick('holes')) });
    }
  }
  if (!polygons.length) bad('it has no FACE with a POLYGON');
  const keys = new Set(polygons.map(p => p.key));
  if (keys.size !== polygons.length) bad('a face id repeats');
  let location = null;
  const loc = all(root, 'location')[0];
  if (loc) {
    const a = loc.attrs;
    const pickN = (...names) => { for (const nm of names) { if (a[nm] !== undefined && String(a[nm]).trim() !== '') return a[nm]; const c = loc.children.find(ch => ch.name === nm); if (c && c.text.trim()) return c.text; } return null; };
    const lat = pickN('lat', 'latitude'), lng = pickN('long', 'lng', 'lon', 'longitude');
    if (lat !== null && lng !== null) {
      const la = numOf(lat, 'LOCATION lat'), lo = numOf(lng, 'LOCATION long');
      if (Math.abs(la) > 90 || Math.abs(lo) > 180) bad('LOCATION is not a valid latitude and longitude');
      location = { lat: la, lng: lo };
    }
  }
  const vendor = root.name === 'eagleview_export' ? 'eagleview' : 'gaf';
  return { points, lines, polygons, location, vendor, counts: { points: points.size, lines: lines.size, faces: polygons.length } };
}

const dist3 = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const deg9 = (ll) => [Math.round(ll[0] * 1e9) / 1e9, Math.round(ll[1] * 1e9) / 1e9];

// Walk a face's lines into a closed ring of point ids. The file lists them in order, but a line may be stored in either
// direction and an unordered list is tolerated: the next line is the first unused one that touches the ring's open end.
function ringOf(poly, lines) {
  const left = poly.path.map(id => lines.get(id));
  const first = left.shift();
  const ring = [first.a, first.b];
  while (left.length) {
    const last = ring[ring.length - 1];
    const k = left.findIndex(l => l.a === last || l.b === last);
    if (k < 0) bad(`face ${poly.key.slice(0, 20)}: its lines do not connect end to end`);
    const [l] = left.splice(k, 1);
    ring.push(l.a === last ? l.b : l.a);
  }
  if (ring[ring.length - 1] === ring[0]) ring.pop();
  else bad(`face ${poly.key.slice(0, 20)}: its lines do not close into a loop`);
  if (new Set(ring).size < 3 || new Set(ring).size !== ring.length) bad(`face ${poly.key.slice(0, 20)} does not form a simple loop of at least three corners`);
  return ring;
}

// Build the measure body from a parsed file. origin = where local 0,0 sits when the file has no LOCATION.
// Returns { facets, edges, totals, waste_pct_recommended, meta } ready for field_measures (source 'import_gaf').
export function buildGafMeasure(parsed, { origin = DEFAULT_ORIGIN, filename = 'file.xml', sha256 = null } = {}) {
  const { points, lines, polygons, location } = parsed;
  const at = location || origin;
  const toLL = (id) => { const p = points.get(id); return deg9(offsetLngLat([at.lng, at.lat], p[0], p[1])); };
  const byKey = new Map(polygons.map(p => [p.key, p]));
  const byFace = new Map(); // FACE id -> its first polygon key (the real export names faces, not polygons, in parent/holes)
  for (const p of polygons) if (p.face_id && !byFace.has(p.face_id)) byFace.set(p.face_id, p.key);
  const keyOf = (id) => (byKey.has(id) ? id : byFace.get(id));
  // A hole is a polygon with a parent, or one a parent lists under `holes`.
  const holeOf = new Map();
  for (const p of polygons) {
    if (p.parent) { const k = keyOf(p.parent); if (k === undefined) bad(`face ${p.key.slice(0, 20)} names parent ${p.parent.slice(0, 20)}, which is not in the file`); holeOf.set(p.key, k); }
    for (const h of p.holes) { const k = keyOf(h); if (k === undefined) bad(`face ${p.key.slice(0, 20)} lists hole ${h.slice(0, 20)}, which is not in the file`); if (k !== p.key) holeOf.set(k, p.key); }
  }
  // A chimney is a face of its own in the export (every line CHIMNEY); the vendor's report does not count it as a facet.
  const isChimney = (p) => p.path.every(lid => lines.get(lid).type === 'CHIMNEY');
  const chimneys = polygons.filter(p => !holeOf.has(p.key) && isChimney(p));
  const solid = polygons.filter(p => !holeOf.has(p.key) && !isChimney(p));
  if (!solid.length) bad('every face is a hole');
  if (solid.length > MAX_IMPORT_FACES) fail(400, `At most ${MAX_IMPORT_FACES} facets per measure (this file has ${solid.length})`);
  const geo = new Map();
  for (const p of polygons) {
    const ringIds = ringOf(p, lines);
    const ring = openRing(ringIds.map(toLL));
    const pitch = gafPitch(p.pitch_raw, `face ${p.key.slice(0, 20)}`);
    const plan = planAreaSqft(ring);
    let size = null;
    if (p.size_raw !== undefined && p.size_raw !== null && String(p.size_raw).trim() !== '') {
      size = numOf(p.size_raw, `face ${p.key.slice(0, 20)} size`);
      if (holeOf.has(p.key)) size = Math.abs(size); // the export writes a hole's size below zero
      if (!(size > 0) || size > 1e7) bad(`face ${p.key.slice(0, 20)} size must be above 0`);
    }
    geo.set(p.key, { p, ringIds, ring, pitch, plan, size });
  }
  const used = new Map(); // line id -> facet ids
  const facets = solid.map((p, i) => {
    const g = geo.get(p.key);
    const holes = [...holeOf].filter(([, parent]) => parent === p.key).map(([h]) => geo.get(h));
    const holePlan = holes.reduce((a, h) => a + h.plan, 0);
    const planNet = Math.max(g.plan - holePlan, 0);
    // The vendor's own size wins when the file has one; holes take their own size (or computed area) off it.
    const holeTrue = holes.reduce((a, h) => a + (h.size ?? trueArea(h.plan, h.pitch)), 0);
    const area = g.size != null ? Math.max(g.size - holeTrue, 0) : trueArea(planNet, g.pitch);
    const id = `f${i + 1}`;
    for (const lid of p.path) { if (!used.has(lid)) used.set(lid, []); if (!used.get(lid).includes(id)) used.get(lid).push(id); }
    return { id, ring: g.ring, pitch: g.pitch, pitch_source: 'drawn', pitch_locked: false, azimuth_deg: azimuthDeg(g.ring), area_plan_sqft: round2(planNet), area_sqft: round2(area), lidar: null, vendor_id: p.key.slice(0, 40) };
  });
  const skipped = {};
  const edges = [];
  const seen = new Set();
  for (const l of lines.values()) {
    const key = LINE_MAP[l.type];
    if (!key) { skipped[l.type] = (skipped[l.type] || 0) + 1; continue; }
    const a = deg9(offsetLngLat([at.lng, at.lat], points.get(l.a)[0], points.get(l.a)[1]));
    const b = deg9(offsetLngLat([at.lng, at.lat], points.get(l.b)[0], points.get(l.b)[1]));
    const id = edgeKey(a, b);
    if (seen.has(id)) { skipped.DUPLICATE = (skipped.DUPLICATE || 0) + 1; continue; }
    seen.add(id);
    edges.push({ id, type: key.replace(/_ft$/, ''), a, b, length_ft: round2(dist3(points.get(l.a), points.get(l.b))), facet_ids: used.get(l.id) || [] });
  }
  const totals = totalsOf(facets, edges);
  const meta = {
    vendor: parsed.vendor === 'eagleview' ? 'eagleview' : 'gaf', format: parsed.vendor === 'eagleview' ? 'EagleView EAGLEVIEW_EXPORT (XML)' : 'QuickMeasure DATA_EXPORT (XML)', filename: String(filename || 'file.xml').replace(/[\u0000-\u001f]/g, ' ').slice(0, 120), sha256,
    counts: { ...parsed.counts, facets: facets.length, holes: holeOf.size, chimneys: chimneys.length, edges: edges.length }, skipped_lines: skipped, has_location: !!location,
    vendor_area_sqft: round2(facets.reduce((a, f) => a + f.area_sqft, 0)),
  };
  return { facets, edges, totals, waste_pct_recommended: wasteTable(totals).recommended, meta };
}

export const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
