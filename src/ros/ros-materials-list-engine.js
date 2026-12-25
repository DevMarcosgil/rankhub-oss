/**
 * RankHub ROS — Job Material List & Supply-House Order Builder
 * Node 22 ESM | Zero external dependencies | Zero invented prices/gauges
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateMaterialLinePayload(input = {}) {
  const project = Number(input.project);
  const jobId = Number(input.job_id);
  const item = sanitizeContractorCopy(input.item || '').slice(0, 140);
  const qty = Number(input.qty);
  const unit = sanitizeContractorCopy(input.unit || 'pcs').slice(0, 24) || 'pcs';
  const supplier = sanitizeContractorCopy(input.supplier || '').slice(0, 100);

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'Pick a job for this material item.' };
  }
  if (item.length < 2) {
    return { valid: false, error: 'Enter the material item name.' };
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    return { valid: false, error: 'Enter a quantity greater than 0.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      job_id: jobId,
      item,
      qty: Math.round(qty * 100) / 100,
      unit,
      supplier,
      ordered: Boolean(input.ordered),
    },
  };
}

export function buildSupplyOrderText({
  companyName = 'Your Contractor',
  jobCode = '',
  deliveryAddress = '',
  neededDate = '',
  items = [],
} = {}) {
  const biz = sanitizeContractorCopy(companyName) || 'Our Company';
  const lines = (Array.isArray(items) ? items : [])
    .filter((i) => i && !i.ordered)
    .map((i) => `- ${i.qty} ${sanitizeContractorCopy(i.unit || 'pcs')} — ${sanitizeContractorCopy(i.item || 'Material')}`);

  if (lines.length === 0) {
    return {
      ready: false,
      item_count: 0,
      order_text: '',
      message: 'All materials on this job are already marked ordered.',
    };
  }

  const header = [
    `Material Order — ${biz}`,
    jobCode ? `Job Ref: ${sanitizeContractorCopy(jobCode)}` : null,
    deliveryAddress ? `Deliver / Pickup For: ${sanitizeContractorCopy(deliveryAddress)}` : null,
    neededDate ? `Needed By: ${sanitizeContractorCopy(neededDate)}` : null,
  ].filter(Boolean).join('\n');

  return {
    ready: true,
    item_count: lines.length,
    order_text: `${header}\n\n${lines.join('\n')}\n\nPlease confirm availability and pickup/delivery time.`,
    message: null,
  };
}
