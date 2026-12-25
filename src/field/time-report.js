// src/field/time-report.js
// Time extras (migration 097): the Time report (hours and labor cost by worker, by job and by week over a date
// range, with CSV) and Time reminders (clock out, forgot to clock in, submit the week). A reminder fires once per
// scheduled day on the jobs worker and writes a field_notices row the crew sees in the app. Nothing here sends an
// email or a text: sending is disabled by design, there is no sender to configure.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as store from './store.js';
import { jobFilterSql } from './job-access.js'; // r11: assigned-only roles

const TIME_KIND = 'time';
export const REMINDER_KINDS = ['clock_out', 'forgot_clock_in', 'weekly_submit'];
export const REMINDER_LABELS = { clock_out: 'Clock out', forgot_clock_in: 'Forgot to clock in', weekly_submit: 'Submit the week' };
export const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
// Stored form of `days` (VARCHAR(20)): two-letter codes, 'mo,tu,we,th,fr,sa,su' is exactly 20 characters. The API and
// the page speak the three-letter names.
const DAY_CODES = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];
const codeOfDay = d => DAY_CODES[DAYS.indexOf(d)];
const dayOfCode = c => DAYS[DAY_CODES.indexOf(c)];
const storedDays = v => String(v || '').split(',').filter(Boolean).map(c => dayOfCode(c) || c).filter(d => DAYS.includes(d));
export const MAX_REPORT_DAYS = 366;
export const REMINDER_JOB = 'field_time_reminders';
export const REMINDER_JOB_KEY = 'field-time-reminders';
export const REMINDER_INTERVAL_MINUTES = 15;

