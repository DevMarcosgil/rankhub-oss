// GTM Executors Phase 2 — measurement verdicts, DB half: a measurement
// run classifies the runner-config replies, computes the positive-reply
// rate against the campaign's north-star target (gtm_campaigns
// .reply_rate_target, migration 923), and records a PROPOSED verdict in
// gtm_runner_runs.detail — while the campaign's status provably does
// not move. Scope is project 22 in a throwaway test database.
//   TEST_DATABASE_URL=mysql://.../rankhub_test_<name>
//     node scripts/quiet.mjs -- node --test test/gtm-measure.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runnerStore = await import('../src/gtm/runner-store.js');
const measureRunner = await import('../src/gtm/measure-runner.js');

const S = { workspaceId: 9901, projectId: 22, userId: 7 }; // Project 22 = the sandbox tenant

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

// Compose a 25-reply set with EXACTLY known labels from the golden
// fixture: 5 positive, 7 question, 5 negative, 3 stop, 2 wrong-person,
// 3 other. Positive rate = 5/25 = 0.20 exactly.
const golden = JSON.parse(readFileSync(new URL('./fixtures/gtm-reply-golden.json', import.meta.url), 'utf8'));
const pick = (label, n) => golden.filter((c) => c.label === label).slice(0, n).map((c) => c.text);
const REPLIES = [...pick('positive', 5), ...pick('question', 7), ...pick('negative', 5), ...pick('stop', 3), ...pick('wrong-person', 2), ...pick('other', 3)];
assert.equal(REPLIES.length, 25);

let campaignId, itemIds, runnerId, statusBefore;
const nextItem = () => { const id = itemIds.shift(); assert.ok(id, 'ran out of checklist items'); return id; };

test('setup: campaign with north-star target + measurement runner (auto) attached', async () => {
  const { id } = await gtm.createCampaign(S, { name: 'Measure Test' });
  campaignId = id;
  await q('UPDATE gtm_campaigns SET reply_rate_target = 0.05 WHERE id = ?', [id]);
  const d = await gtm.campaignDetail(S, id);
  itemIds = d.layers.flatMap((l) => l.items).map((i) => i.id);
  assert.ok(itemIds.length >= 4, `need >=4 items, got ${itemIds.length}`);
  statusBefore = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [id]))[0].status;
  const r = await runnerStore.attachRunner(S, {
    itemId: nextItem(), runnerKey: 'measurement-verdicts', mode: 'auto',
    config: { replies: REPLIES, sends: 500 },
  });
  runnerId = r.id;
  assert.equal(r.runnerKey, 'measurement-verdicts');
});

test('a measurement run records the proposal with exact rates — and the campaign status does not move', async () => {
  const out = await measureRunner.runMeasurementForRunner(S, { runnerId });
  assert.equal(out.run.status, 'done');
  assert.equal(out.run.runnerKey, 'measurement-verdicts');
  assert.equal(out.run.processed, 25);
  assert.equal(out.rates.counts.positive, 5);
  assert.equal(out.rates.counts.stop, 3);
  assert.equal(out.rates.positiveReplyRate, 5 / 25, 'rate is the exact fraction');
  assert.equal(out.rates.positivePerSend, 5 / 500);
  const d = out.run.detail;
  assert.equal(d.target, 0.05, 'target came from the campaign record (migration 923 column)');
  assert.equal(d.proposal.verdict, 'graduate', 'rate 0.20 >= target 0.05 on 25 replies');
  assert.ok(d.samples.positive.length >= 1, 'evidence carries sample replies');
  const rows = await q('SELECT * FROM gtm_runner_runs WHERE runner_id = ? AND workspace_id = ? AND project_id = ?', [runnerId, S.workspaceId, S.projectId]);
  assert.equal(rows.length, 1);
  const statusAfter = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  assert.equal(statusAfter, statusBefore, 'a proposal never changes campaign status');
});

test('too few replies proposes insufficient-data, still without touching the campaign', async () => {
  const r = await runnerStore.attachRunner(S, {
    itemId: nextItem(), runnerKey: 'measurement-verdicts', mode: 'auto',
    config: { replies: pick('positive', 3) },
  });
  const out = await measureRunner.runMeasurementForRunner(S, { runnerId: r.id });
  assert.equal(out.proposal.verdict, 'insufficient-data');
  const statusAfter = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  assert.equal(statusAfter, statusBefore);
});

test('manual mode records nothing and refuses with the Phase 1 wording', async () => {
  const m = await runnerStore.attachRunner(S, {
    itemId: nextItem(), runnerKey: 'measurement-verdicts', mode: 'manual',
    config: { replies: REPLIES },
  });
  await assert.rejects(
    () => measureRunner.runMeasurementForRunner(S, { runnerId: m.id }),
    (e) => e.statusCode === 400 && /manual — a human does it; the runner does not run/.test(e.message),
  );
  const rows = await q('SELECT COUNT(*) AS n FROM gtm_runner_runs WHERE runner_id = ?', [m.id]);
  assert.equal(Number(rows[0].n), 0, 'no run row was written');
});

test('assisted without confirm refuses with the Phase 1 wording; with confirm it runs', async () => {
  const a = await runnerStore.attachRunner(S, {
    itemId: nextItem(), runnerKey: 'measurement-verdicts', mode: 'assisted',
    config: { replies: REPLIES },
  });
  await assert.rejects(
    () => measureRunner.runMeasurementForRunner(S, { runnerId: a.id }),
    (e) => e.statusCode === 400 && /Assisted mode needs the owner tap: re-run with confirm=1 to execute\./.test(e.message),
  );
  const out = await measureRunner.runMeasurementForRunner(S, { runnerId: a.id, confirm: true });
  assert.equal(out.run.mode, 'assisted');
  assert.equal(out.proposal.verdict, 'graduate');
});
