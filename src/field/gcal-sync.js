// src/field/gcal-sync.js — migration 263. Two-way Google Calendar sync for RankHub Field, one account per (workspace,
// project, user): the user's own Google consent (scope calendar.events), a calendar they chose, on/off.
//   PUSH  appointments, job dates, crew dispatch and plan visits the user is assigned to -> Google events. One map row per
//         item (field_gcal_map): deterministic event id, etag, hash of what was pushed. Unchanged items cost no call; an
//         item removed or cancelled in RankHub is deleted from Google. Money is masked in titles without money.view.
//   PULL  events.list with a syncToken. A moved or deleted event that RankHub created comes back (appointments only:
//         rescheduled / cancelled through the CRM's own functions); other kinds keep RankHub's value and the change is
//         logged. Events that exist only in Google are stored (field_gcal_foreign) and shown read-only as kind "google".
//   CONFLICT  both sides changed since the last push: the later modification wins, and the log says which.
//   TWO CALENDARS (migration 277)  appointments go to calendar_id; job dates, crew dispatch and plan visits go to
//         production_calendar_id when one is set. Pull reads both. A map row remembers the calendar it was written to, so
//         an item whose target calendar changed is deleted there and re-created on the new one (never left twice).
//   JOB   `field_gcal_sync`, queued by the worker scheduler about every 10 minutes per enabled account, or by Sync now.
// Everything that talks to the database goes through `store`, everything that talks to Google through `client`, so the
// tests run with neither (test/field.gcal-sync.pure.test.js). Every SQL statement is scoped by workspace_id + project_id.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q as dbq, one as dbone } from '../db.js';
import { seal, unseal } from '../vault.js';
import { registerJob, enqueue } from '../jobs.js';
import { makeClient, GcalError } from '../integrations/gcal.js';
import { BUSINESS_TZ, businessDay } from './store.js';
import { etParts, addDays, KIND_LABELS } from './calendar.js';
import * as team from './team.js';

export const GCAL_JOB = 'field_gcal_sync';
export const SYNC_MINUTES = 10;
export const PUSH_DAYS_BACK = 7;
export const PUSH_DAYS_AHEAD = 120;
export const MAX_WRITES_PER_RUN = 150;
export const PUSHED_KINDS = ['appointment', 'milestone', 'dispatch', 'visit'];
export const PRODUCTION_KINDS = ['milestone', 'dispatch', 'visit']; // job dates, crew dispatch, plan visits
export const READBACK_KINDS = ['appointment']; // moved/deleted in Google -> applied in RankHub; the other kinds keep RankHub's value

const sha1 = s => crypto.createHash('sha1').update(String(s)).digest('hex');
export const eventIdFor = (accountId, kind, ref) => `rh${sha1(`${accountId}:${kind}:${ref}`)}`; // [a-v0-9], 42 chars: valid as a Google event id
export const keyOf = (kind, ref) => `${kind}:${ref}`;
// The calendar an item belongs on, every calendar the account reads, and where a map row's event actually is.
export const calendarFor = (a, kind) => (PRODUCTION_KINDS.includes(kind) && a.production_calendar_id ? a.production_calendar_id : a.calendar_id);
export const calendarsOf = a => [...new Set([a.calendar_id, a.production_calendar_id].filter(Boolean))];
const rowCal = (a, row) => row.calendar_id || a.calendar_id; // rows from before migration 277 live on the main calendar
const asDate = v => (v instanceof Date ? v.getTime() : v ? Date.parse(String(v).includes('T') || String(v).endsWith('Z') ? v : `${String(v).replace(' ', 'T')}Z`) : 0);

