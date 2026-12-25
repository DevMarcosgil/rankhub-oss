import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildRosPageSchema,
  validateRosPageSchema,
  translateJargon,
  sanitizeContractorCopy,
  resolveCanonicalPageTitle,
  resolveRetiredRedirect,
  createRosShellMiddleware,
  registerRosShellHooks,
  formatNullHonestMoney,
  formatNullHonestKpi,
  guardZeroDollarApproval,
  computeTruthfulCustomerSummary,
  buildSafeDangerZone,
  resolveBoardStageSelection,
  searchRosEntities,
  resolveDeterministicBack,
  PAYMENTS_CLEAN_TABS,
  GROW_OUTCOME_DOORS,
  SETTINGS_ADMIN_GROUPS,
} from '../src/ros/ros-universal-schema.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('Universal 6-zone ROS page schema validates cleanly and binds per-brand palettes', () => {
  const crr = buildRosPageSchema({
    pathname: '/books/ar-aging',
    title: 'A/R Aging',
    project: { id: 2, name: 'Acme Roofing', brand_key: 'crr' },
    primaryCta: { label: '+ New Invoice', href: '/field/payments?new=1' },
  });
  assert.equal(validateRosPageSchema(crr).valid, true);
  assert.equal(crr.brand_key, 'crr');
  assert.equal(crr.zones.header_cta.title, 'Overdue Invoices');
  assert.deepEqual(crr.zones.topbar.back, { back_url: '/library/app/money', back_label: 'Money' });
  assert.equal(crr.zones.topbar.has_add_business, true);

  const unknown = buildRosPageSchema({ pathname: '/library', title: 'All Apps', project: { id: 22, name: 'Bluegrass Test Services LLC', brand_key: 'random' } });
  assert.equal(unknown.brand_key, 'default');
  assert.equal(unknown.zones.topbar.back, null);
});

test('Plain-language dictionary and DEV-META sanitizer strip jargon and env vars', () => {
  assert.equal(translateJargon('Open A/R'), 'Unpaid Invoices');
  assert.equal(translateJargon('GP AFTER LABOR'), 'Job Profit');
  assert.equal(translateJargon('Colours by'), 'Color by');
  assert.equal(translateJargon('Source: own records'), '');
  assert.equal(translateJargon('All Tools'), 'Settings & Admin');
  assert.equal(sanitizeContractorCopy('Missing META_PAGE_TOKEN in /var/www/rankhub/app.js'), 'Missing in');
  assert.equal(sanitizeContractorCopy('Check PSI_API_KEY and XAI_API_KEY and SSO_OIDC_ENABLED'), 'Check and and');
});

test('Canonical H1 registry fixes all H1-MISMATCH and missing-H1 routes', () => {
  assert.equal(resolveCanonicalPageTitle('/crm/companies', 'Contacts'), 'Companies');
  assert.equal(resolveCanonicalPageTitle('/crm/tasks', 'Contacts'), 'Follow-Up Tasks');
  assert.equal(resolveCanonicalPageTitle('/crm/custom-fields', 'Contacts'), 'Custom Fields');
  assert.equal(resolveCanonicalPageTitle('/books/statements', 'Inventory and assets'), 'Financial Statements');
  assert.equal(resolveCanonicalPageTitle('/books/receipts', 'Payables'), 'Receipts');
  assert.equal(resolveCanonicalPageTitle('/books/1099', 'Compliance'), '1099 Contractors');
  assert.equal(resolveCanonicalPageTitle('/settings/domains', ''), 'Web Domains');
  assert.equal(resolveCanonicalPageTitle('/settings/scoring', ''), 'Lead Scoring');
});

