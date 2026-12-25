process.env.ROS_FULL_SUITE = '1';
process.env.CEO_DASHBOARD = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
const { emptyBook } = await import('./books-fixture.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');
const { assembleCeoDashboard, HIRING_SIGNAL_THRESHOLDS } = await import('../src/ros/ceo-dashboard.js');

let app, b, s, project;
const scopeFor = projectId => ({ workspaceId: s.workspaceId, projectId, userId: s.userId });
let seq = 0;
async function addJob(projectId, status, ageDays) {
  seq += 1;
  const r = await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, status, created_at) VALUES (?,?,?,?, NOW() - INTERVAL ? DAY)',
    [s.workspaceId, projectId, 'HS-' + projectId + '-' + seq, status, ageDays]);
  return Number(r.insertId);
}
async function addWorker(projectId, active) {
  const r = await q('INSERT INTO field_workers (workspace_id, project_id, name, active) VALUES (?,?,?,?)',
    [s.workspaceId, projectId, 'Worker ' + projectId + '-' + Math.random(), active]);
  return Number(r.insertId);
}
async function newProject(name) {
  return Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [s.workspaceId, name, ''])).insertId);
}

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  ({ b, s, projectId: project } = await emptyBook(app, 'ceo-hiring@example.com'));
  await setWorkspaceApps(s.workspaceId, APP_KEYS);

  // Main project: capacity 2 active crew (plus one inactive, excluded).
  await addWorker(project, 1); await addWorker(project, 1); await addWorker(project, 0);
  // 6 aged Needs Bid (oldest 20 days), 1 fresh Needs Bid, 4 Scheduled, 1 Paid, 1 Canceled.
  for (let i = 0; i < 6; i++) await addJob(project, 'Needs Bid', 20 - i);
  await addJob(project, 'Needs Bid', 0);
  for (let i = 0; i < 4; i++) await addJob(project, 'Scheduled', 2);
  await addJob(project, 'Paid', 3);
  await addJob(project, 'Canceled', 3);
});
after(async () => { await app?.close(); await closePool(); });

test('(a) signal math matches direct table counts and the CEO jobs figures for the same seed', async () => {
  const view = await assembleCeoDashboard(scopeFor(project), { booksEnabled: false });
  const sig = view.hiringSignal;
  assert.ok(sig, 'hiringSignal present on the CEO view');
  const directAged = await q(`SELECT COUNT(*) AS count, MAX(DATEDIFF(?, DATE(created_at))) AS oldest FROM field_jobs
    WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL
      AND status='Needs Bid' AND created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)`, [view.today, s.workspaceId, project]);
  assert.equal(sig.agedNeedsBid.count, Number(directAged[0].count));
  assert.equal(sig.agedNeedsBid.count, view.jobs.agedNeedsBid.count, 'same aged count as the CEO jobs panel (shared read)');
  assert.equal(sig.agedNeedsBid.oldestDays, view.jobs.agedNeedsBid.oldestDays);
  assert.equal(sig.agedNeedsBid.oldestDays, Number(directAged[0].oldest));
  assert.equal(sig.inFlight, view.jobs.inFlight);
  assert.equal(sig.inFlight, 11, '7 Needs Bid + 4 Scheduled; Paid/Canceled excluded');
  const directWorkers = await q('SELECT COUNT(*) AS n FROM field_workers WHERE workspace_id=? AND project_id=? AND active=1', [s.workspaceId, project]);
  assert.equal(sig.capacity.activeWorkers, Number(directWorkers[0].n));
  assert.equal(sig.capacity.activeWorkers, 2);
  assert.equal(sig.capacity.known, true);
  assert.equal(sig.inFlightPerCrew, 5.5, '11 in flight / 2 active crew');
  assert.equal(view.links.hiring, '/ros/grow/hiring?project=' + project);
});

test('(b) threshold behaviour: above threshold fires HIRE with the rule shown; below fires no HIRE', async () => {
  const t = HIRING_SIGNAL_THRESHOLDS;
  assert.ok(t, 'named thresholds exported');
  const view = await assembleCeoDashboard(scopeFor(project), { booksEnabled: false });
  assert.equal(view.hiringSignal.level, 'hire');
  assert.equal(view.hiringSignal.label, 'HIRE');
  assert.match(view.hiringSignal.rule, new RegExp('aged Needs Bid.*' + t.hireAgedCount));
  assert.match(view.hiringSignal.rule, new RegExp(String(t.hireInFlightPerCrew)));

  // Low-backlog project in the same workspace: 1 aged, 1 in flight, 2 crew.
  const low = await newProject('Low backlog');
  await addWorker(low, 1); await addWorker(low, 1);
  await addJob(low, 'Needs Bid', 10);
  const lowView = await assembleCeoDashboard(scopeFor(low), { booksEnabled: false });
  assert.equal(lowView.hiringSignal.level, 'ok');
  assert.equal(lowView.hiringSignal.agedNeedsBid.count, 1);
  assert.equal(lowView.hiringSignal.inFlightPerCrew, 0.5);

  // Crossing only the WATCH aged threshold: second aged bid.
  await addJob(low, 'Needs Bid', 9);
  const watchView = await assembleCeoDashboard(scopeFor(low), { booksEnabled: false });
  assert.equal(watchView.hiringSignal.level, 'watch');
  assert.equal(watchView.hiringSignal.label, 'WATCH');
});

test('(c) capacity unknown degrades to labelled backlog-only, never an invented crew count', async () => {
  const bare = await newProject('No workforce');
  for (let i = 0; i < 6; i++) await addJob(bare, 'Needs Bid', 15);
  const view = await assembleCeoDashboard(scopeFor(bare), { booksEnabled: false });
  const sig = view.hiringSignal;
  assert.equal(sig.capacity.known, false);
  assert.equal(sig.capacity.activeWorkers, null);
  assert.equal(sig.inFlightPerCrew, null);
  assert.equal(sig.basis, 'backlog-only');
  assert.match(sig.capacityNote, /capacity unknown/i);
  assert.equal(sig.level, 'hire', 'backlog alone can still fire HIRE, labelled as backlog-only');
  assert.equal(sig.agedNeedsBid.count, 6);
});

test('(d) scoping: another workspace/project backlog does not leak into the signal', async () => {
  const isolated = await newProject('Isolated');
  await addWorker(isolated, 1);
  const view = await assembleCeoDashboard(scopeFor(isolated), { booksEnabled: false });
  assert.equal(view.hiringSignal.agedNeedsBid.count, 0);
  assert.equal(view.hiringSignal.inFlight, 0);
  assert.equal(view.hiringSignal.capacity.activeWorkers, 1);
  assert.equal(view.hiringSignal.level, 'ok');
});

test('(e) surface: CEO page renders the signal + hiring link with the flag on, 404 with CEO_DASHBOARD off', async () => {
  const page = await b.get('/ros/grow/ceo?project=' + project);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Hiring signal/);
  assert.match(page.body, /HIRE/);
  assert.match(page.body, /Needs Bid older than 7 days/);
  assert.ok(page.body.includes('/ros/grow/hiring?project=' + project), 'link to the hiring forecast page');
  config.ceoDashboard = false;
  try {
    assert.equal((await b.get('/ros/grow/ceo?project=' + project)).statusCode, 404);
  } finally { config.ceoDashboard = true; }
});
