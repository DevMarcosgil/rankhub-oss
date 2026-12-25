// src/jobs/measure-pitch.js — job 'field/measure-pitch' (contracts §2 "LiDAR pitch", binding cautions): for one measure, read the
// KyFromAbove COPC points under every unlocked facet, fit a plane per facet, write the pitch back. Concurrency 1 across every
// worker (advisory lock; a second pitch job is requeued 15 s later), 60 s total budget (AbortController) after which every facet
// still waiting keeps the drawn pitch flagged 'unverified'. Payload { key: 'measure-pitch:<id>', measure_id, workspace_id,
// project_id }; enqueued by src/field/measure.js requestPitch with dedupe on key. Result records wall time and RSS so the first
// five live fits can be written to docs/measure/first-fits.md (median > 20 s or RSS > 300 MB → move the worker to the VPS).
// Registered at boot by src/tools/field-roofr.js (web and worker both import src/tools/index.js).
import { one, withAdvisoryLock } from '../db.js';
import { registerJob } from '../jobs.js';
import { tileFor, pointsInFacets, fitPlane, CrsUnsupportedError } from '../field/lidar.js';
import { applyPitchResults, jsonOf } from '../field/measure.js';
import { centroid } from '../field/geometry.js';

export const PITCH_TIMEOUT_MS = 60000;
export const LOCK_NAME = 'field/measure-pitch';
export const measurePitchDeps = { fetch: (...a) => globalThis.fetch(...a), pointsInFacets, fitPlane, tileFor, timeoutMs: PITCH_TIMEOUT_MS };
const mb = n => Math.round(n / 1048576);

function combined(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout; // AbortSignal.any: Node ≥ 20.3
}

async function run(job, signal) {
  const t0 = Date.now(), rss0 = process.memoryUsage().rss;
  const { measure_id, workspace_id } = job.payload;
  const row = await one('SELECT id, workspace_id, project_id, job_id, status, facets FROM field_measures WHERE id=? AND workspace_id=?', [measure_id, workspace_id]);
  if (!row) return { done: true, result: { skipped: 'measure gone', measure_id } };
  if (row.status === 'final') return { done: true, result: { skipped: 'measure is final', measure_id } };
  const facets = jsonOf(row.facets, []);
  const todo = facets.filter(f => !f.pitch_locked);
  if (!todo.length) return { done: true, result: { skipped: 'nothing to fit (every facet locked)', measure_id } };
  const c = centroid(todo.flatMap(f => f.ring));
  const tile = measurePitchDeps.tileFor(c[0], c[1]);
  const results = new Map();
  let crs = null, points = 0, timeout = false;
  const unverifyAll = reason => { for (const f of todo) if (!results.has(f.id)) results.set(f.id, { pitch_source: 'unverified', lidar: { reason, tile: tile?.tilename || null, crs, points: 0, rms_ft: null } }); };
  if (!tile) unverifyAll('no_tile');
  else if (!tile.copc) unverifyAll('phase1_laz');
  else {
    const sig = combined(signal, measurePitchDeps.timeoutMs);
    try {
      const got = await measurePitchDeps.pointsInFacets(tile.key, todo.map(f => f.ring), { fetch: measurePitchDeps.fetch, signal: sig });
      crs = got.crs;
      for (let i = 0; i < todo.length; i++) {
        if (sig.aborted) break;
        const fit = await measurePitchDeps.fitPlane(got.points[i] || []);
        points += fit.points;
        const lidar = { rms_ft: fit.rms_ft, points: fit.points, inliers: fit.inliers, slope12: fit.slope12 ?? null, tile: tile.tilename, crs, reason: fit.reason || null };
        results.set(todo[i].id, fit.pitch == null ? { pitch_source: 'unverified', lidar } : { pitch: fit.pitch, pitch_source: 'lidar', azimuth_deg: fit.azimuth_deg, lidar });
      }
      if (sig.aborted) { timeout = true; unverifyAll('timeout'); }
    } catch (e) {
      if (e instanceof CrsUnsupportedError || e.code === 'crs_unsupported') unverifyAll('crs_unsupported');
      else if (sig.aborted || e.name === 'AbortError' || e.name === 'TimeoutError') { timeout = true; unverifyAll('timeout'); }
      else unverifyAll(`fetch_failed: ${String(e.message || e).slice(0, 80)}`);
    }
  }
  const wall_ms = Date.now() - t0;
  for (const f of todo) if (results.has(f.id)) results.get(f.id).ring = f.ring; // lets the write-back spot a facet redrawn meanwhile
  const applied = await applyPitchResults({ measureId: row.id, workspaceId: row.workspace_id, projectId: row.project_id }, results, { tile: tile?.tilename || null, wall_ms });

  const rss = process.memoryUsage().rss;
  return { done: true, result: { measure_id: row.id, fitted: applied.fitted, unverified: applied.unverified, reasons: applied.reasons, stale: applied.stale.length, tile: tile?.tilename || null, crs, points, wall_ms, rss_mb: mb(rss), rss_delta_mb: mb(rss - rss0), timeout, revision: applied.revision, applied: applied.applied } };
}

registerJob('field/measure-pitch', async (job, { signal } = {}) => {
  const lock = await withAdvisoryLock(LOCK_NAME, () => run(job, signal), { waitSeconds: 0 });
  if (!lock.acquired) return { done: false, next: new Date(Date.now() + 15000) };
  return lock.value;
});
