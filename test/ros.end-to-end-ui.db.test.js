process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const fieldStore = await import('../src/field/store.js');
const pmProps = await import('../src/pm/properties.js');

let app;
let browser;
let scope;
let secondProjectId;
let jobId;
let photoId;
let propertyId;

before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'rose2e@example.com',
    password: 'longenough123',
    workspaceName: 'ROS E2E Finish WS',
  });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p1 = await q(
    'INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
    [workspaceId, 'Acme Roofing', 'crr-e2e.example', 'crr']
  );
  const p2 = await q(
    'INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
    [workspaceId, 'Acme Property Services', 'cps-e2e.example', 'cps']
  );
  secondProjectId = p2.insertId;
  scope = { workspaceId, projectId: p1.insertId, userId, role: 'owner' };

  const job = await fieldStore.createJobTx(scope, {
    customer_name: 'Jordan Homeowner',
    customer_phone: '859-555-0144',
    address: '44 Water St, Richmond, KY',
    description: 'Storm ridge cap replacement',
    price: '1850.00',
    status: 'Sold',
  });
  jobId = job.id;

  const ph = await q(
    'INSERT INTO field_photos (workspace_id, project_id, job_id, caption, stage, mime, client_uuid) VALUES (?,?,?,?,?,?,?)',
    [workspaceId, scope.projectId, jobId, 'South slope shingles', 'before', 'image/jpeg', '22222222-3333-4444-5555-666666666666']
  );
  photoId = ph.insertId;

  const prop = await pmProps.createProperty(scope, {
    name: 'Richmond Duplex',
    unit_labels: 'A\nB',
    address_line1: '88 Lancaster Ave',
    city: 'Richmond',
    state: 'KY',
  });
  propertyId = prop.id;

  app = await buildApp({ logger: false });
  const cookie = `rh_session=${signSession({
    uid: userId,
    wid: workspaceId,
    sv: 0,
    exp: Date.now() + 7 * 86400000,
  })}`;
  browser = createBrowser(app, { cookie });
  await browser.get('/login');
});

after(async () => {
  await app?.close();
  await closePool();
});

const P = () => `project=${scope.projectId}`;

test('ROS_FULL_SUITE=1 activates guardedShell, approvalDecisions, and featureTogglePanel by default while keeping closure opt-in', () => {
  assert.equal(config.rosFullSuite.enabled, true);
  assert.equal(config.rosFullSuite.guardedShell, true);
  assert.equal(config.rosFullSuite.approvalDecisions, true);
  assert.equal(config.featureTogglePanel, true);
  assert.equal(config.oneWaveClosure, false);
  assert.equal(config.fieldEstimateBrand, false);
});

