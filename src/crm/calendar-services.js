// Calendars: the services menu, staff, add-ons, rooms and equipment, locations and event calendars (GHL parity wave 2,
// lane 18; GHL-054, GHL-055, GHL-056, REA-017). A service calendar lists services (length, buffer, optional price set by
// the owner), the staff who can do each, and add-ons that lengthen a booking; a service can hold a room or equipment so
// two bookings can never take the same one. An event calendar lists fixed-date events with seats. src/crm/calendar.js
// asks loadPlan() what a booking holds and checks the slot; nothing here books anything.
// Same contract as depth.js: every function takes a scope { workspaceId, projectId, userId } from the session.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import * as W32 from './calendar-w32-rules.js'; // W3.2: role badge, price by person, address
import {
  centsFrom, normalizeService, normalizeAddon, normalizeResource, normalizeLocation, normalizeEvent, totalMinutes, totalPrice, idList, resourceFits,
} from './service-rules.js';

// '1,2,3' (how a booking stores its add-ons) -> [1, 2, 3]
export const addonIdsOf = (v) => (typeof v === 'string' && v ? v.split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : []);

async function ownedCalendar(db, scope, id) {
  const c = await db.get('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Calendar'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Calendar not found');
  return c;
}
async function ownedRow(db, table, scope, id, label) {
  const allowed = ['crm_services', 'crm_service_addons', 'crm_resources', 'crm_locations', 'crm_calendar_events'];
  if (!allowed.includes(table)) throw new Error('Invalid lookup');
  const r = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?`, [idOf(id, label), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, `${label} not found`);
  return r;
}
const rd = { get: one };
const LIMITS = { services: 100, addons: 50, resources: 100, locations: 50, events: 2000 };
async function capped(db, table, scope, key, extra = '', args = []) {
  const n = Number((await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=?${extra}`, [scope.workspaceId, scope.projectId, ...args])).n);
  if (n >= LIMITS[key]) fail(409, `Use up to ${LIMITS[key]} ${key}`);
}

