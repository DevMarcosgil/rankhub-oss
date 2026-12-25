// Time-based workflow triggers (JobNimbus batch 4, JN-172 / JN-099). Nothing in the app "happens" when an invoice
// passes its due date or a job sits in one status, so the worker's scheduler queues crm_time_triggers once an hour and
// it raises the event itself:
//
//   invoice_overdue    crm_documents kind invoice, issued or partly paid, due_date before today
//   task_due           crm_tasks past due_at and not completed
//   job_stale_status   field_jobs whose status_changed_at is older than the workflow's `days` filter
//   bill_due           field_ap bills (kind bill) unpaid, due_date before today, on a live job (Books PR 5)
//   lease_expiring     pm_leases active or with notice, end_on within the workflow's within_days (realty field RF5)
//   birthday_reminder / custom_date_reminder
//                      a contact date custom field (a birthday repeats every year; a custom date fires once, or yearly when the
//                      workflow says so) that falls N days before, on or after today (GHL-421 / GHL-426). One event per contact,
//                      field and occurrence; the workflow's field / when / offset_days filters pick the events it enrolls
//   stale_opportunities open deals with no stage change and no activity for at least the workflow's `days` (GHL-466)
//   proposal_stale     field_proposals still sent or viewed for the workflow's hours / days (Roofr lane J)
//   document_expiring  field_documents typed lease or renters_insurance with expires_on within the workflow's within_days,
//                      of a live lease: the lease points at it, or it sits on a job of the lease's unit and was uploaded
//                      during the tenancy (realty field RF6)
//   wo_sla_breached    field_work_orders whose SLA due instant (migration 593, stamped at creation from the
//                      pm_settings response targets) has passed and that are not done or canceled. The scan
//                      stamps sla_breached_at, so a work order raises this once; the payload is a draft-only
//                      reminder (send_mode 'draft_only') — a workflow may draft a follow-up, nothing sends.
//
// Each object fires at most once per Eastern day (crm_time_trigger_marks). The payload carries `days` (whole Eastern
// calendar days late or in status), which a workflow's `days` filter reads as "at least", and `object_key`, which
// dispatch uses as the enrollment key so one workflow enrolls one overdue invoice (or one stale stint) once.
// Only projects with a published workflow on the trigger are scanned. Nothing is sent from here.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { tx } from './store.js';
import { emitEvent } from './events.js';
import { businessDay, fmtDate } from '../field/store.js';
import { notTrashed } from '../field/boards.js';
import { runStatusWatch } from './status-watch.js';
import { CAL_TIME_TRIGGERS, maxHoursLeftOf, dueOccurrences, calPayload } from './calendar-event-triggers.js'; // RX-w5-10
import { eventsFromRows } from '../field/calendar-events.js';

export const TIME_JOB = 'crm_time_triggers';
export const TIME_TRIGGERS = ['invoice_overdue', 'task_due', 'job_stale_status', 'bill_due', 'lease_expiring', 'document_expiring', 'birthday_reminder', 'custom_date_reminder', 'stale_opportunities', 'proposal_stale', 'wo_sla_breached', ...CAL_TIME_TRIGGERS];
// lease_expiring and document_expiring look ahead, not back: a workflow's within_days (blank = the trigger's default
// below) bounds the scan. RF6 reuses RF5's 60 days.
export const LEASE_EXPIRING_DAYS = 60;
export const LOOKAHEAD = { lease_expiring: LEASE_EXPIRING_DAYS, document_expiring: LEASE_EXPIRING_DAYS };
export function maxWithinOf(definitions, fallback = LEASE_EXPIRING_DAYS) {
  let max = 0;
  for (const d of definitions) {
    let def = d;
    if (typeof d === 'string') { try { def = JSON.parse(d || '{}'); } catch { def = {}; } }
    const n = Number(def?.trigger?.filters?.within_days);
    max = Math.max(max, Number.isInteger(n) && n > 0 ? Math.min(n, 366) : fallback);
  }
  return max || fallback;
}
const BATCH = 500;
const HOURLY = new Set(['job_stale_status', 'proposal_stale']);