test('ROS home shelf, capture strip, workflows, search, Ask, All Tools, and dock route to native /ros/* screens and hide 403 internal tools', async () => {
  const internal403 = ['/pm/listing-photos', '/reports/discoveries', '/assets/list', '/apps/playbook', '/apps/agents'];

  const home = await browser.get(`/library?${P()}`);
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /href="\/ros\/estimates\?project=/, 'Shelf Start Estimate points to /ros/estimates');
  assert.match(home.body, /href="\/ros\/money\/invoices\?project=/, 'Shelf Get Paid points to /ros/money/invoices');
  assert.match(home.body, /href="\/ros\/capture"/, 'On the job Photos shortcut points to /ros/capture');
  assert.match(home.body, /class="ros-mini-tile"[\s\S]*?class="lib-chip"/, 'App Shelf tiles render icon chips');
  assert.match(home.body, /class="lib-dock"[\s\S]*?href="\/ros\/calls"/, 'Dock Calls points to /ros/calls');

  const wf = await browser.get(`/library/workflow/get-paid?${P()}`);
  assert.equal(wf.statusCode, 200);
  assert.ok(wf.body.includes('href="/ros/capture"'));
  assert.ok(wf.body.includes('href="/ros/money/invoices"'));

  const search = await browser.get(`/library?q=invoices&${P()}`);
  assert.equal(search.statusCode, 200);
  assert.ok(search.body.includes('href="/ros/money/invoices"'));

  const ask = await browser.get(`/library/app/ask?${P()}`);
  assert.equal(ask.statusCode, 200);
  assert.ok(ask.body.includes('href="/ros/money/invoices"'));

  const allTools = await browser.get(`/library/app/all-tools?${P()}`);
  assert.equal(allTools.statusCode, 200);
  assert.ok(allTools.body.includes('href="/ros/jobs"'));

  const captureHub = await browser.get(`/library/app/capture?${P()}`);
  const moneyHub = await browser.get(`/library/app/money?${P()}`);
  for (const body of [home.body, ask.body, allTools.body, captureHub.body, moneyHub.body]) {
    for (const bad of internal403) {
      assert.ok(!body.includes(`href="${bad}"`), `Non-internal ROS surface leaked 403 link ${bad}`);
    }
  }
});

test('all 5 ROS page plugins share one unified format: single <main>, persistent bottom dock, working business switcher, CSRF Classic switch, and wave5 CSS', async () => {
  const routes = [
    ['/library/app/today', secondProjectId, 'Acme Property Services'],
    ['/ros/jobs', secondProjectId, 'Acme Property Services'],
    ['/ros/today', secondProjectId, 'Acme Property Services'],
    ['/ros/settings', secondProjectId, 'Acme Property Services'],
    ['/ros/properties', secondProjectId, 'Acme Property Services'],
    ['/ros/leads/new', secondProjectId, 'Acme Property Services'],
    [`/ros/jobs/${jobId}/hub`, scope.projectId, 'Acme Roofing'],
  ];

  for (const [r, pid, expectedBiz] of routes) {
    const res = await browser.get(`${r}?project=${pid}`);
    assert.equal(res.statusCode, 200, `${r} returned ${res.statusCode}`);
    assert.match(res.body, /data-shell="ros"/, `${r} missing data-shell="ros"`);
    assert.equal((res.body.match(/<main\b/g) || []).length, 1, `${r} must render exactly 1 <main> element`);
    assert.match(res.body, /class="lib-dock"/, `${r} missing persistent bottom dock`);
    assert.match(res.body, /aria-label="Switch business"/, `${r} missing working business switcher`);
    assert.ok(res.body.includes(expectedBiz), `${r} missing active business name ${expectedBiz}`);
    assert.match(res.body, /action="\/library\/view"/, `${r} missing CSRF Classic toggle form`);
    assert.doesNotMatch(res.body, /href="\?mode=classic"/, `${r} still has dead ?mode=classic link`);
    if (r.startsWith('/ros/')) {
      assert.equal((res.body.match(/ros-wave5-polish\.css/g) || []).length, 1, `${r} should load ros-wave5-polish.css once in head`);
    }
  }
});

test('ROS settings links, property detail links, photo image URLs, and layout-app tools all resolve cleanly without red briefing.css', async () => {
  const settingsRes = await browser.get(`/ros/settings?${P()}`);
  assert.equal(settingsRes.statusCode, 200);
  const settingsHrefs = [...settingsRes.body.matchAll(/class="ros-links"><a href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  assert.ok(settingsHrefs.length >= 10, 'expected settings group links');
  for (const href of settingsHrefs) {
    const check = await browser.get(href);
    assert.equal(check.statusCode, 200, `Settings link ${href} returned ${check.statusCode}`);
  }

  const propsRes = await browser.get(`/ros/properties?${P()}`);
  assert.equal(propsRes.statusCode, 200);
  const propHref = `/pm/property?id=${propertyId}&project=${scope.projectId}`;
  assert.ok(propsRes.body.replace(/&amp;/g, '&').includes(`href="${propHref}"`), `expected property link ${propHref}`);
  assert.equal((await browser.get(propHref)).statusCode, 200);

  for (const photoPage of [`/ros/capture?${P()}`, `/ros/jobs/${jobId}?${P()}`, `/ros/jobs/${jobId}/photo-report?${P()}`]) {
    const res = await browser.get(photoPage);
    assert.equal(res.statusCode, 200, photoPage);
    assert.ok(
      res.body.includes(`/api/v1/field/photos/${photoId}/thumb?project=${scope.projectId}`),
      `${photoPage} photo <img> must carry ?project=${scope.projectId}`
    );
  }

  const booksTool = await browser.get(`/books/accounts?${P()}`);
  assert.equal(booksTool.statusCode, 200);
  assert.match(booksTool.body, /<html\b[^>]*data-shell="ros"/, 'App Shell must use data-shell="ros"');
  assert.match(booksTool.body, /class="app lib-shell"/);
  assert.ok(!booksTool.body.includes('/static/briefing.css'), 'Books tool in App Shell must not load red briefing.css');
  assert.ok(!booksTool.body.includes('/static/classic-unified.css'), 'Books tool in App Shell must not load classic-unified.css');
  assert.ok(booksTool.body.includes('/static/ros-app-shell-55yo.css'), 'Books tool in App Shell must load ROS 55yo stylesheet');
  assert.ok(booksTool.body.includes('href="/ros/jobs"'), 'App Shell dock must link to native /ros/jobs');
  assert.match(booksTool.body, /aria-label="Switch business"/, 'App Shell topbar includes business switcher');
});

test('clicking around ROS never ejects: no native screen links a Classic page that has a ROS twin', async () => {
  const { rosNativeHref } = await import('../src/ros/ros-native-links.js');
  const pages = [
    '/ros/today', '/ros/jobs', `/ros/jobs/${jobId}`, `/ros/jobs/${jobId}/hub`, `/ros/jobs/${jobId}/costing`,
    `/ros/jobs/${jobId}/change-orders`, '/ros/schedule', '/ros/money', '/ros/money/invoices', '/ros/money/books',
    '/ros/customers', '/ros/estimates', '/ros/pipeline', '/ros/approvals', '/ros/properties', '/ros/recurring-plans',
    '/ros/capture', '/ros/messages', '/ros/calls', '/ros/follow-ups', '/ros/timecards', '/ros/settings', '/ros/leads/new',
  ];
  const ejections = [];
  for (const page of pages) {
    const res = await browser.get(`${page}?${P()}`);
    if (res.statusCode !== 200) continue;
    for (const [tag] of res.body.matchAll(/<a\b[^>]*>/gi)) {
      if (/data-allow-classic/.test(tag)) continue;
      const href = (tag.match(/\bhref="([^"]*)"/) || [])[1];
      if (href && rosNativeHref(href)) ejections.push(`${page} -> ${href}`);
    }
  }
  assert.deepEqual(ejections, [], 'ROS screens must keep links with a native twin inside ROS');
  const jobs = await browser.get(`/ros/jobs?${P()}`);
  assert.ok(jobs.body.includes(`href="/ros/leads/new?${P()}"`), 'Start a Job stays native');
});

test('ROS Money speaks plain words', async () => {
  const money = await browser.get(`/ros/money?${P()}`);
  assert.equal(money.statusCode, 200);
  const $ = load(money.body);
  assert.doesNotMatch($('body').text(), /Invoices & A\/R/);
  assert.equal($('.ros-screen-header a[href^="/ros/money/invoices?"]').text(), 'Invoices & Money Owed');
});
