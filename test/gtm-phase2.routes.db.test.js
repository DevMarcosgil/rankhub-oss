// GTM Executors Phase 2 — both shells through the real app, with
// GTM_RUNNERS on: the foundation-probe and measurement-verdict runner
// boxes render on the campaign step in Classic AND ROS over the same
// store; a probe run's evidence and a measurement PROPOSAL both land in
// the visible run history. Fixtures only — no live DNS, no sends.
//   TEST_DATABASE_URL=mysql://.../rankhub_test_<name>
//     node scripts/quiet.mjs -- node --test test/gtm-phase2.routes.db.test.js
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.GTM_HARNESS = '1';
process.env.GTM_RUNNERS = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, me, campaignId, itemId;
const cookieFor = (u) => 'rh_session=' + signSession({ uid: u.userId, wid: u.workspaceId, sv: 0, exp: Date.now() + 3600000 });

const PROBE_CONFIG = JSON.stringify({
  probeType: 'dns-auth', domain: 'example.com',
  txtRecords: ['v=spf1 include:_spf.google.com ~all', 'v=DKIM1; k=rsa; p=MIGfMA0', 'v=DMARC1; p=none; rua=mailto:dmarc@example.com'],
});
const golden = JSON.parse(readFileSync(new URL('./fixtures/gtm-reply-golden.json', import.meta.url), 'utf8'));
const MEASURE_CONFIG = JSON.stringify({
  replies: golden.filter((c) => c.label === 'positive').slice(0, 3).map((c) => c.text),
  minReplies: 3, target: 0.05,
});

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const user = await createWorkspaceWithOwner({ email: 'phase2@example.org', password: 'test-password-123', workspaceName: 'Phase2 Co' });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'Phase2 HQ'])).insertId;
  me = { ...user, project, browser: createBrowser(app, { cookie: cookieFor(user) }) };
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, { action: 'seed-launch', run: '1' });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const rows = await q("SELECT i.id, i.campaign_id FROM gtm_items i WHERE i.workspace_id = ? AND i.label LIKE 'Enrichment waterfall%'", [me.workspaceId]);
  assert.equal(rows.length, 1);
  itemId = Number(rows[0].id);
  campaignId = Number(rows[0].campaign_id);
});
after(async () => { await app?.close(); await closePool(); });

test('Classic: the step offers both Phase 2 runner attaches while the flag is on', async () => {
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.equal(res.statusCode, 200);
  assert.match(String(res.body), /Attach foundation probes runner/);
  assert.match(String(res.body), /Attach measurement verdicts runner/);
});

test('Classic: attach a probe runner, refuse without the tap, run with it, evidence in history', async () => {
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'attach-runner', run: '1', item_id: String(itemId), runner_key: 'foundation-probes', mode: 'assisted', config: PROBE_CONFIG, tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  assert.match(String(post.body), /Runner attached to that step in assisted mode/);
  const res = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.match(String(res.body), /Runner: foundation probes · assisted/);
  assert.match(String(res.body), /Run probe/);
  const noTap = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-probe', run: '1', item_id: String(itemId), tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.match(String(noTap.body), /Assisted mode needs the owner tap/);
  const tapped = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-probe', run: '1', item_id: String(itemId), confirm: '1', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(tapped.statusCode, 200, String(tapped.body).slice(0, 200));
  assert.match(String(tapped.body), /Probe run #\d+ \(dns-auth\): PASS/);
  const after = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.match(String(after.body), /PASS — all 3 checks ok\./);
});

test('Classic: a measurement run lands its PROPOSAL in the history, campaign status untouched', async () => {
  const statusBefore = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  const post = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'attach-runner', run: '1', item_id: String(itemId), runner_key: 'measurement-verdicts', mode: 'assisted', config: MEASURE_CONFIG, tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(post.statusCode, 200, String(post.body).slice(0, 200));
  const tapped = await me.browser.post('/apps/gtm-harness?project=' + me.project, {
    action: 'run-measurement', run: '1', item_id: String(itemId), confirm: '1', tab: 'campaign', campaign_id: String(campaignId),
  });
  assert.equal(tapped.statusCode, 200, String(tapped.body).slice(0, 200));
  assert.match(String(tapped.body), /proposed verdict: GRADUATE/);
  const after = await me.browser.get('/apps/gtm-harness?project=' + me.project + '&tab=campaign');
  assert.match(String(after.body), /Proposed verdict: graduate/);
  const statusAfter = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  assert.equal(statusAfter, statusBefore, 'the proposal never moves the campaign');
});

test('ROS: the same step shows the probe + measurement runners and their history from the same store', async () => {
  const res = await me.browser.get('/ros/grow/gtm-harness?project=' + me.project);
  assert.equal(res.statusCode, 200, String(res.body).slice(0, 200));
  const body = String(res.body);
  assert.match(body, /Runner: foundation probes/);
  assert.match(body, /Runner: measurement verdicts/);
  assert.match(body, /PASS — all 3 checks ok\./);
  assert.match(body, /Proposed verdict: graduate/);
});
