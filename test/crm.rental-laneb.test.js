// test/crm.rental-laneb.test.js: lane B for rentals, each behind its own flag read on every request. Needs MariaDB (fixture data only).
//   D-A2-029 CRM_RENTAL_FORMS       a CRM form on a listing is answered on /r/<token>; the answers hang off the stay
//   D-A2-098 CRM_RENTAL_ICS_IMPORT  another platform's .ics text becomes blocked nights; re-import moves, never deletes
//   D-A2-097 CRM_RENTAL_GRID_DRAG   free nights on the grid carry the markup for drag-to-book; the Rentals tab takes the picked nights
// Off, every one of them is exactly as before.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const rentals = await import('../src/crm/rentals.js');
const { config } = await import('../src/config.js');

const FLAGS = ['rentalForms', 'rentalIcsImport', 'rentalGridDrag', 'rentalGrid'];
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await app?.close(); await closePool(); });
beforeEach(async () => { for (const f of FLAGS) config.crm[f] = false; await resetTables(); });

const J = { accept: 'application/json' };
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (extra = '') => `/crm/calendar-setup?format=json&project=${projectId}${extra}`;
  const read = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, act, must, scope: { workspaceId, projectId, userId } };
}
const today = () => new Date().toISOString().slice(0, 10);
const day = (n) => addDays(today(), n);
const compact = (d) => d.replace(/-/g, '');
async function formFor(t, title = 'Arrival details') {
  const fields = JSON.stringify([{ key: 'arrival', label: 'Arrival time', type: 'select', required: true, options: ['Before 4pm', 'After 4pm'] }, { key: 'pets', label: 'Bringing a pet', type: 'checkbox', required: false, options: [] }]);
  return (await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, active) VALUES (?,?,?,?,?,?,?,1)', [randomUUID().replace(/-/g, '').repeat(2), t.workspaceId, t.projectId, title, 0, fields, 'form'])).insertId;
}
const listingOf = async (t, id) => (await rentals.listListings(t.scope)).find((x) => x.id === id);

test('forms off: the listing JSON has no form_id, a form_id sent is ignored, and the public page asks nothing extra', async () => {
  const a = await tenant('lb-forms-off@example.com');
  const formId = await formFor(a);
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100', form_id: String(formId) });
  const listing = await listingOf(a, l.id);
  assert.equal('form_id' in listing, false);
  assert.equal((await one('SELECT form_id FROM crm_rental_listings WHERE id=?', [l.id])).form_id, null);
  const v = createBrowser(app);
  const json = (await v.get(`/r/${listing.token}`, J)).json();
  assert.equal('form' in json, false);
  const made = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-off@example.com', start: day(10), end: day(12), request_key: randomUUID() }, J);
  assert.equal(made.statusCode, 200, made.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_submissions')).n), 0);
});

test('forms on: a listing carries a form of its own project; the guest answers it; the answers hang off the stay and show to staff', async () => {
  const a = await tenant('lb-forms@example.com'); const b = await tenant('lb-forms-b@example.com');
  config.crm.rentalForms = true;
  const formId = await formFor(a); const foreign = await formFor(b, 'Not mine');
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100' });
  assert.equal((await a.act({ action: 'save-listing', listing_id: l.id, form_id: String(foreign) })).statusCode, 400, 'a form of another workspace is refused');
  await a.must({ action: 'save-listing', listing_id: l.id, form_id: String(formId) });
  const listing = await listingOf(a, l.id);
  assert.equal(listing.form_id, formId);
  const v = createBrowser(app);
  const json = (await v.get(`/r/${listing.token}`, J)).json();
  assert.equal(json.form.title, 'Arrival details');
  const html = (await v.get(`/r/${listing.token}?start=${day(10)}&end=${day(12)}`)).body;
  assert.match(html, /name="f_arrival"/);
  const base = { name: 'Pat Fixture', email: 'pat-form@example.com', start: day(10), end: day(12) };
  assert.equal((await v.post(`/r/${listing.token}`, { ...base, request_key: randomUUID() }, J)).statusCode, 400, 'a required answer is missing');
  assert.equal((await v.post(`/r/${listing.token}`, { ...base, f_arrival: 'Midnight', request_key: randomUUID() }, J)).statusCode, 400, 'not one of the options');
  const made = await v.post(`/r/${listing.token}`, { ...base, f_arrival: 'After 4pm', f_pets: '1', request_key: randomUUID() }, J);
  assert.equal(made.statusCode, 200, made.body);
  const stay = await one('SELECT * FROM crm_rental_bookings WHERE listing_id=?', [l.id]);
  const sub = await one('SELECT * FROM crm_submissions WHERE id=?', [stay.form_submission_id]);
  assert.equal(Number(sub.form_id), formId); assert.equal(sub.workspace_id, a.workspaceId); assert.equal(Number(sub.contact_id), Number(stay.contact_id));
  assert.deepEqual(typeof sub.answers === 'string' ? JSON.parse(sub.answers) : sub.answers, { arrival: 'After 4pm', pets: true });
  const page = await a.read(`&tab=rentals&listing=${l.id}`);
  assert.deepEqual(page.extra.stays[0].form_answers, [{ label: 'Arrival time', value: 'After 4pm' }, { label: 'Bringing a pet', value: 'Yes' }]);
  assert.equal(page.extra.forms.length, 1, 'only this project\'s forms are offered');
  const staffHtml = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rentals&listing=${l.id}`)).body;
  assert.match(staffHtml, /Bringing a pet:<\/strong> Yes/);
});

test('ics import off: the action is unknown and no block is written', async () => {
  const a = await tenant('lb-ics-off@example.com');
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100' });
  const r = await a.act({ action: 'import-ics', listing_id: l.id, ics: 'BEGIN:VCALENDAR\nEND:VCALENDAR' });
  assert.equal(r.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_rental_blocks')).n), 0);
  const html = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rentals&listing=${l.id}`)).body;
  assert.ok(!html.includes('Import as blocked nights'));
});

