/**
 * RankHub ROS — Unified Ship-Dark Full-Suite Fastify Plugin (All 10 Apps)
 * Node 22 ESM | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Wires every button and modal across Apps 1-10 to validated, project-scoped endpoints.
 */

import { buildTodayBriefViewModel } from './ros-today-engine.js';
import {
  buildJobDetailViewModel,
  validateJobArchivePayload,
  validateJobCustomerPayload,
  validateJobNotePayload,
  validateJobStarToggle,
  validateJobStatusPayload,
  validateJobTrashPayload,
  validateJobUnarchivePayload,
} from './ros-jobs-suite.js';
import {
  buildScheduleViewModel,
  validateScheduleJobPayload,
} from './ros-schedule-engine.js';
import {
  buildCustomerListViewModel,
  validateNewCustomerPayload,
} from './ros-customers-engine.js';
import {
  buildCallsHubViewModel,
  validateConvertCallToJobPayload,
} from './ros-calls-engine.js';
import {
  buildCaptureHubViewModel,
  validateAttachDraftPayload,
} from './ros-capture-engine.js';
import {
  buildMoneyHubViewModel,
  validateRecordPaymentPayload,
} from './ros-money-engine.js';
import { buildGrowHubViewModel } from './ros-grow-engine.js';
import { buildAskSearchViewModel } from './ros-ask-engine.js';
import { buildSettingsAdminViewModel } from './ros-settings-engine.js';
import { registerRosOverhaulRoutes } from './ros-contractor-workflows.js';

