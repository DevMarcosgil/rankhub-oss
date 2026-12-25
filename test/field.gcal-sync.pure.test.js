// test/field.gcal-sync.pure.test.js — no database, no network. Field two-way Google Calendar sync (migration 263):
// mapping and idempotent upsert, money masking, pull of a moved / deleted event, revoked-token pause, permission scoping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const g = await import('../src/field/gcal-sync.js');
const gc = await import('../src/integrations/gcal.js');
const google = await import('../src/integrations/google.js');

const NOW = new Date('2026-10-18T15:00:00Z');
const A = { id: 7, workspace_id: 1, project_id: 2, user_id: 9, calendar_id: 'cal@x', sync_token: null, sync_enabled: 1, status: 'active' };
const D0 = Date.parse('2026-10-20T14:00:00Z');
const appt = (over = {}) => ({ kind: 'appointment', id: 12, title: 'Roof look, $4,500 repair', sub: 'CRR-1 · Dana', date: '2026-10-20', time: '10:00', start: new Date(D0).toISOString(), end: new Date(D0 + 3600000).toISOString(), all_day: false, user_id: 9, crew: '', href: '/field/job?project=2&job=5&tab=schedule', ...over });
const ms = (over = {}) => ({ kind: 'milestone', id: '5:date_start', job_id: 5, title: 'CRR-1 · Start', sub: 'Dana', date: '2026-10-22', time: '', start: '2026-10-22', end: null, all_day: true, user_id: null, crew: 'Crew A', href: '/field/job?project=2&job=5', ...over });

// ---- fakes ----
function fakeStore({ appts = {} } = {}) {
  const s = { map: [], foreign: new Map(), logs: [], patch: {}, appts, calls: [] };
  s.listMap = async () => s.map.map(r => ({ ...r }));
  s.saveMap = async (_a, r) => { const i = s.map.findIndex(x => x.kind === r.kind && x.ref === r.ref); const row = { id: i >= 0 ? s.map[i].id : s.map.length + 1, account_id: A.id, ...r }; if (i >= 0) s.map[i] = row; else s.map.push(row); };
  s.deleteMap = async (_a, r) => { s.map = s.map.filter(x => !(x.kind === r.kind && x.ref === r.ref)); };
  s.saveForeign = async (_a, f) => { s.foreign.set(f.google_event_id, f); };
  s.deleteForeign = async (_a, id) => { s.foreign.delete(id); };
  s.getAppointment = async (_a, id) => s.appts[id] || null;
  s.log = async (_a, level, event, ref, message) => { s.logs.push({ level, event, ref, message }); };
  s.patchAccount = async (_a, p) => { Object.assign(s.patch, p); };
  s.prepareCalendarChange = async (a) => { s.map.forEach(r => { if (!r.calendar_id) r.calendar_id = a.calendar_id; }); s.foreign.clear(); s.prepared = (s.prepared || 0) + 1; };
  return s;
}
function fakeClient({ items = [], byCal = null, failList = null } = {}) {
  let n = 0; const c = { calls: [], items, byCal };
  const stamp = () => ({ etag: `"e${++n}"`, updated: NOW.toISOString() });
  c.listEvents = async (cal, opt) => { c.calls.push(['list', cal, opt]); if (failList) throw failList; return { items: c.byCal ? (c.byCal[cal] || []) : c.items, nextSyncToken: c.byCal ? `tok-${cal}` : 'tok1' }; };
  c.insert = async (cal, ev) => { c.calls.push(['insert', ev.id, ev, cal]); return stamp(); };
  c.patch = async (cal, id, ev) => { c.calls.push(['patch', id, ev, cal]); return stamp(); };
  c.remove = async (cal, id) => { c.calls.push(['remove', id, null, cal]); return true; };
  return c;
}
function deps({ store, client, events = [], jobIds = [5], canMoney = true } = {}) {
  const d = { store, client, now: () => NOW, appUrl: 'https://ops.example.com', loadEvents: async () => ({ events: d.events }), jobIdsFor: async () => new Set(jobIds), canMoneyFor: async () => canMoney,
    cancelAppointment: async (_s, id) => { store.appts[id] = { ...store.appts[id], status: 'cancelled' }; d.cancelled = (d.cancelled || []).concat(id); },
    moveAppointment: async (_s, m) => { d.moved = (d.moved || []).concat(m); const e = d.events.find(x => x.kind === 'appointment' && x.id === m.id); e.start = new Date(m.startMs).toISOString(); e.end = new Date(m.endMs).toISOString(); store.appts[m.id] = { ...store.appts[m.id], start_ms: m.startMs, end_ms: m.endMs, updated_at: new Date(NOW.getTime() + 1000) }; },
    events };
  return d;
}
const calls = (c, kind) => c.calls.filter(x => x[0] === kind);

