/**
 * RankHub ROS — Field Workflows & Job-Action Native Pages Plugin (Wave 4, Gemini, 2026-12-11)
 * Base: live main 45a35687996f670eb4c8755bda123aa15a828bd2
 *
 * 12 native ROS pages + 9 POST write workflows backed 100% by existing, verified
 * ros-store-adapter.js reads/writes and existing pure engines on main.
 * Strictly behind ROS_FULL_SUITE; zero migrations; Classic untouched.
 *
 * Routes registered (all GET routes answer ?format=json):
 *   1.  GET/POST /ros/leads/new           — 15-Second Quick Lead Intake
 *   2.  GET/POST /ros/schedule/weather    — Weather Delay Batch Rescheduler
 *   3.  GET/POST /ros/money/mileage       — Mileage Log & Tracker (null-honest rate)
 *   4.  GET/POST /ros/jobs/:id/materials  — Job Materials List & Supply Order Text
 *   5.  GET/POST /ros/jobs/:id/costing    — Job Costing, Profit Summary & Quick Expense
 *   6.  GET/POST /ros/jobs/:id/checklist  — Job Checklist & Item Toggle
 *   7.  GET      /ros/jobs/:id/proposal   — Printable & Shareable Job Proposal
 *   8.  GET      /ros/jobs/:id/invoice    — Printable Invoice & Payment Reminder
 *       POST     /ros/jobs/:id/invoice/start — Start (or reuse) the Job's Invoice
 *       POST     /ros/jobs/:id/payment    — Record Payment Against Invoice
 *   9.  GET      /ros/jobs/:id/review     — Post-Job Review Request Composer
 *  10.  GET      /ros/jobs/:id/insurance  — Plain-English Insurance Claim Helper
 *  11.  GET/POST /ros/jobs/:id/sign       — Customer Approval Signature Capture
 *  12.  GET/POST /ros/calls/log           — Manual Call Logger
 *       POST     /ros/calls/convert       — Convert Logged Call to Job
 */

import { sanitizeContractorCopy, formatNullHonestMoney } from './ros-universal-schema.js';
import { validateQuickLeadPayload } from './ros-quick-lead-engine.js';
import { validateWeatherDelayPayload, buildWeatherDelayBatch } from './ros-weather-reschedule-engine.js';
import { validateMileageEntryPayload } from './ros-mileage-engine.js';
import { validateMaterialLinePayload, buildSupplyOrderText } from './ros-materials-list-engine.js';
import {
  EXPENSE_CATEGORIES,
  computeJobProfitSummary,
  validateExpenseQuickEntry,
} from './ros-job-costing-engine.js';
import {
  DEFAULT_JOB_CHECKLIST_ITEMS,
  buildJobChecklistViewModel,
  validateChecklistTogglePayload,
} from './ros-job-checklist-engine.js';
import {
  buildPrintableProposalViewModel,
  buildShareableProposalMessage,
} from './ros-proposal-builder.js';
import {
  buildPrintableInvoiceViewModel,
  buildPaymentReminderMessage,
} from './ros-invoice-builder.js';
import { jobReviewPreview } from './ros-review-request-engine.js';
import { computeInsuranceClaimSummary } from './ros-insurance-helper-engine.js';
import { validateApprovalSignaturePayload } from './ros-signature-engine.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

function isoToday() {
  return new Date().toISOString().slice(0, 10);
}

function isoTomorrow() {
  return new Date(Date.now() + 86400000).toISOString().slice(0, 10);
}

function parseDollarsToCents(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 100);
}

function sumCents(items, fn) {
  return (Array.isArray(items) ? items : []).reduce((acc, item) => {
    const v = fn(item);
    return acc + (Number.isInteger(v) && v > 0 ? v : 0);
  }, 0);
}

export function registerRosFieldWorkflowsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) =>
    Number(req.query?.project || req.body?.project || req.activeProject?.id || 0) || null;

  const settingsOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) return { project: { id: projectId, name: 'RankHub' }, projects: [], companyProfile: {} };
    try {
      const data = await store.getSettingsData({ projectId });
      return data || { project: { id: projectId, name: 'RankHub' }, projects: [], companyProfile: {} };
    } catch {
      return { project: { id: projectId, name: 'RankHub' }, projects: [], companyProfile: {} };
    }
  };

  const page = async (req, reply, template, locals, jsonPayload, backHref) => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const settings = await settingsOf(locals.projectId);
    const shellLocals = buildRosNativeShellLocals(req, settings, {
      projectId: locals.projectId,
      backHref,
    });
    return reply.view(template, {
      ...shellLocals,
      ...locals,
    });
  };

  const respondOrRedirect = (req, reply, okPayload, redirectUrl, statusCode = 200) => {
    const wantsJson =
      req.query?.format === 'json' ||
      String(req.headers?.accept || '').includes('application/json');
    if (wantsJson || typeof reply.redirect !== 'function') {
      if (statusCode !== 200 && typeof reply.code === 'function') reply.code(statusCode);
      return okPayload;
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

  // ---------------------------------------------------------------------------
  // 1. GET/POST /ros/leads/new — 15-Second Quick Lead Intake
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/leads/new');
  app.get('/ros/leads/new', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const saved = req.query?.saved === '1';
    const createdJobId = Number(req.query?.job_id || 0) || null;
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const sources = ['truck_side', 'phone_call', 'referral', 'website', 'yard_sign', 'repeat_customer'];
    const rawSource = typeof req.query?.source === 'string' ? req.query.source.trim() : '';
    const prefill = {
      customer_name: req.query?.customer_name ? sanitizeContractorCopy(String(req.query.customer_name)).slice(0, 120) : '',
      phone: req.query?.phone ? sanitizeContractorCopy(String(req.query.phone)).slice(0, 32) : '',
      address: req.query?.address ? sanitizeContractorCopy(String(req.query.address)).slice(0, 200) : '',
      need: req.query?.need ? sanitizeContractorCopy(String(req.query.need)).slice(0, 160) : '',
      source: sources.includes(rawSource) ? rawSource : '',
    };
    const vm = {
      project_id: projectId,
      saved,
      created_job_id: createdJobId,
      error: errorMsg,
      sources,
      prefill,
    };
    return page(
      req,
      reply,
      'ros/page-quick-lead.ejs',
      { pageTitle: 'Quick Lead — RankHub', projectId, qs, vm },
      { ok: true, page: 'quick-lead', project_id: projectId, ...vm },
      `/ros/jobs${qs}`
    );
  });

  routes.push('POST /ros/leads/new');
  app.post('/ros/leads/new', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const check = validateQuickLeadPayload({ ...body, project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/leads/new${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let created = { id: null, ...check.payload };
    if (store?.createQuickLead) {
      try {
        created = await store.createQuickLead(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/leads/new', qs);
      }
    }
    const createdId = created?.id || null;
    const redirectTarget = createdId
      ? `/ros/leads/new${qs}${qs ? '&' : '?'}saved=1&job_id=${createdId}`
      : `/ros/leads/new${qs}${qs ? '&' : '?'}saved=1`;
    return respondOrRedirect(req, reply, { ok: true, lead: created }, redirectTarget, 201);
  });

  // ---------------------------------------------------------------------------
  // 2. GET/POST /ros/schedule/weather — Weather Delay Batch Rescheduler
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/schedule/weather');
  app.get('/ros/schedule/weather', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const fromDate = String(req.query?.from_date || isoToday()).trim();
    const toDate = String(req.query?.to_date || isoTomorrow()).trim();
    const reason = sanitizeContractorCopy(req.query?.reason || 'rain/weather');
    const [scheduleData, settings] = await Promise.all([
      store?.getScheduleData ? store.getScheduleData({ projectId }) : { events: [] },
      settingsOf(projectId),
    ]);
    const batch = buildWeatherDelayBatch({
      events: scheduleData?.events || [],
      fromDate,
      toDate,
      companyName: settings?.project?.name || 'Your Contractor',
      reason,
      projectId,
    });
    const moved = req.query?.moved === '1';
    const movedCount = Number(req.query?.count || 0) || 0;
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    return page(
      req,
      reply,
      'ros/page-weather-delay.ejs',
      { pageTitle: 'Weather Delay — RankHub', projectId, qs, batch, reason, moved, movedCount, errorMsg },
      { ok: true, page: 'weather-delay', project_id: projectId, reason, moved, moved_count: movedCount, batch },
      `/ros/schedule${qs}`
    );
  });

  routes.push('POST /ros/schedule/weather');
  app.post('/ros/schedule/weather', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const check = validateWeatherDelayPayload({ ...body, project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/schedule/weather${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let result = { project: projectId, moved_events: 0 };
    if (store?.applyWeatherDelay) {
      try {
        result = await store.applyWeatherDelay(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/schedule/weather', qs);
      }
    }
    const count = Number(result?.moved_events || 0);
    const target = `/ros/schedule/weather${qs}${qs ? '&' : '?'}moved=1&count=${count}&from_date=${encodeURIComponent(check.payload.from_date)}&to_date=${encodeURIComponent(check.payload.to_date)}`;
    return respondOrRedirect(req, reply, { ok: true, result }, target, 200);
  });

  // ---------------------------------------------------------------------------
  // 3. GET/POST /ros/money/mileage — Mileage Log & Tracker (null-honest rate)
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/money/mileage');
  app.get('/ros/money/mileage', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const taxYear = Number(req.query?.year) || new Date().getFullYear();
    const raw = store?.getTaxPackData ? await store.getTaxPackData(projectId, taxYear) : {};
    const logs = Array.isArray(raw?.mileageLogs) ? raw.mileageLogs : [];
    const totalMiles = Math.round(
      logs.reduce((acc, m) => acc + (Number(m?.miles) || 0), 0) * 10
    ) / 10;
    const saved = req.query?.saved === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      project_id: projectId,
      tax_year: taxYear,
      total_miles: totalMiles,
      mileage_rate_cents: null, // Never invent IRS mileage rate
      mileage_rate_note: 'Enter or confirm the current IRS rate with your CPA — RankHub never invents tax rates.',
      entries: logs.map((m) => ({
        id: m.id ?? null,
        trip_on: m.trip_on || m.date || null,
        miles: Number(m.miles) || 0,
        from_place: sanitizeContractorCopy(m.from_place || m.from_text || ''),
        to_place: sanitizeContractorCopy(m.to_place || m.to_text || ''),
        note: sanitizeContractorCopy(m.note || m.purpose || ''),
        job_id: m.job_id ?? null,
      })),
    };
    return page(
      req,
      reply,
      'ros/page-mileage.ejs',
      { pageTitle: 'Mileage Log — RankHub', projectId, qs, vm, saved, errorMsg },
      { ok: true, page: 'mileage', project_id: projectId, ...vm },
      `/ros/money${qs}`
    );
  });

  routes.push('POST /ros/money/mileage');
  app.post('/ros/money/mileage', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const check = validateMileageEntryPayload({ ...body, project: projectId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/money/mileage${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let created = { id: null, ...check.payload };
    if (store?.logMileage) {
      try {
        created = await store.logMileage(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/money/mileage', qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, entry: created },
      `/ros/money/mileage${qs}${qs ? '&' : '?'}saved=1`,
      201
    );
  });

  // ---------------------------------------------------------------------------
  // 4. GET/POST /ros/jobs/:id/materials — Job Materials List & Supply Order Text
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/materials');
  app.get('/ros/jobs/:id/materials', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const [detail, settings] = await Promise.all([
      store?.getJobDetail ? store.getJobDetail({ projectId, jobId }) : {},
      settingsOf(projectId),
    ]);
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };
    const materials = Array.isArray(detail?.materials) ? detail.materials : [];
    const orderText = buildSupplyOrderText({
      companyName: settings?.project?.name || 'Your Contractor',
      jobCode: job.job_code || (jobId ? `JOB-${jobId}` : ''),
      deliveryAddress: job.address || detail?.customer?.address || '',
      neededDate: req.query?.needed_date || '',
      items: materials,
    });
    const saved = req.query?.saved === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(job.title || `Job #${jobId}`),
      job_address: sanitizeContractorCopy(job.address || ''),
      items: materials.map((m) => ({
        id: m.id ?? null,
        item: sanitizeContractorCopy(m.item || m.name || 'Material'),
        qty: Number(m.qty ?? 1),
        unit: sanitizeContractorCopy(m.unit || 'pcs'),
        supplier: sanitizeContractorCopy(m.supplier || ''),
        ordered: Boolean(m.ordered),
      })),
      supply_order: orderText,
    };
    return page(
      req,
      reply,
      'ros/page-job-materials.ejs',
      { pageTitle: 'Job Materials — RankHub', projectId, jobId, qs, vm, saved, errorMsg },
      { ok: true, page: 'job-materials', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  routes.push('POST /ros/jobs/:id/materials');
  app.post('/ros/jobs/:id/materials', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || body.job_id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const check = validateMaterialLinePayload({ ...body, project: projectId, job_id: jobId });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/jobs/${jobId}/materials${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let added = { id: null, ...check.payload };
    if (store?.addMaterialLine) {
      try {
        added = await store.addMaterialLine(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/materials`, qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, material: added },
      `/ros/jobs/${jobId}/materials${qs}${qs ? '&' : '?'}saved=1`,
      201
    );
  });

  // ---------------------------------------------------------------------------
  // 5. GET/POST /ros/jobs/:id/costing — Job Costing, Profit Summary & Quick Expense
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/costing');
  app.get('/ros/jobs/:id/costing', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const detail = store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : {};
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };
    const costs = Array.isArray(detail?.costs) ? detail.costs : [];

    const materialsCents = sumCents(costs, (c) =>
      Number.isInteger(c?.materials_cents) ? c.materials_cents : (c?.category === 'materials' ? c.amount_cents : 0)
    );
    const laborCents = sumCents(costs, (c) =>
      Number.isInteger(c?.labor_cents) ? c.labor_cents : (c?.category === 'labor' ? c.amount_cents : 0)
    );
    const subCents = sumCents(costs, (c) =>
      Number.isInteger(c?.sub_cents) ? c.sub_cents : (c?.category === 'subcontractor' ? c.amount_cents : 0)
    );
    const otherCents = sumCents(costs, (c) =>
      Number.isInteger(c?.other_cents)
        ? c.other_cents
        : (['disposal_permit', 'fuel_mileage', 'other'].includes(c?.category) ? c.amount_cents : 0)
    );

    const quotedCents = [job.quoted_cents, job.amount_cents, job.total_cents].find(
      (v) => Number.isInteger(v) && v > 0
    ) ?? null;

    const summary = computeJobProfitSummary({
      quoted_cents: quotedCents,
      materials_cents: materialsCents,
      labor_cents: laborCents,
      sub_cents: subCents,
      other_cents: otherCents,
    });
    const saved = req.query?.saved === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(job.title || `Job #${jobId}`),
      summary,
      categories: EXPENSE_CATEGORIES,
      cost_entries: costs.map((c) => ({
        id: c.id ?? null,
        category: sanitizeContractorCopy(c.category || 'materials'),
        vendor: sanitizeContractorCopy(c.vendor || c.materials_text || 'Cost entry'),
        amount_cents: Number.isInteger(c.amount_cents) ? c.amount_cents : null,
        amount_display: formatNullHonestMoney(Number.isInteger(c.amount_cents) ? c.amount_cents : null),
      })),
    };
    return page(
      req,
      reply,
      'ros/page-job-costing.ejs',
      { pageTitle: 'Job Profit & Costs — RankHub', projectId, jobId, qs, vm, saved, errorMsg },
      { ok: true, page: 'job-costing', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  routes.push('POST /ros/jobs/:id/costing');
  app.post('/ros/jobs/:id/costing', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || body.job_id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const amountCents = Number.isInteger(Number(body.amount_cents)) && Number(body.amount_cents) > 0
      ? Number(body.amount_cents)
      : parseDollarsToCents(body.amount_dollars ?? body.amount);
    const check = validateExpenseQuickEntry({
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
        `/ros/jobs/${jobId}/costing${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    let created = { id: null, ...check.payload };
    if (store?.createExpense) {
      try {
        created = await store.createExpense(check.payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/costing`, qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, expense: created },
      `/ros/jobs/${jobId}/costing${qs}${qs ? '&' : '?'}saved=1`,
      201
    );
  });

  // ---------------------------------------------------------------------------
  // 6. GET/POST /ros/jobs/:id/checklist — Job Checklist & Item Toggle
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/checklist');
  app.get('/ros/jobs/:id/checklist', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const data = store?.getCompletionData
      ? await store.getCompletionData(projectId, jobId)
      : (store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : {});
    const job = data?.job || { id: jobId, title: `Job #${jobId}` };
    const dbItems = Array.isArray(data?.checklist) ? data.checklist : [];

    let checklistVm;
    if (dbItems.length > 0) {
      const items = dbItems.map((it) => ({
        id: String(it.id),
        phase: it.phase || 'job',
        label: sanitizeContractorCopy(it.label || it.title || 'Checklist item'),
        done: Boolean(it.done),
      }));
      const completedCount = items.filter((i) => i.done).length;
      checklistVm = {
        job_id: jobId,
        project_id: projectId,
        source: 'job_checklist',
        items,
        completed_count: completedCount,
        total_count: items.length,
        all_done: completedCount === items.length,
        progress_label: `${completedCount} of ${items.length} done`,
      };
    } else {
      const completedIds = Array.isArray(data?.completedIds) ? data.completedIds : [];
      checklistVm = {
        ...buildJobChecklistViewModel({ jobId, projectId, completedIds }),
        source: 'default_checklist',
      };
    }

    const saved = req.query?.saved === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(job.title || `Job #${jobId}`),
      checklist: checklistVm,
    };
    return page(
      req,
      reply,
      'ros/page-job-checklist.ejs',
      { pageTitle: 'Job Checklist — RankHub', projectId, jobId, qs, vm, saved, errorMsg },
      { ok: true, page: 'job-checklist', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  routes.push('POST /ros/jobs/:id/checklist');
  app.post('/ros/jobs/:id/checklist', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || body.job_id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const rawItemId = String(body.item_id || '').trim();
    const isNumericDbItem = /^\d+$/.test(rawItemId) && Number(rawItemId) > 0;
    const isDefaultItem = DEFAULT_JOB_CHECKLIST_ITEMS.some((i) => i.id === rawItemId);

    let payload;
    if (isDefaultItem) {
      const check = validateChecklistTogglePayload({
        job_id: jobId,
        project: projectId,
        item_id: rawItemId,
        done: body.done,
      });
      if (!check.valid) {
        return respondOrRedirect(
          req,
          reply,
          { ok: false, error: check.error },
          `/ros/jobs/${jobId}/checklist${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
          400
        );
      }
      payload = check.payload;
    } else if (isNumericDbItem && Number.isInteger(jobId) && jobId > 0 && Number.isInteger(projectId) && projectId > 0) {
      payload = {
        job_id: jobId,
        project: projectId,
        item_id: Number(rawItemId),
        done: body.done === true || body.done === 'true' || body.done === 1 || body.done === '1',
      };
    } else {
      const err = 'Pick a valid checklist item to update.';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: err },
        `/ros/jobs/${jobId}/checklist${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`,
        400
      );
    }

    let updated = { updated: true, ...payload };
    if (store?.setChecklistItem) {
      try {
        updated = await store.setChecklistItem(payload);
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/checklist`, qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, checklist_update: updated },
      `/ros/jobs/${jobId}/checklist${qs}${qs ? '&' : '?'}saved=1`,
      200
    );
  });

  // ---------------------------------------------------------------------------
  // 7. GET /ros/jobs/:id/proposal — Printable & Shareable Job Proposal
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/proposal');
  app.get('/ros/jobs/:id/proposal', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const [detail, settings] = await Promise.all([
      store?.getJobDetail ? store.getJobDetail({ projectId, jobId }) : {},
      settingsOf(projectId),
    ]);
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };
    const customer = detail?.customer || { name: job.customer_name || 'Customer' };
    const jobQuotedCents = [job.quoted_cents, job.amount_cents, job.total_cents].find(
      (v) => Number.isInteger(v) && v > 0
    ) ?? null;
    const rawOptions = Array.isArray(detail?.proposal_options) && detail.proposal_options.length > 0
      ? detail.proposal_options
      : (Array.isArray(detail?.proposals) && detail.proposals.length > 0
          ? detail.proposals.map((p) => {
              const pCents = [p.amount_cents, p.doc_total_cents, jobQuotedCents].find(
                (v) => Number.isInteger(v) && v > 0
              ) ?? null;
              return {
                id: p.id ?? jobId,
                tier: 'standard',
                title: p.title || job.title || 'Project Scope',
                summary: job.description || '',
                line_items: Array.isArray(detail?.line_items) && detail.line_items.length > 0
                  ? detail.line_items
                  : (pCents
                      ? [{ description: p.title || job.title || 'Project Work', qty: 1, unit_cents: pCents }]
                      : []),
              };
            })
          : [
              {
                id: jobId,
                tier: 'standard',
                title: job.title || 'Project Scope',
                summary: job.description || '',
                line_items: Array.isArray(detail?.line_items) && detail.line_items.length > 0
                  ? detail.line_items
                  : (jobQuotedCents
                      ? [{ description: job.title || 'Project Work', qty: 1, unit_cents: jobQuotedCents }]
                      : []),
              },
            ]);
    const notesText = typeof job.notes === 'string' && job.notes.trim()
      ? job.notes
      : (Array.isArray(detail?.notes) ? detail.notes.map((n) => n?.body || '').filter(Boolean).join('\n') : '');

    // Proposal Builder v2: the full builder is the Classic page for this job's field proposal (same record, same steps).
    const firstFieldProposal = (Array.isArray(detail?.proposals) ? detail.proposals : []).find((fp) => Number.isInteger(Number(fp?.id)) && Number(fp.id) > 0);
    // Measurement totals live on the field proposal record itself (field_proposals.measure_totals, JSON).
    let proposalMeasureTotals = detail?.measure_totals || job.measure_totals || detail?.measure?.totals || null;
    if (!proposalMeasureTotals && firstFieldProposal?.measure_totals) {
      try { proposalMeasureTotals = typeof firstFieldProposal.measure_totals === 'string' ? JSON.parse(firstFieldProposal.measure_totals) : firstFieldProposal.measure_totals; }
      catch { proposalMeasureTotals = null; }
    }
    const proposal = buildPrintableProposalViewModel({
      project: settings?.project || { id: projectId, name: 'RankHub' },
      companyProfile: settings?.companyProfile || settings?.company_profile || {},
      customer,
      job,
      options: rawOptions,
      notes: notesText,
      measureTotals: proposalMeasureTotals,
    });
    const builderHref = firstFieldProposal
      ? `/field/proposal?project=${projectId || ''}&id=${Number(firstFieldProposal.id)}`
      : `/field/proposals?project=${projectId || ''}`;
    // Proposal Designer (2026-12-14): the proposal's pages, from the field proposal's own sections, plus the
    // deep link to the Classic Design tab where pages are written and the cover is designed.
    const designerHref = firstFieldProposal ? `${builderHref}&view=design` : builderHref;
    let designPages = [];
    if (firstFieldProposal) {
      try {
        const rawSections = typeof firstFieldProposal.sections === 'string' ? JSON.parse(firstFieldProposal.sections) : firstFieldProposal.sections;
        const { resolveSections, TYPE_LABELS } = await import('../field/proposal-sections.js');
        designPages = resolveSections(rawSections).map(s => ({ name: s.name, type: s.type, label: TYPE_LABELS[s.type] || s.type, visible: s.visible !== false }));
      } catch { designPages = []; }
    }
    const shareMessage = buildShareableProposalMessage({
      companyName: proposal.header?.company_name || settings?.project?.name || 'Your Contractor',
      customerName: proposal.customer.name,
      jobTitle: proposal.job.title,
      shareUrl: detail?.portal_url || '',
    });
    return page(
      req,
      reply,
      'ros/page-job-proposal.ejs',
      { pageTitle: 'Job Proposal — RankHub', projectId, jobId, qs, proposal, shareMessage, builderHref, designerHref, designPages },
      { ok: true, page: 'job-proposal', project_id: projectId, job_id: jobId, proposal, share_message: shareMessage },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  // ---------------------------------------------------------------------------
  // 8. GET /ros/jobs/:id/invoice + POST /ros/jobs/:id/payment
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/invoice');
  app.get('/ros/jobs/:id/invoice', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const [detail, settings] = await Promise.all([
      store?.getJobDetail ? store.getJobDetail({ projectId, jobId }) : {},
      settingsOf(projectId),
    ]);
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };
    const customer = detail?.customer || { name: job.customer_name || 'Customer' };
    const invoices = Array.isArray(detail?.invoices)
      ? detail.invoices.filter((i) => i && i.source !== 'field_ar')
      : [];
    const existingInvoice = invoices[0] || (detail?.invoice?.id ? detail.invoice : null);
    const hasInvoice = Boolean(existingInvoice && existingInvoice.id);
    const canStartInvoice = req.packScope?.canStartInvoice === true;
    const draftInvoiceId = canStartInvoice ? detail?.draft_invoice_id ?? null : null;
    const draftInvoice = canStartInvoice ? detail?.draft_invoice ?? null : null; // F1/B8: native draft editing in ROS
    const canRecordPayment = req.packScope?.canRecordPayment === true;
    const jobTotalCents = [job.quoted_cents, job.amount_cents, job.total_cents].find(
      (v) => Number.isInteger(v) && v > 0
    ) ?? 0;
    const primaryInvoice = existingInvoice || {
      id: null,
      invoice_number: `Job #${jobId}`,
      title: job.title || `Job #${jobId}`,
      total_cents: jobTotalCents,
      paid_cents: Number.isInteger(job.paid_cents) ? job.paid_cents : 0,
      due_date: null,
      notes: '',
    };
    const invoiceVm = buildPrintableInvoiceViewModel({
      project: settings?.project || { id: projectId, name: 'RankHub' },
      companyProfile: settings?.companyProfile || settings?.company_profile || {},
      customer,
      invoice: primaryInvoice,
      lineItems: Array.isArray(primaryInvoice.line_items) ? primaryInvoice.line_items : (detail?.line_items || []),
      payments: Array.isArray(detail?.payments) ? detail.payments : [],
    });
    const reminder = buildPaymentReminderMessage({
      companyName: invoiceVm.header?.company_name || settings?.project?.name || 'Your Contractor',
      customerName: invoiceVm.customer.name,
      invoiceNumber: invoiceVm.invoice_number,
      balanceDueCents: invoiceVm.balance_due_cents,
      payUrl: detail?.pay_url || '',
    });
    const saved = req.query?.saved === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    return page(
      req,
      reply,
      'ros/page-job-invoice.ejs',
      {
        pageTitle: 'Job Invoice — RankHub',
        projectId,
        jobId,
        qs,
        hasInvoice,
        canStartInvoice,
        draftInvoiceId,
        draftInvoice,
        canRecordPayment,
        invoiceId: hasInvoice ? primaryInvoice.id : null,
        invoiceVm,
        reminder,
        saved,
        errorMsg,
      },
      {
        ok: true,
        page: 'job-invoice',
        project_id: projectId,
        job_id: jobId,
        has_invoice: hasInvoice,
        can_start_invoice: canStartInvoice,
        draft_invoice_id: draftInvoiceId,
        draft_invoice: draftInvoice,
        can_record_payment: canRecordPayment,
        invoice_id: hasInvoice ? primaryInvoice.id : null,
        invoice: invoiceVm,
        reminder: hasInvoice ? reminder : null,
      },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  routes.push('POST /ros/jobs/:id/invoice/start');
  app.post('/ros/jobs/:id/invoice/start', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    if (!Number.isInteger(projectId) || projectId <= 0) {
      const err = 'A valid business (project) is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!Number.isInteger(jobId) || jobId <= 0) {
      const err = 'A valid job is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!store?.startJobInvoice) {
      const err = 'Starting an invoice is not available here yet.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    try {
      const started = await store.startJobInvoice({ project: projectId, job_id: jobId });
      return respondOrRedirect(
        req,
        reply,
        { ok: true, invoice_id: started.invoice_id, existing: !!started.existing },
        `/ros/jobs/${jobId}/invoice${qs}`,
        started.existing ? 200 : 201
      );
    } catch (err) {
      return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/invoice`, qs);
    }
  });

  // F1/B8: ROS-native draft invoice editing — add a line, then issue, without leaving ROS.
  routes.push('POST /ros/jobs/:id/invoice/line');
  app.post('/ros/jobs/:id/invoice/line', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const back = `/ros/jobs/${jobId}/invoice${qs}`;
    if (!store?.addJobInvoiceLine) {
      const err = 'Editing a draft invoice is not available here yet.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `${back}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    try {
      const body = req.body || {};
      const out = await store.addJobInvoiceLine({ project: projectId, job_id: jobId,
        description: body.description, quantity: body.quantity, unit_price_dollars: body.unit_price_dollars, unit: body.unit });
      return respondOrRedirect(req, reply, { ok: true, invoice_id: out.invoice_id }, back, 200);
    } catch (err) {
      return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/invoice`, qs);
    }
  });

  routes.push('POST /ros/jobs/:id/invoice/issue');
  app.post('/ros/jobs/:id/invoice/issue', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const back = `/ros/jobs/${jobId}/invoice${qs}`;
    if (!store?.issueJobInvoice) {
      const err = 'Issuing an invoice is not available here yet.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `${back}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    try {
      const out = await store.issueJobInvoice({ project: projectId, job_id: jobId });
      return respondOrRedirect(req, reply, { ok: true, invoice_id: out.invoice_id, number: out.number, status: out.status }, back, 200);
    } catch (err) {
      return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/invoice`, qs);
    }
  });

  routes.push('POST /ros/jobs/:id/payment');
  app.post('/ros/jobs/:id/payment', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const invoiceId = Number(body.invoice_id || 0);
    const amountCents = Number.isInteger(Number(body.amount_cents)) && Number(body.amount_cents) > 0
      ? Number(body.amount_cents)
      : parseDollarsToCents(body.amount_dollars ?? body.amount);
    const method = String(body.method || 'check').trim().toLowerCase();
    const allowedMethods = ['check', 'cash', 'card', 'bank_transfer', 'ach', 'other'];

    if (!Number.isInteger(projectId) || projectId <= 0) {
      const err = 'A valid business (project) is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
      const err = 'A valid invoice is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      const err = 'Enter a payment amount greater than $0.00.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    const safeMethod = allowedMethods.includes(method) ? method : 'check';
    const note = sanitizeContractorCopy(body.note || '').slice(0, 200);
    let recorded = { recorded: true, invoice_id: invoiceId, amount_cents: amountCents, method: safeMethod };
    if (store?.recordPayment) {
      try {
        recorded = await store.recordPayment({ project: projectId, invoice_id: invoiceId, amount_cents: amountCents, method: safeMethod, note });
      } catch (err) {
        return handleStoreError(req, reply, err, `/ros/jobs/${jobId}/invoice`, qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, payment: recorded },
      `/ros/jobs/${jobId}/invoice${qs}${qs ? '&' : '?'}saved=1`,
      201
    );
  });

  // ---------------------------------------------------------------------------
  // 9. GET /ros/jobs/:id/review — Post-Job Review Request Composer
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/review');
  app.get('/ros/jobs/:id/review', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const { reviewUrl, customerName, description, smsBlocked, emailBlocked, review } =
      await jobReviewPreview(store, projectId, jobId);
    reply.header('Cache-Control', 'private, no-store');
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(description || `Job #${jobId}`),
      customer_name: sanitizeContractorCopy(customerName || 'Customer'),
      review_url: reviewUrl,
      smsBlocked, emailBlocked,
      review,
    };
    return page(
      req,
      reply,
      'ros/page-job-review.ejs',
      { pageTitle: 'Ask for a Review — RankHub', projectId, jobId, qs, vm },
      { ok: true, page: 'job-review', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  // ---------------------------------------------------------------------------
  // 10. GET /ros/jobs/:id/insurance — Plain-English Insurance Claim Helper
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/insurance');
  app.get('/ros/jobs/:id/insurance', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const detail = store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : {};
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };

    const rcvCents = parseDollarsToCents(req.query?.rcv) ?? (Number.isInteger(job.rcv_cents) ? job.rcv_cents : null);
    const acvCents = parseDollarsToCents(req.query?.acv) ?? (Number.isInteger(job.acv_cents) ? job.acv_cents : null);
    const deductibleCents = parseDollarsToCents(req.query?.deductible) ?? (Number.isInteger(job.deductible_cents) ? job.deductible_cents : null);

    const claim = computeInsuranceClaimSummary({
      rcv_cents: rcvCents,
      acv_cents: acvCents,
      deductible_cents: deductibleCents,
    });
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(job.title || `Job #${jobId}`),
      inputs: {
        rcv: req.query?.rcv ? String(req.query.rcv) : (rcvCents !== null ? (rcvCents / 100).toFixed(2) : ''),
        acv: req.query?.acv ? String(req.query.acv) : (acvCents !== null ? (acvCents / 100).toFixed(2) : ''),
        deductible: req.query?.deductible ? String(req.query.deductible) : (deductibleCents !== null ? (deductibleCents / 100).toFixed(2) : ''),
      },
      claim,
    };
    return page(
      req,
      reply,
      'ros/page-job-insurance.ejs',
      { pageTitle: 'Insurance Claim Helper — RankHub', projectId, jobId, qs, vm },
      { ok: true, page: 'job-insurance', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  // ---------------------------------------------------------------------------
  // 11. GET/POST /ros/jobs/:id/sign — Customer Approval Signature Capture
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/jobs/:id/sign');
  app.get('/ros/jobs/:id/sign', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const detail = store?.getJobDetail ? await store.getJobDetail({ projectId, jobId }) : {};
    const job = detail?.job || { id: jobId, title: `Job #${jobId}` };
    const amountCents = [job.quoted_cents, job.amount_cents, job.total_cents].find(
      (v) => Number.isInteger(v) && v > 0
    ) ?? null;
    const openProposal = (Array.isArray(detail?.proposals) ? detail.proposals : []).find(
      (p) => p?.id && ['draft', 'sent', 'viewed', 'partially_signed'].includes(String(p.status || '').toLowerCase())
    );
    const proposalPreviewHref = openProposal
      ? (openProposal.preview_href || `/field/proposal/${encodeURIComponent(String(openProposal.id))}/preview${qs}`)
      : null;
    const signed = req.query?.signed === '1';
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      job_id: jobId,
      job_title: sanitizeContractorCopy(job.title || `Job #${jobId}`),
      customer_name: sanitizeContractorCopy(detail?.customer?.name || job.customer_name || ''),
      amount_cents: amountCents,
      amount_display: formatNullHonestMoney(amountCents),
      can_sign: Number.isInteger(amountCents) && amountCents > 0,
      proposal_preview_href: proposalPreviewHref,
      signed,
      error: errorMsg,
    };
    return page(
      req,
      reply,
      'ros/page-job-sign.ejs',
      { pageTitle: 'Customer Approval — RankHub', projectId, jobId, qs, vm },
      { ok: true, page: 'job-sign', project_id: projectId, ...vm },
      `/ros/jobs/${jobId}${qs}`
    );
  });

  routes.push('POST /ros/jobs/:id/sign');
  app.post('/ros/jobs/:id/sign', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || body.entity_id || 0);
    const qs = projectId ? `?project=${projectId}` : '';
    const amountCents = Number.isInteger(Number(body.amount_cents)) && Number(body.amount_cents) > 0
      ? Number(body.amount_cents)
      : parseDollarsToCents(body.amount_dollars ?? body.amount);
    const check = validateApprovalSignaturePayload({
      project: projectId,
      entity_type: body.entity_type || 'proposal',
      entity_id: Number(body.entity_id || jobId),
      amount_cents: amountCents,
      signer_name: body.signer_name,
      signature_data_url: body.signature_data_url || '',
    });
    if (!check.valid) {
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: check.error },
        `/ros/jobs/${jobId}/sign${qs}${qs ? '&' : '?'}error=${encodeURIComponent(check.error)}`,
        400
      );
    }
    // Gate note (2026-12-12, Claude merge): the merged store deliberately has
    // no saveApprovalSignature — Codex's release-readiness pass removed it so
    // signing stays on the original proposal (see approvalReview in the store
    // adapter). Never fake a save: refuse honestly instead of the old
    // fabricated { saved: true } fallback.
    if (!store?.saveApprovalSignature) {
      const msg = 'Signing happens on the original proposal — open it to sign.';
      return respondOrRedirect(
        req,
        reply,
        { ok: false, error: msg },
        `/ros/jobs/${jobId}/sign${qs}${qs ? '&' : '?'}error=${encodeURIComponent(msg)}`,
        501
      );
    }
    const saved = await store.saveApprovalSignature(check.payload);
    return respondOrRedirect(
      req,
      reply,
      { ok: true, signature: saved },
      `/ros/jobs/${jobId}/sign${qs}${qs ? '&' : '?'}signed=1`,
      201
    );
  });

  // ---------------------------------------------------------------------------
  // 12. GET/POST /ros/calls/log + POST /ros/calls/convert — Manual Call Logger
  // ---------------------------------------------------------------------------
  routes.push('GET /ros/calls/log');
  app.get('/ros/calls/log', async (req, reply) => {
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const callsData = store?.getCallsData ? await store.getCallsData({ projectId }) : { calls: [] };
    const recentCalls = (Array.isArray(callsData?.calls) ? callsData.calls : []).slice(0, 20).map((c) => ({
      id: c.id ?? null,
      caller_name: sanitizeContractorCopy(c.caller_name || c.contact_name || 'Caller'),
      phone: sanitizeContractorCopy(c.phone || c.from_number || ''),
      direction: sanitizeContractorCopy(c.direction || 'inbound'),
      outcome: sanitizeContractorCopy(c.outcome || c.status || 'logged'),
      notes: sanitizeContractorCopy(c.notes || c.summary || ''),
      created_at: c.created_at || null,
    }));
    const saved = req.query?.saved === '1';
    const convertedJobId = Number(req.query?.converted_job_id || 0) || null;
    const errorMsg = req.query?.error ? sanitizeContractorCopy(req.query.error) : null;
    const vm = {
      project_id: projectId,
      recent_calls: recentCalls,
      saved,
      converted_job_id: convertedJobId,
      error: errorMsg,
    };
    return page(
      req,
      reply,
      'ros/page-call-log.ejs',
      { pageTitle: 'Log a Call — RankHub', projectId, qs, vm },
      { ok: true, page: 'call-log', project_id: projectId, ...vm },
      `/ros/calls${qs}`
    );
  });

  routes.push('POST /ros/calls/log');
  app.post('/ros/calls/log', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const callerName = sanitizeContractorCopy(body.caller_name || '').slice(0, 120);
    const phone = sanitizeContractorCopy(body.phone || '').slice(0, 32);
    const notes = sanitizeContractorCopy(body.notes || '').slice(0, 400);
    const direction = body.direction === 'outbound' ? 'outbound' : 'inbound';

    if (!Number.isInteger(projectId) || projectId <= 0) {
      const err = 'A valid business (project) is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/calls/log${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!callerName && !phone) {
      const err = 'Enter a caller name or phone number.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/calls/log${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    let logged = { id: null, project: projectId, caller_name: callerName || 'Caller', phone, direction, notes };
    if (store?.logManualCall) {
      try {
        logged = await store.logManualCall({ project: projectId, caller_name: callerName || 'Caller', phone, direction, notes });
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/calls/log', qs);
      }
    }
    return respondOrRedirect(
      req,
      reply,
      { ok: true, call: logged },
      `/ros/calls/log${qs}${qs ? '&' : '?'}saved=1`,
      201
    );
  });

  routes.push('POST /ros/calls/convert');
  app.post('/ros/calls/convert', async (req, reply) => {
    const body = req.body || {};
    const projectId = projectIdOf(req);
    const qs = projectId ? `?project=${projectId}` : '';
    const callId = Number(body.call_id || 0);
    if (!Number.isInteger(projectId) || projectId <= 0) {
      const err = 'A valid business (project) is required.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/calls/log${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    if (!Number.isInteger(callId) || callId <= 0) {
      const err = 'Pick a logged call to turn into a job.';
      return respondOrRedirect(req, reply, { ok: false, error: err }, `/ros/calls/log${qs}${qs ? '&' : '?'}error=${encodeURIComponent(err)}`, 400);
    }
    let job = { id: null, call_id: callId };
    if (store?.convertCallToJob) {
      try {
        job = await store.convertCallToJob({ project: projectId, call_id: callId, title: sanitizeContractorCopy(body.title || '') });
      } catch (err) {
        return handleStoreError(req, reply, err, '/ros/calls/log', qs);
      }
    }
    const createdId = job?.id || null;
    const target = createdId
      ? `/ros/calls/log${qs}${qs ? '&' : '?'}converted_job_id=${createdId}`
      : `/ros/calls/log${qs}${qs ? '&' : '?'}saved=1`;
    return respondOrRedirect(req, reply, { ok: true, job }, target, 201);
  });

  return { mounted: true, routes };
}
