// map_rank_run job (BUG-008): one Map Rank grid, run in the background instead of inside the Run request.
// A 5x5 grid is 25 Maps calls and took longer than the hosting proxy allows (~55 s), so the POST returned 504 while the
// grid kept running; the user's retry then started a second grid and paid again. Now Run only queues this job and
// the page polls the job state, and every Run carries an idempotency key:
//   key = hash(project, keyword, size, radius, centre, grid config, request key)
// where the request key (rk) is a random value printed into the Run form/link when the page renders, so a retry,
// a double click or a browser resubmit of the SAME Run reuses the job (queued, running or done) and never pays twice.
// A Run without rk (API/MCP) falls back to a 10-minute slot. Only a job that FAILED can be queued again with the same
// key. The handler also tags its stored run with the key and checks for it first, so a worker retry after a crash
// that happened past the INSERT never stores (or pays for) the grid a second time.
// Payload { key, projectId, keyword, n, radiusKm, biz: { lat, lon, name, domain, cid }, gridId, gridLabel }.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';

export const MAP_RANK_RUN_JOB = 'map_rank_run';
export const RUN_SLOT_MS = 10 * 60 * 1000;
// BUG-063: how long a grid takes. Cells run one after another, each a live Maps call that usually answers in 3-8 s
// (a cell cached that day is near-instant), so the gate states the range instead of the price alone.
export const CELL_SECONDS = { low: 3, high: 8 };
export function gridDuration(n) {
  const cells = Math.max(1, Number(n) || 1) ** 2;
  const low = cells * CELL_SECONDS.low; const high = cells * CELL_SECONDS.high;
  const fmt = (s) => (s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60 * 2) / 2} min`);
  return { cells, low, high, text: `about ${fmt(low)} to ${fmt(high)}` };
}
export const mapRankRunDeps = {
  client: (opts) => makeClient(opts),
  local: () => import('../tools/local.js'),
};

const round6 = (n) => (n == null || n === '' ? null : Math.round(Number(n) * 1e6) / 1e6);
export const cleanRk = (v) => String(v ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
export const newRk = () => crypto.randomBytes(9).toString('base64url');

export function gridRunKey({ projectId, keyword, n, radiusKm, lat, lon, gridId = null, rk = '', now = Date.now() }) {
  const slot = cleanRk(rk) ? `rk:${cleanRk(rk)}` : `slot:${Math.floor(now / RUN_SLOT_MS)}`;
  const parts = [Number(projectId), String(keyword || '').trim().toLowerCase(), Number(n), Number(radiusKm), round6(lat), round6(lon), gridId == null ? null : Number(gridId), slot];
  return `mrrun-${crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 40)}`;
}
// The jobs.dedupe_key enqueue() writes for this payload key (src/jobs.js); kept after the job is done, so it finds
// finished jobs too (enqueue's own dedupe only looks at queued/running).
const dedupeKeyOf = (workspaceId, key) => crypto.createHash('sha256').update(JSON.stringify([MAP_RANK_RUN_JOB, workspaceId ?? null, key ?? null])).digest('hex');

// Queue one grid (or return the job already holding this key). Returns { jobId, reused, key }.
export async function queueGridRun({ workspaceId, projectId, keyword, n, radiusKm, biz, gridId = null, gridLabel = null, rk = '' }) {
  const key = gridRunKey({ projectId, keyword, n, radiusKm, lat: biz.lat, lon: biz.lon, gridId, rk });
  const prior = await one('SELECT id FROM jobs WHERE type = ? AND dedupe_key = ? AND state <> "failed" ORDER BY id DESC LIMIT 1', [MAP_RANK_RUN_JOB, dedupeKeyOf(workspaceId, key)]);
  if (prior) return { jobId: Number(prior.id), reused: true, key };
  const payload = {
    key, projectId: Number(projectId), keyword: String(keyword), n: Number(n), radiusKm: Number(radiusKm),
    biz: { lat: round6(biz.lat), lon: round6(biz.lon), name: biz.name || null, domain: biz.domain || null, cid: biz.cid || null, latLonSource: biz.latLonSource || null },
    gridId: gridId == null ? null : Number(gridId), gridLabel: gridLabel || null,
  };
  const jobId = await enqueue(MAP_RANK_RUN_JOB, payload, { workspaceId, dedupe: true });
  return { jobId: Number(jobId), reused: false, key };
}

const parse = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
// State of one grid job, scoped to the workspace and project: { jobId, state, runId, cost, cached, error, needs } or null.
export async function gridJobStatus(jobId, { workspaceId, projectId }) {
  const id = Number(jobId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const j = await one('SELECT id, state, payload, result, last_error FROM jobs WHERE id = ? AND type = ? AND workspace_id <=> ?', [id, MAP_RANK_RUN_JOB, workspaceId ?? null]);
  if (!j) return null;
  const payload = parse(j.payload) || {};
  if (Number(payload.projectId) !== Number(projectId)) return null;
  const r = parse(j.result) || {};
  return { jobId: id, state: j.state, runId: r.runId ?? null, cost: r.cost ?? null, cached: r.cached ?? null, error: r.error || (j.state === 'failed' ? j.last_error : null) || null, needs: r.needs || null, keyword: payload.keyword, n: payload.n, gridId: payload.gridId ?? null };
}

registerJob(MAP_RANK_RUN_JOB, async (job) => {
  const p = job.payload || {};
  const project = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [p.projectId, job.workspace_id]);
  if (!project) return { done: true, result: { error: 'project gone' } };
  // Already stored by an earlier attempt of this job (crash after the INSERT): reuse it, never run it again.
  const stored = await one('SELECT id, cost FROM map_rank_runs WHERE project_id = ? AND grid LIKE ? ORDER BY id LIMIT 1', [project.id, `%${p.key}%`]);
  if (stored) return { done: true, result: { runId: Number(stored.id), cost: Number(stored.cost), cached: true, reused: true } };
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [job.workspace_id]);
  const plan = planFor(workspace);
  const local = await mapRankRunDeps.local();
  const dfs = mapRankRunDeps.client({ workspaceId: job.workspace_id, workspace, plan });
  const g0 = await local.runGrid({ dfs, biz: p.biz || {}, keyword: p.keyword, n: Number(p.n), radiusKm: Number(p.radiusKm) });
  // Credential or plan-cap wall: nothing was spent; the page shows the reason.
  if (g0.needs) return { done: true, result: { needs: { state: g0.needs.state || 'needs', message: g0.needs.message || 'DataForSEO is not available.' } } };
  g0.grid.runKey = p.key;
  if (p.gridId) { g0.grid.gridId = p.gridId; g0.grid.gridLabel = p.gridLabel; }
  const ins = await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost, grid_id) VALUES (?, ?, ?, ?, ?)', [project.id, p.keyword, JSON.stringify(g0.grid), g0.cost, p.gridId || null]);
  return { done: true, result: { runId: Number(ins.insertId), cost: g0.cost, cached: g0.cachedAll } };
});
