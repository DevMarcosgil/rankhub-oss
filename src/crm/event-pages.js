// Events (GHL parity W8.6, D-A5-103, D-A5-106, D-A5-107): one event per row with its ticket types and public page. Behind the
// flag CRM_EVENTS (default off). Writes need scope.admin (owner, or a role with the admin permission); reads need only the project.
// Every query carries workspace_id and project_id. A registration is a free sign-up: it makes or matches a contact (created with
// automations skipped, rule 106) and raises event_registered, tagged public_signup so the workflow engine blocks any message or
// outside call to the visitor (src/crm/workflows.js). Nothing here sends an email or a text, and no paid ticket exists.
// The public token is stored only as its SHA-256 (src/util/token-hash.js); it is shown once, when the event is made, duplicated or
// its link is rotated. A ticket taken off an event is archived, never deleted; a duplicate copies the setup, never the registrations.
import { q, one } from '../db.js';
import { tx, txRetry, fail, idOf, activity, createContact, emailOf } from './store.js';
import { emitEvent } from './events.js';
import { withFlags } from '../context.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { contactOwnSql } from '../field/job-access.js';
import { cleanEvent, eventState, labelOf, localInput, slugify } from './event-rules.js';
import { config } from '../config.js';

// Display fields in the event's zone: state, labels, and the local values the edit form takes back. token_hash never leaves here.
const publicRow = ({ token_hash, ...e }) => e;
const decorate = (e) => ({ ...publicRow(e), state: eventState(e, Date.now()), starts_label: labelOf(e.starts_at, e.time_zone), ends_label: labelOf(e.ends_at, e.time_zone), starts_local: localInput(e.starts_at, e.time_zone), ends_local: localInput(e.ends_at, e.time_zone) });

const needAdmin = (scope) => { if (!scope.admin) fail(403, 'Only an owner or admin can change events'); };
const TOKEN = /^[a-f0-9]{32}$/;
// A refused sign-up carries a fixed code, so the public page can show a fixed message and never echo text.
const signupRefused = (statusCode, code, message) => { const e = new Error(message); e.crm = true; e.statusCode = statusCode; e.signupCode = code; return e; };

async function ticketsOf(db, scope, eventId) {
  return db.all('SELECT id, name, price_cents, capacity, sort_order FROM crm_event_tickets WHERE workspace_id=? AND project_id=? AND event_id=? AND archived_at IS NULL ORDER BY sort_order, id', [scope.workspaceId, scope.projectId, eventId]);
}

