// test/crm.calendar-w31.test.js: W3.1 (GHL parity: calendars and booking, migration 359). Needs MariaDB. Fixture data only; no message leaves the server
// (the sending gates are closed, and a test only reads what the gate recorded).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const cal = await import('../src/crm/calendar.js');
const w31 = await import('../src/crm/calendar-w31.js');
const notify = await import('../src/crm/calendar-notify.js');
const { runExtra } = await import('../src/crm/workflow-steps.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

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
async function addUser(t, role, email) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role]);
  return member({ workspaceId: t.workspaceId, userId: r.insertId, projectId: t.projectId });
}
function nextWeekday(minDays = 3) {
  let d = new Date(Date.now() + minDays * 86400000);
  while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86400000);
  return d.toISOString().slice(0, 10);
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));
async function openCalendar(t, name = 'Roof check', extra = {}) {
  const c = await t.must('calendars', { action: 'create-calendar', name, duration_minutes: 30 });
  await t.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 30, ...extra });
  return { ...c, ...(await cal.readCalendar(t.scope, c.id)) };
}
const visitor = () => createBrowser(app);
const firstSlot = async (v, path, day, query = '') => (await v.get(`${path}?date=${day}${query}`, { accept: 'application/json' })).json().slots.items;
const booking = (start, extra = {}) => ({ name: 'Dana Fixture', email: `dana${Math.random().toString(36).slice(2, 7)}@rankhub-fixtures.com`, phone: '555-0100', start_at: start, request_key: randomUUID(), ...extra });
const post = (v, path, payload) => v.post(path, payload, { accept: 'application/json' });

