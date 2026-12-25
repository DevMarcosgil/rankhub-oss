/**
 * ROS D5 — Start-Loose App Shelf Engine (Extends /library & /library/dock)
 * Zero parallel app registry: every mini-app maps to a D1 canonical route.
 */

export const MINI_APP_INVENTORY = Object.freeze([
  { id: 'measure_roof', label: 'Measure a Roof', route: '/field/plan', draft_capable: true, loose_spine: 'field_measures', packs: ['roofing'] },
  { id: 'pin_house', label: 'Pin a House', route: '/field/map', draft_capable: true, loose_spine: 'field_canvass_pins', packs: ['roofing'] },
  { id: 'snap_photos', label: 'Snap Roof Photos', route: '/field/camera', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['roofing', 'remodel'] },
  { id: 'start_estimate', label: 'Start Estimate', route: '/field/estimates', draft_capable: true, loose_spine: 'field_estimates', packs: ['roofing'] },
  { id: 'log_claim', label: 'Log Insurance Claim', route: '/field/claim', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['roofing'] },
  { id: 'send_proposal', label: 'Send a Proposal', route: '/field/proposals', draft_capable: true, loose_spine: 'field_proposals', packs: ['roofing', 'remodel'] },
  { id: 'order_materials', label: 'Order Materials', route: '/field/orders', draft_capable: true, loose_spine: 'field_material_orders', packs: ['roofing'] },
  { id: 'get_paid', label: 'Get Paid / Collect', route: '/field/payments', draft_capable: true, loose_spine: 'crm_pay_transactions', packs: ['roofing', 'remodel', 'service', 'realty'] },
  { id: 'review_link', label: 'Send Review Link', route: '/local/review-link', draft_capable: true, loose_spine: 'stateless', packs: ['roofing', 'service'] },
  { id: 'scan_room', label: 'Scan a Room', route: '/field/measure', draft_capable: true, loose_spine: 'scan_drafts', packs: ['remodel', 'realty'] },
  { id: 'remodel_quote', label: 'Remodel Quote', route: '/field/estimator', draft_capable: true, loose_spine: 'field_estimates', packs: ['remodel'] },
  { id: 'client_selections', label: 'Client Selections', route: '/field/catalog', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['remodel'] },
  { id: 'change_order', label: 'Change Order', route: '/field/change-orders', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['remodel'] },
  { id: 'job_checklists', label: 'Job Checklists', route: '/field/checklists', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['remodel'] },
  { id: 'crew_hours', label: 'Log Crew Hours', route: '/field/timesheets', draft_capable: true, loose_spine: 'field_timesheets', packs: ['roofing', 'remodel'] },
  { id: 'work_order', label: 'Open Work Order', route: '/field/work-orders', draft_capable: true, loose_spine: 'field_work_orders', packs: ['service', 'facilities'] },
  { id: 'dispatch_tech', label: 'Dispatch Crew', route: '/field/dispatch', draft_capable: true, loose_spine: 'field_schedule', packs: ['service'] },
  { id: 'record_expense', label: 'Record Expense', route: '/books/receipts', draft_capable: true, loose_spine: 'books_receipts', packs: ['roofing', 'service'] },
  { id: 'add_lead', label: 'Add a Lead', route: '/crm/leads', draft_capable: true, loose_spine: 'crm_contacts', packs: ['roofing', 'realty'] },
  { id: 'prep_listing', label: 'Prep a Listing', route: '/pm/properties', draft_capable: true, loose_spine: 'pm_properties', packs: ['realty'] },
  { id: 'maintenance_plans', label: 'Preventive Maint.', route: '/field/plans', draft_capable: true, loose_spine: 'field_plans', packs: ['facilities'] },
  { id: 'maint_request', label: 'Maint. Request', route: '/pm/maintenance', draft_capable: true, loose_spine: 'pm_requests', packs: ['facilities'] },
  { id: 'prop_inspection', label: 'Property Inspection', route: '/pm/inspections', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['facilities'] },
  { id: 'owner_approvals', label: 'Owner Approvals', route: '/pm/owner-approvals', draft_capable: false, gap: 'NO_SHIPPED_DRAFT_STATE_GAP', packs: ['facilities'] },
]);

export const TRADE_PACK_DEFAULTS = Object.freeze({
  roofing: ['measure_roof', 'pin_house', 'snap_photos', 'start_estimate', 'log_claim', 'send_proposal', 'order_materials', 'get_paid'],
  remodel: ['scan_room', 'remodel_quote', 'client_selections', 'change_order', 'job_checklists', 'snap_photos', 'send_proposal', 'get_paid'],
  service: ['work_order', 'start_estimate', 'dispatch_tech', 'get_paid', 'record_expense', 'review_link'],
  realty: ['add_lead', 'prep_listing', 'scan_room', 'get_paid'],
  facilities: ['maintenance_plans', 'maint_request', 'prop_inspection', 'owner_approvals', 'work_order'],
});

const BY_ID = new Map(MINI_APP_INVENTORY.map((m) => [m.id, m]));

export function buildMiniAppHref(miniApp) {
  if (!miniApp) return '/library';
  if (miniApp.draft_capable && miniApp.loose_spine !== 'stateless') {
    const sep = miniApp.route.includes('?') ? '&' : '?';
    return `${miniApp.route}${sep}draft=1`;
  }
  return miniApp.route;
}

export function buildAppShelfViewModel({ tradePack = 'roofing', customTileIds = null, unattachedDrafts = [] } = {}) {
  const packKey = Object.prototype.hasOwnProperty.call(TRADE_PACK_DEFAULTS, tradePack) ? tradePack : 'roofing';
  const ids = Array.isArray(customTileIds) && customTileIds.length > 0 ? customTileIds : TRADE_PACK_DEFAULTS[packKey];
  const tiles = ids.map((id) => BY_ID.get(id)).filter(Boolean).map((m) => ({ ...m, href: buildMiniAppHref(m) }));
  const pages = [];
  for (let i = 0; i < tiles.length; i += 8) {
    pages.push({ page_num: pages.length + 1, tiles: tiles.slice(i, i + 8) });
  }
  return {
    trade_pack: packKey,
    total_tiles: tiles.length,
    pages,
    unattached_drafts_count: Array.isArray(unattachedDrafts) ? unattachedDrafts.length : 0,
    unattached_drafts: Array.isArray(unattachedDrafts) ? unattachedDrafts : [],
  };
}

export function reorderShelfTiles(tileIds = [], fromIndex, toIndex) {
  const copy = [...tileIds];
  if (fromIndex < 0 || fromIndex >= copy.length || toIndex < 0 || toIndex >= copy.length) return copy;
  const [moved] = copy.splice(fromIndex, 1);
  copy.splice(toIndex, 0, moved);
  return copy;
}
