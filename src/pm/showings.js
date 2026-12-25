// src/pm/showings.js — Property Management RF7: showings and open houses (spec route 14, Flow 3 "Showings" and
// "Feedback", migration 222). Every showing is an appointment booked on a CRM calendar (src/crm/calendar.js, the
// double-booking lock) and one rf_showings row per appointment; it starts requested and waits on the seller, who answers
// on the showing card (src/pm/seller-card.js) or tells staff, who record it. Feedback is typed by staff and rolled up per
// property. Nothing is sent. The vocabulary first, then the store.
import { q, one } from '../db.js';
import { fail, str, idOf, activity } from '../crm/store.js';
import { writeLog, retryTx, BUSINESS_TZ } from '../field/store.js';
import * as cal from '../crm/calendar.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { PREP_TYPE } from './listing-prep.js';

export const SHOWING_KINDS = ['showing', 'open_house'];
export const KIND_LABELS = { showing: 'Showing', open_house: 'Open house' };
export const SHOWING_STATUSES = ['requested', 'approved', 'declined', 'done', 'canceled'];
export const STATUS_LABELS = { requested: 'Waiting on the seller', approved: 'Approved', declined: 'Declined', done: 'Done', canceled: 'Canceled' };
export const PRICE_VIEWS = ['low', 'fair', 'high'];
export const PRICE_LABELS = { low: 'Priced low', fair: 'Priced about right', high: 'Priced high' };
export const LOG = 'listing';

