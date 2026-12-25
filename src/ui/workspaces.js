// ROS destinations (App View consolidation, 2026-12-03): the App View is ROS -
// the RankHub Operating System. The six browsable categories of Phase 1 became
// TEN first-class apps (owner order, 2026-12-03): Today, Jobs, Schedule,
// Customers, Calls, Capture, Money, Grow, Ask, All Tools. The five workspaces
// from the consolidation plan stay the core; Schedule (calendars and dispatch
// across all jobs) and Calls (calls, texts, receptionist, follow-ups) split out
// of Jobs and Customers; Capture is a first-class app, not just a dock strip;
// Ask is the search + AI surface; All Tools is the A-Z index every app stays
// reachable from.
//
// Every registry app gets exactly ONE home here - nothing is deleted from the
// registry, and the coverage contract of src/ui/app-registry.js still holds.
// The mapping is derived from the registry's own data (curated id, catalog
// toolkit + section, settings page) through the tables below; the pure suite
// (test/ui.workspaces.pure.test.js) asserts the assignment is total, unique,
// and within the design limits (at most ten primary groups per app, at most
// ten apps per group - All Tools renders A-Z, so its groups are classification
// metadata only). The generated mapping table lives in
// docs/app-view-consolidation-mapping.md.
//
// Design rules behind the shape (NN/g + Material + Cowan research, 2026-12-03):
// plan for ~4 chunks in mind, 3-5 top destinations on the dock with the rest
// one tap from the ROS home, at most 2 levels deep, recognition over recall -
// search complements the visible apps, it never replaces them.
import { TOOLKITS } from '../ia.js';
import { APPS_REGISTRY, CATEGORIES, appById, isVisible, isDiscoverable } from './app-registry.js';
import { filterDuplicateJobTiles } from './ux-55yo-helpers.js';

// ---- The ten apps -------------------------------------------------------------
// `lead` names the curated app that fronts the app home (null for Ask, whose
// front is the search box itself). Colours match the registry's tile palette.
export const DESTINATIONS = [
  { id: 'today', name: 'Today', icon: 'home', color: '#2f9e44', tagline: 'The day at a glance', lead: 'field' },
  { id: 'jobs', name: 'Jobs', icon: 'jobs', color: '#2563eb', tagline: 'Every job, start to finish', lead: 'jobs' },
  { id: 'schedule', name: 'Schedule', icon: 'calendar', color: '#0e9aa7', tagline: 'Calendars, dispatch and visits', lead: 'schedule' },
  { id: 'customers', name: 'Customers', icon: 'users', color: '#2563eb', tagline: 'People, properties and history', lead: 'customers' },
  { id: 'calls', name: 'Calls', icon: 'phone', color: '#2f9e44', tagline: 'Calls, texts and follow-ups', lead: 'calls' },
  { id: 'capture', name: 'Capture', icon: 'camera', color: '#64748b', tagline: 'Photos, scans and measures', lead: 'camera' },
  { id: 'money', name: 'Money', icon: 'money', color: '#0e9aa7', tagline: 'Get paid, then the books', lead: 'invoices' },
  { id: 'grow', name: 'Grow', icon: 'seo', color: '#9333ea', tagline: 'Get found, get called', lead: 'seo-optimizer' },
  { id: 'ask', name: 'Ask', icon: 'search', color: '#e8590c', tagline: 'Search and AI help', lead: null },
  { id: 'all-tools', name: 'All Tools', icon: 'apps', color: '#64748b', tagline: 'Everything, A to Z', lead: 'settings' },
];
const DESTINATION_IDS = new Set(DESTINATIONS.map((d) => d.id));
export const destinationById = (id) => DESTINATIONS.find((d) => d.id === id) || null;

