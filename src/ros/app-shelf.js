// ROS D5 — Swipeable App Shelf & Roofer Starter Set
// Every mini-app maps 1-to-1 to a cleared D1 canonical route. Zero invented routes.
// Loose draft support is declared honestly per shipped spine (flagging NO_SHIPPED_DRAFT_STATE_GAP where absent).

export const MINI_APP_CATALOG = Object.freeze({
  // Roofer Starter Set (Page 1 & Page 2)
  measure_roof: {
    id: 'measure_roof',
    name: 'Measure a Roof',
    action: 'Trace facets, pitch & waste',
    route: '/field/plan',
    loose_href: '/field/plan?draft=1',
    icon: 'ruler',
    supports_loose_draft: true,
    draft_spine: 'field_measures',
  },
  pin_house: {
    id: 'pin_house',
    name: 'Pin a House',
    action: 'Log a door knock on territory map',
    route: '/field/map',
    loose_href: '/field/map?draft=1',
    icon: 'map-pin',
    supports_loose_draft: true,
    draft_spine: 'field_canvass_pins',
  },
  snap_photos: {
    id: 'snap_photos',
    name: 'Snap Photos',
    action: 'Take & tag site photos',
    route: '/field/camera',
    loose_href: '/field/camera',
    icon: 'camera',
    supports_loose_draft: false,
    draft_gap: 'NO_SHIPPED_DRAFT_STATE_GAP',
  },
  start_estimate: {
    id: 'start_estimate',
    name: 'Start Estimate',
    action: 'Build an insurance or retail quote',
    route: '/field/estimates',
    loose_href: '/field/estimates?new=1',
    icon: 'calculator',
    supports_loose_draft: true,
    draft_spine: 'field_estimates',
  },
  log_claim: {
    id: 'log_claim',
    name: 'Log a Claim',
    action: 'Track carrier, adjuster & ACV/RCV',
    route: '/field/claim',
    loose_href: '/field/claim',
    icon: 'shield',
    supports_loose_draft: false,
    draft_gap: 'NO_SHIPPED_DRAFT_STATE_GAP',
  },
  send_proposal: {
    id: 'send_proposal',
    name: 'Send Proposal',
    action: 'Package quote for e-sign',
    route: '/field/proposals',
    loose_href: '/field/proposals?new=1',
    icon: 'file-signature',
    supports_loose_draft: true,
    draft_spine: 'field_proposals',
  },
  order_materials: {
    id: 'order_materials',
    name: 'Order Materials',
    action: 'Draft supplier material PO',
    route: '/field/orders',
    loose_href: '/field/orders?new=1',
    icon: 'truck',
    supports_loose_draft: true,
    draft_spine: 'field_material_orders',
  },
  get_paid: {
    id: 'get_paid',
    name: 'Get Paid',
    action: 'Invoice or collect payment',
    route: '/field/payments',
    loose_href: '/field/payments?adding=1',
    icon: 'dollar-sign',
    supports_loose_draft: true,
    draft_spine: 'crm_pay_transactions',
  },
  review_link: {
    id: 'review_link',
    name: 'Review Link',
    action: 'Copy Google review link',
    route: '/local/review-link',
    loose_href: '/local/review-link',
    icon: 'star',
    supports_loose_draft: false,
    draft_spine: null,
  },
  log_hours: {
    id: 'log_hours',
    name: 'Log Hours',
    action: 'Clock crew time',
    route: '/field/timesheets',
    loose_href: '/field/timesheets',
    icon: 'clock',
    supports_loose_draft: true,
    draft_spine: 'field_timesheets',
  },
  record_expense: {
    id: 'record_expense',
    name: 'Log Expense',
    action: 'Snap receipt & record spend',
    route: '/field/expenses',
    loose_href: '/field/expenses?new=1',
    icon: 'receipt',
    supports_loose_draft: true,
    draft_spine: 'books_receipts',
  },
  add_lead: {
    id: 'add_lead',
    name: 'Add a Lead',
    action: 'Capture new homeowner or client',
    route: '/crm/leads',
    loose_href: '/crm/leads?new=1',
    icon: 'user-plus',
    supports_loose_draft: true,
    draft_spine: 'crm_contacts',
  },
  flows: {
    id: 'flows',
    name: 'Flows',
    action: 'Automate follow-ups & reminders',
    route: '/flows',
    loose_href: '/flows',
    icon: 'workflow',
    supports_loose_draft: false,
    draft_gap: 'NO_SHIPPED_DRAFT_STATE_GAP',
  },
});

