// ROS Home business center (2026-12-19, owner-approved redesign): pure view-model
// tests. The builder formats money from integer cents, caps Needs Attention,
// composes the one-line pulse, and hides the Waiting card when nothing waits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildHomeCenterModel, buildTodayCenterModel, homeCenterEnabled } from '../src/ros/home-center.js';

const base = {
  project: { id: 2, name: 'Acme Roofing' },
  dateLabel: 'Saturday, Dec 19',
  money: {
    weekInCents: 139000, weekInNote: 'Fiserv ACH today',
    owedCents: 200700, owedCount: 2, owedOldestDays: 87,
    draftsCents: 930000, draftsCount: 4,
  },
  pipeline: {
    needsBid: 52, bidSubmitted: 21, bidsOutCents: 2481000, scheduled: 0, inProgress: 3,
    aging: { code: '26-121-Roy', days: 56, jobId: 354 },
  },
  approvals: { count: 3, top: { id: 211, title: 'Delete job 26-234-Elder' } },
  attention: [],
  nextMove: { title: 'Price 26-121-Roy today — or close it.', sub: '56 days unpriced.', href: '/field/job?project=2&job=354', cta: 'Open the job' },
};

test('flag: ROS_HOME_CENTER only when env is exactly 1', () => {
  assert.equal(homeCenterEnabled({ ROS_HOME_CENTER: '1' }), true);
  assert.equal(homeCenterEnabled({ ROS_HOME_CENTER: '0' }), false);
  assert.equal(homeCenterEnabled({}), false);
});

test('money strip formats integer cents, whole dollars stay whole', () => {
  const m = buildHomeCenterModel(base);
  assert.equal(m.money.weekIn.display, '$1,390');
  assert.equal(m.money.owed.display, '$2,007');
  assert.equal(m.money.drafts.display, '$9,300');
  const cents = buildHomeCenterModel({ ...base, money: { ...base.money, owedCents: 200750 } });
  assert.equal(cents.money.owed.display, '$2,007.50');
  assert.equal(cents.money.owed.note, '2 open · oldest 87d');
});

test('pulse line names open jobs, money owed and decisions waiting', () => {
  const m = buildHomeCenterModel({ ...base, openJobs: 74 });
  assert.match(m.pulse, /74 open jobs/);
  assert.match(m.pulse, /\$2,007 to collect/);
  assert.match(m.pulse, /3 decisions waiting on you/);
});

test('pipeline carries counts and the aging callout', () => {
  const m = buildHomeCenterModel(base);
  assert.equal(m.pipeline.needsBid, 52);
  assert.equal(m.pipeline.bidsOut.display, '$24,810');
  assert.equal(m.pipeline.aging.code, '26-121-Roy');
  assert.equal(m.pipeline.aging.days, 56);
  const none = buildHomeCenterModel({ ...base, pipeline: { ...base.pipeline, aging: null } });
  assert.equal(none.pipeline.aging, null);
});

test('waiting card: present with count + top item, gone when zero', () => {
  const m = buildHomeCenterModel(base);
  assert.equal(m.waiting.count, 3);
  assert.equal(m.waiting.href, '/ros/settings/ai-permissions?project=2', 'waiting href must be the ROS approvals surface with the project — the bare Classic path 404s for the owner');
  assert.match(m.waiting.topLabel, /#211/);
  assert.match(m.waiting.topLabel, /Delete job 26-234-Elder/);
  const zero = buildHomeCenterModel({ ...base, approvals: { count: 0, top: null } });
  assert.equal(zero.waiting, null);
});

test('needs attention is capped at five, order preserved', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({ tone: 'amber', title: `Item ${i}`, sub: 's', actionLabel: 'Open', href: '#' }));
  const m = buildHomeCenterModel({ ...base, attention: items });
  assert.equal(m.attention.length, 5);
  assert.equal(m.attention[0].title, 'Item 0');
  assert.equal(m.attention[4].title, 'Item 4');
});

test('next move passes through, and is null when there is none', () => {
  assert.equal(buildHomeCenterModel(base).nextMove.title, base.nextMove.title);
  assert.equal(buildHomeCenterModel({ ...base, nextMove: null }).nextMove, null);
});

