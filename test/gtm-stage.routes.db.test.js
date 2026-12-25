// GTM Executors Phase 4 — shell surface end-to-end in both shells,
// with GTM_RUNNERS on: set an item dependency from Classic, watch the
// dependent sit blocked in the ROS JSON, work the prerequisite with
// the scheduler (production executor; the drafter drafts for zero
// contacts, so nothing is drafted and nothing sends), and watch the
// dependent unblock. The owner queue renders in both shells.
//   TEST_DATABASE_URL=<redacted>
//     node scripts/quiet.mjs -- node --test test/gtm-stage.routes.db.test.js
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

let app, me, campaignId, X, Y;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'stage-engine@example.org', password: 'test-password-123', workspaceName: 'Stage Engine Co' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'Stage Engine HQ'])).insertId;
  me = { ...user, project, browser: createBrowser(app, { cookie: cookieFor(user) }) };
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'seed-launch', run: '1' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const camp = await q('SELECT id FROM gtm_campaigns WHERE workspace_id = ? ORDER BY id LIMIT 1', [me.workspaceId]);
  campaignId = Number(camp[0].id);
  // Two open Layer-1 steps: X (the prerequisite) and Y (the dependent).
  const rows = await q(`SELECT i.id FROM gtm_items i JOIN gtm_layers l ON l.id = i.layer_id
    WHERE i.workspace_id = ? AND i.campaign_id = ? AND l.layer_no = 1 AND i.done = 0 ORDER BY i.sort, i.id LIMIT 2`, [me.workspaceId, campaignId]);
  assert.equal(rows.length, 2, 'two open layer-1 items');
  X = Number(rows[0].id); Y = Number(rows[1].id);
});
after(async () => { await app?.close(); await closePool(); });

test('Classic: set-item-deps writes the edge; the campaign page shows the stage + owner queue', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'set-item-deps', run: '1', item_id: Y, depends_on: String(X), campaign_id: campaignId, tab: 'campaign' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const edges = await q('SELECT * FROM gtm_item_deps WHERE workspace_id = ? AND item_id = ?', [me.workspaceId, Y]);
  assert.equal(edges.length, 1);
  assert.equal(Number(edges[0].depends_on_item_id), X);
  const page = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign&campaign_id=' + campaignId);
  assert.equal(page.statusCode, 200);
  const body = String(page.body);
  assert.match(body, /Owner queue — stage engine/);
  assert.match(body, /parked on you/);
  assert.match(body, /blocked-on-dependency/);
});

test('ROS JSON: Y is blocked on X; the owner queue rides the detail payload', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId + '&format=json');
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  const data = JSON.parse(String(res.body));
  const y = data.current.stageBoard.items.find((i) => i.itemId === Y);
  assert.equal(y.stage, 'blocked-on-dependency');
  assert.deepEqual(y.unmetDeps, [X]);
  assert.ok(data.current.ownerQueue, 'ownerQueue present');
  assert.match(data.current.ownerQueue.line, /parked on you/);
});

test('Classic: work-next runs the prerequisite through the production executor and completes it', async () => {
  const attach = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'attach-runner', run: '1', item_id: X, runner_key: 'activation-drafter', mode: 'assisted', campaign_id: campaignId, tab: 'campaign' });
  assert.equal(attach.statusCode, 200, String(attach.body).slice(0, 200));
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'work-next', run: '1', campaign_id: campaignId, tab: 'campaign' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const row = await q('SELECT done FROM gtm_items WHERE id = ?', [X]);
  assert.equal(Number(row[0].done), 1, 'the scheduler completed X');
  const events = await q("SELECT event FROM gtm_stage_events WHERE workspace_id = ? AND item_id = ? ORDER BY id", [me.workspaceId, X]);
  assert.deepEqual(events.map((e) => e.event), ['completed']);
  // Zero contacts were tagged, so the drafter drafted nothing and
  // nothing is pending anywhere.
  const approvals = await q("SELECT COUNT(*) AS n FROM harness_approvals WHERE workspace_id = ?", [me.workspaceId]);
  assert.equal(Number(approvals[0].n), 0);
});

test('ROS: Y is unblocked after X completes; a work-next with nothing workable reports idle', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId + '&format=json');
  const data = JSON.parse(String(res.body));
  const y = data.current.stageBoard.items.find((i) => i.itemId === Y);
  assert.equal(y.stage, 'ready');
  const post = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId + '&format=json', { action: 'work-next' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const out = JSON.parse(String(post.body));
  assert.equal(out.worked, false);
  assert.equal(out.reason, 'nothing-ready');
});

test('ROS: set-item-deps refuses a cycle with a 400 and writes nothing', async () => {
  const post = await me.browser.post('/ros/grow/gtm-harness?project=' + me.project + '&campaign=' + campaignId + '&format=json', { action: 'set-item-deps', item: X, depends_on: String(Y) });
  assert.equal(post.statusCode, 400, String(post.body).slice(0, 200));
  const edges = await q('SELECT * FROM gtm_item_deps WHERE workspace_id = ? AND item_id = ?', [me.workspaceId, X]);
  assert.equal(edges.length, 0);
});
