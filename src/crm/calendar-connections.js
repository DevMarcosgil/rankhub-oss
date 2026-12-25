// Outlook and iCloud calendar connections (GHL parity wave 2, lane 18; GHL-060, GHL-062). A person connects their own
// calendar; we read when they are busy so a booking never lands on top of it, and write our bookings to it. Google sync of the
// Field calendar is separate (src/field/gcal-sync.js) and untouched.
//   - credentials are sealed with src/vault.js, bound to the connection, and never returned
//   - the busy times are cached in crm_external_busy by a job about every 10 minutes (or "Sync now"); booking reads the cache
//   - our own events written back to their calendar are left out of the busy cache, so a booking never blocks itself
//   - Outlook needs the owner's Microsoft app keys; iCloud needs the person's Apple ID and an app-specific password.
//     Neither exists today, so both are 'built-needs-key': nothing leaves the server until a real connection is made.
// Same contract as depth.js: every function takes a scope { workspaceId, projectId, userId } from the session.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { seal, unseal } from '../vault.js';
import { registerJob, enqueue } from '../jobs.js';
import { notify } from './notifications.js';
import * as outlook from '../integrations/outlook-calendar.js';
import * as icloud from '../integrations/icloud-caldav.js';
import * as gcal from '../integrations/gcal.js';
import * as calendly from '../integrations/calendly.js';
import { openTokens, sealTokens, googleTimes } from '../field/gcal-sync.js';

export const SYNC_JOB = 'crm_calendar_sync';
export const WRITEBACK_JOB = 'crm_calendar_writeback';
// Batch R2: 'google' (GHL-059, CRM_GOOGLE_CALENDAR) reuses the person's Field Google account, and 'calendly' (D-A2-037,
// CRM_CALENDLY_SYNC) reads busy time from a personal access token. Both join the same busy cache and scheduler as outlook/icloud.
export const PROVIDERS = ['outlook', 'icloud', 'google', 'calendly'];
export const googleOn = () => config.crm?.googleCalendar === true;
export const calendlyOn = () => config.crm?.calendlySync === true;
const PROVIDER_ERRORS = [outlook.OutlookError, icloud.ICloudError, gcal.GcalError, calendly.CalendlyError];
const isProviderError = (e) => PROVIDER_ERRORS.some((K) => e instanceof K);
export const SYNC_MINUTES = 10;
const BEHIND_MS = 86400000;
const AHEAD_MS = 60 * 86400000;

const binding = (r) => `crm_calendar_connection:${r.workspace_id}:${r.project_id}:${r.user_id}:${r.provider}`;
const safe = (r) => ({ id: Number(r.id), user_id: Number(r.user_id), provider: r.provider, account_label: r.account_label, calendar_name: r.calendar_ref, write_back: !!r.write_back, check_conflicts: r.check_conflicts === undefined ? true : !!Number(r.check_conflicts), status: r.status, last_sync_at: r.last_sync_at, last_error: r.last_error });

