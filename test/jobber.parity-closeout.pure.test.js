// test/jobber.parity-closeout.pure.test.js
// Pure unit tests for Jobber parity closeout modules (no DB required).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLinkMode,
  normalizeLinkKind,
  formatArrivalWindow,
  buildBookingIdempotencyKey,
  validateBookingLinkPayload,
} from '../src/field/booking-link.js';
import {
  sanitizePublicRequestRow,
  sanitizePublicAppointmentRow,
  validateChangeRequestInput,
} from '../src/field/portal-client-hub.js';
import {
  normalizePolicy,
  evaluateQuoteFollowup,
  summarizeFollowupStatus,
  buildFollowupDedupeKey,
} from '../src/field/quote-followup-policy.js';

test('booking-link: normalizes modes/kinds, formats arrival windows, and builds tenant-scoped idempotency keys', () => {
  assert.equal(normalizeLinkMode('off'), 'off');
  assert.equal(normalizeLinkMode('assessment'), 'assessment');
  assert.equal(normalizeLinkMode('one_off_job'), 'one_off_job');
  assert.equal(normalizeLinkMode('invalid'), 'off');

  assert.equal(normalizeLinkKind('one_off_job'), 'one_off_job');
  assert.equal(normalizeLinkKind('job'), 'one_off_job');
  assert.equal(normalizeLinkKind('assessment'), 'assessment');
  assert.equal(normalizeLinkKind('unknown'), 'assessment');

  assert.equal(formatArrivalWindow('2026-12-10T14:00:00Z', 120), '14:00–16:00 UTC');

  const k1 = buildBookingIdempotencyKey({ workspaceId: 1, projectId: 2, bookingId: 99, linkKind: 'assessment' });
  const k2 = buildBookingIdempotencyKey({ workspaceId: 1, projectId: 2, bookingId: 99, linkKind: 'assessment' });
  const kOtherTenant = buildBookingIdempotencyKey({ workspaceId: 2, projectId: 2, bookingId: 99, linkKind: 'assessment' });
  assert.equal(k1, k2);
  assert.notEqual(k1, kOtherTenant);

  const valid = validateBookingLinkPayload({
    booking_id: 42,
    customer_name: 'Jane Doe',
    link_kind: 'one_off_job',
    scheduled_start: '2026-12-10T14:00:00Z',
  });
  assert.equal(valid.bookingId, 42);
  assert.equal(valid.linkKind, 'one_off_job');
  assert.equal(valid.arrivalWindowLabel, '14:00–16:00 UTC');
  assert.throws(() => validateBookingLinkPayload({ booking_id: 0 }), /booking_id/i);
});

test('portal-client-hub: strips internal fields, supports field_requests.name, and validates change requests', () => {
  const req = sanitizePublicRequestRow({
    id: 5,
    name: 'Roof inspection',
    status: 'open',
    internal_notes: 'SECRET STAFF NOTE',
    cost_cents: 99900,
  });
  assert.equal(req.title, 'Roof inspection');
  assert.deepEqual(Object.keys(req).sort(), ['id', 'preferred_date', 'requested_at', 'status', 'title']);
  assert.equal('internal_notes' in req, false);
  assert.equal('cost_cents' in req, false);

  const appt = sanitizePublicAppointmentRow({
    id: 9,
    title: 'Assessment',
    kind: 'assessment',
    status: 'scheduled',
    starts_at: '2026-12-10T14:00:00Z',
    arrival_window_label: '14:00–16:00 UTC',
    crew_cost_cents: 5000,
  });
  assert.equal(appt.arrival_window, '14:00–16:00 UTC');
  assert.equal('crew_cost_cents' in appt, false);

  const cr = validateChangeRequestInput({ proposal_id: 12, requester_name: 'Sam', message: 'Please swap to metal roofing.' });
  assert.equal(cr.proposalId, 12);
  assert.throws(() => validateChangeRequestInput({ proposal_id: 12, message: 'hi' }), /describe the changes/i);
});

test('quote-followup-policy: queues due steps, suppresses closed/replied/change-requested quotes, summarizes UI status, and dedupes', () => {
  const policy = normalizePolicy({ enabled: true, cadence_days: [2, 5, 10], max_reminders: 3 });
  const sentAt = new Date('2026-12-01T12:00:00Z');
  const day3 = new Date('2026-12-04T12:00:00Z');

  const r1 = evaluateQuoteFollowup({ policy, quote: { status: 'sent', sent_at: sentAt }, sentSteps: [], now: day3 });
  assert.equal(r1.action, 'queue');
  assert.equal(r1.stepNumber, 1);

  const r2 = evaluateQuoteFollowup({ policy, quote: { status: 'sent', sent_at: sentAt }, sentSteps: [1], now: day3 });
  assert.equal(r2.action, 'skip');
  assert.equal(r2.reason, 'not_due_yet');

  const rClosed = evaluateQuoteFollowup({ policy, quote: { status: 'signed', sent_at: sentAt }, sentSteps: [], now: day3 });
  assert.equal(rClosed.action, 'suppress');
  assert.equal(rClosed.reason, 'quote_signed');

  const rReply = evaluateQuoteFollowup({ policy, quote: { status: 'viewed', sent_at: sentAt }, hasCustomerReply: true, now: day3 });
  assert.equal(rReply.action, 'suppress');
  assert.equal(rReply.reason, 'customer_replied');

  const rChange = evaluateQuoteFollowup({ policy, quote: { status: 'sent', sent_at: sentAt }, hasOpenChangeRequest: true, now: day3 });
  assert.equal(rChange.action, 'suppress');
  assert.equal(rChange.reason, 'change_requested');

  assert.equal(summarizeFollowupStatus(policy, [{ status: 'queued' }]).label, 'Reminder 1/3 queued');
  assert.equal(summarizeFollowupStatus(policy, [{ status: 'suppressed', suppression_reason: 'change_requested' }]).label, 'Paused (change requested)');

  const d1 = buildFollowupDedupeKey({ workspaceId: 1, projectId: 1, proposalId: 7, stepNumber: 1 });
  const d2 = buildFollowupDedupeKey({ workspaceId: 1, projectId: 1, proposalId: 7, stepNumber: 2 });
  assert.notEqual(d1, d2);
});
