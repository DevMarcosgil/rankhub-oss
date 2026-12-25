// Phone navigation (r9 mobile, approved 2026-10-05): per-app bottom tabs plus a grouped "More" sheet. Desktop keeps
// the icon rail and tool column; this model is rendered by views/partials/bottom-nav.ejs and shown at 768 px and under.
// Detail and internal pages (they need an id, or are not destinations) never appear in phone nav.
import { TOOLKITS, toolPath } from '../ia.js';
import { config } from '../config.js';

// Pages that need an id or are internal notes, per app. Tested: none of these are ever a tab or a More link.
export const NAV_EXCLUDED = new Set([
  '/field/job', '/field/photo', '/field/proposal', '/field/order', '/field/status', '/field/whats-new', '/field/mobile',
  '/concierge/move', '/concierge/request', // Concierge Plan A: both need an id
  '/concierge/referral', // TrnKey parity (2026-12-14): the referral detail needs an id
  '/books/account', '/books/journal-entry', // Books: need an account or entry id
  '/pm/property', '/pm/unit', // realty field RF1: need a property or unit id
  '/pm/maintenance-request', // realty field RF2: needs a request id
  '/pm/inspection', // realty field RF4: needs an inspection id
  '/pm/lease', // realty field RF5: needs a lease id
]);
// Same rule the desktop rail uses for non-internal plans.
const INTERNAL_ONLY = new Set(['assets', 'assets-list', 'agents', 'playbook', 'discoveries', 'listing-photos' /* 2026-11-01: owner workspace only */]);

// BQ-14: the Jobs menu is grouped in src/ia.js (Jobs, Photos, Sales, Money, Resources, Integrations, Settings), and the
// phone More sheet follows those sections, so desktop and phone list the same groups and a new tool cannot silently
// vanish on a phone (test/mobile.layout.test.js holds that every Field tool not excluded sits in exactly one group).
export const FIELD_GROUPS = (TOOLKITS.find((x) => x.key === 'field')?.sections || []).map((s) => ({ title: s.title, slugs: s.tools.map((t) => t.slug).filter((slug) => !NAV_EXCLUDED.has(toolPath('field', slug))) })).filter((g) => g.slugs.length);

// match: a tab is current when the path equals one of these or starts with one ending in '/'.
const TABS = {
  concierge: [ // Concierge Plan A (2026-10-07)
    { label: 'Home', href: '/concierge/home', icon: 'home', match: ['/concierge', '/concierge/home'] },
    { label: 'Moves', href: '/concierge/moves', icon: 'jobs', match: ['/concierge/moves', '/concierge/move'] },
    { label: 'Refer', href: '/concierge/refer', icon: 'crm', match: ['/concierge/refer'] },
    { label: 'Requests', href: '/concierge/requests', icon: 'tasks', match: ['/concierge/requests', '/concierge/request'] },
  ],
  books: [
    { label: 'Home', href: '/books/home', icon: 'home', match: ['/books', '/books/home'] },
    { label: 'Accounts', href: '/books/accounts', icon: 'board', match: ['/books/accounts', '/books/account'] },
    { label: 'Journal', href: '/books/journal', icon: 'jobs', match: ['/books/journal', '/books/journal-entry', '/books/journal-new'] },
    { label: 'Reports', href: '/books/trial-balance', icon: 'audit', match: ['/books/trial-balance', '/books/general-ledger', '/books/journal-report'] },
  ],
  pm: [ // Property Management (2026-10-12): its own app; the id pages light their list tab
    { label: 'Properties', href: '/pm/properties', icon: 'home', match: ['/pm', '/pm/home', '/pm/properties', '/pm/property', '/pm/units', '/pm/unit'] },
    { label: 'Maintenance', href: '/pm/maintenance', icon: 'tasks', match: ['/pm/maintenance', '/pm/maintenance-request', '/pm/approvals'] },
    { label: 'Turns', href: '/pm/turns', icon: 'board', match: ['/pm/turns', '/pm/inspections', '/pm/inspection'] },
    { label: 'Leases', href: '/pm/leases', icon: 'jobs', match: ['/pm/leases', '/pm/lease', '/pm/rent-roll', '/pm/rent-review', '/pm/owner-review', '/pm/rent-comparison', '/pm/installments'] },
  ],
  field: [
    { label: 'Board', href: '/field/board', icon: 'board', match: ['/field/board', '/field/job'], notView: 'list' },
    { label: 'Camera', href: '/field/camera', icon: 'camera', match: ['/field/camera'] },
    // 2026-10-06 (Marcos): Jobs lists the JOBS (Job ID, customer, status; each row opens the job), not customers.
    // Customers stays in More (Jobs group). The list is the board's own list view, so filters and permissions match.
    { label: 'Jobs', href: '/field/board?view=list', icon: 'jobs', match: ['/field/search'], view: { path: '/field/board', value: 'list' } },
    { label: 'Time', href: '/field/timesheets', icon: 'time', match: ['/field/timesheets', '/field/time-report'] },
  ],
  crm: [
    { label: 'Contacts', href: '/crm/contacts', icon: 'crm', match: ['/crm/contacts', '/crm/companies'] },
    { label: 'Deals', href: '/crm/opportunities', icon: 'deals', match: ['/crm/opportunities'] },
    { label: 'Inbox', href: '/crm/conversations', icon: 'inbox', match: ['/crm/conversations'] },
    { label: 'Tasks', href: '/crm/tasks', icon: 'tasks', match: ['/crm/tasks'] },
  ],
  seo: [
    { label: 'Home', href: '/seo/dashboard', icon: 'home', match: ['/seo', '/seo/dashboard', '/overview'] },
    { label: 'Ranks', href: '/seo/position-tracking', icon: 'ranks', match: ['/seo/position-tracking'] },
    { label: 'Audit', href: '/seo/site-audit', icon: 'audit', match: ['/seo/site-audit'] },
    { label: 'Local', href: '/local/map-rank', icon: 'local', match: ['/local/'] },
  ],
};

