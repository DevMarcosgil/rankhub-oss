// Grow Classic parity — ops set (src/tools/grow-ops.js): all ten Classic twins of the
// ROS Grow ops surfaces register, gate like their ROS routes, render their custom
// views, and the fence page runs on the shared public/fence-math.js module.
// Pure: no DB is touched — gating is proven with a non-owner ctx (denied before any
// service call) and the fence preview is a pure calculation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test_grow_ops';
process.env.NODE_ENV = 'test';

const { TOOLKITS } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const fenceMath = await import('../public/fence-math.js');
const weeklyMetrics = await import('../src/ros/weekly-metrics.js');

const SLUGS = ['scorecard', 'website-health', 'report', 'market', 'licenses', 'hiring', 'fleet', 'production', 'fence', 'learn'];

const ownerCtx = (query = {}, method = 'GET') => ({
  req: { method, query, apps: new Set(['crm', 'field', 'seo']), auth: { kind: 'session', user: { id: 1, role: 'owner' }, workspace: { id: 1 }, internal: false, support: false, impersonator: false }, server: null },
  user: { id: 1, role: 'owner' }, workspace: { id: 1, plan: 'internal', timezone: 'UTC' }, plan: {},
  project: { id: 1, name: 'Acme Roofing' }, projects: [{ id: 1 }], input: {}, log: { error() {} },
});
const staffCtx = (query = {}, method = 'GET') => ({
  req: { method, query, auth: { kind: 'session', user: { id: 2, role: 'staff' }, workspace: { id: 1 }, internal: false, support: false, impersonator: false }, server: null },
  user: { id: 2, role: 'staff' }, workspace: { id: 1, plan: 'internal', timezone: 'UTC' }, plan: {},
  project: { id: 1, name: 'Acme Roofing' }, projects: [{ id: 1 }], input: {}, log: { error() {} },
});

test('ia: the grow toolkit carries all ten ops slugs', () => {
  const tk = TOOLKITS.find((t) => t.key === 'grow');
  assert.ok(tk, 'grow toolkit present');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  for (const slug of SLUGS) assert.ok(slugs.includes(slug), `grow/${slug} in ia`);
});

test('handlers: all ten ops tools register', () => {
  for (const slug of SLUGS) assert.ok(getTool(`grow/${slug}`), `handler registered for grow/${slug}`);
});

test('gating: owner-only surfaces deny a non-owner before any service call', async () => {
  for (const slug of ['scorecard', 'website-health', 'report', 'market', 'licenses', 'hiring', 'fleet', 'production', 'fence']) {
    const vm = await getTool(`grow/${slug}`).handler(staffCtx());
    assert.equal(vm.statusCode, 403, `${slug} answers 403`);
    assert.match(vm.message || '', /owner/i, `${slug} says owner`);
  }
});

test('gating: learn denies support / impersonator sessions like the ROS guard', async () => {
  const ctx = staffCtx();
  ctx.req.auth.support = true;
  const vm = await getTool('grow/learn').handler(ctx);
  assert.equal(vm.statusCode, 403);
});

test('gating: no project answers the empty state', async () => {
  const ctx = ownerCtx(); ctx.project = null;
  const vm = await getTool('grow/fence').handler(ctx);
  assert.equal(vm.state, 'empty');
});

test('fence math: the shared module computes panels, posts and costs in cents', () => {
  const r = fenceMath.computeFence({ unit: 'ft', panelWidth: 8, wastePct: 10, runs: [{ label: 'Back', length: 40, gateWidth: 4, gateOffset: 10 }], prices: { panelCents: 5000, postCents: 2500, gateCents: 30000, laborCents: 1200 } });
  assert.equal(r.totals.grossLength, 40);
  assert.equal(r.totals.gateLength, 4);
  assert.equal(r.totals.gates, 1);
  assert.ok(r.totals.panels >= 5);
  assert.ok(Number.isInteger(r.costs.totalCents) && r.costs.totalCents > 0);
  const form = fenceMath.readFenceForm({ count: '1', unit: 'ft', panelWidth: '8', wastePct: '10', label_0: 'Back', length_0: '40', gateWidth_0: '4', gateOffset_0: '10', panel: '50', post: '25', gate: '300', labor: '12' });
  assert.equal(form.totals.grossLength, 40);
  assert.equal(form.costs.totalCents, r.costs.totalCents);
});

test('fence handler: a POST preview runs the shared math with no DB', async () => {
  const vm = await getTool('grow/fence').handler(ownerCtx({ action: 'preview', count: '1', unit: 'ft', panelWidth: '8', wastePct: '10', label_0: 'Back', length_0: '40', gateWidth_0: '', gateOffset_0: '' }, 'POST'));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.view, 'grow-fence');
  assert.equal(vm.extra.result.totals.grossLength, 40);
  assert.equal(vm.extra.result.totals.panels, 5);
});

