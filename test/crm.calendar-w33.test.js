// test/crm.calendar-w33.test.js: W3.3 (GHL parity: linked and conflict calendars, disconnect alerts, coupons and repeat-booking payments, the Payments box of an
// appointment; migration 366). Needs MariaDB (CI). Fixture data only. Every payment is made by the FAKE processor; no real service is called and nothing is
// sent to a customer. Workspace isolation and roles are tested where a row reads or writes.
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const conns = await import('../src/crm/calendar-connections.js');
const online = await import('../src/crm/online-pay.js');
const booking = await import('../src/crm/booking-pay.js');
const catalog = await import('../src/crm/catalog.js');
const pay = await import('../src/crm/payments.js');
const w32 = await import('../src/crm/calendar-w32.js');
const proc = await import('../src/crm/processor/index.js');
const { ICloudError } = await import('../src/integrations/icloud-caldav.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { proc.useProcessorForTests(null); await app?.close(); await closePool(); });
beforeEach(async () => { proc.useProcessorForTests(null); await resetTables(); });
afterEach(() => conns.setAdapterFactory(null));

const TZ = 'America/New_York';
const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_');
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return member({ workspaceId, userId, projectId: p.insertId });
}
function member({ workspaceId, userId, projectId }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'member']);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));
const dayAhead = (n) => addDays(cal.localDate(Date.now(), TZ), n);
const at = (day, hhmm) => cal.localToIso(day, hhmm, TZ);
const base = { timezone: TZ, duration_minutes: 60, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 60, buffer_minutes: 0 };
const mkCal = (t, extra = {}) => t.must('calendars', { action: 'create-calendar', name: 'Calendar', ...base, ...extra }).then(async (c) => { await t.must('calendars', { action: 'update-calendar', calendar_id: c.id, ...base, ...extra }); return { ...c, ...(await cal.readCalendar(t.scope, c.id)) }; });
const hoursOf = (items) => items.map((s) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(new Date(s.start_at))));
const slotsOn = async (c, day) => hoursOf((await cal.availability(await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]), day)).items);
const J = { 'content-type': 'application/json' };
const bad = (p, re) => assert.rejects(p, (e) => e.crm && /^4/.test(String(e.statusCode)) && re.test(e.message));
const fakeClient = (state) => ({
  provider: state.provider, tokens: () => ({ refresh_token: 'RT' }), whoami: async () => 'me@outlook.example',
  discover: async () => ({ calendar_url: 'https://cal.example/home/', name: 'Home' }),
  busy: async () => { if (state.fail) throw state.fail; return state.busy; },
  createEvent: async (e) => { state.log.push(['create', e.title]); return `ext-${state.log.length}`; },
  updateEvent: async (id) => { state.log.push(['update', id]); }, deleteEvent: async (id) => { state.log.push(['delete', id]); },
});
async function connectBoth(t, state) {
  conns.setAdapterFactory(async (row) => fakeClient({ ...state, provider: row.provider }));
  const icloud = await conns.connectIcloud(t.scope, { apple_id: 'me@icloud.com', app_password: 'abcd-efgh-ijkl-mnop' });
  const outlook = await conns.connectOutlook(t.scope, { code: 'fixture-code', redirectUri: 'https://x.example/cb' });
  return { icloud: icloud.id, outlook: outlook.id };
}

