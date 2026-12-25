// Registers every phase-C job handler. server.js imports this once; the scheduler's
// enqueueDaily() is re-exported for the cron.
import './site_audit.js';
import './site_audit_extras.js'; // lane S1: per-page Core Web Vitals and JS-rendered check, both owner-started
import './rank_check.js';
import './onpage_campaign.js'; // gap lane 2: On-Page SEO Checker campaigns (G43/G44)
import './map_rank_schedule.js';
import './map_rank_run.js'; // BUG-008: a manual Map Rank Run is a queued job with an idempotency key
import './backlink_engine.js'; // backlink engine: paid discover (explicit Run) + free weekly re-verify // gap lane 2: weekly Map Rank grids (G104), owner opt-in
import './crm_ghl_import.js'; // CRM: read-only GoHighLevel import (owner button)
import './crm_health_recompute.js'; // KW Wave 1 F1: nightly database-health score refresh
import './crm_contact_summary.js'; // KW Wave 1 F3: queued per-contact AI summaries
import '../field/documents.js'; // documents lane (2026-10-04): field_document_mirror copies each document to Google Drive
import './field_photo_report_mirror.js';
import './field_photo_mirror.js'; // field photos: stored original -> Drive <JobID>/Photos/
import './pm-facility-reminders.js'; // PM Facility Links (895): registers pm/facility-reminders-daily (due-card reminder emails, PM_FACILITY_REMINDERS)
import '../field/webhooks.js'; // r6 photoai: field webhook deliveries (HMAC-signed, SSRF-guarded, retried)
import './field_proposal_mirror.js'; // r6 photoai: signed proposal PDF -> Drive <JobID>/Proposal-<id>-signed.pdf
import '../crm/time-triggers.js'; // JobNimbus batch 4: hourly time-based workflow triggers (invoice overdue, task due, stale job)
import '../flows/dispatcher-job.js'; // Flows trigger dispatcher: durable schedule tick for published Flows (FLOWS_DISPATCHER, default off)
import '../crm/recurring-invoices.js'; // GHL lane 6 (273): recurring invoice schedules, a 6-hourly tick that makes due drafts
import '../crm/campaign-run.js'; // GHL lane 12 (294): campaign release, A/B decision and RSS campaigns, a 5-minute tick
import '../ai/jobs.js'; // GHL wave 2 lane 14 (300-303): AI Employee tick, one minute: Conversation AI replies, follow-ups, Reviews AI drip
import '../crm/pay-sweeps.js'; // wave 2 lane 17: hourly payments sweep
import '../crm/pay-workflow.js'; // wave 2 lane 17: the queued Stripe One-Time Charge workflow step (crm_pay_charge)
import './account_export.js'; // R5b (261): the owner's whole-account data export ZIP
import './billing-notice.js';
import '../crm/bulk-sms.js'; // wave 2 lane 18: bulk SMS batches (drafts through the send gate)
import '../crm/bulk-jobs-w48.js'; // W4.7 lane H: paced bulk add-to-workflow jobs (CRM_BULK_JOBS)
import '../crm/review-ai.js'; // wave 2 lane 18: reputation drip mode job
import '../crm/calendar-meetings.js'; // wave 2 lane 18: Zoom link per booking (needs Zoom keys)
import '../crm/calendar-notify.js'; // W3.1 GHL-066: confirmation, reschedule, cancel and reminder messages of a calendar
import '../crm/rental-notify.js'; // W3.2 D-A2-100: rental booking, change and cancel messages
import '../crm/calendar-connections.js'; // wave 2 lane 18: Outlook / iCloud busy-time sync + write-back
import '../crm/phone/messages.js'; // lane 16 (Phone System): crm_phone_text_send tries a drafted text through the SMS gate
import '../crm/push.js'; // push notifications (127): push/deliver sends new in-app notifications to the user's devices
export { enqueueDaily } from './schedule.js';
export { enqueueTimeTriggers } from '../crm/time-triggers.js';