// ---- Groups -------------------------------------------------------------------
// Ordered workflow stages inside each app, each with a plain-language line
// about what happens there. `primary` groups lead the app home; Grow's long
// tail continues under "More in Grow" on the same page (still two taps).
const G = (destination, id, title, blurb, primary = true) => ({ destination, id, title, blurb, primary });
export const GROUPS = [
  // Today
  G('today', 'day', 'Your day', 'Today\u2019s list, your numbers and what needs you first.'),
  // Jobs - the lifecycle in order
  G('jobs', 'requests', 'Requests & pipeline', 'New work coming in, and deals moving toward a yes.'),
  G('jobs', 'estimates', 'Estimates & proposals', 'Price the work and send something worth signing.'),
  G('jobs', 'contracts', 'Contracts, claims & plans', 'Signatures, insurance claims, change orders and service plans.'),
  G('jobs', 'orders', 'Orders & work orders', 'Materials, work orders and reading plans.'),
  G('jobs', 'on-the-job', 'On the job', 'The board, the job itself, checklists, forms and files.'),
  G('jobs', 'moves', 'Moves', 'Moves referred in and the work they create.'),
  G('jobs', 'upkeep', 'Property upkeep', 'Maintenance, inspections and turns for managed properties.'),
  G('jobs', 'crew', 'Crew & team', 'People, hours, chat and the words you reuse.'),
  // Schedule
  G('schedule', 'day', 'Day & dispatch', 'Who goes where, today and this week.'),
  G('schedule', 'booking', 'Calendars & booking', 'Booking calendars, services and appointment reports.'),
  // Customers
  G('customers', 'contacts', 'Contacts & leads', 'Every person and company, and where each lead came from.'),
  G('customers', 'properties', 'Properties', 'The places your customers own and rent.'),
  G('customers', 'listings', 'Listings & showings', 'Listings, showings, offers and tours.'),
  G('customers', 'leases', 'Leases & rent', 'Leases, units and the rent roll.'),
  G('customers', 'members', 'Members', 'Memberships and member offers.'),
  // Calls
  G('calls', 'inbox', 'Inbox', 'Texts, messages and the replies waiting on you.'),
  G('calls', 'phone', 'Calls & phone', 'Calls, voicemail, numbers and the AI receptionist.'),
  G('calls', 'ai-replies', 'AI replies', 'The AI employee\u2019s drafts and conversations.'),
  G('calls', 'follow-ups', 'Follow-ups', 'Tasks and follow-ups, due and overdue.'),
  G('calls', 'templates', 'Templates & reports', 'Message templates and call reporting.'),
  // Capture
  G('capture', 'take', 'Take it', 'Camera, room scans, measurements and quick notes.'),
  G('capture', 'job-photos', 'Job photos', 'Every photo on every job, as it happens.'),
  G('capture', 'listing-photos', 'Listing photos', 'Photos for property listings.'),
  // Money - money in first, books after
  G('money', 'get-paid', 'Get paid', 'Invoices, payments in and money owed to you.'),
  G('money', 'books-bank', 'Books & bank', 'The books home and your bank accounts.'),
  G('money', 'bank-accounts', 'Bank & matching', 'Connected bank accounts, feeds and statement matching.', false),
  G('money', 'ledger', 'Ledger', 'Accounts, journal and deposits.'),
  G('money', 'bills', 'Bills & vendors', 'Bills to pay, vendors and money you owe.'),
  G('money', 'profit', 'Profit & planning', 'Job profit, financing, budgets and forecasts.'),
  G('money', 'reports', 'Reports', 'Your reports, dashboards and report builders.'),
  G('money', 'pl-reports', 'Profit & loss reports', 'Profit and loss, sliced the ways you ask for it.'),
  G('money', 'balance-reports', 'Balance & ledger reports', 'Balance sheet, cash flow and the general ledger.'),
  G('money', 'assets', 'Inventory, assets & trips', 'Stock, equipment, statements, mileage and 1099s.'),
  G('money', 'compliance', 'Payroll & tax', 'Payroll, liabilities, tax filings, owner draws and 1099s.', false),
  G('money', 'field-reports', 'Field reports', 'Time, commissions and team performance.'),
  // Grow - the fix queue leads; the rest is the grouped long tail
  G('grow', 'fix', 'Fix queue', 'The ranked fixes that move rankings - start here.'),
  G('grow', 'google-local', 'Google & local', 'Google Business, listings and the map.'),
  G('grow', 'reviews', 'Reviews & reputation', 'Reviews in, replies out, reputation watched.'),
  G('grow', 'rankings', 'Rankings & keywords', 'Where you rank and the words that matter.'),
  G('grow', 'checks', 'Site checks', 'Audits and quick checks on your own site.'),
  G('grow', 'content', 'Content', 'Write, improve and repurpose what you publish.'),
  G('grow', 'social', 'Social', 'Plan, post and measure social.'),
  G('grow', 'ads', 'Ads', 'Paid campaigns and what they return.'),
  G('grow', 'email', 'Email', 'Deliverability, sequences and sender health.'),
  G('grow', 'links', 'Links', 'Backlinks, citations and your authority score.'),
  G('grow', 'competitors', 'Competitors', 'What rivals rank for that you don\u2019t.', false),
  G('grow', 'website', 'Website & forms', 'Your site pages, forms and redirects.', false),
  G('grow', 'campaigns', 'Campaigns & more', 'Campaigns, timers, affiliates and tracking links.', false),
  G('grow', 'traffic', 'Traffic', 'Visits, sources and where leads come from.', false),
  G('grow', 'channels', 'Channels', 'Traffic channel by channel.', false),
  G('grow', 'audience', 'Audience & structure', 'Who visits, and how the site is put together.', false),
  G('grow', 'ai-vis', 'AI visibility', 'How AI answers talk about you.', false),
  G('grow', 'pr', 'PR & media', 'Media lists, outreach and monitoring.', false),
  // Ask
  G('ask', 'assistants', 'Assistants', 'The search and agent surfaces that find things for you.'),
  // All Tools (classification only - the page itself is A-Z)
  G('all-tools', 'workspace-settings', 'Workspace settings', 'Workspace, company, people and security.'),
  G('all-tools', 'site-settings', 'Site & project settings', 'Projects, domains, tracking and scoring.'),
  G('all-tools', 'data-settings', 'Apps & data settings', 'Connected apps, keys, exports and developer tools.'),
  G('all-tools', 'setup', 'Setup & structure', 'Launchpad, workflows, fields and structure.'),
  G('all-tools', 'data', 'Data & the app store', 'Imports, exports, the store and what\u2019s new.'),
];
const GROUP_BY_KEY = new Map(GROUPS.map((g) => [`${g.destination}/${g.id}`, g]));
export const groupByKey = (destination, id) => GROUP_BY_KEY.get(`${destination}/${id}`) || null;