const blank = (v) => v == null || String(v).trim() === '';
export function kindOf(v) {
  if (blank(v)) return 'showing';
  const s = String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!SHOWING_KINDS.includes(s)) fail(400, 'Kind must be showing or open house');
  return s;
}
export function ratingOf(v) {
  if (blank(v)) return null;
  const n = Number(String(v).trim());
  if (!Number.isInteger(n) || n < 1 || n > 5) fail(400, 'Rating must be a whole number from 1 to 5');
  return n;
}
export function priceViewOf(v) {
  if (blank(v)) return null;
  const s = String(v).trim().toLowerCase();
  if (!PRICE_VIEWS.includes(s)) fail(400, 'Price view must be one of: low, fair, high');
  return s;
}
// The roll-up of a property's feedback rows: how many, how many rated, the average rating to one decimal, price views.
export function rollup(rows) {
  const price = { low: 0, fair: 0, high: 0 };
  let sum = 0; let rated = 0;
  for (const r of rows) {
    if (r.rating != null) { sum += Number(r.rating); rated += 1; }
    if (r.price_view && price[r.price_view] !== undefined) price[r.price_view] += 1;
  }
  return { count: rows.length, rated, avg_rating: rated ? (Math.round((sum * 10) / rated) / 10).toFixed(1) : null, price };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The showing's day on its calendar's clock (BUSINESS_TZ when the calendar is gone): a 20:30 EDT showing is 00:30Z the
// next day, and the Job Log names the day the seller and the page see.
const dayOf = (v, tz) => cal.localDate(new Date(v).getTime(), tz || BUSINESS_TZ);
const kindWord = (k) => KIND_LABELS[k].toLowerCase();

async function liveProperty(scope, id) {
  const pid = idOf(id, 'Property');
  await requirePropertyAccess(scope, pid);
  const p = await one('SELECT id, name, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
  if (!p) fail(404, 'Property not found');
  if (p.archived_at) fail(409, 'This property is archived. Restore it first.');
  return { id: Number(p.id), name: p.name };
}
async function contactOf(scope, id) {
  const c = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(id, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  return { id: Number(c.id), name: c.name };
}
async function sellerOf(scope, propertyId) {
  const r = await one(`SELECT r.contact_id FROM pm_contact_roles r JOIN crm_contacts c ON c.id=r.contact_id AND c.archived_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? AND r.property_id=? AND r.role='seller' ORDER BY r.id LIMIT 1`, [scope.workspaceId, scope.projectId, propertyId]);
  return r ? Number(r.contact_id) : null;
}
// The property's newest live Listing prep job, which carries the showing's Job Log lines; none = a project-level line.
async function prepJobOf(db, scope, propertyId) {
  const j = await db.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND property_id=? AND type=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id DESC LIMIT 1', [scope.workspaceId, scope.projectId, propertyId, PREP_TYPE]);
  return j ? Number(j.id) : null;
}
// The appointment is the source of truth for a showing's time and whether it still stands: staff can reschedule or cancel
// it on the calendar (src/crm/calendar.js), and so can the public manage link, and neither knows about rf_showings. So a
// locked showing row reads its appointment (locked too, inside the caller's retryTx; the calendar code never locks a
// showing, and requestShowing's appointment-then-showing order can only deadlock, which retryTx retries), takes the
// appointment's times, refreshes the stored copy when it drifted, and carries appointment_status for answerShowing. The
// calendar's time zone is a plain read (the calendar row is the booking lock's, never ours).
export async function withAppointment(db, row) {
  const ap = await db.get('SELECT calendar_id, workspace_id, project_id, start_ms, end_ms, status FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [row.appointment_id, row.workspace_id, row.project_id]);
  row.timezone = null; row.appointment_status = null;
  if (!ap) return row;
  const z = await db.get('SELECT timezone FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [ap.calendar_id, ap.workspace_id, ap.project_id]);
  row.timezone = z ? z.timezone : null;
  row.appointment_status = ap.status;
  const start = new Date(Number(ap.start_ms)); const end = new Date(Number(ap.end_ms));
  if (start.getTime() !== new Date(row.starts_at).getTime() || end.getTime() !== new Date(row.ends_at).getTime()) {
    await db.run('UPDATE rf_showings SET starts_at=?, ends_at=? WHERE id=? AND workspace_id=? AND project_id=?', [start, end, row.id, row.workspace_id, row.project_id]);
    row.starts_at = start; row.ends_at = end;
  }
  return row;
}
// Reads take the same view without writing: the appointment's times when it exists, and a showing still open (requested or
// approved) whose appointment was canceled on the calendar reads as canceled. The SQL pieces need the aliases s and ap.
export const LIVE_START_MS = 'COALESCE(ap.start_ms, UNIX_TIMESTAMP(s.starts_at) * 1000)';
export const LIVE_END_MS = 'COALESCE(ap.end_ms, UNIX_TIMESTAMP(s.ends_at) * 1000)';
export const LIVE_COLS = 'ap.start_ms AS ap_start_ms, ap.end_ms AS ap_end_ms, ap.status AS ap_status';
export function liveOf(r) {
  const startsAt = r.ap_start_ms != null ? new Date(Number(r.ap_start_ms)) : new Date(r.starts_at);
  const endsAt = r.ap_end_ms != null ? new Date(Number(r.ap_end_ms)) : new Date(r.ends_at);
  const status = r.ap_status === 'cancelled' && ['requested', 'approved'].includes(r.status) ? 'canceled' : r.status;
  return { startsAt, endsAt, status };
}
async function lockShowing(db, scope, id) {
  const row = await db.get('SELECT s.*, p.name AS property_name FROM rf_showings s JOIN pm_properties p ON p.id=s.property_id WHERE s.id=? AND s.workspace_id=? AND s.project_id=? FOR UPDATE', [idOf(id, 'Showing'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Showing not found');
  await requirePropertyAccess(scope, row.property_id, 'Showing not found');
  return withAppointment(db, row);
}
const out = (row, status) => ({ id: Number(row.id), job_id: row.job_id == null ? null : Number(row.job_id), property_id: Number(row.property_id), status, appointment_id: Number(row.appointment_id) });

// ---------- booking ----------
// Every showing is an appointment on a CRM calendar (the double-booking lock), on the buyer's agent's contact when one is
// picked, else on the property's seller: the calendar books every appointment on a contact. The page carries a fresh
// request_key, so a double tap books once and the showing row is INSERT IGNORE on (project_id, appointment_id, kind); the
// same key with the other kind is a 409.
export async function requestShowing(scope, input = {}) {
  const kind = kindOf(input.kind);
  const p = await liveProperty(scope, input.property_id);
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing booking key. Reload the page and try again.');
  const agentContact = input.agent_contact_id == null || String(input.agent_contact_id).trim() === '' ? null : await contactOf(scope, input.agent_contact_id);
  const agentName = str(input.agent_name, { max: 120, label: "Buyer's agent" }) || (agentContact ? agentContact.name.slice(0, 120) : '');
  if (kind === 'showing' && !agentName) fail(400, "Type the buyer's agent or pick their contact");
  const contactId = agentContact ? agentContact.id : await sellerOf(scope, p.id);
  if (!contactId) fail(400, "Add the seller on the property page (People, role seller), or pick the agent's contact: the calendar books every appointment on a contact");
  const calendar = await cal.readCalendar(scope, input.calendar_id);
  const startAt = String(input.start_at ?? '').trim() || cal.localToIso(input.date, input.time, calendar.timezone);
  const appt = await cal.bookAppointment(scope, {
    calendar_id: calendar.id, contact_id: contactId, start_at: startAt, request_key: input.request_key,
    title: `${KIND_LABELS[kind]}: ${p.name}`, notes: str(input.notes, { max: 2000, label: 'Notes' }),
    ...(input.duration_minutes != null && String(input.duration_minutes).trim() !== '' ? { duration_minutes: input.duration_minutes } : {}),
  });
  return retryTx(async (db) => {
    // The calendar's replay check hashes the contact and the time, not the title, so a key replayed with the other kind
    // returns the same appointment. One appointment carries one showing: lock it (the order is appointment, then showing
    // row) and refuse a second kind, or both rows would share a slot that a decline on either one releases.
    await db.get('SELECT id FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [appt.id, scope.workspaceId, scope.projectId]);
    const other = await db.get('SELECT kind FROM rf_showings WHERE workspace_id=? AND project_id=? AND appointment_id=? AND kind<>? LIMIT 1', [scope.workspaceId, scope.projectId, appt.id, kind]);
    if (other) fail(409, 'This booking key was already used for a different appointment');
    const jobId = await prepJobOf(db, scope, p.id);
    const r = await db.run(`INSERT IGNORE INTO rf_showings (workspace_id, project_id, property_id, job_id, appointment_id, kind, starts_at, ends_at, agent_name, agent_contact_id, status, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,'requested',?)`, [scope.workspaceId, scope.projectId, p.id, jobId, appt.id, kind, new Date(appt.start_at), new Date(appt.end_at), agentName, agentContact ? agentContact.id : null, scope.userId ?? null]);
    const row = await db.get('SELECT * FROM rf_showings WHERE workspace_id=? AND project_id=? AND appointment_id=? AND kind=?', [scope.workspaceId, scope.projectId, appt.id, kind]);
    if (Number(row.property_id) !== p.id) fail(409, 'That appointment is already a showing of another property');
    if (r.affectedRows) {
      await writeLog(db, scope, jobId, LOG, `${KIND_LABELS[kind]} requested at "${p.name}" on ${dayOf(appt.start_at, calendar.timezone)}${agentName ? ` with ${agentName}` : ''}; waiting on the seller`);
      await activity(db, scope, 'pm.showing.requested', row.id, p.name);
    }
    return { id: Number(row.id), property_id: p.id, appointment_id: Number(appt.id), status: row.status, replay: !r.affectedRows };
  });
}

// ---------- the seller's answer (staff here, the card in src/pm/seller-card.js) ----------
// row: the rf_showings row with property_name, brought up to date by withAppointment, locked by the caller inside its retryTx.
export async function answerShowing(db, scope, row, input = {}, via = 'staff') {
  const decision = String(input.decision ?? '').trim().toLowerCase();
  if (!['approve', 'decline'].includes(decision)) fail(400, 'Answer approve or decline');
  const note = str(input.note, { max: 300, label: 'Note' });
  if (row.status === 'approved' || row.status === 'declined') fail(409, 'This showing was already answered');
  if (row.status !== 'requested') fail(409, 'This showing is no longer waiting on an answer');
  if (row.appointment_status === 'cancelled') fail(409, "This showing's appointment was canceled on the calendar");
  if (new Date(row.starts_at).getTime() <= Date.now()) fail(409, 'This showing time has passed');
  const status = decision === 'approve' ? 'approved' : 'declined';
  await db.run('UPDATE rf_showings SET status=?, seller_decided_at=NOW(3), seller_note=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, note, row.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, row.job_id == null ? null : Number(row.job_id), LOG, `Seller ${status} the ${kindWord(row.kind)} at "${row.property_name}" on ${dayOf(row.starts_at, row.timezone)} (${via === 'portal' ? 'from the showing card' : 'recorded by staff'})`);
  await activity(db, scope, `pm.showing.${status}`, row.id, `${row.property_name} (${via})`);
  return out(row, status);
}
// A declined or canceled showing gives its time back to the calendar. After the showing's own commit: a failure here
// (an appointment already canceled by hand) leaves the showing's answer standing.
export async function releaseSlot(scope, appointmentId, status = 'cancelled') {
  if (!Number(appointmentId)) return;
  await cal.setAppointmentStatus(scope, { appointment_id: appointmentId, status }).catch((e) => { if (!e.crm) throw e; });
}
export async function decideShowing(scope, input = {}) {
  const r = await retryTx(async (db) => answerShowing(db, scope, await lockShowing(db, scope, input.showing_id), input, 'staff'));
  if (r.status === 'declined') await releaseSlot(scope, r.appointment_id);
  return r;
}
const STATUS_MOVES = { done: ['approved'], canceled: ['requested', 'approved'] };
export async function setShowingStatus(scope, input = {}) {
  const status = String(input.status ?? '').trim().toLowerCase();
  if (!STATUS_MOVES[status]) fail(400, 'Mark a showing done or canceled');
  const r = await retryTx(async (db) => {
    const row = await lockShowing(db, scope, input.showing_id);
    if (!STATUS_MOVES[status].includes(row.status)) fail(409, status === 'done' ? 'Only an approved showing can be marked done' : 'This showing is already closed');
    await db.run('UPDATE rf_showings SET status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, row.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, row.job_id == null ? null : Number(row.job_id), LOG, `${KIND_LABELS[row.kind]} at "${row.property_name}" on ${dayOf(row.starts_at, row.timezone)} marked ${status}`);
    await activity(db, scope, `pm.showing.${status}`, row.id, row.property_name);
    return out(row, status);
  });
  await releaseSlot(scope, r.appointment_id, status === 'done' ? 'showed' : 'cancelled');
  return r;
}

// ---------- feedback ----------
export async function addFeedback(scope, input = {}) {
  const rating = ratingOf(input.rating); const price = priceViewOf(input.price_view);
  const note = str(input.note, { max: 2000, label: 'Feedback' });
  if (rating == null && !price && !note) fail(400, 'Give a rating, a price view or a note');
  return retryTx(async (db) => {
    const row = await lockShowing(db, scope, input.showing_id);
    if (!['approved', 'done'].includes(row.status)) fail(409, 'Feedback goes on an approved or done showing');
    const r = await db.run('INSERT INTO rf_showing_feedback (workspace_id, project_id, showing_id, rating, price_view, note, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, row.id, rating, price, note, scope.userId ?? null]);
    await writeLog(db, scope, row.job_id == null ? null : Number(row.job_id), LOG, `Feedback recorded on the ${kindWord(row.kind)} at "${row.property_name}" on ${dayOf(row.starts_at, row.timezone)}`);
    await activity(db, scope, 'pm.showing.feedback', r.insertId, row.property_name);
    return { id: Number(r.insertId), showing_id: Number(row.id), property_id: Number(row.property_id) };
  });
}

// ---------- reads ----------
const whenOf = (startsAt, tz) => cal.localLabel(new Date(startsAt).toISOString(), tz || BUSINESS_TZ);
export async function listShowings(scope, input = {}) {
  const pf = await propertyFilterSql(scope, 's.property_id');
  const where = ['s.workspace_id=?', 's.project_id=?']; const args = [scope.workspaceId, scope.projectId];
  if (input.property_id != null && String(input.property_id).trim() !== '') {
    const pid = idOf(input.property_id, 'Property');
    await requirePropertyAccess(scope, pid);
    where.push('s.property_id=?'); args.push(pid);
  }
  const when = ['upcoming', 'past', 'all'].includes(input.when) ? input.when : 'upcoming';
  if (when !== 'all') { where.push(`${LIVE_END_MS} ${when === 'upcoming' ? '>=' : '<'} ?`); args.push(Date.now()); }
  const rows = await q(`SELECT s.*, ${LIVE_COLS}, p.name AS property_name, c.timezone, (SELECT COUNT(*) FROM rf_showing_feedback f WHERE f.showing_id=s.id) AS feedback
    FROM rf_showings s JOIN pm_properties p ON p.id=s.property_id LEFT JOIN crm_appointments ap ON ap.id=s.appointment_id LEFT JOIN crm_calendars c ON c.id=ap.calendar_id
    WHERE ${where.join(' AND ')}${pf.sql} ORDER BY ${LIVE_START_MS} ${when === 'past' ? 'DESC' : 'ASC'}, s.id LIMIT 300`, [...args, ...pf.args]);
  return rows.map((r) => {
    const live = liveOf(r);
    return {
      id: Number(r.id), property_id: Number(r.property_id), property_name: r.property_name, kind: r.kind, kind_label: KIND_LABELS[r.kind] || r.kind,
      starts_at: live.startsAt.toISOString(), ends_at: live.endsAt.toISOString(), when: whenOf(live.startsAt, r.timezone), agent_name: r.agent_name || '',
      status: live.status, status_label: STATUS_LABELS[live.status] || live.status, seller_decided_at: r.seller_decided_at || null, feedback: Number(r.feedback), job_id: r.job_id == null ? null : Number(r.job_id),
    };
  });
}
export async function feedbackFor(scope, propertyId) {
  const pid = idOf(propertyId, 'Property');
  await requirePropertyAccess(scope, pid);
  const rows = await q(`SELECT f.id, f.showing_id, f.rating, f.price_view, f.note, s.starts_at, s.ends_at, ${LIVE_COLS}, s.agent_name, c.timezone
    FROM rf_showing_feedback f JOIN rf_showings s ON s.id=f.showing_id LEFT JOIN crm_appointments ap ON ap.id=s.appointment_id LEFT JOIN crm_calendars c ON c.id=ap.calendar_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.property_id=? ORDER BY f.id LIMIT 500`, [scope.workspaceId, scope.projectId, pid]);
  return rows.map((f) => ({ id: Number(f.id), showing_id: Number(f.showing_id), rating: f.rating == null ? null : Number(f.rating), price_view: f.price_view || null,
    price_label: f.price_view ? PRICE_LABELS[f.price_view] : '', note: f.note || '', when: whenOf(liveOf(f).startsAt, f.timezone), agent_name: f.agent_name || '' }));
}
