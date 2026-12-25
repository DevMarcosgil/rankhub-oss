/**
 * RankHub ROS — Proposal Builder (Single-Price & Good/Better/Best) + Share Messages
 * Node 22 ESM | Zero external dependencies | Zero invented prices/warranties/gauges
 */

import {
  formatNullHonestMoney,
  guardZeroDollarApproval,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { validateProposalBranding } from './ros-branding-guard.js';
import { BUILDER_STEPS, measureChips } from '../field/proposal-builder.js'; // Proposal Builder v2: same six steps as Classic

export function computeProposalOptionTotals(option = {}) {
  const items = (Array.isArray(option.line_items) ? option.line_items : []).map((li) => {
    const qty = Number(li.qty ?? 1);
    const unitCents = Number.isInteger(li.unit_cents) ? li.unit_cents : null;
    const lineCents = unitCents !== null && Number.isFinite(qty) && qty > 0 ? Math.round(qty * unitCents) : null;
    return {
      description: sanitizeContractorCopy(li.description || 'Line item'),
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      unit_cents: unitCents,
      unit_display: formatNullHonestMoney(unitCents),
      line_cents: lineCents,
      line_display: formatNullHonestMoney(lineCents),
    };
  });

  const allPriced = items.length > 0 && items.every((i) => Number.isInteger(i.line_cents) && i.line_cents > 0);
  const subtotalCents = allPriced ? items.reduce((s, i) => s + i.line_cents, 0) : null;
  const taxRate = Number.isFinite(Number(option.tax_rate)) && Number(option.tax_rate) >= 0 ? Number(option.tax_rate) : 0;
  const taxCents = subtotalCents !== null ? Math.round(subtotalCents * taxRate) : null;
  const totalCents = subtotalCents !== null ? subtotalCents + taxCents : null;
  const depositPct = Number.isFinite(Number(option.deposit_pct)) && Number(option.deposit_pct) >= 0 && Number(option.deposit_pct) <= 100
    ? Number(option.deposit_pct)
    : 0;
  const depositCents = totalCents !== null && depositPct > 0 ? Math.round((totalCents * depositPct) / 100) : null;

  const guarded = guardZeroDollarApproval({
    title: sanitizeContractorCopy(option.title || 'Standard Option'),
    amount_cents: totalCents,
  });

  return {
    id: option.id ?? null,
    tier: sanitizeContractorCopy(option.tier || 'standard'),
    title: guarded.title,
    summary: sanitizeContractorCopy(option.summary || ''),
    line_items: items,
    subtotal_cents: subtotalCents,
    subtotal_display: formatNullHonestMoney(subtotalCents),
    tax_cents: taxCents,
    tax_display: taxCents === null ? '—' : formatNullHonestMoney(taxCents, { emptyLabel: '$0.00' }),
    total_cents: totalCents,
    total_display: guarded.amount_display,
    deposit_cents: depositCents,
    deposit_display: depositCents === null ? '—' : formatNullHonestMoney(depositCents),
    can_approve: guarded.can_approve,
    action_label: guarded.action_label,
  };
}

export function buildPrintableProposalViewModel({
  project = {},
  companyProfile = {},
  customer = {},
  job = {},
  options = [],
  notes = '',
  measureTotals = null,
  measureLabels = {},
} = {}) {
  const branding = validateProposalBranding({
    project,
    companyProfile,
    proposal: { title: job.title || '', notes },
  });

  const computedOptions = (Array.isArray(options) ? options : []).map(computeProposalOptionTotals);
  const anyApprovable = computedOptions.some((o) => o.can_approve);
  const chips = measureChips(measureTotals, measureLabels);

  // Proposal Builder v2 — the ROS page walks the same six steps as the Classic builder, with honest states:
  // a step this surface cannot fill (photos are picked on the job / in the Classic builder) says so, never fakes done.
  const builder_sections = BUILDER_STEPS.map((s) => {
    let state = 'todo'; let detail = '';
    if (s.key === 'cover') { state = branding.ok ? 'done' : 'todo'; detail = branding.ok ? 'Company and customer are on the cover' : 'Branding check above needs attention'; }
    else if (s.key === 'estimate') { state = anyApprovable ? 'done' : 'blocked'; detail = anyApprovable ? 'At least one option is priced' : 'Finish pricing before approval'; }
    else if (s.key === 'measurements') { state = chips.length ? 'done' : 'todo'; detail = chips.length ? 'Measure totals on this job' : 'No measurement totals on this job yet'; }
    else if (s.key === 'photos') { detail = 'Photos are picked on the job and in the full builder'; }
    else if (s.key === 'terms') { state = notes ? 'done' : 'todo'; detail = notes ? 'Notes are on the proposal' : 'Intro, terms and warranty are set in the full builder'; }
    else if (s.key === 'send') { state = anyApprovable ? 'todo' : 'blocked'; detail = anyApprovable ? 'Copy the message below or collect a signature' : 'Price an option first'; }
    return { ...s, state, detail };
  });

  return {
    project_id: branding.safe_header.project_id,
    branding_ok: branding.ok,
    branding_issues: branding.issues,
    header: branding.safe_header,
    customer: {
      name: sanitizeContractorCopy(customer.name || 'Customer'),
      phone: sanitizeContractorCopy(customer.phone || ''),
      email: sanitizeContractorCopy(customer.email || ''),
      address: sanitizeContractorCopy(job.address || customer.address || ''),
    },
    job: {
      id: job.id ?? null,
      job_code: sanitizeContractorCopy(job.job_code || ''),
      title: sanitizeContractorCopy(job.title || 'Project Proposal'),
    },
    options: computedOptions,
    can_send_to_customer: branding.ok && anyApprovable,
    notes: sanitizeContractorCopy(notes),
    builder_sections,
    measure_chips: chips,
  };
}

export function buildShareableProposalMessage({
  companyName = 'Your Contractor',
  customerName = '',
  jobTitle = 'your project',
  shareUrl = '',
} = {}) {
  const first = sanitizeContractorCopy(customerName).split(/\s+/)[0] || 'there';
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const title = sanitizeContractorCopy(jobTitle) || 'your project';
  const link = String(shareUrl || '').trim();
  const body = `Hi ${first}, here is your proposal from ${biz} for ${title}.${link ? ` Review and approve online: ${link}` : ''} Reply or call anytime with questions.`;
  return {
    sms_text: body,
    email_subject: `Proposal from ${biz} — ${title}`,
    email_body: body,
  };
}
