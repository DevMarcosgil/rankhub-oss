// src/crm/mobile-k.js - lane K: the phone screens for the office and the crew (GHL-184, GHL-250, GHL-258/259, D-A6-106, D-A6-113,
// D-A6-114). Read-mostly. Nothing here sends to a customer, calls an outside service or uses AI; every figure is a stored row.
// Flags in config.crm (all default off): mobileHome, mobileInvoices, mobileAppointment, mobileContactFiles, mobileNotifyCheck.
// Every query carries workspace_id and project_id. Money (invoice amounts, pipeline value, revenue) is returned only with
// moneyView; without it the keys are absent, not zeroed.
import { config } from '../config.js';
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, dealVisibilitySql } from './store.js';
import * as calendar from './calendar-w31.js';
import { contactOwnSql } from '../field/job-access.js';
import * as files from '../field/files.js';
import * as push from './push.js';
import * as team from '../field/team.js';

export const mobileOn = (key) => config.crm?.[key] === true;
const n = (v) => Number(v || 0);
export const CONTACT_FILE_MAX = 50;

// ---------- the phone home: quick-action tiles ----------
// needs: 'money' tiles are hidden from a login without money.view. Order here is the default order.
export const TILES = [
  { key: 'add-lead', label: 'New lead', path: '/crm/contacts', hint: 'Add a contact', needs: null },
  { key: 'appointments', label: 'Appointments', path: '/crm/calendars', hint: 'Calendar', needs: null },
  { key: 'invoices', label: 'Invoices', path: '/crm/mobile/invoices', hint: 'Unpaid and recent', needs: 'money', flag: 'mobileInvoices' },
  { key: 'tasks', label: 'Tasks', path: '/crm/tasks', hint: 'Due today', needs: null },
  { key: 'inbox', label: 'Inbox', path: '/crm/conversations', hint: 'Messages', needs: null },
  { key: 'deals', label: 'Deals', path: '/crm/opportunities', hint: 'Pipeline', needs: null },
  { key: 'notifications', label: 'Notifications', path: '/crm/mobile/notifications', hint: 'Check this phone', needs: null, flag: 'mobileNotifyCheck' },
  { key: 'photos', label: 'Camera', path: '/field/camera', hint: 'Job photos', needs: null },
];
const TILE_KEYS = new Set(TILES.map((t) => t.key));
export const DEFAULT_PINS = ['add-lead', 'appointments', 'invoices', 'tasks'];

