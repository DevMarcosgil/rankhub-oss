process.env.ROS_FULL_SUITE = '1';
process.env.CEO_DASHBOARD = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
const { seedBook, session } = await import('./books-fixture.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { createContactTx } = await import('../src/crm/store.js');
const { config } = await import('../src/config.js');
const { assembleCeoDashboard } = await import('../src/ros/ceo-dashboard.js');
const { openTotals } = await import('../src/books/qbo.js');
const { boardMetrics, boardPeriod, localToday } = await import('../src/ros/ros-boardroom-metrics.js');
const { strategyCards, ownerDirectory } = await import('../src/ros/strategy-navigation.js');

const url = '/ros/grow/ceo';
let app, b, s, project, member;
const scope = () => ({ workspaceId: s.workspaceId, projectId: project, userId: s.userId });

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  ({ b, s, projectId: project } = await seedBook(app, 'ceo-owner@example.com'));
  await setWorkspaceApps(s.workspaceId, APP_KEYS);
  const id = (await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?, 'ceo-member@example.com','x','Alex','admin',NOW())", [s.workspaceId])).insertId;
  member = createBrowser(app, { cookie: 'rh_session=' + session(id, s.workspaceId) });

  // Pipeline: one stage, two priced open deals, one unpriced open deal, one won (excluded).
  const contact = await createContactTx(s, { name: 'Ceo Customer' });
  const pipe = (await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [s.workspaceId, project, 'Sales'])).insertId;
  const stage = (await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,0,'open')", [s.workspaceId, pipe, 'New lead'])).insertId;
  const deal = (cents, status) => q('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,?,?,?)',
    [s.workspaceId, project, contact.id, stage, 'Roof', cents, status]);
  await deal(10000, 'open'); await deal(25000, 'open'); await deal(0, 'open'); await deal(99000, 'won');

  // One Needs Bid job aged past a week (the seeded job was created today).
  const created = await b.post('/field/board?format=json&project=' + project, { action: 'create', customer_name: 'Old Bid', price: '1000' });
  const oldJob = created.json().result.id;
  await q("UPDATE field_jobs SET status='Needs Bid', created_at=NOW() - INTERVAL 10 DAY WHERE id=?", [oldJob]);
});
after(async () => { await app?.close(); await closePool(); });

test('assembler totals equal the direct source reads (Books, pipeline, jobs)', async () => {
  const view = await assembleCeoDashboard(scope(), { booksEnabled: true });
  const today = localToday();
  const direct = await boardMetrics(scope(), boardPeriod({}, today), true, today);
  assert.equal(view.money.books.status, 'ready');
  assert.equal(view.money.books.current.profit, direct.books.current.profit);
  assert.equal(view.money.books.current.closing, direct.books.current.closing);
  // Receivables come from the shared openTotals read (Job A/R ∪ issued
  // invoices), NOT the boardroom's invoice-only figure.
  const ar = await openTotals(scope(), 'ar', today);
  assert.equal(view.money.receivables.open, String(ar.balance_cents));
  assert.equal(view.money.receivables.jobAr, '0', 'fixture field A/R is fully paid');
  assert.equal(view.money.receivables.invoicesOpen, '112000', 'fixture: 212000 billed, 100000 paid');
  assert.equal(view.money.receivables.open, '112000');

  // Direct pipeline read: open, unarchived, non-sample deals grouped by stage.
  // (Creating a Field job also opens a linked deal, so the total is the direct count, not just the seeded three.)
  const directStages = await q(`SELECT st.name AS stage, COUNT(*) AS deals,
      SUM(COALESCE(o.amount_cents,0)) AS amount, SUM(COALESCE(o.amount_cents,0)<=0) AS unpriced
    FROM crm_opportunities o JOIN crm_stages st ON st.id=o.stage_id AND st.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.status='open' AND o.archived_at IS NULL AND o.is_sample=0
    GROUP BY st.id, st.name ORDER BY MIN(st.position), st.id`, [s.workspaceId, project]);
  assert.deepEqual(view.pipeline.stages, directStages.map(r => ({
    stage: r.stage, deals: Number(r.deals), amount: String(r.amount ?? 0), unpriced: Number(r.unpriced),
  })));
  assert.equal(view.pipeline.deals, directStages.reduce((n, r) => n + Number(r.deals), 0));
  assert.equal(view.pipeline.amount, String(directStages.reduce((n, r) => n + BigInt(r.amount ?? 0), 0n)));
  const mine = view.pipeline.stages.find(st => st.stage === 'New lead');
  assert.deepEqual(mine, { stage: 'New lead', deals: 3, amount: '35000', unpriced: 1 });

  const rows = await q(`SELECT status, COUNT(*) AS count FROM field_jobs
    WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL GROUP BY status`,
  [s.workspaceId, project]);
  const directJobs = Object.fromEntries(rows.map(r => [r.status, Number(r.count)]));
  assert.deepEqual(Object.fromEntries(view.jobs.byStatus.map(r => [r.status, r.count])), directJobs);
  assert.equal(view.jobs.inFlight, Object.entries(directJobs)
    .filter(([st]) => !['Paid', 'Canceled'].includes(st)).reduce((n, [, c]) => n + c, 0));
  const aged = await q(`SELECT COUNT(*) AS count FROM field_jobs WHERE workspace_id=? AND project_id=?
    AND deleted_at IS NULL AND archived_at IS NULL AND status='Needs Bid' AND created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)`,
  [s.workspaceId, project]);
  assert.equal(view.jobs.agedNeedsBid.count, Number(aged[0].count));
  assert.equal(view.jobs.agedNeedsBid.count, 1);
  assert.ok(view.jobs.agedNeedsBid.oldestDays >= 10);

  assert.equal(typeof view.scorecard.hits, 'number');
  assert.equal(view.approvals.waiting, 0);
  assert.equal(view.board.overdue, 0);
  assert.deepEqual(view.board.next, []);
});