// ---- The mapping ---------------------------------------------------------------
// Resolution order for a generated app: tool override (canonical toolkit/slug),
// then catalog section, then toolkit. Curated apps and settings pages use their
// own tables. Anything unresolved lands in All Tools - and the pure suite fails
// if a group overflows, so an unresolved pile-up cannot hide there.
const CURATED_HOME = {
  field: ['today', 'day'],
  jobs: ['jobs', 'on-the-job'],
  pipeline: ['jobs', 'requests'],
  estimates: ['jobs', 'estimates'],
  'estimate-assist': ['jobs', 'estimates'],
  proposals: ['jobs', 'estimates'],
  contracts: ['jobs', 'contracts'],
  docs: ['jobs', 'on-the-job'],
  inspections: ['jobs', 'on-the-job'],
  forms: ['jobs', 'on-the-job'],
  crew: ['jobs', 'crew'],
  facilities: ['jobs', 'on-the-job'],
  team: ['jobs', 'crew'],
  schedule: ['schedule', 'day'],
  calendar: ['schedule', 'booking'],
  customers: ['customers', 'contacts'],
  messages: ['calls', 'inbox'],
  calls: ['calls', 'phone'],
  'ai-receptionist': ['calls', 'phone'],
  'lead-responder': ['calls', 'ai-replies'],
  tasks: ['calls', 'follow-ups'],
  camera: ['capture', 'take'],
  scan: ['capture', 'take'],
  measure: ['capture', 'take'],
  notes: ['capture', 'take'],
  photos: ['capture', 'job-photos'],
  invoices: ['money', 'get-paid'],
  payments: ['money', 'get-paid'],
  expenses: ['money', 'bills'], // Dec 8 recheck: company expenses are money out, not "Get paid" — they sit with Bills & vendors
  'job-costing': ['money', 'profit'],
  financing: ['money', 'profit'],
  'money-reports': ['money', 'reports'],
  'seo-optimizer': ['grow', 'fix'],
  'ai-fix-it': ['grow', 'fix'],
  'google-business': ['grow', 'google-local'],
  reviews: ['grow', 'reviews'],
  'review-responder': ['grow', 'reviews'],
  directories: ['grow', 'links'],
  website: ['grow', 'website'],
  ads: ['grow', 'ads'],
  social: ['grow', 'social'],
  'ai-visibility': ['grow', 'ai-vis'],
  settings: ['all-tools', 'workspace-settings'],
  flows: ['all-tools', 'setup'],
};