// ---------------- GHL-061: one primary linked calendar, and conflict-only calendars ----------------
test('linked calendars: only one is primary for write-back, a connection can be conflict-only or write-only, and it is the person\'s own', async () => {
  const a = await tenant('w33-link@example.com'); const m = await addUser(a, 'w33-link-m@example.com'); const b = await tenant('w33-link-b@example.com');
  const state = { busy: [], log: [], fail: null };
  const ids = await connectBoth(a, state);
  const day = dayAhead(4);
  // Primary: turning one on turns the other off.
  assert.deepEqual(await conns.setWriteBack(a.scope, { connection_id: ids.icloud, write_back: '1' }), { write_back: true, primary_id: ids.icloud });
  assert.deepEqual(await conns.setWriteBack(a.scope, { connection_id: ids.outlook, write_back: '1' }), { write_back: true, primary_id: ids.outlook });
  const flags = async () => Object.fromEntries((await q('SELECT provider, write_back FROM crm_calendar_connections WHERE workspace_id=?', [a.workspaceId])).map((r) => [r.provider, Number(r.write_back)]));
  assert.deepEqual(await flags(), { icloud: 0, outlook: 1 }, 'exactly one primary');
  assert.deepEqual(await conns.setWriteBack(a.scope, { connection_id: ids.outlook, write_back: '0' }), { write_back: false, primary_id: null });
  assert.deepEqual(await flags(), { icloud: 0, outlook: 0 }, 'none is allowed');
  // A booking is written only to the primary one.
  await conns.setWriteBack(a.scope, { connection_id: ids.icloud, write_back: '1' });
  const personal = await mkCal(a, { name: 'Owner calendar' });
  await q('UPDATE crm_calendars SET owner_user_id=? WHERE id=?', [a.userId, personal.id]);
  const contact = await a.must('contacts', { action: 'create', name: 'Pat Homeowner', email: 'pat-w33@example.com' });
  const appt = await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: contact.id, start_at: at(day, '16:00'), request_key: randomUUID() });
  assert.deepEqual((await conns.runWriteBack(appt.id, a.workspaceId, 'create')).done, ['created'], 'one calendar, not two');
  // Conflict-only: busy time blocks the slot while the toggle is on, and stops blocking when it is off.
  await q('INSERT INTO crm_external_busy (workspace_id, project_id, connection_id, user_id, uid, start_ms, end_ms) VALUES (?,?,?,?,?,?,?)', [a.workspaceId, a.projectId, ids.outlook, a.userId, 'b1', Date.parse(at(day, '10:00')), Date.parse(at(day, '11:00'))]);
  assert.ok(!(await slotsOn(personal, day)).includes(10), 'the other calendar\'s busy time blocks 10:00 even though it is not the primary');
  assert.deepEqual(await conns.setConflictCheck(a.scope, { connection_id: ids.outlook, check_conflicts: '0' }), { check_conflicts: false });
  assert.ok((await slotsOn(personal, day)).includes(10), 'write-only: its busy time no longer blocks');
  await conns.setConflictCheck(a.scope, { connection_id: ids.outlook, check_conflicts: '1' });
  assert.ok(!(await slotsOn(personal, day)).includes(10));
  const listed = (await conns.listConnections(a.scope)).find((c) => c.id === ids.outlook);
  assert.equal(listed.check_conflicts, true);
  // Through the page and API the same actions work; they are the person's own connection only.
  assert.equal((await a.act('calendar-setup', { action: 'check-conflicts', connection_id: ids.outlook, check_conflicts: '0' })).statusCode, 200);
  assert.equal(Number((await one('SELECT check_conflicts c FROM crm_calendar_connections WHERE id=?', [ids.outlook])).c), 0);
  assert.equal((await m.act('calendar-setup', { action: 'check-conflicts', connection_id: ids.outlook, check_conflicts: '1' })).statusCode, 404, 'a teammate cannot change it');
  assert.equal((await m.act('calendar-setup', { action: 'write-back', connection_id: ids.outlook, write_back: '1' })).statusCode, 404);
  assert.equal((await b.act('calendar-setup', { action: 'check-conflicts', connection_id: ids.outlook, check_conflicts: '1' })).statusCode, 404, 'another workspace cannot');
  assert.equal(Number((await one('SELECT check_conflicts c FROM crm_calendar_connections WHERE id=?', [ids.outlook])).c), 0, 'unchanged');
  assert.deepEqual(await conns.listConnections(b.scope, { all: true }), []);
});

