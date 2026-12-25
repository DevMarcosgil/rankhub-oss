// test/field.imagery.test.js — the KyFromAbove imagery proxy: tile → EPSG:3857 bbox → state ImageServer exportImage → disk cache
// with an LRU cap. Unit tests drive createImageryProxy() with a fake fetch and a temp dir; HTTP tests go through the app with
// measureRouteDeps.fetch replaced. Expected bbox for z19/139263/201652 computed 2026-10-04 (tile width 76.437 m).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-imagery-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const R = await import('../src/routes/measure.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 1)]);
const jpegResponse = () => new Response(JPEG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
function fakeFetch(impl = () => jpegResponse()) { const f = async (url, opts) => { f.calls.push({ url, opts }); return impl(url, opts); }; f.calls = []; return f; }
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `expected ${b} ± ${tol}, got ${a}`);

test('tile math: z19/139263/201652 bbox, validity window 15–21, Kentucky extent, exact exportImage URL shape', () => {
  const bb = R.tileBbox(19, 139263, 201652);
  const want = [-9392658.473, 4623752.278, -9392582.036, 4623828.715];
  want.forEach((v, i) => near(bb[i], v, 0.01));
  near(bb[2] - bb[0], 76.437, 0.001);
  assert.deepEqual(R.validTile('19', '139263', '201652'), { z: 19, x: 139263, y: 201652 });
  assert.equal(R.validTile(14, 1, 1), null); assert.equal(R.validTile(22, 1, 1), null); assert.equal(R.validTile(15, 32768, 1), null); assert.equal(R.validTile(15, -1, 1), null); assert.equal(R.validTile('19.5', 1, 1), null);
  assert.equal(R.inExtent(R.tileBbox(15, 8711, 12668)), true, 'Richmond');
  assert.equal(R.inExtent(R.tileBbox(15, 9648, 12321)), false, 'New York');
  assert.equal(R.exportUrl(bb), `${R.IMAGE_SERVER}?bbox=-9392658.473,4623752.278,-9392582.036,4623828.715&bboxSR=3857&imageSR=3857&size=256,256&format=jpg&compressionQuality=90&renderingRule=${encodeURIComponent('{"rasterFunction":"Convolution","rasterFunctionArguments":{"Type":13}}')}&f=image`, 'quality 90 and the 3x3 sharpening kernel (Convolution type 13): the 2026-10-31 side-by-side on a Richmond roof');
  assert.equal(R.IMAGE_SERVER, 'https://kyraster.ky.gov/arcgis/rest/services/ImageServices/Ky_KYAPED_Phase3_3IN_WGS84WM/ImageServer/exportImage');
});

test('proxy: fetches once with a browser User-Agent, caches to FILE_STORAGE_DIR/imagery/ky2/z/x/y.jpg (the soft pre-2026-10-31 tiles under imagery/z/ are never served again), serves the second call from disk', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p1-')); const fetch = fakeFetch();
  const p = R.createImageryProxy({ fetch, dir });
  const a = await p.tile(19, 139263, 201652);
  assert.equal(a.status, 200); assert.deepEqual(a.body, JPEG); assert.equal(a.headers['Content-Type'], 'image/jpeg'); assert.equal(a.headers['Cache-Control'], 'private, max-age=86400'); assert.equal(a.headers['X-Cache'], 'miss');
  assert.equal(fetch.calls.length, 1); assert.match(fetch.calls[0].opts.headers['User-Agent'], /^Mozilla\/5\.0/); assert.equal(fetch.calls[0].url, R.exportUrl(R.tileBbox(19, 139263, 201652)));
  assert.ok(fs.existsSync(path.join(dir, 'imagery', 'ky2', '19', '139263', '201652.jpg')));
  assert.ok(!fs.existsSync(path.join(dir, 'imagery', '19', '139263', '201652.jpg')), 'the legacy soft-tile path is not written');
  const b = await p.tile('19', '139263', '201652');
  assert.equal(b.status, 200); assert.equal(b.headers['X-Cache'], 'hit'); assert.equal(fetch.calls.length, 1, 'second call never touches the state server');
});