const SECTION_HOME = {
  'field/Jobs': ['jobs', 'on-the-job'],
  'field/Sales': ['jobs', 'estimates'],
  'field/Photos': ['capture', 'job-photos'],
  'field/Money': ['money', 'field-reports'],
  'field/Resources': ['jobs', 'crew'],
  'field/Integrations': ['all-tools', 'data'],
  'field/Settings': ['all-tools', 'setup'],
  'crm/Contacts': ['customers', 'contacts'],
  'crm/Dashboard': ['today', 'day'],
  'crm/Messages': ['calls', 'inbox'],
  'crm/Phone': ['calls', 'phone'],
  'crm/Calendars': ['schedule', 'booking'],
  'crm/Reporting': ['money', 'reports'],
  'crm/Marketing': ['grow', 'email'],
  'crm/Sites': ['grow', 'website'],
  'crm/Reviews': ['grow', 'reviews'],
  'crm/Memberships': ['customers', 'members'],
  'crm/Automation': ['all-tools', 'setup'],
  'crm/Setup': ['all-tools', 'setup'],
  'crm/Tools': ['all-tools', 'setup'],
  'crm/AI Employee': ['calls', 'ai-replies'],
  'books/Overview': ['money', 'books-bank'],
  'books/Bank': ['money', 'bank-accounts'],
  'books/Ledger': ['money', 'ledger'],
  'books/Payables': ['money', 'bills'],
  'books/Reports': ['money', 'balance-reports'],
  'books/Planning': ['money', 'profit'],
  'books/Inventory and assets': ['money', 'assets'],
  'books/Compliance': ['money', 'compliance'],
  'books/Settings': ['all-tools', 'workspace-settings'],
  'reports/Reports': ['money', 'reports'],
  'seo/Overview': ['grow', 'fix'],
  'seo/Site performance': ['grow', 'checks'],
  'seo/Quick checks': ['grow', 'checks'],
  'seo/Keyword research': ['grow', 'rankings'],
  'seo/Competitive analysis': ['grow', 'competitors'],
  'seo/Link building': ['grow', 'links'],
  'seo/Content ideas': ['grow', 'content'],
  'seo/Extras': ['grow', 'checks'],
  'traffic/Overview': ['grow', 'traffic'],
  'traffic/Trends': ['grow', 'traffic'],
  'traffic/Channels': ['grow', 'channels'],
  'traffic/Audience & regions': ['grow', 'audience'],
  'traffic/Structure': ['grow', 'audience'],
  'local/Local': ['grow', 'google-local'],
  'content/Content': ['grow', 'content'],
  'pr/AI PR': ['grow', 'pr'],
  'social/Social': ['grow', 'social'],
  'ads/Ads': ['grow', 'ads'],
  'ai/AI visibility': ['grow', 'ai-vis'],
  'pm/Maintenance': ['jobs', 'upkeep'],
  'pm/Inspections and turns': ['jobs', 'upkeep'],
  'pm/Properties': ['customers', 'properties'],
  'pm/Listings': ['customers', 'listings'],
  'pm/Leases': ['customers', 'leases'],
  'concierge/Moves': ['jobs', 'moves'],
  'concierge/Work': ['jobs', 'requests'],
  'apps/Apps': ['all-tools', 'data'],
  'assets/Assets': ['money', 'assets'],
};

