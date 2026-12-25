// GTM Executors Phase 3 — tool surface end-to-end in both shells, with
// GTM_RUNNERS on: attach the activation drafter to a Layer-4 step, set
// assisted mode, run it with the owner tap and the drafts land in the
// campaign detail; attach the signal watcher to a Layer-3 step, run it
// with a recorded events batch and the scored signals land in the
// detail. ROS parity over the same store, mirroring
// test/gtm-runners.routes.db.test.js.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_p3front
//     node scripts/quiet.mjs -- node --test test/gtm-executors3.routes.db.test.js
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

let app, me, campaignId, layer3ItemId, layer4ItemId, contactId;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });
const today = () => new Date().toISOString().slice(0, 10);

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'executors3@example.org', password: 'test-password-123', workspaceName: 'Executors3 Co' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'Executors3 HQ'])).insertId;
  me = { ...user, project, browser: createBrowser(app, { cookie: cookieFor(user) }) };
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'seed-launch', run: '1' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const camp = await q('SELECT id FROM gtm_campaigns WHERE workspace_id = ? ORDER BY id LIMIT 1', [me.workspaceId]);
  campaignId = Number(camp[0].id);
  const itemFor = async (layerNo) => {
    const rows = await q('SELECT i.id FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id WHERE i.workspace_id = ? AND i.campaign_id = ? AND l.layer_no = ? ORDER BY i.id LIMIT 1', [me.workspaceId, campaignId, layerNo]);
    assert.equal(rows.length, 1, `layer ${layerNo} item`);
    return Number(rows[0].id);
  };
  layer3ItemId = await itemFor(3);
  layer4ItemId = await itemFor(4);
  // One Lead Builder contact for the drafter to draft for.
  contactId = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [me.workspaceId, me.project, 'Dana Drafter', 'dana@example.org', '8595550101', 'Dana Roofing LLC'])).insertId);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [me.workspaceId, contactId, 'lead-builder']);
});
after(async () => { await app?.close(); await closePool(); });

test('Classic: Layer-4 offers the drafter attach and Layer-3 offers the watcher attach', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign&campaign_id=' + campaignId);
  assert.equal(res.statusCode, 200);
  const body = String(res.body);
  assert.match(body, /Attach activation drafter/);
  assert.match(body, /Attach signal watcher/);
});

test('Classic: attach the drafter in assisted mode and set its mode via the tool actions', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'attach-runner', run: '1', item_id: String(layer4ItemId), runner_key: 'activation-drafter', mode: 'assisted', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 300));
  assert.match(String(post.body), /Runner attached to that step in assisted mode/);
  const rows = await q("SELECT id FROM gtm_runners WHERE workspace_id = ? AND item_id = ? AND runner_key = 'activation-drafter'", [me.workspaceId, layer4ItemId]);
  assert.equal(rows.length, 1);
  const set = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'set-runner-mode', run: '1', runner_id: String(rows[0].id), mode: 'assisted', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(set.statusCode, 200, String(set.body).slice(0, 300));
  assert.match(String(set.body), /Runner mode is now assisted/);
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign&campaign_id=' + campaignId);
  assert.match(String(res.body), /Runner: activation drafter · assisted/);
  assert.match(String(res.body), /Run drafter/);
});

test('Classic: the drafter refuses auto mode at set-mode time (assisted only)', async () => {
  const rows = await q("SELECT id FROM gtm_runners WHERE workspace_id = ? AND item_id = ? AND runner_key = 'activation-drafter'", [me.workspaceId, layer4ItemId]);
  const set = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'set-runner-mode', run: '1', runner_id: String(rows[0].id), mode: 'auto', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.match(String(set.body), /only runs in assisted mode/);
  const after = await q('SELECT mode FROM gtm_runners WHERE id = ?', [rows[0].id]);
  assert.equal(after[0].mode, 'assisted');
});