export const TRADE_DEFAULT_PAGES = Object.freeze({
  roofing: [
    ['measure_roof', 'pin_house', 'snap_photos', 'start_estimate', 'log_claim', 'send_proposal', 'order_materials', 'get_paid'],
    ['review_link', 'log_hours', 'record_expense', 'add_lead'],
  ],
  default: [
    ['start_estimate', 'send_proposal', 'get_paid', 'snap_photos', 'add_lead', 'record_expense', 'log_hours', 'review_link'],
  ],
});

// Default home screens for the customizable App Shelf: named pages of
// app-registry ids. Every id below resolves to a discoverable registry app
// with a real working route, so the defaults carry no tile the registry
// cannot back. Verified by test/ui.shelf-pages.pure.test.js.
export const REGISTRY_SHELF_PAGES = Object.freeze({
  // Business-center defaults (2026-12-19 redesign): Screen 1 "Quick Actions"
  // is the day-to-day dozen from the approved Home mockup, expressed in
  // registry ids (the shelf persists registry apps only - destinations like
  // Properties, Brain and Approvals are reached from Home's own cards, not
  // shelf tiles). Pages 2-3 group the office and growth/money apps.
  roofing: [
    { name: 'Quick Actions', apps: ['jobs', 'schedule', 'calls', 'payments', 'customers', 'camera', 'tasks', 'estimates', 'proposals', 'invoices', 'expenses', 'pipeline'] },
    { name: 'Office', apps: ['messages', 'calendar', 'docs', 'forms', 'crew', 'facilities', 'contracts', 'photos', 'ai-receptionist', 'flows', 'settings'] },
    { name: 'Grow & Money', apps: ['google-business', 'reviews', 'seo-optimizer', 'website', 'ads', 'social', 'directories', 'money-reports', 'job-costing', 'ai-visibility', 'review-responder', 'lead-responder'] },
  ],
  default: [
    { name: 'Quick Actions', apps: ['jobs', 'schedule', 'calls', 'payments', 'customers', 'camera', 'tasks', 'estimates', 'proposals', 'invoices', 'expenses', 'pipeline'] },
    { name: 'Office', apps: ['messages', 'calendar', 'docs', 'forms', 'crew', 'facilities', 'contracts', 'photos', 'ai-receptionist', 'flows', 'settings'] },
    { name: 'Grow & Money', apps: ['google-business', 'reviews', 'seo-optimizer', 'website', 'ads', 'social', 'directories', 'money-reports', 'job-costing', 'ai-visibility', 'review-responder', 'lead-responder'] },
  ],
});

export function defaultShelfPages(tradeKey = 'default') {
  const pages = REGISTRY_SHELF_PAGES[tradeKey] || REGISTRY_SHELF_PAGES.default;
  return pages.map((p) => ({ name: p.name, apps: [...p.apps] }));
}

export function buildShelfPages(tradeKey = 'roofing', customPages = null) {
  const rawPages = Array.isArray(customPages) && customPages.length > 0
    ? customPages
    : (TRADE_DEFAULT_PAGES[tradeKey] || TRADE_DEFAULT_PAGES.default);

  return rawPages.map((ids, pageIndex) => ({
    page_number: pageIndex + 1,
    apps: ids
      .map((id) => MINI_APP_CATALOG[id])
      .filter(Boolean)
      .map((app) => ({
        ...app,
        href: app.supports_loose_draft ? app.loose_href : app.route,
      })),
  })).filter((p) => p.apps.length > 0);
}

export function addMiniAppToPage(pages, pageIndex, appId) {
  if (!MINI_APP_CATALOG[appId]) throw new Error(`unknown_mini_app:${appId}`);
  const next = pages.map((p) => [...p]);
  while (next.length <= pageIndex) next.push([]);
  if (!next[pageIndex].includes(appId)) {
    next[pageIndex].push(appId);
  }
  return next;
}

export function removeMiniAppFromPage(pages, pageIndex, appId) {
  return pages
    .map((p, idx) => (idx === pageIndex ? p.filter((id) => id !== appId) : [...p]))
    .filter((p) => p.length > 0);
}

export function moveMiniAppBetweenPages(pages, fromPageIdx, toPageIdx, appId) {
  if (!MINI_APP_CATALOG[appId]) throw new Error(`unknown_mini_app:${appId}`);
  const removed = pages.map((p, idx) => (idx === fromPageIdx ? p.filter((id) => id !== appId) : [...p]));
  while (removed.length <= toPageIdx) removed.push([]);
  if (!removed[toPageIdx].includes(appId)) {
    removed[toPageIdx].push(appId);
  }
  return removed.filter((p) => p.length > 0);
}
