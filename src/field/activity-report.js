// src/field/activity-report.js — round 13, track 4: the Team activity report (JobNimbus #61, GHL #83 agent
// performance) and the Appointment report (GHL #82) on /field/activity. Read-only; $0; own tables only.
//
// Team activity, per login over a date range (Eastern days, default the last 30):
//   jobs touched   distinct jobs the login created or changed (crm_activity field.job.created / field.job.updated)
//   jobs created   of those, the ones they created
//   photos         photos they took (field_photos.created_by, not trashed)
//   notes          CRM notes they wrote (crm_notes.actor_id on this project's contacts). Job Log notes carry no author,
//                  so they cannot be counted per person (said on the page).
//   tasks done     tasks assigned to them and completed in the range (crm_tasks.completed_at)
//   time           stopped time entries of their worker rows (field_workers.user_id), minutes; labor cost = minutes x
//                  the worker's current rate (money: only with money.view)
//   appointments   appointments on calendars they own: held (showed) and no-show
//   commissions    commission computed for their worker rows in the range (money). The log-privacy rule applies: the
//                  amount shows only to owner/admin and money.edit (every row), or to the rep themself (their own row).
// An assigned-only login counts only jobs, photos, tasks and time on the jobs it may see (job-access.js).
//
// Appointment report: every appointment that starts in the range (cancelled included), by calendar owner: total,
// held, no-show, still booked, cancelled and the show rate (held / (held + no-show)), plus the list. Titles and notes
// are masked for a role without money.view (team.maskMoneyText).
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { dateOf, fromBusinessTime, businessDay } from './store.js';
import { jobFilterSql, photoFilterSql } from './job-access.js';
import { seesAllCommissionLines } from './log-privacy.js';
import * as team from './team.js';

export const MAX_DAYS = 366;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
export function rangeOf(input = {}) {
  const today = businessDay().date;
  const to = dateOf(input.to, 'To') || today;
  const from = dateOf(input.from, 'From') || addDays(to, -29);
  if (to < from) fail(400, 'To must be on or after From');
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_DAYS) fail(400, `A report covers at most ${MAX_DAYS} days`);
  return { from, to, days, start: fromBusinessTime(from, '00:00'), end: fromBusinessTime(addDays(to, 1), '00:00') };
}

