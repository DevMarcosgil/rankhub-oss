// src/crm/panel-w14.js — W1.4 the side panel of a company or a custom record: details, who is linked, conversations, appointments, tasks and
// notes (D-A1-026), conversations linked to a company or record and started from it (D-A1-027), appointments booked from or linked to it
// (D-A1-028), and the rename of Contacts / Companies / Opportunities (D-A1-036).
// A company or record is "its contacts" for messages, bookings and tasks: those of the company's contacts, or the contacts a record is linked to,
// plus anything linked to it directly. Every query carries workspace and project; an id from another project is simply not found. Job tasks
// follow the same view rule as the Tasks page (jobs.view), and money in a task title is masked without money.view.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity, dealVisibilitySql } from './store.js';
import { openConversation } from './messaging.js';
import { randomUUID } from 'node:crypto';
import { bookAppointment, readCalendar, localToIso } from './calendar.js';
import { permFlags, maskMoneyText } from '../field/team.js';
import { hasFullAccess } from './pipeline-access.js';
import { assertWriter } from './access-w15.js'; // W1.5: notes are written by owner, admin or member, checked here for every path

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
export const KINDS = ['company', 'record'];
const TABLE = { company: 'crm_companies', record: 'crm_object_records' };
const COL = { company: 'company_id', record: 'record_id' };
const NOTE_MAX = 5000;