// ---------------- F-219 workspace settings, F-223 activity, primary calendar ----------------
test('calendar settings: the primary calendar opens first, only owner or admin may change them, another workspace cannot point at my calendar', async () => {
  const a = await tenant('w31-a@example.com'); const b = await tenant('w31-b@example.com'); const m = await addUser(a, 'member', 'w31-m@example.com');
  const c1 = await a.must('calendars', { action: 'create-calendar', name: 'One' });
  const c2 = await a.must('calendars', { action: 'create-calendar', name: 'Two' });
  assert.equal((await m.act('calendar-tools', { action: 'save-settings', primary_calendar_id: c2.id })).statusCode, 403);
  assert.equal((await a.act('calendar-tools', { action: 'save-settings', primary_calendar_id: 'abc' })).statusCode, 400);
  await a.must('calendar-tools', { action: 'save-settings', primary_calendar_id: c2.id, check_conflicts: '1', allow_contact_creation: '0' });
  const page = (await a.read('calendar-tools')).extra;
  assert.deepEqual(page.settings, { primary_calendar_id: c2.id, allow_contact_creation: 0, raise_triggers: 1, check_conflicts: 1 });
  assert.equal((await a.read('calendars')).extra.selected.id, c2.id, 'the primary calendar opens first');
  assert.equal((await a.read('calendars', `&calendar=${c1.id}`)).extra.selected.id, c1.id, 'an explicit pick still wins');
  assert.equal((await b.act('calendar-tools', { action: 'save-settings', primary_calendar_id: c2.id })).statusCode, 404, 'another workspace cannot use it');
  assert.deepEqual((await b.read('calendar-tools')).extra.settings.primary_calendar_id, null);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND action='calendar.settings'", [a.workspaceId])).n), 1);
  // deleting the primary calendar clears it
  await a.must('calendars', { action: 'delete-calendar', calendar_id: c2.id, confirm: '1' });
  assert.equal((await a.read('calendar-tools')).extra.settings.primary_calendar_id, null);
});
test('settings: with "existing contacts only" a stranger cannot book and a known contact can; with triggers off a booking raises none; conflicts across calendars block the owner', async () => {
  const a = await tenant('w31-set@example.com');
  const c = await openCalendar(a);
  await a.must('contacts', { action: 'create', name: 'Known Customer', email: 'known@rankhub-fixtures.com' });
  await a.must('calendar-tools', { action: 'save-settings', allow_contact_creation: '0', raise_triggers: '0' });
  const v = visitor(); const day = nextWeekday(); const slots = await firstSlot(v, c.path, day);
  const denied = await post(v, c.path, booking(slots[0].start_at, { email: 'stranger@rankhub-fixtures.com' }));
  assert.equal(denied.statusCode, 403); assert.match(denied.json().error, /existing customers/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_contacts WHERE email='stranger@rankhub-fixtures.com'")).n), 0, 'no contact was made');
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','appointment_booked')", [a.workspaceId, a.projectId, 'On booking']);
  const events = async () => Number((await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type='appointment_booked'", [a.workspaceId])).n);
  const done = await post(v, c.path, booking(slots[0].start_at, { email: 'KNOWN@rankhub-fixtures.com' }));
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(await events(), 0, 'workflow triggers are off');
  await a.must('calendar-tools', { action: 'save-settings', raise_triggers: '1' });
  assert.equal((await post(v, c.path, booking(slots[3].start_at, { email: 'known@rankhub-fixtures.com' }))).statusCode, 200);
  assert.equal(await events(), 1, 'with triggers on the same booking raises one');
  await a.must('calendar-tools', { action: 'save-settings', raise_triggers: '0' });
  // conflicts across calendars: the same owner on a second calendar loses the booked time
  const c2 = await openCalendar(a, 'Second', {});
  await q('UPDATE crm_calendars SET owner_user_id=? WHERE workspace_id=?', [a.userId, a.workspaceId]);
  const before2 = await firstSlot(v, c2.path, day);
  assert.ok(before2.some((s) => s.start_at === slots[0].start_at), 'without the setting the time is still open on the other calendar');
  await a.must('calendar-tools', { action: 'save-settings', check_conflicts: '1' });
  const after2 = await firstSlot(v, c2.path, day);
  assert.ok(!after2.some((s) => s.start_at === slots[0].start_at), 'with it, a time the owner already has is gone');
  const clash = await post(v, c2.path, booking(slots[0].start_at, { email: 'known@rankhub-fixtures.com' }));
  assert.equal(clash.statusCode, 409, 'and cannot be booked either');
});

// ---------------- D-A2-090 readable address ----------------
test('custom address: unique per workspace, validated, served at /book/<key>/<slug> with the same rules; a deleted or paused calendar answers 404', async () => {
  const a = await tenant('w31-slug-a@example.com'); const b = await tenant('w31-slug-b@example.com');
  const c = await openCalendar(a, 'Free inspection', { slug: 'free-inspection' });
  assert.match(c.custom_path, /^\/book\/[a-f0-9]{16}\/free-inspection$/);
  const c2 = await openCalendar(a, 'Other');
  for (const bad of ['ab', 'Not Valid!', 'embed', '../x', 'a--b']) assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c2.id, slug: bad })).statusCode, 400, bad);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c2.id, slug: 'free-inspection' })).statusCode, 409, 'unique inside the workspace');
  const other = await openCalendar(b, 'Theirs', { slug: 'free-inspection' });
  assert.notEqual(other.custom_path, c.custom_path, 'another workspace may use the same words; its key differs');
  const v = visitor(); const day = nextWeekday();
  const page = await v.get(`${c.custom_path}?date=${day}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Free inspection/); assert.match(page.body, new RegExp(`action="${c.custom_path}"`));
  const items = await firstSlot(v, c.custom_path, day);
  assert.equal(items.length, 16);
  const made = await post(v, c.custom_path, booking(items[1].start_at));
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(Number((await one('SELECT calendar_id FROM crm_appointments LIMIT 1')).calendar_id), c.id);
  const key = c.custom_path.split('/')[2];
  assert.equal((await v.get(`/book/${key}/missing-one`)).statusCode, 404);
  assert.equal((await v.get(`/book/${'0'.repeat(16)}/free-inspection`)).statusCode, 404, 'the key picks the workspace');
  assert.equal((await v.get(`${other.custom_path}`)).statusCode, 200, 'their own key opens their own calendar');
  assert.equal(Number((await one('SELECT workspace_id FROM crm_calendars WHERE id=?', [other.id])).workspace_id), b.workspaceId);
  // several calendars on one page
  await a.must('calendars', { action: 'update-calendar', calendar_id: c2.id, slug: 'second-one' });
  const multi = await v.get(`/book/${key}?c=free-inspection,second-one,nope`, { accept: 'application/json' });
  assert.deepEqual(multi.json().calendars.map((x) => x.slug), ['free-inspection', 'second-one']);
  assert.equal((await v.get(`/book/${key}?c=nope`)).statusCode, 404);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, active: '0' });
  assert.equal((await v.get(c.custom_path)).statusCode, 404, 'paused');
});

// ---------------- GHL-064 look, D-A2-092 order, D-A2-034 zone, D-A2-089 seats, D-A2-023 look busy ----------------
test('the booking page: description is escaped, colour and button text apply, order and zone choices, seats and look-busy', async () => {
  const a = await tenant('w31-look@example.com');
  const c = await openCalendar(a, 'Look page', { description: '**Free** visit <script>alert(1)</script> [site](https://www.example.com)', widget_color: '#1a73e8', button_text: 'Reserve my spot', widget_order: 'form_first', layout: 'compact' });
  const v = visitor(); const day = nextWeekday();
  const html = (await v.get(`${c.path}?date=${day}`)).body;
  assert.ok(!html.includes('<script>alert(1)'), 'a pasted tag stays text');
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/); assert.match(html, /<strong>Free<\/strong>/); assert.match(html, /rel="noopener noreferrer nofollow"/);
  assert.match(html, /--bk-accent:#1a73e8/); assert.match(html, />Reserve my spot</); assert.match(html, /bk-compact/); assert.match(html, /bk-form-first/);
  assert.ok(html.indexOf('Your details') < html.indexOf('Pick a time'), 'form first puts the details before the day picker');
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, widget_order: 'date_first' });
  const html2 = (await v.get(`${c.path}?date=${day}`)).body;
  assert.ok(html2.indexOf('Pick a time') < html2.indexOf('Your details'), 'date first puts the picker first');
  // time zone: the visitor's zone changes the labels; the owner can switch the picker off
  assert.match((await v.get(`${c.path}?date=${day}&tz=America/Los_Angeles`)).body, /PST|PDT/);
  assert.match(html2, /name="tz"/);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, show_tz_picker: '0' });
  const fixed = (await v.get(`${c.path}?date=${day}&tz=America/Los_Angeles`)).body;
  assert.ok(!/name="tz"/.test(fixed) && !/PST|PDT/.test(fixed), 'a fixed business zone ignores the visitor choice');
  assert.equal((await v.get(`${c.path}?date=${day}&tz=Mars/Base`)).statusCode, 200, 'a bad zone is ignored, never an error');
  // look busy hides a steady share on the public list only
  const all = (await firstSlot(v, c.path, day)).length;
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, look_busy_pct: '50' });
  const some = await firstSlot(v, c.path, day);
  assert.ok(some.length < all && some.length >= 1, `${some.length} of ${all}`);
  assert.deepEqual((await firstSlot(v, c.path, day)).map((s) => s.start_at), some.map((s) => s.start_at), 'the same times every load');
  const hidden = (await firstSlot(v, c.path, day)); const real = await cal.availability(await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]), day);
  assert.equal(real.items.length, all, 'staff still see every open time');
  assert.equal(hidden.length, some.length);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, look_busy_pct: '95' })).statusCode, 400);
});
test('seats left can be hidden on class times, and class booking still counts them', async () => {
  const a = await tenant('w31-seats@example.com');
  const c = await openCalendar(a, 'Class', { calendar_type: 'class', capacity: '5' });
  const v = visitor(); const day = nextWeekday();
  assert.equal((await firstSlot(v, c.path, day))[0].seats_left, 5);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, show_seats: '0' });
  const items = await firstSlot(v, c.path, day);
  assert.equal(items[0].seats_left, undefined);
  assert.ok(!/seats left/.test((await v.get(`${c.path}?date=${day}`)).body));
  const r = await post(v, c.path, booking(items[0].start_at, { seats: 5 }));
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await post(v, c.path, booking(items[0].start_at))).statusCode, 409, 'full');
});

// ---------------- D-A2-084 durations, D-A2-085 places ----------------
test('several meeting lengths: the booker picks one, the times recompute, the booking takes that length, a length that is not offered is refused', async () => {
  const a = await tenant('w31-dur@example.com');
  const c = await openCalendar(a, 'Lengths', { durations: '30, 60, 90' });
  assert.deepEqual(c.durations_list, [30, 60, 90]);
  const v = visitor(); const day = nextWeekday();
  const json = (await v.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json();
  assert.deepEqual(json.durations, [30, 60, 90]);
  const thirty = json.slots.items; const sixty = await firstSlot(v, c.path, day, '&duration=60');
  assert.ok(sixty.length < thirty.length, 'longer visits leave fewer starts');
  assert.equal(Date.parse(sixty[0].end_at) - Date.parse(sixty[0].start_at), 3600000);
  assert.match((await v.get(`${c.path}?date=${day}&duration=60`)).body, /60 minutes/);
  assert.equal((await post(v, c.path, booking(sixty[0].start_at, { duration: 45 }))).statusCode, 400);
  const made = await post(v, c.path, booking(sixty[0].start_at, { duration: 60 }));
  assert.equal(made.statusCode, 200, made.body);
  const row = await one('SELECT start_ms, end_ms FROM crm_appointments LIMIT 1');
  assert.equal(Number(row.end_ms) - Number(row.start_ms), 3600000);
  // the same time is now taken for a 30-minute visit too
  assert.equal((await post(v, c.path, booking(sixty[0].start_at))).statusCode, 409);
  // rescheduling keeps the 60 minutes
  const t = new URL(made.json().manage_path, 'http://x').searchParams.get('t'); const id = made.json().id;
  const later = sixty.find((s) => s.start_at !== sixty[0].start_at && Date.parse(s.start_at) > Date.parse(sixty[0].start_at) + 7200000);
  const rs = await post(v, `${c.path}/manage/${id}`, { t, action: 'reschedule', start_at: later.start_at, expected_start_at: sixty[0].start_at });
  assert.equal(rs.statusCode, 200, rs.body);
  const moved = await one('SELECT start_ms, end_ms FROM crm_appointments WHERE id=?', [id]);
  assert.equal(Number(moved.end_ms) - Number(moved.start_ms), 3600000);
});
test('places to meet: the booker must pick one, a video link is shown only on the receipt, a wrong id is refused, the choice is stored', async () => {
  const a = await tenant('w31-loc@example.com');
  const c = await openCalendar(a, 'Where', { meeting_locations: 'phone: We call you\nin_person: 12 Main St, Richmond\ncustom: https://meet.example.com/room-9' });
  assert.equal(c.locations.length, 3);
  const v = visitor(); const day = nextWeekday();
  const json = (await v.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json();
  assert.deepEqual(json.locations.map((l) => l.id), ['l1', 'l2', 'l3']);
  assert.ok(!JSON.stringify(json).includes('meet.example.com'), 'the video link is not public before booking');
  const html = (await v.get(`${c.path}?date=${day}`)).body;
  assert.match(html, /12 Main St, Richmond/); assert.ok(!html.includes('meet.example.com'));
  const slots = json.slots.items;
  assert.equal((await post(v, c.path, booking(slots[0].start_at))).statusCode, 400, 'a place is required');
  assert.equal((await post(v, c.path, booking(slots[0].start_at, { location: 'l9' }))).statusCode, 400);
  const phone = await post(v, c.path, booking(slots[0].start_at, { location: 'l1' }));
  assert.equal(phone.statusCode, 200, phone.body);
  assert.equal(phone.json().location.type, 'phone');
  const link = await post(v, c.path, booking(slots[1].start_at, { location: 'l3' }));
  assert.equal(link.json().meeting_url, 'https://meet.example.com/room-9');
  const rows = await q('SELECT meeting_choice, meeting_url FROM crm_appointments ORDER BY id');
  assert.equal(JSON.parse(rows[0].meeting_choice).label, 'Phone call'); assert.equal(rows[1].meeting_url, 'https://meet.example.com/room-9');
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, meeting_locations: 'custom: http://meet.example.com' })).statusCode, 400, 'a video link must be https');
});

// ---------------- D-A2-086 consent, GHL-067 cut-off ----------------
test('consent: required when set, stored with its time and text, granted on the contact only for someone this booking created', async () => {
  const a = await tenant('w31-consent@example.com');
  const c = await openCalendar(a, 'Consent', { consent_text: 'I agree to be contacted about my visit.' });
  await a.must('contacts', { action: 'create', name: 'Existing Person', email: 'existing@rankhub-fixtures.com' });
  const v = visitor(); const day = nextWeekday(); const slots = await firstSlot(v, c.path, day);
  assert.match((await v.get(`${c.path}?date=${day}`)).body, /I agree to be contacted about my visit\./);
  const miss = await post(v, c.path, booking(slots[0].start_at));
  assert.equal(miss.statusCode, 400); assert.match(miss.json().error, /tick the box/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments')).n), 0);
  const before = Date.now();
  const yes = await post(v, c.path, booking(slots[0].start_at, { email: 'newbie@rankhub-fixtures.com', phone: '+15555550123', consent: '1' }));
  assert.equal(yes.statusCode, 200, yes.body);
  const rec = await one('SELECT * FROM crm_booking_consents');
  assert.equal(rec.consent_text, 'I agree to be contacted about my visit.');
  assert.ok(new Date(rec.given_at).getTime() >= before - 2000 && new Date(rec.given_at).getTime() <= Date.now() + 2000, 'a real timestamp');
  const appt = await one('SELECT consent_at FROM crm_appointments LIMIT 1'); assert.ok(appt.consent_at);
  const given = await q("SELECT channel, status FROM crm_consent WHERE workspace_id=? ORDER BY channel", [a.workspaceId]);
  assert.deepEqual(given.map((g) => [g.channel, g.status]), [['email', 'granted'], ['sms', 'granted']]);
  // an existing contact's own consent is never changed by someone typing their address
  const again = await post(v, c.path, booking(slots[1].start_at, { email: 'existing@rankhub-fixtures.com', consent: 'on' }));
  assert.equal(again.statusCode, 200);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_consent c JOIN crm_contacts k ON k.id=c.contact_id WHERE k.email='existing@rankhub-fixtures.com'")).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_booking_consents')).n), 2, 'but the tick itself is still recorded');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE action='consent.booking'")).n), 2);
  // the same booking sent twice (a double click) keeps one consent record
  const again2 = booking(slots[2].start_at, { email: 'twice@rankhub-fixtures.com', consent: '1' });
  assert.equal((await post(v, c.path, again2)).statusCode, 200); assert.equal((await post(v, c.path, again2)).statusCode, 200);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_booking_consents WHERE contact_id=(SELECT id FROM crm_contacts WHERE email='twice@rankhub-fixtures.com')")).n), 1);
});
test('cut-off: inside the window the public link can neither cancel nor reschedule, staff still can, outside it works', async () => {
  const a = await tenant('w31-cut@example.com');
  const c = await openCalendar(a, 'Cutoff', { change_cutoff_hours: '720' });
  const v = visitor(); const day = nextWeekday(); const slots = await firstSlot(v, c.path, day);
  const made = await post(v, c.path, booking(slots[2].start_at)); const id = made.json().id; const t = new URL(made.json().manage_path, 'http://x').searchParams.get('t');
  const cx = await post(v, `${c.path}/manage/${id}`, { t, action: 'cancel' });
  assert.equal(cx.statusCode, 409); assert.match(cx.json().error, /Changes close 720 hours/);
  const rs = await post(v, `${c.path}/manage/${id}`, { t, action: 'reschedule', start_at: slots[4].start_at, expected_start_at: slots[2].start_at });
  assert.equal(rs.statusCode, 409);
  const page = await v.get(`${c.path}/manage/${id}?t=${t}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Changes close 720 hours/); assert.ok(!/Cancel this appointment/.test(page.body));
  assert.equal((await a.must('calendars', { action: 'set-status', appointment_id: id, status: 'cancelled' })).status, 'cancelled', 'staff are not held by the cut-off');
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, change_cutoff_hours: '0' });
  const m2 = await post(v, c.path, booking(slots[3].start_at)); const t2 = new URL(m2.json().manage_path, 'http://x').searchParams.get('t');
  assert.equal((await post(v, `${c.path}/manage/${m2.json().id}`, { t: t2, action: 'cancel' })).json().status, 'cancelled');
});

