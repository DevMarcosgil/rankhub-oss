// Pack D — Phase 1: Contractor-Shaped Onboarding Extension, Append-Only Work Log,
// Jobs Brief Template, Roofing Starter Pack, Blueprint Landing Page, Business-in-a-Box.

import { TRUE_PLAN_BUNDLE, getTruePlan } from './phase0-core.js';

export const CONTRACTOR_TRADES = Object.freeze({
  roofing: {
    slug: 'roofing',
    label: 'Roofing & Exterior',
    stages: ['Lead', 'Inspection', 'Bid Sent', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Paid'],
    services: [
      { key: 'roof_inspection', label: 'Roof Inspection', unit: 'EA', unit_price_cents: null },
      { key: 'shingle_replacement', label: 'Architectural Shingle Replacement', unit: 'SQ', unit_price_cents: null },
      { key: 'flashing_repair', label: 'Flashing & Penetration Repair', unit: 'EA', unit_price_cents: null },
      { key: 'gutter_guard', label: 'Gutter & Downspout Service', unit: 'LF', unit_price_cents: null },
    ],
  },
  property_maintenance: {
    slug: 'property_maintenance',
    label: 'Property & Facility Maintenance',
    stages: ['Request', 'Walkthrough', 'Bid Sent', 'Approved', 'Scheduled', 'Completed', 'Invoiced', 'Paid'],
    services: [
      { key: 'preventive_check', label: 'Preventive Maintenance Check', unit: 'EA', unit_price_cents: null },
      { key: 'general_repair', label: 'General Facility Repair', unit: 'HR', unit_price_cents: null },
    ],
  },
  interior_remodel: {
    slug: 'interior_remodel',
    label: 'Interior Repair & Remodel',
    stages: ['Lead', 'Walkthrough', 'Estimate', 'Sold', 'In Progress', 'Punch List', 'Paid'],
    services: [
      { key: 'drywall_patch', label: 'Drywall Hang & Finish', unit: 'SF', unit_price_cents: null },
      { key: 'interior_paint', label: 'Interior Paint', unit: 'SF', unit_price_cents: null },
    ],
  },
});

// Phase 1 #5: Contractor-shaped onboarding (extends Grand Finale onboarding engine).
export function buildContractorOnboardingFlow({ companyName = '', tradeSlug = 'roofing', planCode = 'free' } = {}) {
  const trade = CONTRACTOR_TRADES[String(tradeSlug || 'roofing').toLowerCase()] || CONTRACTOR_TRADES.roofing;
  const plan = getTruePlan(planCode);
  return {
    extends_module: 'src/saas/onboarding-engine.js',
    company_name: String(companyName || '').trim() || '[NEEDS YOUR WORDING]',
    trade: trade.slug,
    trade_label: trade.label,
    plan_code: plan.code,
    stages: [...trade.stages],
    pricebook_skeleton: trade.services.map((s) => ({ ...s, unit_price_cents: null })),
    first_job_walkthrough: [
      { step: 1, label: 'Add your first customer and address', app: 'customers' },
      { step: 2, label: 'Take site photos and create a draft estimate', app: 'capture' },
      { step: 3, label: 'Enter your own unit prices and review the bid', app: 'jobs' },
      { step: 4, label: 'Convert to a job and track payment in Money', app: 'money' },
    ],
    ship_dark: true,
  };
}

// Phase 1 #6: Append-only Work Log (trust surface for system + connected AI actions).
export function createWorkLogEntry({
  workspaceId,
  projectId = 0,
  actorType = 'system',
  actorLabel = 'System',
  category = 'record_change',
  summaryText = '',
  payload = null,
} = {}) {
  if (!workspaceId) throw new Error('workspaceId is required');
  return Object.freeze({
    workspace_id: Number(workspaceId),
    project_id: Number(projectId || 0),
    actor_type: String(actorType || 'system'),
    actor_label: String(actorLabel || 'System'),
    category: String(category || 'record_change'),
    summary_text: String(summaryText || '').trim(),
    payload_json: payload ? JSON.stringify(payload) : null,
    append_only: true,
    created_at: new Date().toISOString(),
  });
}

export function filterWorkLog(entries = [], { workspaceId, actor = '', day = '' } = {}) {
  return entries.filter((e) => {
    if (Number(e.workspace_id) !== Number(workspaceId)) return false;
    if (actor && String(e.actor_label).toLowerCase() !== String(actor).toLowerCase()) return false;
    if (day && !String(e.created_at || '').startsWith(String(day))) return false;
    return true;
  });
}

function csvCell(value) {
  const s = String(value ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Phase 1 #6: One-tap Work Log export (JSON payload or downloadable CSV).
export function buildWorkLogExport(entries = [], format = 'json') {
  if (String(format).toLowerCase() === 'csv') {
    const header = 'id,created_at,actor_type,actor_label,category,summary_text';
    const lines = entries.map((e) =>
      [e.id ?? '', e.created_at || '', e.actor_type || '', e.actor_label || '', e.category || '', e.summary_text || '']
        .map(csvCell)
        .join(',')
    );
    return {
      format: 'csv',
      content_type: 'text/csv; charset=utf-8',
      filename: 'work-log-export.csv',
      body: [header, ...lines].join('\n') + '\n',
    };
  }
  return {
    format: 'json',
    content_type: 'application/json; charset=utf-8',
    filename: null,
    body: {
      exported_at: new Date().toISOString(),
      count: entries.length,
      entries,
    },
  };
}

// Phase 1 #7: Jobs Brief Template (printable/shareable 1-page brief from job record).
export function buildJobBrief(job = {}) {
  return {
    job_id: job.id || null,
    job_code: job.code || '',
    customer_name: job.customer_name || '[NEEDS YOUR WORDING]',
    service_address: job.address || '[NEEDS YOUR WORDING]',
    scope_summary: job.scope || '[NEEDS YOUR WORDING]',
    materials: Array.isArray(job.materials) ? job.materials : [],
    schedule_window: job.schedule_window || 'Unscheduled',
    contacts: Array.isArray(job.contacts) ? job.contacts : [],
    printable_one_page: true,
  };
}

// Phase 1 #8: Roofing Pack as first shaped form (generalized from Facility Pack).
export function buildRoofingShapedPack() {
  return {
    pack_slug: 'roofing_starter_v1',
    label: 'Roofing & Exterior Starter Form',
    adoptable_and_reshapable: true,
    stages: [...CONTRACTOR_TRADES.roofing.stages],
    task_cards: [
      { code: 'RF-01', title: 'Initial Roof & Attic Inspection', owner_hat: 'Estimator', price_cents: null },
      { code: 'RF-02', title: 'Material Takeoff & Waste Verification', owner_hat: 'Estimator', price_cents: null },
      { code: 'RF-03', title: 'Crew Schedule & Safety Setup', owner_hat: 'Production', price_cents: null },
      { code: 'RF-04', title: 'Final Walkthrough & Cleanup Sign-Off', owner_hat: 'Crew Lead', price_cents: null },
    ],
    sop_placeholders: [
      { key: 'sop_tearoff', title: 'Tear-Off & Decking SOP', body: '[NEEDS YOUR WORDING]' },
      { key: 'sop_warranty', title: 'Workmanship Warranty Terms', body: '[NEEDS YOUR WORDING]' },
    ],
    estimate_shells: [
      { key: 'est_shingle_gbb', title: 'Good / Better / Best Shingle Proposal', unit_price_cents: null },
      { key: 'est_repair', title: 'Leak & Flashing Repair Estimate', unit_price_cents: null },
    ],
  };
}

// Phase 1 #9: VerticalAgent Blueprint Landing Page view model (original copy, zero invented stats/testimonials).
export function buildBlueprintLandingModel() {
  return {
    brand_name: 'HarnessBiz',
    domain: 'verticalagent.app',
    headline: 'Run your contracting business from one calm, phone-first workspace.',
    subheadline:
      'Jobs, bids, field photos, books, and your own AI helpers—shaped to your trade with flat workspace pricing and zero surprise sends.',
    // Dec 23, 2026 app-only model (superseding the Dec 22, 2026 open-source
    // pivot, which superseded the Dec 16, 2026 rental model): hosted is
    // $37/mo, bring your own AI; the marketplace takes 5%. The old
    // Free/Pro/Agency ladder is dead and must not render on the public landing.
    // Display only: TRUE_PLAN_BUNDLE stays the billing/entitlement source.
    plans: [
      { name: 'Hosted', monthly_price_cents: 3700 },
    ],
    stats: [
      {
        value: '10',
        label: 'Built-in ROS apps in one workspace',
        source_footnote: 'Source: RankHub ROS shell inventory (Today, Jobs, Schedule, Customers, Calls, Capture, Money, Grow, Ask, All Tools).',
      },
      {
        value: '0',
        label: 'Per-seat fees or surprise credit meters',
        source_footnote: 'Source: HarnessBiz model — $37/mo hosted, bring your own AI.',
      },
      {
        value: '5%',
        label: 'Marketplace fee when you sell your own harness',
        source_footnote: 'Source: HarnessBiz app-only model (Dec 23, 2026).',
      },
    ],
    testimonials: [],
  };
}

// Phase 1 #10: Business-in-a-Box Pack (adoptable drafts with [NEEDS YOUR WORDING]).
export function buildBusinessInABoxTemplates() {
  return [
    {
      template_key: 'bib_sop_estimating',
      category: 'SOP',
      title: 'Estimating & Bid Approval SOP',
      body_text: 'Purpose: [NEEDS YOUR WORDING]\nSteps: [NEEDS YOUR WORDING]\nApproval Rules: [NEEDS YOUR WORDING]',
      status: 'draft',
    },
    {
      template_key: 'bib_sop_job_closeout',
      category: 'SOP',
      title: 'Job Closeout & Final Walkthrough SOP',
      body_text: 'Checklist: [NEEDS YOUR WORDING]\nCustomer Sign-Off Terms: [NEEDS YOUR WORDING]',
      status: 'draft',
    },
    {
      template_key: 'bib_business_plan_1page',
      category: 'Business Plan',
      title: 'One-Page Trade Business Plan',
      body_text: 'Target Market: [NEEDS YOUR WORDING]\nService Area: [NEEDS YOUR WORDING]\nPricing & Margin Policy: [NEEDS YOUR WORDING]',
      status: 'draft',
    },
    {
      template_key: 'bib_role_checklist_owner',
      category: 'Role Checklist',
      title: 'Owner Weekly Operating Checklist',
      body_text: 'Weekly Cash & AR Review: [NEEDS YOUR WORDING]\nCrew & Schedule Review: [NEEDS YOUR WORDING]',
      status: 'draft',
    },
  ];
}
