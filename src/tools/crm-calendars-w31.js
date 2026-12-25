// W3.1 (migration 359) Calendar tools: /crm/calendar-tools. The workspace calendar settings (primary calendar, contacts made from bookings, workflow triggers,
// conflict checks across calendars), the messages each calendar sends (confirmation, rescheduled, cancelled, reminder; by email, text, WhatsApp or as an
// alert for the team), the embed codes, the troubleshooter, the calendar activity log, and the list of deleted calendars with Restore.
// Reachable by page, API and MCP the same way (run_tool, args { action, ... }). Everything that changes a calendar is owner/admin; nothing here mails a
// customer by itself: messages go out only when a booking happens, only the ones switched on, and through the usual consent and sending gates.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { q } from '../db.js';
import { config } from '../config.js';
import * as cal from '../crm/calendar.js';
import * as w31 from '../crm/calendar-w31.js';
import * as R from '../crm/calendar-w31-rules.js';
import * as w32 from '../crm/calendar-w32.js'; // W3.2: date-specific hours, schedules, groups
import * as R32 from '../crm/calendar-w32-rules.js';

const link = (ctx, extra = {}) => `/crm/calendar-tools?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const DONE = {
  'save-settings': 'Calendar settings saved.', 'save-notice': 'Message saved.', 'delete-notice': 'Message removed.', 'seed-notices': 'Starting messages added. All of them are off: read each one and switch on the ones you want.',
  'save-date-hours': 'Hours saved.', 'delete-date-hours': 'Hours removed.', 'save-schedule': 'Schedule saved. Every calendar and person on it follows.', 'delete-schedule': 'Schedule removed. Calendars keep the hours they had.', 'attach-schedule': 'Schedule attached.', 'detach-schedule': 'Detached. The hours stay as they are.', 'bulk-edit-schedules': 'Hours changed on the chosen schedules.', 'save-group': 'Group saved.', 'set-group-active': 'Group updated.', 'delete-group': 'Group removed.',
  'restore-calendar': 'Calendar restored. It is paused: switch it to "Taking bookings" when you are ready.',
};
const DELEGATE = new Set(['save-date-hours', 'delete-date-hours']); // someone with manage rights on one calendar may set its date-specific hours
const TABS = [['settings', 'Settings'], ['messages', 'Messages'], ['hours', 'Date-specific hours'], ['schedules', 'Schedules'], ['groups', 'Groups'], ['embed', 'Embed code'], ['troubleshoot', 'Troubleshoot'], ['activity', 'Activity'], ['deleted', 'Deleted calendars']];

registerTool('crm/calendar-tools', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Calendars belong to a project.' };
  const req = ctx.req; const b = req.query; const s = scopeOf(ctx);
  const admin = can(req.auth, 'admin');
  const tab = TABS.some(([k]) => k === b.tab) ? b.tab : 'settings';
  const vm = { state: 'ok', view: 'crm-calendar-tools', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const guard = async (fn) => {
    try { return await fn(); } catch (e) { if (e.crm) { vm.statusCode = e.statusCode; vm.error = vm.flash = e.message; return undefined; } if (e instanceof SyntaxError) { vm.statusCode = 400; vm.error = vm.flash = 'Invalid JSON'; return undefined; } throw e; }
  };

  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'save-settings': () => w31.saveSettings(s, b), 'save-notice': () => w31.saveNotice(s, b), 'delete-notice': () => w31.deleteNotice(s, b), 'seed-notices': () => w31.seedNotices(s, b), 'restore-calendar': () => w31.restoreCalendar(s, b),
      'save-date-hours': () => w32.saveDateHours(s, b, { isAdmin: admin }), 'delete-date-hours': () => w32.deleteDateHours(s, b, { isAdmin: admin }),
      'save-schedule': () => w32.saveSchedule(s, b), 'delete-schedule': () => w32.deleteSchedule(s, b), 'attach-schedule': () => w32.attachSchedule(s, b), 'detach-schedule': () => w32.detachSchedule(s, b), 'bulk-edit-schedules': () => w32.bulkEditSchedules(s, b),
      'save-group': () => w32.saveGroup(s, b), 'set-group-active': () => w32.setGroupActive(s, b), 'delete-group': () => w32.deleteGroup(s, b),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.error = vm.flash = 'Unknown action'; }
    else if (!admin && !DELEGATE.has(action)) { vm.statusCode = 403; vm.error = vm.flash = 'Only an owner or admin can change calendars.'; }
    else {
      const result = await guard(actions[action]);
      if (result !== undefined) {
        vm.result = result; vm.flash = DONE[action];
        vm.redirect = link(ctx, { tab: ['save-notice', 'delete-notice', 'seed-notices'].includes(action) ? 'messages' : action === 'restore-calendar' ? 'deleted' : /date-hours$/.test(action) ? 'hours' : /schedule/.test(action) ? 'schedules' : /group/.test(action) ? 'groups' : 'settings', ...(b.calendar_id ? { calendar: String(b.calendar_id) } : {}), saved: action });
      }
    }
  }

  const calendars = await cal.listCalendars(s);
  const settings = await w31.getSettings(s);
  const picked = calendars.find((c) => c.id === Number(b.calendar || b.calendar_id)) || calendars.find((c) => c.id === settings.primary_calendar_id) || calendars[0] || null;
  const extra = { tab, admin, calendars: calendars.map((c) => ({ id: c.id, name: c.name, active: c.active, slug: c.slug, custom_path: c.custom_path, path: c.path })), selected: picked ? picked.id : null, settings, saved: b.saved || '' };
  if (admin) {
    if (tab === 'messages' && picked) {
      extra.notices = await w31.listNotices(s, picked.id);
      extra.kinds = R.NOTICE_KINDS.map((k) => ({ key: k, label: R.NOTICE_KIND_LABEL[k] }));
      extra.channels = R.NOTICE_CHANNELS.map((k) => ({ key: k, label: R.NOTICE_CHANNEL_LABEL[k] }));
      extra.defaults = Object.fromEntries(R.NOTICE_KINDS.flatMap((k) => R.NOTICE_CHANNELS.map((ch) => [`${k}:${ch}`, R.defaultNotice(k, ch)])));
      extra.vars = R.NOTICE_VARS;
      extra.whatsappOn = !!config.crm?.whatsappEnabled;
      extra.waTemplates = await q("SELECT name, language FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? AND status='approved' ORDER BY name LIMIT 100", [s.workspaceId, s.projectId]);
    }
    if (tab === 'embed' && picked) extra.embed = await guard(() => w31.embedInfo(s, picked.id));
    if (tab === 'troubleshoot' && picked) extra.trouble = await guard(() => w31.troubleshoot(s, { calendar_id: picked.id, date: b.date || '', time: b.time || '' }));
    if (tab === 'activity') extra.activity = await guard(() => w31.calendarActivity(s, { calendar_id: b.filter === 'all' ? null : (picked ? picked.id : null) }));
    if (tab === 'deleted') extra.deleted = await w31.listDeleted(s);
    extra.filter = b.filter === 'all' ? 'all' : 'one';
  }
  // W3.2: date-specific hours (D-A2-021) for the calendars this person may manage, schedules (D-A2-022) and groups (F-057)
  if (tab === 'hours') {
    const pool = admin ? calendars : (await w32.visibleCalendars(s, calendars, false)).filter((c) => c.access.manage);
    const hp = pool.find((c) => c.id === Number(b.calendar || b.calendar_id)) || pool[0] || null;
    extra.hoursCalendars = pool.map((c) => ({ id: c.id, name: c.name })); extra.hoursSelected = hp ? hp.id : null; extra.hoursTz = hp?.timezone || '';
    extra.dateHours = hp ? await guard(() => w32.listDateHours(s, hp.id, { includePast: b.past === '1' })) || [] : []; extra.past = b.past === '1';
    extra.weekHours = hp ? hp.availability : [];
  }
  if (admin && tab === 'schedules') { extra.schedules = await w32.listSchedules(s); extra.users = await cal.workspaceUsers(s); }
  if (admin && tab === 'groups') extra.groups = await w32.listGroups(s);
  Object.assign(vm, {
    head: { title: 'Calendar tools', tabs: TABS.map(([k, label]) => ({ label, href: link(ctx, { tab: k, ...(picked ? { calendar: String(picked.id) } : {}) }), active: k === tab })), actions: [{ label: 'Back to calendars', href: `/crm/calendars?project=${ctx.project.id}` }] },
    kpis: [{ label: 'Calendars', value: calendars.length }, { label: 'Primary', value: calendars.find((c) => c.id === settings.primary_calendar_id)?.name || 'none' }],
    extra,
  });
  return vm;
}, { cost: 'local' });
