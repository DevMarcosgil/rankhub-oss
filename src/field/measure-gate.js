// src/field/measure-gate.js — the measure accuracy gate (spec 2026-10-03 Success #1; contracts §4 "Gate"). compareToBenchmark()
// is pure: one of our totals against one GAF QuickMeasure benchmark. runGate() matches each benchmark to the newest FINAL drawn
// measure (source draw or draw+lidar; typed totals and imported vendor files never count) on a job within 30 m of the benchmark, writes
// docs/measure/gate-<date>.md with ids and numbers only (no address, no coordinates, no job code — job codes carry a surname),
// and sets accuracy='verified' on the matched measures only when at least four benchmarks are given and every one passes.
// Nothing else in the app writes 'verified'.
import fs from 'node:fs';
import path from 'node:path';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { round2 } from './geometry.js';

export const AREA_TOLERANCE = 0.03;     // total area within ±3 % of GAF
export const PITCH_TOLERANCE = 1;       // a GAF pitch bucket is matched by our facets within ±1/12 …
export const SHARE_TOLERANCE_PP = 10;   // … holding a share of the roof within ±10 percentage points of GAF's (decision 13)
export const MIN_GATED_SHARE = 0.01;    // a GAF bucket under 1 % of the roof is reported, not gated (decision 20)
export const MATCH_RADIUS_M = 30;
export const REQUIRED = 4;
// The only sources the gate counts. Typed totals ('manual') and imported vendor files ('import_gaf', 'import_eagleview', Roofr
// lane 4) are never measured here, so they never count toward the gate and never get accuracy='verified' from it.
export const GATE_SOURCES = ['draw', 'draw+lidar', 'auto']; // 'auto' (2026-10-30): measured from LiDAR around the pin; the gate is its proof. 'plan' (2026-10-31, PDF takeoff) is never gated.
export const BENCH_KEYS = ['id', 'lat', 'lng', 'area_sqft', 'by_pitch'];
// GAF line names → our totals keys. CHIMNEY, INVISIBLE and anything else are reported as "no counterpart".
export const LINE_MAP = { EAVE: 'eave_ft', RAKE: 'rake_ft', RIDGE: 'ridge_ft', HIP: 'hip_ft', VALLEY: 'valley_ft', STEPFLASH: 'step_ft', FLASHING: 'wall_ft', BEND: 'transition_ft' };

const pct = n => `${(n * 100).toFixed(2)} %`;
const pp = n => `${(n * 100).toFixed(1)} %`;

export function compareToBenchmark(totals, bench) {
  const rows = [];
  const gafArea = Number(bench.area_sqft), ours = Number(totals?.area_sqft || 0);
  const areaDiff = gafArea > 0 ? (ours - gafArea) / gafArea : Infinity;
  rows.push({ check: 'area_sqft', gaf: gafArea, ours: round2(ours), diff: pct(areaDiff), limit: '±3 %', gated: true, pass: Math.abs(areaDiff) <= AREA_TOLERANCE });
  const ourBuckets = (totals?.by_pitch || []).map(b => ({ pitch: Number(b.pitch), share: ours > 0 ? Number(b.area_sqft) / ours : 0 }));
  const gafBuckets = Object.entries(bench.by_pitch || {}).map(([p, a]) => ({ pitch: Number(p), share: gafArea > 0 ? Number(a) / gafArea : 0 })).sort((a, b) => a.pitch - b.pitch);
  for (const g of gafBuckets) {
    // Our facets within ±1/12 of the GAF pitch, summed (a GAF 10/12 plane may be ours at 9/12 and 10/12).
    const near = ourBuckets.filter(b => Math.abs(b.pitch - g.pitch) <= PITCH_TOLERANCE);
    const share = near.reduce((a, b) => a + b.share, 0);
    const gated = g.share >= MIN_GATED_SHARE;
    const pass = near.length > 0 && Math.abs(share - g.share) * 100 <= SHARE_TOLERANCE_PP;
    rows.push({ check: `pitch ${g.pitch}/12`, gaf: `${pp(g.share)} of area`, ours: near.length ? `${pp(share)} at ${near.map(b => `${b.pitch}/12`).join(', ')}` : 'no facet within 1/12', diff: near.length ? `${((share - g.share) * 100).toFixed(1)} pp` : '—', limit: '±1/12, ±10 pp', gated, pass: gated ? pass : null });
  }
  for (const [name, v] of Object.entries(bench.lines_ft || {})) {
    const key = LINE_MAP[name];
    const o = key ? round2(Number(totals?.[key] || 0)) : null;
    rows.push({ check: `${name.toLowerCase()} ft`, gaf: Number(v), ours: key ? o : 'no counterpart', diff: key ? round2(o - Number(v)) : '—', limit: 'reported', gated: false, pass: null });
  }
  if (bench.faces != null) {
    const f = Number(totals?.facets || 0);
    rows.push({ check: 'faces', gaf: Number(bench.faces), ours: f, diff: f - Number(bench.faces), limit: 'reported', gated: false, pass: null });
  }
  return { pass: rows.filter(r => r.gated).every(r => r.pass === true), rows };
}

