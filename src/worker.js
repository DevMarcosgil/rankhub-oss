// Standalone worker/scheduler. No HTTP listener and no dependency on a chat session.
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { config, assertProdConfig } from './config.js';
import { migrate, closePool, withAdvisoryLock } from './db.js';
import { tick, recordHeartbeat } from './jobs.js';
import { enqueueDaily, enqueueTimeTriggers } from './jobs/index.js';
import { enqueueMarketReports } from './jobs/market-month.js';
import { enqueueWorkflowSchedules } from './crm/workflows.js'; // wave 2 lane 9: the Scheduler workflow trigger
import { enqueueAuditSchedules, enqueueAiPanelSchedules } from './jobs/schedule.js'; // lane S1: scheduled Site Audit re-crawls (off for customers until a project opts in)
import { weeklyScoreAlerts } from './simple/score-alert.js'; // 262 (iOS spec 4): off until a person ticks the kind
import './jobs/index-e.js';
import './jobs/index-gaps4.js';
import './jobs/gbp_monitor.js';
import './bootstrap.js'; // registers seed_keywords without running provisioning
import './tools/index.js'; // registers toolkit-owned job handlers
import { enqueueRecapDaily } from './field/photo-recap-email.js'; // registers field/photo-recap-daily
import { ensureAssetHealth } from './jobs/asset_health.js';
import { ensureHealthRecompute } from './jobs/crm_health_recompute.js'; // KW Wave 1 F1: nightly database-health refresh
import { ensureScheduleJobIfNeeded as ensureFieldReportSchedules } from './field/reports.js'; // jn108
import { ensurePhotoMirrorSweep } from './jobs/field_photo_mirror.js';
import { ensureQuoteFollowupJobs } from './crm/followups.js';
import './field/gphotos.js'; // photo-inbox 2026-10-23: registers field/gphotos-import (Google Photos Picker copies)
import { ensureSheetSyncJobs } from './field/sheet-sync.js'; // 114: Roofing Books two-way sync (only projects that enabled it)
import { ensureBankSheetJobs } from './books/bank-sheet.js'; // 233: Bank Feed tab per bank account (only accounts that turned it on)
import { ensureRealtySheetJobs } from './books/realty-sheet-sync.js'; // Books PR8: separate 21-tab Realty workbook (off until dry run + owner enable)
import { ensureLsaSyncJobs } from './crm/lsa.js';
import { ensureBulkSmsJobs } from './crm/bulk-sms.js'; // wave 2 lane 18: due bulk SMS items (each goes through the consent and send gate)
import { ensureBulkJobTicks, bulkJobsOn } from './crm/bulk-jobs-w48.js'; // W4.7 lane H: due bulk add-to-workflow jobs (CRM_BULK_JOBS)
import { ensureReviewDripJobs } from './crm/review-ai.js';
import { ensureReviewVelocityJobs } from './crm/review-velocity.js'; // G-07: one deduped review-velocity pass per project per day, only while CRM_REVIEW_VELOCITY=1 // wave 2 lane 18: AI reply drip mode (draft only, off until an agent turns it on)
import { ensureCalendarConnectionJobs } from './crm/calendar-connections.js'; // wave 2 lane 18: Outlook / iCloud busy-time sync for the CRM calendars
import { ensureRentalIcsJobs } from './crm/rental-ics-sync.js'; // Batch R2 D-A2-098: scheduled rental calendar (.ics) fetch per listing with an address; off by default
import { ensureGcalSyncJobs } from './field/gcal-sync.js'; // migration 263: Field two-way Google Calendar sync, every ~10 minutes per enabled account
import { ensureSocialPublishSweep } from './jobs/social_publish.js'; // 2026-10-07: due scheduled posts publish without a hand press // Google LSA leads: Gmail read every 15 min (only projects that turned it on, only with gmail.readonly)
import { ensureSocialPlannerSweep } from './jobs/social_planner.js'; // wave 2 lane 13: one deduped planner pass per 15-minute slot, only when something is set up
import { enqueueChargeRun } from './pm/charges.js'; // realty field RF5: daily rent charges, late-fee drafts, end dates
import { ensurePmFacilityReminderJobs } from './jobs/pm-facility-reminders.js'; // PM Facility Links (895): daily due-card reminder emails (PM_FACILITY_REMINDERS, default off)
import { ensureFlowsScheduleJobs } from './flows/dispatcher-job.js'; // Flows schedule tick (FLOWS_DISPATCHER, default off: enqueues nothing)
import { ensureRoutineScanJobs } from './harness/routines-inbox.js'; // Standing scan routines sweep (FLOWS_ROUTINES, default off: enqueues nothing)
import { ensureHarnessCheckpointJobs } from './harness/checkpoint-job.js'; // Harness Wave 2: daily signed work-log checkpoint (HARNESS_WORKLOG, default off: enqueues nothing)
import { ensureHarnessShiftReviewJobs } from './harness/shift-review.js'; // Harness Wave 5: daily shift-review SOP distillation (HARNESS_SOPS, default off: enqueues nothing)
import { ensureBrainSyncJobs } from './harness/brain/ingest.js'; // Harness Wave 6: scheduled-sync Brain sources refresh (HARNESS_BRAIN, default off: enqueues nothing)
import './harness/goals.js';
import './harness/delegation.js'; // Harness Wave 5: registers the harness_delegate_wake job handler (dispatcher-held waits)
import { enqueueRecurringRun } from './books/recurring.js'; // Books PR 7a: scheduled recurring bills, expenses and journals
import { ensureYouTubeRefreshJobs } from './jobs/index-gaps4.js'; // G105: only channels explicitly opted into weekly refresh

