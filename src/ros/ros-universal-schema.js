/**
 * RankHub ROS — Universal 6-Zone Page Schema, 10-App Architecture, Route/Title Enforcement & 55-Year-Old Guardrails (v2)
 * Node 22 ESM | Zero external dependencies | Extends shipped ROS D1/D2/D3/D4 contracts
 */

export const REQUIRED_PAGE_ZONES = Object.freeze([
  'topbar',
  'header_cta',
  'context_strip',
  'content_area',
  'danger_zone',
  'bottom_dock',
]);

export const PLAIN_LANGUAGE_LABELS = Object.freeze({
  'Open A/R': 'Unpaid Invoices',
  'A/R Aging': 'Overdue Invoices',
  'Accounts Receivable': 'Who Owes You',
  'Accounts Payable': 'Bills to Pay',
  'A/P Aging': 'Overdue Bills',
  'GP AFTER LABOR': 'Job Profit',
  'job costing + A/P': 'Job Costs',
  'Colours by': 'Color by',
  'All Tools': 'Settings & Admin',
  'Source: own records': '',
  'SERP Checker': 'Google Search Check',
  'PLA Research': 'Google Ads Check',
  'GA4 Measurement Health': 'Website Tracking Check',
  'RCV (ALL)': 'Full Replacement Value',
  'ACV (ALL)': 'Actual Cash Value',
});

/**
 * Fixes all 13 H1-MISMATCH routes + 2 missing-H1 routes found in the 369-page scan.
 */
export const CANONICAL_PAGE_TITLES = Object.freeze({
  '/crm/companies': 'Companies',
  '/crm/tasks': 'Follow-Up Tasks',
  '/crm/custom-fields': 'Custom Fields',
  '/books/statements': 'Financial Statements',
  '/books/receipts': 'Receipts',
  '/books/vendors': 'Vendors',
  '/books/1099': '1099 Contractors',
  '/books/mileage': 'Mileage Log',
  '/books/mileage-new': 'Log Mileage',
  '/books/fixed-assets': 'Equipment & Vehicles',
  '/books/inventory': 'Materials & Inventory',
  '/books/inventory-value': 'Inventory Value',
  '/books/marketing-roi': 'Marketing Return',
  '/settings/domains': 'Web Domains',
  '/settings/scoring': 'Lead Scoring',
});

/**
 * Canonical 301 redirect map for retired / singular legacy routes.
 */
export const RETIRED_ROUTE_REDIRECTS = Object.freeze({
  '/crm/dashboard': '/library/app/today',
  '/field/job': '/field/board',
  '/field/owner-approvals': '/pm/owner-approvals',
  '/field/customers': '/crm/contacts',
  '/pm/property': '/pm/properties',
  '/pm/unit': '/pm/units',
  '/pm/lease': '/pm/leases',
  '/field/photo': '/field/photos',
  '/settings': '/library/app/all-tools',
});

const DEV_META_PATTERNS = [
  /\b(META_PAGE_TOKEN|PSI_API_KEY|XAI_API_KEY|SSO_OIDC_ENABLED)\b/g,
  /\bdocs\/CHANGELOG-field\.md\b/g,
  /\bClaude connected\b/gi,
  /\/(var|srv|home|opt|usr)\/[A-Za-z0-9._/-]+/g,
];

/**
 * Strips developer env var names, internal file paths, and known-bug strings
 * before any contractor-facing page renders.
 */