// ---- Time report ----
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// Default range: this week and the three before it (Mon to Sun, Eastern).
export function reportRange(input = {}) {
  const thisWeek = store.weekOf();
  const from = store.dateOf(input.from, 'From') || addDays(thisWeek.start, -21);
  const to = store.dateOf(input.to, 'To') || thisWeek.end;
  if (to < from) fail(400, 'To must be on or after From');
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000) + 1;
  if (days > MAX_REPORT_DAYS) fail(400, `A report covers at most ${MAX_REPORT_DAYS} days`);
  return { from, to, days, start: store.fromBusinessTime(from, '00:00'), end: store.fromBusinessTime(addDays(to, 1), '00:00') };
}
function bucket(map, key, init) { if (!map.has(key)) map.set(key, { ...init, minutes: 0, cost_cents: 0, unrated_minutes: 0, entries: 0 }); return map.get(key); }
function addTo(b, e) {
  b.minutes += e.minutes; b.entries++;
  if (e.cost_cents == null) b.unrated_minutes += e.minutes; else b.cost_cents += e.cost_cents;
}
const finish = b => ({ ...b, hours_label: store.hoursLabel(b.minutes), hours: Math.round(b.minutes / 60 * 100) / 100 });
// Stopped entries whose Eastern start falls in the range; running timers are not labor yet and are left out.
export async function timeReport(scope, input = {}) {
  const range = reportRange(input);
  let where = 'e.workspace_id=? AND e.project_id=? AND e.ended_at IS NOT NULL AND e.started_at >= ? AND e.started_at < ?';
  const args = [scope.workspaceId, scope.projectId, range.start, range.end];
  if (input.worker_id) { where += ' AND e.worker_id=?'; args.push(idOf(input.worker_id, 'Worker')); }
  if (input.job_id) { where += ' AND e.job_id=?'; args.push(idOf(input.job_id, 'Job')); }
  const only = await jobFilterSql(scope, 'e.job_id'); where += only.sql; args.push(...only.args); // r11: assigned-only roles
  const rows = await q(`SELECT e.*, w.name AS worker_name, w.hourly_rate_cents, j.job_code, j.status AS job_status
    FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id JOIN field_jobs j ON j.id=e.job_id WHERE ${where} ORDER BY e.started_at, e.id LIMIT 20000`, args);
  const byWorker = new Map(); const byJob = new Map(); const byWeek = new Map(); const total = bucket(new Map(), 't', {});
  for (const r of rows) {
    const minutes = Number(r.minutes || 0); const rate = r.hourly_rate_cents == null ? null : Number(r.hourly_rate_cents);
    const e = { minutes, cost_cents: store.laborCostCents(minutes, rate), date: store.businessDay(new Date(r.started_at)).date };
    const w = bucket(byWorker, r.worker_id, { worker_id: r.worker_id, worker_name: r.worker_name, hourly_rate_cents: rate, jobs: new Set() }); w.jobs.add(r.job_code); addTo(w, e);
    const j = bucket(byJob, r.job_id, { job_id: r.job_id, job_code: r.job_code, job_status: r.job_status, workers: new Set() }); j.workers.add(r.worker_name); addTo(j, e);
    const wk = store.weekOf(e.date);
    const k = bucket(byWeek, wk.start, { week_start: wk.start, week_end: wk.end, workers: new Set(), jobs: new Set() }); k.workers.add(r.worker_name); k.jobs.add(r.job_code); addTo(k, e);
    addTo(total, e);
  }
  const by_worker = [...byWorker.values()].sort((a, b) => a.worker_name.localeCompare(b.worker_name, 'en') || a.worker_id - b.worker_id).map(w => finish({ ...w, jobs: [...w.jobs].sort(), cost_cents: w.hourly_rate_cents == null ? null : w.cost_cents }));
  const by_job = [...byJob.values()].sort((a, b) => b.minutes - a.minutes || a.job_id - b.job_id).map(j => finish({ ...j, workers: [...j.workers].sort() }));
  const by_week = [...byWeek.values()].sort((a, b) => a.week_start.localeCompare(b.week_start)).map(k => finish({ ...k, workers: k.workers.size, jobs: k.jobs.size }));
  const totals = finish({ ...total, workers: by_worker.length, jobs: by_job.length, weeks: by_week.length });
  return { range: { from: range.from, to: range.to, days: range.days }, by_worker, by_job, by_week, totals };
}
const usd = c => (c == null ? '' : (Number(c) / 100).toFixed(2));
export const REPORT_WORKER_COLUMNS = [
  { key: 'worker_name', label: 'Worker' }, { key: 'hours', label: 'Hours' }, { key: 'minutes', label: 'Minutes' }, { key: 'rate', label: 'Rate ($/h)' },
  { key: 'cost', label: 'Labor cost ($)' }, { key: 'unrated_minutes', label: 'Minutes without a rate' }, { key: 'entries', label: 'Entries' }, { key: 'jobs', label: 'Jobs' },
];
export const REPORT_JOB_COLUMNS = [
  { key: 'job_code', label: 'Job ID' }, { key: 'job_status', label: 'Status' }, { key: 'hours', label: 'Hours' }, { key: 'minutes', label: 'Minutes' },
  { key: 'cost', label: 'Labor cost ($)' }, { key: 'unrated_minutes', label: 'Minutes without a rate' }, { key: 'entries', label: 'Entries' }, { key: 'workers', label: 'Workers' },
];
export const REPORT_WEEK_COLUMNS = [
  { key: 'week_start', label: 'Week of' }, { key: 'week_end', label: 'To' }, { key: 'hours', label: 'Hours' }, { key: 'minutes', label: 'Minutes' },
  { key: 'cost', label: 'Labor cost ($)' }, { key: 'unrated_minutes', label: 'Minutes without a rate' }, { key: 'entries', label: 'Entries' }, { key: 'workers', label: 'Workers' }, { key: 'jobs', label: 'Jobs' },
];
export function reportCsvRows(rows) {
  return rows.map(r => ({
    ...r, rate: usd(r.hourly_rate_cents), cost: usd(r.cost_cents),
    jobs: Array.isArray(r.jobs) ? r.jobs.join(' ') : r.jobs, workers: Array.isArray(r.workers) ? r.workers.join('; ') : r.workers,
  }));
}

