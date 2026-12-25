/**
 * RankHub ROS — Customer Approval Signature Validator
 * Node 22 ESM | Zero external dependencies | Blocks $0 approvals
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateApprovalSignaturePayload(input = {}) {
  const project = Number(input.project);
  const entityId = Number(input.entity_id);
  const entityType = String(input.entity_type || 'proposal').trim().toLowerCase();
  const amountCents = Number(input.amount_cents);
  const signerName = sanitizeContractorCopy(input.signer_name || '').slice(0, 120);
  const signatureDataUrl = String(input.signature_data_url || '').trim();

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isInteger(entityId) || entityId <= 0) {
    return { valid: false, error: 'A valid proposal or change order is required.' };
  }
  if (!['proposal', 'change_order', 'work_order'].includes(entityType)) {
    return { valid: false, error: 'Unsupported document type for approval.' };
  }
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { valid: false, error: 'Cannot approve a $0 or unpriced document. Finish pricing first.' };
  }
  if (signerName.length < 2) {
    return { valid: false, error: 'Type the customer full name to approve.' };
  }
  if (signatureDataUrl && !signatureDataUrl.startsWith('data:image/png;base64,')) {
    return { valid: false, error: 'Invalid signature image format.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      entity_type: entityType,
      entity_id: entityId,
      amount_cents: amountCents,
      signer_name: signerName,
      signature_data_url: signatureDataUrl || null,
      signed_at: new Date().toISOString(),
    },
  };
}
