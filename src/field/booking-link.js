// src/field/booking-link.js — Jobber parity gap 1:
// Per-calendar booking-to-Field rules + idempotent linking of an online booking
// to a scheduled Field assessment or one-off Field job (with arrival window).
// Strictly tenant-scoped (workspace_id + project_id), never triggers outbound email/SMS.

import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { txRetry, fail, idOf, str } from '../crm/store.js';
import { createJob, writeLog } from './store.js';
import { visibleJobIds } from './job-access.js';
import { can } from './team.js';
import { filterAppointments, levelsFor } from '../crm/calendar-w32.js';
import { arrivalText } from './visit-rules.js';

export const LINK_MODES = Object.freeze(['off', 'assessment', 'one_off_job']);
export const LINK_KINDS = Object.freeze(['assessment', 'one_off_job']);

export function normalizeLinkMode(raw) {
  const k = String(raw || '').trim().toLowerCase();
  if (k === 'one_off_job' || k === 'job' || k === 'one-off') return 'one_off_job';
  if (k === 'assessment' || k === 'site_visit') return 'assessment';
  return 'off';
}

export function normalizeLinkKind(raw) {
  const m = normalizeLinkMode(raw);
  return m === 'one_off_job' ? 'one_off_job' : 'assessment';
}

export function buildBookingIdempotencyKey({ workspaceId, projectId, bookingId, linkKind }) {
  const raw = `${Number(workspaceId)}:${Number(projectId)}:${Number(bookingId)}:${normalizeLinkKind(linkKind)}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 64);
}

export function formatArrivalWindow(start, windowMin = 120) {
  if (!start) return '';
  const d = new Date(start);
  if (Number.isNaN(d.getTime())) return '';
  const mins = Math.max(15, Math.min(480, Math.floor(Number(windowMin) || 120)));
  const end = new Date(d.getTime() + mins * 60_000);
  const fmt = (dt) => dt.toISOString().slice(11, 16);
  return `${fmt(d)}–${fmt(end)} UTC`;
}

export async function getBookingLinkRule(scope, calendarId = 0, db = { get: one }) {
  const row = await db.get(
    `SELECT * FROM field_booking_link_rules
      WHERE workspace_id=? AND project_id=? AND calendar_id=?
      LIMIT 1`,
    [scope.workspaceId, scope.projectId, Number(calendarId) || 0],
  );
  if (!row) {
    return {
      calendar_id: Number(calendarId) || 0,
      mode: 'off',
      default_arrival_window_min: 120,
      auto_create_visit: true,
    };
  }
  return {
    calendar_id: Number(row.calendar_id),
    mode: normalizeLinkMode(row.mode),
    default_arrival_window_min: Number(row.default_arrival_window_min || 120),
    auto_create_visit: Boolean(row.auto_create_visit),
  };
}

export async function saveBookingLinkRule(scope, input = {}) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Workspace and project scope are required');
  const calendarId = idOf(input.calendar_id ?? input.calendarId, 'Calendar');
  const cal = await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [calendarId, scope.workspaceId, scope.projectId]);
  if (!cal) fail(404, 'Calendar not found');
  if (!LINK_MODES.includes(input.mode)) fail(400, 'Choose a booking link mode');
  const mode = normalizeLinkMode(input.mode);
  const windowMin = Math.max(15, Math.min(480, Math.floor(Number(input.default_arrival_window_min ?? input.defaultArrivalWindowMin ?? 120) || 120)));
  const autoCreateVisit = input.auto_create_visit === undefined || [true, 1, '1', 'on'].includes(input.auto_create_visit);

  await q(
    `INSERT INTO field_booking_link_rules
      (workspace_id, project_id, calendar_id, mode, default_arrival_window_min, auto_create_visit, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE
       mode=VALUES(mode),
       default_arrival_window_min=VALUES(default_arrival_window_min),
       auto_create_visit=VALUES(auto_create_visit),
       updated_by=VALUES(updated_by)`,
    [scope.workspaceId, scope.projectId, calendarId, mode, windowMin, autoCreateVisit ? 1 : 0, scope.userId || null],
  );
  return getBookingLinkRule(scope, calendarId);
}

export function validateBookingLinkPayload(input = {}) {
  const bookingId = Number(input.booking_id ?? input.bookingId);
  if (!Number.isInteger(bookingId) || bookingId <= 0) fail(400, 'Valid booking_id is required');

  const linkKind = normalizeLinkKind(input.link_kind ?? input.linkKind);
  const calendarId = input.calendar_id ?? input.calendarId ?? null;
  const customerName = str(input.customer_name ?? input.customerName ?? '', { max: 160 });
  const address = str(input.address ?? '', { max: 255 });
  const title = str(
    input.title || (linkKind === 'assessment' ? `Assessment — ${customerName || 'Online Booking'}` : `Job — ${customerName || 'Online Booking'}`),
    { max: 180 },
  );
  const scheduledStart = input.scheduled_start ?? input.scheduledStart ?? null;
  const scheduledEnd = input.scheduled_end ?? input.scheduledEnd ?? null;
  const arrivalWindowLabel = str(
    input.arrival_window_label ?? input.arrivalWindowLabel ?? formatArrivalWindow(scheduledStart, input.arrival_window_min),
    { max: 80 },
  );
  const contactId = input.contact_id ?? input.contactId ?? null;
  const notes = str(input.notes ?? '', { max: 2000 });

  return {
    bookingId,
    calendarId: calendarId ? Number(calendarId) : null,
    linkKind,
    customerName,
    address,
    title,
    scheduledStart,
    scheduledEnd,
    arrivalWindowLabel,
    contactId: contactId ? Number(contactId) : null,
    notes,
  };
}

// Public bookings and Field visits use the same appointment. Link that row to its job so
// scheduling, cancellation and existing booking notifications continue to use one record.
export async function linkBookingToFieldJob(scope, input, db = null) {
  if (!db) return txRetry((conn) => linkBookingToFieldJob(scope, input, conn));
  const { workspaceId, projectId } = scope;
  const bookingId = idOf(input.booking_id, 'Booking');
  const appt = await db.get(
    `SELECT a.*, c.name AS customer_name, k.timezone FROM crm_appointments a
     JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id
     JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id AND k.project_id=a.project_id
     WHERE a.id=? AND a.workspace_id=? AND a.project_id=? AND a.source='booking' FOR UPDATE`,
    [bookingId, workspaceId, projectId]);
  if (!appt) fail(404, 'Booking not found');
  const existing = await db.get('SELECT * FROM field_booking_job_links WHERE workspace_id=? AND project_id=? AND booking_id=? FOR UPDATE', [workspaceId, projectId, bookingId]);
  if (existing) return { created: false, link: existing };
  const rule = await getBookingLinkRule(scope, appt.calendar_id, db);
  if (rule.mode === 'off') return { created: false, link: null };

  const label = rule.mode === 'assessment' ? 'Assessment' : 'One-off job';
  const start = new Date(Number(appt.start_ms));
  const end = new Date(Number(appt.end_ms));
  const window = arrivalText(start.getTime(), rule.default_arrival_window_min, appt.timezone).replace(/^Arrives between /, '');
  const job = await createJob(db, scope, {
    contact_id: appt.contact_id, address: appt.booker_address || '', description: label + ' — ' + appt.title,
    creation_source: 'website', said: label + ' created from online booking #' + bookingId,
  });
  if (rule.auto_create_visit) {
    await db.run('UPDATE crm_appointments SET job_id=? WHERE id=? AND workspace_id=? AND project_id=?', [job.id, bookingId, workspaceId, projectId]);
  }
  const key = buildBookingIdempotencyKey({ workspaceId, projectId, bookingId, linkKind: rule.mode });
  const result = await db.run(
    `INSERT INTO field_booking_job_links
     (workspace_id, project_id, booking_id, calendar_id, field_job_id, field_visit_id, link_kind, idempotency_key, scheduled_start, scheduled_end, arrival_window_label)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [workspaceId, projectId, bookingId, appt.calendar_id, job.id, rule.auto_create_visit ? bookingId : null, rule.mode, key, start, end, window]);
  await writeLog(db, scope, job.id, 'note', 'Linked to online booking #' + bookingId);
  return { created: true, link: await db.get('SELECT * FROM field_booking_job_links WHERE id=? AND workspace_id=? AND project_id=?', [result.insertId, workspaceId, projectId]) };
}

