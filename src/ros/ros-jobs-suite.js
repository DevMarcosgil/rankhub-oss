/**
 * RankHub ROS — App 2: Jobs, Proposals & Sketch Pro Suite
 * Node 22 ESM | Zero external dependencies
 *
 * Fixes:
 * - Complete 6-Zone Job Detail view model
 * - $0 / unpriced proposal approval guardrail
 * - Sketch Pro "Price Work" stay-in-ROS handoff (no Classic ejection)
 * - Star / Unstar toggle payload validator (fixes silent unstar bug)
 * - Safe Job Notes validator (fixes /field/jobs/:id/notes 500)
 * - Safe Danger Zone (HTTP 409 block on paid jobs)
 */

import {
  buildSafeDangerZone,
  formatNullHonestMoney,
  guardZeroDollarApproval,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { getNextJobStep, JOB_JOURNEY_STAGES } from './ros-contractor-workflows.js';

export function buildSketchProPriceHandoff({ jobId = null, measurementId = null, projectId = null } = {}) {
  const params = new URLSearchParams();
  params.set('from', 'sketch_pro');
  params.set('shell', 'ros');
  if (jobId) params.set('job', String(jobId));
  if (measurementId) params.set('measurement', String(measurementId));
  if (projectId) params.set('project', String(projectId));

  return {
    label: 'Price Work',
    href: `/field/estimates?${params.toString()}`,
    stays_in_ros: true,
    classic_ejection: false,
  };
}

export function validateJobStarToggle(input = {}) {
  const jobId = Number(input.job_id ?? input.id);
  const project = Number(input.project);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'A valid job is required.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  const starred = input.starred === true || input.starred === 'true' || input.starred === 1 || input.starred === '1';
  return {
    valid: true,
    error: null,
    payload: { job_id: jobId, project, starred },
  };
}

export function validateJobNotePayload(input = {}) {
  const jobId = Number(input.job_id ?? input.id);
  const project = Number(input.project);
  const body = sanitizeContractorCopy(input.body || input.note || '').slice(0, 2000);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'A valid job is required to save a note.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (body.length < 1) {
    return { valid: false, error: 'Write a note before saving.' };
  }
  return {
    valid: true,
    error: null,
    payload: { job_id: jobId, project, body },
  };
}

// Canonical board statuses for the ROS status switcher. Mirrors STATUSES in
// src/field/store.js (the write path re-validates against that list).
export const JOB_STATUS_LABELS = Object.freeze([
  'Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress',
  'Completed', 'Invoiced', 'Paid', 'Canceled',
]);

export function validateJobStatusPayload(input = {}) {
  const jobId = Number(input.job_id ?? input.id);
  const project = Number(input.project);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'A valid job is required.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  const status = String(input.status || '').trim();
  if (!JOB_STATUS_LABELS.includes(status)) {
    return { valid: false, error: 'Pick a valid job status.' };
  }
  return {
    valid: true,
    error: null,
    payload: {
      job_id: jobId,
      project,
      status,
      expected_status: String(input.expected_status || '').trim(),
    },
  };
}

// Move to trash / archive (Dec 20, 2026): the ROS job screens get the same danger actions the
// job page has. The store refuses a paid job with a 409, which the client surfaces in its banner.
function validateConfirmedJobAction(input, confirmError) {
  const jobId = Number(input.job_id ?? input.id);
  const project = Number(input.project);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'A valid job is required.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (input.confirmed !== true) {
    return { valid: false, error: confirmError };
  }
  return { valid: true, error: null, payload: { job_id: jobId, project } };
}

export function validateJobTrashPayload(input = {}) {
  return validateConfirmedJobAction(input, 'Confirm the move to trash first.');
}

export function validateJobArchivePayload(input = {}) {
  return validateConfirmedJobAction(input, 'Confirm the archive first.');
}

export function validateJobUnarchivePayload(input = {}) {
  return validateConfirmedJobAction(input, 'Confirm the restore first.');
}

// Change customer (Dec 20, 2026): pick an existing contact or describe a new one. The store
// (field.changeCustomer) refuses an empty target and the person already on the job.
export function validateJobCustomerPayload(input = {}) {
  const jobId = Number(input.job_id ?? input.id);
  const project = Number(input.project);
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'A valid job is required.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  const contactId = Number(input.contact_id || 0) || null;
  const name = sanitizeContractorCopy(input.customer_name || '').slice(0, 160).trim();
  if (!contactId && !name) {
    return { valid: false, error: 'Pick an existing customer or enter a new one.' };
  }
  return {
    valid: true,
    error: null,
    payload: {
      job_id: jobId,
      project,
      contact_id: contactId,
      customer_name: contactId ? '' : name,
      customer_phone: sanitizeContractorCopy(input.customer_phone || '').slice(0, 40),
      customer_email: sanitizeContractorCopy(input.customer_email || '').slice(0, 254),
      customer_address: sanitizeContractorCopy(input.customer_address || '').slice(0, 300),
      revision: Number(input.revision || 0) || undefined,
    },
  };
}