export function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// The benchmark file is { source, roofs: [...] } (or a plain list). `addr` is dropped here and never travels further.
export function parseBenchmarks(input) {
  // Takes an already-parsed value or the raw JSON text (the in-app upload passes a string; the CLI passes the file's parse).
  let json = input;
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    try { json = JSON.parse(String(input).replace(/^\uFEFF/, '')); } catch { throw new Error('The benchmarks file is not valid JSON.'); }
  }
  const list = Array.isArray(json) ? json : Array.isArray(json?.roofs) ? json.roofs : null;
  if (!list || !list.length) throw new Error('The benchmarks file holds no roofs (expected { roofs: [...] } or a list).');
  return list.map((b, i) => {
    for (const k of BENCH_KEYS) if (b?.[k] === undefined || b?.[k] === null) throw new Error(`Benchmark ${i + 1} lacks ${k}`);
    const lat = Number(b.lat), lng = Number(b.lng), area = Number(b.area_sqft);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error(`Benchmark ${b.id}: lat and lng must be numbers`);
    if (!(area > 0)) throw new Error(`Benchmark ${b.id}: area_sqft must be above 0`);
    if (typeof b.by_pitch !== 'object') throw new Error(`Benchmark ${b.id}: by_pitch must be an object of pitch → sq ft`);
    return { id: String(b.id), lat, lng, area_sqft: area, by_pitch: b.by_pitch, lines_ft: b.lines_ft || {}, faces: b.faces ?? null, gaf_order: b.gaf_order ?? null };
  });
}
export function loadBenchmarks(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`Cannot read the benchmarks file (${e.code || e.message}).`); }
  return parseBenchmarks(raw);
}

