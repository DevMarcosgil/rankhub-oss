// Grow Classic parity — Board batch (pure): the four Classic twins of the ROS Grow
// surfaces /ros/grow/board, /ros/grow/campaigns, /ros/grow/strategy and
// /ros/grow/market-review register under grow/*, reuse the ROS service layer, keep
// the ROS gates, and their views render real rows. No DB: handler tests stop at the
// gates (which answer before any query); DB-backed reads/writes live in the ROS
// suites (test/ros.grow-strategy.db.test.js covers the shared stores).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://invalid:invalid@127.0.0.1:1/none';
process.env.NODE_ENV = 'test';

const { TOOLKITS } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { strategyCatalog, paths } = await import('../src/ros/strategy-catalog.js');
const { tactics } = await import('../src/ros/campaign-engine.js');
const { topics } = await import('../src/ros/ros-boardroom-register.js');

const SLUGS = ['board', 'campaigns', 'strategy', 'market-review'];

const ctxFor = (query = {}, { method = 'GET', role = 'owner', kind = 'session' } = {}) => ({
  req: { method, query, body: {}, auth: { kind, user: { id: 1, role }, workspace: { id: 1 } }, server: null },
  user: { id: 1, role }, workspace: { id: 1, plan: 'internal' }, plan: {},
  project: { id: 1, name: 'Acme Roofing' }, projects: [{ id: 1 }], input: {}, log: { error() {} },
});

// ------------------------------------------------------------- IA + registration
test('ia: the grow toolkit carries board, campaigns, strategy and market-review', () => {
  const tk = TOOLKITS.find((t) => t.key === 'grow');
  assert.ok(tk, 'grow toolkit present');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  for (const slug of SLUGS) assert.ok(slugs.includes(slug), `grow/${slug} in the IA`);
});

test('handlers: all four grow pages register a Classic handler', () => {
  for (const slug of SLUGS) assert.ok(getTool(`grow/${slug}`), `handler registered for grow/${slug}`);
});

// ------------------------------------------------------------- gates (answer before any DB read)
test('board gate: a non-owner session is refused before any read', async () => {
  const vm = await getTool('grow/board').handler(ctxFor({}, { role: 'member' }));
  assert.equal(vm.statusCode, 403);
  assert.match(vm.message, /owner/i);
});

test('board gate: an API-key auth is not a direct owner', async () => {
  const vm = await getTool('grow/board').handler(ctxFor({}, { kind: 'api-key' }));
  assert.equal(vm.statusCode, 403);
});

test('campaigns gate: a member without the admin grant is refused', async () => {
  const vm = await getTool('grow/campaigns').handler(ctxFor({}, { role: 'member' }));
  assert.equal(vm.statusCode, 403);
});

test('strategy gate: a member without the admin grant is refused', async () => {
  const vm = await getTool('grow/strategy').handler(ctxFor({}, { role: 'viewer' }));
  assert.equal(vm.statusCode, 403);
});

test('market-review gate: a member without the admin grant is refused', async () => {
  const vm = await getTool('grow/market-review').handler(ctxFor({}, { role: 'member' }));
  assert.equal(vm.statusCode, 403);
});

test('no project: every grow page answers the honest empty state', async () => {
  for (const slug of SLUGS) {
    const ctx = ctxFor();
    ctx.project = null;
    const vm = await getTool(`grow/${slug}`).handler(ctx);
    assert.equal(vm.state, 'empty', `grow/${slug} without a project`);
  }
});

// ------------------------------------------------------------- views
const viewBase = { project: { id: 1 }, query: {}, asset: (s) => s, tool: { title: 'Grow', slug: 'board', inputs: [] }, toolPath: () => '/grow/board', toolkit: { key: 'grow' }, input: {}, icon: () => '', tr: (s) => s, auth: { user: { role: 'owner' } } };
const render = (file, vm) => ejs.renderFile(path.resolve(`views/tools/${file}`), { ...viewBase, vm }, { views: [path.resolve('views')] });

test('board view: register rows, add + update forms and the calendar export render', async () => {
  const item = { id: 7, kind: 'filing', topic: null, title: 'Annual report', lead: 'Marcos', state: 'due', revision: 2, repeat_cycle: 'annually', due: '2027-01-15', choices: ['filed', 'cancelled'], pending: true, late: false, soon: true, history: [{ actor_id: 1, state: 'due', lead: 'Marcos', due: '2027-01-15', note: 'Confirmed deadline with the state.', created_at: '2026-12-01T00:00:00Z' }] };
  const view = {
    period: { from: '2026-12-01', to: '2026-12-20', basis: 'default', compare: 'prior_period', prior: { from: '2026-11-11', to: '2026-11-30' } },
    today: '2026-12-20', books: { status: 'setup' }, sales: { current: { billed: '0', invoices: 0, customers: 0, excluded: 0, average: null, authored: 0, attributed: 0, ownerShare: null, topFiveShare: null, leading: [] }, prior: { billed: '0', invoices: 0, excluded: 0 } },
    receivables: { open: '0', overdue: '0', aged: '0', undated: '0' }, months: [],
    questions: ['Confirm the reporting period is fully covered before relying on earnings.'],
    trailing: { from: '2025-12-21', to: '2026-12-20', available: false }, bridge: null,
    items: [item], readiness: { topics, verified: 0 }, overdue: 0, soon: 1,
  };
  const html = await render('grow-board.ejs', { state: 'ok', extra: { view, earningsInputs: [['interest', 'Interest expense']], newKey: () => '123e4567-e89b-42d3-a456-426614174000' } });
  assert.match(html, /Annual report/, 'register row');
  assert.match(html, /name="action" value="add-item"/, 'add form');
  assert.match(html, /name="action" value="update-item"/, 'update form');
  assert.match(html, /name="request_key" value="123e4567-e89b-42d3-a456-426614174000"/, 'idempotency key');
  assert.match(html, /\/ros\/grow\/board\/calendar\.ics\?project=1/, 'calendar export links to the ROS route');
  assert.match(html, /Ownership and authority/, 'diligence topics render');
});

