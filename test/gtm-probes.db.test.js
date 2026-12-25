// GTM Executors Phase 2, Lane A — foundation probes, DB half: a probe
// run is recorded in gtm_runner_runs with its evidence, through the
// Phase 1 mode gate (manual never runs; assisted needs the owner tap).
// Scope is project 22 — the sandbox tenant's number — in a throwaway
// test database; the real Project 22 is never touched. Fixtures only:
// no live DNS or network anywhere.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_probes
//     node scripts/quiet.mjs -- node --test test/gtm-probes.db.test.js
//
// INTEGRATION DEPENDENCY: runner-store.startRun/attachRunner validate
// runner_key against runners.js DEFS. These tests pass only once the
// coordinator adds the 'foundation-probes' def proposed in the
// INTEGRATION NOTE at the top of src/gtm/probes.js (Lane A does not
// edit runners.js). Until then the recording test fails with
// "Unknown runner 'foundation-probes'." — that failure IS the wiring
// gap, proven 2026-12-23.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runnerStore = await import('../src/gtm/runner-store.js');
const probeRunner = await import('../src/gtm/probe-runner.js');

const S = { workspaceId: 9901, projectId: 22, userId: 7 }; // Project 22 = the sandbox tenant

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

const GOOD_CONFIG = {
  probeType: 'dns-auth',
  domain: 'example.com',
  txtRecords: [
    'v=spf1 include:_spf.google.com ~all',
    'v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC7',
    'v=DMARC1; p=none; rua=mailto:dmarc@example.com',
  ],
};

let campaignId, itemIds, runnerId;
// gtm_runners is UNIQUE per (item, runner_key): each attach in these
// tests needs its OWN checklist item, or re-attach would just update
// the first test's runner row (mode + config) in place.
const nextItem = () => { const id = itemIds.shift(); assert.ok(id, 'ran out of checklist items'); return id; };

test('setup: campaign + item + foundation-probes runner (auto) attached', async () => {
  const { id } = await gtm.createCampaign(S, { name: 'Probe Test' });
  campaignId = id;
  const d = await gtm.campaignDetail(S, id);
  itemIds = d.layers.flatMap((l) => l.items).map((i) => i.id);
  assert.ok(itemIds.length >= 5, `need >=5 items, got ${itemIds.length}`);
  const itemId = nextItem();
  const r = await runnerStore.attachRunner(S, { itemId, runnerKey: 'foundation-probes', mode: 'auto', config: GOOD_CONFIG });
  runnerId = r.id;
  assert.equal(r.runnerKey, 'foundation-probes');
  assert.deepEqual(r.config, GOOD_CONFIG);
});

test('a probe run is recorded in gtm_runner_runs with the probe evidence in detail', async () => {
  const out = await probeRunner.runProbeForRunner(S, { runnerId });
  assert.equal(out.result.status, 'pass');
  assert.equal(out.run.status, 'done');
  assert.equal(out.run.runnerKey, 'foundation-probes');
  assert.equal(out.run.detail.probeType, 'dns-auth');
  assert.equal(out.run.detail.result.status, 'pass');
  assert.deepEqual(out.run.detail.result.checks.map((c) => c.name), ['SPF', 'DKIM', 'DMARC']);
  const rows = await q('SELECT * FROM gtm_runner_runs WHERE runner_id = ? AND workspace_id = ? AND project_id = ?', [runnerId, S.workspaceId, S.projectId]);
  assert.equal(rows.length, 1);
  const detail = typeof rows[0].detail === 'string' ? JSON.parse(rows[0].detail) : rows[0].detail;
  assert.equal(detail.result.checks.find((c) => c.name === 'DMARC').ok, true);
});

test('a failing probe still records the run, with status fail in the evidence', async () => {
  const bad = await runnerStore.attachRunner(S, {
    itemId: nextItem(), runnerKey: 'foundation-probes', mode: 'auto',
    config: { probeType: 'dns-auth', domain: 'example.com', txtRecords: ['v=spf1 -all'] },
  });
  const out = await probeRunner.runProbeForRunner(S, { runnerId: bad.id });
  assert.equal(out.result.status, 'fail');
  assert.equal(out.run.status, 'done', 'the RUN completed; the PROBE verdict is fail, carried in detail');
  assert.match(out.run.detail.result.summary, /DKIM/);
  assert.match(out.run.detail.result.summary, /DMARC/);
});

test('manual mode records nothing and refuses with the Phase 1 wording', async () => {
  const m = await runnerStore.attachRunner(S, { itemId: nextItem(), runnerKey: 'foundation-probes', mode: 'manual', config: GOOD_CONFIG });
  const before = await q('SELECT COUNT(*) AS n FROM gtm_runner_runs WHERE runner_id = ?', [m.id]);
  await assert.rejects(
    () => probeRunner.runProbeForRunner(S, { runnerId: m.id }),
    (e) => e.statusCode === 400 && /manual — a human does it; the runner does not run/.test(e.message),
  );
  const afterRows = await q('SELECT COUNT(*) AS n FROM gtm_runner_runs WHERE runner_id = ?', [m.id]);
  assert.equal(Number(afterRows[0].n), Number(before[0].n), 'no run row was written');
});

test('assisted without confirm refuses with the Phase 1 wording; with confirm it runs', async () => {
  const a = await runnerStore.attachRunner(S, { itemId: nextItem(), runnerKey: 'foundation-probes', mode: 'assisted', config: GOOD_CONFIG });
  await assert.rejects(
    () => probeRunner.runProbeForRunner(S, { runnerId: a.id }),
    (e) => e.statusCode === 400 && /Assisted mode needs the owner tap: re-run with confirm=1 to execute\./.test(e.message),
  );
  const out = await probeRunner.runProbeForRunner(S, { runnerId: a.id, confirm: true });
  assert.equal(out.result.status, 'pass');
  assert.equal(out.run.mode, 'assisted');
});

test('an unknown probe type in config is a 400, and no run is recorded for it', async () => {
  const u = await runnerStore.attachRunner(S, { itemId: nextItem(), runnerKey: 'foundation-probes', mode: 'auto', config: { probeType: 'nope' } });
  await assert.rejects(() => probeRunner.runProbeForRunner(S, { runnerId: u.id }), (e) => e.statusCode === 400 && /Unknown probe type/.test(e.message));
  const rows = await q('SELECT COUNT(*) AS n FROM gtm_runner_runs WHERE runner_id = ?', [u.id]);
  assert.equal(Number(rows[0].n), 0);
});
