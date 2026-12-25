// GTM Executors Phase 4 — pure half: the stage engine's graph rules,
// state derivation, scheduler pick and owner-queue line. No DB, no I/O:
//   node scripts/quiet.mjs -- node --test test/gtm-stage.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

const engine = await import('../src/gtm/stage-engine.js');
const { STAGE_STATES, findCycle, deriveStage, pickNextReady, queueCounts, queueLine, ageLabel } = engine;

test('the five stage states, in the spec order', () => {
  assert.deepEqual(STAGE_STATES, ['ready', 'building', 'waiting-on-approval', 'blocked-on-dependency', 'done']);
});

test('findCycle: an acyclic graph returns null', () => {
  const edges = [
    { itemId: 2, dependsOnId: 1 },
    { itemId: 3, dependsOnId: 1 },
    { itemId: 4, dependsOnId: 2 },
    { itemId: 4, dependsOnId: 3 },
  ];
  assert.equal(findCycle(edges), null);
  assert.equal(findCycle([]), null);
});

test('findCycle: a self-edge is a cycle', () => {
  assert.deepEqual(findCycle([{ itemId: 5, dependsOnId: 5 }]), [5, 5]);
});

test('findCycle: a direct 2-cycle is named in order', () => {
  const cyc = findCycle([
    { itemId: 1, dependsOnId: 2 },
    { itemId: 2, dependsOnId: 1 },
  ]);
  assert.ok(Array.isArray(cyc) && cyc.length === 3);
  assert.equal(cyc[0], cyc[2]);
  assert.deepEqual([...new Set(cyc)].sort(), [1, 2]);
});

test('findCycle: a transitive cycle is caught (A→B→C→A)', () => {
  const cyc = findCycle([
    { itemId: 1, dependsOnId: 2 },
    { itemId: 2, dependsOnId: 3 },
    { itemId: 3, dependsOnId: 1 },
    { itemId: 9, dependsOnId: 1 },
  ]);
  assert.ok(Array.isArray(cyc));
  assert.equal(cyc[0], cyc[cyc.length - 1]);
  assert.deepEqual([...new Set(cyc)].sort(), [1, 2, 3]);
});

test('deriveStage: done outranks everything', () => {
  assert.equal(deriveStage({ done: true, unmetDeps: 2, pendingApprovals: 3, inFlight: true }), 'done');
});

test('deriveStage: an unmet dependency blocks, even with approvals pending', () => {
  assert.equal(deriveStage({ unmetDeps: 1, pendingApprovals: 2, inFlight: true }), 'blocked-on-dependency');
});

test('deriveStage: pending approvals park the item (waiting-on-approval)', () => {
  assert.equal(deriveStage({ pendingApprovals: 1, inFlight: true }), 'waiting-on-approval');
  assert.equal(deriveStage({ pendingApprovals: 5 }), 'waiting-on-approval');
});

test('deriveStage: an in-flight run is building; a clear item is ready', () => {
  assert.equal(deriveStage({ inFlight: true }), 'building');
  assert.equal(deriveStage({}), 'ready');
  assert.equal(deriveStage(), 'ready');
});

const item = (over) => ({ itemId: 1, campaignId: 1, layerNo: 1, sort: 0, stage: 'ready', workable: true, ...over });

test('pickNextReady: the first ready+workable item in board order wins', () => {
  const board = [
    item({ itemId: 10, stage: 'done' }),
    item({ itemId: 11, stage: 'waiting-on-approval' }),
    item({ itemId: 12, stage: 'blocked-on-dependency' }),
    item({ itemId: 13 }),
    item({ itemId: 14 }),
  ];
  assert.equal(pickNextReady(board)?.itemId, 13);
});

test('pickNextReady: a parked item never blocks the pick — independent work goes first', () => {
  const board = [
    item({ itemId: 1, stage: 'waiting-on-approval' }),
    item({ itemId: 2, campaignId: 2 }),
  ];
  assert.equal(pickNextReady(board)?.itemId, 2);
});

test('pickNextReady: manual / batch-only items are not workable and are passed over', () => {
  const board = [
    item({ itemId: 1, workable: false }),
    item({ itemId: 2 }),
  ];
  assert.equal(pickNextReady(board)?.itemId, 2);
  assert.equal(pickNextReady([item({ itemId: 1, workable: false })]), null);
});

test('pickNextReady: nothing ready returns null (a report, not an error)', () => {
  assert.equal(pickNextReady([]), null);
  assert.equal(pickNextReady([item({ stage: 'done' }), item({ itemId: 2, stage: 'waiting-on-approval' })]), null);
});

test('queueCounts + queueLine: the spec line — "N items building, M parked on you"', () => {
  const board = [
    item({ stage: 'building' }), item({ itemId: 2, stage: 'building' }),
    item({ itemId: 3, stage: 'waiting-on-approval' }), item({ itemId: 4, stage: 'ready' }),
    item({ itemId: 5, stage: 'done' }), item({ itemId: 6, stage: 'blocked-on-dependency' }),
  ];
  const counts = queueCounts(board);
  assert.deepEqual(counts, { ready: 1, building: 2, 'waiting-on-approval': 1, 'blocked-on-dependency': 1, done: 1 });
  assert.equal(queueLine(counts), '2 items building, 1 parked on you');
  assert.equal(queueLine(queueCounts([item({ stage: 'building' })])), '1 item building, 0 parked on you');
  assert.equal(queueLine(queueCounts([])), '0 items building, 0 parked on you');
});

test('ageLabel: compact human ages', () => {
  assert.equal(ageLabel(0), '0m');
  assert.equal(ageLabel(5 * 60000), '5m');
  assert.equal(ageLabel(2 * 3600000 + 15 * 60000), '2h 15m');
  assert.equal(ageLabel(26 * 3600000), '1d 2h');
  assert.equal(ageLabel(-1000), '0m');
});