const TOOL_HOME = {
  'field/dashboard-mine': ['today', 'day'],
  'field/dashboard': ['today', 'day'],
  'field/customers': ['customers', 'contacts'],
  'field/search': ['ask', 'assistants'],
  'field/dispatch': ['schedule', 'day'],
  'field/trash': ['all-tools', 'data'],
  'field/archived': ['all-tools', 'data'],
  'field/chat': ['jobs', 'crew'],
  'field/plan': ['jobs', 'orders'],
  'field/plans': ['jobs', 'contracts'],
  'field/estimate': ['jobs', 'estimates'],
  'field/proposal': ['jobs', 'estimates'],
  'field/templates': ['jobs', 'estimates'],
  'field/change-orders': ['jobs', 'contracts'],
  'field/sub-bids': ['jobs', 'contracts'],
  'field/trades': ['jobs', 'contracts'],
  'field/claim': ['jobs', 'contracts'],
  'field/claim-totals': ['jobs', 'contracts'],
  'field/change-order': ['jobs', 'contracts'],
  'field/order': ['jobs', 'orders'],
  'field/orders': ['jobs', 'orders'],
  'field/work-orders': ['jobs', 'orders'],
  'field/plan-ai': ['jobs', 'orders'],
  'field/receivables': ['money', 'get-paid'],
  'field/payables': ['money', 'bills'],
  'field/estimator-embed': ['grow', 'website'],
  'field/whats-new': ['all-tools', 'data'],
  'field/mobile': ['all-tools', 'data'],
  'field/status': ['all-tools', 'data'],
  'crm/objects': ['all-tools', 'setup'],
  'crm/call-report': ['calls', 'templates'],
  'crm/ads-report': ['grow', 'ads'],
  'crm/attribution': ['grow', 'traffic'],
  'crm/leads': ['customers', 'contacts'],
  'crm/appointment-report': ['schedule', 'booking'],
  'crm/audit-log': ['all-tools', 'setup'],
  'crm/bulk-sms': ['grow', 'campaigns'],
  'crm/campaigns': ['grow', 'campaigns'],
  'crm/brand-boards': ['grow', 'campaigns'],
  'crm/countdown-timers': ['grow', 'campaigns'],
  'crm/affiliates': ['grow', 'campaigns'],
  'crm/social-dm': ['calls', 'inbox'],
  'crm/whatsapp-templates': ['calls', 'templates'],
  'crm/trigger-links': ['grow', 'campaigns'],
  'crm/qr-codes': ['grow', 'campaigns'],
  'crm/url-redirects': ['grow', 'website'],
  'crm/custom-fields': ['all-tools', 'setup'],
  'books/profit-loss': ['money', 'pl-reports'],
  'books/profit-loss-compare': ['money', 'pl-reports'],
  'books/profit-loss-by-class': ['money', 'pl-reports'],
  'books/profit-loss-by-location': ['money', 'pl-reports'],
  'books/profit-loss-by-job': ['money', 'pl-reports'],
  'books/sales-by-customer': ['money', 'pl-reports'],
  'books/expenses-by-vendor': ['money', 'pl-reports'],
  'books/expenses-by-account': ['money', 'pl-reports'],
  'books/ar-aging': ['money', 'get-paid'],
  'books/ap-aging': ['money', 'bills'],
  'books/marketing-roi': ['grow', 'campaigns'],
  'seo/position-tracking': ['grow', 'rankings'],
  'seo/serp-simulator': ['grow', 'rankings'],
  'seo/serp-checker': ['grow', 'rankings'],
  'seo/rank-checker': ['grow', 'rankings'],
  'seo/research-desk': ['grow', 'competitors'],
  'seo/authority-score': ['grow', 'links'],
  'seo/traffic-insights': ['grow', 'checks'],
  'apps/agents': ['ask', 'assistants'],
  'pm/listing-photos': ['capture', 'listing-photos'],
};

