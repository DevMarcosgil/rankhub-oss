// test/field.imagery-sources.test.js — imagery picked by where the roof is (2026-10-30, Marcos: a job in Crown City, Ohio showed a
// black map: the point sat inside the Kentucky service's bounding rectangle but outside its footprint, so the state server
// answered a solid black no-data JPEG and the page never said anything). Kentucky keeps the 3-inch KyFromAbove service;
// Ohio gets the state's public OSIP "most current" ImageServer (maps.ohio.gov); anywhere else is 502 before any upstream call.
// DB-free: createImageryProxy with a fake fetch and a temp dir, plus the page descriptor and the PDF credit line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-imagery-src-'));
process.env.FILE_STORAGE_DIR = tmp;
const S = await import('../src/field/imagery-sources.js');
const R = await import('../src/routes/measure.js');
const { imageryDescriptor } = await import('../src/tools/field-roofr.js');
const { imageryLine } = await import('../src/field/pdf.js');

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1)]);
function fakeFetch() { const f = async (url, opts) => { f.calls.push({ url, opts }); return new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } }); }; f.calls = []; return f; }

const LEXINGTON = [-84.5037, 38.0406], CROWN_CITY_OH = [-82.301351, 38.533558], NASHVILLE = [-86.7816, 36.1627];

test('sourceFor: Kentucky → ky (3-inch KyFromAbove), just across the Ohio River → oh (OSIP), Nashville → null', () => {
  assert.equal(S.sourceFor(...LEXINGTON)?.key, 'ky');
  assert.equal(S.sourceFor(...CROWN_CITY_OH)?.key, 'oh');
  assert.equal(S.sourceFor(...NASHVILLE), null);
  assert.equal(S.SOURCES.ky.id, 'kyraster:Ky_KYAPED_Phase3_3IN_WGS84WM', 'the Kentucky id is what every existing measure row carries');
  assert.equal(S.SOURCES.oh.tile, 'https://maps.ohio.gov/image/rest/services/osip_most_current_cache/MapServer/tile');
  assert.deepEqual([S.SOURCES.ky.maxZ, S.SOURCES.oh.maxZ], [21, 20], 'the Ohio cache stops at z20 over Crown City (z21 → 404, checked 2026-10-30); MapLibre overzooms');
  assert.match(S.SOURCES.oh.attribution, /Ohio/);
});

test('proxy: a tile over Crown City, Ohio goes to the Ohio ImageServer, caches under imagery/oh/, and names Ohio in X-Imagery-Source', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'oh-')); const fetch = fakeFetch();
  const p = R.createImageryProxy({ fetch, dir });
  const a = await p.tile(20, 284567, 402486); // z20 tile over the Crown City job (2026-10-30)
  assert.equal(a.status, 200); assert.deepEqual(a.body, JPEG);
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, `${S.SOURCES.oh.tile}/20/402486/284567`, 'cached MapServer tile: /tile/{z}/{y}/{x}, 0.4 s instead of 50 s through exportImage');
  assert.match(a.headers['X-Imagery-Source'], /Ohio/);
  assert.ok(fs.existsSync(path.join(dir, 'imagery', 'oh', '20', '284567', '402486.jpg')), 'Ohio tiles never share the Kentucky cache path');
  const b = await p.tile(20, 284567, 402486);
  assert.equal(b.headers['X-Cache'], 'hit'); assert.equal(fetch.calls.length, 1);
});

test('proxy: a Kentucky tile still goes to kyraster.ky.gov and the legacy cache path; a tile outside both states is 502 outside_coverage with no fetch', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ky-')); const fetch = fakeFetch();
  const p = R.createImageryProxy({ fetch, dir });
  const ky = await p.tile(19, 139263, 201652);
  assert.equal(ky.status, 200); assert.ok(fetch.calls[0].url.startsWith(S.SOURCES.ky.exportImage + '?bbox='));
  assert.ok(fs.existsSync(path.join(dir, 'imagery', 'ky2', '19', '139263', '201652.jpg')), 'Kentucky tiles live under imagery/ky2 since the sharpened export (2026-10-31); the soft tiles under imagery/z/ are never served again');
  assert.match(ky.headers['X-Imagery-Source'], /KyFromAbove/);
  const ny = await p.tile(15, 9648, 12321);
  assert.equal(ny.status, 502); assert.deepEqual(ny.body, { error: 'imagery_unavailable', reason: 'outside_coverage' });
  assert.equal(fetch.calls.length, 1, 'no upstream call for a tile no source covers');
});