// ---------- locations ----------
export const listLocations = (scope) => q('SELECT * FROM crm_locations WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
export async function saveLocation(scope, input) {
  return tx(async (db) => {
    const existing = input.location_id ? await ownedRow(db, 'crm_locations', scope, input.location_id, 'Location') : null;
    const v = normalizeLocation(input, existing);
    if (!existing) {
      await capped(db, 'crm_locations', scope, 'locations');
      const r = await db.run('INSERT INTO crm_locations (workspace_id, project_id, name, address, active) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.address, v.active ? 1 : 0]);
      await activity(db, scope, 'location.created', r.insertId, v.name);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_locations SET name=?, address=?, active=? WHERE id=? AND workspace_id=?', [v.name, v.address, v.active ? 1 : 0, existing.id, scope.workspaceId]);
    await activity(db, scope, 'location.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}

// ---------- rooms and equipment ----------
export const listResources = (scope) => q('SELECT * FROM crm_resources WHERE workspace_id=? AND project_id=? ORDER BY kind, name', [scope.workspaceId, scope.projectId]);
export async function saveResource(scope, input) {
  return tx(async (db) => {
    const existing = input.resource_id ? await ownedRow(db, 'crm_resources', scope, input.resource_id, 'Resource') : null;
    const v = normalizeResource(input, existing);
    if (!existing) {
      await capped(db, 'crm_resources', scope, 'resources');
      const r = await db.run('INSERT INTO crm_resources (workspace_id, project_id, kind, name, quantity, active) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.kind, v.name, v.quantity, v.active ? 1 : 0]);
      await activity(db, scope, 'resource.created', r.insertId, `${v.kind}: ${v.name}`);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_resources SET kind=?, name=?, quantity=?, active=? WHERE id=? AND workspace_id=?', [v.kind, v.name, v.quantity, v.active ? 1 : 0, existing.id, scope.workspaceId]);
    await activity(db, scope, 'resource.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}

// ---------- services ----------
export async function listServices(scope, calendarId, { includeInactive = true } = {}) {
  const rows = await q(`SELECT * FROM crm_services WHERE workspace_id=? AND project_id=? AND calendar_id=?${includeInactive ? '' : ' AND active=1'} ORDER BY category, position, id`, [scope.workspaceId, scope.projectId, idOf(calendarId, 'Calendar')]);
  if (!rows.length) return [];
  const ph = rows.map(() => '?').join(',');
  const staff = await q(`SELECT service_id, user_id, role_label, price_cents FROM crm_service_staff WHERE workspace_id=? AND project_id=? AND service_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...rows.map((r) => r.id)]);
  const res = await q(`SELECT sr.service_id, sr.resource_id, sr.qty, r.name, r.kind FROM crm_service_resources sr JOIN crm_resources r ON r.id=sr.resource_id AND r.workspace_id=sr.workspace_id WHERE sr.workspace_id=? AND sr.project_id=? AND sr.service_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...rows.map((r) => r.id)]);
  return rows.map((r) => ({
    ...r, active: !!r.active, ask_location: !!Number(r.ask_location || 0), price_cents: r.price_cents == null ? null : Number(r.price_cents),
    staff_ids: staff.filter((s) => Number(s.service_id) === Number(r.id)).map((s) => Number(s.user_id)),
    staff_details: staff.filter((s) => Number(s.service_id) === Number(r.id)).map((s) => ({ user_id: Number(s.user_id), role_label: s.role_label || '', price_cents: s.price_cents == null ? null : Number(s.price_cents) })),
    resources: res.filter((x) => Number(x.service_id) === Number(r.id)).map((x) => ({ resource_id: Number(x.resource_id), qty: Number(x.qty), name: x.name, kind: x.kind })),
  }));
}
async function checkLocation(db, scope, id) {
  if (id == null || id === '') return null;
  const l = await ownedRow(db, 'crm_locations', scope, id, 'Location');
  return Number(l.id);
}
export async function saveService(scope, input) {
  return tx(async (db) => {
    const existing = input.service_id ? await ownedRow(db, 'crm_services', scope, input.service_id, 'Service') : null;
    const cal = await ownedCalendar(db, scope, existing ? existing.calendar_id : input.calendar_id);
    if (cal.calendar_type !== 'service') fail(400, 'Services belong to service calendars');
    const v = normalizeService(input, existing);
    const locationId = input.location_id === undefined ? (existing?.location_id ?? null) : await checkLocation(db, scope, input.location_id);
    if (!existing) {
      await capped(db, 'crm_services', scope, 'services', ' AND calendar_id=?', [cal.id]);
      const pos = Number((await db.get('SELECT COUNT(*) AS n FROM crm_services WHERE workspace_id=? AND project_id=? AND calendar_id=?', [scope.workspaceId, scope.projectId, cal.id])).n);
      const r = await db.run('INSERT INTO crm_services (workspace_id, project_id, calendar_id, location_id, name, description, category, duration_minutes, buffer_minutes, price_cents, position, active, ask_location) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, cal.id, locationId, v.name, v.description, v.category, v.duration_minutes, v.buffer_minutes, v.price_cents, pos, v.active ? 1 : 0, v.ask_location ? 1 : 0]);
      await activity(db, scope, 'service.created', r.insertId, v.name);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_services SET location_id=?, name=?, description=?, category=?, duration_minutes=?, buffer_minutes=?, price_cents=?, active=?, ask_location=? WHERE id=? AND workspace_id=?',
      [locationId, v.name, v.description, v.category, v.duration_minutes, v.buffer_minutes, v.price_cents, v.active ? 1 : 0, v.ask_location ? 1 : 0, existing.id, scope.workspaceId]);
    await activity(db, scope, 'service.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}
// The people who can do a service. user_ids replaces the list; empty = nobody is named, bookings use the calendar alone.
export async function setServiceStaff(scope, input) {
  const ids = idList(input.user_ids, 'Team member');
  return tx(async (db) => {
    const s = await ownedRow(db, 'crm_services', scope, input.service_id, 'Service');
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const found = await db.all(`SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${ph})`, [scope.workspaceId, ...ids]);
      if (found.length !== ids.length) fail(400, 'Every team member must belong to this workspace');
    }
    // W3.2 D-A2-039: a role badge and the person's own price for this service. A person whose role or price is not in the request keeps what they had.
    const had = new Map((await db.all('SELECT user_id, role_label, price_cents FROM crm_service_staff WHERE service_id=? AND workspace_id=?', [s.id, scope.workspaceId])).map((r) => [Number(r.user_id), r]));
    const pick = (uid, key, group) => (input[group] && input[group][uid] !== undefined ? input[group][uid] : input[`${key}_${uid}`]);
    const details = ids.map((uid) => {
      const roleIn = pick(uid, 'role', 'roles'); const priceIn = pick(uid, 'price', 'prices'); const prev = had.get(uid);
      return { uid, role: roleIn === undefined ? (prev?.role_label ?? '') : W32.cleanRoleLabel(roleIn), price: priceIn === undefined ? (prev?.price_cents == null ? null : Number(prev.price_cents)) : centsFrom(priceIn, 'Price') };
    });
    await db.run('DELETE FROM crm_service_staff WHERE service_id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    for (const d of details) await db.run('INSERT INTO crm_service_staff (workspace_id, project_id, service_id, user_id, role_label, price_cents) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, d.uid, d.role, d.price]);
    await activity(db, scope, 'service.staff', s.id, `${s.name}: ${ids.length} people`);
    return { service_id: Number(s.id), user_ids: ids };
  });
}
// resources: [{ resource_id, qty }] replaces what the service holds.
export async function setServiceResources(scope, input) {
  let list = input.resources;
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]'); } catch { fail(400, 'Resources are not valid'); } }
  if (!Array.isArray(list) || list.length > 10) fail(400, 'A service holds up to 10 rooms or equipment');
  const seen = new Set();
  const rows = list.map((x) => {
    const id = idOf(x.resource_id, 'Resource'); const qty = Number(x.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 500) fail(400, 'Quantity must be a whole number from 1 to 500');
    if (seen.has(id)) fail(400, 'A resource is listed twice');
    seen.add(id);
    return { id, qty };
  });
  return tx(async (db) => {
    const s = await ownedRow(db, 'crm_services', scope, input.service_id, 'Service');
    for (const r of rows) {
      const res = await ownedRow(db, 'crm_resources', scope, r.id, 'Resource');
      if (r.qty > Number(res.quantity)) fail(400, `${res.name} only has ${res.quantity}`);
    }
    await db.run('DELETE FROM crm_service_resources WHERE service_id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    for (const r of rows) await db.run('INSERT INTO crm_service_resources (workspace_id, project_id, service_id, resource_id, qty) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, s.id, r.id, r.qty]);
    await activity(db, scope, 'service.resources', s.id, `${s.name}: ${rows.length} resources`);
    return { service_id: Number(s.id), resources: rows.length };
  });
}

// ---------- add-ons ----------
export const listAddons = (scope, calendarId) => q('SELECT * FROM crm_service_addons WHERE workspace_id=? AND project_id=? AND calendar_id=? ORDER BY id', [scope.workspaceId, scope.projectId, idOf(calendarId, 'Calendar')]);
export async function saveAddon(scope, input) {
  return tx(async (db) => {
    const existing = input.addon_id ? await ownedRow(db, 'crm_service_addons', scope, input.addon_id, 'Add-on') : null;
    const cal = await ownedCalendar(db, scope, existing ? existing.calendar_id : input.calendar_id);
    if (cal.calendar_type !== 'service') fail(400, 'Add-ons belong to service calendars');
    const v = normalizeAddon(input, existing);
    if (!existing) {
      await capped(db, 'crm_service_addons', scope, 'addons', ' AND calendar_id=?', [cal.id]);
      const r = await db.run('INSERT INTO crm_service_addons (workspace_id, project_id, calendar_id, name, minutes, price_cents, active) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, cal.id, v.name, v.minutes, v.price_cents, v.active ? 1 : 0]);
      await activity(db, scope, 'service_addon.created', r.insertId, v.name);
      return { id: r.insertId };
    }
    await db.run('UPDATE crm_service_addons SET name=?, minutes=?, price_cents=?, active=? WHERE id=? AND workspace_id=?', [v.name, v.minutes, v.price_cents, v.active ? 1 : 0, existing.id, scope.workspaceId]);
    await activity(db, scope, 'service_addon.updated', existing.id, v.name);
    return { id: Number(existing.id) };
  });
}

// ---------- events ----------
const presentEvent = (r, taken = 0) => ({ id: Number(r.id), calendar_id: Number(r.calendar_id), title: r.title, description: r.description, location: r.location, capacity: Number(r.capacity), start_ms: Number(r.start_ms), end_ms: Number(r.end_ms), start_at: new Date(Number(r.start_ms)).toISOString(), end_at: new Date(Number(r.end_ms)).toISOString(), cancelled: !!r.cancelled_at, booked: taken, seats_left: Math.max(0, Number(r.capacity) - taken) });
export async function eventSeatsTaken(db, workspaceId, eventIds) {
  const m = new Map();
  if (!eventIds.length) return m;
  const rows = await db.all(`SELECT event_id, COALESCE(SUM(seats),0) AS n FROM crm_appointments WHERE workspace_id=? AND status<>'cancelled' AND event_id IN (${eventIds.map(() => '?').join(',')}) GROUP BY event_id`, [workspaceId, ...eventIds]);
  for (const r of rows) m.set(Number(r.event_id), Number(r.n));
  return m;
}
export async function listEvents(scope, calendarId, { from = Date.now() - 86400000, includeCancelled = false } = {}) {
  const rows = await q(`SELECT * FROM crm_calendar_events WHERE workspace_id=? AND project_id=? AND calendar_id=? AND end_ms>=?${includeCancelled ? '' : ' AND cancelled_at IS NULL'} ORDER BY start_ms, id LIMIT 500`, [scope.workspaceId, scope.projectId, idOf(calendarId, 'Calendar'), from]);
  const taken = await eventSeatsTaken({ all: q }, scope.workspaceId, rows.map((r) => Number(r.id)));
  return rows.map((r) => presentEvent(r, taken.get(Number(r.id)) || 0));
}
export async function eventCalendarOf(scope, eventId) { return Number((await ownedRow(rd, 'crm_calendar_events', scope, eventId, 'Event')).calendar_id); }
// input.start_ms / end_ms are UTC instants (the tool turns the owner's local date and time into them).
export async function saveEvent(scope, input) {
  return tx(async (db) => {
    const existing = input.event_id ? await ownedRow(db, 'crm_calendar_events', scope, input.event_id, 'Event') : null;
    const cal = await ownedCalendar(db, scope, existing ? existing.calendar_id : input.calendar_id);
    if (cal.calendar_type !== 'event') fail(400, 'Events belong to event calendars');
    const v = normalizeEvent(input, existing);
    if (existing) {
      const taken = (await eventSeatsTaken(db, scope.workspaceId, [Number(existing.id)])).get(Number(existing.id)) || 0;
      if (v.capacity < taken) fail(409, `${taken} seats are already booked`);
      if (v.start_ms !== Number(existing.start_ms) && taken) fail(409, 'People have booked this event. Cancel it and add a new one to move the time.');
      await db.run('UPDATE crm_calendar_events SET title=?, description=?, location=?, capacity=?, start_ms=?, end_ms=? WHERE id=? AND workspace_id=?', [v.title, v.description, v.location, v.capacity, v.start_ms, v.end_ms, existing.id, scope.workspaceId]);
      await activity(db, scope, 'event.updated', existing.id, v.title);
      return { id: Number(existing.id) };
    }
    await capped(db, 'crm_calendar_events', scope, 'events', ' AND calendar_id=?', [cal.id]);
    const r = await db.run('INSERT INTO crm_calendar_events (workspace_id, project_id, calendar_id, title, description, location, start_ms, end_ms, capacity) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, cal.id, v.title, v.description, v.location, v.start_ms, v.end_ms, v.capacity]);
    await activity(db, scope, 'event.created', r.insertId, v.title);
    return { id: r.insertId };
  });
}
// Cancelling an event cancels every booking on it.
export async function cancelEvent(scope, input) {
  return tx(async (db) => {
    const e = await ownedRow(db, 'crm_calendar_events', scope, input.event_id, 'Event');
    if (e.cancelled_at) return { id: Number(e.id), cancelled: 0 };
    await db.run('UPDATE crm_calendar_events SET cancelled_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=?', [e.id, scope.workspaceId]);
    const r = await db.run("UPDATE crm_appointments SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE event_id=? AND workspace_id=? AND status<>'cancelled'", [e.id, scope.workspaceId]);
    await activity(db, scope, 'event.cancelled', e.id, `${e.title}: ${r.affectedRows} bookings`);
    return { id: Number(e.id), cancelled: Number(r.affectedRows) };
  });
}

// ---------- what a booking holds ----------
// A service calendar books through its menu once it has an active service.
export async function serviceMenuExists(db, cal) {
  return cal.calendar_type === 'service' && !!await db.get('SELECT 1 AS x FROM crm_services WHERE calendar_id=? AND workspace_id=? AND active=1 LIMIT 1', [cal.id, cal.workspace_id]);
}
// Returns null when the calendar books the old way (no services, not an event calendar). Otherwise:
// { service, addons, duration, buffer, price_cents, staffIds, resources: [{ resource_id, name, qty, quantity }], locationId, event }
// `want`: { service_id, addon_ids, staff_user_id, event_id, start_ms } (already normalized ids). Throws 4xx for a choice that
// is not offered by THIS calendar (a foreign or inactive service never loads).
export async function loadPlan(db, cal, want = {}) {
  if (cal.calendar_type === 'event') {
    if (want.service_id || (want.addon_ids || []).length) fail(400, 'Event calendars have no services');
    const ev = want.event_id
      ? await db.get('SELECT * FROM crm_calendar_events WHERE id=? AND calendar_id=? AND workspace_id=?', [want.event_id, cal.id, cal.workspace_id])
      : await db.get('SELECT * FROM crm_calendar_events WHERE calendar_id=? AND workspace_id=? AND start_ms=? AND cancelled_at IS NULL', [cal.id, cal.workspace_id, want.start_ms]);
    if (!ev || ev.cancelled_at) fail(409, 'That event is no longer available');
    return { event: ev, duration: Math.round((Number(ev.end_ms) - Number(ev.start_ms)) / 60000), buffer: 0, capacity: Number(ev.capacity), staffIds: [], resources: [], addons: [], service: null, price_cents: null, locationId: null };
  }
  if (cal.calendar_type !== 'service') {
    if (want.service_id || (want.addon_ids || []).length || want.event_id) fail(400, 'This calendar has no services or events');
    return null;
  }
  const live = want.lenient ? '' : ' AND active=1'; // lenient: rebuilding the plan of a booking already made (a service switched off since still reschedules)
  if (!(want.lenient && want.service_id) && !await serviceMenuExists(db, cal)) { if (want.service_id) fail(400, 'That service is not offered'); return null; } // a service calendar with no menu books the old way
  if (!want.service_id) fail(400, 'Choose a service');
  const service = await db.get(`SELECT * FROM crm_services WHERE id=? AND calendar_id=? AND workspace_id=?${live}`, [want.service_id, cal.id, cal.workspace_id]);
  if (!service) fail(400, 'That service is not offered');
  const addonIds = want.addon_ids || [];
  let addons = [];
  if (addonIds.length) {
    addons = await db.all(`SELECT * FROM crm_service_addons WHERE calendar_id=? AND workspace_id=?${live} AND id IN (${addonIds.map(() => '?').join(',')})`, [cal.id, cal.workspace_id, ...addonIds]);
    if (addons.length !== addonIds.length) fail(400, 'One of the add-ons is not offered');
  }
  const duration = totalMinutes(service.duration_minutes, addons.map((a) => a.minutes));
  const staffRows = await db.all('SELECT s.user_id, s.price_cents FROM crm_service_staff s JOIN users u ON u.id=s.user_id AND u.workspace_id=s.workspace_id AND u.deactivated_at IS NULL WHERE s.service_id=? AND s.workspace_id=? ORDER BY s.user_id', [service.id, cal.workspace_id]);
  const staffIds = staffRows.map((r) => Number(r.user_id));
  const staffPrice = want.staff_user_id ? staffRows.find((r) => Number(r.user_id) === Number(want.staff_user_id))?.price_cents : null; // W3.2 D-A2-039
  if (want.staff_user_id && !staffIds.includes(Number(want.staff_user_id))) fail(400, 'That person does not do this service');
  const resRows = await db.all('SELECT sr.resource_id, sr.qty, r.name, r.quantity, r.active FROM crm_service_resources sr JOIN crm_resources r ON r.id=sr.resource_id AND r.workspace_id=sr.workspace_id WHERE sr.service_id=? AND sr.workspace_id=?', [service.id, cal.workspace_id]);
  if (!want.lenient && resRows.some((r) => !r.active)) fail(409, 'A room or equipment this service needs is switched off');
  return {
    event: null, service, addons, duration, buffer: Number(service.buffer_minutes) || Number(cal.buffer_minutes) || 0,
    price_cents: totalPrice(W32.priceWithStaff(service.price_cents == null ? null : Number(service.price_cents), staffPrice == null ? null : Number(staffPrice)), addons.map((a) => (a.price_cents == null ? null : Number(a.price_cents)))),
    staffIds, pinned: want.staff_user_id ? Number(want.staff_user_id) : null,
    resources: resRows.map((r) => ({ resource_id: Number(r.resource_id), name: r.name, qty: Number(r.qty), quantity: Number(r.quantity) })),
    locationId: service.location_id == null ? null : Number(service.location_id), capacity: 1,
  };
}

// Reservations of a resource inside [from, to): who holds how many.
export async function resourceHolds(db, workspaceId, resourceId, from, to, exceptApptId = 0) {
  const rows = await db.all("SELECT ar.start_ms, ar.end_ms, ar.qty FROM crm_appointment_resources ar JOIN crm_appointments a ON a.id=ar.appointment_id AND a.workspace_id=ar.workspace_id WHERE ar.workspace_id=? AND ar.resource_id=? AND a.status<>'cancelled' AND a.id<>? AND ar.start_ms<? AND ar.end_ms>?", [workspaceId, resourceId, exceptApptId, to, from]);
  return rows.map((r) => ({ s: Number(r.start_ms), e: Number(r.end_ms), qty: Number(r.qty) }));
}
export async function resourcesFree(db, cal, plan, start, exceptApptId = 0) {
  const end = start + (plan.duration + plan.buffer) * 60000;
  for (const r of plan.resources) {
    const holds = await resourceHolds(db, cal.workspace_id, r.resource_id, start, end, exceptApptId);
    if (!resourceFits(r.quantity, r.qty, holds, start, end)) return false;
  }
  return true;
}
export async function reserveResources(db, cal, apptId, plan, start) {
  const end = start + (plan.duration + plan.buffer) * 60000;
  await db.run('DELETE FROM crm_appointment_resources WHERE appointment_id=? AND workspace_id=?', [apptId, cal.workspace_id]);
  for (const r of plan.resources) await db.run('INSERT INTO crm_appointment_resources (workspace_id, project_id, appointment_id, resource_id, qty, start_ms, end_ms) VALUES (?,?,?,?,?,?,?)', [cal.workspace_id, cal.project_id, apptId, r.resource_id, r.qty, start, end]);
}

// The menu the public booking page shows: active services by category with add-ons and the people who do each.
export async function publicMenu(cal) {
  const scope = { workspaceId: cal.workspace_id, projectId: cal.project_id };
  if (cal.calendar_type === 'event') return { events: (await listEvents(scope, cal.id)).filter((e) => e.seats_left > 0) };
  if (cal.calendar_type !== 'service') return null;
  const services = await listServices(scope, cal.id, { includeInactive: false });
  if (!services.length) return null;
  const staffIds = [...new Set(services.flatMap((s) => s.staff_ids))];
  const names = staffIds.length ? await q(`SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL AND id IN (${staffIds.map(() => '?').join(',')})`, [cal.workspace_id, ...staffIds]) : [];
  const label = (u) => String(u.name || '').trim() || String(u.email || '').split('@')[0] || 'Team member';
  const locs = await q('SELECT id, name, address FROM crm_locations WHERE workspace_id=? AND project_id=? AND active=1', [cal.workspace_id, cal.project_id]);
  return {
    services: services.map((s) => ({
      id: Number(s.id), name: s.name, description: s.description, category: s.category, duration_minutes: Number(s.duration_minutes), price_cents: s.price_cents,
      ask_location: !!s.ask_location,
      staff: s.staff_ids.map((id) => { const d = s.staff_details.find((x) => x.user_id === id) || {}; return { id, name: label(names.find((u) => Number(u.id) === id) || {}), role_label: d.role_label || '', price_cents: d.price_cents ?? null }; }),
      location: locs.find((l) => Number(l.id) === Number(s.location_id)) || null,
    })),
    addons: (await listAddons(scope, cal.id)).filter((a) => a.active).map((a) => ({ id: Number(a.id), name: a.name, minutes: Number(a.minutes), price_cents: a.price_cents == null ? null : Number(a.price_cents) })),
  };
}
