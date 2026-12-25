/**
 * RankHub ROS — Operations & Field Native Pages Plugin (Gemini, 2026-12-11)
 * Base: live main 45a35687996f670eb4c8755bda123aa15a828bd2
 *
 * Mounts 6 additional native pages backed 100% by existing, verified store
 * adapter methods and existing ROS engines on main (zero new migrations, zero
 * parallel data paths, strictly behind ROS_FULL_SUITE).
 *
 * Routes registered (all GET routes answer ?format=json with their view model):
 *   1. GET  /ros/properties           — PM Properties & Units + Quick Work Order
 *      POST /ros/properties/work-order — Create Quick Work Order (createQuickWorkOrder)
 *   2. GET  /ros/follow-ups           — Stale Bid Follow-Up Queue (getFollowUpJobsData)
 *   3. GET  /ros/timecards            — Crew Timecards & Shifts (listTimecardEntries)
 *      POST /ros/timecards/clock      — Clock In / Clock Out (recordClockEvent)
 *   4. GET  /ros/equipment            — Equipment & Facility Assets (listEquipment)
 *      POST /ros/equipment            — Add Equipment / Asset (createEquipment)
 *   5. GET  /ros/jobs/:id/photo-report — Before/During/After Photo Report (getJobPhotoReportData)
 *   6. GET  /ros/jobs/:id/completion  — Job Completion Record (getCompletionData)
 */

import { translator } from '../i18n.js';
import { sanitizeContractorCopy } from './ros-universal-schema.js';
import {
  WORK_ORDER_PRIORITIES,
  validateWorkOrderQuickPayload,
  buildPropertyListViewModel,
} from './ros-pm-properties-engine.js';
import { buildBidFollowUpQueue } from './ros-followup-engine.js';
import {
  validateClockEventPayload,
  computeTimecardSummary,
} from './ros-timecard-engine.js';
import {
  EQUIPMENT_KINDS,
  validateEquipmentLogPayload,
  buildEquipmentHubViewModel,
} from './ros-equipment-engine.js';
import { buildBeforeAfterReportViewModel } from './ros-photo-report-engine.js';
import { buildCompletionRecord } from './ros-completion-cert-engine.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