test('ics import on: events become blocked nights; a re-import moves changed ones, skips stays and past events, and deletes nothing', async () => {
  const a = await tenant('lb-ics@example.com'); const other = await tenant('lb-ics-b@example.com');
  config.crm.rentalIcsImport = true;
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100' });
  const guest = await a.b.post(`/crm/contacts?format=json&project=${a.projectId}`, { action: 'create', name: 'Gil Guest', email: 'gil-ics@example.com' });
  await a.must({ action: 'book-stay', listing_id: l.id, contact_id: guest.json().result.id, start: day(20), end: day(22), request_key: randomUUID() });
  const ev = (uid, s, e, summary = 'Reserved') => ['BEGIN:VEVENT', `UID:${uid}`, `DTSTART;VALUE=DATE:${compact(s)}`, `DTEND;VALUE=DATE:${compact(e)}`, `SUMMARY:${summary}`, 'END:VEVENT'].join('\n');
  const file = (...evs) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...evs, 'END:VCALENDAR'].join('\n');
  const first = await a.must({ action: 'import-ics', listing_id: l.id, ics: file(ev('a1', day(5), day(8)), ev('a2', day(12), day(13)), ev('clash', day(21), day(23)), ev('old', day(-10), day(-8)), ev('gone', day(30), day(31))) });
  assert.equal(first.added, 3); assert.equal(first.past, 1);
  assert.deepEqual(first.conflicts.map((c) => c.start), [day(21)], 'an event over a booked stay is listed back, not imported');
  let blocks = await rentals.listBlocks(a.scope, l.id);
  assert.deepEqual(blocks.map((b) => [b.start_date, b.end_date, b.imported]), [[day(5), day(7), true], [day(12), day(12), true], [day(30), day(30), true]]);
  const v = createBrowser(app);
  const listing = await listingOf(a, l.id);
  const pub = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-ics@example.com', start: day(6), end: day(7), request_key: randomUUID() }, J);
  assert.equal(pub.statusCode, 409, 'an imported night cannot be booked');

  const second = await a.must({ action: 'import-ics', listing_id: l.id, ics: file(ev('a1', day(5), day(8)), ev('a2', day(14), day(16), 'Reserved (moved)')) });
  assert.deepEqual([second.added, second.updated, second.unchanged, second.not_in_file], [0, 1, 1, 1]);
  blocks = await rentals.listBlocks(a.scope, l.id);
  assert.deepEqual(blocks.map((b) => [b.start_date, b.end_date, b.reason]), [[day(5), day(7), 'Reserved'], [day(14), day(15), 'Reserved (moved)'], [day(30), day(30), 'Reserved']], 'the event no longer in the file stays blocked');
  const forever = await a.must({ action: 'import-ics', listing_id: l.id, ics: file(ev('forever', day(40), '2099-12-31'), ev('ok', day(50), day(52))) });
  assert.deepEqual([forever.added, forever.too_long], [1, 1], 'an open-ended event is skipped like a typed block over two years');
  assert.equal((await rentals.listBlocks(a.scope, l.id)).some((b) => b.end_date >= '2099-01-01'), false);
  assert.equal((await other.act({ action: 'import-ics', listing_id: l.id, ics: file(ev('x', day(40), day(41))) })).statusCode, 404, 'another workspace cannot import into this listing');
  assert.equal((await a.act({ action: 'import-ics', listing_id: l.id, ics: 'not a calendar' })).statusCode, 400);
});

