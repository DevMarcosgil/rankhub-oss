/**
 * Pack A — Multi-Lane Parity Engine:
 *   - Jobber: Online Booking, Client Hub (token-gated), Quote Follow-Up Sequences (draft-only)
 *   - GoHighLevel: CRM surface configs (pipelines, workflows, calendars, forms, funnels, memberships) — send OFF
 *   - JobNimbus: Financial summary rollups (integer cents, never invented)
 *   - Cotality: S8-S12 & Parts 2-6 scope structures (Xactimate export SKIPPED-BLOCKED)
 *   - Semrush: DataForSEO honest-limit report normalizer (zero padded metrics)
 *   - CompanyCam: Social draft/schedule (dark), GBP 2-way conflict detector (dark), create/claim draft
 *   - Roofr: Work-order draft, photo albums/annotations, estimate settings (suppliers SKIPPED-BLOCKED)
 */

import crypto from 'node:crypto';

const PACK_A_FLAGS = Object.freeze({
  PACK_A_GHL_SENDING: false,
  PACK_A_QUOTE_FOLLOWUP_SEND: false,
  PACK_A_SOCIAL_PUBLISH: false,
  PACK_A_GBP_TWO_WAY_SYNC: false,
  PACK_A_ROOFR_WO_EMAIL_SEND: false,
  PACK_A_CLIENT_HUB_PUBLIC: false,
  PACK_A_BOOKING_PUBLIC: false
});

const CUSTOMER_CONTACT_LINE = 'Insured · (555) 010-0100';

function isFlagEnabled(flagName, env = process.env) {
  if (!(flagName in PACK_A_FLAGS)) return false;
  return String(env[flagName] || '').toLowerCase() === 'true';
}

function hashClientHubToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken || '')).digest('hex');
}

function createClientHubTokenRecord({ workspaceId, projectId, customerId, scope = ['jobs', 'estimates', 'invoices'] }) {
  const rawToken = crypto.randomBytes(24).toString('hex');
  return {
    rawToken,
    record: {
      workspaceId,
      projectId,
      customerId,
      tokenHash: hashClientHubToken(rawToken),
      scope
    }
  };
}

/**
 * Draft-only quote follow-up step builder. Never sends unless PACK_A_QUOTE_FOLLOWUP_SEND=true.
 */
function buildQuoteFollowupDraft({ sequenceName, stepIndex, channel = 'email', customerName, quoteNumber, customTemplate = null }) {
  const safeName = customerName ? String(customerName).trim() : 'Customer';
  const bodyText = customTemplate && String(customTemplate).trim()
    ? String(customTemplate).trim()
    : `Hi ${safeName}, checking in on estimate ${quoteNumber || '[NEEDS YOUR QUOTE NUMBER]'}. Reply with any questions or call ${CUSTOMER_CONTACT_LINE}.`;
  return {
    sequenceName: String(sequenceName || 'Quote Follow-Up'),
    stepIndex: Math.max(0, parseInt(stepIndex, 10) || 0),
    channel: channel === 'sms' ? 'sms' : 'email',
    status: 'draft',
    liveSendAllowed: false,
    bodyText
  };
}

/**
 * JobNimbus financial summary rollup using integer cents only.
 * Missing values remain null (zero invented numbers).
 */
function computeFinancialSummaryCents({ estimateTotalCents = null, approvedTotalCents = null, invoicedTotalCents = null, collectedTotalCents = null, costTotalCents = null }) {
  const norm = (v) => (v === null || v === undefined ? null : Math.trunc(Number(v)));
  const est = norm(estimateTotalCents);
  const app = norm(approvedTotalCents);
  const inv = norm(invoicedTotalCents);
  const col = norm(collectedTotalCents);
  const cost = norm(costTotalCents);

  const balanceDueCents = (inv !== null && col !== null) ? (inv - col) : null;
  const grossProfitCents = (col !== null && cost !== null) ? (col - cost) : null;
  return {
    estimateTotalCents: est,
    approvedTotalCents: app,
    invoicedTotalCents: inv,
    collectedTotalCents: col,
    costTotalCents: cost,
    balanceDueCents,
    grossProfitCents
  };
}

