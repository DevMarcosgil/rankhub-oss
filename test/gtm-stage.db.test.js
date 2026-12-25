// GTM Executors Phase 4 — DB half: migration 925, the dependency
// graph, stage derivation against real rows, and the ACCEPTANCE
// scenario from spec id 5: one item parks on approval while every
// independent item completes (proven by run-history order), the owner
// queue shows the parked item with its age throughout, and unblocking
// resumes it exactly once — no duplicate approvals, no re-spend.
// The fake executor queues REAL Tier-2 approvals through
// src/harness/policy.js (the drafter's own path); only the composing
// is fake. Deciding approvals is simulated by status update — the
// engine reads pending-ness; the decide path itself is policy.js's
// own tested surface (owner_only API).
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=<redacted>
//     node scripts/quiet.mjs -- node --test test/gtm-stage.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runners = await import('../src/gtm/runner-store.js');
const stage = await import('../src/gtm/stage-store.js');
const { queueApproval } = await import('../src/harness/policy.js');

const WS = 9901, P = 9902;
const S = { workspaceId: WS, projectId: P, userId: 7 };
const FOREIGN = { workspaceId: 7777, projectId: P, userId: 8 };

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

const throws = async (fn, status, pattern) => {
  try { await fn(); } catch (e) {
    assert.equal(e.statusCode, status, `expected ${status}, got ${e.statusCode}: ${e.message}`);
    if (pattern) assert.match(e.message, pattern);
    return;
  }
  assert.fail(`expected a ${status} error`);
};

let campaignId, A, B, C, D, E, F;

test('setup: one campaign; A/B/C/D in Layer 1, E in Layer 2, F is Layer 1 tail', async () => {
  // queueApproval reads the workspace's harness policy — the row must exist.
  await q("INSERT INTO workspaces (id, name, slug, plan) VALUES (?, 'Stage WS', 'stage-ws-9901', 'internal')", [WS]);
  const { id } = await gtm.createCampaign(S, { name: 'Stage Engine Acceptance' });
  campaignId = id;
  const d = await gtm.campaignDetail(S, id);
  [A, B, C, D, F] = d.layers[0].items.map((i) => i.id);
  E = d.layers[1].items[0].id;
  for (const itemId of [A, B, C, D, E]) {
    await runners.attachRunner(S, { itemId, runnerKey: 'activation-drafter', mode: 'assisted' });
  }
});

