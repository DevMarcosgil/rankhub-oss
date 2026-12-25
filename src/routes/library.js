import { permissionsFor } from '../field/team.js';
import { pmRights } from '../pm/operations-access.js';
import { homeScreens } from '../ros/home-screens.js';
import { learnLinks, learnSearch } from '../ros/learn-links.js';
import { learningTools } from '../learn/navigation.js';
import { strategyCards, ownerDirectory } from '../ros/strategy-navigation.js';
// ROS App View navigation. Both launch modes use the same ten destinations.
import { config } from '../config.js';
import { translator } from '../i18n.js';
import { showJourney } from '../ros/business-journey-routes.js';
import { canLaunch } from '../ros/launch-routes.js';
import { directOwner } from '../launch/feature-panel.js';
import { buildRosDestinationTiles } from '../ros/ros-destination-tiles.js';
import { rosNativeHref } from '../ros/ros-native-links.js';
import { safeRedirect } from '../security.js';
import { q } from '../db.js';
import { txRetry } from '../crm/store.js';
import { DESTINATIONS, CATEGORY_DESTINATION, MOVED_NOTES, destinationSummary, destinationPage,
  catalogLaunchApps, indexEntries, searchEntries } from '../ui/workspaces.js';
import { CONSOLES } from '../ui/consoles.js';
import { getRoleMatrix, listAssignments, roleByKey, setAssignment, setRoleAccess } from '../ui/roles.js';
import {
  DOCK_MAX, DEFAULT_DOCK, getPrefs, setView, setDock, libraryModel, resolveView,
  shelfLayout, setShelfPages,
} from '../ui/library.js';
import { buildDeterministicTodayViewModel, buildTodayRouteLocals, loadTodayData, getBrandPaletteTokens } from '../ros/d4.js';
import { homeCenterEnabled, loadHomeCenterData, loadTodayCenterData } from '../ros/home-center.js';
import { icon } from '../ui/icons.js';
import { dueBriefs } from '../ros/job-brief.js';
import { isWorkspaceOwner } from '../ros/work-pages.js';
import { withRosLayoutProjects, normalizeRosDockLinks } from '../ui/ux-55yo-helpers.js';

// ROS native pages (mounted only under ROS_FULL_SUITE):
// hub cards whose native page exists point at it instead of the Classic
// screen. Keyed by registry app id first, then by the Classic route for
// generated apps that share the same screen. Anything not listed here keeps
// its Classic target. Flag off: helpers return inputs untouched.
const NATIVE_CARD_BY_ID = {
  field: '/ros/today',
  jobs: '/ros/jobs',
  pipeline: '/ros/pipeline',
  estimates: '/ros/estimates',
  proposals: '/ros/estimates',
  crew: '/ros/timecards',
  schedule: '/ros/schedule',
  customers: '/ros/customers',
  messages: '/ros/messages',
  calls: '/ros/calls',
  tasks: '/ros/tasks',
  photos: '/ros/capture',
  invoices: '/ros/money/invoices',
  flows: '/ros/flows',
  'agent-library': '/ros/agents',
  harness: '/ros/harness',
  payments: '/ros/money?tab=payments',
  expenses: '/ros/money?tab=costs',
  settings: '/ros/settings',
};
export const NATIVE_CARD_BY_ROUTE = {
  '/field/home': '/ros/today',
  '/field/dashboard-mine': '/ros/today',
  '/field/dashboard': '/ros/today',
  '/field/board': '/ros/jobs',
  '/crm/opportunities': '/ros/pipeline',
  '/field/estimator': '/ros/estimates?kind=instant',
  '/field/estimates': '/ros/estimates',
  '/field/proposals': '/ros/estimates',
  '/field/plans': '/ros/recurring-plans',
  '/field/timesheets': '/ros/timecards',
  '/pm/approvals': '/ros/approvals',
  '/pm/owner-approvals': '/ros/approvals',
  '/field/calendar': '/ros/schedule',
  '/field/dispatch': '/ros/schedule/dispatch',
  '/crm/contacts': '/ros/customers',
  '/crm/leads': '/ros/leads/new',
  '/field/customers': '/ros/customers',
  '/pm/properties': '/ros/properties',
  '/crm/conversations': '/ros/messages',
  '/crm/phone': '/ros/calls',
  '/crm/tasks': '/ros/tasks',
  '/field/photos': '/ros/capture',
  '/field/photo-inbox': '/ros/capture/drafts',
  '/crm/payments': '/ros/money/invoices',
  '/field/payments': '/ros/money?tab=payments',
  '/field/expenses': '/ros/money?tab=costs',
  '/field/receivables': '/ros/money/invoices',
  '/books/receivables': '/ros/money/invoices',
  '/books/ar-aging': '/ros/money/invoices',
  '/books/home': '/ros/money/books',
  '/books/profit-loss': '/ros/money/books',
  '/books/payables': '/ros/money?tab=costs',
  '/books/deposit': '/ros/money/eod',
  '/books/mileage': '/ros/money/mileage',
  '/books/mileage-new': '/ros/money/mileage',
  '/books/1099': '/ros/money/1099',
  '/books/vendors': '/ros/money/subcontractors',
  '/books/fixed-assets': '/ros/equipment',
  '/field/profit': '/ros/money?tab=costs',
  '/field/search': '/ros/ask',
  '/settings': '/ros/settings',
  '/settings/company': '/ros/settings/company',
  '/field/settings': '/ros/settings/company',
};
export const nativeCardRoute = (a) => (a ? (NATIVE_CARD_BY_ID[a.id] || NATIVE_CARD_BY_ROUTE[a.route] || null) : null);

