// test/field.gate.test.js — the measure accuracy gate (spec Success #1; contracts §4 "Gate"). Pure comparison first, then
// runGate() against final drawn measures on jobs located by setJobLocation, then the CLI. Benchmarks here are synthetic (a
// 40 × 30 gable at 6/12 = 1,341.64 sq ft at 37.75,-84.29 and 1,000 ft steps east); the real file stays outside the repo.
// Every benchmark carries an `addr` so the tests can prove the report never prints it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dbAvailable, resetTables } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-gate-'));
process.env.FILE_STORAGE_DIR = tmp;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const M = await import('../src/field/measure.js');
const G = await import('../src/field/geometry.js');
const Gate = await import('../src/field/measure-gate.js');

const root = path.resolve(import.meta.dirname, '..');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(tmp, { recursive: true, force: true }); });
beforeEach(resetTables);

const O = [-84.29, 37.75];
const gableTotals = () => {
  const off = (e, n) => G.offsetLngLat(O, e, n);
  const f = M.facetsOf([{ id: 'a', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 6 }, { id: 'b', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 }]);
  return M.recompute(f, {}).totals;
};
const bench = (o = {}) => ({ id: 'T1', addr: '1 Secret Lane', lat: 37.75, lng: -84.29, area_sqft: 1350, by_pitch: { 6: 1350 }, lines_ft: { EAVE: 140, RIDGE: 40, CHIMNEY: 12 }, faces: 2, ...o });

test('compareToBenchmark: a match passes; a GAF bucket under 1 % of the roof is reported, not gated; lines and faces are reported', () => {
  const t = gableTotals();
  const r = Gate.compareToBenchmark(t, bench());
  assert.equal(r.pass, true);
  const area = r.rows.find(x => x.check === 'area_sqft');
  assert.deepEqual([area.gated, area.pass, area.limit], [true, true, '±3 %']); assert.match(area.diff, /^-0\.6\d %$/);
  const p6 = r.rows.find(x => x.check === 'pitch 6/12'); assert.deepEqual([p6.gated, p6.pass], [true, true]);
  const tiny = Gate.compareToBenchmark(t, bench({ area_sqft: 1359, by_pitch: { 0: 9, 6: 1350 } }));
  assert.equal(tiny.pass, true, 'a 9 sq ft flat bucket (0.7 %) never blocks the gate');
  assert.deepEqual(tiny.rows.find(x => x.check === 'pitch 0/12').gated, false);
  const eave = r.rows.find(x => x.check === 'eave ft'); assert.deepEqual([eave.gated, eave.pass], [false, null]); assert.ok(Math.abs(eave.ours - 140) < 0.2, 'six untagged outer edges count as eave');
  assert.equal(r.rows.find(x => x.check === 'chimney ft').ours, 'no counterpart');
  assert.deepEqual(r.rows.find(x => x.check === 'faces'), { check: 'faces', gaf: 2, ours: 2, diff: 0, limit: 'reported', gated: false, pass: null });
});

test('compareToBenchmark fixtures that must fail: area 4 % off, pitch 2/12 off, share 20 points off, no measure at all', () => {
  const t = gableTotals();
  const area = Gate.compareToBenchmark(t, bench({ area_sqft: 1290, by_pitch: { 6: 1290 } }));
  assert.equal(area.pass, false); assert.equal(area.rows.find(x => x.check === 'area_sqft').pass, false);
  const pitch = Gate.compareToBenchmark(t, bench({ by_pitch: { 8: 1350 } }));
  assert.equal(pitch.pass, false); assert.equal(pitch.rows.find(x => x.check === 'pitch 8/12').ours, 'no facet within 1/12');
  const share = Gate.compareToBenchmark(t, bench({ by_pitch: { 6: 945, 10: 405 } }));
  assert.equal(share.pass, false, '70 % vs our 100 % at 6/12 is 30 points off; 10/12 has nothing');
  const none = Gate.compareToBenchmark(null, bench());
  assert.equal(none.pass, false); assert.equal(none.rows.find(x => x.check === 'area_sqft').ours, 0);
});

