// Backlink engine jobs (docs/BACKLINK-ENGINE.md).
//   backlink_discover  PAID. Queued only by an explicit, confirmed Run (tool page or CLI). Payload
//                      { key, target, kind, budgetUsd, engines, depth, seed }. On success it queues backlink_verify.
//   backlink_verify    FREE. Crawls pending candidates in chunks inside the tick budget; when nothing is left it
//                      queues itself again 7 days later (dedupe key blverify:<target>:<yyyy-mm-dd>): weekly re-verify.
import { one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { makeClient } from '../data/dataforseo.js';
import { planFor } from '../plans.js';
import * as engine from '../backlinks/engine.js';
import * as store from '../backlinks/store.js';
import * as monitor from '../backlinks/monitor.js';

export const REVERIFY_DAYS = 7;
export const engineJobDeps = { fetchImpl: (...a) => fetch(...a), client: (o) => makeClient(o), wait: undefined };
const ymd = (d) => new Date(d).toISOString().slice(0, 10);

async function targetRow(workspaceId, domain) {
  return one('SELECT * FROM backlink_targets WHERE workspace_id = ? AND domain = ? ORDER BY kind = "own" DESC LIMIT 1', [workspaceId, domain]);
}
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

export async function queueVerify(workspaceId, target, runAt = null) {
  const when = runAt ? new Date(runAt) : new Date();
  return enqueue('backlink_verify', { key: `blverify:${target}:${ymd(when)}`, target }, { workspaceId, runAfter: runAt ? when : null, dedupe: true });
}

export async function queueDiscover(workspaceId, target, { kind = 'own', budgetUsd = 1, engines = ['google', 'bing'], depth = 100, seed = kind === 'competitor' } = {}) {
  return enqueue('backlink_discover', { key: `bldiscover:${target}:${Date.now()}`, target, kind, budgetUsd, engines, depth, seed }, { workspaceId });
}

registerJob('backlink_discover', async (job, ctx = {}) => {
  const ws = job.workspace_id;
  const { target, kind = 'own', budgetUsd = 1, engines, depth, seed } = job.payload;
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [ws]);
  const row = await targetRow(ws, target);
  const profile = await engine.buildProfile(target, { row: row && { ...row, brands: parseJson(row.brands), phones: parseJson(row.phones) }, fetchImpl: engineJobDeps.fetchImpl });
  const dfs = engineJobDeps.client({ workspaceId: ws, workspace, plan: planFor(workspace) });
  const competitors = kind === 'own' ? engine.intersectCompetitors(target) : [];
  const r = await engine.discoverTarget({ workspaceId: ws, target, kind, profile, dfs, budgetUsd, engines, depth, seed, competitors, log: (m) => ctx.log?.('info', m) });
  await queueVerify(ws, target);
  return { done: true, result: { runId: r.runId, calls: r.calls, cost: r.cost, created: r.created } };
});

registerJob('backlink_verify', async (job, ctx = {}) => {
  const ws = job.workspace_id;
  const { target } = job.payload;
  const row = await targetRow(ws, target);
  const profile = await engine.buildProfile(target, { row: row && { ...row, brands: parseJson(row.brands), phones: parseJson(row.phones) }, fetchImpl: engineJobDeps.fetchImpl });
  const deadline = (ctx.deadline || Date.now() + 15000) - 2000;
  const r = await engine.verifyTarget({ workspaceId: ws, target, profile, limit: 60, deadline, fetchImpl: engineJobDeps.fetchImpl, wait: engineJobDeps.wait });
  if (r.remaining > 0) return { done: false, payload: job.payload };
  const next = new Date(Date.now() + REVERIFY_DAYS * 86400000);
  await queueVerify(ws, target, next);
  const snap = await lostLinkSnapshot(ws, target); // r12-seo BQ-11
  return { done: true, result: { checked: r.checked, byStatus: r.byStatus, nextVerify: ymd(next), ...(snap ? { snapshot: snap.snapshotId, lost: snap.lost.length } : {}) } };
});

// ---- r12-seo ----
// BQ-11: after a finished verify pass of a domain that is one of this workspace's projects, store the live linking
// domains as a snapshot and raise lost-link alerts (link_alerts -> /pr/alerts). Own tables only; never fails the job.
export async function lostLinkSnapshot(workspaceId, target) {
  try {
    const p = await one('SELECT id FROM projects WHERE workspace_id = ? AND (domain = ? OR domain = ?) ORDER BY id LIMIT 1', [workspaceId, target, `www.${target}`]);
    if (!p) return null;
    return await monitor.snapshotAndCompare(workspaceId, p.id, target);
  } catch { return null; }
}

export { store };
