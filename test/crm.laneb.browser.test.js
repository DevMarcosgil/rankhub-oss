// test/crm.laneb.browser.test.js: GHL parity lane B in a real Chrome. Needs MariaDB and Chrome; skips without Chrome. Fixture data only.
//   D-A2-097 drag across free nights on the rental grid opens Book a stay with those nights (CRM_RENTAL_GRID + CRM_RENTAL_GRID_DRAG)
//   D-A2-135 / D-A2-048 the Requests page and the public request page fit a 390 px phone (CRM_FIELD_REQUESTS + CRM_FIELD_REQUEST_PAGE)
//   D-A2-136 the Job Schedule tab with visit columns fits a 390 px phone (CRM_FIELD_VISITS)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.fieldRequests = true; config.crm.fieldRequestPage = true; // the menu entry and the public route are built at start
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const rentals = await import('../src/crm/rentals.js');
const reqs = await import('../src/field/requests.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const DRAG = ['rentalGrid', 'rentalGridDrag', 'fieldVisits'];
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of [...DRAG, 'fieldRequests', 'fieldRequestPage']) config.crm[f] = false; await closePool(); });
beforeEach(async () => { for (const f of DRAG) config.crm[f] = false; await resetTables(); });
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const day = (n) => addDays(new Date().toISOString().slice(0, 10), n);

async function boot({ width = 390, mobile = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'lb-browser@example.com', password: 'longenough123', workspaceName: 'Lane B Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'lb-browser.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, scope, done };
}

test('rental grid: pressing on a free night and dragging two nights along the row opens Book a stay with those nights', { skip }, async () => {
  const t = await boot({ width: 1280, mobile: false });
  config.crm.rentalGrid = true; config.crm.rentalGridDrag = true;
  try {
    const l = await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100' });
    await rentals.addBlock(t.scope, { listing_id: l.id, start_date: day(5), end_date: day(5), reason: 'Repair' });
    await t.phone.open(`${t.base}/crm/calendar-setup?project=${t.projectId}&tab=rental-grid&from=${day(0)}&days=7`);
    const fire = (type, d) => t.phone.evaluate(`(() => { const td = document.querySelector('td[data-day="${d}"]'); td.dispatchEvent(new PointerEvent('${type}', { bubbles: true, pointerId: 1 })); return true; })()`);
    await fire('pointerdown', day(2));
    await fire('pointerover', day(6)); // past the blocked night: the pick stops at the last free night before it
    assert.deepEqual(await t.phone.evaluate(`[...document.querySelectorAll('td.rg-pick')].map((c) => c.dataset.day)`), [day(2), day(3), day(4)]);
    await fire('pointerover', day(3));
    await t.phone.evaluate(`document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1 }))`);
    await sleep(1500);
    const href = await t.phone.evaluate('location.href');
    const u = new URL(href);
    assert.equal(u.searchParams.get('tab'), 'rentals');
    assert.equal(u.searchParams.get('start'), day(2));
    assert.equal(u.searchParams.get('end'), day(4), 'two nights: check-out the day after the last night');
    assert.equal(await t.phone.evaluate(`document.getElementById('book-stay').open`), true);
    assert.equal(await t.phone.evaluate(`document.querySelector('#book-stay input[name="start"]').value`), day(2));
  } finally { await t.done(); }
});