// A tab may also own one view of a page (tab.view: { path, value } = that path with ?view=value), and a tab with
// notView gives that view up. url is the full request URL (query included); path alone keeps the old behaviour.
export function tabIsCurrent(tab, path, url = '') {
  const p = String(path || '').split('?')[0];
  const view = new URLSearchParams(String(url || path || '').split('?')[1] || '').get('view') || '';
  if (tab.view && p === tab.view.path && view === tab.view.value) return true;
  if (tab.notView && view === tab.notView) return false;
  return tab.match.some((m) => (m.endsWith('/') ? p.startsWith(m) : p === m));
}

// { tabs: [{label, href, icon, current}], groups: [{title, open, links: [{title, href, current}]}] }
export function mobileNav({ app = 'seo', uiMode = 'advanced', internal = false, currentPath = '', currentToolkit = null, currentUrl = '', apps = null, sendOn = !!config.crm?.sendEnabled } = {}) {
  const a = Object.prototype.hasOwnProperty.call(TABS, app) ? app : 'seo';
  // program P1: an app the workspace lacks gets no tabs and no More links (the switcher shows the lock instead).
  if (apps && !apps.has(a)) return { app: a, tabs: [], groups: [] };
  const path = String(currentPath || '').split('?')[0];
  const tabs = TABS[a].map((t) => {
    // SEO Home is the Simple home in Simple mode, the dashboard in Advanced.
    const href = a === 'seo' && t.label === 'Home' && uiMode === 'simple' ? '/seo' : t.href;
    return { label: t.label, href, icon: t.icon, current: tabIsCurrent(t, path, currentUrl) };
  });
  // journey (spec 2026-10-04-one-journey §7): no empty inbox in Simple mode; while sending is off the CRM's Simple
  // home (Today, /crm) takes the Inbox slot. Advanced mode and sending-on keep the shipped four tabs.
  if (a === 'crm' && uiMode === 'simple' && !sendOn) {
    const i = tabs.findIndex((t) => t.label === 'Inbox');
    if (i >= 0) tabs.splice(i, 1);
    tabs.unshift({ label: 'Today', href: '/crm', icon: 'home', current: path === '/crm' });
  }
  const link = (tk, t) => ({ title: t.title, href: toolPath(tk.key, t.slug), current: path === toolPath(tk.key, t.slug) });
  const visible = (tk, t) => (internal || !INTERNAL_ONLY.has(t.slug)) && !NAV_EXCLUDED.has(toolPath(tk.key, t.slug));
  const groups = [];
  if (a === 'field') {
    const tk = TOOLKITS.find((x) => x.key === 'field');
    const bySlug = new Map(tk.sections.flatMap((s) => s.tools).map((t) => [t.slug, t]));
    for (const g of FIELD_GROUPS) {
      const links = g.slugs.map((s) => bySlug.get(s)).filter((t) => t && visible(tk, t)).map((t) => link(tk, t));
      if (links.length) groups.push({ title: g.title, open: true, links });
    }
  } else if (a === 'crm' || a === 'concierge' || a === 'books' || a === 'pm') {
    for (const tk of TOOLKITS.filter((x) => x.app === a)) {
      for (const s of tk.sections) {
        const links = s.tools.filter((t) => visible(tk, t)).map((t) => link(tk, t));
        if (links.length) groups.push({ title: s.title, open: true, links });
      }
    }
    // Lane K (CRM_MOBILE_HOME only): the phone home is reachable from the CRM's More sheet.
    if (a === 'crm' && config.crm?.mobileHome === true) groups.unshift({ title: 'Phone', open: true, links: [{ title: 'Phone home', href: '/crm/mobile', current: path.startsWith('/crm/mobile') }] });
  } else {
    groups.push({ title: 'Workspace', open: !currentToolkit, links: [
      { title: 'Home', href: '/overview', current: path === '/overview' },
      { title: 'Setup', href: '/setup', current: path === '/setup' || path.startsWith('/setup/') },
      { title: 'Actions', href: '/actions', current: path === '/actions' },
    ] });
    // One group per SEO-app toolkit, its sections flattened in order; the current toolkit opens by default.
    for (const tk of TOOLKITS.filter((x) => x.app === 'seo' && (internal || x.key !== 'assets'))) {
      const links = tk.sections.flatMap((s) => s.tools.filter((t) => visible(tk, t)).map((t) => link(tk, t)));
      if (links.length) groups.push({ title: tk.title, open: !!currentToolkit && currentToolkit.key === tk.key, links });
    }
  }
  return { app: a, tabs, groups };
}