test('Express ROS shell middleware enforces ROS shell, redirects retired 301s, and supports ?mode=classic', () => {
  const mw = createRosShellMiddleware({
    resolveProject: () => ({ id: 22, name: 'Bluegrass Test Services LLC', brand_key: 'cps' }),
  });

  // 1. Retired route triggers 301
  let redirectArgs = null;
  mw(
    { path: '/field/owner-approvals', method: 'GET', query: {}, cookies: {} },
    { redirect: (code, url) => { redirectArgs = [code, url]; } },
    () => { throw new Error('Should not call next on 301'); }
  );
  assert.deepEqual(redirectArgs, [301, '/pm/owner-approvals']);
  assert.equal(resolveRetiredRedirect('/crm/dashboard'), '/library/app/today');

  // 2. VARIANT-SHELL settings route inherits full ROS shell + canonical H1
  const res = { locals: {} };
  let nextCalled = false;
  mw({ path: '/settings/domains', method: 'GET', query: {}, cookies: {} }, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(res.locals.uiShell, 'ros');
  assert.equal(res.locals.rosBrandKey, 'cps');
  assert.equal(res.locals.rosCanonicalTitle, 'Web Domains');
  assert.deepEqual(res.locals.rosBack, { back_url: '/library/app/all-tools', back_label: 'Settings' });

  // 3. Explicit ?mode=classic switches cleanly
  const classicRes = { locals: {} };
  mw({ path: '/field/board', method: 'GET', query: { mode: 'classic' }, cookies: {} }, classicRes, () => {});
  assert.equal(classicRes.locals.uiShell, 'classic');
});

test('Null-honesty and $0 proposal approval guard prevent misleading numbers or $0 approvals', () => {
  assert.equal(formatNullHonestMoney(null), 'Not priced');
  assert.equal(formatNullHonestMoney(0), '$0.00');
  assert.equal(formatNullHonestKpi(null), '—');

  const zeroProp = guardZeroDollarApproval({ id: 22, title: 'Proposal #22', amount_cents: 0 });
  assert.equal(zeroProp.can_approve, false);
  assert.equal(zeroProp.action_label, 'Finish Pricing');

  const pricedProp = guardZeroDollarApproval({ id: 23, title: 'Proposal #23', amount_cents: 145000 });
  assert.equal(pricedProp.can_approve, true);
  assert.equal(pricedProp.action_label, 'Review & Approve');
});

test('Customer summary reconciles paid, balance owed, and draft invoices truthfully', () => {
  const summary = computeTruthfulCustomerSummary({
    invoices: [
      { status: 'paid', total_cents: 48879500, paid_cents: 48879500, balance_cents: 0 },
      { status: 'issued', total_cents: 165750, paid_cents: 0, balance_cents: 165750 },
      { status: 'draft', total_cents: 10662833, paid_cents: 0, balance_cents: 10662833 },
    ],
    jobs: [
      { status: 'Bid Submitted' },
      { status: 'Paid' },
      { status: 'Canceled' },
    ],
  });
  assert.equal(summary.total_paid_display, '$488,795.00');
  assert.equal(summary.balance_owed_display, '$1,657.50');
  assert.equal(summary.draft_display, '$106,628.33');
  assert.equal(summary.open_jobs_count, 1);
});

test('#20 Paid-job trash guard returns HTTP 409 with plain-English explanation', () => {
  const blocked = buildSafeDangerZone({ entityType: 'job', entityLabel: '26-07-Sample', hasRecordedPayments: true });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.http_status, 409);
  assert.equal(blocked.code, 'cannot_trash_paid_job');
  assert.match(blocked.message, /recorded payments/i);

  const ok = buildSafeDangerZone({ entityType: 'job', entityLabel: '26-50-Sample', hasRecordedPayments: false });
  assert.equal(ok.allowed, true);
  assert.equal(ok.actions.length, 2);
});

test('#61 Board search and Starred filter auto-jump to the first stage with matches', () => {
  const stages = [
    { key: 'needs_bid', jobs: [{ job_code: '26-01-Sample', starred: false }] },
    { key: 'bid_submitted', jobs: [{ job_code: '26-50-Sample', starred: true }] },
  ];
  const starredResult = resolveBoardStageSelection({ stages, requestedStage: 'needs_bid', starredOnly: true });
  assert.equal(starredResult.active_stage, 'bid_submitted');
  assert.equal(starredResult.total_matches, 1);

  const searchResult = resolveBoardStageSelection({ stages, requestedStage: 'needs_bid', searchQuery: '26-50' });
  assert.equal(searchResult.active_stage, 'bid_submitted');
  assert.equal(searchResult.total_matches, 1);
});