export async function listEvents(scope) {
  const rows = await q(`SELECT e.*, (SELECT COALESCE(SUM(r.attendees),0) FROM crm_event_registrations r WHERE r.event_id=e.id AND r.workspace_id=e.workspace_id AND r.project_id=e.project_id) AS attendees
    FROM crm_events e WHERE e.workspace_id=? AND e.project_id=? ORDER BY e.starts_at DESC, e.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
  return rows.map((e) => decorate(e));
}

// names: true (the page, an owner or admin) returns the sign-ups with names and emails; false returns counts only.
export async function readEvent(scope, id, { names = true } = {}) {
  const e = await one('SELECT * FROM crm_events WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Event'), scope.workspaceId, scope.projectId]);
  if (!e) fail(404, 'Event not found');
  const tickets = await ticketsOf({ all: (s, a) => q(s, a) }, scope, e.id);
  const totals = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(attendees),0) AS attendees${checkinOn() ? ', COALESCE(SUM(checked_in_at IS NOT NULL),0) AS checked_in' : ''} FROM crm_event_registrations WHERE workspace_id=? AND project_id=? AND event_id=?`, [scope.workspaceId, scope.projectId, e.id]);
  const out = { ...decorate(e), tickets, signups: { count: Number(totals.n), attendees: Number(totals.attendees), ...(checkinOn() ? { checked_in: Number(totals.checked_in) } : {}) } };
  if (names) {
    // A login limited to its own contacts (crm.assigned_only) sees only the sign-ups of contacts it owns or has a deal on. The
    // count above stays the whole event's, so such a login still sees how many came, not who.
    const own = await contactOwnSql(scope, 'c');
    out.registrations = await q(`SELECT r.id, r.attendees, r.ticket_id, r.created_at, c.name AS contact_name, c.email AS contact_email${checkinOn() ? ', r.checked_in_at' : ''}
      FROM crm_event_registrations r JOIN crm_contacts c ON c.id=r.contact_id AND c.workspace_id=r.workspace_id
      WHERE r.workspace_id=? AND r.project_id=? AND r.event_id=?${own.sql} ORDER BY r.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId, e.id, ...own.args]);
  }
  return out;
}

// GHL parity W8.7 (D-A5-104, flag CRM_EVENT_CHECKIN, with CRM_EVENTS): check one sign-up in by hand, or undo it. Owner or admin
// only, the same rule as every event write, so an API key and an assigned-only login are refused. A repeat check-in changes nothing.
// Every statement names the workspace and the project, and the registration must belong to the event named.
export const checkinOn = () => config.crm.eventCheckin === true;
export async function setCheckIn(scope, input) {
  needAdmin(scope);
  if (!checkinOn()) fail(404, 'Check-in is not on for this account.');
  const eventId = idOf(input.event_id, 'Event');
  const regId = idOf(input.registration_id, 'Registration');
  const undo = [true, 1, '1', 'true', 'yes'].includes(input.undo);
  const ev0 = await one('SELECT id FROM crm_events WHERE id=? AND workspace_id=? AND project_id=?', [eventId, scope.workspaceId, scope.projectId]);
  if (!ev0) fail(404, 'Event not found');
  const reg = await one('SELECT id FROM crm_event_registrations WHERE id=? AND event_id=? AND workspace_id=? AND project_id=?', [regId, eventId, scope.workspaceId, scope.projectId]);
  if (!reg) fail(404, 'Registration not found');
  if (undo) await q('UPDATE crm_event_registrations SET checked_in_at=NULL, checked_in_by=NULL WHERE id=? AND event_id=? AND workspace_id=? AND project_id=? AND checked_in_at IS NOT NULL', [regId, eventId, scope.workspaceId, scope.projectId]);
  else await q('UPDATE crm_event_registrations SET checked_in_at=NOW(3), checked_in_by=? WHERE id=? AND event_id=? AND workspace_id=? AND project_id=? AND checked_in_at IS NULL', [scope.userId ?? null, regId, eventId, scope.workspaceId, scope.projectId]);
  return { id: eventId, registration_id: regId, checked_in: !undo };
}

// Create (no id) or edit (event_id). Ticket list: the new lines replace the old ones by name; a dropped ticket is archived.
// Returns the new public token once: on create, and on edit when rotate_token is set (the old link then stops working).
export async function saveEvent(scope, input) {
  needAdmin(scope);
  const c = cleanEvent(input);
  const rotate = [true, 1, '1', 'true', 'yes'].includes(input.rotate_token);
  return tx(async (db) => {
    let id; let token = null;
    if (input.event_id) {
      id = Number(idOf(input.event_id, 'Event'));
      const old = await db.get('SELECT id, slug FROM crm_events WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
      if (!old) fail(404, 'Event not found');
      const clash = await db.get('SELECT id FROM crm_events WHERE workspace_id=? AND project_id=? AND slug=? AND id<>?', [scope.workspaceId, scope.projectId, c.slug, id]);
      if (clash) fail(409, 'Another event already uses this web address');
      await db.run(`UPDATE crm_events SET title=?, slug=?, description=?, location=?, starts_at=?, ends_at=?, time_zone=?, speakers=?, notices=?, capacity=?, status=?, updated_at=CURRENT_TIMESTAMP(3)
        WHERE id=? AND workspace_id=? AND project_id=?`, [c.title, c.slug, c.description, c.location, c.starts_at, c.ends_at, c.time_zone, c.speakers, c.notices, c.capacity, c.status, id, scope.workspaceId, scope.projectId]);
      if (rotate) {
        token = newHexToken();
        await db.run('UPDATE crm_events SET token_hash=?, token_hint=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), tokenHint(token), id, scope.workspaceId, scope.projectId]);
      }
    } else {
      const clash = await db.get('SELECT id FROM crm_events WHERE workspace_id=? AND project_id=? AND slug=?', [scope.workspaceId, scope.projectId, c.slug]);
      if (clash) fail(409, 'Another event already uses this web address');
      token = newHexToken();
      const r = await db.run(`INSERT INTO crm_events (workspace_id, project_id, title, slug, token_hash, token_hint, description, location, starts_at, ends_at, time_zone, speakers, notices, capacity, status, created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, c.title, c.slug, hashToken(token), tokenHint(token), c.description, c.location, c.starts_at, c.ends_at, c.time_zone, c.speakers, c.notices, c.capacity, c.status, scope.userId ?? null]);
      id = Number(r.insertId);
    }
    const have = await db.all('SELECT id, name FROM crm_event_tickets WHERE workspace_id=? AND project_id=? AND event_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId, id]);
    const wanted = new Set(c.tickets.map((t) => t.name));
    for (const t of have) if (!wanted.has(t.name)) await db.run('UPDATE crm_event_tickets SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [t.id, scope.workspaceId, scope.projectId]);
    for (const [i, t] of c.tickets.entries()) {
      const same = have.find((h) => h.name === t.name);
      if (same) await db.run('UPDATE crm_event_tickets SET capacity=?, sort_order=? WHERE id=? AND workspace_id=? AND project_id=?', [t.capacity, i, same.id, scope.workspaceId, scope.projectId]);
      else await db.run('INSERT INTO crm_event_tickets (workspace_id, project_id, event_id, name, price_cents, capacity, sort_order) VALUES (?,?,?,?,0,?,?)', [scope.workspaceId, scope.projectId, id, t.name, t.capacity, i]);
    }
    await activity(db, scope, input.event_id ? 'event.saved' : 'event.created', id, `${c.title} (${c.status})`);
    return token ? { id, token } : { id };
  });
}

