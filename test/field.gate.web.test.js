// test/field.gate.web.test.js — the measure accuracy gate inside the app: GET/POST /field/measure/gate (src/routes/measure-gate.js).
// Owner only (403 otherwise), CSRF through the real browser helper, 256 KB cap, malformed files refused, a dry run writes nothing,
// four drawn final measures become verified only when the dry run box is off, an imported GAF measure never counts, and the
// uploaded bytes (and the `addr` field) are never persisted or echoed. Synthetic coordinates and names only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-gate-web-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const Gate = await import('../src/field/measure-gate.js');
const GateRoute = await import('../src/routes/measure-gate.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const O = [-84.29, 37.75];
const MARK = 'ZZ-UPLOAD-MARKER-ZZ';
const ADDR = '9 Secret Lane';

function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const m = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [workspaceId, `crew-${email}`, hashPassword('longenough123'), 'Crew Member', 'member']);
  const crew = createBrowser(app, { cookie: `rh_session=${session(m.insertId, workspaceId)}` });
  const post = (browser, { json, raw, dry = true, fields = {} }) => {
    const data = raw !== undefined ? Buffer.from(raw) : Buffer.from(JSON.stringify(json));
    const mp = multipart({ ...(dry ? { dry_run: '1' } : {}), ...fields }, [{ name: 'benchmarks', filename: 'bench.json', type: 'application/json', data }]);
    return browser.request({ method: 'POST', url: '/field/measure/gate', payload: mp.payload, headers: mp.headers });
  };
  return { workspaceId, scope, b, crew, post };
}
async function roof(t, i) {
  const origin = G.offsetLngLat(O, i * 1000, 0);
  const job = await field.createJobTx(t.scope, { customer_name: `Gate Roof ${i}` });
  const loc = await M.setJobLocation(t.scope, { job_id: job.id, lat: origin[1], lng: origin[0] });
  const made = await M.createMeasure(t.scope, { job_id: job.id, source: 'draw' });
  const off = (e, n) => G.offsetLngLat(origin, e, n);
  const row = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [{ id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), origin], pitch: 6 }, { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 }], edges: [] });
  await M.finalizeMeasure(t.scope, { id: made.id, revision: row.revision });
  return { measureId: made.id, lat: loc.lat, lng: loc.lng };
}
const benchFor = (r, i, o = {}) => ({ id: `W${i + 1}`, addr: ADDR, lat: r.lat + 0.00005, lng: r.lng, area_sqft: 1350, by_pitch: { 6: 1350 }, ...o });
const verifiedCount = async () => Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE accuracy='verified'")).n);
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const docsDir = path.join(config.root, 'docs', 'measure');
const gateFiles = () => (fs.existsSync(docsDir) ? fs.readdirSync(docsDir).filter(f => f.startsWith('gate-')) : []);

test('GET: the owner sees the form with the dry run box checked; a member gets 403; the POST is 403 for a member and nothing runs', async () => {
  const t = await tenant('gw1@example.com');
  const page = await t.b.get('/field/measure/gate');
  assert.equal(page.statusCode, 200, page.body);
  assert.match(page.body, /Dry run \(check only, write nothing\)/); assert.match(page.body, /name="dry_run" value="1" checked/);
  assert.match(page.body, /enctype="multipart\/form-data"/); assert.match(page.body, /name="_csrf"/);
  assert.equal((await t.crew.get('/field/measure/gate')).statusCode, 403);
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const denied = await t.post(t.crew, { json: roofs.map((r, i) => benchFor(r, i)), dry: false });
  assert.equal(denied.statusCode, 403); assert.equal(await verifiedCount(), 0);
  const anon = await createBrowser(app).get('/field/measure/gate');
  assert.ok([401, 302].includes(anon.statusCode), `anonymous: ${anon.statusCode}`);
});