// ---------------- F-227: other calendars show as Busy, never with a title ----------------
test('external events are only ever busy time: the title the other calendar sent is not stored or shown', async () => {
  const a = await tenant('w33-busy@example.com');
  const day = dayAhead(4);
  const state = { busy: [{ uid: 'e1', title: 'Secret surgery', summary: 'Secret surgery', start_ms: Date.parse(at(day, '10:00')), end_ms: Date.parse(at(day, '11:00')) }], log: [], fail: null };
  const ids = await connectBoth(a, state);
  assert.equal((await conns.syncConnection(ids.icloud, a.workspaceId)).ok, true);
  const rows = await q('SELECT * FROM crm_external_busy WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes('Secret'), 'no column holds the title');
  const cols = (await q("SELECT COLUMN_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='crm_external_busy'")).map((r) => r.c);
  assert.deepEqual(cols.filter((c) => /title|summary|subject|name|descr|note|attendee|location/i.test(c)), [], 'the table has no place for a title');
  const pages = JSON.stringify([await a.read('calendar-setup', '&tab=connections'), await a.read('calendars', `&view=week&from=${day}&calendar=all`)]);
  assert.ok(!pages.includes('Secret'), 'no page or API reply carries it');
});

// ---------------- D-A2-036: an alert when a connection stops working ----------------
test('disconnect alert: the person who connected it is told once, with no provider text, and reconnecting re-arms it', async () => {
  const a = await tenant('w33-alert@example.com'); const m = await addUser(a, 'w33-alert-m@example.com'); const b = await tenant('w33-alert-b@example.com');
  const state = { busy: [], log: [], fail: null };
  const ids = await connectBoth(a, state);
  const alerts = (u) => q("SELECT * FROM crm_notifications WHERE user_id=? AND title LIKE '%needs to be connected again'", [u]);
  // A temporary problem is not a disconnect.
  state.fail = new ICloudError('Apple is slow right now', { kind: 'other' });
  assert.equal((await conns.syncConnection(ids.icloud, a.workspaceId)).ok, false);
  assert.equal((await alerts(a.userId)).length, 0);
  // A dead sign-in: one alert, to that person only.
  state.fail = new ICloudError('401 token=SECRET-TOKEN-TEXT rejected', { kind: 'revoked' });
  assert.equal((await conns.syncConnection(ids.icloud, a.workspaceId)).kind, 'revoked');
  const rows = await alerts(a.userId);
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes('SECRET-TOKEN-TEXT'), 'provider text never goes into the alert');
  assert.match(rows[0].title, /iCloud/); assert.ok(rows[0].url.startsWith('/crm/calendar-setup?project='));
  assert.equal((await alerts(m.userId)).length, 0, 'a teammate is not told'); assert.equal((await alerts(b.userId)).length, 0);
  assert.equal((await conns.listConnections(a.scope))[0].status, 'revoked');
  // The write-back path raises it too, but never a second alert for the same break.
  assert.equal(await conns.alertDisconnected(await one('SELECT * FROM crm_calendar_connections WHERE id=?', [ids.icloud])), false);
  assert.equal((await alerts(a.userId)).length, 1);
  // Reconnecting clears it; the next break alerts again.
  state.fail = null;
  await conns.connectIcloud(a.scope, { apple_id: 'me@icloud.com', app_password: 'abcd-efgh-ijkl-mnop' });
  assert.equal((await one('SELECT alerted_at FROM crm_calendar_connections WHERE id=?', [ids.icloud])).alerted_at, null);
  state.fail = new ICloudError('revoked', { kind: 'revoked' });
  await conns.syncConnection(ids.icloud, a.workspaceId);
  assert.equal((await alerts(a.userId)).length, 2);
  // The other workspace's connection is untouched by all of it.
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_notifications WHERE workspace_id=?', [b.workspaceId])).n), 0);
});

// ---------------- booking payments: fixtures ----------------
async function enable(t) {
  const f = proc.createFake(); proc.useProcessorForTests(f);
  await online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
  return f;
}
const hookToken = async (t) => (await one('SELECT hook_token FROM crm_pay_accounts WHERE project_id=?', [t.projectId])).hook_token;
async function complete(t, f, tx) {
  f.completeCharge(tx.provider_ref, Number(tx.amount_cents));
  const d = f.webhook({ type: 'checkout.completed', ref: tx.checkout_ref, paymentRef: tx.provider_ref, paid: true, amount_cents: Number(tx.amount_cents), metadata: { rh_tx: String(tx.id) } });
  return online.handleWebhook(await hookToken(t), d.body, d.signature);
}
async function payFixture(t, extra = {}, create = {}) {
  const c = await cal.createCalendar(t.scope, { ...create, name: 'Roof inspection', timezone: 'UTC', availability: JSON.stringify(Array.from({ length: 7 }, (_, d) => ({ day: d, start: 0, end: 1440 }))), lead_minutes: 60, duration_minutes: 30 });
  await cal.updateCalendar(t.scope, { calendar_id: c.id, recurrence_max: 4, max_per_day: 0, ...extra });
  const anon = createBrowser(app);
  const when = (days, hour) => { const d = new Date(Date.now() + days * 86400000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour, 0)).toISOString(); };
  let n = 0;
  const book = (start, more = {}) => anon.post(`/b/${c.token}`, { name: 'Cust Omer', email: `cust${++n}@example.com`, phone: '', start_at: start, request_key: randomUUID(), ...more }, J);
  return { c: { ...c, ...(await cal.readCalendar(t.scope, c.id)) }, book, when, anon };
}

