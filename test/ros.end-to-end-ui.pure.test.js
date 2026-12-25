import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { icon } from '../src/ui/icons.js';
import { DESTINATIONS } from '../src/ui/workspaces.js';
import { APPS_REGISTRY, WORKFLOWS } from '../src/ui/app-registry.js';
import { libraryModel } from '../src/ui/library.js';
import { MINI_APP_CATALOG } from '../src/ros/app-shelf.js';
import { SETTINGS_ADMIN_GROUPS } from '../src/ros/ros-settings-engine.js';
import { buildPropertyListViewModel } from '../src/ros/ros-pm-properties-engine.js';
import { buildCustomerDetailViewModel } from '../src/ros/ros-customers-engine.js';

const ROOT = path.resolve(import.meta.dirname, '..');

test('every ROS destination, app tile, workflow, and shelf icon has a dedicated SVG glyph and Calls uses phone', () => {
  const callsDest = DESTINATIONS.find((d) => d.id === 'calls');
  assert.equal(callsDest?.icon, 'phone', 'Calls destination must use phone icon, not bell');

  const appsFallback = icon('apps', 20);
  const usedIcons = new Set([
    ...DESTINATIONS.map((d) => d.icon),
    ...APPS_REGISTRY.map((a) => a.icon).filter(Boolean),
    ...WORKFLOWS.map((w) => w.icon).filter(Boolean),
    ...Object.values(MINI_APP_CATALOG).map((m) => m.icon).filter(Boolean),
  ]);

  for (const name of usedIcons) {
    if (name === 'apps') continue;
    assert.notEqual(icon(name, 20), appsFallback, `Icon "${name}" is missing in src/ui/icons.js and fell back to apps`);
  }
});

test('libraryModel hides internal-only 403 tools from non-internal workspaces while keeping default catalog intact', () => {
  const internalRoutes = ['/pm/listing-photos', '/reports/discoveries', '/assets/list', '/apps/playbook', '/apps/agents'];
  const full = libraryModel({});
  for (const r of internalRoutes) {
    assert.ok(full.allApps.some((a) => a.route === r), `default libraryModel must keep ${r} for pure reconciliation`);
  }

  const external = libraryModel({ isInternal: false });
  for (const r of internalRoutes) {
    assert.ok(!external.allApps.some((a) => a.route === r), `non-internal workspace must not be offered 403 route ${r}`);
  }
});

test('ROS Settings & Properties engines emit zero 404 routes', () => {
  const hrefs = SETTINGS_ADMIN_GROUPS.flatMap((g) => g.links.map((l) => l.href));
  assert.ok(!hrefs.includes('/settings/users'), '/settings/users is a 404 route');
  assert.ok(!hrefs.includes('/settings/integrations'), '/settings/integrations is a 404 route');
  assert.ok(hrefs.includes('/settings/members'), 'Team settings must link to /settings/members');
  assert.ok(hrefs.includes('/settings/connectors'), 'Connections settings must link to /settings/connectors');
  assert.ok(hrefs.includes('/ros/settings/company'), 'Company profile in ROS settings must link to /ros/settings/company');

  const props = buildPropertyListViewModel({
    projectId: 22,
    properties: [{ id: 10, project_id: 22, name: 'Main St Duplex', address: '200 Main St' }],
  });
  assert.equal(props.cards[0].href, '/pm/property?id=10');

  const cust = buildCustomerDetailViewModel({
    projectId: 22,
    customer: { id: 5, name: 'Pat' },
    properties: [{ id: 10, address: '200 Main St' }],
    jobs: [{ id: 77, title: 'Roof Repair', stage: 'sold' }],
  });
  assert.equal(cust.properties[0].href, '/pm/property?id=10');
  assert.equal(cust.jobs[0].href, '/ros/jobs/77');
});