export function effectiveRosRoute(rawRoute) {
  if (!rawRoute || !config.rosFullSuite?.enabled) return rawRoute;
  return rosNativeHref(rawRoute) || rawRoute;
}

export function canonicalRosBasePath(rawHref) {
  const resolved = effectiveRosRoute(String(rawHref || '').replace(/&amp;/g, '&')) || '';
  const [beforeHash, hash] = resolved.split('#');
  const [pathname, query = ''] = beforeHash.split('?');
  const base = pathname.replace(/\/+$/, '') || '/';
  const learnTab = (base === '/ros/grow/learn' || base === '/ros/learn') && query
    ? new URLSearchParams(query).get('tab')
    : null;
  const withTab = learnTab ? `${base}?tab=${learnTab}` : base;
  return hash ? `${withTab}#${hash}` : withTab;
}

export function swapNativeApp(a) {
  if (!a || !config.rosFullSuite?.enabled) return a;
  const route = nativeCardRoute(a) || rosNativeHref(a.route);
  return route ? { ...a, route } : a;
}

const NATIVE_SHELF_BY_ID = {
  flows: '/ros/flows',
  snap_photos: '/ros/capture',
  start_estimate: '/ros/estimates',
  send_proposal: '/ros/estimates?kind=proposal',
  get_paid: '/ros/money/invoices',
  log_hours: '/ros/timecards',
  record_expense: '/ros/money?tab=costs',
  add_lead: '/ros/leads/new',
};

function withProjectParam(href, projectId) {
  if (!href || !projectId || String(href).includes('project=')) return href;
  const sep = String(href).includes('?') ? '&' : '?';
  return `${href}${sep}project=${encodeURIComponent(String(projectId))}`;
}

// The Harness pages hard-require ?project= (their scope is resolved from the
// query, and a bare URL answers a raw JSON error with no shell), unlike the
// other native pages, which resolve the active project server-side. Every
// library surface that links the Harness therefore carries the active
// project, the way the shelf tiles already carry it for every app.
const PROJECT_PARAM_ROUTES = new Set(['/ros/harness', '/harness']);
export function harnessCardApp(app, projectId) {
  const base = String(app?.route || '').split('?')[0];
  if (!app || !projectId || (!PROJECT_PARAM_ROUTES.has(base) && !base.startsWith('/harness/'))) return app;
  return { ...app, route: withProjectParam(app.route, projectId) };
}
export function harnessCardPage(page, projectId) {
  if (!page || !projectId) return page;
  const mapApps = (apps) => (apps || []).map((a) => harnessCardApp(a, projectId));
  const mapGroups = (groups) => (groups || []).map((g) => ({ ...g, apps: mapApps(g.apps) }));
  return {
    ...page,
    lead: page.lead ? harnessCardApp(page.lead, projectId) : page.lead,
    featured: mapApps(page.featured),
    groups: mapGroups(page.groups),
    primaryGroups: mapGroups(page.primaryGroups),
    moreGroups: mapGroups(page.moreGroups),
  };
}

export function withNativeShelfPages(pages, projectId = null) {
  if (!Array.isArray(pages)) return pages;
  const nativeOn = Boolean(config.rosFullSuite?.enabled);
  return pages.map((page) => ({
    ...page,
    apps: (page.apps || []).map((item) => {
      const target = nativeOn && NATIVE_SHELF_BY_ID[item.id] ? NATIVE_SHELF_BY_ID[item.id] : item.href;
      return { ...item, href: withProjectParam(target, projectId) };
    }),
  }));
}

export function buildRosDock(req) {
  const isInternal = req.auth?.workspace?.plan === 'internal';
  const model = libraryModel({ prefs: req.uiPrefs, entitledApps: req.apps, access: req.ros?.access, isInternal });
  const dockFix = normalizeRosDockLinks(model.dock.map((a) => ({ label: a.name, href: a.route })));
  return model.dock.map((a, i) => {
    const base = { ...a, route: dockFix[i]?.href || a.route };
    return base.id === 'field' ? base : swapNativeApp(base);
  });
}