test('mapping: assigned items only, deterministic event id, all-day vs timed, link back to RankHub', () => {
  const events = [appt(), appt({ id: 13, user_id: 4 }), ms(), ms({ id: '6:date_start', job_id: 6 }), { kind: 'dispatch', id: 'wo-3', job_id: 5, user_id: null, title: 'WO', sub: '', date: '2026-10-21', time: '08:00', start: '2026-10-21T12:00:00.000Z', end: null, all_day: false, crew: 'Crew A', href: '' }, { kind: 'task', id: 1, user_id: 9, title: 'x', date: '2026-10-20' }];
  const d = g.buildDesired(events, { account: A, userId: 9, jobIds: new Set([5]), canMoney: true, appUrl: 'https://ops.example.com' });
  assert.deepEqual([...d.keys()].sort(), ['appointment:12', 'dispatch:wo-3', 'milestone:5:date_start']); // someone else's appointment, a job I am not on, and tasks stay out
  const a = d.get('appointment:12');
  assert.equal(a.eventId, g.eventIdFor(7, 'appointment', '12'));
  assert.match(a.eventId, /^rh[0-9a-f]{40}$/);
  assert.equal(a.payload.start.dateTime, new Date(D0).toISOString());
  assert.equal(a.payload.start.timeZone, 'America/New_York');
  assert.match(a.payload.description, /https:\/\/centraltree\.pro\/field\/job\?project=2&job=5&tab=schedule/);
  assert.deepEqual(d.get('milestone:5:date_start').payload.start, { date: '2026-10-22' });
  assert.deepEqual(d.get('milestone:5:date_start').payload.end, { date: '2026-10-23' }); // all-day end is exclusive
  assert.equal(d.get('dispatch:wo-3').payload.end.dateTime, '2026-10-21T13:00:00.000Z'); // no end -> one hour
  assert.equal(a.payload.extendedProperties.private.rankhub, '1');
});

test('money masking: titles, notes and descriptions lose dollar amounts without money.view', () => {
  const ev = appt({ sub: 'Deposit $1,200.50 due' });
  const masked = g.toGoogleEvent(ev, { canMoney: false, appUrl: 'https://x' });
  assert.ok(!/4,500|1,200/.test(JSON.stringify(masked)), JSON.stringify(masked));
  assert.match(masked.summary, /\$\*\*\*/);
  const plain = g.toGoogleEvent(ev, { canMoney: true, appUrl: 'https://x' });
  assert.match(plain.summary, /\$4,500/);
  assert.notEqual(g.hashOf(masked), g.hashOf(plain)); // granting money.view re-pushes the full title
});

test('push is an idempotent upsert: first run inserts, an unchanged second run makes no call, a change patches once', async () => {
  const store = fakeStore(); const client = fakeClient(); const d = deps({ store, client, events: [appt(), ms()] });
  let r = await g.syncAccount(A, d);
  assert.equal(r.counts.inserted, 2); assert.equal(calls(client, 'insert').length, 2);
  assert.equal(store.map.length, 2);
  assert.ok(store.map.every(m => m.etag && m.google_event_id.startsWith('rh') && m.rh_hash.length === 40));
  client.calls.length = 0;
  r = await g.syncAccount({ ...A, sync_token: 'tok1' }, d);
  assert.equal(client.calls.filter(c => c[0] !== 'list').length, 0, 'unchanged items cost no write');
  assert.equal(r.counts.skipped, 2);
  d.events[0] = appt({ title: 'Roof look (new title)' });
  r = await g.syncAccount({ ...A, sync_token: 'tok1' }, d);
  assert.equal(r.counts.updated, 1); assert.equal(calls(client, 'patch').length, 1); assert.equal(calls(client, 'insert').length, 0);
});

