// src/jobs/measure-auto.js — job 'field/measure-auto' (plan docs/superpowers/plans/2026-10-30-measure-auto.md): for one auto
// measure, read every KyFromAbove COPC return in a 200 × 200 ft box around the job's pin, run src/field/roof-auto.js (ground
// model → building mask → planes → facets → edges), project the rings back to lng/lat and write them through
// applyAutoResults (same validation as a drawn save). Concurrency 1 across every worker (own advisory lock; a second job is
// requeued 15 s later), 90 s budget after which the draft stays empty with reason 'timeout'. Payload { key:
// 'measure-auto:<id>', measure_id, workspace_id, project_id }; enqueued by src/field/measure.js requestAuto with dedupe on
// key. Registered at boot by src/tools/field-roofr.js (web and worker both import src/tools/index.js).
import { one, withAdvisoryLock } from '../db.js';
import { registerJob } from '../jobs.js';
import { tileFor, pointsInBox, CrsUnsupportedError } from '../field/lidar.js';
import { autoMeasure, AUTO_CALIBRATION } from '../field/roof-auto.js';
import { toKySingleZoneFt, fromKySingleZoneFt } from '../field/proj.js';
import { applyAutoResults } from '../field/measure.js';

export const AUTO_TIMEOUT_MS = 90000;
export const LOCK_NAME = 'field/measure-auto';
export const BOX_HALF_FT = 100;
export const measureAutoDeps = { fetch: (...a) => globalThis.fetch(...a), pointsInBox, tileFor, autoMeasure, timeoutMs: AUTO_TIMEOUT_MS, options: { ...AUTO_CALIBRATION } };
const mb = n => Math.round(n / 1048576);

function combined(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout; // AbortSignal.any: Node ≥ 20.3
}

async function run(job, signal) {
  const t0 = Date.now(), rss0 = process.memoryUsage().rss;
  const { measure_id, workspace_id } = job.payload;
  const row = await one('SELECT m.id, m.workspace_id, m.project_id, m.job_id, m.status, j.lat, j.lng FROM field_measures m JOIN field_jobs j ON j.id = m.job_id WHERE m.id=? AND m.workspace_id=?', [measure_id, workspace_id]);
  if (!row) return { done: true, result: { skipped: 'measure gone', measure_id } };
  if (row.status === 'final') return { done: true, result: { skipped: 'measure is final', measure_id } };
  if (row.lat == null || row.lng == null) return { done: true, result: { skipped: 'job has no location', measure_id } };
  const lng = Number(row.lng), lat = Number(row.lat);
  const tile = measureAutoDeps.tileFor(lng, lat);
  let out = { facets: [], edgeTypes: [], stats: {}, reason: null }, crs = null, timeout = false;
  if (!tile) out.reason = 'no_tile';
  else if (!tile.copc) out.reason = 'phase1_laz';
  else {
    const sig = combined(signal, measureAutoDeps.timeoutMs);
    try {
      const [x, y] = toKySingleZoneFt(lng, lat);
      const box = [x - BOX_HALF_FT, y - BOX_HALF_FT, x + BOX_HALF_FT, y + BOX_HALF_FT];
      const got = await measureAutoDeps.pointsInBox(tile.key, box, { fetch: measureAutoDeps.fetch, signal: sig });
      crs = got.crs;
      if (sig.aborted) { timeout = true; out.reason = 'timeout'; }
      else {
        const res = measureAutoDeps.autoMeasure(got.points, [x, y], measureAutoDeps.options);
        out = {
          reason: res.reason || null, stats: res.stats || {},
          facets: (res.facets || []).map(f => ({ ...f, ring: f.ring.map(([px, py]) => fromKySingleZoneFt(px, py)), lidar: { ...(f.lidar || {}), tile: tile.tilename, crs } })),
          edgeTypes: (res.edgeTypes || []).map(e => ({ a: fromKySingleZoneFt(e.a[0], e.a[1]), b: fromKySingleZoneFt(e.b[0], e.b[1]), type: e.type })),
        };
      }
    } catch (e) {
      if (e instanceof CrsUnsupportedError || e.code === 'crs_unsupported') out.reason = 'crs_unsupported';
      else if (sig.aborted || e.name === 'AbortError' || e.name === 'TimeoutError') { timeout = true; out.reason = 'timeout'; }
      else { console.error('measure-auto: LiDAR read failed', { measure_id, tile: tile.tilename, error: String(e.message || e).slice(0, 200) }); out.reason = `fetch_failed: ${String(e.code || e.name || 'error').slice(0, 40)}`; } // the note carries a category, the log the message (no URL or host in the UI)
    }
  }
  const wall_ms = Date.now() - t0;
  const applied = await applyAutoResults({ measureId: row.id, workspaceId: row.workspace_id, projectId: row.project_id }, out, { tile: tile?.tilename || null, wall_ms });
  const rss = process.memoryUsage().rss;
  return { done: true, result: { measure_id: row.id, facets: applied.applied, reason: out.reason, tile: tile?.tilename || null, crs, points: out.stats?.points ?? 0, roof_points: out.stats?.roof_points ?? 0, planes: out.stats?.planes ?? 0, wall_ms, rss_mb: mb(rss), rss_delta_mb: mb(rss - rss0), timeout, revision: applied.revision, note: applied.note } };
}

registerJob('field/measure-auto', async (job, { signal } = {}) => {
  const lock = await withAdvisoryLock(LOCK_NAME, () => run(job, signal), { waitSeconds: 0 });
  if (!lock.acquired) return { done: false, next: new Date(Date.now() + 15000) };
  return lock.value;
});
