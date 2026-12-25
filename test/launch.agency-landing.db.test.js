import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.VERTICAL_AGENT_LANDING = '1';
const ready = await dbAvailable();
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { PLANS } = await import('../src/plans.js');
const { buildApp } = await import('../src/app.js');
let app, browser;
before(async () => {
  assert.ok(ready);
  await resetTables();
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('the optional experience keeps the previous landing page when disabled', async () => {
  config.verticalAgentLanding = false;
  try {
    const res = await browser.get('/verticalagent');
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /pd-wrap/);
    assert.doesNotMatch(res.body, /launch-brief/);
    assert.doesNotMatch(res.body, /data-call-count|data-missed/);
  } finally { config.verticalAgentLanding = true; }
});

test('public landing has a working launch brief, factual plan prices, demo and signup link', async () => {
  const res = await browser.get('/verticalagent');
  assert.equal(res.statusCode, 200, res.body.slice(0, 140));
  assert.match(res.body, /your own SEO agency/i);
  assert.match(res.body, /data-launch-brief/);
  assert.match(res.body, /CallRail/);
  assert.match(res.body, /MCP/);
  assert.match(res.body, /href="\/signup"/);
  assert.equal((await browser.get('/signup')).statusCode, 200);
  for (const plan of [PLANS.free, PLANS.pro, PLANS.agency]) {
    assert.ok(res.body.includes('$' + plan.priceUsd + '<'));
  }
  assert.equal((await browser.get('/static/vertical-agent.css')).statusCode, 200);
  assert.equal((await browser.get('/static/launch-brief.js')).statusCode, 200);
  assert.equal((await one('SELECT COUNT(*) AS n FROM spend_reservations')).n, 0);
});

test('invitation-only and native visitors get an available entry point', async () => {
  config.signupEnabled = false;
  try {
    const html = (await browser.get('/verticalagent')).body;
    assert.doesNotMatch(html, /href="\/signup"/);
    assert.match(html, /by invitation/);
    assert.match(html, /href="\/login"/);
  } finally { config.signupEnabled = true; }
  const native = await browser.get('/verticalagent', { 'user-agent': 'Mozilla/5.0 RankHubApp/1.0' });
  assert.doesNotMatch(native.body, /href="\/signup"|\$49|\$149|pricing/i);
  assert.match(native.body, /href="\/login"/);
});

test('a signed-in owner stays in the app and no business data appears on the public page', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'demo@example.com', password: 'longenough123', workspaceName: 'Private fixture' });
  await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [workspaceId, 'Private fixture', 'private.example']);
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const signedIn = createBrowser(app, { cookie });
  const page = await signedIn.get('/verticalagent');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.doesNotMatch(page.body, /href="\/signup"|private\.example|Private fixture|demo@example/);
  assert.match(page.body, /href="\/seo\/dashboard"/);
  assert.equal((await signedIn.get('/verticalagent?project=92929292')).statusCode, 404); // Keep the shared foreign-project guard.
  assert.equal((await signedIn.get('/verticalagent', {cookie:'rh_project=92929292'})).statusCode, 404);
});

test('an owner can start a brief before creating a project', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'new-demo@example.com', password: 'longenough123', workspaceName: 'New account' });
  const cookie = 'rh_session=' + signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const page = await createBrowser(app, { cookie }).get('/verticalagent');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /href="\/onboarding"/);
});

test('the worked example names the source, shows the arithmetic and leaves booking to the owner', async () => {
  const {body} = await browser.get('/verticalagent');
  assert.ok(body.includes('https://www.callrail.com/blog/callrail-releases-benchmark-report'));
  assert.match(body,/data-call-count/);
  assert.match(body,/data-missed/);
  assert.ok(body.includes('100 × 14%'));
  assert.match(body,/Owner confirms[\s\S]+Estimate booked/);
  assert.match(body,/illustration/i);
  assert.doesNotMatch(body,/href="(?:sms|tel):|\boninput=/i);
  assert.ok(body.includes('Approval rules'));
  assert.doesNotMatch((await browser.get('/verticalagent?calls=987123')).body,/987123/);
});