// ------------------------------------------------------------- views
const viewBase = { project: { id: 1 }, query: {}, asset: (s) => s, tool: { title: 'Grow', slug: 'x', inputs: [] }, toolPath: () => '/grow/x', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
const render = (file, vm) => ejs.renderFile(path.resolve(`views/tools/${file}`), { ...viewBase, vm }, { views: [path.resolve('views')] });

test('scorecard view: metric, goal form and missed-target form render', async () => {
  const item = { key: 'booked', label: 'Won deal value', unit: 'usd', version: 3, hits: 4, misses: 1, streak: 0, current: { week: '2026-12-14', actual: 500000, goal: null, result: 'unset' }, cells: [{ week: '2026-12-07', actual: 400000, goal: { owner: 'Marcos', direction: 'at_least', threshold: 450000 }, result: 'miss', action: null }], history: [], actions: [] };
  const data = { project: 'Acme Roofing', today: '2026-12-20', summary: { hits: 1, misses: 1, missing: 0, unset: 1, configured: 1, overdue: 0 }, metrics: [item], actions: [], attention: [], review: { week: '2026-12-07', fingerprint: 'abc', saved: null, archive: [] } };
  const cell = item.cells[0];
  const html = await render('grow-scorecard.ejs', { state: 'ok', extra: { data, item, cell, describe: weeklyMetrics.describe, decimal: weeklyMetrics.decimal, results: weeklyMetrics.results, directions: weeklyMetrics.directions, units: weeklyMetrics.units, eventText: () => 'event' } });
  assert.match(html, /Weekly Scorecard/);
  assert.match(html, /Won deal value/);
  assert.match(html, /name="action" value="goal"/);
  assert.match(html, /name="action" value="followup"/);
});

test('website-health view: check row and fix form render', async () => {
  const check = { id: 'title', label: 'Page titles', status: 'urgent', detail: 'Missing title', source: 'Crawl', observedAt: '2026-12-19', action: 'Add a title', task: null };
  const html = await render('grow-website-health.ejs', { state: 'ok', extra: { report: { asOf: '2026-12-20', summary: { urgent: 1, review: 0, unknown: 0, pass: 0, open: 0, overdue: 0 } }, sites: [{ key: 'abc', label: 'acmeroofing.example', checks: [check] }], filter: 'all', filters: { all: 'All checks' } } });
  assert.match(html, /Website Health/);
  assert.match(html, /Page titles/);
  assert.match(html, /name="action" value="queue"/);
});

test('licenses view: register row, add form and export links render', async () => {
  const item = { id: 5, state: 'KY', title: 'Roofing license', level: 'state', authority: 'KY Office', status: 'active', expires: '2027-03-01', days: 30, remindOn: '2027-01-30', alert: 'upcoming', archived: false, revision: 2, type: 'license', cadence: 'annual', evidence: 'LIC-1', notes: '', responsible: 'Owner', source: '', checked: null, recordedOn: null, nextDue: null };
  const html = await render('grow-licenses.ejs', { state: 'ok', extra: { data: { today: '2026-12-20', items: [item], summary: { total: 1, attention: 0, soon: 0, undated: 0, research: 0 }, history: [] }, states: [{ code: 'KY', name: 'Kentucky' }], levels: { state: 'State' }, statuses: { active: 'Active' }, types: { license: 'License' }, cycles: { annual: 'Annual', none: 'One time' } } });
  assert.match(html, /Licenses &amp; Permits/);
  assert.match(html, /Roofing license/);
  assert.match(html, /name="action" value="add"/);
  assert.match(html, /calendar\.ics/);
  assert.match(html, /register\.csv/);
});

test('hiring view: forecast form and option comparison render', async () => {
  const html = await render('grow-hiring.ejs', { state: 'ok', extra: { view: { live: { date: '2026-12-20', months: [{ month: '2027-01' }], active: 3, completed: 9 }, recent: [], plan: null, workforce: null, coverage: null, training: null }, values: { role_name: 'Roofer', jobs: '2', hours: '40' }, sections: [{ title: 'Work to cover', help: 'help', fields: [['jobs', 'Additional jobs won each month', 0, 10000]] }], choices: { defer: 'Keep the current team', hire: 'Hire employees' }, requestId: 'req-1', editing: true } });
  assert.match(html, /Hiring Forecast/);
  assert.match(html, /name="action" value="forecast"/);
  assert.match(html, /Additional jobs/);
});

test('fence view: run form and totals render', async () => {
  const result = fenceMath.readFenceForm({ count: '1', unit: 'ft', panelWidth: '8', wastePct: '10', label_0: 'Back', length_0: '40', gateWidth_0: '', gateOffset_0: '' });
  const html = await render('grow-fence.ejs', { state: 'ok', extra: { fields: { count: '1', unit: 'ft', panelWidth: '8', wastePct: '10', label_0: 'Back', length_0: '40' }, result, maxRuns: 24, priceNames: fenceMath.priceNames, formatCents: fenceMath.formatCents, sketches: fenceMath.fenceSketch(result) } });
  assert.match(html, /Fence Estimator/);
  assert.match(html, /name="action" value="preview"/);
  assert.match(html, /Panels/);
});

test('learn view: courses and progress render', async () => {
  const html = await render('grow-learn.ejs', { state: 'ok', extra: { courses: [{ id: 'runway', title: 'Cash Runway' }], progress: [{ track: 'runway', mastered: 2, total: 5, sessions: 1, complete: false, playing: false }], lessons: { runway: [{ id: 'l1', title: 'Lesson one' }] }, course: null, mine: null, team: [], tab: 'games', owner: true, paths: {}, route: null, comingSoon: [] } });
  assert.match(html, /Learn/);
  assert.match(html, /Cash Runway/);
});