test('migration 925: the stage tables exist', async () => {
  const names = (await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  for (const t of ['gtm_item_deps', 'gtm_stage_events']) assert.ok(names.includes(t), `${t} missing`);
});

test('setDependencies: D depends on A; the board shows D blocked with A unmet', async () => {
  const out = await stage.setDependencies(S, D, [A]);
  assert.deepEqual(out.dependsOn, [A]);
  const edges = await stage.dependenciesFor(S, campaignId);
  assert.deepEqual(edges, [{ itemId: D, dependsOnId: A }]);
  const board = await stage.stageBoard(S, { campaignId });
  const dItem = board.items.find((i) => i.itemId === D);
  assert.equal(dItem.stage, 'blocked-on-dependency');
  assert.deepEqual(dItem.unmetDeps, [A]);
  assert.equal(board.items.find((i) => i.itemId === A).stage, 'ready');
});

test('setDependencies: self, cycle, cross-campaign and foreign writes are refused', async () => {
  await throws(() => stage.setDependencies(S, A, [A]), 400, /itself/);
  await throws(() => stage.setDependencies(S, A, [D]), 400, /cycle/);
  const other = await gtm.createCampaign(S, { name: 'Other Campaign' });
  const od = await gtm.campaignDetail(S, other.id);
  await throws(() => stage.setDependencies(S, A, [od.layers[0].items[0].id]), 400, /one campaign/);
  await throws(() => stage.setDependencies(FOREIGN, A, [B]), 404);
  await throws(() => stage.setDependencies(S, A, [999999]), 404);
  // Nothing was written by the refused calls.
  assert.deepEqual(await stage.dependenciesFor(S, campaignId), [{ itemId: D, dependsOnId: A }]);
});

test('setDependencies replaces the edge set (no accumulation)', async () => {
  await stage.setDependencies(S, D, [A, B]);
  assert.deepEqual((await stage.dependenciesFor(S, campaignId)).filter((e) => e.itemId === D).map((e) => e.dependsOnId).sort(), [A, B].sort());
  await stage.setDependencies(S, D, [A]);
  assert.deepEqual(await stage.dependenciesFor(S, campaignId), [{ itemId: D, dependsOnId: A }]);
});

// --- the acceptance scenario -------------------------------------------
// The fake executor: A's first run queues two real Tier-2 approvals
// (the park); A's resume finds them decided and drafts nothing new.
// Every other item's run simply finishes. Runs ride the real run
// ledger so run-history order is evidence, not narration.
const invocations = new Map();
const bump = (id) => invocations.set(id, (invocations.get(id) || 0) + 1);

async function pendingForItem(itemId) {
  const rows = await q("SELECT id FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND entity_ref LIKE ? AND status = 'pending'",
    [WS, P, `gtm-draft:${campaignId}:item-${itemId}:%`]);
  return rows.map((r) => Number(r.id));
}

const fakeExecutor = async (s, { item }) => {
  bump(item.itemId);
  const run = await runners.startRun(s, { runnerKey: 'activation-drafter', campaignId: item.campaignId, itemId: item.itemId, mode: 'assisted' });
  if (item.itemId === A) {
    const stillPending = await pendingForItem(A);
    if (stillPending.length) {
      // A re-run while its drafts are still pending must never happen
      // (the scheduler only picks ready items) — and if it did, the
      // drafter's exactly-once rule would create nothing new anyway.
      await runners.finishRun(s, run.id, { status: 'done', processed: 0, skippedDone: stillPending.length, detail: { approvals: stillPending } });
      return { runId: run.id, approvalIds: stillPending, outcome: 'progress' };
    }
    const prior = await q("SELECT id FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND entity_ref LIKE ?",
      [WS, P, `gtm-draft:${campaignId}:item-${A}:%`]);
    if (prior.length) {
      // The resume: approvals decided, nothing new to draft.
      await runners.finishRun(s, run.id, { status: 'done', processed: 0, skippedDone: prior.length, detail: { approvals: [], resumed: true } });
      return { runId: run.id, approvalIds: [], outcome: 'done' };
    }
    const ids = [];
    for (let touch = 1; touch <= 2; touch++) {
      const ap = await queueApproval(s.workspaceId, {
        projectId: s.projectId, tool: 'gtm-harness', action: 'draft-send',
        entityRef: `gtm-draft:${campaignId}:item-${A}:${touch}`,
        payload: { kind: 'outreach-draft', campaign_id: campaignId, touch },
        requester: { runner: 'activation-drafter', user_id: s.userId }, tier: 2,
        reason: 'Stage-engine acceptance draft — a human approves before anything is sent.',
        facts: [`touch: ${touch} of 2`],
      });
      ids.push(Number(ap.id));
    }
    await runners.finishRun(s, run.id, { status: 'done', processed: ids.length, detail: { approvals: ids } });
    return { runId: run.id, approvalIds: ids, outcome: 'progress' };
  }
  await runners.finishRun(s, run.id, { status: 'done', processed: 1, detail: {} });
  return { runId: run.id, approvalIds: [], outcome: 'done' };
};

test('acceptance 1: workNext works A first — and A PARKS on its approvals', async () => {
  const out = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(out.worked, true);
  assert.equal(out.itemId, A);
  assert.equal(out.stage, 'waiting-on-approval');
  const board = await stage.stageBoard(S, { campaignId });
  assert.equal(board.items.find((i) => i.itemId === A).stage, 'waiting-on-approval');
  assert.equal(board.items.find((i) => i.itemId === A).pendingApprovals, 2);
  assert.equal(board.items.find((i) => i.itemId === B).stage, 'ready');
  assert.equal(board.items.find((i) => i.itemId === D).stage, 'blocked-on-dependency');
});

test('acceptance 2: the owner queue shows A parked, with age, while work continues', async () => {
  const queue = await stage.ownerQueue(S);
  assert.equal(queue.line, '0 items building, 1 parked on you');
  assert.equal(queue.parked.length, 1);
  assert.equal(queue.parked[0].itemId, A);
  assert.equal(queue.parked[0].pendingApprovals, 2);
  assert.ok(queue.parked[0].ageMs >= 0 && queue.parked[0].parkedSince);
  assert.equal(queue.parked[0].campaignId, campaignId);
});

test('acceptance 3: B and C complete while A stays parked — run history proves the order', async () => {
  const b = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(b.itemId, B); assert.equal(b.stage, 'done');
  const c = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(c.itemId, C); assert.equal(c.stage, 'done');
  // E (Layer 2) is independent of A, so the scheduler works it too —
  // its run finishes, but Layer 2 is locked (Layer 1 is not passed),
  // so the gate holds its completion. Then nothing workable remains:
  // A parked, D blocked, E held. The pipeline reports, not errors.
  const e = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(e.itemId, E); assert.equal(e.outcome, 'gate-held');
  const idle = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(idle.worked, false);
  assert.equal(idle.counts['waiting-on-approval'], 1);
  assert.equal(idle.counts['blocked-on-dependency'], 1);
  // Order evidence: A's run predates B's and C's runs; the stage
  // events read parked(A) → completed(B) → completed(C) → gate-held(E).
  const runs = await q('SELECT item_id, id FROM gtm_runner_runs WHERE workspace_id = ? AND project_id = ? AND campaign_id = ? ORDER BY id', [WS, P, campaignId]);
  assert.deepEqual(runs.map((r) => Number(r.item_id)), [A, B, C, E]);
  const events = await stage.stageEvents(S, campaignId);
  assert.deepEqual(events.map((e) => `${e.event}:${e.itemId}`), [`parked:${A}`, `completed:${B}`, `completed:${C}`, `gate-held:${E}`]);
  // The parked item is still on the owner queue, age intact.
  const queue = await stage.ownerQueue(S);
  assert.equal(queue.parked.length, 1);
  assert.equal(queue.parked[0].itemId, A);
});

test('acceptance 4: deciding A’s approvals un-parks it; the resume happens exactly once', async () => {
  const pending = await pendingForItem(A);
  assert.equal(pending.length, 2);
  await q("UPDATE harness_approvals SET status = 'executed', decided_at = NOW(3) WHERE workspace_id = ? AND id IN (?,?)", [WS, pending[0], pending[1]]);
  const board = await stage.stageBoard(S, { campaignId });
  assert.equal(board.items.find((i) => i.itemId === A).stage, 'ready');
  const out = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(out.itemId, A);
  assert.equal(out.stage, 'done');
  assert.equal(invocations.get(A), 2, 'A executed twice total: the park run and the resume');
  // No duplicate approvals were created by the resume.
  const all = await q("SELECT id FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND entity_ref LIKE ?", [WS, P, `gtm-draft:${campaignId}:item-${A}:%`]);
  assert.equal(all.length, 2);
  const events = await stage.stageEvents(S, campaignId);
  assert.deepEqual(events.filter((e) => e.itemId === A).map((e) => e.event), ['parked', 'resumed', 'completed']);
  // A second scheduler pass does NOT resume A again.
  const again = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(again.itemId, D, 'D is next now that A is done');
  assert.equal(invocations.get(A), 2);
});

test('acceptance 5: D completed only after A — exactly once', async () => {
  const board = await stage.stageBoard(S, { campaignId });
  assert.equal(board.items.find((i) => i.itemId === D).stage, 'done');
  assert.equal(invocations.get(D), 1);
  // Run-history order for the whole scenario: A, B, C, E(held), A(resume), D.
  const runs = await q('SELECT item_id FROM gtm_runner_runs WHERE workspace_id = ? AND project_id = ? AND campaign_id = ? ORDER BY id', [WS, P, campaignId]);
  assert.deepEqual(runs.map((r) => Number(r.item_id)), [A, B, C, E, A, D]);
});

test('gate law: held work waits for the gate — the scheduler does not spin on it', async () => {
  // E's work finished in acceptance 3 but its completion is held
  // (Layer 1 not passed → Layer 2 locked). While the gate holds, the
  // scheduler leaves E alone instead of re-running it every pass.
  const row = await one('SELECT done FROM gtm_items WHERE id = ?', [E]);
  assert.equal(Number(row.done), 0);
  const idle = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(idle.worked, false);
  assert.equal(invocations.get(E), 1, 'E ran once — no spin while gate-held');
  // Finish Layer 1 by hand (the owner's own toggle) — Layer 2 opens,
  // and the scheduler completes E on the next pass.
  await gtm.toggleItem(S, F, true);
  const out = await stage.workNext(S, { executor: fakeExecutor });
  assert.equal(out.itemId, E);
  assert.equal(out.stage, 'done');
  const row2 = await one('SELECT done FROM gtm_items WHERE id = ?', [E]);
  assert.equal(Number(row2.done), 1);
  const events = await stage.stageEvents(S, campaignId);
  assert.deepEqual(events.filter((e) => e.itemId === E).map((e) => e.event), ['gate-held', 'completed']);
});

test('scope isolation: a foreign workspace sees an empty board and queue', async () => {
  const board = await stage.stageBoard(FOREIGN, {});
  assert.equal(board.items.length, 0);
  const queue = await stage.ownerQueue(FOREIGN);
  assert.equal(queue.parked.length, 0);
  assert.equal(queue.line, '0 items building, 0 parked on you');
});