// Rewrite a destination page model's card routes onto the native pages.
// Returns fresh app objects — the registry entries are shared and must
// never be mutated. Flag off: the page model is returned untouched, so
// behavior is exactly as before the native pages existed.
function withNativeCardRoutes(page) {
  if (!page || !config.rosFullSuite?.enabled) return page;
  return {
    ...page,
    lead: swapNativeApp(page.lead),
    featured: (page.featured || []).map(swapNativeApp),
    groups: (page.groups || []).map((g) => ({ ...g, apps: (g.apps || []).map(swapNativeApp) })),
    primaryGroups: (page.primaryGroups || []).map((g) => ({ ...g, apps: (g.apps || []).map(swapNativeApp) })),
    moreGroups: (page.moreGroups || []).map((g) => ({ ...g, apps: (g.apps || []).map(swapNativeApp) })),
  };
}

// Eliminate duplicate tiles on ROS destination hubs so any route already
// surfaced in primary rosActions (or earlier in the catalog) is not repeated
// 2x-6x under different legacy names. Flag off: returns page untouched.
export function dedupeRosDestinationPage(rawPage, rosActions = []) {
  if (!rawPage || !config.rosFullSuite?.enabled) return rawPage;
  const page = withNativeCardRoutes(rawPage);
  const seen = new Set((rosActions || []).map((t) => canonicalRosBasePath(t.href)));
  const takeUnique = (apps = []) => {
    const out = [];
    for (const app of apps) {
      if (!app) continue;
      const base = canonicalRosBasePath(app.route);
      if (seen.has(base)) continue;
      seen.add(base);
      out.push(app);
    }
    return out;
  };
  const featured = takeUnique(page.featured);
  const primaryGroups = (page.primaryGroups || [])
    .map((g) => ({ ...g, apps: takeUnique(g.apps) }))
    .filter((g) => g.apps.length > 0);
  const moreGroups = (page.moreGroups || [])
    .map((g) => ({ ...g, apps: takeUnique(g.apps) }))
    .filter((g) => g.apps.length > 0);
  return {
    ...page,
    featured,
    primaryGroups,
    moreGroups,
  };
}

// Collapse catalog entries (All Tools & Ask) that resolve to the same ROS
// destination screen, merging alias names and keywords so searching any old
// tool name ("Proposal", "A/R Aging", "Change order") still finds the screen.
export function dedupeRosCatalogEntries(entries = []) {
  if (!Array.isArray(entries) || !config.rosFullSuite?.enabled) return entries;
  const byPath = new Map();
  const orderedKeys = [];
  for (const entry of entries) {
    const app = swapNativeApp(entry?.app);
    if (!app) continue;
    const key = canonicalRosBasePath(app.route);
    if (!byPath.has(key)) {
      byPath.set(key, {
        ...entry,
        app: { ...app, keywords: String(app.keywords || '') },
      });
      orderedKeys.push(key);
    } else {
      const existing = byPath.get(key);
      const extraTokens = [app.name, app.keywords, app.description].filter(Boolean).join(' ');
      existing.app = {
        ...existing.app,
        keywords: `${existing.app.keywords} ${extraTokens}`.trim(),
      };
      if (!existing.moved && entry.moved) {
        existing.moved = entry.moved;
        existing.categoryName = entry.categoryName;
      }
    }
  }
  return orderedKeys.map((k) => byPath.get(k));
}

// F1/B23: flag-off twin of dedupeRosCatalogEntries — collapse entries that point
// at the very same route, merging the dropped names/keywords so search still
// finds the screen by any of its names.
export function dedupeCatalogEntriesByRoute(entries = []) {
  const byRoute = new Map();
  const order = [];
  for (const entry of entries) {
    const route = entry?.app?.route;
    if (!route) { order.push(entry); continue; }
    if (!byRoute.has(route)) { byRoute.set(route, entry); order.push(entry); continue; }
    const keep = byRoute.get(route);
    const extra = [entry.app.name, entry.app.keywords, entry.app.description].filter(Boolean).join(' ');
    keep.app = { ...keep.app, keywords: `${keep.app.keywords || ''} ${extra}`.trim() };
  }
  return order;
}

