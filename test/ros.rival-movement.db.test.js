import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.RIVAL_MOVEMENT = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { diffSnapshots, THRESHOLDS } = await import('../src/ros/rival-movement.js');

let app, me, other, calmProject;
const PRIOR = '2026-11', LATEST = '2026-12';

async function owner(name, domain) {
  const user = await createWorkspaceWithOwner({ email: name + '@example.org', password: 'test-password-123', workspaceName: name });
  await setWorkspaceApps(user.workspaceId, APP_KEYS);
  const project = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [user.workspaceId, name + ' HQ', domain])).insertId;
  const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  return { browser, project, ...user };
}
const snap = (project, domain, month, etv, count, paid = 0) =>
  q('INSERT INTO competitor_snapshots (project_id,domain,month,organic_etv,organic_count,paid_etv) VALUES (?,?,?,?,?,?)', [project, domain, month, etv, count, paid]);
const watch = (project, domain) => q('INSERT INTO competitor_watch (project_id,domain) VALUES (?,?)', [project, domain]);

before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  me = await owner('rivalmain', 'ourco.com');
  other = await owner('rivalseparate', 'otherco.com');
  // Main project: ourco held #1 in Nov, alpha takes it in Dec.
  for (const d of ['alpha.com', 'beta.com', 'gamma.com', 'delta.com', 'epsilon.com']) await watch(me.project, d);
  await snap(me.project, 'ourco.com', PRIOR, 2000, 100);
  await snap(me.project, 'alpha.com', PRIOR, 1000, 50);
  await snap(me.project, 'beta.com', PRIOR, 500, 30);
  await snap(me.project, 'delta.com', PRIOR, 300, 20);
  await snap(me.project, 'gamma.com', PRIOR, 100, 10);
  await snap(me.project, 'alpha.com', LATEST, 1600, 60);
  await snap(me.project, 'ourco.com', LATEST, 1500, 95);
  await snap(me.project, 'gamma.com', LATEST, 900, 40);
  await snap(me.project, 'beta.com', LATEST, 520, 31);
  await snap(me.project, 'epsilon.com', LATEST, 200, 5);
  // delta.com has no LATEST snapshot: disappeared.
  // Calm project (same workspace, second project): identical snapshots, no movement.
  calmProject = (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [me.workspaceId, 'Calm HQ', 'calmco.com'])).insertId;
  await watch(calmProject, 'solo.com');
  await snap(calmProject, 'calmco.com', PRIOR, 1000, 50);
  await snap(calmProject, 'solo.com', PRIOR, 400, 20);
  await snap(calmProject, 'calmco.com', LATEST, 1000, 50);
  await snap(calmProject, 'solo.com', LATEST, 400, 20);
  // Foreign project: a surging rival that must never leak into me's view.
  await watch(other.project, 'secret-rival.com');
  await snap(other.project, 'secret-rival.com', PRIOR, 100, 10);
  await snap(other.project, 'secret-rival.com', LATEST, 99999, 999);
});
after(async () => { await app?.close(); await closePool(); });

const get = async (b, project, extra = '') => b.get('/ros/grow/rival-movement?project=' + project + '&format=json' + extra);

test('pure diff: delta math and derived ETV rank', () => {
  const out = diffSnapshots({
    ownDomain: 'ourco.com',
    watch: ['alpha.com'],
    snapshots: [
      { domain: 'ourco.com', month: PRIOR, organic_etv: 2000, organic_count: 100, paid_etv: 0 },
      { domain: 'alpha.com', month: PRIOR, organic_etv: 1000, organic_count: 50, paid_etv: 0 },
      { domain: 'alpha.com', month: LATEST, organic_etv: 1600, organic_count: 60, paid_etv: 10 },
      { domain: 'ourco.com', month: LATEST, organic_etv: 1500, organic_count: 95, paid_etv: 0 },
    ],
  });
  assert.equal(out.latestMonth, LATEST);
  assert.equal(out.priorMonth, PRIOR);
  const a = out.rivals.find(r => r.domain === 'alpha.com');
  assert.equal(a.etvDelta, 600);
  assert.equal(a.etvDeltaPct, 60);
  assert.equal(a.countDelta, 10);
  assert.equal(a.rankPrior, 2);
  assert.equal(a.rankLatest, 1);
  assert.equal(a.rankDelta, 1);
  assert.ok(THRESHOLDS.etvGainAbs > 0 && THRESHOLDS.etvGainPct > 0 && THRESHOLDS.rankGainPositions > 0);
});

test('(a)+(b) DB book: delta math, lost-#1 and surge/new/disappeared alerts fire', async () => {
  const r = await get(me.browser, me.project);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const book = r.json();
  const byDomain = Object.fromEntries(book.rivals.map(x => [x.domain, x]));
  assert.equal(byDomain['alpha.com'].etvDelta, 600);
  assert.equal(byDomain['alpha.com'].etvDeltaPct, 60);
  assert.equal(byDomain['alpha.com'].rankPrior, 2);
  assert.equal(byDomain['alpha.com'].rankLatest, 1);
  assert.equal(byDomain['gamma.com'].etvDelta, 800);
  assert.equal(byDomain['gamma.com'].rankDelta, 2);
  assert.equal(byDomain['beta.com'].etvDelta, 20);
  assert.equal(byDomain['epsilon.com'].isNew, true);
  assert.equal(byDomain['delta.com'].disappeared, true);
  const kinds = book.alerts.map(a => a.kind + ':' + a.domain);
  assert.ok(kinds.includes('lost_first:ourco.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('took_first:alpha.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('etv_surge:alpha.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('etv_surge:gamma.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('rank_surge:gamma.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('new_rival:epsilon.com'), JSON.stringify(kinds));
  assert.ok(kinds.includes('disappeared:delta.com'), JSON.stringify(kinds));
  assert.ok(!kinds.some(k => k.endsWith(':beta.com')), 'beta moved too little to alert: ' + JSON.stringify(kinds));
});

test('(c) no change: no alerts and the page says so honestly', async () => {
  const r = await get(me.browser, calmProject);
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  assert.deepEqual(r.json().alerts, []);
  const page = await me.browser.get('/ros/grow/rival-movement?project=' + calmProject);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /No movement since last snapshot/);
});

test('(d) project scoping: foreign rivals never leak, foreign project is 404', async () => {
  const r = await get(me.browser, me.project);
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes('secret-rival.com'), r.body.slice(0, 400));
  assert.ok(!r.body.includes('99999'));
  const page = await me.browser.get('/ros/grow/rival-movement?project=' + me.project);
  assert.match(page.body, /Rival movement/);
  assert.match(page.body, /alpha\.com/);
  assert.match(page.body, /lost the #1 spot|Lost #1|took the #1 spot/i);
  const denied = await get(me.browser, other.project);
  assert.equal(denied.statusCode, 404);
  const deniedOther = await get(other.browser, me.project);
  assert.equal(deniedOther.statusCode, 404);
});
