// ROS D4 mount (2026-12-07): redirects, parent map, brand binding, Today
// builders and the live render of views/ros/today.ejs against shipped partials.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import {
  ROS_301_REDIRECTS,
  ROS_PARENT_MAP,
  resolveRosRedirect,
  resolveDeterministicBackTarget,
  resolveProjectBrandKey,
  getBrandPaletteTokens,
  buildNeedsAttentionItems,
  buildDeterministicTodayViewModel,
  buildTodayRouteLocals,
} from '../src/ros/d4.js';
import { toolPath } from '../src/ia.js';
import { icon } from '../src/ui/icons.js';

test('D4 implements all 30 canonical 301 redirects and preserves parametric /field/job?job=', () => {
  assert.equal(Object.keys(ROS_301_REDIRECTS).length, 30);
  assert.equal(resolveRosRedirect('/ros/twin'), '/ros/grow/twin'); // F1/B9
  assert.equal(resolveRosRedirect('/field/owner-approvals'), '/pm/owner-approvals');
  assert.equal(resolveRosRedirect('/crm/dashboard'), '/library/app/today');
  assert.equal(resolveRosRedirect('/field/job', {}), '/field/board');
  assert.equal(resolveRosRedirect('/field/job', { job: '339' }), null);
  assert.equal(resolveRosRedirect('/field/board', {}), null);
});

test('D4 parent map covers the whole registry, incl. Calls/Capture/Grow/Ask children', () => {
  assert.ok(Object.keys(ROS_PARENT_MAP).length >= 340, `map has ${Object.keys(ROS_PARENT_MAP).length} entries`);
  assert.equal(resolveDeterministicBackTarget('/library'), null);
  assert.deepEqual(resolveDeterministicBackTarget('/library/app/today'), { back_url: '/library', back_label: 'All Apps' });
  assert.deepEqual(resolveDeterministicBackTarget('/pm/owner-approvals'), { back_url: '/pm/properties', back_label: 'Properties & Rentals' });
  assert.deepEqual(resolveDeterministicBackTarget('/field/board'), { back_url: '/library/app/jobs', back_label: 'Jobs' });
  assert.deepEqual(resolveDeterministicBackTarget('/crm/conversations'), { back_url: '/library/app/calls', back_label: 'Calls' });
  assert.deepEqual(resolveDeterministicBackTarget('/field/photos'), { back_url: '/library/app/capture', back_label: 'Capture' });
  assert.deepEqual(resolveDeterministicBackTarget('/reports/portfolio-audit'), { back_url: '/library/app/grow', back_label: 'Grow' });
  assert.deepEqual(resolveDeterministicBackTarget('/books/ar-aging'), { back_url: '/library/app/money', back_label: 'Money' });
  for (const door of ['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all-tools']) {
    assert.deepEqual(resolveDeterministicBackTarget(`/library/app/${door}`), { back_url: '/library', back_label: 'All Apps' }, door);
  }
});

test('D4 binds palette server-side from projects.brand_key with neutral default', () => {
  assert.equal(resolveProjectBrandKey({ brand_key: 'crr' }), 'crr');
  assert.equal(resolveProjectBrandKey({ brand_key: 'bogus' }), 'default');
  assert.equal(resolveProjectBrandKey(null), 'default');
  assert.equal(getBrandPaletteTokens({ brand_key: 'crr' }).primary, '#0F2942');
  assert.equal(getBrandPaletteTokens({ brand_key: 'crr' }).accent, '#D97706');
  assert.equal(getBrandPaletteTokens({ brand_key: 'cps' }).primary, '#111827');
  assert.equal(getBrandPaletteTokens({ brand_key: 'cps' }).accent, '#C2410C');
  // No palette on record for cpr: key resolves, tokens stay neutral.
  const cpr = getBrandPaletteTokens({ brand_key: 'cpr' });
  assert.equal(cpr.brand_key, 'cpr');
  assert.equal(cpr.primary, '#0F172A');
  assert.equal(getBrandPaletteTokens({ brand_key: null }).brand_key, 'default');
});

