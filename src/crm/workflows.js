import { workspaceHold } from '../launch/workspace-delivery.js';
import { translator } from '../i18n.js'; // i18n-es-residual: builder catalogue labels localize for the page language
// Workflows (GHL lane batch B4) on RankHub's own job queue and worker lease model (src/jobs.js), not a second engine.
//
//   change in a CRM transaction --emitEvent--> crm_workflow_events (same transaction)
//   job crm_workflow_dispatch   --enroll-----> crm_workflow_runs (one per workflow + event, re-entry rules)
//   job crm_workflow_run        --steps------> one step per transaction, logged in crm_workflow_step_log (run, seq)
//
// A step's database effects, its log row and the run's progress commit together, and (run_id, seq) is unique, so a
// retried or duplicated job never applies an internal action twice. Waits return { done:false, next } to the worker.
// External actions (SMS, email, Slack, Sheets, AI, calls, Meta, Google Ads, Stripe) exist in the catalogue
// but are blocked: their flag is off and no adapter ships. "Send SMS/Email" steps create a draft in the contact's
// conversation and record that nothing was sent. 106 (JobNimbus batch 4) makes three external actions live: the
// signed outbound webhook (src/crm/webhooks.js) and the document emails send_invoice / send_estimate / send_receipt,
// which send only while the workspace's outbound_email setting is on (src/crm/doc-email.js; off by default).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { config } from '../config.js';
import { tx, txRetry, fail, str, idOf, activity, confirmDelete, deletedActivity, quoted } from './store.js';
import { emitEvent, kickWorkflows, DISPATCH_JOB } from './events.js';
import { activateCatalog, runMembershipAction, MEMBERSHIP_FILTERS, MEMBERSHIP_FIELDS, MEMBERSHIP_REQUIRED, issueCertificateOn, issueCertificateProblems, issueBadgeOn, notifyMemberOn } from '../memberships/workflow.js'; // GHL wave 2 lane 10
import * as lf from './workflow-lane-f.js'; // lane F: team-reply wait, router groups, loop, webhook log
import * as w44 from './workflow-w44.js'; // W4.4: notes, the Resolve errors list, copy of a step, the flags
import { renderMergeFieldsSealed } from './depth.js';
import { newVault } from './merge-tokens.js';
import { normalizeAddress, sendingStatus, emitDndChange } from './messaging.js';
import { REQUEST_JOB } from './reputation.js';
import { moveJobIn, writeLog } from '../field/store.js';
import { afterDealMove, stageStatusIn } from '../journey-sync.js'; // journey (140): workflow deal moves sync like a single move
import { statusesOf, daysInStatus } from '../field/boards.js';
import { tasksHaveJob, REMINDER_TRIGGERS, normalizeReminderFilters } from './time-triggers.js';
import { WEBHOOK_JOB, webhookBody } from './webhooks.js';
import { PHONE_STEP_TYPES, PHONE_STEP_FIELDS, PHONE_REQUIRED, PHONE_CATALOG, PHONE_TRIGGERS, phoneBlockedReason, runPhoneStep } from './phone/steps.js'; // lane 16: calls, WhatsApp, Slack, live chat, IVR steps
import { enqueueTextSend } from './phone/messages.js';
import { DOC_EMAIL_JOB, OFF_DETAIL, outboundEmailOn, composeDocEmail, docLink } from './doc-email.js';
import { notify, managers } from './notifications.js';
import * as wg from './workflow-g.js'; // lane G: trigger tally, stats, error alert
import { resolveTz } from '../field/settings.js';
import { AI_STEP_FIELDS, AI_REQUIRED, runAiStep } from '../ai/workflow-ai.js'; // GHL wave 2 lane 14: Workflow AI steps
import { PAY_TRIGGER_FILTERS, PAY_STEP_FIELDS, PAY_STEPS, runPayStep } from './pay-workflow.js'; // wave 2 lane 17: payment triggers and steps
import { WAIT_MODES, WAIT_MODE_LABELS, WAIT_EVENTS, REPLY_EVENT, SOCIAL_POSTBACK_EVENT, WA_BUTTON_EVENT, DATE_SOURCES, waitMode, waitShapeError, waitIncomplete, describeWait, untilDateTarget, timeoutMs, durationMs, nextRecurringAt, CONDITION_POLL_MINUTES, CONDITION_EVENT, CONDITION_OPS } from './workflow-waits.js'; // W4.3: recurring and condition waits
// Wave 2 lane 9 (2026-10-19): formatters, split, drip, code, contact / company / marketing steps (workflow-steps.js), the pure
// helpers (workflow-tools.js), folder permissions, the premium meter and the Scheduler trigger.
import { runExtra, EXTRA_FIELDS, EXTRA_REQUIRED, EXTRA_NUMERIC, EXTRA_TYPES, PREMIUM, COMM_EXTRA, extraConfigErrors, extraPublishProblems } from './workflow-steps.js';
import { defaultAssigneeTx } from './workflow-assignee.js'; // KW Wave 2 F7b: a task step with no assignee falls back to the workspace default
import * as T from './workflow-tools.js';
import { pureFilter, textContains, extendFilters, extendAll, isDbFilter, EVERY_TRIGGER_FILTERS } from './workflow-filters.js'; // W4.1
import { W42_STEP_TYPES, W42_STEP_LABELS, W42_STEP_CATEGORY, W42_STEP_FIELDS, W42_STEP_REQUIRED, runW42Step } from './workflow-w42.js'; // W4.2
import { E13_TRIGGERS, E13_FILTERS, E13_STEP_TYPES, E13_STEP_LABELS, E13_STEP_FIELDS, E13_STEP_REQUIRED, runE13Step, eOn, withE13Filters, e13FilterKeys, inboxIs } from './workflow-e13.js'; // lane E
import { W41_TRIGGERS, W41_STEP_TYPES, W41_STEP_LABELS, W41_STEP_FIELDS, W41_STEP_REQUIRED, runW41Step, dbFilters } from './workflow-w41.js'; // W4.1
import { APP_STEP, APP_STEP_LABEL, APP_STEP_FIELDS, APP_STEP_REQUIRED, appStepConfigErrors, runAppStep } from './app-connectors-r4.js'; // Batch R4 D-A3-072..089: the App connector step (CRM_APP_CONNECTORS)
import { CAL_TRIGGERS, CAL_TRIGGER_FILTERS } from './calendar-event-triggers.js'; // RX-w5-10
import { WATCHES } from './status-watch.js'; // Roofr lane J: work order / material order / change order / invoice status and job owner, crew, tag triggers
import { JOB_STEP_TYPES, JOB_STEP_FIELDS, JOB_STEP_REQUIRED, JOB_STEP_LABELS, runJobStep } from './job-actions.js';
import { fillJobTokens, jobFields, jobVars } from './job-merge.js';
import { readTemplate } from './email-templates.js';
import { EMAIL_ROLES, recipientsFor, jobPeople } from '../field/job-contacts.js'; // RX-w5-17
import { defaultBrand } from './brand-boards.js';
import { RECORD_TRIGGERS, RECORD_TRIGGER_FILTERS, RECORD_STEP_TYPES, RECORD_STEP_LABELS, RECORD_STEP_FIELDS, RECORD_STEP_REQUIRED, runRecordStep } from './records-w16.js'; // W1.6 D-A1-021/023: record triggers and steps
import { readBlocks, renderText, renderEmail } from './email-builder.js';
import { folderGate, hiddenFolders, foldKey } from './workflow-folders.js';
import { pausedFor } from './workflow-pauses.js'; // W4.6 D-A3-017: date pauses (flag off: no query)
import { meterIn } from './workflow-usage.js';
import { copySnippetFiles } from './inbox-w21.js'; // W2.1 D-A2-052: a snippet in a draft step
import { w45On, historyBounds, linkRunMessage, stopOnReplyOf, stopValueKept } from './workflow-w45.js'; // W4.5: history date filters (GHL-399), Stop on response (GHL-406)
import { w43On, parseAddressList, parseMediaUrls, eventStartAt, removeScope } from './workflow-w43.js'; // W4.3: Cc / Bcc, attachment URLs, event start, remove from several workflows
import { CUSTOM_WEBHOOK_JOB, buildCustomSpec, customShapeError, sendCustomRequest } from './custom-webhook.js'; // W4.3 GHL-548: the webhook step's own URL, method, headers, query and body
import { marketingHold, blockedWhy as marketingBlockedWhy, DESTINATIONS as MARKETING } from './marketing-outbox.js';
import { recordStageMove } from './stage-moves.js'; // GHL parity lane D GHL-375: stage-move log (CRM_STAGE_MOVE_LOG only)
import { r1On, cleanTriggers, triggerEntries, indexWorkflowTriggers, isBranchStep, branchChildKey, tidyLayout, cleanPosition, contactInSmartList, parseAttachments, attachEmailFiles, checkMediaEntries, credentialForStep, credentialHeader, workflowMessageStats, routerRuleChecks, parseInteractiveButtons } from './workflow-r1.js'; // GHL parity Batch R1 (W4.3-W4.6)
import * as dmW24 from '../social/dm-w24.js'; // Batch R1 GHL-536/537/543/544: the Messenger / Instagram DM machinery and its gates
import { replyToComment as metaReplyToComment } from '../integrations/meta.js'; // Batch R1 GHL-545: reply under a comment (Meta gate)
import { sendMail, isConfigured as mailConfigured } from '../integrations/mail.js'; // Batch R1 D-A3-061: 'Send test to me' (internal mail to the signed-in user only)

export const RUN_JOB = 'crm_workflow_run';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const CATALOG = JSON.parse(fs.readFileSync(path.join(root, 'data/workflow-catalog.json'), 'utf8')).items;
// 106: the recipe library (JN-181/182). Each recipe is a workflow definition that "Start from a recipe" copies into a draft.
export const RECIPES = JSON.parse(fs.readFileSync(path.join(root, 'data/workflow-recipes.json'), 'utf8')).recipes;
// GHL parity W4.6 (D-A3-048): the comment recipes, listed and creatable only when CRM_WORKFLOW_COMMENT_RECIPES=1.
const W46_RECIPES = JSON.parse(fs.readFileSync(path.join(root, 'data/workflow-recipes-w46.json'), 'utf8')).recipes;
export function recipesFor() { return config.crm?.workflowCommentRecipes === true ? [...RECIPES, ...W46_RECIPES] : RECIPES; }
const byKey = (kind) => new Map(CATALOG.filter((c) => c.kind === kind).map((c) => [c.key, c]));
const TRIGGERS = byKey('trigger');
const ACTIONS = byKey('action');
// Our own structural steps (GHL has them as builder controls rather than catalogue actions).
const STRUCTURAL = new Set(['end']);
// Manual enrollment is RankHub's name for "Add to workflow" from a contact, a bulk action or another workflow.
TRIGGERS.set('manual', { kind: 'trigger', key: 'manual', label: 'Manual enrollment', category: 'Contact', status: 'live', flag: null });
// Lane 16 (Phone System): these catalogue rows are now executable; each still acts only when its gates are open (src/crm/phone/steps.js).
for (const [key, patch] of Object.entries(PHONE_CATALOG)) if (ACTIONS.has(key)) ACTIONS.set(key, { ...ACTIONS.get(key), ...patch, status: 'live' });
for (const [key, patch] of Object.entries(PHONE_TRIGGERS)) if (TRIGGERS.has(key)) TRIGGERS.set(key, { ...TRIGGERS.get(key), ...patch, status: 'live' });
// Batch R1 GHL-536/537/543/544/545: the social steps get real executors (src/crm/workflow-r1.js notes). With
// CRM_WORKFLOW_SOCIAL_STEPS off they stay 'blocked' exactly as before; with it on they run through the DM and Meta
// gates, so a closed gate still sends nothing and the step records the blocked draft.
if (config.crm?.workflowSocialSteps) for (const key of ['messenger', 'instagram_dm', 'facebook_interactive_messenger', 'instagram_interactive_messenger', 'reply_in_comments']) if (ACTIONS.has(key)) ACTIONS.set(key, { ...ACTIONS.get(key), status: 'live', flag: 'CRM_WORKFLOW_SOCIAL_STEPS' });
// Batch R1 D-A3-052 / D-A3-055: the Verify Email and Generate Marketing Audit Report steps (executors in workflow-steps.js runExtra).
if (config.crm?.workflowVerifyEmail && ACTIONS.has('verify_email')) ACTIONS.set('verify_email', { ...ACTIONS.get('verify_email'), status: 'live', flag: 'CRM_WORKFLOW_VERIFY_EMAIL' });
if (config.crm?.workflowAuditReport && ACTIONS.has('generate_audit_report')) ACTIONS.set('generate_audit_report', { ...ACTIONS.get('generate_audit_report'), status: 'live', flag: 'CRM_WORKFLOW_AUDIT_REPORT' });
// Field (Roofr lane, 2026-10-04): proposals and job status. Emitted by src/field/proposals.js (sent, viewed, signed, declined
// and the Sold move inside the sign transaction) and by src/field/store.js moveJob (every other status change). job.status
// payload, agreed with the JobNimbus lane: { job_id, contact_id, from, to }; the contact may be null.
for (const [key, label] of [['proposal.sent', 'Proposal ready to share'], ['proposal.viewed', 'Proposal viewed by the customer'], ['proposal.signed', 'Proposal signed'], ['proposal.declined', 'Proposal declined'], ['job.status', 'Job status changed']]) {
  TRIGGERS.set(key, { kind: 'trigger', key, label, category: 'Field', status: 'live', flag: null });
}
// Concierge Plan A (2026-10-07): a move was referred to this project (src/concierge/moves.js referMove, raised in the
// provider project on the provider contact; payload { move_id, from_project_id }). A "New move" workflow can listen.
TRIGGERS.set('concierge.move_created', { kind: 'trigger', key: 'concierge.move_created', label: 'Concierge move referred', category: 'Concierge', status: 'live', flag: null });
// Books PR 5: a bill was entered (src/field/store.js insertAp / insertCompanyExpense; payload { bill_kind, bill_id,
// supplier, amount_cents, due_date, approval }) and a job bill is past its due date (src/crm/time-triggers.js bill_due).
for (const [key, label] of [['bill_created', 'Bill entered'], ['bill_due', 'Bill past due']]) {
  TRIGGERS.set(key, { kind: 'trigger', key, label, category: 'Books', status: 'live', flag: null });
}
// Realty field RF5: a live lease is within the workflow's within_days of its end date (src/crm/time-triggers.js lease_expiring;
// payload { lease_id, unit_id, property_id, end_on, days_left }), raised on the lease's first tenant.
TRIGGERS.set('lease_expiring', { kind: 'trigger', key: 'lease_expiring', label: 'Lease ending soon', category: 'Property management', status: 'live', flag: null });
// Realty field RF6: a lease or renters-insurance document of a live lease is within the workflow's within_days of its
// expires_on (src/crm/time-triggers.js document_expiring; payload { document_id, doc_type, lease_id, unit_id, property_id,
// expires_on, days_left }), raised on the lease's first tenant and the document's job. doc_type narrows it to one type.
TRIGGERS.set('document_expiring', { kind: 'trigger', key: 'document_expiring', label: 'Lease or insurance document expiring', category: 'Property management', status: 'live', flag: null });
// Migration 593: a PM work order passed its response-target SLA due instant (src/crm/time-triggers.js
// wo_sla_breached; payload { work_order_id, job_id, send_mode, summary }). The payload is a draft-only
// reminder: a workflow may draft a follow-up from it; the trigger itself sends nothing.
TRIGGERS.set('wo_sla_breached', { kind: 'trigger', key: 'wo_sla_breached', label: 'Work order SLA breached', category: 'Property management', status: 'live', flag: null });
// Roofr lane J (2026-10-30): status triggers raised by the hourly status scan (src/crm/status-watch.js) and a proposal that
// stays Sent (src/crm/time-triggers.js proposal_stale); job actions in src/crm/job-actions.js.
for (const [key, w] of Object.entries(WATCHES)) TRIGGERS.set(key, { kind: 'trigger', key, label: w.label, category: 'Field', status: 'live', flag: null });
TRIGGERS.set('proposal_stale', { kind: 'trigger', key: 'proposal_stale', label: 'Proposal still waiting for an answer', category: 'Field', status: 'live', flag: null });
for (const [key, label] of Object.entries(CAL_TRIGGERS)) TRIGGERS.set(key, { kind: 'trigger', key, label, category: 'Field', status: 'live', flag: null }); // RX-w5-10
for (const key of JOB_STEP_TYPES) ACTIONS.set(key, { kind: 'action', key, label: JOB_STEP_LABELS[key], category: 'Jobs', status: 'live', flag: null });
// Triggers about one job: "Only once per job" judges these per job, not per customer (a repeat customer's next job runs again). job_stale_status stays per customer: the first_job_review_request recipe's "first job" rule depends on it.
for (const [key, label] of Object.entries(RECORD_TRIGGERS)) TRIGGERS.set(key, { kind: 'trigger', key, label, category: 'Custom objects', status: 'live', flag: null }); // W1.6 D-A1-023
for (const key of RECORD_STEP_TYPES) ACTIONS.set(key, { kind: 'action', key, label: RECORD_STEP_LABELS[key], category: 'Custom objects', status: 'live', flag: null }); // W1.6 D-A1-021/023
// W4.1: User Replied; Task Reminder and Shopify Order Placed go live (raised by src/crm/followups.js and src/crm/shopify.js); the
// company / custom-record actions (src/crm/workflow-w41.js).
for (const t of W41_TRIGGERS) TRIGGERS.set(t.key, { kind: 'trigger', ...t, status: 'live', flag: null });
for (const t of E13_TRIGGERS) TRIGGERS.set(t.key, { kind: 'trigger', ...t, status: 'live', flag: null }); // lane E D-A3-040 (offered in the picker only while its flag is on)
for (const key of E13_STEP_TYPES) ACTIONS.set(key, { kind: 'action', key, label: E13_STEP_LABELS[key], category: 'Custom objects', status: 'live', flag: null }); // lane E D-A3-064
for (const key of ['task_reminder', 'shopify_order_placed']) if (TRIGGERS.has(key)) TRIGGERS.set(key, { ...TRIGGERS.get(key), status: 'live' });
for (const key of W41_STEP_TYPES) ACTIONS.set(key, { kind: 'action', key, label: W41_STEP_LABELS[key], category: key === 'record_send_email' ? 'Communication' : 'Custom objects', status: 'live', flag: null });
// W4.2: internal comment, affiliate lead and manual sale, WhatsApp window check (src/crm/workflow-w42.js).
for (const key of W42_STEP_TYPES) ACTIONS.set(key, { kind: 'action', key, label: W42_STEP_LABELS[key], category: W42_STEP_CATEGORY[key], status: 'live', flag: null });
ACTIONS.set(APP_STEP, { kind: 'action', key: APP_STEP, label: APP_STEP_LABEL, category: 'Apps', status: 'live', flag: 'CRM_APP_CONNECTORS' }); // Batch R4: blocked at run time while the flag is off
// W4.3 D-A3-054: sets an event start for a later wait (src/crm/workflow-w43.js). Off unless CRM_WORKFLOW_EVENT_START is set; off, it is skipped.
ACTIONS.set('set_event_start', { kind: 'action', key: 'set_event_start', label: 'Set event start (for a later wait)', category: 'Logic', status: 'live', flag: 'CRM_WORKFLOW_EVENT_START' });
export const JOB_SCOPED_TRIGGERS = new Set(['job.status', 'proposal.sent', 'proposal.viewed', 'proposal.signed', 'proposal.declined', 'proposal_stale', 'wo_sla_breached', ...Object.keys(WATCHES), ...Object.keys(CAL_TRIGGERS)]);
const reader = { all: q, get: one, run: q };
const MAX_STEPS = 50;
const MAX_SEQ = 500;

// Trigger filters that can narrow an enrollment, per trigger.
export const TRIGGER_FILTERS = {
  contact_tag: ['tag', 'change'], form_submitted: ['form_id'], pipeline_stage_changed: ['pipeline_id', 'stage_id'],
  opportunity_created: ['pipeline_id', 'stage_id'], opportunity_status_changed: ['status'], appointment_booked: ['calendar_id'],
  appointment_status: ['calendar_id', 'status'], customer_replied: ['channel', 'button_id'], // W2.4: a WhatsApp reply button or list row can start its own workflow
  contact_created: ['source'],
  invoice: ['status'], estimates: ['status'], payment_received: ['method'],
  trigger_link_clicked: ['link_id'], survey_submitted: ['form_id'],
  // 106: time-based triggers (src/crm/time-triggers.js). `days` reads as "at least", see matches().
  invoice_overdue: ['days'], task_due: ['days'], job_stale_status: ['status', 'type', 'days', 'hours'], bill_due: ['days'], lease_expiring: ['within_days'], document_expiring: ['within_days', 'doc_type'],
  wo_sla_breached: [], // migration 593: no filters; the stamp on the work order is the once-only rule
  proposal_stale: ['days', 'hours'], // Roofr lane J
  ...CAL_TRIGGER_FILTERS, // RX-w5-10: calendar event triggers
  'job.status': ['to', 'from'], // Roofr lane J: "when the job moves to X" (payload { from, to })
  inbound_webhook: ['hook_id'], // 106: src/crm/inbound-hooks.js
  // GHL lane 1 (2026-10-19): date reminders and stale deals are scans (src/crm/time-triggers.js); the rest are events raised
  // where the change is written (opportunity update, consent change, service booking, proposal sent/viewed/signed/declined).
  birthday_reminder: ['field', 'when', 'offset_days'], custom_date_reminder: ['field', 'when', 'offset_days', 'repeat'],
  stale_opportunities: ['days', 'pipeline_id', 'stage_id'], opportunity_changed: ['field', 'pipeline_id', 'stage_id'],
  contact_dnd: ['channel', 'dnd'], service_booking: ['calendar_id'], documents_contracts: ['status'],
  // Wave 2 lane 9. `_min` / `_max` read as "at least" / "at most" on the payload field of that name, `_contains` as a
  // case-insensitive substring, and score_min / score_max fire when the score CROSSES the number (see matches()).
  note_changed: ['private'], contact_engagement_score: ['score_min', 'score_max'], company_created: [], company_changed: ['field'],
  scheduler: ['frequency', 'every', 'at_time', 'weekday', 'day_of_month', 'cron', 'skip_weekends', 'stop_on', 'stop_after'], call_details: ['direction', 'status', 'outcome'], email_events: ['event'],
  conversation_ai_trigger: ['bot', 'ai_event'], custom_trigger: ['trigger_key'], facebook_lead_form_submitted: ['form_id', 'page_id'], tiktok_form_submitted: ['form_id'],
  linkedin_lead_form_submitted: ['form_id'], video_tracking: ['video_id', 'percent_min'], number_validation: ['valid', 'reason', 'line_type', 'checked'], messaging_error_sms: ['error_code'],
  funnel_website_pageview: ['url_contains', 'utm_source', 'utm_campaign'], quiz_submitted: ['form_id', 'result_title'], new_review_received: ['source', 'rating', 'rating_min'], video_testimonial_received: ['collector_id', 'consent'],
  prospect_generated: ['source'], click_to_whatsapp_ads: ['ad_id'], external_tracking_event: ['event_name'], marketplace_app_trigger: ['app_key', 'event_key'],
  rental_booking: ['property'], tiktok_comment_s_on_a_video: ['video_id'], transcript_generated: ['source'],
  // Wave 2 lane 13 (src/social/inbox.js recordComment, src/social/hooks.js): a post comment, matched on one post and a word it contains.
  facebook_comment_s_on_a_post: ['post_id', 'keyword'], instagram_comment_s_on_a_post: ['post_id', 'keyword'], google_lead_form_submitted: ['campaign_id'],
  start_ivr_trigger: ['ivr_id'], // lane 16: raised when a caller reaches a workflow step of an IVR menu (src/crm/phone/calls.js)
};
// Triggers that start a company-based workflow (GHL-413): the run acts on a company record.
export const COMPANY_TRIGGERS = ['company_created', 'company_changed'];
// Events a workflow's own step can raise about the record it just changed: the workflow that raised one never re-enrolls on it.
const SELF_GUARD = new Set(['contact_engagement_score', 'call_details', 'company_changed', 'note_changed', 'record_created', 'record_changed']);
const RECORD_SCOPED = new Set(Object.keys(RECORD_TRIGGERS)); // "Only once" is judged per record
Object.assign(TRIGGER_FILTERS, PAY_TRIGGER_FILTERS); // wave 2 lane 17
Object.assign(TRIGGER_FILTERS, RECORD_TRIGGER_FILTERS); // W1.6
for (const [key, w] of Object.entries(WATCHES)) TRIGGER_FILTERS[key] = w.filters; // Roofr lane J
// Config fields per executable step type: [key, label, kind]. kind: text | textarea | number | select:<a|b> | stage | user | workflow | step
const shownModes = () => WAIT_MODES.filter((m) => m !== 'until_team_reply' || config.crm?.workflowTeamReplyWait === true); // lane F: the new mode is not offered with its flag off
const SHOWN_MODES = shownModes(); // the form's select, fixed when the module loads
export const STEP_FIELDS = {
  add_contact_tag: [['tag', 'Tag', 'text']], remove_contact_tag: [['tag', 'Tag', 'text']],
  add_note: [['body', 'Note (merge fields allowed)', 'textarea'], ['note_on', 'Add the note to (the contact, its company, or the custom records linked to the contact)', 'select:contact|company|records'], ['record_type', 'Only records of this type when adding to records (the type key, optional)', 'text']],
  add_task: [['title', 'Task', 'text'], ['due_in_days', 'Due in (days)', 'number'], ['assignee_id', 'Assign to', 'user']],
  update_contact_field: [['field', 'Field (name, phone, company or a custom field key)', 'text'], ['value', 'Value (merge fields allowed)', 'text']],
  assign_to_user: [['mode', 'Assign', 'select:fixed|round_robin'], ['user_id', 'User (fixed)', 'user'], ['user_ids', 'Rotation: team member numbers separated by | (round robin)', 'text']], remove_assigned_user: [],
  dnd: [['channel', 'Channel', 'select:sms|email|all']],
  internal_notification: [['message', 'Message (CRM activity + notification center)', 'textarea'], ['user_id', 'Notify (empty = owners and admins)', 'user'], ['who', 'Or notify', 'select:|managers|everyone|assigned'], ['email', 'Also email the team members', 'select:|yes'], ['open', 'The notification opens', 'select:|contact|conversation|nothing']],
  // r13-crm GHL #5: a to-do in the assignee's Manual Actions queue (/crm/manual-actions); nothing is dialled or sent.
  manual_action: [['kind', 'Kind', 'select:call|sms|email'], ['assignee_id', 'Assign to', 'user'], ['script', 'Script (merge fields allowed)', 'textarea'], ['due_in_minutes', 'Due in (minutes)', 'number']],
  update_custom_value: [['key', 'Custom value key', 'text'], ['value', 'Value', 'text']],
  update_appointment_status: [['status', 'Status', 'select:confirmed|showed|noshow|cancelled']],
  create_update_opportunity: [['stage_id', 'Stage', 'stage'], ['title', 'Title (new opportunity)', 'text'], ['amount_cents', 'Value (cents)', 'number'], ['allow_multiple', 'When the contact already has an open opportunity in this pipeline', 'select:|move_existing|create_another']],
  remove_opportunity: [],
  draft_sms: [['body', 'Text (merge fields allowed)', 'textarea'], ['snippet_id', 'Saved snippet number (replaces the text; its files go with it)', 'number']],
  draft_email: [['subject', 'Subject', 'text'], ['body', 'Body (merge fields allowed)', 'textarea'], ['template_id', 'Saved email template number (replaces subject and body)', 'number'], ['to_role', 'Send to (a job run only; empty = the run\'s contact)', `select:|${Object.keys(EMAIL_ROLES).join('|')}`], ['snippet_id', 'Saved snippet number (replaces subject and body; its files go with it)', 'number']],
  send_review_request: [['channel', 'Channel (empty = the Reputation setting)', 'select:|sms|email'], ['kind', 'Ask for', 'select:review|referral']],
  add_to_workflow: [['workflow_id', 'Workflow', 'workflow']], remove_from_workflow: [['workflow_id', 'Workflow (empty = this one)', 'workflow']],
  if_else: [['field', 'Check (tag, email, phone, company, source, engagement_score, custom.<key>, var.<name>, trigger.<name>, company.name, company.domain, deal.status, deal.stage_id, job.status, job.type, job.price_cents, job.lead_source, job.sales_rep, job.days_in_status, doc.status)', 'text'], ['op', 'Is', 'select:has|not_has|eq|neq|contains|empty|not_empty|gt|lt'], ['value', 'Value', 'text'], ['then', 'If yes, go to step', 'step'], ['else', 'If no, go to step', 'step']],
  // 247: wait modes (src/crm/workflow-waits.js). `mode` absent = duration, the original Wait. WAIT_FIELD_SHOW says which
  // fields belong to which mode; the form builder shows all of them, the canvas drawer only the chosen mode's.
  wait: [['mode', 'Wait for', `select:${SHOWN_MODES.join('|')}`], ['amount', 'Wait (duration)', 'number'], ['unit', 'Unit', 'select:minutes|hours|days|weeks|months'],
    ['date_field', 'Until this date', 'datefield'], ['offset_amount', 'Offset (0 = on the date)', 'number'], ['offset_unit', 'Offset unit', 'select:days|hours|minutes|weeks|months'], ['offset_dir', 'Before or after the date', 'select:after|before'],
    ['at_time', 'Time of day, HH:MM in the workspace time zone (whole-day offsets; empty = 09:00 for a date, the same clock time for an appointment)', 'text'], ['if_past', 'If the date has already passed', 'select:continue|end'],
    ['event', 'Until this happens', 'select:' + Object.keys(WAIT_EVENTS).join('|')], ['timeout_amount', 'Give up after (timeout)', 'number'], ['timeout_unit', 'Timeout unit', 'select:hours|minutes|days'],
    ['timeout_to', 'If it times out, go to step (empty = carry on)', 'step']],
  go_to: [['target', 'Go to step', 'step']],
  end: [],
  // 106: job-aware actions. The job is the run's own (job-enrolled), else the trigger's job_id, else the contact's newest.
  create_job_task: [['title', 'Task (merge fields allowed, {{job.code}} {{job.status}})', 'text'], ['due_in_days', 'Due in (days)', 'number'], ['assignee_id', 'Assign to', 'user']],
  change_job_status: [['status', 'Move the job to (status label or key)', 'text'], ['from_status', 'Only if the job is in (empty = any)', 'text'], ['job_workflow', 'Destination job workflow name (optional)', 'text']],
  add_job_note: [['body', 'Job Log note (merge fields allowed)', 'textarea']],
  // 106: outbound webhook (src/crm/webhooks.js): signed POST of { event, contact, job, run_id }, retried on the job queue.
  webhook_custom_webhook: [['endpoint_id', 'Endpoint (empty = the first active one)', 'endpoint']],
  // 106: document emails, sent only while Settings > Outbound email is on (src/crm/doc-email.js).
  send_invoice: [], send_estimate: [], send_receipt: [],
};
Object.assign(STEP_FIELDS, AI_STEP_FIELDS); // GHL wave 2 lane 14: the Workflow AI steps' settings (src/ai/workflow-ai.js)

