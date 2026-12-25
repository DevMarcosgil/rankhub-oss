// Field quick wins (2026-10-07, B): a Schedule tab on the Job page (tab key `schedule`) and its POST action
// `schedule-job`. Loaded in the late pass of src/tools/index.js right after field-jn105, so it wraps the field/job
// handler that already carries the Tasks tab. Same request shape: reads on GET, the write is a POST with `action`.
import { randomUUID } from 'node:crypto';
import { registerTool, getTool } from './registry.js';
import * as sched from '../field/schedule.js';
import * as ce from '../field/calendar-events.js';
import { listBookingLinksForJob } from '../field/booking-link.js';
import { can } from '../security.js';
import { listCalendars, localDate, localLabel } from '../crm/calendar.js';
import { businessDay } from '../field/store.js';
import * as team from '../field/team.js';
import { q } from '../db.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
const schedule = team.guard('jobs.edit', (b, s) => sched.scheduleJob(s, b), 'Scheduling a job');
const prevJob = getTool('field/job')?.handler;
if (prevJob) registerTool('field/job', async (ctx) => {
  if (!ctx.project) return prevJob(ctx);
  const qy = ctx.req.query; const s = scopeOf(ctx);
  const posting = ctx.req.method === 'POST' && qy.action === 'schedule-job';
  let done = null;
  if (posting) {
    try { done = { result: await schedule(qy, s) }; }
    catch (e) { if (!e.crm) throw e; done = { error: e.message, statusCode: e.statusCode }; }
  }
  const showTab = posting || qy.tab === 'schedule';
  const jobParam = String(qy.job || qy.job_id || '');
  const vm = await prevJob(showTab ? asGet(ctx, { ...qy, job: jobParam || undefined, tab: 'overview' }) : ctx);
  if (done?.statusCode) { vm.statusCode = done.statusCode; vm.flash = vm.error = done.error; }
  if (vm.state !== 'ok' || !vm.extra?.record) return vm;
  const jobId = vm.extra.record.job.id;
  const upcoming = await sched.appointmentsForJob(s, jobId);
  // F1/B17: the count (and the tab) must agree with the calendar — a job whose only
  // scheduling is a calendar event used to read as "Nothing scheduled" with count 0.
  const jobEvents = await ce.eventsForJob(s, jobId);
  vm.extra.schedule_count = upcoming.length + (jobEvents.upcoming || []).length;
  if (showTab) {
    vm.extra.tab = 'schedule';
    const [calendars, users] = await Promise.all([listCalendars(s), q('SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY id LIMIT 200', [s.workspaceId])]);
    const links = ctx.req.apps?.has('crm') ? await listBookingLinksForJob(s, jobId, can(ctx.req.auth, 'admin')) : [];
    vm.extra.schedule = {
      bookingLinks: links.map((r) => ({ ...r, day: localDate(Number(r.start_ms), r.timezone), when: localLabel(new Date(Number(r.start_ms)).toISOString(), r.timezone) })),
      upcoming, calendars: calendars.filter((c) => c.active), users, durations: sched.DURATIONS, title: sched.titleFor(vm.extra.record.job), today: businessDay().date,
      events: jobEvents, // L4 (RX-w1-34): this job's calendar events, upcoming and past
      request_key: randomUUID(), can_edit: await team.can(s, 'jobs.edit'), crm_on: !ctx.req.apps || ctx.req.apps.has('crm'),
    };
  }
  if (done && !done.statusCode) {
    vm.result = done.result;
    vm.flash = `Scheduled. It is on the Jobs calendar and the calendar feed; nothing was sent to the customer.${done.result.build_start_filled ? ' Build Start Date set.' : ''}`;
    vm.redirect = `/field/job?${new URLSearchParams({ project: String(ctx.project.id), job: String(jobId), tab: 'schedule', saved: 'schedule-job' })}`;
  }
  return vm;
}, { cost: 'local' });