const cell = v => String(v ?? '—').replace(/\|/g, '/');
export function gateReport({ date, roofs, pass, dryRun, wrote }) {
  const passed = roofs.filter(r => r.pass).length;
  const out = [
    `# Measure accuracy gate — ${date}`,
    '',
    `Result: ${pass ? 'PASS' : 'FAIL'} (${passed} of ${roofs.length} benchmark roofs pass)${roofs.length < REQUIRED ? ` — needs ${REQUIRED} benchmark roofs` : ''}.`,
    `accuracy='verified' written: ${dryRun ? 'no (dry run)' : wrote.length ? `yes, measures ${wrote.map(id => `#${id}`).join(', ')}` : 'no'}.`,
    '',
    'Rules (spec 2026-10-03 Success #1, plan decisions 13 and 20): total area within ±3 % of GAF; every GAF pitch bucket holding at least 1 % of the roof matched by our facets within ±1/12 holding a share within ±10 percentage points. Line lengths and face counts are reported, not gated. Each benchmark is matched to the newest final drawn measure (source draw or draw+lidar) on a job within 30 m; typed totals never count. This report prints benchmark ids, measure ids and numbers only.',
  ];
  for (const r of roofs) {
    out.push('', `## ${r.id} → ${r.measure_id ? `measure #${r.measure_id}` : 'no measure'} — ${r.pass ? 'PASS' : 'FAIL'}${r.reason ? ` (${r.reason})` : ''}`, '', '| Check | GAF | Ours | Diff | Limit | Result |', '|---|---|---|---|---|---|');
    for (const row of r.rows) out.push(`| ${cell(row.check)} | ${cell(row.gaf)} | ${cell(row.ours)} | ${cell(row.diff)} | ${cell(row.limit)} | ${row.gated ? (row.pass ? 'pass' : 'FAIL') : 'reported'} |`);
  }
  return `${out.join('\n')}\n`;
}

export async function runGate({ benchmarks, workspaceId, dryRun = false, date = new Date().toISOString().slice(0, 10), writeReport = true, outDir = path.join(config.root, 'docs', 'measure') }) {
  const ws = Number(workspaceId);
  if (!Number.isInteger(ws) || ws <= 0) throw new Error('A workspace id is required.');
  const jobs = await q('SELECT id, lat, lng FROM field_jobs WHERE workspace_id=? AND lat IS NOT NULL AND lng IS NOT NULL AND archived_at IS NULL', [ws]);
  const roofs = [];
  for (const b of benchmarks) {
    const near = jobs.map(j => ({ id: j.id, d: distanceM(b.lat, b.lng, Number(j.lat), Number(j.lng)) })).filter(k => k.d <= MATCH_RADIUS_M).sort((x, y) => x.d - y.d);
    if (!near.length) { roofs.push({ id: b.id, measure_id: null, pass: false, reason: 'no job within 30 m', rows: compareToBenchmark(null, b).rows }); continue; }
    const ids = near.map(k => k.id);
    const m = await one(`SELECT id, totals FROM field_measures WHERE workspace_id=? AND job_id IN (${ids.map(() => '?').join(',')}) AND status='final' AND source IN (${GATE_SOURCES.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, [ws, ...ids, ...GATE_SOURCES]);
    if (!m) { roofs.push({ id: b.id, measure_id: null, pass: false, reason: 'no final drawn measure on the matched job', rows: compareToBenchmark(null, b).rows }); continue; }
    // One measure satisfies one benchmark: two benchmarks on the same roof must not verify with three measures.
    if (roofs.some(r => r.measure_id === Number(m.id))) { roofs.push({ id: b.id, measure_id: Number(m.id), pass: false, reason: 'measure already matched by another benchmark', rows: compareToBenchmark(null, b).rows }); continue; }
    const totals = typeof m.totals === 'string' ? JSON.parse(m.totals) : m.totals;
    const c = compareToBenchmark(totals, b);
    roofs.push({ id: b.id, measure_id: Number(m.id), pass: c.pass, reason: null, rows: c.rows });
  }
  const pass = roofs.length >= REQUIRED && roofs.every(r => r.pass);
  const verified = [];
  if (pass && !dryRun) {
    const ids = roofs.map(r => r.measure_id);
    // Defence in depth: even if a wrong id reached this list, only a drawn source can be written 'verified'.
    await q(`UPDATE field_measures SET accuracy='verified', pdf_path=NULL WHERE workspace_id=? AND source IN (${GATE_SOURCES.map(() => '?').join(',')}) AND id IN (${ids.map(() => '?').join(',')})`, [ws, ...GATE_SOURCES, ...ids]);
    verified.push(...ids);
  }
  const report = gateReport({ date, roofs, pass, dryRun, wrote: verified });
  let file = null;
  if (!dryRun && writeReport) { // the in-app route passes writeReport:false: nothing touches the disk there
    fs.mkdirSync(outDir, { recursive: true });
    file = path.join(outDir, `gate-${date}.md`);
    fs.writeFileSync(file, report);
  }
  return { pass, verified, roofs, report, file };
}