export function registerRosOpsPagesRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) =>
    Number(req.query?.project || req.body?.project || req.activeProject?.id || 0) || null;

  const settingsOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) return { project: { id: projectId, name: 'RankHub' }, projects: [] };
    try {
      return (await store.getSettingsData({ projectId })) || { project: { id: projectId, name: 'RankHub' }, projects: [] };
    } catch {
      return { project: { id: projectId, name: 'RankHub' }, projects: [] };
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

  // ================================================================
  // 1. PROPERTIES & QUICK WORK ORDER — /ros/properties
  // ================================================================
  async function renderProperties(req, reply, problem = '') {
    reply.header?.('Cache-Control', 'private, no-store');
    const projectId = projectIdOf(req);
    const data = await store?.getPmPropertiesData?.({ projectId });
    const canViewJobs = req.canOpenRelated?.('/ros/jobs/:id') ?? true;
    const view = {
      ...buildPropertyListViewModel({ ...data, projectId, searchQuery:req.query?.q, canViewJobs }),
      priorities: WORK_ORDER_PRIORITIES,
      flash: req.query?.saved === '1' ? 'Draft saved. Open the request to review approval and arrange service. No crew has been dispatched.' : null,
      classic_href: '/pm/properties?project=' + projectId,
      canDraft: !!req.packScope?.canDraftMaintenance,
      canPrice: !!req.packScope?.canPriceMaintenance,
      canViewOrders: !!req.canOpenRelated?.('/ros/jobs'),
      canViewApprovals: !!req.canOpenRelated?.('/ros/approvals'),
    };
    return page(req, reply, 'ros/page-properties.ejs', {
      projectId, view, problem, attempt: problem ? req.body : {},
    }, view, '/library/app/jobs');
  }
  app.get('/ros/properties', async (req, reply) => renderProperties(req, reply));
  routes.push('GET /ros/properties');

  app.post('/ros/properties/work-order', async (req, reply) => {
    const projectId = projectIdOf(req);
    const json = req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json');
    const problem = (status, error) => {
      reply.code(status);
      if (json || typeof reply.view !== 'function') return reply.send({ error });
      return renderProperties(req, reply, error);
    };
    const check = validateWorkOrderQuickPayload({ ...req.body, project: projectId });
    if (!check.valid) return problem(400, check.error);
    try {
      const created = await store?.createQuickWorkOrder?.({ ...check.payload, projectId });
      if (!created?.id) return problem(503, 'Save could not be confirmed. Check the order list before trying again.');
      if (json) return { ok: true, work_order: created };
      return reply.redirect('/ros/properties?project=' + projectId + '&saved=1#order-' + created.id, 303);
    } catch (err) {
      if (!err.crm) throw err;
      return problem(err.statusCode, err.message);
    }
  });
  routes.push('POST /ros/properties/work-order');

  // ================================================================
  // 2. BID FOLLOW-UPS — /ros/follow-ups
  // ================================================================
  app.get('/ros/follow-ups', async (req, reply) => {
    const projectId = projectIdOf(req);
    const staleDays = Math.max(1, Math.min(90, Number(req.query?.days || 3) || 3));
    const data = store?.getFollowUpJobsData
      ? await store.getFollowUpJobsData({ projectId })
      : { jobs: [], companyName: '' };

    const queue = buildBidFollowUpQueue({
      jobs: data.jobs || [],
      companyName: data.companyName || '',
      staleDays,
      projectId,
    });

    const items = (queue.items || []).map((item) => ({
      ...item,
      href: `/ros/jobs/${encodeURIComponent(String(item.job_id))}?project=${projectId || ''}`,
    }));

    const view = {
      ...queue,
      items,
      stale_days: staleDays,
    };

    return page(req, reply, 'ros/page-follow-ups.ejs', { projectId, view }, view, '/ros/jobs');
  });
  routes.push('GET /ros/follow-ups');

  // ================================================================
  // 3. TIMECARDS — /ros/timecards & POST /ros/timecards/clock
  // ================================================================
  const renderShifts = async (req, reply, error = null) => {
    const projectId = projectIdOf(req);
    const entries = store?.listTimecardEntries
      ? await store.listTimecardEntries({ projectId })
      : [];

    const summary = computeTimecardSummary({ entries, projectId });
    const normalizedEntries = (entries || []).map((e) => ({
      ...e,
      worker_name: sanitizeContractorCopy(e.worker_name || 'Crew member'),
      note: sanitizeContractorCopy(e.note || ''),
      job_href: e.job_id ? `/ros/jobs/${encodeURIComponent(String(e.job_id))}?project=${projectId || ''}` : null,
      is_open: !e.clock_out,
    }));

    const view = {
      ...summary,
      entries: normalizedEntries,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
    };

    const jobs = req.query?.format !== 'json' && store?.listJobs ? await store.listJobs({ projectId }) : [];
    const workers = req.query?.format !== 'json' && store?.listActiveWorkers ? await store.listActiveWorkers({ projectId }) : [];
    const linkedWorker = workers.find((w) => Number(w.user_id) === Number(req.auth?.user?.id)) || null;
    return page(req, reply, 'ros/page-timecards.ejs', {
      projectId, view, jobs, workers, linkedWorker, manageTeam: req.packScope?.canManageTeam === true,
      error, previous: error ? req.body || {} : {},
    }, view, '/library/app/schedule');
  };
  app.get('/ros/timecards', (req, reply) => renderShifts(req, reply));
  routes.push('GET /ros/timecards');

  app.post('/ros/timecards/clock', async (req, reply) => {
    const projectId = projectIdOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const tr = translator(req.lang);
    const rejectClock = (status, error) => {
      reply.code(status);
      if (req.query?.format !== 'json' && String(req.headers?.accept || '').includes('text/html')) {
        return renderShifts(req, reply, error);
      }
      return reply.send({ error });
    };
    const check = validateClockEventPayload({ ...body, project: projectId });
    if (!check.valid) {
      return rejectClock(400, tr(check.error || 'Invalid clock event.'));
    }
    if (!store?.recordClockEvent) {
      return rejectClock(501, tr('Timecard clock handler is not configured.'));
    }
    try {
      const entry = await store.recordClockEvent({ ...check.payload, projectId });
      if (req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json')) {
        return { ok: true, entry };
      }
      const msg = String(check.payload.action || '').includes('out') ? 'Clocked out.' : 'Clocked in.';
      return reply.redirect(`/ros/timecards?project=${projectId || ''}&saved=${encodeURIComponent(msg)}`, 303);
    } catch (err) {
      const reason = sanitizeContractorCopy(err?.message || 'Could not record clock event.');
      const translated = tr(reason);
      const fallback = tr('Could not record clock event.');
      return rejectClock(400, translated === reason && req.lang === 'es' ? fallback : translated);
    }
  });
  routes.push('POST /ros/timecards/clock');

  // ================================================================
  // 4. EQUIPMENT & ASSETS — /ros/equipment & POST /ros/equipment
  // ================================================================
  app.get('/ros/equipment', async (req, reply) => {
    const projectId = projectIdOf(req);
    const items = store?.listEquipment
      ? await store.listEquipment({ projectId })
      : [];

    const vm = buildEquipmentHubViewModel({ items, projectId });
    const view = {
      ...vm,
      kinds: EQUIPMENT_KINDS,
      flash: req.query?.saved ? sanitizeContractorCopy(String(req.query.saved)) : null,
    };

    return page(req, reply, 'ros/page-equipment.ejs', { projectId, view }, view, '/library/app/jobs');
  });
  routes.push('GET /ros/equipment');

  app.post('/ros/equipment', async (req, reply) => {
    const projectId = projectIdOf(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const check = validateEquipmentLogPayload({ ...body, project: projectId });
    if (!check.valid) {
      return reply.code(400).send({ error: check.error || 'Invalid equipment details.' });
    }
    if (!store?.createEquipment) {
      return reply.code(501).send({ error: 'Equipment creation is not configured.' });
    }
    try {
      const created = await store.createEquipment({ ...check.payload, projectId });
      if (req.query?.format === 'json' || String(req.headers?.accept || '').includes('application/json')) {
        return { ok: true, equipment: created };
      }
      return reply.redirect(`/ros/equipment?project=${projectId || ''}&saved=${encodeURIComponent('Equipment added.')}`, 303);
    } catch (err) {
      return reply.code(400).send({ error: sanitizeContractorCopy(err?.message || 'Could not add equipment.') });
    }
  });
  routes.push('POST /ros/equipment');

  // ================================================================
  // 5. JOB PHOTO REPORT — /ros/jobs/:id/photo-report
  // ================================================================
  app.get('/ros/jobs/:id/photo-report', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    if (!jobId) return reply.code(404).send({ error: 'Job not found.' });

    const data = store?.getJobPhotoReportData
      ? await store.getJobPhotoReportData({ projectId, jobId })
      : null;

    if (!data || !data.job) {
      return reply.code(404).send({ error: 'Job not found.' });
    }

    const report = buildBeforeAfterReportViewModel({
      job: data.job,
      companyProfile: data.companyProfile || { name: data.project?.name || '' },
      photos: data.photos || [],
      projectId,
    });

    const view = { project_id: projectId, job_id: jobId, report };
    return page(
      req,
      reply,
      'ros/page-photo-report.ejs',
      { projectId, jobId, report, view },
      view,
      `/ros/jobs/${encodeURIComponent(String(jobId))}?project=${projectId || ''}`
    );
  });
  routes.push('GET /ros/jobs/:id/photo-report');

  // ================================================================
  // 6. JOB COMPLETION RECORD — /ros/jobs/:id/completion
  // ================================================================
  app.get('/ros/jobs/:id/completion', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = Number(req.params?.id || 0);
    if (!jobId) return reply.code(404).send({ error: 'Job not found.' });

    const data = store?.getCompletionData
      ? await store.getCompletionData(projectId, jobId)
      : null;

    if (!data || !data.job) {
      return reply.code(404).send({ error: 'Job not found.' });
    }

    const record = buildCompletionRecord({
      company: data.company || { name: '' },
      job: data.job,
      customer: data.customer || {},
      warrantyTerms: data.warrantyTerms || '',
      completedDate: data.completedDate || '',
      completedItems: data.completedItems || [],
      projectId,
    });

    const view = { project_id: projectId, job_id: jobId, job: data.job, record };
    return page(
      req,
      reply,
      'ros/page-completion.ejs',
      { projectId, jobId, job: data.job, record, view },
      view,
      `/ros/jobs/${encodeURIComponent(String(jobId))}?project=${projectId || ''}`
    );
  });
  routes.push('GET /ros/jobs/:id/completion');

  return { mounted: true, routes };
}

export default registerRosOpsPagesRoutes;
