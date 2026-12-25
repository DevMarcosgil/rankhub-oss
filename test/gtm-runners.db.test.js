// GTM Executors Phase 1 — DB half: migration 922, the runner registry
// store, run records, and the claim ledger's exactly-once mechanics.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_runners
//     node scripts/quiet.mjs -- node --test test/gtm-runners.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runners = await import('../src/gtm/runner-store.js');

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

let campaignId, itemId;
test('setup: a campaign with a checklist item exists', async () => {
  const { id } = await gtm.createCampaign(S, { name: 'Runner Test' });
  campaignId = id;
  const d = await gtm.campaignDetail(S, id);
  itemId = d.layers[1].items.find((i) => /Enrichment waterfall/i.test(i.label))?.id || d.layers[1].items[0].id;
  assert.ok(itemId);
});

test('migration 922: the five tables exist', async () => {
  const names = (await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  for (const t of ['gtm_runners', 'gtm_runner_runs', 'gtm_enrich_claims', 'crm_dnc_entries', 'crm_dnc_block_log']) assert.ok(names.includes(t), `${t} missing`);
});

test('attachRunner: creates in manual mode; re-attach updates the mode, never duplicates', async () => {
  const a = await runners.attachRunner(S, { itemId, runnerKey: 'enrichment-waterfall' });
  assert.equal(a.mode, 'manual');
  assert.equal(a.runnerKey, 'enrichment-waterfall');
  const b = await runners.attachRunner(S, { itemId, runnerKey: 'enrichment-waterfall', mode: 'assisted' });
  assert.equal(b.id, a.id);
  assert.equal(b.mode, 'assisted');
  const rows = await q('SELECT * FROM gtm_runners WHERE workspace_id = ? AND project_id = ? AND item_id = ?', [WS, P, itemId]);
  assert.equal(rows.length, 1);
});

test('attachRunner rejects an unknown runner, a bad mode, and a foreign item', async () => {
  await throws(() => runners.attachRunner(S, { itemId, runnerKey: 'nope' }), 400, /runner/i);
  await throws(() => runners.attachRunner(S, { itemId, runnerKey: 'enrichment-waterfall', mode: 'yolo' }), 400, /mode/i);
  await throws(() => runners.attachRunner(FOREIGN, { itemId, runnerKey: 'enrichment-waterfall' }), 404);
});

test('setRunnerMode validates the mode and the scope', async () => {
  const list = await runners.runnersForCampaign(S, campaignId);
  const r = list.find((x) => x.itemId === itemId);
  const out = await runners.setRunnerMode(S, r.id, 'auto');
  assert.equal(out.mode, 'auto');
  await throws(() => runners.setRunnerMode(S, r.id, 'yolo'), 400, /mode/i);
  await throws(() => runners.setRunnerMode(FOREIGN, r.id, 'manual'), 404);
});

test('runs: start/finish records totals; history reads newest first', async () => {
  const list = await runners.runnersForCampaign(S, campaignId);
  const r = list.find((x) => x.itemId === itemId);
  const run1 = await runners.startRun(S, { runnerId: r.id, mode: 'auto', dryRun: true });
  await runners.finishRun(S, run1.id, { status: 'done', processed: 3, skippedDone: 1, costMicro: 12345, detail: { note: 'first' } });
  const run2 = await runners.startRun(S, { runnerId: r.id, mode: 'auto', dryRun: false });
  await runners.finishRun(S, run2.id, { status: 'done', processed: 0, skippedDone: 4, costMicro: 0 });
  const hist = await runners.runHistory(S, itemId);
  assert.equal(hist.length, 2);
  assert.equal(hist[0].id, run2.id);
  assert.equal(hist[1].processed, 3);
  assert.equal(hist[1].costMicro, 12345);
  assert.equal(hist[1].dryRun, true);
  const withLast = await runners.runnersForCampaign(S, campaignId);
  assert.equal(withLast.find((x) => x.itemId === itemId).lastRun.id, run2.id);
});

test('claim ledger: first claim wins; a completed contact can never be claimed again', async () => {
  const run = await runners.startRun(S, { runnerId: null, runnerKey: 'enrichment-waterfall', itemId, mode: 'auto', dryRun: false });
  const c1 = await runners.claimContact(S, { runId: run.id, contactId: 501, claimKey: '+18595550134' });
  assert.equal(c1.claimed, true);
  await runners.recordClaimResult(S, c1.claimId, { tier: 'dataforseo', source: 'dataforseo', status: 'done', costMicro: 4000, result: { website: 'https://example.com' } });
  const c2 = await runners.claimContact(S, { runId: run.id, contactId: 501, claimKey: '+18595550134' });
  assert.equal(c2.claimed, false);
  assert.equal(c2.existing.status, 'done');
  const c3 = await runners.claimContact(S, { runId: run.id, contactId: 502, claimKey: 'owner@example.com' });
  assert.equal(c3.claimed, true);
  await runners.recordClaimResult(S, c3.claimId, { tier: 'firecrawl', source: 'firecrawl', status: 'miss', costMicro: 9000, result: {} });
  const log = await runners.claimsForRun(S, run.id);
  assert.equal(log.length, 2);
  const totals = await runners.claimTotals(S, run.id);
  assert.equal(totals.rows, 2);
  assert.equal(totals.costMicro, 13000);
  await runners.finishRun(S, run.id, { status: 'done', processed: 1, skippedDone: 0, costMicro: totals.costMicro });
});

test('claims are scope-bound: another workspace claiming the same key is a different ledger', async () => {
  const run = await runners.startRun(FOREIGN, { runnerKey: 'enrichment-waterfall', mode: 'auto' });
  const c = await runners.claimContact(FOREIGN, { runId: run.id, contactId: 501, claimKey: '+18595550134' });
  assert.equal(c.claimed, true);
});
