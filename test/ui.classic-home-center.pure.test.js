// Classic Home business center (2026-12-20, owner-approved redesign of the
// Classic /overview home, CLASSIC_HOME_CENTER flag): pure view-model tests.
// The Classic builder reshapes the ROS home-center model (src/ros/home-center.js)
// for desk work — it must never invent a figure: money/pipeline/attention come
// from the shared model verbatim, bank lines come from the Classic Today cards,
// and only hrefs are adapted to Classic surfaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClassicHomeModel, buildDirectoryGroups, classicHomeCenterEnabled, CLASSIC_QUICK_OPEN } from '../src/ui/classic-home.js';
import { buildHomeCenterModel } from '../src/ros/home-center.js';

const homeCenter = buildHomeCenterModel({
  project: { id: 2, name: 'Acme Roofing' },
  dateLabel: 'Sunday, Dec 20',
  openJobs: 78,
  money: {
    weekInCents: 0, weekInNote: 'Nothing in yet this week',
    owedCents: 200700, owedCount: 2, owedOldestDays: 90,
    draftsCents: 22596939, draftsCount: 53,
  },
  pipeline: {
    needsBid: 55, bidSubmitted: 20, bidsOutCents: 2481000, sold: 1, scheduled: 0, inProgress: 0,
    aging: { code: '26-121-Roy', days: 56, jobId: 354 },
  },
  approvals: {
    count: 6,
    top: { id: 242, title: 'Books reclass journal' },
    items: [
      { id: 242, title: 'Books reclass journal', expiresAt: '2026-12-21 02:39:00' },
      { id: 211, title: 'Delete job 26-234-Elder', expiresAt: null },
    ],
  },
  attention: [
    { tone: 'amber', title: 'Estimate #11 unsent — 71 days', sub: '$2,450 priced, not sent', actionLabel: 'Review', href: '/field/estimates', kind: 'estimate', docId: 11, jobId: 90 },
    { tone: 'red', title: '26-121-Roy — 56 days in Needs Bid', sub: 'Still no price', actionLabel: 'Open', href: '/field/job?project=2&job=354', kind: null, docId: null, jobId: 354 },
  ],
  nextMove: { title: 'Reply to the Pools Tech Construction lead', sub: 'Overdue · was due 2026-12-20', href: '/ros/tasks', cta: 'Open tasks' },
});

const today = {
  day: '2026-12-20', date: 'Sunday, December 20',
  cards: [
    { key: 'tasks', label: 'My tasks due', value: 29, late: 29, href: '/crm/tasks?project=2&mine=1' },
    { key: 'bank', label: 'Bank lines to review', value: 1830, late: 0, href: '/books/bank-review?project=2' },
  ],
  links: [],
};

const input = {
  homeCenter,
  today,
  todayCenter: { dueTasks: [{ id: 5, title: 'Reply to the Pools Tech Construction lead', dueLabel: 'Overdue · due Dec 19', href: '/ros/tasks' }], calls: { count: 1, items: [{ id: 9, label: '(859) 520-9065', sub: 'Dec 18, 11:03 AM · not identified yet', tel: '+18595209065' }] } },
  portfolio: [
    { id: 2, name: 'Acme Roofing', domain: 'acmeroofing.example', health: 93.9, last_rank: '2026-12-20 00:39:00', open_actions: 1 },
    { id: 6, name: 'Acme Property Services', domain: 'acmefacilities.example', health: null, last_rank: null, open_actions: 0 },
  ],
  actions: [{ id: 7, project_id: 2, project_name: 'Acme Roofing', title: 'Fix the WordPress connection', priority: 'high' }],
  suggestions: [{ rule_id: 'img-alt', severity: 'warning', affected: 12, source_url: 'https://example.com/' }],
  aside: { sources: [{ text: 'Website health: the latest completed site audit (RankHub crawler).', href: '/seo/site-audit' }] },
  project: { id: 2, name: 'Acme Roofing' },
};

test('flag: CLASSIC_HOME_CENTER only when env is exactly 1', () => {
  assert.equal(classicHomeCenterEnabled({ CLASSIC_HOME_CENTER: '1' }), true);
  assert.equal(classicHomeCenterEnabled({ CLASSIC_HOME_CENTER: '0' }), false);
  assert.equal(classicHomeCenterEnabled({}), false);
});

test('pulse and hero come from the shared home-center model, hero href adapted to Classic tasks', () => {
  const m = buildClassicHomeModel(input);
  assert.match(m.pulse, /78 open jobs/);
  assert.match(m.pulse, /\$2,007 to collect/);
  assert.match(m.pulse, /6 decisions waiting on you/);
  assert.equal(m.hero.title, 'Reply to the Pools Tech Construction lead');
  assert.equal(m.hero.href, '/crm/tasks?project=2&mine=1');
  assert.equal(m.hero.cta, 'Open tasks');
});

