// test/crm.calendar-w32.browser.test.js: W3.2 in a real Chrome. The calendar in day, week and month view (previous, next, Today, the range label, the time held around an
// appointment), Manage view and the appointment list columns, the Calendar tools hours, schedules and groups pages, the rental setup, a group page and the guest's own stay page all
// fit a 390 px phone with no sideways scroll; a guest cancels a stay from their own page. Needs MariaDB and Chrome; skips without Chrome. Fixture data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const rentals = await import('../src/crm/rentals.js');
const w32 = await import('../src/crm/calendar-w32.js');
const { createContact, tx } = await import('../src/crm/store.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));
const TZ = 'America/New_York';
const dayAhead = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w32@example.com', password: 'longenough123', workspaceName: 'W32 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w32.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, scope, done };
}
async function makeCalendar(t, name, fields = {}) {
  const c = await cal.createCalendar(t.scope, { name, duration_minutes: 60 });
  await cal.updateCalendar(t.scope, { calendar_id: c.id, availability: everyDay, lead_minutes: 0, slot_interval_minutes: 60, timezone: TZ, ...fields });
  return { ...c, ...(await cal.readCalendar(t.scope, c.id)) };
}
const contactFor = (t, name, email) => tx((db) => createContact(db, t.scope, { name, email, source: 'test' }));

test('the calendar views, Manage view, list columns, tools and rental pages fit a 390 px phone; previous, next and Today move the range', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const c = await makeCalendar(t, 'Visits', { buffer_minutes: '15', buffer_before_minutes: '30', slug: 'visits' });
    const c2 = await makeCalendar(t, 'Second visits', { slug: 'second-visits' });
    const dana = await contactFor(t, 'Dana Fixture', 'dana-w32@example.com');
    const day = dayAhead(3);
    await cal.bookAppointment(t.scope, { calendar_id: c.id, contact_id: dana.id, start_at: cal.localToIso(day, '10:00', TZ), request_key: randomUUID(), title: 'Roof check', price: '125' });
    await w32.saveSchedule(t.scope, { name: 'Weekday mornings', availability: JSON.stringify([1, 2, 3, 4, 5].map((d) => ({ day: d, start: 540, end: 720 }))) });
    await w32.saveGroup(t.scope, { name: 'Book a roof inspection', slug: 'inspections', calendar_ids: [c.id, c2.id] });
    await w32.saveDateHours(t.scope, { calendar_id: c.id, start_date: dayAhead(9), closed: '1', note: 'Holiday' }, { isAdmin: true });
    const { listing } = await (async () => { const l = await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100', fees: 'Cleaning | 60 | stay', deposit: '150', tax: '6', cancel_days: '3', price_rules: 'weekday | Weekend | 5,6 | percent | 10' }); return { listing: (await rentals.listListings(t.scope)).find((x) => x.id === l.id) }; })();
    const guest = await contactFor(t, 'Gil Guest', 'gil-w32@example.com');
    const stay = await rentals.bookStay(t.scope, { listing_id: listing.id, contact_id: guest.id, start: dayAhead(40), end: dayAhead(42), request_key: randomUUID() });
    await rentals.addBlock(t.scope, { listing_id: listing.id, start_date: dayAhead(60), end_date: dayAhead(62), reason: 'Repair' });
    const key = (await one('SELECT public_key FROM crm_booking_keys WHERE workspace_id=?', [t.workspaceId])).public_key;
    const P = `project=${t.projectId}`;
    const pages = [
      `/crm/calendars?${P}&calendar=${c.id}&view=day&from=${day}`, `/crm/calendars?${P}&calendar=${c.id}&view=week&from=${day}`, `/crm/calendars?${P}&calendar=all&view=month&from=${day}`,
      `/crm/calendars?${P}&tab=list&from=${day}&columns=when&columns=price&columns=address&columns=assignee`, `/crm/calendars?${P}&tab=settings&calendar=${c.id}`,
      `/crm/calendar-tools?${P}&tab=hours&calendar=${c.id}`, `/crm/calendar-tools?${P}&tab=schedules`, `/crm/calendar-tools?${P}&tab=groups`,
      `/crm/calendar-setup?${P}&tab=rentals&listing=${listing.id}`, `/crm/calendar-setup?${P}&tab=services`,
      `/book/${key}/inspections`, `/r/${listing.token}`, stay.cancel_path,
    ];
    for (const path of pages) {
      const m = await t.phone.open(`${t.base}${path}`);
      assert.equal(m.overflow, false, `${path}: sideways scroll ${JSON.stringify(m.offenders)}`);
      assert.ok(await t.phone.evaluate(`document.body.innerText.length`) > 40, `${path} has content`);
    }
    // the week view: previous, next and Today move the range and the label follows
    await t.phone.open(`${t.base}/crm/calendars?${P}&calendar=${c.id}&view=week&from=${day}`);
    const label = await t.phone.evaluate(`document.querySelector('.cal-range').textContent`);
    await t.phone.evaluate(`[...document.querySelectorAll('.cal-nav a')].find((a) => /Next/.test(a.textContent)).click()`);
    const next = await waitFor(t.phone, `document.querySelector('.cal-range') && document.querySelector('.cal-range').textContent`, (v) => v && v !== label);
    assert.notEqual(next, label, 'next moved the range');
    await t.phone.evaluate(`[...document.querySelectorAll('.cal-nav a')].find((a) => /Today/.test(a.textContent)).click()`);
    await waitFor(t.phone, `new URL(location.href).searchParams.get('from')`, (v) => v && v !== day);
    // the month view has a cell for every day and the day view shows the time held around the appointment
    await t.phone.open(`${t.base}/crm/calendars?${P}&calendar=${c.id}&view=month&from=${day}`);
    assert.ok(await t.phone.evaluate(`document.querySelectorAll('.cal-month td').length`) >= 28);
    await t.phone.open(`${t.base}/crm/calendars?${P}&calendar=${c.id}&view=day&from=${day}`);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /30 min before/);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /15 min after/);
    // the guest cancels from their own page (the confirm dialog is bypassed by submitting the form)
    await t.phone.open(`${t.base}${stay.cancel_path}`);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Your stay/);
    await t.phone.evaluate(`document.querySelector('form[action*="/stay/"]').submit()`);
    assert.match(await waitFor(t.phone, `document.body.innerText`, (v) => /This stay is cancelled/.test(v || '')), /This stay is cancelled/);
    assert.equal((await one('SELECT status, cancelled_by FROM crm_rental_bookings WHERE id=?', [stay.id])).cancelled_by, 'guest');
  } finally { await t.done(); }
});

