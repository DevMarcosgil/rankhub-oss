// test/field.measure.import-parse.test.js - Roofr lane 4: the GAF QuickMeasure XML reader. Pure (no database): bytes in, measure body out.
// Every fixture is SYNTHETIC: a made-up 40 x 30 ft gable at 6/12 placed at a generic Kentucky coordinate, never a real address and
// never a value taken from the benchmark file. The element and attribute shapes are the ones the lane brief describes.
// One fixture is REAL: a 2026-06 QuickMeasure DATA_EXPORT of a Richmond KY roof Marcos ordered, with its address and
// coordinates replaced by the generic ones (the geometry is in local feet, so nothing else identifies the house).
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { parseXml, parseGaf, buildGafMeasure, gafPitch, MAX_IMPORT_BYTES, MAX_XML_DEPTH } = await import('../src/field/measure-import.js');
const { LINE_MAP } = await import('../src/field/measure-gate.js');

// P1..P6 form the footprint; the ridge runs along y = 15 at z = 7.5 ft (6/12 over a 15 ft run).
const POINTS = { 1: '0,0,0', 2: '40,0,0', 3: '40,15,7.5', 4: '0,15,7.5', 5: '40,30,0', 6: '0,30,0' };
const LINES = [[1, 1, 2, 'EAVE'], [2, 2, 3, 'RAKE'], [3, 3, 4, 'RIDGE'], [4, 4, 1, 'RAKE'], [5, 3, 5, 'RAKE'], [6, 5, 6, 'EAVE'], [7, 6, 4, 'RAKE']];
const gable = ({ extraLines = '', extraFaces = '', location = '<LOCATION lat="37.75" long="-84.29"/>', south = '1,2,3,4', north = '3,7,6,5', pitch = '6', size = true, head = '<?xml version="1.0" encoding="UTF-8"?>' } = {}) => `${head}
<QM_EXPORT>
  ${location}
  <STRUCTURE><ROOF>
    <POINTS>${Object.entries(POINTS).map(([id, d]) => `<POINT id="${id}" data="${d}"/>`).join('')}</POINTS>
    <LINES>${LINES.map(([id, a, b, type]) => `<LINE id="${id}" path="${a},${b}" type="${type}"/>`).join('')}${extraLines}</LINES>
    <FACES>
      <FACE id="A"><POLYGON path="${south}" pitch="${pitch}"${size ? ' size="670.82"' : ''}/></FACE>
      <FACE id="B"><POLYGON path="${north}" pitch="${pitch}/12"${size ? ' size="670.82"' : ''}/></FACE>
      ${extraFaces}
    </FACES>
  </ROOF></STRUCTURE>
</QM_EXPORT>`;

test('a synthetic gable reads: two facets, vendor areas, 3D edge lengths mapped through LINE_MAP', () => {
  const built = buildGafMeasure(parseGaf(Buffer.from(gable())), { filename: 'gable.xml', sha256: 'x' });
  const t = built.totals;
  assert.equal(built.facets.length, 2);
  assert.equal(t.area_sqft, 1341.64, 'sum of the two sizes in the file');
  assert.equal(t.squares, 13.42);
  assert.equal(t.eave_ft, 80); assert.equal(t.ridge_ft, 40);
  assert.ok(Math.abs(t.rake_ft - 4 * Math.hypot(15, 7.5)) < 0.05, `rake ${t.rake_ft}`);
  assert.deepEqual(built.facets.map(f => f.pitch), [6, 6]);
  assert.equal(built.meta.vendor, 'gaf'); assert.equal(built.meta.has_location, true); assert.equal(built.meta.counts.facets, 2);
  assert.ok(built.facets.every(f => f.ring.every(([lng, lat]) => Math.abs(lng + 84.29) < 0.001 && Math.abs(lat - 37.75) < 0.001)), 'placed at the file LOCATION');
  assert.ok(built.edges.every(e => e.facet_ids.length >= 1));
  const shared = built.edges.find(e => e.type === 'ridge'); assert.equal(shared.facet_ids.length, 2);
});

test('line types: every LINE_MAP name lands in its totals key; CHIMNEY and INVISIBLE are left out and counted', () => {
  const names = [...Object.keys(LINE_MAP), 'CHIMNEY', 'INVISIBLE'];
  const pts = names.map((t, k) => `<POINT id="q${k}a" data="${k * 3},50,0"/><POINT id="q${k}b" data="${k * 3 + 1},50,0"/>`).join('');
  const lns = names.map((t, k) => `<LINE id="x${k}" path="q${k}a,q${k}b" type="${t}"/>`).join('');
  const base = buildGafMeasure(parseGaf(gable())).totals;
  const built = buildGafMeasure(parseGaf(gable().replace('</POINTS>', `${pts}</POINTS>`).replace('</LINES>', `${lns}</LINES>`)));
  for (const [name, key] of Object.entries(LINE_MAP)) assert.ok(Math.abs(built.totals[key] - base[key] - 1) < 0.01, `${name} -> ${key}: ${base[key]} then ${built.totals[key]}`);
  assert.deepEqual(built.meta.skipped_lines, { CHIMNEY: 1, INVISIBLE: 1 });
});

