// test/crm.event-checkin-w87.flagoff.test.js - GHL parity W8.7 D-A5-104 with CRM_EVENT_CHECKIN off (the default): no check-in route
// is registered, the event page has no check-in column or button, the event read has no checked_in fields, and the REST surface
// lists no check-in row. Events themselves stay on (CRM_EVENTS=1), so this shows only what the flag adds. Needs MariaDB.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.events = true;
config.crm.eventCheckin = false;
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { EVENT_SPEC } = await import('../src/api/event-spec.js');
const { EVENT_MCP_TOOLS } = await import('../src/api/event-spec.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.events = true; config.crm.eventCheckin = false; app = await buildApp({ logger: false }); });
after(async () => { config.crm.events = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

test('flag off: the REST spec has no check-in row and the MCP list has no event write', async () => {
  assert.ok(!EVENT_SPEC.some(([key, , url]) => key === 'checkin' || url.includes('check-in')), 'no check-in route in the spec');
  assert.ok(!EVENT_MCP_TOOLS.some((t) => /check/.test(t.name)));
});

test('flag off: the check-in route answers as an unknown route, and the page shows no check-in control', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'flagoff@example.com', password: 'longenough123', workspaceName: 'Flag off' });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'flagoff.example'])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const ev = await q("INSERT INTO crm_events (workspace_id, project_id, title, slug, token_hash, token_hint, starts_at, time_zone, status) VALUES (?,?,?,?,?,?,?,?, 'published')",
    [workspaceId, p1, 'Open house', 'oh-flag-off', randomBytes(32).toString('hex'), 'abcdef', '2030-05-04 18:30:00', 'America/New_York']);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [workspaceId, p1, 'Ana Example', 'ana@example.com']);
  const r = await q('INSERT INTO crm_event_registrations (workspace_id, project_id, event_id, contact_id, attendees) VALUES (?,?,?,?,1)', [workspaceId, p1, ev.insertId, c.insertId]);
  const post = await b.post(`/api/v1/events/check-in?project=${p1}`, { event_id: ev.insertId, registration_id: r.insertId }, { accept: 'application/json' });
  assert.equal(post.statusCode, 404, post.body);
  const page = await b.get(`/crm/events?project=${p1}&event=${ev.insertId}`);
  assert.equal(page.statusCode, 200);
  assert.ok(!page.body.includes('action=check-in'), 'no check-in button');
  assert.ok(!page.body.includes('Check-in</th>'), 'no check-in column');
  assert.ok(!page.body.includes('checked in'), 'no count');
  const row = await one('SELECT checked_in_at FROM crm_event_registrations WHERE id = ?', [r.insertId]);
  assert.equal(row.checked_in_at, null, 'nothing was written');
});