test('App shell uses ROS shell identity without Classic CSS and Classic wraps wide tables & CSV headers cleanly', () => {
  const layoutApp = fs.readFileSync(path.join(ROOT, 'views/layout-app.ejs'), 'utf8');
  assert.ok(!layoutApp.includes('/static/briefing.css'), 'layout-app.ejs must not load retired red briefing.css');
  assert.ok(!layoutApp.includes('/static/classic-unified.css'), 'layout-app.ejs must not load classic-unified.css');
  assert.ok(!layoutApp.includes('/static/classic-tool.css'), 'layout-app.ejs must not load classic-tool.css');
  assert.match(layoutApp, /<html\b[^\n]*data-shell="ros">/);
  assert.match(layoutApp, /<body class="app lib-shell"/);

  const classicCss = fs.readFileSync(path.join(ROOT, 'public/classic-unified.css'), 'utf8');
  assert.match(classicCss, /overflow-wrap:\s*anywhere/);

  const boardJs = fs.readFileSync(path.join(ROOT, 'public/field-board.js'), 'utf8');
  assert.doesNotMatch(boardJs, /Math\.max\(420\b/, 'field-board.js floor must not force 420px height past 900px viewport bottom');

  const openItems = fs.readFileSync(path.join(ROOT, 'views/tools/books-open-items.ejs'), 'utf8');
  assert.match(openItems, /<div class="table-scroll"[^\n]*><table>/);

  const catalog = fs.readFileSync(path.join(ROOT, 'views/tools/field-catalog.ejs'), 'utf8');
  assert.doesNotMatch(catalog, /<\/h3>\s*<%[^%]*%>\s*<table>/);
});

test('CLASSIC_BY_ROS_ROUTE maps all staging ROS HTML pages to contextual Classic routes', async () => {
  const { CLASSIC_BY_ROS_ROUTE } = await import('../src/ros/ros-native-shell.js');
  const required = [
    '/ros/capture/gallery',
    '/ros/jobs/:id/brief',
    '/ros/work-log',
    '/ros/grow/board',
    '/ros/grow/campaigns',
    '/ros/grow/website-health',
    '/ros/grow/fence',
    '/ros/grow/production',
    '/ros/grow/companies',
    '/ros/grow/fleet',
    '/ros/grow/hiring',
    '/ros/grow/journey',
    '/ros/grow/launch',
    '/ros/grow/launch/preview',
    '/ros/grow/licenses',
    '/ros/grow/market',
    '/ros/grow/market-review',
    '/ros/grow/realty',
    '/ros/grow/report',
    '/ros/grow/resources',
    '/ros/grow/scorecard',
    '/ros/grow/stock',
    '/ros/grow/strategy',
    '/ros/grow/territories',
    '/ros/grow/twin',
    '/ros/grow/twin/brief',
  ];
  for (const route of required) {
    assert.ok(CLASSIC_BY_ROS_ROUTE[route], `CLASSIC_BY_ROS_ROUTE missing contextual mapping for ${route}`);
  }
  assert.equal(CLASSIC_BY_ROS_ROUTE['/ros/jobs/:id/brief'], '/field/job');
  assert.equal(CLASSIC_BY_ROS_ROUTE['/ros/capture/gallery'], '/field/photos');
  assert.equal(CLASSIC_BY_ROS_ROUTE['/ros/work-log'], '/field/board');
  assert.equal(CLASSIC_BY_ROS_ROUTE['/ros/calls'], '/crm/phone');
  assert.equal(CLASSIC_BY_ROS_ROUTE['/ros/calls/log'], '/crm/phone');
});

test('ROS Instant Estimator link escapes self-loop, shelf/territories meet 55yo legibility, and Classic settings/approvals carry .page-head', () => {
  const salesRecords = fs.readFileSync(path.join(ROOT, 'views/partials/ros-sales-records.ejs'), 'utf8');
  assert.match(salesRecords, /data-allow-classic="true"[^>]*href="\/field\/estimator|href="\/field\/estimator[^>]*data-allow-classic="true"/, 'Manage links and prices must carry data-allow-classic="true" so rosLinkKeeperHook does not loop back to /ros/estimates?kind=instant');

  const pmApprovals = fs.readFileSync(path.join(ROOT, 'views/pm-owner-approvals.ejs'), 'utf8');
  assert.match(pmApprovals, /class="[^"]*\bpage-head\b/, 'pm-owner-approvals.ejs must carry .page-head');

  for (const rel of ['views/settings/delete-account.ejs', 'views/settings/demo-workspace.ejs', 'views/settings/devices.ejs']) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(html, /class="[^"]*\bpage-head\b/, `${rel} must carry .page-head`);
  }

  const terrCss = fs.readFileSync(path.join(ROOT, 'public/territory-board.css'), 'utf8');
  assert.doesNotMatch(terrCss, /\.tr-layers button\{[^}]*min-height:\s*41px/, 'territory layer buttons must be >= 44px');

  const shelf = fs.readFileSync(path.join(ROOT, 'views/partials/ros-app-shelf.ejs'), 'utf8');
  assert.doesNotMatch(shelf, /\.ros-mini-sub\s*\{\s*font-size:\s*12px/, 'App Shelf subtitle must be >= 14px for 55yo readability');
  assert.match(shelf, /Swipe for more/, 'Multi-page App Shelf should cue page 2');
});

