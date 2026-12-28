// App registry (App Library Phase 1, 2026-11-30): the single data-driven map from the
// product's existing tools to employee-facing "apps". Spec: build spec §§1-3 (vault:
// rankhub-app-library-build-spec-2026-11-30.md); design: rankhub-app-view-brainstorm.
//
// The registry is BUILT from the IA catalog (src/ia.js TOOLKITS) at module load, so a tool
// added to the catalog can never silently become an orphan: the coverage test
// (test/ui.app-registry.pure.test.js) asserts every catalog tool route is covered here,
// every settings page is covered, and every handler-only registry key has a written
// disposition below. Curated apps (the ones the library leads with) are declared in this
// file; every other catalog tool becomes a generated app in its category, so nothing is
// ever removed for simplicity - it is organised (owner design directive, 2026-11-30).
//
// An app: { id, name, icon, color, category, alsoIn[], route, badge (declared source key
// or null - DECLARED ONLY in Phase 1, counts are Phase 2), tiers, keywords, curated,
// gated (ship-gate key or null: gated apps are registered but hidden until the gate
// clears), toolkit (the product app the route belongs to, for entitlement filtering) }.
import { TOOLKITS, SETTINGS_PAGES, allTools, canonicalKey } from '../ia.js';

// ---- Categories (spec §2). `lead` names the curated app that fronts the box. ----
export const CATEGORIES = [
  { id: 'field-ops', title: 'Field Ops', tagline: 'Jobs, crews and the day\u2019s work', lead: 'field' },
  { id: 'sales', title: 'Sales', tagline: 'Customers, estimates and signed work', lead: 'customers' },
  { id: 'marketing', title: 'Marketing', tagline: 'Get found, get called', lead: 'seo-optimizer' },
  { id: 'money', title: 'Money', tagline: 'Invoices, payments and the books', lead: 'invoices' },
  { id: 'office', title: 'Office', tagline: 'Messages, calls and paperwork', lead: 'messages' },
  { id: 'ai', title: 'AI', tagline: 'Work the AI drafts for you', lead: 'ai-visibility' },
];
const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));

// The Capture set (spec §1): a cross-category strip, not a category. Members are app ids.
export const CAPTURE_SET = ['camera', 'photos', 'measure', 'forms', 'notes'];

// iOS-style tile colours (soft, restrained; the shell accent stays amber - spec §3 and
// the owner design directive: one accent, used sparingly, on a mostly neutral surface).
const COLOR = {
  green: '#2f9e44', blue: '#2563eb', teal: '#0e9aa7', amber: '#e8590c', purple: '#9333ea',
  pink: '#d6336c', indigo: '#5b5bd6', slate: '#64748b', red: '#d92d20', cyan: '#0891b2',
};

// ---- Category mapping for generated apps -------------------------------------------
// Default by toolkit; a section override beats the toolkit default; a tool override
// (keyed by canonical `toolkit/slug`) beats both. This table is the only place the
// mapping lives - the coverage test fails if a catalog tool lands nowhere.
const TOOLKIT_CATEGORY = {
  field: 'field-ops', pm: 'field-ops',
  crm: 'sales', books: 'money', reports: 'money',
  seo: 'marketing', traffic: 'marketing', local: 'marketing', content: 'marketing',
  ads: 'marketing', pr: 'marketing', social: 'marketing',
  ai: 'ai', concierge: 'office', apps: 'office', assets: 'office',
};
const SECTION_CATEGORY = {
  'field/Sales': 'sales', 'field/Money': 'money',
  'field/Resources': 'office', 'field/Integrations': 'office', 'field/Settings': 'office',
  'crm/Messages': 'office', 'crm/Calendars': 'office', 'crm/Marketing': 'marketing',
  'crm/Automation': 'office', 'crm/AI Employee': 'ai', 'crm/Sites': 'marketing',
  'crm/Reviews': 'marketing', 'crm/Memberships': 'office', 'crm/Phone': 'office',
  'crm/Reporting': 'money', 'crm/Setup': 'office', 'crm/Dashboard': 'office',
};
const TOOL_CATEGORY = {
  'crm/tasks': 'office', 'crm/objects': 'office', 'crm/payments': 'money',
  'crm/contracts': 'sales', 'crm/ads-report': 'marketing', 'crm/trigger-links': 'marketing',
  'crm/qr-codes': 'marketing', 'crm/custom-fields': 'office',
};

