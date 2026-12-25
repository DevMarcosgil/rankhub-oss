// GTM Executors Phase 3 — signals, DB half: the watcher writes scored,
// sourced, contact-mapped rows into gtm_signals exactly once (migration
// 924 columns), under the runner mode gate, scope-bound throughout.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_p3sig
//     node scripts/quiet.mjs -- node --test test/gtm-signals.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runners = await import('../src/gtm/runner-store.js');
const { runWatcher } = await import('../src/gtm/watcher.js');

const WS = 9901, P = 9902;
const S = { workspaceId: WS, projectId: P, userId: 7 };
const FOREIGN = { workspaceId: 7777, projectId: P, userId: 8 };

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const throws = async (fn, pattern) => {
  try { await fn(); } catch (e) { if (pattern) assert.match(e.message, pattern); return e; }
  assert.fail('expected an error');
};

let campaignId, itemId, runnerId;
let contactA, contactB, contactC;
let fixture;

test('setup: campaign, a Layer-3 item, an auto signal-watcher, and three contacts', async () => {
  const { id } = await gtm.createCampaign(S, { name: 'Signal Watcher Test' });
  campaignId = id;
  const d = await gtm.campaignDetail(S, id);
  itemId = d.layers[2].items[0].id; // Layer 3 = Orchestration, where watchers attach
  assert.ok(itemId);
  const r = await runners.attachRunner(S, { itemId, runnerKey: 'signal-watcher', mode: 'auto' });
  runnerId = r.id;
  assert.equal(r.mode, 'auto');

  const ins = async (name, email, phone) => Number((await q(
    'INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)',
    [WS, P, name, email, phone])).insertId);
  contactA = await ins('Explicit Erin', 'erin@example.com', '859-555-0101');
  contactB = await ins('Email Ed', 'ed@example.com', '859-555-0102');
  contactC = await ins('Phone Pam', 'pam@example.com', '859-555-0103');

  fixture = [
    // explicit contact_id, fresh funding: 90 + 0 + 10 = 100, hot
    { type: 'funding', title: 'Acme raises Series A', source: 'news-wire', observed_at: daysAgo(0), external_id: 'fw-1', contact_id: contactA },
    // matched by email, 45d-old leadership change: 80 - 10 + 10 = 80, hot
    { type: 'leadership-change', title: 'Beta hires a new COO', source: 'press', observed_at: daysAgo(45), external_id: 'fw-2', email: 'ed@example.com' },
    // unmatched, fresh job post: 70 + 0 + 0 = 70, warm, contact_id NULL
    { type: 'job-post', title: 'Core is hiring roofers', source: 'job-board', observed_at: daysAgo(0), external_id: 'fw-3' },
    // matched by phone, 10d-old tech install: 60 + 0 + 10 = 70, warm
    { type: 'tech-install', title: 'Delta installs a CRM', source: 'vendor-blog', observed_at: daysAgo(10), external_id: 'fw-4', phone: '859-555-0103' },
  ];
});

const watcherRows = (sc, cid) => q(
  'SELECT * FROM gtm_signals WHERE campaign_id = ? AND workspace_id = ? AND project_id = ? AND signal_key IS NOT NULL ORDER BY sort, id',
  [cid, sc.workspaceId, sc.projectId]);

