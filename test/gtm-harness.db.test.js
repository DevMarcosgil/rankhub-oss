// GTM Harness — DB half (migration 921 + src/gtm/store.js): campaign
// seeding, the HARD layer gate (blocked completion, owner override with
// a logged reason), campaign↔pipeline and campaign↔job links, the
// pre-loaded launch campaign, ICP and signal editing.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_<name>
//     node scripts/quiet.mjs -- node --test test/gtm-harness.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const store = await import('../src/gtm/store.js');

const WS = 9901, P = 9902;
const S = { workspaceId: WS, projectId: P, userId: 7 };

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

test('migration 921: the gtm tables exist', async () => {
  const names = (await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()')).map((r) => r.t);
  for (const t of ['gtm_campaigns', 'gtm_layers', 'gtm_items', 'gtm_signals', 'gtm_gate_events']) assert.ok(names.includes(t), `${t} missing`);
});

let campaignId;
test('createCampaign seeds the five layers in order, their checklists, and the default signal matrix', async () => {
  const { id } = await store.createCampaign(S, { name: 'Test Launch', productName: 'Widget' });
  campaignId = id;
  const d = await store.campaignDetail(S, id);
  assert.deepEqual(d.layers.map((l) => l.name), ['Foundation', 'Data', 'Orchestration', 'Activation', 'Measurement']);
  assert.ok(d.layers.every((l) => l.items.length >= 4), 'every layer carries a real checklist');
  assert.equal(d.signals.length, 5);
  assert.equal(d.layers[0].state, 'open');
  assert.equal(d.layers[1].state, 'locked');
  assert.equal(d.campaign.clock.started, false);
});

test('HARD GATE: completing an item in a locked layer is refused and writes nothing', async () => {
  const d = await store.campaignDetail(S, campaignId);
  const item = d.layers[1].items[0];
  await throws(() => store.toggleItem(S, item.id, true), 409, /gate/i);
  const row = await one('SELECT done FROM gtm_items WHERE id = ?', [item.id]);
  assert.equal(Number(row.done), 0);
});

test('passing layer 1 (every item done) opens layer 2', async () => {
  const d = await store.campaignDetail(S, campaignId);
  for (const item of d.layers[0].items) await store.toggleItem(S, item.id, true);
  const d2 = await store.campaignDetail(S, campaignId);
  assert.equal(d2.layers[0].state, 'passed');
  assert.equal(d2.layers[1].state, 'open');
  const item = d2.layers[1].items[0];
  const out = await store.toggleItem(S, item.id, true);
  assert.equal(out.done, true);
});

test('un-completing is never gated: an owner can always uncheck', async () => {
  const d = await store.campaignDetail(S, campaignId);
  const doneItem = d.layers[1].items.find((i) => i.done);
  const out = await store.toggleItem(S, doneItem.id, false);
  assert.equal(out.done, false);
});

test('override: a reason is required; with one, the layer opens and the log records who and why', async () => {
  const d = await store.campaignDetail(S, campaignId);
  const layer3 = d.layers[2];
  assert.equal(layer3.state, 'locked');
  await throws(() => store.overrideGate(S, layer3.id, ''), 400, /reason/i);
  await throws(() => store.overrideGate(S, layer3.id, '   '), 400, /reason/i);
  await store.overrideGate(S, layer3.id, 'Founder call: store assets ready early');
  const d2 = await store.campaignDetail(S, campaignId);
  assert.equal(d2.layers[2].state, 'open');
  assert.equal(d2.layers[2].overridden, true);
  const ev = await one('SELECT * FROM gtm_gate_events WHERE layer_id = ? ORDER BY id DESC', [layer3.id]);
  assert.equal(ev.action, 'override');
  assert.equal(ev.reason, 'Founder call: store assets ready early');
  assert.equal(Number(ev.actor_id), 7);
  // And work can now happen in the overridden layer.
  await store.toggleItem(S, d2.layers[2].items[0].id, true);
});

test('campaign↔pipeline link: own pipeline links, a foreign pipeline 404s', async () => {
  const p = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [WS, P, 'GTM Launch']);
  await store.linkPipeline(S, campaignId, Number(p.insertId));
  const d = await store.campaignDetail(S, campaignId);
  assert.equal(Number(d.campaign.pipelineId), Number(p.insertId));
  const foreign = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [WS + 500, P, 'Not yours']);
  await throws(() => store.linkPipeline(S, campaignId, Number(foreign.insertId)), 404);
});

