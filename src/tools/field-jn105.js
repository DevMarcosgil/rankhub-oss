// JobNimbus batch 2 (migration 105) pages in the Jobs toolkit: Calendar (/field/calendar), Map (/field/map) and the
// global Search (/field/search), plus a Tasks tab on the Job page (tab key `tasks`). Loaded in the late pass of
// src/tools/index.js so the field/job wrapper sits on top of field.js (including its Team wrapper).
// Same request shape as src/tools/field.js: reads on GET, writes are POSTs with an `action` field.
import { runBulkCalendarAction } from '../field/roofr-bulk-and-ids.js';
import { registerTool, getTool } from './registry.js';
import { can } from '../security.js';
import * as cal from '../field/calendar.js';
import * as ce from '../field/calendar-events.js'; // lane L4 (RC-G, RX-w1-47, 48, 49): typed events, the event form, click-to-create
import { optimizeRoute } from '../field/routing.js';
import * as tk from '../crm/tasks-extra.js';
import * as jtl from '../field/job-task-list.js'; // Roofr RX-w1-33 (migration 509): the inline task list on the job page
import { globalSearch, workspaceSettings, saveWorkspaceSettings, SEARCH_TYPES, SEARCH_MATCH } from '../crm/contacts-extra.js';
import { STATUSES, businessDay } from '../field/store.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import * as cv from '../field/calendar-views.js'; // lane E (RX-w1-46, 50, 51): Daily grid, mini month, people picker, colour mode, title format
import { branding } from '../field/settings.js';
import * as fx from '../field/job-extras.js';
import * as gcal from '../field/gcal-sync.js'; // migration 263: two-way Google Calendar sync (also registers its worker job)

const DONE = {
  'add-task': 'Task added.', 'complete-task': 'Task updated.', 'duplicate-task': 'Task duplicated.', 'set-color': 'Colour saved.', 'skip-task': 'Task skipped.', // field quick wins (C)
  'quick-add-task': 'Task added.', 'edit-task': 'Task saved.', 'delete-task': 'Task deleted.', 'move-task': 'Task moved.', 'reorder-tasks': 'Order saved.', // RX-w1-33
  'add-event': 'Event added.', 'save-event': 'Event saved.', 'delete-event': 'Event deleted.',
  'create-feed': 'Feed link ready. Subscribe to it in Google Calendar, Outlook or iPhone Calendar.', 'revoke-feed': 'Feed link revoked.', 'save-hours': 'Visible hours saved.',
  'gcal-choose': 'Google calendar saved. Turn sync on when you are ready.', 'gcal-enable': 'Google Calendar sync is on. The first sync is queued.', 'gcal-disable': 'Google Calendar sync is off.',
  'gcal-refresh': 'Calendar list refreshed.', 'gcal-sync': 'Synced with Google Calendar.', 'gcal-resume': 'Sync resumed.', 'gcal-disconnect': 'Google Calendar disconnected. Events already on Google stay there.',
};
const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Jobs belong to a project (one per brand or business).' };
const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
const realDay = (date) => /^\d{4}-\d{2}-\d{2}$/.test(date)
  && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))
  && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  if (action === 'save-hours' && !can(req.auth, 'admin')) return { action, error: 'Only an owner or admin can change this.', statusCode: 403 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back && done.action !== 'create-feed') vm.redirect = back; }
  return vm;
}
const members = s => q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [s.workspaceId]);

