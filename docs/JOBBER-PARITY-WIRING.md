# Jobber Parity Closeout — Wiring & Verification Guide for Codex/GPT

This branch (`feat/jobber-parity-closeout-2026-12-05`, PR #739) adds the complete standalone migration, backend modules, Client Hub & Staff UI partials, phone-first stylesheet, and unit tests for all 3 remaining Jobber parity gaps.

## Files Added
- `migrations/584_jobber_parity_closeout.sql` (`field_booking_link_rules`, `field_booking_job_links`, `field_quote_change_requests`, `field_quote_followup_policies`, `field_quote_followup_log`)
- `src/field/booking-link.js` (per-calendar link rules + idempotent booking → Field job/assessment linking + arrival window helper)
- `src/field/portal-client-hub.js` (client-wide requests/appointments loader + quote change request submit & staff resolve)
- `src/field/quote-followup-policy.js` (policy store + pure evaluator + UI status chip summary + idempotent batch sweep runner)
- `public/jobber-hub.css` (390px phone-first CSS, >=44px tap targets, zero sideways scroll)
- `views/partials/portal-change-request.ejs` (Client Hub sections: jump tabs, appointments w/ arrival window, requests + New Request CTA, quote change-request form & history)
- `views/partials/booking-field-link-settings.ejs` (Staff Calendar Setup card: Off / Assessment / One-off Job + arrival window)
- `views/partials/field-quote-change-requests.ejs` (Staff Proposal/Job banner to review, resolve, or dismiss client change requests)
- `views/partials/field-quote-followup-policy.ejs` (Staff Field Proposals/Settings panel for cadence, max reminders, and auto-stop rules)
- `test/jobber.parity-closeout.pure.test.js`

## Surgical Wiring Steps Remaining (Existing Files)
1. **CSS include**:
   - Link `public/jobber-hub.css` in `views/layout-public.ejs` (for Client Hub) and `views/layout.ejs` / `views/layout-app.ejs` (when `app === 'field' || app === 'crm'`).
2. **Online Booking → Field Link (`src/routes/booking.js`, `views/tools/crm-calendar-setup.ejs`, `views/tools/field-job.ejs`)**:
   - Add `POST /crm/calendars/field-link` calling `saveBookingLinkRule(scope, req.body)` and include `views/partials/booking-field-link-settings.ejs` on `views/tools/crm-calendar-setup.ejs`.
   - On public booking creation in `src/routes/booking.js`, check `getBookingLinkRule(scope, calendar.id)`; when `mode !== 'off'`, call `linkBookingToFieldJob(scope, payload, { createJob, createVisit, writeLog })`.
   - Show `listBookingLinksForJob(scope, job.id)` on `views/tools/field-job.ejs` (Schedule tab) and `getBookingLinkForBooking(scope, booking.id)` on the booking detail view.
3. **Client Hub & Quote Change Requests (`src/field/portal.js`, `src/routes/field-share.js`, `views/public/portal.ejs`, `views/tools/field-proposal.ejs`, `views/tools/field-job.ejs`)**:
   - In `src/field/portal.js`, call `loadClientHubActivity(scope, { contactId, fieldJobId, proposalIds })` and pass `clientHub`, `openProposals`, `query`, and `publicRequestUrl` to `views/public/portal.ejs`.
   - Include `<%- include('../partials/portal-change-request.ejs') %>` in `views/public/portal.ejs`.
   - Add `POST /share/portal/:token/change-request` calling `submitQuoteChangeRequest(scope, req.body, { createTask, writeLog })` and redirecting to `/share/portal/:token?changed=1`.
   - Add staff route `POST /field/proposals/change-requests/:id/resolve` calling `resolveQuoteChangeRequest(...)` and include `views/partials/field-quote-change-requests.ejs` on `views/tools/field-proposal.ejs` and `views/tools/field-job.ejs`.
4. **Quote Follow-Up Policies & Sweep (`src/crm/followups.js`, `src/tools/field-proposals.js`, `views/tools/field-proposals.ejs`)**:
   - Add `POST /field/proposals/followup-policy` calling `saveQuoteFollowupPolicy(scope, req.body)` and include `views/partials/field-quote-followup-policy.ejs` on `views/tools/field-proposals.ejs`.
   - Render `summarizeFollowupStatus(policy, logs)` as a `.chip` on each quote row in `views/tools/field-proposals.ejs`.
   - Invoke `runQuoteFollowupSweep(scope, ...)` from the scheduled follow-up job (`src/crm/followups.js`) so open quotes queue due reminders and closed/replied/change-requested quotes auto-suppress idempotently.

## Verification Commands
```bash
node --test test/jobber.parity-closeout.pure.test.js
npm run gates
node scripts/map.mjs --check
npm run typecheck
```
Add DB integration tests (tenant isolation, duplicate suppression, booking-link idempotency, 390px phone layout check with `cdp-phone.mjs`), update `docs/MAP.md` and `CHANGELOG.md` under `## [Unreleased]`, and mark PR #739 ready for review.