export async function scheduleJobs(log = () => {}) {
  // Scheduling is exclusive across worker replicas and the legacy web scheduler.
  const result = await withAdvisoryLock('scheduler', async () => {
    await enqueueDaily({ log });
    await enqueueMarketReports().catch(e => log('warn', 'Monthly market scheduling failed (' + (e.code || 'unavailable') + ')'));
    await enqueueAuditSchedules({ log }); // lane S1: weekly/daily Site Audit per project settings.audit_schedule
    await enqueueAiPanelSchedules({ log }); // AISEO-062/195: weekly AI prompt panel per project settings.ai_panel_schedule (off unless the owner turned it on)
    await enqueueTimeTriggers();
    await enqueueWorkflowSchedules(); // a job only while a scheduled workflow is due
    await enqueueChargeRun(); // realty field RF5: one deduped run per Eastern day
    await ensurePmFacilityReminderJobs(); // PM Facility Links: one deduped due-card reminder run per UTC day, only while PM_FACILITY_LINKS=1 + PM_FACILITY_REMINDERS=1
    await enqueueRecurringRun(); // Books PR 7a: one deduped run per Eastern day; a reminder never posts by itself
    await ensureAssetHealth();
    await ensureHealthRecompute(); // KW Wave 1 F1: one deduped nightly database-health series
    await ensureFieldReportSchedules(); // jn108: scheduled report exports + alerts (one dedupe-keyed series row)
    await ensurePhotoMirrorSweep(); // field photos still 'stored' -> Drive, once a day
    await ensureQuoteFollowupJobs();
    await enqueueRecapDaily({ log });
    await weeklyScoreAlerts().catch((e) => log('warn', `weekly score alerts: ${e.message}`));
    await (await import('./account-delete.js')).purgeDueWorkspaces({ log }); // 262: owner-requested workspace deletion, after the 7-day grace
    await (await import('./crm/phone/dni.js')).purgeOldVisits().catch((e) => log('warn', 'pool visit purge: ' + e.message)); // W9.3 GHL-750: 90-day retention, once an hour, only with CRM_PHONE_DNI
    await (await import('./field/trash-purge.js')).purgeExpiredTrashHourly({ log }).catch((e) => log('warn', 'trash auto-delete: ' + e.message)); // job trash: permanent delete 30 days after each job's trash date, once an hour
    await (await import('./field/trash-purge.js')).purgeExpiredProposalTrashHourly({ log }).catch((e) => log('warn', 'proposal trash auto-delete: ' + e.message)); // proposal trash (915): same rolling 30 days, once an hour
    await ensureSheetSyncJobs(); // one deduped pull+push per enabled project per minute; off by default
    await ensureBankSheetJobs(); // one deduped Bank Feed pass per enabled bank account per minute; off by default
    await ensureRealtySheetJobs(); // one deduped Realty Books pass per enabled project per minute; off by default
    await (await import('./crm/pay-sweeps.js')).ensureSweepJob(); // wave 2 lane 17: one deduped hourly payments sweep
    await (await import('./memberships/sweeps.js')).ensureMemSweepJob(); // Batch C: one deduped daily membership sweep (credential expiry reminders + day-based unlocks; both flag-gated)
    await ensureLsaSyncJobs(); // Google LSA leads: one deduped Gmail read per enabled project every 15 minutes; off by default
    await ensureBulkSmsJobs(); // a deduped pass per workspace with items due; nothing sends while SMS sending is off
    if (bulkJobsOn()) await ensureBulkJobTicks(); // W4.7 lane H: paced bulk jobs due now
    await ensureReviewDripJobs(); // one deduped drip pass per project per hour, only where an agent has drip on
    await ensureReviewVelocityJobs(); // G-07: auto-ask for finished jobs + rating threshold alerts; enqueues nothing while the flag is off
    await ensureCalendarConnectionJobs(); // one deduped sync per active Outlook / iCloud connection every ~10 minutes; nothing exists until someone connects
    await ensureRentalIcsJobs(); // Batch R2 D-A2-098: one deduped rental .ics fetch per listing with a calendar address every ~3 hours; off by default
    await ensureGcalSyncJobs(); // one deduped sync per enabled, active Google Calendar account every ~10 minutes; off until the user turns it on
    await ensureSocialPublishSweep(); // one deduped social_publish sweep per 15-minute slot, only when a scheduled post is due
    await ensureSocialPlannerSweep();
    await ensureYouTubeRefreshJobs(); // G105: opt-in public channel stats, one quota unit per channel each Monday
    await ensureFlowsScheduleJobs(); // Flows: one deduped schedule-tick job per minute, only while FLOWS_DISPATCHER=1
    await ensureRoutineScanJobs(); // Routines: one deduped daily/weekly scan job per day, only while FLOWS_ROUTINES=1
    await ensureHarnessCheckpointJobs(); // Harness Wave 2: one deduped signed-checkpoint job per day, only while HARNESS_WORKLOG=1
    await ensureHarnessShiftReviewJobs(); // Harness Wave 5: one deduped shift-review job per day, only while HARNESS_SOPS=1
    await ensureBrainSyncJobs(); // Harness Wave 6: refresh due scheduled-sync Brain sources, only while HARNESS_BRAIN=1
  }, { waitSeconds: 0 });
  return result.acquired;
}