test('campaign task → job: creates a real field_jobs row on the board, exactly once', async () => {
  const d = await store.campaignDetail(S, campaignId);
  const item = d.layers[0].items[0];
  const { jobId } = await store.createJobForItem(S, item.id);
  const job = await one('SELECT * FROM field_jobs WHERE id = ?', [jobId]);
  assert.ok(job, 'the job exists on the board');
  assert.match(String(job.job_name), new RegExp(item.label.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(job.job_code, `GTM-${campaignId}-${item.id}`);
  const again = await store.createJobForItem(S, item.id);
  assert.equal(again.jobId, jobId, 're-running links the same job, never a duplicate');
});

test('ICP save regenerates the offer line from the playbook formula', async () => {
  const { offerLine } = await store.saveIcp(S, campaignId, {
    who: 'solo operators', outcome: 'a business that runs from their files', pain: 'paper forms', timeframe: '90 days', excluded: 'software switchers',
  });
  assert.equal(offerLine, 'We help solo operators achieve a business that runs from their files without paper forms within 90 days.');
  const d = await store.campaignDetail(S, campaignId);
  assert.equal(d.campaign.offerLine, offerLine);
  assert.equal(d.campaign.icp.excluded, 'software switchers');
});

test('signal matrix is editable per campaign: add, re-rank, delete', async () => {
  const { id } = await store.saveSignal(S, campaignId, { name: 'Asked for financing this month', heat: 'warm', firstMove: 'Send the cost breakdown' });
  let d = await store.campaignDetail(S, campaignId);
  assert.equal(d.signals.length, 6);
  await store.saveSignal(S, campaignId, { id, name: 'Asked for financing this month', heat: 'hot', firstMove: 'Call in 5 min' });
  d = await store.campaignDetail(S, campaignId);
  assert.equal(d.signals.find((s) => s.id === id).heat, 'hot');
  await store.deleteSignal(S, id);
  d = await store.campaignDetail(S, campaignId);
  assert.equal(d.signals.length, 5);
  await throws(() => store.saveSignal(S, campaignId, { name: 'X', heat: 'lukewarm', firstMove: 'Y' }), 400, /heat/i);
});

let launchId;
test('seedLaunchCampaign: the real Finish RankHub campaign, pre-loaded, idempotent', async () => {
  const first = await store.seedLaunchCampaign(S);
  launchId = first.id;
  assert.equal(first.created, true);
  const d = await store.campaignDetail(S, launchId);
  assert.equal(d.campaign.name, 'Finish RankHub — HarnessBiz Launch');
  const items = d.layers.flatMap((l) => l.items);
  assert.equal(items.length, 35);
  assert.equal(items.filter((i) => i.done).length, 14);
  assert.match(d.campaign.offerLine, /turn their files into their own brain/);
  const needsYou = items.filter((i) => !i.done && (i.tag === 'Marcos' || i.tag === 'Gate'));
  assert.ok(needsYou.length >= 4, 'the Needs You card has real owner steps: pastes, SMTP, PAID_SIGNUP, DNC');
  const second = await store.seedLaunchCampaign(S);
  assert.equal(second.id, launchId);
  assert.equal(second.created, false);
  const n = await one('SELECT COUNT(*) AS n FROM gtm_campaigns WHERE workspace_id = ? AND project_id = ?', [WS, P]);
  assert.equal(Number(n.n), 2, 'still exactly the two campaigns');
});

test('the book lists both campaigns with honest progress', async () => {
  const book = await store.campaignBook(S);
  assert.equal(book.campaigns.length, 2);
  const launch = book.campaigns.find((c) => c.id === launchId);
  assert.equal(launch.done, 14);
  assert.equal(launch.total, 35);
});

test('90-day clock: pause → resume never restarts started_on', async () => {
  const { id } = await store.createCampaign(S, { name: 'Clock Test', productName: 'Widget' });
  await store.setCampaignStatus(S, id, 'active');
  await q('UPDATE gtm_campaigns SET started_on = ? WHERE id = ?', ['2026-01-05', id]);
  await store.setCampaignStatus(S, id, 'paused');
  await store.setCampaignStatus(S, id, 'active');
  const d = await store.campaignDetail(S, id);
  assert.equal(d.campaign.startedOn, '2026-01-05', 'a resume must keep the original start date');
});