test('the links: the Measure page and the Instant Estimator point the owner at the gate page', async () => {
  const t = await tenant('gw2@example.com');
  const measure = await t.b.get(`/field/measure?project=${t.scope.projectId}`);
  assert.equal(measure.statusCode, 200); assert.match(measure.body, /href="\/field\/measure\/gate"/);
  const est = await t.b.get(`/field/estimator?project=${t.scope.projectId}`);
  assert.equal(est.statusCode, 200); assert.match(est.body, /href="\/field\/measure\/gate"/); assert.ok(!/scripts\/measure-gate\.mjs/.test(est.body));
  assert.ok(!/href="\/field\/measure\/gate"/.test((await t.crew.get(`/field/estimator?project=${t.scope.projectId}`)).body), 'a member is not pointed at an owner page');
});

test('refused files: none, empty, over 256 KB, not JSON, no roofs, missing key — each a clean 4xx with nothing verified', async () => {
  const t = await tenant('gw3@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const none = multipart({ dry_run: '1' }, []);
  const r0 = await t.b.request({ method: 'POST', url: '/field/measure/gate', payload: none.payload, headers: none.headers });
  assert.equal(r0.statusCode, 400); assert.match(r0.body, /Choose the benchmarks JSON file/);
  assert.equal((await t.post(t.b, { raw: '' })).statusCode, 400);
  const big = await t.post(t.b, { raw: JSON.stringify({ roofs: [], pad: 'x'.repeat(GateRoute.MAX_BENCHMARK_BYTES) }) });
  assert.equal(big.statusCode, 413); assert.match(big.body, /larger than 256 KB/);
  const junk = await t.post(t.b, { raw: '{not json' }); assert.equal(junk.statusCode, 400); assert.match(junk.body, /not valid JSON/);
  const empty = await t.post(t.b, { json: { roofs: [] } }); assert.equal(empty.statusCode, 400); assert.match(empty.body, /no roofs/);
  const lacks = await t.post(t.b, { json: [benchFor(roofs[0], 0, { area_sqft: undefined })], dry: false }); assert.equal(lacks.statusCode, 400); assert.match(lacks.body, /lacks area_sqft/);
  assert.ok(!lacks.body.includes(ADDR));
  assert.equal(await verifiedCount(), 0);
});

test('dry run: PASS shown, nothing verified, no report file; real run: the four drawn measures become verified; a missing CSRF token is refused', async () => {
  const t = await tenant('gw4@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const json = { source: MARK, roofs: roofs.map((r, i) => benchFor(r, i)) };
  const filesBefore = gateFiles();
  const dry = await t.post(t.b, { json, dry: true });
  assert.equal(dry.statusCode, 200, dry.body);
  assert.match(dry.body, /Result: PASS \(4 of 4 benchmark roofs pass\)/); assert.match(dry.body, /dry run/);
  assert.equal(await verifiedCount(), 0); assert.deepEqual(gateFiles(), filesBefore);
  const real = await t.post(t.b, { json, dry: false });
  assert.equal(real.statusCode, 200, real.body);
  assert.match(real.body, /4 measures marked verified/);
  assert.equal(await verifiedCount(), 4);
  const ids = (await q("SELECT id FROM field_measures WHERE accuracy='verified'")).map(r => Number(r.id)).sort((a, b) => a - b);
  assert.deepEqual(ids, roofs.map(r => r.measureId).sort((a, b) => a - b));
  assert.deepEqual(gateFiles(), filesBefore, 'the web route writes no docs/measure file');
  const mp = multipart({}, [{ name: 'benchmarks', filename: 'b.json', type: 'application/json', data: Buffer.from(JSON.stringify(json)) }]);
  const nocsrf = await app.inject({ method: 'POST', url: '/field/measure/gate', payload: mp.payload, headers: { ...mp.headers, cookie: `rh_session=${session(t.scope.userId, t.workspaceId)}` } });
  assert.equal(nocsrf.statusCode, 403);
});

test('a failing set (one roof off) stays unverified even with the dry run box off; fewer than four never verifies', async () => {
  const t = await tenant('gw5@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const off = await t.post(t.b, { json: roofs.map((r, i) => benchFor(r, i, i === 2 ? { area_sqft: 1500, by_pitch: { 6: 1500 } } : {})), dry: false });
  assert.equal(off.statusCode, 200); assert.match(off.body, /Result: FAIL \(3 of 4 benchmark roofs pass\)/);
  const three = await t.post(t.b, { json: roofs.slice(0, 3).map((r, i) => benchFor(r, i)), dry: false });
  assert.match(three.body, /needs 4 benchmark roofs/); assert.equal(await verifiedCount(), 0);
});

test('an imported GAF measure never counts: three drawn plus one import_gaf is a FAIL and nothing is verified', async () => {
  const t = await tenant('gw6@example.com');
  const roofs = []; for (let i = 0; i < 3; i++) roofs.push(await roof(t, i));
  const origin = G.offsetLngLat(O, 7000, 0);
  const job = await field.createJobTx(t.scope, { customer_name: 'Imported Roof' });
  const loc = await M.setJobLocation(t.scope, { job_id: job.id, lat: origin[1], lng: origin[0] });
  const totals = JSON.stringify({ area_sqft: 1350, by_pitch: [{ pitch: 6, area_sqft: 1350 }] });
  const made = await M.createMeasure(t.scope, { job_id: job.id, source: 'draw' });
  await q("UPDATE field_measures SET status='final', source='import_gaf', totals=? WHERE id=?", [totals, made.id]);
  const sets = [...roofs.map((r, i) => benchFor(r, i)), benchFor(loc, 3)];
  const res = await t.post(t.b, { json: sets, dry: false });
  assert.equal(res.statusCode, 200); assert.match(res.body, /no final drawn measure on the matched job/); assert.match(res.body, /Result: FAIL \(3 of 4/);
  assert.equal(await verifiedCount(), 0);
  assert.notEqual((await one('SELECT accuracy FROM field_measures WHERE id=?', [made.id])).accuracy, 'verified');
});

test('the upload is never stored or echoed: no file under the storage dir holds it, the address and marker are not in the response', async () => {
  const t = await tenant('gw7@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const res = await t.post(t.b, { json: { source: MARK, roofs: roofs.map((r, i) => benchFor(r, i)) }, dry: false });
  assert.equal(res.statusCode, 200);
  for (const s of [MARK, ADDR, 'bench.json']) assert.ok(!res.body.includes(s), `response must not echo ${s}`);
  for (const f of walk(tmp)) { const buf = fs.readFileSync(f); assert.ok(!buf.includes(MARK) && !buf.includes(ADDR), `${f} must not hold the upload`); }
  for (const f of gateFiles()) assert.ok(!fs.readFileSync(path.join(docsDir, f), 'utf8').includes(ADDR));
  const rows = JSON.stringify(await q('SELECT * FROM field_measures'));
  assert.ok(!rows.includes(MARK) && !rows.includes(ADDR));
});

test('parseBenchmarks takes text as well as a parsed value; loadBenchmarks keeps its file API; runGate writeReport:false writes no file', async () => {
  const text = JSON.stringify({ roofs: [{ id: 'P1', addr: ADDR, lat: 37.75, lng: -84.29, area_sqft: 1000, by_pitch: { 6: 1000 } }] });
  assert.deepEqual(Gate.parseBenchmarks(text), Gate.parseBenchmarks(JSON.parse(text)));
  assert.equal(Gate.parseBenchmarks(`﻿${text}`).length, 1);
  assert.throws(() => Gate.parseBenchmarks('nope'), /not valid JSON/);
  const f = path.join(tmp, 'b.json'); fs.writeFileSync(f, text);
  assert.equal(Gate.loadBenchmarks(f)[0].id, 'P1');
  const t = await tenant('gw8@example.com');
  const outDir = fs.mkdtempSync(path.join(tmp, 'out-'));
  const out = await Gate.runGate({ benchmarks: Gate.parseBenchmarks(text), workspaceId: t.workspaceId, writeReport: false, outDir });
  assert.equal(out.file, null); assert.deepEqual(fs.readdirSync(outDir), []);
});
