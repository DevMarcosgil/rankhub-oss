process.env.ROS_FULL_SUITE = '1';
process.env.EXIT_READINESS = '1';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';
const { seedBook, session } = await import('./books-fixture.js');
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');
const { assembleExitReadiness } = await import('../src/ros/exit-readiness.js');
const { boardMetrics, boardPeriod, trailingPeriod, earningsBridge, earningsInputs } =
  await import('../src/ros/ros-boardroom-metrics.js');
const { addItem, updateItem } = await import('../src/ros/ros-boardroom-register.js');
const { readJourney, saveJourney } = await import('../src/ros/business-journey.js');
const { strategyCards, ownerDirectory } = await import('../src/ros/strategy-navigation.js');

const url = '/ros/grow/exit-readiness';
const TODAY = '2026-11-30';
let app, b, s, project, emptyProject, member;
const scope = () => ({ workspaceId: s.workspaceId, projectId: project, userId: s.userId });
const emptyScope = () => ({ workspaceId: s.workspaceId, projectId: emptyProject, userId: s.userId });

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });
  ({ b, s, projectId: project } = await seedBook(app, 'exit-owner@example.com'));
  await setWorkspaceApps(s.workspaceId, APP_KEYS);
  const id = (await q("INSERT INTO users (workspace_id,email,password_hash,name,role,email_verified_at) VALUES (?, 'exit-member@example.com','x','Alex','admin',NOW())", [s.workspaceId])).insertId;
  member = createBrowser(app, { cookie: 'rh_session=' + session(id, s.workspaceId) });
  emptyProject = Number((await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [s.workspaceId, 'Empty Co', 'empty.example'])).insertId);

  // Books coverage back to 2025 so the trailing 12 months are fully covered.
  await q('UPDATE books_settings SET backfill_from=? WHERE workspace_id=? AND project_id=?', ['2025-01-01', s.workspaceId, project]);

  // Board register: one director, one overdue filing, one verified diligence topic.
  const sc = scope();
  await addItem(sc, { kind: 'director', request_key: randomUUID(), title: 'Workspace Owner', lead: 'Workspace Owner', due: '2027-01-01', note: 'Sole director' });
  await addItem(sc, { kind: 'filing', request_key: randomUUID(), title: 'Annual report', lead: 'Owner', due: '2026-01-15', note: 'State annual report' });
  const diligenceId = await addItem(sc, { kind: 'diligence', request_key: randomUUID(), topic: 'financials', lead: 'Owner', due: '2027-01-01', note: 'Statements gathered' });
  await updateItem(sc, diligenceId, { revision: 1, state: 'verified', note: 'Checked against Books' });

  // Business journey: Sale prep stage, one milestone done, one offer with an
  // open obligation and a cancelled one (seeded through the journey's own save path).
  const save = input => saveJourney(sc, input);
  let revision = (await readJourney(sc)).revision;
  revision = (await save({ revision, action: 'stage', stage: 'ready' })).revision;
  revision = (await save({ revision, action: 'milestone', key: 'financials', status: 'done', note: 'Statements reconciled' })).revision;
  revision = (await save({ revision, action: 'transition', kind: 'offer', title: 'Buyer A', state: 'Proposed',
    due: '2027-06-01', price: '500000', debt: '0', fees: '10000', escrow: '0', note: '0', earnout: '0', conditions: 'Standard terms' })).revision;
  const offerId = revision;
  revision = (await save({ revision, action: 'transition', kind: 'obligation', offerId: String(offerId),
    title: 'Deliver customer list', lead: 'Owner', type: 'Consent', due: '2027-05-01', state: 'Open' })).revision;
  await save({ revision, action: 'transition', kind: 'obligation', offerId: String(offerId),
    title: 'Old consent', lead: 'Owner', type: 'Consent', due: '2027-04-01', state: 'Cancelled', confirmation: 'Buyer withdrew' });
});
after(async () => { await app?.close(); await closePool(); });

test('earnings inputs equal the boardroom earnings bridge read for the same seed', async () => {
  const view = await assembleExitReadiness(scope(), { today: TODAY, booksEnabled: true });
  const period = boardPeriod({}, TODAY);
  const direct = await boardMetrics(scope(), period, true, TODAY);
  const trailing = trailingPeriod(direct.books, period, TODAY);
  assert.equal(trailing.available, true);
  const bridge = await earningsBridge(scope(), trailing, {
    interest: '0', income_tax: '0', depreciation: '0', owner_pay: '0',
    replacement: '0', nonrecurring: '0', gains: '0', support: 'test seed',
  });
  assert.equal(view.earnings.status, 'ready');
  assert.equal(view.earnings.from, bridge.from);
  assert.equal(view.earnings.to, bridge.to);
  assert.equal(view.earnings.net, bridge.net, 'net income is the boardroom bridge figure, read the same way');
  assert.equal(view.earnings.net, '175000', 'fixture accrual net income for the trailing 12 months');
  assert.deepEqual(view.earnings.adjustments, earningsInputs.map(([key, label]) => ({ key, label })));
  assert.equal('ebitda' in view.earnings, false, 'no bridge result is reproduced');
  assert.equal('normalized' in view.earnings, false, 'no bridge result is reproduced');
});