// ---------------- D-A2-029 form on a booking ----------------
test('a form attached to a calendar is answered on the booking page and its submission hangs off the appointment', async () => {
  const a = await tenant('w31-form@example.com'); const b = await tenant('w31-form-b@example.com');
  const stage = await one('SELECT id FROM crm_stages WHERE workspace_id=? LIMIT 1', [a.workspaceId]).catch(() => null);
  const fields = JSON.stringify([{ key: 'roof_age', label: 'Roof age', type: 'select', required: true, options: ['0-10', '10-20', '20+'] }, { key: 'notes', label: 'Anything we should know', type: 'textarea', required: false, options: [] }]);
  const f = await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, active) VALUES (?,?,?,?,?,?,?,1)', ['f'.repeat(64), a.workspaceId, a.projectId, 'Roof intake', stage?.id ?? 0, fields, 'form']);
  const fb = await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, active) VALUES (?,?,?,?,?,?,?,1)', ['e'.repeat(64), b.workspaceId, b.projectId, 'Not mine', 0, '[]', 'form']);
  const c = await openCalendar(a, 'With form');
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: c.id, form_id: fb.insertId })).statusCode, 400, 'a form of another workspace is refused');
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, form_id: f.insertId });
  const v = visitor(); const day = nextWeekday();
  const json = (await v.get(`${c.path}?date=${day}`, { accept: 'application/json' })).json();
  assert.equal(json.form.title, 'Roof intake'); assert.deepEqual(json.form.fields.map((x) => x.key), ['roof_age', 'notes']);
  const html = (await v.get(`${c.path}?date=${day}`)).body; assert.match(html, /name="f_roof_age"/); assert.match(html, /Anything we should know/);
  const slots = json.slots.items;
  assert.equal((await post(v, c.path, booking(slots[0].start_at))).statusCode, 400, 'a required answer is missing');
  assert.equal((await post(v, c.path, booking(slots[0].start_at, { f_roof_age: '99+' }))).statusCode, 400, 'not one of the options');
  const made = await post(v, c.path, booking(slots[0].start_at, { f_roof_age: '10-20', f_notes: 'Dog in the yard' }));
  assert.equal(made.statusCode, 200, made.body);
  const appt = await one('SELECT form_submission_id FROM crm_appointments LIMIT 1');
  const sub = await one('SELECT form_id, answers FROM crm_submissions WHERE id=?', [appt.form_submission_id]);
  assert.equal(Number(sub.form_id), Number(f.insertId)); assert.deepEqual(typeof sub.answers === 'string' ? JSON.parse(sub.answers) : sub.answers, { roof_age: '10-20', notes: 'Dog in the yard' });
  const list = (await a.read('calendars', `&tab=list&from=${day}`)).extra.appointments;
  const withForm = list.find((x) => x.form_submission_id === Number(appt.form_submission_id));
  assert.deepEqual([withForm.form.title, withForm.form.answers.map((r) => [r.label, r.value])], ['Roof intake', [['Roof age', '10-20'], ['Anything we should know', 'Dog in the yard']]], 'the answers are shown on the appointment');
  assert.match((await a.b.get(`/crm/calendars?project=${a.projectId}&tab=list&from=${day}`)).body, /Form: Roof intake/);
});

