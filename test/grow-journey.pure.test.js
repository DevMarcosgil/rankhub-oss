// Grow Classic parity — Business Journey (grow/journey): the Classic twin of
// /ros/grow/journey. Registration + IA, the direct-owner gate (no DB touched
// when the gate fails), the pure service surface it reuses (stages / summary /
// transition sections from src/ros/business-journey.js + business-transition.js),
// and both Classic views rendered with a fake view model (no DB reachable in
// this pure test — handler behaviour against the live service is covered by
// the gate tests plus the service's own ROS coverage).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import path from 'node:path';

process.env.DATABASE_URL = 'mysql://invalid:invalid@127.0.0.1:1/none';
process.env.NODE_ENV = 'test';

const { TOOLKITS } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const journey = await import('../src/ros/business-journey.js');
const transition = await import('../src/ros/business-transition.js');

const ownerAuth = { kind: 'session', user: { id: 7, role: 'owner' }, workspace: { id: 3 } };
const memberAuth = { kind: 'session', user: { id: 8, role: 'member' }, workspace: { id: 3 } };
const ctxFor = (auth, query = {}, method = 'GET', extraReq = {}) => ({
  req: { method, query, auth, apps: new Set(['field', 'crm', 'books', 'seo']), ...extraReq },
  user: auth.user, workspace: { id: 3, plan: 'internal' }, plan: {},
  project: { id: 11, name: 'Acme Roofing' }, projects: [{ id: 11 }], input: {}, log: { error() {} },
});

// ------------------------------------------------------------- registration + IA
test('ia: grow toolkit carries the journey tool and the handler is registered', () => {
  const tk = TOOLKITS.find((t) => t.key === 'grow');
  assert.ok(tk, 'grow toolkit present');
  const slugs = tk.sections.flatMap((s) => s.tools.map((t) => t.slug));
  assert.ok(slugs.includes('journey'), 'journey slug in the grow toolkit');
  assert.ok(getTool('grow/journey'), 'handler registered for grow/journey');
});

test('service reuse: 7 stages and 34 milestones come from business-journey.js', () => {
  assert.equal(journey.stages.length, 7);
  assert.deepEqual(journey.stages.map((s) => s.key), ['solo', 'hire', 'team', 'scale', 'ready', 'deal', 'sold']);
  assert.deepEqual(journey.stages.map((s) => s.title), ['Solo', 'First hire', 'Team', 'Scale', 'Sale prep', 'Sale', 'Sold']);
  const total = journey.stages.reduce((n, s) => n + s.items.length, 0);
  assert.equal(total, 34, '34 milestones across the 7 stages');
});

test('service reuse: transition sections are the sale-transition work tabs', () => {
  assert.deepEqual(Object.keys(transition.sections), ['ramp', 'duty', 'drill', 'plan', 'document', 'offer', 'obligation']);
  assert.equal(transition.sections.offer.title, 'Offers');
  assert.equal(transition.sections.obligation.title, 'Handover');
});

test('service reuse: summary() shapes the readiness download without names or notes', () => {
  const view = {
    current: 'solo',
    stages: journey.stages.map((s) => ({ ...s, done: 1, total: s.items.length, items: s.items.map((m) => ({ ...m, status: 'open', note: 'secret note' })) })),
    procedures: [{ id: 1 }, { id: 2 }],
    evidence: { customers: 4, jobs: 9, invoices: [] },
  };
  const out = journey.summary(view);
  assert.equal(out.current, 'solo');
  assert.match(out.basis, /No valuation/);
  assert.equal(out.stages.length, 7);
  assert.equal(out.stages[0].milestones.length, 5);
  assert.equal(out.procedures, 2);
  assert.equal(out.records.customers, 4);
  assert.ok(!JSON.stringify(out).includes('secret note'), 'summary excludes milestone notes');
});

// ------------------------------------------------------------- gate (fails before any DB read)
test('gate: a signed-in non-owner gets an honest 403, never data', async () => {
  const vm = await getTool('grow/journey').handler(ctxFor(memberAuth));
  assert.equal(vm.state, 'error');
  assert.equal(vm.statusCode, 403);
  assert.match(vm.message, /owner/i);
});

test('gate: an API-key login is not the direct owner', async () => {
  const keyAuth = { kind: 'api-key', user: { id: 7, role: 'owner' }, workspace: { id: 3 } };
  const vm = await getTool('grow/journey').handler(ctxFor(keyAuth));
  assert.equal(vm.statusCode, 403);
});

test('gate: missing field or crm app fails like the ROS route', async () => {
  const ctx = ctxFor(ownerAuth);
  ctx.req.apps = new Set(['seo', 'books']);
  const vm = await getTool('grow/journey').handler(ctx);
  assert.equal(vm.statusCode, 403);
});

test('gate: a ROS seat without full grow access or with cost data off fails', async () => {
  const a = ctxFor(ownerAuth, {}, 'GET', { ros: { access: { grow: 'view' }, role: {} } });
  assert.equal((await getTool('grow/journey').handler(a)).statusCode, 403);
  const b = ctxFor(ownerAuth, {}, 'GET', { ros: { access: { grow: 'full' }, role: { costData: false } } });
  assert.equal((await getTool('grow/journey').handler(b)).statusCode, 403);
});

test('no project: the honest empty state', async () => {
  const ctx = ctxFor(ownerAuth);
  ctx.project = null;
  const vm = await getTool('grow/journey').handler(ctx);
  assert.equal(vm.state, 'empty');
});

