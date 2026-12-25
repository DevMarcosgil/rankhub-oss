// GHL parity W8.4 GHL-730 (member portal): a member cancels their own upcoming confirmed appointment. Against a real database.
// Behind CRM_MEMBERS_APPT_CANCEL (config.crm.membersApptCancel, default off) and the portal's appointments switch. Covers: flag off (no
// button, the POST answers as missing, the page and JSON stay as before), the happy path, a past or already cancelled booking, another
// member's booking, another project of the same workspace, another workspace, and the appointments switch off.
// Every name and address below is invented (example.com).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');

let app;
const W84_WAS = config.crm.membersPortalW84;
const CANCEL_WAS = config.crm.membersApptCancel;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.membersPortalW84 = W84_WAS; config.crm.membersApptCancel = CANCEL_WAS; await app?.close(); await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); config.crm.membersPortalW84 = true; config.crm.membersApptCancel = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must };
}
const visitor = () => createBrowser(app);
const P = (token, path = '') => `/share/member/${token}${path}`;
const J = (path) => `${path}${path.includes('?') ? '&' : '?'}format=json`;

// A published course, an offer that grants it, and a member with a live link. Returns the member and token.
async function portalMember(a, { email = 'pat@example.com', name = 'Pat Example' } = {}) {
  const course = await a.must({ action: 'save-course', title: 'Roof care basics' });
  const cat = await a.must({ action: 'save-category', course_id: course.id, title: 'Start here' });
  await a.must({ action: 'save-lesson', course_id: course.id, category_id: cat.id, title: 'Welcome', kind: 'text', body: 'Hello.' });
  await a.must({ action: 'set-course-status', course_id: course.id, status: 'published' });
  const offer = await a.must({ action: 'save-offer', title: 'Roof care offer', course_ids: [String(course.id)] });
  const m = await a.must({ action: 'add-member', name, email });
  const link = await a.must({ action: 'make-link', member_id: m.id });
  await a.must({ action: 'grant-offer', member_id: m.id, offer_id: offer.id });
  const contact = await one('SELECT contact_id FROM mem_members WHERE id=?', [m.id]);
  return { member: m, token: link.token, contactId: Number(contact.contact_id) };
}
// A confirmed appointment on a contact, straight in SQL (the staff booking code is not under test here).
async function appointmentFor(t, contactId, { startMs, status = 'confirmed', projectId = t.projectId, workspaceId = t.workspaceId } = {}) {
  let cal = await one('SELECT id FROM crm_calendars WHERE workspace_id=? AND project_id=? LIMIT 1', [workspaceId, projectId]);
  if (!cal) {
    const r = await q('INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,?,?,?)',
      [workspaceId, projectId, `tk${seq += 1}`.padEnd(32, 'x').slice(0, 32), 'Estimates', 'America/New_York', '{}', 'k'.repeat(64)]);
    cal = { id: r.insertId };
  }
  const s = startMs ?? Date.now() + 86400000;
  const r = await q(`INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, status, source, request_key, payload_hash, manage_hash)
    VALUES (?,?,?,?,?,?,?,?,?,?,'manual',?,?,?)`, [workspaceId, projectId, cal.id, contactId, 'Roof walk', s, s + 3600000, s, s + 3600000, status,
    `rk-${seq += 1}-${Math.random().toString(36).slice(2, 10)}`.padEnd(36, '0').slice(0, 36), 'h'.repeat(64), 'm'.repeat(64)]);
  return Number(r.insertId);
}
// The portal's appointments switch is off by default; these tests turn it on (the W8.4 switch, flag on).
const appointmentsOn = (t) => t.must({ action: 'save-portal-areas', app_appointments: true });
const statusOf = async (id) => (await one('SELECT status FROM crm_appointments WHERE id=?', [id])).status;