test('today center: due tasks and unreturned calls shape', () => {
  const vm = buildTodayCenterModel({
    dueTasks: [
      { id: 1, title: 'Submit November field service report', dueLabel: 'Due tomorrow, Dec 20', source: '[Co-Pilot] sweep', href: '/ros/tasks' },
      { id: 2, title: 'Old thing', dueLabel: 'Overdue · due Dec 18', source: '', href: '/ros/tasks' },
    ],
    calls: [{ id: 9, label: '(859) 520-9065', sub: 'Dec 18, 11:03 AM · not identified yet', tel: '+18595209065' }],
  });
  assert.equal(vm.dueTasks.length, 2);
  assert.equal(vm.calls.count, 1);
  assert.equal(vm.calls.items[0].tel, '+18595209065');
  const empty = buildTodayCenterModel({ dueTasks: [], calls: [] });
  assert.equal(empty.calls.count, 0);
  assert.deepEqual(empty.dueTasks, []);
});

// App screens pager geometry (2026-12-20, Marcos's phone screenshot): the
// track carried padding 0 14px + gap 14px while each page was flex-basis
// calc(100% - 40px), so the last page's snap point sat ~54px past the maximum
// reachable scroll — the pager rested with the previous screen's last column
// bleeding ~41px into the card and the current screen offset, tiles clipped
// mid-icon. It also snapped page 1 to scrollLeft 14, eating the left inset.
// The contract that keeps every snap point exactly reachable: the track has
// no gap and no horizontal padding, each page is exactly one track width
// (flex 0 0 100%, border-box) with the 14px inset as page padding, and the
// JS stride is the page width with no gap fudge.
const pagerCss = fs.readFileSync(new URL('../public/ros-home-center.css', import.meta.url), 'utf8');
const pagerJs = fs.readFileSync(new URL('../public/ros-home-center.js', import.meta.url), 'utf8');
const ruleFor = (css, sel) => {
  const m = css.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}'));
  return m ? m[1] : '';
};

test('pager track: no gap, no horizontal padding (stride must equal track width)', () => {
  const track = ruleFor(pagerCss, '.rhc-screens-track');
  assert.match(track, /scroll-snap-type:\s*x mandatory/, 'track keeps mandatory snap');
  assert.doesNotMatch(track, /gap\s*:/, 'track gap breaks the page stride — pages carry their own inset');
  assert.doesNotMatch(track, /padding\s*:/, 'track padding makes page 1 snap to scrollLeft 14 and eats the inset');
});

test('pager page: exactly one track wide, inset as padding, snap-stop always', () => {
  const page = ruleFor(pagerCss, '.rhc-screen-page');
  assert.match(page, /flex:\s*0 0 100%/, 'page is exactly the track client width so its snap point is reachable');
  assert.match(page, /padding:\s*0 14px/, 'the 14px screen inset lives inside the page (border-box)');
  assert.match(page, /scroll-snap-align:\s*start/);
  assert.match(page, /scroll-snap-stop:\s*always/, 'a fling must not skip a screen');
});

test('pager JS: stride is the page width with no gap fudge', () => {
  assert.doesNotMatch(pagerJs, /offsetWidth \+ 14/, 'the +14 gap fudge misaligns dots and scroll targets with the snap points');
  assert.match(pagerJs, /pages\[0\]\.offsetWidth/, 'stride derives from the rendered page width');
});

// Grid blowout (2026-12-20, same screenshot, second layer): an fr track's
// automatic minimum is the widest tile's min-content and tile labels are
// nowrap, so with plain repeat(4, 1fr) a screen with long labels
// ("Crew & Timesheets", "Review Link + QR") sized its columns by content,
// the grid overflowed its page by 100px+, and the last column painted over
// the next screen — proven in production (computed columns 100/74/135/124px
// in a 324px grid) and in the geometry harness with the real saved layout.
// Tracks must be allowed to shrink to 0 and tiles must not force a
// min-content floor; the label ellipsis handles the rest.
test('apps grid: columns can shrink below tile min-content', () => {
  const grid = ruleFor(pagerCss, '.rhc-apps-grid');
  assert.match(grid, /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/, 'plain 1fr tracks take a min-content minimum and blow out on long labels');
});

test('apps tile: no automatic minimum width', () => {
  const tile = ruleFor(pagerCss, '.rhc-tile');
  assert.match(tile, /min-width:\s*0/, 'a grid item with min-width auto cannot shrink below its nowrap label');
});