test('parseBenchmarks: accepts { roofs } or a list, drops addr, refuses a missing key without echoing the address', () => {
  const list = Gate.parseBenchmarks({ source: 'GAF', roofs: [bench()] });
  assert.equal(list.length, 1); assert.equal(list[0].addr, undefined); assert.equal(list[0].id, 'T1');
  assert.equal(Gate.parseBenchmarks([bench()]).length, 1);
  assert.throws(() => Gate.parseBenchmarks({ roofs: [] }), /no roofs/);
  assert.throws(() => Gate.parseBenchmarks([bench({ area_sqft: undefined })]), (e) => /Benchmark 1 lacks area_sqft/.test(e.message) && !/Secret/.test(e.message));
  assert.throws(() => Gate.loadBenchmarks(path.join(tmp, 'missing.json')), /Cannot read the benchmarks file/);
  assert.ok(Gate.distanceM(37.75, -84.29, 37.75027, -84.29) > 29 && Gate.distanceM(37.75, -84.29, 37.75027, -84.29) < 31, '0.00027° of latitude ≈ 30 m');
});

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, scope: { workspaceId, projectId: p.insertId, userId } };
}
// One final drawn gable per job, each job located 1,000 ft further east.
async function roof(t, i, { source = 'draw' } = {}) {
  const origin = G.offsetLngLat(O, i * 1000, 0);
  const job = await field.createJobTx(t.scope, { customer_name: `Gate Roof ${i}` });
  const loc = await M.setJobLocation(t.scope, { job_id: job.id, lat: origin[1], lng: origin[0] });
  const made = await M.createMeasure(t.scope, { job_id: job.id, source });
  let row;
  if (source === 'manual') row = await M.setManualTotals(t.scope, { id: made.id, revision: 1, totals: { area_sqft: '1350', pitch: '6' } });
  else {
    const off = (e, n) => G.offsetLngLat(origin, e, n);
    row = await M.saveMeasure(t.scope, { id: made.id, revision: 1, facets: [{ id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [off(0, 15), off(40, 15), off(40, 0), origin], pitch: 6 }, { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 6 }], edges: [] });
  }
  await M.finalizeMeasure(t.scope, { id: made.id, revision: row.revision });
  return { job, measureId: made.id, lat: loc.lat, lng: loc.lng };
}
const benchFor = (r, i, o = {}) => bench({ id: `T${i + 1}`, addr: `${i + 1} Secret Lane`, lat: r.lat + 0.00005, lng: r.lng, ...o });