// Tiers (spec §6): Simple hides the Marketing and AI boxes; everything else is 'full'
// only where the surface is genuinely a power tool. Phase 1 only records the field -
// the Simple-mode filter is Phase 4. Default: both tiers.
function tiersFor(category) {
  return category === 'marketing' || category === 'ai' ? ['full'] : ['simple', 'full'];
}

// Badge sources (spec §3): DECLARED here, computed in Phase 2. An app with a badge key
// shows no number until Phase 2 wires the source.
export const BADGE_SOURCES = {
  aging_needs_bid: 'Jobs sitting in Needs Bid',
  unread_messages: 'Unread customer messages',
  missed_calls_today: 'Missed calls today',
  unreplied_reviews: 'Reviews waiting for a reply',
  overdue_followups: 'Follow-ups past due',
  overdue_invoices: 'Overdue invoices (Get Paid workflow)',
};

// ---- Curated apps -------------------------------------------------------------------
// The apps the library leads with (brainstorm §"The apps"). `name` is employee language
// (owner directive: plain words, never internal codenames). Routes are the tools' real
// routes - an app opens the existing page, unchanged, in the app shell.
const CURATED = [
  // Field Ops
  { id: 'field', description: 'See today’s field work', name: 'Field', icon: 'home', color: COLOR.green, category: 'field-ops', route: '/field/home', keywords: 'today route map crews day' },
  { id: 'jobs', description: 'Find a job or start a work order', name: 'Jobs', icon: 'jobs', color: COLOR.blue, category: 'field-ops', route: '/field/board', badge: 'aging_needs_bid', keywords: 'board work orders needs bid schedule jobs' },
  { id: 'schedule', description: 'Check the crew schedule', name: 'Schedule', icon: 'calendar', color: COLOR.teal, category: 'field-ops', route: '/field/calendar', keywords: 'calendar dispatch crews when' },
  { id: 'photos', description: 'Find and organize job photos', name: 'Photos', icon: 'image', color: COLOR.purple, category: 'field-ops', route: '/field/photos', alsoIn: ['capture'], keywords: 'pictures job photos camera roll' },
  { id: 'camera', description: 'Take a job photo', name: 'Camera', icon: 'camera', color: COLOR.slate, category: 'field-ops', route: '/field/camera', keywords: 'take photo video capture' },
  { id: 'inspections', description: 'Open an inspection checklist', name: 'Inspections', icon: 'audit', color: COLOR.cyan, category: 'field-ops', route: '/field/checklists', keywords: 'checklists roof inspection walkthrough forms' },
  { id: 'forms', description: 'Fill out job paperwork', name: 'Forms', icon: 'doc', color: COLOR.slate, category: 'field-ops', route: '/field/job-forms', keywords: 'safety forms job forms paperwork fill' },
  { id: 'measure', description: 'Open roof, plan and room measurements', name: 'Measure', icon: 'ruler', color: COLOR.indigo, category: 'field-ops', route: '/field/measure', alsoIn: ['capture'], keywords: 'roof measurement squares imagery plan takeoff room scan lidar 3d scan exterior floor area GLA insurance estimate Cotality Xactimate sketch floor plan' },
  { id: 'scan', description: 'Open room measurements', name: 'Scan', icon: 'plans', color: COLOR.indigo, category: 'field-ops', route: '/field/measure?step=jobs&next=floor', alsoIn: ['capture'], keywords: 'room scan lidar 3d scan measure', browseAlias: true, note: 'Choose a job to open its room sketch and capture or import a scan.' },
  { id: 'crew', description: 'Review crew hours', name: 'Crew & Timesheets', icon: 'time', color: COLOR.teal, category: 'field-ops', route: '/field/timesheets', keywords: 'timesheets hours crew labor payroll' },
  { id: 'facilities', description: 'Manage facility maintenance and task cards', name: 'Facilities', icon: 'home', color: COLOR.teal, category: 'field-ops', route: '/field/facility', keywords: 'facility facilities maintenance buildings properties task cards congregation hall upkeep janitor' },
  // Sales
  { id: 'customers', description: 'Find a customer', name: 'Customers', icon: 'users', color: COLOR.blue, category: 'sales', route: '/crm/contacts', keywords: 'crm contacts customers people companies' },
  { id: 'pipeline', description: 'Review open deals', name: 'Pipeline', icon: 'deals', color: COLOR.green, category: 'sales', route: '/crm/opportunities', keywords: 'deals pipeline opportunities stages sales' },
  { id: 'estimates', description: 'Prepare a price estimate', name: 'Estimates', icon: 'calc', color: COLOR.amber, category: 'sales', route: '/field/estimates', keywords: 'estimates quotes pricing bids sketch' },
  { id: 'estimate-assist', description: 'Build a quote from measurements', name: 'Estimate Assist', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/field/estimator', alsoIn: ['sales'], keywords: 'estimator build a quote ai assist takeoff' },
  { id: 'proposals', description: 'Prepare a customer proposal', name: 'Proposals', icon: 'proposals', color: COLOR.indigo, category: 'sales', route: '/field/proposals', keywords: 'proposals good better best present' },
  { id: 'contracts', description: 'Review agreements and signatures', name: 'Contracts', icon: 'doc', color: COLOR.slate, category: 'sales', route: '/crm/contracts', keywords: 'contracts e-sign signatures agreements sign' },
  // Marketing
  { id: 'seo-optimizer', description: 'Review website fixes', name: 'SEO Optimizer', icon: 'seo', color: COLOR.green, category: 'marketing', route: '/seo/optimizer', keywords: 'seo fixes optimizer rankings website fixes' },
  { id: 'google-business', description: 'Check your Google listing', name: 'Google Business', icon: 'local', color: COLOR.blue, category: 'marketing', route: '/local/dashboard', keywords: 'google business profile gbp maps listing' },
  { id: 'reviews', description: 'Read and reply to reviews', name: 'Reviews', icon: 'reports', color: COLOR.amber, category: 'marketing', route: '/local/reviews', badge: 'unreplied_reviews', keywords: 'reviews stars ratings reply google reviews' },
  { id: 'ads', description: 'Manage ad campaigns', name: 'Ads', icon: 'ads', color: COLOR.red, category: 'marketing', route: '/ads/get-started', keywords: 'ads advertising google ads lsa campaigns' },
  { id: 'social', description: 'Plan social posts', name: 'Social', icon: 'social', color: COLOR.pink, category: 'marketing', route: '/social/dashboard', keywords: 'social facebook instagram posts planner' },
  { id: 'directories', description: 'Check business listings', name: 'Directory Listings', icon: 'connections', color: COLOR.teal, category: 'marketing', route: '/seo/directory-tracker', keywords: 'directories listings citations yelp bbb tracker' },
  { id: 'citations', description: 'Work your citation targets', name: 'Citations', icon: 'connections', color: COLOR.teal, category: 'marketing', route: '/seo/citations', keywords: 'citations targets aeo listings submitted prepared packet index review' },
  { id: 'website', description: 'Edit your website', name: 'Website', icon: 'content', color: COLOR.cyan, category: 'marketing', route: '/crm/sites', keywords: 'website sites pages builder' },
  // Money
  { id: 'invoices', description: 'Review the invoice', name: 'Invoices', icon: 'payments', color: COLOR.green, category: 'money', route: '/crm/payments', keywords: 'invoices billing payments documents send invoice' },
  { id: 'payments', description: 'Check payments received', name: 'Payments', icon: 'money', color: COLOR.teal, category: 'money', route: '/field/payments', keywords: 'payments take payment card deposits received' },
  { id: 'job-costing', description: 'See what a job earned', name: 'Job Costing', icon: 'chart', color: COLOR.indigo, category: 'money', route: '/field/profit', keywords: 'job profit costing margin per job' },
  { id: 'financing', description: 'Connect a financing provider', name: 'Financing', icon: 'billing', color: COLOR.blue, category: 'money', route: '/settings/connectors', keywords: 'financing goodleap loans connect provider' },
  { id: 'expenses', description: 'Record a job expense', name: 'Expenses', icon: 'cart', color: COLOR.amber, category: 'money', route: '/field/expenses', keywords: 'expenses receipts costs spending' },
  { id: 'money-reports', description: 'Open financial reports', name: 'Reports', icon: 'reports', color: COLOR.slate, category: 'money', route: '/reports/my-reports', keywords: 'reports statements profit loss books reports' },
  // Office
  { id: 'messages', description: 'Read customer conversations', name: 'Messages', icon: 'inbox', color: COLOR.blue, category: 'office', route: '/crm/conversations', badge: 'unread_messages', keywords: 'messages texts inbox conversations sms' },
  { id: 'calls', description: 'Check calls and voicemail', name: 'Calls', icon: 'phone', color: COLOR.green, category: 'office', route: '/crm/phone?tab=calls', badge: 'missed_calls_today', keywords: 'calls phone numbers voicemail recordings missed' },
  { id: 'ai-receptionist', description: 'Review phone answering settings', name: 'AI Receptionist', icon: 'ai', color: COLOR.purple, category: 'office', route: '/field/ai-receptionist', alsoIn: ['ai'], keywords: 'ai receptionist answering phone calls agent' },
  { id: 'calendar', description: 'Check booked appointments', name: 'Calendar', icon: 'calendar', color: COLOR.red, category: 'office', route: '/crm/calendars', keywords: 'calendar appointments bookings schedule' },
  { id: 'tasks', description: 'Plan your follow-ups', name: 'Tasks', icon: 'tasks', color: COLOR.amber, category: 'office', route: '/crm/tasks', badge: 'overdue_followups', alsoIn: ['sales'], keywords: 'tasks follow-ups to-do reminders' },
  { id: 'flows', description: 'Automate follow-ups, reminders and review requests', name: 'Flows', icon: 'workflow', color: COLOR.purple, category: 'office', route: '/flows', keywords: 'flows automations automation workflows triggers follow-ups reminders drafts' },
  { id: 'docs', description: 'Find job documents', name: 'Docs', icon: 'doc', color: COLOR.slate, category: 'office', route: '/field/documents', keywords: 'docs documents drive files paperwork' },
  { id: 'notes', description: 'Write a note', name: 'Notes', icon: 'doc', color: COLOR.amber, category: 'office', route: '/notes', alsoIn: ['capture'], keywords: 'notes polymath second brain write note' },
  { id: 'team', description: 'Manage crew members', name: 'Team', icon: 'users', color: COLOR.teal, category: 'office', route: '/field/team', keywords: 'team people roles permissions staff' },
  { id: 'settings', description: 'Change workspace settings', name: 'Settings', icon: 'settings', color: COLOR.slate, category: 'office', route: '/settings', keywords: 'settings workspace company members plan' },
  // AI
  { id: 'ai-visibility', description: 'Check how AI describes your business', name: 'AI Visibility', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/ai/visibility', keywords: 'ai visibility chatgpt search ai answers brand' },
  { id: 'research-engine', description: 'Draft FAQ, cost and what-happens-next pages from your SOPs for research queries — owner review queue, never auto-published', name: 'Research Content Engine', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/content/research-engine', alsoIn: ['marketing'], keywords: 'research content engine faq cost pages ai overviews brain sops drafts review queue' },
  { id: 'aeo-pack', description: 'GBP-first AEO report: profile completeness, review velocity, citations, AI search performance', name: 'AEO Pack', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/ai/aeo-pack', alsoIn: ['marketing'], keywords: 'aeo pack gbp google business reviews citations search console generative ai overviews' },
  { id: 'ai-fix-it', description: 'Review suggested website fixes', name: 'AI Fix-It', icon: 'wrench', color: COLOR.green, category: 'ai', route: '/seo/ai-optimizer', keywords: 'ai optimizer fix queue apply drafts website' },
  { id: 'review-responder', description: 'Draft replies to reviews', name: 'Review Responder', icon: 'reports', color: COLOR.amber, category: 'ai', route: '/local/gbp-agent', keywords: 'ai review replies responder drafts posts gbp agent' },
  { id: 'lead-responder', description: 'Manage automated lead replies', name: 'Lead Responder', icon: 'inbox', color: COLOR.blue, category: 'ai', route: '/crm/ai-employee', keywords: 'ai employee lead responder conversation ai replies' },
  // Agent Library (flag AGENT_LIBRARY, migration 830): a flag-gated registration —
  // the app exists in the registry only when the flag is on, the same treatment as
  // the flag-gated handler keys noted below. Default env: absent, counts unchanged.
  ...(process.env.AGENT_LIBRARY === '1' ? [{ id: 'agent-library', description: 'Save an agent once, hire it into any project', name: 'Agent Library', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/agents', alsoIn: ['office'], keywords: 'agents agent library hire ai team packages brief saved agents' }] : []),
  // Harness Tab (flag HARNESS_TAB): the unified Harness home — same flag-gated
  // registration treatment as the Agent Library above. Default env: absent.
  ...(process.env.HARNESS_TAB === '1' ? [{ id: 'harness', description: 'Run the business\u2019s AI from one place: brief, approvals, work log, policy, API keys, SOPs, Brain and agent org', name: 'Harness', icon: 'ai', color: COLOR.purple, category: 'ai', route: '/harness', alsoIn: ['office'], keywords: 'harness ai brief approvals work log policy api keys sops brain agent org mcp' }] : []),
  // Net Life Stage NL-A (flag NET_LIFE): the per-seat personal layer — same
  // flag-gated registration treatment. Default env: absent. The route is the
  // seat's OWN Net Life in both shells (/net-life, /ros/net-life).
  ...(process.env.WEBSITE_BUILDER === '1' ? [{ id: 'sites', description: 'Build a stunning website from a template and edit it by chatting with the AI — every change undoable, publish when ready', name: 'Website Builder', icon: 'ai', color: COLOR.blue, category: 'ai', route: '/sites', alsoIn: ['office'], keywords: 'website builder sites templates landing page publish web design editor' }] : []),
  ...(process.env.NET_LIFE === '1' ? [{ id: 'net-life', description: 'Your personal layer: net worth and the wheel of life, the debt board, goals, budget, habits and commitments — yours alone, never workspace-shared', name: 'Net Life', icon: 'ai', color: COLOR.green, category: 'ai', route: '/net-life', alsoIn: ['office'], keywords: 'net life net worth wheel of life debt payoff goals budget habits commitments personal finance life coach' }] : []),
];

// Each workflow links to existing tools in task order. Steps are registry app ids.
export const WORKFLOWS = [
  { id: 'start-a-job', name: 'Start a Job', icon: 'plus', color: COLOR.green, phase: 3, blurb: 'Find the job, document the site and schedule the crew.', steps: ['jobs', 'camera', 'schedule'] },
  { id: 'win-the-job', name: 'Win the Job', icon: 'proposals', color: COLOR.blue, phase: 4, blurb: 'Turn a site visit into a signed agreement.', steps: ['photos', 'estimates', 'proposals', 'contracts'] },
  { id: 'do-the-work', name: 'Do the Work', icon: 'wrench', color: COLOR.teal, phase: 4, blurb: 'Find today’s work and record what happened on site.', steps: ['jobs', 'schedule', 'camera', 'photos', 'measure', 'forms', 'inspections', 'crew'] },
  { id: 'get-paid', name: 'Get Paid', icon: 'money', color: COLOR.amber, phase: 3, badge: 'overdue_invoices', blurb: 'Gather proof of work, review billing and check payment.', steps: ['photos', 'invoices', 'payments'] },
  { id: 'get-found', name: 'Get Found', icon: 'search', color: COLOR.purple, phase: 4, blurb: 'Keep your listing, reviews and website up to date.', steps: ['google-business', 'reviews', 'seo-optimizer'] },
  { id: 'win-the-week', name: 'Win the Week', icon: 'chart', color: COLOR.indigo, phase: 4, blurb: 'Review the numbers, open deals and follow-ups.', steps: ['money-reports', 'pipeline', 'tasks'] },
];

// Handler-registry keys with no IA catalog entry (verified 2026-11-30: registeredKeys()
// = 323 at default env = 319 catalog tools + these 4). Each has a written disposition so
// the coverage test can assert "no orphans" honestly instead of pretending they are apps.
// - crm/bulk-jobs, crm/workflow-map: JSON/action endpoints behind CRM pages, not pages.
// - seo/indexnow, seo/url-inspection: registered only when SEO_INDEXNOW /
//   SEO_URL_INSPECTION are on; their settings live on the SEO Optimizer surface, and the
//   production count of 325 = the 323 default-env keys + flag-gated registrations.
export const HANDLER_ONLY_DISPOSITIONS = {
  'crm/bulk-jobs': 'action endpoint behind the CRM jobs pages; not a page, not an app',
  'crm/workflow-map': 'action endpoint behind the CRM workflows page; not a page, not an app',
  'seo/indexnow': 'flag-gated (SEO_INDEXNOW) action behind SEO Optimizer; not a standalone page',
  'seo/url-inspection': 'flag-gated (SEO_URL_INSPECTION) action behind SEO Optimizer; not a standalone page',
};

function toolkitAppOf(toolkitKey) {
  const tk = TOOLKITS.find((t) => t.key === toolkitKey);
  return tk ? tk.app : null;
}

function buildApps() {
  const apps = [];
  const byRoute = new Map();
  const push = (app) => { apps.push(app); if (!byRoute.has(app.route)) byRoute.set(app.route, app); return app; };

  // 1. Curated apps first: they own the display of their route.
  for (const c of CURATED) {
    const tkKey = c.route.split('/').filter(Boolean)[0];
    push({
      id: c.id, name: c.name, description: c.description, icon: c.icon, color: c.color, category: c.category,
      alsoIn: c.alsoIn || [], route: c.route, badge: c.badge || null,
      tiers: tiersFor(c.category), keywords: c.keywords || '', curated: true,
      gated: c.gated || null, note: c.note || null, browseAlias: c.browseAlias === true,
      toolkit: c.route === '/notes' ? 'notes' : toolkitAppOf(tkKey),
    });
  }

  // 2. Every catalog tool not already fronted by a curated app becomes a generated app
  // in its mapped category - the full long tail stays reachable (two taps: category,
  // then the app).
  const INTERNAL_TOOL_SLUGS = new Set(['assets', 'assets-list', 'agents', 'playbook', 'discoveries', 'listing-photos']);
  for (const t of allTools()) {
    const route = t.path;
    if (byRoute.has(route)) continue;
    const key = canonicalKey(`${t.toolkit}/${t.slug}`);
    const sectionTitle = (TOOLKITS.find((x) => x.key === t.toolkit)?.sections || []).find((s) => s.tools.some((x) => x.slug === t.slug))?.title || '';
    const category = TOOL_CATEGORY[key] || SECTION_CATEGORY[`${t.toolkit}/${sectionTitle}`] || TOOLKIT_CATEGORY[t.toolkit] || 'office';
    push({
      id: `tool-${key.replace('/', '-')}`, name: t.title, description: t.blurb, icon: null, color: COLOR.slate,
      category, alsoIn: [], route, badge: null, tiers: tiersFor(category),
      keywords: `${t.title} ${t.aka || ''} ${t.blurb || ''}`.trim(), curated: false,
      gated: null, note: null, toolkit: toolkitAppOf(t.toolkit), toolKey: key,
      internalOnly: t.toolkit === 'assets' || INTERNAL_TOOL_SLUGS.has(t.slug),
    });
  }

  // 3. Settings pages: one generated app each, in Office, pointing at the page's real
  // route (its own href when it has one, else /settings/<slug>).
  for (const p of SETTINGS_PAGES) {
    const route = p.href || `/settings/${p.slug}`;
    if (byRoute.has(route)) continue;
    push({
      id: `setting-${p.slug}`, name: p.title, icon: 'settings', color: COLOR.slate,
      category: 'office', alsoIn: [], route, badge: null, tiers: ['simple', 'full'],
      keywords: `${p.title} settings`, curated: false, gated: null, note: null,
      toolkit: null, settingsPage: p.slug,
    });
  }
  return { apps, byRoute };
}

const BUILT = buildApps();
export const APPS_REGISTRY = BUILT.apps;
export const appById = (id) => APPS_REGISTRY.find((a) => a.id === id) || null;
export const appByRoute = (route) => BUILT.byRoute.get(route) || null;
export const isVisible = (app) => !!app && !app.gated;

// Legacy IDs remain valid in saved docks, but aliases are not separate web tools.
export const isDiscoverable = (app) => isVisible(app) && !app.browseAlias;

// Apps for one category (primary membership + cross-listed), visible only, curated
// first then alphabetical - the category page grid order.
export function appsForCategory(categoryId) {
  return APPS_REGISTRY
    .filter((a) => isDiscoverable(a) && (a.category === categoryId || a.alsoIn.includes(categoryId)))
    .sort((x, y) => (y.curated - x.curated) || x.name.localeCompare(y.name));
}

// The Capture strip: visible members of CAPTURE_SET, in set order.
export function captureApps() {
  return CAPTURE_SET.map((id) => appById(id)).filter((a) => isVisible(a));
}

// Coverage accounting (spec §1 acceptance): every catalog tool route and every settings
// page must be reachable from the registry. Returns the honest lists; the coverage test
// asserts the "missing" lists are empty and the counts match the catalog.
export function coverageReport() {
  const tools = allTools();
  const coveredRoutes = new Set(APPS_REGISTRY.map((a) => a.route.split('?')[0]));
  const missingTools = tools.filter((t) => !coveredRoutes.has(t.path)).map((t) => t.path);
  const missingSettings = SETTINGS_PAGES
    .map((p) => p.href || `/settings/${p.slug}`)
    .filter((r) => !coveredRoutes.has(r));
  return {
    catalogTools: tools.length,
    settingsPages: SETTINGS_PAGES.length,
    registryApps: APPS_REGISTRY.length,
    curatedApps: APPS_REGISTRY.filter((a) => a.curated).length,
    gatedApps: APPS_REGISTRY.filter((a) => a.gated).map((a) => a.id),
    missingTools, missingSettings,
    handlerOnly: { ...HANDLER_ONLY_DISPOSITIONS },
  };
}
