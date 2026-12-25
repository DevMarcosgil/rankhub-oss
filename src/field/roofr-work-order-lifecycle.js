// src/field/roofr-work-order-lifecycle.js — Roofr parity fix (PR #654 regressions):
// Centralizes the canonical 8-status work-order lifecycle so `viewed` is never
// omitted from crew approval render/submit allowlists, plan visit rescheduling,
// cancellation, or Concierge's open-work-order filter. Also handles legacy
// `dispatched` rows that already have `viewed_at` stamped.

export const WO_STATUSES = Object.freeze([
  'draft',
  'dispatched',
  'viewed',
  'accepted',
  'declined',
  'in_progress',
  'done',
  'canceled',
]);

export const WO_STATUS_LABELS = Object.freeze({
  draft: 'Draft',
  dispatched: 'Sent',
  viewed: 'Viewed',
  accepted: 'Accepted',
  declined: 'Rejected',
  in_progress: 'In progress',
  done: 'Completed',
  canceled: 'Canceled',
});

// Open statuses used by office filters AND Concierge open-work-order sync.
export const WO_OPEN_STATUSES = Object.freeze([
  'draft',
  'dispatched',
  'viewed',
  'accepted',
  'in_progress',
]);

// The crew lead can change an earlier answer until the work starts.
export const WO_CREW_RESPONSE_ALLOWLIST = Object.freeze([
  'dispatched',
  'viewed',
  'accepted',
  'declined',
]);

// Statuses where a work order may still be rescheduled or canceled.
export const WO_RESCHEDULE_ALLOWLIST = Object.freeze([
  'draft',
  'dispatched',
  'viewed',
  'accepted',
]);

export const WO_CANCEL_ALLOWLIST = Object.freeze([
  'draft',
  'dispatched',
  'viewed',
  'accepted',
  'in_progress',
]);

export const WO_CREW_MOVES = Object.freeze({
  accepted: ['dispatched', 'viewed', 'declined'],
  declined: ['dispatched', 'viewed', 'accepted'],
  in_progress: ['dispatched', 'viewed', 'accepted'],
  done: ['accepted', 'in_progress'],
});

/**
 * Returns true if opening the crew link should transition the row to `viewed`.
 * Unlike the buggy #654 check (`if (w.viewed_at) return false`), this also
 * transitions legacy rows that have `status === 'dispatched'` with a pre-existing
 * `viewed_at` timestamp so they don't stay stuck on `Sent`.
 */
export function shouldTransitionToViewed(wo) {
  if (!wo) return false;
  return String(wo.status || '').toLowerCase() === 'dispatched';
}

export function canCrewRespond(status) {
  return WO_CREW_RESPONSE_ALLOWLIST.includes(String(status || '').toLowerCase());
}

export function canRescheduleWorkOrder(status) {
  return WO_RESCHEDULE_ALLOWLIST.includes(String(status || '').toLowerCase());
}

export function canCancelWorkOrder(status) {
  return WO_CANCEL_ALLOWLIST.includes(String(status || '').toLowerCase());
}

export function isOpenWorkOrder(status) {
  return WO_OPEN_STATUSES.includes(String(status || '').toLowerCase());
}

export function workOrderChipLabel(status) {
  const key = String(status || '').toLowerCase();
  return WO_STATUS_LABELS[key] || status || 'Draft';
}