test('campaigns view: start form, current campaign metrics and the round form render', async () => {
  const plan = { tactic: 'search', owner: 'Marcos', objective: 'Test Richmond search', stop: 'Response times slip', weeks: 4, goal: 10, wins: 3, cap: 50000, hours: 1000, margin: 20000 };
  const totals = { leads: 5, qualified: 3, won: 1, hours: 200, spent: 10000, revenue: 30000, costs: 5000, contribution: 15000, remaining: 40000, timeLeft: 800, breakEven: 3, cac: 10000, perHour: 7500, closePct: 33, perQualified: 3333 };
  const current = { id: 3, area: 2, market: 'Richmond', started: '2026-12-07', state: 'active', revision: 1, plan, rounds: [{ day: '2026-12-14', decision: 'continue', lesson: 'Calls up', leads: 5, qualified: 3, won: 1, hours: 200, spent: 10000, revenue: 30000, costs: 5000 }], totals, success: false, constrained: false, step: ['Refine the experiment', 'Repeat the strongest channel.'], nextDay: '2026-12-21', overdue: false };
  const book = { campaigns: [current], progress: { badges: [['Scout', true, 'Choose a market.']], stage: 1, markets: 0, title: 'Scout', next: 'Review the first result.' } };
  const html = await render('grow-campaigns.ejs', { state: 'ok', extra: { book, vertical: 'services', tactics: tactics.services, areas: [{ id: 2, name: 'Richmond' }], current, decisions: [], error: '' } });
  assert.match(html, /Test Richmond search/, 'current campaign objective');
  assert.match(html, /name="action" value="record"/, 'round form');
  assert.match(html, /name="action" value="start"/, 'start form is present in the campaign list section');
  assert.match(html, /Calls up/, 'recorded round renders');
  assert.match(html, /Local search/, 'tactic label renders');
});

test('strategy view: tracks, the queue form and an active move review render', async () => {
  const tracks = strategyCatalog('services');
  const track = tracks.find((t) => t.aim === 'growth');
  const selected = track.plays[0];
  const move = { id: 5, play: selected.id, title: selected.title, market: 'Business-wide', area: null, cash: 10000, hours: 500, objective: { owner: 'Marcos', note: 'Try it', baseline: 100, target: 200, metric: selected.metric, whole: false, direction: 'up', role: track.role }, result: null, earned: false, due: '2026-12-27', finished: null, overdue: false };
  const view = { vertical: 'services', season: 1, revision: 1, started: '2026-12-14', aim: 'growth', tracks, earned: [], available: [selected.id], active: [move], victories: [], cash: 50000, hours: 2000, cashLeft: 40000, hoursLeft: 1500, closed: [] };
  const html = await render('grow-strategy.ejs', { state: 'ok', extra: { view, vertical: 'services', track, selected, areas: [], past: [], history: [], paths, error: '' } });
  assert.match(html, /Strategy Turns/, 'page heading');
  assert.match(html, /name="action" value="queue"/, 'queue form');
  assert.match(html, /name="action" value="allocate"/, 'limits form');
  assert.match(html, /name="action" value="resolve"/, 'review form for the active move');
  assert.match(html, new RegExp(selected.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'selected play title');
});

test('market-review view: outcome figures, campaign rows and owner plays render', async () => {
  const totals = { leads: 5, qualified: 3, won: 1, hours: 200, spent: 10000, revenue: 30000, costs: 5000, rounds: 1, contribution: 15000, perHour: 7500, cac: 10000 };
  const report = {
    vertical: 'services', month: '2026-12', previousMonth: '2026-11', today: '2026-12-20', partial: true,
    outcomes: { current: totals, previous: null, rows: [{ id: 3, label: 'Local search', monthly: totals, cap: 50000, remaining: 40000, hoursRemaining: 800, constrained: false, success: false, margin: 20000, breakEven: 3, required: 0, gap: 2, qualifiedGap: 7, action: 'Refine the experiment.', state: 'active', overdue: false }], total: 1, constrained: 0, successful: 0, overdue: 0 },
    market: null, companies: null,
    plays: [{ role: 'Owner', task: 'Close the largest gap to goal before expanding.', check: 'Record a continue, change or stop decision at the next review.' }],
  };
  const html = await render('grow-market-review.ejs', { state: 'ok', extra: { report, licensed: null } });
  assert.match(html, /Monthly Market Review/, 'page heading');
  assert.match(html, /2026-12/, 'month renders');
  assert.match(html, /Local search/, 'campaign row');
  assert.match(html, /Close the largest gap/, 'owner play renders');
  assert.match(html, /\$150\.00/, 'contribution in dollars');
});