export const ACTIVITY_COLUMNS = [
  { key: 'name', label: 'Teammate' }, { key: 'jobs_touched', label: 'Jobs touched' }, { key: 'jobs_created', label: 'Jobs created' }, { key: 'photos', label: 'Photos' },
  { key: 'notes', label: 'Notes' }, { key: 'tasks_done', label: 'Tasks done' }, { key: 'hours', label: 'Hours' }, { key: 'labor_cost', label: 'Labor cost' },
  { key: 'appointments_held', label: 'Appointments held' }, { key: 'no_shows', label: 'No-shows' }, { key: 'commission', label: 'Commission' },
];
export const APPOINTMENT_SUMMARY_COLUMNS = [
  { key: 'owner', label: 'Calendar owner' }, { key: 'total', label: 'Appointments' }, { key: 'held', label: 'Held' }, { key: 'no_show', label: 'No-show' },
  { key: 'booked', label: 'Still booked' }, { key: 'cancelled', label: 'Cancelled' }, { key: 'show_rate', label: 'Show rate' },
];
export const APPOINTMENT_LIST_COLUMNS = [
  { key: 'date', label: 'Date (ET)' }, { key: 'time', label: 'Time (ET)' }, { key: 'calendar', label: 'Calendar' }, { key: 'owner', label: 'Owner' },
  { key: 'title', label: 'Title' }, { key: 'contact', label: 'Contact' }, { key: 'status', label: 'Status' },
];
const STATUS_LABEL = { confirmed: 'Booked', showed: 'Held', noshow: 'No-show', cancelled: 'Cancelled' };
const fmtMoney = c => (c == null ? '' : `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const hoursOf = m => Math.round((Number(m || 0) / 60) * 100) / 100;

export async function teamActivity(scope, input = {}) {
  const r = rangeOf(input);
  const ws = scope.workspaceId; const pid = scope.projectId;
  const [moneyView, seesAll] = await Promise.all([team.can(scope, 'money.view'), seesAllCommissionLines(scope)]);
  const onlyJobs = await jobFilterSql(scope, 'a.entity_id');
  const onlyTaskJobs = await jobFilterSql(scope, 't.job_id', { nullable: true });
  const onlyTimeJobs = await jobFilterSql(scope, 'e.job_id');
  const onlyPhotos = await photoFilterSql(scope, 'p');
  const [members, touched, photos, notes, tasks, time, appts, comms] = await Promise.all([
    team.listMembers(scope).catch(() => []),
    q(`SELECT a.actor_id AS user_id, COUNT(DISTINCT a.entity_id) AS touched, COUNT(DISTINCT CASE WHEN a.action='field.job.created' THEN a.entity_id END) AS created
       FROM crm_activity a WHERE a.workspace_id=? AND a.project_id=? AND a.actor_id IS NOT NULL AND a.action IN ('field.job.created','field.job.updated') AND a.created_at>=? AND a.created_at<?${onlyJobs.sql} GROUP BY a.actor_id`, [ws, pid, r.start, r.end, ...onlyJobs.args]),
    q(`SELECT p.created_by AS user_id, COUNT(*) AS n FROM field_photos p WHERE p.workspace_id=? AND p.project_id=? AND p.created_by IS NOT NULL AND p.deleted_at IS NULL AND p.created_at>=? AND p.created_at<?${onlyPhotos.sql} GROUP BY p.created_by`, [ws, pid, r.start, r.end, ...onlyPhotos.args]),
    q(`SELECT n.actor_id AS user_id, COUNT(*) AS n FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id WHERE n.workspace_id=? AND c.project_id=? AND n.actor_id IS NOT NULL AND n.created_at>=? AND n.created_at<? GROUP BY n.actor_id`, [ws, pid, r.start, r.end]),
    q(`SELECT t.assignee_id AS user_id, COUNT(*) AS n FROM crm_tasks t WHERE t.workspace_id=? AND t.project_id=? AND t.assignee_id IS NOT NULL AND t.completed_at>=? AND t.completed_at<?${onlyTaskJobs.sql} GROUP BY t.assignee_id`, [ws, pid, r.start, r.end, ...onlyTaskJobs.args]),
    q(`SELECT w.user_id, SUM(e.minutes) AS minutes, SUM(CASE WHEN w.hourly_rate_cents IS NULL THEN 0 ELSE ROUND(e.minutes * w.hourly_rate_cents / 60) END) AS cost_cents
       FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.workspace_id=? AND e.project_id=? AND w.user_id IS NOT NULL AND e.minutes IS NOT NULL AND e.started_at>=? AND e.started_at<?${onlyTimeJobs.sql} GROUP BY w.user_id`, [ws, pid, r.start, r.end, ...onlyTimeJobs.args]),
    q(`SELECT k.owner_user_id AS user_id, SUM(a.status='showed') AS held, SUM(a.status='noshow') AS no_show FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id
       WHERE a.workspace_id=? AND a.project_id=? AND k.owner_user_id IS NOT NULL AND a.start_ms>=? AND a.start_ms<? GROUP BY k.owner_user_id`, [ws, pid, r.start.getTime(), r.end.getTime()]),
    q(`SELECT w.user_id, SUM(m.computed_cents) AS cents FROM field_commissions m JOIN field_workers w ON w.id=m.worker_id WHERE m.workspace_id=? AND m.project_id=? AND w.user_id IS NOT NULL AND m.created_at>=? AND m.created_at<? GROUP BY w.user_id`, [ws, pid, r.start, r.end]),
  ]);
  const by = rows => new Map(rows.map(x => [Number(x.user_id), x]));
  const T = by(touched); const P = by(photos); const N = by(notes); const K = by(tasks); const W = by(time); const A = by(appts); const C = by(comms);
  const ids = new Set([...members.map(m => Number(m.id ?? m.user_id)), ...[T, P, N, K, W, A, C].flatMap(m => [...m.keys()])]);
  const nameOf = new Map(members.map(m => [Number(m.id ?? m.user_id), m.name || m.email || `User ${m.id ?? m.user_id}`]));
  const rows = [...ids].filter(id => Number.isSafeInteger(id) && id > 0).map(id => {
    const minutes = Number(W.get(id)?.minutes || 0);
    const commCents = C.has(id) ? Number(C.get(id).cents) : null;
    const commVisible = moneyView && (seesAll || id === Number(scope.userId));
    return {
      user_id: id, name: nameOf.get(id) || `User ${id}`,
      jobs_touched: Number(T.get(id)?.touched || 0), jobs_created: Number(T.get(id)?.created || 0), photos: Number(P.get(id)?.n || 0), notes: Number(N.get(id)?.n || 0),
      tasks_done: Number(K.get(id)?.n || 0), minutes, hours: hoursOf(minutes),
      labor_cost_cents: moneyView ? Number(W.get(id)?.cost_cents || 0) : null, labor_cost: moneyView ? fmtMoney(Number(W.get(id)?.cost_cents || 0)) : '',
      appointments_held: Number(A.get(id)?.held || 0), no_shows: Number(A.get(id)?.no_show || 0),
      commission_cents: commVisible ? commCents : null, commission: commVisible ? fmtMoney(commCents ?? 0) : (moneyView && commCents != null ? 'hidden' : ''),
    };
  }).filter(x => input.user ? x.user_id === Number(input.user) : true)
    .sort((a, b) => (b.jobs_touched + b.photos + b.tasks_done + b.notes) - (a.jobs_touched + a.photos + a.tasks_done + a.notes) || a.name.localeCompare(b.name));
  const sum = k => rows.reduce((s, x) => s + Number(x[k] || 0), 0);
  return {
    range: { from: r.from, to: r.to, days: r.days }, rows, money_view: moneyView, sees_all_commissions: seesAll,
    totals: { jobs_touched: sum('jobs_touched'), photos: sum('photos'), notes: sum('notes'), tasks_done: sum('tasks_done'), hours: hoursOf(sum('minutes')), appointments_held: sum('appointments_held'), no_shows: sum('no_shows'), labor_cost_cents: moneyView ? sum('labor_cost_cents') : null },
  };
}

export async function appointmentReport(scope, input = {}) {
  const r = rangeOf(input);
  const moneyView = await team.can(scope, 'money.view');
  const rows = await q(`SELECT a.id, a.title, a.status, a.start_ms, a.end_ms, k.name AS calendar_name, k.owner_user_id, u.name AS owner_name, u.email AS owner_email, c.name AS contact_name
    FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id LEFT JOIN users u ON u.id=k.owner_user_id LEFT JOIN crm_contacts c ON c.id=a.contact_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.start_ms>=? AND a.start_ms<?${input.owner ? ' AND k.owner_user_id=?' : ''} ORDER BY a.start_ms LIMIT 5000`,
  [scope.workspaceId, scope.projectId, r.start.getTime(), r.end.getTime(), ...(input.owner ? [Number(input.owner) || 0] : [])]);
  const et = ms => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(Number(ms))).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
  const list = rows.map(a => {
    const w = et(a.start_ms);
    return { id: Number(a.id), date: w.date, time: w.time, calendar: a.calendar_name, owner_user_id: a.owner_user_id == null ? null : Number(a.owner_user_id), owner: a.owner_name || a.owner_email || '(no owner)',
      title: moneyView ? (a.title || '') : team.maskMoneyText(a.title || ''), contact: a.contact_name || '', status: STATUS_LABEL[a.status] || a.status, status_key: a.status };
  });
  const groups = new Map();
  for (const a of list) {
    const k = a.owner_user_id ?? 0;
    if (!groups.has(k)) groups.set(k, { owner_user_id: a.owner_user_id, owner: a.owner, total: 0, held: 0, no_show: 0, booked: 0, cancelled: 0 });
    const g = groups.get(k);
    g.total++;
    if (a.status_key === 'showed') g.held++; else if (a.status_key === 'noshow') g.no_show++; else if (a.status_key === 'cancelled') g.cancelled++; else g.booked++;
  }
  const rate = (h, n) => (h + n ? `${Math.round((h / (h + n)) * 100)}%` : '');
  const summary = [...groups.values()].map(g => ({ ...g, show_rate: rate(g.held, g.no_show) })).sort((a, b) => b.total - a.total || a.owner.localeCompare(b.owner));
  const t = summary.reduce((s, g) => ({ total: s.total + g.total, held: s.held + g.held, no_show: s.no_show + g.no_show, booked: s.booked + g.booked, cancelled: s.cancelled + g.cancelled }), { total: 0, held: 0, no_show: 0, booked: 0, cancelled: 0 });
  return { range: { from: r.from, to: r.to, days: r.days }, summary, list, totals: { ...t, show_rate: rate(t.held, t.no_show) } };
}