// Today (D4) outbound links onto the native pages, flag on only: job links
// land on the native job detail, the board fallback on the native jobs
// list, Money Owed on the native invoices/A-R page, approvals on /ros/approvals,
// and proposal drafts on /ros/estimates.
function withNativeTodayLinks(vm, projectId) {
  if (!config.rosFullSuite?.enabled || !vm || !projectId) return vm;
  const rewrite = (v) => {
    if (typeof v === 'string') {
      const job = v.match(/^\/field\/job\?project=(\d+)&job=(\d+)$/);
      if (job) return `/ros/jobs/${job[2]}?project=${job[1]}`;
      if (v === '/field/receivables' || v === '/books/receivables' || v === '/books/ar-aging') {
        return `/ros/money/invoices?project=${projectId}`;
      }
      if (v === '/field/board') return `/ros/jobs?project=${projectId}`;
      if (v === '/pm/owner-approvals') return `/ros/approvals?project=${projectId}`;
      if (v === '/field/proposals') return `/ros/estimates?project=${projectId}&kind=drafts`;
      return v;
    }
    if (Array.isArray(v)) return v.map(rewrite);
    if (v && typeof v === 'object') {
      if (v.action_url === '/field/proposals' && Number.isSafeInteger(Number(v.id))) {
        return { ...v, action_label: 'Review draft',
          action_url: `/ros/estimates?project=${projectId}&kind=drafts&draft=${v.id}` };
      }
      return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, rewrite(val)]));
    }
    return v;
  };
  return rewrite(vm);
}

