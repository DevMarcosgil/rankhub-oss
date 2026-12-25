// GTM Executors Phase 1 — runner registry store (migration 922). Every
// read and write is scoped by (workspace_id, project_id) like the code
// around it. The pure rules (modes, claim keys, caps, quiet hours) live
// in src/gtm/runners.js; this module enforces them against real rows.
// The claim ledger (gtm_enrich_claims) is the exactly-once mechanism:
// its UNIQUE key means a completed contact can never be claimed twice,
// and its rows are the per-contact run log the acceptance reads back.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { MODES, runnerDef } from './runners.js';

const ids = (s) => [s.workspaceId, s.projectId];
const json = (v, fallback) => { try { return v == null ? fallback : typeof v === 'string' ? JSON.parse(v) : v; } catch { return fallback; } };

function runnerShape(row, lastRun = null) {
  if (!row) return null;
  return {
    id: Number(row.id), campaignId: Number(row.campaign_id), itemId: Number(row.item_id),
    runnerKey: row.runner_key, mode: row.mode, config: json(row.config, {}),
    lastRun,
  };
}

function runShape(row) {
  return {
    id: Number(row.id), runnerId: row.runner_id != null ? Number(row.runner_id) : null,
    campaignId: row.campaign_id != null ? Number(row.campaign_id) : null,
    itemId: row.item_id != null ? Number(row.item_id) : null,
    runnerKey: row.runner_key, mode: row.mode, dryRun: Number(row.dry_run) === 1,
    status: row.status, processed: Number(row.processed) || 0,
    skippedDone: Number(row.skipped_done) || 0, costMicro: Number(row.cost_micro) || 0,
    detail: json(row.detail, {}), startedAt: row.started_at, finishedAt: row.finished_at,
  };
}