test('grid drag off: the grid markup is as before; on: free nights carry their day, and the Rentals tab fills Book a stay with the picked nights', async () => {
  const a = await tenant('lb-grid@example.com');
  config.crm.rentalGrid = true;
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100' });
  await a.must({ action: 'add-rental-block', listing_id: l.id, start_date: day(1), end_date: day(1), reason: 'Repair' });
  let html = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rental-grid`)).body;
  assert.ok(!html.includes('data-day='));
  assert.ok(!html.includes('crm-rental-laneb.js'));
  html = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rentals&listing=${l.id}&start=${day(3)}&end=${day(5)}`)).body;
  assert.ok(!html.includes('Nights picked on the rental grid'));
  config.crm.rentalGridDrag = true;
  html = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rental-grid`)).body;
  assert.match(html, new RegExp(`data-listing="${l.id}"`));
  assert.match(html, new RegExp(`data-day="${day(0)}"`));
  assert.ok(!html.includes(`data-day="${day(1)}"`), 'a blocked night takes no press');
  assert.match(html, /crm-rental-laneb\.js/);
  const tab = await a.read(`&tab=rentals&listing=${l.id}&start=${day(3)}&end=${day(5)}`);
  assert.deepEqual(tab.extra.prefill, { start: day(3), end: day(5) });
  assert.equal((await a.read(`&tab=rentals&listing=${l.id}&start=${day(5)}&end=${day(3)}`)).extra.prefill, undefined, 'a reversed range is ignored');
  html = (await a.b.get(`/crm/calendar-setup?project=${a.projectId}&tab=rentals&listing=${l.id}&start=${day(3)}&end=${day(5)}`)).body;
  assert.match(html, /id="book-stay" open/);
  assert.match(html, new RegExp(`name="start" required value="${day(3)}"`));
});

test('forms on: consent, rating, multiselect, radio and address questions can be answered on the public page and booked', async () => {
  const a = await tenant('lb-forms-types@example.com');
  config.crm.rentalForms = true;
  const fields = JSON.stringify([
    { key: 'agree', label: 'I agree to the house rules', type: 'consent', required: true },
    { key: 'stars', label: 'Rate our listing page', type: 'rating', required: true, max: 5 },
    { key: 'extras', label: 'Extras', type: 'multiselect', required: true, options: ['Firewood', 'Late checkout', 'Crib'] },
    { key: 'where', label: 'Where from', type: 'radio', required: true, options: ['Kentucky', 'Elsewhere'] },
    { key: 'home', label: 'Home address', type: 'address', required: true },
  ]);
  const formId = (await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, active) VALUES (?,?,?,?,?,?,?,1)', [randomUUID().replace(/-/g, '').repeat(2), a.workspaceId, a.projectId, 'Guest details', 0, fields, 'form'])).insertId;
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100', form_id: String(formId) });
  const listing = await listingOf(a, l.id);
  const v = createBrowser(app);
  const page = (await v.get(`/r/${listing.token}?start=${day(10)}&end=${day(12)}`)).body;
  assert.match(page, /type="checkbox" name="f_agree"/, 'consent is a checkbox');
  assert.match(page, /type="number" name="f_stars" min="1" max="5"/, 'rating is a number');
  assert.equal((page.match(/type="checkbox" name="f_extras"/g) || []).length, 3, 'multiselect is a checkbox group');
  assert.match(page, /type="radio" name="f_where" value="Kentucky"/);
  assert.match(page, /name="f_home_street"[\s\S]*name="f_home_city"[\s\S]*name="f_home_zip"/, 'address has its own parts');
  assert.doesNotMatch(page, /type="text" name="f_(agree|stars|extras|home)"/);
  const json = await v.post(`/r/${listing.token}`, { name: 'Pat Fixture', email: 'pat-types@example.com', start: day(10), end: day(12), request_key: randomUUID(), f_agree: 'on', f_stars: '4', f_extras: ['Firewood', 'Crib'], f_where: 'Kentucky', f_home_street: '1 Test Ln', f_home_city: 'Richmond', f_home_state: 'KY', f_home_zip: '40475' }, J);
  assert.equal(json.statusCode, 200, json.body);
  const sub = await one('SELECT answers FROM crm_submissions WHERE workspace_id=? AND form_id=?', [a.workspaceId, formId]);
  const ans = typeof sub.answers === 'string' ? JSON.parse(sub.answers) : sub.answers;
  assert.deepEqual([ans.agree, ans.stars, ans.extras, ans.where, ans.home], [true, 4, ['Firewood', 'Crib'], 'Kentucky', { street: '1 Test Ln', city: 'Richmond', state: 'KY', zip: '40475' }]);
  const missing = await v.post(`/r/${listing.token}`, { name: 'Pat Two', email: 'pat-types2@example.com', start: day(14), end: day(15), request_key: randomUUID(), f_stars: '4', f_extras: ['Crib'], f_where: 'Kentucky', f_home_street: '1 Test Ln', f_home_city: 'Richmond', f_home_zip: '40475' }, J);
  assert.equal(missing.statusCode, 400); assert.match(missing.body, /house rules is required/, 'an unticked required consent is refused by the form\'s own rule');
});

test('forms on: time, datetime and timezone questions render inputs that post exactly what the validators want, and book', async () => {
  const a = await tenant('lb-forms-time@example.com');
  config.crm.rentalForms = true;
  const fields = JSON.stringify([
    { key: 'eta', label: 'Expected arrival time', type: 'time', required: true },
    { key: 'pickup', label: 'Airport pickup', type: 'datetime', required: true },
    { key: 'zone', label: 'Your time zone', type: 'timezone', required: true },
  ]);
  const formId = (await q('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, active) VALUES (?,?,?,?,?,?,?,1)', [randomUUID().replace(/-/g, '').repeat(2), a.workspaceId, a.projectId, 'Arrival', 0, fields, 'form'])).insertId;
  const l = await a.must({ action: 'save-listing', name: 'Cabin', nightly: '100', form_id: String(formId) });
  const listing = await listingOf(a, l.id);
  const v = createBrowser(app);
  const page = (await v.get(`/r/${listing.token}?start=${day(10)}&end=${day(12)}`)).body;
  assert.match(page, /type="time" name="f_eta"/, 'time is a time input');
  assert.match(page, /type="datetime-local" name="f_pickup"/, 'datetime is a datetime-local input');
  assert.match(page, /<select name="f_zone" required>[\s\S]*<option >America\/New_York<\/option>/, 'timezone is a select of zones');
  assert.doesNotMatch(page, /type="text" name="f_(eta|pickup|zone)"/);
  const done = await v.post(`/r/${listing.token}`, { name: 'Pat Time', email: 'pat-time@example.com', start: day(10), end: day(12), request_key: randomUUID(), f_eta: '15:00', f_pickup: '2026-12-01T10:00', f_zone: 'America/New_York' }, J);
  assert.equal(done.statusCode, 200, done.body);
});
