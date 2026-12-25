// Classic Home — Business Center (2026-12-20, owner-approved redesign of the
// Classic /overview home). Flag CLASSIC_HOME_CENTER (opt-in, carried by
// deploy.py). When on, /overview renders the business center below; when off,
// the shipped overview renders untouched.
//
// ONE data source: every figure comes from src/ros/home-center.js (the ROS
// Home loaders) or from the Classic Today cards the old home already computed,
// so Classic and ROS can never disagree. This module only reshapes and
// re-points hrefs at Classic surfaces — it runs no queries of its own.

export function classicHomeCenterEnabled(env = process.env) {
  return env.CLASSIC_HOME_CENTER === '1';
}

import { formatCents } from '../ros/home-center.js';
import { describe } from '../ros/weekly-metrics.js';

// Keyboard quick-open rails for the desk core (owner-approved mockup,
// 2026-12-20; Office added by the same day's missing-features audit —
// documents are a daily desk surface).
export const CLASSIC_QUICK_OPEN = [
  { keys: ['g', 'b'], label: 'Jobs board', href: '/field/board' },
  { keys: ['g', 'e'], label: 'Estimates', href: '/field/estimates' },
  { keys: ['g', 'p'], label: 'Payments', href: '/field/payments' },
  { keys: ['g', '$'], label: 'Books', href: '/books/home' },
  { keys: ['g', 't'], label: 'Tasks', href: '/crm/tasks' },
  { keys: ['g', 'i'], label: 'Inbox', href: '/crm/conversations' },
  { keys: ['g', 'a'], label: 'Approvals', href: '/harness/approvals' },
  { keys: ['g', 'd'], label: 'Documents', href: '/office/documents' },
];