test('Classic: run-drafter without the owner tap refuses, with it the drafts appear in the campaign detail', async () => {
  const noTap = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-drafter', run: '1', item_id: String(layer4ItemId), tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.match(String(noTap.body), /Assisted mode needs the owner tap/);
  const tapped = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-drafter', run: '1', item_id: String(layer4ItemId), confirm: '1', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(tapped.statusCode, 200, String(tapped.body).slice(0, 300));
  assert.match(String(tapped.body), /Drafter run #\d+: 3 drafts created, 0 already drafted/);
  // The detail the tool returns carries the drafts block.
  assert.match(String(tapped.body), /Drafts awaiting approval/);
  assert.match(String(tapped.body), /Dana Drafter/);
  assert.match(String(tapped.body), /small-ask/);
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign&campaign_id=' + campaignId);
  assert.match(String(res.body), /Drafts awaiting approval/);
  assert.match(String(res.body), /Approval #\d+/);
});

test('Classic: attach the watcher and run it with a recorded events batch — signals appear in the detail', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'attach-runner', run: '1', item_id: String(layer3ItemId), runner_key: 'signal-watcher', mode: 'auto', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 300));
  const events = JSON.stringify([
    { type: 'funding', title: 'Dana Roofing raises a seed round', source: 'crunchbase', observed_at: today(), contact_id: contactId },
    { type: 'job-post', title: 'Dana Roofing hiring a dispatcher', source: 'indeed', observed_at: today(), email: 'dana@example.org' },
  ]);
  const run = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-watcher', run: '1', item_id: String(layer3ItemId), events_json: events, tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(run.statusCode, 200, String(run.body).slice(0, 300));
  assert.match(String(run.body), /Watcher run #\d+: 2 signals recorded, 0 already recorded, 0 invalid/);
  const tools = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=tools&campaign_id=' + campaignId);
  const body = String(tools.body);
  assert.match(body, /Dana Roofing raises a seed round/);
  assert.match(body, /crunchbase/);
  // The manual matrix rows still render (no watcher fields on them).
  assert.match(body, /Asked for a quote \/ estimate this week/);
});

test('Classic: a low-scored watcher signal renders with the Phase 3 COOL heat band (not the manual hot|warm|cold vocabulary)', async () => {
  const old = new Date(Date.now() - 120 * 86400000).toISOString().slice(0, 10);
  const events = JSON.stringify([
    { type: 'other', title: 'Dana Roofing mentioned in a roundup', source: 'localblog', observed_at: old },
  ]);
  const run = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-watcher', run: '1', item_id: String(layer3ItemId), events_json: events, tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(run.statusCode, 200, String(run.body).slice(0, 300));
  assert.match(String(run.body), /Watcher run #\d+: 1 signals recorded/);
  const rows = await q("SELECT heat, score FROM gtm_signals WHERE workspace_id = ? AND name = 'Dana Roofing mentioned in a roundup'", [me.workspaceId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].heat, 'cool');
  const tools = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=tools&campaign_id=' + campaignId);
  assert.match(String(tools.body), /Dana Roofing mentioned in a roundup/);
  assert.match(String(tools.body), /COOL/);
});

test('Classic: run-watcher with malformed events_json is a clean error, not a crash', async () => {
  const run = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-watcher', run: '1', item_id: String(layer3ItemId), events_json: '{not json', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(run.statusCode, 200, String(run.body).slice(0, 300));
  assert.match(String(run.body), /events_json must be a JSON array/);
});

test('ROS: the same campaign shows the drafter, the watcher, the drafts and the signals from the same store', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  const body = String(res.body);
  assert.match(body, /Runner: activation drafter/);
  assert.match(body, /Runner: signal watcher/);
  assert.match(body, /Drafts awaiting approval/);
  assert.match(body, /Dana Drafter/);
  assert.match(body, /Dana Roofing raises a seed round/);
  assert.match(body, /crunchbase/);
  assert.match(body, /Dana Roofing mentioned in a roundup/);
  assert.match(body, /COOL/);
});

test('ROS: run-watcher through the ROS action records a new signal', async () => {
  const events = JSON.stringify([
    { type: 'leadership-change', title: 'Dana Roofing names a new ops lead', source: 'linkedin', observed_at: today(), contact_id: contactId },
  ]);
  const post = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project, {
    action: 'run-watcher', item: String(layer3ItemId), campaign: String(campaignId), events_json: events,
  });
  assert.ok([200, 303].includes(post.statusCode), String(post.statusCode));
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId);
  assert.match(String(res.body), /Dana Roofing names a new ops lead/);
  assert.match(String(res.body), /linkedin/);
});

test('ROS: run-drafter through the ROS action re-runs clean (all drafts already exist)', async () => {
  const post = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project, {
    action: 'run-drafter', item: String(layer4ItemId), campaign: String(campaignId), confirm: '1',
  });
  assert.ok([200, 303].includes(post.statusCode), String(post.statusCode));
  const rows = await q("SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ? AND action = 'draft-send' AND status = 'pending'", [me.workspaceId]);
  assert.equal(Number(rows[0].n), 3);
});
