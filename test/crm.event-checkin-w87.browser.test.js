// test/crm.event-checkin-w87.browser.test.js - GHL parity W8.7 D-A5-104 in a real Chrome: an owner opens an event's sign-ups, clicks
// Check in, the page shows the mark and the count, Undo clears it, and the page does not scroll sideways at 390 px. Needs MariaDB and
// Chrome (CHROME env or the usual install); skips without Chrome. Names and emails are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.events = true;
config.crm.eventCheckin = true;
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.eventCheckin = false; config.crm.events = false; await closePool(); });
beforeEach(resetTables);

const CLICK = (action) => `(() => { const f = document.querySelector('form[action*="action=${action}"] button'); if (!f) return false; f.click(); return true; })()`;
const STATE = `(() => ({ checkedIn: [...document.querySelectorAll('.chip')].some((c) => c.textContent.trim() === 'Checked in'),
  count: (document.querySelector('p.note') || {}).textContent || '', sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth }))()`;

test('Chrome: an owner checks a sign-up in and undoes it, with no sideways scroll at 390 px', { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'checkin-browser@example.com', password: 'longenough123', workspaceName: 'Checkin browser' });
  const p = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'checkin-browser.example'])).insertId);
  const ev = await q("INSERT INTO crm_events (workspace_id, project_id, title, slug, token_hash, token_hint, starts_at, time_zone, status) VALUES (?,?,?,?,?,?,?,?, 'published')",
    [workspaceId, p, 'Open house', 'open-house-browser', randomBytes(32).toString('hex'), 'abcdef', '2030-05-04 18:30:00', 'America/New_York']);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [workspaceId, p, 'Ana Example', 'ana@example.com']);
  const r = await q('INSERT INTO crm_event_registrations (workspace_id, project_id, event_id, contact_id, attendees) VALUES (?,?,?,?,1)', [workspaceId, p, ev.insertId, c.insertId]);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width: 390, height: 844, mobile: true, scale: 2 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: p });
    const url = `${base}/crm/events?project=${p}&event=${ev.insertId}`;
    await phone.open(url);
    let s = await phone.evaluate(STATE);
    assert.equal(s.sideways, false, 'no sideways scroll at 390 px');
    assert.equal(s.checkedIn, false, 'not checked in yet');
    assert.equal(await phone.evaluate(CLICK('check-in')), true, 'the Check in button is there');
    await new Promise((res) => setTimeout(res, 1500));
    await phone.open(url);
    s = await phone.evaluate(STATE);
    assert.equal(s.checkedIn, true, 'the mark shows after reload');
    assert.match(s.count, /1 checked in/);
    assert.equal(s.sideways, false, 'no sideways scroll after check-in');
    assert.equal(await phone.evaluate(CLICK('undo-check-in')), true, 'Undo is there');
    await new Promise((res) => setTimeout(res, 1500));
    await phone.open(url);
    s = await phone.evaluate(STATE);
    assert.equal(s.checkedIn, false, 'undo clears the mark');
    const row = await q('SELECT checked_in_at FROM crm_event_registrations WHERE id = ?', [r.insertId]);
    assert.equal(row[0].checked_in_at, null);
  } finally { config.appUrl = was; await phone.close(); await app.close(); }
});