// Settings pages split by slug across the three settings groups.
const SETTING_HOME = {
  workspace: 'workspace-settings', company: 'workspace-settings', members: 'workspace-settings',
  'team-access': 'workspace-settings', security: 'workspace-settings', sso: 'workspace-settings',
  language: 'workspace-settings', plan: 'workspace-settings',
  projects: 'site-settings', domains: 'site-settings', tracking: 'site-settings',
  scoring: 'site-settings', whatsapp: 'site-settings', labs: 'site-settings',
  apps: 'data-settings', 'api-keys': 'data-settings', export: 'data-settings',
  developer: 'data-settings', agency: 'data-settings',
};

// Where an old Phase 1 category lands now, and the note its visitors see. The
// category URL redirects to the landing app with this note attached.
export const CATEGORY_DESTINATION = {
  'field-ops': 'jobs', sales: 'jobs', marketing: 'grow',
  money: 'money', office: 'calls', ai: 'grow',
};
export const MOVED_NOTES = {
  'field-ops': 'Field Ops now lives in Jobs - and the day\u2019s work starts in Today.',
  sales: 'Sales now lives in Jobs - estimates, proposals and contracts sit with the job.',
  marketing: 'Marketing is now Grow - the fix queue leads, everything else is grouped under it.',
  money: 'Money is still Money - get paid first, then the books.',
  office: 'Office has been split up - messages and calls live in Calls, settings live in All Tools.',
  ai: 'AI tools now live with the work they do - most of them in Grow, the rest one search away in Ask.',
};

// Catalog section title per tool key, derived the same way the registry builds
// generated apps (first section whose tools contain the slug).
const SECTION_OF = new Map();
for (const tk of TOOLKITS) {
  for (const s of tk.sections) {
    for (const t of s.tools) SECTION_OF.set(`${tk.key}/${t.slug}`, s.title);
  }
}

const pair = ([destination, group]) => ({ destination, group });

// The one home of a registry app: { destination, group }.
export function destinationOf(app) {
  if (!app) return null;
  if (app.settingsPage) return { destination: 'all-tools', group: SETTING_HOME[app.settingsPage] || 'workspace-settings' };
  if (app.curated) {
    const home = CURATED_HOME[app.id];
    if (home) return pair(home);
  }
  if (app.toolKey) {
    const tool = TOOL_HOME[app.toolKey];
    if (tool) return pair(tool);
    const section = SECTION_HOME[`${app.toolKey.split('/')[0]}/${SECTION_OF.get(app.toolKey) || ''}`];
    if (section) return pair(section);
  }
  return { destination: 'all-tools', group: 'setup' };
}

// Detail routes inherit the closest registered tool. A saved query shortcut never replaces its canonical tool.
export function toolForPath(path, apps = APPS_REGISTRY) {
  return apps.reduce((best, app) => (path === app.route || path.startsWith(app.route + '/')) &&
    (!best || app.route.length > best.route.length) ? app : best, null);
}

// ---- Models --------------------------------------------------------------------
// Entitlement mirrors src/ui/library.js: an app is offered only when the
// workspace is entitled to the product app its route belongs to.
function entitled(app, entitledApps) {
  if (!app.toolkit || app.toolkit === 'notes') return true;
  if (!entitledApps) return true;
  return entitledApps.has(app.toolkit);
}
const offered = (apps, entitledApps) => apps.filter((a) => isDiscoverable(a) && entitled(a, entitledApps));

// destination id -> group id -> apps (curated first, then A-Z, like the
// category pages). Takes any app list; callers pass the visible, entitled set.
export function groupApps(apps) {
  const out = new Map();
  for (const a of apps) {
    const { destination, group } = destinationOf(a);
    if (!out.has(destination)) out.set(destination, new Map());
    const byGroup = out.get(destination);
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(a);
  }
  for (const byGroup of out.values()) {
    for (const list of byGroup.values()) list.sort((x, y) => (y.curated - x.curated) || x.name.localeCompare(y.name));
  }
  return out;
}

