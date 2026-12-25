// src/pm/tours.js — realty lane 248: the multi-stop buyer tour (migration 248). A tour is a buyer contact, a date, a start
// time and ordered stops (a property of ours or a typed address) with showing minutes and drive minutes typed by hand: no
// geocoder or routing service is called. The schedule is src/pm/tour-schedule.js. A tour has at most one live share link,
// /share/tour/<32 hex>: only the sha256 of the token is stored, the token is shown once when it is made, a new link turns
// the old one off, and a revoked link, or a canceled tour, answers 404. The link and the PDF show times, addresses, the
// agent's name and the buyer's name: never a phone, an email, a CRM id or any amount. A stop may book a showing on the
// existing showings model (src/pm/showings.js requestShowing); nothing is sent to anyone.
import crypto from 'node:crypto';
import { hashToken } from '../util/token-hash.js';
import { q, one } from '../db.js';
import { fail, str, idOf, activity } from '../crm/store.js';
import { retryTx, dateOf, fmtDate } from '../field/store.js';
import { brandOf } from '../field/share-pages.js';
import { requirePropertyAccess } from './access.js';
import { buildSchedule, parseHHMM, hhmm, MAX_STOPS } from './tour-schedule.js';
import { requestShowing } from './showings.js';

export const TOUR_STATUSES = ['planned', 'done', 'canceled'];
export const STATUS_LABELS = { planned: 'Planned', done: 'Done', canceled: 'Canceled' };
const W = (s) => [s.workspaceId, s.projectId];
const blank = (v) => v == null || String(v).trim() === '';
const TOKEN = /^[a-f0-9]{32}$/;
export const newToken = () => crypto.randomBytes(16).toString('hex');
export { hashToken }; // the shared helper (src/util/token-hash.js)
export const tourPath = (token) => `/share/tour/${token}`;