// ---------------- D-A2-033 embed and frame policy ----------------
test('embed: only the listed websites may frame the page, never a wildcard; the loader is token-bound; the code is shown to the owner', async () => {
  const a = await tenant('w31-embed@example.com');
  const c = await openCalendar(a, 'Embeddable', { embed_origins: 'https://www.example.com\nhttps://shop.example.org', slug: 'embeddable' });
  const v = visitor(); const day = nextWeekday();
  const plain = await v.get(`${c.path}?date=${day}`);
  assert.match(plain.headers['content-security-policy'], /frame-ancestors 'self'$/); assert.equal(plain.headers['x-frame-options'], 'SAMEORIGIN');
  const emb = await v.get(`${c.path}?date=${day}&embed=1`);
  const csp = emb.headers['content-security-policy'];
  assert.match(csp, /frame-ancestors 'self' https:\/\/www\.example\.com https:\/\/shop\.example\.org$/); assert.ok(!csp.includes('*')); assert.equal(emb.headers['x-frame-options'], undefined);
  assert.ok(!emb.body.includes('Create account') && !/<footer class="pub-foot"/.test(emb.body), 'an embedded page carries no site header or footer');
  assert.match(emb.body, /name="embed" value="1"/);
  // nobody listed: ?embed=1 changes nothing
  const lone = await openCalendar(a, 'Not embeddable');
  assert.match((await v.get(`${lone.path}?embed=1`)).headers['content-security-policy'], /frame-ancestors 'self'$/);
  // the same rule on the readable address, the receipt and the error page
  assert.match((await v.get(`${c.custom_path}?embed=1`)).headers['content-security-policy'], /shop\.example\.org$/);
  const bk = await v.post(c.path, { ...booking((await firstSlot(v, c.path, day))[0].start_at), embed: '1' });
  assert.equal(bk.statusCode, 200); assert.match(bk.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/www\.example\.com/);
  // a browser form post from the frame carries no cookie of ours: an anonymous post still books (no session to ride on)
  const day2 = nextWeekday(5); const items = await firstSlot(v, c.path, day2);
  const anon = (payload, headers = {}) => app.inject({ method: 'POST', url: c.path, payload, headers: { accept: 'application/json', ...headers } });
  assert.equal((await anon(booking(items[0].start_at))).statusCode, 200, 'no cookie and no token: an anonymous post to the booking address is accepted');
  const signedIn = await anon(booking(items[1].start_at), { cookie: `rh_session=${session(a.userId, a.workspaceId)}` });
  assert.equal(signedIn.statusCode, 403, 'a signed-in post without the token is still refused');
  // the loader script
  const js = await v.get(`/b/${c.token}/embed.js`);
  assert.equal(js.statusCode, 200); assert.match(js.headers['content-type'], /javascript/); assert.ok(js.body.includes(`/b/${c.token}?embed=1`)); assert.ok(js.body.includes('sandbox'));
  assert.notEqual((await v.get('/b/short/embed.js')).statusCode, 200, 'only a token-shaped address serves the loader');
  // the owner sees the code
  const info = (await a.read('calendar-tools', `&tab=embed&calendar=${c.id}`)).extra.embed;
  assert.match(info.snippets.iframe, new RegExp(`/b/${c.token}\\?embed=1`)); assert.match(info.snippets.iframe, /sandbox="allow-forms allow-scripts allow-same-origin allow-popups"/); assert.equal(info.can_frame, true);
  assert.deepEqual(info.origins, ['https://www.example.com', 'https://shop.example.org']);
  assert.ok(!info.snippets.multi, 'one calendar with an address is not a list');
  const second = await openCalendar(a, 'Second', { slug: 'second-embed' });
  assert.match((await a.read('calendar-tools', `&tab=embed&calendar=${c.id}`)).extra.embed.snippets.multi, /c=embeddable,second-embed/);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: second.id, embed_origins: '*' })).statusCode, 400);
  assert.equal((await a.act('calendars', { action: 'update-calendar', calendar_id: second.id, embed_origins: 'http://www.example.com' })).statusCode, 400);
  // a list page may be framed only by sites every listed calendar allows
  await a.must('calendars', { action: 'update-calendar', calendar_id: second.id, embed_origins: 'https://www.example.com' });
  const key = c.custom_path.split('/')[2];
  const multi = await v.get(`/book/${key}?c=embeddable,second-embed&embed=1`);
  assert.match(multi.headers['content-security-policy'], /frame-ancestors 'self' https:\/\/www\.example\.com$/);
});
test('hostile text in names and answers never becomes markup on the page, the receipt or the manage page', async () => {
  const a = await tenant('w31-xss@rankhub-fixtures.com');
  const evil = '"><script>window.__x=1</script><img src=x onerror=alert(1)>'; const short = '"><script>window.__x=1</script>';
  const c = await openCalendar(a, evil, { description: evil, button_text: short, consent_text: evil, questions: `${evil}*`, meeting_locations: `in_person: ${evil}`, widget_color: '' });
  const v = visitor(); const day = nextWeekday();
  const page = (await v.get(`${c.path}?date=${day}`)).body;
  assert.ok(!page.includes('<script>window.__x') && !/<img src=x/.test(page));
  const slots = await firstSlot(v, c.path, day);
  const form = new URLSearchParams({ name: evil, email: 'xss@rankhub-fixtures.com', phone: '555', start_at: slots[0].start_at, request_key: randomUUID(), location: 'l1', consent: '1', q1: evil }).toString();
  const rcpt = await app.inject({ method: 'POST', url: c.path, payload: form, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(rcpt.statusCode, 200, rcpt.body);
  // views/public/booking.ejs prints the heading with <%= tr("You're booked") %>, so EJS escapes the apostrophe.
  assert.match(rcpt.body, /You(?:&#39;|')re booked/);
  assert.ok(!rcpt.body.includes('<script>window.__x') && !/<img src=x/.test(rcpt.body));
  const manage = rcpt.body.match(/href="([^"]*\/manage\/[^"]+)"/)[1].replace(/&amp;/g, '&');
  const mp = (await v.get(manage)).body; assert.ok(!mp.includes('<script>window.__x') && !/<img src=x/.test(mp));
});

// ---------------- D-A2-087 delete and restore, GHLD-14 duplicate ----------------
test('delete is a soft delete with a restore list; a deleted calendar leaves every list and its page; restore brings it back paused', async () => {
  const a = await tenant('w31-del@example.com'); const b = await tenant('w31-del-b@example.com'); const m = await addUser(a, 'member', 'w31-del-m@example.com');
  const c = await openCalendar(a, 'Doomed', { slug: 'doomed-calendar' });
  assert.equal((await a.act('calendars', { action: 'delete-calendar', calendar_id: c.id })).statusCode, 400, 'confirm is required');
  assert.equal((await m.act('calendars', { action: 'delete-calendar', calendar_id: c.id, confirm: '1' })).statusCode, 403);
  assert.equal((await b.act('calendars', { action: 'delete-calendar', calendar_id: c.id, confirm: '1' })).statusCode, 404, 'another workspace cannot delete it');
  await a.must('calendars', { action: 'delete-calendar', calendar_id: c.id, confirm: '1' });
  assert.ok((await one('SELECT deleted_at FROM crm_calendars WHERE id=?', [c.id])).deleted_at, 'the row is kept');
  assert.equal((await a.read('calendars')).extra.calendars.length, 0);
  const v = visitor();
  assert.equal((await v.get(c.path)).statusCode, 404); assert.equal((await v.get(c.custom_path)).statusCode, 404);
  assert.equal((await a.act('calendars', { action: 'book', calendar_id: c.id, contact_id: 1, date: nextWeekday(), time: '10:00' })).statusCode, 404, 'a deleted calendar takes no staff bookings either');
  const tools = (await a.read('calendar-tools', '&tab=deleted')).extra;
  assert.deepEqual(tools.deleted.map((x) => x.id), [c.id]);
  assert.equal((await m.act('calendar-tools', { action: 'restore-calendar', calendar_id: c.id })).statusCode, 403);
  assert.equal((await b.act('calendar-tools', { action: 'restore-calendar', calendar_id: c.id })).statusCode, 404);
  await a.must('calendar-tools', { action: 'restore-calendar', calendar_id: c.id });
  const back = (await a.read('calendars')).extra.calendars;
  assert.deepEqual(back.map((x) => [x.id, x.active]), [[c.id, false]], 'back in the list, paused');
  assert.equal((await v.get(c.path)).statusCode, 404, 'paused until switched on');
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, active: '1' });
  assert.equal((await v.get(c.custom_path)).statusCode, 200, 'the address survived');
  assert.deepEqual((await a.read('calendar-tools', '&tab=deleted')).extra.deleted, []);
});
test('duplicate: a copy with the settings, team, questions and messages, its own link, no address, paused; members and other workspaces cannot', async () => {
  const a = await tenant('w31-dup@example.com'); const b = await tenant('w31-dup-b@example.com'); const m = await addUser(a, 'member', 'w31-dup-m@example.com');
  const c = await openCalendar(a, 'Team visit', { calendar_type: 'round_robin', questions: 'Roof type*: shingle, metal', slug: 'team-visit', durations: '30,60', consent_text: 'OK to text me', widget_color: '#336699', change_cutoff_hours: '4' });
  await a.must('calendars', { action: 'add-member', calendar_id: c.id, user_id: m.userId });
  await a.must('calendar-tools', { action: 'seed-notices', calendar_id: c.id });
  assert.equal((await m.act('calendars', { action: 'duplicate-calendar', calendar_id: c.id })).statusCode, 403);
  assert.equal((await b.act('calendars', { action: 'duplicate-calendar', calendar_id: c.id })).statusCode, 404);
  const copy = await a.must('calendars', { action: 'duplicate-calendar', calendar_id: c.id });
  assert.equal(copy.name, 'Copy of Team visit'); assert.equal(copy.active, false); assert.notEqual(copy.token, c.token);
  const row = await cal.readCalendar(a.scope, copy.id);
  assert.equal(row.slug, null); assert.equal(row.active, false); assert.equal(row.calendar_type, 'round_robin'); assert.equal(row.questions[0].label, 'Roof type'); assert.deepEqual(row.durations_list, [30, 60]);
  assert.equal(row.consent_text, 'OK to text me'); assert.equal(row.widget_color, '#336699'); assert.equal(row.change_cutoff_hours, 4); assert.deepEqual(row.availability, c.availability);
  assert.deepEqual((await w31.listNotices(a.scope, copy.id)).map((n) => [n.kind, n.channel, n.enabled]), (await w31.listNotices(a.scope, c.id)).map((n) => [n.kind, n.channel, n.enabled]));
  assert.equal((await cal.listMembers(a.scope, copy.id)).length, 1);
  assert.notEqual((await one('SELECT booking_secret FROM crm_calendars WHERE id=?', [copy.id])).booking_secret, (await one('SELECT booking_secret FROM crm_calendars WHERE id=?', [c.id])).booking_secret);
  assert.equal((await visitor().get(copy.path)).statusCode, 404, 'paused until its owner switches it on');
});

// ---------------- GHL-066, D-A2-041 messages ----------------
test('messages: saved per calendar, off until switched on, queued on booking, reminders wait, every send goes through the gates and nothing is sent twice', async () => {
  const a = await tenant('w31-msg@example.com'); const m = await addUser(a, 'member', 'w31-msg-m@example.com'); const b = await tenant('w31-msg-b@example.com');
  const c = await openCalendar(a, 'Messages');
  assert.equal((await m.act('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'confirmation', channel: 'email', subject: 'x', body: 'y' })).statusCode, 403);
  assert.equal((await b.act('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'confirmation', channel: 'email', subject: 'x', body: 'y' })).statusCode, 404);
  assert.equal((await a.act('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'confirmation', channel: 'email', subject: '', body: 'y' })).statusCode, 400, 'an email needs a subject');
  assert.equal((await a.act('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'reminder', channel: 'sms', body: 'y', offset_minutes: 2 })).statusCode, 400);
  await a.must('calendar-tools', { action: 'seed-notices', calendar_id: c.id });
  const seeded = (await a.read('calendar-tools', `&tab=messages&calendar=${c.id}`)).extra.notices;
  assert.equal(seeded.length, 10); assert.ok(seeded.every((n) => !n.enabled), 'the starting set is all off');
  // with everything off a booking queues nothing
  const v = visitor(); const day = nextWeekday(); const slots = await firstSlot(v, c.path, day);
  await a.must('contacts', { action: 'create', name: 'Dana Fixture', email: 'dana-msg@rankhub-fixtures.com', phone: '+15555550101' });
  const first = await post(v, c.path, booking(slots[0].start_at, { email: 'dana-msg@rankhub-fixtures.com', phone: '+15555550101' }));
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_calendar_notice'")).n), 0);
  // switch on: email confirmation, text reminder 120 minutes before, a team alert on cancel
  const byKey = (k, ch) => seeded.find((n) => n.kind === k && n.channel === ch);
  await a.must('calendar-tools', { action: 'save-notice', calendar_id: c.id, notification_id: byKey('confirmation', 'email').id, kind: 'confirmation', channel: 'email', enabled: '1' });
  await a.must('calendar-tools', { action: 'save-notice', calendar_id: c.id, notification_id: byKey('reminder', 'sms').id, kind: 'reminder', channel: 'sms', enabled: '1', offset_minutes: 1440 });
  await a.must('calendar-tools', { action: 'save-notice', calendar_id: c.id, notification_id: byKey('cancel', 'inapp').id, kind: 'cancel', channel: 'inapp', enabled: '1' });
  const second = await post(v, c.path, booking(slots[1].start_at, { email: 'dana-msg@rankhub-fixtures.com', phone: '+15555550101' }));
  assert.equal(second.statusCode, 200, second.body);
  const jobs = await q("SELECT payload, run_after FROM jobs WHERE type='crm_calendar_notice' ORDER BY id");
  assert.equal(jobs.length, 2, 'a confirmation now and a reminder for later');
  const reminder = jobs.map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload)).find((p) => p.notificationId === byKey('reminder', 'sms').id);
  assert.ok(reminder && reminder.startMs === Date.parse(slots[1].start_at));
  const conf = jobs.map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload)).find((p) => p.notificationId === byKey('confirmation', 'email').id);
  // run the confirmation: a draft through the email gate, which stays closed here and says why; the second run does nothing
  const job = (p) => ({ workspace_id: a.workspaceId, payload: p });
  const out1 = await notify.sendNotice(job(conf));
  assert.match(out1, /^not sent: /); // no provider in the test box: blocked with the reason, never sent
  const msg = await one("SELECT channel, status, subject, body, source_type FROM crm_messages WHERE workspace_id=? AND channel='email' ORDER BY id DESC LIMIT 1", [a.workspaceId]);
  assert.equal(msg.source_type, 'calendar'); assert.match(msg.subject, /You are booked: Messages/); assert.match(msg.body, /Hi Dana/); assert.match(msg.body, new RegExp(`/b/${c.token}/manage/${second.json().id}\\?t=[a-f0-9]{64}`));
  assert.equal(await notify.sendNotice(job(conf)), 'already sent for this booking and time');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND channel='email'", [a.workspaceId])).n), 1);
  // a reminder for an appointment that has since moved is dropped
  await a.must('calendars', { action: 'reschedule', calendar_id: c.id, appointment_id: second.json().id, expected_start_at: slots[1].start_at, start_at: slots[5].start_at });
  assert.match(await notify.sendNotice(job(reminder)), /moved/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM jobs WHERE type='crm_calendar_notice'")).n), 3, 'the move queued a fresh reminder for the new time');
  // cancel: the team alert reaches the calendar owner in the notification centre
  const t = new URL(second.json().manage_path, 'http://x').searchParams.get('t');
  await post(v, `${c.path}/manage/${second.json().id}`, { t, action: 'cancel' });
  const cancelJob = (await q("SELECT payload FROM jobs WHERE type='crm_calendar_notice' ORDER BY id")).map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload)).find((p) => p.notificationId === byKey('cancel', 'inapp').id);
  assert.match(await notify.sendNotice(job(cancelJob)), /^alert to 1 person/);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM crm_notifications WHERE workspace_id=? AND user_id=?", [a.workspaceId, a.userId])).n) >= 1, true);
  // a cancelled booking gets no reminder, and a message that was switched off is skipped
  const cancelledReminder = (await q("SELECT payload FROM jobs WHERE type='crm_calendar_notice' ORDER BY id")).map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload)).filter((p) => p.notificationId === byKey('reminder', 'sms').id).pop();
  assert.match(await notify.sendNotice(job(cancelledReminder)), /cancelled/);
});
test('WhatsApp messages use the existing sender: an approved template is required, and with the server flag off the message stays a recorded draft', async () => {
  const a = await tenant('w31-wa@rankhub-fixtures.com');
  const c = await openCalendar(a, 'WhatsApp');
  assert.equal((await a.act('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'confirmation', channel: 'whatsapp', body: 'Booked {{when}}', wa_template: 'booking_ok:en_US', enabled: '1' })).statusCode, 400, 'the template is not approved');
  await q("INSERT INTO crm_whatsapp_templates (workspace_id, project_id, name, language, category, body, status) VALUES (?,?,?,?,?,?,'approved')", [a.workspaceId, a.projectId, 'booking_ok', 'en_US', 'utility', 'Booked']);
  const saved = await a.must('calendar-tools', { action: 'save-notice', calendar_id: c.id, kind: 'confirmation', channel: 'whatsapp', body: 'Booked {{when}}', wa_template: 'booking_ok:en_US', enabled: '1' });
  assert.equal(saved.wa_template, 'booking_ok:en_US');
  await a.must('contacts', { action: 'create', name: 'Wa Person', email: 'wa@rankhub-fixtures.com', phone: '+15555550102' });
  const v = visitor(); const slots = await firstSlot(v, c.path, nextWeekday());
  const made = await post(v, c.path, booking(slots[0].start_at, { email: 'wa@rankhub-fixtures.com', phone: '+15555550102' }));
  assert.equal(made.statusCode, 200, made.body);
  const p = (await q("SELECT payload FROM jobs WHERE type='crm_calendar_notice'")).map((j) => (typeof j.payload === 'string' ? JSON.parse(j.payload) : j.payload))[0];
  const res = await notify.sendNotice({ workspace_id: a.workspaceId, payload: p });
  assert.match(res, /^not sent: /, 'no recorded WhatsApp consent, no connected number, flag off: never sent');
  const m = await one("SELECT channel, status, wa_template, direction FROM crm_messages WHERE workspace_id=? AND channel='whatsapp'", [a.workspaceId]);
  assert.deepEqual([m.direction, m.wa_template], ['outbound', 'booking_ok:en_US']); assert.notEqual(m.status, 'sent');
});

// ---------------- D-A2-030 notes, F-223 activity ----------------
test('appointment notes: any member adds one on an appointment they can see, the author or an admin removes it, other workspaces see nothing; the calendar activity log filters to calendars', async () => {
  const a = await tenant('w31-note@example.com'); const m = await addUser(a, 'member', 'w31-note-m@example.com'); const b = await tenant('w31-note-b@example.com');
  const c = await openCalendar(a, 'Notes'); const other = await openCalendar(a, 'Other calendar');
  const v = visitor(); const day = nextWeekday(); const slots = await firstSlot(v, c.path, day);
  const made = await post(v, c.path, booking(slots[0].start_at)); const id = made.json().id;
  assert.equal((await a.act('calendars', { action: 'add-note', appointment_id: id, body: '' })).statusCode, 400);
  const n1 = await a.must('calendars', { action: 'add-note', appointment_id: id, body: 'Gate code is 1234' });
  const n2 = await m.must('calendars', { action: 'add-note', appointment_id: id, body: 'Customer prefers mornings' });
  const rows = (await a.read('calendars', `&tab=list&from=${day}`)).extra.appointments.find((x) => x.id === id);
  assert.deepEqual(rows.notes.map((n) => n.body), ['Gate code is 1234', 'Customer prefers mornings']);
  assert.equal((await m.act('calendars', { action: 'delete-note', note_id: n1.id })).statusCode, 403, 'a member cannot remove another person\'s note');
  assert.equal((await m.act('calendars', { action: 'delete-note', note_id: n2.id })).statusCode, 200, 'but can remove their own');
  assert.equal((await b.act('calendars', { action: 'add-note', appointment_id: id, body: 'x' })).statusCode, 404, 'another workspace');
  assert.equal((await b.act('calendars', { action: 'delete-note', note_id: n1.id })).statusCode, 404);
  assert.equal((await a.act('calendars', { action: 'delete-note', note_id: n1.id })).statusCode, 200, 'an admin removes any note');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointment_notes')).n), 0);
  // activity log
  await a.must('calendars', { action: 'update-calendar', calendar_id: other.id, name: 'Other renamed' });
  const mine = (await a.read('calendar-tools', `&tab=activity&calendar=${c.id}`)).extra.activity;
  assert.ok(mine.length > 0 && mine.every((x) => /^(calendar|appointment)\./.test(x.action)));
  assert.ok(mine.some((x) => x.action === 'appointment.booked') && mine.some((x) => x.action === 'appointment.note_added'));
  assert.ok(!mine.some((x) => x.detail === 'Other renamed'), 'the log is filtered to this calendar');
  const every = (await a.read('calendar-tools', `&tab=activity&calendar=${c.id}&filter=all`)).extra.activity;
  assert.ok(every.some((x) => x.detail === 'Other renamed'));
  assert.equal((await m.read('calendar-tools', '&tab=activity')).extra.activity, undefined, 'the log is for an owner or admin');
  assert.deepEqual((await b.read('calendar-tools', '&tab=activity')).extra.activity ?? [], []);
});

// ---------------- D-A2-035 troubleshooter ----------------
test('troubleshooter: explains why a calendar or a day cannot be booked, and answers for owners and admins only', async () => {
  const a = await tenant('w31-ts@example.com'); const m = await addUser(a, 'member', 'w31-ts-m@example.com');
  const c = await openCalendar(a, 'Troubled', { availability: JSON.stringify([{ day: 1, start: 540, end: 1020 }]), active: '0' });
  const day = nextWeekday(); const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  const text = (await a.read('calendar-tools', `&tab=troubleshoot&calendar=${c.id}&date=${day}`)).extra.trouble.findings.map((f) => f.text).join(' | ');
  assert.match(text, /paused/);
  if (dow !== 1) assert.match(text, /no opening hours on/);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, active: '1', availability: '[]' });
  assert.match((await a.read('calendar-tools', `&tab=troubleshoot&calendar=${c.id}`)).extra.trouble.findings.map((f) => f.text).join(' | '), /No opening hours are set/);
  await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, lead_minutes: 0 });
  const good = (await a.read('calendar-tools', `&tab=troubleshoot&calendar=${c.id}&date=${day}`)).extra.trouble.findings;
  assert.ok(good.some((f) => /open times? on/.test(f.text)) && !good.some((f) => f.level === 'problem'));
  const why = (await a.read('calendar-tools', `&tab=troubleshoot&calendar=${c.id}&date=${day}&time=03:00`)).extra.trouble.findings;
  assert.ok(why.some((f) => f.level === 'problem' && /opening hours/.test(f.text)));
  assert.equal((await m.read('calendar-tools', `&tab=troubleshoot&calendar=${c.id}`)).extra.trouble, undefined);
});

// ---------------- GHL-066/067 count open days (service level) ----------------
test('booking window counting only open days: a Friday-to-Monday stretch uses one day, not four', async () => {
  const a = await tenant('w31-open@example.com');
  const c = await openCalendar(a, 'Open days', { availability: JSON.stringify([1, 2, 3, 4, 5].map((day) => ({ day, start: 540, end: 1020 }))), max_advance_days: '5', count_open_days: '1' });
  const row = await one('SELECT * FROM crm_calendars WHERE id=?', [c.id]);
  const mine = (n) => cal.scheduleProblem(row, Date.parse(`${n}T15:00:00Z`));
  const last = (await import('../src/crm/calendar-w31-rules.js')).lastBookableDate({ availability: c.availability, tz: row.timezone, nowMs: Date.now(), days: 5, countOpenDays: true });
  const todayHere = (await import('../src/crm/calendar-rules.js')).zonedParts(Date.now(), row.timezone).date; // the calendar's own date: on a Saturday evening in New York it is already Sunday in UTC
  const calendarDays = new Date(Date.parse(`${todayHere}T12:00:00Z`) + 5 * 86400000).toISOString().slice(0, 10);
  assert.ok(last >= calendarDays, `${last} reaches at least ${calendarDays}`);
  assert.notEqual(mine(last)?.includes('ahead'), true, 'the last counted open day is inside the window');
  const beyond = new Date(Date.parse(`${last}T12:00:00Z`) + 3 * 86400000).toISOString().slice(0, 10);
  assert.match(mine(beyond) || '', /5 open days ahead/);
});

// ---------------- D-A2-101 / D-A2-030 workflow actions ----------------
test('workflow action Book Appointment: books the next open time once, even if the step runs twice; Create Appointment Note adds a note; both stay inside the project', async () => {
  const a = await tenant('w31-wf@rankhub-fixtures.com'); const b = await tenant('w31-wf-b@example.com');
  const c = await openCalendar(a, 'Workflow calendar');
  const contact = await a.must('contacts', { action: 'create', name: 'Wf Contact', email: 'wf@rankhub-fixtures.com' });
  const row = await one('SELECT * FROM crm_contacts WHERE workspace_id=?', [a.workspaceId]);
  const run = { id: 77, workspace_id: a.workspaceId, project_id: a.projectId };
  const step = { id: 'step_book', type: 'book_appointment', config: { calendar_id: c.id, after_days: 1, window: 'morning', title: 'Roof visit' } };
  const ok = (detail) => ({ outcome: 'ok', detail });
  const exec = (type, cfg, st = step, ctx = {}) => tx((db) => runExtra(type, { db, scope: { workspaceId: a.workspaceId, projectId: a.projectId }, run, step: st, cfg, c: row, dry: false, ok, merge: async (t) => t, next: 'n', trigger: ctx }));
  const first = await exec('book_appointment', step.config);
  assert.equal(first.outcome, 'ok', first.detail); assert.ok(first.ctx.appointment_id);
  const appt = await one('SELECT * FROM crm_appointments WHERE id=?', [first.ctx.appointment_id]);
  assert.equal(appt.title, 'Roof visit'); assert.equal(Number(appt.contact_id), row.id); assert.equal(appt.source, 'manual');
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(Number(appt.start_ms))));
  assert.ok(hour < 12, 'a morning time was asked for');
  assert.ok(cal.localDate(Number(appt.start_ms), 'America/New_York') > cal.localDate(Date.now(), 'America/New_York'), 'not today: the days asked to skip were skipped');
  const again = await exec('book_appointment', step.config);
  assert.match(again.detail, /Already booked/); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments')).n), 1);
  assert.equal((await exec('book_appointment', { calendar_id: 999999 })).outcome, 'skipped');
  const dry = await tx((db) => runExtra('book_appointment', { db, scope: { workspaceId: a.workspaceId, projectId: a.projectId }, run: { ...run, id: 78 }, step: { id: 'dry' }, cfg: { calendar_id: c.id }, c: row, dry: true, ok, merge: async (t) => t, next: 'n', trigger: {} }));
  assert.match(dry.detail, /Would book/); assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointments')).n), 1, 'a dry run books nothing');
  // another workspace's calendar id is not bookable from this run
  const theirs = await openCalendar(b, 'Theirs');
  assert.equal((await exec('book_appointment', { calendar_id: theirs.id }, { id: 'step_x' })).outcome, 'skipped');
  const note = await exec('create_appointment_note', { body: 'Called to confirm' }, { id: 'n1' }, { appointment_id: first.ctx.appointment_id });
  assert.equal(note.outcome, 'ok', note.detail);
  const n = await one('SELECT body, source, author_id FROM crm_appointment_notes'); assert.deepEqual([n.body, n.source, n.author_id], ['Called to confirm', 'workflow', null]);
  const byContact = await exec('create_appointment_note', { body: 'Second note' }, { id: 'n2' }, {});
  assert.equal(byContact.outcome, 'ok');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_appointment_notes')).n), 2);
  // publishing a workflow that books a calendar of another project is refused
  const { extraPublishProblems } = await import('../src/crm/workflow-steps.js');
  const problems = await tx((db) => extraPublishProblems(db, { workspaceId: a.workspaceId, projectId: a.projectId }, { steps: [{ type: 'book_appointment', config: { calendar_id: theirs.id } }] }));
  assert.match(problems[0] || '', /not in this project/);
  assert.equal(contact !== undefined, true);
});