test('ROS visual refinements: compact topbar pill, capture photo grid, wrapping subnav, inline language bar, and FieldCam empty state', () => {
  const wave5 = fs.readFileSync(path.join(ROOT, 'public/ros-wave5-polish.css'), 'utf8');
  assert.match(wave5, /\.ros-topbar[\s\S]*max-width:\s*340px/, 'desktop ROS topbar company pill must not stretch full-width');
  assert.match(wave5, /\.ros-photo-grid\b/, 'ROS capture photos must lay out in a responsive thumbnail grid');
  assert.match(wave5, /\.ros-job-subnav[\s\S]*flex-wrap:\s*wrap/, 'desktop job subnav pills must wrap cleanly instead of clipping mid-letter');
  assert.match(wave5, /\.ros-lang-bar\b/, 'ROS native footer language switcher must style cleanly inside .ros-lang-bar');

  const capture = fs.readFileSync(path.join(ROOT, 'views/ros/page-capture.ejs'), 'utf8');
  assert.match(capture, /class="[^"]*\bros-photo-grid\b/, 'page-capture.ejs must render recent photos inside .ros-photo-grid');

  const foot = fs.readFileSync(path.join(ROOT, 'views/partials/ros-native-foot.ejs'), 'utf8');
  assert.match(foot, /class="[^"]*\bros-lang-bar\b/, 'ros-native-foot.ejs must mark the language form with .ros-lang-bar');

  const camJs = fs.readFileSync(path.join(ROOT, 'public/companycam-pro.js'), 'utf8');
  assert.match(camJs, /No recent photo activity yet/, 'FieldCam Recent Activity must render a helpful empty state when no activity exists');
});

test('Classic desktop workstation polish: non-stretched stack buttons, contained inbox pane, unclipped tabs, and balanced boards', () => {
  const classicCss = fs.readFileSync(path.join(ROOT, 'public/classic-unified.css'), 'utf8');
  assert.match(classicCss, /\.stack\s*>\s*:is\([^)]*button\.btn[^)]*\)[\s\S]*align-self:\s*flex-start/, 'Classic .stack submit buttons must not stretch 1100px wide');
  assert.match(classicCss, /\.crm-head\s+\.crm-tabs[\s\S]*flex-wrap:\s*wrap/, 'Classic desktop CRM tabs must wrap cleanly instead of clipping Online payments');
  assert.match(classicCss, /\.kanban-col\b[^}]*min-width:\s*var\(--kanban-user-width,\s*205px\)[^}]*max-width:\s*var\(--kanban-user-width,\s*260px\)/, 'Classic Opportunities keeps its 205–260px desktop defaults while honoring a chosen column width');
  assert.match(classicCss, /\[data-app="seo"\]\s+:is\(\.kpis,\s*\.project-strip\)/, 'Classic SEO dashboard card strip must fit cleanly without an orphaned 7th card');

  const inboxCss = fs.readFileSync(path.join(ROOT, 'public/crm-inbox.css'), 'utf8');
  assert.match(inboxCss, /\.inbox-list[\s\S]*overflow:\s*hidden/, 'Classic Conversations left pane must contain its controls');
  assert.match(inboxCss, /\.inbox-job\s+select[\s\S]*min-width:\s*0/, 'Classic Conversations job filter select must stay inside left pane');
});