test('insert that hits an existing event id (409) falls back to a patch instead of duplicating', async () => {
  const store = fakeStore(); const client = fakeClient();
  client.insert = async (cal, ev) => { client.calls.push(['insert', ev.id]); throw new gc.GcalError('dup', { kind: 'exists', status: 409 }); };
  const r = await g.syncAccount(A, deps({ store, client, events: [appt()] }));
  assert.equal(r.counts.inserted, 1); assert.equal(calls(client, 'patch').length, 1); assert.equal(calls(client, 'patch')[0][2].status, 'confirmed');
});

test('an item removed or cancelled in RankHub is deleted from Google; one that aged out of the window is only forgotten', async () => {
  const store = fakeStore(); const client = fakeClient(); const d = deps({ store, client, events: [appt(), ms()] });
  await g.syncAccount(A, d);
  store.map.push({ id: 99, account_id: 7, kind: 'visit', ref: '1', google_event_id: 'rhold', etag: 'x', rh_hash: 'h', rh_start_ms: Date.parse('2026-01-01T00:00:00Z'), state: 'linked' });
  client.calls.length = 0;
  d.events = [ms()]; // the appointment is gone
  const r = await g.syncAccount({ ...A, sync_token: 't' }, d);
  assert.deepEqual(calls(client, 'remove').map(c => c[1]), [g.eventIdFor(7, 'appointment', '12')]);
  assert.equal(r.counts.deleted, 1);
  assert.ok(!store.map.some(m => m.ref === '12') && !store.map.some(m => m.ref === '1'));
});

test('pull: an appointment moved in Google is rescheduled in RankHub (not re-pushed back at the old time)', async () => {
  const store = fakeStore({ appts: { 12: { id: 12, status: 'confirmed', start_ms: D0, end_ms: D0 + 3600000, updated_at: new Date('2026-10-18T10:00:00Z') } } });
  const client = fakeClient(); const d = deps({ store, client, events: [appt()] });
  await g.syncAccount(A, d);
  const row = store.map.find(m => m.ref === '12');
  const newStart = D0 + 2 * 3600000;
  client.items = [{ id: row.google_event_id, etag: '"moved"', updated: '2026-10-18T14:59:00Z', status: 'confirmed', start: { dateTime: new Date(newStart).toISOString() }, end: { dateTime: new Date(newStart + 3600000).toISOString() }, extendedProperties: { private: { rankhub: '1' } } }];
  client.calls.length = 0;
  const r = await g.syncAccount({ ...A, sync_token: 'tok1' }, d);
  assert.equal(r.counts.applied, 1);
  assert.deepEqual(d.moved.map(m => [m.id, m.startMs, m.expectedStartMs]), [[12, newStart, D0]]);
  const patch = calls(client, 'patch')[0]; // RankHub's authoritative copy is written back so both sides end identical
  assert.equal(patch[2].start.dateTime, new Date(newStart).toISOString());
  assert.equal(store.logs.find(l => l.event === 'pull-move').ref, 'appointment:12');
});

test('pull: an appointment deleted in Google is cancelled in RankHub and its map row dropped; no event is re-created', async () => {
  const store = fakeStore({ appts: { 12: { id: 12, status: 'confirmed', start_ms: D0, end_ms: D0 + 3600000, updated_at: new Date('2026-10-18T10:00:00Z') } } });
  const client = fakeClient(); const d = deps({ store, client, events: [appt()] });
  await g.syncAccount(A, d);
  const row = store.map.find(m => m.ref === '12');
  client.items = [{ id: row.google_event_id, status: 'cancelled', updated: '2026-10-18T14:59:00Z' }];
  d.cancelAppointment = async (_s, id) => { d.cancelled = [id]; store.appts[id].status = 'cancelled'; d.events = []; }; // RankHub now lists no such appointment
  client.calls.length = 0;
  await g.syncAccount({ ...A, sync_token: 'tok1' }, d);
  assert.deepEqual(d.cancelled, [12]);
  assert.equal(store.map.length, 0);
  assert.equal(calls(client, 'insert').length + calls(client, 'patch').length, 0);
});