// ---------- adapters ----------
// One place makes a client from a stored connection, so tests can swap in a fake: setAdapterFactory(fn | null).
let factory = null;
export const setAdapterFactory = (fn) => { factory = fn; };
async function clientFor(row) {
  if (factory) return factory(row);
  const secret = unseal(row.secret, binding(row));
  if (row.provider === 'outlook') {
    return outlook.makeClient({ tokens: secret, onTokens: async (t) => { await q('UPDATE crm_calendar_connections SET secret=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal(t, binding(row))), row.id, row.workspace_id]); } });
  }
  if (row.provider === 'calendly') return calendly.makeClient({ token: secret?.token });
  if (row.provider === 'google') return googleAdapter(row);
  return icloud.makeClient({ credentials: secret });
}
// Batch R2 GHL-059: the Google adapter over the person's Field Google account (field_gcal_accounts). The tokens stay in the Field
// account, sealed with its own binding; a refresh writes them back there. The connection row itself holds no Google secret.
async function googleAdapter(row) {
  const account = await one('SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=?', [row.workspace_id, row.project_id, row.user_id]);
  if (!account || account.status !== 'active') throw new gcal.GcalError('Google Calendar is not connected in Field for this person.', { kind: 'revoked' });
  let tokens;
  try { tokens = openTokens(account); } catch { throw new gcal.GcalError('The saved Google sign-in cannot be read. Connect Google again in Field.', { kind: 'revoked' }); }
  const client = gcal.makeClient({ tokens, onTokens: async (t) => { await q('UPDATE field_gcal_accounts SET tokens=? WHERE id=? AND workspace_id=?', [JSON.stringify(sealTokens(account.workspace_id, account.user_id, t)), account.id, account.workspace_id]); } });
  const calendarId = row.calendar_ref || account.calendar_id || 'primary';
  const asEvent = (ev) => ({ summary: ev.title, description: ev.description || '', start: { dateTime: new Date(ev.startMs).toISOString() }, end: { dateTime: new Date(ev.endMs).toISOString() } });
  return {
    async busy(fromMs, toMs) {
      const { items } = await client.listEvents(calendarId, { timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString() });
      return (items || []).filter((i) => i.status !== 'cancelled').map((i) => { const t = googleTimes(i); return t ? { uid: i.id, start_ms: t.startMs, end_ms: t.endMs } : null; }).filter(Boolean);
    },
    async createEvent(ev) { const r = await client.insert(calendarId, asEvent(ev)); return r.id; },
    async updateEvent(id, ev) { await client.patch(calendarId, id, asEvent(ev)); },
    async deleteEvent(id) { await client.remove(calendarId, id); },
    async whoami() { const cals = await client.listCalendars(); return cals.find((c) => c.primary)?.summary || account.google_email || 'Google Calendar'; },
  };
}
export function providerStatus() {
  return {
    outlook: { configured: outlook.outlookConfigured(), needs: 'Microsoft app keys (MS_CLIENT_ID, MS_CLIENT_SECRET)' },
    icloud: { configured: true, needs: "An Apple ID and an app-specific password made at appleid.apple.com" },
    google: { configured: googleOn(), needs: 'Switch on CRM_GOOGLE_CALENDAR, and connect Google in Field first (the same sign-in is reused)' },
    calendly: { configured: calendlyOn(), needs: 'Switch on CRM_CALENDLY_SYNC, then paste a Calendly personal access token (busy time only — Calendly has no event-create API)' },
  };
}

// ---------- connecting ----------
export async function listConnections(scope, { all = false } = {}) {
  const rows = await q(`SELECT * FROM crm_calendar_connections WHERE workspace_id=? AND project_id=?${all ? '' : ' AND user_id=?'} ORDER BY id`, all ? [scope.workspaceId, scope.projectId] : [scope.workspaceId, scope.projectId, scope.userId]);
  return rows.map(safe);
}
async function saveConnection(db, scope, { provider, label, secret, calendarRef = '' }) {
  const row = { workspace_id: scope.workspaceId, project_id: scope.projectId, user_id: scope.userId, provider };
  const sealed = JSON.stringify(seal(secret, binding(row)));
  await db.run(`INSERT INTO crm_calendar_connections (workspace_id, project_id, user_id, provider, account_label, secret, calendar_ref, status, last_error)
    VALUES (?,?,?,?,?,?,?,'active','') ON DUPLICATE KEY UPDATE account_label=VALUES(account_label), secret=VALUES(secret), calendar_ref=VALUES(calendar_ref), status='active', last_error='', alerted_at=NULL`,
  [scope.workspaceId, scope.projectId, scope.userId, provider, label, sealed, calendarRef]);
  const saved = await db.get('SELECT id FROM crm_calendar_connections WHERE project_id=? AND user_id=? AND provider=? AND workspace_id=?', [scope.projectId, scope.userId, provider, scope.workspaceId]);
  await activity(db, scope, 'calendar_connection.saved', saved.id, `${provider}: ${label}`);
  return Number(saved.id);
}
// App-specific passwords look like abcd-efgh-ijkl-mnop. An ordinary Apple password never works for calendars, so it is refused up front.
const APP_PASSWORD = /^[a-z]{4}(-?[a-z]{4}){3}$/;
export async function connectIcloud(scope, input) {
  const appleId = str(input.apple_id, { max: 190, min: 3, label: 'Apple ID' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(appleId)) fail(400, 'Enter your Apple ID email');
  const password = String(input.app_password ?? '').trim().toLowerCase();
  if (!APP_PASSWORD.test(password)) fail(400, 'Enter an app-specific password (like abcd-efgh-ijkl-mnop) made at appleid.apple.com, not your Apple ID password');
  const row = { provider: 'icloud', workspace_id: scope.workspaceId, project_id: scope.projectId, user_id: scope.userId };
  const credentials = { apple_id: appleId, app_password: password };
  const client = factory ? await factory({ ...row, secret: null, credentials }) : icloud.makeClient({ credentials });
  let found;
  try { found = await client.discover(str(input.calendar_name, { max: 120, label: 'Calendar name' })); }
  catch (e) {
    if (e instanceof icloud.ICloudError) fail(e.kind === 'revoked' ? 400 : 502, e.kind === 'revoked' ? 'Apple did not accept that Apple ID and app-specific password.' : `iCloud: ${e.message}`);
    throw e;
  }
  const id = await tx((db) => saveConnection(db, scope, { provider: 'icloud', label: appleId, secret: { ...credentials, calendar_url: found.calendar_url }, calendarRef: found.name || '' }));
  await enqueueSync(scope.workspaceId, id);
  return { id };
}
// Outlook sign-in: the state ties the callback to this login, project and time (HMAC with the session secret).
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const sign = (p) => crypto.createHmac('sha256', config.sessionSecret || 'rankhub-local-development-only').update(`outlook-calendar:${p}`).digest('base64url');
export function outlookState(scope, now = Date.now()) { const p = b64({ w: scope.workspaceId, p: scope.projectId, u: scope.userId, exp: now + 10 * 60000 }); return `${p}.${sign(p)}`; }
export function readOutlookState(state, now = Date.now()) {
  const [p, mac] = String(state || '').split('.');
  if (!p || !mac || mac.length !== sign(p).length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(sign(p)))) fail(400, 'This sign-in link is not valid. Start again.');
  let s; try { s = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { fail(400, 'This sign-in link is not valid. Start again.'); }
  if (!s || !Number.isSafeInteger(s.w) || !Number.isSafeInteger(s.p) || !Number.isSafeInteger(s.u) || now > Number(s.exp)) fail(400, 'This sign-in link expired. Start again.');
  return { workspaceId: s.w, projectId: s.p, userId: s.u };
}
export function outlookConnectUrl(scope, redirectUri) {
  try { return outlook.authUrl({ state: outlookState(scope), redirectUri }); }
  catch (e) { if (e instanceof outlook.OutlookError) fail(409, e.message); throw e; }
}
export async function connectOutlook(scope, { code, redirectUri }) {
  let tokens; let label;
  try {
    if (factory) { const c = await factory({ provider: 'outlook', code }); label = await c.whoami(); tokens = c.tokens(); }
    else {
      const c = outlook.makeClient({ tokens: await outlook.exchangeCode({ code: String(code || ''), redirectUri }) });
      label = await c.whoami(); tokens = c.tokens();
    }
    label = label || 'Outlook';
  } catch (e) { if (e instanceof outlook.OutlookError) fail(e.kind === 'needs_key' ? 409 : 400, e.message); throw e; }
  const id = await tx((db) => saveConnection(db, scope, { provider: 'outlook', label, secret: tokens }));
  await enqueueSync(scope.workspaceId, id);
  return { id };
}
// Batch R2 GHL-059: link the person's Field Google account as a CRM calendar connection. No second sign-in: the Field consent
// already carries the calendar scopes. The connection stores no secret (an empty sealed object); the adapter reads the Field
// account's tokens at sync time, so disconnecting Google in Field ends this too.
export async function connectGoogle(scope) {
  if (!googleOn()) fail(404, 'Google Calendar connections are switched off on this server.');
  const account = await one("SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=? AND status='active'", [scope.workspaceId, scope.projectId, scope.userId]);
  if (!account) fail(409, 'Connect Google in Field first (Field > Google Calendar), then link it here. The same sign-in is reused.');
  const label = account.google_email || account.calendar_name || 'Google Calendar';
  const id = await tx((db) => saveConnection(db, scope, { provider: 'google', label, secret: {}, calendarRef: account.calendar_id || 'primary' }));
  await enqueueSync(scope.workspaceId, id);
  return { id };
}
// Batch R2 D-A2-037: connect Calendly with a personal access token. The token is checked against Calendly before it is saved,
// sealed on the connection, and never returned. Busy time only: Calendly has no event-create API (see integrations/calendly.js).
export async function connectCalendly(scope, input) {
  if (!calendlyOn()) fail(404, 'Calendly connections are switched off on this server.');
  const token = String(input.token ?? '').trim();
  if (token.length < 20 || token.length > 2000) fail(400, 'Paste your Calendly personal access token (Calendly > Integrations > API & webhooks).');
  let label;
  try { label = factory ? await (await factory({ provider: 'calendly', token })).whoami() : await calendly.makeClient({ token }).whoami(); }
  catch (e) { if (e instanceof calendly.CalendlyError) fail(e.kind === 'revoked' ? 400 : 502, e.kind === 'revoked' ? 'Calendly did not accept that token.' : `Calendly: ${e.message}`); throw e; }
  const id = await tx((db) => saveConnection(db, scope, { provider: 'calendly', label: label || 'Calendly', secret: { token } }));
  await enqueueSync(scope.workspaceId, id);
  return { id };
}
export async function disconnect(scope, input, { isAdmin = false } = {}) {
  return tx(async (db) => {
    const c = await db.get('SELECT * FROM crm_calendar_connections WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.connection_id, 'Connection'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Connection not found');
    if (Number(c.user_id) !== Number(scope.userId) && !isAdmin) fail(403, 'Only the person who connected it can disconnect it.');
    for (const t of ['crm_external_busy', 'crm_external_events']) await db.run(`DELETE FROM ${t} WHERE connection_id=? AND workspace_id=?`, [c.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_calendar_connections WHERE id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    await activity(db, scope, 'calendar_connection.removed', c.id, `${c.provider}: ${c.account_label}`);
    return { removed: true };
  });
}
// W3.3 GHL-061: one primary linked calendar per person. Turning write-back on for a connection turns it off on that person's others, so
// bookings are written to exactly one calendar. Turning it off leaves none.
export async function setWriteBack(scope, input) {
  const on = ['1', 'true', 'on', true, 1].includes(input.write_back);
  const id = idOf(input.connection_id, 'Connection');
  return tx(async (db) => {
    const c = await db.get('SELECT id FROM crm_calendar_connections WHERE id=? AND workspace_id=? AND project_id=? AND user_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId, scope.userId]);
    if (!c) fail(404, 'Connection not found');
    if (on) await db.run('UPDATE crm_calendar_connections SET write_back=0 WHERE workspace_id=? AND project_id=? AND user_id=? AND id<>?', [scope.workspaceId, scope.projectId, scope.userId, id]);
    await db.run('UPDATE crm_calendar_connections SET write_back=? WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?', [on ? 1 : 0, id, scope.workspaceId, scope.projectId, scope.userId]);
    await activity(db, scope, 'calendar_connection.primary', id, on ? 'primary for new bookings' : 'no longer primary');
    return { write_back: on, primary_id: on ? id : null };
  });
}
// W3.3 GHL-061: a connection can be conflict-only (its busy time blocks slots, nothing is written to it), write-only, both or neither.
export async function setConflictCheck(scope, input) {
  const on = ['1', 'true', 'on', true, 1].includes(input.check_conflicts);
  const r = await q('UPDATE crm_calendar_connections SET check_conflicts=? WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?', [on ? 1 : 0, idOf(input.connection_id, 'Connection'), scope.workspaceId, scope.projectId, scope.userId]);
  if (!Number(r.affectedRows)) fail(404, 'Connection not found');
  return { check_conflicts: on };
}
// W3.3 D-A2-036: when a connection's sign-in stops working the person who connected it gets one alert (not one per sync) until they reconnect.
// The alert never carries the provider's error text, only what to do.
export async function alertDisconnected(row) {
  const claim = await q('UPDATE crm_calendar_connections SET alerted_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND alerted_at IS NULL', [row.id, row.workspace_id]);
  if (!Number(claim.affectedRows)) return false;
  const name = { outlook: 'Outlook', icloud: 'iCloud', google: 'Google Calendar', calendly: 'Calendly' }[row.provider] || row.provider;
  await notify({ workspaceId: row.workspace_id, projectId: row.project_id, userId: row.user_id }, [row.user_id], {
    kind: 'workflow_notification', title: `Your ${name} calendar needs to be connected again`,
    body: `${name} stopped accepting the sign-in for ${String(row.account_label || '').slice(0, 120)}. Until you connect it again, its busy times no longer block your booking slots and new bookings are not written to it.`,
    url: `/crm/calendar-setup?project=${Number(row.project_id)}&tab=connections`,
  });
  return true;
}

// ---------- busy time ----------
// Map user_id -> [{ s, e }] of the busy time their connected calendars reported inside [from, to).
export async function externalBusy(db, cal, userIds, from, to) {
  const out = new Map();
  if (!userIds.length) return out;
  const rows = await db.all(`SELECT b.user_id, b.start_ms, b.end_ms FROM crm_external_busy b JOIN crm_calendar_connections k ON k.id=b.connection_id AND k.workspace_id=b.workspace_id AND k.project_id=b.project_id WHERE b.workspace_id=? AND b.project_id=? AND k.check_conflicts=1 AND k.status='active' AND b.user_id IN (${userIds.map(() => '?').join(',')}) AND b.start_ms<? AND b.end_ms>?`, [cal.workspace_id, cal.project_id, ...userIds, to, from]);
  for (const r of rows) { const k = Number(r.user_id); if (!out.has(k)) out.set(k, []); out.get(k).push({ s: Number(r.start_ms), e: Number(r.end_ms) }); }
  return out;
}
async function enqueueSync(workspaceId, connectionId, slot = Math.floor(Date.now() / (SYNC_MINUTES * 60000))) {
  return enqueue(SYNC_JOB, { key: `calsync:${connectionId}:${slot}`, connectionId: Number(connectionId) }, { workspaceId, dedupe: true });
}
// Reads the connection's busy time and replaces the cache. A dead sign-in marks the connection 'revoked' (reconnect needed).
export async function syncConnection(connectionId, workspaceId, { now = Date.now() } = {}) {
  const row = await one("SELECT * FROM crm_calendar_connections WHERE id=? AND workspace_id=? AND status='active'", [Number(connectionId) || 0, Number(workspaceId) || 0]);
  if (!row) return { skipped: 'not active' };
  try {
    const client = await clientFor(row);
    const busy = await client.busy(now - BEHIND_MS, now + AHEAD_MS);
    const own = new Set((await q('SELECT external_id FROM crm_external_events WHERE connection_id=? AND workspace_id=?', [row.id, row.workspace_id])).map((r) => r.external_id));
    const keep = busy.filter((b) => !own.has(b.uid) && !own.has(String(b.uid).split('#')[0])).slice(0, 5000);
    await tx(async (db) => {
      await db.run('DELETE FROM crm_external_busy WHERE connection_id=? AND workspace_id=?', [row.id, row.workspace_id]);
      for (const b of keep) await db.run('INSERT INTO crm_external_busy (workspace_id, project_id, connection_id, user_id, uid, start_ms, end_ms) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE start_ms=VALUES(start_ms), end_ms=VALUES(end_ms)', [row.workspace_id, row.project_id, row.id, row.user_id, String(b.uid).slice(0, 190), b.start_ms, b.end_ms]);
      await db.run("UPDATE crm_calendar_connections SET last_sync_at=CURRENT_TIMESTAMP, last_error='' WHERE id=? AND workspace_id=?", [row.id, row.workspace_id]);
    });
    return { ok: true, busy: keep.length };
  } catch (e) {
    const kind = e.kind || 'other';
    if (!isProviderError(e)) throw e;
    const dead = kind === 'revoked' || kind === 'needs_key';
    await q('UPDATE crm_calendar_connections SET status=?, last_error=? WHERE id=? AND workspace_id=?', [dead ? 'revoked' : 'active', String(e.message).slice(0, 300), row.id, row.workspace_id]);
    if (dead) { await q('DELETE FROM crm_external_busy WHERE connection_id=? AND workspace_id=?', [row.id, row.workspace_id]); await alertDisconnected(row); } // stale busy time must not block bookings forever
    return { ok: false, kind, error: e.message };
  }
}
export async function syncNow(scope, input) {
  const c = await one('SELECT id, user_id, status FROM crm_calendar_connections WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.connection_id, 'Connection'), scope.workspaceId, scope.projectId]);
  if (!c || Number(c.user_id) !== Number(scope.userId)) fail(404, 'Connection not found');
  if (c.status !== 'active') fail(409, 'This connection needs to be connected again.');
  const r = await syncConnection(c.id, scope.workspaceId);
  if (!r.ok) fail(502, `Sync failed: ${r.error}`);
  return r;
}

// ---------- write-back ----------
// Called after a booking is made, moved or cancelled. Cheap when nobody connected a calendar (one count, no job).
export async function writeBackJob(workspaceId, appointmentId, op) {
  const has = await one("SELECT 1 AS x FROM crm_calendar_connections WHERE workspace_id=? AND status='active' AND write_back=1 LIMIT 1", [workspaceId]);
  if (!has) return null;
  return enqueue(WRITEBACK_JOB, { key: `calwb:${appointmentId}:${op}:${Math.floor(Date.now() / 60000)}`, appointmentId: Number(appointmentId), op }, { workspaceId, dedupe: true });
}
export async function runWriteBack(appointmentId, workspaceId, op) {
  const a = await one('SELECT a.*, k.owner_user_id, k.name AS calendar_name, c.name AS contact_name FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id WHERE a.id=? AND a.workspace_id=?', [Number(appointmentId) || 0, Number(workspaceId) || 0]);
  if (!a) return { skipped: 'gone' };
  const userIds = [...new Set([a.assigned_user_id, a.owner_user_id].filter((v) => v != null).map(Number))];
  if (!userIds.length) return { skipped: 'nobody to write to' };
  const conns = await q(`SELECT * FROM crm_calendar_connections WHERE workspace_id=? AND project_id=? AND status='active' AND write_back=1 AND user_id IN (${userIds.map(() => '?').join(',')})`, [a.workspace_id, a.project_id, ...userIds]);
  const done = [];
  for (const row of conns) {
    const link = await one('SELECT * FROM crm_external_events WHERE connection_id=? AND appointment_id=? AND workspace_id=?', [row.id, a.id, a.workspace_id]);
    const client = await clientFor(row);
    const ev = { title: `${a.title} - ${a.contact_name}`, startMs: Number(a.start_ms), endMs: Number(a.end_ms), description: `Booked on ${a.calendar_name}` };
    try {
      if (op === 'cancel' || a.status === 'cancelled') {
        if (link) { await client.deleteEvent(link.external_id); await q('DELETE FROM crm_external_events WHERE id=? AND workspace_id=?', [link.id, a.workspace_id]); done.push('deleted'); }
      } else if (link) { await client.updateEvent(link.external_id, ev); done.push('updated'); }
      else {
        const id = await client.createEvent(ev);
        await q('INSERT INTO crm_external_events (workspace_id, project_id, connection_id, appointment_id, external_id) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE external_id=VALUES(external_id)', [a.workspace_id, a.project_id, row.id, a.id, String(id).slice(0, 300)]);
        done.push('created');
      }
    } catch (e) {
      if (!isProviderError(e)) throw e;
      const dead = e.kind === 'revoked' || e.kind === 'needs_key';
      await q('UPDATE crm_calendar_connections SET status=?, last_error=? WHERE id=? AND workspace_id=?', [dead ? 'revoked' : 'active', String(e.message).slice(0, 300), row.id, row.workspace_id]);
      if (dead) await alertDisconnected(row);
      done.push(`failed: ${e.message}`);
    }
  }
  return { done };
}

// Worker scheduler (src/worker.js, once a minute): one deduped sync per active connection about every 10 minutes.
export async function ensureCalendarConnectionJobs({ now = Date.now() } = {}) {
  const rows = await q("SELECT id, workspace_id, last_sync_at FROM crm_calendar_connections WHERE workspace_id > 0 AND status='active' LIMIT 500").catch(() => []);
  let queued = 0;
  for (const r of rows) {
    const last = r.last_sync_at ? new Date(r.last_sync_at).getTime() : 0;
    if (last && now - last < SYNC_MINUTES * 60000) continue;
    await enqueueSync(r.workspace_id, r.id, Math.floor(now / (SYNC_MINUTES * 60000)));
    queued++;
  }
  return queued;
}
registerJob(SYNC_JOB, async (job) => ({ done: true, result: await syncConnection(job.payload.connectionId, job.workspace_id) }));
registerJob(WRITEBACK_JOB, async (job) => ({ done: true, result: await runWriteBack(job.payload.appointmentId, job.workspace_id, job.payload.op) }));