// Directory groups for the Business tools area (missing-features audit,
// 2026-12-20): the features the default-flag census never saw get NAMED
// homes here. Every link is gated by the same registry/flag that gates the
// page itself (the route computes `features` from src/ia.js + config), so a
// flag-off install never renders a dead link, and a group with no live
// links is omitted entirely.
// RESERVED SLOTS (audit §6 — do not fill with dead links): Plan Center /
// Bid Board joins the Work surfaces when its branch lands; the WB-2
// Website Builder editor joins 'Websites'; DataRouter joins 'Grow & SEO'
// if Marcos enables it.
export function buildDirectoryGroups(features = {}, projectId) {
  const link = (label, href, note = '') => ({ label, href: withProject(href, projectId), note });
  const groups = [];
  if (features.store) {
    groups.push({
      label: 'Store',
      links: [link('Shelf', '/field/shelf'), link('Inventory', '/books/inventory'), link('Inventory value', '/books/inventory-value')],
    });
  }
  if (features.office) {
    groups.push({
      label: 'Office & Docs',
      links: [link('Document Library', '/office/documents'), link('Docs Editor', '/office/document'), link('Document View', '/office/document-view')],
    });
  }
  if (features.harness) {
    groups.push({
      label: 'AI Control',
      links: [
        link('Brain', '/harness/brain'), link('Approvals', '/harness/approvals'), link('Work Log', '/harness/work-log'),
        link('SOP Library', '/harness/sops'), link('Constitution', '/harness/constitution'), link('Agent Bridge', '/harness/bridge'),
        link('AI Permissions', '/harness/ai-permissions'),
      ],
    });
  }
  const websites = [
    ...(features.events ? [link('Events', '/crm/events')] : []),
    ...(features.mediaLibrary ? [link('Media Library', '/crm/media-library')] : []),
  ];
  if (websites.length) groups.push({ label: 'Websites', links: websites });
  // Realty / FlexMLS (Marcos's ruling, 2026-12-20): the home was reserved
  // here before the surface existed; the FlexMLS Classic UI lane has since
  // registered the realty toolkit (FLEXMLS_UI-gated), so the group lights up
  // exactly when that toolkit is live in this process — never a dead link.
  if (features.flexmls) {
    groups.push({ label: 'Realty', links: [
      link('MLS Search', '/realty/search', 'Listings, CMA and market stats'),
      link('Listing', '/realty/listing'),
      link('Hot Sheet', '/realty/hot-sheet'),
      link('Market Report', '/realty/market'),
      link('CMA', '/realty/cma'),
      link('FlexMLS Help', '/realty/help'),
    ] });
  }
  const crm = [...(features.memberships ? [link('Memberships & Courses', '/crm/memberships')] : [])];
  if (crm.length) groups.push({ label: 'CRM', links: crm });
  const grow = [
    ...(features.indexnow ? [link('IndexNow', '/seo/indexnow')] : []),
    ...(features.searchOpportunities ? [link('Search Opportunities', '/seo/search-opportunities')] : []),
    ...(features.urlInspection ? [link('URL Inspection', '/seo/url-inspection')] : []),
    ...(features.ga4Health ? [link('GA4 Health', '/traffic/ga4-health')] : []),
  ];
  if (grow.length) groups.push({ label: 'Grow & SEO', links: grow });
  // Grow Classic parity (2026-12-20): the ROS Grow hub's 21 workflow surfaces get a
  // named Classic home. Lights up exactly when the grow toolkit is registered in
  // this process (features.grow, computed from the live ia registry) — never a dead link.
  if (features.grow) {
    groups.push({
      label: 'Grow',
      links: [
        link('Grow Hub', '/grow/hub', 'Every Grow workflow, grouped like the ROS hub'),
        link('Launch Studio', '/grow/launch'), link('Business Journey', '/grow/journey'), link('Licenses & Permits', '/grow/licenses'),
        link('Territory Board', '/grow/territories'), link('Company Profiles', '/grow/companies'), link('Market Benchmark', '/grow/benchmark'),
        link('Growth Campaigns', '/grow/campaigns'), link('Strategy Turns', '/grow/strategy'), link('Stock Room', '/grow/stock'),
        link('Resource Board', '/grow/resources'), link('Weekly Scorecard', '/grow/scorecard'), link('Business Health Board', '/grow/board'),
      ],
    });
  }
  if (features.marketplace) {
    groups.push({
      label: 'Platform',
      links: [
        link('Marketplace', '/apps/store', 'Paid sales settle once Stripe Connect is wired'),
        link('Agent packages', '/marketplace'),
      ],
    });
  }
  if (features.netlife) {
    groups.push({
      label: 'Net Life',
      links: [link('Net Life', '/net-life', 'Personal — per-seat, not business numbers')],
    });
  }
  return groups;
}

const withProject = (href, projectId) => (href.includes('?') ? `${href}&project=${projectId}` : `${href}?project=${projectId}`);

// ROS surfaces that have a Classic twin get the Classic URL; everything else
// (field pages, harness, flows) already renders inside the Classic chrome.
function classicHref(href, projectId) {
  if (!href) return href;
  if (href === '/ros/tasks') return `/crm/tasks?project=${projectId}&mine=1`;
  return href;
}

function expiryLabel(expiresAt) {
  if (!expiresAt) return '';
  const raw = String(expiresAt);
  const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : raw.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return '';
  const when = d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
  return `Expires ${when}`;
}