test('conflict: changed in both places -> the later modification wins and the log says so', async () => {
  const mk = (rhUpdated) => fakeStore({ appts: { 12: { id: 12, status: 'confirmed', start_ms: D0, end_ms: D0 + 3600000, updated_at: new Date(rhUpdated) } } });
  const gItem = (row) => [{ id: row.google_event_id, etag: '"g2"', updated: '2026-10-18T12:00:00Z', status: 'confirmed', start: { dateTime: new Date(D0 + 7200000).toISOString() }, end: { dateTime: new Date(D0 + 10800000).toISOString() } }];
  // RankHub edited at 13:00, after Google's 12:00 move -> RankHub wins, nothing is rescheduled
  let store = mk('2026-10-18T13:00:00Z'); let client = fakeClient(); let d = deps({ store, client, events: [appt()] });
  await g.syncAccount(A, d);
  d.events[0] = appt({ title: 'Edited in RankHub' });
  client.items = gItem(store.map[0]);
  let r = await g.syncAccount({ ...A, sync_token: 't' }, d);
  assert.equal(r.counts.conflicts, 1); assert.equal(d.moved, undefined);
  assert.match(store.logs.find(l => l.event === 'conflict').message, /RankHub was modified later/);
  assert.equal(calls(client, 'patch').at(-1)[2].summary, 'Edited in RankHub');
  // RankHub edited at 09:00, before Google's 12:00 move -> Google wins
  store = mk('2026-10-18T09:00:00Z'); client = fakeClient(); d = deps({ store, client, events: [appt()] });
  await g.syncAccount(A, d);
  d.events[0] = appt({ title: 'Edited in RankHub' });
  client.items = gItem(store.map[0]);
  r = await g.syncAccount({ ...A, sync_token: 't' }, d);
  assert.equal(r.counts.conflicts, 1); assert.equal(d.moved.length, 1);
  assert.match(store.logs.find(l => l.event === 'conflict').message, /Google was modified later/);
});

test('a job date moved or deleted in Google is not written into the job: RankHub keeps its value, the log says why', async () => {
  const store = fakeStore(); const client = fakeClient(); const d = deps({ store, client, events: [ms()] });
  await g.syncAccount(A, d);
  const row = store.map[0];
  client.items = [{ id: row.google_event_id, etag: '"g"', updated: '2026-10-18T14:00:00Z', status: 'confirmed', start: { date: '2026-10-25' }, end: { date: '2026-10-26' } }];
  client.calls.length = 0;
  await g.syncAccount({ ...A, sync_token: 't' }, d);
  assert.equal(calls(client, 'patch')[0][2].start.date, '2026-10-22', 'RankHub date pushed back');
  client.items = [{ id: row.google_event_id, status: 'cancelled', updated: '2026-10-18T14:30:00Z' }];
  client.calls.length = 0;
  await g.syncAccount({ ...A, sync_token: 't2' }, d);
  assert.equal(store.map[0].state, 'unlinked'); assert.equal(client.calls.filter(c => c[0] !== 'list').length, 0, 'not resurrected');
});

test('events that exist only in Google are stored read-only; a RankHub event with a lost map row is not shown twice', async () => {
  const store = fakeStore(); const client = fakeClient({ items: [
    { id: 'abc', status: 'confirmed', summary: 'Dentist', start: { dateTime: '2026-10-21T15:00:00Z' }, end: { dateTime: '2026-10-21T16:00:00Z' }, htmlLink: 'https://calendar.google.com/x' },
    { id: 'lost', status: 'confirmed', summary: 'ours', start: { date: '2026-10-21' }, end: { date: '2026-10-22' }, extendedProperties: { private: { rankhub: '1' } } },
  ] });
  const r = await g.syncAccount(A, deps({ store, client, events: [] }));
  assert.equal(r.counts.foreign, 1); assert.deepEqual([...store.foreign.keys()], ['abc']);
  assert.equal(store.foreign.get('abc').title, 'Dentist');
  client.items = [{ id: 'abc', status: 'cancelled' }];
  await g.syncAccount({ ...A, sync_token: 't' }, deps({ store, client, events: [] }));
  assert.equal(store.foreign.size, 0);
});

