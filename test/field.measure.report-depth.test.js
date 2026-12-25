// test/field.measure.report-depth.test.js - Roofr lane 4, the pure half: two-story / two-layer area lines, the report page picker,
// per-brand material columns, the optional ventilation page and the "imported from" labelling. No database: facets in, PDF bytes
// out (pdf-lib flate-compresses text as hex strings, so assertions inflate each page and look for the hex of the words).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';

const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const P = await import('../src/field/pdf.js');
const V = await import('../src/field/ventilation.js');
const { parseGaf, buildGafMeasure } = await import('../src/field/measure-import.js');

const hex = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pageText(buf, i) {
  const d = await PDFDocument.load(buf); const c = d.getPage(i).node.Contents();
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  return refs.map((ref) => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
}
const pages = async (buf) => (await PDFDocument.load(buf)).getPageCount();

const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
// South 40 x 15 at 6/12, north 40 x 15 at 6/12, plus a 20 x 10 flat porch roof.
const SPEC = [
  { id: 'a', ring: [off(0, 15), off(40, 15), off(40, 0), off(0, 0)], pitch: 6 },
  { id: 'b', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 },
  { id: 'c', ring: [off(50, 10), off(70, 10), off(70, 0), off(50, 0)], pitch: 0 },
];
function measure(flags = {}, extra = {}) {
  const facets = M.facetsOf(SPEC.map((f) => ({ ...f, ...(flags[f.id] || {}) })));
  const r = M.recompute(facets, {});
  return { id: 9, job_id: 3, job: { job_code: '26-09-Test' }, source: 'draw', status: 'final', accuracy: 'unverified', imagery_id: M.IMAGERY_ID, imagery_date: null, ...r, drive_file_id: null, ...extra };
}

test('facetsOf keeps the two flags only when true; totalsOf gives total, pitched, flat, two-story and two-layer area', () => {
  const m = measure({ a: { two_story: true }, b: { two_layer: true, two_story: false }, c: { two_layer: 'true' } });
  // facetsOf mints a UUID v4 for every non-UUID id (#311, the editor opens UUID facets only), so look facets up by order, not by 'a' / 'b' / 'c'.
  const byId = Object.fromEntries(m.facets.map((f, i) => [SPEC[i].id, f]));
  assert.equal(byId.a.two_story, true); assert.equal('two_layer' in byId.a, false);
  assert.equal('two_story' in byId.b, false, 'false is not stored'); assert.equal(byId.b.two_layer, true);
  assert.equal(byId.c.two_layer, true);
  const t = m.totals;
  assert.ok(Math.abs(t.area_two_story_sqft - byId.a.area_sqft) < 0.01);
  assert.ok(Math.abs(t.area_two_layer_sqft - (byId.b.area_sqft + byId.c.area_sqft)) < 0.01);
  assert.ok(Math.abs(t.area_flat_sqft - 200) < 0.2, `flat ${t.area_flat_sqft}`);
  assert.ok(Math.abs(t.area_pitched_sqft + t.area_flat_sqft - t.area_sqft) < 0.02, 'pitched + flat = total');
  assert.ok(G.MEASURE_KEYS.includes('area_flat_sqft') && G.MEASURE_KEYS.includes('area_pitched_sqft'), 'RF-01 (2026-10-30): pitched and flat area are contract fields; two-story and two-layer stay report-only');
  const none = measure();
  assert.equal(none.totals.area_two_story_sqft, undefined, 'a plain measure keeps the old totals shape'); assert.equal(none.totals.area_two_layer_sqft, undefined);
  assert.equal(G.areaLines(none.facets).area_two_story_sqft, 0);
  assert.deepEqual(G.areaLines([]), { area_flat_sqft: 0, area_pitched_sqft: 0, area_two_story_sqft: 0, area_two_layer_sqft: 0 });
});

test('the totals page prints the area lines, two-story and two-layer included', async () => {
  const m = measure({ a: { two_story: true }, b: { two_layer: true } });
  const buf = await P.measureReportPdf(m, {});
  const totalsPage = 3; // cover, diagram, facet summary, totals (2026-12-16: facets share one summary page)
  const txt = await pageText(buf, totalsPage);
  for (const w of ['Roof area lines', 'Two-story', 'Two-layer', 'Flat (0/12)', 'Pitched']) assert.ok(txt.includes(hex(w)), w);
  assert.ok(txt.includes(hex(Math.round(m.totals.area_two_story_sqft).toLocaleString('en-US'))), 'two-story number');
});

test('page picker: only the chosen pages are drawn, in report order, and numbered 1 of N', async () => {
  const m = measure();
  const all = await P.measureReportPdf(m, {});
  assert.equal(await pages(all), 5, 'cover + diagram + facet summary + totals + materials; no ventilation unless asked');
  const some = await P.measureReportPdf(m, { pages: ['totals', 'cover'] });
  assert.equal(await pages(some), 2);
  const t0 = await pageText(some, 0); assert.ok(t0.includes(hex('Roof measurement report')), 'cover first (report order, not pick order)');
  assert.ok(t0.includes(hex('page 1 of 2')));
  assert.equal(await pages(await P.measureReportPdf(m, { pages: ['facets'] })), 1, 'the facet summary is a single page');
  await assert.rejects(P.measureReportPdf(m, { pages: ['structures'] }), /at least one page/, 'a selection that yields no page is refused, not an empty PDF');
  assert.deepEqual(M.reportPagesOf('totals,cover'), ['cover', 'totals']);
  assert.deepEqual(M.reportPagesOf(['materials', 'materials']), ['materials']);
  assert.equal(M.reportPagesOf(null), null);
  for (const bad of [[], ['nope'], '[]', 5]) assert.throws(() => M.reportPagesOf(bad), (e) => e.statusCode === 400, JSON.stringify(bad));
});

test('page picker output is deterministic (a proposal hashes these bytes)', async () => {
  const m = measure({ a: { two_story: true } });
  const a = await P.measureReportPdf(m, { pages: ['cover', 'totals', 'ventilation'], ventilation: V.ventilationOf(m.facets) });
  const b = await P.measureReportPdf(m, { pages: ['cover', 'totals', 'ventilation'], ventilation: V.ventilationOf(m.facets) });
  assert.ok(a.equals(b));
});

test('ventilation: 1/150 of the pitched plan area, 1/300 with the 40-50 percent upper split, flat roofs left out, code cited, no price or product', () => {
  const m = measure();
  const v = V.ventilationOf(m.facets);
  const planPitched = m.facets.filter((f) => f.pitch > 0).reduce((a, f) => a + f.area_plan_sqft, 0);
  assert.ok(Math.abs(v.attic_sqft - planPitched) < 0.02 && Math.abs(v.attic_sqft - 1200) < 1, `attic ${v.attic_sqft}`);
  assert.ok(Math.abs(v.nfa_150_sqft - 8) < 0.02, `1/150 = 8 sq ft, got ${v.nfa_150_sqft}`);
  assert.ok(Math.abs(v.nfa_150_sqin - 1152) < 3);
  assert.ok(Math.abs(v.nfa_300_sqft - 4) < 0.02 && Math.abs(v.nfa_300_sqin - 576) < 2);
  assert.ok(Math.abs(v.upper_min_sqin - 576 * 0.4) < 1.5 && Math.abs(v.upper_max_sqin - 576 * 0.5) < 1.5);
  assert.ok(Math.abs(v.lower_min_sqin - 576 * 0.5) < 1.5 && Math.abs(v.lower_max_sqin - 576 * 0.6) < 1.5);
  assert.match(v.rule, /R806\.2/); assert.match(v.rule, /1\/150/); assert.match(v.exceptions, /1\/300/); assert.match(v.exceptions, /40 to 50 percent/);
  assert.match(v.caution, /code edition your jurisdiction enforces/);
  assert.ok(!/\$|price|brand|model|per piece/i.test(JSON.stringify(v)), 'no product claims or prices');
  assert.equal(V.ventilationOf([{ pitch: 0, area_plan_sqft: 500 }]).attic_sqft, 0, 'a flat roof has no attic to size');
});

test('ventilation page: off by default, drawn when passed, says what to check', async () => {
  const m = measure();
  assert.equal(await pages(await P.measureReportPdf(m, {})), 5); // 2026-12-16: facet summary page replaces a page per facet
  const buf = await P.measureReportPdf(m, { ventilation: V.ventilationOf(m.facets) });
  assert.equal(await pages(buf), 6);
  const txt = await pageText(buf, 5);
  for (const w of ['Attic ventilation', 'IRC R806.2', 'code edition your jurisdiction enforces', '1/150']) assert.ok(txt.includes(hex(w)), w);
  const flatOnly = await P.measureReportPdf(M_flat(), { pages: ['ventilation'], ventilation: V.ventilationOf(M_flat().facets) });
  assert.ok((await pageText(flatOnly, 0)).includes(hex('no attic space to size')));
});
function M_flat() { const facets = M.facetsOf([{ ...SPEC[2], id: 'c' }]); return { id: 9, job: {}, source: 'draw', status: 'final', accuracy: 'unverified', ...M.recompute(facets, {}), drive_file_id: null }; }

test('per-brand materials: one block per catalog category with a quantity per waste level; area items follow the level, linear items keep their own waste', () => {
  const item = (o) => ({ type: 'material', active: 1, measure_key: 'squares', coverage: 3, unit: 'bundle', waste_pct: 0, ...o });
  const catalog = [
    item({ name: 'Shingle A', category: 'Brand One' }), item({ name: 'Shingle B', category: 'Brand Two', coverage: 4 }),
    item({ name: 'Ridge cap A', category: 'Brand One', measure_key: 'ridge_ft', coverage: 20, unit: 'bundle', waste_pct: 5 }),
    item({ name: 'Loose item', category: '' }),
  ];
  const t = measure().totals;
  const e = M.materialEstimate(t, 10, catalog);
  assert.deepEqual(e.levels, [0, 10, 15, 20]);
  assert.deepEqual(e.by_brand.map((b) => b.category), ['Brand One', 'Brand Two', 'Other']);
  const a = e.by_brand[0].items.find((i) => i.name === 'Shingle A');
  assert.deepEqual(a.qty, e.levels.map((w) => Math.ceil(Number((t.squares * (1 + w / 100) / 3).toFixed(6)))));
  const ridge = e.by_brand[0].items.find((i) => i.name === 'Ridge cap A');
  assert.equal(new Set(ridge.qty).size, 1, 'a linear item ignores the roof-waste level and keeps its own 5 %');
  assert.equal(ridge.qty[0], Math.ceil(Number((t.ridge_ft * 1.05 / 20).toFixed(6))));
  assert.equal(M.materialEstimate(t, 10, [item({ name: 'x' })]).by_brand.length, 0, 'no categories -> the old flat list');
  assert.equal(M.materialEstimate(t, 10, [item({ name: 'x' })]).catalog.length, 1);
});

test('the materials page shows the brand blocks with their waste columns', async () => {
  const m = measure();
  const catalog = [{ type: 'material', active: 1, measure_key: 'squares', coverage: 3, unit: 'bundle', waste_pct: 0, name: 'Shingle A', category: 'Brand One' }];
  const buf = await P.measureReportPdf(m, { pages: ['materials'], materials: M.materialEstimate(m.totals, 10, catalog) });
  const txt = await pageText(buf, 0);
  for (const w of ['Quantities by brand and waste level', 'Brand One', 'Shingle A', '15%', '20%']) assert.ok(txt.includes(hex(w)), w);
});

test('imported measure: the report and CSV say "imported from GAF QuickMeasure"; no KyFromAbove credit', async () => {
  const xml = `<QM><LOCATION lat="37.75" long="-84.29"/><POINTS><POINT id="1" data="0,0,0"/><POINT id="2" data="30,0,0"/><POINT id="3" data="30,20,0"/><POINT id="4" data="0,20,0"/></POINTS>
    <LINES><LINE id="1" path="1,2" type="EAVE"/><LINE id="2" path="2,3" type="RAKE"/><LINE id="3" path="3,4" type="EAVE"/><LINE id="4" path="4,1" type="RAKE"/></LINES><FACES><FACE id="F"><POLYGON path="1,2,3,4" pitch="0" size="600"/></FACE></FACES></QM>`;
  const built = buildGafMeasure(parseGaf(xml), {});
  const m = { id: 11, job: { job_code: '26-10-Test' }, source: 'import_gaf', status: 'final', accuracy: 'unverified', facets: built.facets, edges: built.edges, totals: built.totals, waste_pct_recommended: built.waste_pct_recommended, drive_file_id: null, import_meta: built.meta };
  const buf = await P.measureReportPdf(m, {});
  const cover = await pageText(buf, 0);
  assert.ok(cover.includes(hex('Imported from a GAF QuickMeasure report')), 'footer');
  assert.ok(!cover.includes(hex('Imagery: KyFromAbove')));
  assert.ok(!cover.includes(hex('UNVERIFIED')), 'the report carries no stamp');
  assert.ok(cover.includes(hex('imported')), 'header kind');
  assert.equal(built.totals.area_sqft, 600);
  assert.equal(P.isImportSource('import_gaf'), true); assert.equal(P.isImportSource('draw'), false); assert.equal(P.isImportSource('draw+lidar'), false); assert.equal(P.isImportSource('manual'), false);
});