/**
 * Cotality S8-S12 & Parts 2-6 scope builder.
 * Unit prices are strictly owner-supplied (null by default; never invented).
 */
const COTALITY_SECTIONS = Object.freeze(['S8', 'S9', 'S10', 'S11', 'S12']);
const COTALITY_PARTS = Object.freeze([2, 3, 4, 5, 6]);

function buildCotalityScope({ sectionCode, partNumber, title, lineItems = [] }) {
  if (!COTALITY_SECTIONS.includes(sectionCode)) {
    throw new Error('invalid_cotality_section');
  }
  const part = parseInt(partNumber, 10);
  if (!COTALITY_PARTS.includes(part)) {
    throw new Error('invalid_cotality_part');
  }
  let subtotalCents = null;
  const normalizedItems = lineItems.map((item, idx) => {
    const qty = Number(item.quantity);
    const unitCents = (item.unitPriceCents === null || item.unitPriceCents === undefined)
      ? null
      : Math.trunc(Number(item.unitPriceCents));
    const lineCents = (Number.isFinite(qty) && unitCents !== null)
      ? Math.round(qty * unitCents)
      : null;
    if (lineCents !== null) {
      subtotalCents = (subtotalCents === null ? 0 : subtotalCents) + lineCents;
    }
    return {
      index: idx + 1,
      description: String(item.description || ''),
      unit: item.unit ? String(item.unit) : null,
      quantity: Number.isFinite(qty) ? qty : null,
      unitPriceCents: unitCents,
      lineTotalCents: lineCents
    };
  });
  return {
    sectionCode,
    partNumber: part,
    title: String(title || `${sectionCode} Part ${part} Scope`),
    lineItems: normalizedItems,
    subtotalCents,
    taxCents: null,
    totalCents: subtotalCents,
    xactimateExportStatus: 'SKIPPED-BLOCKED (partner-gated)'
  };
}

/**
 * Semrush parity lane backed by DataForSEO — renders only returned fields
 * and explicitly labels provider limits (zero padded metrics).
 */
function normalizeDataForSeoReport({ reportKind, targetScope = 'domain', targetValue, rawMetrics = {}, limitNote = null }) {
  const cleaned = {};
  for (const [k, v] of Object.entries(rawMetrics || {})) {
    if (v !== undefined && v !== null) cleaned[k] = v;
  }
  return {
    reportKind: String(reportKind || 'domain_overview'),
    targetScope: String(targetScope || 'domain'),
    targetValue: String(targetValue || ''),
    sourceProvider: 'dataforseo',
    metrics: cleaned,
    providerLimitNote: limitNote || 'Showing fields returned directly by DataForSEO; unavailable metrics are omitted rather than estimated.'
  };
}

/**
 * CompanyCam GBP two-way sync conflict detector (live sync ships dark).
 */
function detectGbpSyncConflicts(localProfile = {}, remoteProfile = {}) {
  const fields = new Set([...Object.keys(localProfile || {}), ...Object.keys(remoteProfile || {})]);
  const conflicts = [];
  for (const field of fields) {
    const localVal = localProfile[field] ?? null;
    const remoteVal = remoteProfile[field] ?? null;
    if (JSON.stringify(localVal) !== JSON.stringify(remoteVal)) {
      conflicts.push({ field, localVal, remoteVal });
    }
  }
  return {
    hasConflicts: conflicts.length > 0,
    conflicts,
    liveSyncEnabled: false
  };
}

export {
  PACK_A_FLAGS,
  CUSTOMER_CONTACT_LINE,
  COTALITY_SECTIONS,
  COTALITY_PARTS,
  isFlagEnabled,
  hashClientHubToken,
  createClientHubTokenRecord,
  buildQuoteFollowupDraft,
  computeFinancialSummaryCents,
  buildCotalityScope,
  normalizeDataForSeoReport,
  detectGbpSyncConflicts
};