export default async function libraryRoutes(app) {
  app.addHook('preHandler', async (req, reply) => {
    if (!req.uiLibraryMode) return reply.code(404).send('Not found');
    if (!req.auth) return reply.redirect(`/login?next=${encodeURIComponent(req.url)}`);
  });

  const shell = (req) => {
    const isInternal = req.auth?.workspace?.plan === 'internal';
    const model = libraryModel({ prefs: req.uiPrefs, entitledApps: req.apps, access: req.ros?.access, isInternal });
    model.allApps = catalogLaunchApps(model.allApps);
    const dockFix = normalizeRosDockLinks(model.dock.map((a) => ({ label: a.name, href: a.route })));
    model.dock = model.dock.map((a, i) => {
      const base = { ...a, route: dockFix[i]?.href || a.route };
      return base.id === 'field' ? base : swapNativeApp(base);
    });
    if (config.rosFullSuite?.enabled) {
      model.capture = model.capture.map(swapNativeApp);
      model.workflows = model.workflows.map((w) => ({ ...w, actions: w.actions.map(swapNativeApp) }));
    }
    const libView = req.uiLibraryMode === 'preview' ? resolveView(req.uiPrefs, req.uiLibraryMode) : 'app';
    let libDock = model.dock;
    if (config.rosHomeCenter) {
      libDock = [{ id: 'home-center', name: 'Home', route: '/library', icon: 'home', color: '#1e9e57' }, ...model.dock];
    }
    // tr/lang ride in base so every library view (and layout-library.ejs)
    // renders in the request language — reply.view alone would fall back to
    // the engine's identity translator and leave template labels in English
    // (Batch 2 completion, 2026-12-20; Classic gets this via reply.page).
    return { model, base: { auth: req.auth, tr: translator(req.lang), lang: req.lang, libDock, libDockHome: config.rosHomeCenter === true, libView, currentPath: req.url.split('?')[0] } };
  };

  const rosProjects = async (req) => {
    const wid = req.auth.workspace.id;
    const all = await q('SELECT id, name, domain, brand_key, hidden FROM projects WHERE workspace_id = ? ORDER BY id', [wid])
      .catch(() => q('SELECT id, name, domain, brand_key FROM projects WHERE workspace_id = ? ORDER BY id', [wid]))
      .catch(() => q('SELECT id, name, domain FROM projects WHERE workspace_id = ? ORDER BY id', [wid]).catch(() => []));
    const visible = all.filter((p) => !Number(p.hidden));
    const want = Number(req.query?.project || req.cookies?.rh_project || 0);
    const project = all.find((p) => p.id === want) || visible[0] || null;
    return { projects: visible, project };
  };

  app.get('/library', async (req, reply) => {
    const { model, base } = shell(req);
    const query = typeof req.query?.q === 'string' ? req.query.q.trim().slice(0, 120) : '';
    const destinations = destinationSummary(model.allApps, { access: req.ros?.access });
    const { projects, project } = await rosProjects(req);
    const links = learnLinks(req,project?.id);
    if (!query) {
      const pmHome = project && req.apps?.has('pm') &&
        pmRights(req,await permissionsFor({workspaceId:req.auth.workspace.id,projectId:project.id,userId:req.auth.user.id})).view
          ? '/pm/home?project='+project.id : null;
      // App Shelf pages (2026-12-14): the person's saved screens, or the default
      // screens for the project's trade when they have never customized. Tiles are
      // registry apps; swapNativeApp points them at the native ROS pages and the
      // project rides along, exactly like the destination cards.
      const shelfTrade = project?.brand_key === 'crr' ? 'roofing' : 'default';
      const isInternal = req.auth?.workspace?.plan === 'internal';
      const layout = shelfLayout({
        prefs: req.uiPrefs, tradeKey: shelfTrade, entitledApps: req.apps,
        access: req.ros?.access, isInternal,
      });
      const shelfPages = layout.pages.map((page) => ({
        name: page.name,
        apps: page.apps.map((a) => {
          const swapped = swapNativeApp({ ...a });
          return { ...swapped, href: withProjectParam(swapped.route, project?.id) };
        }),
      }));
      const screens = await homeScreens(req, project, links);
      reply.header('Cache-Control','private, no-store');
      if (config.rosHomeCenter && project) {
        // Business-center Home (2026-12-19 redesign): heartbeat sections from
        // live data, then the person's app screens. The games carousel
        // (home-screens) is not part of Home - Play & Learn and Market
        // Campaign stay reachable from All Tools only.
        const homeCenter = await loadHomeCenterData({ workspaceId: req.auth.workspace.id, project, lang: req.lang });
        const centerLocals = withRosLayoutProjects({ ...base, ...links, homeCenter, pmHome, title: 'Home', model, destinations, shelfPages, palette: getBrandPaletteTokens(project) }, projects, project?.id);
        return reply.view('library/home-center.ejs', centerLocals, { layout: 'layout-library.ejs' });
      }
      const locals = withRosLayoutProjects({ ...base, ...links, screens, pmHome, title: 'ROS', model, destinations, shelfPages, palette: getBrandPaletteTokens(project) }, projects, project?.id);
      return reply.view('library/home-ros.ejs', locals, { layout: 'layout-library.ejs' });
    }
    const terms = query.toLowerCase().split(/\s+/);
    const matches = (value) => terms.every((term) => value.toLowerCase().includes(term));
    const apps = model.allApps.filter((a) => matches([a.name, a.description, a.keywords].join(' '))).map(swapNativeApp)
      .map((a) => harnessCardApp(a, project?.id));
    const workflows = model.workflows.filter((w) => matches([w.name, w.blurb, ...w.actions.map((a) => a.description)].join(' ')));
    // withRosLayoutProjects, like every other library render: the search
    // results once shipped without the projects list, so the shared top bar
    // rendered with no business switcher at all.
    const searchLocals = withRosLayoutProjects({ ...base, ...learnSearch(links,query), project, title: 'Your apps', model, query, apps, workflows, destinations: destinations.filter((d) => matches(d.name + ' ' + d.tagline)) }, projects, project?.id);
    return reply.view('library/home.ejs', searchLocals, { layout: 'layout-library.ejs' });
  });

  app.get('/library/app/today', async (req, reply) => {
    const { base } = shell(req);
    const wid = req.auth.workspace.id;
    const { projects, project } = await rosProjects(req);
    const data = project ? await loadTodayData({ workspaceId: wid, project }) : {};
    const vm = withNativeTodayLinks(buildDeterministicTodayViewModel({ projectRecord: project, ...data }), project?.id);
    Object.assign(vm,learnLinks(req,project?.id));
    if (project && config.rosFullSuite?.enabled && isWorkspaceOwner(req) && req.apps?.has('field') && req.apps?.has('crm')) {
      vm.showWorkLog = true;
      vm.pulse = { items: await dueBriefs({ workspaceId: wid, projectId: project.id, userId: req.auth.user.id, canMoney: true }) };
    }
    // Day 1 (Dec 20, 2026): same setup banner / zero-data CTA as /ros/today.
    let setupBanner = null, setupCta = false;
    try {
      if (project && ['owner', 'admin'].includes(req.auth.user?.role)) {
        const { getWizard, setupBanner: bannerFor } = await import('../saas/onboarding-wizard.js');
        const wiz = await getWizard({ workspaceId: wid, projectId: project.id });
        if (wiz) setupBanner = bannerFor(wiz); else setupCta = true;
        const zeroData = !(data.jobs?.length || data.invoices?.length || data.calls?.length || data.appointments?.length || data.events?.length);
        if (zeroData && !setupBanner) setupCta = true;
        vm.zeroData = zeroData;
      }
    } catch { /* setup CTA is best-effort */ }
    const locals = withRosLayoutProjects({ ...base, ...learnLinks(req,project?.id), setupBanner, setupCta, ...buildTodayRouteLocals({ project, auth: req.auth, query: req.query || {}, vm }) }, projects, project?.id);
    if (config.rosHomeCenter && project) {
      const todayCenter = await loadTodayCenterData({ workspaceId: wid, project, lang: req.lang });
      return reply.view('ros/today-center.ejs', {
        ...locals, todayCenter,
        libView: 'app', appName: 'RankHub', libTitle: 'Today', activeDock: 'today',
        uiMode: req.auth.user?.ui_mode === 'advanced' ? 'advanced' : 'simple', libBack: true,
      }, { layout: 'layout-library.ejs' });
    }
    return reply.view('ros/today.ejs', {
      ...locals,
      libView: 'app', appName: 'RankHub', libTitle: 'Today', activeDock: 'today',
      uiMode: req.auth.user?.ui_mode === 'advanced' ? 'advanced' : 'simple', libBack: true,
    }, { layout: 'layout-library.ejs' });
  });

  app.get('/library/app/:id', async (req, reply) => {
    const { model, base } = shell(req);
    const id = req.params.id;
    const rawPage = destinationPage(id, model.allApps, { access: req.ros?.access });
    if (!rawPage) return reply.code(404).send('Not found');
    const { projects, project } = await rosProjects(req);
    const links = learnLinks(req, project?.id);
    const businessTools = config.rosFullSuite?.enabled && links.learnHref ? ownerDirectory(req, project?.id) : [];
    const trainingEntries = [...learningTools(links), ...businessTools].map((app) => ({
      app,
      destinationName: app.route.startsWith('/ros/grow/') ? 'Grow' : 'Today',
      moved: false,
    }));
    const screens = await homeScreens(req, project, links);
    reply.header('Cache-Control', 'private, no-store');
    const locals = withRosLayoutProjects({ ...base, ...links, screens, title: rawPage.destination.name, libBack: true }, projects, project?.id);
    const launchAllowed = Boolean(config.rosFullSuite?.enabled && project && canLaunch(req));
    if (id === 'grow' && config.rosFullSuite?.enabled && project) {
      locals.strategyCards = strategyCards(req, project.id);
    }
    if (id === 'grow' && config.rosFullSuite?.enabled && project && showJourney(req)) {
      locals.journeyId = project.id;
    }
    if (id === 'grow' && launchAllowed) locals.launchId = project.id;
    if (id === 'grow' && config.rosFullSuite?.enabled && config.rosFullSuite?.twin && project && directOwner(req.auth) && req.apps?.has('seo') && req.apps?.has('crm') && req.ros?.access?.grow === 'full') {
      locals.twinId = project.id;
    }
    if (config.rosFullSuite?.enabled && project) {
      locals.rosActions = buildRosDestinationTiles(id, project.id, {
        apps: req.apps,
        ros: req.ros,
        isOwner: directOwner(req.auth),
        canEditJobs: req.ros?.access?.[id] !== 'view',
        canLaunchSite: launchAllowed,
        appendProjectQuery: Boolean(req.query?.project) || projects.length > 1 || id === 'grow' || id === 'jobs',
      });
    }
    const page = harnessCardPage(config.rosFullSuite?.enabled
      ? dedupeRosDestinationPage(rawPage, locals.rosActions || [])
      : withNativeCardRoutes(rawPage), project?.id);
    const layout = { layout: 'layout-library.ejs' };
    if (id === 'ask') {
      const qTerm = typeof req.query?.q === 'string' ? req.query.q.trim() : '';
      if (qTerm && config.rosFullSuite?.enabled) {
        const params = new URLSearchParams();
        if (project?.id) params.set('project', String(project.id));
        params.set('q', qTerm);
        return reply.redirect(`/ros/ask?${params.toString()}`);
      }
      const rawSearch = searchEntries(model.allApps);
      const search = config.rosFullSuite?.enabled
        ? {
            ...rawSearch,
            entries: dedupeRosCatalogEntries([...trainingEntries, ...rawSearch.entries]),
            suggestions: (() => {
              const seenSug = new Set();
              return rawSearch.suggestions.map(swapNativeApp).filter((a) => {
                const k = canonicalRosBasePath(a?.route);
                if (seenSug.has(k)) return false;
                seenSug.add(k);
                return true;
              });
            })(),
            aiShortcuts: dedupeRosCatalogEntries(rawSearch.aiShortcuts),
          }
        : rawSearch;
      if (search?.entries) search.entries = search.entries.map((e) => ({ ...e, app: harnessCardApp(e.app, project?.id) }));
      return reply.view('library/ask.ejs', { ...locals, search, askQ: qTerm }, layout); // F1/B15
    }
    if (id === 'all-tools') {
      const rawEntries = indexEntries(model.allApps);
      const entries = (config.rosFullSuite?.enabled
        ? dedupeRosCatalogEntries([...trainingEntries, ...rawEntries])
            .sort((a, b) => a.app.name.localeCompare(b.app.name))
        : dedupeCatalogEntriesByRoute(rawEntries)).map((e) => ({ ...e, app: harnessCardApp(e.app, project?.id) }));
      return reply.view('library/all-tools.ejs', {
        ...locals, entries, isOwner: req.ros?.roleKey === 'owner',
      }, layout);
    }
    const seat = req.ros?.role?.todayVariant || (req.auth.user.role === 'owner' ? 'owner' : null);
    const panel = id === 'today' && seat ? CONSOLES[seat] : null;
    const available = new Set(model.allApps.map((a) => a.route));
    const live = (item) => item.source.type === 'screen' && available.has(item.source.route);
    const today = panel ? { title: panel.title, attention: panel.attention.filter(live),
      scorecard: panel.scorecard.filter(live), statements: (panel.statements || []).filter((s) => available.has(s.route)) } : null;
    const moved = req.query?.moved;
    const movedNote = Object.hasOwn(MOVED_NOTES, moved) ? MOVED_NOTES[moved] : null;
    return reply.view('library/app-home.ejs', { ...locals, page, movedNote, console: today }, layout);
  });

  app.get('/library/search', async (req, reply) => reply.redirect('/library/app/ask'));
  app.get('/library/all', async (req, reply) => reply.redirect('/library/app/all-tools'));
  app.get('/library/category/:id', async (req, reply) => {
    const id = req.params.id;
    if (!Object.hasOwn(CATEGORY_DESTINATION, id)) return reply.code(404).send('Not found');
    return reply.redirect(`/library/app/${CATEGORY_DESTINATION[id]}?moved=${encodeURIComponent(id)}`);
  });

  const ownerOnly = async (req, reply) => {
    if (req.ros?.roleKey !== 'owner') return reply.code(404).send('Not found');
  };

  app.get('/library/roles', { preHandler: ownerOnly }, async (req, reply) => {
    const wid = req.auth.workspace.id;
    const { base } = shell(req);
    const [matrix, members, assignments] = await Promise.all([
      getRoleMatrix(wid),
      q('SELECT id, email, name, role FROM users WHERE workspace_id = ? AND deactivated_at IS NULL ORDER BY email', [wid]),
      listAssignments(wid),
    ]);
    return reply.view('library/roles.ejs', {
      ...base, title: 'Roles & access', matrix, members,
      assigned: (m) => assignments.get(m.id) || '',
      saved: req.query?.saved === 'roles' ? 'Team roles saved.' : req.query?.saved === 'access' ? 'App access saved.' : '',
      destinations: DESTINATIONS.map((d) => d.id),
      libBack: true,
    }, { layout: 'layout-library.ejs' });
  });

  app.post('/library/roles', { preHandler: ownerOnly }, async (req, reply) => {
    const wid = req.auth.workspace.id;
    const body = req.body || {};
    const matrix = await getRoleMatrix(wid);
    await txRetry(async (db) => {
      for (const role of matrix) {
        if (role.key === 'owner') continue;
        if (!DESTINATIONS.every((d) => ['full', 'view', 'hidden'].includes(body[`access.${role.key}.${d.id}`]))) {
          const err = new Error('Each app needs an access level.');
          err.statusCode = 400;
          throw err;
        }
        const access = Object.fromEntries(DESTINATIONS.map(({ id }) => [id, body[`access.${role.key}.${id}`]]));
        await setRoleAccess(wid, role.key, { access, approvals: role.approvals }, db.run);
      }
    });
    return reply.redirect('/library/roles?saved=access');
  });

  app.post('/library/roles/assign', { preHandler: ownerOnly }, async (req, reply) => {
    const wid = req.auth.workspace.id;
    const body = req.body || {};
    await txRetry(async (db) => {
      const members = await db.all('SELECT id, role FROM users WHERE workspace_id = ?', [wid]);
      for (const m of members) {
        if (m.role === 'owner') continue;
        if (!Object.hasOwn(body, `role.${m.id}`)) continue;
        const key = String(body[`role.${m.id}`] || '');
        if (key && (!roleByKey(key) || key === 'owner')) {
          const err = new Error('Choose an available role.');
          err.statusCode = 400;
          throw err;
        }
        await setAssignment(wid, m.id, key || null, db.run);
      }
    });
    return reply.redirect('/library/roles?saved=roles');
  });

  app.get('/library/workflow/:id', async (req, reply) => {
    const { model, base } = shell(req);
    const workflow = model.workflows.find((w) => w.id === req.params.id);
    if (!workflow) return reply.code(404).send('Not found');
    return reply.view('library/workflow.ejs', { ...base, title: workflow.name, workflow, libBack: true }, { layout: 'layout-library.ejs' });
  });

  app.get('/library/dock', async (req, reply) => {
    const { model, base } = shell(req);
    const inDock = new Set(model.dockIds);
    return reply.view('library/dock.ejs', {
      ...base, title: 'Your dock', dock: model.dock, dockMax: DOCK_MAX,
      addable: model.allApps.filter((a) => a.curated && !inDock.has(a.id)),
      libBack: true,
    }, { layout: 'layout-library.ejs' });
  });

  // Edit screens (App Shelf pages): the person's screens as an editable list plus
  // the picker of apps they may add. The picker is shell()'s model.allApps - the
  // same allowed set the library itself offers (discoverable, entitled, role-open),
  // so it can only list apps that resolve to a real page for this person.
  app.get('/library/shelf', async (req, reply) => {
    const { model, base } = shell(req);
    const { projects, project } = await rosProjects(req);
    const isInternal = req.auth?.workspace?.plan === 'internal';
    const layout = shelfLayout({
      prefs: req.uiPrefs, tradeKey: project?.brand_key === 'crr' ? 'roofing' : 'default',
      entitledApps: req.apps, access: req.ros?.access, isInternal,
    });
    const shelfJson = JSON.stringify({
      pages: layout.pages.map((p) => ({ name: p.name, apps: p.apps.map((a) => a.id) })),
      picker: model.allApps.map((a) => ({ id: a.id, name: a.name, category: a.category })),
    }).replace(/</g, '\\u003c');
    const locals = withRosLayoutProjects({
      ...base, title: 'Edit screens', layout, picker: model.allApps, shelfJson,
      saved: req.query?.saved === '1' ? 'Your screens are saved.' : '', libBack: true,
    }, projects, project?.id);
    if (config.rosHomeCenter) {
      const centerJson = JSON.stringify({
        pages: layout.pages.map((p) => ({ name: p.name, apps: p.apps.map((a) => a.id) })),
        picker: model.allApps.map((a) => ({ id: a.id, name: a.name, icon: a.icon, color: a.color, iconHtml: icon(a.icon || 'apps', 21) })),
      }).replace(/</g, '\\u003c');
      return reply.view('library/shelf-edit-center.ejs', { ...locals, shelfJson: centerJson }, { layout: 'layout-library.ejs' });
    }
    return reply.view('library/shelf-edit.ejs', locals, { layout: 'layout-library.ejs' });
  });

  app.post('/library/shelf', async (req, reply) => {
    let pages;
    try { pages = JSON.parse(String(req.body?.pages_json || '')); } catch {
      const err = new Error('That screen layout could not be read. Nothing was saved.');
      err.statusCode = 400;
      throw err;
    }
    if (!Array.isArray(pages)) {
      const err = new Error('That screen layout could not be read. Nothing was saved.');
      err.statusCode = 400;
      throw err;
    }
    await setShelfPages(req.auth.workspace.id, req.auth.user.id, pages);
    return reply.redirect('/library/shelf?saved=1');
  });

  app.post('/library/shelf/reset', async (req, reply) => {
    await setShelfPages(req.auth.workspace.id, req.auth.user.id, null);
    return reply.redirect('/library/shelf?saved=1');
  });

  app.post('/library/pins', async (req, reply) => {
    const wid = req.auth.workspace.id; const uid = req.auth.user.id;
    const prefs = await getPrefs(wid, uid);
    let dock = [...prefs.dock];
    const action = String(req.body?.action || '');
    const appId = String(req.body?.app_id || '');
    if (action === 'reset') dock = [...DEFAULT_DOCK];
    else if (action === 'remove') dock = dock.filter((id) => id !== appId);
    else if (action === 'add') {
      const { model } = shell(req);
      if (model.allApps.some((a) => a.curated && a.id === appId) && !dock.includes(appId)) dock.push(appId);
    }
    await setDock(wid, uid, dock);
    return reply.redirect('/library/dock');
  });

  app.post('/library/view', async (req, reply) => {
    const view = req.body?.view === 'classic' ? 'classic' : 'app';
    await setView(req.auth.workspace.id, req.auth.user.id, view);
    if (view === 'app') {
      const nextApp = safeRedirect(req.body?.next, '/library');
      if (nextApp.startsWith('/library') || nextApp.startsWith('/ros')) return reply.redirect(nextApp);
      if (config.rosFullSuite?.enabled && nextApp && nextApp !== '/overview') {
        const { rosNativeHref } = await import('../ros/ros-native-links.js');
        const mapped = rosNativeHref(nextApp);
        if (mapped && mapped !== nextApp) return reply.redirect(mapped);
      }
      return reply.redirect('/library');
    }
    await q("UPDATE users SET ui_mode = 'advanced' WHERE id = ? AND workspace_id = ?", [req.auth.user.id, req.auth.workspace.id]);
    const next = safeRedirect(req.body?.next, '/overview');
    return reply.redirect(next.startsWith('/library') ? '/overview' : next);
  });
}