// ---------- pure: RankHub event -> Google event ----------
// Only what the user is assigned to goes to their calendar.
// Roofr lane C (RF-10): a work order's dates become a calendar event when it is SENT and its "create event" option is
// on. A draft, or one with create_event off, stays out; an event already pushed is deleted on the next run like any
// event that left the desired set. Dispatch rows from before lane C carry none of these fields and are pushed as before.
export function dispatchWanted(e) {
  if (e.kind !== 'dispatch') return true;
  if (e.create_event === false || e.create_event === 0) return false;
  if (e.wo_status === 'draft' || e.sent === false) return false;
  return true;
}
export function selectAssigned(events, { userId, jobIds }) {
  const uid = Number(userId);
  return events.filter(e => {
    if (e.kind === 'appointment') return Number(e.user_id) === uid;
    if (e.kind === 'dispatch') return dispatchWanted(e) && (Number(e.user_id) === uid || (e.job_id != null && jobIds.has(Number(e.job_id))));
    if (e.kind === 'milestone' || e.kind === 'visit') return e.job_id != null && jobIds.has(Number(e.job_id));
    return false;
  });
}
export function toGoogleEvent(ev, { canMoney, appUrl = config.appUrl } = {}) {
  const mask = s => (canMoney ? String(s ?? '') : team.maskMoneyText(s));
  const summary = mask(ev.title).slice(0, 300) || KIND_LABELS[ev.kind] || 'RankHub';
  const description = [`${KIND_LABELS[ev.kind] || ev.kind}${ev.sub ? `: ${mask(ev.sub)}` : ''}`, ev.crew ? `Crew: ${mask(ev.crew)}` : '', ev.href ? `${appUrl}${ev.href}` : ''].filter(Boolean).join('\n').slice(0, 8000);
  let start; let end;
  if (ev.all_day) {
    const endDate = ev.end && /^\d{4}-\d{2}-\d{2}/.test(String(ev.end)) && String(ev.end).slice(0, 10) > ev.date ? String(ev.end).slice(0, 10) : addDays(ev.date, 1);
    start = { date: ev.date }; end = { date: endDate };
  } else {
    const s = new Date(ev.start); const e = ev.end ? new Date(ev.end) : new Date(s.getTime() + 3600000);
    start = { dateTime: s.toISOString(), timeZone: BUSINESS_TZ }; end = { dateTime: (e > s ? e : new Date(s.getTime() + 3600000)).toISOString(), timeZone: BUSINESS_TZ };
  }
  return { summary, description, start, end, status: 'confirmed', extendedProperties: { private: { rankhub: '1', rh_kind: ev.kind, rh_ref: String(ev.id) } } };
}
const startMsOf = ev => (ev.all_day ? Date.parse(`${ev.date}T00:00:00Z`) : Date.parse(ev.start));
export const hashOf = g => sha1(JSON.stringify([g.summary, g.description, g.start, g.end]));
// Map of key -> { kind, ref, payload, hash, startMs }
export function buildDesired(events, { account, userId, jobIds, canMoney, appUrl }) {
  const out = new Map();
  for (const ev of selectAssigned(events, { userId, jobIds })) {
    if (!PUSHED_KINDS.includes(ev.kind)) continue;
    const payload = toGoogleEvent(ev, { canMoney, appUrl });
    out.set(keyOf(ev.kind, String(ev.id)), { kind: ev.kind, ref: String(ev.id), payload, hash: hashOf(payload), startMs: startMsOf(ev), eventId: eventIdFor(account.id, ev.kind, String(ev.id)), calendarId: calendarFor(account, ev.kind) });
  }
  return out;
}
export function pushWindow(now = new Date()) {
  const today = businessDay(now).date;
  const from = addDays(today, -PUSH_DAYS_BACK); const to = addDays(today, PUSH_DAYS_AHEAD);
  return { from, to, fromMs: Date.parse(`${from}T00:00:00Z`), toMs: Date.parse(`${to}T00:00:00Z`) };
}

// ---------- pure: what a push has to do ----------
// mainCalendar: where map rows without a calendar_id live. A linked item whose target calendar changed is a move.
export function planPush(desired, mapRows, { fromMs, toMs }, { mainCalendar = '' } = {}) {
  const plan = { inserts: [], updates: [], moves: [], deletes: [], drops: [], skipped: 0 };
  const byKey = new Map(mapRows.map(r => [keyOf(r.kind, r.ref), r]));
  for (const [key, d] of desired) {
    const row = byKey.get(key);
    if (!row) plan.inserts.push(d);
    else if (row.state === 'unlinked') plan.skipped++; // removed in Google on purpose: never pushed again
    else if (d.calendarId && (row.calendar_id || mainCalendar) && (row.calendar_id || mainCalendar) !== d.calendarId) plan.moves.push({ d, row });
    else if (row.rh_hash !== d.hash) plan.updates.push({ d, row });
    else plan.skipped++;
  }
  for (const row of mapRows) {
    if (desired.has(keyOf(row.kind, row.ref))) continue;
    const start = Number(row.rh_start_ms);
    if (start >= toMs) continue; // beyond the window: not looked at yet
    if (start < fromMs || row.state === 'unlinked') plan.drops.push(row); // aged out, or nothing left on Google to delete
    else plan.deletes.push(row); // removed or cancelled in RankHub
  }
  return plan;
}

// ---------- pure: Google item helpers ----------
export function googleTimes(item) {
  const s = item?.start; const e = item?.end;
  if (s?.date) return { allDay: true, startDate: s.date, endDate: e?.date || s.date, startMs: Date.parse(`${s.date}T00:00:00Z`), endMs: Date.parse(`${e?.date || s.date}T00:00:00Z`) };
  if (s?.dateTime) return { allDay: false, startMs: Date.parse(s.dateTime), endMs: Date.parse(e?.dateTime || s.dateTime) };
  return null;
}
const isOurs = item => item?.extendedProperties?.private?.rankhub === '1';
export function foreignRow(item) {
  const t = googleTimes(item);
  if (!t) return null;
  const startAt = t.allDay ? t.startDate : new Date(t.startMs).toISOString();
  const endAt = t.allDay ? t.endDate : new Date(t.endMs).toISOString();
  return { google_event_id: item.id, title: String(item.summary || '(no title)').slice(0, 300), start_at: startAt, end_at: endAt, all_day: t.allDay ? 1 : 0, start_ms: t.startMs, html_link: String(item.htmlLink || '').slice(0, 500) };
}