// Pure: the tiles to show. Pins (in order) when there are any, else the default four. A tile the login may not see, or whose
// screen is switched off, never shows (a pinned one that later became unavailable is skipped, not an error).
export function pickTiles(pins, { moneyView = false, flags = config.crm || {} } = {}) {
  const ok = (t) => (t.needs !== 'money' || moneyView) && (!t.flag || flags[t.flag] === true);
  const byKey = new Map(TILES.map((t) => [t.key, t]));
  const wanted = (Array.isArray(pins) && pins.length ? pins : DEFAULT_PINS).filter((k) => byKey.has(k));
  const out = wanted.map((k) => byKey.get(k)).filter(ok);
  return out.length ? out : TILES.filter(ok).slice(0, 4);
}
export async function getPins(scope) {
  return (await q('SELECT tile_key FROM crm_mobile_pins WHERE workspace_id=? AND project_id=? AND user_id=? ORDER BY position, tile_key', [scope.workspaceId, scope.projectId, scope.userId])).map((r) => r.tile_key);
}
// Replaces this person's pins with the given keys (unknown keys dropped, at most 8). Own rows only.
export async function savePins(scope, keys) {
  const list = [...new Set([].concat(keys ?? []).map(String).filter((k) => TILE_KEYS.has(k)))].slice(0, 8);
  await tx(async (db) => {
    await db.run('DELETE FROM crm_mobile_pins WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]);
    for (let i = 0; i < list.length; i++) await db.run('INSERT INTO crm_mobile_pins (workspace_id, project_id, user_id, tile_key, position) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, list[i], i]);
  });
  return { pins: list };
}

// ---------- the phone home: widgets ----------
// Next 24 hours of appointments (start_ms from one hour ago so a visit that just started still shows), tasks due by the end
// of today that are not done, and, with moneyView, the open pipeline value and the unpaid balance. now is injected for tests.
export async function homeData(scope, { moneyView = false, now = Date.now() } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const ownC = await contactOwnSql(scope, 'c');
  const apptRows = await q(`SELECT a.id, a.title, a.start_ms, a.end_ms, a.status, a.assigned_user_id, a.job_id, c.name AS contact_name, cal.name AS calendar_name, cal.timezone AS calendar_tz
    FROM crm_appointments a JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id LEFT JOIN crm_calendars cal ON cal.id=a.calendar_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.status IN ('confirmed','showed') AND a.start_ms>=? AND a.start_ms<?${ownC.sql} ORDER BY a.start_ms LIMIT 200`, [W, P, now - 3600000, now + 86400000, ...ownC.args]);
  // A jobs.assigned_only login sees a visit only on its own jobs (appointments with no job stay), as the field calendar does.
  const appts = (await team.filterByJob(scope, apptRows, 'job_id', { keepNull: true })).slice(0, 20);
  const mask = moneyView ? (x) => x : team.maskMoneyText;
  const endOfDay = new Date(now); endOfDay.setUTCHours(23, 59, 59, 999);
  const tasks = n((await one(`SELECT COUNT(*) AS n FROM crm_tasks t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND t.project_id=? AND t.completed_at IS NULL AND t.due_at IS NOT NULL AND t.due_at<=?${ownC.sql}`, [W, P, endOfDay, ...ownC.args])).n);
  const out = { appointments: appts.map((a) => ({ id: Number(a.id), title: mask(a.title || a.calendar_name || 'Appointment'), contact_name: a.contact_name, start_ms: n(a.start_ms), end_ms: n(a.end_ms), status: a.status, timezone: a.calendar_tz || null })), tasks_due: tasks };
  if (moneyView) {
    // Same rules as the CRM dashboard: open = deal status (not stage kind), denied pipelines and hidden jobs left out, and a login
    // limited to its own records sees only its own deals and the invoices on its own contacts.
    const vis = await dealVisibilitySql(scope, 'o');
    const pipe = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(o.amount_cents),0) AS cents FROM crm_opportunities o
      WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status='open'${vis.sql}`, [W, P, ...vis.args]);
    const owed = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(d.total_cents - d.paid_cents - COALESCE(d.credited_cents,0)),0) AS cents FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
      WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial')${ownC.sql}`, [W, P, ...ownC.args]);
    out.pipeline = { open_deals: n(pipe.n), value_cents: n(pipe.cents) };
    out.unpaid = { invoices: n(owed.n), balance_cents: n(owed.cents) };
  }
  return out;
}

