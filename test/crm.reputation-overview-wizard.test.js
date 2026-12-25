// test/crm.reputation-overview-wizard.test.js: GHL-355 (Reputation overview: date range, sentiment split, latest
// requests and reviews) and GHL-342 (guided review setup, read from this project's rows). Pass 2 of W7.3. Both sit behind
// flags that default off: CRM_REPUTATION_OVERVIEW and CRM_REVIEW_WIZARD. With both off the Reputation page is what it was.
// Written before the code. Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.reputation-overview-wizard.test.js.
// Names and addresses are fixtures (example.com). Nothing here sends a message: the wizard only reads rows and links.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const rep = await import('../src/crm/reputation.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.reputationOverviewW73 = false; config.crm.reviewWizard = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.reputationOverviewW73 = false; config.crm.reviewWizard = false; await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tab) => `/crm/reputation?format=json&project=${p.insertId}&tab=${tab}`;
  return {
    workspaceId, userId, projectId: p.insertId, b,
    read: async (tab) => { const r = await b.get(url(tab)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    scope: () => ({ workspaceId, projectId: p.insertId, userId }),
  };
}
const review = (t, { rating, date, source = 'manual', author = 'Pat Example', show = 0, projectId = t.projectId, workspaceId = t.workspaceId }) =>
  q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, show_in_widget) VALUES (?,?,?,?,?,?,?,?,?)',
    [workspaceId, projectId, source, `ext-${Math.random().toString(36).slice(2)}`, author, rating, 'Fixture text.', date, show]);

// ----------------------------------------------------------------------------------- GHL-355 overview range and sentiment

test('flag off: the overview has no range block, and the Setup tab does not exist', async () => {
  const a = await tenant('ov-off@example.com');
  await review(a, { rating: 5, date: '2026-03-10' });
  const vm = await a.read('overview');
  assert.equal(vm.extra.range, undefined);
  assert.ok(!vm.head.tabs.some(t => t.label === 'Setup'), 'no Setup tab');
  const asSetup = await a.read('setup');
  assert.equal(asSetup.extra.tab, 'overview', 'an unknown tab falls back to the overview');
});

test('flag on: the date range keeps only reviews dated inside it, and the sentiment split counts 4-5, 3 and 1-2', async () => {
  const a = await tenant('ov-range@example.com');
  config.crm.reputationOverviewW73 = true;
  await review(a, { rating: 5, date: '2026-01-10' });
  await review(a, { rating: 2, date: '2026-03-05' });
  await review(a, { rating: 3, date: '2026-03-20' });
  await review(a, { rating: 4, date: '2026-04-01' });
  const all = (await a.read('overview')).extra.range;
  assert.equal(all.total, 4);
  assert.deepEqual(all.sentiment, { positive: 2, neutral: 1, negative: 1 });
  const march = await rep.overviewRange(a.scope(), { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(march.total, 2);
  assert.deepEqual(march.sentiment, { positive: 0, neutral: 1, negative: 1 });
  assert.equal(march.average, 2.5);
});

test('an invalid date is ignored rather than passed to SQL, and the page still renders', async () => {
  const a = await tenant('ov-bad-date@example.com');
  config.crm.reputationOverviewW73 = true;
  await review(a, { rating: 4, date: '2026-02-02' });
  const r = await rep.overviewRange(a.scope(), { from: "2026-01-01' OR '1'='1", to: '' });
  assert.equal(r.total, 1, 'the bad from-date was dropped, so every review counts');
  const vm = await a.read('overview');
  assert.equal(vm.state, 'ok');
});

test('latest panels: up to five newest reviews and five newest requests, for this project only', async () => {
  const a = await tenant('ov-latest@example.com');
  config.crm.reputationOverviewW73 = true;
  for (let i = 1; i <= 7; i++) await review(a, { rating: 5, date: `2026-02-${String(i).padStart(2, '0')}`, author: `Reviewer ${i}` });
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, 'Jane Customer', 'jane.customer@example.com']);
  for (let i = 0; i < 6; i++) await q("INSERT INTO crm_review_requests (workspace_id, project_id, contact_id, channel, due_at, source, kind) VALUES (?,?,?,'sms',NOW(),'manual','review')", [a.workspaceId, a.projectId, c.insertId]);
  const range = (await a.read('overview')).extra.range;
  assert.equal(range.latestReviews.length, 5);
  assert.equal(range.latestReviews[0].author, 'Reviewer 7', 'newest first');
  assert.equal(range.latestRequests.length, 5);
  assert.equal(range.latestRequests[0].contact_name, 'Jane Customer');
});