// ---------- SQL store (the only place that touches the database) ----------
export function makeSqlStore({ q = dbq, one = dbone } = {}) {
  const W = (a) => [a.workspace_id, a.project_id];
  return {
    async getAccount(scope, userId) { return one('SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, userId]); },
    async getById(id, workspaceId) { return one('SELECT * FROM field_gcal_accounts WHERE id=? AND workspace_id=?', [id, workspaceId]); },
    async listAccounts(scope) { return q('SELECT a.*, u.name AS user_name, u.email AS user_email FROM field_gcal_accounts a JOIN users u ON u.id=a.user_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.id LIMIT 200', [scope.workspaceId, scope.projectId]); },
    async patchAccount(a, patch) {
      const keys = Object.keys(patch); if (!keys.length) return;
      await q(`UPDATE field_gcal_accounts SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...keys.map(k => (patch[k] !== null && typeof patch[k] === 'object' && !(patch[k] instanceof Date) ? JSON.stringify(patch[k]) : patch[k])), a.id, ...W(a)]);
    },
    async upsertAccount(scope, userId, { email, tokens }) {
      await q(`INSERT INTO field_gcal_accounts (workspace_id, project_id, user_id, google_email, tokens, status) VALUES (?,?,?,?,?, 'active')
        ON DUPLICATE KEY UPDATE google_email=VALUES(google_email), tokens=VALUES(tokens), status='active', pause_reason='', last_error=''`, [scope.workspaceId, scope.projectId, userId, email, JSON.stringify(tokens)]);
      return this.getAccount(scope, userId);
    },
    async deleteAccount(a) {
      for (const t of ['field_gcal_map', 'field_gcal_foreign', 'field_gcal_log']) await q(`DELETE FROM ${t} WHERE account_id=? AND workspace_id=? AND project_id=?`, [a.id, ...W(a)]);
      await q('DELETE FROM field_gcal_accounts WHERE id=? AND workspace_id=? AND project_id=?', [a.id, ...W(a)]);
    },
    // Before a calendar change: pin rows without a calendar to the old main calendar (so the next push moves them), and
    // forget the Google-only events read from the old calendars.
    async prepareCalendarChange(a) {
      await q("UPDATE field_gcal_map SET calendar_id=? WHERE account_id=? AND workspace_id=? AND project_id=? AND calendar_id=''", [a.calendar_id || '', a.id, ...W(a)]);
      await q('DELETE FROM field_gcal_foreign WHERE account_id=? AND workspace_id=? AND project_id=?', [a.id, ...W(a)]);
    },
    async listMap(a) { return q('SELECT * FROM field_gcal_map WHERE account_id=? AND workspace_id=? AND project_id=? LIMIT 20000', [a.id, ...W(a)]); },
    async saveMap(a, r) {
      await q(`INSERT INTO field_gcal_map (account_id, workspace_id, project_id, kind, ref, google_event_id, calendar_id, etag, google_updated, rh_hash, rh_start_ms, last_pushed_at, state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE google_event_id=VALUES(google_event_id), calendar_id=VALUES(calendar_id), etag=VALUES(etag), google_updated=VALUES(google_updated), rh_hash=VALUES(rh_hash), rh_start_ms=VALUES(rh_start_ms), last_pushed_at=VALUES(last_pushed_at), state=VALUES(state)`,
      [a.id, ...W(a), r.kind, r.ref, r.google_event_id, r.calendar_id || '', r.etag || '', r.google_updated || null, r.rh_hash || '', r.rh_start_ms || 0, r.last_pushed_at || null, r.state || 'linked']);
    },
    async deleteMap(a, r) { await q('DELETE FROM field_gcal_map WHERE account_id=? AND workspace_id=? AND project_id=? AND kind=? AND ref=?', [a.id, ...W(a), r.kind, r.ref]); },
    async saveForeign(a, f) {
      await q(`INSERT INTO field_gcal_foreign (account_id, workspace_id, project_id, user_id, google_event_id, title, start_at, end_at, all_day, start_ms, html_link) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE title=VALUES(title), start_at=VALUES(start_at), end_at=VALUES(end_at), all_day=VALUES(all_day), start_ms=VALUES(start_ms), html_link=VALUES(html_link)`,
      [a.id, ...W(a), a.user_id, f.google_event_id, f.title, f.start_at, f.end_at, f.all_day, f.start_ms, f.html_link]);
    },
    async deleteForeign(a, eventId) { await q('DELETE FROM field_gcal_foreign WHERE account_id=? AND workspace_id=? AND project_id=? AND google_event_id=?', [a.id, ...W(a), eventId]); },
    async getAppointment(a, id) { return one('SELECT id, status, start_ms, end_ms, updated_at FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(a)]); },
    async log(a, level, event, ref, message) {
      await q('INSERT INTO field_gcal_log (account_id, workspace_id, project_id, level, event, ref, message) VALUES (?,?,?,?,?,?,?)', [a.id, ...W(a), level, String(event).slice(0, 24), String(ref || '').slice(0, 80), String(message || '').slice(0, 500)]).catch(() => {});
    },
    async recentLog(a, limit = 20) { return q('SELECT level, event, ref, message, created_at FROM field_gcal_log WHERE account_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT ?', [a.id, ...W(a), limit]); },
  };
}
export const sqlStore = makeSqlStore();

// ---------- tokens ----------
const bind = (workspaceId, userId) => `${workspaceId}:gcal:${userId}`;
export const sealTokens = (workspaceId, userId, tokens) => seal(tokens, bind(workspaceId, userId));
export const openTokens = (a) => unseal(a.tokens, bind(a.workspace_id, a.user_id));

// ---------- permissions ----------
// A user manages their own sync; an owner or admin may turn another user's sync off or disconnect it, never connect for them.
export function canManage({ actorUserId, isAdmin, targetUserId }) { return Number(actorUserId) === Number(targetUserId) || !!isAdmin; }
export function publicAccount(a) {
  if (!a) return null;
  let calendars = a.calendars; if (typeof calendars === 'string') { try { calendars = JSON.parse(calendars); } catch { calendars = []; } }
  let counts = a.last_counts; if (typeof counts === 'string') { try { counts = JSON.parse(counts); } catch { counts = null; } }
  return { id: a.id, user_id: a.user_id, user_name: a.user_name || '', user_email: a.user_email || '', google_email: a.google_email, calendar_id: a.calendar_id, calendar_name: a.calendar_name, calendars: calendars || [],
    production_calendar_id: a.production_calendar_id || '', production_calendar_name: a.production_calendar_name || '',
    sync_enabled: !!a.sync_enabled, status: a.status, pause_reason: a.pause_reason, last_sync_at: a.last_sync_at, last_ok_at: a.last_ok_at, last_error: a.last_error, last_counts: counts };
}
export const reconnectPath = (projectId) => `/connect/google?calendar=1&next=${encodeURIComponent(`/field/calendar?project=${projectId}`)}`;

// ---------- account actions (called by the Calendar page) ----------
async function manageable(scope, input, { isAdmin, store = sqlStore }) {
  const target = Number(input.user_id || scope.userId);
  if (!canManage({ actorUserId: scope.userId, isAdmin, targetUserId: target })) { const e = new Error('You can only change your own Google Calendar sync.'); e.crm = true; e.statusCode = 403; throw e; }
  const a = await store.getAccount(scope, target);
  if (!a) { const e = new Error('Google Calendar is not connected for that user.'); e.crm = true; e.statusCode = 404; throw e; }
  return a;
}
const crmFail = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; throw e; };
export async function chooseCalendar(scope, input, { isAdmin = false, store = sqlStore } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  if (Number(a.user_id) !== Number(scope.userId)) crmFail(403, 'Only the user can pick their own Google calendar.');
  const list = publicAccount(a).calendars;
  const cal = list.find(c => c.id === String(input.calendar_id || ''));
  if (!cal) crmFail(400, 'Pick one of your Google calendars from the list (use "Refresh calendars" if it is new).');
  // Production calendar: '' (or the same calendar) = job dates, crew and visits stay on the main calendar.
  const wantedProd = String(input.production_calendar_id || '');
  const prod = wantedProd && wantedProd !== cal.id ? list.find(c => c.id === wantedProd) : null;
  if (wantedProd && wantedProd !== cal.id && !prod) crmFail(400, 'Pick the production calendar from the list (use "Refresh calendars" if it is new).');
  if (cal.id !== a.calendar_id || (prod?.id || '') !== (a.production_calendar_id || '')) {
    await store.prepareCalendarChange(a);
    await store.patchAccount(a, { calendar_id: cal.id, calendar_name: cal.summary.slice(0, 255), production_calendar_id: prod?.id || '', production_calendar_name: (prod?.summary || '').slice(0, 255), sync_token: null, production_sync_token: null, sync_enabled: 0 });
    await store.log(a, 'info', 'calendar', '', `Calendar set to ${cal.summary}${prod ? `; job dates, crew and visits go to ${prod.summary}` : ''}. Sync turned off until you enable it.`);
  }
  return { calendar: cal.summary, production_calendar: prod?.summary || '' };
}
export async function setEnabled(scope, input, { isAdmin = false, store = sqlStore, enqueueJob = enqueueSync } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  const on = String(input.sync_enabled) === '1' || input.sync_enabled === true || input.sync_enabled === 'on';
  if (on) {
    if (Number(a.user_id) !== Number(scope.userId)) crmFail(403, 'Only the user can turn their own sync on.');
    if (!a.calendar_id) crmFail(400, 'Pick a Google calendar first.');
    await store.patchAccount(a, { sync_enabled: 1, status: 'active', pause_reason: '', last_error: '' });
    await enqueueJob(a);
  } else {
    await store.patchAccount(a, { sync_enabled: 0 });
    await store.log(a, 'info', 'off', '', `Sync turned off by user ${scope.userId}.`);
  }
  return { sync_enabled: on };
}
export async function disconnect(scope, input, { isAdmin = false, store = sqlStore } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  await store.deleteAccount(a);
  return { disconnected: true }; // events already on Google stay there; RankHub keeps no token
}
export async function refreshCalendars(scope, input, { isAdmin = false, store = sqlStore, http = fetch } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  if (Number(a.user_id) !== Number(scope.userId)) crmFail(403, 'Only the user can refresh their own calendar list.');
  const client = clientFor(a, { store, http });
  let calendars;
  try { calendars = await client.listCalendars(); }
  catch (e) {
    if (e.kind === 'revoked') { await store.patchAccount(a, { status: 'paused', pause_reason: REVOKED_MESSAGE }); crmFail(409, REVOKED_MESSAGE); }
    crmFail(502, e.kind === 'api_disabled' ? API_DISABLED_MESSAGE : `Google Calendar: ${e.message}`);
  }
  await store.patchAccount(a, { calendars });
  return { count: calendars.length };
}
export async function enqueueSync(a) { return enqueue(GCAL_JOB, { key: `gcal:${a.id}`, accountId: Number(a.id), projectId: Number(a.project_id) }, { workspaceId: a.workspace_id, dedupe: true }); }
// Roofr lane C: a sent work order asks for a push now instead of waiting for the 10-minute tick. One deduped job per
// enabled, active account of the project; nothing when the project has no connected calendar. Never throws.
export async function requestProjectSync(scope, { store = sqlStore, enqueueJob = enqueueSync } = {}) {
  let accounts = [];
  try { accounts = await store.listAccounts(scope); } catch (e) { return { queued: 0, reason: String(e.message || e) }; }
  const live = accounts.filter(a => Number(a.sync_enabled) && a.status === 'active');
  let queued = 0;
  for (const a of live) { try { await enqueueJob(a); queued++; } catch { /* the scheduler retries on its own tick */ } }
  return { queued, accounts: live.length };
}

// After consent (src/routes/extra.js): store the user's tokens, list their calendars, default to the primary one (sync stays off).
export async function completeCalendarConnect(scope, userId, tokens, { store = sqlStore, http = fetch, now = () => Date.now() } = {}) {
  const t = { refresh_token: tokens.refresh_token, access_token: tokens.access_token, expires_at: now() + Number(tokens.expires_in || 3600) * 1000, scope: tokens.scope };
  let a = await store.upsertAccount(scope, userId, { email: '', tokens: sealTokens(scope.workspaceId, userId, t) });
  const client = clientFor(a, { store, http });
  let calendars = [];
  try { calendars = await client.listCalendars(); }
  catch (e) { await store.patchAccount(a, { last_error: e.message.slice(0, 900), ...(e.kind === 'api_disabled' ? { status: 'paused', pause_reason: API_DISABLED_MESSAGE } : {}) }); return { account: await store.getAccount(scope, userId), calendars: [], error: e.message }; }
  const primary = calendars.find(c => c.primary) || null;
  const patch = { calendars, google_email: primary?.id || '' };
  if (!a.calendar_id && primary) { patch.calendar_id = primary.id; patch.calendar_name = primary.summary.slice(0, 255); }
  await store.patchAccount(a, patch);
  return { account: await store.getAccount(scope, userId), calendars };
}

function clientFor(a, { store, http }) {
  return makeClient({ tokens: openTokens(a), http, onTokens: async (t) => { await store.patchAccount(a, { tokens: sealTokens(a.workspace_id, a.user_id, t) }); } });
}
export const API_DISABLED_MESSAGE = 'Google says the Google Calendar API is turned off for this Google Cloud project. Enable "Google Calendar API" in the project (APIs & Services -> Library), then press Resume.';
export const REVOKED_MESSAGE = 'Google access was revoked or has expired. Reconnect Google Calendar to resume.';

// ---------- the sync run ----------
// deps: { store, client, loadEvents(scope,{from,to}), jobIdsFor(scope), canMoneyFor(scope), now, applyAppointment }
export async function syncAccount(a, deps) {
  const { store, client } = deps;
  const now = deps.now ? deps.now() : new Date();
  const scope = { workspaceId: a.workspace_id, projectId: a.project_id, userId: a.user_id };
  const counts = { inserted: 0, updated: 0, moved: 0, deleted: 0, skipped: 0, pulled: 0, applied: 0, conflicts: 0, foreign: 0, writes_left: 0 };
  const win = pushWindow(now);
  const log = (level, event, ref, msg) => store.log(a, level, event, ref, msg);
  const appUrl = deps.appUrl || config.appUrl;
  const jobIds = await deps.jobIdsFor(scope); const canMoney = await deps.canMoneyFor(scope);
  const build = async () => buildDesired((await deps.loadEvents(scope, { from: win.from, to: win.to })).events, { account: a, userId: a.user_id, jobIds, canMoney, appUrl });

  // ----- PULL first, so a change made in Google is read before RankHub's copy overwrites it -----
  let desired = await build();
  let mapRows = await store.listMap(a);
  const byEvent = new Map(mapRows.map(r => [`${rowCal(a, r)}|${r.google_event_id}`, r])); // an event id is only unique within its calendar
  const force = new Set(); // keys whose RankHub copy is pushed over Google's (after a pull-write too, so both sides end identical)
  const pulled = []; const nextTokens = {};
  for (const cal of calendarsOf(a)) { // the main calendar keeps sync_token, the production calendar production_sync_token
    const tokenField = cal === a.calendar_id ? 'sync_token' : 'production_sync_token';
    const full = { timeMin: new Date(win.fromMs).toISOString(), timeMax: new Date(win.toMs).toISOString() };
    let list;
    try { list = await client.listEvents(cal, a[tokenField] ? { syncToken: a[tokenField] } : full); }
    catch (e) {
      if (e.kind !== 'gone' || !a[tokenField]) throw e;
      await log('warn', 'resync', '', 'Google expired the sync token; reading the calendar again from scratch.');
      list = await client.listEvents(cal, full);
    }
    nextTokens[tokenField] = list.nextSyncToken;
    for (const item of list.items) pulled.push({ cal, item });
  }
  for (const { cal, item } of pulled) {
    counts.pulled++;
    const row = byEvent.get(`${cal}|${item.id}`);
    if (!row) {
      if (isOurs(item)) continue; // one of ours whose map row was lost: never shown as a second copy
      if (item.status === 'cancelled') { await store.deleteForeign(a, item.id); continue; }
      const f = foreignRow(item);
      if (f) { await store.saveForeign(a, f); counts.foreign++; }
      continue;
    }
    const key = keyOf(row.kind, row.ref);
    const gUpdated = asDate(item.updated);
    if (item.status === 'cancelled') {
      if (row.state === 'unlinked') continue;
      const d = desired.get(key);
      if (!d) { await store.deleteMap(a, row); continue; } // gone on both sides
      if (READBACK_KINDS.includes(row.kind)) {
        const appt = await store.getAppointment(a, Number(row.ref));
        const rhChanged = d.hash !== row.rh_hash;
        const rhModified = asDate(appt?.updated_at);
        if (rhChanged && rhModified > gUpdated) { // RankHub was edited after Google deleted it: last-modified wins
          counts.conflicts++; force.add(key); await log('warn', 'conflict', key, 'Deleted in Google but edited later in RankHub: RankHub wins, the event is restored.');
          await store.saveMap(a, { ...row, state: 'linked', rh_hash: '' }); continue;
        }
        if (appt && appt.status !== 'cancelled') {
          try { await deps.cancelAppointment(scope, Number(row.ref)); counts.applied++; await log('info', 'pull-delete', key, 'Deleted in Google: appointment cancelled in RankHub.'); }
          catch (e) { await log('warn', 'pull-skip', key, `Deleted in Google but not cancelled in RankHub: ${e.message}`); }
        }
        await store.deleteMap(a, row);
      } else {
        await store.saveMap(a, { ...row, state: 'unlinked' });
        await log('info', 'pull-delete', key, `Deleted in Google. A ${KIND_LABELS[row.kind] || row.kind} is edited in RankHub, so it was left as is and will not be pushed again.`);
      }
      continue;
    }
    if (row.state === 'unlinked') continue;
    if (item.etag && item.etag === row.etag) continue; // our own write coming back
    // Google changed this event since we last wrote it.
    const t = googleTimes(item); const d = desired.get(key);
    if (!t || !d) { await store.saveMap(a, { ...row, etag: item.etag || row.etag, google_updated: item.updated || null }); continue; }
    const g0 = d.payload;
    const sameTime = t.allDay ? (g0.start.date === t.startDate && g0.end.date === t.endDate) : (g0.start.dateTime && Date.parse(g0.start.dateTime) === t.startMs && Date.parse(g0.end.dateTime) === t.endMs);
    if (sameTime) { await store.saveMap(a, { ...row, etag: item.etag || row.etag, google_updated: item.updated || null }); continue; } // title/notes edited in Google: left alone
    if (!READBACK_KINDS.includes(row.kind) || t.allDay) {
      counts.conflicts++; force.add(key);
      await log('info', 'pull-skip', key, `Moved in Google. A ${KIND_LABELS[row.kind] || row.kind} is changed in RankHub, so RankHub's time was put back.`);
      await store.saveMap(a, { ...row, etag: item.etag || row.etag, google_updated: item.updated || null, rh_hash: '' });
      continue;
    }
    const appt = await store.getAppointment(a, Number(row.ref));
    const rhChanged = d.hash !== row.rh_hash;
    const rhModified = asDate(appt?.updated_at);
    if (rhChanged && rhModified > gUpdated) {
      counts.conflicts++; force.add(key);
      await log('warn', 'conflict', key, 'Changed in both places: RankHub was modified later, so RankHub wins.');
      await store.saveMap(a, { ...row, etag: item.etag || row.etag, google_updated: item.updated || null, rh_hash: '' });
      continue;
    }
    if (rhChanged) { counts.conflicts++; await log('warn', 'conflict', key, 'Changed in both places: Google was modified later, so Google\'s time wins.'); }
    try {
      await deps.moveAppointment(scope, { id: Number(row.ref), startMs: t.startMs, endMs: t.endMs, expectedStartMs: Number(appt?.start_ms) });
      counts.applied++; force.add(key);
      await log('info', 'pull-move', key, `Moved in Google to ${new Date(t.startMs).toISOString()}: appointment rescheduled in RankHub.`);
    } catch (e) {
      force.add(key);
      await log('warn', 'pull-skip', key, `Moved in Google but RankHub could not reschedule it (${e.message}). RankHub's time was put back.`);
      await store.saveMap(a, { ...row, etag: item.etag || row.etag, google_updated: item.updated || null, rh_hash: '' });
    }
  }

  // ----- PUSH -----
  desired = await build(); // after pull-writes, so a moved appointment is already the new time
  mapRows = await store.listMap(a);
  for (const row of mapRows) {
    const k = keyOf(row.kind, row.ref);
    if (force.has(k)) row.rh_hash = ''; // forced push
  }
  const plan = planPush(desired, mapRows, win, { mainCalendar: a.calendar_id });
  let budget = MAX_WRITES_PER_RUN;
  const stamp = now;
  for (const d of plan.inserts) {
    if (budget-- <= 0) { counts.writes_left++; continue; }
    let res;
    const cal = d.calendarId || a.calendar_id;
    try { res = await client.insert(cal, { ...d.payload, id: d.eventId }); }
    catch (e) { if (e.kind !== 'exists') throw e; res = await client.patch(cal, d.eventId, d.payload); } // same id already there (deleted or created before): idempotent
    await store.saveMap(a, { kind: d.kind, ref: d.ref, google_event_id: d.eventId, calendar_id: cal, etag: res.etag || '', google_updated: res.updated || null, rh_hash: d.hash, rh_start_ms: d.startMs, last_pushed_at: stamp, state: 'linked' });
    counts.inserted++;
  }
  for (const { d, row } of plan.updates) {
    if (budget-- <= 0) { counts.writes_left++; continue; }
    let res;
    const cal = rowCal(a, row);
    try { res = await client.patch(cal, row.google_event_id, d.payload); }
    catch (e) { if (e.kind !== 'notfound') throw e; res = await client.insert(cal, { ...d.payload, id: row.google_event_id }).catch(async (x) => { if (x.kind !== 'exists') throw x; return client.patch(cal, row.google_event_id, d.payload); }); }
    await store.saveMap(a, { ...row, calendar_id: cal, etag: res.etag || '', google_updated: res.updated || null, rh_hash: d.hash, rh_start_ms: d.startMs, last_pushed_at: stamp, state: 'linked' });
    counts.updated++;
  }
  // The target calendar changed (calendar picked again, or a production calendar added/removed): delete the event where it
  // was, then create it on the new calendar, so it never shows twice. The old copy may already be gone; that is fine.
  for (const { d, row } of plan.moves) {
    if (budget < 2) { counts.writes_left++; continue; }
    budget -= 2;
    try { await client.remove(rowCal(a, row), row.google_event_id); }
    catch (e) { if (e.kind === 'revoked') throw e; await log('warn', 'move', keyOf(row.kind, row.ref), `Could not delete the old copy on the previous calendar (${e.message}). Delete it there by hand.`); }
    let res;
    try { res = await client.insert(d.calendarId, { ...d.payload, id: d.eventId }); }
    catch (e) { if (e.kind !== 'exists') throw e; res = await client.patch(d.calendarId, d.eventId, d.payload); }
    await store.saveMap(a, { kind: d.kind, ref: d.ref, google_event_id: d.eventId, calendar_id: d.calendarId, etag: res.etag || '', google_updated: res.updated || null, rh_hash: d.hash, rh_start_ms: d.startMs, last_pushed_at: stamp, state: 'linked' });
    counts.moved++;
  }
  for (const row of plan.deletes) {
    if (budget-- <= 0) { counts.writes_left++; continue; }
    await client.remove(rowCal(a, row), row.google_event_id);
    await store.deleteMap(a, row);
    await log('info', 'push-delete', keyOf(row.kind, row.ref), 'Removed or cancelled in RankHub: deleted from Google.');
    counts.deleted++;
  }
  for (const row of plan.drops) await store.deleteMap(a, row);
  counts.skipped = plan.skipped;
  return { counts, syncToken: nextTokens.sync_token, productionSyncToken: nextTokens.production_sync_token };
}

// ---------- the job (token handling, pause, bookkeeping) ----------
export async function runAccountSync(a, deps = {}) {
  const store = deps.store || sqlStore;
  const when = deps.now ? deps.now() : new Date();
  try {
    const client = deps.client || clientFor(a, { store, http: deps.http || fetch });
    const out = await syncAccount(a, {
      store, client,
      loadEvents: deps.loadEvents || (async (scope, w) => (await import('./calendar.js')).loadEvents(scope, { ...w, showCompleted: true })),
      jobIdsFor: deps.jobIdsFor || (scope => team.myJobIds(scope)),
      canMoneyFor: deps.canMoneyFor || (async scope => (await team.permissionsFor(scope)).has('money.view')),
      cancelAppointment: deps.cancelAppointment || (async (scope, id) => (await import('../crm/calendar.js')).setAppointmentStatus(scope, { appointment_id: id, status: 'cancelled' })),
      moveAppointment: deps.moveAppointment || (async (scope, m) => (await import('../crm/calendar.js')).rescheduleAppointment(scope, { appointment_id: m.id, start_at: new Date(m.startMs).toISOString(), expected_start_at: new Date(m.expectedStartMs).toISOString() })),
      now: () => when, appUrl: deps.appUrl,
    });
    await store.patchAccount(a, { sync_token: out.syncToken || a.sync_token || null, ...(a.production_calendar_id ? { production_sync_token: out.productionSyncToken || a.production_sync_token || null } : {}), last_sync_at: when, last_ok_at: when, last_error: '', last_counts: out.counts });
    return { ok: true, ...out.counts };
  } catch (e) {
    const kind = e instanceof GcalError ? e.kind : 'other';
    if (kind === 'revoked') {
      await store.patchAccount(a, { status: 'paused', pause_reason: REVOKED_MESSAGE, last_sync_at: when, last_error: e.message.slice(0, 900) });
      await store.log(a, 'error', 'paused', '', REVOKED_MESSAGE);
      return { ok: false, paused: 'revoked' };
    }
    if (kind === 'api_disabled') {
      await store.patchAccount(a, { status: 'paused', pause_reason: API_DISABLED_MESSAGE, last_sync_at: when, last_error: e.message.slice(0, 900) });
      await store.log(a, 'error', 'paused', '', API_DISABLED_MESSAGE);
      return { ok: false, paused: 'api_disabled' };
    }
    await store.patchAccount(a, { last_sync_at: when, last_error: String(e.message || e).slice(0, 900) });
    await store.log(a, 'error', 'error', '', String(e.message || e));
    return { ok: false, error: String(e.message || e) };
  }
}

registerJob(GCAL_JOB, async (job) => {
  const a = await sqlStore.getById(Number(job.payload.accountId), job.workspace_id);
  if (!a || !a.sync_enabled || a.status !== 'active') return { done: true, result: { ended: 'sync is off or paused' } };
  return { done: true, result: await runAccountSync(a) };
});

// Worker scheduler (src/worker.js, once a minute): one deduped job per enabled, active account about every 10 minutes.
export async function ensureGcalSyncJobs({ now = Date.now(), q = dbq } = {}) {
  const rows = await q("SELECT id, workspace_id, project_id, queued_at FROM field_gcal_accounts WHERE workspace_id > 0 AND sync_enabled=1 AND status='active' AND calendar_id<>'' LIMIT 500").catch(() => []);
  let queued = 0;
  for (const r of rows) {
    const last = r.queued_at ? asDate(r.queued_at) : 0;
    if (last && now - last < SYNC_MINUTES * 60000) continue;
    await enqueueSync(r);
    await q('UPDATE field_gcal_accounts SET queued_at=? WHERE id=? AND workspace_id=? AND project_id=?', [new Date(now), r.id, r.workspace_id, r.project_id]);
    queued++;
  }
  return queued;
}
// "Sync now": runs in the request (a few seconds), for the user's own account.
export async function syncNow(scope, input, { isAdmin = false, store = sqlStore, ...deps } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  if (Number(a.user_id) !== Number(scope.userId)) crmFail(403, 'Only the user can sync their own calendar.');
  if (!a.calendar_id) crmFail(400, 'Pick a Google calendar first.');
  if (a.status !== 'active') crmFail(409, a.pause_reason || 'Sync is paused. Reconnect or resume it first.');
  const r = await runAccountSync(a, { store, ...deps });
  if (!r.ok) crmFail(502, r.paused ? (r.paused === 'revoked' ? REVOKED_MESSAGE : API_DISABLED_MESSAGE) : `Google Calendar sync failed: ${r.error}`);
  return r;
}
export async function resume(scope, input, { isAdmin = false, store = sqlStore, enqueueJob = enqueueSync } = {}) {
  const a = await manageable(scope, input, { isAdmin, store });
  if (Number(a.user_id) !== Number(scope.userId)) crmFail(403, 'Only the user can resume their own sync.');
  await store.patchAccount(a, { status: 'active', pause_reason: '', last_error: '', sync_enabled: a.calendar_id ? 1 : 0 });
  if (a.calendar_id) await enqueueJob(a);
  return { resumed: true };
}

// ---------- the Calendar page ----------
// Google-only events for the viewing user's own account, shaped like calendar.js events. Never for other users.
export async function foreignEvents(scope, { from, to, q = dbq } = {}) {
  if (!scope.userId) return [];
  const fromMs = Date.parse(`${from}T00:00:00Z`) - 14 * 3600000; const toMs = Date.parse(`${to}T00:00:00Z`) + 14 * 3600000;
  const rows = await q('SELECT f.* FROM field_gcal_foreign f JOIN field_gcal_accounts a ON a.id=f.account_id AND a.workspace_id=f.workspace_id AND a.project_id=f.project_id WHERE f.workspace_id=? AND f.project_id=? AND f.user_id=? AND a.sync_enabled=1 AND f.start_ms>=? AND f.start_ms<? ORDER BY f.start_ms LIMIT 1000',
    [scope.workspaceId, scope.projectId, scope.userId, fromMs, toMs]).catch(() => []);
  const out = [];
  for (const r of rows) {
    const allDay = !!r.all_day;
    const date = allDay ? String(r.start_at).slice(0, 10) : etParts(new Date(r.start_at)).date;
    if (date < from || date >= to) continue;
    out.push({ kind: 'google', id: r.google_event_id, title: r.title, sub: 'Google Calendar (read-only)', date, time: allDay ? '' : etParts(new Date(r.start_at)).time, start: r.start_at, end: r.end_at, all_day: allDay,
      user_id: scope.userId, crew: '', href: r.html_link || '', color_key: null, done: false, read_only: true });
  }
  return out;
}
export async function pageState(scope, { isAdmin = false, store = sqlStore } = {}) {
  const configured = !!(config.google.clientId && config.google.clientSecret);
  const mine = publicAccount(await store.getAccount(scope, scope.userId));
  const others = isAdmin ? (await store.listAccounts(scope)).filter(a => Number(a.user_id) !== Number(scope.userId)).map(publicAccount) : [];
  const log = mine ? await store.recentLog({ ...mine, workspace_id: scope.workspaceId, project_id: scope.projectId }, 10) : [];
  return { configured, mine, others, log, connect_path: reconnectPath(scope.projectId), can_admin: !!isAdmin };
}