test('runWatcher: the 4-event fixture writes 4 scored, sourced, mapped rows', async () => {
  const out = await runWatcher(S, { campaignId, itemId, events: fixture });
  assert.equal(out.created, 4);
  assert.equal(out.skippedDone, 0);
  assert.equal(out.failed.length, 0);
  assert.ok(out.runId);

  const rows = await watcherRows(S, campaignId);
  assert.equal(rows.length, 4);
  const byTitle = Object.fromEntries(rows.map((r) => [r.name, r]));

  const a = byTitle['Acme raises Series A'];
  assert.equal(Number(a.contact_id), contactA, 'explicit contact_id carried');
  assert.equal(a.score, 100);
  assert.equal(a.heat, 'hot');
  assert.equal(a.source, 'news-wire');
  assert.ok(a.observed_at, 'observed_at stored');
  assert.match(a.signal_key, /^sig:[0-9a-f]{40}$/);
  assert.ok(a.first_move.length > 0);

  const b = byTitle['Beta hires a new COO'];
  assert.equal(Number(b.contact_id), contactB, 'matched by email');
  assert.equal(b.score, 80);
  assert.equal(b.heat, 'hot');
  assert.equal(b.source, 'press');

  const c = byTitle['Core is hiring roofers'];
  assert.equal(c.contact_id, null, 'unmatched stays NULL');
  assert.equal(c.score, 70);
  assert.equal(c.heat, 'warm');

  const dd = byTitle['Delta installs a CRM'];
  assert.equal(Number(dd.contact_id), contactC, 'matched by phone');
  assert.equal(dd.score, 70);

  // the run record carries the batch outcome
  const run = await one('SELECT * FROM gtm_runner_runs WHERE id = ?', [out.runId]);
  assert.equal(run.runner_key, 'signal-watcher');
  assert.equal(run.status, 'done');
  assert.equal(Number(run.processed), 4);
  assert.equal(Number(run.cost_micro), 0);
});

test('runWatcher: a re-run over the same fixture writes 0 new rows (skipped_done 4)', async () => {
  const out = await runWatcher(S, { campaignId, itemId, events: fixture });
  assert.equal(out.created, 0);
  assert.equal(out.skippedDone, 4);
  assert.equal((await watcherRows(S, campaignId)).length, 4, 'row count proves exactly-once');
});

test('runWatcher: an invalid event lands in failed with a reason, never in the table', async () => {
  const out = await runWatcher(S, {
    campaignId, itemId,
    events: [{ type: 'funding', source: 'news-wire', observed_at: daysAgo(0) }], // no title
  });
  assert.equal(out.created, 0);
  assert.equal(out.failed.length, 1);
  assert.match(out.failed[0].reason, /title/i);
  assert.equal((await watcherRows(S, campaignId)).length, 4);
  const run = await one('SELECT * FROM gtm_runner_runs WHERE id = ?', [out.runId]);
  const detail = typeof run.detail === 'string' ? JSON.parse(run.detail) : run.detail;
  assert.equal(detail.failed.length, 1);
  assert.match(detail.failed[0].reason, /title/i);
});

test('mode gate: manual refuses, assisted needs the confirm tap', async () => {
  await runners.setRunnerMode(S, runnerId, 'manual');
  await throws(() => runWatcher(S, { campaignId, itemId, events: fixture }), /manual/i);
  await runners.setRunnerMode(S, runnerId, 'assisted');
  await throws(() => runWatcher(S, { campaignId, itemId, events: fixture }), /confirm/i);
  const out = await runWatcher(S, { campaignId, itemId, events: fixture, confirm: true });
  assert.equal(out.skippedDone, 4, 'assisted + confirm runs (and dedupes)');
  await runners.setRunnerMode(S, runnerId, 'auto');
});

test('foreign scope: cannot see the rows, cannot run against the campaign, dedupes separately', async () => {
  assert.equal((await watcherRows(FOREIGN, campaignId)).length, 0, 'foreign scope sees no watcher rows');
  await throws(() => runWatcher(FOREIGN, { campaignId, itemId, events: fixture }), /not found/i);

  const { id: fcid } = await gtm.createCampaign(FOREIGN, { name: 'Foreign Signals' });
  const fd = await gtm.campaignDetail(FOREIGN, fcid);
  const fItem = fd.layers[2].items[0].id;
  await runners.attachRunner(FOREIGN, { itemId: fItem, runnerKey: 'signal-watcher', mode: 'auto' });
  const out = await runWatcher(FOREIGN, { campaignId: fcid, itemId: fItem, events: [fixture[2]] });
  assert.equal(out.created, 1, 'the same event in another workspace is a different signal, not a dupe');
  assert.equal(out.skippedDone, 0);
  assert.equal((await watcherRows(FOREIGN, fcid)).length, 1);
  assert.equal((await watcherRows(S, campaignId)).length, 4, 'home scope untouched');
});