test('an expired sync token (410) restarts from a bounded full read', async () => {
  const store = fakeStore(); const client = fakeClient();
  let first = true; const real = client.listEvents;
  client.listEvents = async (cal, opt) => { if (first) { first = false; client.calls.push(['list', cal, opt]); throw new gc.GcalError('gone', { kind: 'gone', status: 410 }); } return real(cal, opt); };
  await g.syncAccount({ ...A, sync_token: 'old' }, deps({ store, client, events: [] }));
  const lists = calls(client, 'list');
  assert.equal(lists[0][2].syncToken, 'old'); assert.ok(lists[1][2].timeMin && !lists[1][2].syncToken);
  assert.ok(store.logs.some(l => l.event === 'resync'));
});

test('revoked token pauses the sync with a clear message; the account is not retried and is not left active', async () => {
  const store = fakeStore();
  const http = async (url) => (String(url).includes('oauth2.googleapis.com/token') ? { ok: false, status: 400, json: async () => ({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }) } : assert.fail('no API call without a token'));
  const client = gc.makeClient({ tokens: { refresh_token: 'r', access_token: null }, http });
  const r = await g.runAccountSync({ ...A }, { store, client, loadEvents: async () => ({ events: [] }), jobIdsFor: async () => new Set(), canMoneyFor: async () => true, now: () => NOW });
  assert.equal(r.ok, false); assert.equal(r.paused, 'revoked');
  assert.equal(store.patch.status, 'paused');
  assert.match(store.patch.pause_reason, /revoked or has expired\. Reconnect/);
  assert.ok(store.logs.some(l => l.event === 'paused'));
  assert.match(g.reconnectPath(2), /^\/connect\/google\?calendar=1&next=%2Ffield%2Fcalendar%3Fproject%3D2$/);
});

test('Calendar API disabled in the GCP project pauses with the instruction to enable it', async () => {
  const store = fakeStore(); const client = fakeClient(); client.listEvents = async () => { throw new gc.GcalError('x', { kind: 'api_disabled', status: 403 }); };
  const r = await g.runAccountSync({ ...A }, { store, client, loadEvents: async () => ({ events: [] }), jobIdsFor: async () => new Set(), canMoneyFor: async () => true, now: () => NOW });
  assert.equal(r.paused, 'api_disabled'); assert.match(store.patch.pause_reason, /Google Calendar API/);
  assert.equal(gc.classify(403, { error: { errors: [{ reason: 'accessNotConfigured' }] } }), 'api_disabled');
  assert.equal(gc.classify(401, {}), 'revoked'); assert.equal(gc.classify(410, {}), 'gone');
});

test('a transient Google error is recorded but does not pause the account', async () => {
  const store = fakeStore(); const client = fakeClient({ failList: new gc.GcalError('Google Calendar 500', { kind: 'other', status: 500 }) });
  const r = await g.runAccountSync({ ...A }, { store, client, loadEvents: async () => ({ events: [] }), jobIdsFor: async () => new Set(), canMoneyFor: async () => true, now: () => NOW });
  assert.equal(r.ok, false); assert.equal(store.patch.status, undefined); assert.match(store.patch.last_error, /500/);
});