async function itemRow(s, itemId) {
  const id = idOf(itemId, 'Checklist item');
  const item = await one('SELECT * FROM gtm_items WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!item) fail(404, 'Checklist item not found.');
  return item;
}

export async function attachRunner(s, { itemId, runnerKey, mode = 'manual', config = {} } = {}) {
  const def = runnerDef(runnerKey);
  if (!def) fail(400, `Unknown runner '${runnerKey}'.`);
  if (!MODES.includes(mode)) fail(400, `Runner mode must be one of: ${MODES.join(', ')}.`);
  const item = await itemRow(s, itemId);
  await q(`INSERT INTO gtm_runners (workspace_id, project_id, campaign_id, item_id, runner_key, mode, config, created_by)
    VALUES (?,?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE mode = VALUES(mode), config = VALUES(config)`,
    [...ids(s), Number(item.campaign_id), Number(item.id), def.key, mode, JSON.stringify(config || {}), s.userId ?? null]);
  const row = await one('SELECT * FROM gtm_runners WHERE workspace_id = ? AND project_id = ? AND item_id = ? AND runner_key = ?', [...ids(s), Number(item.id), def.key]);
  return runnerShape(row);
}

export async function setRunnerMode(s, runnerId, mode) {
  if (!MODES.includes(mode)) fail(400, `Runner mode must be one of: ${MODES.join(', ')}.`);
  const id = idOf(runnerId, 'Runner');
  const row = await one('SELECT * FROM gtm_runners WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) fail(404, 'Runner not found.');
  await q('UPDATE gtm_runners SET mode = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [mode, id, ...ids(s)]);
  return runnerShape({ ...row, mode });
}

export async function runnersForCampaign(s, campaignId) {
  const cid = idOf(campaignId, 'Campaign');
  const rows = await q('SELECT * FROM gtm_runners WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id', [cid, ...ids(s)]);
  const out = [];
  for (const row of rows) {
    const last = await one('SELECT * FROM gtm_runner_runs WHERE runner_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 1', [Number(row.id), ...ids(s)]);
    out.push(runnerShape(row, last ? runShape(last) : null));
  }
  return out;
}

export async function runnerById(s, runnerId) {
  const id = idOf(runnerId, 'Runner');
  const row = await one('SELECT * FROM gtm_runners WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) fail(404, 'Runner not found.');
  const last = await one('SELECT * FROM gtm_runner_runs WHERE runner_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 1', [id, ...ids(s)]);
  return runnerShape(row, last ? runShape(last) : null);
}

export async function startRun(s, { runnerId = null, runnerKey = null, campaignId = null, itemId = null, mode = 'manual', dryRun = false } = {}) {
  let runner = null;
  if (runnerId != null) runner = await runnerById(s, runnerId);
  const key = runner?.runnerKey || runnerKey;
  if (!key || !runnerDef(key)) fail(400, `Unknown runner '${key}'.`);
  const ins = await q(`INSERT INTO gtm_runner_runs (runner_id, campaign_id, item_id, workspace_id, project_id, runner_key, mode, dry_run, status, actor_id)
    VALUES (?,?,?,?,?,?,?,?, 'running', ?)`,
    [runner ? runner.id : null, runner ? runner.campaignId : (campaignId ?? null), runner ? runner.itemId : (itemId ?? null), ...ids(s), key, runner ? runner.mode : mode, dryRun ? 1 : 0, s.userId ?? null]);
  const row = await one('SELECT * FROM gtm_runner_runs WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(ins.insertId), ...ids(s)]);
  return runShape(row);
}

export async function finishRun(s, runId, { status = 'done', processed = 0, skippedDone = 0, costMicro = 0, detail = {} } = {}) {
  const id = idOf(runId, 'Run');
  const row = await one('SELECT * FROM gtm_runner_runs WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) fail(404, 'Run not found.');
  await q('UPDATE gtm_runner_runs SET status = ?, processed = ?, skipped_done = ?, cost_micro = ?, detail = ?, finished_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [status, processed | 0, skippedDone | 0, Math.round(Number(costMicro) || 0), JSON.stringify(detail || {}), id, ...ids(s)]);
  return runShape({ ...row, status, processed, skipped_done: skippedDone, cost_micro: costMicro, detail: JSON.stringify(detail || {}) });
}

export async function runHistory(s, itemId, limit = 20) {
  const item = await itemRow(s, itemId);
  const lim = Math.min(100, Math.max(1, limit | 0));
  const rows = await q(`SELECT * FROM gtm_runner_runs WHERE item_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT ${lim}`, [Number(item.id), ...ids(s)]);
  return rows.map(runShape);
}

// Claim one contact for processing. The UNIQUE key does the work: a
// duplicate insert fails, and the existing row says why the contact is
// skipped (done / miss / capped are terminal; a 'claimed' row from a
// dead run is still a claim — conservative exactly-once). The one
// exception is 'failed': a provider error is retryable, so a failed
// claim is re-claimed by the next run (same row, new run id).
export async function claimContact(s, { runId, contactId = null, claimKey } = {}) {
  if (!claimKey) fail(400, 'A claim key is required.');
  try {
    const ins = await q('INSERT INTO gtm_enrich_claims (run_id, workspace_id, project_id, contact_id, claim_key, status) VALUES (?,?,?,?,?,?)',
      [runId ?? null, ...ids(s), contactId ?? null, claimKey, 'claimed']);
    return { claimed: true, claimId: Number(ins.insertId) };
  } catch (e) {
    if (e && (e.code === 'ER_DUP_ENTRY' || /duplicate/i.test(String(e.message)))) {
      const existing = await one('SELECT * FROM gtm_enrich_claims WHERE workspace_id = ? AND project_id = ? AND claim_key = ?', [...ids(s), claimKey]);
      if (existing) {
        if (existing.status === 'failed') {
          await q('UPDATE gtm_enrich_claims SET status = ?, run_id = ?, contact_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
            ['claimed', runId ?? null, contactId ?? null, Number(existing.id), ...ids(s)]);
          return { claimed: true, claimId: Number(existing.id), reclaimed: true };
        }
        return { claimed: false, existing: claimShape(existing) };
      }
    }
    throw e;
  }
}

function claimShape(row) {
  return {
    id: Number(row.id), runId: row.run_id != null ? Number(row.run_id) : null,
    contactId: row.contact_id != null ? Number(row.contact_id) : null,
    claimKey: row.claim_key, tier: row.tier || null, source: row.source || null,
    status: row.status, costMicro: Number(row.cost_micro) || 0, result: json(row.result, {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export async function recordClaimResult(s, claimId, { tier = null, source = null, status, costMicro = 0, result = {} } = {}) {
  const id = idOf(claimId, 'Claim');
  if (!['done', 'miss', 'failed', 'capped'].includes(status)) fail(400, `Claim status must be done, miss, failed or capped.`);
  const row = await one('SELECT * FROM gtm_enrich_claims WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!row) fail(404, 'Claim not found.');
  await q('UPDATE gtm_enrich_claims SET tier = ?, source = ?, status = ?, cost_micro = ?, result = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [tier, source, status, Math.round(Number(costMicro) || 0), JSON.stringify(result || {}), id, ...ids(s)]);
  return claimShape({ ...row, tier, source, status, cost_micro: costMicro, result: JSON.stringify(result || {}) });
}

export async function claimsForRun(s, runId) {
  const id = idOf(runId, 'Run');
  const rows = await q('SELECT * FROM gtm_enrich_claims WHERE run_id = ? AND workspace_id = ? AND project_id = ? ORDER BY id', [id, ...ids(s)]);
  return rows.map(claimShape);
}

export async function claimTotals(s, runId) {
  const id = idOf(runId, 'Run');
  const row = await one('SELECT COUNT(*) AS rows_n, COALESCE(SUM(cost_micro), 0) AS cost FROM gtm_enrich_claims WHERE run_id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  return { rows: Number(row?.rows_n) || 0, costMicro: Number(row?.cost) || 0 };
}

// The per-item runner map both shells render: itemId -> { runner,
// history } for every item of the campaign that carries a runner.
// Phase 2 added more runner families per item; this legacy map keeps
// ONE runner per item and deterministically prefers the enrichment
// waterfall (the Phase 1 box renders from it). runnersByItemKey below
// is the full map.
export async function runnersByItem(s, campaignId) {
  const runners = await runnersForCampaign(s, campaignId);
  const out = {};
  for (const r of runners) {
    const existing = out[r.itemId];
    if (existing && existing.runner.runnerKey === 'enrichment-waterfall') continue;
    if (existing && r.runnerKey !== 'enrichment-waterfall') continue;
    const history = await runHistory(s, r.itemId, 10);
    out[r.itemId] = { runner: r, history: history.filter((h) => h.runnerKey === r.runnerKey) };
  }
  return out;
}

// Phase 2: itemId -> runnerKey -> { runner, history } for EVERY runner
// on the item, each with its own run history (runHistory is per-item,
// so filter by the runner's key). Both shells render the probe and
// measurement boxes from this map.
export async function runnersByItemKey(s, campaignId) {
  const runners = await runnersForCampaign(s, campaignId);
  const out = {};
  const historyCache = new Map();
  for (const r of runners) {
    if (!historyCache.has(r.itemId)) historyCache.set(r.itemId, await runHistory(s, r.itemId, 10));
    (out[r.itemId] ||= {})[r.runnerKey] = {
      runner: r,
      history: historyCache.get(r.itemId).filter((h) => h.runnerKey === r.runnerKey),
    };
  }
  return out;
}

// How many of a contact list are already terminal in the ledger (the
// re-run skip count the run record carries).
export async function countClaimed(s, claimKeys) {
  if (!claimKeys?.length) return 0;
  const marks = claimKeys.map(() => '?').join(',');
  const row = await one(`SELECT COUNT(*) AS n FROM gtm_enrich_claims WHERE workspace_id = ? AND project_id = ? AND claim_key IN (${marks})`, [...ids(s), ...claimKeys]);
  return Number(row?.n) || 0;
}