export async function setEventStatus(scope, input) {
  needAdmin(scope);
  const status = ['draft', 'published'].includes(input.status) ? input.status : fail(400, 'Status is draft or published');
  const r = await q('UPDATE crm_events SET status=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.event_id, 'Event'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Event not found');
  return { status };
}

// A copy of the setup as a draft, with a new address and a new public token (returned once). Registrations are not copied.
export async function duplicateEvent(scope, input) {
  needAdmin(scope);
  const src = await readEvent(scope, input.event_id, { names: false });
  return tx(async (db) => {
    let slug = `${slugify(`${src.slug}-copy`)}`.slice(0, 70);
    for (let n = 1; ; n += 1) {
      const cand = n === 1 ? slug : `${slug}-${n}`;
      if (!(await db.get('SELECT id FROM crm_events WHERE workspace_id=? AND project_id=? AND slug=?', [scope.workspaceId, scope.projectId, cand]))) { slug = cand; break; }
    }
    const token = newHexToken();
    const r = await db.run(`INSERT INTO crm_events (workspace_id, project_id, title, slug, token_hash, token_hint, description, location, starts_at, ends_at, time_zone, speakers, notices, capacity, status, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?)`, [scope.workspaceId, scope.projectId, `Copy of ${src.title}`.slice(0, 160), slug, hashToken(token), tokenHint(token), src.description, src.location, src.starts_at, src.ends_at, src.time_zone, src.speakers, src.notices, src.capacity, scope.userId ?? null]);
    const newId = Number(r.insertId);
    for (const t of src.tickets) await db.run('INSERT INTO crm_event_tickets (workspace_id, project_id, event_id, name, price_cents, capacity, sort_order) VALUES (?,?,?,?,0,?,?)', [scope.workspaceId, scope.projectId, newId, t.name, t.capacity, t.sort_order]);
    await activity(db, scope, 'event.duplicated', newId, `copy of event ${src.id}`);
    return { id: newId, slug, token };
  });
}

// ---------- public ----------
// The token is looked up by its hash. A token that is not 32 hex characters is never looked up.
export async function publicEvent(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const e = await one("SELECT * FROM crm_events WHERE token_hash=? AND status='published'", [hashToken(token)]);
  if (!e) return null;
  const scope = { workspaceId: e.workspace_id, projectId: e.project_id };
  return { ...publicRow(e), state: eventState(e, Date.now()), tickets: await ticketsOf({ all: (s, a) => q(s, a) }, scope, e.id) };
}