export async function rescheduleBookingLink(db, calendar, bookingId, startMs, endMs) {
  const scope = { workspaceId: calendar.workspace_id, projectId: calendar.project_id };
  const link = await db.get('SELECT id FROM field_booking_job_links WHERE booking_id=? AND workspace_id=? AND project_id=?', [bookingId, scope.workspaceId, scope.projectId]);
  if (!link) return;
  const rule = await getBookingLinkRule(scope, calendar.id, db);
  const label = arrivalText(startMs, rule.default_arrival_window_min, calendar.timezone).replace(/^Arrives between /, '');
  await db.run('UPDATE field_booking_job_links SET scheduled_start=?, scheduled_end=?, arrival_window_label=? WHERE id=? AND workspace_id=? AND project_id=?',
    [new Date(startMs), new Date(endMs), label, link.id, scope.workspaceId, scope.projectId]);
}

export async function getBookingLinkForBooking(scope, bookingId) {
  return one(
    `SELECT * FROM field_booking_job_links
      WHERE workspace_id=? AND project_id=? AND booking_id=?
      LIMIT 1`,
    [scope.workspaceId, scope.projectId, Number(bookingId)],
  );
}

export async function bookingLinksForVisibleAppointments(scope, bookingIds) {
  if (!bookingIds.length || !await can(scope, 'jobs.view')) return new Map();
  const rows = await q(`SELECT booking_id, field_job_id, link_kind FROM field_booking_job_links
    WHERE workspace_id=? AND project_id=? AND booking_id IN (${bookingIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...bookingIds]);
  const allowed = await visibleJobIds(scope);
  return new Map(rows.filter((r) => !allowed || allowed.has(Number(r.field_job_id))).map((r) => [Number(r.booking_id), r]));
}

export async function listBookingLinksForJob(scope, fieldJobId, isAdmin = false) {
  const rows = await q(
    `SELECT l.booking_id AS id, l.link_kind, l.calendar_id, l.arrival_window_label, a.assigned_user_id, a.start_ms, a.status, k.timezone
     FROM field_booking_job_links l JOIN crm_appointments a ON a.id=l.booking_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
     JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id AND k.project_id=a.project_id
     WHERE l.workspace_id=? AND l.project_id=? AND l.field_job_id=? ORDER BY a.start_ms DESC`,
    [scope.workspaceId, scope.projectId, Number(fieldJobId)]);
  if (!rows.length) return [];
  const levels = await levelsFor(scope, [...new Set(rows.map((r) => Number(r.calendar_id)))], isAdmin);
  return filterAppointments(scope, rows, levels);
}