// ---------- Job page: Tasks tab ----------
// #83 roles: adding or duplicating a task edits the job (jobs.edit); ticking one done needs jobs.view, so a crew can
// close the tasks they work. These actions run before field/job's own read gate, so they check here.
// Field quick wins (C): the reminder date + time on the job form are Eastern; reminderFromForm turns them into the
// reminder_at instant (a raw reminder_date never reaches createTaskFull, which would read it as 09:00 UTC).
const withReminder = (b) => { const at = tk.reminderFromForm(b); return { ...b, reminder_date: undefined, reminder_at: at ?? undefined }; };
// RX-w1-33: a task id in these forms must belong to the job in the form (a task of another job, project or workspace is a 404).
const ownTask = (b, s) => (b.job_id ? jtl.jobTaskRow(s, b.job_id, b.task_id) : null);
const mayManage = auth => !!auth && (auth.kind === 'api-key' ? ['owner', 'admin'].includes(auth.user?.role) && can(auth, 'write') : can(auth, 'admin')); // same rule as the Tasks page delete
const JOB_TASK_ACTIONS = {
  'add-task': team.guard('jobs.edit', (b, s) => tk.createTaskFull(s, { ...withReminder(b), job_id: b.job_id }), 'Adding a task'),
  'complete-task': team.guard('jobs.view', async (b, s) => { await ownTask(b, s); return tk.completeTaskFull(s, b); }, 'Completing a task'),
  'duplicate-task': team.guard('jobs.edit', async (b, s) => { await ownTask(b, s); return tk.duplicateTask(s, b); }, 'Duplicating a task'),
  'skip-task': team.guard('jobs.view', async (b, s) => { await ownTask(b, s); return tk.skipTask(s, b); }, 'Skipping a task'), // field quick wins (C)
  'quick-add-task': team.guard('jobs.edit', (b, s) => jtl.quickAdd(s, b), 'Adding a task'),
  'edit-task': team.guard('jobs.edit', (b, s) => jtl.editTask(s, b), 'Changing a task'),
  'move-task': team.guard('jobs.edit', (b, s) => jtl.moveTask(s, b), 'Reordering tasks'),
  'reorder-tasks': team.guard('jobs.edit', (b, s) => jtl.reorderTasks(s, b), 'Reordering tasks'),
};
const taskActions = (ctx) => ({
  ...JOB_TASK_ACTIONS,
  'delete-task': team.guard('jobs.edit', (b, s) => jtl.removeTask(s, b, { manager: mayManage(ctx.req.auth) }), 'Deleting a task'),
});
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });
const prevJob = getTool('field/job')?.handler;
registerTool('field/job', async (ctx) => {
  if (!ctx.project || !prevJob) return prevJob ? prevJob(ctx) : noProject;
  const qy = ctx.req.query; const s = scopeOf(ctx);
  const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
  const actions = taskActions(ctx); const hideDone = qy.hide_done === '1';
  let vm;
  if (actions[action]) {
    const done = await perform(ctx, actions);
    const jobId = Number(qy.job || qy.job_id || 0) || null;
    vm = await prevJob(asGet(ctx, { ...qy, job: jobId ? String(jobId) : undefined, tab: 'overview' }));
    finish(vm, done, jobId ? backTo(ctx, '/field/job', { job: String(jobId), tab: 'tasks', ...(hideDone ? { hide_done: '1' } : {}) }) : null);
  } else vm = await prevJob(qy.tab === 'tasks' ? asGet(ctx, { ...qy, tab: 'overview' }) : ctx);
  if (vm.state !== 'ok' || !vm.extra?.record) return vm;
  const jobId = vm.extra.record.job.id;
  const tasks = await tk.tasksForJob(s, jobId);
  vm.extra.task_count = tasks.filter(t => !t.completed_at).length;
  if (qy.tab === 'tasks' || actions[action]) {
    vm.extra.tab = 'tasks';
    const [types, users] = await Promise.all([tk.listTaskTypes(s), members(s)]);
    vm.extra.tasks = { list: tk.nestTasks(tasks), flat: tasks, upcoming: tk.upcomingGroups(tasks), labels: tk.UPCOMING_LABELS, types, members: users, priorities: tk.PRIORITIES, freqs: tk.FREQS, me: s.userId, hide_done: hideDone };
  }
  return vm;
}, { cost: 'local' });