async function contactOf(scope, id) {
  const c = await one('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(id, 'Buyer'), ...W(scope)]);
  if (!c) fail(404, 'Buyer contact not found');
  return { id: Number(c.id), name: c.name };
}
function startOf(v) {
  const s = String(v ?? '').trim();
  try { parseHHMM(s); } catch (e) { fail(400, e.message); }
  return s;
}
const scheduleOf = (start_time, stops) => {
  let s;
  try { s = buildSchedule({ start_time, stops }); } catch (e) { if (e instanceof RangeError) fail(400, e.message); throw e; }
  if (s.past_midnight) fail(400, 'This tour would run past midnight. Shorten a stop or start earlier.');
  return s;
};
async function lockTour(db, scope, id) {
  const t = await db.get('SELECT * FROM rf_tours WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Tour'), ...W(scope)]);
  if (!t) fail(404, 'Tour not found');
  return t;
}
const stopsOf = (db, tour) => db.all('SELECT * FROM rf_tour_stops WHERE tour_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [tour.id, tour.workspace_id, tour.project_id]);
const addressOfProperty = (p) => [p.address_line1, [p.city, p.state].filter(Boolean).join(', ')].filter(Boolean).join(', ') || p.name;

export async function createTour(scope, input = {}) {
  const c = await contactOf(scope, input.contact_id);
  const on = dateOf(input.tour_on, 'Tour date');
  if (!on) fail(400, 'Pick the tour date');
  const start = startOf(input.start_time);
  const title = str(input.title, { max: 160, label: 'Title' }) || `Home tour for ${c.name}`.slice(0, 160);
  return retryTx(async (db) => {
    const r = await db.run('INSERT INTO rf_tours (workspace_id, project_id, contact_id, title, tour_on, start_time, agent_name, notes, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [...W(scope), c.id, title, on, start, str(input.agent_name, { max: 120, label: "Agent's name" }), str(input.notes, { max: 2000, label: 'Notes' }), scope.userId ?? null]);
    await activity(db, scope, 'pm.tour.created', r.insertId, `${title}; ${on}`);
    return { id: Number(r.insertId) };
  });
}

export async function updateTour(scope, input = {}) {
  const start = startOf(input.start_time);
  const on = dateOf(input.tour_on, 'Tour date');
  if (!on) fail(400, 'Pick the tour date');
  return retryTx(async (db) => {
    const t = await lockTour(db, scope, input.tour_id);
    if (t.status !== 'planned') fail(409, `A ${t.status} tour can no longer be edited`);
    scheduleOf(start, await stopsOf(db, t));
    const title = str(input.title, { max: 160, label: 'Title' }) || t.title;
    await db.run('UPDATE rf_tours SET title=?, tour_on=?, start_time=?, agent_name=?, notes=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',
      [title, on, start, str(input.agent_name, { max: 120, label: "Agent's name" }), str(input.notes, { max: 2000, label: 'Notes' }), t.id, ...W(scope)]);
    await activity(db, scope, 'pm.tour.updated', t.id, title);
    return { id: Number(t.id) };
  });
}

export async function setTourStatus(scope, input = {}) {
  const status = String(input.status ?? '').trim().toLowerCase();
  if (!TOUR_STATUSES.includes(status)) fail(400, 'Mark a tour planned, done or canceled');
  return retryTx(async (db) => {
    const t = await lockTour(db, scope, input.tour_id);
    await db.run('UPDATE rf_tours SET status=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [status, t.id, ...W(scope)]);
    await activity(db, scope, `pm.tour.${status}`, t.id, t.title);
    return { id: Number(t.id), status };
  });
}

// ---------- stops ----------
async function stopFields(scope, input) {
  const sh = blank(input.showing_minutes) ? 30 : Number(String(input.showing_minutes).trim());
  const dr = blank(input.drive_minutes) ? 0 : Number(String(input.drive_minutes).trim());
  let propertyId = 0; let address = str(input.address, { max: 255, label: 'Address' });
  if (!blank(input.property_id)) {
    const pid = idOf(input.property_id, 'Property');
    await requirePropertyAccess(scope, pid);
    const p = await one('SELECT id, name, address_line1, city, state, archived_at FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [pid, ...W(scope)]);
    if (!p || p.archived_at) fail(404, 'Property not found');
    propertyId = Number(p.id); if (!address) address = addressOfProperty(p);
  }
  if (!address) fail(400, 'Pick a property or type the address');
  return { property_id: propertyId, address, showing_minutes: sh, drive_minutes: dr, note: str(input.note, { max: 300, label: 'Note' }) };
}
async function renumber(db, tour) {
  const stops = await stopsOf(db, tour);
  let i = 0;
  for (const s of stops) { i += 1; if (Number(s.position) !== i) await db.run('UPDATE rf_tour_stops SET position=? WHERE id=? AND workspace_id=? AND project_id=?', [i, s.id, tour.workspace_id, tour.project_id]); s.position = i; }
  return stops;
}

export async function addStop(scope, input = {}) {
  const f = await stopFields(scope, input);
  return retryTx(async (db) => {
    const t = await lockTour(db, scope, input.tour_id);
    if (t.status !== 'planned') fail(409, `A ${t.status} tour can no longer be edited`);
    const stops = await stopsOf(db, t);
    if (stops.length >= MAX_STOPS) fail(409, `A tour has at most ${MAX_STOPS} stops`);
    scheduleOf(t.start_time, [...stops, f]);
    const r = await db.run('INSERT INTO rf_tour_stops (workspace_id, project_id, tour_id, position, property_id, address, showing_minutes, drive_minutes, note) VALUES (?,?,?,?,?,?,?,?,?)',
      [...W(scope), t.id, stops.length + 1, f.property_id, f.address, f.showing_minutes, f.drive_minutes, f.note]);
    await db.run('UPDATE rf_tours SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [t.id, ...W(scope)]);
    await activity(db, scope, 'pm.tour.stop_added', t.id, f.address);
    return { id: Number(r.insertId), tour_id: Number(t.id) };
  });
}

async function lockStop(db, scope, id) {
  const s = await db.get('SELECT * FROM rf_tour_stops WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Stop'), ...W(scope)]);
  if (!s) fail(404, 'Stop not found');
  const t = await lockTour(db, scope, s.tour_id);
  if (t.status !== 'planned') fail(409, `A ${t.status} tour can no longer be edited`);
  return { stop: s, tour: t };
}

export async function updateStop(scope, input = {}) {
  const f = await stopFields(scope, input);
  return retryTx(async (db) => {
    const { stop, tour } = await lockStop(db, scope, input.stop_id);
    const stops = (await stopsOf(db, tour)).map((s) => (Number(s.id) === Number(stop.id) ? { ...s, ...f } : s));
    scheduleOf(tour.start_time, stops);
    await db.run('UPDATE rf_tour_stops SET property_id=?, address=?, showing_minutes=?, drive_minutes=?, note=? WHERE id=? AND workspace_id=? AND project_id=?', [f.property_id, f.address, f.showing_minutes, f.drive_minutes, f.note, stop.id, ...W(scope)]);
    await db.run('UPDATE rf_tours SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [tour.id, ...W(scope)]);
    return { id: Number(stop.id), tour_id: Number(tour.id) };
  });
}

export async function moveStop(scope, input = {}) {
  const dir = String(input.dir ?? '').trim().toLowerCase();
  if (!['up', 'down'].includes(dir)) fail(400, 'Move a stop up or down');
  return retryTx(async (db) => {
    const { stop, tour } = await lockStop(db, scope, input.stop_id);
    const stops = await renumber(db, tour);
    const i = stops.findIndex((s) => Number(s.id) === Number(stop.id));
    const j = dir === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= stops.length) return { id: Number(stop.id), tour_id: Number(tour.id), unchanged: true };
    [stops[i], stops[j]] = [stops[j], stops[i]];
    scheduleOf(tour.start_time, stops);
    for (let k = 0; k < stops.length; k++) await db.run('UPDATE rf_tour_stops SET position=? WHERE id=? AND workspace_id=? AND project_id=?', [k + 1, stops[k].id, ...W(scope)]);
    await db.run('UPDATE rf_tours SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [tour.id, ...W(scope)]);
    return { id: Number(stop.id), tour_id: Number(tour.id) };
  });
}

export async function removeStop(scope, input = {}) {
  return retryTx(async (db) => {
    const { stop, tour } = await lockStop(db, scope, input.stop_id);
    await db.run('DELETE FROM rf_tour_stops WHERE id=? AND workspace_id=? AND project_id=?', [stop.id, ...W(scope)]);
    await renumber(db, tour);
    await db.run('UPDATE rf_tours SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [tour.id, ...W(scope)]);
    await activity(db, scope, 'pm.tour.stop_removed', tour.id, stop.address);
    return { id: Number(stop.id), tour_id: Number(tour.id) };
  });
}

// A stop on one of our properties books a showing on the existing showings model, at the stop's arrival time and for its
// showing minutes. The booking waits on the seller like any showing; this sends nothing.
export async function requestStopShowing(scope, input = {}) {
  const t0 = await one('SELECT s.id, s.property_id, s.showing_id, s.tour_id FROM rf_tour_stops s WHERE s.id=? AND s.workspace_id=? AND s.project_id=?', [idOf(input.stop_id, 'Stop'), ...W(scope)]);
  if (!t0) fail(404, 'Stop not found');
  if (!Number(t0.property_id)) fail(400, 'Only a stop on one of your properties can book a showing');
  if (Number(t0.showing_id)) fail(409, 'A showing is already booked for this stop');
  const tour = await readTour(scope, t0.tour_id);
  if (tour.status !== 'planned') fail(409, `A ${tour.status} tour can no longer book showings`);
  const row = tour.schedule.rows.find((r) => Number(r.id) === Number(t0.id));
  const agent = str(input.agent_name, { max: 120, label: "Agent's name" }) || tour.agent_name || (await one('SELECT name FROM users WHERE id=? AND workspace_id=?', [scope.userId ?? 0, scope.workspaceId]))?.name || tour.contact_name;
  const booked = await requestShowing(scope, {
    kind: 'showing', property_id: t0.property_id, calendar_id: input.calendar_id, date: tour.tour_on, time: hhmm(row.arrive_min), duration_minutes: row.showing_minutes,
    agent_name: agent, notes: `Buyer tour: ${tour.title}`, request_key: input.request_key,
  });
  await retryTx(async (db) => {
    await db.run('UPDATE rf_tour_stops SET showing_id=? WHERE id=? AND workspace_id=? AND project_id=? AND showing_id=0', [booked.id, t0.id, ...W(scope)]);
    await activity(db, scope, 'pm.tour.showing_requested', tour.id, row.address);
  });
  return { id: Number(t0.id), tour_id: tour.id, showing_id: booked.id, replay: booked.replay };
}

// ---------- reads ----------
function shape(t, stops, extra = {}) {
  const schedule = scheduleOf(t.start_time, stops.map((s) => ({
    id: Number(s.id), property_id: Number(s.property_id) || null, address: s.address, note: s.note || '', showing_id: Number(s.showing_id) || null, showing_minutes: Number(s.showing_minutes), drive_minutes: Number(s.drive_minutes),
  })));
  return { id: Number(t.id), contact_id: Number(t.contact_id), title: t.title, tour_on: fmtDate(t.tour_on), start_time: t.start_time, agent_name: t.agent_name || '', notes: t.notes || '', status: t.status, status_label: STATUS_LABELS[t.status] || t.status, schedule, ...extra };
}
export async function readTour(scope, id) {
  const t = await one('SELECT t.*, c.name AS contact_name FROM rf_tours t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id WHERE t.id=? AND t.workspace_id=? AND t.project_id=?', [idOf(id, 'Tour'), ...W(scope)]);
  if (!t) fail(404, 'Tour not found');
  const stops = await q('SELECT * FROM rf_tour_stops WHERE tour_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [t.id, ...W(scope)]);
  const link = await one('SELECT created_at, views, last_viewed_at FROM rf_tour_links WHERE tour_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1', [t.id, ...W(scope)]);
  return shape(t, stops, { contact_name: t.contact_name, link: link ? { created_at: link.created_at, views: Number(link.views || 0), last_viewed_at: link.last_viewed_at || null } : null });
}
export async function listTours(scope, input = {}) {
  const when = ['upcoming', 'past', 'all'].includes(input.when) ? input.when : 'upcoming';
  const today = new Date().toISOString().slice(0, 10);
  const where = ['t.workspace_id=?', 't.project_id=?']; const args = [...W(scope)];
  if (when === 'upcoming') { where.push('t.tour_on >= ?'); args.push(today); } else if (when === 'past') { where.push('t.tour_on < ?'); args.push(today); }
  if (!blank(input.contact_id)) { where.push('t.contact_id=?'); args.push(idOf(input.contact_id, 'Buyer')); }
  const rows = await q(`SELECT t.id, t.title, t.tour_on, t.start_time, t.status, c.name AS contact_name, (SELECT COUNT(*) FROM rf_tour_stops s WHERE s.tour_id=t.id AND s.workspace_id=t.workspace_id AND s.project_id=t.project_id) AS stops,
    EXISTS (SELECT 1 FROM rf_tour_links l WHERE l.tour_id=t.id AND l.workspace_id=t.workspace_id AND l.project_id=t.project_id AND l.revoked_at IS NULL) AS shared
    FROM rf_tours t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
    WHERE ${where.join(' AND ')} ORDER BY t.tour_on ${when === 'past' ? 'DESC' : 'ASC'}, t.start_time, t.id LIMIT 300`, args);
  return rows.map((r) => ({ id: Number(r.id), title: r.title, tour_on: fmtDate(r.tour_on), start_time: r.start_time, status: r.status, status_label: STATUS_LABELS[r.status] || r.status, contact_name: r.contact_name, stops: Number(r.stops), shared: !!Number(r.shared) }));
}

// ---------- the share link ----------
// One live link per tour: making a new one turns the old one off. Returns the token ONCE; only its hash is stored.
export async function createTourLink(scope, input = {}) {
  return retryTx(async (db) => {
    const t = await lockTour(db, scope, input.tour_id);
    if (t.status === 'canceled') fail(409, 'This tour is canceled. Mark it planned again before sharing it.');
    await db.run('UPDATE rf_tour_links SET revoked_at=NOW(3) WHERE tour_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [t.id, ...W(scope)]);
    const token = newToken();
    await db.run('INSERT INTO rf_tour_links (workspace_id, project_id, tour_id, token_hash, created_by) VALUES (?,?,?,?,?)', [...W(scope), t.id, hashToken(token), scope.userId ?? null]);
    await activity(db, scope, 'pm.tour.link_made', t.id, t.title); // never the token
    return { tour_id: Number(t.id), token, path: tourPath(token) };
  });
}
export async function revokeTourLink(scope, input = {}) {
  return retryTx(async (db) => {
    const t = await lockTour(db, scope, input.tour_id);
    const r = await db.run('UPDATE rf_tour_links SET revoked_at=NOW(3) WHERE tour_id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL', [t.id, ...W(scope)]);
    if (!r.affectedRows) fail(404, 'This tour has no live share link');
    await activity(db, scope, 'pm.tour.link_revoked', t.id, t.title);
    return { tour_id: Number(t.id), revoked: true };
  });
}

// Public: no scope. null for a malformed, unknown or revoked token and for a canceled tour. The view is what the buyer may
// see: the brand, the title, the date and times, the addresses, the stop notes, the agent's name and the buyer's name.
export async function readTourByToken(token) {
  const t = String(token ?? '');
  if (!TOKEN.test(t)) return null;
  const row = await one(`SELECT l.id AS link_id, t.*, c.name AS contact_name FROM rf_tour_links l
    JOIN rf_tours t ON t.id=l.tour_id AND t.workspace_id=l.workspace_id AND t.project_id=l.project_id AND t.status<>'canceled'
    JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
    WHERE l.token_hash=? AND l.revoked_at IS NULL`, [hashToken(t)]);
  if (!row) return null;
  const stops = await q('SELECT * FROM rf_tour_stops WHERE tour_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [row.id, row.workspace_id, row.project_id]);
  const tour = shape(row, stops);
  return {
    link_id: Number(row.link_id), workspace_id: row.workspace_id, project_id: row.project_id, brand: await brandOf(row.workspace_id),
    ...publicTour({ ...tour, contact_name: row.contact_name }),
  };
}
// The fields a public page or PDF may carry: no contact id, property id, showing id, email or phone.
export function publicTour(t) {
  return {
    title: t.title, buyer_name: t.contact_name, agent_name: t.agent_name, tour_on: t.tour_on, notes: t.notes, status_label: t.status_label,
    start: t.schedule.start, end: t.schedule.end, total_minutes: t.schedule.total_minutes, total_drive_minutes: t.schedule.total_drive_minutes, total_showing_minutes: t.schedule.total_showing_minutes,
    stops: t.schedule.rows.map((r) => ({ position: r.position, address: r.address, arrive: r.arrive, depart: r.depart, showing_minutes: r.showing_minutes, drive_minutes: r.drive_minutes, note: r.note })),
  };
}
export async function bumpTourViews(link) { await q('UPDATE rf_tour_links SET views=views+1, last_viewed_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?', [link.link_id, link.workspace_id, link.project_id]); }
