// test/crm.calendar-w33.browser.test.js: W3.3 in a real Chrome. The connected-calendars table (primary and conflict toggles), the Payments box of an appointment and the public
// booking page with its coupon box fit a 390 px phone with no sideways scroll, and the box shows the balance by seat. Needs MariaDB and Chrome; skips without Chrome. Fixture data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const cal = await import('../src/crm/calendar.js');
const { createContact, tx } = await import('../src/crm/store.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 0, end: 1440 })));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w33@example.com', password: 'longenough123', workspaceName: 'W33 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w33.example.com']);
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

test('connections, the Payments box and the coupon box fit a 390 px phone; the box shows the balance by seat', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const c = await cal.createCalendar(t.scope, { name: 'Inspections', timezone: 'UTC', availability: everyDay, duration_minutes: 30, lead_minutes: 0, calendar_type: 'class', capacity: 4 });
    const row = await cal.readCalendar(t.scope, c.id);
    await q("INSERT INTO crm_booking_pay_rules (workspace_id, project_id, calendar_id, mode, price_seat_cents, deposit_cents) VALUES (?,?,?,'deposit_fixed',4000,1000)", [t.workspaceId, t.projectId, c.id]);
    for (const provider of ['icloud', 'outlook']) {
      await q("INSERT INTO crm_calendar_connections (workspace_id, project_id, user_id, provider, account_label, secret, calendar_ref, status, write_back, check_conflicts) VALUES (?,?,?,?,?,'{}','Home','active',?,1)", [t.workspaceId, t.projectId, t.userId, provider, `${provider}@example.com`, provider === 'icloud' ? 1 : 0]);
    }
    const dana = await tx((db) => createContact(db, t.scope, { name: 'Dana Fixture', email: 'dana-w33@example.com', source: 'test' }));
    const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const appt = await cal.bookAppointment(t.scope, { calendar_id: c.id, contact_id: dana.id, start_at: `${day}T10:00:00.000Z`, request_key: randomUUID(), seats: 2 });
    await q("INSERT INTO crm_booking_payments (workspace_id, project_id, appointment_id, calendar_id, seats, amount_cents, list_total_cents, status, expires_at) VALUES (?,?,?,?,2,1000,8000,'paid',DATE_ADD(NOW(), INTERVAL 1 DAY))", [t.workspaceId, t.projectId, appt.id, c.id]);
    const P = `project=${t.projectId}`;
    const bookingPath = `/b/${row.token}?date=${day}`;
    const pages = [`/crm/calendar-setup?${P}&tab=connections`, `/crm/calendars?${P}&calendar=${c.id}&view=week&from=${day}`, `/crm/calendars?${P}&tab=list&calendar=${c.id}&from=${day}&to=${day}`, bookingPath, `/crm/payments?${P}&tab=online`];
    for (const path of pages) {
      const m = await t.phone.open(`${t.base}${path}`);
      assert.equal(m.overflow, false, `${path}: sideways scroll ${JSON.stringify(m.offenders)}`);
      assert.ok(await t.phone.evaluate(`document.body.innerText.length`) > 40, `${path} has content`);
    }
    await t.phone.open(`${t.base}/crm/calendar-setup?${P}&tab=connections`);
    const text = await t.phone.evaluate(`document.body.innerText`);
    assert.match(text, /Primary: add our bookings/); assert.match(text, /Blocks my slots/);
    await t.phone.open(`${t.base}/crm/calendars?${P}&tab=list&calendar=${c.id}&from=${day}&to=${day}`);
    const box = await t.phone.evaluate(`(() => { const d = [...document.querySelectorAll('details.appt-notes')].find(x => x.querySelector('summary')?.textContent.startsWith('Payments (')); if (d) d.open = true; return d ? d.innerText : ''; })()`);
    assert.match(box, /\$70\.00 left/); assert.match(box, /Seat 1/); assert.match(box, /Seat 2/); assert.match(box, /\$40\.00/);
    await t.phone.open(`${t.base}${bookingPath}`);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('input[name="coupon"]')`), true, 'the coupon box shows because this calendar charges');
  } finally { await t.done(); }
});
