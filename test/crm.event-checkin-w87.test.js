// test/crm.event-checkin-w87.test.js - GHL parity W8.7 D-A5-104: manual check-in of an event sign-up (flag CRM_EVENT_CHECKIN with
// CRM_EVENTS). Covered: an owner checks a person in and undoes it; a repeat check-in changes nothing; the event page and the REST route
// show the mark; a viewer, a non-admin login and an owner's write-scope API key are refused; another workspace and another project of
// the same workspace cannot check in a registration of this event; a registration of another event is refused; the check-in is not an
// MCP tool. Needs MariaDB. Names and emails are fixtures. The flag-off behaviour is in crm.event-checkin-w87.flagoff.test.js.
import { test, before, after, beforeEach } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.events = true;
config.crm.eventCheckin = true;
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { EVENT_MCP_TOOLS } = await import('../src/api/event-spec.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.events = true; config.crm.eventCheckin = true; app = await buildApp({ logger: false }); });
after(async () => { config.crm.eventCheckin = false; config.crm.events = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `ci${seq}@example.com`, password: 'longenough123', workspaceName: `Checkin ${seq}` });
  const p1 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand one', `cione${seq}.example`])).insertId);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand two', `citwo${seq}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, p1, p2, b };
}
async function loginWithRole(t, role) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${seq}@example.com`, role, hashPassword('longenough123'), role]);
  return createBrowser(app, { cookie: `rh_session=${session(Number(r.insertId), t.workspaceId)}` });
}
const api = (p, path = '') => `/api/v1/events${path}?project=${p}`;
// An event with one sign-up, made by direct insert (a fixture). Names are fake.
async function eventWithSignup(t, { project = t.p1, name = 'Ana Example', email = 'ana@example.com' } = {}) {
  seq += 1;
  const ev = await q("INSERT INTO crm_events (workspace_id, project_id, title, slug, token_hash, token_hint, starts_at, time_zone, status) VALUES (?,?,?,?,?,?,?,?, 'published')",
    [t.workspaceId, project, 'Open house', `oh-${seq}`, randomBytes(32).toString('hex'), 'abcdef', '2030-05-04 18:30:00', 'America/New_York']);
  const c = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, project, name, email]);
  const r = await q('INSERT INTO crm_event_registrations (workspace_id, project_id, event_id, contact_id, attendees) VALUES (?,?,?,?,1)', [t.workspaceId, project, ev.insertId, c.insertId]);
  return { eventId: Number(ev.insertId), regId: Number(r.insertId) };
}
const regRow = (id) => one('SELECT checked_in_at, checked_in_by FROM crm_event_registrations WHERE id = ?', [id]);
const checkin = (b, p, eventId, regId, extra = {}) => b.post(api(p, '/check-in'), { event_id: eventId, registration_id: regId, ...extra }, { accept: 'application/json' });

test('an owner checks a sign-up in, a repeat changes nothing, and undo clears the mark', async () => {
  const t = await tenant();
  const { eventId, regId } = await eventWithSignup(t);
  const first = await checkin(t.b, t.p1, eventId, regId);
  assert.equal(first.statusCode, 200, first.body);
  const row = await regRow(regId);
  assert.ok(row.checked_in_at, 'checked in');
  assert.equal(Number(row.checked_in_by), t.userId, 'the audit field names the owner');
  const stamp = String(row.checked_in_at);
  const again = await checkin(t.b, t.p1, eventId, regId);
  assert.equal(again.statusCode, 200);
  assert.equal(String((await regRow(regId)).checked_in_at), stamp, 'a repeat check-in keeps the first time');
  const undo = await checkin(t.b, t.p1, eventId, regId, { undo: true });
  assert.equal(undo.statusCode, 200, undo.body);
  assert.equal((await regRow(regId)).checked_in_at, null, 'undo clears it');
  const detail = (await t.b.get(api(t.p1, `/${eventId}`))).json();
  assert.equal(detail.signups.checked_in, 0);
});

test('the event page shows a check-in button, the mark after check-in, and the count', async () => {
  const t = await tenant();
  const { eventId, regId } = await eventWithSignup(t);
  const before0 = await t.b.get(`/crm/events?project=${t.p1}&event=${eventId}`);
  assert.equal(before0.statusCode, 200);
  assert.ok(before0.body.includes('action=check-in'), 'the button is there for an owner');
  await checkin(t.b, t.p1, eventId, regId);
  const after0 = await t.b.get(`/crm/events?project=${t.p1}&event=${eventId}`);
  assert.ok(after0.body.includes('Checked in'), 'the mark shows');
  assert.ok(after0.body.includes('1 checked in'), 'the count shows');
});

test('a viewer, a non-admin login and a write-scope API key cannot check anyone in', async () => {
  const t = await tenant();
  const { eventId, regId } = await eventWithSignup(t);
  const viewer = await loginWithRole(t, 'viewer');
  const member = await loginWithRole(t, 'member');
  for (const b of [viewer, member]) {
    const r = await checkin(b, t.p1, eventId, regId);
    assert.equal(r.statusCode, 403, r.body);
  }
  assert.equal((await regRow(regId)).checked_in_at, null, 'nothing changed');
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'writer', scopes: ['write'] });
  const viaKey = await app.inject({ method: 'POST', url: api(t.p1, '/check-in'), payload: { event_id: eventId, registration_id: regId }, headers: { authorization: `Bearer ${key.raw}` } });
  assert.equal(viaKey.statusCode, 403, viaKey.body);
  assert.equal((await regRow(regId)).checked_in_at, null, 'a key cannot write');
});

test('another workspace, and another project of the same workspace, cannot check in this event', async () => {
  const t = await tenant();
  const other = await tenant();
  const { eventId, regId } = await eventWithSignup(t);
  const foreign = await checkin(other.b, other.p1, eventId, regId);
  assert.equal(foreign.statusCode, 404, foreign.body);
  const sameWs = await checkin(t.b, t.p2, eventId, regId);
  assert.equal(sameWs.statusCode, 404, sameWs.body);
  assert.equal((await regRow(regId)).checked_in_at, null, 'nothing changed by either');
});

test('a registration of another event is refused, and a missing event is refused', async () => {
  const t = await tenant();
  const a = await eventWithSignup(t, { email: 'one@example.com' });
  const b = await eventWithSignup(t, { email: 'two@example.com' });
  const mismatch = await checkin(t.b, t.p1, a.eventId, b.regId);
  assert.equal(mismatch.statusCode, 404, mismatch.body);
  const missing = await checkin(t.b, t.p1, 999999, a.regId);
  assert.equal(missing.statusCode, 404, missing.body);
});

test('the check-in is not an MCP tool: the MCP list holds no event write', async () => {
  assert.ok(!EVENT_MCP_TOOLS.some((t) => /check/.test(t.name)), 'no check-in tool');
  assert.ok(EVENT_MCP_TOOLS.every((t) => t._method === 'GET'), 'event MCP tools are reads only');
});
