/**
 * RankHub ROS — Change Order Engine (On-Site Scope Additions)
 * Node 22 ESM | Zero external dependencies | Null-honest (zero invented prices)
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export function validateChangeOrderPayload(input = {}) {
  const jobId = Number(input.job_id);
  const project = Number(input.project);
  const description = sanitizeContractorCopy(input.description || '').slice(0, 300);
  const amountCents = Number(input.amount_cents);

  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'Pick the job this change order belongs to.' };
  }
  if (!Number.isSafeInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (description.length < 3) {
    return { valid: false, error: 'Describe the extra work clearly (e.g., Replace 3 sheets rotted decking).' };
  }
  if (!/^\d+$/.test(String(input.amount_cents)) || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { valid: false, error: 'Enter the agreed change order amount greater than $0.00.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      job_id: jobId,
      project,
      description,
      amount_cents: amountCents,
      reason: sanitizeContractorCopy(input.reason || 'Unexpected site condition').slice(0, 150),
      status: 'pending_approval',
    },
  };
}

export function buildChangeOrderSummary({ originalTotalCents = null, changeOrders = [] } = {}) {
  const safeList = (Array.isArray(changeOrders) ? changeOrders : []).map((co) => ({
    id: co.id ?? null,
    description: sanitizeContractorCopy(co.description || 'Added work'),
    status: sanitizeContractorCopy(co.status || 'pending_approval'),
    amount_cents: Number.isSafeInteger(co.amount_cents) ? co.amount_cents : null,
    amount_display: formatNullHonestMoney(Number.isSafeInteger(co.amount_cents) ? co.amount_cents : null),
  }));

  const approvedAddedCents = safeList
    .filter((co) => String(co.status).toLowerCase() === 'approved' && Number.isSafeInteger(co.amount_cents))
    .reduce((s, co) => s + co.amount_cents, 0);

  const hasOriginal = Number.isSafeInteger(originalTotalCents) && originalTotalCents > 0;
  const revisedTotalCents = hasOriginal ? originalTotalCents + approvedAddedCents : null;

  return {
    original_total_display: formatNullHonestMoney(hasOriginal ? originalTotalCents : null),
    approved_added_cents: approvedAddedCents,
    approved_added_display: formatNullHonestMoney(approvedAddedCents, { emptyLabel: '$0.00' }),
    revised_total_cents: revisedTotalCents,
    revised_total_display: formatNullHonestMoney(revisedTotalCents),
    items: safeList,
  };
}