test('Every ROS template avoids misleading Classic labels, /overview links rewrite to /library in ROS, and all ROS features have hub tiles', async () => {
  const { config } = await import('../src/config.js');
  const { rosNativeHref } = await import('../src/ros/ros-native-links.js');
  const { NATIVE_CARD_BY_ROUTE, swapNativeApp } = await import('../src/routes/library.js');

  assert.equal(rosNativeHref('/overview'), '/library');
  assert.equal(rosNativeHref('/overview?project=22'), '/library?project=22');
  assert.equal(NATIVE_CARD_BY_ROUTE['/books/profit-loss'], '/ros/money/books');
  assert.equal(NATIVE_CARD_BY_ROUTE['/books/payables'], '/ros/money?tab=costs');
  const prevSuite = config.rosFullSuite.enabled;
  config.rosFullSuite.enabled = true;
  try {
    assert.equal(swapNativeApp({ id: 'job-costing', route: '/field/profit' }).route, '/ros/money?tab=costs');
  } finally {
    config.rosFullSuite.enabled = prevSuite;
  }

  const rosViewsDir = path.join(ROOT, 'views/ros');
  const forbiddenPhrases = [
    /Classic Settings/i,
    /Open in Classic/i,
    /Edit in Classic/i,
    /opens in the Classic editor/i,
    /Open\s+[^<]+\s+in Classic/i,
    /\/library\?mode=classic/i,
  ];
  for (const file of fs.readdirSync(rosViewsDir).filter((f) => f.endsWith('.ejs'))) {
    const html = fs.readFileSync(path.join(rosViewsDir, file), 'utf8');
    for (const rx of forbiddenPhrases) {
      assert.doesNotMatch(html, rx, `views/ros/${file} must not expose Classic link wording (${rx})`);
    }
  }
  const ownerDecisions = fs.readFileSync(path.join(rosViewsDir, 'page-owner-decisions.ejs'), 'utf8');
  assert.doesNotMatch(ownerDecisions, /Review in Classic/i, 'page-owner-decisions.ejs must not say Review in Classic');

  const salesRecords = fs.readFileSync(path.join(ROOT, 'views/partials/ros-sales-records.ejs'), 'utf8');
  for (const rx of forbiddenPhrases) {
    assert.doesNotMatch(salesRecords, rx, `ros-sales-records.ejs must not expose Classic link wording (${rx})`);
  }

  for (const rel of ['views/tools/seo-writing-assistant.ejs', 'views/tools/seo-onpage-campaign.ejs', 'views/saas/onboarding.ejs']) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(html, /href="\/overview"/, `${rel} must switch /overview link to /library when in ROS shell`);
  }

  const { strategyCards } = await import('../src/ros/strategy-navigation.js');
  const ownerReq = {
    auth: { kind: 'session', user: { id: 1, role: 'owner' }, workspace: { id: 1 } },
    apps: new Set(['seo', 'field', 'crm', 'books', 'pm']),
    ros: { access: { grow: 'full', jobs: 'full' }, role: {} },
  };
  const growHrefs = strategyCards(ownerReq, 22).map((c) => c.href);
  assert.ok(growHrefs.some((h) => h.startsWith('/ros/grow/market-review?project=22')), 'Grow strategyCards must include /ros/grow/market-review');

  const appHome = fs.readFileSync(path.join(ROOT, 'views/library/app-home.ejs'), 'utf8');
  assert.match(appHome, /rosActions/, 'app-home.ejs must render contextual ROS workflow tiles');

  const appsDirTpl = fs.readFileSync(path.join(rosViewsDir, 'page-apps-directory.ejs'), 'utf8');
  assert.match(appsDirTpl, /workflow_groups/, '/ros/apps directory must render full ROS workflow groups');

  const { buildNativeWorkflowDirectory } = await import('../src/ros/ros-destination-tiles.js');
  const prevTwin = config.rosFullSuite.twin;
  try {
    config.rosFullSuite.twin = false;
    const withoutTwin = buildNativeWorkflowDirectory('?project=22').flatMap((g) => g.items.map((i) => i.routePath));
    assert.ok(!withoutTwin.includes('/ros/grow/twin'), 'must hide /ros/grow/twin when AI_TWIN_STUDIO is off');
    config.rosFullSuite.twin = true;
    const withTwin = buildNativeWorkflowDirectory('?project=22').flatMap((g) => g.items.map((i) => i.routePath));
    assert.ok(withTwin.includes('/ros/grow/twin'), 'must include /ros/grow/twin when AI_TWIN_STUDIO is on');
  } finally {
    config.rosFullSuite.twin = prevTwin;
  }

  const libCss = fs.readFileSync(path.join(ROOT, 'public/library.css'), 'utf8');
  assert.match(libCss, /\.lib-tile \.ds[\s\S]*font-size:\s*14px/, '.lib-tile .ds description must style cleanly at >= 14px');
  assert.match(libCss, /\.lib-actions\s*\{/, '.lib-actions flex strip must be defined');
});