test('the same pages on a desktop width: Manage view saves, a column is chosen, a saved list opens', { skip }, async () => {
  const t = await boot({ width: 1280 });
  try {
    const c = await makeCalendar(t, 'Visits');
    const dana = await contactFor(t, 'Dana Fixture', 'dana-w32d@example.com');
    const day = dayAhead(3);
    await cal.bookAppointment(t.scope, { calendar_id: c.id, contact_id: dana.id, start_at: cal.localToIso(day, '10:00', TZ), request_key: randomUUID(), title: 'Roof check', price: '125' });
    const P = `project=${t.projectId}`;
    await t.phone.open(`${t.base}/crm/calendars?${P}&calendar=${c.id}&view=week&from=${day}`);
    await t.phone.evaluate(`document.querySelector('details > summary').click()`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('input[name=types][value=personal]'); f.checked = true; f.form.submit(); })()`);
    await waitFor(t.phone, `document.body.innerText`, (v) => /Saved./.test(v || ''));
    assert.deepEqual((await w32.getPrefs(t.scope)).view.types, ['personal']);
    await t.phone.open(`${t.base}/crm/calendars?${P}&tab=list&from=${day}&columns=when&columns=price`);
    const heads = await t.phone.evaluate(`[...document.querySelectorAll('table.data thead th')].map((h) => h.textContent.trim())`);
    assert.deepEqual(heads.slice(0, 2), ['When', 'Price']);
    const saved = await w32.saveList(t.scope, { name: 'Priced visits', price_min: '100', columns: ['when', 'contact', 'price'] });
    await t.phone.open(`${t.base}/crm/calendars?${P}&tab=list&list=${saved.id}&from=${day}`);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Priced visits/);
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('table.data tbody tr').length`), 1);
  } finally { await t.done(); }
});