test('Needs Attention: numeric ids sort ASC; id-less items are input-order independent', () => {
  const numSorted = buildNeedsAttentionItems([
    { id: 10, priority_rank: 1, due_at: '2026-12-07', title: 'Same Title' },
    { id: 2, priority_rank: 1, due_at: '2026-12-07', title: 'Same Title' },
  ]);
  assert.deepEqual(numSorted.map((i) => i.id), [2, 10]);

  const a = buildNeedsAttentionItems([
    { title: 'Identical', action_url: '/b' },
    { title: 'Identical', action_url: '/a' },
  ]);
  const b = buildNeedsAttentionItems([
    { title: 'Identical', action_url: '/a' },
    { title: 'Identical', action_url: '/b' },
  ]);
  assert.deepEqual(a.map((x) => x.action_url), b.map((x) => x.action_url));
  assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
  assert.ok(!a.some((x) => /_\d+$/.test(String(x.id)) && String(x.id).length < 12), 'no positional ids');
});

test('route locals are the shipped records/functions; Today view renders against shipped partials', async () => {
  const projectRecord = { id: 1, name: 'Acme Roofing', brand_key: 'crr' };
  const vm = buildDeterministicTodayViewModel({
    projectRecord,
    approvals: [{ id: 1, priority_rank: 1, due_at: '2026-12-07', title: 'Approve owner payout' }],
    arAgingTotalCents: 0, // a real $0 renders $0, not the null dash
    unpaidInvoicesCount: null, // a null count renders the dash
  });
  assert.equal(vm.money_owed.ar_total_display, '$0');
  assert.equal(vm.money_owed.unpaid_count_display, '—');
  assert.equal(vm.back_url, '/library');

  const locals = buildTodayRouteLocals({ project: projectRecord, auth: { user: { id: 1 }, workspace: { id: 1 } }, query: {}, vm });
  assert.equal(locals.toolPath, toolPath);
  assert.equal(locals.icon, icon);
  assert.equal(typeof locals.tool.title, 'string');
  assert.equal(typeof locals.tool.blurb, 'string');
  assert.ok(Array.isArray(locals.tool.inputs));
  assert.equal(typeof locals.tool.slug, 'string');
  assert.equal(typeof locals.toolkit.title, 'string');

  const viewPath = path.resolve(process.cwd(), 'views/ros/today.ejs');
  // Standalone mode (no libView): Today carries its own top bar with the
  // "← All Apps" back link. In libView 'app' mode the library shell provides
  // the chrome and the in-page top bar is suppressed by design (today.ejs).
  // In the server the view plugin supplies tr to every template, including tool-foot.
  const view = { ...locals, projects: [projectRecord], uiMode: 'simple', tr };
  const html = await ejs.renderFile(viewPath, view);
  const htmlApp = await ejs.renderFile(viewPath, { ...view, libView: 'app' });
  assert.match(html, /About this data/);
  assert.match(htmlApp, /Where this data comes from/);
  assert.ok(!htmlApp.includes('ROS Top Bar'), 'app mode must not duplicate the shell top bar');
  assert.match(html, /Acme Roofing/);
  assert.match(html, /All Apps/);
  assert.match(html, /Approve owner payout/);
  assert.match(html, /\$0/);
  assert.match(html, /data-brand-key="crr"/);
  assert.match(html, /#0F2942/);
  // The legacy dashboard-mine tool chrome must not leak into Today (live
  // check 2026-12-07: "My Dashboard" headings + blurb rendered above the
  // four sections). vm.head selects the minimal head row in page-head.ejs.
  assert.ok(!html.includes('My Dashboard'), 'legacy My Dashboard chrome leaked into Today');
  assert.match(html, /Needs Attention/);
});