// Real touch input (CDP Input.dispatchTouchEvent), not synthetic page events: a touch is captured by the cell it started on, so the pick
// follows the finger's position; a swipe scrolls the grid and picks nothing; a hold then a drag picks the nights; a tap picks one.
test('rental grid on a phone: hold and drag picks several nights, a quick tap picks one, a swipe picks nothing', { skip }, async () => {
  const t = await boot({ width: 1280, mobile: true });
  config.crm.rentalGrid = true; config.crm.rentalGridDrag = true;
  try {
    await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100' });
    const url = `${t.base}/crm/calendar-setup?project=${t.projectId}&tab=rental-grid&from=${day(0)}&days=7`;
    const center = (d) => t.phone.evaluate(`(() => { const r = document.querySelector('td[data-day="${d}"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    const touch = (type, pt) => t.phone.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: pt.x, y: pt.y, id: 1 }] });
    await t.phone.open(url);
    let a = await center(day(2)); let b = await center(day(4));
    await touch('touchStart', a); await sleep(600); // held: a drag starts
    await touch('touchMove', { x: (a.x + b.x) / 2, y: a.y }); await touch('touchMove', b);
    assert.deepEqual(await t.phone.evaluate(`[...document.querySelectorAll('td.rg-pick')].map((c) => c.dataset.day)`), [day(2), day(3), day(4)]);
    await touch('touchEnd', b); await sleep(1500);
    let u = new URL(await t.phone.evaluate('location.href'));
    assert.equal(u.searchParams.get('start'), day(2)); assert.equal(u.searchParams.get('end'), day(5), 'three nights picked by the finger');

    await t.phone.open(url);
    a = await center(day(1)); b = await center(day(5));
    await touch('touchStart', a); await touch('touchMove', { x: a.x + 30, y: a.y }); await touch('touchMove', b); await touch('touchEnd', b); await sleep(800); // a quick swipe: a scroll
    assert.equal(new URL(await t.phone.evaluate('location.href')).searchParams.get('start'), null, 'a swipe does not leave the page');
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('td.rg-pick').length`), 0);

    await t.phone.open(url);
    a = await center(day(3));
    await touch('touchStart', a); await touch('touchEnd', a); await sleep(1500);
    u = new URL(await t.phone.evaluate('location.href'));
    assert.equal(u.searchParams.get('start'), day(3)); assert.equal(u.searchParams.get('end'), day(4), 'a tap picks one night');
  } finally { await t.done(); }
});

test('requests: the Requests page and the public request page fit a 390 px phone with no sideways scroll', { skip }, async () => {
  const t = await boot();
  try {
    const saved = await reqs.saveSettings(t.scope, { page_on: '1', heading: 'Book a roof inspection', services: 'Roof inspection\nGutter repair' });
    await reqs.createRequest(t.scope, { name: 'Ann Tester', phone: '859-555-0100', address: '1 Test Ln, Richmond, KY', service: 'Roof inspection', details: 'Leak by the chimney after the last storm, water stain on the bedroom ceiling' });
    let m = await t.phone.open(`${t.base}/field/requests?project=${t.projectId}`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('[data-request]').length`), 1);
    m = await t.phone.open(`${t.base}${saved.path}`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    assert.equal(await t.phone.evaluate(`document.querySelector('select[name="service"]').options.length`), 3);
  } finally { await t.done(); }
});

test('visits: the Job Schedule tab with the arrival window and visit status columns fits a 390 px phone', { skip }, async () => {
  const t = await boot();
  config.crm.fieldVisits = true;
  try {
    const week = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((d) => ({ day: d, start: 360, end: 1200 })));
    const calId = (await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, lead_minutes, owner_user_id, booking_secret) VALUES (?,?,?,?,?,?,?,?,?)',
      [t.scope.workspaceId, t.projectId, crypto.randomBytes(16).toString('hex'), 'Crew calendar', 'America/New_York', week, 0, t.scope.userId, crypto.randomBytes(32).toString('hex')])).insertId;
    const { createJobTx } = await import('../src/field/store.js');
    const job = await createJobTx(t.scope, { customer_name: 'Ann Tester', address: '1 Test Ln' });
    const sched = await import('../src/field/schedule.js');
    await sched.scheduleJob(t.scope, { job_id: job.id, calendar_id: calId, date: day(5), time: '08:00', duration_minutes: '240', request_key: crypto.randomUUID() });
    const m = await t.phone.open(`${t.base}/field/job?project=${t.projectId}&job=${job.id}&tab=schedule`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('select[aria-label="Visit status"]').length`), 1);
  } finally { await t.done(); }
});