test('permission scoping: users manage only their own sync; an admin may switch another off but never on', async () => {
  assert.equal(g.canManage({ actorUserId: 9, isAdmin: false, targetUserId: 9 }), true);
  assert.equal(g.canManage({ actorUserId: 9, isAdmin: false, targetUserId: 4 }), false);
  assert.equal(g.canManage({ actorUserId: 1, isAdmin: true, targetUserId: 4 }), true);
  const accounts = { 4: { id: 40, workspace_id: 1, project_id: 2, user_id: 4, calendar_id: 'c', calendars: [{ id: 'c', summary: 'C' }], status: 'active', sync_enabled: 1 } };
  const store = { getAccount: async (scope, uid) => accounts[uid] || null, patchAccount: async (a, p) => { Object.assign(accounts[4], p); }, log: async () => {}, prepareCalendarChange: async () => {}, deleteAccount: async () => { delete accounts[4]; } };
  const scope = (userId) => ({ workspaceId: 1, projectId: 2, userId });
  await assert.rejects(g.setEnabled(scope(9), { user_id: 4, sync_enabled: '0' }, { isAdmin: false, store }), e => e.statusCode === 403);
  await assert.rejects(g.disconnect(scope(9), { user_id: 4 }, { isAdmin: false, store }), e => e.statusCode === 403);
  await assert.rejects(g.setEnabled(scope(1), { user_id: 4, sync_enabled: '1' }, { isAdmin: true, store, enqueueJob: async () => {} }), e => e.statusCode === 403); // admin cannot switch it on for them
  await g.setEnabled(scope(1), { user_id: 4, sync_enabled: '0' }, { isAdmin: true, store });
  assert.equal(accounts[4].sync_enabled, 0);
  await assert.rejects(g.chooseCalendar(scope(1), { user_id: 4, calendar_id: 'c' }, { isAdmin: true, store }), e => e.statusCode === 403);
  await assert.rejects(g.disconnect(scope(9), { user_id: 9 }, { isAdmin: false, store }), e => e.statusCode === 404); // nothing of theirs to disconnect
  await g.disconnect(scope(1), { user_id: 4 }, { isAdmin: true, store });
  assert.equal(accounts[4], undefined);
});

test('permission scoping in SQL: every statement carries workspace_id and project_id, and the page never exposes tokens', async () => {
  const seen = [];
  const q = async (sql, params) => { seen.push({ sql, params }); return []; }; const one = async (sql, params) => { seen.push({ sql, params }); return null; };
  const s = g.makeSqlStore({ q, one });
  const scope = { workspaceId: 1, projectId: 2, userId: 9 }; const a = { id: 7, workspace_id: 1, project_id: 2, user_id: 9 };
  await s.getAccount(scope, 9); await s.listAccounts(scope); await s.getById(7, 1); await s.listMap(a); await s.saveMap(a, { kind: 'appointment', ref: '1', google_event_id: 'e' });
  await s.deleteMap(a, { kind: 'appointment', ref: '1' }); await s.saveForeign(a, { google_event_id: 'e', title: 't', start_at: 's', end_at: null, all_day: 0, start_ms: 1, html_link: '' }); await s.deleteForeign(a, 'e');
  await s.getAppointment(a, 3); await s.prepareCalendarChange({ ...a, calendar_id: 'c' }); await s.patchAccount(a, { status: 'paused' }); await s.deleteAccount(a); await s.recentLog(a, 5);
  for (const { sql } of seen) assert.match(sql, /workspace_id/, sql);
  for (const { sql } of seen.filter(x => !/field_gcal_accounts WHERE id=\? AND workspace_id=\?/.test(x.sql) && !/^INSERT/.test(x.sql))) assert.match(sql, /project_id/, sql);
  const pub = g.publicAccount({ id: 1, user_id: 9, tokens: '{"secret":1}', sync_token: 'zzz', calendars: '[{"id":"c"}]', status: 'active' });
  assert.equal(pub.tokens, undefined); assert.equal(pub.sync_token, undefined); assert.deepEqual(pub.calendars, [{ id: 'c' }]);
});

test('Google-only events are shown only to the user whose calendar they are', async () => {
  const seen = [];
  const q = async (sql, params) => { seen.push({ sql, params }); return [{ google_event_id: 'e', title: 'Dentist', start_at: '2026-10-21T15:00:00.000Z', end_at: null, all_day: 0, html_link: 'https://g/x' }]; };
  const ev = await g.foreignEvents({ workspaceId: 1, projectId: 2, userId: 9 }, { from: '2026-10-01', to: '2026-11-01', q });
  assert.match(seen[0].sql, /f\.workspace_id=\? AND f\.project_id=\? AND f\.user_id=\?/); assert.deepEqual(seen[0].params.slice(0, 3), [1, 2, 9]);
  assert.equal(ev[0].kind, 'google'); assert.equal(ev[0].read_only, true); assert.equal(ev[0].date, '2026-10-21'); assert.equal(ev[0].time, '11:00');
  assert.deepEqual(await g.foreignEvents({ workspaceId: 1, projectId: 2, userId: null }, { from: '2026-10-01', to: '2026-11-01', q }), []);
});

