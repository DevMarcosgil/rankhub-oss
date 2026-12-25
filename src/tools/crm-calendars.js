// Calendars app (GHL lane batch B2), laid out like GoHighLevel: Calendar View | Appointment List | Calendar Settings,
// with "+ Book appointment" and "+ New calendar" top right. Our own words and colors. Writes are POST + action; the
// owner/admin manage calendars, members book and update appointments, viewers read.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as cal from '../crm/calendar.js';
import * as crm from '../crm/store.js';
import { randomUUID } from 'node:crypto';
import { zoomReady, retryMeetingLink } from '../crm/calendar-meetings.js'; // wave 2 lane 18: video links
import * as w31 from '../crm/calendar-w31.js'; // W3.1: duplicate, delete, notes, workspace settings
import * as w32 from '../crm/calendar-w32.js'; // W3.2: views, hours, access, saved lists, price of one appointment
import * as R32 from '../crm/calendar-w32-rules.js';
import { COMMON_ZONES } from '../crm/calendar-w31-rules.js';
import { q as dbq } from '../db.js';
import { bookingLinksForVisibleAppointments } from '../field/booking-link.js';
import * as bookingPay from '../crm/booking-pay.js';
import { config } from '../config.js';

// W3.2 D-A2-032: someone given manage rights on one calendar may do these on that calendar; the rest stay owner/admin.
const DELEGABLE = new Set(['update-calendar', 'add-block', 'remove-block', 'add-member', 'remove-member']);
const APPT_ACTIONS = new Set(['set-status', 'reschedule', 'add-note', 'retry-meeting', 'set-price', 'collect-balance']);
const OWNER_ACTIONS = new Set(['set-access', 'clear-access', 'create-calendar', 'update-calendar', 'add-block', 'remove-block', 'add-member', 'remove-member', 'duplicate-calendar', 'delete-calendar']);
const DONE = { 'set-access': 'Access saved.', 'clear-access': 'Everyone can see this calendar again.', 'set-price': 'Price saved for this appointment.', 'collect-balance': 'Balance invoice made. Copy its pay page from the Payments box.', 'save-prefs': 'Your view was saved.', 'save-list': 'List saved.', 'delete-list': 'List removed.', 'create-calendar': 'Calendar created.', 'update-calendar': 'Calendar saved.', 'book': 'Appointment booked.', 'set-status': 'Appointment updated.', 'reschedule': 'Appointment moved.', 'add-block': 'Time blocked.', 'remove-block': 'Blocked time removed.', 'add-member': 'Team member saved.', 'remove-member': 'Team member removed.', 'retry-meeting': 'Trying to make the video link again.', 'duplicate-calendar': 'Calendar copied. The copy is paused until you switch it on.', 'delete-calendar': 'Calendar deleted. You can restore it from Calendar tools.', 'add-note': 'Note added.', 'delete-note': 'Note removed.' };
const link = (ctx, extra = {}) => `/crm/calendars?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;

registerTool('crm/calendars', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Calendars belong to a project (one per brand or business).' };
  const req = ctx.req; const q = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const isAdmin = can(req.auth, 'admin');
  const tab = ['list', 'settings'].includes(q.tab) ? q.tab : 'view';
  const vm = { state: 'ok', view: 'crm-calendars', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };

  // Manage rights on the one calendar the action is about (a block is found through its own calendar).
  const delegated = async (action) => {
    let calId = q.calendar_id;
    if (action === 'remove-block') calId = (await dbq('SELECT calendar_id FROM crm_calendar_blocks WHERE id=? AND workspace_id=? AND project_id=?', [Number(q.block_id) || 0, s.workspaceId, s.projectId]))[0]?.calendar_id;
    if (!calId || !Number.isSafeInteger(Number(calId))) return false;
    return (await w32.levelOf(s, Number(calId), false)).manage;
  };
  if (req.method === 'POST') {
    const action = String(q.action || '');
    const actions = {
      'create-calendar': () => cal.createCalendar(s, q),
      'update-calendar': () => cal.updateCalendar(s, q),
      'book': async () => {
        const c = await cal.readCalendar(s, q.calendar_id);
        const start = q.start_at || cal.localToIso(q.date, q.time, c.timezone);
        return cal.bookAppointment(s, { ...q, start_at: start, request_key: q.request_key || randomUUID() });
      },
      'set-status': () => cal.setAppointmentStatus(s, q),
      'reschedule': async () => {
        const c = await cal.readCalendar(s, q.calendar_id);
        return cal.rescheduleAppointment(s, { ...q, start_at: q.start_at || cal.localToIso(q.date, q.time, c.timezone) });
      },
      'add-block': async () => {
        const c = await cal.readCalendar(s, q.calendar_id);
        return cal.addBlock(s, { ...q, start_at: q.start_at || cal.localToIso(q.start_date, q.start_time, c.timezone), end_at: q.end_at || cal.localToIso(q.end_date, q.end_time, c.timezone) });
      },
      'remove-block': () => cal.removeBlock(s, q),
      // W3.2: the price of one appointment, my own view and time zone, saved appointment lists
      'set-price': async () => w32.setAppointmentPrice(s, q, { isAdmin }),
      'collect-balance': () => bookingPay.collectBalance(s, q, { isAdmin }), // W3.3 D-A2-102
      'charge-no-show': () => bookingPay.chargeNoShow(s, q, { isAdmin }), // Batch R2 D-A2-026
      'save-prefs': () => w32.savePrefs(s, q),
      'set-access': () => w32.setAccess(s, q),
      'clear-access': () => w32.clearAccess(s, q),
      'save-list': () => w32.saveList(s, q, { isAdmin }),
      'delete-list': () => w32.deleteList(s, q, { isAdmin }),
      'add-member': () => cal.addMember(s, q),
      'remove-member': () => cal.removeMember(s, q),
      'duplicate-calendar': () => w31.duplicateCalendar(s, q),
      'delete-calendar': () => w31.deleteCalendar(s, q),
      'add-note': () => w31.addNote(s, q),
      'delete-note': () => w31.deleteNote(s, q, { manager: can(req.auth, 'admin') }),
      'retry-meeting': async () => { const r = await retryMeetingLink(s, q.appointment_id); if (!r) { const e = new Error('Appointment not found'); e.crm = true; e.statusCode = 404; throw e; } return r; },
    };
    if (!actions[action]) { vm.statusCode = 400; vm.error = vm.flash = 'Unknown action'; }
    else if (OWNER_ACTIONS.has(action) && !isAdmin && !(DELEGABLE.has(action) && await delegated(action))) { vm.statusCode = 403; vm.error = vm.flash = 'Only an owner or admin can change calendars.'; }
    else {
      try {
        if (action === 'book') await w32.assertCalendarView(s, q.calendar_id, isAdmin); // a calendar this person may not see does not exist for them
        if (APPT_ACTIONS.has(action)) await w32.appointmentAccess(s, q.appointment_id, isAdmin);
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        const keep = { tab, saved: action };
        if (q.calendar_id) keep.calendar = String(q.calendar_id);
        if (action === 'create-calendar' || action === 'duplicate-calendar') { keep.tab = 'settings'; keep.calendar = String(vm.result.id); }
        if (action === 'delete-calendar') { delete keep.calendar; keep.tab = 'settings'; }
        vm.redirect = link(ctx, keep);
      } catch (e) {
        if (!e.crm && !(e instanceof SyntaxError)) throw e;
        vm.statusCode = e.statusCode || 400; vm.error = vm.flash = e.message;
      }
    }
  }

  const allCalendars = await cal.listCalendars(s);
  const calendars = await w32.visibleCalendars(s, allCalendars, isAdmin); // W3.2 D-A2-032: a calendar this person may not see is not listed
  const levels = new Map(calendars.map((c) => [c.id, c.access]));
  const settings = await w31.getSettings(s);
  const allMode = tab === 'view' && q.calendar === 'all';
  const selected = calendars.find((c) => c.id === Number(q.calendar)) || calendars.find((c) => c.id === settings.primary_calendar_id) || calendars[0] || null; // W3.1 F-219: the primary calendar opens first
  // W3.2: my own time zone, view and columns (D-A2-091, F-056, D-A2-103). A bad value in the address falls back to what I saved.
  const prefs = await w32.getPrefs(s);
  const soft = (fn, fallback) => { try { return fn(); } catch (e) { if (e.crm) { vm.statusCode = vm.statusCode || e.statusCode; vm.error = vm.error || e.message; return fallback; } throw e; } };
  const view = soft(() => R32.cleanViewPrefs(q.apply === '1' ? { ...q, mode: R32.viewMode(q.view, prefs.view.mode) } : { mode: R32.viewMode(q.view, prefs.view.mode) }, prefs.view), prefs.view);
  const displayTz = prefs.display_tz || selected?.timezone || 'America/New_York';
  const today = cal.localDate(Date.now(), displayTz);
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || '')) ? q.from : today;
  const range = tab === 'view' ? R32.rangeFor(view.mode, asked) : { mode: 'week', from: asked, to: R32.addDay(asked, 30), days: 31 };
  const from = range.from; const to = range.to; const days = range.days;
  const byId = new Map(calendars.map((c) => [c.id, c]));
  const tzOf = (a) => displayTz || byId.get(a.calendar_id)?.timezone || 'America/New_York';
  const shape = (rows) => rows.map((a) => ({ ...a, label: cal.localLabel(a.start_at, tzOf(a)), time: R32.labelInZone(a.start_at, tzOf(a)), day: R32.dayInZone(a.start_at, tzOf(a)) }));
  let appointments = []; let savedFilters = {}; let filters = {}; let columns = prefs.list_columns; let sort = { sort_key: 'when', sort_dir: 'asc' }; let activeList = null;
  const savedLists = tab === 'list' ? await w32.listSavedLists(s) : [];
  try {
    if (tab === 'list') {
      activeList = q.list ? await w32.readSavedList(s, q.list) : null;
      filters = activeList ? activeList.filters : soft(() => R32.cleanListFilters({ ...q, calendar_id: /^\d+$/.test(String(q.calendar_id ?? q.calendar ?? '')) ? (q.calendar_id ?? q.calendar) : undefined }), {});
      columns = activeList ? activeList.columns : soft(() => R32.cleanColumns(q.columns, prefs.list_columns), prefs.list_columns);
      sort = activeList ? { sort_key: activeList.sort_key, sort_dir: activeList.sort_dir } : R32.cleanSort(q.sort, q.dir);
      savedFilters = { ...filters }; // what a saved list keeps: only the filters that were asked for, so its dates stay open-ended
      if (!filters.from) filters = { ...filters, from: asked };
      if (!filters.to) filters = { ...filters, to: R32.addDay(filters.from, 30) };
      if (filters.calendar_id && !levels.get(filters.calendar_id)?.view) filters = { ...filters, calendar_id: undefined };
      appointments = await w32.appointmentList(s, filters, sort);
    } else {
      appointments = await cal.listAppointments(s, { calendar_id: tab === 'view' && !allMode && selected ? selected.id : (q.calendar && q.calendar !== 'all' ? selected?.id : undefined), from, to, status: q.status });
    }
  } catch (e) { if (!e.crm) throw e; vm.statusCode = vm.statusCode || e.statusCode; vm.error = vm.error || e.message; }
  appointments = await w32.filterAppointments(s, appointments, levels); // assigned-only: just my own
  appointments = shape(appointments);
  if (tab === 'view') appointments = R32.filterByView(appointments, view, byId).filter((a) => a.day >= from && a.day <= to);
  const notes = await w31.notesFor(s, appointments.map((a) => a.id)); // W3.1 D-A2-030
  // W3.1 D-A2-029: what the booker answered on the form attached to the calendar, shown on the appointment.
  const subIds = [...new Set(appointments.map((a) => a.form_submission_id).filter(Boolean))];
  const forms = new Map();
  if (subIds.length) {
    for (const r of await dbq(`SELECT s.id, s.answers, f.title, f.fields FROM crm_forms f JOIN crm_submissions s ON s.form_id=f.id AND s.workspace_id=f.workspace_id WHERE s.workspace_id=? AND s.project_id=? AND s.id IN (${subIds.map(() => '?').join(',')})`, [s.workspaceId, s.projectId, ...subIds])) {
      let ans = {}; try { ans = typeof r.answers === 'string' ? JSON.parse(r.answers) : (r.answers || {}); } catch { ans = {}; }
      const fields = crm.formFields(r);
      forms.set(Number(r.id), { title: r.title, answers: Object.entries(ans).map(([k, v]) => ({ label: fields.find((f) => f.key === k)?.label || k, value: typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v) })) });
    }
  }
  const bookingLinks = req.apps?.has('field') ? await bookingLinksForVisibleAppointments(s, appointments.map((a) => a.id)) : new Map();
  const payments = await bookingPay.summariesFor(s, appointments.map((a) => a.id)); // W3.3 D-A2-102: only for appointments this person may already read (filtered above)
  appointments = appointments.map((a) => ({ ...a, fieldLink: bookingLinks.get(Number(a.id)) || null, notes: notes.get(a.id) || [], form: forms.get(a.form_submission_id) || null, payment: payments.get(Number(a.id)) || null, canCollect: !!levels.get(Number(a.calendar_id))?.manage }));
  const upcoming = appointments.filter((a) => a.status !== 'cancelled' && Date.parse(a.start_at) >= Date.now()).length;
  vm.head = {
    title: 'Calendars',
    tabs: [
      { label: 'Calendar View', href: link(ctx, selected ? { calendar: String(selected.id) } : {}), active: tab === 'view' },
      { label: 'Appointment List', href: link(ctx, { tab: 'list' }), active: tab === 'list' },
      { label: 'Calendar Settings', href: link(ctx, { tab: 'settings', ...(selected ? { calendar: String(selected.id) } : {}) }), active: tab === 'settings' },
      { label: 'Services, Rooms & Rentals', href: `/crm/calendar-setup?project=${ctx.project.id}`, active: false }, // wave 2 lane 18
    ],
    actions: [
      ...(can(req.auth, 'admin') ? [{ label: '+ New calendar', href: link(ctx, { tab: 'settings', add: '1' }) }] : []),
      ...(calendars.length ? [{ label: '+ Book appointment', href: link(ctx, { tab: 'view', book: '1', ...(selected ? { calendar: String(selected.id) } : {}) }), primary: true }] : []),
    ],
  };
  vm.kpis = [{ label: 'Calendars', value: calendars.length }, { label: `Upcoming (${days} days)`, value: upcoming }];
  const slots = selected && tab === 'view' && q.book === '1' && selected.active ? await cal.availability(selected, /^\d{4}-\d{2}-\d{2}$/.test(String(q.date || '')) ? q.date : from).catch((e) => { if (e.crm) return null; throw e; }) : null;
  vm.extra = {
    tab, calendars, selected, appointments, from, to, today, days, slots, statuses: cal.STATUSES, types: cal.TYPES,
    contacts: (await crm.listContacts(s, { limit: 100 })).items.map((c) => ({ id: c.id, name: c.name })),
    blocks: selected && tab === 'settings' && (isAdmin || selected.access.manage) ? await cal.listBlocks(s, selected.id) : [],
    members: selected && tab === 'settings' && cal.TEAM_TYPES.includes(selected.calendar_type) ? await cal.listMembers(s, selected.id) : [],
    users: selected && tab === 'settings' && cal.TEAM_TYPES.includes(selected.calendar_type) ? await cal.workspaceUsers(s) : [],
    freqs: ['daily', 'weekly', 'monthly'], rrModes: cal.RR_MODES,
    // W3.1: forms a calendar can show, the places and zones a page offers, and where the rest of the calendar tools live
    forms: selected && tab === 'settings' ? await dbq('SELECT id, title FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY title LIMIT 100', [s.workspaceId, s.projectId]) : [], primaryId: settings.primary_calendar_id, toolsHref: `/crm/calendar-tools?project=${ctx.project.id}`,
    zoomReady: zoomReady(), meetProvidersOn: !!config.crm?.meetProviders, pageCodeOn: !!config.crm?.bookingPageCode, canManage: isAdmin, canEditSelected: isAdmin || !!selected?.access?.manage, adding: q.add === '1', booking: q.book === '1', saved: q.saved || '',
    // W3.2: day, week and month views with previous / next / today, the filters I saved, my own time zone, the columns and saved lists of the appointment list
    view, mode: view.mode, allMode, rangeLabel: R32.rangeLabel(range.mode, from, to), nav: tab === 'view' ? { prev: R32.stepAnchor(view.mode, from, -1), next: R32.stepAnchor(view.mode, from, 1), today } : null,
    grid: tab === 'view' && view.mode === 'month' ? R32.monthGrid(from) : null, displayTz, myTz: prefs.display_tz, zones: [...new Set([displayTz, ...COMMON_ZONES])],
    filterUsers: tab !== 'settings' ? await cal.workspaceUsers(s) : [], calendarTypes: R32.CALENDAR_TYPES, columns, columnChoices: R32.LIST_COLUMNS, filters, savedFilters, sort, savedLists, activeList,
    access: tab === 'settings' && selected && isAdmin ? await w32.listAccess(s, selected.id) : [], accessUsers: tab === 'settings' && selected && isAdmin ? await cal.workspaceUsers(s) : [],
  };
  return vm;
}, { cost: 'local' });