// ---------- date math (America/New_York) ----------
// Whole days from one 'YYYY-MM-DD' to another (negative when `to` is earlier).
export function daysBetween(from, to) {
  const a = Date.UTC(...String(from).slice(0, 10).split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
  const b = Date.UTC(...String(to).slice(0, 10).split('-').map((n, i) => Number(n) - (i === 1 ? 1 : 0)));
  return Math.round((b - a) / 86400000);
}
// The Eastern calendar day of an instant (a DATETIME read back as UTC, or now).
export const etDay = (at = new Date()) => businessDay(at instanceof Date ? at : new Date(at)).date;
// A DATE column (due_date) is a calendar day already: days overdue = Eastern today minus that day.
export const daysOverdue = (dueDate, now = new Date()) => daysBetween(fmtDate(dueDate), etDay(now));
// A DATETIME (due_at, status_changed_at): Eastern calendar days between its Eastern day and today. 0 on the same day.
export const daysSince = (at, now = new Date()) => (at ? daysBetween(etDay(at), etDay(now)) : null);

// ---------- scheduling ----------
const hourKey = (now = new Date()) => `tt:${now.toISOString().slice(0, 13)}`;
// Called from the worker's scheduler (every minute, under the scheduler lock): one job per UTC hour.
export async function enqueueTimeTriggers({ now = new Date() } = {}) {
  const key = hourKey(now);
  const dedupe = crypto.createHash('sha256').update(JSON.stringify([TIME_JOB, null, key])).digest('hex');
  if (await one('SELECT id FROM jobs WHERE dedupe_key=? LIMIT 1', [dedupe])) return null;
  return enqueue(TIME_JOB, { key }, { dedupe: true });
}

// The smallest `days` filter among a trigger's published workflows bounds the scan (0 when one has none).
export function minDaysOf(definitions) {
  let min = null;
  for (const d of definitions) {
    let def = d;
    if (typeof d === 'string') { try { def = JSON.parse(d || '{}'); } catch { def = {}; } }
    const n = Number(def?.trigger?.filters?.days);
    const v = Number.isInteger(n) && n > 0 ? n : 0;
    min = min == null ? v : Math.min(min, v);
  }
  return min ?? 0;
}

// Roofr lane J: job_stale_status and proposal_stale also read an `hours` filter. The scan bound is the smallest wait among
// a trigger's workflows in hours (a `days` filter counts 24 each; none = 0).
export function minHoursOf(definitions) {
  let min = null;
  for (const d of definitions) {
    let def = d;
    if (typeof d === 'string') { try { def = JSON.parse(d || '{}'); } catch { def = {}; } }
    const f = def?.trigger?.filters || {};
    const h = Number(f.hours); const dd = Number(f.days);
    const v = Number.isInteger(h) && h > 0 ? h : Number.isInteger(dd) && dd > 0 ? dd * 24 : 0;
    min = min == null ? v : Math.min(min, v);
  }
  return min ?? 0;
}
export const hoursSince = (at, now = new Date()) => (at ? Math.max(0, Math.floor((now.getTime() - new Date(at).getTime()) / 3600000)) : null);

// ---------- date reminders (birthday_reminder, custom_date_reminder) ----------
export const REMINDER_TRIGGERS = ['birthday_reminder', 'custom_date_reminder'];
export const REMINDER_WHEN = ['before', 'on', 'after'];
export const MAX_REMINDER_DAYS = 365;
// A birthday workflow with no field named reads a contact date field kept under one of these keys.
export const BIRTHDAY_KEYS = ['birthday', 'date_of_birth', 'dob', 'birth_date'];
// The trigger's filters in one canonical shape, so the saved workflow and the scan agree on what an event carries:
// field (a contact date custom field key, `custom.` prefix allowed; blank = the birthday keys), when, offset_days and,
// for custom_date_reminder, repeat ('once' or 'yearly'). Throws a plain message the caller turns into a 400.
export function normalizeReminderFilters(type, filters = {}) {
  const out = {};
  const field = String(filters.field ?? '').trim().toLowerCase().replace(/^custom\./, '');
  if (field) {
    if (!/^[a-z0-9_]{1,40}$/.test(field)) throw new Error('Field is the key of a contact date field (letters, digits and underscores)');
    out.field = field;
  }
  const when = String(filters.when ?? '').trim().toLowerCase() || 'on';
  if (!REMINDER_WHEN.includes(when)) throw new Error('When is before, on or after the date');
  const rawN = String(filters.offset_days ?? '').trim();
  if (rawN !== '' && !(/^\d+$/.test(rawN) && Number(rawN) <= MAX_REMINDER_DAYS)) throw new Error(`Days must be a whole number from 0 to ${MAX_REMINDER_DAYS}`);
  const n = rawN === '' ? 0 : Number(rawN);
  if (when !== 'on' && n === 0) throw new Error('Choose how many days before or after the date, or use "on" the date');
  out.when = when;
  out.offset_days = String(when === 'on' ? 0 : n);
  if (type === 'custom_date_reminder') {
    const repeat = String(filters.repeat ?? '').trim().toLowerCase() || 'once';
    if (!['once', 'yearly'].includes(repeat)) throw new Error('Repeat is once or yearly');
    out.repeat = repeat;
  }
  return out;
}
const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const comboHash = (c) => crypto.createHash('sha1').update(`${c.field}|${c.when}|${c.n}|${c.repeat}`).digest('hex').slice(0, 8);
// The distinct (field, when, days, repeat) readings across a trigger's published workflows in one project.
export function reminderCombos(type, definitions) {
  const seen = new Map();
  for (const d of definitions) {
    let def = d;
    if (typeof d === 'string') { try { def = JSON.parse(d || '{}'); } catch { def = {}; } }
    let f;
    try { f = normalizeReminderFilters(type, def?.trigger?.filters || {}); } catch { continue; }
    if (type === 'custom_date_reminder' && !f.field) continue; // no field, nothing to read
    const c = { field: f.field || '', when: f.when, n: Number(f.offset_days), repeat: type === 'birthday_reminder' ? 'yearly' : f.repeat };
    seen.set(`${c.field}|${c.when}|${c.n}|${c.repeat}`, c);
  }
  return [...seen.values()];
}
function addDaysYmd(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
// The stored date (or, for a yearly one, its anniversary) that is N days before / on / after today: "before" = the date is N days ahead.
export const reminderSourceDate = (today, when, n) => addDaysYmd(today, when === 'before' ? n : when === 'after' ? -n : 0);
async function reminderCandidates(type, scope, defs, today) {
  const out = [];
  for (const combo of reminderCombos(type, defs)) {
    const src = reminderSourceDate(today, combo.when, combo.n);
    const keys = combo.field ? [combo.field] : BIRTHDAY_KEYS;
    let cond; let args;
    if (combo.repeat === 'yearly') {
      // Same month and day in any earlier or the same year. A 29 February date lands on 28 February in a year with no 29th.
      const md = src.slice(5);
      const mds = md === '02-28' && !leap(Number(src.slice(0, 4))) ? ['02-28', '02-29'] : [md];
      cond = `SUBSTRING(v.value_text,6,5) IN (${mds.map(() => '?').join(',')}) AND SUBSTRING(v.value_text,1,4) <= ?`;
      args = [...mds, src.slice(0, 4)];
    } else { cond = 'v.value_text = ?'; args = [src]; }
    const rows = await q(`SELECT c.id, v.value_text, f.field_key FROM crm_custom_field_values v
      JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id AND f.project_id=v.project_id AND f.object_type='contact' AND f.field_type='date' AND f.archived_at IS NULL AND f.field_key IN (${keys.map(() => '?').join(',')})
      JOIN crm_contacts c ON c.id=v.record_id AND c.workspace_id=v.workspace_id AND c.project_id=v.project_id AND c.merged_into_id IS NULL AND c.deleted_at IS NULL
      WHERE v.workspace_id=? AND v.project_id=? AND ${cond} ORDER BY c.id LIMIT ${BATCH}`, [...keys, scope.workspaceId, scope.projectId, ...args]);
    const h = comboHash(combo);
    const prefix = type === 'birthday_reminder' ? 'bd' : 'cd';
    // W1.1 (GHLD-04): the contact's own Birthday field (crm_contacts.birthday) is read like a date field named birthday. A contact that
    // also has a custom date field of that name is reminded once: the custom field row above comes first.
    if (!combo.field || BIRTHDAY_KEYS.includes(combo.field)) {
      const own = combo.repeat === 'yearly'
        ? await q(`SELECT c.id, c.birthday AS value_text FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.birthday IS NOT NULL AND c.merged_into_id IS NULL AND c.deleted_at IS NULL
          AND DATE_FORMAT(c.birthday,'%m-%d') IN (${(src.slice(5) === '02-28' && !leap(Number(src.slice(0, 4))) ? ['02-28', '02-29'] : [src.slice(5)]).map(() => '?').join(',')}) AND YEAR(c.birthday) <= ? ORDER BY c.id LIMIT ${BATCH}`,
        [scope.workspaceId, scope.projectId, ...(src.slice(5) === '02-28' && !leap(Number(src.slice(0, 4))) ? ['02-28', '02-29'] : [src.slice(5)]), Number(src.slice(0, 4))])
        : await q(`SELECT c.id, c.birthday AS value_text FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.birthday = ? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL ORDER BY c.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, src]);
      const have = new Set(rows.map((r) => Number(r.id)));
      for (const r of own) if (!have.has(Number(r.id))) rows.push({ id: r.id, value_text: r.value_text instanceof Date ? r.value_text.toISOString().slice(0, 10) : String(r.value_text).slice(0, 10), field_key: combo.field || 'birthday' });
    }
    for (const r of rows) {
      out.push({ id: `${r.id}:${r.field_key}:${h}`.slice(0, 80), contactId: r.id, jobId: null,
        payload: { contact_id: Number(r.id), field: r.field_key, when: combo.when, offset_days: String(combo.n), ...(type === 'custom_date_reminder' ? { repeat: combo.repeat } : {}),
          date: src, years: Number(src.slice(0, 4)) - Number(String(r.value_text).slice(0, 4)), object_key: `${prefix}:${r.id}:${src}:${h}` } });
    }
  }
  return out;
}

let taskJobCol = null;
async function tasksHaveJob() {
  if (taskJobCol === null) {
    const r = await one("SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='crm_tasks' AND column_name='job_id'");
    taskJobCol = Number(r?.n) > 0;
  }
  return taskJobCol;
}
export { tasksHaveJob };

// ---------- work-order SLA breaches (migration 593) ----------
// The flagger: open work orders of one project whose sla_due_at has passed and that were never flagged get
// sla_breached_at stamped (so each raises wo_sla_breached exactly once) and come back as draft-only reminder
// objects. db is a transaction handle (all/run), like the other writers in this lane.
export async function flagBreachedWorkOrderSlas(db, scope, { now = new Date() } = {}) {
  const rows = await db.all(
    `SELECT id, job_id, title, sla_due_at FROM field_work_orders
     WHERE workspace_id=? AND project_id=? AND status NOT IN ('done','canceled')
       AND sla_due_at IS NOT NULL AND sla_breached_at IS NULL AND sla_due_at < ?
     ORDER BY sla_due_at, id LIMIT ${BATCH}`,
    [scope.workspaceId, scope.projectId, now]
  );
  const out = [];
  for (const wo of rows) {
    const r = await db.run(
      'UPDATE field_work_orders SET sla_breached_at=? WHERE id=? AND workspace_id=? AND project_id=? AND sla_breached_at IS NULL',
      [now, wo.id, scope.workspaceId, scope.projectId]
    );
    if (!r.affectedRows) continue; // a racing pass stamped it first
    out.push({
      workOrderId: Number(wo.id), jobId: Number(wo.job_id), dueAt: wo.sla_due_at,
      sendMode: 'draft_only',
      summary: `SLA breached on work order #${wo.id} (${wo.title})`,
    });
  }
  return out;
}

// Candidate objects for one project and trigger: [{ id, contactId, jobId, payload }].
async function candidates(type, scope, minDays, now, defs = []) {
  const today = etDay(now);
  if (type === 'wo_sla_breached') { // migration 593: stamp + raise once, as a draft-only reminder payload
    const reminders = await tx((db) => flagBreachedWorkOrderSlas(db, scope, { now }));
    return reminders.map((r) => ({ id: r.workOrderId, contactId: null, jobId: r.jobId,
      payload: { work_order_id: r.workOrderId, job_id: r.jobId, send_mode: r.sendMode, summary: r.summary, object_key: `wo-sla:${r.workOrderId}:${new Date(r.dueAt).getTime()}` } }));
  }
  if (REMINDER_TRIGGERS.includes(type)) return reminderCandidates(type, scope, defs, today);
  if (type === 'stale_opportunities') { // GHL-466: an open deal with no stage change and no activity (notes, tasks, messages touch it) for `days`
    const rows = await q(`SELECT o.id, o.contact_id, o.title, o.stage_id, o.amount_cents, s.pipeline_id, COALESCE(o.last_activity_at, o.stage_changed_at, o.updated_at, o.created_at) AS last_at
      FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
      WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND (o.status IS NULL OR o.status='open')
        AND COALESCE(o.last_activity_at, o.stage_changed_at, o.updated_at, o.created_at) <= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY o.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, Math.max(1, minDays)]);
    return rows.map((o) => ({ id: o.id, contactId: o.contact_id, jobId: null,
      payload: { opportunity_id: Number(o.id), title: o.title, stage_id: String(o.stage_id), pipeline_id: String(o.pipeline_id), amount_cents: Number(o.amount_cents), days: daysSince(o.last_at, now), object_key: `opp:${o.id}:${new Date(o.last_at).getTime()}` } }));
  }
  if (type === 'invoice_overdue') {
    const rows = await q(`SELECT id, contact_id, field_job_id, due_date, status, total_cents, paid_cents, number FROM crm_documents
      WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status IN ('issued','partial') AND due_date IS NOT NULL AND due_date <= DATE_SUB(?, INTERVAL ? DAY) AND due_date < ?
      ORDER BY id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, today, minDays, today]);
    return rows.map((d) => ({ id: d.id, contactId: d.contact_id, jobId: d.field_job_id ?? null,
      payload: { document_id: d.id, number: d.number, status: d.status, days: daysOverdue(d.due_date, now), amount_due_cents: Number(d.total_cents) - Number(d.paid_cents), object_key: `invoice:${d.id}:${fmtDate(d.due_date)}` } }));
  }
  if (type === 'task_due') {
    const withJob = await tasksHaveJob();
    const rows = await q(`SELECT id, contact_id, title, due_at${withJob ? ', job_id' : ''} FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND due_at IS NOT NULL AND due_at <= NOW() AND due_at <= DATE_SUB(NOW(), INTERVAL ? DAY)
      ORDER BY id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, minDays]);
    return rows.map((t) => ({ id: t.id, contactId: t.contact_id, jobId: t.job_id ?? null,
      payload: { task_id: t.id, title: t.title, days: daysSince(t.due_at, now), object_key: `task:${t.id}:${new Date(t.due_at).getTime()}` } }));
  }
  if (type === 'job_stale_status') { // minDays here is the scan bound in HOURS (minHoursOf)
    const rows = await q(`SELECT j.id, j.contact_id, j.status, j.type, j.status_changed_at FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.merged_into_id IS NULL${await notTrashed('j')}
      AND j.status_changed_at IS NOT NULL AND j.status_changed_at <= DATE_SUB(NOW(), INTERVAL ? HOUR) ORDER BY j.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, Math.max(1, minDays)]);
    return rows.map((j) => ({ id: j.id, contactId: j.contact_id ?? null, jobId: j.id,
      payload: { job_id: j.id, status: j.status, type: j.type, days: daysSince(j.status_changed_at, now), hours: hoursSince(j.status_changed_at, now), object_key: `job:${j.id}:${new Date(j.status_changed_at).getTime()}` } }));
  }
  if (type === 'proposal_stale') { // Roofr lane J: a proposal still Sent (or Viewed, never answered) for at least N hours / days
    const rows = await q(`SELECT p.id, p.job_id, p.status, p.sent_at, j.contact_id FROM field_proposals p JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id${await notTrashed('j')}
      WHERE p.workspace_id=? AND p.project_id=? AND p.status IN ('sent','viewed') AND p.sent_at IS NOT NULL AND p.sent_at <= DATE_SUB(NOW(), INTERVAL ? HOUR) ORDER BY p.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, Math.max(1, minDays)]);
    return rows.map((p) => ({ id: p.id, contactId: p.contact_id ?? null, jobId: p.job_id,
      payload: { proposal_id: Number(p.id), job_id: Number(p.job_id), status: p.status, days: daysSince(p.sent_at, now), hours: hoursSince(p.sent_at, now), object_key: `proposal:${p.id}:${new Date(p.sent_at).getTime()}` } }));
  }
  if (CAL_TIME_TRIGGERS.includes(type)) { // RX-w5-10: a job's calendar event coming up (within hours_left_max) or just finished
    const hours = type === 'calendar_event.upcoming' ? maxHoursLeftOf(defs) : 24;
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const from = day(now.getTime() - 2 * 86400000); const to = day(now.getTime() + (hours + 48) * 3600000);
    const rows = await q(`SELECT e.*, j.contact_id FROM field_calendar_events e JOIN field_jobs j ON j.id=e.job_id AND j.workspace_id=e.workspace_id${await notTrashed('j')}
      WHERE e.workspace_id=? AND e.project_id=? AND e.job_id IS NOT NULL AND e.start_at <= DATE_ADD(?, INTERVAL 2 DAY) AND (e.repeat_rule IS NULL OR e.repeat_rule='none' OR e.repeat_rule='' OR e.repeat_until IS NULL OR e.repeat_until >= ?)
        AND (COALESCE(e.repeat_rule,'none') <> 'none' OR COALESCE(e.end_at, e.start_at) >= DATE_SUB(?, INTERVAL 2 DAY)) ORDER BY e.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, to, from, now]);
    const contact = new Map(rows.map(r => [Number(r.id), r.contact_id ?? null]));
    return dueOccurrences(type, eventsFromRows(rows, { from, to }), { now, hours }).map(({ o, hours_left }) => ({
      id: `${o.event_id}:${o.date}`, contactId: contact.get(Number(o.event_id)) ?? null, jobId: o.job_id,
      payload: calPayload(o, { date: o.date, start: o.start, end: o.end, ...(hours_left == null ? {} : { hours_left }), object_key: `calev:${type.slice(15)}:${o.event_id}:${o.date}` }) }));
  }
  if (type === 'bill_due') {
    const rows = await q(`SELECT a.id, a.job_id, a.supplier, a.due_date, a.amount_cents, COALESCE(a.paid_cents,0) AS paid_cents, j.contact_id FROM field_ap a
      JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id${await notTrashed('j')}
      WHERE a.workspace_id=? AND a.project_id=? AND a.kind='bill' AND a.paid_at IS NULL AND a.due_date IS NOT NULL AND a.due_date <= DATE_SUB(?, INTERVAL ? DAY) AND a.due_date < ?
      ORDER BY a.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, today, minDays, today]);
    return rows.map((b) => ({ id: b.id, contactId: b.contact_id ?? null, jobId: b.job_id,
      payload: { ap_id: b.id, supplier: b.supplier, days: daysOverdue(b.due_date, now), amount_due_cents: Number(b.amount_cents) - Number(b.paid_cents), object_key: `bill:${b.id}:${fmtDate(b.due_date)}` } }));
  }
  if (type === 'lease_expiring') { // realty field RF5 (spec Flow 5): raised on the lease's first tenant; the object is the lease and its end date
    const rows = await q(`SELECT l.id, l.end_on, l.unit_id, l.property_id,
        (SELECT x.contact_id FROM pm_lease_parties x WHERE x.lease_id=l.id AND x.role='tenant' ORDER BY x.id LIMIT 1) AS contact_id
      FROM pm_leases l WHERE l.workspace_id=? AND l.project_id=? AND l.status IN ('active','notice') AND l.end_on IS NOT NULL
        AND l.end_on >= ? AND l.end_on <= DATE_ADD(?, INTERVAL ? DAY) ORDER BY l.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, today, today, minDays]);
    return rows.map((l) => ({ id: l.id, contactId: l.contact_id ?? null, jobId: null,
      payload: { lease_id: Number(l.id), unit_id: Number(l.unit_id), property_id: Number(l.property_id), end_on: fmtDate(l.end_on), days_left: daysBetween(today, fmtDate(l.end_on)), object_key: `lease:${l.id}:${fmtDate(l.end_on)}` } }));
  }
  if (type === 'document_expiring') { // realty field RF6 (spec Flow 5): the lease and renters-insurance documents of a live lease by expires_on
    // The lease: the live one that points at the document, else the newest live one on the document's job's unit whose
    // tenancy the upload falls in (src/pm/documents.js leaseOfDocument, the tenant portal's window). No live lease = no event.
    const rows = await q(`SELECT d.id, d.doc_type, d.expires_on, d.job_id,
        (SELECT o.id FROM pm_leases o WHERE o.workspace_id=d.workspace_id AND o.project_id=d.project_id AND o.status IN ('active','notice')
          AND (o.document_id=d.id OR (j.unit_id IS NOT NULL AND o.unit_id=j.unit_id AND d.created_at >= o.start_on
            AND (o.end_on IS NULL OR d.created_at < DATE_ADD(o.end_on, INTERVAL 1 DAY)) AND (o.move_out_on IS NULL OR d.created_at < DATE_ADD(o.move_out_on, INTERVAL 1 DAY))))
          ORDER BY COALESCE(o.document_id=d.id, 0) DESC, o.id DESC LIMIT 1) AS lease_id
      FROM field_documents d LEFT JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id AND j.deleted_at IS NULL
      WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.doc_type IN ('lease','renters_insurance') AND d.expires_on IS NOT NULL
        AND d.expires_on >= ? AND d.expires_on <= DATE_ADD(?, INTERVAL ? DAY)
      HAVING lease_id IS NOT NULL ORDER BY d.id LIMIT ${BATCH}`, [scope.workspaceId, scope.projectId, today, today, minDays]);
    if (!rows.length) return [];
    const leases = await q(`SELECT l.id, l.unit_id, l.property_id,
        (SELECT x.contact_id FROM pm_lease_parties x WHERE x.lease_id=l.id AND x.workspace_id=l.workspace_id AND x.project_id=l.project_id AND x.role='tenant' ORDER BY x.id LIMIT 1) AS contact_id
      FROM pm_leases l WHERE l.id IN (?) AND l.workspace_id=? AND l.project_id=?`, [[...new Set(rows.map((r) => Number(r.lease_id)))], scope.workspaceId, scope.projectId]);
    const byId = new Map(leases.map((l) => [Number(l.id), l]));
    return rows.map((d) => {
      const l = byId.get(Number(d.lease_id));
      const on = fmtDate(d.expires_on);
      return { id: d.id, contactId: l?.contact_id ?? null, jobId: d.job_id ?? null,
        payload: { document_id: Number(d.id), doc_type: d.doc_type, lease_id: Number(d.lease_id), unit_id: Number(l.unit_id), property_id: Number(l.property_id), expires_on: on, days_left: daysBetween(today, on), object_key: `document:${d.id}:${on}` } };
    });
  }
  return [];
}