test('#62 & #64 Ask search finds jobs, job codes, Sketch Pro, and contractor synonyms', () => {
  const jobs = [{ job_code: '26-50-Sample', description: 'Seamless gutter guard', customer_name: 'Dana Sample' }];
  const contacts = [{ name: 'Dana Sample', phone: '859-555-0142' }];
  const tools = [
    { name: 'Sketch Pro', plain_label: 'Measure & Sketch', keywords: ['sketch pro', 'measure', 'draw'] },
    { name: 'Call Log', plain_label: 'Calls', keywords: ['call log', 'calls', 'phone'] },
    { name: 'Estimates', plain_label: 'Estimates', keywords: ['estimates', 'quotes'] },
  ];

  assert.equal(searchRosEntities({ query: '26-50', jobs, contacts, tools }).jobs.length, 1);
  assert.equal(searchRosEntities({ query: 'Sketch', jobs, contacts, tools }).tools[0].name, 'Sketch Pro');
  assert.equal(searchRosEntities({ query: 'who called', jobs, contacts, tools }).tools[0].name, 'Call Log');
  assert.equal(searchRosEntities({ query: 'gutters', jobs, contacts, tools }).tools.some((t) => t.name === 'Estimates'), true);
});

test('Collapsed nav budgets & deterministic Back stay strictly inside ROS across all prefixes', () => {
  assert.equal(PAYMENTS_CLEAN_TABS.length, 4);
  assert.equal(GROW_OUTCOME_DOORS.length, 4);
  assert.equal(SETTINGS_ADMIN_GROUPS.length, 6);
  assert.deepEqual(resolveDeterministicBack('/field/sketch-pro'), { back_url: '/library/app/jobs', back_label: 'Jobs' });
  assert.deepEqual(resolveDeterministicBack('/books/profit-loss'), { back_url: '/library/app/money', back_label: 'Money' });
  assert.deepEqual(resolveDeterministicBack('/social/planner'), { back_url: '/library/app/grow', back_label: 'Grow' });
  assert.deepEqual(resolveDeterministicBack('/library/workflow/first-job'), { back_url: '/library', back_label: 'All Apps' });
  assert.deepEqual(resolveDeterministicBack('/apps/my-apps'), { back_url: '/library/app/all-tools', back_label: 'Settings' });
});

test('Strict CSP, 390px calendar math & CSS gotchas pass', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/ros-universal-schema.css'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'public/ros-universal-schema.js'), 'utf8');
  const dangerEjs = fs.readFileSync(path.join(ROOT, 'views/partials/ros-danger-zone.ejs'), 'utf8');
  const contactEjs = fs.readFileSync(path.join(ROOT, 'views/partials/ros-contact-actions.ejs'), 'utf8');

  assert.doesNotMatch(js + dangerEjs + contactEjs, /\bon(click|change|submit)\s*=/i);
  assert.doesNotMatch(css, /(^|\n)\s*button\s*\{[^}]*min-height:\s*48px/i);
  assert.match(css, /grid-template-columns:\s*repeat\(7,\s*minmax\(44px,\s*1fr\)\)/);
  assert.doesNotMatch(css, /\.calendar-mini-day\s*\{[^}]*min-width:\s*48px/s);
});

test('Fastify registerRosShellHooks enforces 301s, ROS locals, and client JS sends X-CSRF-Token', async () => {
  const hooks = {};
  const fakeApp = { addHook: (name, fn) => { hooks[name] = fn; } };
  registerRosShellHooks(fakeApp, {
    resolveProject: () => ({ id: 22, name: 'Bluegrass Test Services LLC', brand_key: 'crr' }),
  });

  let redirected = null;
  await hooks.onRequest(
    { method: 'GET', url: '/field/owner-approvals?foo=1' },
    { redirect: (url, code) => { redirected = [url, code]; } }
  );
  assert.deepEqual(redirected, ['/pm/owner-approvals', 301]);

  const reply = { locals: {} };
  await hooks.preHandler({ method: 'GET', url: '/settings/domains', query: {}, cookies: {} }, reply);
  assert.equal(reply.locals.uiShell, 'ros');
  assert.equal(reply.locals.rosBrandKey, 'crr');
  assert.equal(reply.locals.rosCanonicalTitle, 'Web Domains');

  const js = fs.readFileSync(path.join(ROOT, 'public/ros-universal-schema.js'), 'utf8');
  assert.match(js, /X-CSRF-Token/);
  assert.match(js, /credentials:\s*'same-origin'/);
  assert.match(js, /classList\.contains\('lib'\)/);
});
