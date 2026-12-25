// GTM Executors Phase 4 — the Non-Blocking Stage Engine store
// (migration 925). Every read and write is scoped by
// (workspace_id, project_id) like the code around it. The pure rules
// (cycle check, stage derivation, scheduler pick, queue line) live in
// src/gtm/stage-engine.js; this module enforces them against real
// rows. Stages are DERIVED on every read from gtm_items (done),
// gtm_item_deps (unmet prerequisites), gtm_runner_runs (in-flight
// runs + the approvals each run created) and harness_approvals
// (still-pending = parked) — never stored, so they cannot drift.
// Design: docs/gtm-executors-phase4-design.md.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { findCycle, deriveStage, pickNextReady, queueCounts, queueLine } from './stage-engine.js';
import { layerStates } from './engine.js';
import { modeAllowedFor, canExecute } from './runners.js';
import * as gtmStore from './store.js';
import * as runnerStore from './runner-store.js';

const ids = (s) => [s.workspaceId, s.projectId];
const json = (v, fallback) => { try { return v == null ? fallback : typeof v === 'string' ? JSON.parse(v) : v; } catch { return fallback; } };
// The scheduler executes ONE runner per item per pass — the primary
// workable one. Owners who attach several runners to a step still
// run the others from their Phase 1–3 boxes, unchanged.
const RUNNER_PRIORITY = ['enrichment-waterfall', 'foundation-probes', 'measurement-verdicts', 'activation-drafter'];