export function registerRosFullSuiteRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const base = registerRosOverhaulRoutes(app, { enabled: true, store });
  const routes = [...base.routes];

  // App 1: Today Morning Brief
  app.get('/api/ros/v2/today', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getTodayData ? await store.getTodayData({ projectId }) : {};
    return buildTodayBriefViewModel({ ...data, project: data.project || { id: projectId } });
  });
  routes.push('GET /api/ros/v2/today');

  // App 2: Jobs — Detail, Star Toggle, Safe Job Note
  app.get('/api/ros/v2/jobs/:id', async (req) => {
    const jobId = Number(req.params?.id);
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getJobDetail ? await store.getJobDetail({ jobId, projectId }) : { job: { id: jobId, project_id: projectId } };
    return buildJobDetailViewModel({ ...data, projectId });
  });
  routes.push('GET /api/ros/v2/jobs/:id');

  app.post('/api/ros/v2/jobs/:id/star', async (req, reply) => {
    const check = validateJobStarToggle({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const result = await store?.setJobStarred?.(check.payload);
    if (result?.starred !== check.payload.starred || result?.job_id !== check.payload.job_id) {
      return reply.code(503).send({ ok: false, error: 'Star change could not be confirmed.' });
    }
    return { ok: true, ...check.payload };
  });
  routes.push('POST /api/ros/v2/jobs/:id/star');

  app.post('/api/ros/v2/jobs/:id/notes', async (req, reply) => {
    const check = validateJobNotePayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.addJobNote?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, note: saved };
  });
  routes.push('POST /api/ros/v2/jobs/:id/notes');

  // Move to trash + change customer (Dec 20, 2026): parity with the job page. Store refusals
  // (paid job, same customer, stale revision) come back with their own status and message.
  app.post('/api/ros/v2/jobs/:id/trash', async (req, reply) => {
    const check = validateJobTrashPayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    try {
      const out = await store?.trashJob?.(check.payload);
      if (!out?.trashed) return reply.code(503).send({ ok: false, error: 'Move to trash could not be confirmed.' });
      return { ok: true, ...out };
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ ok: false, error: e.message || 'Move to trash failed.' });
    }
  });
  routes.push('POST /api/ros/v2/jobs/:id/trash');

  app.post('/api/ros/v2/jobs/:id/archive', async (req, reply) => {
    const check = validateJobArchivePayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    try {
      const out = await store?.archiveJob?.(check.payload);
      if (!out?.archived) return reply.code(503).send({ ok: false, error: 'Archive could not be confirmed.' });
      return { ok: true, ...out };
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ ok: false, error: e.message || 'Archive failed.' });
    }
  });
  routes.push('POST /api/ros/v2/jobs/:id/archive');

  app.post('/api/ros/v2/jobs/:id/unarchive', async (req, reply) => {
    const check = validateJobUnarchivePayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    try {
      const out = await store?.unarchiveJob?.(check.payload);
      if (!out?.unarchived) return reply.code(503).send({ ok: false, error: 'Restore could not be confirmed.' });
      return { ok: true, ...out };
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ ok: false, error: e.message || 'Restore failed.' });
    }
  });
  routes.push('POST /api/ros/v2/jobs/:id/unarchive');

  app.post('/api/ros/v2/jobs/:id/customer', async (req, reply) => {
    const check = validateJobCustomerPayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    try {
      const out = await store?.changeJobCustomer?.(check.payload);
      if (!out?.job_id) return reply.code(503).send({ ok: false, error: 'Customer change could not be confirmed.' });
      return { ok: true, ...out };
    } catch (e) {
      return reply.code(e.statusCode || 500).send({ ok: false, error: e.message || 'Customer change failed.' });
    }
  });
  routes.push('POST /api/ros/v2/jobs/:id/customer');

  app.get('/api/ros/v2/jobs/:id/customers', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const customers = store?.searchJobCustomers ? await store.searchJobCustomers({ project: projectId, q: String(req.query?.q || '') }) : [];
    return { ok: true, customers };
  });
  routes.push('GET /api/ros/v2/jobs/:id/customers');

  app.post('/api/ros/v2/jobs/:id/status', async (req, reply) => {
    const check = validateJobStatusPayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const moved = await store?.setJobStatus?.(check.payload);
    if (!moved || moved.status !== check.payload.status) {
      return reply.code(503).send({ ok: false, error: 'Status change could not be confirmed.' });
    }
    return { ok: true, job_id: moved.id, project: moved.project_id, status: moved.status, stage: moved.stage };
  });
  routes.push('POST /api/ros/v2/jobs/:id/status');

  // App 3: Schedule — Agenda & 2-Tap Assign
  app.get('/api/ros/v2/schedule', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getScheduleData ? await store.getScheduleData({ projectId, date: req.query?.date }) : {};
    return buildScheduleViewModel({
      ...data,
      projectId,
      viewMode: req.query?.view || 'day',
      selectedDate: req.query?.date || null,
    });
  });
  routes.push('GET /api/ros/v2/schedule');

  app.post('/api/ros/v2/schedule/assign', async (req, reply) => {
    const check = validateScheduleJobPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.assignJobSchedule?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Schedule could not be confirmed.' });
    return { ok: true, schedule: saved };
  });
  routes.push('POST /api/ros/v2/schedule/assign');

  // App 4: Customers — List & + Add Customer
  app.get('/api/ros/v2/customers', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getCustomersData ? await store.getCustomersData({ projectId }) : {};
    return buildCustomerListViewModel({
      ...data,
      projectId,
      filter: req.query?.filter || 'all',
      searchQuery: req.query?.q || '',
    });
  });
  routes.push('GET /api/ros/v2/customers');

  app.post('/api/ros/v2/customers', async (req, reply) => {
    const check = validateNewCustomerPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createCustomer?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, customer: saved };
  });
  routes.push('POST /api/ros/v2/customers');

  // App 5: Calls — Hub & Convert Call to Job
  app.get('/api/ros/v2/calls', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getCallsData ? await store.getCallsData({ projectId }) : {};
    return buildCallsHubViewModel({
      ...data,
      projectId,
      activeTab: req.query?.tab || 'callback',
      searchQuery: req.query?.q || '',
    });
  });
  routes.push('GET /api/ros/v2/calls');

  app.post('/api/ros/v2/calls/:id/to-job', async (req, reply) => {
    const check = validateConvertCallToJobPayload({ ...(req.body || {}), call_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const job = await store?.convertCallToJob?.(check.payload);
    if (!job?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, job };
  });
  routes.push('POST /api/ros/v2/calls/:id/to-job');

  // App 6: Capture — Hub & Attach Draft to Job
  app.get('/api/ros/v2/capture', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getCaptureData ? await store.getCaptureData({ projectId }) : {};
    return buildCaptureHubViewModel({ ...data, projectId });
  });
  routes.push('GET /api/ros/v2/capture');

  app.post('/api/ros/v2/capture/attach', async (req, reply) => {
    const check = validateAttachDraftPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.attachDraftToJob?.(check.payload);
    if (!saved?.draft_id || saved.job_id !== check.payload.job_id) return reply.code(503).send({ ok: false, error: 'Attachment could not be confirmed.' });
    return { ok: true, attached: saved };
  });
  routes.push('POST /api/ros/v2/capture/attach');

  // App 7: Money & Books — Hub & Record Payment
  app.get('/api/ros/v2/money', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getMoneyData ? await store.getMoneyData({ projectId }) : {};
    return buildMoneyHubViewModel({ ...data, projectId, activeTab: req.query?.tab || 'invoices' });
  });
  routes.push('GET /api/ros/v2/money');

  app.post('/api/ros/v2/payments/record', async (req, reply) => {
    const check = validateRecordPaymentPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.recordPayment?.({ ...check.payload, request_id: req.body?.request_id });
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Payment could not be confirmed.' });
    return { ok: true, payment: saved };
  });
  routes.push('POST /api/ros/v2/payments/record');

  // App 8: Grow Hub
  app.get('/api/ros/v2/grow', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getGrowData ? await store.getGrowData({ projectId }) : {};
    return buildGrowHubViewModel({ ...data, projectId });
  });
  routes.push('GET /api/ros/v2/grow');

  // App 9: Ask Unified Search
  app.get('/api/ros/v2/ask', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getAskData ? await store.getAskData({ projectId }) : {};
    return buildAskSearchViewModel({ ...data, projectId, query: req.query?.q || '' });
  });
  routes.push('GET /api/ros/v2/ask');

  // App 10: Settings & Admin
  app.get('/api/ros/v2/settings', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getSettingsData ? await store.getSettingsData({ projectId }) : {};
    return buildSettingsAdminViewModel({
      project: data.project || { id: projectId },
      projects: data.projects || [],
      allProjects: data.allProjects || null,
    });
  });
  routes.push('GET /api/ros/v2/settings');

  return { mounted: true, routes };
}