async function owned(db, scope, kind, id) {
  if (!KINDS.includes(kind)) fail(400, 'Choose a company or a record');
  const row = await db.get(`SELECT * FROM ${TABLE[kind]} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(id, kind === 'company' ? 'Company' : 'Record'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, kind === 'company' ? 'Company not found' : 'Record not found');
  return row;
}
// The contacts a company or record stands for: members of the company, or the contacts a record is linked to.
async function contactIds(db, scope, kind, id) {
  const rows = kind === 'company'
    ? await db.all('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND company_id=? AND deleted_at IS NULL AND merged_into_id IS NULL LIMIT 500', [scope.workspaceId, scope.projectId, id])
    : await db.all("SELECT c.id FROM crm_object_links l JOIN crm_contacts c ON c.id=l.target_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id AND c.deleted_at IS NULL AND c.merged_into_id IS NULL WHERE l.workspace_id=? AND l.project_id=? AND l.record_id=? AND l.target_kind='contact' LIMIT 500", [scope.workspaceId, scope.projectId, id]);
  return rows.map(r => Number(r.id));
}
const ph = (n) => Array(n).fill('?').join(',');

// What the panel shows. input: kind (company | record), id, hide_empty. Reads only.
export async function readPanel(scope, input) {
  const db = { all: q, get: one };
  const kind = input.kind; const row = await owned(db, scope, kind, input.id);
  const id = Number(row.id); const ids = await contactIds(db, scope, kind, id);
  const by = `(cv.${COL[kind]}=?${ids.length ? ` OR cv.contact_id IN (${ph(ids.length)})` : ''})`;
  const conversations = (await q(`SELECT cv.id, cv.contact_id, cv.channel, cv.status, cv.last_preview, cv.last_message_at, cv.company_id, cv.record_id, c.name AS contact_name
    FROM crm_conversations cv JOIN crm_contacts c ON c.id=cv.contact_id AND c.workspace_id=cv.workspace_id WHERE cv.workspace_id=? AND cv.project_id=? AND ${by} ORDER BY COALESCE(cv.last_message_at, cv.created_at) DESC LIMIT 50`, [scope.workspaceId, scope.projectId, id, ...ids]))
    .map(r => ({ ...r, id: Number(r.id), contact_id: Number(r.contact_id), linked: r[COL[kind]] != null && Number(r[COL[kind]]) === id }));
  const byA = `(a.${COL[kind]}=?${ids.length ? ` OR a.contact_id IN (${ph(ids.length)})` : ''})`;
  const appointments = (await q(`SELECT a.id, a.contact_id, a.title, a.start_ms, a.end_ms, a.status, a.company_id, a.record_id, cal.name AS calendar_name, c.name AS contact_name
    FROM crm_appointments a JOIN crm_calendars cal ON cal.id=a.calendar_id AND cal.workspace_id=a.workspace_id JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id
    WHERE a.workspace_id=? AND a.project_id=? AND ${byA} ORDER BY a.start_ms DESC LIMIT 50`, [scope.workspaceId, scope.projectId, id, ...ids]))
    .map(r => ({ ...r, id: Number(r.id), contact_id: Number(r.contact_id), start_ms: Number(r.start_ms), end_ms: Number(r.end_ms), linked: r[COL[kind]] != null && Number(r[COL[kind]]) === id }));
  const flags = await permFlags(scope);
  const linkedTasks = await (await import('./records-w16.js')).linkedTaskIds(scope, kind, id); // W1.6 D-A1-019: tasks attached by a default association
  let tasks = ids.length || linkedTasks.length ? await q(`SELECT t.id, t.contact_id, t.title, t.due_at, t.completed_at, t.job_id, c.name AS contact_name FROM crm_tasks t LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=? AND (${ids.length ? `t.contact_id IN (${ph(ids.length)})` : '0'}${linkedTasks.length ? ` OR t.id IN (${ph(linkedTasks.length)})` : ''}) ORDER BY t.completed_at IS NOT NULL, COALESCE(t.due_at, t.created_at) LIMIT 50`, [scope.workspaceId, scope.projectId, ...ids, ...linkedTasks]) : [];
  if (!flags.jobs_view) tasks = tasks.filter(t => t.job_id == null);
  if (!flags.money_view) tasks = tasks.map(t => ({ ...t, title: maskMoneyText(t.title) }));
  tasks = tasks.map(t => ({ id: Number(t.id), contact_id: t.contact_id == null ? null : Number(t.contact_id), contact_name: t.contact_name || '', title: t.title, due_at: t.due_at, done: !!t.completed_at }));
  const find = String(input.notes_search ?? '').trim().slice(0, 100); // W1.5 D-A1-024: search the notes by a word
  const sourceAvailable = kind === 'company' && config.crm.companyNoteSources;
  const source = sourceAvailable && ['company', 'associated'].includes(input.notes_source) ? input.notes_source : '';
  const sourceFilter = source === 'company' ? ' AND n.source_note_id IS NULL' : source === 'associated' ? ' AND n.source_note_id IS NOT NULL' : '';
  const notes = (await q(`SELECT n.id, n.body, n.created_at, n.actor_id, n.source_note_id, u.name AS author FROM crm_panel_notes n LEFT JOIN users u ON u.id=n.actor_id AND u.workspace_id=n.workspace_id WHERE n.workspace_id=? AND n.project_id=? AND n.kind=? AND n.ref_id=?${sourceFilter}${find ? ' AND n.body LIKE ?' : ''} ORDER BY n.id ${String(input.notes_order).toLowerCase() === 'asc' ? 'ASC' : 'DESC'} LIMIT 100`, [scope.workspaceId, scope.projectId, kind, id, ...(find ? [`%${find.replace(/[\\%_]/g, '\\$&')}%`] : [])]))
    .map(n => ({ id: Number(n.id), body: n.body, created_at: n.created_at, author: n.author || '', shared: n.source_note_id != null, mine: n.actor_id != null && Number(n.actor_id) === Number(scope.userId) }));
  const contacts = ids.length ? (await q(`SELECT id, name, email, phone FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id IN (${ph(ids.length)}) ORDER BY name LIMIT 100`, [scope.workspaceId, scope.projectId, ...ids])).map(c => ({ ...c, id: Number(c.id) })) : [];
  return { kind, id, name: row.name, contacts, conversations, appointments, tasks, notes, notesSource: sourceAvailable ? source : null, counts: { contacts: contacts.length, conversations: conversations.length, appointments: appointments.length, tasks: tasks.length, notes: notes.length } };
}
// Previous and next in the list the person is looking at (ids in the order shown).
export function neighbours(ids, current) {
  const list = (ids || []).map(Number); const i = list.indexOf(Number(current));
  return { prev: i > 0 ? list[i - 1] : null, next: i >= 0 && i < list.length - 1 ? list[i + 1] : null, position: i >= 0 ? i + 1 : 0, total: list.length };
}

// ---------- notes on the panel ----------
export async function addPanelNote(scope, input) {
  const body = str(input.body, { max: NOTE_MAX, min: 1, label: 'Note' });
  await assertWriter(scope);
  return tx(async db => {
    await assertWriter(scope, db);
    const row = await owned(db, scope, input.kind, input.id);
    const r = await db.run('INSERT INTO crm_panel_notes (workspace_id, project_id, kind, ref_id, body, actor_id) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, input.kind, row.id, body, scope.userId ?? null]);
    await activity(db, scope, `${input.kind}.note`, row.id, row.name);
    return { id: Number(r.insertId) };
  });
}
// W1.5 D-A1-024: show a note written on a contact or a deal on a custom record as well. The record must already be linked to that contact (or to
// that deal); a private note only goes with its author or an owner or admin; a deal the login may not see is not found. The note stays where it was.
export async function shareNoteToRecord(scope, input) {
  await assertWriter(scope);
  return tx(async db => {
    await assertWriter(scope, db);
    const note = await db.get('SELECT * FROM crm_notes WHERE id=? AND workspace_id=?', [idOf(input.note_id, 'Note'), scope.workspaceId]);
    const contact = note && await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [note.contact_id, scope.workspaceId, scope.projectId]);
    if (!note || !contact) fail(404, 'Note not found');
    if (Number(note.is_private) && Number(note.actor_id) !== Number(scope.userId) && !await hasFullAccess(scope, db)) fail(404, 'Note not found');
    if (note.opportunity_id != null) {
      const vis = await dealVisibilitySql(scope, 'o');
      if (!await db.get(`SELECT o.id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [note.opportunity_id, scope.workspaceId, scope.projectId, ...vis.args])) fail(404, 'Note not found');
    }
    const rec = await owned(db, scope, 'record', input.record_id);
    const linked = await db.get("SELECT id FROM crm_object_links WHERE record_id=? AND workspace_id=? AND project_id=? AND ((target_kind='contact' AND target_id=?) OR (target_kind='opportunity' AND target_id=?)) LIMIT 1", [rec.id, scope.workspaceId, scope.projectId, note.contact_id, note.opportunity_id ?? 0]);
    if (!linked) fail(409, 'Link the record to that contact or deal first; a note can only be shared with a record it belongs with');
    if (await db.get("SELECT id FROM crm_panel_notes WHERE workspace_id=? AND project_id=? AND kind='record' AND ref_id=? AND source_note_id=?", [scope.workspaceId, scope.projectId, rec.id, note.id])) return { shared: true, existed: true };
    const r = await db.run("INSERT INTO crm_panel_notes (workspace_id, project_id, kind, ref_id, body, actor_id, source_note_id) VALUES (?,?,'record',?,?,?,?)", [scope.workspaceId, scope.projectId, rec.id, String(note.body).slice(0, NOTE_MAX), scope.userId ?? null, note.id]);
    await activity(db, scope, 'record.note_shared', rec.id, rec.name);
    return { shared: true, existed: false, id: Number(r.insertId) };
  });
}
// The notes of the record's linked contacts that could be shown on the record too: not private to someone else, on a deal the login may see, and not shared already.
export async function listShareableNotes(scope, recordId) {
  const db = { all: q, get: one };
  const rec = await owned(db, scope, 'record', recordId);
  const ids = await contactIds(db, scope, 'record', Number(rec.id));
  if (!ids.length) return [];
  const full = await hasFullAccess(scope);
  const vis = await dealVisibilitySql(scope, 'o');
  const rows = await q(`SELECT n.id, n.body, n.contact_id, n.is_private, n.actor_id, n.opportunity_id, c.name AS contact_name FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id AND c.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND c.project_id=? AND n.contact_id IN (${ph(ids.length)}) AND (n.opportunity_id IS NULL OR EXISTS (SELECT 1 FROM crm_opportunities o WHERE o.id=n.opportunity_id AND o.workspace_id=n.workspace_id AND o.project_id=c.project_id${vis.sql}))
    AND NOT EXISTS (SELECT 1 FROM crm_panel_notes p WHERE p.workspace_id=n.workspace_id AND p.kind='record' AND p.ref_id=? AND p.source_note_id=n.id) ORDER BY n.id DESC LIMIT 50`, [scope.workspaceId, scope.projectId, ...ids, ...vis.args, rec.id]);
  return rows.filter(n => !Number(n.is_private) || full || Number(n.actor_id) === Number(scope.userId)).map(n => ({ id: Number(n.id), body: String(n.body).slice(0, 140), contact_id: Number(n.contact_id), contact_name: n.contact_name, deal: n.opportunity_id != null }));
}
export async function deletePanelNote(scope, input) {
  await assertWriter(scope);
  return tx(async db => {
    await assertWriter(scope, db);
    const n = await db.get('SELECT * FROM crm_panel_notes WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.note_id, 'Note'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Note not found');
    const mine = n.actor_id != null && Number(n.actor_id) === Number(scope.userId);
    if (!mine && !await hasFullAccess(scope, db)) fail(403, 'Only the author or an admin can delete this note');
    await db.run('DELETE FROM crm_panel_notes WHERE id=? AND workspace_id=?', [n.id, scope.workspaceId]);
    return { deleted: true };
  });
}