test('runGate: four matching roofs pass; a dry run writes nothing; the real run writes the report and verifies exactly those four', async () => {
  const t = await tenant('gate1@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const benchmarks = Gate.parseBenchmarks(roofs.map((r, i) => benchFor(r, i)));
  const outDir = fs.mkdtempSync(path.join(tmp, 'out-'));
  const dry = await Gate.runGate({ benchmarks, workspaceId: t.workspaceId, dryRun: true, date: '2026-10-04', outDir });
  assert.equal(dry.pass, true); assert.equal(dry.file, null); assert.deepEqual(dry.verified, []);
  assert.deepEqual(fs.readdirSync(outDir), []);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE accuracy='verified'")).n), 0);
  for (const s of ['Secret', roofs[0].lat.toFixed(4), roofs[0].job.job_code, 'Gate Roof']) assert.ok(!dry.report.includes(s), `report must not print ${s}`);
  assert.match(dry.report, /^# Measure accuracy gate — 2026-10-04/); assert.match(dry.report, /Result: PASS \(4 of 4 benchmark roofs pass\)/); assert.match(dry.report, /dry run/);
  const real = await Gate.runGate({ benchmarks, workspaceId: t.workspaceId, date: '2026-10-04', outDir });
  assert.equal(real.pass, true); assert.equal(real.file, path.join(outDir, 'gate-2026-10-04.md'));
  assert.deepEqual(real.verified.sort((a, b) => a - b), roofs.map(r => r.measureId).sort((a, b) => a - b));
  const rows = await q('SELECT id, accuracy, pdf_path FROM field_measures ORDER BY id');
  assert.ok(rows.every(r => r.accuracy === 'verified' && r.pdf_path === null), 'verified, and the stamped PDF is invalidated');
  const md = fs.readFileSync(real.file, 'utf8');
  assert.match(md, /## T1 → measure #\d+ — PASS/); assert.ok(!md.includes('Secret'));
});

test('runGate fixtures that must fail: one roof off → FAIL and nothing verified; unmatched and typed measures never count; fewer than four never verifies', async () => {
  const t = await tenant('gate2@example.com');
  const roofs = []; for (let i = 0; i < 4; i++) roofs.push(await roof(t, i));
  const outDir = fs.mkdtempSync(path.join(tmp, 'out-'));
  const off = Gate.parseBenchmarks(roofs.map((r, i) => benchFor(r, i, i === 2 ? { area_sqft: 1500, by_pitch: { 6: 1500 } } : {})));
  const res = await Gate.runGate({ benchmarks: off, workspaceId: t.workspaceId, date: '2026-10-04', outDir });
  assert.equal(res.pass, false); assert.deepEqual(res.verified, []);
  assert.equal(res.roofs.find(r => r.id === 'T3').pass, false); assert.match(fs.readFileSync(res.file, 'utf8'), /Result: FAIL \(3 of 4 benchmark roofs pass\)/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE accuracy='verified'")).n), 0);
  const typed = await roof(t, 9, { source: 'manual' });
  const odd = Gate.parseBenchmarks([benchFor(roofs[0], 0), benchFor(roofs[1], 1), benchFor(typed, 2), bench({ id: 'T4', lat: 38.5, lng: -83.5 })]);
  const res2 = await Gate.runGate({ benchmarks: odd, workspaceId: t.workspaceId, dryRun: true, date: '2026-10-04', outDir });
  assert.equal(res2.roofs.find(r => r.id === 'T3').reason, 'no final drawn measure on the matched job');
  assert.equal(res2.roofs.find(r => r.id === 'T4').reason, 'no job within 30 m');
  assert.equal(res2.pass, false);
  const three = Gate.parseBenchmarks(roofs.slice(0, 3).map((r, i) => benchFor(r, i)));
  const res3 = await Gate.runGate({ benchmarks: three, workspaceId: t.workspaceId, dryRun: true, date: '2026-10-04', outDir });
  assert.ok(res3.roofs.every(r => r.pass)); assert.equal(res3.pass, false); assert.match(res3.report, /needs 4 benchmark roofs/);
});

test('CLI: no --workspace → exit 2; a dry run over a failing benchmark file → exit 1, FAIL on stdout, no address, nothing written', async () => {
  const t = await tenant('gate3@example.com');
  const r0 = await roof(t, 0);
  const file = path.join(tmp, 'bench.json');
  fs.writeFileSync(file, JSON.stringify({ roofs: [benchFor(r0, 0, { area_sqft: 2000, by_pitch: { 6: 2000 } })] }));
  const run = args => spawnSync(process.execPath, ['scripts/measure-gate.mjs', ...args], { cwd: root, env: process.env, encoding: 'utf8' });
  const bad = run([`--benchmarks=${file}`]);
  assert.equal(bad.status, 2); assert.match(bad.stderr, /--workspace=<id>/);
  const dry = run([`--workspace=${t.workspaceId}`, `--benchmarks=${file}`, '--dry-run']);
  assert.equal(dry.status, 1, dry.stderr); assert.match(dry.stdout, /Result: FAIL/); assert.ok(!dry.stdout.includes('Secret')); assert.match(dry.stdout, /Dry run: nothing written\./);
  assert.equal(fs.existsSync(path.join(root, 'docs', 'measure', `gate-${new Date().toISOString().slice(0, 10)}.md`)), false);
});

test('runGate fixture that must fail: two benchmarks matched to the same measure count once, so four benchmarks over three roofs never verify', async () => {
  const t = await tenant('gate4@example.com');
  const roofs = []; for (let i = 0; i < 3; i++) roofs.push(await roof(t, i));
  const outDir = fs.mkdtempSync(path.join(tmp, 'out-'));
  const twice = Gate.parseBenchmarks([...roofs.map((r, i) => benchFor(r, i)), benchFor(roofs[0], 3)]);
  const res = await Gate.runGate({ benchmarks: twice, workspaceId: t.workspaceId, date: '2026-10-04', outDir });
  assert.equal(res.pass, false); assert.deepEqual(res.verified, []);
  assert.equal(res.roofs.find(r => r.id === 'T4').reason, 'measure already matched by another benchmark');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_measures WHERE accuracy='verified'")).n), 0);
});
