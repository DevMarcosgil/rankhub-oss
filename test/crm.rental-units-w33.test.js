// test/crm.rental-units-w33.test.js: GHL parity W3.3 D-A2-094, identical units on a rental listing (migration 408, CRM_RENTAL_UNITS).
// Needs MariaDB (CI). Fixture data only (example.com); no message leaves the server. Flag off: the page, the JSON and the booking
// path are the single-unit ones from W3.2; flag on: a listing takes one stay per unit for the nights it overlaps.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const rentals = await import('../src/crm/rentals.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.rentalUnits = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.rentalUnits = false; await resetTables(); });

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
  const page = async (tool, extra = '') => { const r = await b.get(`/crm/${tool}?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.body; };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, page, act, must, scope: { workspaceId, projectId, userId } };
}
async function addUser(t, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
const contactOf = (t, name = 'Dana Fixture') => t.must('contacts', { action: 'create', name, email: `${name.split(' ')[0].toLowerCase()}${Math.random().toString(36).slice(2, 6)}@example.com` });
const today = () => new Date().toISOString().slice(0, 10);
const day = (n) => addDays(today(), n);
const stayReq = (t, l, c, start, end) => t.act('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c.id, start, end, request_key: randomUUID() });

async function cabin(t, extra = {}) {
  const l = await t.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', ...extra });
  return { id: l.id };
}

// ---------------- flag off: nothing about units shows or runs ----------------
test('units off: no units field on the page, no units key in the JSON, and a units value sent is ignored', async () => {
  const a = await tenant('w33u-off@example.com');
  const l = await cabin(a, { units: '4' });
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  assert.equal('units' in listing, false, 'the listing JSON has no units key with the flag off');
  const html = await a.page('calendar-setup', '&tab=rentals');
  assert.equal(html.includes('name="units"'), false);
  assert.equal(html.includes('Identical units'), false);
  assert.equal('units_on' in (await a.read('calendar-setup', '&tab=rentals')).extra, false);
  const c1 = await contactOf(a); const c2 = await contactOf(a, 'Eli Fixture');
  assert.equal((await stayReq(a, l, c1, day(3), day(5))).statusCode, 200);
  const second = await stayReq(a, l, c2, day(4), day(6));
  assert.equal(second.statusCode, 409, 'one unit when the flag is off: the overlapping stay is refused');
  assert.match(second.body, /no longer available/);
});

// ---------------- flag on: units ----------------
test('units on: a form field and a JSON key; a listing with 2 units takes two overlapping stays, a third is refused', async () => {
  const a = await tenant('w33u-on@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  assert.equal(listing.units, 2);
  const page = await a.read('calendar-setup', '&tab=rentals');
  assert.equal(page.extra.units_on, true);
  assert.match(await a.page('calendar-setup', '&tab=rentals'), /name="units"/);
  const c1 = await contactOf(a); const c2 = await contactOf(a, 'Eli Fixture'); const c3 = await contactOf(a, 'Fay Fixture');
  assert.equal((await stayReq(a, l, c1, day(3), day(5))).statusCode, 200);
  assert.equal((await stayReq(a, l, c2, day(4), day(6))).statusCode, 200, 'the second unit is free for the overlap');
  const third = await stayReq(a, l, c3, day(4), day(5));
  assert.equal(third.statusCode, 409);
  assert.match(third.body, /no longer available/);
  assert.equal((await stayReq(a, l, c3, day(5), day(7))).statusCode, 200, 'checking out the day another checks in is fine');
});

test('units on: a changed stay counts only the other stays; the stay itself does not block its own move', async () => {
  const a = await tenant('w33u-chg@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const c1 = await contactOf(a); const c2 = await contactOf(a, 'Eli Fixture'); const c3 = await contactOf(a, 'Fay Fixture');
  const c4 = await contactOf(a, 'Gus Fixture');
  const s1 = await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c1.id, start: day(20), end: day(22), request_key: randomUUID() });
  await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c2.id, start: day(10), end: day(15), request_key: randomUUID() });
  await a.must('calendar-setup', { action: 'book-stay', listing_id: l.id, contact_id: c3.id, start: day(12), end: day(14), request_key: randomUUID() });
  const blocked = await a.act('calendar-setup', { action: 'change-stay', booking_id: s1.id, start: day(12), end: day(13) });
  assert.equal(blocked.statusCode, 409, 'night 12 already has both units taken by the other two stays, so the move is refused');
  const moved = await a.act('calendar-setup', { action: 'change-stay', booking_id: s1.id, start: day(20), end: day(23) });
  assert.equal(moved.statusCode, 200, 'a stay that stays on its own nights is not a clash with itself');
  assert.equal((await stayReq(a, l, c4, day(21), day(22))).statusCode, 200, 'the other unit is still free');
});

test('units on: units are checked (1 to 50, whole numbers) and a block takes the whole listing', async () => {
  const a = await tenant('w33u-val@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  for (const bad of ['0', '51', '2.5', 'many']) {
    const r = await a.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', units: bad });
    assert.equal(r.statusCode, 400, `units ${bad} is refused`);
  }
  assert.equal((await rentals.listListings(a.scope)).find((x) => x.id === l.id).units, 2, 'a refused save changes nothing');
  await a.must('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: day(30), end_date: day(31), reason: 'Owner use' });
  const c = await contactOf(a);
  assert.equal((await stayReq(a, l, c, day(30), day(31))).statusCode, 409, 'a blocked night is closed for every unit');
});

test('units on: a public booking takes the same unit count, and a second workspace or project cannot book or change it', async () => {
  const a = await tenant('w33u-pub@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  const pub = await rentals.publicListing(listing.token);
  assert.ok(pub, 'the listing has a public token');
  const book = (n) => rentals.bookStayPublic(pub, { start: day(40), end: day(42), name: `Guest ${n}`, email: `guest${n}@example.com`, phone: '555-0100', request_key: randomUUID() });
  await book(1); await book(2);
  await assert.rejects(() => book(3), (e) => e.statusCode === 409);

  const other = await tenant('w33u-pub-b@example.com');
  const c = await contactOf(other);
  assert.equal((await stayReq(other, l, c, day(50), day(51))).statusCode, 404, 'another workspace cannot book this listing');
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const sameWs = member({ workspaceId: a.workspaceId, userId: a.userId, projectId: p2.insertId });
  const c2 = await contactOf(sameWs);
  assert.equal((await stayReq(sameWs, l, c2, day(50), day(51))).statusCode, 404, 'another project of the same workspace cannot book it');
  const viewer = await addUser(a, 'w33u-viewer@example.com', 'viewer');
  assert.equal((await viewer.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', units: '5' })).statusCode, 403, 'a viewer cannot change the units');
});

// ---------------- review fixes (PR #458): the busiest night, the public page, lowering units, projects, a race ----------------
test('units on: a stay is refused only when some night is full; the Jan 3-8 shape is accepted, a full night is refused', async () => {
  const a = await tenant('w33u-night@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const [c1, c2, c3, c4] = [await contactOf(a, 'Ann Fixture'), await contactOf(a, 'Ben Fixture'), await contactOf(a, 'Cy Fixture'), await contactOf(a, 'Dee Fixture')];
  // A covers nights 30-34, B covers nights 35-39: one unit is free on every night from 30 to 39.
  assert.equal((await stayReq(a, l, c1, day(30), day(35))).statusCode, 200);
  assert.equal((await stayReq(a, l, c2, day(35), day(40))).statusCode, 200);
  // C covers nights 33-37: the nights it shares with A (33, 34) and with B (35, 36, 37) each have one other stay, so it is accepted.
  assert.equal((await stayReq(a, l, c3, day(33), day(38))).statusCode, 200, 'the overlap of two stays is not a full night');
  // Night 33 now has A and C; a stay over night 33 would take the second unit and a third is refused.
  const full = await stayReq(a, l, c4, day(33), day(34));
  assert.equal(full.statusCode, 409, 'night 33 already has both units taken, so a stay over it is refused');
  assert.match(full.body, /no longer available/);
});

test('units on: a check-out day that is another stay check-in day does not count as overlap', async () => {
  const a = await tenant('w33u-edge@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '1' });
  const c1 = await contactOf(a); const c2 = await contactOf(a, 'Eli Fixture');
  assert.equal((await stayReq(a, l, c1, day(50), day(52))).statusCode, 200);
  assert.equal((await stayReq(a, l, c2, day(52), day(54))).statusCode, 200, 'checking in on the day the other guest checks out');
});

test('units on: two bookings for the last unit of the same night, at the same moment, exactly one succeeds', async () => {
  const a = await tenant('w33u-race@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '1' });
  const contacts = [];
  for (const n of [1, 2, 3, 4, 5]) contacts.push(await contactOf(a, `Race ${n} Fixture`));
  const results = await Promise.allSettled(contacts.map((c) => rentals.bookStay(a.scope, { listing_id: l.id, contact_id: c.id, start: day(60), end: day(61), request_key: randomUUID() })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one booking holds the night');
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.statusCode === 409));
});

test('public page: units on lists a night only when every unit is taken or blocked; units off lists every stay as before', async () => {
  const a = await tenant('w33u-page@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const [c1, c2, c3] = [await contactOf(a, 'Ann Fixture'), await contactOf(a, 'Ben Fixture'), await contactOf(a, 'Cy Fixture')];
  await stayReq(a, l, c1, day(60), day(62)); await stayReq(a, l, c2, day(60), day(62));
  await stayReq(a, l, c3, day(62), day(63));
  await a.must('calendar-setup', { action: 'add-rental-block', listing_id: l.id, start_date: day(70), end_date: day(70), reason: 'Repair' });
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  const on = await rentals.unavailableSpans(listing, day(55), day(75));
  assert.deepEqual(on, [{ start: day(60), end: day(62), blocked: false }, { start: day(70), end: day(71), blocked: true }], 'night 62 has one unit free, so it is not listed');
  const html = await createBrowser(app).get(`/r/${listing.token}?start=${day(60)}&end=${day(62)}`);
  assert.match(html.body, /Nights not available/);

  config.crm.rentalUnits = false;
  const off = await rentals.unavailableSpans(listing, day(55), day(75));
  assert.deepEqual(off, await rentals.bookedStays(listing, day(55), day(75)), 'flag off: exactly the old list');
  assert.equal(off.length, 4, 'flag off: three stays and the block, one entry each');
});

test('units: lowering the count below what is booked is refused and names the first full night; a valid lower count is saved', async () => {
  const a = await tenant('w33u-lower@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '2' });
  const [c1, c2] = [await contactOf(a, 'Ann Fixture'), await contactOf(a, 'Ben Fixture')];
  await stayReq(a, l, c1, day(70), day(72)); await stayReq(a, l, c2, day(70), day(72));
  const refused = await a.act('calendar-setup', { action: 'save-listing', listing_id: l.id, name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', units: '1' });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.body, new RegExp(`Night of ${day(70)} already has 2 stays booked, more than 1 unit`));
  assert.equal((await rentals.listListings(a.scope)).find((x) => x.id === l.id).units, 2, 'the refused save changes nothing');
  // two stays on different nights can drop to one unit
  const other = await cabin(a, { units: '2' });
  await stayReq(a, other, c1, day(80), day(81)); await stayReq(a, other, c2, day(82), day(83));
  assert.equal((await a.act('calendar-setup', { action: 'save-listing', listing_id: other.id, name: 'Cabin', nightly: '100', min_nights: '1', max_guests: '6', units: '1' })).statusCode, 200);
});

test('every rentals query filters the project: a stay row that belongs to another project of the same workspace is not counted', async () => {
  const a = await tenant('w33u-proj@example.com');
  config.crm.rentalUnits = true;
  const l = await cabin(a, { units: '1' });
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second-units.example']);
  const sameWs = member({ workspaceId: a.workspaceId, userId: a.userId, projectId: p2.insertId });
  const other = await cabin(sameWs, { units: '1' });
  const c = await contactOf(sameWs);
  const stay = await stayReq(sameWs, other, c, day(90), day(91));
  assert.equal(stay.statusCode, 200);
  // simulate a row that points at this project's listing but belongs to the other project: the project filter must ignore it
  await q('UPDATE crm_rental_bookings SET listing_id=? WHERE id=?', [l.id, JSON.parse(stay.body).result.id]);
  const listing = (await rentals.listListings(a.scope)).find((x) => x.id === l.id);
  assert.deepEqual(await rentals.unavailableSpans(listing, day(85), day(95)), [], 'not listed as unavailable');
  assert.deepEqual(await rentals.bookedStays(listing, day(85), day(95)), [], 'the old list ignores it too');
  const c2 = await contactOf(a, 'Eli Fixture');
  assert.equal((await stayReq(a, l, c2, day(90), day(91))).statusCode, 200, 'so the unit is free to book');
});