export async function startWorker({ signal, log = (level, message) => console.log(JSON.stringify({ level, message })), pollMs = Number(process.env.JOB_POLL_MS || 1000), workerId = process.env.WORKER_ID || `${os.hostname()}:worker` } = {}) {
  const missing = assertProdConfig();
  if (config.isProd() && missing.length) throw new Error(`Missing required configuration: ${missing.join(', ')}`);
  await migrate(undefined, { log });
  await recordHeartbeat(workerId);
  let heartbeatPending;
  const heartbeat = setInterval(() => {
    if (heartbeatPending) return;
    heartbeatPending = recordHeartbeat(workerId).catch(() => log('error', 'Worker heartbeat could not reach the database')).finally(() => { heartbeatPending = null; });
  }, 15000);
  heartbeat.unref();
  let scheduledAt = 0;
  try {
    while (!signal?.aborted) {
      if (Date.now() - scheduledAt >= 60000) {
        if (await scheduleJobs(log)) {
          await recordHeartbeat(workerId, { scheduled: true });
          scheduledAt = Date.now();
        }
      }
      const result = await tick({ signal, budgetMs: 20000, limit: 10, log });
      if (result.ran || result.failed) log('info', `jobs ${JSON.stringify(result)}`);
      try { await pause(Math.max(100, pollMs), undefined, { signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    }
  } finally {
    clearInterval(heartbeat);
    if (heartbeatPending) await heartbeatPending;
    await recordHeartbeat(workerId, { stopped: true }).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const shutdown = new AbortController();
  let force;
  const stop = () => {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    // Stop claiming new work, allow the current handler to finish and persist.
    // A hung handler is killed; its renewable lease then expires for recovery.
    force = setTimeout(() => process.exit(1), 45000);
    force.unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try { await startWorker({ signal: shutdown.signal }); }
  catch (error) { console.error(JSON.stringify({ level: 'fatal', message: error.message })); process.exitCode = 1; }
  finally { clearTimeout(force); await closePool(); }
}
