/**
 * RankHub ROS — Subcontractor & 1099 Payout Tracker (/books/1099)
 * Node 22 ESM | Zero external dependencies | Plain-English W-9 & $600 1099 readiness
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export const IRS_1099_THRESHOLD_CENTS = 60000; // $600.00 federal reporting threshold

export function validateSubcontractorPayoutPayload(input = {}) {
  const project = Number(input.project);
  const vendorId = Number(input.vendor_id);
  const jobId = input.job_id ? Number(input.job_id) : null;
  const amountCents = Number(input.amount_cents);
  const method = String(input.method || 'check').trim().toLowerCase();

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isInteger(vendorId) || vendorId <= 0) {
    return { valid: false, error: 'Pick a subcontractor.' };
  }
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { valid: false, error: 'Enter a payout amount greater than $0.00.' };
  }
  if (!['check', 'cash', 'ach', 'card', 'other'].includes(method)) {
    return { valid: false, error: 'Pick a valid payout method.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      vendor_id: vendorId,
      job_id: Number.isInteger(jobId) && jobId > 0 ? jobId : null,
      amount_cents: amountCents,
      method,
      note: sanitizeContractorCopy(input.note || '').slice(0, 300),
    },
  };
}

export function buildSubcontractor1099ViewModel({ vendors = [], payouts = [], projectId = null } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const scopedVendors = (Array.isArray(vendors) ? vendors : []).filter(projectFilter);
  const scopedPayouts = (Array.isArray(payouts) ? payouts : []).filter(projectFilter);

  const cards = scopedVendors.map((v) => {
    const ytdCents = scopedPayouts
      .filter((p) => String(p.vendor_id) === String(v.id))
      .reduce((s, p) => s + (Number(p.amount_cents) || 0), 0);
    const needs1099 = ytdCents >= IRS_1099_THRESHOLD_CENTS;
    const hasW9 = Boolean(v.has_w9);

    return {
      id: v.id ?? null,
      name: sanitizeContractorCopy(v.name || 'Subcontractor'),
      phone: sanitizeContractorCopy(v.phone || ''),
      ytd_paid_cents: ytdCents,
      ytd_paid_display: formatNullHonestMoney(ytdCents, { emptyLabel: '$0.00' }),
      has_w9: hasW9,
      w9_label: hasW9 ? 'W-9 on file' : 'Missing W-9 — ask before next check',
      needs_1099: needs1099,
      status_badge: needs1099 ? (hasW9 ? 'Ready for 1099' : '1099 Needed — Missing W-9') : 'Under $600',
    };
  });

  const missingW9Count = cards.filter((c) => c.needs_1099 && !c.has_w9).length;

  return {
    project_id: safeProjectId,
    title: '1099 Contractors',
    total_contractors: cards.length,
    missing_w9_count: missingW9Count,
    cards,
  };
}