test('imageryDescriptor: the page credits the source under the job (Kentucky, Ohio, or none) and says whether LiDAR covers it', () => {
  const ky = imageryDescriptor({ lng: LEXINGTON[0], lat: LEXINGTON[1] });
  assert.equal(ky.id, S.SOURCES.ky.id); assert.equal(ky.attribution, 'Imagery: KyFromAbove'); assert.equal(ky.lidar, true);
  assert.deepEqual([ky.tiles, ky.tileSize, ky.min_z, ky.max_z], ['/field/imagery/{z}/{x}/{y}.jpg?s=ky', 256, 15, 21]);
  const oh = imageryDescriptor({ lng: CROWN_CITY_OH[0], lat: CROWN_CITY_OH[1] });
  assert.equal(oh.max_z, 20, 'the page never asks Ohio for z21');
  assert.equal(oh.id, S.SOURCES.oh.id); assert.match(oh.attribution, /Ohio/); assert.equal(oh.tiles, '/field/imagery/{z}/{x}/{y}.jpg?s=oh', 'the browser cache is keyed by source'); assert.equal(oh.lidar, false, 'the state LiDAR stops at the river: no pitch job, no Measure from the pin');
  const none = imageryDescriptor({ lng: NASHVILLE[0], lat: NASHVILLE[1] });
  assert.equal(none.id, null); assert.match(none.attribution, /No aerial imagery/); assert.equal(none.lidar, false);
});

test('PDF credit line names the source the measure was drawn on', () => {
  assert.equal(imageryLine('2023'), 'Imagery: KyFromAbove · 2023');
  assert.equal(imageryLine(null, S.SOURCES.ky.id), 'Imagery: KyFromAbove · Phase 3 (2022–2024)');
  assert.match(imageryLine(null, S.SOURCES.oh.id), /^Imagery: Ohio OSIP/);
});

test('view: the Measure from the pin button writes its disabled title unescaped (<%- not <%=), so the tooltip reads as words, not &quot;', () => {
  const src = fs.readFileSync(new URL('../views/tools/field-measure.ejs', import.meta.url), 'utf8');
  assert.match(src, /<button class="btn" type="submit"<%- j\.lat == null \|\| j\.lng == null \?/);
  assert.match(src, /!x\.imagery\.lidar \? ' disabled title="The Kentucky LiDAR does not cover this roof"'/);
});

test('proxy: Ohio above its cached zoom is 502 above_max_zoom with no fetch; a PNG tile (cache format MIXED) is served as image/png on miss and on hit', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ohz-'));
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300, 2)]);
  const fetch = async (url, opts) => { fetch.calls.push({ url, opts }); return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }); }; fetch.calls = [];
  const p = R.createImageryProxy({ fetch, dir });
  const deep = await p.tile(21, 569135, 804972);
  assert.equal(deep.status, 502); assert.deepEqual(deep.body, { error: 'imagery_unavailable', reason: 'above_max_zoom' }); assert.equal(fetch.calls.length, 0);
  const a = await p.tile(20, 284567, 402486);
  assert.equal(a.status, 200); assert.equal(a.headers['Content-Type'], 'image/png'); assert.deepEqual(a.body, PNG);
  const b = await p.tile(20, 284567, 402486);
  assert.equal(b.headers['X-Cache'], 'hit'); assert.equal(b.headers['Content-Type'], 'image/png'); assert.equal(fetch.calls.length, 1);
});