test('tenants: another workspace and another project of the same workspace never count in this range', async () => {
  const a = await tenant('ov-tenant-a@example.com');
  const other = await tenant('ov-tenant-b@example.com');
  config.crm.reputationOverviewW73 = true;
  await review(a, { rating: 5, date: '2026-03-10' });
  await review(other, { rating: 1, date: '2026-03-10' });
  const sibling = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Sibling', 'sibling.example']);
  await review(a, { rating: 1, date: '2026-03-10', projectId: sibling.insertId });
  const r = await rep.overviewRange(a.scope(), { from: '2026-03-01', to: '2026-03-31' });
  assert.equal(r.total, 1);
  assert.deepEqual(r.sentiment, { positive: 1, neutral: 0, negative: 0 });
});

// ----------------------------------------------------------------------------------- GHL-342 guided setup

const STEP_KEYS = ['page', 'link', 'request', 'widget', 'platforms'];

test('flag off: no Setup tab and no wizard data', async () => {
  const a = await tenant('wz-off@example.com');
  const vm = await a.read('setup');
  assert.equal(vm.extra.wizard, undefined);
  assert.ok(!vm.head.tabs.some(t => t.label === 'Setup'));
});

test('flag on: a new project has five open steps, each linking to the page that does it', async () => {
  const a = await tenant('wz-new@example.com');
  config.crm.reviewWizard = true;
  const vm = await a.read('setup');
  assert.equal(vm.extra.tab, 'setup');
  assert.deepEqual(vm.extra.wizard.steps.map(s => s.key), STEP_KEYS);
  assert.equal(vm.extra.wizard.done, 0);
  for (const s of vm.extra.wizard.steps) { assert.equal(s.done, false, s.key); assert.match(s.href, new RegExp(`project=${a.projectId}`), s.key); }
  assert.ok(vm.head.tabs.some(t => t.label === 'Setup'));
});

test('each step ticks from its own row: review link, first request, a widget review, a second platform, a page', async () => {
  const a = await tenant('wz-tick@example.com');
  config.crm.reviewWizard = true;
  await rep.settings(a.scope()); // creates this project's settings row on first read
  await q("UPDATE crm_review_settings SET review_url='https://g.page/r/example-fixture' WHERE workspace_id=? AND project_id=?", [a.workspaceId, a.projectId]);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, 'Sam Customer', 'sam.customer@example.com']);
  await q("INSERT INTO crm_review_requests (workspace_id, project_id, contact_id, channel, due_at, source, kind) VALUES (?,?,?,'sms',NOW(),'manual','review')", [a.workspaceId, a.projectId, c.insertId]);
  await review(a, { rating: 5, date: '2026-03-01', show: 1 });
  await review(a, { rating: 4, date: '2026-03-02', source: 'yelp' });
  await review(a, { rating: 5, date: '2026-03-03', source: 'facebook' });
  await q('INSERT INTO reviews (project_id, review_id, rating, review_time) VALUES (?, ?, 5, NOW())', [a.projectId, `g-${a.projectId}`]);
  const steps = (await a.read('setup')).extra.wizard.steps;
  for (const s of steps) assert.equal(s.done, true, s.key);
});

test('platforms and page steps need a second source: a Yelp row alone does not tick them', async () => {
  const a = await tenant('wz-one@example.com');
  config.crm.reviewWizard = true;
  await review(a, { rating: 4, date: '2026-03-02', source: 'yelp' });
  const steps = (await a.read('setup')).extra.wizard.steps;
  assert.equal(steps.find(s => s.key === 'platforms').done, false, 'one platform is not a second platform');
  assert.equal(steps.find(s => s.key === 'page').done, false, 'a Yelp row is not a connected page');
});

test('tenants: another workspace and another project never tick this project\'s steps', async () => {
  const a = await tenant('wz-tenant-a@example.com');
  const other = await tenant('wz-tenant-b@example.com');
  config.crm.reviewWizard = true;
  await rep.settings(other.scope());
  await q("UPDATE crm_review_settings SET review_url='https://g.page/r/other' WHERE workspace_id=? AND project_id=?", [other.workspaceId, other.projectId]);
  await review(other, { rating: 5, date: '2026-03-01', show: 1 });
  const sibling = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Sibling', 'sibling-w.example']);
  await q('INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at, show_in_widget) VALUES (?,?,?,?,?,?,?,?,1)', [a.workspaceId, sibling.insertId, 'yelp', 'sib-1', 'Sib', 5, 'x', '2026-03-01']);
  const steps = (await a.read('setup')).extra.wizard.steps;
  assert.equal(steps.find(s => s.key === 'link').done, false, 'another workspace\'s link is not ours');
  assert.equal(steps.find(s => s.key === 'widget').done, false, 'another workspace\'s widget review is not ours');
  assert.equal(steps.find(s => s.key === 'platforms').done, false, 'a sibling project\'s Yelp row is not ours');
});