test('a face may list its lines in any order and either direction', () => {
  const built = buildGafMeasure(parseGaf(gable({ south: '3,1,4,2', north: '5,6,7,3' })));
  assert.equal(built.facets.length, 2); assert.equal(built.totals.area_sqft, 1341.64);
});

test('holes: a polygon with parent="" or listed in holes="" is subtracted, not a facet', () => {
  const pts = '<POINT id="h1" data="10,3,1.5"/><POINT id="h2" data="14,3,1.5"/><POINT id="h3" data="14,6,3"/><POINT id="h4" data="10,6,3"/>';
  const lns = '<LINE id="h-a" path="h1,h2" type="INVISIBLE"/><LINE id="h-b" path="h2,h3" type="INVISIBLE"/><LINE id="h-c" path="h3,h4" type="INVISIBLE"/><LINE id="h-d" path="h4,h1" type="INVISIBLE"/>';
  const base = gable({ extraFaces: '<FACE id="H"><POLYGON path="h-a,h-b,h-c,h-d" pitch="6" size="13.4" parent="A"/></FACE>' }).replace('</POINTS>', `${pts}</POINTS>`).replace('</LINES>', `${lns}</LINES>`);
  const a = buildGafMeasure(parseGaf(base));
  assert.equal(a.facets.length, 2); assert.equal(a.meta.counts.holes, 1);
  assert.equal(a.totals.area_sqft, round2(1341.64 - 13.4));
  const viaHoles = base.replace('parent="A"', '').replace('<POLYGON path="1,2,3,4"', '<POLYGON path="1,2,3,4" holes="H"');
  assert.equal(buildGafMeasure(parseGaf(viaHoles)).totals.area_sqft, round2(1341.64 - 13.4));
});
const round2 = (n) => Math.round(n * 100) / 100;

test('no size in the file: the area is computed from the points and the pitch', () => {
  const built = buildGafMeasure(parseGaf(gable({ size: false })));
  assert.ok(Math.abs(built.totals.area_sqft - 1341.64) < 0.1, String(built.totals.area_sqft));
});

test('gafPitch: 6, "6.0" and "6/12" read; outside 0-18 or missing is refused', () => {
  assert.equal(gafPitch('6', 'f'), 6); assert.equal(gafPitch('6.0', 'f'), 6); assert.equal(gafPitch('6/12', 'f'), 6); assert.equal(gafPitch('0', 'f'), 0);
  for (const v of ['19', '-1', '', 'steep']) assert.throws(() => gafPitch(v, 'f'), (e) => e.statusCode === 400, v);
});

// ---- refusals: each must be a clear 400 (413 for size), never a crash and never an expansion ----
const refuses = (xml, re, status = 400) => assert.throws(() => buildGafMeasure(parseGaf(typeof xml === 'string' ? Buffer.from(xml) : xml)), (e) => e.statusCode === status && re.test(e.message), `${String(xml).slice(0, 60)} -> ${re}`);

test('XXE and entity bombs are refused, not expanded', () => {
  refuses(gable({ head: '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]>' }), /DTD or entity/);
  refuses(gable({ head: '<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]>' }), /DTD or entity/);
  refuses(gable({ extraLines: '<LINE id="e" path="1,2" type="&xxe;"/>' }), /entity that is not one of the five/);
  refuses(gable({ head: '<?xml version="1.0"?><?xml-stylesheet href="http://x/y.xsl"?>' }), /processing instruction/);
  refuses(gable({ extraLines: '<LINE id="e" path="1,2" type="A&B"/>' }), /stray "&"/);
  // the five XML entities and numeric references still decode
  assert.equal(parseXml('<a b="x&amp;y&lt;&#65;"/>').attrs.b, 'x&y<A');
});

test('malformed XML is refused with a clear message', () => {
  refuses('', /empty/); refuses('   \n', /empty/);
  refuses('<a><b></a>', /does not match|never closed/);
  refuses('<a>', /never closed/);
  refuses('<a b=1/>', /not quoted/);
  refuses('<a b="1" b="2"/>', /repeats/);
  refuses('<a/><b/>', /more than one root/);
  refuses('plain text, not xml', /text outside|no root/);
  refuses('<a b="1 < 2"/>', /holds a "<"/);
  refuses('<a><!-- never closed </a>', /comment is not closed/);
  refuses(Buffer.from([0xff, 0xfe, 0x00, 0x3c]), /not UTF-8|empty|text outside|no root/);
  refuses('<QM><POINTS/></QM>', /no POINT/);
});

test('size and nesting limits', () => {
  refuses(Buffer.alloc(MAX_IMPORT_BYTES + 1, 0x20), /2 MB or less/, 413);
  refuses(`${'<a>'.repeat(MAX_XML_DEPTH + 2)}${'</a>'.repeat(MAX_XML_DEPTH + 2)}`, /nests deeper/, 413);
});

