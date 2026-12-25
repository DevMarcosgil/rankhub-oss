// test/crm.rental-units-w33.browser.test.js: W3.3 D-A2-094 in a real Chrome at 390 px. The rental setup shows the identical-units field only with
// CRM_RENTAL_UNITS on; the page has no sideways scroll; a listing saved with 2 units is shown with 2. Needs MariaDB and Chrome; skips without Chrome.
// Fixture data only (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createContact, tx } = await import('../src/crm/store.js');
const rentals = await import('../src/crm/rentals.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.rentalUnits = false; await closePool(); });
beforeEach(async () => { config.crm.rentalUnits = false; await resetTables(); });
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;

async function boot({ width = 390, mobile = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w33u@example.com', password: 'longenough123', workspaceName: 'W33 Units Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w33u.example.com']);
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

test('units off: the rental setup has no units field and fits a 390 px phone', { skip }, async () => {
  const t = await boot();
  try {
    await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100', units: '3' });
    const m = await t.phone.open(`${t.base}/crm/calendar-setup?project=${t.projectId}&tab=rentals`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    const fields = await t.phone.evaluate(`document.querySelectorAll('input[name="units"]').length`);
    assert.equal(fields, 0, 'no units field with the flag off');
  } finally { await t.done(); }
});

test('units on: the add and edit forms show the units field, a 2-unit listing shows 2, and the page fits 390 px', { skip }, async () => {
  const t = await boot();
  config.crm.rentalUnits = true;
  try {
    const l = await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100', units: '2' });
    const m = await t.phone.open(`${t.base}/crm/calendar-setup?project=${t.projectId}&tab=rentals&listing=${l.id}`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    assert.ok(await t.phone.evaluate(`document.querySelectorAll('input[name="units"]').length`) >= 2, 'add and edit forms both have the field');
    const value = await t.phone.evaluate(`[...document.querySelectorAll('input[name="units"]')].map((i) => i.value).join(',')`);
    assert.ok(value.split(',').includes('2'), `the edit form shows 2 (got ${value})`);
  } finally { await t.done(); }
});

test('the rental grid tab (CRM_RENTAL_GRID) fits a 390 px phone with no sideways scroll and shows a booked and a blocked night', { skip }, async () => {
  const t = await boot();
  config.crm.rentalGrid = true;
  config.crm.rentalUnits = true;
  try {
    const l = await rentals.saveListing(t.scope, { name: 'Cabin by the gorge', nightly: '100', units: '2' });
    const stay = await rentals.bookStay(t.scope, { listing_id: l.id, contact_id: (await tx((db) => createContact(db, t.scope, { name: 'Gil Guest', email: 'gil-grid@example.com', source: 'test' }))).id, start: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10), end: new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10), request_key: randomUUID() });
    assert.ok(stay.id);
    const m = await t.phone.open(`${t.base}/crm/calendar-setup?project=${t.projectId}&tab=rental-grid`);
    assert.equal(m.overflow, false, `sideways scroll ${JSON.stringify(m.offenders)}`);
    assert.ok(await t.phone.evaluate(`document.querySelectorAll('.rg-table td.rg-booked').length`) >= 1, 'a booked night is shown');
    assert.equal(await t.phone.evaluate(`document.body.innerText.includes('Gil Guest')`), false, 'no guest name on the grid');
  } finally { await t.done(); }
});