test('proxy fixtures that must fail: 400 outside z 15–21, 502 outside Kentucky without a fetch, 502 on upstream error / non-image / tiny body / network failure', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p2-'));
  const calls = [];
  const fetch = fakeFetch((url) => { calls.push(url); if (calls.length === 1) return new Response('boom', { status: 500 }); if (calls.length === 2) return new Response('{"error":{}}', { status: 200, headers: { 'content-type': 'application/json' } }); if (calls.length === 3) return new Response(Buffer.alloc(10), { status: 200, headers: { 'content-type': 'image/jpeg' } }); throw new TypeError('fetch failed'); });
  const p = R.createImageryProxy({ fetch, dir });
  const bad = await p.tile(14, 1, 1); assert.equal(bad.status, 400); assert.equal(bad.body.error, 'bad_tile');
  const ny = await p.tile(15, 9648, 12321); assert.equal(ny.status, 502); assert.deepEqual(ny.body, { error: 'imagery_unavailable', reason: 'outside_coverage' }); assert.equal(calls.length, 0, 'no upstream call for a tile outside the service extent');
  const t = [19, 139263, 201652];
  const e1 = await p.tile(...t); assert.equal(e1.status, 502); assert.equal(e1.body.reason, 'upstream_500');
  const e2 = await p.tile(...t); assert.equal(e2.body.reason, 'upstream_type_application/json');
  const e3 = await p.tile(...t); assert.equal(e3.body.reason, 'upstream_empty');
  const e4 = await p.tile(...t); assert.match(e4.body.reason, /^fetch_failed: fetch failed/);
  assert.equal(fs.existsSync(path.join(dir, 'imagery', '19')), false, 'nothing cached on failure');
  for (const r of [e1, e2, e3, e4]) assert.equal(r.headers['Cache-Control'], 'no-store');
});

test('proxy evicts the oldest tiles once the cache exceeds IMAGERY_CACHE_MB (LRU by mtime)', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'p3-'));
  let clock = 1_700_000_000_000; const now = () => clock;
  const fetch = fakeFetch();
  // Cap ≈ 1,000 bytes; each tile is 304 bytes, so the fourth write must evict the oldest down to ≤ 90 % of the cap.
  const p = R.createImageryProxy({ fetch, dir, capMb: 1000 / 1048576, now });
  // Tiles must sit inside the Kentucky service extent (a tile outside it is refused before the cache): column x=139263 at
  // z19 (Richmond), rows 201651–201655.
  const X = 139263, Y = 201650;
  for (const i of [1, 2, 3, 4]) { clock += 61_000; assert.equal((await p.tile(19, X, Y + i)).status, 200); }
  const left = fs.readdirSync(path.join(dir, 'imagery', 'ky2', '19', String(X))).sort();
  assert.deepEqual(left, [`${Y + 3}.jpg`, `${Y + 4}.jpg`], 'oldest two evicted (2 × 304 = 608 ≤ 900 bytes)');
  // Three tiles (912 B) fit under the cap; the fourth write sweeps again. Tile 3 was written before 4 and 5 but read
  // after them, so LRU keeps it and evicts 4 and 5.
  clock += 61_000; await p.tile(19, X, Y + 5);
  clock += 61_000; assert.equal((await p.tile(19, X, Y + 3)).headers['X-Cache'], 'hit'); // a hit refreshes mtime
  clock += 61_000; await p.tile(19, X, Y + 6);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'imagery', 'ky2', '19', String(X))).sort(), [`${Y + 3}.jpg`, `${Y + 6}.jpg`], 'the refreshed tile survives, tiles 4 and 5 go');
});

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
}

test('HTTP: /field/imagery/:z/:x/:y.jpg needs a session, proxies through measureRouteDeps.fetch, answers 400/502 as JSON', async () => {
  const b = await tenant('img@example.com');
  const saved = { fetch: R.measureRouteDeps.fetch, dir: R.measureRouteDeps.dir };
  const fetch = fakeFetch(); R.measureRouteDeps.fetch = fetch; const httpDir = fs.mkdtempSync(path.join(tmp, 'http-')); R.measureRouteDeps.dir = () => httpDir;
  try {
    // The app-wide security hook answers an anonymous request: 401 JSON for a JSON client, 302 to /login otherwise (same as
    // the documents download route). Either way no tile is fetched.
    const anon = await app.inject({ url: '/field/imagery/19/139263/201652.jpg', headers: { accept: 'application/json' } });
    assert.equal(anon.statusCode, 401);
    assert.equal((await app.inject({ url: '/field/imagery/19/139263/201652.jpg' })).statusCode, 302);
    assert.equal(fetch.calls.length, 0, 'no upstream call for an anonymous request');
    const r = await b.get('/field/imagery/19/139263/201652.jpg');
    assert.equal(r.statusCode, 200); assert.equal(r.headers['content-type'], 'image/jpeg'); assert.equal(r.headers['cache-control'], 'private, max-age=86400'); assert.deepEqual(r.rawPayload, JPEG);
    const again = await b.get('/field/imagery/19/139263/201652.jpg');
    assert.equal(again.headers['x-cache'], 'hit'); assert.equal(fetch.calls.length, 1);
    const bad = await b.get('/field/imagery/9/1/1.jpg'); assert.equal(bad.statusCode, 400); assert.equal(bad.json().error, 'bad_tile');
    const ny = await b.get('/field/imagery/15/9648/12321.jpg'); assert.equal(ny.statusCode, 502); assert.equal(ny.json().error, 'imagery_unavailable');
    assert.equal((await b.get('/field/imagery/19/1/1.png')).statusCode, 404, 'only .jpg is a route');
  } finally { R.measureRouteDeps.fetch = saved.fetch; R.measureRouteDeps.dir = saved.dir; }
});
