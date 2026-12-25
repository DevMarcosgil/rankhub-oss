/**
 * RankHub ROS — Wave 5 Final Native Surface & UI Closure Plugin (Gemini, 2026-12-11)
 * Base: live main b66b7ab30f3c54199f2f4983a776b73e463048dc
 *
 * Closes every remaining native ROS UI and workflow gap across all 10 ROS Apps
 * using 100% real ros-store-adapter.js methods + additive migration 737
 * (strictly Ship Dark behind ROS_FULL_SUITE; zero changes to Classic routes).
 *
 * Routes registered (25 total: 11 GET pages + 1 RFC-4180 CSV export + 13 POST actions):
 *   1. GET  /ros/jobs/:id/hub                        — Interactive Job Command & 12-Tool Workflow Hub
 *      POST /ros/jobs/:id/advance                    — 1-Tap Next Step across 7 Job Stages (409 on final stage)
 *      POST /ros/jobs/:id/star                       — Star / Unstar Job Toggle
 *      POST /ros/jobs/:id/notes                      — Safe Job Note Writer
 *   2. GET  /ros/jobs/:id/change-orders              — Job-Scoped Change Orders & Revised Total
 *      POST /ros/jobs/:id/change-orders              — Create Job-Scoped Change Order (integer cents)
 *      POST /ros/jobs/:id/change-orders/:coId/status — Approve / Decline Change Order
 *   3. GET  /ros/capture/drafts                      — Unattached Field Photos & Scans Tray
 *      POST /ros/capture/drafts/attach               — 1-Tap Attach Loose Draft to Job
 *   4. GET  /ros/money/subcontractors                — Subcontractor Payouts & $600 1099 / W-9 Readiness
 *      POST /ros/money/subcontractors/payout         — Record Subcontractor Payout (integer cents)
 *   5. GET  /ros/money/books                         — Unified ROS Books Status & Live Unpaid Invoices
 *      POST /ros/money/books/setup                   — 1-Click "Start My Books" Category Initialization
 *      GET  /ros/money/tax-pack.csv                  — Null-Honest RFC-4180 Accountant CSV Download
 *   6. GET  /ros/customers/new                       — Native + Add Customer Screen (no Classic ejection)
 *      POST /ros/customers/new                       — Create Scoped Customer & Redirect to /ros/customers/:id
 *   7. GET  /ros/recurring-plans                     — Customer Recurring Service Plans & Due Queue
 *      POST /ros/recurring-plans                     — Create Customer Recurring Service Plan
 *   8. GET  /ros/reminders                           — Post-Job Maintenance Check-In Reminders
 *      POST /ros/reminders                           — Schedule 6 / 12 / 24-Month Maintenance Reminder
 *   9. GET  /ros/schedule/assign                     — 2-Tap Schedule Assign & "Needs a Date" Queue
 *      POST /ros/schedule/assign                     — Assign Job Date, Window & Crew Note
 *  10. GET  /ros/settings/company                    — Per-Project Business Profile & Proposal Branding Guard
 *      POST /ros/settings/company                    — Save Per-Project Profile & Offline-Safe PNG/JPEG Logo
 *  11. GET  /ros/apps                                — Clean 10-App & Quick-Action Native Directory
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import {
  buildJobDetailViewModel,
  validateJobStarToggle,
  validateJobNotePayload,
} from './ros-jobs-suite.js';
import { getNextJobStep } from './ros-contractor-workflows.js';
import {
  buildCaptureHubViewModel,
  validateAttachDraftPayload,
} from './ros-capture-engine.js';
import {
  buildSubcontractor1099ViewModel,
  validateSubcontractorPayoutPayload,
} from './ros-subcontractor-engine.js';
import { buildMoneyHubViewModel } from './ros-money-engine.js';
import {
  buildTaxPackSummary,
  formatTaxPackCsv,
} from './ros-tax-pack-engine.js';
import { validateNewCustomerPayload } from './ros-customers-engine.js';
import {
  buildScheduleViewModel,
  validateScheduleJobPayload,
} from './ros-schedule-engine.js';
import {
  resolveCompanySettingsForProject,
  buildCompanySettingsSavePayload,
  loadJobNotesSafely,
} from './ros-route-fixes.js';
import {
  BRAND_PALETTES,
  validateProposalBranding,
} from './ros-branding-guard.js';
import {
  validateChangeOrderPayload,
  buildChangeOrderSummary,
} from './ros-change-order-engine.js';
import {
  RECURRING_CADENCES,
  validateRecurringPlanPayload,
  buildDueRecurringVisits,
} from './ros-recurring-service-engine.js';
import {
  REMINDER_INTERVAL_MONTHS,
  validateMaintenanceReminderPayload,
  buildMaintenanceCheckinMessage,
} from './ros-maintenance-reminder-engine.js';
import { learnLinks } from './learn-links.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { buildNativeWorkflowDirectory } from './ros-destination-tiles.js';

const OFFLINE_SAFE_LOGO_RX = /^data:image\/(?:png|jpeg|jpg);base64,[A-Za-z0-9+/=\s]+$/i;
const FORBIDDEN_BRAND_COPY_RX = /(\bwhite\s+services\s+group\b|\bwsg\b|\[insert\s+[^\]]+\]|\[tbd\])/i;

const CADENCE_LABELS = Object.freeze({
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  semi_annual: 'Every 6 Months',
  annual: 'Once a Year',
});

function parseDollarsToCents(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function isoToday() {
  return new Date().toISOString().slice(0, 10);
}

function buildJobWorkflowTools(jobId, qs) {
  const base = `/ros/jobs/${encodeURIComponent(String(jobId))}`;
  return [
    { key: 'proposal', label: 'Proposal Options', subtitle: 'Printable & shareable quote options', href: `${base}/proposal${qs}` },
    { key: 'sign', label: 'Customer Signature', subtitle: 'Capture approval signature on site', href: `${base}/sign${qs}` },
    { key: 'change-orders', label: 'Change Orders', subtitle: 'Extra on-site work & revised total', href: `${base}/change-orders${qs}` },
    { key: 'materials', label: 'Materials & Order Text', subtitle: 'Build supplier text order list', href: `${base}/materials${qs}` },
    { key: 'checklist', label: 'Jobsite Checklist', subtitle: 'Check off crew & closeout steps', href: `${base}/checklist${qs}` },
    { key: 'photo-report', label: 'Photo Report', subtitle: 'Before, during & after photo sheet', href: `${base}/photo-report${qs}` },
    { key: 'costing', label: 'Job Profit & Costs', subtitle: 'Track receipts, labor & real profit', href: `${base}/costing${qs}` },
    { key: 'insurance', label: 'Insurance Helper', subtitle: 'Plain-English claim check breakdown', href: `${base}/insurance${qs}` },
    { key: 'invoice', label: 'Invoice & Payment', subtitle: 'Print invoice or record check/card', href: `${base}/invoice${qs}` },
    { key: 'completion', label: 'Completion Certificate', subtitle: 'Sign-off sheet once work is done', href: `${base}/completion${qs}` },
    { key: 'review', label: 'Ask for Review', subtitle: 'Draft customer Google review message', href: `${base}/review${qs}` },
    { key: 'portal', label: 'Customer Portal View', subtitle: 'Preview what the homeowner sees', href: `${base}/portal${qs}` },
  ];
}

function buildNativeDirectoryApps(qs) {
  return [
    { id: 'today', label: 'Today', subtitle: 'Morning brief, approvals & action queue', href: `/ros/today${qs}` },
    { id: 'jobs', label: 'Jobs', subtitle: 'Job board, estimates, proposals & pipeline', href: `/ros/jobs${qs}` },
    { id: 'schedule', label: 'Schedule', subtitle: 'Daily stops, morning dispatch & weather delay', href: `/ros/schedule${qs}` },
    { id: 'customers', label: 'Customers', subtitle: 'People, service plans, reminders & properties', href: `/ros/customers${qs}` },
    { id: 'calls', label: 'Calls & Texts', subtitle: 'Call log, manual call entry & messages', href: `/ros/calls${qs}` },
    { id: 'capture', label: 'Capture', subtitle: 'Job photos, Sketch Pro & unattached drafts tray', href: `/ros/capture${qs}` },
    { id: 'money', label: 'Money', subtitle: 'Unpaid invoices, payouts, mileage & books', href: `/ros/money${qs}` },
    { id: 'grow', label: 'Grow', subtitle: 'Get found on Google, reviews & website checkup', href: `/ros/grow${qs}` },
    { id: 'ask', label: 'Ask & Search', subtitle: 'Find jobs, job codes, customers & tools fast', href: `/ros/ask${qs}` },
    { id: 'settings', label: 'Settings & Admin', subtitle: 'Business profile, PDF logo & company switcher', href: `/ros/settings${qs}` },
  ];
}

function buildQuickActionLinks(qs) {
  return [
    { id: 'quick_lead', label: '+ Quick Lead', href: `/ros/leads/new${qs}` },
    { id: 'new_customer', label: '+ Add Customer', href: `/ros/customers/new${qs}` },
    { id: 'recurring_plans', label: 'Recurring Plans', href: `/ros/recurring-plans${qs}` },
    { id: 'reminders', label: 'Check-In Reminders', href: `/ros/reminders${qs}` },
    { id: 'assign_date', label: 'Assign Job Date', href: `/ros/schedule/assign${qs}` },
    { id: 'capture_drafts', label: 'Unattached Photos', href: `/ros/capture/drafts${qs}` },
    { id: 'dispatch_sheet', label: 'Morning Dispatch', href: `/ros/schedule/dispatch${qs}` },
    { id: 'log_call', label: '+ Log a Call', href: `/ros/calls/log${qs}` },
  ];
}

export function registerRosFinalClosureRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) =>
    Number(req.query?.project || req.body?.project || req.activeProject?.id || 0) || null;

  const qsOf = (projectId) => (projectId ? `?project=${encodeURIComponent(String(projectId))}` : '');

  const settingsOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) {
      return { project: { id: projectId, name: 'RankHub', brand_key: 'default' }, projects: [], companyProfile: {} };
    }
    try {
      const data = await store.getSettingsData({ projectId });
      return data || { project: { id: projectId, name: 'RankHub', brand_key: 'default' }, projects: [], companyProfile: {} };
    } catch {
      return { project: { id: projectId, name: 'RankHub', brand_key: 'default' }, projects: [], companyProfile: {} };
    }
  };

  const page = async (req, reply, template, locals, jsonPayload, backHref, backLabel = 'Back') => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const settings = await settingsOf(locals.projectId);
    const shellLocals = buildRosNativeShellLocals(req, settings, {
      projectId: locals.projectId,
      backHref,
      backLabel,
    });
    return reply.view(template, {
      ...shellLocals,
      ...locals,
    });
  };

  const respondOrRedirect = (req, reply, payload, redirectUrl, statusCode = 200) => {
    const wantsJson =
      req.query?.format === 'json' ||
      String(req.headers?.accept || '').includes('application/json');
    if (wantsJson || typeof reply.redirect !== 'function') {
      if (statusCode !== 200 && typeof reply.code === 'function') reply.code(statusCode);
      return payload;
    }
    return reply.redirect(redirectUrl, 303);
  };

  const handleStoreError = (req, reply, err, baseUrl, qs) => {
    const code = Number(err?.statusCode || err?.status || 0);
    const status = code >= 400 && code < 500 ? code : 400;
    const msg = sanitizeContractorCopy(err?.message || 'Could not save changes. Please check the form and try again.');
    return respondOrRedirect(
      req,
      reply,
      { ok: false, error: msg },
      `${baseUrl}${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
      status
    );
  };

  app.get('/ros/jobs/:id/hub', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    if (!jobId) return reply.code(404).send({ ok: false, error: 'Job not found.' });

    const data = store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : null;
    if (!data || !data.job) {
      return reply.code(404).send({ ok: false, error: 'Job not found.' });
    }

    const canMoney = data.canMoney !== false && req.packScope?.canMoney !== false;
    const canEditJobs = req.packScope?.canEditJobs !== false;
    const jobVm = buildJobDetailViewModel({ ...data, projectId, canMoney });
    const safeNotes = await loadJobNotesSafely({
      jobId,
      projectId: projectId || jobVm.project_id || 1,
      fetchNotes: async () => data.notes || [],
    });
    const workflowTools = buildJobWorkflowTools(jobId, qs);
    const cleanPhone = String(jobVm.customer?.phone || '').replace(/[^\d+]/g, '');
    const mapsHref = jobVm.customer?.address
      ? `https://maps.google.com/?q=${encodeURIComponent(jobVm.customer.address)}`
      : null;

    const view = {
      ok: true,
      page: 'job-hub',
      project_id: projectId,
      job_id: jobId,
      job: jobVm,
      notes_state: safeNotes,
      workflow_tools: workflowTools,
      contact_links: {
        call_href: cleanPhone ? `tel:${cleanPhone}` : null,
        sms_href: cleanPhone ? `sms:${cleanPhone}` : null,
        directions_href: mapsHref,
        price_work_href: jobVm.sketch_pro_handoff?.href || null,
      },
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-job-hub.ejs',
      { pageTitle: `${jobVm.title} — Job Hub`, projectId, jobId, qs, view, canEditJobs, canMoney },
      view,
      `/ros/jobs/${encodeURIComponent(String(jobId))}${qs}`,
      'Job Detail'
    );
  });
  routes.push('GET /ros/jobs/:id/hub');

  app.post('/ros/jobs/:id/advance', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    if (!jobId || !projectId) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: 'Valid job and business (project) are required.' },
        `/ros/jobs${qs}`,
        400
      );
    }

    let currentStage = String(req.body?.current_stage || '').trim().toLowerCase();
    if (!currentStage && store?.getJobDetail) {
      const detail = await store.getJobDetail({ projectId, jobId });
      currentStage = String(detail?.job?.stage || detail?.job?.status || '').trim().toLowerCase();
    }

    const step = getNextJobStep(currentStage);
    if (!step.can_advance) {
      const msg = 'This job is already in its final stage (Paid).';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: msg, current_stage: step.current_stage },
        `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
        409
      );
    }

    if (store?.advanceJobStage) {
      try {
        await store.advanceJobStage({ jobId, projectId, currentStage: step.current_stage, nextStage: step.next_stage });
      } catch (err) {
        if (step.next_stage === 'scheduled' || step.next_stage === 'paid') {
          const targetUrl = step.next_stage === 'scheduled'
            ? `/ros/schedule/assign${qs}${qs ? '&' : '?'}job_id=${jobId}`
            : `/ros/jobs/${jobId}/invoice${qs}`;
          const msg = step.next_stage === 'scheduled'
            ? 'Choose a date and time on Schedule.'
            : 'Record the payment on the invoice.';
          return respondOrRedirect(
            req,
            reply,
            { ok: false, error: msg, redirect: targetUrl, next_stage: step.next_stage },
            targetUrl,
            409
          );
        }
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/hub`, qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, job_id: jobId, project: projectId, previous_stage: step.current_stage, next_stage: step.next_stage },
      `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}saved=${encodeURIComponent(`Moved to ${step.next_stage.replace(/_/g, ' ')}.`)}`,
      200
    );
  });
  routes.push('POST /ros/jobs/:id/advance');

  app.post('/ros/jobs/:id/star', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    const check = validateJobStarToggle({ ...(req.body || {}), project: projectId, job_id: jobId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    if (store?.setJobStarred) {
      try {
        await store.setJobStarred(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/hub`, qs);
      }
    }
    const label = check.payload.starred ? 'Job starred.' : 'Star removed.';
    return respondOrRedirect(
      req,
      reply,
      { ok: true, ...check.payload },
      `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}saved=${encodeURIComponent(label)}`,
      200
    );
  });
  routes.push('POST /ros/jobs/:id/star');

  app.post('/ros/jobs/:id/notes', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    const check = validateJobNotePayload({ ...(req.body || {}), project: projectId, job_id: jobId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let saved = { id: null, ...check.payload };
    if (store?.addJobNote) {
      try {
        saved = await store.addJobNote(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/hub`, qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, note: saved },
      `/ros/jobs/${jobId}/hub${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Job note saved.')}`,
      201
    );
  });
  routes.push('POST /ros/jobs/:id/notes');

  app.get('/ros/jobs/:id/change-orders', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    if (!jobId) return reply.code(404).send({ ok: false, error: 'Job not found.' });

    const data = store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : null;
    if (!data || !data.job) {
      return reply.code(404).send({ ok: false, error: 'Job not found.' });
    }

    const jobVm = buildJobDetailViewModel({ ...data, projectId });
    const rawChangeOrders = store?.listChangeOrders
      ? await store.listChangeOrders({ projectId, jobId })
      : [];
    const summary = buildChangeOrderSummary({
      originalTotalCents: data.job.amount_cents ?? null,
      changeOrders: rawChangeOrders,
    });
    const items = summary.items.map((item, idx) => {
      const raw = rawChangeOrders[idx] || {};
      const st = String(item.status || 'pending_approval').toLowerCase();
      return {
        ...item,
        reason: sanitizeContractorCopy(raw.reason || 'Unexpected site condition'),
        source: raw.source || 'job',
        status_label: st === 'approved' ? 'Approved' : (st === 'declined' ? 'Declined' : 'Waiting Approval'),
        can_update_status: (raw.source || 'job') === 'job',
      };
    });

    const view = {
      ok: true,
      page: 'job-change-orders',
      project_id: projectId,
      job_id: jobId,
      job: jobVm,
      summary: { ...summary, items },
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-job-change-orders.ejs',
      { pageTitle: `${jobVm.title} — Change Orders`, projectId, jobId, qs, view },
      view,
      `/ros/jobs/${encodeURIComponent(String(jobId))}/hub${qs}`,
      'Job Hub'
    );
  });
  routes.push('GET /ros/jobs/:id/change-orders');

  app.post('/ros/jobs/:id/change-orders', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const amountCents =
      body.amount_cents !== undefined && body.amount_cents !== ''
        ? Number(body.amount_cents)
        : parseDollarsToCents(body.amount_dollars);

    const check = validateChangeOrderPayload({
      ...body,
      project: projectId,
      job_id: jobId,
      amount_cents: amountCents,
    });

    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/jobs/${jobId}/change-orders${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }

    let changeOrder = { id: null, ...check.payload };
    if (store?.createChangeOrder) {
      try {
        changeOrder = await store.createChangeOrder(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/change-orders`, qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, change_order: changeOrder },
      `/ros/jobs/${jobId}/change-orders${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Change order saved.')}`,
      201
    );
  });
  routes.push('POST /ros/jobs/:id/change-orders');

  app.post('/ros/jobs/:id/change-orders/:coId/status', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const jobId = Number(req.params?.id || 0);
    const coId = Number(req.params?.coId || 0);
    const status = String(req.body?.status || '').trim().toLowerCase();

    if (!projectId || !jobId || !coId || !['approved', 'declined', 'pending_approval'].includes(status)) {
      const msg = 'Pick a valid change order status (Approved or Declined).';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: msg },
        `/ros/jobs/${jobId}/change-orders${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
        400
      );
    }

    let updated = { id: coId, job_id: jobId, project: projectId, status };
    if (store?.updateChangeOrderStatus) {
      try {
        updated = await store.updateChangeOrderStatus({ project: projectId, job_id: jobId, change_order_id: coId, status });
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/change-orders`, qs);
      }
    }

    const msg = status === 'approved' ? 'Change order approved.' : (status === 'declined' ? 'Change order marked declined.' : 'Change order reopened.');
    return respondOrRedirect(
      req,
      reply,
      { ok: true, change_order: updated },
      `/ros/jobs/${jobId}/change-orders${qs}${qs ? '&' : '?'}saved=${encodeURIComponent(msg)}`,
      200
    );
  });
  routes.push('POST /ros/jobs/:id/change-orders/:coId/status');

  app.get('/ros/capture/drafts', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const data = store?.getCaptureData
      ? await store.getCaptureData({ projectId })
      : { drafts: [], recentPhotos: [], jobs: [] };

    const vm = buildCaptureHubViewModel({
      drafts: data.drafts || [],
      recentPhotos: data.recentPhotos || [],
      jobs: data.jobs || [],
      projectId,
    });

    const view = {
      ok: true,
      page: 'capture-drafts',
      ...vm,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-capture-drafts.ejs',
      { pageTitle: 'Unattached Photos & Scans', projectId, qs, view },
      view,
      `/ros/capture${qs}`,
      'Capture'
    );
  });
  routes.push('GET /ros/capture/drafts');

  app.post('/ros/capture/drafts/attach', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const check = validateAttachDraftPayload({ ...(req.body || {}), project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/capture/drafts${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let attached = null;
    try {
      attached = await store?.attachDraftToJob?.(check.payload);
    } catch (err) {
      return handleStoreError(req, reply, err, '/ros/capture/drafts', qs);
    }
    if (attached?.draft_id !== check.payload.draft_id || attached.job_id !== check.payload.job_id) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: 'Attachment could not be confirmed.' },
        `/ros/capture/drafts${qs}${qs ? '&' : '?'}error=${encodeURIComponent('Attachment could not be confirmed.')}`,
        503
      );
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, attached },
      `/ros/capture/drafts${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Photo attached to job.')}`,
      200
    );
  });
  routes.push('POST /ros/capture/drafts/attach');

  app.get('/ros/money/subcontractors', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const data = store?.get1099Data
      ? await store.get1099Data({ projectId })
      : { vendors: [], payouts: [] };

    const vm = buildSubcontractor1099ViewModel({
      vendors: data.vendors || [],
      payouts: data.payouts || [],
      projectId,
    });

    const view = {
      ok: true,
      page: 'subcontractors',
      ...vm,
      payout_methods: ['check', 'cash', 'ach', 'card', 'other'],
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-subcontractors.ejs',
      { pageTitle: 'Subcontractors & 1099 Payouts', projectId, qs, view },
      view,
      `/ros/money${qs}`,
      'Money'
    );
  });
  routes.push('GET /ros/money/subcontractors');

  app.post('/ros/money/subcontractors/payout', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const amountCents =
      body.amount_cents !== undefined && body.amount_cents !== ''
        ? Number(body.amount_cents)
        : parseDollarsToCents(body.amount_dollars);

    const check = validateSubcontractorPayoutPayload({
      ...body,
      project: projectId,
      amount_cents: amountCents,
    });

    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/money/subcontractors${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }

    let payout = { id: null, ...check.payload };
    if (store?.recordSubPayout) {
      try {
        payout = await store.recordSubPayout(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/money/subcontractors', qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, payout },
      `/ros/money/subcontractors${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Subcontractor payout recorded.')}`,
      201
    );
  });
  routes.push('POST /ros/money/subcontractors/payout');

  app.get('/ros/money/books', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const data = store?.getMoneyData
      ? await store.getMoneyData({ projectId })
      : { invoices: [], payments: [], expenses: [], hasAccounts: false, accountCount: 0 };

    const vm = buildMoneyHubViewModel({
      ...data,
      activeTab: 'books',
      projectId,
    });

    const view = {
      ok: true,
      page: 'books-setup',
      ...vm,
      money_shortcuts: [
        { label: 'Unpaid Invoices', href: `/ros/money/invoices${qs}` },
        { label: 'Subcontractors & 1099s', href: `/ros/money/subcontractors${qs}` },
        { label: 'Mileage Log', href: `/ros/money/mileage${qs}` },
        { label: 'End-of-Day Deposit', href: `/ros/money/eod${qs}` },
        { label: 'CPA Tax Summary', href: `/ros/money/tax-pack${qs}` },
        { label: 'Download Tax CSV', href: `/ros/money/tax-pack.csv${qs}` },
      ],
      books_native: [
        { label: 'Sales Tax', href: `/books/tax${qs}`, sub: 'Collected, owed, filing periods' },
        { label: 'Payroll', href: `/books/payroll${qs}`, sub: 'Pay runs that post to the ledger' },
        { label: 'Purchase Orders', href: `/books/purchase-orders${qs}`, sub: 'Order first, convert to bills' },
        { label: 'Sales Receipts', href: `/books/sales-receipts${qs}`, sub: 'Cash sales, no receivable' },
        { label: 'Credit Memos', href: `/books/credit-memos${qs}`, sub: 'Credits given to customers' },
        { label: 'Reminders', href: `/books/dunning${qs}`, sub: 'Draft payment reminders' },
        { label: 'Vendor Credits', href: `/books/vendor-credits${qs}`, sub: 'Credits vendors owe you' },
        { label: 'Unbilled Charges', href: `/books/unbilled${qs}`, sub: 'Billable charges not yet invoiced' },
        { label: 'Saved Reports', href: `/books/saved-reports${qs}`, sub: 'Your reports, one click' },
        { label: 'Close Checklist', href: `/books/close-checklist${qs}`, sub: 'Month-end close, step by step' },
        { label: 'Payroll Liabilities', href: `/books/payroll-liabilities${qs}`, sub: 'Taxes owed, deposits recorded' },
        { label: 'Owner Draws', href: `/books/owner-draws${qs}`, sub: 'Draws and contributions' },
        { label: 'Chart of Accounts', href: `/books/accounts${qs}`, sub: 'Every account in the book' },
        { label: 'Journal', href: `/books/journal${qs}`, sub: 'Every posted entry' },
        { label: 'Profit & Loss', href: `/books/profit-loss${qs}`, sub: 'Income and expenses' },
        { label: 'Balance Sheet', href: `/books/balance-sheet${qs}`, sub: 'Assets, liabilities, equity' },
      ],
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-books-setup.ejs',
      { pageTitle: 'Books & Profit', projectId, qs, view },
      view,
      `/ros/money${qs}`,
      'Money'
    );
  });
  routes.push('GET /ros/money/books');

  app.post('/ros/money/books/setup', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    if (!projectId) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: 'A valid business (project) is required.' },
        '/ros/money',
        400
      );
    }
    let result = { created: 0, projectId };
    if (store?.seedDefaultBooks) {
      try {
        result = await store.seedDefaultBooks({ projectId });
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/money/books', qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, project: projectId, result },
      `/ros/money/books${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Books categories are set up and ready.')}`,
      200
    );
  });
  routes.push('POST /ros/money/books/setup');

  app.get('/ros/money/tax-pack.csv', async (req, reply) => {
    const projectId = projectIdOf(req);
    const taxYear = Number(req.query?.year) || new Date().getFullYear();
    if (!projectId) {
      return reply.code(400).send({ ok: false, error: 'Active business (project) ID is required.' });
    }
    const [raw, settings] = await Promise.all([
      store?.getTaxPackData ? store.getTaxPackData(projectId, taxYear) : {},
      settingsOf(projectId),
    ]);
    const summary = buildTaxPackSummary({
      projectId,
      taxYear,
      companyName: raw?.companyName || settings?.project?.name || 'Your Business',
      paidInvoices: raw?.paidInvoices || [],
      expenses: raw?.expenses || [],
      subPayouts: raw?.subPayouts || [],
      mileageLogs: raw?.mileageLogs || [],
      mileageRateCents: raw?.mileageRateCents ?? null,
    });
    const ledger = await store?.yearReport?.({ projectId, year: String(taxYear), vendors: false });
    const csv = formatTaxPackCsv(summary, ledger);
    if (typeof reply.header === 'function') {
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="tax-pack-project-${projectId}-${taxYear}.csv"`);
      reply.header('Cache-Control', 'private, no-store, no-cache, must-revalidate');
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    return reply.send ? reply.send(csv) : csv;
  });
  routes.push('GET /ros/money/tax-pack.csv');

  app.get('/ros/customers/new', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const view = {
      ok: true,
      page: 'customer-new',
      project_id: projectId,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };
    return page(
      req,
      reply,
      'ros/page-customer-new.ejs',
      { pageTitle: 'Add Customer', projectId, qs, view },
      view,
      `/ros/customers${qs}`,
      'Customers'
    );
  });
  routes.push('GET /ros/customers/new');

  app.post('/ros/customers/new', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const check = validateNewCustomerPayload({ ...(req.body || {}), project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/customers/new${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let customer = { id: null, ...check.payload };
    if (store?.createCustomer) {
      try {
        customer = await store.createCustomer(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/customers/new', qs);
      }
    }
    const dest = customer?.id
      ? `/ros/customers/${encodeURIComponent(String(customer.id))}${qs}`
      : `/ros/customers${qs}`;
    return respondOrRedirect(req, reply, { ok: true, customer }, dest, 201);
  });
  routes.push('POST /ros/customers/new');

  app.get('/ros/recurring-plans', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const throughDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.through || ''))
      ? String(req.query.through)
      : isoToday();

    const [plans, customersData] = await Promise.all([
      store?.listRecurringPlans ? store.listRecurringPlans({ projectId }) : [],
      store?.getCustomersData ? store.getCustomersData({ projectId }) : { contacts: [] },
    ]);

    const dueVisits = buildDueRecurringVisits({
      plans,
      throughDate,
      projectId,
    });

    const formattedPlans = (Array.isArray(plans) ? plans : []).map((p) => ({
      id: p.id,
      customer_id: p.customer_id,
      customer_name: sanitizeContractorCopy(p.customer_name || 'Customer'),
      title: sanitizeContractorCopy(p.title || 'Maintenance Visit'),
      cadence: p.cadence || 'annual',
      cadence_label: CADENCE_LABELS[p.cadence] || p.cadence || 'Once a Year',
      next_due_date: p.next_due_date || '',
      price_cents: p.price_cents ?? null,
      price_display: formatNullHonestMoney(p.price_cents ?? null),
      is_due: Boolean(p.active !== false && p.next_due_date && String(p.next_due_date) <= throughDate),
      active: p.active !== false,
    }));

    const view = {
      ok: true,
      page: 'recurring-plans',
      project_id: projectId,
      through_date: throughDate,
      due: dueVisits,
      plans: formattedPlans,
      customers: (customersData?.contacts || []).map((c) => ({
        id: c.id,
        name: sanitizeContractorCopy(c.name || `Customer #${c.id}`),
      })),
      cadence_options: RECURRING_CADENCES.map((key) => ({
        key,
        label: CADENCE_LABELS[key] || key,
      })),
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-recurring-plans.ejs',
      { pageTitle: 'Recurring Service Plans', projectId, qs, view },
      view,
      `/ros/customers${qs}`,
      'Customers'
    );
  });
  routes.push('GET /ros/recurring-plans');

  app.post('/ros/recurring-plans', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const priceCents =
      body.price_cents !== undefined && body.price_cents !== ''
        ? Number(body.price_cents)
        : parseDollarsToCents(body.price_dollars);

    const check = validateRecurringPlanPayload({
      ...body,
      project: projectId,
      price_cents: priceCents,
    });

    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/recurring-plans${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }

    let plan = { id: null, ...check.payload };
    if (store?.createRecurringPlan) {
      try {
        plan = await store.createRecurringPlan(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/recurring-plans', qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, plan },
      `/ros/recurring-plans${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Recurring service plan saved.')}`,
      201
    );
  });
  routes.push('POST /ros/recurring-plans');

  app.get('/ros/reminders', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const today = isoToday();

    const [reminders, customersData, settings] = await Promise.all([
      store?.listMaintenanceReminders ? store.listMaintenanceReminders({ projectId }) : [],
      store?.getCustomersData ? store.getCustomersData({ projectId }) : { contacts: [], jobs: [] },
      settingsOf(projectId),
    ]);

    const companyName = settings?.project?.name || 'Your Contractor';
    const items = (Array.isArray(reminders) ? reminders : []).map((r) => {
      const checkin = buildMaintenanceCheckinMessage({
        companyName,
        customerName: r.customer_name || '',
        topic: r.topic || 'seasonal check-in',
      });
      const cleanPhone = String(r.customer_phone || '').replace(/[^\d+]/g, '');
      return {
        id: r.id,
        customer_id: r.customer_id,
        customer_name: sanitizeContractorCopy(r.customer_name || 'Customer'),
        customer_phone: sanitizeContractorCopy(r.customer_phone || ''),
        job_id: r.job_id || null,
        job_code: sanitizeContractorCopy(r.job_code || ''),
        interval_months: Number(r.interval_months || 12),
        topic: sanitizeContractorCopy(r.topic || 'annual roof & gutter check'),
        remind_on: r.remind_on || '',
        is_due: Boolean(r.remind_on && String(r.remind_on) <= today),
        sms_text: checkin.sms_text,
        sms_href: cleanPhone ? `sms:${cleanPhone}?body=${encodeURIComponent(checkin.sms_text)}` : null,
      };
    });

    const view = {
      ok: true,
      page: 'maintenance-reminders',
      project_id: projectId,
      company_name: companyName,
      due_count: items.filter((i) => i.is_due).length,
      reminders: items,
      customers: (customersData?.contacts || []).map((c) => ({
        id: c.id,
        name: sanitizeContractorCopy(c.name || `Customer #${c.id}`),
      })),
      jobs: (customersData?.jobs || []).map((j) => ({
        id: j.id,
        label: sanitizeContractorCopy(`${j.job_code ? `${j.job_code} — ` : ''}${j.title || 'Job'}`),
      })),
      interval_options: REMINDER_INTERVAL_MONTHS.map((m) => ({
        months: m,
        label: m === 6 ? '6 Months' : (m === 12 ? '1 Year (12 Months)' : '2 Years (24 Months)'),
      })),
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-reminders.ejs',
      { pageTitle: 'Check-In Reminders', projectId, qs, view },
      view,
      `/ros/customers${qs}`,
      'Customers'
    );
  });
  routes.push('GET /ros/reminders');

  app.post('/ros/reminders', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const check = validateMaintenanceReminderPayload({ ...(req.body || {}), project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/reminders${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }

    let reminder = { id: null, ...check.payload };
    if (store?.createMaintenanceReminder) {
      try {
        reminder = await store.createMaintenanceReminder(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/reminders', qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, reminder },
      `/ros/reminders${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Check-in reminder scheduled.')}`,
      201
    );
  });
  routes.push('POST /ros/reminders');

  app.get('/ros/schedule/assign', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.date || ''))
      ? String(req.query.date)
      : isoToday();
    const preselectedJobId = Number(req.query?.job_id || 0) || null;

    const data = store?.getScheduleData
      ? await store.getScheduleData({ projectId })
      : { events: [], jobs: [] };

    const vm = buildScheduleViewModel({
      events: data.events || [],
      jobs: data.jobs || [],
      viewMode: 'unscheduled',
      selectedDate,
      projectId,
    });

    const view = {
      ok: true,
      page: 'schedule-assign',
      ...vm,
      preselected_job_id: preselectedJobId,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : null,
    };

    return page(
      req,
      reply,
      'ros/page-schedule-assign.ejs',
      { pageTitle: 'Schedule a Job', projectId, qs, view },
      view,
      `/ros/schedule${qs}`,
      'Schedule'
    );
  });
  routes.push('GET /ros/schedule/assign');

  app.post('/ros/schedule/assign', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const check = validateScheduleJobPayload({ ...(req.body || {}), project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/schedule/assign${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let schedule = { id: null, ...check.payload };
    if (store?.assignJobSchedule) {
      try {
        schedule = await store.assignJobSchedule(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/schedule/assign', qs);
      }
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, schedule },
      `/ros/schedule/assign${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Job added to schedule.')}`,
      201
    );
  });
  routes.push('POST /ros/schedule/assign');

  app.get('/ros/settings/company', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const data = await settingsOf(projectId);
    const mergedRow = {
      ...(data?.project || {}),
      ...(data?.companyProfile || {}),
    };
    const resolved = resolveCompanySettingsForProject({
      projectId: projectId || 0,
      projectRow: mergedRow,
    });
    const brandingCheck = validateProposalBranding({
      project: data?.project || { id: projectId },
      companyProfile: resolved.settings || mergedRow,
    });

    const view = {
      ok: true,
      page: 'settings-company',
      project_id: projectId,
      valid_project: resolved.valid,
      settings: resolved.settings || {
        project_id: projectId,
        company_name: '',
        phone: '',
        email: '',
        address: '',
        brand_key: 'default',
      },
      has_saved_logo: Boolean(data?.companyProfile?.has_logo),
      palettes: Object.entries(BRAND_PALETTES).map(([key, val]) => ({
        key,
        ...val,
      })),
      branding_check: brandingCheck,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
      error: req.query?.error ? sanitizeContractorCopy(String(req.query.error)) : (!resolved.valid ? resolved.error : null),
    };

    return page(
      req,
      reply,
      'ros/page-settings-company.ejs',
      { pageTitle: 'My Business & Branding', projectId, qs, view },
      view,
      `/ros/settings${qs}`,
      'Settings'
    );
  });
  routes.push('GET /ros/settings/company');

  app.post('/ros/settings/company', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    if (!projectId) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: 'Select a business (project) before saving company settings.' },
        '/ros/settings',
        400
      );
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawCheckText = `${body.company_name || ''} ${body.address || ''} ${body.phone || ''} ${body.email || ''}`;
    if (FORBIDDEN_BRAND_COPY_RX.test(rawCheckText)) {
      const msg = 'Remove placeholder tokens or retired group names before saving.';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: msg },
        `/ros/settings/company${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
        400
      );
    }

    const logoDataUrl = String(body.logo_data_url || '').trim();
    if (logoDataUrl) {
      if (logoDataUrl.length > 512000 || !OFFLINE_SAFE_LOGO_RX.test(logoDataUrl)) {
        const msg = 'Proposal PDF logos must be PNG or JPEG base64 data-URLs (remote https://, WebP, and GIF logos are skipped offline).';
        return respondOrRedirect(
          req,
          reply,
          { ok: false, error: msg },
          `/ros/settings/company${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
          400
        );
      }
    }

    const payload = buildCompanySettingsSavePayload({ projectId, input: body });
    if (payload.company_name.length < 2) {
      const msg = 'Business name must be at least 2 characters.';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: msg },
        `/ros/settings/company${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
        400
      );
    }

    const saveRecord = {
      ...payload,
      logo_data_url: logoDataUrl || null,
    };

    try {
      if (store?.saveCompanyProfile) {
        await store.saveCompanyProfile(saveRecord);
      } else if (store?.renameBusiness) {
        await store.renameBusiness({ projectId, project: projectId, name: payload.company_name });
      }
    } catch (err) {
      return handleStoreError(req, reply, err, '/ros/settings/company', qs);
    }

    return respondOrRedirect(
      req,
      reply,
      { ok: true, saved: saveRecord },
      `/ros/settings/company${qs}${qs ? '&' : '?'}saved=${encodeURIComponent('Business profile & branding saved for this company only.')}`,
      200
    );
  });
  routes.push('POST /ros/settings/company');

  app.get('/ros/apps', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = qsOf(projectId);
    const settings = await settingsOf(projectId);
    const canOpen = typeof req.canOpenRelated === 'function' ? req.canOpenRelated : () => true;
    const view = {
      ok: true,
      page: 'apps-directory',
      project_id: projectId,
      business_name: settings?.project?.name || 'Active Business',
      quick_actions: buildQuickActionLinks(qs),
      apps: buildNativeDirectoryApps(qs),
      workflow_groups: buildNativeWorkflowDirectory(qs, canOpen),
    };
    return page(
      req,
      reply,
      'ros/page-apps-directory.ejs',
      { pageTitle: 'All Apps — RankHub', projectId, qs, view, ...learnLinks(req,projectId) },
      view,
      `/ros/today${qs}`,
      'Today'
    );
  });
  routes.push('GET /ros/apps');

  return { mounted: true, routes };
}

export default registerRosFinalClosureRoutes;
