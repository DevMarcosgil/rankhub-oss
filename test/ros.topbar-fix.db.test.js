// ROS top-bar fix (2026-12-16): ONE shared top bar across /ros/*, /library,
// /library/app/* and library search, a bounded switcher, and Harness links
// that carry the active project.
//
// Live evidence (signed-in check at 126a0579e): the library home switcher
// flex-grew to ~1,465px (the 340px cap lives in ros-wave5-polish.css, which
// the library layout never loads, while ros-universal-schema.css — the shared
// component's own sheet — leaves .ros-company-pill at flex:1 1 auto); at
// ~500px the switcher crushed to a textless sliver; the library search render
// never received the projects list, so its top bar had no switcher menu at
// all; and the Harness registry/library links pointed at bare /ros/harness
// and /harness, whose routes hard-require ?project= and answered raw JSON
// errors (project_not_found / not_found) with no shell.
//
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_topbar \
//     node scripts/quiet.mjs -- node --test test/ros.topbar-fix.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_ORG = '1';
process.env.AGENT_LIBRARY = '1';
process.env.I18N_ES = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-topbar';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { APP_KEYS, setWorkspaceApps } = await import('../src/entitlements.js');

let app, browser, owner, p1, p2;
before(async () => {
  assert.ok(ok, 'test database must be available');
  await resetTables();
  owner = await createWorkspaceWithOwner({ email: 'topbar@example.com', password: 'longenough123', workspaceName: 'Topbar fixture' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Alpha Roofing', 'alpha.example'])).insertId);
  p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Beta Roofing', 'beta.example'])).insertId);
  app = await buildApp({ logger: false });
  const session = signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  browser = createBrowser(app, { cookie: 'rh_session=' + session });
  await browser.get('/login'); // preserve one real CSRF token across renders
});
after(async () => { await app?.close(); await closePool(); });

test('the shared topbar stylesheet bounds the switcher on desktop and floors it when narrow', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/ros-universal-schema.css'), 'utf8');
  const blocks = (re) => [...css.matchAll(re)].map((m) => m[1]);
  const desktop = blocks(/@media \(min-width: 640px\) \{([\s\S]*?)\n\}/g)
    .find((b) => /\.ros-company-(menu|pill)/.test(b));
  assert.ok(desktop, 'a min-width:640px block in ros-universal-schema.css covers the switcher');
  assert.match(desktop, /\.ros-company-menu/, 'desktop block covers the switcher menu');
  assert.match(desktop, /\.ros-company-pill/, 'desktop block covers the switcher pill');
  assert.match(desktop, /max-width:\s*400px/, 'desktop switcher is capped at 400px');
  const narrow = blocks(/@media \(max-width: 639px\) \{([\s\S]*?)\n\}/g)
    .find((b) => /\.ros-company-(menu|pill)/.test(b));
  assert.ok(narrow, 'a max-width:639px block in ros-universal-schema.css covers the switcher');
  assert.match(narrow, /\.ros-company-pill/, 'narrow block covers the switcher pill');
  assert.match(narrow, /min-width:\s*150px/, 'narrow switcher keeps a 150px readable floor');
  assert.match(narrow, /flex-wrap:\s*wrap/, 'narrow topbar wraps instead of crushing the switcher');
});

test('library home renders the shared topbar with the business switcher', async () => {
  const res = await browser.get('/library?project=' + p1);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /class="ros-topbar"/);
  assert.match(res.body, /<summary[^>]*aria-label="Switch business"/);
  assert.match(res.body, /Alpha Roofing/);
  assert.match(res.body, new RegExp(`name="project" value="${p2}"[^>]*>Beta Roofing</button>`));
});

test('library search keeps the topbar and the switcher, and the Harness result carries the project', async () => {
  const res = await browser.get(`/library?project=${p1}&q=Harness`);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /class="ros-topbar"/, 'search renders the shared topbar');
  assert.match(res.body, /<summary[^>]*aria-label="Switch business"/, 'search topbar has the switcher menu (projects list reaches the search render)');
  assert.match(res.body, new RegExp(`href="/ros/harness\\?project=${p1}"`), 'Harness search result carries the active project');
  assert.doesNotMatch(res.body, /href="\/ros\/harness"/, 'no bare /ros/harness link is left on the search results');
});

test('Today renders the shared topbar with Automations and the language switcher', async () => {
  const res = await browser.get('/library/app/today?project=' + p1);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /class="ros-topbar"/);
  assert.match(res.body, />Automations</, 'Automations lives in the shared topbar');
  assert.match(res.body, /class="lang-switcher"/, 'English / Español switcher lives in the shared topbar');
  assert.match(res.body, /<summary[^>]*aria-label="Switch business"/);
});

test('the All Tools destination page carries the active project on the Harness card', async () => {
  // destinationOf(registry 'harness') is all-tools/setup — that is where the
  // library's Harness tile lives.
  const res = await browser.get('/library/app/all-tools?project=' + p1);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, new RegExp(`href="/ros/harness\\?project=${p1}"`), 'Harness card carries the active project');
  assert.doesNotMatch(res.body, /href="\/ros\/harness"/, 'no bare /ros/harness card link');
});

test('a native ROS page renders the same shared topbar (control)', async () => {
  const res = await browser.get('/ros/jobs?project=' + p1);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /class="ros-topbar"/);
  assert.match(res.body, /<summary[^>]*aria-label="Switch business"/);
});

test('project switching from the topbar still lands on the chosen project', async () => {
  const res = await browser.get('/library?project=' + p2);
  assert.equal(res.statusCode, 200);
  assert.match(res.body, new RegExp(`name="project" value="${p2}" aria-current="true">Beta Roofing</button>`));
});

// A fresh browser (no rh_project cookie): the "active project" a bare link
// lands on is the workspace's first project. The shared browser above has
// deliberately switched projects by now, which would make its cookie the
// active one instead — also correct behavior, just not this assertion.
const freshBrowser = () => createBrowser(app, {
  cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }),
});

test('bare Classic /harness redirects to the active project instead of a JSON error', async () => {
  const fresh = freshBrowser();
  const res = await fresh.get('/harness');
  assert.equal(res.statusCode, 303, 'bare /harness redirects');
  assert.equal(res.headers.location, `/harness?project=${p1}`);
  const page = await fresh.get(res.headers.location);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Harness/);
  assert.match(page.body, /Alpha Roofing/);
});

test('bare ROS /ros/harness redirects to the active project instead of a JSON error', async () => {
  const fresh = freshBrowser();
  const res = await fresh.get('/ros/harness');
  assert.equal(res.statusCode, 303, 'bare /ros/harness redirects');
  assert.equal(res.headers.location, `/ros/harness?project=${p1}`);
  const page = await fresh.get(res.headers.location);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /ros-topbar/);
});

test('a foreign project on /harness still 404s', async () => {
  const res = await browser.get('/harness?project=999999');
  assert.equal(res.statusCode, 404);
});

test('harness POST routes keep strict project behavior (no friendly redirect)', async () => {
  const ros = await browser.post('/ros/harness/decide', { approval_id: 1, decision: 'approve' });
  assert.equal(ros.statusCode, 404, 'ROS decide without the matching project still 404s');
  const classic = await browser.post('/harness/decide', { approval_id: 1, decision: 'approve' });
  assert.equal(classic.statusCode, 404, 'Classic decide without a project still 404s');
});

test('classic opt-out keeps the original library header (no forced ROS bar)', async () => {
  const res = await browser.get('/library?mode=classic');
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /class="lib-bar"/);
  assert.doesNotMatch(res.body, /class="ros-topbar"/);
});
