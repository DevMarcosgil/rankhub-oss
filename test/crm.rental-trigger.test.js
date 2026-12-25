// A real rental booking fires the Rental Booking workflow trigger (key rental_booking, filter property). Before this the
// booking raised an event named rental_booked, which no workflow listens for, so the trigger could never start a run.
// Needs the test database (CI). Invented data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const { addDays } = await import('../src/crm/calendar-rules.js');
const cal = await import('../src/crm/calendar.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const act = (tool, payload) => b.post(`/crm/${tool}?format=json&project=${projectId}`, payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, act, must };
}
async function drain(rounds = 6) { for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; } }
async function publish(a, name, filters = {}) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  const r = await a.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'rental_booking', filters }, steps: [{ id: 't', type: 'add_task', config: { title: name } }] }) });
  assert.equal(r.statusCode, 200, r.body);
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  return w;
}
const runs = async (w) => Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n);
const day = (n) => addDays(cal.localDate(Date.now(), 'America/New_York'), 30 + n);

test('a real booking fires the rental_booking trigger, narrowed by property, in its own workspace only', async () => {
  const a = await tenant('rent-trigger@example.com'); const other = await tenant('rent-other@example.com');
  await a.must('calendar-setup', { action: 'save-listing', name: 'Cabin', nightly: '150' });
  await a.must('calendar-setup', { action: 'save-listing', name: 'Loft', nightly: '120' });
  const listings = await q('SELECT id, name FROM crm_rental_listings WHERE workspace_id=? ORDER BY id', [a.workspaceId]);
  const cabin = listings.find((l) => l.name === 'Cabin'); const loft = listings.find((l) => l.name === 'Loft');
  const any = await publish(a, 'any stay'); const onlyCabin = await publish(a, 'cabin stay', { property: 'Cabin' }); const onlyLoft = await publish(a, 'loft stay', { property: 'Loft' });
  const foreign = await publish(other, 'foreign stay');
  const guest = await a.must('contacts', { action: 'create', name: 'Gil Guest', email: 'gil.guest@example.com' });
  await a.must('calendar-setup', { action: 'book-stay', listing_id: cabin.id, contact_id: guest.id, start: day(0), end: day(2), request_key: randomUUID() });
  await drain();
  assert.equal(await runs(any), 1, 'a workflow on any rental booking starts');
  assert.equal(await runs(onlyCabin), 1, 'the property filter matches the booked listing name');
  assert.equal(await runs(onlyLoft), 0, 'another property does not');
  assert.equal(await runs(foreign), 0, 'another workspace never sees the booking');
  const ev = await q("SELECT * FROM crm_workflow_events WHERE event_type='rental_booking' AND workspace_id=?", [a.workspaceId]);
  assert.equal(ev.length, 1);
  const p = typeof ev[0].payload === 'string' ? JSON.parse(ev[0].payload) : ev[0].payload;
  assert.equal(p.property, 'Cabin'); assert.equal(p.check_in, day(0)); assert.equal(p.check_out, day(2)); assert.equal(p.source, 'manual');
  assert.equal(Number(ev[0].contact_id), Number(guest.id));
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_workflow_events WHERE event_type='rental_booked'")).n), 0, 'the old event name is gone');
  // A replay of the same request key is the same stay: it must not start a second run.
  const key = randomUUID();
  await a.must('calendar-setup', { action: 'book-stay', listing_id: loft.id, contact_id: guest.id, start: day(10), end: day(12), request_key: key });
  await a.must('calendar-setup', { action: 'book-stay', listing_id: loft.id, contact_id: guest.id, start: day(10), end: day(12), request_key: key });
  await drain();
  assert.equal(await runs(onlyLoft), 1, 'one stay, one run, even when the request is replayed');
});