export function buildClassicHomeModel({
  homeCenter,
  today = null,
  todayCenter = null,
  portfolio = [],
  actions = [],
  suggestions = [],
  aside = null,
  project = null,
  features = {},
  store = null,
  weekly = null,
} = {}) {
  const projectId = project?.id ?? homeCenter?.project?.id ?? null;
  const cards = new Map((today?.cards || []).map((c) => [c.key, c]));
  const bankCard = cards.get('bank');
  const tasksCard = cards.get('tasks');

  const hero = homeCenter?.nextMove
    ? { ...homeCenter.nextMove, href: classicHref(homeCenter.nextMove.href, projectId) }
    : null;

  const money = {
    weekIn: homeCenter.money.weekIn,
    owed: homeCenter.money.owed,
    drafts: homeCenter.money.drafts,
    bank: {
      display: bankCard && bankCard.value != null ? Number(bankCard.value).toLocaleString('en-US') : '—',
      href: bankCard?.href || `/books/bank-review?project=${projectId}`,
    },
  };

  const pipeline = {
    ...homeCenter.pipeline,
    aging: homeCenter.pipeline.aging
      ? { ...homeCenter.pipeline.aging, href: `/field/job?project=${projectId}&job=${homeCenter.pipeline.aging.jobId}` }
      : null,
  };

  const approvalItems = (homeCenter.waiting?.items || []).map((it) => ({ ...it, expiresLabel: expiryLabel(it.expiresAt) }));
  const actionRows = (actions || []).slice(0, 3).map((a) => ({
    title: a.title,
    sub: a.project_name || '',
    href: `/actions?project=${a.project_id}`,
  }));
  const waiting = (homeCenter.waiting || actionRows.length)
    ? {
        count: homeCenter.waiting?.count || 0,
        // Must carry the project: the bare '/harness/approvals' fails the
        // route's ownerPageScope and answers 404 {"error":"not_found"} —
        // every Decide button and the Approvals header link on this card
        // dead-ended on raw JSON (owner bug report, Dec 22, 2026).
        href: projectId ? `/harness/approvals?project=${projectId}` : '/harness/approvals',
        items: approvalItems,
        actionRows,
      }
    : null;

  const attention = (homeCenter.attention || []).map((item) => {
    if (item.kind === 'estimate' && item.docId) {
      return { ...item, href: `/field/payments?project=${projectId}&tab=estimates&doc=${item.docId}` };
    }
    return { ...item, href: classicHref(item.href, projectId) };
  });

  const todayRail = {
    tasksDue: tasksCard ? { value: tasksCard.value, late: tasksCard.late || 0, href: tasksCard.href } : null,
    topTask: todayCenter?.dueTasks?.[0]?.title || null,
    scheduledJobs: homeCenter.pipeline.scheduled || 0,
    calls: todayCenter?.calls || { count: 0, items: [] },
  };

  const top = (suggestions || [])[0];
  const seoStrip = top
    ? { text: `${top.rule_id} — ${top.affected} affected pages`, href: `/seo/site-audit?project=${projectId}` }
    : null;

  // Store strip (audit §1a): only when MERCH is on for the workspace — the
  // route passes null otherwise, and a project with no store data still
  // renders honest zeros from the shelf reports.
  const storeStrip = store
    ? {
        lowStock: Number(store.lowStockCount || 0),
        deadStock: { display: formatCents(Number.isInteger(store.deadStockCents) ? store.deadStockCents : null) },
        draftPos: Number(store.draftPos || 0),
        href: `/field/shelf?project=${projectId}`,
      }
    : null;

  // CEO Scorecard strip (audit §5): the same loadWeekly source ROS reads,
  // values formatted by the scorecard's own describe().
  const scorecard = weekly && Array.isArray(weekly.metrics) && weekly.metrics.length
    ? {
        items: weekly.metrics.slice(0, 6).map((m) => ({
          label: m.label,
          display: describe(m.key, m.current?.actual ?? null),
          result: m.cells?.[0]?.result || 'missing',
        })),
      }
    : null;

  const businesses = (portfolio || []).map((p) => ({
    id: p.id,
    name: p.name,
    domain: p.domain,
    health: p.health,
    lastRank: p.last_rank,
    openActions: Number(p.open_actions || 0),
    active: Number(p.id) === Number(projectId),
  }));

  return {
    project: homeCenter.project,
    dateLabel: homeCenter.dateLabel,
    pulse: homeCenter.pulse,
    hero,
    money,
    pipeline,
    waiting,
    attention,
    todayRail,
    seoStrip,
    storeStrip,
    scorecard,
    directoryGroups: buildDirectoryGroups(features, projectId),
    businesses,
    sources: aside?.sources || [],
    quickOpen: CLASSIC_QUICK_OPEN.map((item) => ({ ...item, href: withProject(item.href, projectId) })),
  };
}