export function sanitizeContractorCopy(text) {
  let out = String(text ?? '');
  for (const rx of DEV_META_PATTERNS) {
    out = out.replace(rx, '');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

export function translateJargon(label) {
  const key = String(label ?? '').trim();
  if (Object.prototype.hasOwnProperty.call(PLAIN_LANGUAGE_LABELS, key)) {
    return PLAIN_LANGUAGE_LABELS[key];
  }
  return sanitizeContractorCopy(key);
}

export function resolveCanonicalPageTitle(pathname, fallbackTitle = '') {
  const clean = String(pathname || '').split('?')[0].replace(/\/+$/, '') || '/library';
  if (Object.prototype.hasOwnProperty.call(CANONICAL_PAGE_TITLES, clean)) {
    return CANONICAL_PAGE_TITLES[clean];
  }
  return translateJargon(fallbackTitle);
}

export function resolveRetiredRedirect(pathname) {
  const clean = String(pathname || '').split('?')[0].replace(/\/+$/, '');
  return Object.prototype.hasOwnProperty.call(RETIRED_ROUTE_REDIRECTS, clean)
    ? RETIRED_ROUTE_REDIRECTS[clean]
    : null;
}

export function formatNullHonestMoney(cents, { emptyLabel = 'Not priced' } = {}) {
  if (cents === null || cents === undefined || !Number.isFinite(Number(cents))) {
    return emptyLabel;
  }
  const dollars = Number(cents) / 100;
  return '$' + dollars.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatNullHonestKpi(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

/**
 * Guardrail: $0 or unpriced proposals/estimates must NEVER display a live "Approve" button.
 */
export function guardZeroDollarApproval(item = {}) {
  const cents = item.amount_cents ?? item.total_cents ?? null;
  const isPricedPositive = Number.isInteger(cents) && cents > 0;
  return {
    ...item,
    can_approve: isPricedPositive,
    action_label: isPricedPositive ? (item.action_label || 'Review & Approve') : 'Finish Pricing',
    amount_display: formatNullHonestMoney(cents),
  };
}

/**
 * Guardrail: Customer summary totals must match actual paid/open invoices.
 */
export function computeTruthfulCustomerSummary({ invoices = [], jobs = [] } = {}) {
  let totalPaidCents = 0;
  let balanceOwedCents = 0;
  let draftCents = 0;

  for (const inv of invoices) {
    const status = String(inv.status || '').toLowerCase();
    const paid = Number.isInteger(inv.paid_cents) ? inv.paid_cents : 0;
    const balance = Number.isInteger(inv.balance_cents) ? inv.balance_cents : 0;
    const total = Number.isInteger(inv.total_cents) ? inv.total_cents : 0;

    totalPaidCents += paid;
    if (status === 'draft') {
      draftCents += total;
    } else if (status !== 'void' && status !== 'canceled') {
      balanceOwedCents += balance;
    }
  }

  const openJobsCount = jobs.filter((j) => {
    const st = String(j.status || '').toLowerCase();
    return st !== 'paid' && st !== 'canceled' && st !== 'cancelled' && st !== 'archived';
  }).length;

  return {
    total_paid_cents: totalPaidCents,
    total_paid_display: formatNullHonestMoney(totalPaidCents, { emptyLabel: '$0.00' }),
    balance_owed_cents: balanceOwedCents,
    balance_owed_display: formatNullHonestMoney(balanceOwedCents, { emptyLabel: '$0.00' }),
    draft_cents: draftCents,
    draft_display: formatNullHonestMoney(draftCents, { emptyLabel: '$0.00' }),
    open_jobs_count: openJobsCount,
    total_jobs_count: jobs.length,
  };
}

/**
 * Guardrail (#20): Paid jobs cannot be trashed or archived (HTTP 409 with plain-English message).
 */
export function buildSafeDangerZone({ entityType = 'job', entityLabel = 'this record', hasRecordedPayments = false } = {}) {
  if (entityType === 'job' && hasRecordedPayments) {
    return {
      allowed: false,
      http_status: 409,
      code: 'cannot_trash_paid_job',
      message: `${entityLabel} has recorded payments or a paid invoice, so it can't be trashed or archived. Paid jobs stay on the board so your money trail is never lost.`,
      actions: [],
    };
  }
  return {
    allowed: true,
    http_status: 200,
    code: null,
    message: null,
    actions: [
      { id: 'archive', label: `Archive ${entityType}`, confirm_title: `Archive ${entityLabel}?` },
      { id: 'trash', label: `Move ${entityType} to Trash`, confirm_title: `Move ${entityLabel} to Trash?` },
    ],
  };
}

/**
 * Fixes #61: When searching or filtering by Starred, automatically select the first
 * stage that holds a matching job instead of stranding the user on an empty stage.
 */
export function resolveBoardStageSelection({ stages = [], requestedStage = null, searchQuery = '', starredOnly = false } = {}) {
  const q = String(searchQuery || '').trim().toLowerCase();
  const matchesFilter = (job) => {
    if (starredOnly && !job.starred) return false;
    if (!q) return true;
    const hay = `${job.job_code || ''} ${job.title || ''} ${job.description || ''} ${job.customer_name || ''} ${job.address || ''}`.toLowerCase();
    return hay.includes(q);
  };

  const evaluated = stages.map((stage) => {
    const jobs = (stage.jobs || []).filter(matchesFilter);
    return { ...stage, jobs, match_count: jobs.length };
  });

  const requested = evaluated.find((s) => s.key === requestedStage);
  if (requested && (requested.match_count > 0 || (!q && !starredOnly))) {
    return { active_stage: requested.key, stages: evaluated, total_matches: evaluated.reduce((a, s) => a + s.match_count, 0) };
  }

  const firstWithMatches = evaluated.find((s) => s.match_count > 0);
  const fallbackKey = firstWithMatches?.key || evaluated[0]?.key || null;
  return {
    active_stage: fallbackKey,
    stages: evaluated,
    total_matches: evaluated.reduce((a, s) => a + s.match_count, 0),
  };
}

/**
 * Fixes #62 & #64: Unified Ask search covering Jobs, Job Codes, Customers, Invoices,
 * Sketch Pro, and plain-English contractor synonyms.
 */
export const CONTRACTOR_SYNONYMS = Object.freeze({
  gutters: ['estimates', 'jobs', 'board', 'repair'],
  roof: ['measure', 'sketch', 'estimates', 'jobs', 'proposals'],
  sketch: ['sketch pro', 'measure', 'plan takeoff', 'draw'],
  draw: ['sketch pro', 'measure', 'plan takeoff'],
  'who called': ['call log', 'calls', 'messages', 'phone'],
  'who owes me': ['unpaid invoices', 'overdue invoices', 'payments', 'money'],
  billing: ['invoices', 'payments', 'money', 'get paid'],
  money: ['invoices', 'payments', 'expenses', 'books', 'reports'],
});

export function searchRosEntities({ query = '', jobs = [], contacts = [], tools = [] } = {}) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return { jobs: [], contacts: [], tools: [] };

  const expanded = new Set([raw]);
  for (const [term, syns] of Object.entries(CONTRACTOR_SYNONYMS)) {
    if (raw.includes(term) || term.includes(raw)) {
      syns.forEach((s) => expanded.add(s));
    }
  }
  const terms = [...expanded];

  const matchText = (text) => {
    const lower = String(text || '').toLowerCase();
    return terms.some((t) => lower.includes(t));
  };

  return {
    jobs: jobs.filter((j) => matchText(`${j.job_code || ''} ${j.title || ''} ${j.description || ''} ${j.customer_name || ''} ${j.address || ''}`)),
    contacts: contacts.filter((c) => matchText(`${c.name || ''} ${c.phone || ''} ${c.email || ''} ${c.address || ''}`)),
    tools: tools.filter((t) => matchText(`${t.name || ''} ${t.plain_label || ''} ${(t.keywords || []).join(' ')}`)),
  };
}

/**
 * Deterministic Back Map across all 10 ROS Apps + Books + Sketch Pro + Guides + Settings.
 */
export const ROS_PARENT_MAP = Object.freeze({
  '/library': null,
  '/library/dock': { back_url: '/library', back_label: 'All Apps' },
  '/notes': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/today': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/jobs': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/schedule': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/customers': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/calls': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/capture': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/money': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/grow': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/ask': { back_url: '/library', back_label: 'All Apps' },
  '/library/app/all-tools': { back_url: '/library', back_label: 'All Apps' },
  '/field/board': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/job': { back_url: '/field/board', back_label: 'Job Board' },
  '/field/estimates': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/proposals': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/sketch-pro': { back_url: '/library/app/jobs', back_label: 'Jobs' },
  '/field/calendar': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/field/dispatch': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/appointment-report': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/calendar-tools': { back_url: '/library/app/schedule', back_label: 'Schedule' },
  '/crm/contacts': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/companies': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/leads': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/pm/properties': { back_url: '/library/app/customers', back_label: 'Customers' },
  '/crm/phone': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/conversations': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/crm/tasks': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/field/ai-receptionist': { back_url: '/library/app/calls', back_label: 'Calls' },
  '/field/camera': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/photos': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/measure': { back_url: '/library/app/capture', back_label: 'Capture' },
  '/field/payments': { back_url: '/library/app/money', back_label: 'Money' },
  '/field/expenses': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/home': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/ar-aging': { back_url: '/library/app/money', back_label: 'Money' },
  '/books/payables': { back_url: '/library/app/money', back_label: 'Money' },
  '/seo/optimizer': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/local/gbp-audit': { back_url: '/library/app/grow', back_label: 'Grow' },
  '/field/search': { back_url: '/library/app/ask', back_label: 'Ask' },
  '/settings/workspace': { back_url: '/library/app/all-tools', back_label: 'Settings' },
  '/settings/company': { back_url: '/library/app/all-tools', back_label: 'Settings' },
  '/settings/projects': { back_url: '/library/app/all-tools', back_label: 'Settings' },
  '/crm/custom-fields': { back_url: '/library/app/all-tools', back_label: 'Settings' },
});

const PREFIX_BACK_MAP = [
  ['/library/workflow/', { back_url: '/library', back_label: 'All Apps' }],
  ['/books/', { back_url: '/library/app/money', back_label: 'Money' }],
  ['/reports/', { back_url: '/library/app/money', back_label: 'Money' }],
  ['/seo/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/local/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/content/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/social/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/ads/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/traffic/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/ai/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/pr/', { back_url: '/library/app/grow', back_label: 'Grow' }],
  ['/pm/', { back_url: '/library/app/customers', back_label: 'Customers' }],
  ['/settings/', { back_url: '/library/app/all-tools', back_label: 'Settings' }],
  ['/apps/', { back_url: '/library/app/all-tools', back_label: 'Settings' }],
  ['/agency', { back_url: '/library/app/all-tools', back_label: 'Settings' }],
];

export function resolveDeterministicBack(pathname) {
  const clean = String(pathname || '').split('?')[0].replace(/\/+$/, '') || '/library';
  if (Object.prototype.hasOwnProperty.call(ROS_PARENT_MAP, clean)) {
    return ROS_PARENT_MAP[clean];
  }
  for (const [prefix, target] of PREFIX_BACK_MAP) {
    if (clean.startsWith(prefix)) return target;
  }
  return { back_url: '/library', back_label: 'All Apps' };
}

/**
 * Curated Collapsed Nav Budgets:
 * - Payments: 4 clean tabs (down from 21)
 * - Grow: 4 outcome doors (down from 18 sections / 130 links)
 * - Settings & Admin: 6 groups (down from 347 raw links)
 */
export const PAYMENTS_CLEAN_TABS = Object.freeze([
  { key: 'invoices', label: 'Invoices', href: '/field/payments?tab=invoices' },
  { key: 'estimates', label: 'Estimates', href: '/field/estimates' },
  { key: 'recurring', label: 'Recurring', href: '/field/payments?tab=recurring' },
  { key: 'settings', label: 'Payment Settings', href: '/field/payments?tab=settings' },
]);

export const GROW_OUTCOME_DOORS = Object.freeze([
  { key: 'get-found', label: 'Get Found on Google', description: 'Website checkup, Google Business Profile, map rankings', href: '/local/gbp-audit' },
  { key: 'get-chosen', label: 'Get Chosen', description: 'Google reviews, send review link, post updates', href: '/local/reviews' },
  { key: 'get-customers', label: 'Get Customers', description: 'Email, texts, ads, and website forms', href: '/crm/campaigns' },
  { key: 'research-desk', label: 'Advanced Research Desk', description: 'Deep SEO, competitor, and traffic tools', href: '/seo/research-desk', advanced: true },
]);

export const SETTINGS_ADMIN_GROUPS = Object.freeze([
  { key: 'branding', label: 'My Business & Branding', description: 'Per-company name, proposal logo, colors, phone' },
  { key: 'businesses', label: 'Businesses & Projects', description: 'Add, rename, or switch companies' },
  { key: 'team', label: 'Team & Permissions', description: 'Invite team members and set roles' },
  { key: 'connections', label: 'Connections', description: 'Phone line, email, Google Business, payments' },
  { key: 'templates', label: 'Templates & Automations', description: 'Estimate/proposal templates, checklists, workflows' },
  { key: 'data', label: 'Import, Export & Backup', description: 'CSV import, data export, trash' },
]);

export function buildRosPageSchema({
  pathname = '/library',
  title = '',
  subtitle = '',
  project = null,
  primaryCta = null,
  moreActions = [],
  dangerZone = null,
} = {}) {
  const brandKey = ['crr', 'cps'].includes(String(project?.brand_key || '').toLowerCase())
    ? String(project.brand_key).toLowerCase()
    : 'default';

  return {
    shell: 'ros',
    brand_key: brandKey,
    zones: {
      topbar: {
        back: resolveDeterministicBack(pathname),
        project_id: project?.id ?? null,
        project_name: project?.name || 'Select Business',
        has_add_business: true,
        classic_toggle_href: `${pathname}?mode=classic`,
        today_href: '/library/app/today',
      },
      header_cta: {
        title: resolveCanonicalPageTitle(pathname, title),
        subtitle: translateJargon(subtitle),
        primary_cta: primaryCta,
        more_actions: moreActions,
      },
      context_strip: { enabled: true },
      content_area: { card_first_mobile: true, min_font_px: 16, min_tap_px: 48 },
      danger_zone: dangerZone,
      bottom_dock: { slots: 4, dock_clearance_px: 104, floating_feedback_banned: true },
    },
  };
}

/**
 * Drop-in Express middleware to guarantee EVERY active route inherits the unified ROS shell
 * (eliminates all 30 VARIANT-SHELL pages, enforces canonical H1s, and handles retired 301s).
 */
export function createRosShellMiddleware({ resolveProject = (req) => req.activeProject || null } = {}) {
  return function rosShellMiddleware(req, res, next) {
    const pathname = String(req.path || '/library');
    const redirectTarget = resolveRetiredRedirect(pathname);
    if (redirectTarget && req.method === 'GET') {
      return res.redirect(301, redirectTarget);
    }

    const forceClassic = req.query?.mode === 'classic' || req.cookies?.rh_ui_mode === 'classic';
    const project = resolveProject(req);
    const schema = buildRosPageSchema({
      pathname,
      title: res.locals?.pageTitle || '',
      project,
    });

    res.locals = res.locals || {};
    res.locals.uiShell = forceClassic ? 'classic' : 'ros';
    res.locals.rosSchema = schema;
    res.locals.rosBrandKey = schema.brand_key;
    res.locals.rosBack = schema.zones.topbar.back;
    res.locals.rosCanonicalTitle = schema.zones.header_cta.title;
    res.locals.sanitizeContractorCopy = sanitizeContractorCopy;
    return next();
  };
}

export function validateRosPageSchema(schema) {
  const errors = [];
  if (!schema || schema.shell !== 'ros') errors.push('shell_must_be_ros');
  for (const z of REQUIRED_PAGE_ZONES) {
    if (!schema?.zones || !Object.prototype.hasOwnProperty.call(schema.zones, z)) {
      errors.push(`missing_zone_${z}`);
    }
  }
  if (!schema?.zones?.header_cta?.title) errors.push('missing_header_title');
  if ((schema?.zones?.content_area?.min_tap_px ?? 0) < 48) errors.push('tap_target_below_48px');
  if ((schema?.zones?.content_area?.min_font_px ?? 0) < 16) errors.push('font_below_16px');
  if ((schema?.zones?.bottom_dock?.dock_clearance_px ?? 0) < 96) errors.push('dock_clearance_too_small');
  return { valid: errors.length === 0, errors };
}

/**
 * Drop-in Fastify plugin/hook for DevMarcosgil/rankhub (Node 22 ESM + Fastify).
 * Enforces unified ROS shell, retired 301 redirects, canonical H1s, and brand_key
 * without overwriting existing routes.
 */
export function registerRosShellHooks(app, { resolveProject = (req) => req.activeProject || null } = {}) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET') return;
    const rawUrl = String(req.url || '/library');
    const pathname = rawUrl.split('?')[0];
    const target = resolveRetiredRedirect(pathname);
    if (target) {
      return reply.redirect(target, 301);
    }
  });

  app.addHook('preHandler', async (req, reply) => {
    const pathname = String(req.url || '/library').split('?')[0];
    const forceClassic = req.query?.mode === 'classic' || req.cookies?.rh_ui_mode === 'classic';
    const project = resolveProject(req);
    const schema = buildRosPageSchema({
      pathname,
      title: reply.locals?.pageTitle || '',
      project,
    });
    reply.locals = reply.locals || {};
    reply.locals.uiShell = forceClassic ? 'classic' : 'ros';
    reply.locals.rosSchema = schema;
    reply.locals.rosBrandKey = schema.brand_key;
    reply.locals.rosBack = schema.zones.topbar.back;
    reply.locals.rosCanonicalTitle = schema.zones.header_cta.title;
    reply.locals.sanitizeContractorCopy = sanitizeContractorCopy;
  });
}
