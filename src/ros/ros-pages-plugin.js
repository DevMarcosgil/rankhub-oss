/**
 * RankHub ROS — Native Pages Plugin (Claude, 2026-12-11)
 *
 * The v11 suite shipped JSON APIs (/api/ros/v2/*) and EJS fragments that no
 * route rendered, so every ROS hub card landed on a Classic screen. This
 * plugin builds the missing server pages: each route assembles the SAME view
 * model the matching /api/ros/v2 endpoint returns (same engines, same store
 * adapter — no parallel data path) and renders the suite's fragments inside
 * a full ROS page shell.
 *
 * Mounted only from registerRosAllRoutes (ROS_FULL_SUITE flag): with the
 * flag off this plugin is never invoked and mounts 0 routes.
 *
 * Shell locals are supplied per-page from these routes (uiShell, rosSchema,
 * rosBack) — registerRosShellHooks and its redirect map stay unmounted.
 * Every handler also answers ?format=json with the view model, mirroring
 * /pm/owner-approvals, so tests and smoke checks can verify data without
 * scraping HTML.
 */

import { registerWorkPages } from './work-pages.js';
import { registerBoardRoom } from './ros-boardroom.js';
import { registerCeoDashboard } from './ceo-dashboard.js';
import { registerExitReadiness } from './exit-readiness.js';
import { classicPages, registerRelatedPages } from './ros-related-pages.js';
import { translator } from '../i18n.js';
import { buildJobDetailViewModel, JOB_STATUS_LABELS } from './ros-jobs-suite.js';
import { buildScheduleViewModel } from './ros-schedule-engine.js';
import { buildCustomerListViewModel } from './ros-customers-engine.js';
import { buildCallsHubViewModel } from './ros-calls-engine.js';
import { buildCaptureHubViewModel } from './ros-capture-engine.js';
import { buildMoneyHubViewModel } from './ros-money-engine.js';
import { getNextJobStep } from './ros-contractor-workflows.js';
import { formatNullHonestMoney } from './ros-universal-schema.js';
import { labelForStage } from './ros-store-adapter.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

const money = (cents) => formatNullHonestMoney(cents == null ? null : Number(cents), { emptyLabel: '$0.00' });