// A launcher has no selected record. Use its list screen when the detail
// screen needs an ID. Keep the registry routes for already selected records.
// A tile rewritten onto its list takes the list's plural name too — a tile
// labeled "Move" that opens the Moves list read as a singular/plural mismatch
// beside its plural siblings (Fix Batch 2, 6C nit).
const RECORD_LISTS = new Map([
  ['/field/estimate', { list: '/field/estimates', label: 'Estimates' }],
  ['/field/order', { list: '/field/orders', label: 'Orders' }],
  ['/concierge/move', { list: '/concierge/moves', label: 'Moves' }],
  // Classic fix pass (2026-12-11): the Request detail was missing here, so the Jobs home showed a
  // "Request" tile beside "Requests" and the tile opened the detail's empty no-id page.
  ['/concierge/request', { list: '/concierge/requests', label: 'Requests' }],
]);

export function catalogLaunchApps(apps) {
  const offeredRoutes = new Set(apps.map((app) => app.route));
  return apps.map((app) => {
    const rec = RECORD_LISTS.get(app.route);
    return rec && offeredRoutes.has(rec.list) ? { ...app, route: rec.list, name: rec.label } : app;
  });
}

// The ROS home: one card per destination - lead app, count, group names. A
// role's Hidden destinations (src/ui/roles.js) are not offered at all.
export function destinationSummary(apps, { entitledApps, access } = {}) {
  const grouped = groupApps(offered(apps, entitledApps));
  return DESTINATIONS.map((d) => {
    const byGroup = grouped.get(d.id) || new Map();
    const count = [...byGroup.values()].reduce((n, list) => n + list.length, 0);
    const groups = GROUPS.filter((g) => g.destination === d.id && (byGroup.get(g.id) || []).length)
      .map((g) => ({ ...g, count: (byGroup.get(g.id) || []).length }));
    return { ...d, lead: d.lead ? byGroup.get(destinationOf(appById(d.lead)).group)?.find((a) => a.id === d.lead) || null : null, count, groups };
  }).filter((d) => (d.count > 0 || d.id === 'ask') && (!access || ['view', 'full'].includes(access[d.id])));
}

// Featured apps per destination: the composed lead of the app home (the rest
// of the page is its groups, in workflow order).
const FEATURED = {
  today: ['field'],
  jobs: ['jobs'],
  schedule: ['schedule'],
  customers: ['customers'],
  calls: ['messages', 'calls'],
  capture: ['camera', 'photos', 'measure'],
  money: ['invoices'],
  grow: ['seo-optimizer', 'ai-fix-it'],
  ask: [],
  'all-tools': [],
};