test('flag off: no cancel button, the POST answers as missing and changes nothing; the page and JSON keep the W8.4 shape', async () => {
  config.crm.membersApptCancel = false;
  const t = await tenant('owner-off@example.com');
  const pm = await portalMember(t);
  await appointmentsOn(t);
  const id = await appointmentFor(t, pm.contactId);
  const page = await visitor().get(P(pm.token, '/appointments'));
  assert.equal(page.statusCode, 200, page.body);
  assert.doesNotMatch(page.body, /Cancel this appointment/);
  assert.doesNotMatch(page.body, /\/cancel"/);
  const json = await visitor().get(J(P(pm.token, '/appointments')));
  assert.deepEqual(Object.keys(json.json()), ['appointments']);
  const r = await visitor().post(J(P(pm.token, `/appointments/${id}/cancel`)), {});
  assert.equal(r.statusCode, 404, r.body);
  assert.equal(await statusOf(id), 'confirmed');
});

test('flag on: the member sees the cancel button for their own upcoming booking and cancels it once', async () => {
  const t = await tenant('owner-on@example.com');
  const pm = await portalMember(t);
  await appointmentsOn(t);
  const id = await appointmentFor(t, pm.contactId);
  const page = await visitor().get(P(pm.token, '/appointments'));
  assert.match(page.body, new RegExp(`action="/share/member/${pm.token}/appointments/${id}/cancel"`));
  const r = await visitor().post(J(P(pm.token, `/appointments/${id}/cancel`)), {});
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { id, cancelled: true });
  assert.equal(await statusOf(id), 'cancelled');
  const again = await visitor().post(J(P(pm.token, `/appointments/${id}/cancel`)), {});
  assert.equal(again.statusCode, 404, 'a cancelled booking is no longer offered');
  const after = await visitor().get(P(pm.token, '/appointments'));
  assert.doesNotMatch(after.body, /Roof walk/, 'the cancelled booking is no longer listed');
  const act = await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='appointment.cancelled' AND entity_id=?", [t.workspaceId, t.projectId, id]);
  assert.equal(Number(act.n), 1, 'the cancel is in the activity log');
});

test('a past booking, another member\'s booking and a booking in another project cannot be cancelled by this member', async () => {
  const t = await tenant('owner-scope@example.com');
  const pm = await portalMember(t);
  const other = await portalMember(t, { email: 'lee@example.com', name: 'Lee Example' });
  await appointmentsOn(t);
  const past = await appointmentFor(t, pm.contactId, { startMs: Date.now() - 86400000 });
  const theirs = await appointmentFor(t, other.contactId);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', 'second.example']);
  const elsewhere = await appointmentFor(t, pm.contactId, { projectId: p2.insertId });
  for (const id of [past, theirs, elsewhere]) {
    const r = await visitor().post(J(P(pm.token, `/appointments/${id}/cancel`)), {});
    assert.equal(r.statusCode, 404, `appointment ${id}: ${r.body}`);
  }
  assert.equal(await statusOf(past), 'confirmed');
  assert.equal(await statusOf(theirs), 'confirmed');
  assert.equal(await statusOf(elsewhere), 'confirmed');
});

test('tenants: a member of another workspace cannot cancel this booking', async () => {
  const t = await tenant('owner-a@example.com');
  const pm = await portalMember(t);
  const id = await appointmentFor(t, pm.contactId);
  const u = await tenant('owner-b@example.com');
  const pmB = await portalMember(u, { email: 'sam@example.com', name: 'Sam Example' });
  await appointmentsOn(u);
  const r = await visitor().post(J(P(pmB.token, `/appointments/${id}/cancel`)), {});
  assert.equal(r.statusCode, 404, r.body);
  assert.equal(await statusOf(id), 'confirmed');
});

test('the appointments switch off: the POST answers as missing even with the cancel switch on', async () => {
  const t = await tenant('owner-switch@example.com');
  const pm = await portalMember(t);
  await appointmentsOn(t);
  const id = await appointmentFor(t, pm.contactId);
  await t.must({ action: 'save-portal-areas', app_appointments: false });
  const r = await visitor().post(J(P(pm.token, `/appointments/${id}/cancel`)), {});
  assert.equal(r.statusCode, 404, r.body);
  assert.equal(await statusOf(id), 'confirmed');
});