test('ROS apps consolidation: deduplicated destination pages, 55yo disclosure drawers, unified hub tabs, and purposeful workflows on every ROS screen', async () => {
  const { config } = await import('../src/config.js');
  const { destinationPage, indexEntries, searchEntries, catalogLaunchApps } = await import('../src/ui/workspaces.js');
  const { buildRosDestinationTiles } = await import('../src/ros/ros-destination-tiles.js');
  const libModule = await import('../src/routes/library.js');

  assert.equal(typeof libModule.dedupeRosDestinationPage, 'function', 'library.js must export dedupeRosDestinationPage');
  assert.equal(typeof libModule.dedupeRosCatalogEntries, 'function', 'library.js must export dedupeRosCatalogEntries');

  const prevSuite = config.rosFullSuite.enabled;
  config.rosFullSuite.enabled = true;
  try {
    const allApps = catalogLaunchApps(APPS_REGISTRY);
    const allEntitled = new Set(['seo', 'field', 'crm', 'books', 'pm']);
    for (const destId of ['jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow']) {
      const rosTiles = buildRosDestinationTiles(destId, 22, {
        apps: allEntitled,
        ros: { access: {} },
        isOwner: true,
        canEditJobs: true,
      });
      assert.ok(rosTiles.length >= 3 && rosTiles.length <= 9, `${destId} primary ROS tiles should be 3..9 focused workflows, got ${rosTiles.length}`);
      const page = libModule.dedupeRosDestinationPage(destinationPage(destId, allApps, {}), rosTiles);
      const baseOf = (h) => String(h || '').split('#')[0].split('?')[0];
      const primaryPaths = rosTiles.map((t) => baseOf(t.href));
      assert.equal(new Set(primaryPaths).size, primaryPaths.length, `${destId} primary ROS tiles must have zero duplicate routes`);

      const secondaryApps = [
        ...page.featured,
        ...page.primaryGroups.flatMap((g) => g.apps),
        ...page.moreGroups.flatMap((g) => g.apps),
      ];
      const secondaryPaths = secondaryApps.map((a) => baseOf(a.route));
      for (const p of primaryPaths) {
        assert.ok(!secondaryPaths.includes(p), `${destId} secondary catalog must not repeat primary ROS route ${p}`);
      }
      assert.equal(new Set(secondaryPaths).size, secondaryPaths.length, `${destId} secondary catalog must have zero duplicate routes`);
    }

    // Consolidated hubs avoid redundant primary tiles (merged behind unified tabs)
    const custRoutes = buildRosDestinationTiles('customers', 22, { apps: allEntitled, isOwner: true }).map((t) => t.href.split('?')[0]);
    assert.ok(custRoutes.includes('/ros/customers') && custRoutes.includes('/ros/service-plans'));
    assert.ok(!custRoutes.includes('/ros/customers/new'), 'Add Customer is merged into Customers hub');
    assert.ok(!custRoutes.includes('/ros/recurring-plans') && !custRoutes.includes('/ros/reminders'), 'Recurring plans & reminders are merged into Repeat Visits & Reminders');

    const moneyRoutes = buildRosDestinationTiles('money', 22, { apps: allEntitled, isOwner: true }).map((t) => t.href.split('?')[0]);
    assert.ok(moneyRoutes.includes('/ros/money/subcontractors') && !moneyRoutes.includes('/ros/money/1099'), '1099 totals & payouts are merged into one primary Money tile');
    assert.ok(moneyRoutes.includes('/ros/money/books') && !moneyRoutes.includes('/ros/money/tax-pack'), 'Books & CPA Tax Pack are merged into one primary Money tile');

    // All Tools & Ask catalog entries deduplicate identical ROS routes while preserving search keywords
    const dedupedAll = libModule.dedupeRosCatalogEntries(
      indexEntries(allApps).map((e) => ({ ...e, app: libModule.swapNativeApp(e.app) }))
    );
    const allPaths = dedupedAll.map((e) => e.app.route.split('?')[0]);
    assert.equal(new Set(allPaths).size, allPaths.length, 'All Tools in ROS must have zero duplicate target routes');
    const estimatesEntry = dedupedAll.find((e) => e.app.route.split('?')[0] === '/ros/estimates');
    assert.ok(estimatesEntry && /proposal/i.test(estimatesEntry.app.keywords), 'Deduplicated /ros/estimates entry must merge Proposal search keywords');

    const rawAsk = searchEntries(allApps);
    const dedupedAsk = libModule.dedupeRosCatalogEntries(
      rawAsk.entries.map((e) => ({ ...e, app: libModule.swapNativeApp(e.app) }))
    );
    const askPaths = dedupedAsk.map((e) => e.app.route.split('?')[0]);
    assert.equal(new Set(askPaths).size, askPaths.length, 'Ask tool index in ROS must have zero duplicate target routes');
    assert.notEqual(
      libModule.canonicalRosBasePath('/ros/grow/learn?project=22'),
      libModule.canonicalRosBasePath('/ros/grow/learn?project=22&tab=market'),
      'Play & Learn and Market Campaign (?tab=market) must remain distinct catalog entries'
    );
    assert.notEqual(
      libModule.canonicalRosBasePath('/ros/grow/hiring?project=22'),
      libModule.canonicalRosBasePath('/ros/grow/hiring?project=22#training'),
      'Hiring forecast and Skills & certifications (#training) must remain distinct catalog entries'
    );
  } finally {
    config.rosFullSuite.enabled = prevSuite;
  }

  // Collapsible 55yo drawers in library views
  const appHome = fs.readFileSync(path.join(ROOT, 'views/library/app-home.ejs'), 'utf8');
  assert.match(appHome, /<details[^>]*class="[^"]*\bros-more-drawer\b/, 'app-home.ejs must wrap secondary long-tail tools in <details class="ros-more-drawer">');
  const homeRos = fs.readFileSync(path.join(ROOT, 'views/library/home-ros.ejs'), 'utf8');
  assert.match(homeRos, /<details[^>]*class="[^"]*\bros-more-drawer\b/, 'home-ros.ejs must wrap secondary repeat strips in <details class="ros-more-drawer">');

  // Unified multi-tab partial exists and is mounted across merged ROS screen families
  const unifiedTabsPath = path.join(ROOT, 'views/partials/ros-unified-tabs.ejs');
  assert.ok(fs.existsSync(unifiedTabsPath), 'views/partials/ros-unified-tabs.ejs must exist');
  const unifiedConsumers = [
    'page-service-plans.ejs',
    'page-recurring-plans.ejs',
    'page-reminders.ejs',
    'page-subcontractors.ejs',
    'page-books-setup.ejs',
    'page-report.ejs',
    'page-calls.ejs',
    'page-call-log.ejs',
    'page-messages.ejs',
    'page-customers.ejs',
    'page-customer-new.ejs',
    'page-schedule.ejs',
    'page-schedule-assign.ejs',
    'page-dispatch.ejs',
    'page-weather-delay.ejs',
    'page-capture.ejs',
    'page-capture-drafts.ejs',
    'page-customer-gallery.ejs',
    'page-settings.ejs',
    'page-settings-company.ejs',
    'page-agency-report.ejs',
    'page-market.ejs',
    'page-market-review.ejs',
  ];
  for (const tpl of unifiedConsumers) {
    const src = fs.readFileSync(path.join(ROOT, 'views/ros', tpl), 'utf8');
    assert.match(src, /ros-unified-tabs\.ejs/, `views/ros/${tpl} must include ros-unified-tabs.ejs`);
  }
  const ejs = (await import('ejs')).default;
  const tabsSrc = fs.readFileSync(unifiedTabsPath, 'utf8');
  const restrictedCustTabs = ejs.render(tabsSrc, {
    family: 'customers', active: 'list', projectId: 22, canUseServicePlans: false, canEditJobs: false,
  });
  assert.doesNotMatch(restrictedCustTabs, /\/ros\/service-plans/, 'restricted user must not see /ros/service-plans tab');
  assert.doesNotMatch(restrictedCustTabs, /\/ros\/customers\/new/, 'read-only user must not see + Add Customer tab');

  // Every previously read-only ROS template now exposes concrete contractor workflow deliverables
  const followUps = fs.readFileSync(path.join(ROOT, 'views/ros/page-follow-ups.ejs'), 'utf8');
  assert.match(followUps, /data-ros-copy=/, 'page-follow-ups.ejs must offer 1-tap copy SMS');
  assert.match(followUps, /\/notes\?project=/, 'page-follow-ups.ejs must let contractor log a follow-up note');

  const reportTpl = fs.readFileSync(path.join(ROOT, 'views/ros/page-report.ejs'), 'utf8');
  assert.match(reportTpl, /\/ros\/money\/tax-pack\.csv/, 'page-report.ejs must link directly to downloadable CPA CSV');
  assert.match(reportTpl, /data-ros-print=/, 'page-report.ejs must offer printable deposit/tax/1099 sheet');
  assert.match(reportTpl, /\/ros\/money\/subcontractors/, 'page-report.ejs 1099 view must link to record subcontractor payouts');

  const customerTpl = fs.readFileSync(path.join(ROOT, 'views/ros/page-customer.ejs'), 'utf8');
  assert.match(customerTpl, /\/ros\/leads\/new/, 'page-customer.ejs must offer + Start New Job prefilled for customer');
  assert.match(customerTpl, /tel:/, 'page-customer.ejs must offer 1-tap Call');

  const messagesTpl = fs.readFileSync(path.join(ROOT, 'views/ros/page-messages.ejs'), 'utf8');
  assert.match(messagesTpl, /\/ros\/leads\/new/, 'page-messages.ejs must offer turning a conversation into a job');

  const salesTpl = fs.readFileSync(path.join(ROOT, 'views/ros/page-sales.ejs'), 'utf8');
  assert.match(salesTpl, /\/ros\/leads\/new/, 'page-sales.ejs pipeline must offer + Start New Job / Lead');
  assert.match(salesTpl, /\/ros\/estimates/, 'page-sales.ejs pipeline must offer Start Estimate');

  for (const jobTpl of ['page-job-insurance.ejs', 'page-job-portal.ejs', 'page-job-proposal.ejs', 'page-job-invoice.ejs', 'page-job-review.ejs']) {
    const src = fs.readFileSync(path.join(ROOT, 'views/ros', jobTpl), 'utf8');
    assert.match(src, /data-ros-copy=/, `views/ros/${jobTpl} must offer 1-tap copy message action`);
  }
});