// A free sign-up. The honeypot field "website" must stay empty. Capacity is checked for the event and for the ticket.
// Every sign-up that is not refused gets the same answer, whether the email is new, already known, or belongs to a deleted or
// merged contact (the last one stores nothing). A repeat sign-up of the same person adds no second row and no second event.
export async function register(token, input) {
  if (input.website) return { ok: true, honeypot: true };
  const ev = await publicEvent(token);
  if (!ev) throw signupRefused(404, 'closed', 'This event is not open for sign-up');
  if (ev.state === 'ended') throw signupRefused(400, 'ended', 'This event has ended');
  const name = String(input.name || '').trim().slice(0, 160);
  if (!name) throw signupRefused(400, 'name', 'Enter your name');
  const email = emailOf(input.email);
  if (!email) throw signupRefused(400, 'email', 'Enter a valid email');
  let attendees = input.attendees === undefined || input.attendees === '' ? 1 : Number(input.attendees);
  if (!Number.isInteger(attendees) || attendees < 1 || attendees > 10) throw signupRefused(400, 'attendees', 'Attendees is a number from 1 to 10');
  const ticket = ev.tickets.length === 1 ? ev.tickets[0] : ev.tickets.find((t) => String(t.id) === String(input.ticket_id || ''));
  if (!ticket) throw signupRefused(400, 'ticket', 'Choose a ticket');
  const scope = { workspaceId: ev.workspace_id, projectId: ev.project_id, userId: null };
  const answer = { ok: true, event: ev.title, attendees };
  return txRetry(async (db) => {
    // The event row is locked first: two sign-ups for the last seat queue here, and the second one counts the first.
    const locked = await db.get('SELECT id FROM crm_events WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [ev.id, scope.workspaceId, scope.projectId]);
    if (!locked) throw signupRefused(404, 'closed', 'This event is not open for sign-up');
    // Re-check after the lock: a sign-up that held the lock before this one has already committed its contact, and this read is the
    // first consistent read of the transaction, so it sees that contact. Two sign-ups for one new email therefore make one contact.
    let contact = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [scope.projectId, email, scope.workspaceId]);
    if (contact) {
      const again = await db.get('SELECT id FROM crm_event_registrations WHERE event_id=? AND contact_id=? AND workspace_id=? AND project_id=?', [ev.id, Number(contact.id), scope.workspaceId, scope.projectId]);
      if (again) return answer;
    }
    const counted = await db.get('SELECT COALESCE(SUM(attendees),0) AS n FROM crm_event_registrations WHERE event_id=? AND workspace_id=? AND project_id=?', [ev.id, scope.workspaceId, scope.projectId]);
    if (ev.capacity && Number(counted.n) + attendees > ev.capacity) throw signupRefused(409, 'full', 'This event is full');
    if (ticket.capacity) {
      const sold = await db.get('SELECT COALESCE(SUM(attendees),0) AS n FROM crm_event_registrations WHERE ticket_id=? AND workspace_id=? AND project_id=?', [ticket.id, scope.workspaceId, scope.projectId]);
      if (Number(sold.n) + attendees > ticket.capacity) throw signupRefused(409, 'soldout', 'That ticket is sold out');
    }
    if (!contact) {
      try {
        contact = await withFlags({ skipAutomations: true }, () => createContact(db, scope, { name, email, source: 'event' }));
      } catch (e) {
        // createContact refuses an email that a deleted or merged contact already uses (409). The visitor gets the same answer
        // as any other sign-up, and nothing is stored: nothing about that address is revealed.
        if (e.crm && e.statusCode === 409) return answer;
        throw e;
      }
    }
    let r;
    try {
      r = await db.run('INSERT INTO crm_event_registrations (workspace_id, project_id, event_id, ticket_id, contact_id, attendees) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ev.id, ticket.id, Number(contact.id), attendees]);
    } catch (e) {
      // The unique (event, contact) key won a race with a repeat sign-up: the same success, no second row.
      if (e.errno === 1062) return answer;
      throw e;
    }
    await emitEvent(db, scope, 'event_registered', Number(contact.id), { event_id: ev.id, ticket_id: ticket.id, attendees, registration_id: Number(r.insertId), public_signup: true });
    return answer;
  });
}

export const EVENT_TOKEN_RE = TOKEN;
