/**
 * RankHub ROS — Homeowner Live Job Status Page Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Strictly read-only customer view: NEVER exposes internal profit,
 * internal costs, crew notes, or other projects' branding.
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { validateProposalBranding } from './ros-branding-guard.js';

export const CUSTOMER_PORTAL_STEPS = Object.freeze([
  { key: 'quoted', label: 'Quote Sent' },
  { key: 'approved', label: 'Approved' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'in_progress', label: 'Work Underway' },
  { key: 'complete', label: 'Complete' },
]);

function mapInternalStageToPortalStep(stage) {
  const s = String(stage || '').toLowerCase();
  if (s === 'paid' || s === 'invoiced') return 'complete';
  if (s === 'in_progress') return 'in_progress';
  if (s === 'scheduled') return 'scheduled';
  if (s === 'approved') return 'approved';
  return 'quoted';
}

export function buildCustomerPortalViewModel({
  project = {},
  companyProfile = {},
  customer = {},
  job = {},
  invoices = [],
} = {}) {
  const branding = validateProposalBranding({
    project,
    companyProfile,
    proposal: { title: job.title || '' },
  });

  const activeStep = mapInternalStageToPortalStep(job.stage || job.status);
  const activeIdx = CUSTOMER_PORTAL_STEPS.findIndex((s) => s.key === activeStep);

  const balanceDueCents = (Array.isArray(invoices) ? invoices : [])
    .filter((i) => !['draft', 'void', 'canceled', 'cancelled'].includes(String(i.status || '').toLowerCase()))
    .reduce((s, i) => s + (Number(i.balance_cents) || 0), 0);

  return {
    project_id: branding.safe_header.project_id,
    company: branding.safe_header,
    customer_first_name: sanitizeContractorCopy(customer.name || '').split(/\s+/)[0] || 'Customer',
    job_title: sanitizeContractorCopy(job.title || 'Your Project'),
    job_address: sanitizeContractorCopy(job.address || customer.address || ''),
    scheduled_date: job.scheduled_date || null,
    active_step: activeStep,
    steps: CUSTOMER_PORTAL_STEPS.map((step, idx) => ({
      ...step,
      completed: idx < activeIdx,
      current: idx === activeIdx,
    })),
    balance_due_cents: balanceDueCents,
    balance_due_display: formatNullHonestMoney(balanceDueCents, { emptyLabel: '$0.00' }),
  };
}
