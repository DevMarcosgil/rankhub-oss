// Failing-first regression tests for the 10 issues found during the live
// Chromium feature-by-feature walk (2026-12-25).
// Run alone with its own TEST_DATABASE_URL (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_gemini \
//     node scripts/quiet.mjs -- node --test test/browser-walk-fixes.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_HOME_CENTER = '1';
process.env.RANKHUB_FLOWS = '1';
process.env.MERCH = '1';
process.env.SKETCH_PRO = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-walk-fixes-key';
process.env.FLOWS_VAULT_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { q, one, getPool, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const { createRankHubSpineAdapters } = await import('../src/flows/rankhub-adapters.js');
const { harnessPage } = await import('../src/ros/harness-page.js');

let app, owner, noProjOwner, pid, foreignPid;

function browserFor(user) {
  const token = signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600_000 });
  return createBrowser(app, { cookie: `rh_session=${token}` });
}

before(async () => {
  await resetTables();
  owner = await createWorkspaceWithOwner({
    email: 'walkfix@example.test',
    password: 'WalkFixPass1234!',
    workspaceName: 'Walk Fix Workspace',
    plan: 'internal',
  });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  await setView(owner.workspaceId, owner.userId, 'app');
  const p = await q(
    'INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?,?,?,?,?)',
    [owner.workspaceId, 'Acme Walk Fix', 'acmewalk.example', 1017818, 'Lexington,Kentucky,United States'],
  );
  pid = Number(p.insertId);

  // Seed an unpriced Needs Bid job so Harness Brief needs_attention is non-empty
  await q(
    'INSERT INTO field_jobs (workspace_id, project_id, job_code, company, status, price_cents, date_received) VALUES (?,?,?,?,?,?,CURDATE())',
    [owner.workspaceId, pid, '26-01-WalkFix', 'Walk Test Co', 'Needs Bid', null],
  );

  // Second workspace with 0 projects to verify new-user onboarding
  noProjOwner = await createWorkspaceWithOwner({
    email: 'firstdayfix@example.test',
    password: 'FirstDayPass1234!',
    workspaceName: 'First Day Co',
    plan: 'internal',
  });
  await setWorkspaceApps(noProjOwner.workspaceId, APP_KEYS);
  await setView(noProjOwner.workspaceId, noProjOwner.userId, 'app');

  // Foreign workspace project for explicit cross-tenant 404 invariant check
  const foreign = await createWorkspaceWithOwner({
    email: 'foreignwalk@example.test',
    password: 'ForeignPass1234!',
    workspaceName: 'Foreign Co',
    plan: 'internal',
  });
  const fp = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [foreign.workspaceId, 'Foreign Co', 'foreign.example']);
  foreignPid = Number(fp.insertId);

  app = await buildApp({ logger: false });
});

after(async () => {
  await app?.close();
  await closePool();
});