// One destination's home model: lead cards + groups (primary first, then the
// rest under "More"), or null for an unknown destination - or one the role
// may not see (Hidden answers like it does not exist).
export function destinationPage(destinationId, apps, { entitledApps, access } = {}) {
  const destination = destinationById(destinationId);
  if (!destination) return null;
  if (access && !['view', 'full'].includes(access[destinationId])) return null;
  // Two-tap rule (ui.workspaces.pure.test.js): every visible app stays on its
  // home page. Detail routes launch as their record list instead via
  // catalogLaunchApps (RECORD_LISTS) on the launch surfaces — never by
  // dropping the app from its home page.
  const list = offered(apps, entitledApps);
  const byGroup = groupApps(list).get(destinationId) || new Map();
  // Owner order (Dec 8 recheck): an app home never shows a singular detail tile next to
  // its own list (Job beside Jobs, Estimate beside Estimates, Move beside Moves), even
  // when the pair sits in different groups of the same page. The detail apps stay in
  // the registry, in All Tools and in search — they open from a record on the list,
  // which is one tap from here.
  const pageVisible = new Set(filterDuplicateJobTiles([...byGroup.values()].flat()).map((a) => a.id));
  // Launch-rewrite collapse (Dec 9 fix): catalogLaunchApps rewrites detail routes onto
  // their list (/field/estimate -> /field/estimates) BEFORE this page model runs, so the
  // retired-route filter above can no longer see the singular tile — it survives as a
  // second tile pointing at the same list. When two tiles on one page share a route,
  // keep the curated list app and drop the generated duplicate.
  const byRouteWinner = new Map();
  for (const a of [...byGroup.values()].flat()) {
    if (!pageVisible.has(a.id)) continue;
    const cur = byRouteWinner.get(a.route);
    if (!cur || (a.curated && !cur.curated)) byRouteWinner.set(a.route, a);
  }
  const routeWinners = new Set([...byRouteWinner.values()].map((a) => a.id));
  // Same-list duplicates (Dec 8 recheck): the Books and Field copies of Accounts
  // Receivable / Accounts Payable serve the identical open-items list, so the Money
  // home showed both. Keep the Field tile (Get paid / Bills); the Books routes stay
  // live and linked from Books Home — only the duplicate tile is hidden, and only
  // when the Field tile is on the same page.
  const SAME_LIST_FIELD_TILE = { '/books/receivables': '/field/receivables', '/books/payables': '/field/payables' };
  const pageRoutes = new Set([...byGroup.values()].flat().map((a) => a.route));
  const groups = GROUPS.filter((g) => g.destination === destinationId)
    .map((g) => ({ ...g, apps: (byGroup.get(g.id) || []).filter((a) => pageVisible.has(a.id) && routeWinners.has(a.id) && !(SAME_LIST_FIELD_TILE[a.route] && pageRoutes.has(SAME_LIST_FIELD_TILE[a.route]))) }))
    .filter((g) => g.apps.length);
  if (!groups.length && !['ask', 'all-tools'].includes(destinationId)) return null;
  const featured = (FEATURED[destinationId] || [])
    .map((id) => list.find((a) => a.id === id)).filter(Boolean);
  return {
    destination,
    lead: destination.lead ? list.find((a) => a.id === destination.lead) || null : null,
    featured,
    // Classic fix pass (2026-12-11): the Jobs/Schedule/Customers/Calls featured cards carry an app
    // whose name IS the destination name, so the app home printed it twice (H1 "Jobs" directly over
    // a card titled "Jobs"). The view leads with the app's description for these ids instead; the
    // app keeps its name on every other surface.
    featuredEchoIds: featured.filter((a) => a.name === destination.name).map((a) => a.id),
    groups,
    primaryGroups: groups.filter((g) => g.primary),
    moreGroups: groups.filter((g) => !g.primary),
    count: groups.reduce((n, g) => n + g.apps.length, 0),
  };
}

// The All Tools index: every offered app A-Z with its signpost - where it
// lives now, and (when it moved) which Phase 1 category it used to sit in.
export function indexEntries(apps, { entitledApps } = {}) {
  const categoryName = (id) => CATEGORIES.find((c) => c.id === id)?.title || id;
  return offered(apps, entitledApps)
    .map((app) => {
      const { destination } = destinationOf(app);
      return {
        app,
        destinationName: destinationById(destination)?.name || destination,
        categoryName: categoryName(app.category),
        moved: CATEGORY_DESTINATION[app.category] !== destination,
      };
    })
    .sort((x, y) => x.app.name.localeCompare(y.app.name));
}

// The Ask surface: every offered app searchable (with its home labelled), plus
// the curated apps as empty-query suggestions. Recents are the visitor's own,
// kept on their device by the Ask page itself.
export function searchEntries(apps, { entitledApps } = {}) {
  const list = offered(apps, entitledApps);
  return {
    entries: list.map((app) => ({
      app,
      destinationName: destinationById(destinationOf(app).destination)?.name || '',
    })),
    suggestions: list.filter((a) => a.curated),
    aiShortcuts: ['ai-fix-it', 'estimate-assist', 'lead-responder', 'ai-receptionist']
      .map((id) => list.find((a) => a.id === id)).filter(Boolean)
      .map((app) => ({ app, destinationName: destinationById(destinationOf(app).destination)?.name || '' })),
  };
}

// The full mapping, for the docs table and the report: one row per registry
// app with its old category and its ROS home.
export function mappingReport() {
  return APPS_REGISTRY.map((app) => {
    const { destination, group } = destinationOf(app);
    return {
      id: app.id, name: app.name, route: app.route,
      category: CATEGORIES.find((c) => c.id === app.category)?.title || app.category,
      destination: destinationById(destination)?.name || destination,
      group: groupByKey(destination, group)?.title || group,
      moved: CATEGORY_DESTINATION[app.category] !== destination,
      visible: isVisible(app),
    };
  });
}
