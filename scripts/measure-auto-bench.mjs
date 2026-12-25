// scripts/measure-auto-bench.mjs — run the automatic roof measure (src/field/roof-auto.js) live on the benchmark pins and
// compare with the GAF reports through the gate's own comparison (compareToBenchmark). No DB: LiDAR → roof-auto → recompute.
//   node scripts/measure-auto-bench.mjs [--benchmarks=<path>] [--ids=B1,B4] [--pin=B2:-84.4543,37.5519] [--offset=0.5] [--half=100] [--out=<md>] [--clouds=<dir>|--clouds=none]
// --clouds names a directory of cached point clouds (<id>.json: {pin:[x,y], tile, crs, points}); a roof with a cached cloud
// skips the LiDAR fetch (default: <benchmarks dir>/clouds; 'none' always fetches). Any AUTO_DEFAULTS key can be set as --<key>=<n>.
// Benchmarks default to B:\Claude\Work\rankhub-measure\gaf-benchmarks.json (outside the repo; never commit it). --pin
// overrides a roof's pin (a Census-geocoded pin can sit off the house). --offset sets edgeOffsetFt (default: AUTO_CALIBRATION).
// Prints benchmark ids and numbers only (no addresses), and writes the same table to --out when given.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { loadBenchmarks, compareToBenchmark } from '../src/field/measure-gate.js';
import { tileFor, pointsInBox } from '../src/field/lidar.js';
import { autoMeasure, AUTO_DEFAULTS, AUTO_CALIBRATION } from '../src/field/roof-auto.js';
import { toKySingleZoneFt, fromKySingleZoneFt } from '../src/field/proj.js';
import { facetsOf, recompute, EDGE_TYPES } from '../src/field/measure.js';
import { sameSegment } from '../public/field-geometry.js';

const arg = name => { const a = process.argv.find(v => v.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const file = arg('benchmarks') || process.env.MEASURE_BENCHMARKS || 'B:/Claude/Work/rankhub-measure/gaf-benchmarks.json';
const ids = arg('ids') ? arg('ids').split(',') : null;
const half = Number(arg('half') || 100);
const cloudDir = arg('clouds') === 'none' ? null : (arg('clouds') || `${file.replace(/[\\/][^\\/]*$/, '')}/clouds`);
const opts = { ...AUTO_DEFAULTS, ...AUTO_CALIBRATION };
if (arg('offset') != null) opts.edgeOffsetFt = Number(arg('offset'));
for (const k of Object.keys(AUTO_DEFAULTS)) if (arg(k) != null) opts[k] = Number(arg(k));
const pins = {}; for (const v of process.argv.filter(a => a.startsWith('--pin='))) { const [id, ll] = v.slice(6).split(':'); const [lng, lat] = ll.split(',').map(Number); pins[id] = { lng, lat }; }

function toMeasure(res, tile, crs) {
  const facets = facetsOf(res.facets.map(f => ({ id: crypto.randomUUID(), ring: f.ring.map(([x, y]) => fromKySingleZoneFt(x, y)), pitch: f.pitch, pitch_source: 'lidar', azimuth_deg: f.azimuth_deg, lidar: { ...f.lidar, tile, crs } })));
  const first = recompute(facets, {}); const typeById = {};
  const edgeTypes = res.edgeTypes.map(e => ({ a: fromKySingleZoneFt(e.a[0], e.a[1]), b: fromKySingleZoneFt(e.b[0], e.b[1]), type: e.type }));
  for (const e of first.edges) { const t = edgeTypes.find(x => sameSegment(e, x.a, x.b)); if (t && EDGE_TYPES.includes(t.type)) typeById[e.id] = t.type; }
  return recompute(facets, typeById);
}

const lines = [];
const say = s => { console.log(s); lines.push(s); };
say(`# Auto measure bench — ${new Date().toISOString().slice(0, 10)} · cell ${opts.cellFt} ft · plane ${opts.planeThresholdFt} ft · edge offset ${opts.edgeOffsetFt} ft · box ±${half} ft`);
let allPass = true;
for (const b of loadBenchmarks(file)) {
  if (ids && !ids.includes(b.id)) continue;
  const pin = pins[b.id] || { lng: Number(b.lng), lat: Number(b.lat) };
  const tile = tileFor(pin.lng, pin.lat);
  say(`\n## ${b.id} · tile ${tile?.tilename || 'none'}${pins[b.id] ? ' · pin overridden' : ''}`);
  if (!tile?.copc) { say('no range-readable tile'); allPass = false; continue; }
  const t0 = Date.now();
  const [x, y] = toKySingleZoneFt(pin.lng, pin.lat);
  let got; const cached = cloudDir && !pins[b.id] ? `${cloudDir}/${b.id}.json` : null;
  if (cached && fs.existsSync(cached)) { const c = JSON.parse(fs.readFileSync(cached, 'utf8')); got = { points: c.points, crs: c.crs, nodes: 0, bytes: 0, calls: 0, cached: true }; }
  else {
    try { got = await pointsInBox(tile.key, [x - half, y - half, x + half, y + half], { signal: AbortSignal.timeout(120000) }); }
    catch (e) { say(`fetch failed: ${e.message}`); allPass = false; continue; }
  }
  const res = autoMeasure(got.points, [x, y], opts);
  const ms = Date.now() - t0;
  say(`points ${got.points.length} (${got.cached ? 'cached cloud' : `${got.nodes} nodes, ${Math.round(got.bytes / 1024)} KB, ${got.calls} calls`}) · roof points ${res.stats.roof_points} · cells ${res.stats.cells} · planes ${res.stats.planes} · facets ${res.facets.length} · ${ms} ms${res.reason ? ` · reason ${res.reason}` : ''}`);
  if (res.reason || !res.facets.length) { allPass = false; continue; }
  let r;
  try { r = toMeasure(res, tile.tilename, got.crs); } catch (e) { say(`write-back validation failed: ${e.message}`); allPass = false; continue; }
  say(`facets: ${r.facets.map(f => `${Math.round(f.area_sqft)} sqft @ ${f.pitch}/12 (rms ${f.lidar?.rms_ft})`).join(' · ')}`);
  const cmp = compareToBenchmark({ ...r.totals, facets: r.facets.length }, b);
  say(`| check | GAF | ours | diff | limit | gated | pass |\n|---|---|---|---|---|---|---|`);
  for (const row of cmp.rows) say(`| ${row.check} | ${row.gaf} | ${row.ours} | ${row.diff} | ${row.limit} | ${row.gated ? 'yes' : 'no'} | ${row.pass === null ? '—' : row.pass ? 'PASS' : 'FAIL'} |`);
  say(`**${b.id}: ${cmp.pass ? 'PASS' : 'FAIL'}**`);
  if (!cmp.pass) allPass = false;
}
say(`\nOverall: ${allPass ? 'PASS' : 'FAIL'}`);
if (arg('out')) fs.writeFileSync(arg('out'), lines.join('\n') + '\n');
process.exit(allPass ? 0 : 1);
