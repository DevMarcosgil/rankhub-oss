// src/jobs/plan-raster.js - job 'field/plan-raster': renders the queued sheets of one plan measure (lowest page_no first) until a 45 second
// budget or the tick deadline is spent (whichever is earlier), then requeues itself until none are left. Production has no always-on worker (the scheduler ticks once a minute), so one
// page per run meant one sheet per minute. At least one page is rendered per run. Payload { key: 'plan-raster:<measure_id>', measure_id,
// workspace_id, project_id }. A page whose render throws is marked failed (first 400 chars of the message) and the loop moves on. When the
// PDF is not in the local cache every queued page fails with "document not cached; open it again". One run per measure at a time (advisory
// lock; a busy lock requeues 30 s later). After every run, an AI analysis whose own sheets are all drawn is queued (plan-ai.js enqueueReady, deduped).
// Each page renders in a worker_thread with a 60 s timeout (plan-raster-thread.js), so the web process keeps serving while a long set is drawn.
// The web app and the worker load this file through the tool module that imports it (Task 7), same as measure-auto.
import { q, one, withAdvisoryLock } from '../db.js';
import { registerJob } from '../jobs.js';
import * as files from '../field/files.js';
import { renderPageThreaded } from '../field/plan-raster-thread.js';
import { enqueueReady } from '../field/plan-ai.js';
import { normalizeRotation, rasterSize } from '../../public/field-plan-coords.js';

// Pages render in a worker_thread (plan-raster-thread.js): in-process the sample Takeoff.pdf stalled the web event loop for up to 2.8 s a page.
export const raster = { renderPage: renderPageThreaded }; // tests swap raster.renderPage to force a per-page failure
export const BUDGET_MS = 45000;
const NOT_CACHED = 'document not cached; open it again';
const msg = e => String(e?.message || e).slice(0, 400);
const jsonOf = v => (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v);

async function counts(measureId, workspaceId) {
  const rows = await q('SELECT status, COUNT(*) AS n FROM field_plan_pages WHERE measure_id=? AND workspace_id=? GROUP BY status', [measureId, workspaceId]);
  const out = { queued: 0, ready: 0, failed: 0 };
  for (const r of rows) out[r.status] = Number(r.n);
  return out;
}
async function failQueued(measureId, workspaceId, error) {
  await q("UPDATE field_plan_pages SET status='failed', error=? WHERE measure_id=? AND workspace_id=? AND status='queued'", [error, measureId, workspaceId]);
}
async function renderOne(bytes, page, scope) {
  const r = await raster.renderPage(bytes, Number(page.page_no) - 1);
  // One source for the image and the mapping: crop_box / rotation / width_pt / height_pt come from the renderer's own view (F5).
  const view = (r.view || []).map(Number);
  if (view.length !== 4 || !view.every(Number.isFinite)) throw new Error('renderer returned no page box');
  const crop = [Math.min(view[0], view[2]), Math.min(view[1], view[3]), Math.max(view[0], view[2]), Math.max(view[1], view[3])];
  const rotation = normalizeRotation(r.rotate);
  const want = rasterSize({ crop_box: crop, rotation }, r.px_per_pt);
  if (Math.abs(want.w - r.width) > 1 || Math.abs(want.h - r.height) > 1) {
    throw new Error(`raster size ${r.width}x${r.height} does not match the page box (${want.w}x${want.h}); the sheet cannot be measured`);
  }
  const big = await files.putBytes(scope, r.jpeg);
  const small = await files.putBytes(scope, r.thumb);
  await q("UPDATE field_plan_pages SET status='ready', raster_key=?, thumb_key=?, raster_px_per_pt=?, crop_box=?, rotation=?, width_pt=?, height_pt=?, error=NULL WHERE id=? AND workspace_id=? AND status='queued'",
    [big.storage_key, small.storage_key, r.px_per_pt, JSON.stringify(crop), rotation, crop[2] - crop[0], crop[3] - crop[1], page.id, scope.workspaceId]);
}

async function run(job, { budgetMs, now, signal, deadline, shutdown }) {
  const { measure_id, workspace_id, project_id } = job.payload || {};
  const measureId = Number(measure_id), workspaceId = Number(workspace_id), projectId = Number(project_id);
  // After EVERY run (also one that requeues itself) any analysis whose own sheets are all drawn is queued; enqueueReady dedupes, so it is queued once.
  // A failure to queue it must not undo the rendering; the stale rule in plan-ai.js closes an analysis that never starts.
  const queueAnalyses = async () => {
    try { await enqueueReady(workspaceId, projectId, measureId); } catch (e) { console.error('plan-raster: could not queue the analysis', { measure_id: measureId, error: msg(e) }); }
  };
  const done = async () => {
    const c = await counts(measureId, workspaceId);
    await queueAnalyses();
    return { done: true, result: { ready: c.ready, failed: c.failed } };
  };
  const measure = await one("SELECT id, plan FROM field_measures WHERE id=? AND workspace_id=? AND project_id=? AND source='plan'", [measureId, workspaceId, projectId]);
  if (!measure) return { done: true, result: { ready: 0, failed: 0, skipped: 'measure gone' } };
  const nextPage = () => one("SELECT * FROM field_plan_pages WHERE measure_id=? AND workspace_id=? AND status='queued' ORDER BY page_no LIMIT 1", [measureId, workspaceId]);
  let page = await nextPage();
  if (!page) return done();

  const documentId = Number(jsonOf(measure.plan)?.document_id);
  const doc = documentId ? await one('SELECT id, storage_key FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [documentId, workspaceId, projectId]) : null;
  const bytes = doc?.storage_key ? await files.readLocal(doc.storage_key) : null;
  if (!bytes) { await failQueued(measureId, workspaceId, NOT_CACHED); return done(); }

  const scope = { workspaceId, projectId };
  const started = now();
  while (page) {
    try {
      await renderOne(bytes, page, scope);
    } catch (e) {
      console.error('plan-raster: page failed', { measure_id: measureId, page_no: page.page_no, error: msg(e) });
      await q("UPDATE field_plan_pages SET status='failed', error=? WHERE id=? AND workspace_id=? AND status='queued'", [msg(e), page.id, workspaceId]);
    }
    // The earlier of the 45 s budget and the tick deadline ends the run (the rest waits for the next one), so other jobs in the tick are not held up; one page is always drawn.
    if (signal?.aborted || shutdown?.aborted || now() - started >= budgetMs || (deadline != null && Date.now() >= deadline)) break;
    page = await nextPage();
  }
  const c = await counts(measureId, workspaceId);
  if (c.queued === 0) return done();
  await queueAnalyses();
  return { done: false, next: new Date() };
}

// opts: { budgetMs, now } let a test set the time budget or a clock; the job engine passes { log, deadline, signal } and gets the defaults.
export async function runPlanRaster(job, { signal, budgetMs = BUDGET_MS, now = Date.now, deadline, shutdown } = {}) {
  const measureId = Number(job.payload?.measure_id);
  const lock = await withAdvisoryLock('field/plan-raster:' + measureId, () => run(job, { budgetMs, now, signal, deadline, shutdown }), { waitSeconds: 0 });
  if (!lock.acquired) return { done: false, next: new Date(Date.now() + 30000) };
  return lock.value;
}

registerJob('field/plan-raster', runPlanRaster);