test('register readiness comes from the board register itself', async () => {
  const view = await assembleExitReadiness(scope(), { today: TODAY, booksEnabled: true });
  assert.equal(view.register.source, 'Boardroom · Board register');
  assert.equal(view.register.kinds.director.total, 1);
  assert.equal(view.register.kinds.filing.total, 1);
  assert.equal(view.register.kinds.filing.overdue, 1);
  assert.equal(view.register.overdue, 1);
  assert.equal(view.register.verified, 1);
  const financials = view.register.topics.find(t => t.key === 'financials');
  assert.equal(financials.status, 'verified');
  assert.equal(view.register.topics.filter(t => t.status === 'missing').length, 10);
  const gap = view.gaps.find(g => g.section === 'Diligence');
  assert.ok(gap && /Tax and filings/.test(gap.message), 'missing diligence topics are named as a gap');
});

test('journey stage and open transition obligations render from their own tables', async () => {
  const view = await assembleExitReadiness(scope(), { today: TODAY, booksEnabled: true });
  assert.equal(view.journey.started, true);
  assert.equal(view.journey.current, 'ready');
  assert.equal(view.journey.title, 'Sale prep');
  assert.equal(view.journey.stageDone, 1);
  assert.equal(view.journey.stageTotal, 5);
  assert.equal(view.transition.recorded, 2);
  assert.equal(view.transition.outstanding, 1);
  assert.deepEqual(view.transition.open.map(o => [o.title, o.state, o.type, o.due]),
    [['Deliver customer list', 'Open', 'Consent', '2027-05-01']]);
  assert.equal('deal' in view.journey, false, 'the journey deal calculator output is not reproduced');
});

test('route serves the owner, renders the page, and links its sources', async () => {
  const r = await b.get(url + '?project=' + project + '&format=json');
  assert.equal(r.statusCode, 200, r.body.slice(0, 180));
  assert.equal(r.json().earnings.net, '175000');
  const page = await b.get(url + '?project=' + project);
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['cache-control'], /no-store/);
  assert.match(page.body, /Exit readiness/);
  assert.match(page.body, /Books · Boardroom earnings bridge/);
  assert.match(page.body, /Boardroom · Board register/);
  assert.match(page.body, /Business journey/);
  assert.ok(page.body.includes('/ros/grow/board?project=' + project));
  assert.ok(page.body.includes('/ros/grow/journey?project=' + project));
  assert.doesNotMatch(page.body, /valuation|multiple|is worth/i);
});

test('empty project renders named gaps in every section and no figure dressed as data', async () => {
  const view = await assembleExitReadiness(emptyScope(), { today: TODAY, booksEnabled: true });
  assert.notEqual(view.earnings.status, 'ready');
  assert.equal(view.earnings.net ?? null, null, 'no earnings figure without Books records');
  assert.ok(view.earnings.gap, 'earnings gap is named');
  assert.equal(view.register.total, 0);
  assert.equal(view.journey.started, false);
  assert.equal(view.transition.recorded, 0);
  assert.deepEqual(view.transition.open, []);
  const sections = new Set(view.gaps.map(g => g.section));
  for (const section of ['Earnings inputs', 'Board register', 'Business journey', 'Transition obligations']) {
    assert.ok(sections.has(section), 'gap named for ' + section);
  }
  assert.doesNotMatch(JSON.stringify(view), /valuation|multiple|worth/i);
  const page = await b.get(url + '?project=' + emptyProject);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Gaps/);
  assert.match(page.body, /No board register records/);
  assert.match(page.body, /No business journey started/);
  assert.doesNotMatch(page.body, /valuation|multiple|is worth/i);
});

test('owner-only, workspace/project scoped, and dark with the flag off', async () => {
  assert.equal((await member.get(url + '?project=' + project)).statusCode, 403);
  // A register record on the sibling project must not leak into this view.
  await addItem(emptyScope(), { kind: 'filing', request_key: randomUUID(), title: 'Sibling filing', lead: 'Owner', due: '2027-01-01', note: 'Other business' });
  const view = await assembleExitReadiness(scope(), { today: TODAY, booksEnabled: true });
  assert.equal(view.register.kinds.filing.total, 1, 'only this project’s filing is counted');
  config.exitReadiness = false;
  try {
    assert.equal((await b.get(url + '?project=' + project)).statusCode, 404);
  } finally { config.exitReadiness = true; }
  assert.equal((await b.get(url + '?project=' + project)).statusCode, 200);
});

test('Exit readiness card appears in Grow navigation and the Classic directory only with the flag on', () => {
  const req = {
    auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: s.workspaceId } },
    ros: { access: { grow: 'full', jobs: 'full', money: 'full' }, role: {} },
    apps: new Set(['seo', 'field', 'crm']), packScope: { canMoney: true }, canOpenRelated: () => true,
  };
  const card = strategyCards(req, project).find(c => c.key === 'exit-readiness');
  assert.ok(card, 'exit-readiness card present');
  assert.equal(card.href, '/ros/grow/exit-readiness?project=' + project);
  const dir = ownerDirectory(req, project).find(d => d.id === 'business-exit-readiness');
  assert.ok(dir, 'directory entry present');
  config.exitReadiness = false;
  try {
    assert.equal(strategyCards(req, project).some(c => c.key === 'exit-readiness'), false);
  } finally { config.exitReadiness = true; }
});