// One pass over every project with a published time-triggered workflow. Returns counts per trigger.
export async function runTimeTriggers({ now = new Date() } = {}) {
  const flows = await q(`SELECT w.workspace_id, w.project_id, w.trigger_type, v.definition FROM crm_workflows w JOIN crm_workflow_versions v ON v.id=w.published_version_id
    WHERE w.status='published' AND w.trigger_type IN (${TIME_TRIGGERS.map(() => '?').join(',')})`, TIME_TRIGGERS);
  const groups = new Map();
  for (const f of flows) {
    const k = `${f.workspace_id}:${f.project_id}:${f.trigger_type}`;
    if (!groups.has(k)) groups.set(k, { scope: { workspaceId: f.workspace_id, projectId: f.project_id, userId: null }, type: f.trigger_type, defs: [] });
    groups.get(k).defs.push(f.definition);
  }
  const out = { scanned: 0, emitted: 0 };
  const day = etDay(now);
  for (const g of groups.values()) {
    const list = await candidates(g.type, g.scope, Object.hasOwn(LOOKAHEAD, g.type) ? maxWithinOf(g.defs, LOOKAHEAD[g.type]) : HOURLY.has(g.type) ? minHoursOf(g.defs) : minDaysOf(g.defs), now, g.defs);
    out.scanned += list.length;
    if (!list.length) continue;
    out.emitted += await tx(async (db) => {
      let n = 0;
      for (const c of list) {
        if (c.contactId == null && c.jobId == null) continue;
        const mark = await db.run('INSERT IGNORE INTO crm_time_trigger_marks (project_id, trigger_type, object_key, day, workspace_id) VALUES (?,?,?,?,?)', [g.scope.projectId, g.type, String(c.id), day, g.scope.workspaceId]);
        if (!mark.affectedRows) continue;
        if (await emitEvent(db, g.scope, g.type, { contactId: c.contactId, jobId: c.jobId }, c.payload)) n++;
      }
      return n;
    });
  }
  try { const w = await runStatusWatch(); out.watched = w.scanned; out.emitted += w.emitted; } catch (e) { out.watch_error = String(e.message || e).slice(0, 120); } // lane J: statuses nobody else announces
  // Marks older than a month are history nobody reads.
  await q('DELETE FROM crm_time_trigger_marks WHERE day < DATE_SUB(?, INTERVAL 35 DAY) LIMIT 1000', [day]);
  return out;
}

registerJob(TIME_JOB, async () => ({ done: true, result: await runTimeTriggers() }));
