// test/concierge.referrals.ros.test.js — Concierge TrnKey parity (2026-12-14): the ROS surface of the
// referral record (/ros/concierge/referrals, src/ros/concierge-referral-routes.js) over real HTTP, on the
// same store as the Classic pages. Pattern follows test/field.fence-routes.db.test.js. Run it alone with
// your own TEST_DATABASE_URL (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const referrals = await import('../src/concierge/referrals.js');
let app, owner;
before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  const account = await createWorkspaceWithOwner({ email: 'rosconcierge@example.org', password: 'temporary1!test', workspaceName: 'RosConcierge', plan: 'internal' });
  await setWorkspaceApps(account.workspaceId, APP_KEYS);
  const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')", [account.workspaceId, 'RosConcierge']);
  await setView(account.workspaceId, account.userId, 'app');
  owner = { uid: account.userId, wid: account.workspaceId, project: project.insertId };
});
after(async () => { await app?.close(); await closePool(); });
const form = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]));
test('ROS: list, detail, journey advance, and create with the one-time partner token', async () => {
  const made = await referrals.createReferral({ workspaceId: owner.wid, projectId: owner.project, userId: owner.uid }, { client_name: 'Jamie Client', client_role: 'buyer', referrer_company: 'KW Commonwealth' });
  const b = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.uid, wid: owner.wid, sv: 0, exp: Date.now() + 3600000 }) });
  let r = await b.get(`/ros/concierge/referrals?project=${owner.project}`);
  console.log('LIST', r.statusCode, r.body.slice(0, 150).replace(/\n/g, ' '));
  assert.equal(r.statusCode, 200); assert.match(r.body, /Jamie Client/);
  r = await b.get(`/ros/concierge/referrals/detail?project=${owner.project}&id=${made.referral.id}`);
  console.log('DETAIL', r.statusCode);
  assert.equal(r.statusCode, 200); assert.match(r.body, /Partner status link/);
  r = await b.post(`/ros/concierge/referrals/detail?project=${owner.project}`, form({ action: 'advance', id: made.referral.id, journey_status: 'scheduled' }));
  console.log('ADVANCE', r.statusCode, r.headers.location || '');
  assert.equal(r.statusCode, 303);
  r = await b.get(`/ros/concierge/referrals/new?project=${owner.project}`);
  assert.equal(r.statusCode, 200); assert.match(r.body, /New partner referral/);
  r = await b.post(`/ros/concierge/referrals/new?project=${owner.project}`, form({ client_name: 'Ros Created', client_role: 'investor', referrer_name: 'Rita' }));
  assert.equal(r.statusCode, 200); assert.match(r.body, /shown once/);
});
