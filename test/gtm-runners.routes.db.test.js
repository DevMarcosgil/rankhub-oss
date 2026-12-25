// GTM Executors Phase 1 — both shells through the real app, with
// GTM_RUNNERS on: the runner surface (attach, mode, run, history) renders
// on the campaign step in Classic AND ROS over the same store. The
// waterfall run exercised here is a dry run against an empty list — no
// provider is called; the live-adapter path is covered by fixtures in
// test/gtm-waterfall.db.test.js.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_runners
//     node scripts/quiet.mjs -- node --test test/gtm-runners.routes.db.test.js
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.GTM_HARNESS = '1';
process.env.GTM_RUNNERS = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, me, campaignId, enrichItemId;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'runners@example.org', password: 'test-password-123', workspaceName: 'Runners Co' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'Runners HQ'])).insertId;
  me = { ...user, project, browser: createBrowser(app, { cookie: cookieFor(user) }) };
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'seed-launch', run: '1' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const rows = await q("SELECT i.id, i.campaign_id FROM gtm_items i WHERE i.workspace_id = ? AND i.label LIKE 'Enrichment waterfall%'", [me.workspaceId]);
  assert.equal(rows.length, 1);
  enrichItemId = Number(rows[0].id);
  campaignId = Number(rows[0].campaign_id);
});
after(async () => { await app?.close(); await closePool(); });

test('Classic: the step offers runner attach while the flag is on', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.equal(res.statusCode, 200);
  assert.match(String(res.body), /Attach enrichment runner/);
});

test('Classic: attach in assisted mode renders the runner, its mode and the run form', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'attach-runner', run: '1', item_id: String(enrichItemId), runner_key: 'enrichment-waterfall', mode: 'assisted', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  assert.match(String(post.body), /Runner attached to that step in assisted mode/);
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.match(String(res.body), /Runner: enrichment waterfall · assisted/);
  assert.match(String(res.body), /Run waterfall/);
});

test('Classic: assisted mode refuses to run without the owner tap, then dry-runs with it and the history shows the run', async () => {
  const noTap = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-waterfall', run: '1', item_id: String(enrichItemId), tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.match(String(noTap.body), /Assisted mode needs the owner tap/);
  const tapped = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-waterfall', run: '1', item_id: String(enrichItemId), confirm: '1', dry_run: '1', cap_cents: '25', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(tapped.statusCode, 200, String(tapped.body).slice(0, 200));
  assert.match(String(tapped.body), /Waterfall dry run #\d+/);
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.match(String(res.body), /Last run #\d+: done/);
  assert.match(String(res.body), /Run #\d+ — done/);
});

test('ROS: the same step shows the same runner and history from the same store', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  const body = String(res.body);
  assert.match(body, /Runner: enrichment waterfall/);
  assert.match(body, /assisted/);
  assert.match(body, /Last run/);
});

test('ROS: attaching a runner to another step works through the ROS action too', async () => {
  const rows = await q("SELECT i.id FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id WHERE i.workspace_id = ? AND l.layer_no = 2 AND i.label LIKE 'DNC scrub%'", [me.workspaceId]);
  const dncItem = Number(rows[0].id);
  const post = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project, {
    action: 'attach-runner', item: String(dncItem), campaign: String(campaignId), mode: 'auto',
  });
  assert.ok([200, 303].includes(post.statusCode), String(post.statusCode));
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project);
  assert.match(String(res.body), /Runner: enrichment waterfall · auto/);
});
