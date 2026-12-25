// GHL parity W5.5 (D-A4-087): a counted QR code for one calendar's booking page, behind CRM_QR_BOOKING (default off).
// Covered: flag off answers as before (the typed address is used, no calendar code); flag on makes the address from the
// calendar itself; a calendar of another workspace or another project of the same workspace is refused; the code is counted.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.qrBooking = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.qrBooking = false; await resetTables(); });

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const post = (tool, payload) => b.post(`/crm/${tool}?format=json&project=${projectId}`, { ...payload });
  const must = async (tool, payload) => { const r = await post(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, post, must, b };
}

test('flag off: a booking kind is not a kind; the typed address is used and no calendar is read', async () => {
  const a = await tenant('owner-q1@example.com');
  const cal = await a.must('calendars', { action: 'create-calendar', name: 'Roof check', duration_minutes: 30 });
  const r = await a.must('qr-codes', { action: 'save-qr', name: 'Booking card', kind: 'booking', calendar_id: cal.id, target_url: 'https://acmeroofing.example/' });
  assert.equal(r.kind, 'url');
  assert.equal(r.target_url, 'https://acmeroofing.example/');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_trigger_links WHERE workspace_id=?', [a.workspaceId]))[0].n, 0);
});

test('flag on: the code points at the calendar booking page, counted through a trigger link', async () => {
  config.crm.qrBooking = true;
  const a = await tenant('owner-q2@example.com');
  const cal = await a.must('calendars', { action: 'create-calendar', name: 'Roof check', duration_minutes: 30 });
  const r = await a.must('qr-codes', { action: 'save-qr', name: 'Booking card', kind: 'booking', calendar_id: cal.id });
  const row = await one('SELECT link_id, kind FROM crm_qr_codes WHERE id=? AND workspace_id=? AND project_id=?', [r.id, a.workspaceId, a.projectId]);
  assert.ok(row.link_id, 'a counted code');
  assert.equal(row.kind, 'url');
  const link = await one('SELECT target_url FROM crm_trigger_links WHERE id=? AND workspace_id=? AND project_id=?', [row.link_id, a.workspaceId, a.projectId]);
  assert.match(link.target_url, /\/(b\/[A-Za-z0-9_-]+|book\/[A-Za-z0-9_-]+\/[a-z0-9-]+)$/, 'the booking page address of this calendar');
  assert.equal(r.calendar_id, cal.id);
});

test('flag on: a calendar of another workspace, or of another project of the same workspace, is refused', async () => {
  config.crm.qrBooking = true;
  const a = await tenant('owner-q3@example.com');
  const other = await tenant('owner-q4@example.com');
  const foreign = await other.must('calendars', { action: 'create-calendar', name: 'Their calendar', duration_minutes: 30 });
  await a.post('qr-codes', { action: 'save-qr', name: 'Foreign', kind: 'booking', calendar_id: foreign.id });
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second-q.example'])).insertId);
  const sib = await a.b.post(`/crm/calendars?format=json&project=${sibling}`, { action: 'create-calendar', name: 'Other brand', duration_minutes: 30 });
  assert.equal(sib.statusCode, 200, sib.body);
  const sibCal = sib.json().result;
  await a.post('qr-codes', { action: 'save-qr', name: 'Sibling', kind: 'booking', calendar_id: sibCal.id });
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_qr_codes WHERE workspace_id=? AND name IN (?,?)', [a.workspaceId, 'Foreign', 'Sibling']))[0].n, 0, 'no code made for a calendar outside this project');
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_trigger_links WHERE workspace_id=? AND name LIKE 'QR: %'", [a.workspaceId]))[0].n, 0);
});