// ---- Reminders ----
// Accepts 'mon,tue' / ['mon', 'tue'] / 'mo,tu'; returns the stored two-letter form.
function daysOf(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,;]+/)).map(x => String(x).trim().toLowerCase().slice(0, 2));
  const out = DAYS.filter(d => list.includes(d.slice(0, 2)));
  if (!out.length) fail(400, 'Pick at least one day');
  return out.map(codeOfDay).join(',');
}
function kindOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!REMINDER_KINDS.includes(s)) fail(400, `Reminder kind must be one of: ${REMINDER_KINDS.join(', ')}`);
  return s;
}
async function reminderWorker(db, scope, v) {
  if (v == null || String(v).trim() === '') return null;
  const w = await db.get('SELECT id, name FROM field_workers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, 'Worker'), scope.workspaceId, scope.projectId]);
  if (!w) fail(404, 'Worker not found');
  return w;
}
const timeStr = t => (t instanceof Date ? t.toISOString().slice(11, 16) : String(t || '').slice(0, 5));
function shapeReminder(r) {
  const list = storedDays(r.days);
  return { ...r, at_time: timeStr(r.at_time), enabled: Number(r.enabled), days: list.join(','), days_list: list, label: REMINDER_LABELS[r.kind] || r.kind, last_fired_et: r.last_fired_at ? store.businessTime(r.last_fired_at) : null };
}
function words(r) {
  return `${REMINDER_LABELS[r.kind]} at ${timeStr(r.at_time)} ET on ${storedDays(r.days).join(', ')}${r.worker_name ? ` for ${r.worker_name}` : ''}`;
}
export async function listReminders(scope) {
  const rows = await q(`SELECT r.*, w.name AS worker_name FROM field_time_reminders r LEFT JOIN field_workers w ON w.id=r.worker_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.enabled DESC, r.at_time, r.id LIMIT 200`, [scope.workspaceId, scope.projectId]);
  return rows.map(shapeReminder);
}
export async function createReminder(scope, input) {
  const kind = kindOf(input.kind);
  const at = store.clockOf(input.at_time, 'Time') ?? fail(400, 'Time is required');
  const days = daysOf(input.days ?? 'mon,tue,wed,thu,fri');
  return tx(async db => {
    const w = await reminderWorker(db, scope, input.worker_id);
    const r = await db.run('INSERT INTO field_time_reminders (workspace_id, project_id, worker_id, kind, at_time, days, enabled) VALUES (?,?,?,?,?,?,1)', [scope.workspaceId, scope.projectId, w?.id ?? null, kind, `${at}:00`, days]);
    const row = { kind, at_time: at, days, worker_name: w?.name };
    await activity(db, scope, 'field.time_reminder.created', r.insertId, words(row));
    await store.writeLog(db, scope, null, TIME_KIND, `Reminder added: ${words(row)} (in-app notice only; nothing is emailed or texted)`, {});
    db.after(() => ensureReminderJob());
    return { id: r.insertId, kind, at_time: at, days: storedDays(days).join(','), worker_id: w?.id ?? null, enabled: 1 };
  });
}
async function lockReminder(db, scope, id) {
  const row = await db.get('SELECT r.*, w.name AS worker_name FROM field_time_reminders r LEFT JOIN field_workers w ON w.id=r.worker_id WHERE r.id=? AND r.workspace_id=? AND r.project_id=? FOR UPDATE', [idOf(id, 'Reminder'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Reminder not found');
  return row;
}
// Edit time, days, worker or kind; enabled=1|0 pauses and resumes. Fields not sent are kept.
export async function updateReminder(scope, input) {
  return tx(async db => {
    const r = await lockReminder(db, scope, input.reminder_id);
    const kind = input.kind === undefined ? r.kind : kindOf(input.kind);
    const at = input.at_time === undefined ? timeStr(r.at_time) : (store.clockOf(input.at_time, 'Time') ?? fail(400, 'Time is required'));
    const days = input.days === undefined ? r.days : daysOf(input.days);
    const w = input.worker_id === undefined ? { id: r.worker_id, name: r.worker_name } : await reminderWorker(db, scope, input.worker_id);
    const enabled = input.enabled === undefined ? Number(r.enabled) : store.boolOf(input.enabled, 'Enabled');
    await db.run('UPDATE field_time_reminders SET kind=?, at_time=?, days=?, worker_id=?, enabled=? WHERE id=?', [kind, `${at}:00`, days, w?.id ?? null, enabled, r.id]);
    const row = { kind, at_time: at, days, worker_name: w?.name };
    await activity(db, scope, 'field.time_reminder.updated', r.id, words(row));
    await store.writeLog(db, scope, null, TIME_KIND, `Reminder ${enabled ? 'saved' : 'paused'}: ${words(row)}`, {});
    if (enabled) db.after(() => ensureReminderJob());
    return { id: r.id, kind, at_time: at, days: storedDays(days).join(','), worker_id: w?.id ?? null, enabled };
  });
}
export async function removeReminder(scope, input) {
  return tx(async db => {
    const r = await lockReminder(db, scope, input.reminder_id);
    await db.run('DELETE FROM field_time_reminders WHERE id=?', [r.id]);
    await activity(db, scope, 'field.time_reminder.removed', r.id, words(r));
    await store.writeLog(db, scope, null, TIME_KIND, `Reminder removed: ${words(r)}`, {});
    return { id: r.id };
  });
}

// ---- Notices (in-app only) ----
export async function listNotices(scope, { limit = 50, unread = false } = {}) {
  const rows = await q(`SELECT n.*, w.name AS worker_name, j.job_code FROM field_notices n LEFT JOIN field_workers w ON w.id=n.worker_id LEFT JOIN field_jobs j ON j.id=n.job_id
    WHERE n.workspace_id=? AND n.project_id=?${unread ? ' AND n.read_at IS NULL' : ''} ORDER BY n.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.max(1, Math.min(500, Number(limit) || 50))]);
  return rows.map(n => ({ ...n, created_et: store.businessTime(n.created_at), read: !!n.read_at }));
}
export async function markNoticesRead(scope, input = {}) {
  const r = input.notice_id
    ? await q('UPDATE field_notices SET read_at=NOW() WHERE id=? AND workspace_id=? AND project_id=? AND read_at IS NULL', [idOf(input.notice_id, 'Notice'), scope.workspaceId, scope.projectId])
    : await q('UPDATE field_notices SET read_at=NOW() WHERE workspace_id=? AND project_id=? AND read_at IS NULL', [scope.workspaceId, scope.projectId]);
  return { marked: Number(r.affectedRows || 0) };
}

// ---- Firing ----
// Due when today (Eastern) is one of the reminder's days, the Eastern clock has passed at_time, and it has not
// fired yet today. `now` is injectable for tests.
export function isDue(r, now = new Date()) {
  if (!Number(r.enabled)) return false;
  const p = store.etParts(now);
  const today = `${p.year}-${p.month}-${p.day}`;
  const dow = DAYS[(new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day))).getUTCDay() + 6) % 7];
  if (!storedDays(r.days).includes(dow)) return false;
  if (`${p.hour}:${p.minute}` < timeStr(r.at_time)) return false;
  if (r.last_fired_at && store.businessDay(new Date(r.last_fired_at)).date === today) return false;
  return true;
}
async function notice(db, r, { job_id = null, worker_id = null, text, href = '' }) {
  await db.run('INSERT INTO field_notices (workspace_id, project_id, job_id, worker_id, reminder_id, kind, text, href) VALUES (?,?,?,?,?,?,?,?)',
    [r.workspace_id, r.project_id, job_id, worker_id, r.id, r.kind, String(text).slice(0, 500), String(href).slice(0, 255)]);
  await store.writeLog(db, { workspaceId: r.workspace_id, projectId: r.project_id }, job_id, TIME_KIND, `Reminder: ${text}`, { source: 'app' });
}
async function fire(db, r, now) {
  const scope = { workspaceId: r.workspace_id, projectId: r.project_id };
  const made = [];
  if (r.kind === 'clock_out') {
    const running = await db.all(`SELECT e.id, e.job_id, e.worker_id, e.started_at, w.name AS worker_name, j.job_code FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id JOIN field_jobs j ON j.id=e.job_id
      WHERE e.workspace_id=? AND e.project_id=? AND e.ended_at IS NULL${r.worker_id ? ' AND e.worker_id=?' : ''}`, [scope.workspaceId, scope.projectId, ...(r.worker_id ? [r.worker_id] : [])]);
    for (const e of running) made.push({ job_id: e.job_id, worker_id: e.worker_id, text: `${e.worker_name} is still on the clock on ${e.job_code} (started ${store.businessTime(e.started_at)} ET). Stop the timer or fix the entry.`, href: `/field/job?project=${r.project_id}&job=${e.job_id}&tab=time` });
  } else if (r.kind === 'forgot_clock_in') {
    const day = store.businessDay(now).date;
    const from = store.fromBusinessTime(day, '00:00'); const to = store.fromBusinessTime(addDays(day, 1), '00:00');
    const workers = await db.all(`SELECT w.id, w.name FROM field_workers w WHERE w.workspace_id=? AND w.project_id=? AND w.active=1${r.worker_id ? ' AND w.id=?' : ''}
      AND NOT EXISTS (SELECT 1 FROM field_time_entries e WHERE e.worker_id=w.id AND e.started_at >= ? AND e.started_at < ?)`, [scope.workspaceId, scope.projectId, ...(r.worker_id ? [r.worker_id] : []), from, to]);
    for (const w of workers) made.push({ worker_id: w.id, text: `${w.name} has no time logged today (${day}). Start a timer or type the hours.`, href: `/field/timesheets?project=${r.project_id}` });
  } else if (r.kind === 'weekly_submit') {
    const wk = store.weekOf(store.businessDay(now).date);
    const t = await db.get(`SELECT COALESCE(SUM(minutes), 0) AS minutes, COUNT(DISTINCT worker_id) AS workers, SUM(ended_at IS NULL) AS running FROM field_time_entries
      WHERE workspace_id=? AND project_id=? AND started_at >= ? AND started_at < ?${r.worker_id ? ' AND worker_id=?' : ''}`, [scope.workspaceId, scope.projectId, wk.from, wk.to, ...(r.worker_id ? [r.worker_id] : [])]);
    made.push({ worker_id: r.worker_id ?? null, text: `Week of ${wk.start}: ${store.hoursLabel(t.minutes)} tracked by ${Number(t.workers)} worker${Number(t.workers) === 1 ? '' : 's'}${Number(t.running) ? `, ${Number(t.running)} timer${Number(t.running) === 1 ? '' : 's'} still running` : ''}. Review the timesheet and export it.`, href: `/field/timesheets?project=${r.project_id}&week=${wk.start}` });
  }
  for (const n of made) await notice(db, r, n);
  await db.run('UPDATE field_time_reminders SET last_fired_at=? WHERE id=?', [now, r.id]);
  return made.length;
}
// Every enabled reminder in every workspace, once each per scheduled day. Returns counts; never throws on one
// reminder's failure (it is logged and the rest still run).
export async function runTimeReminders({ now = new Date(), log = () => {} } = {}) {
  const out = { checked: 0, fired: 0, notices: 0, errors: 0 };
  const rows = await q('SELECT * FROM field_time_reminders WHERE enabled=1 ORDER BY id LIMIT 5000');
  for (const r of rows) {
    out.checked++;
    if (!isDue(r, now)) continue;
    try {
      const n = await tx(async db => {
        const locked = await db.get('SELECT * FROM field_time_reminders WHERE id=? FOR UPDATE', [r.id]);
        if (!locked || !isDue(locked, now)) return null; // another worker fired it first
        return fire(db, locked, now);
      });
      if (n == null) continue;
      out.fired++; out.notices += n;
    } catch (e) { out.errors++; log('error', `time reminder ${r.id}: ${e.message}`); }
  }
  return out;
}
// One long-lived job row runs the reminders every REMINDER_INTERVAL_MINUTES on the jobs worker. ensureReminderJob is
// idempotent (dedupe key); a reminder page write calls it so the series starts the moment one exists.
export async function ensureReminderJob() {
  try { return await enqueue(REMINDER_JOB, { key: REMINDER_JOB_KEY }, { workspaceId: null, dedupe: true }); }
  catch { return null; }
}
export function nextRun(now = new Date()) {
  const ms = REMINDER_INTERVAL_MINUTES * 60000;
  return new Date(Math.floor(now.getTime() / ms) * ms + ms);
}
registerJob(REMINDER_JOB, async (job, { log = () => {} } = {}) => {
  const result = await runTimeReminders({ log });
  const live = await one('SELECT COUNT(*) AS n FROM field_time_reminders WHERE enabled=1');
  // No enabled reminder left: the series ends here and restarts on the next reminder write.
  if (!Number(live?.n)) return { done: true, result: { ...result, ended: 'no enabled reminders' } };
  return { done: false, next: nextRun(), payload: { ...job.payload, last: result } };
});
