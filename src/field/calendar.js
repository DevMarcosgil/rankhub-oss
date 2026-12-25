// src/field/calendar.js — JobNimbus batch 2 (migration 105): the month / week / agenda calendar of the Jobs app,
// the per-user ICS feed and the customer appointment reminder drafts.
// Events come from four places, all read-only here: crm_appointments (calendars), crm_tasks with a due date,
// field_jobs milestone dates (date_* columns, all-day) and field_dispatch (peer migration 099, which may not exist:
// its presence and its column names are read from information_schema on every request, and it is skipped silently
// when absent or shaped differently). Days are America/New_York. Nothing is ever sent: the reminder is a draft.
import { cityOf, cityByKnown } from './address.js';
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, idOf, activity } from '../crm/store.js';
import { openConversation, saveDraft } from '../crm/messaging.js';
import { enqueue, registerJob } from '../jobs.js';
import { BUSINESS_TZ, DATE_FIELDS, LABELS, fmtDate, businessDay } from './store.js';
import * as team from './team.js';
import { hasTable, notTrashed } from './schema-probe.js';
import * as ce from './calendar-events.js'; // lane L4 (RC-G, migration 347): events typed on the calendar itself

export const COLOR_KEYS = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']; // -> var(--chart-N); never a literal colour
export const KINDS = ['appointment', 'task', 'milestone', 'dispatch', 'visit', 'event']; // r13-field: 'visit' = maintenance plan visits (src/field/plans.js)
export const KIND_LABELS = { appointment: 'Appointment', task: 'Task', milestone: 'Job date', dispatch: 'Crew dispatch', visit: 'Plan visit', event: 'Event', google: 'Google' }; // google = read-only events that exist only in the user's Google calendar (src/field/gcal-sync.js)
export const MILESTONE_LABELS = Object.fromEntries(DATE_FIELDS.map(d => [d, LABELS[d]]));

// ---------- pure date helpers (Eastern) ----------
const ET = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export function etParts(d) {
  const p = Object.fromEntries(ET.formatToParts(d).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, hour: Number(p.hour) };
}
export const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export function monthOf(v) {
  const s = String(v || '').trim();
  if (!s) return businessDay().date.slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) fail(400, 'Month must look like 2026-10');
  return s;
}
// Sunday-first weeks covering the whole month (US wall calendar). Each day: { date, in_month, dow }.
export function monthGrid(ym) {
  const first = `${ym}-01`;
  const start = addDays(first, -new Date(`${first}T12:00:00Z`).getUTCDay());
  const weeks = [];
  let d = start;
  do {
    const week = [];
    for (let i = 0; i < 7; i++) { week.push({ date: d, in_month: d.slice(0, 7) === ym, dow: i }); d = addDays(d, 1); }
    weeks.push(week);
  } while (d.slice(0, 7) === ym);
  return { month: ym, from: start, to: d, weeks }; // `to` is exclusive
}
// The seven days (Sunday first) around `date`.
export function weekStrip(date) {
  const start = addDays(date, -new Date(`${date}T12:00:00Z`).getUTCDay());
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}
export function prevMonth(ym) { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; }
export function nextMonth(ym) { const [y, m] = ym.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; }
// A stable colour for a user or crew that has no saved choice.
export function defaultColor(ref) {
  const h = crypto.createHash('sha1').update(String(ref)).digest();
  return COLOR_KEYS[h[0] % COLOR_KEYS.length];
}

