// Website Builder WB-2 — route tests in BOTH shells plus the public site:
// Classic /sites catalog → create → Agentic Editor chat round-trip → undo →
// publish → public /site/<slug> + lead capture; ROS /ros/sites catalog and
// editor render under packScope. Run alone with its own TEST_DATABASE_URL
// (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.WEBSITE_BUILDER = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');

let app, owner, siteId, siteSlug;
const browserFor = (uid, wid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 }) });
const anon = () => createBrowser(app, {});

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'wbroute@example.org', password: 'temporary1!test', workspaceName: 'WBRoute', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'WBRoute']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: Number(project.insertId) };
});

after(async () => { await app?.close(); await closePool(); });

test('Classic catalog renders with all 4 WB-2 templates', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get(`/sites?project=${owner.project}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  for (const name of ['Summit Lead', 'Trade Pro', 'Clean Local', 'One-Page Link']) assert.match(r.body, new RegExp(name));
});

test('Classic: create → editor split view renders (preview + chat + history)', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.post(`/sites/create?project=${owner.project}`, { template_slug: 'summit-lead', name: 'Route Site', business_name: 'Route Roofing Co' });
  assert.equal(r.statusCode, 303, r.body.slice(0, 200));
  const loc = r.headers.location;
  assert.match(loc, /\/sites\/\d+\/edit/);
  siteId = Number(loc.match(/\/sites\/(\d+)\/edit/)[1]);
  const row = await one('SELECT slug FROM wb_sites WHERE id=?', [siteId]);
  siteSlug = row.slug;
  const e = await b.get(loc);
  assert.equal(e.statusCode, 200);
  assert.match(e.body, /Agentic Editor/);
  assert.match(e.body, /Chat with your AI editor/);
  assert.match(e.body, /History/);
  assert.match(e.body, /Publish draft live/);
});

test('Classic: chat edit round-trip changes the draft; undo restores it', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const before = await b.get(`/sites/${siteId}/state?project=${owner.project}`);
  const primary0 = JSON.parse(before.body).snapshot.tokens.primary;
  const chat = await b.post(`/sites/${siteId}/chat?project=${owner.project}`, { message: 'make it navy' }, { accept: 'application/json' });
  assert.equal(chat.statusCode, 200, chat.body.slice(0, 200));
  const out = JSON.parse(chat.body);
  assert.equal(out.changed, true);
  assert.match(out.reply, /navy/);
  const after = await b.get(`/sites/${siteId}/state?project=${owner.project}`);
  assert.equal(JSON.parse(after.body).snapshot.tokens.primary, '#0b1f3a');
  const undo = await b.post(`/sites/${siteId}/undo?project=${owner.project}`, {});
  assert.equal(undo.statusCode, 303);
  const back = await b.get(`/sites/${siteId}/state?project=${owner.project}`);
  assert.equal(JSON.parse(back.body).snapshot.tokens.primary, primary0, 'undo restored the pre-chat token');
});

test('ROS: catalog and editor render in the ROS shell', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get(`/ros/sites?project=${owner.project}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Website Builder/);
  assert.match(r.body, /Summit Lead/);
  const e = await b.get(`/ros/sites/${siteId}/edit?project=${owner.project}`);
  assert.equal(e.statusCode, 200, e.body.slice(0, 300));
  assert.match(e.body, /Agentic Editor/);
});

test('ROS: wrong ?project= 404s project_not_found', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get(`/ros/sites?project=${owner.project + 9999}`);
  assert.equal(r.statusCode, 404);
});

test('Publish promotes draft live; public page + lead flow work logged-out', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const pub = await b.post(`/sites/${siteId}/publish?project=${owner.project}`, {});
  assert.equal(pub.statusCode, 303);
  const pubView = await anon().get(`/wb/${siteSlug}`);
  assert.equal(pubView.statusCode, 200, pubView.body.slice(0, 200));
  assert.match(pubView.body, /Route Roofing Co/);
  const lead = await anon().post(`/wb/${siteSlug}/lead`, { name: 'Pat', phone: '859-555-0111', message: 'Need a repair' });
  assert.equal(lead.statusCode, 200);
  assert.match(lead.body, /Thanks — we got it/);
  const row = await one('SELECT * FROM wb_site_leads WHERE site_id=?', [siteId]);
  assert.ok(row, 'lead captured');
  assert.equal(row.name, 'Pat');
});

test('Draft edits after publish do not change the public page until re-publish', async () => {
  const b = browserFor(owner.uid, owner.wid);
  await b.post(`/sites/${siteId}/chat?project=${owner.project}`, { message: 'change the headline to STORM SEASON SPECIAL' }, { accept: 'application/json' });
  const pubView = await anon().get(`/wb/${siteSlug}`);
  assert.doesNotMatch(pubView.body, /STORM SEASON SPECIAL/, 'live page still serves the published snapshot');
  const draftPrev = await b.get(`/sites/${siteId}/preview?project=${owner.project}&page=home&mode=draft`);
  assert.match(draftPrev.body, /STORM SEASON SPECIAL/, 'draft preview shows the edit');
});
