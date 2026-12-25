// Clay Final 20 Operator Workflows (Migration 638)
// Organized into the 5 Human Workflow Hubs (zero dev telemetry, Ship Dark by default).

export const CLAY_FINAL_20_FLAG_KEY = 'wave638.clay_final_20.enabled';

export const HUMAN_WORKFLOW_HUBS = Object.freeze([
  { key: 'today_inbox', label: 'Today & Inbox' },
  { key: 'work', label: 'Work' },
  { key: 'properties_clients', label: 'Properties & Clients' },
  { key: 'money', label: 'Money' },
  { key: 'grow', label: 'Grow' },
]);

export const CLAY_FINAL_20_FEATURES = Object.freeze([
  { id: 'c01', hub: 'today_inbox', title: 'Morning 3-Priority Card', route: '/field/home', spine: 'field_jobs', shipDark: true },
  { id: 'c02', hub: 'today_inbox', title: 'Missed-Call Draft Queue', route: '/crm/call-report', spine: 'crm_contacts', shipDark: true },
  { id: 'c03', hub: 'today_inbox', title: 'Weather Hold Alert Banner', route: '/field/calendar', spine: 'field_jobs', shipDark: true },
  { id: 'c04', hub: 'today_inbox', title: 'One-Tap Approval Tray', route: '/actions', spine: 'scan_drafts', shipDark: true },
  { id: 'c05', hub: 'work', title: 'Job Photo Before/After Strip', route: '/field/board', spine: 'field_jobs', shipDark: true },
  { id: 'c06', hub: 'work', title: 'On-Site Change Order Draft', route: '/field/change-orders', spine: 'field_change_orders', shipDark: true },
  { id: 'c07', hub: 'work', title: 'Crew Material Pull Sheet', route: '/field/orders', spine: 'field_suppliers', shipDark: true },
  { id: 'c08', hub: 'work', title: 'Daily Field Pack 1-Tap Seed', route: '/field/settings', spine: 'field_form_templates', shipDark: true },
  { id: 'c09', hub: 'properties_clients', title: 'Property History Timeline', route: '/pm/properties', spine: 'field_measures', shipDark: true },
  { id: 'c10', hub: 'properties_clients', title: 'Client Sign-Off Status Card', route: '/crm/contracts', spine: 'field_document_sign_requests', shipDark: true },
  { id: 'c11', hub: 'properties_clients', title: 'Multi-Facility Switcher', route: '/field/facility', spine: 'field_jobs', shipDark: true },
  { id: 'c12', hub: 'properties_clients', title: 'Territory Canvassing Log', route: '/field/canvassing', spine: 'crm_contacts', shipDark: true },
  { id: 'c13', hub: 'money', title: 'Proposal Brand Logo Preview', route: '/field/proposals', spine: 'field_workspace_kv', shipDark: true },
  { id: 'c14', hub: 'money', title: 'Deposit Received Prompt', route: '/crm/payments', spine: 'crm_pay_transactions', shipDark: true },
  { id: 'c15', hub: 'money', title: 'Job Margin Guardrail Check', route: '/books/journal', spine: 'ledger', shipDark: true },
  { id: 'c16', hub: 'money', title: 'Unbilled Completed Jobs List', route: '/field/receivables', spine: 'field_jobs', shipDark: true },
  { id: 'c17', hub: 'grow', title: 'SEO & GBP AI Fix-Pack Export', route: '/seo/site-audit', spine: 'field_workspace_kv', shipDark: true },
  { id: 'c18', hub: 'grow', title: 'Review Request Draft Queue', route: '/crm/reputation', spine: 'crm_contacts', shipDark: true },
  { id: 'c19', hub: 'grow', title: 'Repeat-Client Annual Checkup', route: '/field/plans', spine: 'field_jobs', shipDark: true },
  { id: 'c20', hub: 'grow', title: 'Referral Partner Tracker', route: '/concierge/referrals', spine: 'crm_contacts', shipDark: true },
]);

export function groupClayFeaturesByHub() {
  return HUMAN_WORKFLOW_HUBS.map((hub) => ({
    ...hub,
    items: CLAY_FINAL_20_FEATURES.filter((f) => f.hub === hub.key),
  }));
}
