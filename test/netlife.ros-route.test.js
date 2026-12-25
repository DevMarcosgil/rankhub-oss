// Net Life ROS route regression (2026-12-18): bare GET /ros/net-life (no
// ?project=) returned raw JSON {"error":"project_not_found"} live, because the
// route guard required req.query.project to equal the server-resolved
// packScope.projectId — and a bare URL has no query at all. Net Life data is
// per-seat (workspace_id + user_id); project is shell context only, already
// resolved server-side. The guard must reject only a SUPPLIED, mismatched
// project. Run alone with its own TEST_DATABASE_URL (repo AGENTS.md rule 12).
//
// Second regression (2026-12-23): a STALE rh_project cookie (project deleted
// from another session/device; the cookie lives a year) made the pack scope
// resolver in src/app.js hard-throw 404 "Project not found" on every
// bare-linked ROS page — destination tiles link bare and rely on the cookie —
// while Classic pages kept working (pickProject falls back to the first
// project, and login clears a stale cookie). A cookie-only stale id must heal
// to the first owned project; an EXPLICIT body/query project outside the
// workspace must still 404.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.NET_LIFE = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const NL = await import('../src/netlife/store.js');

let app, owner, seatB;
const browserFor = (uid, wid) => createBrowser(app, { cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 }) });

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'rosnetlife@example.org', password: 'temporary1!test', workspaceName: 'RosNetLife', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'RosNetLife']);
  const project2 = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'RosNetLife Second']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: Number(project.insertId), project2: Number(project2.insertId) };
  // Second seat in the same workspace, with its own Net Life data.
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [account.workspaceId, 'rosnetlife-seatb@example.org', hashPassword('temporary1!test'), 'Seat B', 'member']);
  seatB = { uid: Number(u.insertId), wid: account.workspaceId };
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [seatB.uid, seatB.wid, 'member']);
  await NL.saveProfile(seatB.wid, seatB.uid, { primary_goal: 'debt', north_star: 'Seat B north star.', complete_onboarding: true });
  await NL.upsertAccount(seatB.wid, seatB.uid, { name: 'SeatB Checking', kind: 'asset', category: 'cash', balance_cents: 11100 });
});

after(async () => { await app?.close(); await closePool(); });

test('bare /ros/net-life (no ?project=) renders the page, not project_not_found', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get('/ros/net-life');
  assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  assert.doesNotMatch(r.body, /project_not_found/);
  // Fresh seat (owner has no Net Life data) lands on the setup/onboarding page.
  assert.match(r.body, /net-life/i);
});

test('supplied-but-wrong ?project= still 404s project_not_found', async () => {
  const b = browserFor(owner.uid, owner.wid);
  const r = await b.get(`/ros/net-life?project=${owner.project + 9999}`);
  assert.equal(r.statusCode, 404);
  assert.match(r.body, /not found/i);
  assert.doesNotMatch(r.body, /SeatB Checking/);
});

const browserWithCookie = (uid, wid, extra) => createBrowser(app, {
  cookie: 'rh_session=' + signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 }) + '; ' + extra,
});

test('stale rh_project cookie heals: bare /ros/net-life renders instead of 404 Project not found', async () => {
  const b = browserWithCookie(owner.uid, owner.wid, 'rh_project=999999');
  const r = await b.get('/ros/net-life');
  assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  assert.doesNotMatch(r.body, /Project not found/);
  assert.match(r.body, /net-life/i);
});

test('stale rh_project cookie heals on sub-views too', async () => {
  const b = browserWithCookie(owner.uid, owner.wid, 'rh_project=999999');
  const r = await b.get('/ros/net-life/accounts');
  assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  assert.doesNotMatch(r.body, /Project not found/);
});

test('valid rh_project cookie is still honored as the shell project', async () => {
  const b = browserWithCookie(owner.uid, owner.wid, `rh_project=${owner.project2}`);
  const r = await b.get('/ros/net-life');
  assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  // The onboarding form posts back with the resolved shell project in its action.
  assert.match(r.body, new RegExp(`/ros/net-life/onboard\\?project=${owner.project2}`));
});

test('explicit foreign ?project= still 404s even when the cookie is stale', async () => {
  const b = browserWithCookie(owner.uid, owner.wid, 'rh_project=999999');
  const r = await b.get('/ros/net-life?project=999999');
  assert.equal(r.statusCode, 404, `expected 404, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
});

test('second seat sees only its own Net Life, never the owner seat state', async () => {
  const b = browserFor(seatB.uid, seatB.wid);
  const r = await b.get('/ros/net-life/accounts');
  assert.equal(r.statusCode, 200, `expected 200, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
  assert.match(r.body, /SeatB Checking/);
  // And the owner seat, opening its own accounts view, does not see Seat B's data.
  const bOwner = browserFor(owner.uid, owner.wid);
  const rOwner = await bOwner.get('/ros/net-life/accounts');
  assert.equal(rOwner.statusCode, 200);
  assert.doesNotMatch(rOwner.body, /SeatB Checking/);
});
