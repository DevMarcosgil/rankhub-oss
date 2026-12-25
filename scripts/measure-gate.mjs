// scripts/measure-gate.mjs — the measure accuracy gate (spec 2026-10-03 Success #1). Usage:
//   node scripts/measure-gate.mjs --workspace=<id> [--benchmarks=<path>] [--dry-run]
// Benchmarks default to B:\Claude\Work\rankhub-measure\gaf-benchmarks.json (outside the repo; never commit it or print it).
// Writes docs/measure/gate-<date>.md (benchmark ids, measure ids and numbers only) and, only when at least four roofs are
// given and every one passes, sets accuracy='verified' on those measures. --dry-run prints the report and writes nothing.
// Exit codes: 0 pass, 1 fail, 2 error. Logic: src/field/measure-gate.js.
import { closePool } from '../src/db.js';
import { runGate, loadBenchmarks } from '../src/field/measure-gate.js';

const arg = name => { const a = process.argv.find(v => v.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const file = arg('benchmarks') || process.env.MEASURE_BENCHMARKS || 'B:/Claude/Work/rankhub-measure/gaf-benchmarks.json';
const workspaceId = Number(arg('workspace'));
const dryRun = process.argv.includes('--dry-run');
let code = 0;
try {
  if (!Number.isInteger(workspaceId) || workspaceId <= 0) throw new Error('Pass --workspace=<id> (the workspace whose jobs hold the benchmark measures).');
  const out = await runGate({ benchmarks: loadBenchmarks(file), workspaceId, dryRun });
  console.log(out.report);
  console.log(dryRun ? 'Dry run: nothing written.' : `Report: ${out.file}`);
  code = out.pass ? 0 : 1;
} catch (e) {
  console.error(`measure-gate: ${e.message}`);
  code = 2;
} finally { await closePool(); }
process.exit(code);