// ---------- conversations (D-A1-027) ----------
// Link several conversations to a company or record in one go ("bulk associate messages"). Every id must be a conversation of this project, or nothing changes.
export async function linkConversations(scope, input) {
  const raw = Array.isArray(input.conversation_ids) ? input.conversation_ids : String(input.conversation_ids ?? '').split(',');
  const ids = [...new Set(raw.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) fail(400, 'Choose at least one conversation');
  const unlink = bool(input.unlink);
  return tx(async db => {
    const target = await owned(db, scope, input.kind, input.id);
    const rows = await db.all(`SELECT id FROM crm_conversations WHERE id IN (${ph(ids.length)}) AND workspace_id=? AND project_id=? FOR UPDATE`, [...ids, scope.workspaceId, scope.projectId]);
    if (rows.length !== ids.length) fail(404, 'One of the conversations was not found; nothing was changed');
    await db.run(`UPDATE crm_conversations SET ${COL[input.kind]}=? WHERE id IN (${ph(ids.length)}) AND workspace_id=? AND project_id=?${unlink ? ` AND ${COL[input.kind]}=?` : ''}`,
      [unlink ? null : target.id, ...ids, scope.workspaceId, scope.projectId, ...(unlink ? [target.id] : [])]);
    await activity(db, scope, `${input.kind}.conversations`, target.id, `${unlink ? 'unlinked' : 'linked'} ${ids.length}`);
    return { changed: ids.length, linked: !unlink };
  });
}
// Start (or reopen) a conversation with one of the company's contacts from the company's page, and link it. Opens the thread only; it sends nothing.
export async function startConversation(scope, input) {
  const kind = input.kind;
  const contactId = idOf(input.contact_id, 'Contact');
  const target = await owned({ all: q, get: one }, scope, kind, input.id);
  if (!(await contactIds({ all: q, get: one }, scope, kind, Number(target.id))).includes(contactId)) fail(400, `Choose one of ${kind === 'company' ? "the company's" : "the record's"} contacts`);
  const conv = await openConversation(scope, { contact_id: contactId, channel: input.channel });
  await q(`UPDATE crm_conversations SET ${COL[kind]}=? WHERE id=? AND workspace_id=? AND project_id=?`, [target.id, conv.id, scope.workspaceId, scope.projectId]);
  return { id: Number(conv.id), existed: !!conv.existed, linked: true };
}

// ---------- appointments (D-A1-028) ----------
export async function linkAppointments(scope, input) {
  const raw = Array.isArray(input.appointment_ids) ? input.appointment_ids : String(input.appointment_ids ?? '').split(',');
  const ids = [...new Set(raw.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) fail(400, 'Choose at least one appointment');
  const unlink = bool(input.unlink);
  return tx(async db => {
    const target = await owned(db, scope, input.kind, input.id);
    const rows = await db.all(`SELECT id FROM crm_appointments WHERE id IN (${ph(ids.length)}) AND workspace_id=? AND project_id=? FOR UPDATE`, [...ids, scope.workspaceId, scope.projectId]);
    if (rows.length !== ids.length) fail(404, 'One of the appointments was not found; nothing was changed');
    await db.run(`UPDATE crm_appointments SET ${COL[input.kind]}=? WHERE id IN (${ph(ids.length)}) AND workspace_id=? AND project_id=?${unlink ? ` AND ${COL[input.kind]}=?` : ''}`,
      [unlink ? null : target.id, ...ids, scope.workspaceId, scope.projectId, ...(unlink ? [target.id] : [])]);
    await activity(db, scope, `${input.kind}.appointments`, target.id, `${unlink ? 'unlinked' : 'linked'} ${ids.length}`);
    return { changed: ids.length, linked: !unlink };
  });
}
// Book from the company page: one of its contacts, a calendar and a start time (the booking rules of the calendar apply), then link it.
export async function bookFor(scope, input) {
  const kind = input.kind;
  const target = await owned({ all: q, get: one }, scope, kind, input.id);
  const contactId = idOf(input.contact_id, 'Contact');
  if (!(await contactIds({ all: q, get: one }, scope, kind, Number(target.id))).includes(contactId)) fail(400, `Choose one of ${kind === 'company' ? "the company's" : "the record's"} contacts`);
  const cal = await readCalendar(scope, input.calendar_id);
  const startAt = input.start_at || localToIso(input.date, input.time, cal.timezone);
  const booked = await bookAppointment(scope, { ...input, contact_id: contactId, start_at: startAt, request_key: input.request_key || randomUUID() });
  await q(`UPDATE crm_appointments SET ${COL[kind]}=? WHERE id=? AND workspace_id=? AND project_id=?`, [target.id, booked.id, scope.workspaceId, scope.projectId]);
  return { ...booked, linked: true };
}

// ---------- renaming the standard objects (D-A1-036) ----------
export const OBJECT_KEYS = ['contacts', 'companies', 'opportunities'];
export const DEFAULT_LABELS = { contacts: { singular: 'Contact', plural: 'Contacts' }, companies: { singular: 'Company', plural: 'Companies' }, opportunities: { singular: 'Opportunity', plural: 'Opportunities' } };
export async function getLabels(scope) {
  const r = await one("SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=0 AND k='object_labels'", [scope.workspaceId, scope.projectId]);
  let saved = {}; try { saved = r ? JSON.parse(r.v) : {}; } catch { saved = {}; }
  const out = {};
  for (const k of OBJECT_KEYS) out[k] = { singular: saved[k]?.singular || DEFAULT_LABELS[k].singular, plural: saved[k]?.plural || DEFAULT_LABELS[k].plural, custom: !!(saved[k]?.singular || saved[k]?.plural) };
  return out;
}
// Lane I: the standard words that a rename replaces, as { 'Contacts': 'Clients', ... } (only the renamed ones). Used by the page translator.
export function labelMap(labels) {
  const m = {};
  for (const k of OBJECT_KEYS) {
    const d = DEFAULT_LABELS[k]; const l = labels?.[k]; if (!l) continue;
    if (l.singular && l.singular !== d.singular) m[d.singular] = l.singular;
    if (l.plural && l.plural !== d.plural) m[d.plural] = l.plural;
  }
  return m;
}
const labelOf = (v, label) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (s.length > 30) fail(400, `${label} is up to 30 characters`);
  if (/[<>&"'`{}]/.test(s)) fail(400, `${label} uses letters, numbers and spaces`);
  return s;
};
// input: <object>_singular and <object>_plural for contacts, companies, opportunities (or labels: { contacts: { singular, plural } }). Empty = the standard word.
export async function saveLabels(scope, input) {
  if (!await hasFullAccess(scope)) fail(403, 'Only an owner or admin can rename these');
  const src = input.labels && typeof input.labels === 'object' ? input.labels : null;
  const saved = {};
  for (const k of OBJECT_KEYS) {
    const singular = labelOf(src ? src[k]?.singular : input[`${k}_singular`], `${DEFAULT_LABELS[k].plural} (one)`);
    const plural = labelOf(src ? src[k]?.plural : input[`${k}_plural`], `${DEFAULT_LABELS[k].plural} (many)`);
    if (singular || plural) saved[k] = { singular: singular || plural, plural: plural || singular };
  }
  await q("INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,0,'object_labels',?) ON DUPLICATE KEY UPDATE v=VALUES(v)", [scope.workspaceId, scope.projectId, JSON.stringify(saved)]);
  return getLabels(scope);
}