test('money strip: shared figures verbatim plus the bank-lines cell from Classic Today', () => {
  const m = buildClassicHomeModel(input);
  assert.equal(m.money.weekIn.display, '$0');
  assert.equal(m.money.owed.display, '$2,007');
  assert.equal(m.money.owed.note, '2 open · oldest 90d');
  assert.equal(m.money.drafts.display, '$225,969.39');
  assert.equal(m.money.bank.display, '1,830');
  assert.equal(m.money.bank.href, '/books/bank-review?project=2');
  const noToday = buildClassicHomeModel({ ...input, today: null });
  assert.equal(noToday.money.bank.display, '—');
});

test('pipeline strip carries sold and the aging cell links straight to the job (1 click)', () => {
  const m = buildClassicHomeModel(input);
  assert.equal(m.pipeline.needsBid, 55);
  assert.equal(m.pipeline.bidSubmitted, 20);
  assert.equal(m.pipeline.bidsOut.display, '$24,810');
  assert.equal(m.pipeline.sold, 1);
  assert.equal(m.pipeline.aging.code, '26-121-Roy');
  assert.equal(m.pipeline.aging.href, '/field/job?project=2&job=354');
});

test('waiting panel: approval items with expiry, then the open actions merged in', () => {
  const m = buildClassicHomeModel(input);
  assert.equal(m.waiting.count, 6);
  assert.equal(m.waiting.href, '/harness/approvals?project=2', 'waiting href must carry the project — the bare path 404s for the owner');
  assert.equal(m.waiting.items.length, 2);
  assert.equal(m.waiting.items[0].id, 242);
  assert.ok(m.waiting.items[0].expiresLabel, 'expiry is labelled when present');
  assert.equal(m.waiting.items[1].expiresLabel, '');
  assert.equal(m.waiting.actionRows.length, 1);
  assert.equal(m.waiting.actionRows[0].title, 'Fix the WordPress connection');
  assert.equal(m.waiting.actionRows[0].href, '/actions?project=2');
  const none = buildClassicHomeModel({ ...input, homeCenter: buildHomeCenterModel({ project: input.project, approvals: { count: 0, top: null, items: [] } }), actions: [] });
  assert.equal(none.waiting, null);
});

test('attention rows keep the shared order; estimate rows deep-link to the doc editor (1 click)', () => {
  const m = buildClassicHomeModel(input);
  assert.equal(m.attention.length, 2);
  assert.equal(m.attention[0].href, '/field/payments?project=2&tab=estimates&doc=11');
  assert.equal(m.attention[1].href, '/field/job?project=2&job=354');
});

test('today rail: tasks due from Classic Today, top task and calls from the today center', () => {
  const m = buildClassicHomeModel(input);
  assert.equal(m.todayRail.tasksDue.value, 29);
  assert.equal(m.todayRail.tasksDue.late, 29);
  assert.equal(m.todayRail.topTask, 'Reply to the Pools Tech Construction lead');
  assert.equal(m.todayRail.scheduledJobs, 0);
  assert.equal(m.todayRail.calls.count, 1);
});

test('seo strip is one line from the top finding; businesses condensed; sources pass through', () => {
  const m = buildClassicHomeModel(input);
  assert.match(m.seoStrip.text, /img-alt/);
  assert.match(m.seoStrip.text, /12/);
  assert.equal(m.seoStrip.href, '/seo/site-audit?project=2');
  assert.equal(buildClassicHomeModel({ ...input, suggestions: [] }).seoStrip, null);
  assert.equal(m.businesses.length, 2);
  assert.equal(m.businesses[0].active, true);
  assert.equal(m.businesses[1].active, false);
  assert.equal(m.sources.length, 1);
});