export function buildJobDetailViewModel({
  job = {},
  canMoney = true,
  customer = {},
  estimates = [],
  proposals = [],
  invoices = [],
  photos = [],
  notes = [],
  notebook_notes = null,
  job_calls = [],
  projectId = null,
} = {}) {
  const stageKey = String(job.stage || job.status || 'needs_bid').toLowerCase();
  const nextStep = getNextJobStep(stageKey);
  const safeProjectId = Number(projectId || job.project_id || 0) || null;

  const hasRecordedPayments = Boolean(job.has_recorded_payments) ||
    (Array.isArray(invoices) && invoices.some((i) => Number(i?.paid_cents || 0) > 0 || String(i?.status || '').toLowerCase() === 'paid'));

  const guardedProposals = (Array.isArray(proposals) ? proposals : []).map((p) =>
    guardZeroDollarApproval({
      id: p.id,
      title: sanitizeContractorCopy(p.title || 'Proposal'),
      status: sanitizeContractorCopy(p.status || 'draft'),
      amount_cents: p.amount_cents ?? p.total_cents ?? null,
      href: p.id ? `/field/proposal?project=${safeProjectId || ''}&id=${encodeURIComponent(String(p.id))}` : '/field/proposals',
    })
  );

  const guardedEstimates = (Array.isArray(estimates) ? estimates : []).map((e) =>
    guardZeroDollarApproval({
      id: e.id,
      title: sanitizeContractorCopy(e.title || 'Estimate'),
      status: sanitizeContractorCopy(e.status || 'draft'),
      amount_cents: e.amount_cents ?? e.total_cents ?? null,
      href: !e.id ? '/field/estimates' : e.source === 'crm'
        ? `/crm/payments?project=${safeProjectId || ''}&doc=${encodeURIComponent(String(e.id))}`
        : `/field/estimate?project=${safeProjectId || ''}&id=${encodeURIComponent(String(e.id))}`,
    })
  );

  const totalQuotedCents = job.amount_cents ?? job.total_cents ?? guardedProposals[0]?.amount_cents ?? guardedEstimates[0]?.amount_cents ?? null;
  const totalPaidCents = (Array.isArray(invoices) ? invoices : []).reduce((s, i) => s + (Number(i?.paid_cents) || 0), 0);
  const balanceOwedCents = (Array.isArray(invoices) ? invoices : []).reduce((s, i) => s + (Number(i?.balance_cents) || 0), 0);

  return {
    id: job.id ?? null,
    project_id: safeProjectId,
    job_code: sanitizeContractorCopy(job.job_code || ''),
    title: sanitizeContractorCopy(job.title || 'Untitled Job'),
    starred: Boolean(job.starred),
    stage: stageKey,
    stages: JOB_JOURNEY_STAGES.map((s) => ({
      ...s,
      active: s.key === stageKey,
    })),
    next_step: nextStep,
    customer: {
      id: customer.id ?? job.customer_id ?? null,
      name: sanitizeContractorCopy(customer.name || job.customer_name || 'No customer linked'),
      phone: sanitizeContractorCopy(customer.phone || job.phone || ''),
      address: sanitizeContractorCopy(job.address || ''), // F1/B13: the job header address is the job's own address (same source as the board) — never the contact's
      contact_address: sanitizeContractorCopy(customer.address || ''),
    },
    money: !canMoney ? null : {
      quoted_display: formatNullHonestMoney(totalQuotedCents),
      paid_display: formatNullHonestMoney(totalPaidCents, { emptyLabel: '$0.00' }),
      owed_display: formatNullHonestMoney(balanceOwedCents, { emptyLabel: '$0.00' }),
    },
    sketch_pro_handoff: !canMoney ? null : buildSketchProPriceHandoff({
      jobId: job.id,
      measurementId: job.measurement_id || null,
      projectId: safeProjectId,
    }),
    proposals: guardedProposals,
    estimates: guardedEstimates,
    photos_count: Array.isArray(photos) ? photos.length : 0,
    notes: (Array.isArray(notes) ? notes : []).map((n) => ({
      id: n.id ?? null,
      body: sanitizeContractorCopy(n.body || n.note || ''),
      created_at: n.created_at || null,
    })),
    // F1/B18: calls linked to this job.
    job_calls: (Array.isArray(job_calls) ? job_calls : []).map((c) => ({
      id: c.id ?? null, direction: c.direction || '', note: sanitizeContractorCopy(c.note || ''),
      contact_name: sanitizeContractorCopy(c.contact_name || ''), disposition: sanitizeContractorCopy(c.disposition || ''),
      called_at: c.called_at || null,
    })),
    // F1/B2: notebook notes (the Notes app's store), surfaced beside the field log notes.
    notebook_notes: notebook_notes ? {
      total: Number(notebook_notes.total || 0),
      notes: (notebook_notes.notes || []).map((n) => ({
        id: n.id ?? null,
        title: sanitizeContractorCopy(n.title || ''),
        body: sanitizeContractorCopy(String(n.body || '').slice(0, 240)),
        updated_at: n.updated || n.created || null,
      })),
    } : null,
    danger_zone: !canMoney ? null : buildSafeDangerZone({
      entityType: 'job',
      entityLabel: sanitizeContractorCopy(job.title || job.job_code || 'this job'),
      hasRecordedPayments,
    }),
  };
}