async function itemRow(s, itemId) {
  const id = idOf(itemId, 'Checklist item');
  const item = await one('SELECT * FROM gtm_items WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, ...ids(s)]);
  if (!item) fail(404, 'Checklist item not found.');
  return item;
}

// --- (a) the explicit dependency graph --------------------------------

export async function setDependencies(s, itemId, dependsOnIds) {
  const item = await itemRow(s, itemId);
  const wanted = [...new Set((dependsOnIds || []).map((v) => idOf(v, 'Dependency item')))];
  if (wanted.includes(Number(item.id))) fail(400, 'An item cannot depend on itself.');
  if (wanted.length) {
    const marks = wanted.map(() => '?').join(',');
    const rows = await q(`SELECT id, campaign_id FROM gtm_items WHERE workspace_id = ? AND project_id = ? AND id IN (${marks})`, [...ids(s), ...wanted]);
    if (rows.length !== wanted.length) fail(404, 'Dependency item not found.');
    if (rows.some((r) => Number(r.campaign_id) !== Number(item.campaign_id))) {
      fail(400, 'Dependencies stay inside one campaign — a step can only wait on steps of its own campaign.');
    }
    const existing = await q('SELECT item_id, depends_on_item_id FROM gtm_item_deps WHERE workspace_id = ? AND project_id = ? AND campaign_id = ?', [...ids(s), Number(item.campaign_id)]);
    const edges = existing
      .filter((e) => Number(e.item_id) !== Number(item.id))
      .map((e) => ({ itemId: Number(e.item_id), dependsOnId: Number(e.depends_on_item_id) }));
    for (const dep of wanted) edges.push({ itemId: Number(item.id), dependsOnId: dep });
    const cycle = findCycle(edges);
    if (cycle) fail(400, `That dependency would close a cycle: ${cycle.join(' → ')}. Nothing was written.`);
  }
  await q('DELETE FROM gtm_item_deps WHERE workspace_id = ? AND project_id = ? AND item_id = ?', [...ids(s), Number(item.id)]);
  for (const dep of wanted) {
    await q('INSERT INTO gtm_item_deps (workspace_id, project_id, campaign_id, item_id, depends_on_item_id, created_by) VALUES (?,?,?,?,?,?)',
      [...ids(s), Number(item.campaign_id), Number(item.id), dep, s.userId ?? null]);
  }
  return { itemId: Number(item.id), dependsOn: wanted };
}

export async function dependenciesFor(s, campaignId) {
  const cid = idOf(campaignId, 'Campaign');
  const rows = await q('SELECT item_id, depends_on_item_id FROM gtm_item_deps WHERE workspace_id = ? AND project_id = ? AND campaign_id = ? ORDER BY item_id, depends_on_item_id', [...ids(s), cid]);
  return rows.map((r) => ({ itemId: Number(r.item_id), dependsOnId: Number(r.depends_on_item_id) }));
}

// --- stage derivation --------------------------------------------------

async function loadBoard(s, campaignId = null) {
  const scoped = [...ids(s)];
  const campClause = campaignId ? 'AND i.campaign_id = ?' : '';
  const campArgs = campaignId ? [campaignId] : [];
  const items = await q(`SELECT i.id AS item_id, i.campaign_id, i.layer_id, i.label, i.tag, i.sort, i.done,
      l.layer_no, l.name AS layer_name, c.name AS campaign_name
    FROM gtm_items i
    JOIN gtm_layers l ON l.id = i.layer_id
    JOIN gtm_campaigns c ON c.id = i.campaign_id
    WHERE i.workspace_id = ? AND i.project_id = ? ${campClause}
    ORDER BY i.campaign_id, l.layer_no, i.sort, i.id`, [...scoped, ...campArgs]);

  // Layer gate states per campaign (the engine's own layerStates over
  // counted rows — the same computation campaignDetail renders).
  const layerRows = await q(`SELECT * FROM gtm_layers WHERE workspace_id = ? AND project_id = ? ${campaignId ? 'AND campaign_id = ?' : ''} ORDER BY campaign_id, layer_no`, [...scoped, ...campArgs]);
  const countByLayer = new Map();
  for (const it of items) {
    const k = Number(it.layer_id);
    const cur = countByLayer.get(k) || { total: 0, done: 0 };
    cur.total += 1; if (Number(it.done) === 1) cur.done += 1;
    countByLayer.set(k, cur);
  }
  const layersByCampaign = new Map();
  for (const l of layerRows) {
    const k = Number(l.campaign_id);
    if (!layersByCampaign.has(k)) layersByCampaign.set(k, []);
    layersByCampaign.get(k).push({
      id: Number(l.id), no: Number(l.layer_no),
      total: countByLayer.get(Number(l.id))?.total || 0,
      done: countByLayer.get(Number(l.id))?.done || 0,
      overridden: l.override_at != null,
    });
  }
  const layerStateById = new Map();
  for (const [, counted] of layersByCampaign) {
    for (const st of layerStates(counted)) layerStateById.set(st.id, st.state);
  }

  const depRows = await q(`SELECT item_id, depends_on_item_id FROM gtm_item_deps WHERE workspace_id = ? AND project_id = ? ${campaignId ? 'AND campaign_id = ?' : ''}`, [...scoped, ...campArgs]);
  const depsByItem = new Map();
  for (const d of depRows) {
    const k = Number(d.item_id);
    if (!depsByItem.has(k)) depsByItem.set(k, []);
    depsByItem.get(k).push(Number(d.depends_on_item_id));
  }
  const doneById = new Map(items.map((i) => [Number(i.item_id), Number(i.done) === 1]));

  const runnerRows = await q('SELECT item_id, runner_key, mode FROM gtm_runners WHERE workspace_id = ? AND project_id = ?', scoped);
  const runnersByItem = new Map();
  for (const r of runnerRows) {
    const k = Number(r.item_id);
    if (!runnersByItem.has(k)) runnersByItem.set(k, []);
    runnersByItem.get(k).push({ runnerKey: r.runner_key, mode: r.mode });
  }

  const flyingRows = await q("SELECT DISTINCT item_id FROM gtm_runner_runs WHERE workspace_id = ? AND project_id = ? AND status = 'running' AND item_id IS NOT NULL", scoped);
  const flying = new Set(flyingRows.map((r) => Number(r.item_id)));

  // An item whose work finished but whose completion the layer gate
  // held (its latest stage event is 'gate-held') has nothing new to
  // do until the gate opens — the scheduler must not spin re-running
  // it on every pass. It becomes workable again the moment its layer
  // unlocks, and then completes.
  const eventRows = await q('SELECT item_id, event FROM gtm_stage_events WHERE workspace_id = ? AND project_id = ? ORDER BY id', scoped);
  const lastEventByItem = new Map();
  for (const e of eventRows) lastEventByItem.set(Number(e.item_id), e.event);

  // Pending approvals per item: the approvals each of the item's runs
  // created (run detail), filtered to those still pending. The
  // earliest pending approval's created_at is when the item parked.
  const runRows = await q('SELECT item_id, detail FROM gtm_runner_runs WHERE workspace_id = ? AND project_id = ? AND item_id IS NOT NULL', scoped);
  const approvalIdsByItem = new Map();
  for (const r of runRows) {
    const d = json(r.detail, {});
    if (!Array.isArray(d.approvals) || !d.approvals.length) continue;
    const k = Number(r.item_id);
    if (!approvalIdsByItem.has(k)) approvalIdsByItem.set(k, []);
    for (const aid of d.approvals) approvalIdsByItem.get(k).push(Number(aid));
  }
  const pendingByItem = new Map();
  const allApprovalIds = [...new Set([...approvalIdsByItem.values()].flat())];
  if (allApprovalIds.length) {
    const marks = allApprovalIds.map(() => '?').join(',');
    const prows = await q(`SELECT id, created_at FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND status = 'pending' AND id IN (${marks})`, [...scoped, ...allApprovalIds]);
    const pending = new Map(prows.map((r) => [Number(r.id), r.created_at]));
    for (const [itemId, aids] of approvalIdsByItem) {
      const mine = aids.filter((a) => pending.has(a));
      if (!mine.length) continue;
      const since = mine.map((a) => pending.get(a)).sort((x, y) => new Date(x) - new Date(y))[0];
      pendingByItem.set(itemId, { count: mine.length, since });
    }
  }

  const now = Date.now();
  return items.map((i) => {
    const itemId = Number(i.item_id);
    const deps = depsByItem.get(itemId) || [];
    const unmetDeps = deps.filter((d) => !doneById.get(d));
    const pend = pendingByItem.get(itemId) || { count: 0, since: null };
    const mine = runnersByItem.get(itemId) || [];
    const workableRunners = mine
      .filter((r) => r.mode !== 'manual' && r.runnerKey !== 'signal-watcher' && modeAllowedFor(r.runnerKey, r.mode).ok)
      .sort((a, b) => RUNNER_PRIORITY.indexOf(a.runnerKey) - RUNNER_PRIORITY.indexOf(b.runnerKey));
    const layerState = layerStateById.get(Number(i.layer_id)) || 'open';
    const layerLocked = layerState === 'locked';
    const gateHeld = lastEventByItem.get(itemId) === 'gate-held';
    const parkedSince = pend.since ? new Date(pend.since).toISOString() : null;
    return {
      itemId, campaignId: Number(i.campaign_id), campaignName: i.campaign_name,
      layerId: Number(i.layer_id), layerNo: Number(i.layer_no), layerName: i.layer_name,
      label: i.label, tag: i.tag || null, sort: Number(i.sort) || 0,
      done: Number(i.done) === 1,
      stage: deriveStage({ done: Number(i.done) === 1, unmetDeps: unmetDeps.length, pendingApprovals: pend.count, inFlight: flying.has(itemId) }),
      dependsOn: deps, unmetDeps,
      pendingApprovals: pend.count, parkedSince,
      ageMs: parkedSince ? Math.max(0, now - new Date(parkedSince).getTime()) : 0,
      inFlight: flying.has(itemId),
      workable: workableRunners.length > 0 && !(layerLocked && gateHeld),
      gateHeld,
      primaryRunnerKey: workableRunners[0]?.runnerKey || null,
      runnerKeys: mine.map((r) => r.runnerKey),
      layerState, layerLocked,
    };
  });
}

export async function stageBoard(s, { campaignId = null } = {}) {
  const cid = campaignId == null ? null : idOf(campaignId, 'Campaign');
  const items = await loadBoard(s, cid);
  return { items, counts: queueCounts(items) };
}

// --- (d) the one owner queue -------------------------------------------

export async function ownerQueue(s) {
  const { items, counts } = await stageBoard(s);
  const parked = items
    .filter((i) => i.stage === 'waiting-on-approval')
    .sort((a, b) => new Date(a.parkedSince) - new Date(b.parkedSince));
  return {
    counts, line: queueLine(counts), parked,
    building: items.filter((i) => i.stage === 'building'),
  };
}

// --- stage events --------------------------------------------------------

async function logEvent(s, item, event, detail = {}, actorId = null) {
  await q('INSERT INTO gtm_stage_events (workspace_id, project_id, campaign_id, item_id, event, detail, actor_id) VALUES (?,?,?,?,?,?,?)',
    [...ids(s), Number(item.campaignId), Number(item.itemId ?? item.id), event, JSON.stringify(detail || {}), actorId ?? s.userId ?? null]);
}

async function latestEvent(s, itemId) {
  const row = await one('SELECT * FROM gtm_stage_events WHERE workspace_id = ? AND project_id = ? AND item_id = ? ORDER BY id DESC LIMIT 1', [...ids(s), itemId]);
  return row ? { id: Number(row.id), event: row.event, detail: json(row.detail, {}), actorId: row.actor_id, at: row.created_at } : null;
}

export async function stageEvents(s, campaignId, { itemId = null, limit = 100 } = {}) {
  const cid = idOf(campaignId, 'Campaign');
  const lim = Math.min(500, Math.max(1, limit | 0));
  const rows = itemId == null
    ? await q(`SELECT * FROM gtm_stage_events WHERE workspace_id = ? AND project_id = ? AND campaign_id = ? ORDER BY id ASC LIMIT ${lim}`, [...ids(s), cid])
    : await q(`SELECT * FROM gtm_stage_events WHERE workspace_id = ? AND project_id = ? AND campaign_id = ? AND item_id = ? ORDER BY id ASC LIMIT ${lim}`, [...ids(s), cid, idOf(itemId, 'Checklist item')]);
  return rows.map((r) => ({
    id: Number(r.id), campaignId: Number(r.campaign_id), itemId: Number(r.item_id),
    event: r.event, detail: json(r.detail, {}), actorId: r.actor_id, at: r.created_at,
  }));
}

// --- (c) + (f) the scheduler ---------------------------------------------
// Executes the item's primary workable runner through the same run
// functions the Phase 1–3 boxes call. The work-next action in either
// shell is the owner's tap, so assisted runners execute with that tap
// as their confirm — the contract of the runner's own Run button.
export async function executeItemRun(s, { item, actorId = null } = {}) {
  const runners = await runnerStore.runnersForCampaign(s, item.campaignId);
  const mine = runners.filter((r) => r.itemId === Number(item.itemId));
  const workable = mine
    .filter((r) => r.mode !== 'manual' && r.runnerKey !== 'signal-watcher' && modeAllowedFor(r.runnerKey, r.mode).ok)
    .sort((a, b) => RUNNER_PRIORITY.indexOf(a.runnerKey) - RUNNER_PRIORITY.indexOf(b.runnerKey));
  const runner = workable[0];
  if (!runner) return { runId: null, approvalIds: [], outcome: 'progress', note: 'No workable runner on that step.' };
  const gate = canExecute(runner.mode, { confirm: true });
  if (!gate.ok) return { runId: null, approvalIds: [], outcome: 'progress', note: gate.reason };
  if (runner.runnerKey === 'enrichment-waterfall') {
    const { runWaterfall, listContacts } = await import('./waterfall.js');
    const { productionAdapters } = await import('./waterfall-adapters.js');
    const contacts = await listContacts(s, runner.config?.tag || 'lead-builder');
    const out = await runWaterfall(s, {
      runnerId: runner.id, mode: runner.mode, contacts,
      capCents: Number(runner.config?.capCents) || 25, dryRun: false,
      adapters: productionAdapters({ workspaceId: s.workspaceId }),
    });
    return { runId: out.run.id, approvalIds: [], outcome: 'done' };
  }
  if (runner.runnerKey === 'foundation-probes') {
    const { runProbeForRunner } = await import('./probe-runner.js');
    const out = await runProbeForRunner(s, { runnerId: runner.id, confirm: true });
    return { runId: out.run.id, approvalIds: [], outcome: 'done' };
  }
  if (runner.runnerKey === 'measurement-verdicts') {
    const { runMeasurementForRunner } = await import('./measure-runner.js');
    const out = await runMeasurementForRunner(s, { runnerId: runner.id, confirm: true });
    return { runId: out.run.id, approvalIds: [], outcome: 'done' };
  }
  if (runner.runnerKey === 'activation-drafter') {
    const { runDrafter } = await import('./draft-runner.js');
    const out = await runDrafter(s, { campaignId: item.campaignId, itemId: item.itemId, confirm: true, actorId });
    return { runId: out.runId, approvalIds: out.approvalIds, outcome: out.approvalIds.length ? 'progress' : 'done' };
  }
  return { runId: null, approvalIds: [], outcome: 'progress', note: `The scheduler does not run '${runner.runnerKey}'.` };
}

// Work the next READY item in scope — exactly one per call. A parked
// or blocked item is passed over, never a stop; when nothing is
// ready the result is a report ({ worked: false, counts }), not an
// error. After the run: pending approvals park the item (a 'parked'
// event); a finished run with none left completes the item through
// the same gate-checked toggle a human takes — a locked layer holds
// the completion (a 'gate-held' event), it is never forced. An item
// whose last stage event is 'parked' and is worked again has, by
// construction, left the parked state (its approvals were decided):
// the re-execution is its resume, logged once as 'resumed', and the
// runner's own exactly-once machinery makes it create nothing twice.
export async function workNext(s, { executor = null, actorId = null } = {}) {
  const exec = executor || executeItemRun;
  const board = await stageBoard(s);
  const candidate = pickNextReady(board.items);
  if (!candidate) return { worked: false, reason: 'nothing-ready', counts: board.counts, line: queueLine(board.counts) };
  const last = await latestEvent(s, candidate.itemId);
  const resuming = last?.event === 'parked';
  const out = await exec(s, { item: candidate, actorId: actorId ?? s.userId ?? null });
  const after = await stageBoard(s, { campaignId: candidate.campaignId });
  const mine = after.items.find((i) => i.itemId === candidate.itemId);
  const counts = (await stageBoard(s)).counts;
  if (resuming) await logEvent(s, candidate, 'resumed', { runId: out?.runId ?? null }, actorId);
  if (mine && mine.pendingApprovals > 0) {
    await logEvent(s, candidate, 'parked', { runId: out?.runId ?? null, pendingApprovals: mine.pendingApprovals }, actorId);
    return { worked: true, itemId: candidate.itemId, campaignId: candidate.campaignId, runId: out?.runId ?? null, outcome: 'parked', stage: 'waiting-on-approval', counts };
  }
  if (out?.outcome === 'done') {
    try {
      await gtmStore.toggleItem(s, candidate.itemId, true);
    } catch (e) {
      if (e && e.statusCode === 409) {
        await logEvent(s, candidate, 'gate-held', { runId: out?.runId ?? null, reason: e.message }, actorId);
        return { worked: true, itemId: candidate.itemId, campaignId: candidate.campaignId, runId: out?.runId ?? null, outcome: 'gate-held', stage: mine?.stage || 'ready', counts };
      }
      throw e;
    }
    await logEvent(s, candidate, 'completed', { runId: out?.runId ?? null }, actorId);
    return { worked: true, itemId: candidate.itemId, campaignId: candidate.campaignId, runId: out?.runId ?? null, outcome: 'completed', stage: 'done', counts };
  }
  return { worked: true, itemId: candidate.itemId, campaignId: candidate.campaignId, runId: out?.runId ?? null, outcome: out?.outcome || 'progress', stage: mine?.stage || 'ready', counts };
}