// ---------------- D-A2-027: coupon codes on bookings ----------------
test('coupon at booking: the page takes a code, the engine counts the use, a bad code books nothing, and nobody can change a price', async () => {
  const a = await tenant('w33-coupon@example.com'); const other = await tenant('w33-coupon-b@example.com');
  const f = await enable(a); const { c, book, when, anon } = await payFixture(a);
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'full', price_seat: '40.00', hold_minutes: '30' });
  await catalog.saveCoupon(a.scope, { name: 'Ten off', code: 'SAVE10', kind: 'percent', percent: '10' });
  await catalog.saveCoupon(a.scope, { name: 'Once', code: 'ONCE5', kind: 'fixed', amount: '5.00', max_redemptions: 1 });
  await catalog.saveCoupon(a.scope, { name: 'Free', code: 'FREE100', kind: 'percent', percent: '100' });
  await catalog.saveCoupon(a.scope, { name: 'Old', code: 'OLD10', kind: 'percent', percent: '10', ends_on: '2020-01-01' });
  await catalog.saveCoupon(other.scope, { name: 'Elsewhere', code: 'OTHER50', kind: 'percent', percent: '50' });
  // The page shows the box only when the calendar charges something.
  const day = when(3, 10).slice(0, 10);
  const html = await anon.get(`/b/${c.token}?date=${day}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /name="start_at"/);
  assert.match(html.body, /name="coupon"/);
  const plain = await a.must('calendars', { action: 'create-calendar', name: 'Free consult', ...base });
  const freeCal = await cal.readCalendar(a.scope, plain.id);
  const freePage = await anon.get(`/b/${freeCal.token}?date=${day}`);
  assert.equal(freePage.statusCode, 200);
  assert.match(freePage.body, /name="start_at"/);
  assert.doesNotMatch(freePage.body, /name="coupon"/);
  // A good code: 10% off $40.
  const r = await book(when(3, 10), { coupon: 'save10' });
  assert.equal(r.statusCode, 200, r.body);
  const receipt = r.json();
  assert.equal(receipt.pay.amount_cents, 3600); assert.deepEqual(receipt.pay.coupon, { code: 'SAVE10', discount_cents: 400 });
  const bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=?', [receipt.id]);
  assert.equal(Number(bp.amount_cents), 3600); assert.equal(Number(bp.discount_cents), 400); assert.equal(bp.coupon_code, 'SAVE10'); assert.equal(Number(bp.list_total_cents), 4000);
  const doc = await pay.readDocument(a.scope, bp.document_id);
  assert.equal(Number(doc.total_cents), 3600); assert.equal(doc.status, 'issued');
  const tx = await one('SELECT * FROM crm_pay_transactions WHERE document_id=?', [bp.document_id]);
  assert.equal(Number(tx.amount_cents), 3600, 'the processor is asked for the discounted amount');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_coupon_redemptions WHERE released_at IS NULL")).n), 1, 'one use counted');
  await complete(a, f, tx);
  // A price typed by the visitor changes nothing.
  const sly = await book(when(3, 11), { price: '1.00', price_cents: 100, amount_cents: 100, discount: '99', total: '1' });
  assert.equal(sly.statusCode, 200, sly.body); assert.equal(sly.json().pay.amount_cents, 4000);
  // A code that does not work books nothing and says the same thing whatever the reason.
  const before = Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n);
  const reasons = [];
  for (const code of ['NOSUCHCODE', 'OLD10', 'OTHER50', 'x']) {
    const x = await book(when(4, 9), { coupon: code });
    assert.equal(x.statusCode, 409, `${code}: ${x.body}`); reasons.push(x.json().error);
  }
  assert.deepEqual([...new Set(reasons)], ['That coupon code cannot be used.'], 'one message: the page cannot be used to learn which codes exist');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_appointments')).n), before, 'nothing was booked or held');
  // A coupon with a use limit: the second visitor is refused before anything is booked.
  assert.equal((await book(when(5, 9), { coupon: 'ONCE5' })).json().pay.amount_cents, 3500);
  const second = await book(when(5, 10), { coupon: 'ONCE5' });
  assert.equal(second.statusCode, 409);
  // A coupon that would make the booking free is not applied (the full price is offered); the use is given back.
  const free = await book(when(6, 9), { coupon: 'FREE100' });
  assert.equal(free.statusCode, 200, free.body); assert.equal(free.json().pay.amount_cents, 4000); assert.ok(free.json().pay.coupon_error); assert.equal(free.json().pay.coupon, undefined);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_coupon_redemptions r JOIN crm_coupons c ON c.id=r.coupon_id WHERE c.code='FREE100' AND r.released_at IS NULL")).n), 0);
  // Never across workspaces: the other workspace's coupon was never used here, and its list is its own.
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_coupon_redemptions r JOIN crm_coupons c ON c.id=r.coupon_id WHERE c.code='OTHER50'")).n), 0);
  // Asking for the offer again finds the same invoice and does not use the coupon twice.
  const again = await booking.offer(await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]), receipt, { coupon: 'SAVE10' });
  assert.equal(again.amount_cents, 3600);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_coupon_redemptions r JOIN crm_coupons c ON c.id=r.coupon_id WHERE c.code='SAVE10' AND r.released_at IS NULL")).n), 1);
  // With the rule off a typed code is ignored and nothing is charged.
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'off' });
  const off = await book(when(7, 9), { coupon: 'SAVE10' });
  assert.equal(off.statusCode, 200); assert.equal(off.json().pay, undefined);
});

// ---------------- D-A2-028: repeating bookings ----------------
test('repeat booking pays for the first visit or all visits, and an unpaid hold releases the whole series', async () => {
  const a = await tenant('w33-series@example.com'); const f = await enable(a); const { c, book, when } = await payFixture(a);
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'full', price_seat: '40.00', hold_minutes: '30' });
  assert.equal((await booking.getRule(a.scope, c.id)).series_pay, 'first');
  await assert.rejects(booking.saveRule(a.scope, { calendar_id: c.id, mode: 'full', price_seat: '40.00', series_pay: 'monthly' }), /first visit or every visit/);
  assert.equal((await booking.listRules(a.scope))[0].series_pay, 'first');
  // first (the way it always worked): one visit's price.
  const one3 = await book(when(3, 9), { repeat_freq: 'daily', repeat_count: 3 });
  assert.equal(one3.statusCode, 200, one3.body); assert.equal(one3.json().series.count, 3); assert.equal(one3.json().pay.amount_cents, 4000); assert.equal(one3.json().pay.visits, undefined);
  // all: every visit in one invoice.
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'full', price_seat: '40.00', hold_minutes: '30', series_pay: 'all' });
  assert.equal((await booking.getRule(a.scope, c.id)).series_pay, 'all');
  const all = await book(when(10, 9), { repeat_freq: 'daily', repeat_count: 3 });
  assert.equal(all.statusCode, 200, all.body); assert.equal(all.json().pay.amount_cents, 12000); assert.equal(all.json().pay.visits, 3);
  const bp = await one('SELECT * FROM crm_booking_payments WHERE appointment_id=?', [all.json().id]);
  assert.equal(Number(bp.visits), 3); assert.equal(Number(bp.list_total_cents), 12000);
  assert.match((await pay.readDocument(a.scope, bp.document_id)).lines[0].description, /3 visits/);
  // A single booking on the same calendar is still one visit.
  assert.equal((await book(when(20, 9))).json().pay.amount_cents, 4000);
  // A deposit across the series: one fixed deposit.
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'deposit_fixed', price_seat: '40.00', deposit: '15.00', series_pay: 'all' });
  assert.equal((await book(when(25, 9), { repeat_freq: 'daily', repeat_count: 2 })).json().pay.amount_cents, 1500);
  // The unpaid hold releases every visit of a series that was charged for all of them, and only the first of one that was not.
  await q('UPDATE crm_booking_payments SET expires_at=DATE_SUB(NOW(), INTERVAL 1 MINUTE)');
  assert.equal(await booking.expireUnpaid(), 4);
  const states = async (id) => (await q('SELECT status FROM crm_appointments WHERE series_id=(SELECT series_id FROM crm_appointments WHERE id=?) ORDER BY series_index', [id])).map((r) => r.status);
  assert.deepEqual(await states(all.json().id), ['cancelled', 'cancelled', 'cancelled'], 'all visits released');
  assert.deepEqual(await states(one3.json().id), ['cancelled', 'confirmed', 'confirmed'], 'a first-visit hold only releases the first');
  void f;
});

// ---------------- D-A2-102: the Payments box of an appointment ----------------
test('payments box: price, paid and balance by seat, collecting the balance once, and who may see or do it', async () => {
  const a = await tenant('w33-box@example.com'); const m = await addUser(a, 'w33-box-m@example.com'); const own = await addUser(a, 'w33-box-own@example.com'); const b = await tenant('w33-box-b@example.com');
  const f = await enable(a); const { c, book, when } = await payFixture(a, { capacity: 4 }, { calendar_type: 'class', capacity: 4 });
  await booking.saveRule(a.scope, { calendar_id: c.id, mode: 'deposit_fixed', price_seat: '40.00', deposit: '10.00' });
  const r = await book(when(3, 9), { seats: 2 });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().pay.amount_cents, 1000);
  const id = r.json().id;
  // Before the deposit is paid nothing can be collected.
  let sum = await booking.paymentSummary(a.scope, id, { isAdmin: true });
  assert.equal(sum.status, 'pending'); assert.equal(sum.list_total_cents, 8000); assert.equal(sum.paid_cents, 0); assert.equal(sum.balance_cents, 8000);
  await assert.rejects(booking.collectBalance(a.scope, { appointment_id: id }, { isAdmin: true }), (e) => e.statusCode === 409 && /first payment/.test(e.message));
  await complete(a, f, await one('SELECT * FROM crm_pay_transactions WHERE document_id=(SELECT document_id FROM crm_booking_payments WHERE appointment_id=?)', [id]));
  sum = await booking.paymentSummary(a.scope, id, { isAdmin: true });
  assert.equal(sum.status, 'paid'); assert.equal(sum.paid_cents, 1000); assert.equal(sum.due_cents, 8000); assert.equal(sum.balance_cents, 7000);
  assert.deepEqual(sum.attendees.map((x) => [x.seat, x.share_cents]), [[1, 4000], [2, 4000]], 'attendee-wise shares of the price');
  assert.equal(sum.attendees[0].name, 'Cust Omer');
  // The calendar page carries it for people who may read the appointment.
  const pageRow = (await a.read('calendars', `&calendar=${c.id}&view=week&from=${when(3, 9).slice(0, 10)}`)).extra.appointments.find((x) => x.id === id);
  assert.equal(pageRow?.payment?.balance_cents, 7000);
  // Only someone with manage rights collects. A viewer is refused, another workspace does not see the booking at all.
  await assert.rejects(booking.collectBalance(m.scope, { appointment_id: id }, { isAdmin: false }), (e) => e.statusCode === 403);
  await assert.rejects(booking.collectBalance(b.scope, { appointment_id: id }, { isAdmin: true }), (e) => e.statusCode === 404);
  await assert.rejects(booking.paymentSummary(b.scope, id, { isAdmin: true }), (e) => e.statusCode === 404);
  assert.equal((await m.act('calendars', { action: 'collect-balance', appointment_id: id })).statusCode, 403);
  // An assigned-only person cannot read someone else's appointment, so its payments do not exist for them either.
  await w32.setAccess(a.scope, { calendar_id: c.id, user_id: own.userId, level: 'own' });
  await assert.rejects(booking.paymentSummary(own.scope, id, { isAdmin: false }), (e) => e.statusCode === 404);
  await w32.clearAccess(a.scope, { calendar_id: c.id });
  // The owner collects: one balance invoice for $70, and asking again returns the same one.
  const got = await a.must('calendars', { action: 'collect-balance', appointment_id: id });
  assert.equal(got.balance_cents, 7000); assert.equal(got.reused, false); assert.match(got.public_path, /^\/d\//);
  const bp = await one('SELECT balance_document_id FROM crm_booking_payments WHERE appointment_id=?', [id]);
  const doc = await pay.readDocument(a.scope, bp.balance_document_id);
  assert.equal(Number(doc.total_cents), 7000); assert.equal(doc.status, 'issued');
  assert.equal((await a.must('calendars', { action: 'collect-balance', appointment_id: id })).reused, true);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_documents WHERE kind=?', ['invoice'])).n), 2, 'the deposit invoice and one balance invoice');
  // Paying the balance invoice by hand closes the balance.
  await pay.recordPayment(a.scope, { document_id: bp.balance_document_id, amount: '70.00', method: 'cash', request_key: randomUUID() });
  sum = await booking.paymentSummary(a.scope, id, { isAdmin: true });
  assert.equal(sum.paid_cents, 8000); assert.equal(sum.balance_cents, 0);
  await assert.rejects(booking.collectBalance(a.scope, { appointment_id: id }, { isAdmin: true }), (e) => e.statusCode === 409 && /Nothing is left/.test(e.message));
  // A booking with no payment has no box.
  const none = await cal.bookAppointment(a.scope, { calendar_id: c.id, contact_id: (await a.must('contacts', { action: 'create', name: 'Walk In', email: 'walkin-w33@example.com' })).id, start_at: when(6, 9), request_key: randomUUID() });
  assert.equal(await booking.paymentSummary(a.scope, none.id, { isAdmin: true }), null);
});