// ---------- merge (pure) ----------
// rows: { appointments, tasks, jobs, dispatch } as loaded below. Returns events sorted by day then time, each
// { kind, id, title, date, time, start, end, all_day, user_id, crew, href, color_key, done }.
export function mergeEvents(rows, { from, to, colors = new Map(), projectId = '', showCompleted = true } = {}) {
  const out = [];
  const inRange = d => d >= from && d < to;
  const colorFor = (kind, ref) => (ref == null || ref === '' ? null : colors.get(`${kind}:${ref}`) || defaultColor(`${kind}:${ref}`));
  for (const a of rows.appointments || []) {
    const s = new Date(Number(a.start_ms)); const p = etParts(s);
    if (!inRange(p.date)) continue;
    // Field quick wins (150): an appointment booked on a job links back to the job and belongs to its assignee.
    const who = a.assigned_user_id ?? a.owner_user_id ?? null; const onJob = a.job_id != null;
    out.push({ kind: 'appointment', id: a.id, ...(onJob ? { job_id: Number(a.job_id) } : {}), title: a.title || a.calendar_name || 'Appointment', sub: [a.job_code, a.contact_name].filter(Boolean).join(' · '), date: p.date, time: p.time, start: s.toISOString(), end: new Date(Number(a.end_ms)).toISOString(), all_day: false,
      user_id: who, crew: '', href: onJob ? `/field/job?project=${projectId}&job=${a.job_id}&tab=schedule` : `/crm/calendars?project=${projectId}&tab=list`, color_key: colorFor('user', who), done: a.status !== 'confirmed' });
  }
  for (const t of rows.tasks || []) {
    if (!t.due_at || (!showCompleted && t.completed_at)) continue;
    const s = new Date(t.due_at); const p = etParts(s);
    if (!inRange(p.date)) continue;
    // a date-only due (dueOf stores 09:00Z) gets no time
    out.push({ kind: 'task', id: t.id, ...(t.job_id != null ? { job_id: Number(t.job_id) } : {}), title: t.title, sub: t.contact_name || t.job_code || '', date: p.date, time: s.toISOString().endsWith('T09:00:00.000Z') ? '' : p.time, start: s.toISOString(), end: null, all_day: false,
      user_id: t.assignee_id ?? null, crew: '', href: t.job_id ? `/field/job?project=${projectId}&job=${t.job_id}&tab=tasks` : `/crm/tasks?project=${projectId}`, color_key: colorFor('user', t.assignee_id), done: !!t.completed_at });
  }
  for (const j of rows.jobs || []) {
    for (const f of DATE_FIELDS) {
      if (f === 'date_received') continue; // Fix loop Dec 8 2026 (stress test #6): Received is a past event, not a calendar item — the board's next-date logic already excludes it; including it flooded the agenda with one all-day entry per job.
      const d = fmtDate(j[f]);
      if (!d || !inRange(d)) continue;
      out.push({ kind: 'milestone', id: `${j.id}:${f}`, job_id: j.id, title: `${j.job_code} · ${MILESTONE_LABELS[f]}`, sub: j.customer_name || j.address || '', date: d, time: '', start: d, end: null, all_day: true,
        user_id: null, crew: j.crew || '', href: `/field/job?project=${projectId}&job=${j.id}`, color_key: colorFor('crew', j.crew), done: f === 'date_completed' });
    }
  }
  for (const x of rows.dispatch || []) {
    const allDay = !x.start || /^\d{4}-\d{2}-\d{2}$/.test(String(x.start));
    const date = allDay ? String(x.start || '').slice(0, 10) : etParts(new Date(x.start)).date;
    if (!date || !inRange(date)) continue;
    out.push({ kind: 'dispatch', id: x.id, job_id: x.job_id, title: `${x.job_code || 'Dispatch'}${x.crew ? ` · ${x.crew}` : ''}`, sub: x.title || '', date, time: allDay ? '' : etParts(new Date(x.start)).time,
      start: allDay ? date : new Date(x.start).toISOString(), end: x.end ? (allDay ? String(x.end).slice(0, 10) : new Date(x.end).toISOString()) : null, all_day: allDay,
      user_id: x.user_id ?? null, crew: x.crew || '', href: x.job_id ? `/field/job?project=${projectId}&job=${x.job_id}` : '', color_key: colorFor(x.crew ? 'crew' : 'user', x.crew || x.user_id), done: false,
      ...(x.wo_status !== undefined ? { wo_status: x.wo_status, create_event: x.create_event, sent: x.sent } : {}) }); // lane C passthrough for gcal-sync.dispatchWanted
  }
  // ---- r13-field ---- recurring maintenance plan visits (field_plan_visits). A visit with a work order still shows here
  // (the work order is its crew dispatch; the dispatch row is the work order's own).
  for (const v of rows.visits || []) {
    const s = new Date(v.start_at); const p = etParts(s);
    if (!inRange(p.date)) continue;
    out.push({ kind: 'visit', id: v.id, job_id: v.job_id, title: `${v.job_code} · ${v.plan_name}`, sub: v.status === 'draft' ? 'draft visit' : v.status, date: p.date, time: p.time, start: s.toISOString(), end: new Date(v.end_at).toISOString(), all_day: false,
      user_id: null, crew: v.crew_name || v.crew || '', href: `/field/plans?project=${projectId}&plan=${v.plan_id}#visit-${v.id}`, color_key: colorFor('crew', v.crew_name || v.crew), done: v.status === 'done', recurring: true });
  }
  // ---- end r13-field ----
  for (const e of rows.events || []) { if (inRange(e.date)) out.push(e); } // lane L4: typed events, already one per occurrence (calendar-events.js)
  return out.sort((a, b) => a.date.localeCompare(b.date) || (a.all_day === b.all_day ? 0 : a.all_day ? -1 : 1) || String(a.time).localeCompare(String(b.time)) || String(a.title).localeCompare(String(b.title)));
}
export function filterEvents(events, { user_id, crew, kinds } = {}) {
  return events.filter(e => (!kinds || !kinds.length || kinds.includes(e.kind))
    && (!user_id || Number(e.user_id) === Number(user_id))
    && (!crew || e.crew === crew));
}
export function byDay(events) {
  const m = {};
  for (const e of events) (m[e.date] = m[e.date] || []).push(e);
  return m;
}