test('route serves the owner, renders the CEO Dashboard page, and links its sources', async () => {
  const r = await b.get(url + '?project=' + project + '&format=json');
  assert.equal(r.statusCode, 200, r.body.slice(0, 180));
  assert.equal(r.json().pipeline.deals, 5, 'three seeded deals plus one linked deal per Field job');
  const page = await b.get(url + '?project=' + project);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /CEO Dashboard/);
  assert.match(page.body, /Books · Boardroom statements/);
  assert.ok(page.body.includes('/ros/grow/board?project=' + project));
  assert.ok(page.body.includes('/ros/grow/scorecard?project=' + project));
  assert.ok(page.body.includes('/ros/harness?project=' + project));
});

test('dashboard is owner-only and dark with the flag off', async () => {
  assert.equal((await member.get(url + '?project=' + project)).statusCode, 403);
  config.ceoDashboard = false;
  try {
    assert.equal((await b.get(url + '?project=' + project)).statusCode, 404);
  } finally { config.ceoDashboard = true; }
  assert.equal((await b.get(url + '?project=' + project)).statusCode, 200);
});

test('receivables include Job A/R and approvals come from the harness queue', async () => {
  // Unpaid Job A/R of $2,007 with NO new invoice: the panel must show it.
  const jobId = (await q('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 1',
    [s.workspaceId, project]))[0].id;
  await q(`INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, amount_cents, paid_cents)
           VALUES (?,?,?,?,?,200700,0)`, [s.workspaceId, project, jobId, 'TEST-AR-1', '2026-12-01']);
  // The owner's real queue: two pending for this project, one pending for a
  // second project (excluded), one already decided (excluded).
  const otherProject = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [s.workspaceId, 'Other HQ'])).insertId;
  const ins = (tool, reason, status, proj, days) => q(
    `INSERT INTO harness_approvals (workspace_id, project_id, tool, action, reason, status, expires_at)
     VALUES (?,?,?,?,?,?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY))`,
    [s.workspaceId, proj, tool, 'send', reason, status, days]);
  await ins('crm/email-out', 'Send the follow-up', 'pending', project, 2);
  await ins('books/pay', 'Pay the supplier', 'pending', project, 1);
  await ins('crm/email-out', 'Other project item', 'pending', otherProject, 2);
  await ins('crm/email-out', 'Already decided', 'approved', project, 2);

  const view = await assembleCeoDashboard(scope(), { booksEnabled: true });
  assert.equal(view.money.receivables.jobAr, '200700', 'Job A/R part, labelled');
  assert.equal(view.money.receivables.invoicesOpen, '112000', 'issued-invoice part, labelled');
  assert.equal(view.money.receivables.open, '312700', 'combined open total = Job A/R + invoices');
  assert.equal(view.approvals.source, 'RankHub approvals');
  assert.equal(view.approvals.waiting, 2, 'harness queue pending count for this project');
  assert.deepEqual(view.approvals.top.map(a => a.title), ['Pay the supplier', 'Send the follow-up']);
  assert.ok(view.approvals.top.every(a => a.id && a.expires), 'top items carry id + expiry');

  const page = await b.get(url + '?project=' + project);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Job A\/R/);
  assert.match(page.body, /\$2,007\.00/);
  assert.match(page.body, /RankHub approvals/);
});

test('CEO Dashboard card appears in Grow navigation and the Classic directory only with the flag on', () => {
  const req = {
    auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: s.workspaceId } },
    ros: { access: { grow: 'full', jobs: 'full', money: 'full' }, role: {} },
    apps: new Set(['seo', 'field', 'crm']), packScope: { canMoney: true }, canOpenRelated: () => true,
  };
  const card = strategyCards(req, project).find(c => c.key === 'ceo');
  assert.ok(card, 'ceo card present');
  assert.equal(card.title, 'CEO Dashboard');
  assert.equal(card.href, '/ros/grow/ceo?project=' + project);
  const dir = ownerDirectory(req, project).find(d => d.id === 'business-ceo');
  assert.ok(dir, 'directory entry present');
  assert.equal(dir.name, 'CEO Dashboard');
  config.ceoDashboard = false;
  try {
    assert.equal(strategyCards(req, project).some(c => c.key === 'ceo'), false);
  } finally { config.ceoDashboard = true; }
});