// ---------- invoices on the phone (GHL-184) ----------
export const INVOICE_VIEWS = { unpaid: ['issued', 'partial'], paid: ['paid'], draft: ['draft'] };
export async function phoneInvoices(scope, { view = 'unpaid', limit = 30 } = {}) {
  const statuses = INVOICE_VIEWS[view] || INVOICE_VIEWS.unpaid;
  const ph = statuses.map(() => '?').join(',');
  const ownC = await contactOwnSql(scope, 'c');
  const rows = await q(`SELECT d.id, d.number, d.status, d.due_date, d.total_cents, d.paid_cents, COALESCE(d.credited_cents,0) AS credited_cents, d.contact_id, c.name AS contact_name, c.phone AS contact_phone
    FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN (${ph})${ownC.sql} ORDER BY d.due_date IS NULL, d.due_date, d.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, ...statuses, ...ownC.args, Math.min(Math.max(Number(limit) || 30, 1), 100)]);
  const today = new Date().toISOString().slice(0, 10);
  return { view: INVOICE_VIEWS[view] ? view : 'unpaid', invoices: rows.map((d) => {
    const due = d.due_date instanceof Date ? d.due_date.toISOString().slice(0, 10) : (d.due_date ? String(d.due_date).slice(0, 10) : null);
    return { id: Number(d.id), number: d.number || '(draft)', status: d.status, due_date: due, overdue: !!due && due < today && ['issued', 'partial'].includes(d.status), contact_id: Number(d.contact_id), contact_name: d.contact_name, tel: String(d.contact_phone || '').replace(/[^\d+]/g, ''),
      total_cents: n(d.total_cents), paid_cents: n(d.paid_cents), balance_cents: n(d.total_cents) - n(d.paid_cents) - n(d.credited_cents) };
  }) };
}

// ---------- the unified appointment screen (D-A6-114, GHL-258, GHL-259) ----------
const parseJson = (s, fallback) => { try { const v = JSON.parse(s); return v ?? fallback; } catch { return fallback; } };
export const APPT_TABS = ['details', 'attendees', 'answers', 'notes', 'activity', 'payments'];
export async function appointmentScreen(scope, id, { moneyView = false } = {}) {
  const ownC = await contactOwnSql(scope, 'c');
  const a = await one(`SELECT a.*, c.name AS contact_name, c.phone AS contact_phone, c.email AS contact_email, cal.name AS calendar_name, cal.timezone AS calendar_tz
    FROM crm_appointments a JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id LEFT JOIN crm_calendars cal ON cal.id=a.calendar_id AND cal.workspace_id=a.workspace_id
    WHERE a.id=? AND a.workspace_id=? AND a.project_id=?${ownC.sql}`, [idOf(id, 'Appointment'), scope.workspaceId, scope.projectId, ...ownC.args]);
  if (!a) fail(404, 'Appointment not found');
  if (a.job_id && !(await team.canSeeJob(scope, a.job_id))) fail(404, 'Appointment not found'); // jobs.assigned_only: not their job
  const mask = moneyView ? (x) => x : team.maskMoneyText; // free text may quote an amount
  const W = scope.workspaceId; const P = scope.projectId;
  const service = a.service_id ? await one('SELECT id, name, duration_minutes FROM crm_services WHERE id=? AND workspace_id=? AND project_id=?', [a.service_id, W, P]).catch(() => null) : null;
  const series = a.series_id ? await one('SELECT id, freq, interval_n, occurrences FROM crm_appointment_series WHERE id=? AND workspace_id=? AND project_id=?', [a.series_id, W, P]) : null;
  const staff = await q('SELECT u.id, u.name, u.email FROM crm_appointment_attendees t JOIN users u ON u.id=t.user_id AND u.workspace_id=t.workspace_id WHERE t.appointment_id=? AND t.workspace_id=? ORDER BY u.id', [a.id, W]);
  const assigned = a.assigned_user_id ? await one('SELECT id, name, email FROM users WHERE id=? AND workspace_id=?', [a.assigned_user_id, W]) : null;
  const answersRaw = parseJson(a.answers, {});
  const answers = Array.isArray(answersRaw) ? answersRaw.map((x) => ({ question: String(x?.question ?? x?.label ?? x?.key ?? ''), answer: String(x?.answer ?? x?.value ?? '') }))
    : Object.entries(answersRaw || {}).map(([k, v]) => ({ question: k, answer: typeof v === 'object' ? JSON.stringify(v) : String(v) }));
  const guests = parseJson(a.guests, []);
  // The appointment's own notes first, then the customer's notes. A private note shows only to its author and owner/admin; a note
  // on a deal shows only when the login may see that deal.
  const admin = scope.role === 'owner' || scope.role === 'admin';
  const dealVis = await dealVisibilitySql(scope, 'o');
  const apptNotes = (await calendar.notesFor(scope, [a.id])).get(Number(a.id)) || [];
  const contactNotes = await q(`SELECT nt.id, nt.body, nt.created_at, u.name AS author FROM crm_notes nt LEFT JOIN users u ON u.id=nt.actor_id AND u.workspace_id=nt.workspace_id
    WHERE nt.workspace_id=? AND nt.contact_id=?${admin ? '' : ' AND (nt.is_private=0 OR nt.actor_id=?)'}
    AND (nt.opportunity_id IS NULL OR EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.id=nt.opportunity_id AND o.workspace_id=nt.workspace_id${dealVis.sql})) ORDER BY nt.id DESC LIMIT 20`,
  [W, a.contact_id, ...(admin ? [] : [scope.userId ?? 0]), ...dealVis.args]);
  const notes = [...apptNotes.map((x) => ({ id: Number(x.id), body: x.body, author: x.author || '', created_at: x.created_at, kind: 'appointment' })),
    ...contactNotes.map((x) => ({ id: Number(x.id), body: x.body, author: x.author || '', created_at: x.created_at, kind: 'contact' }))];
  const activityRows = await q("SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? AND entity_id=? AND action LIKE 'appointment.%' ORDER BY id DESC LIMIT 30", [W, P, a.id]);
  const out = {
    id: Number(a.id), title: mask(a.title || a.calendar_name || 'Appointment'), status: a.status, source: a.source, start_ms: n(a.start_ms), end_ms: n(a.end_ms), timezone: a.calendar_tz || null, calendar: a.calendar_name || '', location_note: mask(a.notes || ''),
    contact: { id: Number(a.contact_id), name: a.contact_name, tel: String(a.contact_phone || '').replace(/[^\d+]/g, ''), email: a.contact_email || '' },
    service: service ? { id: Number(service.id), name: service.name, minutes: n(service.duration_minutes) } : null,
    series: series ? { id: Number(series.id), freq: series.freq, every: n(series.interval_n), occurrences: n(series.occurrences), index: n(a.series_index) } : null,
    job_id: a.job_id ? Number(a.job_id) : null, meeting_url: a.meeting_url || '',
    attendees: { assigned: assigned ? { id: Number(assigned.id), name: assigned.name || assigned.email } : null, staff: staff.map((s) => ({ id: Number(s.id), name: s.name || s.email })), guests: Array.isArray(guests) ? guests.map((g) => ({ name: String(g?.name ?? ''), email: String(g?.email ?? g ?? '') })) : [] },
    answers: answers.map((x) => ({ question: mask(x.question), answer: mask(x.answer) })), notes: notes.map((x) => ({ ...x, body: mask(x.body) })), activity: activityRows.map((r) => ({ action: r.action, detail: mask(r.detail), created_at: r.created_at })),
  };
  if (moneyView) {
    const docs = await q("SELECT id, number, status, total_cents, paid_cents, COALESCE(credited_cents,0) AS credited_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND contact_id=? AND status<>'void' ORDER BY id DESC LIMIT 10", [W, P, a.contact_id]);
    out.payments = docs.map((d) => ({ id: Number(d.id), number: d.number || '(draft)', status: d.status, total_cents: n(d.total_cents), paid_cents: n(d.paid_cents), balance_cents: n(d.total_cents) - n(d.paid_cents) - n(d.credited_cents) }));
    if (a.price_cents != null) out.price_cents = n(a.price_cents);
  }
  return out;
}

// ---------- the files tab on a contact (D-A6-113) ----------
async function contactOf(scope, id) {
  const own = await contactOwnSql(scope, 'c');
  const c = await one(`SELECT c.id, c.name, c.phone FROM crm_contacts c WHERE c.id=? AND c.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL AND c.merged_into_id IS NULL${own.sql}`, [idOf(id, 'Contact'), scope.workspaceId, scope.projectId, ...own.args]);
  if (!c) fail(404, 'Contact not found');
  return c;
}
const fileRow = (r, source, href) => ({ source, id: Number(r.id), filename: r.filename, mime: r.mime, bytes: n(r.bytes), created_at: r.created_at, href });
// One list: files on the contact, on each of the contact's deals, and on the contact's jobs (documents the login may read).
export async function contactFiles(scope, contactId, { projectQuery = '' } = {}) {
  const c = await contactOf(scope, contactId);
  const W = scope.workspaceId; const P = scope.projectId;
  const ownerOk = scope.role === 'owner' || scope.role === 'admin';
  const own = (await q('SELECT id, filename, mime, bytes, created_at, created_by FROM crm_contact_files WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id DESC LIMIT 100', [W, P, c.id])).map((r) => ({ ...fileRow(r, 'contact', `/crm/mobile/contact-files/${r.id}${projectQuery}`), can_delete: ownerOk || (r.created_by != null && Number(r.created_by) === Number(scope.userId)) }));
  const dealOwn = await dealVisibilitySql(scope, 'o'); // same rule as the download: denied pipelines and hidden jobs are not listed
  const deals = (await q(`SELECT f.id, f.filename, f.mime, f.bytes, f.created_at, o.title FROM crm_opportunity_files f JOIN crm_opportunities o ON o.id=f.opportunity_id AND o.workspace_id=f.workspace_id
    WHERE f.workspace_id=? AND f.project_id=? AND o.contact_id=?${dealOwn.sql} ORDER BY f.id DESC LIMIT 100`, [W, P, c.id, ...dealOwn.args])).map((r) => ({ ...fileRow(r, 'deal', `/crm/deal-files/${r.id}${projectQuery}`), from: r.title }));
  const jobOnly = await team.jobFilterSql(scope, 'j.id');
  const docsOk = await team.can(scope, 'documents.view'); // the documents page and its download need it
  const docs = !docsOk ? [] : (await q(`SELECT d.id, d.name AS filename, d.mime, d.size_bytes AS bytes, d.created_at, d.access, j.job_code FROM field_documents d JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND j.contact_id=? AND d.archived_at IS NULL${jobOnly.sql} ORDER BY d.id DESC LIMIT 100`, [W, P, c.id, ...jobOnly.args]))
    .filter((r) => r.access !== 'owner' || ownerOk).map((r) => ({ ...fileRow(r, 'job', `/field/documents/${r.id}/download${projectQuery}`), from: r.job_code || '' }));
  return { contact: { id: Number(c.id), name: c.name }, files: [...own, ...deals, ...docs], can_add: own.length < CONTACT_FILE_MAX };
}
export async function addContactFile(scope, input) {
  const c = await contactOf(scope, input.contact_id);
  let name; let mimetype; let buffer;
  const up = [].concat(input.file ?? []).find(files.isUpload);
  if (up) { name = up.filename; mimetype = up.mimetype; buffer = up.buffer; }
  else if (input.content_base64) { name = input.filename; buffer = Buffer.from(String(input.content_base64), 'base64'); if (!buffer.length) fail(400, 'The file is empty'); }
  else fail(400, 'Choose a file to attach');
  if (buffer.length > files.maxBytes()) fail(413, 'That file is too large');
  const { ext, mime } = files.typeOf(name, mimetype);
  const safe = files.safeName(name, `file.${ext}`);
  if (n((await one('SELECT COUNT(*) AS n FROM crm_contact_files WHERE contact_id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId])).n) >= CONTACT_FILE_MAX) fail(409, `A contact takes up to ${CONTACT_FILE_MAX} files`);
  const put = await files.putBytes(scope, buffer);
  return tx(async (db) => {
    const r = await db.run('INSERT INTO crm_contact_files (workspace_id, project_id, contact_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    await activity(db, scope, 'contact.file_added', c.id, `${c.name}: ${safe}`);
    return { id: Number(r.insertId), filename: safe, bytes: put.size_bytes };
  });
}
// The uploader, or an owner or admin, removes a file from a contact. The stored bytes are shared by content, so only the row goes.
export async function deleteContactFile(scope, fileId) {
  const f = await one('SELECT id, contact_id, filename, created_by FROM crm_contact_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  const c = await contactOf(scope, f.contact_id);
  const manager = scope.role === 'owner' || scope.role === 'admin';
  if (!manager && !(f.created_by != null && Number(f.created_by) === Number(scope.userId))) fail(403, 'Only the person who added a file, or an owner or admin, can remove it');
  await tx(async (db) => {
    await db.run('DELETE FROM crm_contact_files WHERE id=? AND workspace_id=? AND project_id=?', [f.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'contact.file_removed', c.id, `${c.name}: ${f.filename}`);
  });
  return { removed: Number(f.id), contact_id: Number(c.id) };
}
export async function readContactFile(scope, fileId) {
  const f = await one('SELECT id, contact_id, filename, mime, storage_key FROM crm_contact_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  await contactOf(scope, f.contact_id);
  const buffer = await files.readLocal(f.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: f.filename, mime: f.mime };
}

// ---------- the notification problem checker (D-A6-106) ----------
// Pure. browser: what this phone's browser reported { permission, online, serviceWorker, pushManager, standalone, ios, native }.
// server: { devices, appDevices, quiet, lastError }. Returns [{ key, ok, title, advice }] in the order a person should fix them.
export function notifyChecks(browser = {}, server = {}) {
  const b = browser || {}; const s = server || {};
  const checks = [];
  const add = (key, ok, title, advice) => checks.push({ key, ok: !!ok, title, advice: ok ? '' : advice });
  add('network', b.online !== false, 'This phone is online', 'Connect to Wi-Fi or mobile data, then open this page again.');
  // The RankHub iPhone app (a WebView) has no browser notification API: its alerts go through APNs, so the browser checks do not apply.
  if (!b.native) add('support', b.serviceWorker !== false && b.pushManager !== false, 'This browser can receive notifications', b.ios && !b.standalone
    ? 'On iPhone, open the Share menu, choose Add to Home Screen, then open RankHub from that icon. Safari tabs cannot receive notifications.'
    : 'Use a current version of Chrome, Safari or Firefox. A private window cannot receive notifications.');
  if (!b.native) add('permission', b.permission === 'granted', 'Notifications are allowed for RankHub', b.permission === 'denied'
    ? 'Notifications are blocked for this site. Open the browser or phone settings for RankHub, allow notifications, then reload.'
    : b.permission === 'unsupported' ? 'This browser cannot show notifications. Use a current Chrome or Safari, or the RankHub app.'
    : 'Tap Turn on notifications on your Account page, then choose Allow.');
  add('device', n(s.devices) + n(s.appDevices) > 0, 'This account has a device saved to receive them', 'No phone is saved for you yet. Tap Turn on notifications on your Account page while using this phone.');
  add('quiet', !s.quiet, 'Quiet mode is off', 'Quiet mode is on, so alerts are held. Turn it off on your Account page to get them as they happen.');
  add('lastError', !s.lastError, 'The last delivery to your devices worked', `The last delivery failed (${String(s.lastError || '').slice(0, 120)}). Remove the device on your Account page and turn notifications on again.`);
  return checks;
}
export async function notifyServerFacts(scope) {
  const user = { workspaceId: scope.workspaceId, userId: scope.userId };
  const [devices, apps, quiet] = await Promise.all([push.listDevices(user), push.listAppDevices(user).catch(() => []), push.isQuiet(user)]);
  return { devices: devices.length, appDevices: apps.length, quiet, lastError: [...devices, ...apps].map((d) => d.last_error).find(Boolean) || '' };
}
