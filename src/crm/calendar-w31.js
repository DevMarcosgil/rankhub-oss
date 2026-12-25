// W3.1 calendars and booking, the database side (migration 359): workspace calendar settings, duplicate, soft delete and restore, per-calendar
// messages, appointment notes, the calendar activity log, the troubleshooter, embed codes, and the two workflow steps. Every query is scoped by
// workspace and project; the tool checks owner/admin for everything that changes how a calendar behaves. A login limited to "my contacts and
// deals only" sees and writes appointment notes only on its own contacts' appointments.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity, confirmDelete } from './store.js';
import { contactOwnSql } from '../field/job-access.js';
import * as cal from './calendar.js';
import * as R from './calendar-w31-rules.js';
import * as R32 from './calendar-w32-rules.js'; // W3.2
import { RuleError } from './service-rules.js';

const reader = { all: q, get: one, run: q };
const guard = (fn) => { try { return fn(); } catch (e) { if (e instanceof RuleError) fail(e.statusCode, e.message); throw e; } };
const isoOrNull = (d) => (d ? new Date(d).toISOString() : null);

// ---------- workspace calendar settings (F-219) ----------
export async function getSettings(scope) { return cal.calSettingsOf(reader, scope.workspaceId, scope.projectId); }
export async function saveSettings(scope, input) {
  return tx(async (db) => {
    const have = await cal.calSettingsOf(db, scope.workspaceId, scope.projectId);
    const next = guard(() => R.cleanSettings(input, have));
    if (next.primary_calendar_id !== null) await cal.ownedCalendarRow(db, scope, next.primary_calendar_id); // 404 for a calendar of another project or a deleted one
    await db.run(`INSERT INTO crm_calendar_settings (workspace_id, project_id, primary_calendar_id, allow_contact_creation, raise_triggers, check_conflicts, updated_by) VALUES (?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE primary_calendar_id=VALUES(primary_calendar_id), allow_contact_creation=VALUES(allow_contact_creation), raise_triggers=VALUES(raise_triggers), check_conflicts=VALUES(check_conflicts), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
    [scope.workspaceId, scope.projectId, next.primary_calendar_id, next.allow_contact_creation, next.raise_triggers, next.check_conflicts, scope.userId ?? null]);
    await activity(db, scope, 'calendar.settings', 0, `primary ${next.primary_calendar_id ?? 'none'}, contacts ${next.allow_contact_creation ? 'created' : 'existing only'}, triggers ${next.raise_triggers ? 'on' : 'off'}, cross-calendar check ${next.check_conflicts ? 'on' : 'off'}`);
    return next;
  });
}

// ---------- duplicate, delete, restore (GHLD-14, D-A2-087) ----------
const COPY_COLS = ['workspace_id', 'project_id', 'description', 'calendar_type', 'timezone', 'availability', 'duration_minutes', 'buffer_minutes', 'lead_minutes', 'slot_interval_minutes', 'max_per_day', 'owner_user_id', 'max_advance_days', 'range_start', 'range_end', 'capacity', 'rr_mode', 'recurrence_max', 'questions', 'max_guests', 'meeting_provider', 'meeting_url', 'layout', 'widget_color', 'button_text', 'widget_order', 'show_tz_picker', 'look_busy_pct', 'count_open_days', 'show_seats', 'durations', 'meeting_locations', 'consent_text', 'change_cutoff_hours', 'embed_origins', 'form_id', 'buffer_before_minutes', 'schedule_id', 'page_head_code', 'page_body_code'];
// The copy keeps the settings, the team, the questions and the messages; it gets its own booking link, no custom address, and starts paused so
// nothing goes live until its owner has looked at it.
export async function duplicateCalendar(scope, input) {
  return tx(async (db) => {
    const row = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    const name = `Copy of ${row.name}`.slice(0, 160);
    const token = crypto.randomBytes(16).toString('hex');
    const r = await db.run(`INSERT INTO crm_calendars (token, name, active, booking_secret, ${COPY_COLS.join(', ')}) SELECT ?, ?, 0, ?, ${COPY_COLS.join(', ')} FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?`,
      [token, name, crypto.randomBytes(32).toString('hex'), row.id, scope.workspaceId, scope.projectId]);
    await db.run('INSERT INTO crm_calendar_members (workspace_id, project_id, calendar_id, user_id, availability) SELECT workspace_id, project_id, ?, user_id, availability FROM crm_calendar_members WHERE calendar_id=? AND workspace_id=?', [r.insertId, row.id, scope.workspaceId]);
    await db.run('INSERT INTO crm_calendar_notifications (workspace_id, project_id, calendar_id, kind, channel, enabled, offset_minutes, subject, body, wa_template, updated_by) SELECT workspace_id, project_id, ?, kind, channel, enabled, offset_minutes, subject, body, wa_template, ? FROM crm_calendar_notifications WHERE calendar_id=? AND workspace_id=?', [r.insertId, scope.userId ?? null, row.id, scope.workspaceId]);
    await activity(db, scope, 'calendar.duplicated', r.insertId, `${row.name} -> ${name}`);
    return { id: r.insertId, name, token, path: `/b/${token}`, active: false };
  });
}
export async function deleteCalendar(scope, input) {
  confirmDelete(input);
  return tx(async (db) => {
    const row = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    await db.run('UPDATE crm_calendars SET deleted_at=CURRENT_TIMESTAMP, active=0 WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    await db.run('UPDATE crm_calendar_settings SET primary_calendar_id=NULL WHERE workspace_id=? AND project_id=? AND primary_calendar_id=?', [scope.workspaceId, scope.projectId, row.id]);
    await activity(db, scope, 'calendar.deleted', row.id, row.name);
    return { id: row.id, deleted: true };
  });
}
export async function restoreCalendar(scope, input) {
  return tx(async (db) => {
    const row = await cal.ownedCalendarRow(db, scope, input.calendar_id, true, { deleted: true });
    if (!row.deleted_at) return { id: row.id, restored: false };
    await db.run('UPDATE crm_calendars SET deleted_at=NULL WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]); // comes back paused: switch it on when ready
    await activity(db, scope, 'calendar.restored', row.id, row.name);
    return { id: row.id, restored: true, active: !!row.active };
  });
}
export const listDeleted = (scope) => cal.listCalendars(scope, { deleted: true });

// ---------- messages per calendar (GHL-066, D-A2-041) ----------
export async function listNotices(scope, calendarId) {
  const c = await cal.ownedCalendarRow(reader, scope, calendarId);
  const rows = await q('SELECT * FROM crm_calendar_notifications WHERE workspace_id=? AND project_id=? AND calendar_id=? ORDER BY FIELD(kind,\'confirmation\',\'reschedule\',\'cancel\',\'reminder\'), channel, offset_minutes', [scope.workspaceId, scope.projectId, c.id]);
  return rows.map((r) => ({ id: Number(r.id), calendar_id: Number(r.calendar_id), kind: r.kind, channel: r.channel, enabled: !!r.enabled, offset_minutes: Number(r.offset_minutes), subject: r.subject, body: r.body, wa_template: r.wa_template, updated_at: isoOrNull(r.updated_at) }));
}
export async function saveNotice(scope, input) {
  return tx(async (db) => {
    const c = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    const existing = input.notification_id ? await db.get('SELECT * FROM crm_calendar_notifications WHERE id=? AND workspace_id=? AND project_id=? AND calendar_id=? FOR UPDATE', [idOf(input.notification_id, 'Message'), scope.workspaceId, scope.projectId, c.id]) : null;
    if (input.notification_id && !existing) fail(404, 'Message not found');
    const n = guard(() => R.cleanNotice(input, existing));
    if (n.channel === 'whatsapp' && n.wa_template) {
      const [name, language = 'en_US'] = n.wa_template.split(':');
      if (!await db.get("SELECT id FROM crm_whatsapp_templates WHERE workspace_id=? AND project_id=? AND name=? AND language=? AND status='approved'", [scope.workspaceId, scope.projectId, name, language])) fail(400, 'That WhatsApp template is not approved for this business');
    }
    if (existing && (existing.kind !== n.kind || existing.channel !== n.channel)) fail(400, 'A saved message keeps its kind and channel; add a new one instead');
    try {
      await db.run(`INSERT INTO crm_calendar_notifications (workspace_id, project_id, calendar_id, kind, channel, enabled, offset_minutes, subject, body, wa_template, updated_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), subject=VALUES(subject), body=VALUES(body), wa_template=VALUES(wa_template), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
      [scope.workspaceId, scope.projectId, c.id, n.kind, n.channel, n.enabled, n.offset_minutes, n.subject, n.body, n.wa_template, scope.userId ?? null]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That message already exists for this calendar'); throw e; }
    const saved = await db.get('SELECT id FROM crm_calendar_notifications WHERE calendar_id=? AND kind=? AND channel=? AND offset_minutes=? AND workspace_id=?', [c.id, n.kind, n.channel, n.offset_minutes, scope.workspaceId]);
    await activity(db, scope, 'calendar.message_saved', c.id, `${c.name}: ${n.kind} by ${n.channel}${n.enabled ? '' : ' (off)'}`);
    return { id: Number(saved.id), ...n };
  });
}
export async function deleteNotice(scope, input) {
  return tx(async (db) => {
    const r = await db.get('SELECT n.*, c.name FROM crm_calendar_notifications n JOIN crm_calendars c ON c.id=n.calendar_id AND c.workspace_id=n.workspace_id WHERE n.id=? AND n.workspace_id=? AND n.project_id=? FOR UPDATE', [idOf(input.notification_id, 'Message'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Message not found');
    await db.run('DELETE FROM crm_calendar_notifications WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    await activity(db, scope, 'calendar.message_removed', r.calendar_id, `${r.name}: ${r.kind} by ${r.channel}`);
    return { removed: true };
  });
}
// The starting set: every message switched OFF, so the owner reads each one before it can reach a customer.
export async function seedNotices(scope, input) {
  return tx(async (db) => {
    const c = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    let added = 0;
    const plan = [...['confirmation', 'reschedule', 'cancel', 'reminder'].flatMap((k) => ['email', 'sms'].map((ch) => [k, ch])), ['confirmation', 'inapp'], ['cancel', 'inapp']];
    for (const [kind, channel] of plan) {
      const d = R.defaultNotice(kind, channel);
      const r = await db.run('INSERT IGNORE INTO crm_calendar_notifications (workspace_id, project_id, calendar_id, kind, channel, enabled, offset_minutes, subject, body, wa_template, updated_by) VALUES (?,?,?,?,?,0,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, kind, channel, d.offset_minutes, d.subject, d.body, '', scope.userId ?? null]);
      added += Number(r.affectedRows || 0);
    }
    await activity(db, scope, 'calendar.messages_seeded', c.id, `${c.name}: ${added} added`);
    return { added };
  });
}

// ---------- appointment notes (D-A2-030) ----------
export async function notesFor(scope, appointmentIds) {
  const ids = [...new Set((appointmentIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 500);
  if (!ids.length) return new Map();
  const own = await contactOwnSql(scope, 'c');
  const rows = await q(`SELECT n.id, n.appointment_id, n.author_id, n.source, n.body, n.created_at, u.email AS author FROM crm_appointment_notes n
    JOIN crm_appointments a ON a.id=n.appointment_id AND a.workspace_id=n.workspace_id JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
    LEFT JOIN users u ON u.id=n.author_id AND u.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.project_id=? AND n.appointment_id IN (${ids.map(() => '?').join(',')})${own.sql} ORDER BY n.id`, [scope.workspaceId, scope.projectId, ...ids, ...own.args]);
  const out = new Map();
  for (const r of rows) { const list = out.get(Number(r.appointment_id)) || []; list.push({ id: Number(r.id), appointment_id: Number(r.appointment_id), body: r.body, source: r.source, author: r.author || (r.author_id == null ? 'Workflow' : `User ${r.author_id}`), author_id: r.author_id == null ? null : Number(r.author_id), created_at: isoOrNull(r.created_at) }); out.set(Number(r.appointment_id), list); }
  return out;
}
export async function addNote(scope, input) {
  const body = str(input.body, { max: 2000, min: 1, label: 'Note' });
  return tx(async (db) => {
    const own = await contactOwnSql(scope, 'c');
    const a = await db.get(`SELECT a.id, a.title FROM crm_appointments a JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=? AND a.project_id=?${own.sql} FOR UPDATE`, [idOf(input.appointment_id, 'Appointment'), scope.workspaceId, scope.projectId, ...own.args]);
    if (!a) fail(404, 'Appointment not found');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_appointment_notes WHERE appointment_id=? AND workspace_id=?', [a.id, scope.workspaceId])).n) >= 200) fail(400, 'An appointment holds up to 200 notes');
    const r = await db.run('INSERT INTO crm_appointment_notes (workspace_id, project_id, appointment_id, author_id, source, body) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, a.id, scope.userId ?? null, input.source === 'workflow' ? 'workflow' : 'person', body]);
    await activity(db, scope, 'appointment.note_added', a.id, a.title);
    return { id: r.insertId, appointment_id: Number(a.id) };
  });
}
// The author, or an owner or admin (the tool passes manager), removes a note.
export async function deleteNote(scope, input, { manager = false } = {}) {
  return tx(async (db) => {
    const own = await contactOwnSql(scope, 'c');
    const n = await db.get(`SELECT n.* FROM crm_appointment_notes n JOIN crm_appointments a ON a.id=n.appointment_id AND a.workspace_id=n.workspace_id JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id WHERE n.id=? AND n.workspace_id=? AND n.project_id=?${own.sql} FOR UPDATE`, [idOf(input.note_id, 'Note'), scope.workspaceId, scope.projectId, ...own.args]);
    if (!n) fail(404, 'Note not found');
    if (!manager && (n.author_id == null || Number(n.author_id) !== Number(scope.userId))) fail(403, 'Only the author, an owner or an admin can remove a note.');
    await db.run('DELETE FROM crm_appointment_notes WHERE id=? AND workspace_id=?', [n.id, scope.workspaceId]);
    await activity(db, scope, 'appointment.note_removed', n.appointment_id, '');
    return { removed: true };
  });
}

// ---------- activity log filtered to calendars (F-223) ----------
export async function calendarActivity(scope, { calendar_id = null, limit = 100 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const base = "a.workspace_id=? AND a.project_id=? AND (a.action LIKE 'calendar.%' OR a.action LIKE 'appointment.%' OR a.action LIKE 'calendar_connection.%')";
  let sql = base; const args = [scope.workspaceId, scope.projectId];
  if (calendar_id) {
    const c = await cal.ownedCalendarRow(reader, scope, calendar_id, false, { deleted: true });
    sql += " AND ((a.action LIKE 'calendar.%' AND a.entity_id=?) OR (a.action LIKE 'appointment.%' AND a.entity_id IN (SELECT id FROM crm_appointments WHERE calendar_id=? AND workspace_id=?)))";
    args.push(c.id, c.id, scope.workspaceId);
  }
  const rows = await q(`SELECT a.id, a.action, a.entity_id, a.detail, a.created_at, a.actor_id, u.email AS actor FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id WHERE ${sql} ORDER BY a.id DESC LIMIT ${lim}`, args);
  return rows.map((r) => ({ id: Number(r.id), action: r.action, entity_id: r.entity_id == null ? null : Number(r.entity_id), detail: r.detail, at: isoOrNull(r.created_at), actor: r.actor || (r.actor_id == null ? 'System' : `User ${r.actor_id}`) }));
}

// ---------- troubleshooter (D-A2-035) ----------
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export async function troubleshoot(scope, input) {
  let row = await cal.ownedCalendarRow(reader, scope, input.calendar_id, false, { deleted: true });
  const c = cal.safeCalendar(row);
  const date = input.date ? cal.validDate(String(input.date)) : null;
  const weekday = date ? new Date(`${date}T12:00:00Z`).getUTCDay() : null;
  const windows = c.availability.length;
  const members = await q('SELECT m.user_id, m.availability, u.email, u.deactivated_at FROM crm_calendar_members m JOIN users u ON u.id=m.user_id AND u.workspace_id=m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND m.calendar_id=? ORDER BY m.user_id', [scope.workspaceId, scope.projectId, row.id]);
  const conns = await q('SELECT user_id, provider, status, last_error FROM crm_calendar_connections WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const connOf = (uid) => conns.filter((k) => Number(k.user_id) === Number(uid));
  const bad = (uid) => connOf(uid).find((k) => k.status !== 'active');
  const st = await cal.calSettingsOf(reader, scope.workspaceId, scope.projectId);
  const owner = row.owner_user_id ? connOf(row.owner_user_id)[0] : null;
  const blocks = Number((await one('SELECT COUNT(*) AS n FROM crm_calendar_blocks WHERE workspace_id=? AND calendar_id=? AND end_ms>?', [scope.workspaceId, row.id, Date.now()])).n);
  const facts = {
    deleted: !!row.deleted_at, active: !!row.active, windows, date, weekdayName: weekday == null ? '' : DAY_NAMES[weekday], dayOpen: weekday == null ? true : c.availability.some((w) => w.day === weekday),
    team: cal.TEAM_TYPES.includes(row.calendar_type), members: members.length,
    memberRows: members.map((m) => ({ email: m.email, active: !m.deactivated_at, ownHours: !!m.availability, dayOpen: weekday == null || !m.availability || cal.safeCalendar({ ...row, availability: m.availability }).availability.some((w) => w.day === weekday), externalError: bad(m.user_id)?.last_error || (bad(m.user_id) ? bad(m.user_id).status : '') })),
    ownerConnection: owner ? { ok: owner.status === 'active', provider: owner.provider, error: owner.last_error || owner.status } : null,
    leadMinutes: Number(row.lead_minutes), blocks, maxPerDay: Number(row.max_per_day), crossCheck: !!st.check_conflicts && !!row.owner_user_id,
    countOpenDays: !!c.count_open_days,
  };
  if (Number(row.max_advance_days) > 0) facts.windowEnds = R.lastBookableDate({ availability: c.availability, tz: row.timezone, nowMs: Date.now(), days: Number(row.max_advance_days), countOpenDays: !!c.count_open_days });
  if (row.range_end && cal.localDate(Date.now(), row.timezone) > row.range_end) facts.rangeProblem = 'The last bookable date has passed, so nothing can be booked.';
  if (date) { // W3.2 D-A2-021: a date with its own hours is judged by them, not by the weekly hours
    const withHours = await cal.withDateHours(reader, row);
    if ((withHours._dateHours || []).length) { facts.dayOpen = R32.windowsForDate(c.availability, withHours._dateHours, date).length > 0; row = withHours; }
  }
  if (date && row.active && !row.deleted_at) {
    const slots = await cal.availability(row, date).catch((e) => { if (e.crm) return null; throw e; });
    facts.slots = slots ? slots.items.length : null;
    facts.dayFull = !!slots?.full;
    if (input.time) {
      try { const iso = cal.localToIso(date, String(input.time), row.timezone); facts.reason = cal.scheduleProblem(row, Date.parse(iso)); } catch (e) { if (!e.crm) throw e; facts.reason = e.message; }
    }
  }
  return { calendar: { id: Number(row.id), name: row.name }, date, findings: R.explain(facts) };
}

// ---------- embed codes (D-A2-033) ----------
export async function embedInfo(scope, calendarId, origin = config.appUrl) {
  const row = await cal.ownedCalendarRow(reader, scope, calendarId);
  const key = await cal.bookingKeyOf(reader, scope.workspaceId);
  const all = (await cal.listCalendars(scope)).filter((c) => c.slug && c.active).map((c) => c.slug);
  const origins = cal.safeCalendar(row).embed_origin_list;
  return { snippets: guard(() => R.embedSnippets(origin, { token: row.token, key: key || '', slugs: all })), origins, can_frame: origins.length > 0, frame_policy: R.frameAncestors(origins, true) };
}

// ---------- the workflow steps (D-A2-101, D-A2-030) ----------
// A deterministic booking key from the run and step, so a re-run of the same step finds its booking and never books twice.
const keyFor = (run, step) => { const h = crypto.createHash('sha256').update(`wf:${run.id}:${step.id}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };
export async function findNextSlot(calRow, { afterDays = 0, window = 'any', maxDays = 21 } = {}) {
  const today = cal.localDate(Date.now(), calRow.timezone);
  for (let i = Math.max(0, afterDays); i <= afterDays + maxDays; i++) {
    const day = new Date(Date.parse(`${today}T12:00:00Z`) + i * 86400000).toISOString().slice(0, 10);
    const slots = await cal.availability(calRow, day);
    const pick = slots.items.find((s) => {
      if (window === 'any' || !s.start_at) return true;
      const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: calRow.timezone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(s.start_at)));
      return window === 'morning' ? hour < 12 : hour >= 12;
    });
    if (pick) return pick;
  }
  return null;
}
export async function workflowBook(db, scope, run, step, contact, cfg, { dry = false } = {}) {
  const c = await db.get('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1 AND deleted_at IS NULL', [Number(cfg.calendar_id) || 0, scope.workspaceId, scope.projectId]);
  if (!c) return { skip: 'Book appointment: that calendar is not active in this project' };
  const key = keyFor(run, step);
  const prev = await db.get('SELECT id, start_ms FROM crm_appointments WHERE calendar_id=? AND request_key=? AND workspace_id=?', [c.id, key, scope.workspaceId]);
  if (prev) return { ok: `Already booked (appointment ${prev.id}); nothing new was made`, appointment_id: Number(prev.id) };
  const afterDays = Math.max(0, Math.min(365, Number(cfg.after_days) || 0));
  const window = ['morning', 'afternoon'].includes(cfg.window) ? cfg.window : 'any';
  const slot = await findNextSlot(c, { afterDays, window });
  if (!slot) return { skip: `Book appointment: no open time on ${c.name} in the next ${afterDays + 21} days` };
  if (dry) return { ok: `Would book ${c.name} at ${slot.start_at}`, dry: true };
  const out = await cal.bookInTx(db, scope, { calendar_id: c.id, contact_id: contact.id, start_at: slot.start_at, request_key: key, title: cfg.title ? String(cfg.title).slice(0, 160) : undefined, notes: 'Booked by a workflow' });
  return { ok: `Booked ${c.name} at ${slot.start_at}`, appointment_id: Number(out.id), start_at: slot.start_at };
}
export async function workflowNote(db, scope, ctx, cfg, { dry = false } = {}) {
  const a = ctx.appointment_id ? await db.get('SELECT id, title FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [Number(ctx.appointment_id) || 0, scope.workspaceId, scope.projectId])
    : ctx.contact_id ? await db.get("SELECT id, title FROM crm_appointments WHERE contact_id=? AND workspace_id=? AND project_id=? AND status<>'cancelled' ORDER BY ABS(start_ms - ?) LIMIT 1", [ctx.contact_id, scope.workspaceId, scope.projectId, Date.now()]) : null;
  if (!a) return { skip: 'No appointment for this contact' };
  const body = String(cfg.body || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  if (!body) return { skip: 'Empty note' };
  if (dry) return { ok: `Would add a note to appointment ${a.id}` };
  await db.run('INSERT INTO crm_appointment_notes (workspace_id, project_id, appointment_id, author_id, source, body) VALUES (?,?,?,NULL,?,?)', [scope.workspaceId, scope.projectId, a.id, 'workflow', body]);
  await activity(db, scope, 'appointment.note_added', a.id, a.title);
  return { ok: `Note added to appointment ${a.id}` };
}
