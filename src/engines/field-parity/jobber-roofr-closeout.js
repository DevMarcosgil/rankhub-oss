/**
 * Jobber & Roofr Closeout Fixes (from Nov 30 Verification Audit):
 * 1. Jobber: Idempotent booking -> Field assessment/job linker,
 *    Client Hub client-wide rollup + quote change-request workflow,
 *    and quote follow-up reminder policy with reply/closed suppression.
 * 2. Roofr #654: Unified Viewed-inclusive allowlists (fixes 409 on crew approval
 *    and restores Viewed work orders in rescheduling/cancellation/Concierge),
 *    idempotent estimator replay guard, and HTML-entity-safe calendar assertion helper.
 */

// --- ROOFR #654 FIXES ---
export const WORK_ORDER_OPEN_STATUSES = Object.freeze(['draft', 'sent', 'viewed', 'approved', 'in_progress']);
export const WORK_ORDER_APPROVAL_ALLOWLIST = Object.freeze(['sent', 'viewed']);
export const WORK_ORDER_RESCHEDULE_ALLOWLIST = Object.freeze(['sent', 'viewed', 'approved']);

export function canCrewApproveWorkOrder(workOrder) {
  const status = String(workOrder?.status || '').toLowerCase();
  return WORK_ORDER_APPROVAL_ALLOWLIST.includes(status);
}

export function transitionWorkOrderOnOpen(workOrder, nowIso = new Date().toISOString()) {
  const status = String(workOrder?.status || '').toLowerCase();
  if (status === 'sent') {
    return {
      ...workOrder,
      status: 'viewed',
      viewed_at: workOrder.viewed_at || nowIso,
    };
  }
  return { ...workOrder };
}

export function isOpenWorkOrderForConcierge(workOrder) {
  return WORK_ORDER_OPEN_STATUSES.includes(String(workOrder?.status || '').toLowerCase());
}

/**
 * Fixes estimator replay 409 when the same payload hash is retried against an existing receipt.
 */
export function resolveEstimatorReplay(existingReceipt, incomingHash) {
  if (!existingReceipt) return { action: 'create_new', status: 201 };
  if (existingReceipt.payload_hash === incomingHash) {
    return { action: 'return_existing_idempotent', status: 200, opportunity_id: existingReceipt.opportunity_id };
  }
  return { action: 'conflict_different_payload', status: 409 };
}

/**
 * Unescapes HTML entities so confirmation checks match both "You're booked" and "You&#39;re booked".
 */
export function normalizeConfirmationText(html = '') {
  return String(html)
    .replace(/&#39;|&#x27;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&');
}

// --- JOBBER CLOSEOUT ---
export function linkBookingToFieldJob({ booking, existingLink = null, mode = 'assessment' }) {
  if (existingLink && existingLink.booking_id === booking.id) {
    return { ok: true, idempotent: true, field_job_id: existingLink.field_job_id, kind: existingLink.kind };
  }
  if (!booking?.id || !booking?.contact_id) {
    return { ok: false, error: 'Booking requires id and contact_id' };
  }
  return {
    ok: true,
    idempotent: false,
    create_job_payload: {
      booking_id: booking.id,
      contact_id: booking.contact_id,
      kind: mode === 'one_off' ? 'one_off_job' : 'field_assessment',
      scheduled_start: booking.start_at,
      scheduled_end: booking.end_at,
      source: 'online_booking',
      retry_key: `booking:${booking.id}`,
    },
  };
}

export function buildClientHubView({ contactId, requests = [], appointments = [], quotes = [], invoices = [] }) {
  const forClient = (arr) => arr.filter((x) => x.contact_id === contactId && !x.archived);
  return {
    contact_id: contactId,
    requests: forClient(requests),
    appointments: forClient(appointments),
    quotes: forClient(quotes),
    invoices: forClient(invoices),
    can_request_quote_change: true,
  };
}

export function submitQuoteChangeRequest({ quote, message, requestedBy, nowIso = new Date().toISOString() }) {
  const status = String(quote?.status || '').toLowerCase();
  if (!['sent', 'viewed', 'awaiting_response'].includes(status)) {
    return { ok: false, statusCode: 409, error: `Cannot request changes on a ${status} quote` };
  }
  if (!message || !String(message).trim()) {
    return { ok: false, statusCode: 400, error: 'Change request message is required' };
  }
  return {
    ok: true,
    statusCode: 201,
    updated_quote_status: 'changes_requested',
    change_request: {
      quote_id: quote.id,
      requested_by: requestedBy || 'client',
      message: String(message).trim(),
      created_at: nowIso,
    },
  };
}

/**
 * Quote follow-up reminder policy with reply/closed suppression and duplicate guard.
 */
export function evaluateQuoteReminder({ quote, policy = { days: [3, 7, 14] }, sentSteps = [], now = new Date() }) {
  const status = String(quote?.status || '').toLowerCase();
  if (['approved', 'declined', 'closed', 'changes_requested'].includes(status)) {
    return { send: false, reason: `suppressed_status:${status}` };
  }
  if (quote.client_replied_at) {
    return { send: false, reason: 'suppressed_client_replied' };
  }
  const sentAt = new Date(quote.sent_at).getTime();
  if (!Number.isFinite(sentAt)) return { send: false, reason: 'missing_sent_at' };

  const daysElapsed = Math.floor((new Date(now).getTime() - sentAt) / 86400000);
  const sentSet = new Set(sentSteps);

  for (const stepDay of policy.days) {
    if (daysElapsed >= stepDay && !sentSet.has(stepDay)) {
      return {
        send: true,
        step_day: stepDay,
        dedupe_key: `quote:${quote.id}:day:${stepDay}`,
        channel_mode: 'draft_only_until_approved',
      };
    }
  }
  return { send: false, reason: 'no_due_reminder_step' };
}