// ---------- loading ----------
// field_dispatch columns are found by name; the first match of each list wins. No match for a start column = skip.
const DISPATCH_COLS = { start: ['start_at', 'starts_at', 'scheduled_start', 'scheduled_at', 'start_date', 'dispatch_date', 'date'], end: ['end_at', 'ends_at', 'scheduled_end', 'end_date'],
  job: ['job_id'], user: ['user_id', 'assignee_id'], crew: ['crew_id'], title: ['title', 'notes', 'note'] };
export async function loadDispatch(scope, fromMs, toMs) {
  if (!await hasTable('field_dispatch')) {
    // Live check 10/12: the calendar said "work orders not installed yet" while /field/dispatch showed them. Since r11
    // (BUG-043) the crew dispatch rows are the scheduled work orders (field_work_orders), with the same visibility as
    // /field/work-orders (listWorkOrders: a sub sees its own). Dynamic import: work-orders.js imports this file.
    if (!await hasTable('field_work_orders')) return { rows: [], present: false };
    const { listWorkOrders } = await import('./work-orders.js');
    const { rows } = await listWorkOrders(scope, { from: new Date(fromMs), to: new Date(toMs) });
    return { present: true, source: 'work_orders', rows: rows.filter(r => r.scheduled_start && r.status !== 'canceled').map(r => ({
      id: `wo-${r.id}`, start: new Date(r.scheduled_start).toISOString(), end: r.scheduled_end ? new Date(r.scheduled_end).toISOString() : null,
      job_id: r.job_id, user_id: null, crew: r.crew_name || (r.crew_lead ? r.crew_lead.name : ''), title: r.title, job_code: r.job_code, wo_status: r.status, create_event: r.create_event, sent: r.sent })) }; // lane C: wo_status/create_event/sent let gcal-sync skip unsent or no-event work orders
  }
  const cols = new Set((await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', ['field_dispatch'])).map(r => r.c || r.COLUMN_NAME));
  const pick = list => list.find(c => cols.has(c)) || null;
  const c = Object.fromEntries(Object.entries(DISPATCH_COLS).map(([k, v]) => [k, pick(v)]));
  if (!c.start || !cols.has('workspace_id')) return { rows: [], present: true, skipped: 'unknown shape' };
  try {
    const crewJoin = c.crew && await hasTable('field_crews') ? `LEFT JOIN field_crews cr ON cr.id=d.${c.crew}` : '';
    const rows = await q(`SELECT d.id, d.${c.start} AS start, ${c.end ? `d.${c.end}` : 'NULL'} AS end, ${c.job ? `d.${c.job}` : 'NULL'} AS job_id, ${c.user ? `d.${c.user}` : 'NULL'} AS user_id,
        ${crewJoin ? 'cr.name' : 'NULL'} AS crew, ${c.title ? `d.${c.title}` : "''"} AS title${c.job ? ', j.job_code' : ''}
      FROM field_dispatch d ${crewJoin} ${c.job ? `LEFT JOIN field_jobs j ON j.id=d.${c.job}` : ''}
      WHERE d.workspace_id=?${cols.has('project_id') ? ' AND d.project_id=?' : ''} AND d.${c.start} >= ? AND d.${c.start} < ? ORDER BY d.${c.start} LIMIT 1000`,
    [scope.workspaceId, ...(cols.has('project_id') ? [scope.projectId] : []), new Date(fromMs), new Date(toMs)]);
    const shown = await team.filterByJob(scope, rows, 'job_id', { keepNull: true }); // BUG-002: assigned-only roles see dispatch on their jobs
    return { rows: shown.map(r => ({ ...r, start: r.start instanceof Date ? (/^\d{4}-\d{2}-\d{2}$/.test(fmtDate(r.start)) && r.start.getUTCHours() === 0 && r.start.getUTCMinutes() === 0 && c.start.endsWith('date') ? fmtDate(r.start) : r.start.toISOString()) : r.start })), present: true };
  } catch (e) { return { rows: [], present: true, skipped: e.code || e.message }; } // a peer's shape we did not expect never breaks the calendar
}
export async function loadColors(scope) {
  const rows = await q('SELECT kind, ref, color_key FROM crm_calendar_colors WHERE workspace_id=?', [scope.workspaceId]);
  return new Map(rows.map(r => [`${r.kind}:${r.ref}`, r.color_key]));
}
export async function setColor(scope, input) {
  const kind = ['user', 'crew'].includes(input.kind) ? input.kind : fail(400, 'Colour is for a user or a crew');
  const ref = String(input.ref ?? '').trim().slice(0, 120);
  if (!ref) fail(400, 'Choose who the colour is for');
  if (kind === 'user' && !await one('SELECT id FROM users WHERE id=? AND workspace_id=?', [idOf(ref, 'User'), scope.workspaceId])) fail(400, 'That user is not in this workspace');
  const key = COLOR_KEYS.includes(input.color_key) ? input.color_key : fail(400, `Colour must be one of ${COLOR_KEYS.join(', ')}`);
  await q('INSERT INTO crm_calendar_colors (workspace_id, kind, ref, color_key) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE color_key=VALUES(color_key)', [scope.workspaceId, kind, ref, key]);
  return { kind, ref, color_key: key };
}
// All events between two Eastern dates (to exclusive).
export async function loadEvents(scope, { from, to, showCompleted = true, includeMyReminders = false } = {}) {
  const fromMs = Date.parse(`${from}T00:00:00Z`) - 14 * 3600000; const toMs = Date.parse(`${to}T00:00:00Z`) + 14 * 3600000;
  const ws = scope.workspaceId; const pid = scope.projectId;
  const trash = await notTrashed('j');
  const onlyJobs = await team.jobFilterSql(scope, 'j.id'); const onlyTasks = await team.jobFilterSql(scope, 't.job_id', { nullable: true }); // BUG-002: assigned-only roles
  const [apptRows, tasks, jobs, dispatch, colors] = await Promise.all([
    q(`SELECT a.id, a.title, a.status, a.start_ms, a.end_ms, a.job_id, a.assigned_user_id, j.job_code, k.name AS calendar_name, k.owner_user_id, c.name AS contact_name FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id
      JOIN crm_contacts c ON c.id=a.contact_id LEFT JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.status<>'cancelled' AND a.start_ms>=? AND a.start_ms<? ORDER BY a.start_ms LIMIT 2000`, [ws, pid, fromMs, toMs]),
    q(`SELECT t.id, t.title, t.due_at, t.completed_at, t.assignee_id, t.job_id, c.name AS contact_name, j.job_code FROM crm_tasks t
      LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
      LEFT JOIN field_jobs j ON j.id=t.job_id AND j.workspace_id=t.workspace_id AND j.project_id=t.project_id
      WHERE t.workspace_id=? AND t.project_id=? AND t.due_at>=? AND t.due_at<?${onlyTasks.sql}
        AND (t.job_id IS NULL OR (j.id IS NOT NULL AND j.deleted_at IS NULL))
        AND (c.id IS NOT NULL OR (t.contact_id IS NULL AND t.assignee_id=?))
      ORDER BY t.due_at,t.id LIMIT 2000`, [ws, pid, new Date(fromMs), new Date(toMs), ...onlyTasks.args, includeMyReminders ? scope.userId ?? null : null]),
    q(`SELECT j.id, j.job_code, j.crew, j.address, ${DATE_FIELDS.map(d => `j.${d}`).join(', ')}, c.name AS customer_name FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
      WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${trash} AND (${DATE_FIELDS.map(d => `j.${d} BETWEEN ? AND ?`).join(' OR ')})${onlyJobs.sql} LIMIT 2000`, [ws, pid, ...DATE_FIELDS.flatMap(() => [from, addDays(to, -1)]), ...onlyJobs.args]),
    loadDispatch(scope, fromMs, toMs),
    loadColors(scope),
  ]);
  // Field quick wins (150): an assigned-only role sees a job's appointments only on its own jobs; appointments with no
  // job stay as before. The ICS feed reads these same events as the feed's creator.
  const appointments = await team.filterByJob(scope, apptRows, 'job_id', { keepNull: true });
  const visits = await (await import('./plans.js')).visitsForCalendar(scope, fromMs, toMs); // r13-field (dynamic: plans.js -> work-orders.js -> calendar.js)
  // #83 round 5: read as the viewer (or the feed's creator). A task on a job is job data (jobs.view), and a task or
  // appointment (or dispatch / work-order) title may quote an amount, masked without money.view. Covers the page, its JSON and the ICS SUMMARY.
  const perms = scope.userId ? await team.permissionsFor(scope).catch(() => new Set()) : new Set(['jobs.view', 'money.view']);
  let shownTasks = perms.has('jobs.view') ? tasks : tasks.filter(t => t.job_id == null);
  if (!perms.has('money.view')) {
    shownTasks = shownTasks.map(t => ({ ...t, title: team.maskMoneyText(t.title) }));
    for (const a of appointments) a.title = team.maskMoneyText(a.title);
    for (const v of visits) v.plan_name = team.maskMoneyText(v.plan_name); // r13-field
    for (const x of dispatch.rows) x.title = team.maskMoneyText(x.title); // review 10/12: a work-order title, as /field/dispatch masks it
  }
  const typed = ce.eventsFromRows(await ce.loadEventRows(scope, { from, to }), { from, to, projectId: pid }); // lane L4
  if (!perms.has('money.view')) for (const e of typed) e.title = team.maskMoneyText(e.title);
  const events = mergeEvents({ appointments, tasks: shownTasks, jobs, dispatch: dispatch.rows, visits, events: typed }, { from, to, colors, projectId: pid, showCompleted });
  return { events, dispatch: { present: dispatch.present, skipped: dispatch.skipped || null, count: dispatch.rows.length, ...(dispatch.source ? { source: dispatch.source } : {}) } };
}

// ---------- ICS feed ----------
export function icsEscape(s) { return String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
// RFC 5545: lines over 75 octets are folded with CRLF + one space, never inside a UTF-8 character.
export function icsFold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = []; let cur = ''; let len = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (len + n > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; len = 0; }
    cur += ch; len += n;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}
const icsStamp = d => new Date(d).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsDate = d => d.replace(/-/g, '');
export function buildIcs(events, { name = 'RankHub Jobs', host = 'rankhub', now = new Date() } = {}) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//RankHub//Jobs calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${icsEscape(name)}`, `X-WR-TIMEZONE:${BUSINESS_TZ}`];
  for (const e of events) {
    lines.push('BEGIN:VEVENT', `UID:${e.kind}-${String(e.id).replace(/[^A-Za-z0-9_-]/g, '-')}@${host}`, `DTSTAMP:${icsStamp(now)}`);
    if (e.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${icsDate(e.date)}`, `DTEND;VALUE=DATE:${icsDate(e.end && /^\d{4}-\d{2}-\d{2}$/.test(e.end) && e.end > e.date ? addDays(e.end, 1) : addDays(e.date, 1))}`);
    } else {
      const start = new Date(e.start);
      const end = e.end ? new Date(e.end) : new Date(start.getTime() + 30 * 60000);
      lines.push(`DTSTART:${icsStamp(start)}`, `DTEND:${icsStamp(end > start ? end : new Date(start.getTime() + 30 * 60000))}`);
    }
    lines.push(`SUMMARY:${icsEscape(e.title)}`);
    if (e.sub) lines.push(`DESCRIPTION:${icsEscape(`${KIND_LABELS[e.kind]}: ${e.sub}`)}`);
    lines.push(`CATEGORIES:${icsEscape(KIND_LABELS[e.kind])}`);
    if (e.done) lines.push('STATUS:CONFIRMED');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
}
export async function listIcsTokens(scope) {
  return q('SELECT id, token, label, last_used_at, revoked_at, created_at FROM crm_ics_tokens WHERE workspace_id=? AND project_id=? AND user_id=? ORDER BY id DESC LIMIT 20', [scope.workspaceId, scope.projectId, scope.userId]);
}
export async function createIcsToken(scope, input = {}) {
  const live = await one('SELECT COUNT(*) AS n FROM crm_ics_tokens WHERE workspace_id=? AND user_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.userId]);
  if (Number(live.n) >= 10) fail(409, 'Revoke an old feed link first (up to 10 per person)');
  const token = crypto.randomBytes(16).toString('hex');
  const label = String(input.label || '').trim().slice(0, 80);
  const r = await q('INSERT INTO crm_ics_tokens (workspace_id, project_id, user_id, token, label) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, token, label]);
  await activity({ run: q }, scope, 'ics.created', r.insertId, label || 'calendar feed');
  return { id: r.insertId, token, path: `/ics/${token}.ics` };
}
export async function revokeIcsToken(scope, input) {
  const r = await q('UPDATE crm_ics_tokens SET revoked_at=NOW() WHERE id=? AND workspace_id=? AND user_id=? AND revoked_at IS NULL', [idOf(input.token_id, 'Feed'), scope.workspaceId, scope.userId]);
  if (!r.affectedRows) fail(404, 'Feed link not found');
  await activity({ run: q }, scope, 'ics.revoked', Number(input.token_id), 'calendar feed');
  return { id: Number(input.token_id) };
}
// Public: /ics/<token>.ics. 30 days back, 180 ahead, the whole project's calendar (what the owner sees on the page).
export async function feedForToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  const t = await one('SELECT t.*, p.name AS project_name FROM crm_ics_tokens t JOIN projects p ON p.id=t.project_id WHERE t.token=? AND t.revoked_at IS NULL', [token]);
  if (!t) return null;
  const scope = { workspaceId: t.workspace_id, projectId: t.project_id, userId: t.user_id };
  // The feed is read as its creator: a deleted or deactivated creator, or one whose role lost jobs.view, gets a 404
  // (team.permissionsFor returns nothing for a missing or deactivated user).
  if (!(await team.can(scope, 'jobs.view'))) return null;
  await q('UPDATE crm_ics_tokens SET last_used_at=NOW() WHERE id=?', [t.id]);
  const today = businessDay().date;
  const { events } = await loadEvents(scope, { from: addDays(today, -30), to: addDays(today, 181) });
  return buildIcs(events, { name: `${t.project_name} jobs` });
}

// ---------- customer appointment reminders (drafts only) ----------
export const APPT_REMINDER_JOB = 'crm_appointment_reminders';
const APPT_JOB_KEY = 'crm-appointment-reminders';
const fmtWhen = ms => new Intl.DateTimeFormat('en-US', { timeZone: BUSINESS_TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(Number(ms)));
export function reminderText(a) {
  return `Hi ${String(a.contact_name || '').split(/\s+/)[0] || 'there'}, this is a reminder of your appointment${a.title ? ` (${a.title})` : ''} on ${fmtWhen(a.start_ms)}. Reply here if you need to change the time.`;
}
// Every confirmed appointment that starts in the next 24 hours and has no reminder yet gets one email draft in the
// contact's conversation (the existing messaging draft path). A contact without an email gets no draft.
export async function runAppointmentReminders({ now = new Date(), log = () => {} } = {}) {
  const out = { checked: 0, drafted: 0, no_email: 0, errors: 0 };
  const nowMs = now.getTime();
  const rows = await q(`SELECT a.*, c.name AS contact_name, c.email AS contact_email FROM crm_appointments a JOIN crm_contacts c ON c.id=a.contact_id
    WHERE a.status='confirmed' AND a.reminder_draft_id IS NULL AND a.start_ms>? AND a.start_ms<=? ORDER BY a.start_ms LIMIT 500`, [nowMs, nowMs + 24 * 3600000]);
  for (const a of rows) {
    out.checked++;
    const scope = { workspaceId: a.workspace_id, projectId: a.project_id, userId: null };
    if (!a.contact_email) { out.no_email++; await q('UPDATE crm_appointments SET reminder_draft_id=0 WHERE id=? AND reminder_draft_id IS NULL', [a.id]); continue; }
    try {
      const claim = await q('UPDATE crm_appointments SET reminder_draft_id=0 WHERE id=? AND reminder_draft_id IS NULL', [a.id]); // 0 = in progress / none
      if (!claim.affectedRows) continue;
      const conv = await openConversation(scope, { contact_id: a.contact_id, channel: 'email' });
      const d = await saveDraft(scope, { conversation_id: conv.id, subject: 'Appointment reminder', body: reminderText(a) });
      await q('UPDATE crm_appointments SET reminder_draft_id=? WHERE id=?', [d.id, a.id]);
      out.drafted++;
    } catch (e) { out.errors++; await q('UPDATE crm_appointments SET reminder_draft_id=NULL WHERE id=? AND reminder_draft_id=0', [a.id]).catch(() => {}); log('error', `appointment reminder ${a.id}: ${e.message}`); }
  }
  return out;
}
export async function ensureAppointmentReminderJob() {
  try { return await enqueue(APPT_REMINDER_JOB, { key: APPT_JOB_KEY }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
registerJob(APPT_REMINDER_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runAppointmentReminders({ log });
  const live = await one("SELECT COUNT(*) AS n FROM crm_appointments WHERE status='confirmed' AND reminder_draft_id IS NULL AND start_ms>?", [Date.now()]);
  if (!Number(live?.n)) return { done: true, result: { ...result, ended: 'no upcoming appointments' } };
  return { done: false, next: new Date(Date.now() + 15 * 60000), payload: { ...job.payload, last: result } };
});

// ---------- map ----------
// Jobs with a geo point, and the rest grouped by city (parsed from the address's ", City, ST" tail when present).
// One parser for every page (src/field/address.js, live check 10/12). An address with no comma is matched against
// the cities this project's other addresses already name.
export { cityOf };
export async function mapJobs(scope, { status = '' } = {}) {
  const trash = await notTrashed('j');
  const only = await team.jobFilterSql(scope, 'j.id'); // BUG-002
  const rows = await q(`SELECT j.id, j.job_code, j.status, j.type, j.address, j.lat, j.lng, j.crew, c.name AS customer_name, c.city AS contact_city FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL${trash}${status ? ' AND j.status=?' : ''}${only.sql} ORDER BY j.job_code LIMIT 2000`, [scope.workspaceId, scope.projectId, ...(status ? [status] : []), ...only.args]);
  const pins = []; const groups = new Map(); let needsGeocode = 0;
  const parsed = rows.map(r => cityOf(r.address));
  const known = [...new Set([...parsed, ...rows.map(r => r.contact_city || '')].filter(Boolean))];
  for (const [i, r] of rows.entries()) {
    const has = r.lat != null && r.lng != null;
    if (has) pins.push({ ...r, lat: Number(r.lat), lng: Number(r.lng) }); else needsGeocode++;
    const city = parsed[i] || cityByKnown(r.address, known) || r.contact_city || '(no city)';
    if (!groups.has(city)) groups.set(city, []);
    groups.get(city).push({ ...r, geocoded: has });
  }
  const byCity = [...groups.entries()].map(([city, jobs]) => ({ city, jobs, count: jobs.length })).sort((a, b) => b.count - a.count || a.city.localeCompare(b.city));
  return { total: rows.length, pins, by_city: byCity, needs_geocode: needsGeocode };
}