Object.assign(STEP_FIELDS, EXTRA_FIELDS); // wave 2 lane 9
Object.assign(STEP_FIELDS, PAY_STEP_FIELDS); // wave 2 lane 17
Object.assign(STEP_FIELDS, JOB_STEP_FIELDS); // Roofr lane J
Object.assign(STEP_FIELDS, RECORD_STEP_FIELDS); // W1.6
Object.assign(STEP_FIELDS, W41_STEP_FIELDS); // W4.1
Object.assign(STEP_FIELDS, E13_STEP_FIELDS); // lane E
Object.assign(STEP_FIELDS, W42_STEP_FIELDS); // W4.2
STEP_FIELDS[APP_STEP] = APP_STEP_FIELDS; // Batch R4
// W4.3: the new options on existing steps and the one new step. Object.assign replaces a key, so each restated list keeps every field it had.
Object.assign(STEP_FIELDS, {
  wait: STEP_FIELDS.wait.map((f) => (f[0] === 'mode' ? ['mode', 'Wait for', `select:${SHOWN_MODES.join('|')}`] : f)).concat([
    ['recur', 'Repeat (recurring wait)', 'select:weekly|monthly|yearly'], ['weekdays', 'Weekdays for a weekly wait (mon|wed|fri)', 'text'],
    ['month_day', 'Day of the month (monthly and yearly; a month without that day is skipped)', 'number'], ['month', 'Month (yearly, 1-12)', 'number'],
    ['field', 'Condition: check (same names as If/else, for example tag or job.status)', 'text'], ['op', 'Condition: is', `select:${CONDITION_OPS.join('|')}`], ['value', 'Condition: value', 'text'],
  ]),
  remove_from_workflow: [['workflow_id', 'Workflow (empty = this one)', 'workflow'], ['scope', 'Remove from (several, all or all but this one need CRM_WORKFLOW_REMOVE_MANY)', 'select:one|several|all|all_but_current'], ['workflow_ids', 'Workflows for "several": numbers separated by |', 'text']],
  draft_email: [...STEP_FIELDS.draft_email, ['cc', 'Cc: up to 5 email addresses separated by commas (needs CRM_WORKFLOW_EMAIL_OPTIONS)', 'text'], ['bcc', 'Bcc: up to 5 email addresses separated by commas', 'text']],
  draft_sms: [...STEP_FIELDS.draft_sms, ['media', 'Attachment URLs: up to 10 https links to JPEG, PNG or GIF files, separated by commas (needs CRM_WORKFLOW_SMS_MEDIA)', 'text']],
  webhook_custom_webhook: [...STEP_FIELDS.webhook_custom_webhook, ['own_url_pending', 'Needs owner setup (an owner or admin types the URL and request, then clears this)', 'select:|yes'], ['headers_pending', 'Headers removed on export (an owner or admin types them again)', 'select:|yes'], ['url', 'Own URL instead of the endpoint (https; owner or admin only; needs CRM_CUSTOM_WEBHOOK)', 'text'], ['method', 'Method for an own URL', 'select:GET|POST|PUT'],
    ['headers', 'Custom headers: one "Name: value" per line (not Host, Content-Length, Transfer-Encoding or Cookie)', 'textarea'], ['query', 'Query parameters: one "name=value" per line', 'textarea'], ['body', 'Body for POST or PUT (merge fields allowed)', 'textarea']],
  set_event_start: [['at', 'Event date and time: YYYY-MM-DD HH:MM in the workspace time zone (merge fields allowed; no time means 09:00)', 'text']],
});
// Batch R1 (W4.3-W4.6): the new options on existing steps and the social steps' settings. Object.assign replaces a key,
// so each restated list keeps every field it had.
Object.assign(STEP_FIELDS, {
  draft_email: [...STEP_FIELDS.draft_email, ['attachments', 'Attachments: one per line, an https link or a media-library file as media:<id> (needs CRM_WORKFLOW_EMAIL_ATTACHMENTS)', 'textarea']],
  draft_sms: STEP_FIELDS.draft_sms.map((f) => (f[0] === 'media' ? ['media', 'Attachments: up to 10 https links to JPEG, PNG or GIF files, or media-library files as media:<id>, separated by commas (needs CRM_WORKFLOW_SMS_MEDIA; library files need CRM_WORKFLOW_SMS_MEDIA_FILES)', 'text'] : f)),
  webhook_custom_webhook: [...STEP_FIELDS.webhook_custom_webhook, ['retry', 'Retry on failure: up to 3 tries with a pause between (needs CRM_WORKFLOW_WEBHOOK_RETRY)', 'select:|yes'], ['credential_id', 'Saved credential number (its header is added when the request is sent; needs CRM_WORKFLOW_WEBHOOK_RETRY)', 'number'], ['credential_header', 'API key header name (for an API key credential; default X-API-Key)', 'text']],
  wait: [...STEP_FIELDS.wait, ['button_id', 'Button id waited for (only with the Social button tap event)', 'text'], ['button_to', 'When that button is tapped, go to step', 'step']],
  messenger: [['text', 'Message (merge fields allowed)', 'textarea']],
  instagram_dm: [['text', 'Message (merge fields allowed)', 'textarea']],
  facebook_interactive_messenger: [['text', 'Message (merge fields allowed)', 'textarea'], ['buttons', 'Buttons, one per line: Label | button id | go-to step (the id and step are optional)', 'textarea'], ['timeout_amount', 'Give up waiting for a tap after', 'number'], ['timeout_unit', 'Timeout unit', 'select:hours|minutes|days'], ['timeout_to', 'If nobody taps, go to step (empty = carry on)', 'step']],
  instagram_interactive_messenger: [['text', 'Message (merge fields allowed)', 'textarea'], ['buttons', 'Buttons, one per line: Label | button id | go-to step (the id and step are optional)', 'textarea'], ['timeout_amount', 'Give up waiting for a tap after', 'number'], ['timeout_unit', 'Timeout unit', 'select:hours|minutes|days'], ['timeout_to', 'If nobody taps, go to step (empty = carry on)', 'step']],
  reply_in_comments: [['text', 'Reply (merge fields allowed)', 'textarea']],
});
// Batch R1 D-A3-051: a router rule's third check, offered only while CRM_WORKFLOW_ROUTER_MERGE is on (a stored one is
// kept through validateDefinition either way, and matched only while the flag is on).
const ROUTER_THIRD_KEYS = []; for (let n = 1; n <= 5; n++) ROUTER_THIRD_KEYS.push(`r${n}_field3`, `r${n}_op3`, `r${n}_value3`, `r${n}_join3`);
if (config.crm?.workflowRouterMerge) for (let n = 1; n <= 5; n++) STEP_FIELDS.router.push([`r${n}_field3`, `Rule ${n}: third check (same names as the first check)`, 'text'], [`r${n}_op3`, `Rule ${n}: third check is`, 'select:has|not_has|eq|neq|contains|empty|not_empty|gt|lt'], [`r${n}_value3`, `Rule ${n}: third check value (merge fields allowed)`, 'text'], [`r${n}_join3`, `Rule ${n}: third check joins the second with`, 'select:and|or']);

// Which wait fields apply to which mode (a field absent here applies to every mode). The drawer uses it to hide the rest.
export const WAIT_FIELD_SHOW = {
  amount: ['duration'], unit: ['duration'],
  date_field: ['until_date'], offset_amount: ['until_date'], offset_unit: ['until_date'], offset_dir: ['until_date'], at_time: ['until_date', 'recurring'], if_past: ['until_date'],
  event: ['until_event'], timeout_amount: ['until_reply', 'until_event', 'until_condition', 'until_team_reply'], timeout_unit: ['until_reply', 'until_event', 'until_condition', 'until_team_reply'], timeout_to: ['until_reply', 'until_event', 'until_condition', 'until_team_reply'],
  recur: ['recurring'], weekdays: ['recurring'], month_day: ['recurring'], month: ['recurring'], // W4.3
  field: ['until_condition'], op: ['until_condition'], value: ['until_condition'], // W4.3
  button_id: ['until_event'], button_to: ['until_event'], // Batch R1 GHL-543/544: a Wait for the Social button tap event
};
export { WAIT_MODES, WAIT_MODE_LABELS, WAIT_EVENTS, DATE_SOURCES };

export function catalogue() {
  return { triggers: [...TRIGGERS.values()].filter((t) => t.key !== 'client_portal_file_uploaded' || eOn('workflowPortalUpload')), actions: [...ACTIONS.values()].filter((a) => (a.key !== 'issue_certificate' || issueCertificateOn()) && (a.key !== 'issue_badge' || issueBadgeOn()) && (a.key !== 'notify_member' || notifyMemberOn()) && (a.key !== 'router' || w44.w44On('workflowRouter')) && (a.key !== 'loop' || lf.lfOn('workflowLoop')) && (a.key !== 'associate_records' || eOn('workflowRecordLinks'))) };
}
if (lf.lfOn('workflowLoop')) STEP_FIELDS.loop = lf.loopFields(); // lane F D-A3-050: with the flag off the step is in no model, form or tool JSON (a stored loop keeps its settings through validateDefinition)
STEP_FIELDS.router = w44.routerFields(); // W4.4 D-A3-051: five rules and a default path
export function stepKind(type) {
  if (STRUCTURAL.has(type)) return { status: 'live', label: 'End workflow' };
  if (type === 'issue_certificate' && !issueCertificateOn()) return null; // W4.4 D-A3-056: unknown until its flag is on
  if (type === 'issue_badge' && !issueBadgeOn()) return null; // Batch P D-A4-111: unknown until CRM_MEMBERSHIP_BADGES is on
  if (type === 'notify_member' && !notifyMemberOn()) return null; // Batch P D-A4-147: unknown until CRM_MEMBERS_NOTIFY_ACTION is on
  return ACTIONS.get(type) || null;
}

// ---------- definition validation ----------
// Every step id a step points at. A router counts only its rules that are on (a rule with no field is off, its target is ignored).
const pointerTargets = (s) => (s.type === 'router'
  ? [s.config.else, ...w44.routerRules(s.config).map((r) => r.then)]
  : s.type === 'loop' ? [s.config.body, s.config.done]
  : [s.config.then, s.config.else, s.config.target, s.config.timeout_to]);