test('quick-open set covers the desk core and every target is a Classic route', () => {
  assert.ok(CLASSIC_QUICK_OPEN.length >= 6);
  for (const item of CLASSIC_QUICK_OPEN) {
    assert.match(item.href, /^\//, `${item.label} href is a path`);
    assert.ok(item.keys.length >= 2, `${item.label} has a key hint`);
  }
  const hrefs = CLASSIC_QUICK_OPEN.map((i) => i.href.split('?')[0]);
  for (const core of ['/field/board', '/field/estimates', '/field/payments', '/books/home', '/crm/tasks', '/crm/conversations', '/harness/approvals']) {
    assert.ok(hrefs.includes(core), `quick open covers ${core}`);
  }
});

// --- Dec 20 missing-features audit: the composition must name homes for the
// features the default-flag census never saw (Store, Office, Brain, Net Life,
// the flag-gated SEO/CRM pages) — gated by the same registry/flags that gate
// the pages themselves, so a flag-off install never shows a dead link.
const allFeatures = {
  store: true, office: true, harness: true, netlife: true, marketplace: true,
  events: true, mediaLibrary: true, memberships: true,
  indexnow: true, searchOpportunities: true, urlInspection: true, ga4Health: true,
};
const groupByLabel = (groups, label) => groups.find((g) => g.label === label);
const linkPaths = (group) => (group?.links || []).map((l) => l.href.split('?')[0]);

test('directory groups name a home for every audited feature, availability-gated', () => {
  const groups = buildDirectoryGroups(allFeatures, 2);
  assert.deepEqual(linkPaths(groupByLabel(groups, 'Store')), ['/field/shelf', '/books/inventory', '/books/inventory-value']);
  assert.deepEqual(linkPaths(groupByLabel(groups, 'Office & Docs')), ['/office/documents', '/office/document', '/office/document-view']);
  const ai = linkPaths(groupByLabel(groups, 'AI Control'));
  for (const p of ['/harness/brain', '/harness/approvals', '/harness/work-log', '/harness/sops', '/harness/constitution', '/harness/bridge', '/harness/ai-permissions']) {
    assert.ok(ai.includes(p), `AI Control covers ${p}`);
  }
  assert.deepEqual(linkPaths(groupByLabel(groups, 'Websites')), ['/crm/events', '/crm/media-library']);
  assert.deepEqual(linkPaths(groupByLabel(groups, 'CRM')), ['/crm/memberships']);
  assert.deepEqual(linkPaths(groupByLabel(groups, 'Grow & SEO')), ['/seo/indexnow', '/seo/search-opportunities', '/seo/url-inspection', '/traffic/ga4-health']);
  const platform = groupByLabel(groups, 'Platform');
  assert.deepEqual(linkPaths(platform), ['/apps/store', '/marketplace']);
  assert.match(platform.links[0].note, /Stripe Connect/, 'marketplace tile states the Connect gate');
  const netLife = groupByLabel(groups, 'Net Life');
  assert.deepEqual(linkPaths(netLife), ['/net-life']);
  assert.match(netLife.links[0].note, /per-seat/, 'net life is marked personal, never a business strip');
  assert.deepEqual(buildDirectoryGroups({}, 2), [], 'nothing available → no groups, no dead links');
  const officeOnly = buildDirectoryGroups({ office: true }, 2);
  assert.deepEqual(officeOnly.map((g) => g.label), ['Office & Docs']);
  const realty = buildDirectoryGroups({ flexmls: true }, 2);
  assert.deepEqual(realty.map((g) => g.label), ['Realty'], 'FlexMLS home slots in when its surface registers');
  assert.deepEqual(linkPaths(realty[0]), ['/realty/search', '/realty/listing', '/realty/hot-sheet', '/realty/market', '/realty/cma', '/realty/help']);
});

test('quick open gains the Office doc suite (audit: documents are a daily desk surface)', () => {
  const hrefs = CLASSIC_QUICK_OPEN.map((i) => i.href.split('?')[0]);
  assert.ok(hrefs.includes('/office/documents'), 'quick open covers the document library');
});

test('store strip: merch figures shaped from the shelf reports, absent when the store is off', () => {
  const m = buildClassicHomeModel({ ...input, store: { lowStockCount: 3, deadStockCents: 125000, draftPos: 2 } });
  assert.equal(m.storeStrip.lowStock, 3);
  assert.equal(m.storeStrip.deadStock.display, '$1,250');
  assert.equal(m.storeStrip.draftPos, 2);
  assert.equal(m.storeStrip.href, '/field/shelf?project=2');
  assert.equal(buildClassicHomeModel(input).storeStrip, null);
});

test('scorecard strip: weekly metrics via the shared describe() formatter, capped at six', () => {
  const weekly = {
    metrics: [
      { key: 'booked', label: 'Won deal value', unit: 'usd', current: { actual: 500000 }, cells: [{ result: 'hit' }] },
      { key: 'close_rate', label: 'Close rate', unit: 'percent', current: { actual: null }, cells: [{ result: 'missing' }] },
      ...Array.from({ length: 6 }, (_, i) => ({ key: 'contacts', label: `Metric ${i}`, unit: 'count', current: { actual: i }, cells: [{ result: 'tracking' }] })),
    ],
  };
  const m = buildClassicHomeModel({ ...input, weekly });
  assert.equal(m.scorecard.items.length, 6);
  assert.equal(m.scorecard.items[0].label, 'Won deal value');
  assert.equal(m.scorecard.items[0].display, '$5,000.00');
  assert.equal(m.scorecard.items[0].result, 'hit');
  assert.equal(m.scorecard.items[1].display, '—');
  assert.equal(buildClassicHomeModel(input).scorecard, null);
  assert.equal(buildClassicHomeModel({ ...input, weekly: { metrics: [] } }).scorecard, null);
});