test('consent URL: calendar scopes are opt-in, isolated from the workspace connector, and the state carries the project', () => {
  process.env.GOOGLE_CLIENT_ID ||= 'id'; process.env.GOOGLE_CLIENT_SECRET ||= 'secret';
  const plain = new URL(google.authUrl({ workspaceId: 1, userId: 9 }));
  assert.ok(!plain.searchParams.get('scope').includes('calendar'));
  assert.equal(plain.searchParams.get('include_granted_scopes'), 'true');
  const cal = new URL(google.authUrl({ workspaceId: 1, userId: 9, calendar: true, projectId: 2, next: '/field/calendar?project=2' }));
  const scopes = cal.searchParams.get('scope').split(' ');
  assert.deepEqual(scopes, ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar.calendarlist.readonly']);
  assert.equal(cal.searchParams.get('include_granted_scopes'), 'false');
  const st = google.readState(cal.searchParams.get('state'));
  assert.equal(st.cal, 1); assert.equal(st.pid, 2); assert.equal(st.n, '/field/calendar?project=2'); assert.equal(st.uid, 9);
});

// ---- two calendars (migration 277) ----
const A2 = { ...A, production_calendar_id: 'prod@x', production_sync_token: null };
const disp = (over = {}) => ({ kind: 'dispatch', id: 'wo-3', job_id: 5, user_id: null, title: 'WO', sub: '', date: '2026-10-21', time: '08:00', start: '2026-10-21T12:00:00.000Z', end: null, all_day: false, crew: 'Crew A', href: '', ...over });

test('two calendars: appointments go to the main calendar, job dates and crew dispatch to the production calendar; both are read', async () => {
  const store = fakeStore(); const client = fakeClient({ byCal: {} }); const d = deps({ store, client, events: [appt(), ms(), disp()] });
  const r = await g.syncAccount(A2, d);
  assert.equal(r.counts.inserted, 3);
  const where = Object.fromEntries(calls(client, 'insert').map(c => [c[2].extendedProperties.private.rh_kind, c[3]]));
  assert.deepEqual(where, { appointment: 'cal@x', milestone: 'prod@x', dispatch: 'prod@x' });
  assert.deepEqual(Object.fromEntries(store.map.map(m => [m.kind, m.calendar_id])), where, 'the map remembers where each event lives');
  assert.deepEqual(calls(client, 'list').map(c => c[1]), ['cal@x', 'prod@x']);
  assert.equal(r.syncToken, 'tok-cal@x'); assert.equal(r.productionSyncToken, 'tok-prod@x');
  // Without a production calendar everything stays on the main one (today's behavior) and only it is read.
  const s1 = fakeStore(); const c1 = fakeClient({ byCal: {} });
  await g.syncAccount(A, deps({ store: s1, client: c1, events: [appt(), ms()] }));
  assert.ok(calls(c1, 'insert').every(c => c[3] === 'cal@x')); assert.deepEqual(calls(c1, 'list').map(c => c[1]), ['cal@x']);
});

test('two calendars: pull reads each calendar against its own events; an id seen on the other calendar is not confused', async () => {
  const store = fakeStore(); const client = fakeClient({ byCal: {} }); const d = deps({ store, client, events: [appt(), ms()] });
  await g.syncAccount(A2, d);
  const msRow = store.map.find(m => m.kind === 'milestone');
  client.byCal = {
    'cal@x': [{ id: msRow.google_event_id, status: 'cancelled' }], // same id, but on the main calendar: not the production event
    'prod@x': [{ id: 'g-supplier', status: 'confirmed', summary: 'Supplier meeting', start: { dateTime: '2026-10-21T16:00:00Z' }, end: { dateTime: '2026-10-21T17:00:00Z' }, etag: '"x"' }],
  };
  client.calls.length = 0;
  const r = await g.syncAccount({ ...A2, sync_token: 'tok-cal@x', production_sync_token: 'tok-prod@x' }, d);
  assert.equal(store.map.find(m => m.kind === 'milestone').state, 'linked', 'job date not unlinked by an event on the other calendar');
  assert.ok(store.foreign.has('g-supplier'), 'Google-only events on the production calendar are shown read-only');
  assert.deepEqual(calls(client, 'list').map(c => [c[1], c[2].syncToken]), [['cal@x', 'tok-cal@x'], ['prod@x', 'tok-prod@x']]);
  assert.equal(r.counts.pulled, 2);
});

test('two calendars: adding a production calendar moves job dates there (deleted from the old calendar, never left twice)', async () => {
  const store = fakeStore(); const client = fakeClient({ byCal: {} }); const d = deps({ store, client, events: [appt(), ms()] });
  await g.syncAccount(A, d); // everything on cal@x
  store.map.forEach(m => { m.calendar_id = ''; }); // rows written before migration 277
  client.calls.length = 0;
  const r = await g.syncAccount(A2, d);
  assert.equal(r.counts.moved, 1);
  const msId = g.eventIdFor(7, 'milestone', '5:date_start');
  assert.deepEqual(calls(client, 'remove').map(c => [c[1], c[3]]), [[msId, 'cal@x']]);
  assert.deepEqual(calls(client, 'insert').map(c => [c[1], c[3]]), [[msId, 'prod@x']]);
  assert.equal(calls(client, 'patch').length, 0, 'the appointment stays where it is, unchanged');
  assert.equal(store.map.find(m => m.kind === 'milestone').calendar_id, 'prod@x');
  client.calls.length = 0;
  await g.syncAccount({ ...A2, sync_token: 'tok-cal@x', production_sync_token: 'tok-prod@x' }, d);
  assert.equal(client.calls.filter(c => c[0] !== 'list').length, 0, 'a moved event is not moved again');
  // Removing the production calendar moves it back to the main calendar.
  client.calls.length = 0;
  const back = await g.syncAccount({ ...A, sync_token: 'tok-cal@x' }, d);
  assert.equal(back.counts.moved, 1);
  assert.deepEqual(calls(client, 'remove').map(c => c[3]), ['prod@x']); assert.deepEqual(calls(client, 'insert').map(c => c[3]), ['cal@x']);
});

test('picking calendars: production is optional ("Same as above"), must be in the list, and any change turns sync off', async () => {
  const acct = { ...A, calendar_name: 'Main', calendars: [{ id: 'cal@x', summary: 'Main', primary: true }, { id: 'prod@x', summary: 'Production' }] };
  const store = fakeStore(); store.getAccount = async () => acct; store.patchAccount = async (_a, p) => { Object.assign(acct, p); };
  const scope = { workspaceId: 1, projectId: 2, userId: 9 };
  const r = await g.chooseCalendar(scope, { calendar_id: 'cal@x', production_calendar_id: 'prod@x' }, { store });
  assert.equal(r.production_calendar, 'Production');
  assert.equal(acct.production_calendar_id, 'prod@x'); assert.equal(acct.production_calendar_name, 'Production');
  assert.equal(acct.sync_enabled, 0); assert.equal(acct.sync_token, null); assert.equal(acct.production_sync_token, null); assert.equal(store.prepared, 1);
  acct.sync_enabled = 1;
  await g.chooseCalendar(scope, { calendar_id: 'cal@x', production_calendar_id: 'prod@x' }, { store });
  assert.equal(acct.sync_enabled, 1, 'saving the same calendars changes nothing'); assert.equal(store.prepared, 1);
  await g.chooseCalendar(scope, { calendar_id: 'cal@x', production_calendar_id: 'cal@x' }, { store });
  assert.equal(acct.production_calendar_id, '', 'the same calendar twice means "Same as above"'); assert.equal(acct.sync_enabled, 0);
  await assert.rejects(g.chooseCalendar(scope, { calendar_id: 'cal@x', production_calendar_id: 'nope@x' }, { store }), e => e.statusCode === 400);
  assert.equal(g.publicAccount(acct).production_calendar_id, '');
});