const STEP_ID = /^[a-z0-9_-]{1,40}$/;
export function validateDefinition(def, { stopKept = false, routersKept = null, loopsKept = null, teamWaitsKept = null, e13Kept = null, triggersKept = false, wfSettingsKept = false } = {}) { // loopsKept / teamWaitsKept: like routersKept, for the lane F loop step and team-reply wait
  // triggersKept / wfSettingsKept (Batch R1): the stored draft already had extra triggers (D-A3-001) or per-workflow settings (GHL-403)
  // e13Kept: 'all', or { trigger, steps: Set } the stored draft already had (lane E flags off: a NEW portal-upload trigger or associate_records step is refused as on main)
  // routersKept: 'all', or the Set of router step ids the stored draft already had // stopKept: the stored definition already had stop_on_response (see stopValueKept)
  if (typeof def === 'string') { try { def = JSON.parse(def || '{}'); } catch { fail(400, 'Workflow definition must be valid JSON'); } }
  if (!def || typeof def !== 'object') fail(400, 'Workflow definition is invalid');
  const trigger = def.trigger || {};
  const t = TRIGGERS.get(trigger.type);
  if (trigger.type && (!t || t.status !== 'live')) fail(400, `Trigger ${String(trigger.type).slice(0, 48)} is not available yet`);
  if (trigger.type === 'client_portal_file_uploaded' && !eOn('workflowPortalUpload') && e13Kept !== 'all' && !(e13Kept?.trigger)) fail(400, `Trigger ${String(trigger.type).slice(0, 48)} is not available yet`);
  const filters = {};
  // Batch R1 GHL-407: the smart-list test and a contact-field filter group ride beside the trigger's own filters (kept only while their flag is on, or when the stored draft already had them)
  const r1FilterKeys = (r1On('workflowSmartListConditions') || triggersKept) && trigger.type && trigger.type !== 'scheduler' ? ['smart_list', 'contact_field', 'contact_op', 'contact_value'] : [];
  for (const k of [...(TRIGGER_FILTERS[trigger.type] || []), ...e13FilterKeys(trigger.type), ...(trigger.type && trigger.type !== 'scheduler' ? EVERY_TRIGGER_FILTERS : []), ...r1FilterKeys]) if (trigger.filters?.[k] != null && trigger.filters[k] !== '') filters[k] = String(trigger.filters[k]).slice(0, 80); // W4.1: in-workflow and tag filters work on every contact trigger
  if (filters.calendar_group != null && !/^\s*\d+(\s*\|\s*\d+)*\s*$/.test(filters.calendar_group)) fail(400, 'Calendar group takes group numbers (for example 3 or 3|4), not names'); // lane E D-A3-041
  if (REMINDER_TRIGGERS.includes(trigger.type)) { // the canonical field / when / offset_days (/ repeat), refused with a plain message when mistyped
    try { Object.assign(filters, normalizeReminderFilters(trigger.type, filters)); } catch (e) { fail(400, e.message); }
  }
  if (trigger.type === 'scheduler') { // wave 2 lane 9: a schedule always saves in one canonical shape (defaults: daily at 09:00, interval every 60 minutes)
    try { Object.assign(filters, T.normalizeSchedule(filters.frequency ? (filters.frequency === 'interval' && !filters.every ? { ...filters, every: '60' } : filters) : { frequency: 'daily' })); } catch (e) { fail(400, e.message); }
  }
  let settings;
  try { const tw = T.normalizeWindow(def.settings?.time_window); const s0 = { ...(tw ? { time_window: tw } : {}), ...(stopValueKept(def, stopKept) ? { stop_on_response: true } : {}) }; settings = Object.keys(s0).length ? s0 : undefined; } catch (e) { fail(400, e.message); }
  // Batch R1 GHL-403: this workflow's own time zone and sender identity, and mark-the-conversation-read. Kept while
  // CRM_WORKFLOW_PER_WORKFLOW_SETTINGS is on, or when the stored draft already had them; used only while the flag is on.
  if (r1On('workflowPerWorkflowSettings') || wfSettingsKept) {
    const s1 = { ...(settings || {}) }; const raw = def.settings || {};
    if (raw.time_zone != null && String(raw.time_zone).trim() !== '') { const tz = String(raw.time_zone).trim().slice(0, 60); try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); s1.time_zone = tz; } catch { fail(400, `Time zone ${tz.slice(0, 40)} is not a real time zone`); } }
    if (raw.from_name != null && String(raw.from_name).trim() !== '') s1.from_name = String(raw.from_name).trim().slice(0, 120);
    if (raw.from_email != null && String(raw.from_email).trim() !== '') { const fe = String(raw.from_email).trim().slice(0, 160); if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fe)) fail(400, 'The workflow sender email is not an email address'); s1.from_email = fe; }
    if (raw.from_number != null && String(raw.from_number).trim() !== '') s1.from_number = String(raw.from_number).trim().slice(0, 40);
    if (raw.mark_read === true || raw.mark_read === 'yes' || raw.mark_read === 1) s1.mark_read = true;
    settings = Object.keys(s1).length ? s1 : undefined;
  }
  const steps = Array.isArray(def.steps) ? def.steps : [];
  if (steps.length > MAX_STEPS) fail(400, `Use up to ${MAX_STEPS} steps`);
  const ids = new Set();
  const out = steps.map((s, i) => {
    const id = String(s.id || `s${i + 1}`);
    if (!STEP_ID.test(id) || ids.has(id)) fail(400, 'Each step needs its own short id (letters, digits, - or _)');
    ids.add(id);
    const kind = stepKind(s.type);
    if (!kind) fail(400, `Unknown step type ${String(s.type).slice(0, 48)}`);
    // W4.4 D-A3-051 (review of #483): with CRM_WORKFLOW_ROUTER off a NEW router is refused on save, as before the router existed.
    // One the stored draft already has is kept (the workflow stays editable), and the runner skips it to its default path.
    if (s.type === 'router' && !w44.w44On('workflowRouter') && routersKept !== 'all' && !(routersKept instanceof Set && routersKept.has(id))) fail(400, 'Unknown step type router');
    if (s.type === 'associate_records' && !eOn('workflowRecordLinks') && e13Kept !== 'all' && !(e13Kept?.steps instanceof Set && e13Kept.steps.has(id))) fail(400, 'Unknown step type associate_records');
    // lane F D-A3-050 (review): with CRM_WORKFLOW_LOOP off a NEW loop is refused on save; one the stored draft already has is kept (it runs as a skip to its done path)
    if (s.type === 'loop' && !lf.lfOn('workflowLoop') && loopsKept !== 'all' && !(loopsKept instanceof Set && loopsKept.has(id))) fail(400, 'Unknown step type loop');
    if (kind.status === 'planned') fail(400, `${kind.label} is not available yet`);
    const config = {};
    for (const [k] of STEP_FIELDS[s.type] || (s.type === 'loop' ? lf.loopFields() : [])) if (s.config?.[k] != null && s.config[k] !== '') config[k] = String(s.config[k]).slice(0, 4000);
    // lane F D-A3-051 (review): a stored second check on a router rule is kept when CRM_WORKFLOW_ROUTER_GROUPS is off (it is not offered, and the rule does not match while it is off)
    if (s.type === 'router' && !lf.lfOn('workflowRouterGroups')) for (const [k] of lf.routerGroupFields(1).concat(lf.routerGroupFields(2), lf.routerGroupFields(3), lf.routerGroupFields(4), lf.routerGroupFields(5))) if (s.config?.[k] != null && s.config[k] !== '') config[k] = String(s.config[k]).slice(0, 4000);
    // Batch R1 D-A3-051: a stored third check on a router rule is kept while CRM_WORKFLOW_ROUTER_MERGE is off (it is not offered, and the rule does not match on it while off)
    if (s.type === 'router' && !r1On('workflowRouterMerge')) for (const k of ROUTER_THIRD_KEYS) if (s.config?.[k] != null && s.config[k] !== '') config[k] = String(s.config[k]).slice(0, 4000);
    // Batch R1 D-A3-003: a step's parallel-branch marks ride in its config while CRM_WORKFLOW_PARALLEL_BRANCHES is on
    // (off, they are dropped at save like this batch's other new keys; isBranchStep checks the flag again at run time).
    if (r1On('workflowParallelBranches')) for (const k of ['parallel', 'branch_to', 'default_to']) if (s.config?.[k] != null && s.config[k] !== '') config[k] = String(s.config[k]).slice(0, 4000);
    const step = { id, type: s.type, config };
    // 247 (canvas editor): `next` = the step that follows ('end' finishes); absent = the next step in list order, as before.
    // `disabled` = the step is skipped when the workflow runs; `name` = the label the owner gave it.
    if (s.next != null && s.next !== '') step.next = String(s.next).slice(0, 40);
    if (s.disabled === true || s.disabled === 1 || s.disabled === '1' || s.disabled === 'true') step.disabled = true;
    if (s.name != null && String(s.name).trim() !== '') step.name = String(s.name).trim().slice(0, 80);
    // W4.4 D-A3-007: a team-only note, kept only with its flag (off, the saved definition is exactly as before)
    if (w44.w44On('workflowNotes')) { const note = w44.cleanNote(s.note, w44.NOTE_MAX); if (note) step.note = note; }
    return step;
  });
  for (const s of out) for (const t of pointerTargets(s)) if (t && t !== 'end' && !ids.has(t)) fail(400, `Step ${s.id} points to a missing step ${t}`);
  for (const s of out) if ((s.type === 'router' || s.type === 'loop') && pointerTargets(s).includes(s.id)) fail(400, `Step ${s.id} is a ${s.type} that points to itself`); // would run again and again until the step limit
  for (const s of out) if (s.next && s.next !== 'end' && !ids.has(s.next)) fail(400, `Step ${s.id} points to a missing step ${s.next}`);
  for (const s of out) {
    if (s.type === 'wait' && s.config.mode === 'until_team_reply' && !lf.lfOn('workflowTeamReplyWait') && teamWaitsKept !== 'all' && !(teamWaitsKept instanceof Set && teamWaitsKept.has(s.id))) fail(400, `Wait mode is ${shownModes().join(', ').replace(/, ([^,]*)$/, ' or $1')}`); // lane F D-A3-036 (review)
    if (s.type === 'wait') { const bad = waitShapeError(s.config); if (bad) fail(400, bad.startsWith('Wait mode is ') ? `Wait mode is ${shownModes().join(', ').replace(/, ([^,]*)$/, ' or $1')}` : bad); if (s.config.timeout_to && !['until_reply', 'until_event', 'until_team_reply'].includes(waitMode(s.config))) fail(400, 'Only a wait for a reply or an event has a timeout path'); }
    if (s.type === 'go_to' && !s.config.target) fail(400, 'Go to needs a target step');
  }
  const wfNote = w44.w44On('workflowNotes') ? w44.cleanNote(def.notes, w44.WF_NOTE_MAX) : '';
  const stickies = w44.w44On('workflowStickyNotes') ? w44.cleanStickies(def.stickies) : [];
  // Batch R1 D-A3-006: a sticky's place on the free canvas rides with the note while CRM_WORKFLOW_FREE_CANVAS is on.
  let stickyOut = stickies;
  if (stickies.length && r1On('workflowFreeCanvas')) { const rawById = new Map((Array.isArray(def.stickies) ? def.stickies : []).map((x) => [String(x?.id || ''), x])); stickyOut = stickies.map((s) => { const p = cleanPosition(rawById.get(s.id)); return p ? { ...s, x: p.x, y: p.y } : s; }); }
  // Batch R1 D-A3-001/002: the extra triggers (the primary stays on trigger, exactly as before).
  const triggers = cleanTriggers(def, ids, { kept: triggersKept === 'all' || triggersKept === true });
  return { trigger: { type: trigger.type || '', filters }, steps: out, ...(settings ? { settings } : {}), ...(wfNote ? { notes: wfNote } : {}), ...(stickyOut.length ? { stickies: stickyOut } : {}), ...(triggers.length ? { triggers } : {}) };
}
// BUG-029: publishing checks every step's config, so an empty tag, body or target never goes live and quietly falls
// back to a default. Drafts may stay incomplete; only publish refuses. Returns [] or one message per problem.
const REQUIRED = {
  add_contact_tag: ['tag'], remove_contact_tag: ['tag'], add_note: ['body'], add_task: ['title'],
  update_contact_field: ['field'], assign_to_user: ['user_id'], internal_notification: ['message'],
  update_custom_value: ['key'], update_appointment_status: ['status'], create_update_opportunity: ['stage_id'],
  draft_sms: ['body'], draft_email: ['subject', 'body'], add_to_workflow: ['workflow_id'],
  if_else: ['field', 'op'], create_job_task: ['title'], change_job_status: ['status'], add_job_note: ['body'],
  ...(lf.lfOn('workflowLoop') ? { loop: ['body', 'done'] } : {}),
  manual_action: ['kind', 'assignee_id'], // r13-crm: a queue item needs a kind and the person who does it
};
// ---- GHL parity lane 12 (297): affiliate triggers and steps. Catalog entries are live in data/workflow-catalog.json; the events are
// raised and the steps run by src/crm/affiliates.js (emitEvent inside the change that makes the affiliate, enrollment, lead or commission). ----
Object.assign(TRIGGER_FILTERS, { new_affiliate_sales: ['campaign_id', 'status'], affiliate_enrolled_in_campaign: ['campaign_id'], lead_created: ['campaign_id'] });
Object.assign(STEP_FIELDS, {
  add_to_affiliate_manager: [['campaign_id', 'Affiliate campaign id (empty = just make them an affiliate)', 'text']],
  update_affiliate: [['status', 'Status (empty = unchanged)', 'select:|pending|active|blocked'], ['payout_note', 'Payout note (empty = unchanged)', 'text']],
  add_remove_from_affiliate_campaign: [['campaign_id', 'Affiliate campaign id', 'text'], ['mode', 'Do', 'select:add|remove']],
});
Object.assign(REQUIRED, { add_remove_from_affiliate_campaign: ['campaign_id'] });
// ---- end lane 12 ----
Object.assign(REQUIRED, AI_REQUIRED); // GHL wave 2 lane 14
Object.assign(REQUIRED, JOB_STEP_REQUIRED); // Roofr lane J
Object.assign(REQUIRED, RECORD_STEP_REQUIRED); // W1.6
Object.assign(REQUIRED, W41_STEP_REQUIRED); // W4.1
Object.assign(REQUIRED, E13_STEP_REQUIRED); // lane E
Object.assign(REQUIRED, W42_STEP_REQUIRED); // W4.2
REQUIRED[APP_STEP] = APP_STEP_REQUIRED; // Batch R4
Object.assign(REQUIRED, { set_event_start: ['at'] }); // W4.3
Object.assign(REQUIRED, { messenger: ['text'], instagram_dm: ['text'], facebook_interactive_messenger: ['text'], instagram_interactive_messenger: ['text'], reply_in_comments: ['text'] }); // Batch R1 GHL-536/537/543/544/545
Object.assign(STEP_FIELDS, PHONE_STEP_FIELDS); Object.assign(REQUIRED, PHONE_REQUIRED); // lane 16
const NUMERIC = new Set(['due_in_days', 'amount_cents', 'stage_id', 'user_id', 'assignee_id', 'workflow_id', 'endpoint_id', 'due_in_minutes']);
Object.assign(REQUIRED, EXTRA_REQUIRED); for (const k of EXTRA_NUMERIC) NUMERIC.add(k); // wave 2 lane 9
// GHL wave 2 lane 10: course, community and certificate triggers and actions go live (src/memberships/workflow.js).
activateCatalog(TRIGGERS, ACTIONS); Object.assign(TRIGGER_FILTERS, MEMBERSHIP_FILTERS); Object.assign(STEP_FIELDS, MEMBERSHIP_FIELDS); Object.assign(REQUIRED, MEMBERSHIP_REQUIRED);
for (const k of Object.keys(MEMBERSHIP_FIELDS)) NUMERIC.add(MEMBERSHIP_FIELDS[k][0][0]);
extendFilters(TRIGGER_FILTERS); extendAll(TRIGGER_FILTERS, ['email_events', 'call_details']); // W4.1: in-workflow / tag filters listed on the triggers D-A3-043 names; any other contact trigger accepts them too (validateDefinition)
export function stepConfigErrors(def) {
  const errors = [];
  (def.steps || []).forEach((s, i) => {
    if (s.disabled) return; // a turned-off step never runs, so an unfinished one does not block publishing
    const fields = STEP_FIELDS[s.type] || [];
    const label = (k) => (fields.find(f => f[0] === k) || [k, k])[1].replace(/\s*\(.*\)$/, '');
    const name = `Step ${i + 1} (${stepKind(s.type)?.label || s.type})`;
    const cfg = s.config || {};
    const blank = (k) => cfg[k] == null || String(cfg[k]).trim() === '';
    for (const k of REQUIRED[s.type] || []) if (blank(k) && !(s.type === 'draft_email' && !blank('template_id')) && !((s.type === 'draft_email' || s.type === 'draft_sms') && !blank('snippet_id'))) errors.push(`${name}: ${label(k)} is empty`);
    if (s.type === 'assign_to_user' && cfg.mode === 'round_robin') { const i = errors.findIndex((e) => e === `${name}: User (fixed) is empty` || e === `${name}: User is empty`); if (i >= 0) errors.splice(i, 1); if (blank('user_ids')) errors.push(`${name}: Rotation is empty`); } // W4.2
    if (s.type === 'wait') for (const m of waitIncomplete(cfg)) errors.push(`${name}: ${m}`); // 247
    for (const [k, , kind] of fields) {
      if (blank(k)) continue;
      if ((kind === 'number' || NUMERIC.has(k)) && !/^\d+$/.test(String(cfg[k]).trim())) errors.push(`${name}: ${label(k)} must be a whole number`);
      if (kind.startsWith('select:') && !kind.slice(7).split('|').includes(String(cfg[k]))) errors.push(`${name}: ${label(k)} must be one of ${kind.slice(7).split('|').filter(Boolean).join(', ')}`);
    }
    if (s.type === 'if_else' && ['eq', 'neq', 'contains', 'gt', 'lt'].includes(cfg.op) && blank('value')) errors.push(`${name}: Value is empty`);
    if (s.type === 'loop') { const e = lf.loopIncomplete(cfg); if (e) errors.push(`${name}: ${e.replace(/^Loop: /, '')}`); }
    if (s.type === 'router' && w44.w44On('workflowRouter')) { // W4.4 D-A3-051
      const rules = w44.routerRules(cfg);
      if (!rules.length) errors.push(`${name}: add at least one rule`);
      for (const r of rules) if (w44.ROUTER_VALUE_OPS.includes(r.op) && !r.value.trim()) errors.push(`${name}: Rule ${r.n} value is empty`);
      for (const r of rules) { const two = lf.routerSecond(cfg, r.n); if (two && w44.ROUTER_VALUE_OPS.includes(two.op) && !two.value.trim()) errors.push(`${name}: Rule ${r.n} second check value is empty`); }
    }
    if (s.type === 'manual_action' && !blank('due_in_minutes') && Number(cfg.due_in_minutes) > 525600) errors.push(`${name}: Due in must be at most 525600 minutes (one year)`); // r13-crm
    if (EXTRA_TYPES.has(s.type)) errors.push(...extraConfigErrors(s, name)); // wave 2 lane 9
    if (s.type === APP_STEP) errors.push(...appStepConfigErrors(cfg, name)); // Batch R4
    // W4.3: the shape of the new options, checked at publish. Merge fields are filled in only when the step runs, so a
    // merge field in the URL is judged as text here and checked again at the send.
    if (s.type === 'webhook_custom_webhook' && !blank('url')) { const e = customShapeError(cfg); if (e) errors.push(`${name}: ${e}`); }
    if (s.type === 'webhook_custom_webhook' && cfg.own_url_pending === 'yes') errors.push(`${name}: needs an owner or admin to set up its URL and request; then clear "Needs owner setup"`);
    if (s.type === 'webhook_custom_webhook' && cfg.headers_pending === 'yes') errors.push(`${name}: Custom headers and query were removed when this workflow was exported; an owner or admin must type them again, then clear "Headers removed on export"`);
    if (s.type === 'draft_email') for (const [k, label2] of [['cc', 'Cc'], ['bcc', 'Bcc']]) { if (/\{\{/.test(String(cfg[k] || ''))) errors.push(`${name}: ${label2} takes no merge fields`); else if (!blank(k)) { const r = parseAddressList(cfg[k], { label: label2 }); if (r.error) errors.push(`${name}: ${r.error}`); } }
    if (s.type === 'draft_sms' && !blank('media')) { if (/\{\{/.test(String(cfg.media))) errors.push(`${name}: Attachment URLs take no merge fields`); else { const r = parseMediaUrls(cfg.media); if (r.error) errors.push(`${name}: ${r.error}`); } }
  });
  return errors;
}
const parseDef = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : v || {});
const emptyDef = () => ({ trigger: { type: '', filters: {} }, steps: [] });

// ---------- workflows (owner/admin manage) ----------
// need: 'view' | 'edit' decides which folder right is checked (writes default to edit). A trashed workflow is not found unless
// `trashed` is set (restore, delete forever).
export async function ownedWorkflow(db, scope, id, lock = false, { need = lock ? 'edit' : 'view', trashed = false } = {}) {
  const w = await db.get(`SELECT * FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Workflow'), scope.workspaceId, scope.projectId]);
  if (!w || (w.deleted_at && !trashed)) fail(404, 'Workflow not found');
  await folderGate(db, scope, w.folder, need);
  return w;
}
export async function listWorkflows(scope, { trashed = false } = {}) {
  const hidden = await hiddenFolders(scope);
  const rows = await q(`SELECT w.id, w.name, w.folder, w.status, w.trigger_type, w.updated_at, w.published_version_id, w.external_source, w.external_status, w.subject, w.deleted_at, w.autosaved_at,
      (SELECT COUNT(*) FROM crm_workflow_runs r WHERE r.workflow_id=w.id) AS enrolled,
      (SELECT COUNT(*) FROM crm_workflow_runs r WHERE r.workflow_id=w.id AND r.status IN ('active','waiting')) AS active,
      (SELECT COUNT(*) FROM crm_workflow_runs r WHERE r.workflow_id=w.id AND r.status='failed') AS failed
    FROM crm_workflows w WHERE w.workspace_id=? AND w.project_id=? AND w.deleted_at IS ${trashed ? 'NOT ' : ''}NULL ORDER BY w.folder, w.name LIMIT 500`, [scope.workspaceId, scope.projectId]);
  const list = hidden.length ? rows.filter((w) => !hidden.includes(foldKey(w.folder))) : rows;
  // Batch R1 GHL-401: each workflow's message counts for the last 30 days ride the list while the flag is on.
  if (r1On('workflowMessageStats') && !trashed) for (const w of list) w.message_stats = await workflowMessageStats(reader, scope, w.id);
  return list;
}
// Roofr lane J: the header of the list: how many automations exist and how many are turned on (published).
export function workflowSummary(list) {
  const enabled = list.filter((w) => w.status === 'published').length;
  return { total: list.length, enabled, disabled: list.length - enabled };
}
export async function readWorkflow(scope, id, { forWrite = false } = {}) {
  const w = await ownedWorkflow(reader, scope, id);
  const versions = await q('SELECT id, version, published_by, created_at FROM crm_workflow_versions WHERE workflow_id=? AND workspace_id=? ORDER BY version DESC LIMIT 50', [w.id, scope.workspaceId]);
  const draft = parseDef(w.draft_definition);
  // W4.3: header values for owner and admin only (the raw column is masked the same way)
  // forWrite is internal: a read-modify-write must keep the real header values, so it is never masked.
  return scope.customUrl || forWrite ? { ...w, draft, versions } : { ...w, draft_definition: JSON.stringify(maskOwnRequest(draft)), draft: maskOwnRequest(draft), versions };
}
export async function createWorkflow(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Workflow name' });
  const folder = str(input.folder, { max: 80, label: 'Folder' });
  const def = validateDefinition(input.definition ? input.definition : { trigger: { type: input.trigger_type || '' }, steps: [] });
  assertCustomUrlSaves(scope, def, []);
  return tx(async (db) => {
    await folderGate(db, scope, folder, 'edit');
    const r = await db.run('INSERT INTO crm_workflows (workspace_id, project_id, name, folder, draft_definition, subject, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, folder, JSON.stringify(def), COMPANY_TRIGGERS.includes(def.trigger.type) ? 'company' : 'contact', scope.userId ?? null]);
    await activity(db, scope, 'workflow.created', r.insertId, name);
    return { id: r.insertId };
  });
}
// 106: "Start from a recipe" creates a DRAFT copy (never published); the owner reviews, edits and publishes it.
export async function createFromRecipe(scope, input) {
  const r = recipesFor().find((x) => x.key === String(input.recipe || ''));
  if (!r) fail(404, 'Recipe not found');
  return createWorkflow(scope, { name: input.name || r.name, folder: 'Recipes', definition: r.definition });
}
// Draft edits never touch the published version or running enrollments. Revision guards concurrent editors.
// W4.3 GHL-548: a webhook step that POSTs to its own URL is saved by an owner or admin only. A step whose URL and request are
// unchanged from the saved draft stays as it is for anyone who can edit the workflow. scope.customUrl is set by the caller from the
// signed-in person's role; an API key never has it.
const hasOwnUrl = (s) => s.type === 'webhook_custom_webhook' && String(s.config?.url || '').trim() !== '';
// Every path that writes a definition (save, create, apply a snapshot, import a snapshot) runs this. `before` is the steps already
// saved (empty for a new workflow); a step whose config is unchanged from `before` stays as it is for anyone who can edit.
export function assertCustomUrlSaves(scope, def, before = []) {
  const prior = new Map((before || []).map((s) => [s.id, JSON.stringify(s.config || {})]));
  for (const s of def.steps || []) {
    if (!hasOwnUrl(s) || prior.get(s.id) === JSON.stringify(s.config || {})) continue;
    if (!scope.customUrl) fail(403, 'Only an owner or admin can save a webhook step with its own URL');
  }
}
// The header values and query values of a custom webhook step are shown to owners and admins only; everyone else sees the names.
const maskLines = (text, sep) => String(text).split(/\r?\n/).filter((l) => l.trim()).map((l) => (l.indexOf(sep) > 0 ? `${l.slice(0, l.indexOf(sep)).trim()}${sep === ':' ? ': ' : sep}••••` : '••••')).join('\n');
// Own-request fields of a webhook step: the URL shows only its host, headers and query keep their names, and the body is hidden.
// Host (and port) only: never a user:password@ part, even though checkUrl refuses one at save.
const maskUrlHost = (u) => { try { const x = new URL(String(u).trim()); return x.protocol === 'https:' ? `https://${x.host}/••••` : '••••'; } catch { return '••••'; } };
export function maskOwnRequest(def) {
  return { ...def, steps: (def?.steps || []).map((s) => {
    if (s.type !== 'webhook_custom_webhook' || !s.config) return s;
    const c = { ...s.config };
    if (String(c.url || '').trim()) c.url = maskUrlHost(c.url);
    if (c.headers) c.headers = maskLines(c.headers, ':');
    if (c.query) c.query = maskLines(c.query, '=');
    if (String(c.body || '').trim()) c.body = '••••';
    return { ...s, config: c };
  }) };
}
// Read-modify-write for a non-admin: a masked field that comes back in a save keeps the stored value (never the dots).
function restoreMasked(scope, def, before) {
  if (scope.customUrl) return def;
  const prior = new Map((before || []).map((s) => [s.id, s.config || {}]));
  for (const s of def.steps || []) {
    if (s.type !== 'webhook_custom_webhook' || !s.config) continue;
    for (const k of ['url', 'body', 'headers', 'query']) if (String(s.config[k] ?? '').includes('••••')) s.config[k] = prior.get(s.id)?.[k] ?? '';
  }
  return def;
}
// AI builds never see the real own-request values, so a built definition gets the stored ones back for every own-request step that still exists.
export function restoreOwnRequest(def, currentSteps) {
  const prior = new Map((currentSteps || []).map((s) => [s.id, s.config || {}]));
  return { ...def, steps: (def.steps || []).map((s) => {
    if (s.type !== 'webhook_custom_webhook' || !prior.has(s.id)) return s;
    const p = prior.get(s.id);
    return { ...s, config: { ...s.config, url: p.url || '', method: p.method || '', headers: p.headers || '', query: p.query || '', body: p.body || '' } };
  }) };
}
// Publishing: an own-URL webhook step that is new or differs from the published version needs an owner or admin session.
// `publishedSteps` is the published version's steps (null when nothing is published yet).
const requestSig = (c) => JSON.stringify({ url: c?.url || '', method: c?.method || '', headers: c?.headers || '', query: c?.query || '', body: c?.body || '' });
export function assertCustomUrlPublish(scope, def, publishedSteps) {
  const prior = new Map((publishedSteps || []).map((s) => [s.id, s]));
  for (const s of def.steps || []) {
    if (!hasOwnUrl(s)) continue;
    const p0 = prior.get(s.id);
    if (p0 && requestSig(p0.config) === requestSig(s.config)) continue;
    if (!scope.customUrl) fail(403, 'Only an owner or admin can publish a webhook step with its own URL, or publish a change to one. Ask the owner to publish it.');
  }
}
export async function saveDraft(scope, input) {
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    if (input.revision != null && Number(input.revision) !== w.revision) fail(409, 'This workflow changed. Refresh before saving.');
    const stored = parseDef(w.draft_definition);
    // W4.4: with the notes flag off the notes already stored stay as they are; the course of an Issue Certificate step is checked
    let def = restoreMasked(scope, validateDefinition(lf.lfOn('workflowLoop') ? input.definition : lf.carryLoopConfig(input.definition, stored), { stopKept: stored.settings?.stop_on_response === true, routersKept: new Set((stored.steps || []).filter((x) => x?.type === 'router').map((x) => String(x.id))), loopsKept: new Set((stored.steps || []).filter((x) => x?.type === 'loop').map((x) => String(x.id))), teamWaitsKept: new Set((stored.steps || []).filter((x) => x?.type === 'wait' && x.config?.mode === 'until_team_reply').map((x) => String(x.id))), e13Kept: { trigger: stored.trigger?.type === 'client_portal_file_uploaded', steps: new Set((stored.steps || []).filter((x) => x?.type === 'associate_records').map((x) => String(x.id))) }, triggersKept: Array.isArray(stored.triggers) && stored.triggers.length > 0, wfSettingsKept: !!(stored.settings && (stored.settings.time_zone || stored.settings.from_email || stored.settings.from_name || stored.settings.from_number || stored.settings.mark_read)) }), stored.steps);
    if (!w44.w44On('workflowNotes')) def = w44.carryNotes(def, stored);
    if (!w44.w44On('workflowStickyNotes')) def = w44.carryStickies(def, stored);
    if (!lf.lfOn('workflowRouterGroups')) def = lf.carryRouterSecond(def, stored); // lane F: a stored second check survives a save made while the flag is off
    const badCourse = await issueCertificateProblems(db, scope, def);
    if (badCourse.length) fail(400, badCourse.join('; '));
    assertCustomUrlSaves(scope, def, stored.steps);
    const name = input.name !== undefined ? str(input.name, { max: 120, min: 1, label: 'Workflow name' }) : w.name;
    const folder = input.folder !== undefined ? str(input.folder, { max: 80, label: 'Folder' }) : w.folder;
    if (folder !== w.folder) await folderGate(db, scope, folder, 'edit');
    const reentry = input.allow_reentry === undefined ? w.allow_reentry : (['1', 'true', 'on', true, 1].includes(input.allow_reentry) ? 1 : 0);
    await db.run('UPDATE crm_workflows SET name=?, folder=?, draft_definition=?, allow_reentry=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [name, folder, JSON.stringify(def), reentry, w.id]);
    return { id: w.id, revision: w.revision + 1 };
  });
}
export async function editDraft(scope, input, mutate) {
  const w = await readWorkflow(scope, input.workflow_id, { forWrite: true });
  const def = mutate(structuredClone(w.draft));
  return saveDraft(scope, { workflow_id: w.id, revision: input.revision ?? w.revision, definition: def });
}
export async function publish(scope, input) {
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    const def = validateDefinition(w.draft_definition, { stopKept: parseDef(w.draft_definition).settings?.stop_on_response === true, routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all', e13Kept: 'all', triggersKept: 'all', wfSettingsKept: true });
    const pubRow = w.published_version_id ? await db.get('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=? AND project_id=?', [w.published_version_id, scope.workspaceId, scope.projectId]) : null;
    assertCustomUrlPublish(scope, def, pubRow ? parseDef(pubRow.definition).steps : null); // W4.3 review: publish is an owner or admin act for own-URL steps
    if (!def.trigger.type) fail(400, 'Choose a trigger before publishing');
    if (!def.steps.length) fail(400, 'Add at least one step before publishing');
    if (def.trigger.type === 'custom_date_reminder' && !def.trigger.filters.field) fail(400, 'Custom Date Reminder needs the date field to watch');
    const problems = stepConfigErrors(def); // BUG-029
    problems.push(...await issueCertificateProblems(db, scope, def)); // W4.4 D-A3-056: the course is this project's
    problems.push(...await extraPublishProblems(db, scope, def)); // wave 2 lane 9: calendars, app actions and copy targets must be this workspace's
    if (COMPANY_TRIGGERS.includes(def.trigger.type) && !Number((await db.get('SELECT company_workflows FROM crm_workflow_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.company_workflows)) problems.push('Company workflows are off. Turn them on in Workflow settings first');
    if (def.trigger.type === 'scheduler') { try { T.normalizeSchedule(def.trigger.filters); } catch (e) { problems.push(e.message); } }
    // r13-crm: a Manual action's assignee must be a member of this workspace (a queue item nobody can see is lost).
    for (const [i, s] of def.steps.entries()) {
      if (s.type === 'manual_action' && /^\d+$/.test(String(s.config.assignee_id || '')) && !(await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(s.config.assignee_id), scope.workspaceId]))) problems.push(`Step ${i + 1} (Manual Action): the assignee is not a member of this workspace`);
    }
    // First-job review recipe: a review or referral ask with no link set would skip for every customer and still tag them,
    // so the link is a publish-time requirement (planRequests refuses the same way).
    const asks = def.steps.filter((s) => s.type === 'send_review_request');
    if (asks.length) {
      const cfgR = await db.get('SELECT review_url, referral_url FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
      if (asks.some((s) => (s.config.kind || 'review') === 'review') && !cfgR?.review_url) problems.push('Send Review Request: add your review link in Reviews › Settings first');
      if (asks.some((s) => s.config.kind === 'referral') && !cfgR?.referral_url) problems.push('Send Review Request: add your referral link in Reviews › Settings first');
    }
    if (problems.length) fail(400, `Fix ${problems.length === 1 ? 'this step' : 'these steps'} before publishing: ${problems.join('; ')}`);
    const n = Number((await db.get('SELECT COALESCE(MAX(version),0)+1 AS n FROM crm_workflow_versions WHERE workflow_id=?', [w.id])).n);
    const v = await db.run('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition, published_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, w.id, n, JSON.stringify(def), scope.userId ?? null]);
    await db.run("UPDATE crm_workflows SET status='published', published_version_id=?, trigger_type=?, subject=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [v.insertId, def.trigger.type, COMPANY_TRIGGERS.includes(def.trigger.type) ? 'company' : 'contact', w.id, scope.workspaceId]);
    await syncSchedule(db, scope, w.id, def.trigger.type === 'scheduler' ? def.trigger.filters : null);
    if (r1On('workflowMultiTriggers')) await indexWorkflowTriggers(db, scope, w.id, def); // Batch R1 D-A3-001: dispatch finds this workflow by any of its triggers
    await activity(db, scope, 'workflow.published', w.id, `${w.name} v${n}`);
    return { id: w.id, version: n };
  });
}
// Pausing stops new enrollments; runs already enrolled keep their version and continue.
export async function setStatus(scope, input) {
  const status = ['published', 'paused'].includes(input.status) ? input.status : fail(400, 'Status is published or paused');
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    if (status === 'published' && !w.published_version_id) fail(400, 'Publish a version first');
    await db.run('UPDATE crm_workflows SET status=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [status, w.id]);
    if (w.trigger_type === 'scheduler') await syncSchedule(db, scope, w.id, status === 'published' ? (parseDef((await db.get('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=?', [w.published_version_id, scope.workspaceId]))?.definition).trigger?.filters || {}) : null);
    await activity(db, scope, `workflow.${status}`, w.id, w.name);
    return { id: w.id, status };
  });
}
export async function restoreVersion(scope, input) {
  const w = await readWorkflow(scope, input.workflow_id, { forWrite: true });
  const v = await one('SELECT definition FROM crm_workflow_versions WHERE id=? AND workflow_id=? AND workspace_id=?', [idOf(input.version_id, 'Version'), w.id, scope.workspaceId]);
  if (!v) fail(404, 'Version not found');
  return saveDraft(scope, { workflow_id: w.id, revision: w.revision, definition: v.definition });
}

// ---------- enrollment ----------
// Filters are equality, except `days` (106 time triggers): the event's days must be at least the filter.
// An equality filter may list alternatives with "|" (first-job review recipe: status "Completed|Invoiced|Paid"): the
// event matches when its value equals any one of them. A value without "|" behaves as before.
export function matches(filters, payload) {
  for (const [k, v] of Object.entries(filters || {})) {
    if (v === '') continue;
    if (k === 'inbox_is') { if (!inboxIs(payload?.inbox, v)) return false; continue; } // lane E D-A3-038: any address the mail reached
    { const pf = pureFilter(k, v, payload); if (pf === false) return false; if (pf === true) continue; } // W4.1: yes/no, exact-text and database filters (src/crm/workflow-filters.js)
    if (k === 'days') { if (!(Number(payload?.days) >= Number(v))) return false; continue; }
    if (k === 'hours') { if (!(Number(payload?.hours) >= Number(v))) return false; continue; } // Roofr lane J
    if (k === 'keyword') { const words = String(v).toLowerCase().split('|').map((w) => w.trim()).filter(Boolean); if (words.length && !words.some((w) => String(payload?.keyword ?? '').includes(w))) return false; continue; } // comment triggers: contains any listed word
    if (k === 'within_days') { if (!(payload?.days_left != null && Number(payload.days_left) <= Number(v))) return false; continue; } // realty field RF5: at most
    // Wave 2 lane 9: engagement score fires when it CROSSES the number (was below, now at or above), so a contact who stays above
    // it does not re-enroll on every later point. `x_min` / `x_max` / `x_contains` read the payload field x.
    if (k === 'score_min') { if (!(Number(payload?.score) >= Number(v) && Number(payload?.previous) < Number(v))) return false; continue; }
    if (k === 'score_max') { if (!(Number(payload?.score) <= Number(v) && Number(payload?.previous) > Number(v))) return false; continue; }
    if (k.endsWith('_min')) { if (!(payload?.[k.slice(0, -4)] != null && Number(payload[k.slice(0, -4)]) >= Number(v))) return false; continue; }
    if (k.endsWith('_max')) { if (!(payload?.[k.slice(0, -4)] != null && Number(payload[k.slice(0, -4)]) <= Number(v))) return false; continue; }
    if (k.endsWith('_contains')) { if (!textContains(payload?.[k.slice(0, -9)], v)) return false; continue; } // W4.1: "a|b" = any of them (a value with no | reads as before)
    const have = String(payload?.[k] ?? '');
    if (!String(v).split('|').map((alt) => alt.trim()).filter(Boolean).includes(have)) return false;
  }
  return true;
}
// who: a contact id, or { contactId, jobId } (104: a job may enroll with no contact). Re-entry is judged per contact
// when there is one, else per job. The run carries job_id in its row and its context.
async function enrollTx(db, scope, w, version, who, eventKey, triggerType, context, startStep = '') {
  const def = parseDef(version.definition);
  const ids = who && typeof who === 'object' ? who : { contactId: who };
  const contactId = ids.contactId ?? null; const jobId = ids.jobId ?? null; const companyId = ids.companyId ?? null; const recordId = ids.recordId ?? null;
  const system = ids.system === true; // the Scheduler trigger: a run with no contact, job or company
  if (contactId == null && jobId == null && companyId == null && recordId == null && !system) return null;
  if (await pausedFor(db, scope, w.id)) return null; // W4.6 D-A3-017: a date pause enrolls nobody (flag off: no query)
  if (!w.allow_reentry && !system) {
    const perJob = jobId != null && JOB_SCOPED_TRIGGERS.has(triggerType); // Roofr lane J: "Only once per job"
    const dup = recordId != null && RECORD_SCOPED.has(triggerType) ? await db.get('SELECT 1 AS x FROM crm_workflow_runs WHERE workflow_id=? AND record_id=? AND workspace_id=? LIMIT 1', [w.id, recordId, scope.workspaceId])
      : perJob ? await db.get('SELECT 1 AS x FROM crm_workflow_runs WHERE workflow_id=? AND job_id=? AND workspace_id=? LIMIT 1', [w.id, jobId, scope.workspaceId])
      : contactId != null
      ? await db.get('SELECT 1 AS x FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=? LIMIT 1', [w.id, contactId])
      : jobId != null ? await db.get('SELECT 1 AS x FROM crm_workflow_runs WHERE workflow_id=? AND job_id=? LIMIT 1', [w.id, jobId])
        : await db.get('SELECT 1 AS x FROM crm_workflow_runs WHERE workflow_id=? AND company_id=? AND workspace_id=? LIMIT 1', [w.id, companyId, scope.workspaceId]);
    if (dup) return null;
  }
  const ctx = { ...(context || {}) };
  if (jobId != null) ctx.job_id = jobId;
  // Batch R1 D-A3-002: an extra trigger may name its own start step; anything else starts at the first step, as before.
  const startAt = startStep && def.steps.some((s) => s.id === startStep) ? startStep : (def.steps[0]?.id || '');
  const r = await db.run(`INSERT IGNORE INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, job_id, company_id, event_key, trigger_type, context, current_step, record_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, w.id, version.id, contactId, jobId, companyId, eventKey, triggerType, JSON.stringify(ctx), startAt, recordId]);
  if (!r.affectedRows) return null;
  const runId = r.insertId;
  db.after(() => enqueue(RUN_JOB, { key: `run:${runId}`, runId }, { workspaceId: scope.workspaceId, dedupe: true }));
  return runId;
}
// Processes new events for one workspace: claim with SKIP LOCKED so two dispatchers never enroll the same event twice.
export async function dispatch(workspaceId, { limit = 200 } = {}) {
  let processed = 0; let enrolled = 0;
  for (;;) {
    const tallies = new Map(); // lane G: trigger tallies, written after commit
    const batch = await tx(async (db) => {
      db.after(() => wg.flushTallies(tallies).catch((e) => console.error('trigger tally failed:', e.message)));
      const events = await db.all("SELECT * FROM crm_workflow_events WHERE workspace_id=? AND status='new' ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED", [workspaceId]);
      for (const e of events) {
        const scope = { workspaceId: e.workspace_id, projectId: e.project_id, userId: null };
        const payload = parseDef(e.payload);
        if (e.contact_id || e.job_id || e.company_id || e.record_id) {
          let flows = await db.all("SELECT w.*, v.id AS vid, v.definition FROM crm_workflows w JOIN crm_workflow_versions v ON v.id=w.published_version_id WHERE w.workspace_id=? AND w.project_id=? AND w.status='published' AND w.deleted_at IS NULL AND w.trigger_type=?", [e.workspace_id, e.project_id, e.event_type]);
          // Batch R1 D-A3-001: workflows whose EXTRA trigger matches this event join the list (the publish-time index,
          // migration 532). Read only while CRM_WORKFLOW_MULTI_TRIGGERS is on; off, dispatch is exactly as before.
          if (r1On('workflowMultiTriggers')) {
            const extra = await db.all(`SELECT w.*, v.id AS vid, v.definition FROM crm_workflow_trigger_index i JOIN crm_workflows w ON w.id=i.workflow_id AND w.workspace_id=i.workspace_id JOIN crm_workflow_versions v ON v.id=w.published_version_id WHERE i.workspace_id=? AND i.project_id=? AND i.trigger_type=? AND w.status='published' AND w.deleted_at IS NULL AND w.trigger_type<>?`, [e.workspace_id, e.project_id, e.event_type, e.event_type]);
            const seen = new Set(flows.map((f) => f.id));
            flows = flows.concat(extra.filter((f) => !seen.has(f.id)));
          }
          // Batch R1 GHL-407: the smart-list test and the contact-field group are judged here, not by matches() (they
          // read the contact, not the payload). They count only while CRM_WORKFLOW_SMARTLIST_CONDITIONS is on; while
          // off the keys are inert and the trigger behaves as it did before they were added.
          const splitR1 = (filters) => { const f = { ...(filters || {}) }; const r1 = {}; for (const k of ['smart_list', 'contact_field', 'contact_op', 'contact_value']) if (f[k] != null && f[k] !== '') { r1[k] = f[k]; delete f[k]; } return { f, r1 }; };
          const r1Pass = async (r1) => {
            if (!r1On('workflowSmartListConditions')) return true;
            if (r1.smart_list) { if (!e.contact_id) return false; const { member } = await contactInSmartList(scope, e.contact_id, r1.smart_list); if (!member) return false; }
            if (r1.contact_field) { const run0 = { contact_id: e.contact_id, job_id: e.job_id ?? null, company_id: e.company_id ?? null, workspace_id: e.workspace_id, project_id: e.project_id, context: JSON.stringify(payload) }; if (!(await condition(db, scope, run0, { field: r1.contact_field, op: r1.contact_op || 'eq', value: r1.contact_value ?? '' }))) return false; }
            return true;
          };
          for (const w of flows) {
            const def = parseDef(w.definition);
            // Batch R1 D-A3-001: the primary trigger's own filters gate only a primary hit. A flow found through the
            // extra-trigger index matched a DIFFERENT trigger of its own; its primary filters must not veto the
            // extra trigger's enrollment below (the extra entry runs its own filter checks there).
            if (def.trigger.type === e.event_type) {
              const pri = splitR1(def.trigger.filters);
              if (!matches(pri.f, payload)) { await wg.tallyTrigger(tallies, scope, w.id, false); continue; } // lane G: attempted, not matched (flag off: nothing written)
              if (!(await dbFilters(db, scope, e, payload, pri.f))) { await wg.tallyTrigger(tallies, scope, w.id, false); continue; } // W4.1: tags, in-workflow, modified by, event type, scenario
              if (!(await r1Pass(pri.r1))) { await wg.tallyTrigger(tallies, scope, w.id, false); continue; } // Batch R1 GHL-407
            }
            if (SELF_GUARD.has(e.event_type) && payload.workflow_id != null && Number(payload.workflow_id) === Number(w.id)) continue; // wave 2: a step's own change never re-enrolls its workflow
            // 106: an inbound hook scoped to one workflow enrolls only that one.
            if (payload.scope_workflow_id && Number(payload.scope_workflow_id) !== Number(w.id)) continue;
            // 106: a time-triggered event names its object, so a workflow enrolls one overdue invoice (or stale stint) once.
            const key = payload.object_key ? `o:${String(payload.object_key).slice(0, 76)}` : `e:${e.id}`;
            // The primary trigger enrolls only when it is this event's type (a flow found through the index still has to pass it by).
            if (def.trigger.type === e.event_type) {
              await wg.tallyTrigger(tallies, scope, w.id, true); // lane G: attempted and matched
              if (await enrollTx(db, scope, w, { id: w.vid, definition: w.definition }, { contactId: e.contact_id, jobId: e.job_id, companyId: e.company_id, recordId: e.record_id }, key, e.event_type, { ...payload, event_id: e.id })) enrolled++;
            }
            // Batch R1 D-A3-001/002: each extra trigger of this workflow that matches enrolls at its own start step.
            // The event key is shared, so one event enrolls a contact into one workflow once, whichever trigger hit.
            if (r1On('workflowMultiTriggers')) {
              for (const entry of triggerEntries(def).slice(1).filter((t) => t.type === e.event_type)) {
                const sp = splitR1(entry.filters);
                if (!matches(sp.f, payload)) continue;
                if (!(await dbFilters(db, scope, e, payload, sp.f))) continue;
                if (!(await r1Pass(sp.r1))) continue;
                if (await enrollTx(db, scope, w, { id: w.vid, definition: w.definition }, { contactId: e.contact_id, jobId: e.job_id, companyId: e.company_id, recordId: e.record_id }, key, e.event_type, { ...payload, event_id: e.id }, entry.start_step || '')) enrolled++;
              }
            }
          }
        }
        await db.run("UPDATE crm_workflow_events SET status='done' WHERE id=?", [e.id]);
      }
      return events.length;
    });
    processed += batch;
    if (batch < 50 || processed >= limit) break;
  }
  return { processed, enrolled };
}
// "Add to workflow" by hand (contact page, bulk action) into any published workflow. Re-entry rules apply.
export async function enrollManual(scope, input) {
  const ids = (Array.isArray(input.contact_ids) ? input.contact_ids : String(input.contact_ids ?? input.contact_id ?? '').split(',')).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!ids.length || ids.length > 1000) fail(400, 'Choose 1-1,000 contacts');
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true, { need: 'view' });
    if (w.status !== 'published' || !w.published_version_id) fail(409, 'Publish this workflow before adding contacts');
    const v = await db.get('SELECT * FROM crm_workflow_versions WHERE id=?', [w.published_version_id]);
    const found = await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (found.length !== new Set(ids).size) fail(404, 'Some contacts were not found');
    let enrolled = 0;
    const stamp = w.allow_reentry ? `:${Date.now()}` : '';
    for (const c of found) if (await enrollTx(db, scope, w, v, c.id, `m:${c.id}:${v.id}${stamp}`, 'manual', { source: input.source || 'manual' })) enrolled++;
    await activity(db, scope, 'workflow.enrolled', w.id, `${enrolled} of ${found.length} contact(s)`);
    return { enrolled, skipped: found.length - enrolled };
  });
}
export async function cancelRun(scope, input) {
  const r = await q("UPDATE crm_workflow_runs SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('active','waiting')", [idOf(input.run_id, 'Enrollment'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Active enrollment not found');
  return { cancelled: true };
}

// Batch R1 GHL-403: mark a conversation read for every active member of the workspace (the per-user read rows the inbox reads).
async function markConversationRead(db, scope, conversationId, messageId) {
  const users = await db.all('SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL LIMIT 200', [scope.workspaceId]);
  for (const u of users) await db.run('INSERT INTO crm_conversation_reads (conversation_id, user_id, workspace_id, project_id, last_read_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE last_read_id=GREATEST(last_read_id, VALUES(last_read_id))', [conversationId, u.id, scope.workspaceId, scope.projectId, messageId]);
}

// The merge a step's text goes through: {{var.name}} and {{trigger.x}} first (sealed), then the contact and
// custom-value fields, then the job tokens. Shared by executeStep and the Batch R1 'Send test to me' render.
function makeMergeText(db, scope, run, c, runCtx) {
  let jobTokens = null; // Roofr lane J: {{job.address}} {{job.owner}} {{customer.full_name}} ... read once per step
  return async (text) => {
    // W1.5 D-A1-124: trigger, contact, company and job values stay sealed until the last pass, so none of them is read as a token; the
    // trigger's appointment (if any) fills {{appointment.*}}.
    const vault = newVault();
    let t = T.applyVars(vault.strip(text), runCtx, (v) => vault.seal(v));
    const hasJobTokens = /\{\{\s*(job|customer)\./i.test(t);
    if (hasJobTokens) jobTokens ||= await jobVars(db, scope, await jobOf(db, run, { forMessage: true }), c?.name || '');
    if (c) {
      const opts = { appointmentId: Number(runCtx.appointment_id) || null, vault };
      if (hasJobTokens) opts.jobFields = jobFields(jobTokens);
      t = (await renderMergeFieldsSealed(scope, t, c.id, opts)).text;
    }
    if (hasJobTokens) t = fillJobTokens(t, Object.fromEntries(Object.entries(jobTokens).map(([k, v]) => [k, vault.seal(v)])));
    return vault.unseal(t);
  };
}

// ---------- step execution ----------
const flagOn = (flag) => {
  const map = { CRM_SEND_ENABLED: config.crm?.sendEnabled, CRM_SVIX_ENABLED: config.crm?.svixEnabled, CRM_TWILIO_ENABLED: config.crm?.twilioEnabled, CRM_STRIPE_ENABLED: config.crm?.stripeEnabled };
  return !!map[flag];
};
// The contact a run acts on: its own, else (104) the customer of the job it was enrolled for.
async function contactOf(db, run) {
  if (run.contact_id != null) return db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [run.contact_id, run.workspace_id]);
  if (run.job_id != null) return db.get('SELECT c.* FROM field_jobs j JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=?', [run.job_id, run.workspace_id]);
  // Wave 2 lane 9: a company-based run acts through the company's first live contact (steps that only need the company do not need one).
  if (run.company_id != null) return db.get('SELECT * FROM crm_contacts WHERE company_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1', [run.company_id, run.workspace_id, run.project_id]);
  return null;
}
// 106: the job a run acts on: its own (enrolled for a job), the trigger's job_id, else the contact's newest live job.
export const JOB_FIELDS = ['status', 'type', 'price_cents', 'lead_source', 'sales_rep', 'days_in_status'];
async function jobOf(db, run, { forMessage = false } = {}) {
  const ctx = parseDef(run.context);
  const id = run.job_id ?? ctx.job_id ?? null;
  if (id != null) return db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [id, run.workspace_id, run.project_id]);
  if (run.contact_id == null) return null;
  // Contact-only messages follow the review template's completed-job preference.
  // Leave the target of update steps unchanged.
  if (forMessage) return db.get(`SELECT * FROM field_jobs WHERE contact_id=? AND workspace_id=? AND project_id=?
    AND deleted_at IS NULL AND archived_at IS NULL AND merged_into_id IS NULL
    ORDER BY (date_completed IS NULL), date_completed DESC, id DESC LIMIT 1`, [run.contact_id, run.workspace_id, run.project_id]);
  return db.get('SELECT * FROM field_jobs WHERE contact_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND merged_into_id IS NULL ORDER BY id DESC LIMIT 1', [run.contact_id, run.workspace_id, run.project_id]);
}
export const jobMerge = (text, j) => String(text).replace(/\{\{\s*job\.(code|status|type)\s*\}\}/g, (m, k) => String((k === 'code' ? j.job_code : j[k]) ?? ''));
async function condition(db, scope, run, cfg) {
  const field = String(cfg.field || ''); const op = cfg.op || 'eq'; const want = String(cfg.value ?? '');
  const c = await contactOf(db, run);
  let have;
  if (field === 'tag') {
    const tags = (await db.all('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [c?.id ?? run.contact_id, run.workspace_id])).map((r) => r.tag);
    const v = want.trim().toLowerCase();
    if (op === 'has' || op === 'eq' || op === 'contains') return tags.includes(v);
    if (op === 'not_has' || op === 'neq') return !tags.includes(v);
    if (op === 'empty') return !tags.length;
    return tags.length > 0;
  }
  if (['email', 'phone', 'company', 'source', 'name'].includes(field)) have = c?.[field] ?? '';
  else if (field.startsWith('custom.')) {
    const row = await db.get("SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE f.project_id=? AND f.object_type='contact' AND f.field_key=? AND v.record_id=?", [run.project_id, field.slice(7), c?.id ?? run.contact_id]);
    have = row?.value_text ?? '';
  } else if (field === 'deal.status' || field === 'deal.stage_id') {
    const ctx = parseDef(run.context);
    const deal = ctx.opportunity_id ? await db.get('SELECT * FROM crm_opportunities WHERE id=? AND workspace_id=?', [ctx.opportunity_id, run.workspace_id])
      : await db.get('SELECT * FROM crm_opportunities WHERE contact_id=? AND workspace_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 1', [run.contact_id, run.workspace_id]);
    have = deal ? String(field === 'deal.status' ? deal.status : deal.stage_id) : '';
  } else if (field === 'doc.status') {
    // 106: the trigger's estimate or invoice, as it is now (e.g. still "sent" three days later = no reply).
    const ctx = parseDef(run.context);
    const d = ctx.document_id ? await db.get('SELECT status FROM crm_documents WHERE id=? AND workspace_id=?', [Number(ctx.document_id) || 0, run.workspace_id]) : null;
    have = d?.status ?? '';
  } else if (field.startsWith('job.') && JOB_FIELDS.includes(field.slice(4))) {
    const j = await jobOf(db, run);
    const k = field.slice(4);
    have = !j ? '' : k === 'days_in_status' ? (daysInStatus(j.status_changed_at) ?? '') : (j[k] ?? '');
  } else if (field.startsWith('var.') || field.startsWith('trigger.')) {
    // Wave 2 lane 9: a formatter / lookup output, or a field of the event that started the run.
    const ctx = parseDef(run.context);
    have = field.startsWith('var.') ? T.pathGet(ctx.vars || {}, field.slice(4)) : T.pathGet(ctx, field.slice(8));
    if (have !== null && typeof have === 'object') have = T.show(have);
  } else if (field === 'smart_list') {
    // Batch R1 D-A3-035: in / not in a smart list — the list's own filters decide (src/crm/workflow-r1.js). Off: never true.
    if (!r1On('workflowSmartListConditions')) return false;
    const { member } = await contactInSmartList(scope, c?.id ?? run.contact_id, want);
    if (op === 'not_has' || op === 'neq' || op === 'empty') return !member;
    return member;
  } else if (field === 'engagement_score') have = c ? c.engagement_score : '';
  else if (field.startsWith('company.')) {
    const co = run.company_id ?? c?.company_id;
    const row = co == null ? null : await db.get('SELECT * FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [co, run.workspace_id, run.project_id]);
    have = row && ['name', 'domain', 'phone', 'address'].includes(field.slice(8)) ? row[field.slice(8)] : '';
  } else return false;
  have = String(have ?? '');
  switch (op) {
    case 'gt': return have !== '' && Number(have) > Number(want);
    case 'lt': return have !== '' && Number(have) < Number(want);
    case 'empty': return !have;
    case 'not_empty': case 'has': return !!have;
    case 'not_has': return !have;
    case 'contains': return have.toLowerCase().includes(want.toLowerCase());
    case 'neq': return have.toLowerCase() !== want.toLowerCase();
    default: return have.toLowerCase() === want.toLowerCase();
  }
}
export function nextInOrder(def, step) {
  if (step.next === 'end') return ''; // 247: the canvas editor names the next step; it wins over list order
  if (step.next && def.steps.some((s) => s.id === step.next)) return step.next;
  const i = def.steps.findIndex((s) => s.id === step.id);
  return def.steps[i + 1]?.id || '';
}
const target = (def, step, t) => (t === 'end' ? '' : t || nextInOrder(def, step));

// 247: the date a Wait-until step counts from, or null. { ms } = an instant, { date } = a calendar date in the workspace zone.
const ymd = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : /^\d{4}-\d{2}-\d{2}/.test(String(v || '')) ? String(v).slice(0, 10) : null);
async function dateBaseOf(db, run, contact, field) {
  const ctx = parseDef(run.context); const W = run.workspace_id;
  if (field === 'var.event_start') { // W4.3 D-A3-054: the event start a Set Event Start step stored in this run
    const ms = ctx.vars?.event_start ? Date.parse(ctx.vars.event_start) : NaN;
    return Number.isFinite(ms) ? { ms } : null;
  }
  if (field === 'appointment.start') {
    const a = ctx.appointment_id ? await db.get("SELECT start_ms FROM crm_appointments WHERE id=? AND workspace_id=? AND status<>'cancelled'", [Number(ctx.appointment_id) || 0, W])
      : await db.get("SELECT start_ms FROM crm_appointments WHERE contact_id=? AND workspace_id=? AND status='confirmed' AND start_ms>? ORDER BY start_ms LIMIT 1", [contact.id, W, Date.now()]);
    return a ? { ms: Number(a.start_ms) } : null;
  }
  if (field === 'document.due_date') {
    const d = ctx.document_id ? await db.get("SELECT due_date FROM crm_documents WHERE id=? AND workspace_id=? AND kind IN ('invoice','estimate')", [Number(ctx.document_id) || 0, W])
      : await db.get("SELECT due_date FROM crm_documents WHERE contact_id=? AND workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial') AND due_date IS NOT NULL ORDER BY id DESC LIMIT 1", [contact.id, W, run.project_id]);
    const date = d ? ymd(d.due_date) : null;
    return date ? { date } : null;
  }
  if (/^custom\.[a-z0-9_]{1,40}$/.test(String(field || ''))) {
    const row = await db.get("SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE f.project_id=? AND f.object_type='contact' AND f.field_type='date' AND f.field_key=? AND v.record_id=?", [run.project_id, field.slice(7), contact.id]);
    const date = row ? ymd(row.value_text) : null;
    return date ? { date } : null;
  }
  return null;
}

// Steps that can run with no contact (a Scheduler run, a company with no people, a step that is about to find or make one).
const NO_CONTACT_OK = new Set([APP_STEP, ...E13_STEP_TYPES, ...JOB_STEP_TYPES, ...RECORD_STEP_TYPES, ...W41_STEP_TYPES, 'add_task', 'wait', 'go_to', 'if_else', 'router', 'loop', 'update_custom_value', 'webhook_custom_webhook', 'set_event_start','text_formatter', 'number_formatter', 'date_time_formatter', 'math_operation', 'array_formatter',
  'goal_event', 'split_a_b', 'drip_mode', 'custom_code', 'custom_code_ai', 'marketplace_action', 'google_sheets', 'create_contact', 'find_contact', 'find_custom_object_record_find_company', 'update_company_or_associated_contact']);
// The steps a workflow time window holds: everything that sends or places a message to the customer.
const isCommStep = (type) => COMM_EXTRA.has(type) || (ACTIONS.get(type)?.category === 'Communication' && !['internal_notification', 'manual_action'].includes(type));

// Runs one step. With dry=true nothing is written (used by "Test workflow"). Returns { outcome, detail, next, waitUntil, vars?, ctx?, setContact?, setCompany? }.
// The steps that message a person, call a number, or call an outside service. A run started by a public event sign-up
// (run context public_signup, set in src/crm/event-pages.js) may not run any of them. Send Email (draft_email), Send SMS
// (draft_sms), Send Review Request, Custom Webhook, and every phone and messaging step.
const PUBLIC_SIGNUP_STEPS = new Set(['draft_email', 'draft_sms', 'send_review_request', 'webhook_custom_webhook']);
export function blockedForPublicSignup(run, step) {
  if (run?.trigger_type !== 'event_registered') return false;
  if (parseDef(run.context)?.public_signup !== true) return false;
  return PUBLIC_SIGNUP_STEPS.has(step.type) || PHONE_STEP_TYPES.has(step.type);
}
export async function executeStep(db, scope, run, step, def, { dry = false } = {}) {
  let cfg = step.config || {};
  const next = nextInOrder(def, step);
  const ok = (detail, extra = {}) => ({ outcome: 'ok', detail, next, ...extra });
  const skip = (detail) => ({ outcome: 'skipped', detail, next }); // W4.3: a step that could not act carries on, with the reason logged
  const kind = stepKind(step.type);
  if (!kind) return { outcome: 'failed', detail: `Unknown step ${step.type}`, next: '' };
  if (step.disabled) return { outcome: 'skipped', detail: `${kind.label}: turned off in the builder, skipped`, next }; // 247
  if (kind.status === 'blocked') {
    // Batch R1: the social steps and the Verify Email / Audit Report steps are promoted in the catalogue at load
    // time from the server env (top of this file). Their executors re-check the batch flag at run time, so a flag
    // that is on NOW must not be stopped by the load-time status (config.crm is the live object every flag suite
    // and the settings write through).
    const r1Live = (step.type === 'verify_email' && r1On('workflowVerifyEmail'))
      || (step.type === 'generate_audit_report' && r1On('workflowAuditReport'))
      || (['messenger', 'instagram_dm', 'facebook_interactive_messenger', 'instagram_interactive_messenger', 'reply_in_comments'].includes(step.type) && r1On('workflowSocialSteps'));
    if (!r1Live) return { outcome: 'blocked', detail: `${kind.label}: not sent, ${kind.flag || 'provider'} is off and no adapter is installed`, next };
  }
  // W8.6 D-A5-106: a run that a public event sign-up started may not message the address the visitor typed, call anyone, or call an
  // outside webhook. The trigger still runs; these steps are logged as blocked and the run goes on.
  if (blockedForPublicSignup(run, step)) return { outcome: 'blocked', detail: `${kind.label}: not sent. This run began with a public event sign-up, and a sign-up never messages the address the visitor typed, calls anyone, or calls an outside webhook.`, next };
  const control = step.type === 'webhook_custom_webhook' ? 'crm_workflow_webhooks'
    : ['custom_code', 'custom_code_ai'].includes(step.type) ? 'crm_workflow_code' : null;
  const paused = control ? await workspaceHold(scope.workspaceId, control, db)
    : Object.hasOwn(MARKETING, step.type) ? await marketingHold(scope.workspaceId, step.type, db) : '';
  if (paused) return { outcome: 'blocked', detail: paused, next };
  // RX-w5-17: an email step on a job run can address the job's contacts by role. It runs once per contact reached, each
  // with that contact's own merge fields, through the same draft or send path as before.
  if (step.type === 'draft_email' && cfg.to_role) {
    // A role was chosen, so the message is for that role and nobody else: an unknown role, or a run that is not about a job, sends nothing
    // (it never falls back to the run's own contact, who is usually the customer).
    if (!EMAIL_ROLES[cfg.to_role]) return skip(`Send to "${String(cfg.to_role).slice(0, 30)}" is not a role; nothing sent`);
    if (run.job_id == null) return skip(`Send to ${EMAIL_ROLES[cfg.to_role].toLowerCase()} needs a run about a job; nothing sent`);
    const ids = recipientsFor(cfg.to_role, await jobPeople(run.workspace_id, run.job_id, db, run.project_id));
    if (!ids.length) return skip(`No ${EMAIL_ROLES[cfg.to_role].toLowerCase()} on this job`);
    const results = [];
    for (const id of ids.slice(0, 30)) results.push(await executeStep(db, scope, { ...run, contact_id: id }, { ...step, config: { ...cfg, to_role: '' } }, def, { dry }));
    const worst = ['failed', 'blocked', 'skipped', 'ok'].find(o => results.some(r => r.outcome === o)) || 'ok';
    return { outcome: worst, detail: `${EMAIL_ROLES[cfg.to_role]} (${ids.length}): ${results.map(r => r.detail).filter((d, i, a) => a.indexOf(d) === i).join('; ')}`.slice(0, 480), next };
  }
  const c = await contactOf(db, run);
  if (!c && !NO_CONTACT_OK.has(step.type)) return { outcome: 'failed', detail: run.contact_id == null && run.job_id != null ? 'The job has no customer' : run.company_id != null && run.contact_id == null ? 'The company has no contacts to act on' : run.contact_id == null ? 'This run has no contact yet (use Create Contact or Find Contact first)' : 'Contact no longer exists', next: '' };
  const W = run.workspace_id;
  const runCtx = parseDef(run.context);
  // Wave 2 lane 9: {{var.name}} and {{trigger.x}} resolve first, then the contact and custom-value merge fields as before.
  const mergeText = makeMergeText(db, scope, run, c, runCtx);
  // Batch R1 GHL-403: the workflow's own time zone wins while CRM_WORKFLOW_PER_WORKFLOW_SETTINGS is on.
  const tzOf = async () => resolveTz(r1On('workflowPerWorkflowSettings') ? (def.settings?.time_zone || null) : null, (await db.get('SELECT timezone FROM workspaces WHERE id=?', [W]))?.timezone);
  // The workflow's time window holds messages that talk to the customer until the next open day and hour. Test workflow ignores it.
  if (!dry && def.settings?.time_window && isCommStep(step.type)) {
    const open = T.nextWindowOpen(def.settings.time_window, Date.now(), await tzOf());
    if (open != null) return { outcome: 'wait', detail: `${kind.label}: held until the time window opens (${new Intl.DateTimeFormat('en-US', { timeZone: await tzOf(), weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(open)})`, next: step.id, waitUntil: new Date(open) };
  }
  if (PHONE_STEP_TYPES.has(step.type)) return runPhoneStep(db, scope, run, step, c, { dry, next, parseDef }); // lane 16
  switch (step.type) {
    case 'end': return { outcome: 'end', detail: 'Workflow ended', next: '' };
    case 'add_to_affiliate_manager': case 'update_affiliate': case 'add_remove_from_affiliate_campaign': { // GHL lane 12 (297): src/crm/affiliates.js
      const r = await (await import('./affiliates.js')).workflowStep(db, scope, run, step, c, { dry });
      return { ...r, next: r.outcome === 'failed' ? '' : next };
    }
    case 'wait': {
      const mode = waitMode(cfg);
      if (mode === 'duration') {
        const now = Date.now();
        const tz = cfg.unit === 'weeks' || cfg.unit === 'months' ? await tzOf() : undefined;
        return { outcome: 'wait', detail: describeWait(cfg), next, waitUntil: new Date(now + durationMs(cfg, now, tz)) };
      }
      if (mode === 'recurring') { // W4.3 D-A3-034: the next weekday, month day or yearly date at the time, in the workspace zone
        if (!w43On('workflowRecurringWait')) return { outcome: 'skipped', detail: `${describeWait(cfg)}: turned off (CRM_WORKFLOW_RECURRING_WAIT), carried on`, next };
        const tz = await tzOf(); // Batch R1 GHL-403: the workflow's own zone when set
        const at = nextRecurringAt(cfg, Date.now(), tz);
        if (!at) return { outcome: 'failed', detail: 'Recurring wait: the next time could not be worked out', next: '' };
        return { outcome: 'wait', detail: `${describeWait(cfg)} (next ${new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(at)} ${tz})`, next, waitUntil: new Date(at) };
      }
      if (mode === 'until_condition') { // W4.3 D-A3-035: a condition check now; if it does not hold, the run re-checks every poll until the timeout
        if (!w43On('workflowConditionWait')) return { outcome: 'skipped', detail: `${describeWait(cfg)}: turned off (CRM_WORKFLOW_CONDITION_WAIT), carried on`, next };
        const ms = timeoutMs(cfg);
        if (!Number.isFinite(ms) || ms < 60000) return { outcome: 'failed', detail: 'Wait until a condition: needs a timeout of at least one minute', next: '' };
        if (await condition(db, scope, run, cfg)) return ok(`${describeWait(cfg)}: already true, carried on`);
        const deadline = Date.now() + ms;
        return { outcome: 'wait', detail: describeWait(cfg), next, waitUntil: new Date(Math.min(deadline, Date.now() + CONDITION_POLL_MINUTES * 60000)),
          waitFor: { event: CONDITION_EVENT, stepId: step.id, timeoutStep: cfg.timeout_to || '' }, ctx: { wait_deadline: deadline } };
      }
      if (mode === 'until_date') {
        if (!c) return { outcome: 'skipped', detail: 'Wait until a date needs a contact; carried on', next };
        const tz = await tzOf(); // Batch R1 GHL-403: the workflow's own zone when set
        const base = await dateBaseOf(db, run, c, cfg.date_field);
        if (!base) return { outcome: 'skipped', detail: `${describeWait(cfg)}: this contact has no such date, carried on`, next };
        const at = untilDateTarget(cfg, base, tz);
        if (!Number.isFinite(at)) return { outcome: 'failed', detail: 'Wait until: the date could not be worked out', next: '' };
        if (at <= Date.now()) return cfg.if_past === 'end' ? { outcome: 'end', detail: `${describeWait(cfg)}: the date had passed, workflow ended`, next: '' } : ok(`${describeWait(cfg)}: the date had passed, carried on`);
        return { outcome: 'wait', detail: `${describeWait(cfg)} (${new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(at)} ${tz})`, next, waitUntil: new Date(at) };
      }
      if (mode === 'until_team_reply' && !lf.lfOn('workflowTeamReplyWait')) return { outcome: 'skipped', detail: `${describeWait(cfg)}: turned off (CRM_WORKFLOW_TEAM_REPLY_WAIT), carried on`, next };
      // until_reply / until_event: park until the event or the timeout. advance() stores what is awaited on the run.
      const ms = timeoutMs(cfg);
      if (!Number.isFinite(ms) || ms < 60000) return { outcome: 'failed', detail: 'Wait until: needs a timeout of at least one minute', next: '' };
      return { outcome: 'wait', detail: describeWait(cfg), next, waitUntil: new Date(Date.now() + ms),
        // Batch R1 GHL-543/544: a wait for a button tap remembers which step the tap goes to (advance() reads it back).
        // Batch R2 D-A2-124: the same for a WhatsApp button wait.
        ...((cfg.event === SOCIAL_POSTBACK_EVENT || cfg.event === WA_BUTTON_EVENT) && cfg.button_id ? { ctx: { button_targets: { [String(cfg.button_id).slice(0, 60)]: String(cfg.button_to || '').slice(0, 40) } } } : {}),
        waitFor: { event: mode === 'until_reply' ? REPLY_EVENT : mode === 'until_team_reply' ? lf.TEAM_REPLY_EVENT : cfg.event, stepId: step.id, timeoutStep: cfg.timeout_to || '' } };
    }
    case 'go_to': return { outcome: 'branch', detail: `Go to ${cfg.target}`, next: target(def, step, cfg.target) };
    case 'loop': { // lane F D-A3-050: repeat the body over a range or a short list, then take the done path. Flag off: skipped to the done path.
      if (!lf.lfOn('workflowLoop')) return { outcome: 'skipped', detail: 'Loop: turned off (CRM_WORKFLOW_LOOP), took the done path', next: target(def, step, cfg.done) };
      const li = lf.loopItems(cfg, runCtx);
      if (li.error) return { outcome: 'failed', detail: li.error, next: '' };
      // Test workflow does not repeat (nothing is written, so a Go to back to the loop would never advance): it reports and moves on.
      if (dry) return { outcome: 'branch', detail: `Would repeat ${li.items.length} time${li.items.length === 1 ? '' : 's'}`, next: target(def, step, cfg.done) };
      const p = lf.loopPass(step.id, li.items, runCtx.loops);
      if (p.done) return { outcome: 'branch', detail: `Loop finished after ${p.count} pass${p.count === 1 ? '' : 'es'}`, next: target(def, step, cfg.done), ctx: { loops: p.loops } };
      return { outcome: 'branch', detail: `Loop pass ${p.index} of ${p.count}: ${String(p.item).slice(0, 80)}`, next: target(def, step, cfg.body), ctx: { loops: p.loops }, vars: { loop_index: p.index, loop_item: p.item, loop_count: p.count } };
    }
    case 'router': { // W4.4 D-A3-051: the first rule that holds, else the default path. Flag off: skipped, the default path runs.
      if (!w44.w44On('workflowRouter')) return { outcome: 'skipped', detail: 'Router: turned off (CRM_WORKFLOW_ROUTER), took the default path', next: target(def, step, cfg.else) };
      // One path only: the first rule that holds. A rule that cannot be read (a lookup error) stops the check and the default path runs,
      // so an error never picks a rule's branch, never runs two, and never stops the contact in a router.
      for (const r of w44.routerRules(cfg)) {
        let held = false;
        if (r1On('workflowRouterMerge')) {
          // Batch R1 D-A3-051: up to three checks, joined left to right, and every value may use merge fields
          // (a custom value or a contact field fills the right-hand side when the step runs).
          try {
            const checks = routerRuleChecks(cfg, r.n);
            held = null;
            for (const chk of checks) {
              const v = await condition(db, scope, run, { field: chk.field, op: chk.op, value: await mergeText(chk.value) });
              held = held === null ? v : (chk.join === 'or' ? (held || v) : (held && v));
            }
            held = !!held;
          } catch { return { outcome: 'branch', detail: `Rule ${r.n} could not be checked: default path`, next: target(def, step, cfg.else) }; }
          if (held) return { outcome: 'branch', detail: `Rule ${r.n}: matched (merge values, up to three checks)`, next: target(def, step, r.then) };
          continue;
        }
        if (!lf.lfOn('workflowRouterGroups') && lf.routerHasStoredSecond(cfg, r.n)) continue; // lane F: a rule with a stored second check does not match on its first check alone while the flag is off
        try {
          const first = () => condition(db, scope, run, { field: r.field, op: r.op, value: r.value });
          const two = lf.routerSecond(cfg, r.n); // lane F D-A3-051: a second check joined by and / or (flag CRM_WORKFLOW_ROUTER_GROUPS)
          held = two ? await lf.joinChecks(first, () => condition(db, scope, run, two), two.join) : await first();
        } catch { return { outcome: 'branch', detail: `Rule ${r.n} could not be checked: default path`, next: target(def, step, cfg.else) }; }
        if (held) return { outcome: 'branch', detail: `Rule ${r.n}: ${r.field} ${r.op} ${r.value}${lf.routerSecond(cfg, r.n) ? ` ${lf.routerSecond(cfg, r.n).join.toUpperCase()} ${lf.routerSecond(cfg, r.n).field} ${lf.routerSecond(cfg, r.n).op} ${lf.routerSecond(cfg, r.n).value}` : ''}: matched`.slice(0, 480), next: target(def, step, r.then) };
      }
      return { outcome: 'branch', detail: 'No rule matched: default path', next: target(def, step, cfg.else) };
    }
    case 'if_else': {
      const yes = await condition(db, scope, run, cfg);
      return { outcome: 'branch', detail: `${cfg.field} ${cfg.op} ${cfg.value ?? ''}: ${yes ? 'yes' : 'no'}`, next: target(def, step, yes ? cfg.then : cfg.else) };
    }
    case 'add_contact_tag': case 'remove_contact_tag': {
      const tag = String(cfg.tag || '').trim().toLowerCase().slice(0, 50);
      if (!tag) return { outcome: 'skipped', detail: 'No tag set', next };
      if (dry) return ok(`Would ${step.type === 'add_contact_tag' ? 'add' : 'remove'} tag ${tag}`);
      const n = step.type === 'add_contact_tag'
        ? (await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [W, c.id, tag])).affectedRows
        : (await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND workspace_id=? AND tag=?', [c.id, W, tag])).affectedRows;
      if (n) await emitEvent(db, scope, 'contact_tag', c.id, { tag, change: step.type === 'add_contact_tag' ? 'added' : 'removed', workflow_id: run.workflow_id });
      return ok(n ? `Tag ${tag} ${step.type === 'add_contact_tag' ? 'added' : 'removed'}` : `Tag ${tag} already ${step.type === 'add_contact_tag' ? 'present' : 'absent'}`);
    }
    case 'add_note': {
      const body = (await mergeText(String(cfg.body || ''), c.id)).slice(0, 4000);
      if (!body) return { outcome: 'skipped', detail: 'Empty note', next };
      const target = cfg.note_on === 'company' || cfg.note_on === 'records' ? cfg.note_on : 'contact';
      if (target !== 'contact') { // W1.5 D-A1-024: the note goes on the company's or the linked records' side panel (this project only)
        let refs = [];
        if (target === 'company') {
          const co = await db.get('SELECT id FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [run.company_id ?? c.company_id ?? 0, W, run.project_id]);
          if (co) refs = [{ kind: 'company', id: Number(co.id) }];
        } else {
          const key = String(cfg.record_type || '').trim().toLowerCase().slice(0, 30);
          refs = (await db.all(`SELECT r.id FROM crm_object_links l JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.archived_at IS NULL${key ? ' JOIN crm_object_types t ON t.id=r.type_id AND t.workspace_id=r.workspace_id AND t.object_key=?' : ''}
            WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' AND l.target_id=? ORDER BY r.id LIMIT 20`, [...(key ? [key] : []), W, run.project_id, c.id])).map(r => ({ kind: 'record', id: Number(r.id) }));
        }
        if (!refs.length) return { outcome: 'skipped', detail: target === 'company' ? 'The contact has no company' : 'No custom record is linked to the contact', next };
        if (dry) return ok(`Would add a note to ${refs.length} ${target === 'company' ? 'company' : 'record(s)'}`);
        for (const ref of refs) await db.run('INSERT INTO crm_panel_notes (workspace_id, project_id, kind, ref_id, body, actor_id) VALUES (?,?,?,?,?,NULL)', [W, run.project_id, ref.kind, ref.id, body]);
        return ok(`Note added to ${refs.length} ${target === 'company' ? 'company' : 'record(s)'}`);
      }
      if (dry) return ok('Would add a note');
      await db.run('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,NULL)', [W, c.id, body]);
      return ok('Note added');
    }
    case 'manual_action': { // r13-crm GHL #5: one queue item for the assignee; no call, SMS or email is made
      const kind = ['call', 'sms', 'email'].includes(cfg.kind) ? cfg.kind : 'call';
      const script = (await mergeText(String(cfg.script || cfg.note || ''), c.id)).slice(0, 2000);
      let assignee = null;
      if (cfg.assignee_id && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(cfg.assignee_id), W])) assignee = Number(cfg.assignee_id);
      if (assignee == null) assignee = await defaultAssigneeTx(db, W); // KW Wave 2 F7b
      const mins = Math.max(0, Math.min(525600, Number(cfg.due_in_minutes) || 0));
      if (dry) return ok(`Would queue a manual ${kind} for ${c.name}`);
      await db.run('INSERT INTO crm_manual_actions (workspace_id, project_id, contact_id, workflow_id, run_id, step_id, kind, assignee_id, script, due_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [W, run.project_id, c.id, run.workflow_id ?? null, run.id ?? null, String(step.id || '').slice(0, 40), kind, assignee, script, new Date(Date.now() + mins * 60000)]);
      return ok(`Manual ${kind} queued for ${assignee ? `user ${assignee}` : 'owners and admins'} (nothing is dialled or sent)`);
    }
    case 'add_task': {
      const title = (await mergeText(String(cfg.title || 'Follow up'), c?.id)).slice(0, 160); // W4.2 GHL-523: a run with no contact makes a task that belongs to the team (contact_id NULL)
      const days = Math.max(0, Math.min(365, Number(cfg.due_in_days) || 0));
      let assignee = null;
      if (cfg.assignee_id && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(cfg.assignee_id), W])) assignee = Number(cfg.assignee_id);
      if (assignee == null) assignee = await defaultAssigneeTx(db, W); // KW Wave 2 F7b
      if (dry) return ok(`Would add task "${title}"`);
      await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id) VALUES (?,?,?,?,?,?)', [W, run.project_id, c?.id ?? null, title, new Date(Date.now() + days * 86400000), assignee]);
      return ok(`Task "${title}" added${c ? '' : ' (no contact on this run)'}`);
    }
    case 'update_contact_field': {
      const field = String(cfg.field || '').trim();
      const value = (await mergeText(String(cfg.value ?? ''), c.id)).slice(0, 500);
      if (dry) return ok(`Would set ${field}`);
      if (['name', 'phone', 'company'].includes(field)) {
        if (field === 'name' && !value) return { outcome: 'skipped', detail: 'Name cannot be empty', next };
        await db.run(`UPDATE crm_contacts SET ${field}=?, revision=revision+1 WHERE id=?`, [value.slice(0, field === 'phone' ? 40 : 160), c.id]);
        return ok(`${field} updated`);
      }
      const f = await db.get("SELECT * FROM crm_custom_fields WHERE project_id=? AND object_type='contact' AND field_key=? AND archived_at IS NULL", [run.project_id, field]);
      if (!f) return { outcome: 'skipped', detail: `No contact field ${field.slice(0, 40)}`, next };
      if (!value) await db.run('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=?', [f.id, c.id]);
      else await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)', [f.id, c.id, W, run.project_id, value]);
      return ok(`${f.label} updated`);
    }
    case 'assign_to_user': case 'remove_assigned_user': {
      if (step.type === 'assign_to_user' && cfg.mode === 'round_robin') return runW42Step(db, scope, run, step, cfg, c, { mergeText, dry, next, target: (t) => target(def, step, t) }); // W4.2 GHL-518
      let uid = null;
      if (step.type === 'assign_to_user') {
        uid = Number(cfg.user_id) || null;
        if (!uid || !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, W])) return { outcome: 'skipped', detail: 'User is not in this workspace', next };
      }
      if (dry) return ok(uid ? `Would assign user ${uid}` : 'Would remove the assignee');
      await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), assignee_id=? WHERE contact_id=? AND workspace_id=? AND archived_at IS NULL', [uid, c.id, W]);
      await db.run('UPDATE crm_conversations SET assigned_to=? WHERE contact_id=? AND workspace_id=?', [uid, c.id, W]);
      return ok(uid ? `Assigned to user ${uid}` : 'Assignee removed');
    }
    case 'dnd': {
      const channels = cfg.channel === 'all' || !cfg.channel ? ['sms', 'email'] : [cfg.channel];
      if (dry) return ok(`Would turn on do-not-disturb for ${channels.join(', ')}`);
      for (const ch of channels) {
        const address = normalizeAddress(ch, ch === 'email' ? c.email : c.phone);
        if (!address) continue;
        const was = await db.get('SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel=? AND workspace_id=?', [c.id, ch, W]);
        await db.run(`INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,?,?,?,?,'revoked',1,?)
          ON DUPLICATE KEY UPDATE status='revoked', suppressed=1, source=VALUES(source), updated_at=CURRENT_TIMESTAMP(3)`, [c.id, ch, W, run.project_id, address, `Workflow ${run.workflow_id} (DND)`]);
        await emitDndChange(db, scope, c.id, ch, was?.suppressed, 1, 'workflow');
      }
      return ok(`Do-not-disturb on for ${channels.join(', ')}`);
    }
    case 'internal_notification': {
      const message = (await mergeText(String(cfg.message || 'Workflow notification'), c.id)).slice(0, 450);
      if (dry) return ok('Would post an internal notification');
      await activity(db, scope, 'workflow.notification', c.id, message);
      // jn107: also a notification-center row for the chosen user, or the owners/admins.
      const uid = Number(cfg.user_id) || null;
      let to;
      if (cfg.who === 'everyone') to = (await db.all('SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY id LIMIT 200', [W])).map((r) => r.id); // W4.2 GHL-540: the whole team
      else if (cfg.who === 'assigned') { // the person on this contact's conversation or open deal, else the owners and admins
        const a = await db.get('SELECT assigned_to AS u FROM crm_conversations WHERE contact_id=? AND workspace_id=? AND project_id=? AND assigned_to IS NOT NULL ORDER BY id DESC LIMIT 1', [c.id, W, run.project_id])
          || await db.get('SELECT assignee_id AS u FROM crm_opportunities WHERE contact_id=? AND workspace_id=? AND project_id=? AND assignee_id IS NOT NULL AND archived_at IS NULL ORDER BY id DESC LIMIT 1', [c.id, W, run.project_id]);
        to = a?.u ? [a.u] : await managers(W, db);
      } else to = !cfg.who && uid && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, W]) ? [uid] : await managers(W, db);
      const conv = cfg.open === 'conversation' ? await db.get('SELECT id FROM crm_conversations WHERE contact_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY id DESC LIMIT 1', [c.id, W, run.project_id]) : null;
      const link = cfg.open === 'nothing' ? '' : conv ? `/crm/conversations?project=${run.project_id}&c=${conv.id}` : `/crm/contacts?project=${run.project_id}&contact=${c.id}`;
      await notify(scope, to, { kind: 'workflow_notification', title: message.slice(0, 200), body: `Contact: ${c.name}`, url: link }, { db, forceEmail: cfg.email === 'yes' });
      return ok(`Notification posted to CRM activity and the notification center${cfg.email === 'yes' ? '; an email copy goes to each team member with an address' : ''}`);
    }
    case 'update_custom_value': {
      const key = String(cfg.key || '');
      if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) return { outcome: 'skipped', detail: 'Invalid custom value key', next };
      if (dry) return ok(`Would set {{custom.${key}}}`);
      const r = await db.run('UPDATE crm_custom_values SET value_text=? WHERE project_id=? AND value_key=?', [String(cfg.value ?? '').slice(0, 5000), run.project_id, key]);
      return r.affectedRows ? ok(`Custom value ${key} updated`) : { outcome: 'skipped', detail: `No custom value ${key}`, next };
    }
    case 'update_appointment_status': {
      const ctx = parseDef(run.context);
      const a = ctx.appointment_id ? await db.get('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=?', [ctx.appointment_id, W])
        : await db.get("SELECT * FROM crm_appointments WHERE contact_id=? AND workspace_id=? AND status<>'cancelled' ORDER BY ABS(start_ms - ?) LIMIT 1", [c.id, W, Date.now()]);
      if (!a) return { outcome: 'skipped', detail: 'No appointment for this contact', next };
      if (!['confirmed', 'showed', 'noshow', 'cancelled'].includes(cfg.status)) return { outcome: 'skipped', detail: 'Invalid status', next };
      if (dry) return ok(`Would set appointment ${a.id} to ${cfg.status}`);
      if (a.status === 'cancelled' && cfg.status !== 'cancelled') return { outcome: 'skipped', detail: 'A cancelled appointment is not re-opened by a workflow', next };
      await db.run('UPDATE crm_appointments SET status=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [cfg.status, a.id]);
      return ok(`Appointment ${a.id} set to ${cfg.status}`);
    }
    case 'create_update_opportunity': {
      const st = await db.get('SELECT s.* FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [Number(cfg.stage_id) || 0, W, run.project_id]);
      if (!st) return { outcome: 'skipped', detail: 'Stage not found in this project', next };
      const existing = cfg.allow_multiple === 'create_another' ? null : await db.get("SELECT o.* FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.contact_id=? AND o.workspace_id=? AND o.archived_at IS NULL AND o.status='open' AND s.pipeline_id=? ORDER BY o.id DESC LIMIT 1", [c.id, W, st.pipeline_id]); // W4.2 D-A3-070: create_another keeps the first and opens a second
      if (dry) return ok(existing ? `Would move opportunity ${existing.id} to ${st.name}` : `Would create an opportunity in ${st.name}`);
      if (existing) {
        if (existing.stage_id !== st.id) {
          await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), stage_changed_at=CURRENT_TIMESTAMP(3), stage_id=? WHERE id=?', [st.id, existing.id]);
          await recordStageMove(db, scope, { dealId: existing.id, from: existing.stage_id, to: st.id, by: null, source: 'workflow' }); // GHL-375, a no-op with the flag off
          // As in moveOpportunity: the stage kind sets the status (ruling 32), a won stage makes the job, a journey
          // stage moves it (src/journey-sync.js).
          // A workflow-made status change raises no opportunity_status_changed (review 3: no workflow ping-pong).
          await stageStatusIn(db, scope, existing.id, st, { source: 'workflow' });
          await afterDealMove(db, scope, existing, st);
          await emitEvent(db, scope, 'pipeline_stage_changed', c.id, { opportunity_id: existing.id, stage_id: st.id, pipeline_id: st.pipeline_id, from_stage_id: existing.stage_id, workflow_id: run.workflow_id });
        }
        return ok(`Opportunity ${existing.id} in ${st.name}`);
      }
      const amount = Math.max(0, Math.min(100000000000, Number(cfg.amount_cents) || 0));
      const title = (await mergeText(String(cfg.title || `${c.name}`), c.id)).slice(0, 160) || c.name;
      const r = await db.run('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, updated_at, last_activity_at, stage_changed_at) VALUES (?,?,?,?,?,?,CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))', [W, run.project_id, c.id, st.id, title, amount]);
      await stageStatusIn(db, scope, r.insertId, st, { source: 'workflow' });
      await afterDealMove(db, scope, await db.get('SELECT * FROM crm_opportunities WHERE id=?', [r.insertId]), st);
      return ok(`Opportunity ${r.insertId} created in ${st.name}`);
    }
    case 'remove_opportunity': {
      if (dry) return ok('Would archive the contact\'s open opportunities');
      const r = await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), archived_at=NOW() WHERE contact_id=? AND workspace_id=? AND archived_at IS NULL', [c.id, W]);
      return ok(`${r.affectedRows} opportunit${r.affectedRows === 1 ? 'y' : 'ies'} archived`);
    }
    case 'draft_sms': case 'draft_email': {
      const channel = step.type === 'draft_sms' ? 'sms' : 'email';
      let tpl = null; // Roofr lane J: a saved email template stands in for the typed subject and body
      if (channel === 'email' && cfg.template_id) {
        try { tpl = await readTemplate(scope, cfg.template_id); } catch (e) { if (e.crm) return { outcome: 'skipped', detail: `Email template ${String(cfg.template_id).slice(0, 12)} not found`, next }; throw e; }
      }
      let snip = null; // W2.1 D-A2-052: a saved snippet (Conversations > Snippets) stands in for the typed text and subject, and its files go on the draft
      if (cfg.snippet_id) {
        snip = await db.get('SELECT id, name, subject, body FROM crm_message_templates WHERE id=? AND workspace_id=? AND project_id=? AND channel=?', [Number(cfg.snippet_id) || 0, W, run.project_id, channel]);
        if (!snip) return { outcome: 'skipped', detail: `Snippet ${String(cfg.snippet_id).slice(0, 12)} not found for ${channel}`, next };
        cfg = { ...cfg, subject: snip.subject, body: snip.body };
      }
      const body = (await mergeText(tpl ? renderText(readBlocks(tpl.blocks)) : String(cfg.body || ''), c.id)).slice(0, 10000);
      let html = null;
      if (tpl) { // the template's own content style decides the HTML: Marketing carries the brand, Plain text carries none
        cfg = { ...cfg, subject: await mergeText(tpl.subject || tpl.name) };
        const style = tpl.content_style === 'plain' ? 'plain' : 'marketing';
        if (!dry) html = (await renderEmail(readBlocks(tpl.blocks), { subject: cfg.subject, merge: mergeText, brand: style === 'plain' ? null : await defaultBrand(scope), style })).html;
      }
      if (!body) return { outcome: 'skipped', detail: 'Empty message', next };
      // W4.3 D-A3-061: Cc and Bcc, up to 5 each (flag CRM_WORKFLOW_EMAIL_OPTIONS). A bad list stops the step with the reason, nothing is drafted.
      let copies = { cc: '', bcc: '' };
      if (channel === 'email' && w43On('workflowEmailOptions') && (cfg.cc || cfg.bcc)) {
        if (/\{\{/.test(`${cfg.cc || ''}${cfg.bcc || ''}`)) return skip('Cc and Bcc take no merge fields; type the addresses');
        const cc = parseAddressList(String(cfg.cc || ''), { label: 'Cc' });
        const bcc = cc.error ? cc : parseAddressList(String(cfg.bcc || ''), { label: 'Bcc' });
        if (cc.error || bcc.error) return skip(cc.error || bcc.error);
        copies = { cc: cc.list.join(','), bcc: bcc.list.join(',') };
      }
      // W4.3 D-A3-062: attachment URLs on the text (flag CRM_WORKFLOW_SMS_MEDIA). They are checked again when the text is sent.
      let media = [];
      if (channel === 'sms' && w43On('workflowSmsMedia') && String(cfg.media || '').trim()) {
        if (/\{\{/.test(String(cfg.media))) return skip('Attachment URLs take no merge fields; type the addresses');
        if (r1On('workflowSmsMediaFiles')) {
          // Batch R1 D-A3-062: media-library files (media:<id>) ride beside the links; each is checked against the
          // library now (in this project, JPEG/PNG/GIF, at most 5 MB — the same rules the send applies to a link).
          const entries = String(cfg.media).split(/[\s,]+/).filter(Boolean);
          const ids = entries.filter((e) => /^media:\d+$/.test(e));
          const urls = entries.filter((e) => !/^media:\d+$/.test(e));
          const pm = urls.length ? parseMediaUrls(urls.join(',')) : { list: [], error: '' };
          if (pm.error) return skip(pm.error);
          const cm = await checkMediaEntries(db, scope, ids);
          if (cm.error) return skip(cm.error);
          media = [...pm.list, ...cm.list];
        } else {
          const pm = parseMediaUrls(String(cfg.media));
          if (pm.error) return skip(pm.error);
          media = pm.list;
        }
      }
      // Batch R1 D-A3-061: files on the email (flag CRM_WORKFLOW_EMAIL_ATTACHMENTS). They go on the message below,
      // after it exists; a bad entry stops the step with the reason, like Cc/Bcc above.
      let attachments = [];
      if (channel === 'email' && r1On('workflowEmailAttachments') && String(cfg.attachments || '').trim()) {
        if (/\{\{/.test(String(cfg.attachments))) return skip('Attachments take no merge fields; type the links or file numbers');
        const pa = parseAttachments(String(cfg.attachments));
        if (pa.error) return skip(pa.error);
        attachments = pa.list;
      }
      // Batch R1 GHL-403: this workflow's sender number for a text (the send picks it first, like a hand-picked draft).
      let wfFromNumberId = null;
      if (channel === 'sms' && r1On('workflowPerWorkflowSettings') && def.settings?.from_number) {
        const want = String(def.settings.from_number).trim();
        const row = /^\d+$/.test(want)
          ? await db.get('SELECT id FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=?', [Number(want), W, run.project_id])
          : await db.get('SELECT id FROM crm_phone_numbers WHERE e164=? AND workspace_id=? AND project_id=?', [want, W, run.project_id]);
        if (row) wfFromNumberId = row.id;
      }
      const mailPause = channel === 'email' && config.crm?.workflowEmailSend
        ? await workspaceHold(W, 'crm_workflow_email', db) || await workspaceHold(W, 'crm_outbound_email', db) : '';
      if (channel === 'email' && config.crm?.workflowEmailSend && !mailPause && !snip && await outboundEmailOn(db, W)) { // W4.2 GHL-531: real sending, behind CRM_WORKFLOW_EMAIL_SEND (default off) and the Outbound email switch
        // The message goes down the same queue as a campaign or sequence email: email-out.js deliver() re-checks consent, blocked domains, topics,
        // the bounce hold, quiet hours, the daily cap and warmup, the sender, and adds the unsubscribe line and List-Unsubscribe header.
        if (dry) return { outcome: 'blocked', detail: 'Would email the contact through the campaign send checks; not sent from a test run', next };
        const to = normalizeAddress('email', c.email);
        if (!to) return { outcome: 'skipped', detail: 'The contact has no email address', next };
        // An opted-out contact stops here, before any message row or job exists. deliver() would block it too; this keeps the queue and the thread clean.
        const optOut = await db.get("SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [c.id, W]);
        if (optOut && (Number(optOut.suppressed) === 1 || optOut.status === 'revoked')) return { outcome: 'skipped', detail: 'The contact opted out of email', next };
        let cv =await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=? AND workspace_id=?', [run.project_id, c.id, 'email', W]);
        if (!cv) { const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [W, run.project_id, c.id, 'email']); cv = { id: ins.insertId }; }
        const wfn = run.workflow_id ? (await db.get('SELECT name FROM crm_workflows WHERE id=? AND workspace_id=?', [run.workflow_id, W]))?.name || 'Workflow' : 'Workflow';
        const mm = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, body_html, source_type, source_name) VALUES (?,?,?,'email','outbound',?,?,?,'queued',?,'workflow',?)",
          [W, run.project_id, cv.id, to, String(cfg.subject || '').slice(0, 200), body, html, String(wfn).slice(0, 120)]);
        await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=? AND workspace_id=?', [mm.insertId, String(cfg.subject || body).slice(0, 200), cv.id, W]);
        const mid = mm.insertId;
        await linkRunMessage(db, W, mid, run, def); // W4.5 GHL-406: the reply check finds the message
        if (r1On('workflowMessageStats') || r1On('workflowPerWorkflowSettings')) await db.run('UPDATE crm_messages SET workflow_run_id=?, workflow_step_seq=? WHERE id=? AND workspace_id=?', [run.id, Number(run.seq) || 0, mid, W]); // Batch R1 GHL-401 (the counts read it) / GHL-403 (the sender chain reads it)
        if (attachments.length) { const af = await attachEmailFiles(db, scope, mid, attachments); if (af.error) return skip(af.error); } // Batch R1 D-A3-061
        if (r1On('workflowPerWorkflowSettings') && def.settings?.mark_read) await markConversationRead(db, scope, cv.id, mid); // Batch R1 GHL-403
        if (copies.cc || copies.bcc) await db.run('UPDATE crm_messages SET cc=?, bcc=? WHERE id=? AND workspace_id=?', [copies.cc.slice(0, 600), copies.bcc.slice(0, 600), mid, W]); // W4.3 D-A3-061
        db.after(async () => { const { SEND_JOB } = await import('./email-out.js'); await enqueue(SEND_JOB, { key: `email:${mid}`, messageId: mid }, { workspaceId: W, dedupe: true }); });
        return ok('Email queued; the send checks run when it goes out');
      }
      if (dry) return { outcome: 'blocked', detail: `Would draft a ${channel}; not sent (${sendingStatus().reason})`, next };
      let conv = await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=?', [run.project_id, c.id, channel]);
      if (!conv) { const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [W, run.project_id, c.id, channel]); conv = { id: ins.insertId }; }
      const destination = normalizeAddress(channel, channel === 'email' ? c.email : c.phone);
      const reason = mailPause || (flagOn('CRM_SEND_ENABLED') ? 'No provider adapter is installed' : 'Sending is off');
      const wfName = run.workflow_id ? (await db.get('SELECT name FROM crm_workflows WHERE id=? AND workspace_id=?', [run.workflow_id, W]))?.name || '' : '';
      const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason, body_html, source_type, source_name) VALUES (?,?,?,?,'outbound',?,?,?,'blocked',?,?,'workflow',?)",
        [W, run.project_id, conv.id, channel, destination, channel === 'email' ? String(cfg.subject || '').slice(0, 200) : '', body, reason, html, String(wfName).slice(0, 120)]);
      await linkRunMessage(db, W, m.insertId, run, def); // W4.5 GHL-406
      if (r1On('workflowMessageStats') || r1On('workflowPerWorkflowSettings')) await db.run('UPDATE crm_messages SET workflow_run_id=?, workflow_step_seq=? WHERE id=? AND workspace_id=?', [run.id, Number(run.seq) || 0, m.insertId, W]); // Batch R1 GHL-401 / GHL-403
      if (attachments.length) { const af = await attachEmailFiles(db, scope, m.insertId, attachments); if (af.error) return skip(af.error); } // Batch R1 D-A3-061
      if (wfFromNumberId) await db.run('UPDATE crm_messages SET from_number_id=? WHERE id=? AND workspace_id=?', [wfFromNumberId, m.insertId, W]); // Batch R1 GHL-403
      if (r1On('workflowPerWorkflowSettings') && def.settings?.mark_read) await markConversationRead(db, scope, conv.id, m.insertId); // Batch R1 GHL-403
      if (snip) await copySnippetFiles(db, { workspaceId: W, projectId: run.project_id }, snip.id, m.insertId, channel);
      if (copies.cc || copies.bcc) await db.run('UPDATE crm_messages SET cc=?, bcc=? WHERE id=? AND workspace_id=?', [copies.cc.slice(0, 600), copies.bcc.slice(0, 600), m.insertId, W]); // W4.3 D-A3-061
      if (media.length) await db.run('UPDATE crm_messages SET media_urls=? WHERE id=? AND workspace_id=?', [JSON.stringify(media), m.insertId, W]); // W4.3 D-A3-062
      await db.run("UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=?", [m.insertId, `Draft: ${body}`.slice(0, 200), conv.id]);
      if (channel === 'sms') db.after(() => enqueueTextSend({ workspaceId: W, projectId: run.project_id }, m.insertId)); // lane 16: sends only when the SMS gate is open
      return { outcome: 'blocked', detail: `${channel.toUpperCase()} drafted in the conversation; not sent: ${reason}`, next };
    }
    case 'send_review_request': {
      const cfgR = await db.get('SELECT * FROM crm_review_settings WHERE project_id=? AND workspace_id=?', [run.project_id, W]);
      const askKind = cfg.kind === 'referral' ? 'referral' : 'review'; // jn107: referral recipe on the same machinery
      if (askKind === 'review' && !cfgR?.review_url) return { outcome: 'skipped', detail: 'No review link set in Reputation settings', next };
      if (askKind === 'referral' && !cfgR?.referral_url) return { outcome: 'skipped', detail: 'No referral link set in Reputation settings', next };
      if (await db.get("SELECT 1 AS x FROM crm_review_requests WHERE contact_id=? AND workspace_id=? AND kind=? AND status IN ('planned','drafted')", [c.id, W, askKind])) return { outcome: 'skipped', detail: `A ${askKind} request is already open for this contact`, next };
      const channel = ['sms', 'email'].includes(cfg.channel) ? cfg.channel : cfgR.channel;
      if (dry) return ok(`Would plan a ${channel} review request (drafted, not sent)`);
      const due = new Date(Date.now() + cfgR.delay_hours * 3600000).toISOString().slice(0, 19).replace('T', ' ');
      const r = await db.run('INSERT INTO crm_review_requests (workspace_id, project_id, contact_id, channel, due_at, source, kind) VALUES (?,?,?,?,?,?,?)', [W, run.project_id, c.id, channel, due, 'workflow', askKind]);
      const rid = r.insertId;
      db.after(() => enqueue(REQUEST_JOB, { key: `review:${rid}`, requestId: rid }, { workspaceId: W, runAfter: due, dedupe: true }));
      return ok(`${askKind === 'referral' ? 'Referral' : 'Review'} request planned (${channel}); drafted when due, emailed only if Outbound email is on`);
    }
    case 'add_to_workflow': {
      const w = await db.get("SELECT * FROM crm_workflows WHERE id=? AND workspace_id=? AND project_id=? AND status='published' AND deleted_at IS NULL", [Number(cfg.workflow_id) || 0, W, run.project_id]);
      if (!w || w.id === run.workflow_id) return { outcome: 'skipped', detail: 'Target workflow is not published (or is this one)', next };
      if (dry) return ok(`Would add to workflow ${w.name}`);
      const v = await db.get('SELECT * FROM crm_workflow_versions WHERE id=?', [w.published_version_id]);
      const id = await enrollTx(db, scope, w, v, c.id, `w:${run.id}:${run.seq}`, 'manual', { from_workflow: run.workflow_id });
      return ok(id ? `Added to ${w.name}` : `Already in ${w.name}`);
    }
    case 'remove_from_workflow': {
      const rm = removeScope(cfg, w43On('workflowRemoveMany')); // W4.3 GHL-557: this one, several, all, or all but this one (flag CRM_WORKFLOW_REMOVE_MANY)
      if (rm.mode !== 'one') {
        if (dry) return ok(`Would remove from ${rm.mode === 'several' ? `${rm.ids.length} chosen workflow(s)` : rm.mode === 'all' ? 'every workflow' : 'every workflow but this one'}`);
        let ids = [];
        if (rm.mode === 'several') {
          if (!rm.ids.length) return skip('Remove from several workflows: none chosen');
          ids = (await db.all(`SELECT id FROM crm_workflows WHERE workspace_id=? AND project_id=? AND id IN (${rm.ids.map(() => '?').join(',')})`, [W, run.project_id, ...rm.ids])).map((x) => Number(x.id));
          if (!ids.length) return skip('Remove from several workflows: none of the chosen ones is in this project');
        }
        let sql = "UPDATE crm_workflow_runs SET status='cancelled' WHERE contact_id=? AND workspace_id=? AND project_id=? AND status IN ('active','waiting')";
        const args = [c.id, W, run.project_id];
        if (rm.mode === 'several') { sql += ` AND workflow_id IN (${ids.map(() => '?').join(',')})`; args.push(...ids); }
        if (rm.mode === 'all_but_current') { sql += ' AND workflow_id<>?'; args.push(Number(run.workflow_id) || 0); }
        const r = await db.run(sql, args);
        const endsHere = rm.mode === 'all' || (rm.mode === 'several' && ids.includes(Number(run.workflow_id)));
        return endsHere ? { outcome: 'end', detail: `Removed from ${r.affectedRows} enrollment(s), including this workflow`, next: '' } : ok(`${r.affectedRows} enrollment(s) cancelled`);
      }
      const wid = Number(cfg.workflow_id) || run.workflow_id;
      if (dry) return ok(`Would remove from workflow ${wid}`);
      if (wid === run.workflow_id) return { outcome: 'end', detail: 'Removed from this workflow', next: '' };
      const r = await db.run("UPDATE crm_workflow_runs SET status='cancelled' WHERE workflow_id=? AND contact_id=? AND workspace_id=? AND project_id=? AND status IN ('active','waiting')", [wid, c.id, W, run.project_id]);
      return ok(`${r.affectedRows} enrollment(s) cancelled`);
    }
    case 'set_event_start': { // W4.3 D-A3-054: the event start a later wait (until_date, date "var.event_start") reads
      if (!w43On('workflowEventStart')) return { outcome: 'skipped', detail: 'Set event start: turned off (CRM_WORKFLOW_EVENT_START), carried on', next };
      const tz = resolveTz(null, (await db.get('SELECT timezone FROM workspaces WHERE id=?', [W]))?.timezone);
      const at = eventStartAt(await mergeText(String(cfg.at || '')), tz);
      if (at == null) return skip('Set event start: the date and time could not be read (use YYYY-MM-DD HH:MM)');
      const label = new Intl.DateTimeFormat('en-US', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(at);
      if (dry) return ok(`Would set the event start to ${label}`);
      return ok(`Event start set to ${label} ${tz}`, { vars: { event_start: new Date(at).toISOString() } });
    }
    case 'create_job_task': {
      const j = await jobOf(db, run);
      if (!j) return { outcome: 'skipped', detail: 'No job for this enrollment', next };
      const title = (await mergeText(jobMerge(cfg.title || 'Follow up on {{job.code}}', j), c.id)).slice(0, 160);
      const days = Math.max(0, Math.min(365, Number(cfg.due_in_days) || 0));
      let assignee = null;
      if (cfg.assignee_id && await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [Number(cfg.assignee_id), W])) assignee = Number(cfg.assignee_id);
      if (assignee == null) assignee = await defaultAssigneeTx(db, W); // KW Wave 2 F7b
      if (dry) return ok(`Would add task "${title}" on job ${j.job_code}`);
      const due = new Date(Date.now() + days * 86400000);
      // crm_tasks.job_id arrives with batch 105; before it the task is the customer's and names the job in its title.
      if (await tasksHaveJob()) await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id, job_id) VALUES (?,?,?,?,?,?,?)', [W, run.project_id, c.id, title, due, assignee, j.id]);
      else await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id) VALUES (?,?,?,?,?,?)', [W, run.project_id, c.id, title, due, assignee]);
      return ok(`Task "${title}" added for job ${j.job_code}`);
    }
    case 'change_job_status': {
      const j = await jobOf(db, run);
      if (!j) return { outcome: 'skipped', detail: 'No job for this enrollment', next };
      // An archived or merged-away job is frozen: a workflow never moves it.
      if (j.archived_at || j.merged_into_id) return { outcome: 'skipped', detail: `Job ${j.job_code} is archived or merged; status left alone`, next };
      const destination = String(cfg.job_workflow || '').trim();
      const board = destination ? await db.get('SELECT id, name FROM field_workflows WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL FOR UPDATE', [scope.workspaceId,scope.projectId,destination]) : null;
      if (destination && !board) return { outcome: 'skipped', detail: 'Destination job workflow was not found', next };
      const switching = board && Number(board.id) !== Number(j.workflow_id);
      const currentStatuses = await statusesOf(db, scope, j.workflow_id || null);
      const statuses = switching ? await statusesOf(db, scope, board.id) : currentStatuses;
      const want = String(cfg.status || '').trim().toLowerCase();
      const hit = statuses.find((st) => st.key === want || st.label.toLowerCase() === want);
      if (!want) return { outcome: 'skipped', detail: 'No status set', next };
      if (!hit && statuses.length) return { outcome: 'skipped', detail: `${String(cfg.status).slice(0, 40)} is not a status of this job's workflow`, next };
      const label = hit?.label || String(cfg.status).trim();
      const from = String(cfg.from_status || '').trim().toLowerCase();
      const cur = currentStatuses.find((st) => st.label === j.status);
      if (from && from !== String(j.status || '').toLowerCase() && from !== cur?.key) return { outcome: 'skipped', detail: `Job ${j.job_code} is ${j.status || '(blank)'}, not ${cfg.from_status}`, next };
      if (j.status === label && !switching) return ok(`Job ${j.job_code} already ${label}`);
      if (dry) return ok(`Would move job ${j.job_code} from ${j.status || '(blank)'} to ${label}`);
      try {
        // moveJob's own guard: the status read above must still hold under the row lock.
        await moveJobIn(db, scope, { job_id: j.id, status: label, expected_status: j.status, source: 'app' }, { destinationWorkflow: board?.id, expectedWorkflow: j.workflow_id, said: `Status: ${j.status || '(blank)'} → ${label}${switching ? ' on ' + board.name : ''} (workflow ${run.workflow_id})` });
      } catch (e) { if (e.crm) return { outcome: 'skipped', detail: e.message, next }; throw e; }
      return ok(`Job ${j.job_code} moved to ${label}`);
    }
    case 'add_internal_comment': case 'add_affiliate_lead': case 'add_affiliate_manual_sale': case 'whatsapp_window_check': // W4.2: src/crm/workflow-w42.js
      return runW42Step(db, scope, run, step, cfg, c, { mergeText, dry, next, target: (t) => target(def, step, t) });
    case 'app_connector': // Batch R4 D-A3-072..089: src/crm/app-connectors-r4.js (queued to the outbox, sent after commit)
      return runAppStep(db, scope, run, step, cfg, c, { merge: mergeText, dry, next });
    case 'record_add_task': case 'record_send_email': case 'associate_contact_company': // W4.1 D-A3-063/064: src/crm/workflow-w41.js
      return runW41Step(db, scope, run, step, cfg, c, { mergeText, dry, next });
    case 'associate_records': // lane E D-A3-064: src/crm/workflow-e13.js
      return runE13Step(db, scope, run, step, cfg, c, { mergeText, dry, next });
    case 'create_record': case 'update_record': case 'delete_record': case 'associate_record': // W1.6 D-A1-021/023: src/crm/records-w16.js
      return runRecordStep(db, scope, run, step, cfg, c, { mergeText, dry, next });
    case 'set_job_value': case 'set_job_owner': case 'add_job_assignee': case 'remove_job_assignee':
      return runJobStep(db, scope, run, step, cfg, await jobOf(db, run), { dry, next });
    case 'add_job_note': {
      const j = await jobOf(db, run);
      if (!j) return { outcome: 'skipped', detail: 'No job for this enrollment', next };
      const body = (await mergeText(jobMerge(cfg.body || '', j), c.id)).slice(0, 2000);
      if (!body) return { outcome: 'skipped', detail: 'Empty note', next };
      if (dry) return ok(`Would add a Job Log note on ${j.job_code}`);
      await writeLog(db, scope, j.id, 'note', body, { source: 'app' });
      return ok(`Note added to job ${j.job_code}`);
    }
    case 'webhook_custom_webhook': {
      if (cfg.own_url_pending === 'yes') return skip('Custom webhook: needs an owner or admin to set up its URL and request (Needs owner setup); not sent');
      if (String(cfg.url || '').trim()) { // W4.3 GHL-548: the step's own request (src/crm/custom-webhook.js); one attempt, after the commit
        if (!w43On('customWebhook')) return { outcome: 'skipped', detail: 'Custom webhook URL: turned off (CRM_CUSTOM_WEBHOOK), carried on', next };
        const shape = customShapeError(cfg); // the owner's text as typed; merge fields are filled in only when the job runs
        if (shape) return skip(`Custom webhook: ${shape}`);
        const probe = await buildCustomSpec(cfg, mergeFor(db, scope, run, c)); // merged now, not stored: refuses a path that would move
        if (probe.error) return skip(`Custom webhook: ${probe.error}`);
        const method = String(cfg.method || 'POST').trim().toUpperCase();
        let host = ''; try { host = new URL(String(cfg.url).trim()).host; } catch { host = 'the address'; }
        if (dry) return ok(`Would send ${method} to ${host}`);
        const deliveryKey = `run:${run.id}:${run.seq}`; // (run, seq) names the request, so a replayed step never sends twice
        // The job holds ids only: header values and the body are read from the published definition when it runs.
        db.after(() => enqueue(CUSTOM_WEBHOOK_JOB, { key: deliveryKey, runId: Number(run.id), stepId: String(step.id), projectId: Number(run.project_id) }, { workspaceId: W, dedupe: true }));
        return ok(`Custom webhook queued: ${method} to ${host}${r1On('workflowWebhookRetry') && cfg.retry === 'yes' ? ' (up to 3 attempts)' : ' (one attempt)'}`);
      }
      const ep = cfg.endpoint_id
        ? await db.get('SELECT * FROM crm_webhook_endpoints WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(cfg.endpoint_id) || 0, W, run.project_id])
        : await db.get('SELECT * FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id LIMIT 1', [W, run.project_id]);
      if (!ep) return { outcome: 'skipped', detail: 'No active webhook endpoint (Automation > Connections)', next };
      let host = '';
      try { host = new URL(ep.url).host; } catch { host = 'the endpoint'; }
      if (dry) return ok(`Would POST the contact${run.job_id != null ? ' and job' : ''} to ${host}`);
      const body = JSON.stringify(webhookBody({ event: run.trigger_type, contact: c, job: await jobOf(db, run), runId: run.id }));
      // The POST happens after this step commits; (run, seq) names the delivery so a replayed step never sends twice.
      const deliveryKey = `run:${run.id}:${run.seq}`;
      db.after(() => enqueue(WEBHOOK_JOB, { key: deliveryKey, endpointId: ep.id, deliveryKey, body, attempt: 1, runId: run.id, event: run.trigger_type, projectId: run.project_id }, { workspaceId: W, dedupe: true }));
      return ok(`Webhook queued to ${host} (signed, up to 4 attempts)`);
    }
    case 'send_invoice': case 'send_estimate': case 'send_receipt': {
      // Never sends while the workspace switch is off: blocked, nothing written.
      if (!await outboundEmailOn(db, W)) return { outcome: 'blocked', detail: OFF_DETAIL, next };
      const kind = step.type === 'send_estimate' ? 'estimate' : 'invoice';
      const states = { send_invoice: ['issued', 'partial'], send_estimate: ['sent', 'accepted'], send_receipt: ['paid', 'partial'] }[step.type];
      const ctx = parseDef(run.context);
      let d = ctx.document_id ? await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND kind=?', [Number(ctx.document_id) || 0, W, kind]) : null;
      if (!d) d = await db.get(`SELECT * FROM crm_documents WHERE contact_id=? AND workspace_id=? AND project_id=? AND kind=? AND status IN (${states.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`, [c.id, W, run.project_id, kind, ...states]);
      if (!d) return { outcome: 'skipped', detail: `No ${kind === 'estimate' ? 'sent estimate' : step.type === 'send_receipt' ? 'paid invoice' : 'issued invoice'} for this contact`, next };
      if (!states.includes(d.status)) return { outcome: 'skipped', detail: `${kind} ${d.number || d.id} is ${d.status}`, next };
      const to = normalizeAddress('email', c.email);
      if (!to) return { outcome: 'skipped', detail: 'The contact has no email address', next };
      const consent = await db.get("SELECT suppressed, status FROM crm_consent WHERE contact_id=? AND channel='email'", [c.id]);
      if (consent && (Number(consent.suppressed) === 1 || consent.status === 'revoked')) return { outcome: 'blocked', detail: 'The contact opted out of email', next };
      const biz = await db.get('SELECT business_name FROM crm_payment_settings WHERE project_id=?', [run.project_id]);
      const mail = composeDocEmail({ kind: step.type, doc: d, contact: c, business: biz?.business_name || '', amountCents: ctx.amount_cents ?? null, payOnline: step.type === 'send_invoice' && (await (await import('./online-pay.js')).publicStatus({ workspaceId: W, projectId: run.project_id }, 'invoice')).ready, link: dry ? `${config.appUrl}/d/(link made when it is sent)` : await docLink(d, { run: (sql, args) => db.run(sql, args) }) });
      if (dry) return ok(`Would email "${mail.subject}" to ${to}`);
      let conv = await db.get('SELECT * FROM crm_conversations WHERE project_id=? AND contact_id=? AND channel=?', [run.project_id, c.id, 'email']);
      if (!conv) { const ins = await db.run("INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,'email')", [W, run.project_id, c.id]); conv = { id: ins.insertId }; }
      const m = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, blocked_reason) VALUES (?,?,?,'email','outbound',?,?,?,'queued','')",
        [W, run.project_id, conv.id, to, mail.subject.slice(0, 200), mail.text]);
      await db.run('UPDATE crm_conversations SET last_message_id=?, last_message_at=CURRENT_TIMESTAMP(3), last_preview=? WHERE id=?', [m.insertId, mail.subject.slice(0, 200), conv.id]);
      const mid = m.insertId;
      await linkRunMessage(db, W, mid, run, def); // W4.5 GHL-406
      db.after(() => enqueue(DOC_EMAIL_JOB, { key: `mail:${mid}`, messageId: mid }, { workspaceId: W, dedupe: true }));
      return ok(`"${mail.subject}" queued to ${to}`);
    }
    case 'stripe_one_time_charge': case 'send_recurring_invoice': case 'send_documents_and_contracts': return runPayStep(db, scope, run, step, cfg, c, { dry, next }); // wave 2 lane 17
    // GHL wave 2 lane 14: Workflow AI steps run in src/ai/workflow-ai.js (off unless the workspace turned Workflow AI on).
    case 'gpt_powered_by_openai_ai_prompt': case 'ai_decision_maker': case 'ai_intent_detection': case 'ai_summarize': case 'ai_translate': case 'ai_extract_data': case 'ai_agent':
    case 'invoke_agent_studio_agent': case 'mistral_ai_actions': case 'ai_draft_message': case 'eliza_ai_appointment_booking': case 'send_to_eliza_agent_platform': {
      const r = await runAiStep({ db, scope, run, step, contact: c, dry, stepIds: def.steps.map((x) => x.id) });
      return { outcome: r.outcome, detail: r.detail, next: r.outcome === 'branch' ? target(def, step, r.to) : next };
    }
    case 'messenger': case 'instagram_dm': { // Batch R1 GHL-536/537: a DM through the social DM machinery (its gates decide: with a gate closed the reply is saved as a blocked draft and nothing is sent)
      const channel = step.type === 'messenger' ? 'fb' : 'ig';
      const label = channel === 'fb' ? 'Messenger' : 'Instagram';
      const text = (await mergeText(String(cfg.text || ''))).slice(0, 1000);
      if (!text) return { outcome: 'skipped', detail: 'Empty message', next };
      if (dry) return ok(`Would send a ${label} message`);
      const conv = await db.get('SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel=? ORDER BY id DESC LIMIT 1', [W, run.project_id, c.id, channel]);
      if (!conv) return { outcome: 'skipped', detail: `The contact has no ${label} conversation`, next };
      // The DM machinery refuses with a thrown crm error as often as with { sent: false } (no sender on file, gate
      // closed): both mean the same here — the message is not sent and the run carries on with the reason logged.
      let r;
      try { r = await dmW24.reply(scope, { conversation_id: conv.id, body: text }); }
      catch (e) { return { outcome: 'blocked', detail: `${label} message not sent: ${String(e.message || e).slice(0, 160)}`, next }; }
      if (!r.sent) return { outcome: 'blocked', detail: `${label} message drafted in the conversation; not sent: ${r.reason}`, next };
      return ok(`${label} message sent`);
    }
    case 'facebook_interactive_messenger': case 'instagram_interactive_messenger': { // Batch R1 GHL-543/544: buttons on the message, then the run waits for the tap
      const channel = step.type.startsWith('facebook') ? 'fb' : 'ig';
      const label = channel === 'fb' ? 'Messenger' : 'Instagram';
      const text = (await mergeText(String(cfg.text || ''))).slice(0, 1000);
      if (!text) return { outcome: 'skipped', detail: 'Empty message', next };
      const buttons = parseInteractiveButtons(cfg.buttons);
      if (!buttons.options.length) return { outcome: 'skipped', detail: 'Add at least one button', next };
      if (dry) return ok(`Would send an interactive ${label} message with ${buttons.options.length} button(s) and wait for a tap`);
      const conv = await db.get('SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel=? ORDER BY id DESC LIMIT 1', [W, run.project_id, c.id, channel]);
      if (!conv) return { outcome: 'skipped', detail: `The contact has no ${label} conversation`, next };
      let r;
      try { r = await dmW24.reply(scope, { conversation_id: conv.id, body: text, options: buttons.options }); }
      catch (e) { return { outcome: 'blocked', detail: `Interactive ${label} message not sent: ${String(e.message || e).slice(0, 160)}`, next }; }
      if (!r.sent) return { outcome: 'blocked', detail: `Interactive ${label} message drafted in the conversation; not sent: ${r.reason}`, next };
      const ms = timeoutMs(cfg);
      if (!Number.isFinite(ms) || ms < 60000) return ok(`Interactive ${label} message sent (no wait set)`);
      return { outcome: 'wait', detail: `Interactive ${label} message sent; waiting for a tap`, next, waitUntil: new Date(Date.now() + ms),
        waitFor: { event: SOCIAL_POSTBACK_EVENT, stepId: step.id, timeoutStep: cfg.timeout_to || '' }, ctx: { button_targets: buttons.targets } };
    }
    case 'reply_in_comments': { // Batch R1 GHL-545: a reply under the comment that started this run (the Meta gate decides)
      const text = (await mergeText(String(cfg.text || ''))).slice(0, 1000);
      if (!text) return { outcome: 'skipped', detail: 'Empty reply', next };
      const commentId = String(runCtx.comment_id || runCtx.commentId || '');
      if (!commentId) return { outcome: 'skipped', detail: 'This run did not start from a comment, so there is nothing to reply under', next };
      if (dry) return ok('Would reply under the comment');
      if (!config.crm?.metaEnabled) return { outcome: 'blocked', detail: 'Reply in Comments: not sent, CRM_META_ENABLED is off and no Meta connection is set up', next };
      try { await metaReplyToComment(commentId, text); return ok('Replied under the comment'); }
      catch (e) { return { outcome: 'blocked', detail: `Reply in Comments: not sent (${String(e.message || e).slice(0, 160)})`, next }; }
    }
    case 'text_formatter':
    case 'number_formatter':
    case 'date_time_formatter':
    case 'math_operation':
    case 'array_formatter':
    case 'goal_event':
    case 'split_a_b':
    case 'drip_mode':
    case 'custom_code':
    case 'custom_code_ai':
    case 'marketplace_action':
    case 'create_contact':
    case 'find_contact':
    case 'edit_conversation':
    case 'copy_contact':
    case 'delete_contact':
    case 'modify_contact_engagement_score':
    case 'set_contact_type':
    case 'add_remove_contact_followers':
    case 'log_external_call':
    case 'find_custom_object_record_find_company':
    case 'update_company_or_associated_contact':
    case 'find_opportunity':
    case 'generate_one_time_booking_link':
    case 'book_appointment':
    case 'create_appointment_note':
    case 'google_sheets':
    case 'verify_email': // Batch R1 D-A3-052
    case 'generate_audit_report': // Batch R1 D-A3-055
    case 'add_to_google_analytics':
    case 'add_to_google_adwords':
    case 'add_to_custom_audience_facebook':
    case 'remove_from_custom_audience_facebook':
    case 'facebook_conversion_api':
    {
      const r = await runExtra(step.type, { db, scope, run, step, cfg, c, dry, def, ok, merge: mergeText, to: (t) => target(def, step, t), tz: await tzOf(), vars: runCtx.vars || {}, trigger: runCtx, next });
      return r || { outcome: 'failed', detail: `No executor for ${step.type}`, next: '' };
    }
    default: return (await runMembershipAction(db, scope, run, step, c, { dry, next })) || { outcome: 'failed', detail: `No executor for ${step.type}`, next: '' };
  }
}

