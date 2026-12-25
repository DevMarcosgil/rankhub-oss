// GHL parity lane B (D-A2-136): arrival window and visit statuses on the Job page Schedule tab. Loaded in the late pass of
// src/tools/index.js right after field-schedule, so it wraps the field/job handler that already carries the Schedule tab. With
// CRM_FIELD_VISITS off it hands every request to that handler untouched. On: two POST actions on /field/job, `visit-status` (set a
// visit's status; jobs.edit) and `visit-settings` (the project's arrival window and statuses; admin), and the tab's visits carry
// their arrival window text and status.
import { registerTool, getTool } from './registry.js';
import * as visits from '../field/visits.js';
import * as V from '../field/visit-rules.js';
import * as team from '../field/team.js';
import * as w32 from '../crm/calendar-w32.js';
import { can } from '../security.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
const ACTIONS = { 'visit-status': (b, s, ctx) => visits.setVisitStatus(s, b, { isAdmin: can(ctx.req.auth, 'admin') }), 'visit-settings': (b, s) => visits.saveSettings(s, b) };
const DONE = { 'visit-status': (r) => (r?.customer_told ? `Visit status saved. Customer message: ${r.customer_told}.` : 'Visit status saved. Nothing was sent to the customer.'), 'visit-settings': 'Visit settings saved.' };

const prevJob = getTool('field/job')?.handler;
if (prevJob) registerTool('field/job', async (ctx) => {
  if (!visits.visitsOn() || !ctx.project) return prevJob(ctx);
  const qy = ctx.req.query; const s = scopeOf(ctx);
  const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
  let done = null;
  if (ACTIONS[action]) {
    try { done = { result: await ACTIONS[action](qy, s, ctx) }; } catch (e) { if (!e.crm) throw e; done = { error: e.message, statusCode: e.statusCode }; }
  }
  const jobParam = String(qy.job || qy.job_id || '');
  const vm = await prevJob(done ? asGet(ctx, { ...qy, job: jobParam || undefined, tab: 'schedule' }) : ctx);
  if (done?.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  if (vm.state !== 'ok' || !vm.extra?.schedule) return vm;
  const S = vm.extra.schedule;
  const settings = await visits.getSettings(s);
  S.upcoming = await visits.decorate(s, await w32.keepReadable(s, S.upcoming, { isAdmin: can(ctx.req.auth, 'admin') })); // CRM_CALENDAR_ACCESS_ALL: hidden calendars' visits are not listed
  S.visits = { on: true, statuses: settings.statuses, arrival_window_minutes: settings.arrival_window_minutes, window_choices: V.WINDOW_CHOICES, statuses_text: V.statusesText(settings.statuses), can_admin: await team.can(s, 'admin') };
  if (done && !done.statusCode) {
    vm.result = done.result;
    vm.flash = typeof DONE[action] === 'function' ? DONE[action](done.result) : DONE[action];
    vm.redirect = `/field/job?${new URLSearchParams({ project: String(ctx.project.id), job: String(vm.extra.record.job.id), tab: 'schedule', saved: action })}`;
  }
  return vm;
}, { cost: 'local' });