test('BUG-01: zero-project ROS user clicking /ros/settings redirects to /setup while explicit foreign ?project= still 404s', async () => {
  const b = browserFor(noProjOwner);
  const lib = await b.get('/library');
  assert.equal(lib.statusCode, 200);
  // Bare /library dock or settings link should not strand zero-project user on raw 404 JSON
  const res = await b.get('/ros/settings');
  assert.ok([302, 303].includes(res.statusCode), `expected redirect for zero-project /ros/settings, got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.equal(res.headers.location, '/setup');

  // Explicit foreign project id MUST still 404
  const bad = await b.get(`/ros/settings?project=${foreignPid}`);
  assert.equal(bad.statusCode, 404);
  const badExisting = await browserFor(owner).get(`/ros/settings?project=${foreignPid}`);
  assert.equal(badExisting.statusCode, 404);
});

test('BUG-02: ros-ios-polish.css overrides white text on white-glass body.lib-shell .lib-bar', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/ros-ios-polish.css'), 'utf8');
  assert.match(css, /body\.lib-shell\s+\.lib-bar\s+:is\(\.lib-back,\s*\.ros-area,\s*\.lib-appbar-title\)\s*\{[^}]*color:\s*var\(--rh-ink\)/);
  assert.match(css, /body\.lib-shell\s+\.lib-bar\s+\.lib-toggle\s+:is\(button,\s*a\)\s*\{[^}]*color:\s*var\(--rh-ink-muted\)/);
  assert.match(css, /body\.lib-shell\s+\.lib-bar\s+\.lib-toggle\s+\.on\s*\{[^}]*color:\s*var\(--rh-ink\)/);
});

test('BUG-03: Harness Brief formats needs_attention jobs as readable text and Brain page avoids duplicate heading', async () => {
  const b = browserFor(owner);
  const ros = await b.get(`/ros/harness?project=${pid}`);
  assert.equal(ros.statusCode, 200);
  assert.match(ros.body, /26-01-WalkFix/);
  assert.doesNotMatch(ros.body, /\{"job_code":|\{&quot;job_code&quot;:/);

  const classic = await b.get(`/harness?project=${pid}`);
  assert.equal(classic.statusCode, 200);
  assert.match(classic.body, /26-01-WalkFix/);
  assert.doesNotMatch(classic.body, /\{"job_code":|\{&quot;job_code&quot;:/);

  const brain = await b.get(`/ros/settings/brain?project=${pid}`);
  assert.equal(brain.statusCode, 200);
  const occurrences = (brain.body.match(/The Brain — business knowledge/g) || []).length;
  assert.equal(occurrences, 1, `expected single Brain heading, found ${occurrences}`);
});

test('BUG-04: real MariaDB Flows spine adapters and starter templates run without SQL failures, and /ros/flows loads stylesheet + business name', async () => {
  const scope = { workspaceId: owner.workspaceId, projectId: pid, userId: owner.userId };
  const adapters = createRankHubSpineAdapters({ pool: getPool() });

  const c = await adapters.upsertContact(scope, { full_name: 'Pat Adapter', phone: '555-0100', email: 'pat@example.test' });
  assert.ok(c.contact_id > 0);
  const dbContact = await one('SELECT name, phone, email FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [c.contact_id, owner.workspaceId, pid]);
  assert.equal(dbContact.name, 'Pat Adapter');

  const j = await adapters.upsertJob(scope, { title: 'Adapter Roof', stage: 'lead' });
  assert.ok(j.job_id > 0);
  const j2 = await adapters.upsertJob(scope, { job_id: j.job_id, title: 'Adapter Roof', stage: 'approved' });
  assert.equal(j2.job_id, j.job_id);
  const dbJob = await one('SELECT status FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [j.job_id, owner.workspaceId, pid]);
  assert.equal(dbJob.status, 'Approved');

  const est = await adapters.createEstimateDraft(scope, { title: 'Blank Draft', job_id: j.job_id, unit_price_cents: 'not-int' });
  assert.ok(est.estimate_id > 0);
  assert.equal(est.unit_price_cents, null);
  const dbEst = await one('SELECT name, status FROM field_estimates WHERE id=? AND workspace_id=? AND project_id=?', [est.estimate_id, owner.workspaceId, pid]);
  assert.equal(dbEst.status, 'draft');

  const nb = await adapters.createNeedsBidJob(scope, { title: 'Hallway Leak', location_note: 'Wing B' });
  assert.ok(nb.job_id > 0);

  await adapters.kvOp(scope, { op: 'set', key: 'walk_kv', value: 'ok-1' });
  const kv = await adapters.kvOp(scope, { op: 'get', key: 'walk_kv' });
  assert.equal(kv.value, 'ok-1');

  // Starter template 1 clone + test-run via HTTP API with empty input {}
  const b = browserFor(owner);
  const clone1 = await b.post(`/api/flows?project=${pid}`, { template_key: 'roofing-lead-to-draft-estimate' });
  assert.equal(clone1.statusCode, 201, clone1.body);
  const wf1 = JSON.parse(clone1.body).workflow;
  const run1 = await b.post(`/api/flows/${wf1.id}/test-run?project=${pid}`, { input: {} });
  assert.equal(run1.statusCode, 200, run1.body);
  const exec1 = JSON.parse(run1.body).execution;
  assert.ok(['waiting_approval', 'succeeded'].includes(exec1.status), `expected starter flow 1 to succeed/pause, got ${exec1.status}: ${exec1.error_message}`);

  // Starter template 2 clone + test-run via HTTP API with empty input {}
  const clone2 = await b.post(`/api/flows?project=${pid}`, { template_key: 'proposal-signed-to-job-kickoff' });
  assert.equal(clone2.statusCode, 201, clone2.body);
  const wf2 = JSON.parse(clone2.body).workflow;
  const run2 = await b.post(`/api/flows/${wf2.id}/test-run?project=${pid}`, { input: {} });
  assert.equal(run2.statusCode, 200, run2.body);
  const exec2 = JSON.parse(run2.body).execution;
  assert.ok(['waiting_approval', 'succeeded'].includes(exec2.status), `expected starter flow 2 to succeed/pause, got ${exec2.status}: ${exec2.error_message}`);

  // /ros/flows renders strategy-resources.css and real business name
  const rosFlows = await b.get(`/ros/flows?project=${pid}`);
  assert.equal(rosFlows.statusCode, 200);
  assert.match(rosFlows.body, /strategy-resources\.css/);
  assert.match(rosFlows.body, /Acme Walk Fix/);
});

test('BUG-05: strategy-resources.css keeps hero heading/totals white over dark teal and clears bottom dock', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/strategy-resources.css'), 'utf8');
  assert.match(css, /\.rs-board\s+\.rs-hero\s+\.rs-totals\s+a\s*\{[^}]*color:\s*(?:#ffffff|#fff|white)/i);
  assert.match(css, /\.rs-board\s+\.rs-hero\s+h1\s*\{[^}]*color:\s*(?:#ffffff|#fff|white)/i);
  assert.match(css, /\.rs-board\s*\{[^}]*padding-bottom:\s*calc\(96px/);
});

test('BUG-06: /ros/timecards shows Timesheets link when 0 workers exist and datalist picker once workers exist', async () => {
  const b = browserFor(owner);
  const empty = await b.get(`/ros/timecards?project=${pid}`);
  assert.equal(empty.statusCode, 200);
  assert.match(empty.body, /\/field\/timesheets\?project=/);

  await q('INSERT INTO field_workers (workspace_id, project_id, name, hourly_rate_cents, active) VALUES (?,?,?,?,1)', [owner.workspaceId, pid, 'Alex Crew', 3500]);
  const withWorker = await b.get(`/ros/timecards?project=${pid}`);
  assert.equal(withWorker.statusCode, 200);
  assert.match(withWorker.body, /<datalist[^>]*id="ros-timecard-workers"/);
  assert.match(withWorker.body, /Alex Crew/);
});

test('BUG-07: ROS Settings includes a CSRF-protected Sign out form posting to /logout', async () => {
  const b = browserFor(owner);
  const res = await b.get(`/ros/settings?project=${pid}`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<form[^>]*method="post"[^>]*action="\/logout"[^>]*>[\s\S]*Sign out/i);
});

test('BUG-08: Sketch Pro placeholders do not double-escape quotes to &amp;quot;', () => {
  const ejs = fs.readFileSync(path.join(ROOT, 'views/partials/est-sketch.ejs'), 'utf8');
  assert.doesNotMatch(ejs, /tr\([^)]*&quot;/, 'est-sketch.ejs must pass raw quotes inside tr(...) so <%= escapes once');
});

test('BUG-09: /grow/launch stacks form labels vertically and /books/journal-new wraps table for overflow', async () => {
  const b = browserFor(owner);
  const launch = await b.get(`/grow/launch?project=${pid}`);
  assert.equal(launch.statusCode, 200);
  assert.match(launch.body, /class="grow-launch-form"/);

  const { setupBook } = await import('../src/books/charts.js');
  await setupBook({ workspaceId: owner.workspaceId, projectId: pid, userId: owner.userId }, { chart: 'contractor' });
  const books = await b.get(`/books/journal-new?project=${pid}`);
  assert.equal(books.statusCode, 200);
  assert.match(books.body, /class="table-wrap"[^>]*>[\s\S]*<table/);

  const rosCss = fs.readFileSync(path.join(ROOT, 'public/ros-ios-polish.css'), 'utf8');
  assert.match(rosCss, /\.grow-launch-form\s*\{[^}]*display:\s*grid/);
});

test('BUG-10: Classic topbar protects brand width, settings suppresses SEO active pill, canvassing has title, harness crumb spaced', async () => {
  const b = browserFor(owner);
  const ws = await b.get('/settings/workspace');
  assert.equal(ws.statusCode, 200);
  assert.match(ws.body, /<title>Workspace · RankHub<\/title>/);
  assert.doesNotMatch(ws.body, /class="app-link active"[^>]*href="\/seo\//);

  const members = await b.get('/settings/members');
  assert.equal(members.statusCode, 200);
  assert.match(members.body, /<title>Members · RankHub<\/title>/);
  assert.doesNotMatch(members.body, /class="app-link active"[^>]*href="\/seo\//);

  const canvass = await b.get('/field/canvassing');
  assert.equal(canvass.statusCode, 200);
  assert.match(canvass.body, /<title>[^<]*Territory Canvassing[^<]*<\/title>/i);

  const css = fs.readFileSync(path.join(ROOT, 'public/classic-unified.css'), 'utf8');
  assert.match(css, /@media\s*\(min-width:\s*951px\)\s*\{[\s\S]*?\.topbar\s*>\s*\.brand\s*\{[^}]*flex:\s*0\s+0\s+auto/);

  const html = harnessPage(pid, 'The Brain', '<p>ok</p>', { ros: true });
  assert.match(html, /<\/a> <span aria-hidden="true">\/<\/span> /);
});