// One job = up to `budget` steps of one run, each in its own transaction with its log row.
export async function advance(runId, { budget = 25 } = {}) {
  for (let i = 0; i < budget; i++) {
    const r = await tx(async (db) => {
      const run = await db.get('SELECT * FROM crm_workflow_runs WHERE id=? FOR UPDATE', [runId]);
      if (!run || !['active', 'waiting'].includes(run.status)) return { stop: true };
      if (run.status === 'waiting' && run.next_run_at && new Date(run.next_run_at).getTime() > Date.now() + 500) return { wait: new Date(run.next_run_at) };
      // 247: a run that waited for a reply or an event wakes here, either because the event came (wait_result='event',
      // set by resumeWaiters) or because the deadline passed. It takes the matching path and logs which one.
      if (run.status === 'waiting' && run.wait_event) {
        let happened = run.wait_result === 'event';
        if (run.wait_event === CONDITION_EVENT) { // W4.3 D-A3-035: re-check the condition at each poll; the deadline ends the wait
          const v2 = await db.get('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=? AND project_id=?', [run.version_id, run.workspace_id, run.project_id]);
          const cstep = parseDef(v2?.definition).steps?.find((s) => s.id === run.wait_step_id);
          const deadline = Number(parseDef(run.context).wait_deadline) || 0;
          const holds = cstep ? await condition(db, { workspaceId: run.workspace_id, projectId: run.project_id, userId: null }, run, cstep.config || {}) : false;
          if (!holds && Date.now() < deadline) {
            const again = new Date(Math.min(deadline, Date.now() + CONDITION_POLL_MINUTES * 60000));
            await db.run('UPDATE crm_workflow_runs SET next_run_at=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [again, run.id, run.workspace_id]);
            return { wait: again };
          }
          happened = !!holds;
        }
        const label = run.wait_event === REPLY_EVENT ? 'a reply' : run.wait_event === lf.TEAM_REPLY_EVENT ? 'a team reply' : run.wait_event === CONDITION_EVENT ? 'the condition' : (run.wait_event === SOCIAL_POSTBACK_EVENT || run.wait_event === WA_BUTTON_EVENT) ? 'a button tap' : (WAIT_EVENTS[run.wait_event] || run.wait_event);
        let to = happened || !run.wait_timeout_step ? run.current_step : run.wait_timeout_step === 'end' ? '' : run.wait_timeout_step;
        // Batch R1 GHL-543/544: the tapped button names its own step (resumeButtonWaiters stored it on the run's context)
        if (happened && (run.wait_event === SOCIAL_POSTBACK_EVENT || run.wait_event === WA_BUTTON_EVENT)) { const bs = String(parseDef(run.context).button_step || ''); if (bs) to = bs; }
        await db.run('INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)',
          [run.workspace_id, run.project_id, run.id, run.seq, run.wait_step_id || run.current_step || '', 'wait', happened ? 'resumed' : 'timeout', (happened ? `Resumed: ${label}` : `Timed out waiting for ${label}${run.wait_timeout_step ? '; took the timeout path' : '; carried on'}`).slice(0, 500)]);
        await db.run("UPDATE crm_workflow_runs SET status=?, next_run_at=NULL, current_step=?, wait_event=NULL, wait_step_id=NULL, wait_timeout_step=NULL, wait_result=NULL, seq=seq+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [to ? 'active' : 'done', to, run.id, run.workspace_id]);
        return to ? {} : { stop: true };
      }
      const version = await db.get('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=? AND project_id=?', [run.version_id, run.workspace_id, run.project_id]);
      const def = parseDef(version?.definition);
      const step = def.steps?.find((s) => s.id === run.current_step);
      if (!step) { await db.run("UPDATE crm_workflow_runs SET status='done', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [run.id]); return { stop: true }; }
      if (run.seq >= MAX_SEQ) {
        await db.run("UPDATE crm_workflow_runs SET status='failed', last_error='Step limit reached (loop?)' WHERE id=?", [run.id]);
        return { stop: true };
      }
      const scope = { workspaceId: run.workspace_id, projectId: run.project_id, userId: null };
      const res = await executeStep(db, scope, run, step, def);
      await db.run('INSERT INTO crm_workflow_step_log (workspace_id, project_id, run_id, seq, step_id, step_type, outcome, detail) VALUES (?,?,?,?,?,?,?,?)', [run.workspace_id, run.project_id, run.id, run.seq, step.id, step.type, res.outcome, String(res.detail || '').slice(0, 500)]);
      if (res.vars || res.ctx || res.setContact != null || res.setCompany != null || res.setRecord != null) { // wave 2 lane 9: outputs, the opportunity found, a switch of contact or company
        let ctx2 = { ...parseDef(run.context), ...(res.ctx || {}) };
        if (res.vars) ctx2 = T.mergeVars(ctx2, res.vars);
        let text = JSON.stringify(ctx2);
        while (text.length > 60000 && ctx2.vars && Object.keys(ctx2.vars).length) { delete ctx2.vars[Object.keys(ctx2.vars)[0]]; text = JSON.stringify(ctx2); }
        await db.run(`UPDATE crm_workflow_runs SET context=?${res.setContact != null ? ', contact_id=?' : ''}${res.setCompany != null ? ', company_id=?' : ''}${res.setRecord != null ? ', record_id=?' : ''} WHERE id=? AND workspace_id=?`,
          [text, ...(res.setContact != null ? [res.setContact] : []), ...(res.setCompany != null ? [res.setCompany] : []), ...(res.setRecord != null ? [res.setRecord] : []), run.id, run.workspace_id]);
      }
      // Batch R1 D-A3-003: a step marked as a parallel branch starts a child run down the detached chain for the same
      // contact, beside this run. INSERT IGNORE on the branch key makes a second pass over the step harmless.
      if (r1On('workflowParallelBranches') && isBranchStep(step) && res.outcome !== 'failed') {
        const childCtx = { ...parseDef(run.context), branch_of: run.id };
        const ins = await db.run(`INSERT IGNORE INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, job_id, company_id, event_key, trigger_type, context, current_step, record_id, parent_run_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [run.workspace_id, run.project_id, run.workflow_id, run.version_id, run.contact_id, run.job_id, run.company_id, branchChildKey(run.id, step.id), run.trigger_type, JSON.stringify(childCtx), step.config.branch_to, run.record_id ?? null, run.id]);
        if (ins.affectedRows) { const childId = ins.insertId; db.after(() => enqueue(RUN_JOB, { key: `run:${childId}`, runId: childId }, { workspaceId: run.workspace_id, dedupe: true })); }
      }
      if (PREMIUM.has(step.type) && res.outcome === 'ok') await meterIn(db, scope, step.type); // GHL-416: premium steps are counted per month
      if (res.outcome === 'failed') {
        await db.run("UPDATE crm_workflow_runs SET status='failed', last_error=?, seq=seq+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [String(res.detail).slice(0, 500), run.id]);
        // lane G D-A3-013: tell the team (flag off: nothing). After this commit, in its own retried transaction: the throttle row lock must never
        // roll back the failed status, the step log and seq written above.
        if (wg.gOn('workflowErrorAlerts') && db.after) db.after(() => txRetry((db2) => wg.alertFailure(db2, scope, run, step, res.detail)));
        return { stop: true };
      }
      if (res.waitUntil) {
        const wf = res.waitFor || {};
        await db.run("UPDATE crm_workflow_runs SET status='waiting', next_run_at=?, current_step=?, wait_event=?, wait_step_id=?, wait_timeout_step=?, wait_result=NULL, seq=seq+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?",
          [res.waitUntil, res.next || '', wf.event || null, wf.event ? wf.stepId : null, wf.event ? wf.timeoutStep || '' : null, run.id, run.workspace_id]);
        return { wait: res.waitUntil };
      }
      await db.run('UPDATE crm_workflow_runs SET status=?, next_run_at=NULL, current_step=?, seq=seq+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [res.next ? 'active' : 'done', res.next || '', run.id]);
      return res.next ? {} : { stop: true };
    });
    if (r.stop) return { done: true };
    if (r.wait) return { done: false, next: r.wait };
  }
  return { done: false, next: new Date() };
}

// "Test workflow": walks the draft for one contact without writing anything; stops at the first wait.
export async function simulate(scope, input) {
  const w = await readWorkflow(scope, input.workflow_id);
  const def = validateDefinition(w.draft, { stopKept: w.draft?.settings?.stop_on_response === true, routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all', e13Kept: 'all', triggersKept: 'all', wfSettingsKept: true });
  const c = await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const run = { id: 0, workflow_id: w.id, workspace_id: scope.workspaceId, project_id: scope.projectId, contact_id: c.id, context: '{}', seq: 0 };
  const trace = []; let cur = def.steps[0]?.id;
  for (let i = 0; cur && i < 60; i++) {
    const step = def.steps.find((s) => s.id === cur);
    const res = await executeStep(reader, scope, run, step, def, { dry: true });
    trace.push({ step: step.id, type: step.type, outcome: res.outcome, detail: res.detail });
    if (res.vars) run.context = JSON.stringify(T.mergeVars(parseDef(run.context), res.vars)); // later steps of the test see what earlier ones produced
    if (res.ctx) run.context = JSON.stringify({ ...parseDef(run.context), ...res.ctx });
    if (res.setContact != null) run.contact_id = res.setContact;
    if (res.setRecord != null) run.record_id = res.setRecord;
    if (res.waitUntil) { trace.push({ step: res.next || '(end)', type: 'resume', outcome: 'wait', detail: 'Resumes after the wait; the test stops here' }); break; }
    if (res.outcome === 'failed') break;
    // Batch R1 D-A3-004: a test run never spawns a branch child; it follows the branch's default path instead.
    cur = isBranchStep(step) && step.config.default_to && def.steps.some((s) => s.id === step.config.default_to) ? step.config.default_to : res.next;
  }
  return { trace, writes: 0 };
}

// Batch R1 D-A3-061: 'Send test to me'. Renders one Send Email step of the DRAFT for a sample contact (or with no
// contact) and mails it to the signed-in user through the internal mailer — never to the contact, and never through
// the customer send gate. Attachments on the step are named in the test mail; library files ride for real when small.
export async function sendStepTest(scope, input) {
  if (!r1On('workflowEmailAttachments')) fail(409, 'Sending a test is off on this server (CRM_WORKFLOW_EMAIL_ATTACHMENTS is not set).');
  const w = await readWorkflow(scope, input.workflow_id, { forWrite: true });
  const def = validateDefinition(w.draft, { stopKept: w.draft?.settings?.stop_on_response === true, routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all', e13Kept: 'all', triggersKept: 'all', wfSettingsKept: true });
  const step = def.steps.find((s) => s.id === String(input.step_id || ''));
  if (!step || step.type !== 'draft_email') fail(404, 'Email step not found in the draft');
  const user = await one('SELECT email FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [scope.userId ?? 0, scope.workspaceId]);
  if (!user?.email) fail(400, 'Your account has no email address to send the test to');
  if (!mailConfigured()) fail(409, 'Mail is not configured on this server (SMTP)');
  const c = input.contact_id ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]) : null;
  if (input.contact_id && !c) fail(404, 'Sample contact not found');
  const run = { id: 0, workflow_id: w.id, workspace_id: scope.workspaceId, project_id: scope.projectId, contact_id: c?.id ?? null, context: '{}', seq: 0 };
  const mergeText = makeMergeText(reader, scope, run, c, {});
  const subject = (await mergeText(String(step.config.subject || ''))).slice(0, 200);
  const body = (await mergeText(String(step.config.body || ''))).slice(0, 10000);
  const pa = parseAttachments(String(step.config.attachments || ''));
  const note = pa.list.length ? `\n\nAttachments on this step: ${pa.list.map((a) => (a.kind === 'media' ? `media file ${a.id}` : a.url)).join(', ')}` : '';
  const paused = await workspaceHold(scope.workspaceId, 'crm_outbound_email');
  if (paused) fail(409, paused);
  const r = await sendMail({ to: user.email, subject: `[Test] ${subject || step.id}`, text: `${body}${note}` });
  if (!r.sent) fail(502, r.reason || 'The test mail was not sent');
  return { sent: true, to: user.email };
}

export async function listRuns(scope, workflowId, { status, fromTs, toTs } = {}) {
  const args = [scope.workspaceId, scope.projectId, idOf(workflowId, 'Workflow')]; let w = '';
  if (status && ['active', 'waiting', 'done', 'failed', 'cancelled'].includes(status)) { w = ' AND r.status=?'; args.push(status); }
  if (fromTs) { w += ' AND r.created_at>=?'; args.push(fromTs); } // W4.5 GHL-399: only with CRM_WORKFLOW_HISTORY_FILTERS (the route passes these)
  if (toTs) { w += ' AND r.created_at<?'; args.push(toTs); }
  return q(`SELECT r.id, r.contact_id, r.job_id, COALESCE(c.name, j.job_code, '') AS contact_name, j.job_code, r.status, r.current_step, r.trigger_type, r.next_run_at, r.last_error, r.created_at, r.updated_at
    FROM crm_workflow_runs r LEFT JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id LEFT JOIN field_jobs j ON j.id=r.job_id AND j.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.workflow_id=?${w} ORDER BY r.id DESC LIMIT 200`, args);
}
export async function stepLog(scope, workflowId, runId = null) {
  const args = [scope.workspaceId, scope.projectId, idOf(workflowId, 'Workflow')]; let w = '';
  if (runId) { w = ' AND l.run_id=?'; args.push(idOf(runId, 'Enrollment')); }
  return q(`SELECT l.run_id, l.seq, l.step_id, l.step_type, l.outcome, l.detail, l.created_at, c.name AS contact_name FROM crm_workflow_step_log l
    JOIN crm_workflow_runs r ON r.id=l.run_id AND r.workspace_id=l.workspace_id LEFT JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND r.workflow_id=?${w} ORDER BY l.id DESC LIMIT 300`, args);
}

registerJob(DISPATCH_JOB, async (job) => ({ done: true, result: await dispatch(job.workspace_id) }));
registerJob(RUN_JOB, async (job) => {
  const out = await advance(Number(job.payload.runId));
  if (out.done) return { done: true, result: { runId: job.payload.runId } };
  const next = out.next instanceof Date ? out.next : new Date();
  return { done: false, next: next.toISOString().slice(0, 19).replace('T', ' ') };
});
export { kickWorkflows };

// ---- r12-crm ----
// BUG-057: a workflow can be deleted (owner/admin, confirm=1) once no enrollment is active or waiting; until then the
// answer is Pause (stops new enrollments) and cancel or finish the running ones. Its versions, enrollment history and
// step log go with it; the activity row names who deleted it.
export async function deleteWorkflow(scope, input) {
  confirmDelete(input);
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true, { trashed: true }); // wave 2: Delete forever also works from the trash
    const active = Number((await db.get("SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=? AND status IN ('active','waiting')", [w.id, scope.workspaceId])).n);
    if (active) fail(409, `${quoted(w.name)} has ${active} active enrollment${active === 1 ? '' : 's'}. Pause it to stop new enrollments, cancel or let the running ones finish, then delete it.`);
    await db.run('DELETE l FROM crm_workflow_step_log l JOIN crm_workflow_runs r ON r.id=l.run_id AND r.workspace_id=l.workspace_id WHERE r.workflow_id=? AND r.workspace_id=?', [w.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_workflow_runs WHERE workflow_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_workflow_versions WHERE workflow_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_workflows WHERE id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'workflow.deleted', w.id, `workflow ${quoted(w.name)}`);
    return { deleted: true, id: w.id };
  });
}

// ---- r12-crm (BQ-18) ----
// The workflow canvas (/crm/workflows builder): the draft's steps as nodes with connectors (next, if/else yes and no,
// go to). The step list in draft_definition stays the source of truth that the form builder edits; the canvas reads it
// and writes back only the ORDER of the steps (which is the run order: nextInOrder) and node positions
// (crm_workflows.canvas_layout, migration 132). Steps that send messages, call webhooks or run AI keep the reason
// they are blocked, and the canvas cannot switch them on: the executor never runs them while their flag is off.
export const CANVAS_NODE = { w: 220, h: 64, gapY: 46, x0: 40, y0: 24 };
const parseLayout = (v) => { try { const o = typeof v === 'string' ? JSON.parse(v || '{}') : v || {}; return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch { return {}; } };
// Why a step cannot reach anyone today, in the words the run log uses; '' when it runs.
export function blockedReason(type, { emailOn = false, hasEndpoint = false } = {}) {
  const kind = stepKind(type);
  if (!kind) return `Unknown step ${String(type).slice(0, 48)}`;
  if (kind.status === 'blocked') return `${kind.label}: not sent, ${kind.flag || 'provider'} is off and no adapter is installed`;
  if (PHONE_STEP_TYPES.has(type)) return phoneBlockedReason(type, kind.label); // lane 16
  if (type === 'draft_email' && config.crm?.workflowEmailSend) return emailOn ? '' : `${kind.label}: drafted only, ${OFF_DETAIL}`; // W4.2 GHL-531
  if (type === 'draft_sms' || type === 'draft_email') return `${kind.label}: drafted in the conversation, not sent (${sendingStatus().reason})`;
  if (['send_invoice', 'send_estimate', 'send_receipt'].includes(type) && !emailOn) return `${kind.label}: ${OFF_DETAIL}`;
  if (type === 'webhook_custom_webhook' && !hasEndpoint) return `${kind.label}: no active webhook endpoint (Automation > Connections)`;
  if ((type === 'custom_code' || type === 'custom_code_ai') && !config.crm?.codeEnabled) return `${kind.label}: not run, CRM_WORKFLOW_CODE_ENABLED is off on this server`;
  if (MARKETING[type]) { const why = marketingBlockedWhy(type); if (why) return `${kind.label}: not sent, ${why}`; }
  return '';
}
function canvasEdges(def) {
  const ids = new Set(def.steps.map((s) => s.id));
  const to = (s, t) => (t === 'end' ? '' : t && ids.has(t) ? t : t ? '' : nextInOrder(def, s));
  const out = [];
  for (const s of def.steps) {
    const c = s.config || {};
    if (s.type === 'end') continue;
    if (s.type === 'if_else' || s.type === 'whatsapp_window_check') { out.push({ from: s.id, to: to(s, c.then), kind: 'yes' }, { from: s.id, to: to(s, c.else), kind: 'no' }); continue; }
    if (s.type === 'go_to') { out.push({ from: s.id, to: to(s, c.target), kind: 'goto' }); continue; }
    if (s.type === 'router') { for (const r of w44.routerRules(c)) out.push({ from: s.id, to: to(s, r.then), kind: 'rule' }); out.push({ from: s.id, to: to(s, c.else), kind: 'no' }); continue; }
    if (s.type === 'loop') { out.push({ from: s.id, to: to(s, c.body), kind: 'next' }, { from: s.id, to: to(s, c.done), kind: 'no' }); continue; } // lane F D-A3-050
    if (s.type === 'wait' && c.timeout_to) { out.push({ from: s.id, to: nextInOrder(def, s) || null, kind: 'next' }, { from: s.id, to: to(s, c.timeout_to), kind: 'timeout' }); continue; } // 247
    const n = nextInOrder(def, s);
    if (n) out.push({ from: s.id, to: n, kind: 'next' });
  }
  return out.map((e) => ({ ...e, to: e.to || null })); // to null = the workflow ends there
}
export async function canvasFor(scope, w) {
  const def = w.draft || parseDef(w.draft_definition);
  const layout = parseLayout(w.canvas_layout);
  const emailOn = await outboundEmailOn(null, scope.workspaceId);
  const hasEndpoint = !!(await one('SELECT id FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 LIMIT 1', [scope.workspaceId, scope.projectId]));
  const N = CANVAS_NODE;
  const nodes = (def.steps || []).map((s, i) => {
    const reason = blockedReason(s.type, { emailOn, hasEndpoint });
    const p = layout[s.id];
    const auto = { x: N.x0, y: N.y0 + (i + 1) * (N.h + N.gapY) };
    return { id: s.id, type: s.type, label: stepKind(s.type)?.label || s.type, order: i + 1, blocked: !!reason, reason, disabled: !!s.disabled,
      summary: Object.entries(s.config || {}).map(([k, v]) => `${k}: ${v}`).join(' · ').slice(0, 160),
      x: Number.isFinite(p?.x) ? p.x : auto.x, y: Number.isFinite(p?.y) ? p.y : auto.y, placed: !!p };
  });
  const trigger = def.trigger?.type || '';
  // Batch R1 D-A3-006/009: on the free canvas the sticky notes are nodes too (their x/y ride in the definition).
  const stickies = r1On('workflowFreeCanvas') ? (def.stickies || []).map((s) => ({ id: s.id, text: s.text, color: s.color, x: Number.isFinite(s.x) ? s.x : null, y: Number.isFinite(s.y) ? s.y : null })) : undefined;
  return { workflow_id: w.id, revision: w.revision, node: N, trigger: { type: trigger, label: TRIGGERS.get(trigger)?.label || (trigger ? trigger : 'No trigger yet'), x: N.x0, y: N.y0 },
    nodes, edges: canvasEdges({ steps: def.steps || [] }), ...(stickies ? { stickies, free_canvas: true } : {}) };
}
const listOf = (v) => {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.map(String);
  const s = String(v).trim();
  if (s.startsWith('[')) { const a = JSON.parse(s); if (!Array.isArray(a)) fail(400, 'Expected a list'); return a.map(String); }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
};
const objOf = (v) => { if (v == null || v === '') return {}; const o = typeof v === 'string' ? JSON.parse(v) : v; if (!o || typeof o !== 'object') fail(400, 'Positions must be an object'); return o; };
const clampPos = (n) => Math.max(-10000, Math.min(10000, Math.round(Number(n))));
// POST action save-canvas: { workflow_id, revision, order: [step ids] (every step once), positions: { id: {x, y} },
// steps: [{ id, x, y, enabled? }] (a canvas may send its nodes instead), enable: [ids] }. Only order and positions are
// written. Asking to enable a blocked step is 409 with its reason; a type or config change is 400 (use the form builder).
export async function saveCanvas(scope, input) {
  const order = input.order === undefined ? null : listOf(input.order);
  const positions = objOf(input.positions);
  const nodes = input.steps === undefined ? [] : (typeof input.steps === 'string' ? JSON.parse(input.steps || '[]') : input.steps);
  if (!Array.isArray(nodes)) fail(400, 'steps must be a list of canvas nodes');
  const enable = listOf(input.enable);
  return tx(async (db) => {
    const w = await ownedWorkflow(db, scope, input.workflow_id, true);
    if (input.revision != null && input.revision !== '' && Number(input.revision) !== w.revision) fail(409, 'This workflow changed. Refresh before saving.');
    const def = validateDefinition(w.draft_definition, { stopKept: parseDef(w.draft_definition).settings?.stop_on_response === true, routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all', e13Kept: 'all', triggersKept: 'all', wfSettingsKept: true });
    const byId = new Map(def.steps.map((s) => [s.id, s]));
    const emailOn = await outboundEmailOn(db, scope.workspaceId);
    const hasEndpoint = !!(await db.get('SELECT id FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 LIMIT 1', [scope.workspaceId, scope.projectId]));
    const refuseBlocked = (id) => {
      const s = byId.get(String(id));
      if (!s) fail(404, `Step ${String(id).slice(0, 40)} is not in this workflow`);
      const why = blockedReason(s.type, { emailOn, hasEndpoint });
      if (why) fail(409, `Step ${def.steps.indexOf(s) + 1} (${s.id}) stays blocked and the canvas cannot turn it on. ${why}.`);
    };
    for (const id of enable) refuseBlocked(id);
    for (const n of nodes) {
      if (!n || typeof n !== 'object') fail(400, 'Each canvas node needs an id');
      const s = byId.get(String(n.id));
      if (!s) fail(404, `Step ${String(n.id).slice(0, 40)} is not in this workflow`);
      if (n.enabled === true || n.enabled === '1' || n.status === 'live' || n.blocked === false) refuseBlocked(n.id);
      if ((n.type !== undefined && n.type !== s.type) || (n.config !== undefined && JSON.stringify(n.config) !== JSON.stringify(s.config))) fail(400, `The canvas moves steps; change step ${s.id}'s type or settings in the step form below it.`);
      if (n.x !== undefined || n.y !== undefined) positions[s.id] = { x: n.x, y: n.y };
    }
    // Batch R1 D-A3-009: Tidy up lays every step out on a grid (the positions are the canvas_layout, as always).
    if (r1On('workflowFreeCanvas') && (input.tidy === true || input.tidy === 'yes' || input.tidy === '1')) Object.assign(positions, tidyLayout(def.steps));
    // Batch R1 D-A3-006: a sticky's place rides in the definition; a canvas save may move the stickies too.
    const stickyPos = objOf(input.sticky_positions);
    let defForSave = def;
    if (r1On('workflowFreeCanvas') && Object.keys(stickyPos).length && Array.isArray(def.stickies)) {
      defForSave = { ...def, stickies: def.stickies.map((s) => { const p = cleanPosition(stickyPos[s.id]); return p ? { ...s, x: p.x, y: p.y } : s; }) };
    }
    let steps = def.steps;
    if (order) {
      if (order.length !== steps.length || new Set(order).size !== order.length || order.some((id) => !byId.has(id))) fail(400, 'The order must list every step of the draft exactly once');
      steps = order.map((id) => byId.get(id));
    }
    const layout = parseLayout(w.canvas_layout);
    for (const [id, p] of Object.entries(positions)) {
      if (!byId.has(id)) fail(404, `Step ${String(id).slice(0, 40)} is not in this workflow`);
      if (!p || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y))) fail(400, `Position of ${id} needs numbers x and y`);
      layout[id] = { x: clampPos(p.x), y: clampPos(p.y) };
    }
    for (const id of Object.keys(layout)) if (!byId.has(id)) delete layout[id];
    const next = validateDefinition({ ...defForSave, steps }, { stopKept: def.settings?.stop_on_response === true, routersKept: 'all', loopsKept: 'all', teamWaitsKept: 'all', e13Kept: 'all', triggersKept: 'all', wfSettingsKept: true });
    const changed = JSON.stringify(next.steps.map((s) => s.id)) !== JSON.stringify(def.steps.map((s) => s.id));
    await db.run(`UPDATE crm_workflows SET draft_definition=?, canvas_layout=?${changed ? ', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3)' : ''} WHERE id=?`, [JSON.stringify(next), JSON.stringify(layout), w.id]);
    if (changed) await activity(db, scope, 'workflow.reordered', w.id, `${w.name}: ${next.steps.map((s) => s.id).join(' > ')}`.slice(0, 500));
    return { id: w.id, revision: w.revision + (changed ? 1 : 0), order: next.steps.map((s) => s.id), positions: layout };
  });
}

// ---- 247 (canvas editor) ----
// The builder page edits the SAME definition the form builder and save-json edit: { trigger, steps: [{ id, type, config,
// next?, disabled?, name? }] }. There is no second format. Saving goes through saveDraft -> validateDefinition, so a
// definition the form would refuse is refused here with the same message. The save also returns the publish-time
// problems (stepConfigErrors) so the canvas can mark the steps that are not finished yet; a draft may stay incomplete.
export async function saveBuilder(scope, input) {
  const saved = await saveDraft(scope, { workflow_id: input.workflow_id, revision: input.revision, definition: input.definition });
  const w = await readWorkflow(scope, saved.id);
  return { ...saved, definition: w.draft, problems: stepConfigErrors(w.draft), ...(w44.w44On('workflowResolveErrors') ? { problem_list: problemListFor(w.draft) } : {}) };
}
// W4.4 D-A3-012: every unfinished step with its id and number (the Resolve errors panel). The same checks as publish; a draft may stay incomplete.
export const problemListFor = (def) => w44.problemList(def, stepConfigErrors);

// What the picker may offer: the engine's own catalogue, minus anything it cannot run. A live action must have an
// executor (a `case` in executeStep, checked by test/crm.workflow-builder.pure.test.js); a flag-gated one is offered
// badged with the flag, and runs as "blocked" exactly as it does from the form; planned ones are never offered.
export function builderCatalogue({ emailOn = false, hasEndpoint = false } = {}) {
  const actions = [...ACTIONS.values()].filter((a) => (a.status === 'live' || a.status === 'blocked') && (a.key !== 'issue_certificate' || issueCertificateOn()) && (a.key !== 'issue_badge' || issueBadgeOn()) && (a.key !== 'notify_member' || notifyMemberOn()) && (a.key !== 'router' || w44.w44On('workflowRouter')) && (a.key !== 'loop' || lf.lfOn('workflowLoop')) && (a.key !== 'associate_records' || eOn('workflowRecordLinks'))).map((a) => ({
    key: a.key, label: a.label, category: a.category || 'Other', what: a.what || '', status: a.status, flag: a.flag || '',
    note: a.status === 'live' ? blockedReason(a.key, { emailOn, hasEndpoint }) : '', hasSettings: (STEP_FIELDS[a.key] || []).length > 0,
  }));
  actions.push({ key: 'end', label: 'End workflow', category: 'Internal Tools', what: 'Finishes the workflow for this contact.', status: 'live', flag: '', note: '', hasSettings: false });
  const triggers = [...TRIGGERS.values()].filter((t) => t.status === 'live' && (t.flag !== 'CRM_EVENTS' || config.crm.events) && (t.key !== 'client_portal_file_uploaded' || eOn('workflowPortalUpload'))).map((t) => ({ key: t.key, label: t.label, category: t.category || 'Other', what: t.what || '' }));
  return { actions, triggers };
}
export const triggerFiltersView = () => withE13Filters(TRIGGER_FILTERS); // lane E: this lane's filter keys only while their flags are on
// The part of the builder's model that does not depend on the database (the harness for the browser check uses it too).
export function builderStatic(opts = {}) {
  return {
    catalogue: builderCatalogue(opts), stepFields: STEP_FIELDS, required: REQUIRED, waitFieldShow: WAIT_FIELD_SHOW, triggerFilters: withE13Filters(TRIGGER_FILTERS), hiddenFields: ['then', 'else', 'timeout_to', ...w44.routerPointerKeys()],
    waitModes: Object.fromEntries(Object.entries(WAIT_MODE_LABELS).filter(([m]) => shownModes().includes(m))), waitEvents: WAIT_EVENTS, dateSources: DATE_SOURCES,
  };
}
// W4.4 D-A3-012 (run time): the newest failure per step of this workflow's runs in this project, RUN_ERROR_DAYS back.
// Lane F GHL-548: the newest Custom Webhook requests this workflow made (host, method, outcome). Read only; this project only.
export async function webhookDeliveries(scope, workflowId, { limit = lf.LOG_PAGE } = {}) {
  const rows = await q('SELECT * FROM crm_custom_webhook_log WHERE workspace_id=? AND project_id=? AND workflow_id=? ORDER BY id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Number(workflowId) || 0, Math.min(Math.max(Number(limit) || lf.LOG_PAGE, 1), 200)]);
  return rows.map(lf.cleanDelivery);
}
async function runErrorsOf(scope, workflowId) {
  const since = new Date(Date.now() - w44.RUN_ERROR_DAYS * 86400000);
  // A failed step always ends its run as 'failed' and stamps updated_at, so the runs are found by the (workspace, project, workflow, status)
  // index first; the newest failure per step comes from one grouped read, so a step that failed many times cannot hide the others.
  const rows = await q(`SELECT l.step_id, l.detail, l.created_at FROM crm_workflow_step_log l
    JOIN (SELECT MAX(l2.id) AS id FROM crm_workflow_step_log l2
      JOIN crm_workflow_runs r ON r.id=l2.run_id AND r.workspace_id=l2.workspace_id AND r.project_id=l2.project_id
      WHERE r.workspace_id=? AND r.project_id=? AND r.workflow_id=? AND r.status='failed' AND r.updated_at>=?
        AND l2.workspace_id=? AND l2.project_id=? AND l2.outcome='failed' AND l2.created_at>=?
      GROUP BY l2.step_id LIMIT 200) m ON m.id=l.id
    WHERE l.workspace_id=? AND l.project_id=? ORDER BY l.id DESC`, [scope.workspaceId, scope.projectId, workflowId, since, scope.workspaceId, scope.projectId, since, scope.workspaceId, scope.projectId]);
  return w44.runErrorsFrom(rows);
}
export async function builderFor(scope, w, lookups = {}, more = {}) {
  const emailOn = await outboundEmailOn(null, scope.workspaceId);
  const hasEndpoint = !!(await one('SELECT id FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 LIMIT 1', [scope.workspaceId, scope.projectId]));
  const def = w.draft || parseDef(w.draft_definition);
  const dateFields = await q("SELECT field_key, label FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type='contact' AND field_type='date' ORDER BY position, id LIMIT 100", [scope.workspaceId, scope.projectId]);
  const stat = builderStatic({ emailOn, hasEndpoint });
  // i18n-es-residual: the browser picker shows catalogue names — localize label/category for the
  // page language (display only; keys, statuses and step definitions stay canonical English).
  if (scope.lang && scope.lang !== 'en') {
    const tr = translator(scope.lang);
    const loc = (x) => ({ ...x, label: tr(x.label), category: tr(x.category) });
    stat.catalogue = { triggers: stat.catalogue.triggers.map(loc), actions: stat.catalogue.actions.map(loc) };
  }
  return {
    workflow_id: w.id, revision: w.revision, name: w.name, status: w.status, published: !!w.published_version_id, definition: w44.w44On('workflowStickyNotes') ? (w44.w44On('workflowNotes') ? def : w44.stripNotes(def, { keepStickies: true })) : w44.stripStickies(w44.w44On('workflowNotes') ? def : w44.stripNotes(def)), // flag off: stored notes and sticky notes are neither shown nor sent to the page
    problems: stepConfigErrors(def), ...stat,
    ...(w44.w44On('workflowRunErrors') ? { run_errors: await runErrorsOf(scope, w.id) } : {}), // W4.4 D-A3-012 (run time)
    ...(wg.gOn('workflowStats') ? { stats: await wg.canvasStats(scope, w.id), trigger_line: wg.narrateTrigger(TRIGGERS.get(def.trigger?.type)?.label || '', def.trigger?.filters) } : {}), // lane G GHL-402, D-A3-014
    ...(lf.lfOn('webhookLog') ? { webhook_deliveries: await webhookDeliveries(scope, w.id) } : {}), // lane F GHL-548
    dateFields: dateFields.map((f) => ({ key: `custom.${f.field_key}`, label: f.label })), lookups, project_id: scope.projectId, ...more, // wave 2: autosave flag, AI helper state
    // W4.4: these keys exist only when their flag is on, so a page with every flag off gets the same model as before
    ...(w44.w44On('workflowResolveErrors') ? { problem_list: problemListFor(def) } : {}),
    ...(w44.w44Features() ? { w44: { ...w44.w44Features(), customUrl: !!scope.customUrl } } : {}), // customUrl: may copy or paste a webhook step with its own request
  };
}

// JSON for a <script type="application/json"> block: < > & and the two JS line separators become \uXXXX escapes, so
// no text a user typed (a step name, a note) can close the tag or start a new one. The page reads it with JSON.parse.
export function scriptJson(value) {
  const bs = String.fromCharCode(92);
  return JSON.stringify(value)
    .replace(/</g, `${bs}u003c`).replace(/>/g, `${bs}u003e`).replace(/&/g, `${bs}u0026`)
    .replace(new RegExp(String.fromCharCode(0x2028), 'g'), `${bs}u2028`).replace(new RegExp(String.fromCharCode(0x2029), 'g'), `${bs}u2029`);
}


// ---------- Scheduler trigger (GHL-436) ----------
// A published workflow whose trigger is `scheduler` has one crm_workflow_schedules row holding its next fire time. A worker job
// (every minute, while any is due) starts one run with no contact, job or company per due schedule, then moves the row to the
// next fire. A server that was down fires once on return, never once per missed time.
export const SCHEDULE_JOB = 'crm_wf_schedule';
async function syncSchedule(db, scope, workflowId, filters) {
  if (!filters) { await db.run('DELETE FROM crm_workflow_schedules WHERE workflow_id=? AND workspace_id=?', [workflowId, scope.workspaceId]); return; }
  const tz = resolveTz(null, (await db.get('SELECT timezone FROM workspaces WHERE id=?', [scope.workspaceId]))?.timezone);
  const at = T.nextFire(filters, Date.now(), tz);
  if (at == null) { await db.run('DELETE FROM crm_workflow_schedules WHERE workflow_id=? AND workspace_id=?', [workflowId, scope.workspaceId]); return; } // W4.1: its stop-on day has passed
  await db.run('INSERT INTO crm_workflow_schedules (workspace_id, project_id, workflow_id, next_fire_at, fired_count) VALUES (?,?,?,?,0) ON DUPLICATE KEY UPDATE next_fire_at=VALUES(next_fire_at), project_id=VALUES(project_id), fired_count=0', [scope.workspaceId, scope.projectId, workflowId, new Date(at)]);
}
export async function runSchedules({ now = new Date(), limit = 100 } = {}) {
  const due = await q('SELECT id, workspace_id FROM crm_workflow_schedules WHERE workspace_id>0 AND next_fire_at<=? ORDER BY next_fire_at LIMIT ?', [now, limit]);
  let fired = 0;
  for (const d of due) {
    fired += await tx(async (db) => {
      const row = await db.get('SELECT * FROM crm_workflow_schedules WHERE id=? AND workspace_id=? FOR UPDATE', [d.id, d.workspace_id]);
      if (!row || new Date(row.next_fire_at).getTime() > now.getTime()) return 0;
      const w = await db.get("SELECT w.*, v.id AS vid, v.definition FROM crm_workflows w JOIN crm_workflow_versions v ON v.id=w.published_version_id WHERE w.id=? AND w.workspace_id=? AND w.status='published' AND w.deleted_at IS NULL AND w.trigger_type='scheduler'", [row.workflow_id, row.workspace_id]);
      if (!w) { await db.run('DELETE FROM crm_workflow_schedules WHERE id=? AND workspace_id=?', [row.id, row.workspace_id]); return 0; }
      const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: null };
      const def = parseDef(w.definition);
      const tz = resolveTz(null, (await db.get('SELECT timezone FROM workspaces WHERE id=?', [row.workspace_id]))?.timezone);
      const fireAt = new Date(row.next_fire_at).getTime();
      const runId = await enrollTx(db, scope, w, { id: w.vid, definition: w.definition }, { system: true }, `sched:${fireAt}`, 'scheduler', { scheduled_for: new Date(fireAt).toISOString() });
      // W4.1 D-A3-046: stop_after counts the fires; a schedule past its stop-on day or count ends and its row is removed (publishing again restarts it).
      const fired = Number(row.fired_count || 0) + 1;
      const stopAfter = Number(def.trigger.filters?.stop_after) || 0;
      const nextAt = stopAfter && fired >= stopAfter ? null : T.nextFire(def.trigger.filters, Math.max(now.getTime(), fireAt), tz);
      if (nextAt == null) await db.run('DELETE FROM crm_workflow_schedules WHERE id=? AND workspace_id=?', [row.id, row.workspace_id]);
      else await db.run('UPDATE crm_workflow_schedules SET next_fire_at=?, last_fired_at=?, fired_count=? WHERE id=? AND workspace_id=?', [new Date(nextAt), new Date(fireAt), fired, row.id, row.workspace_id]);
      return runId ? 1 : 0;
    });
  }
  return { due: due.length, fired };
}
// Called by the worker's scheduler once a minute; a job is queued only while something is due.
export async function enqueueWorkflowSchedules(now = new Date()) {
  const any = await one('SELECT id FROM crm_workflow_schedules WHERE workspace_id>0 AND next_fire_at<=? LIMIT 1', [now]);
  if (!any) return null;
  return enqueue(SCHEDULE_JOB, { key: `sch:${now.toISOString().slice(0, 16)}` }, { dedupe: true });
}
registerJob(SCHEDULE_JOB, async () => ({ done: true, result: await runSchedules() }));
// W4.3 GHL-548: the job behind a webhook step with its own URL. It rebuilds the request from the run's published definition, so the
// owner's headers are not copied into the job row. Every read is scoped by workspace and project.
export function mergeFor(db, scope, run, c) {
  const fill = makeMergeText(db, scope, run, c, parseDef(run.context));
  const done = new Map();
  return async (text) => { if (!done.has(text)) done.set(text, await fill(text)); return done.get(text); };
}
export async function runCustomWebhookJob(job, { lookup, request, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!w43On('customWebhook')) return { done: true, result: { skipped: true, error: 'Custom webhook URL is turned off' } };
  const paused = await workspaceHold(job.workspace_id, 'crm_workflow_webhooks');
  if (paused) return { done: true, result: { skipped: true, error: paused } };
  const p = job.payload || {};
  const scope = { workspaceId: Number(job.workspace_id), projectId: Number(p.projectId) || 0, userId: null };
  const run = await one('SELECT * FROM crm_workflow_runs WHERE id=? AND workspace_id=? AND project_id=?', [Number(p.runId) || 0, scope.workspaceId, scope.projectId]);
  const v = run ? await one('SELECT definition FROM crm_workflow_versions WHERE id=? AND workspace_id=? AND project_id=?', [run.version_id, scope.workspaceId, scope.projectId]) : null;
  const step = v ? parseDef(v.definition).steps?.find((x) => x.id === p.stepId && x.type === 'webhook_custom_webhook') : null;
  if (!step) return { done: true, result: { ok: false, error: 'The webhook step is no longer in this workflow' } };
  if (!['active', 'waiting', 'done'].includes(run.status)) return { done: true, result: { skipped: true, error: `The run is ${run.status}; the request was not sent` } };
  const c = run.contact_id ? await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [run.contact_id, scope.workspaceId, scope.projectId]) : null;
  if (run.contact_id && !c) return { done: true, result: { skipped: true, error: 'The contact no longer exists in this workspace; the request was not sent' } };
  const spec = await buildCustomSpec(step.config || {}, mergeFor(reader, scope, run, c));
  // lane F GHL-548: one log row per request (host, method, outcome; never headers, query, body or reply). A request that could not be built is logged too, with no host.
  const logRow = (method, host, ok, statusCode, error) => (lf.lfOn('webhookLog') ? q('INSERT INTO crm_custom_webhook_log (workspace_id, project_id, workflow_id, run_id, step_id, method, host, ok, status_code, error) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, run.workflow_id ?? null, run.id, String(step.id).slice(0, 40), String(method || '').slice(0, 8), String(host || '').slice(0, 255), ok ? 1 : 0, statusCode ?? null, String(error || '').slice(0, 200)]).catch((e) => console.error('webhook log failed:', e.message)) : null);
  if (spec.error) { await logRow(String((step.config || {}).method || ''), '', false, null, spec.error); return { done: true, result: { ok: false, error: `Custom webhook: ${spec.error}`.slice(0, 200) } }; }
  // Batch R1 GHL-548: a saved credential adds its header here, at send time (the secret is never in the definition the
  // builder sees, never in the job row, and never in the delivery log). A picked credential that is gone stops the send.
  if (r1On('workflowWebhookRetry') && step.config?.credential_id) {
    const cred = await credentialForStep(reader, scope, step.config.credential_id);
    if (!cred) { await logRow(spec.method || 'POST', '', false, null, 'The saved credential is gone'); return { done: true, result: { ok: false, error: 'Custom webhook: the saved credential it names is gone; the request was not sent' } }; }
    const h = credentialHeader(cred.kind, cred.secret, step.config.credential_header);
    spec.headers = [...(spec.headers || []).filter((x) => x.name.toLowerCase() !== h.name.toLowerCase()), { name: h.name, value: h.value }];
  }
  // Batch R1 GHL-548: opt-in retry — up to 3 tries with a growing pause, every try logged like the first.
  const attempts = r1On('workflowWebhookRetry') && step.config?.retry === 'yes' ? 3 : 1;
  let host = ''; try { host = new URL(String(spec.url)).host; } catch { host = ''; }
  let r = null;
  for (let i = 0; i < attempts; i++) {
    if (i) await sleep(i * 1000);
    const hold = w43On('customWebhook') ? await workspaceHold(scope.workspaceId, 'crm_workflow_webhooks') : 'Custom webhook URL is turned off';
    if (hold) {
      await logRow(spec.method || 'POST', host, false, null, hold);
      return { done: true, result: { skipped: true, error: hold } };
    }
    r = await sendCustomRequest(spec, { lookup, request });
    await logRow(spec.method || 'POST', host, r.ok, r.statusCode, attempts > 1 ? `try ${i + 1} of ${attempts}${r.error ? `: ${r.error}` : ''}` : r.error);
    if (r.ok) break;
  }
  return { done: true, result: { ok: r.ok, statusCode: r.statusCode ?? null, error: r.error || '', attempts } };
}
registerJob(CUSTOM_WEBHOOK_JOB, (job) => runCustomWebhookJob(job));