export function registerRosPagesRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];

  const projectIdOf = (req) => Number(req.query?.project || req.activeProject?.id || 0) || null;

  const destinations = {
    ...classicPages, '/ros/jobs/:id/brief': '/field/job', '/ros/work-log': '/crm/ai-employee',
    '/ros/jobs': '/field/board', '/ros/jobs/:id': '/field/job', '/ros/schedule': '/field/calendar',
    '/ros/money': '/field/payments', '/ros/money/invoices': '/field/receivables',
    '/ros/customers': '/crm/contacts', '/ros/calls': '/crm/phone', '/ros/capture': '/field/photos',
    '/ros/service-plans': '/field/calendar',
  };

  // Full-document ROS page: shell locals come from here, never from global
  // hooks. backHref points at the hub page the card lives on.
  const page = async (req, reply, template, locals, jsonPayload, backHref) => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const settings = await store.getSettingsData({ projectId: locals.projectId });
    const route = req.routeOptions.url;
    const classicPath = destinations[route] || '/overview';
    const params = new URLSearchParams({ project: String(locals.projectId) });
    if (route === '/ros/jobs/:id' || route === '/ros/jobs/:id/brief') params.set('job', String(req.params.id));
    if (route === '/ros/customers/:id') params.set('contact', String(req.params.id));
    if (route === '/ros/messages' && locals.view.selected) params.set('c', String(locals.view.selected.id));
    if (route === '/ros/pipeline' && locals.view.selected) params.set('pipeline_id', String(locals.view.selected.id));
    if (route === '/ros/money/1099') params.set('year', locals.view.year);
    const shellLocals = buildRosNativeShellLocals(req, settings, {
      projectId: locals.projectId,
      classicHref: `${classicPath}?${params}`,
      backHref,
    });
    return reply.view(template, {
      canOpenRelated: req.canOpenRelated || (() => false),
      ...shellLocals,
      ...locals,
      canEditJobs: req.packScope?.canEditJobs === true,
      canAttachDraft: req.packScope?.canAttachDraft === true,
      canOpenCallJob: !!(req.apps?.has('field') && (!req.ros || ['full', 'view'].includes(req.ros.access?.jobs))),
      canConvertCall: !!(req.packScope?.canEditJobs && req.apps?.has('field') && (!req.ros || req.ros.access?.jobs === 'full')),
      canEditMoney: req.packScope?.canEditMoney === true,
      canRecordPayment: req.packScope?.canRecordPayment === true,
      canSchedule: req.packScope?.canSchedule === true,
      canMoney: req.packScope?.canMoney === true,
      lang: req.lang || 'en',
      tr: translator(req.lang),
      canUseServicePlans: !!(req.apps?.has('field') && req.apps?.has('crm') &&
        (!req.ros || ['view', 'full'].includes(req.ros.access?.schedule))),
    });
  };

  registerRelatedPages(app, { store, page, routes });
  registerWorkPages(app, { store, page, routes });
  registerBoardRoom(app, { page, routes });
  registerCeoDashboard(app, { page, routes });
  registerExitReadiness(app, { page, routes });

  // Service records use the same session-scoped adapter as the write APIs.
  app.get('/api/ros/v2/jobs/:id/change-orders', async (req) => {
    const projectId = projectIdOf(req);
    const items = await store.listChangeOrders({ projectId, jobId: Number(req.params.id) });
    return { project_id: projectId, items };
  });
  routes.push('GET /api/ros/v2/jobs/:id/change-orders');

  app.get('/api/ros/v2/recurring/plans', async (req) => {
    const projectId = projectIdOf(req);
    return { project_id: projectId, items: await store.listRecurringPlans({ projectId }) };
  });
  routes.push('GET /api/ros/v2/recurring/plans');

  app.get('/api/ros/v2/customers/maintenance-reminders', async (req) => {
    const projectId = projectIdOf(req);
    return { project_id: projectId, items: await store.listMaintenanceReminders({ projectId }) };
  });
  routes.push('GET /api/ros/v2/customers/maintenance-reminders');

  app.get('/ros/service-plans', async (req, reply) => {
    const projectId = projectIdOf(req);
    const scope = req.packScope;
    const job = req.query?.job == null ? null : await store.getServiceJob({ projectId, jobId: Number(req.query.job) });
    const jobsLevel = req.ros ? req.ros.access?.jobs : 'full';
    const canMoney = scope.canMoney && (!job || ['view', 'full'].includes(jobsLevel));
    const [customers, plans, reminders, changeOrders] = await Promise.all([
      job ? [] : store.listServiceCustomers({ projectId }),
      store.listRecurringPlans({ projectId }),
      store.listMaintenanceReminders({ projectId }),
      job && canMoney ? store.listChangeOrders({ projectId, jobId: job.id }) : [],
    ]);
    const view = {
      project_id: projectId, customers, job, changeOrders,
      plans: job ? plans.filter((p) => p.customer_id === job.customer_id) : plans,
      reminders: job ? reminders.filter((r) => r.job_id === job.id) : reminders,
      canEdit: scope.canEditJobs, canMoney, canEditMoney: scope.canEditMoney && canMoney,
      canEditJobs: scope.canEditJobs && jobsLevel === 'full',
    };
    const back = job ? `/ros/jobs/${job.id}?project=${projectId}` : `/ros/schedule?project=${projectId}`;
    return page(req, reply, 'ros/page-service-plans.ejs', { projectId, view }, view, back);
  });
  routes.push('GET /ros/service-plans');

  // ---------------------------------------------------------------- Jobs list
  app.get('/ros/jobs', async (req, reply) => {
    const projectId = projectIdOf(req);
    const search = String(req.query.q || '').trim().slice(0, 160);
    const stage = String(req.query.stage || '').trim().slice(0, 80);
    const rows = store?.listJobs ? await store.listJobs({ projectId, search }) : [];
    const jobs = rows.map((j) => ({
      ...j,
      amount_display: j.amount_cents == null ? null : money(j.amount_cents),
      stage_label: labelForStage(j.stage) || j.status || j.stage,
      nextStep: getNextJobStep(j.stage),
    }));
    const stageCounts = new Map();
    for (const j of jobs) {
      if (!stageCounts.has(j.stage)) stageCounts.set(j.stage, { key: j.stage, label: j.stage_label, count: 0 });
      stageCounts.get(j.stage).count++;
    }
    // The stage pills are view switchers (owner, Dec 12): accept both stage
    // label (?stage=Bid Submitted) and stage key (?stage=bid_submitted).
    const stageParam = String(req.query?.stage || '').trim();
    const stages = [...stageCounts.values()];
    const byKey = stages.find((s) => s.key === stageParam);
    const knownLabels = new Set([...stages.map((s) => s.label), ...JOB_STATUS_LABELS]);
    const activeStage = byKey ? byKey.label : (knownLabels.has(stageParam) ? stageParam : null);
    // Filter only after the billing read has promoted settled invoices to Paid.
    const visible = activeStage
      ? jobs.filter((j) => j.stage === stageParam || j.stage_label === activeStage)
      : (stage ? jobs.filter((j) => j.stage === stage) : jobs);
    const view = {
      project_id: projectId, search, stage,
      count: visible.length, total: jobs.length, stages,
      jobs: visible,
      active_stage: activeStage,
      statuses: JOB_STATUS_LABELS,
    };
    return page(req, reply, 'ros/page-jobs.ejs', { projectId, view }, view, '/library/app/jobs');
  });
  routes.push('GET /ros/jobs');

  // ------------------------------------------------------------- Job detail
  app.get('/ros/jobs/:id', async (req, reply) => {
    const jobId = Number(req.params?.id);
    const projectId = projectIdOf(req);
    const data = store?.getJobDetail ? await store.getJobDetail({ jobId, projectId }) : { job: { id: jobId, project_id: projectId } };
    const jobView = buildJobDetailViewModel({ ...data, projectId });
    jobView.status_label = data.job?.status || labelForStage(jobView.stage) || '';
    const view = { jobView, photos: Array.isArray(data.photos) ? data.photos : [], project_id: projectId, statuses: JOB_STATUS_LABELS };
    return page(req, reply, 'ros/page-job.ejs', { projectId, view, jobView, photos: view.photos, activeProjectId: projectId }, view, '/ros/jobs');
  });
  routes.push('GET /ros/jobs/:id');

  // ------------------------------------------------------------------ Money
  const moneyLocals = async (req) => {
    const projectId = projectIdOf(req);
    const data = store?.getMoneyData ? await store.getMoneyData({ projectId }) : {};
    const vm = buildMoneyHubViewModel({ ...data, projectId, activeTab: req.query?.tab || 'invoices' });
    const moneyTabs = vm.tabs.map((t) => ({
      ...t,
      href: `/ros/money?project=${projectId || ''}&tab=${t.key}`,
    }));
    return { projectId, data, vm, moneyTabs, activeTab: vm.active_tab, booksCard: req.packScope?.canStartBooks ? vm.start_my_books : null };
  };

  app.get('/ros/money', async (req, reply) => {
    const l = await moneyLocals(req);
    const payments = (l.data.payments || []).map((p) => ({ ...p, amount_display: money(p.amount_cents) }));
    const expenses = (l.data.expenses || []).map((e) => ({ ...e, amount_display: money(e.amount_cents) }));
    const view = { ...l.vm, payments, expenses };
    return page(req, reply, 'ros/page-money.ejs',
      { projectId: l.projectId, view, vm: l.vm, moneyTabs: l.moneyTabs, activeTab: l.activeTab, booksCard: l.booksCard, payments, expenses, activeProjectId: l.projectId },
      view, '/library/app/money');
  });
  routes.push('GET /ros/money');

  // ------------------------------------------------------- Invoices / A/R
  app.get('/ros/money/invoices', async (req, reply) => {
    const projectId = projectIdOf(req);
    const jobId = req.query?.job == null ? null : Number(req.query.job);
    if (jobId !== null && (!Number.isSafeInteger(jobId) || jobId < 1)) return reply.code(400).send({ error: 'Pick a valid job.' });
    const data = store?.getMoneyData ? await store.getMoneyData({ projectId, jobId }) : {};
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    const open = (i) => !['draft', 'void', 'canceled', 'cancelled', 'paid'].includes(String(i.status || '').toLowerCase());
    const invoices = (data.invoices || []).filter((i) => !jobId || Number(i.field_job_id) === jobId).map((i) => ({
      ...i,
      total_display: money(i.total_cents),
      paid_display: money(i.paid_cents),
      balance_display: money(i.balance_cents),
      is_open: open(i) && Number(i.balance_cents || 0) > 0,
      is_overdue: open(i) && Number(i.balance_cents || 0) > 0 && i.due_date && i.due_date < today,
    }));
    const owed = invoices.filter((i) => i.is_open);
    const overdue = invoices.filter((i) => i.is_overdue);
    const view = {
      project_id: projectId,
      invoices, job_id: jobId,
      owed_count: owed.length,
      owed_total_cents: owed.reduce((s, i) => s + Number(i.balance_cents || 0), 0),
      owed_total_display: money(owed.reduce((s, i) => s + Number(i.balance_cents || 0), 0)),
      overdue_count: overdue.length,
      overdue_total_display: money(overdue.reduce((s, i) => s + Number(i.balance_cents || 0), 0)),
    };
    return page(req, reply, 'ros/page-invoices.ejs',
      { projectId, view, activeProjectId: projectId }, view, '/ros/money');
  });
  routes.push('GET /ros/money/invoices');

  // --------------------------------------------------------------- Schedule
  app.get('/ros/schedule', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getScheduleData ? await store.getScheduleData({ projectId, date: req.query?.date }) : {};
    const vm = buildScheduleViewModel({
      ...data,
      projectId,
      viewMode: req.query?.view || 'day',
      selectedDate: req.query?.date || null,
    });
    const nativeHref = (e) => (e.job_id ? `/ros/jobs/${encodeURIComponent(String(e.job_id))}?project=${projectId || ''}` : e.href);
    vm.day_events = vm.day_events.map((e) => ({ ...e, href: nativeHref(e) }));
    vm.week_events = vm.week_events.map((e) => ({ ...e, href: nativeHref(e) }));
    const appointments = vm.view_mode === 'week' ? vm.week_events : vm.day_events;
    return page(req, reply, 'ros/page-schedule.ejs',
      { projectId, view: vm, vm, appointments, selectedJob: Number(req.query?.job), activeProjectId: projectId }, vm, '/library/app/schedule');
  });
  routes.push('GET /ros/schedule');

  // -------------------------------------------------------------- Customers
  app.get('/ros/customers', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getCustomersData ? await store.getCustomersData({ projectId }) : {};
    const vm = buildCustomerListViewModel({
      ...data,
      projectId,
      filter: req.query?.filter || 'all',
      searchQuery: req.query?.q || '',
    });
    vm.cards = (vm.cards || []).map((c) => ({
      ...c,
      href: c.id ? `/ros/customers/${encodeURIComponent(String(c.id))}?project=${projectId || ''}` : c.href,
    }));
    return page(req, reply, 'ros/page-customers.ejs',
      { projectId, view: vm, vm, activeProjectId: projectId }, vm, '/library/app/customers');
  });
  routes.push('GET /ros/customers');

  // ------------------------------------------------------------------ Notes (F1/B9)
  app.get('/ros/notes', async (req, reply) => {
    const projectId = projectIdOf(req);
    const { canUseNotes } = await import('../routes/notes.js');
    const available = canUseNotes(req.auth);
    const data = available && store?.getNotesData ? await store.getNotesData({ projectId }) : { notes: [], total: 0 };
    const vm = { project_id: projectId, available, notes: data.notes || [], total: data.total || 0 };
    return page(req, reply, 'ros/page-notes.ejs',
      { projectId, view: vm, vm, activeProjectId: projectId }, vm, '/library/app/jobs');
  });
  routes.push('GET /ros/notes');

  // ------------------------------------------------------------------ Calls
  app.get('/ros/calls', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getCallsData ? await store.getCallsData({ projectId }) : {};
    const vm = buildCallsHubViewModel({
      ...data,
      projectId,
      activeTab: req.query?.tab || 'callback',
      searchQuery: req.query?.q || '',
    });
    for (const row of vm.messages) row.href = '/ros/messages?project=' + projectId + '&c=' + row.id;
    return page(req, reply, 'ros/page-calls.ejs',
      { projectId, view: vm, callsHub: vm, activeProjectId: projectId, callJobs: data.jobs || [] }, vm, '/library/app/calls');
  });
  routes.push('GET /ros/calls');

  // ---------------------------------------------------------------- Capture
  app.get('/ros/capture', async (req, reply) => {
    const projectId = projectIdOf(req);
    const data = store?.getCaptureData ? await store.getCaptureData({ projectId }) : {};
    const vm = buildCaptureHubViewModel({ ...data, projectId, tr: translator(req.lang), focusJobId: Number(req.query?.job || 0) || null }); // F1/B19
    vm.recent_photos = (vm.recent_photos || []).map((p, idx) => ({
      ...p,
      thumb_url: data.recentPhotos?.[idx]?.thumb_url || p.thumb_url || '',
      href: data.recentPhotos?.[idx]?.job_id
        ? `/ros/jobs/${encodeURIComponent(String(data.recentPhotos[idx].job_id))}?project=${projectId || ''}`
        : p.href,
    }));
    return page(req, reply, 'ros/page-capture.ejs',
      { projectId, view: vm, captureHub: vm, activeProjectId: projectId }, vm, '/library/app/capture');
  });
  routes.push('GET /ros/capture');

  return { mounted: true, routes };
}
