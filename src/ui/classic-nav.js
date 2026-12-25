import { config } from '../config.js';
import { TOOLKITS, findTool, toolPath } from '../ia.js';
import { NAV_EXCLUDED } from './mobile-nav.js';

const INTERNAL_TOOLS = new Set(['assets', 'assets-list', 'agents', 'playbook', 'discoveries', 'listing-photos']);

const WORKFLOWS = [
  ['Today & Inbox', 'inbox', [
    ['Overview', '/overview'], ['Actions', '/actions'], ['Field today', '/field/home'], ['Inbox', '/crm/conversations'], ['Tasks', '/crm/tasks'], ['Flows', '/flows'],
  ]],
  ['Work', 'jobs', [
    ['Jobs board', '/field/board'], ['Calendar', '/field/calendar'], ['Estimates', '/field/estimates'], ['Proposals', '/field/proposals'], ['Maintenance', '/pm/maintenance'], ['Office & Docs', '/office/documents'],
    // RESERVED (missing-features audit, 2026-12-20): Plan Center / Bid Board
    // takes the next Work slot when its branch lands — no link until then.
  ]],
  ['Properties & Clients', 'crm', [
    ['Contacts', '/crm/contacts'], ['Deals', '/crm/opportunities'], ['Properties', '/pm/properties'], ['Leases', '/pm/leases'], ['Moves', '/concierge/moves'], ['Partner referrals', '/concierge/referrals'],
  ]],
  ['Money', 'billing', [
    ['Payments', '/crm/payments'], ['Receivables', '/field/receivables'], ['Books', '/books/home'], ['Bank accounts', '/books/bank'],
  ]],
  ['Grow', 'ranks', [
    ['SEO dashboard', '/seo/dashboard'], ['Site audit', '/seo/site-audit'], ['Local rankings', '/local/map-rank'], ['Reports', '/reports/my-reports'],
    // Grow Classic parity (2026-12-20): the ROS Grow hub's workflows, in Classic.
    // The hub is the directory; the four named surfaces Marcos called out ride beside it.
    ['Grow hub', '/grow/hub'], ['Business Journey', '/grow/journey'], ['Launch Studio', '/grow/launch'], ['Territory Board', '/grow/territories'], ['Stock Room', '/grow/stock'],
  ]],
];

// Agent Library (flag AGENT_LIBRARY, migration 830): joins Today & Inbox beside
// Flows only when the flag is on — a module-load registration like the App
// Library's flag-gated entries, so a flag-off install never shows a dead link.
if (process.env.AGENT_LIBRARY === '1') {
  const todayGroup = WORKFLOWS.find(([title]) => title === 'Today & Inbox');
  if (todayGroup) todayGroup[2].push(['Agent Library', '/agents']);
}

// Store (Shelf/merchandising, MERCH flag): joins the Money group only when
// merch is on — same module-load registration pattern as Agent Library, so a
// merch-off install never shows a dead link. (Classic Home audit, 2026-12-20:
// the Store had no named Classic home anywhere in the nav.)
if (process.env.MERCH === '1') {
  const moneyGroup = WORKFLOWS.find(([title]) => title === 'Money');
  if (moneyGroup) moneyGroup[2].push(['Store', '/field/shelf']);
}

// Top-level "Automations" tab (owner order, 2026-12-14): sits in the Classic
// topbar pill row and the ROS topbar, in addition to the Flows tile/nav
// entries. Ungated like the Flows tile itself (toolkit-null registry app), so
// no entitlement check lives here. `current` lights on either flows route.
export function automationsTab(currentPath = '', projectId = null, ros = false) {
  const base = ros ? '/ros/flows' : '/flows';
  return {
    label: 'Automations',
    href: projectId ? `${base}?project=${projectId}` : base,
    current: currentPath === '/flows' || currentPath === '/ros/flows',
  };
}

export function classicToolVisible(toolkit, tool, internal, currentPath = '') {
  const href = toolPath(toolkit.key, tool.slug);
  return (internal || !INTERNAL_TOOLS.has(tool.slug)) && (!NAV_EXCLUDED.has(href) || href === currentPath);
}

export function classicWorkflows(apps, currentPath, { flowsEnabled = config.flows.enabled } = {}) {
  return WORKFLOWS.map(([title, icon, shortcuts]) => {
    const links = shortcuts.flatMap(([label, route]) => {
      if (route === '/flows' && !flowsEnabled) return [];
      const fieldPayments = route === '/crm/payments' && apps.has('field') &&
        (currentPath?.startsWith('/field/') || !apps.has('crm'));
      const href = fieldPayments ? '/field/payments' : route;
      const [, toolkit, slug] = href.split('/');
      if (slug) {
        const found = findTool(toolkit, slug);
        if (!found || !apps.has(found.toolkit.app)) return [];
      }
      return [{ label, href, current: currentPath === href }];
    });
    return { title, icon, links, current: links.some(link => link.current) };
  }).filter(group => group.links.length);
}

export function classicToolkits(app, apps, internal) {
  return TOOLKITS.filter(toolkit => toolkit.app === app && apps.has(toolkit.app) && (internal || toolkit.key !== 'assets'));
}