test('bad references and shapes in an otherwise valid file', () => {
  refuses(gable({ extraLines: '<LINE id="bad" path="1,99" type="EAVE"/>' }), /point 99, which is not in the file/);
  refuses(gable().replace('data="0,0,0"', 'data="0,0"'), /must be "x,y,z"/);
  refuses(gable().replace('data="0,0,0"', 'data="0,north,0"'), /not a number/);
  refuses(gable().replace('data="0,0,0"', 'data="999999,0,0"'), /100,000 ft/);
  refuses(gable({ south: '1,2,3,99' }), /line 99, which is not in the file/);
  refuses(gable({ south: '1,2,3' }), /do not close into a loop/);
  refuses(gable({ south: '1,2,5,6' }), /do not connect|do not close/);
  refuses(gable({ pitch: '30' }), /outside 0-18/);
  refuses(gable().replace('<POLYGON path="1,2,3,4" pitch="6" size="670.82"', '<POLYGON path="1,2,3,4" size="670.82"'), /has no pitch/);
  refuses(gable().replace('size="670.82"', 'size="-4"'), /size must be above 0/);
  refuses(gable().replace('<LOCATION lat="37.75" long="-84.29"/>', '<LOCATION lat="97" long="-84.29"/>'), /valid latitude/);
  refuses(gable().replace('<LINE id="1"', '<LINE id="2"'), /LINE id 2 repeats/);
  refuses(gable().replace('<POINT id="2"', '<POINT id="1"'), /POINT id 1 repeats/);
  refuses(gable({ extraFaces: '<FACE id="Z"><POLYGON path="1,2,3,4" pitch="6" parent="NOPE"/></FACE>' }), /parent NOPE, which is not in the file/);
  assert.throws(() => buildGafMeasure(parseGaf(gable({ extraFaces: Array.from({ length: 70 }, (_, i) => `<FACE id="F${i}"><POLYGON path="1,2,3,4" pitch="6"/></FACE>`).join('') }))), (e) => e.statusCode === 400 && /At most 60 facets/.test(e.message));
});

test('a file with no LOCATION is placed at the origin the caller passes (the job), and says so', () => {
  const built = buildGafMeasure(parseGaf(gable({ location: '' })), { origin: { lat: 38.0, lng: -85.0 } });
  assert.equal(built.meta.has_location, false);
  assert.ok(built.facets[0].ring.every(([lng, lat]) => Math.abs(lng + 85) < 0.001 && Math.abs(lat - 38) < 0.001));
});

test('the filename kept in import_meta has control characters removed and is capped', () => {
  const built = buildGafMeasure(parseGaf(gable()), { filename: `a\u0000b${'x'.repeat(300)}.xml` });
  assert.ok(built.meta.filename.length <= 120 && !/[\u0000-\u001f]/.test(built.meta.filename));
});

test('the accuracy gate counts only drawn sources: no import source can ever be one of them', async () => {
  const { GATE_SOURCES } = await import('../src/field/measure-gate.js');
  const { IMPORT_SOURCES } = await import('../src/field/measure.js');
  assert.deepEqual(GATE_SOURCES, ['draw', 'draw+lidar', 'auto']); // 2026-10-30: 'auto' is measured (LiDAR), never imported
  assert.deepEqual(IMPORT_SOURCES, ['import_gaf', 'import_eagleview', 'import_hover']);
  for (const s of IMPORT_SOURCES) assert.ok(!GATE_SOURCES.includes(s), s);
});

test('the real 2026-06 export reads: FACE ids in parent/holes, negative hole sizes, a chimney face left out; the vendor report numbers come back', async () => {
  const fs = await import('node:fs');
  const b = buildGafMeasure(parseGaf(fs.readFileSync(new URL('./fixtures/gaf-quickmeasure-real-export-2026-06.xml', import.meta.url))));
  // GAF's PDF for this file: Roof Facets 3, Roof Area 2,817 sq ft, Predominant Pitch 3/12, Ridges/Hips 75, Rakes 123, Eaves 152, Step 19, Flash 18.
  assert.equal(b.facets.length, 3);
  assert.deepEqual(b.meta.counts, { points: 25, lines: 27, faces: 6, facets: 3, holes: 2, chimneys: 1, edges: 23 });
  assert.deepEqual(b.meta.skipped_lines, { CHIMNEY: 4 });
  assert.equal(b.totals.area_sqft, 2817, '1667 + 282 + 885 - 8 - 9: the holes come off their faces, the chimney face is not a facet');
  assert.deepEqual(b.facets.map(f => f.area_sqft), [1658, 274, 885]);
  assert.equal(b.totals.predominant_pitch, '3/12');
  const near = (got, want, what) => assert.ok(Math.abs(got - want) <= 0.5, `${what}: ${got} vs the report's ${want}`);
  near(b.totals.ridge_ft + b.totals.hip_ft, 75, 'ridges/hips'); near(b.totals.rake_ft, 123, 'rakes'); near(b.totals.eave_ft, 152, 'eaves');
  near(b.totals.step_ft, 19, 'step'); near(b.totals.wall_ft, 18, 'flash');
});
