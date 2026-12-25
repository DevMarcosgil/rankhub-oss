/**
 * RankHub ROS — 15-Second Truck-Side Quick Lead Capture Engine
 * Node 22 ESM | Zero external dependencies | Drops straight into Stage 1 (needs_bid)
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateQuickLeadPayload(input = {}) {
  const project = Number(input.project);
  const customerName = sanitizeContractorCopy(input.customer_name || '').slice(0, 120);
  const phone = sanitizeContractorCopy(input.phone || '').slice(0, 32);
  const address = sanitizeContractorCopy(input.address || '').slice(0, 200);
  const need = sanitizeContractorCopy(input.need || input.title || '').slice(0, 160);

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!customerName && !phone) {
    return { valid: false, error: 'Enter at least a name or phone number.' };
  }
  if (need.length < 2) {
    return { valid: false, error: 'Enter a quick note on what they need (e.g., Leak over porch).' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      customer_name: customerName || 'New Lead',
      phone,
      address,
      title: need,
      stage: 'needs_bid',
      source: sanitizeContractorCopy(input.source || 'truck_side').slice(0, 40) || 'truck_side',
    },
  };
}