// ---------- Calendar ----------
registerTool('field/calendar', async (ctx) => {
  if (!ctx.project) return noProject;
  if (!(await team.can(scopeOf(ctx), 'jobs.view'))) return team.denied('jobs.view', 'The Calendar'); // #83: job dates, tasks and feed links
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const askedDate = String(qy.date || '');
  if (askedDate && !realDay(askedDate)) return { state: 'error', message: 'Choose a valid calendar date.', statusCode: 400 };
  let month; let grid;
  try { month = cal.monthOf(qy.month || askedDate.slice(0, 7)); grid = cal.monthGrid(month); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const done = await perform(ctx, {
    'set-color': (b, s) => cal.setColor(s, b),
    'bulk': team.guard('jobs.edit', (b, s) => runBulkCalendarAction(s, b)),
    'add-event': team.guard('jobs.edit', (b, s) => ce.createEvent(s, b), 'Adding an event'), // lane L4
    'save-event': team.guard('jobs.edit', (b, s) => ce.updateEvent(s, b), 'Changing an event'),
    'delete-event': team.guard('jobs.edit', (b, s) => ce.deleteEvent(s, b), 'Deleting an event'),
    'save-calendar': (b, s) => fx.saveState(s, 'calendar', { title: b.cal_title, color: b.cal_color, people: b.people }), // lane E (RX-w1-50, 51): kept per user
    'create-feed': (b, s) => cal.createIcsToken(s, b),
    'revoke-feed': (b, s) => cal.revokeIcsToken(s, b),
    'save-hours': (b, s) => saveWorkspaceSettings(s, { cal_hours_start: b.cal_hours_start, cal_hours_end: b.cal_hours_end }),
    // migration 263: each runs for the signed-in user; an owner/admin may also switch another user's sync off or disconnect it (src/field/gcal-sync.js canManage)
    'gcal-choose': (b, s) => gcal.chooseCalendar(s, b, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-enable': (b, s) => gcal.setEnabled(s, { ...b, sync_enabled: '1' }, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-disable': (b, s) => gcal.setEnabled(s, { ...b, sync_enabled: '0' }, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-refresh': (b, s) => gcal.refreshCalendars(s, b, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-sync': (b, s) => gcal.syncNow(s, b, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-resume': (b, s) => gcal.resume(s, b, { isAdmin: can(ctx.req.auth, 'admin') }),
    'gcal-disconnect': (b, s) => gcal.disconnect(s, b, { isAdmin: can(ctx.req.auth, 'admin') }),
  });
  const view = ['month', 'week', 'agenda', 'day'].includes(qy.view) ? qy.view : 'month';
  const today = businessDay().date;
  const focus = askedDate || (today.slice(0, 7) === month ? today : `${month}-01`);
  const week = cal.weekStrip(focus);
  const from = view === 'week' ? week[0] : view === 'agenda' || view === 'day' ? focus : grid.from;
  const to = view === 'week' ? cal.addDays(week[6], 1) : view === 'agenda' ? cal.addDays(focus, 30) : view === 'day' ? cal.addDays(focus, 1) : grid.to;
  const showCompleted = qy.done !== '0';
  const kinds = [].concat(qy.kind || []).filter(k => cal.KINDS.includes(k));
  const loaded = await cal.loadEvents(s, { from, to, showCompleted });
  const { dispatch } = loaded;
  // migration 263: the viewer's own Google-only events (read-only kind "google"); never in loadEvents, so neither the ICS feeds nor the push see them
  const googleOnly = await gcal.foreignEvents(s, { from, to });
  const all = googleOnly.length ? [...loaded.events, ...googleOnly].sort((a, b) => a.date.localeCompare(b.date) || (a.all_day === b.all_day ? 0 : a.all_day ? -1 : 1) || String(a.time).localeCompare(String(b.time)) || String(a.title).localeCompare(String(b.title))) : loaded.events;
  // lane E: people (several at once), colour mode and title format; a URL that names none uses what the user kept.
  const sp = new URL(String(ctx.req.url || '/'), 'http://rankhub.local').searchParams;
  const hasCal = qy.cal_set !== undefined || qy.cal_title !== undefined || qy.cal_color !== undefined || qy.people !== undefined;
  const savedCal = hasCal ? null : await fx.loadSavedState(s, 'calendar').catch(() => null);
  const calState = hasCal ? { title: cv.titleModeOf(qy.cal_title), color: cv.colorModeOf(qy.cal_color), people: cv.peopleOf(sp.getAll('people').length ? sp.getAll('people') : qy.people) } : (savedCal || { title: 'default', color: 'people', people: [] });
  const jobIds = [...new Set(all.map(e => Number(e.job_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
  const jobInfo = new Map();
  const locationColors = calState.color === 'location';
  const companyBrand = locationColors ? await branding(s.workspaceId) : null;
  if (jobIds.length && (calState.title !== 'default' || locationColors)) {
    for (const r of await q(`SELECT j.id, j.address, c.name AS customer, l.location_code, l.brand_color, l.secondary_color FROM field_jobs j
      LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id AND c.project_id=j.project_id
      LEFT JOIN workspace_locations l ON l.id=j.location_id AND l.workspace_id=j.workspace_id
      WHERE j.workspace_id=? AND j.project_id=? AND j.id IN (${jobIds.map(() => '?').join(',')})`, [s.workspaceId, s.projectId, ...jobIds])) jobInfo.set(Number(r.id), r);
  }
  const hiddenTypes = ce.hiddenTypesOf(sp.getAll('hide_type').length ? sp.getAll('hide_type') : qy.hide_type);
  const events = ce.filterByEventType(cv.filterByPeople(cal.filterEvents(all, { user_id: qy.user || '', crew: qy.crew || '', kinds }), calState.people), hiddenTypes)
    .map(e => {
      const job = jobInfo.get(Number(e.job_id));
      return { ...e, title: cv.eventTitle({ ...e, ...job }, calState.title), color_key: cv.colorKeyFor(e, calState.color),
        ...(locationColors ? { location_code: job?.location_code || '', brand_color: job?.brand_color || companyBrand.color,
          secondary_color: job?.secondary_color || companyBrand.secondary_color } : {}) };
    });
  const routeDate = String(qy.route_date || focus);
  const validRouteDate = realDay(routeDate);
  let route = null;
  if (qy.route === '1' && validRouteDate) {
    const routeData = await cal.loadEvents(s, { from: routeDate, to: cal.addDays(routeDate, 1), showCompleted: false });
    const routeEvents = cal.filterEvents(routeData.events, { user_id: qy.user || '', crew: qy.crew || '', kinds })
      .filter(e => ['appointment', 'milestone', 'dispatch'].includes(e.kind) && !e.done && e.job_id);
    const ids = [...new Set(routeEvents.map(e => Number(e.job_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
    let jobs = [];
    if (ids.length) jobs = await q(`SELECT id, job_code, address, lat, lng FROM field_jobs
      WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [s.workspaceId, s.projectId, ...ids]);
    const byId = new Map(jobs.map(j => [Number(j.id), j]));
    route = { date: routeDate, ...optimizeRoute(routeEvents.map(e => ({ ...e, ...(byId.get(Number(e.job_id)) || {}) }))) };
  }
  const [users, settings, feeds, colors] = await Promise.all([members(s), workspaceSettings(s), cal.listIcsTokens(s), cal.loadColors(s)]);
  const crews = [...new Set(all.map(e => e.crew).filter(Boolean))].sort();
  await cal.ensureAppointmentReminderJob();
  // lane L4: the event form is open for a new event (draft block from a clicked slot or "+ Event") or an existing one (?edit=)
  const canEditEvents = await team.can(s, 'jobs.edit');
  const editing = qy.edit && canEditEvents ? await ce.getEvent(s, qy.edit) : null;
  const draft = editing || !canEditEvents ? null : ce.draftOf({ date: focus, new: qy.new });
  const evJobs = (draft || editing) ? await q('SELECT id, job_code, address FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId]) : [];
  const vm = {
    state: 'ok', view: 'field-calendar',
    kpis: [
      { label: 'Events shown', value: events.length },
      { label: 'Appointments', value: events.filter(e => e.kind === 'appointment').length },
      { label: 'Tasks due', value: events.filter(e => e.kind === 'task' && !e.done).length },
      { label: 'Job dates', value: events.filter(e => e.kind === 'milestone').length },
      { label: 'Crew dispatch', value: dispatch.present ? events.filter(e => e.kind === 'dispatch').length : '—', sub: dispatch.present ? undefined : 'work orders not installed yet' },
    ],
    source: source('RankHub calendars, tasks and jobs (own records)'),
    extra: {
      // Keep the date legend available without filling the agenda with intake events.
      milestone_labels: cal.MILESTONE_LABELS,
      view, month, grid, week, focus, today, from, to, events, by_day: cal.byDay(events), dispatch,
      prev: cal.prevMonth(month), next: cal.nextMonth(month), prev_week: cal.addDays(week[0], -7), next_week: cal.addDays(week[0], 7),
      users, crews, colors: Object.fromEntries(colors), color_keys: cal.COLOR_KEYS, kinds: cal.KINDS, kind_labels: cal.KIND_LABELS, filters: { user: qy.user || '', crew: qy.crew || '', kinds, done: showCompleted },
      hours: { start: settings.cal_hours_start, end: settings.cal_hours_end }, can_admin: can(ctx.req.auth, 'admin'),
      feeds, new_feed: done.action === 'create-feed' && !done.statusCode ? done.result : null, route,
      // lane E
      day_grid: view === 'day' ? cv.dayGrid(events, focus, { start: settings.cal_hours_start, end: settings.cal_hours_end }) : null, prev_day: cv.prevDay(focus), next_day: cv.nextDay(focus),
      mini_month: cv.miniMonth(focus.slice(0, 7), { today, selected: focus, busyDays: [...new Set(events.map(e => e.date))] }),
      event_groups: ce.EVENT_GROUPS, repeats: ce.REPEATS, hidden_types: hiddenTypes, editing, draft, ev_jobs: evJobs, can_edit: canEditEvents,
      form_values: (done.statusCode && done.action && /-event$/.test(done.action)) ? { ...ctx.req.query } : null,
      cal_state: calState, title_modes: cv.TITLE_MODES, color_modes: cv.COLOR_MODES, calendar_logo: companyBrand?.logo || '',
      google: await gcal.pageState(s, { isAdmin: can(ctx.req.auth, 'admin') }), gcal_notice: String(qy.gcal || ''),
    },
  };
  const evDay = done.result?.date && /-event$/.test(done.action || '') ? { view: 'day', month: done.result.date.slice(0, 7), date: done.result.date } : null;
  const keep = evDay || { view, month, ...(askedDate ? { date: askedDate } : {}) };
  const back = new URLSearchParams({ project: String(ctx.project.id), ...keep, saved: done.action || '1' });
  for (const key of ['user', 'crew', 'done', 'kind', 'hide_type', 'cal_set', 'people', 'cal_color', 'cal_title']) {
    for (const value of sp.getAll(key)) back.append(key, value);
  }
  return finish(vm, done, done.action ? `/field/calendar?${back}` : null);
}, { cost: 'local' });

// ---------- Map ----------
// One Job Map page: main's /field/map (Leaflet + OpenStreetMap pins, jobs-org geocoding, #83 read gate) stays the
// handler; this wrapper only adds the list fallback under it: every job grouped by city (OpenStreetMap link for the
// pinned ones), how many still need a geocode, and a ?status= filter for the list and the pins.
const prevMap = getTool('field/map')?.handler;
if (prevMap) registerTool('field/map', async (ctx) => {
  const vm = await prevMap(ctx);
  if (!ctx.project || !vm || vm.state !== 'ok') return vm;
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const status = STATUSES.includes(qy.status) ? qy.status : '';
  const m = await cal.mapJobs(s, { status });
  vm.extra = vm.extra || {};
  if (status && Array.isArray(vm.extra.pins)) vm.extra.pins = vm.extra.pins.filter(p => p.status === status);
  if (!(await team.can(s, 'money.view')) && Array.isArray(vm.extra.pins)) vm.extra.pins = vm.extra.pins.map(p => ({ ...p, price_cents: null })); // #83: no $ on pins without money.view
  Object.assign(vm.extra, { by_city: m.by_city, needs_geocode: m.needs_geocode, total: m.total, list_total: m.total, status, statuses: STATUSES });
  return vm;
}, { cost: 'local' });

// ---------- Global search ----------
registerTool('field/search', async (ctx) => {
  if (!ctx.project) return noProject;
  if (!(await team.can(scopeOf(ctx), 'jobs.view'))) return team.denied('jobs.view', 'Search'); // #83
  const s = { ...scopeOf(ctx), role: ctx.user.role }; const term = String(ctx.req.query.q || '');
  // W1.1: search modes (which kinds of result, how the words must match) and contact filters (tag, status).
  const qs = ctx.req.query; const types = String(qs.types || '').split(',').map(x => x.trim()).filter(x => SEARCH_TYPES.includes(x));
  const match = SEARCH_MATCH.includes(qs.match) ? qs.match : 'contains';
  const recentCookie = `rh_fs_${s.workspaceId}_${s.projectId}_${s.userId}`;
  const r = await globalSearch(s, term, { hideMoney: !(await team.can(s, 'money.view')), types, match, tag: qs.tag, status: qs.status, recent: ctx.req.cookies?.[recentCookie] }); // #83: no job prices without money.view
  r.mode = { types, match, tag: String(qs.tag || ''), status: String(qs.status || ''), all: SEARCH_TYPES };
  // Stress test #62: "who called" is a question, not a keyword — no record contains that phrase, so the
  // search came back empty. Call-intent phrases answer with the latest calls on the project's call log.
  if (/\b(who called|who phoned|missed calls?|recent calls?|call log|phone calls?|calls today)\b/i.test(term) || /^calls?$/i.test(term.trim())) {
    r.calls = await q(`SELECT l.id, l.direction, l.duration_sec, l.note, l.called_at, c.name AS contact_name, c.phone AS contact_phone
      FROM crm_call_logs l LEFT JOIN crm_contacts c ON c.id = l.contact_id AND c.workspace_id = l.workspace_id
      WHERE l.workspace_id = ? AND l.project_id = ? ORDER BY l.called_at DESC, l.id DESC LIMIT 10`, [s.workspaceId, s.projectId]).catch(() => []);
  }
  // BUG-045 (r11-jobs): a search that is exactly one Job ID opens that job (a browser is redirected; JSON says where).
  const exact = r.jobs.filter(j => String(j.job_code).trim().toLowerCase() === r.q.toLowerCase());
  const open = exact.length === 1 ? `/field/job?project=${ctx.project.id}&job=${Number(exact[0].id)}` : null;
  return {
    state: 'ok', view: 'field-search',
    kpis: [{ label: 'Contacts', value: r.contacts.length }, { label: 'Jobs', value: r.jobs.length }, { label: 'Tasks', value: r.tasks.length },
      { label: 'Photos', value: r.photos.length }, { label: 'Deals', value: r.opportunities.length }, { label: 'Invoices', value: r.invoices.length }, { label: 'Documents', value: r.documents.length }, { label: 'Catalog', value: r.catalog.length },
      ...(r.calls ? [{ label: 'Calls', value: r.calls.length }] : [])], // BQ-33 + stress #62 call intent
    source: source('RankHub contacts, jobs, tasks, photos, deals, invoices, files and catalog (own records)'),
    extra: { ...r, exact_job: open },
    ...(open ? { redirect: open } : {}),
  };
}, { cost: 'local' });
