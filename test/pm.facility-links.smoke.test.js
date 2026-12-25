// PM Facility Links: DISCRIMINATING SMOKE (2026-12-20 fix lane).
// The original suites mounted the lane and passed 16/16 while the live Classic surface
// 404'd in production (a concurrent lane's deploy had rolled production back off the
// lane's merge — the code was absent from the running tree). This smoke drives the
// FULL production app stack (buildApp from src/app.js, every plugin + catch-all in
// production order) and asserts the user-visible surface:
//   - signed-in GET /pm/facility/onboarding?project&property -> 200 rendered stepper
//     HTML with step names, NOT JSON, NOT the app "Page not found" page;
//   - signed-out GET of the same URL -> redirect to /login (never the stepper);
//   - the Classic property page links to the facility surface (discoverability).
// On a tree without the lane (e.g. production tip f6612b8) the first assertion fails
// with the app 404 — that is the point of this test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.PM_FACILITY_LINKS = '1';
delete process.env.PM_FACILITY_REMINDERS;

const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { seedPropertyManagement } = await import('../src/pm/seeds.js');
const pm = await import('../src/pm/properties.js');

let app;
before(async () => { app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });

async function home() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'pmfl-smoke@example.org', password: 'longenough123', workspaceName: 'PM Facility Smoke', plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['pm', 'crm', 'books'], { source: 'owner' });
  const projectId = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Rentals','pmfl-smoke.example')", [workspaceId])).insertId);
  const scope = { workspaceId, userId, projectId };
  await seedPropertyManagement(scope);
  const property = await pm.createProperty(scope, { name: 'Smoke House', kind: 'residential', unit_labels: 'Main' });
  const staff = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const anon = createBrowser(app);
  return { scope, property, staff, anon };
}

test('SMOKE: signed-in onboarding page renders the stepper HTML through the full app stack', async () => {
  const { scope, property, staff } = await home();
  const page = await staff.get(`/pm/facility/onboarding?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 200, `expected 200 stepper page, got ${page.statusCode}: ${String(page.body).slice(0, 300)}`);
  assert.match(page.headers['content-type'] || '', /text\/html/);
  assert.match(page.body, /Property onboarding/);
  assert.match(page.body, /Template select/);
  assert.match(page.body, /Links issued/);
  assert.doesNotMatch(page.body, /Page not found/);
});

test('SMOKE: signed-out onboarding page redirects to login, never renders the stepper', async () => {
  const { scope, property, anon } = await home();
  const page = await anon.get(`/pm/facility/onboarding?project=${scope.projectId}&property=${property.id}`);
  assert.equal(page.statusCode, 302, `expected 302 to login, got ${page.statusCode}`);
  assert.match(page.headers.location || '', /\/login/);
  assert.doesNotMatch(page.body || '', /Property onboarding/);
});

test('SMOKE: Classic property page carries the Facility entry point (discoverability)', async () => {
  const { scope, property, staff } = await home();
  const page = await staff.get(`/pm/property?project=${scope.projectId}&id=${property.id}`);
  assert.equal(page.statusCode, 200, `property page: ${page.statusCode}`);
  const body = String(page.body).replace(/&amp;/g, '&');
  assert.ok(body.includes(`/pm/facility/onboarding?project=${scope.projectId}&property=${property.id}`),
    'property page must link to the facility onboarding surface');
});
