// src/field/estimator-gate.js — G-12: the machinery around the estimator accuracy gate (migration 945).
//
// The gate itself (compare + verify) already lives in src/field/measure-gate.js (runGate): at least 4
// benchmarks, every one passing, then the matched drawn/auto measures get accuracy='verified', which is
// what unlocks Instant Estimator prices (src/field/estimator.js gatePasses). What was missing, and what
// this module adds:
//   - A durable record of every run (field_estimator_gate_runs): before this, an in-app run wrote nothing
//     anywhere, so the standing 0/4 could not be read back or audited. recordGateRun() is called by both
//     run paths (uploaded benchmark file in src/routes/measure-gate.js, vendor benchmarks below).
//   - gateStatus(): the readable state — verified count vs REQUIRED, remaining, pass/fail, run history.
//   - benchmarksFromVendorMeasures(): the G-11 → G-12 bridge. Imported vendor measures (GAF / EagleView /
//     Hover file imports) are the vendor's figures for a real roof; as FINAL measures on located jobs they
//     become gate benchmarks, so the gate can be run from data already on jobs instead of a hand-built
//     benchmark JSON. Vendor measures themselves never count toward the gate and are never marked
//     verified by this (runGate only matches GATE_SOURCES drawn/auto measures — defence kept intact).
import { q, one } from '../db.js';
import { runGate, REQUIRED } from './measure-gate.js';
import { benchmarkFromVendorMeasure } from './measurement-feed.js';

export { REQUIRED };

const jsonOf = (v, fallback = null) => { if (v == null) return fallback; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return fallback; } };

// Record one gate run. Returns the run id. Never throws the run away silently: a recording failure is the
// caller's error to surface, because an unrecorded pass would re-create the old "gate ran, no proof" hole.
export async function recordGateRun({ workspaceId, runBy = null, source = 'upload', dryRun = true, result }) {
  const roofs = result?.roofs || [];
  const verified = dryRun ? [] : (result?.verified || []);
  const r = await q('INSERT INTO field_estimator_gate_runs (workspace_id, run_by, source, dry_run, benchmark_count, passed_count, gate_pass, verified_measure_ids, report_md) VALUES (?,?,?,?,?,?,?,?,?)',
    [Number(workspaceId), runBy ?? null, String(source).slice(0, 24), dryRun ? 1 : 0, roofs.length, roofs.filter(x => x.pass).length, result?.pass ? 1 : 0, JSON.stringify(verified), result?.report ?? null]);
  return Number(r.insertId);
}

export async function gateStatus(workspaceId) {
  const ws = Number(workspaceId);
  const counted = await one("SELECT COUNT(*) AS n FROM field_measures WHERE workspace_id=? AND accuracy='verified'", [ws]);
  const verified_count = Number(counted?.n || 0);
  const rows = await q('SELECT id, run_by, source, dry_run, benchmark_count, passed_count, gate_pass, verified_measure_ids, created_at FROM field_estimator_gate_runs WHERE workspace_id=? ORDER BY id DESC LIMIT 10', [ws]);
  const runs = rows.map(r => ({ ...r, id: Number(r.id), dry_run: Number(r.dry_run), gate_pass: Number(r.gate_pass), verified_measure_ids: jsonOf(r.verified_measure_ids, []) }));
  return { required: REQUIRED, verified_count, remaining: Math.max(REQUIRED - verified_count, 0), passes: verified_count >= REQUIRED, last_run: runs[0] || null, runs };
}

// FINAL vendor-import measures on located, unarchived jobs in this workspace → gate benchmarks.
// Anything else (draft vendor rows, jobs with no pin, other workspaces) is reported in `skipped`, not dropped.
export async function benchmarksFromVendorMeasures(workspaceId, { projectId = null } = {}) {
  const ws = Number(workspaceId);
  const rows = projectId
    ? await q("SELECT m.id, m.source, m.totals, j.lat, j.lng FROM field_measures m JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.source IN ('import_gaf','import_eagleview','import_hover') AND m.status='final' AND j.archived_at IS NULL ORDER BY m.id", [ws, Number(projectId)])
    : await q("SELECT m.id, m.source, m.totals, j.lat, j.lng FROM field_measures m JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.source IN ('import_gaf','import_eagleview','import_hover') AND m.status='final' AND j.archived_at IS NULL ORDER BY m.id", [ws]);
  const benchmarks = [], skipped = [];
  for (const r of rows) {
    try { benchmarks.push(benchmarkFromVendorMeasure({ measureId: r.id, source: r.source, totals: jsonOf(r.totals, {}), job: { lat: r.lat, lng: r.lng } })); }
    catch (e) { skipped.push({ measure_id: Number(r.id), reason: e.message }); }
  }
  return { benchmarks, skipped };
}

// Run the gate against the workspace's vendor-measure benchmarks and record the run either way.
export async function runGateFromVendorMeasures({ workspaceId, runBy = null, projectId = null, dryRun = true, date } = {}) {
  const { benchmarks, skipped } = await benchmarksFromVendorMeasures(workspaceId, { projectId });
  const result = await runGate({ benchmarks, workspaceId, dryRun, writeReport: false, ...(date ? { date } : {}) });
  const run_id = await recordGateRun({ workspaceId, runBy, source: 'vendor_measures', dryRun, result });
  return { ...result, run_id, skipped, benchmark_count: benchmarks.length };
}