// ------------------------------------------------------------- views (fake vm, no DB)
const progress = journey.stages.map((s, si) => ({
  ...s,
  done: si === 0 ? 2 : 0,
  total: s.items.length,
  items: s.items.map((m, mi) => ({ ...m, status: si === 0 && mi === 0 ? 'done' : 'open', note: '', due: '', assignee: null, overdue: false })),
}));
const fakeTransition = {
  ramp: [], duty: [], drill: [], plan: [], document: [], offer: [], obligation: [],
  actions: [], today: '2026-12-20',
  readiness: [{ key: 'ownership', title: 'Ownership and authority', prompt: 'Formation records.', count: 0, checked: false }],
  verified: 0, total: 0, covered: 0, outstanding: 0,
};
const fakeView = {
  project: 'Acme Roofing', revision: 3, current: 'solo', stages: progress,
  history: [{ revision: 3, action_key: 'milestone', detail: 'Define your offer · done', at: new Date('2026-12-19T10:00:00Z') }],
  transition: fakeTransition, hire: { payroll: 300000, overhead: 50000, contribution: 100000, jobsNeeded: 4 },
  deal: { offer: 50000000, fees: 1000000, debt: 5000000, holdback: 2000000, closingCents: 42000000 },
  procedures: [{ id: 5, version: 2, title: 'Roof inspection', responsible: 'Crew lead', steps: 'Arrive, inspect, photograph.', at: new Date(), previous: [{ version: 1, title: 'Roof inspection', responsible: 'Owner', steps: 'Inspect.' }] }],
  urgent: [], next: { ...progress[0].items[1], stage: 'solo' },
  team: [{ id: 7, name: 'Workspace Owner' }],
  evidence: { customers: 12, jobs: 30, photographed: 20, signedJobs: 15, paidJobs: 14, completeFiles: 10, invoices: [{ currency: 'USD', paidCents: 1234500, openCents: 200700, largestShare: 35.8 }] },
};
const viewBase = {
  project: { id: 11, name: 'Acme Roofing' }, query: {}, asset: (s) => s,
  tool: { title: 'Business Journey', slug: 'journey', inputs: ['project'] }, toolPath: () => '/grow/journey',
  toolkit: { key: 'grow', title: 'Grow' }, input: {}, icon: () => '', tr: (s) => s,
  auth: ownerAuth, fmt: (n) => String(n), fmtLocal: (s) => String(s), plainPrices: (s) => s,
};
const extra = {
  view: fakeView, selected: 'solo', work: '', sections: transition.sections, focus: '',
  projectId: 11, books: true, error: '', saved: false, draft: {}, prefill: {},
  summary: journey.summary(fakeView),
};

test('journey view: stage rail, milestones, calculators, procedures, evidence, history and summary render', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-journey.ejs'),
    { ...viewBase, vm: { state: 'ok', source: { name: 'RankHub database' }, extra } },
    { views: [path.resolve('views')] });
  for (const stage of ['Solo', 'First hire', 'Team', 'Scale', 'Sale prep', 'Sale', 'Sold']) assert.match(html, new RegExp(stage), `stage rail shows ${stage}`);
  assert.match(html, /Define your offer/, 'first milestone');
  const soldHtml = await ejs.renderFile(path.resolve('views/tools/grow-journey.ejs'),
    { ...viewBase, vm: { state: 'ok', source: { name: 'RankHub database' }, extra: { ...extra, selected: 'sold' } } },
    { views: [path.resolve('views')] });
  assert.match(soldHtml, /Confirm handover/, 'last-stage milestone renders on the Sold stage');
  assert.match(soldHtml, /name="confirm"/, 'Sold stage form carries the SOLD confirm field');
  assert.match(html, /name="action" value="milestone"/, 'milestone save form');
  assert.match(html, /name="action" value="stage"/, 'stage form renders for a previewed stage or current marker');
  assert.match(html, /Can I cover a hire\?/, 'hire calculator');
  assert.match(html, /4 extra jobs per month/, 'hire calculator result from the service');
  assert.match(html, /name="action" value="hire"/, 'hire calculator form');
  assert.match(html, /Cash at closing/, 'deal calculator');
  assert.match(html, /name="action" value="deal"/, 'deal calculator form');
  assert.match(html, /Operating procedures/, 'procedures library');
  assert.match(html, /Roof inspection/, 'saved procedure');
  assert.match(html, /name="action" value="procedure"/, 'procedure form');
  assert.match(html, /Business snapshot/, 'evidence panel');
  assert.match(html, /Active customers/, 'evidence counts');
  assert.match(html, /Readiness summary/, 'summary panel');
  assert.match(html, /format=json/, 'summary download goes through the tool page format=json path');
  assert.match(html, /Recent changes/, 'change history');
  assert.match(html, /Define your offer · done/, 'history detail');
  assert.match(html, /First hires/, 'transition nav lists the work tabs');
  assert.match(html, /Handover/, 'transition nav lists Handover');
  assert.match(html, /Type SOLD to confirm|SOLD/, 'sold gating copy present somewhere on the page');
});

test('transition view: the work-tab form renders the section fields and the revision lock', async () => {
  const html = await ejs.renderFile(path.resolve('views/tools/grow-journey-transition.ejs'),
    { ...viewBase, vm: { state: 'ok', source: { name: 'RankHub database' }, extra: { ...extra, work: 'ramp' } } },
    { views: [path.resolve('views')] });
  assert.match(html, /First hires/, 'section title');
  assert.match(html, /name="action" value="transition"/, 'transition save form');
  assert.match(html, /name="kind" value="ramp"/, 'kind hidden field');
  assert.match(html, /name="revision" value="3"/, 'revision lock field');
  assert.match(html, /Role or position/, 'ramp field label');
  assert.match(html, /Monthly pay, benefits and payroll taxes/, 'money field label');
  assert.match(html, /Journey/, 'link back to the journey page');
});
