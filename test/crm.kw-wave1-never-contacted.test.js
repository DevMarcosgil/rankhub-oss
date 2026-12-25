// test/crm.kw-wave1-never-contacted.test.js — KW Wave 1 F2: the built-in
// Never contacted smart list and its worklist mode.
// A contact is on the list only while NO real touch exists: no message that
// actually moved (a saved draft does not count), no logged call, no
// appointment, and no worklist disposition. Record-keeping activity
// (contact.created and friends) is not a touch — the fixture proves it by
// creating contacts through the real store, which writes contact.created.
// Needs MariaDB: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const nc = await import('../src/crm/never-contacted.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS kw1 never') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `kw1n${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `kw1n-${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const t = { b, userId, workspaceId, projectId, scope };
  t.url = (path = 'contacts', extra = '') => `/crm/${path}?format=json&project=${projectId}${extra}`;
  t.get = async (path, extra) => { const r = await b.get(t.url(path, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  t.act = (path, body, extra) => b.post(t.url(path, extra), body);
  t.must = async (path, body, extra) => { const r = await t.act(path, body, extra); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  t.page = async (extra = '') => { const r = await b.get(`/crm/contacts?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  return t;
}
const mk = (t, name, extra = {}) => crm.createContactTx(t.scope, { name, phone: '859-555-0100', ...extra });
async function message(t, contactId, { direction = 'inbound', status = 'received', channel = 'sms' } = {}) {
  const c = await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, contactId, channel]);
  const m = await q('INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status) VALUES (?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, Number(c.insertId), channel, direction, 'hello', status]);
  return Number(m.insertId);
}
async function appointment(t, contactId) {
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?, 'Main', 'America/New_York', '{}', ?)",
    [t.workspaceId, t.projectId, `tok${seq}${contactId}`, `sec${seq}${contactId}`]);
  const now = Date.now();
  await q('INSERT INTO crm_appointments (workspace_id, project_id, calendar_id, contact_id, title, start_ms, end_ms, reserved_start_ms, reserved_end_ms, request_key, payload_hash, manage_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, Number(cal.insertId), contactId, 'Visit', now + 86400000, now + 90000000, now + 86400000, now + 90000000, `rk-${seq}-${contactId}`, 'p'.repeat(64), 'm'.repeat(64)]);
}

// ---------- who is on the list ----------
test('the list holds only the untouched: a message, a call or an appointment each take a contact off it; a draft does not', async () => {
  const t = await workspace();
  const untouched = await mk(t, 'Una Untouched'); // createContactTx writes contact.created — must NOT count as a touch
  const emailed = await mk(t, 'Mel Messaged'); await message(t, emailed.id, { direction: 'inbound', status: 'received' });
  const sent = await mk(t, 'Syd Sent'); await message(t, sent.id, { direction: 'outbound', status: 'sent' });
  const drafted = await mk(t, 'Dee Drafted'); await message(t, drafted.id, { direction: 'outbound', status: 'draft' });
  const called = await mk(t, 'Cal Called');
  await t.must('contacts', { action: 'log-call', contact_id: called.id, direction: 'outbound', note: 'rang them' });
  const booked = await mk(t, 'Bea Booked'); await appointment(t, booked.id);
  const archived = await mk(t, 'Archie Archived'); await crm.archiveContact(t.scope, { contact_id: archived.id, archived: true });

  const r = await t.must('contacts', { action: 'never-contacted' });
  assert.deepEqual(r.contacts.map((c) => Number(c.id)).sort((a, b) => a - b), [Number(untouched.id), Number(drafted.id)].sort((a, b) => a - b));
  assert.equal(r.total, 2);
  assert.equal(await nc.neverContactedCount(t.scope), 2);
});

test('the list is oldest first, and another workspace never leaks into it', async () => {
  const t = await workspace();
  const first = await mk(t, 'First Freda');
  const second = await mk(t, 'Second Sam');
  const other = await workspace(); await mk(other, 'Elsewhere Erin');
  const r = await t.must('contacts', { action: 'never-contacted' });
  assert.deepEqual(r.contacts.map((c) => Number(c.id)), [Number(first.id), Number(second.id)]);
  const theirs = await other.must('contacts', { action: 'never-contacted' });
  assert.equal(theirs.total, 1);
});

// ---------- the worklist actions ----------
test('skip: the contact leaves the list, the count drops by exactly one, and a second skip is refused', async () => {
  const t = await workspace();
  const a = await mk(t, 'Skip Sue'); await mk(t, 'Stay Stan');
  const before = await nc.neverContactedCount(t.scope);
  const r = await t.must('contacts', { action: 'worklist-skip', contact_id: a.id });
  assert.equal(r.kind, 'skip');
  assert.equal(await nc.neverContactedCount(t.scope), before - 1);
  assert.equal(await nc.isNeverContacted(t.scope, a.id), false);
  const again = await t.act('contacts', { action: 'worklist-skip', contact_id: a.id });
  assert.equal(again.statusCode, 409);
});

test('log a call from the worklist: a call log row exists and the contact leaves the list', async () => {
  const t = await workspace(); const a = await mk(t, 'Call Carl');
  const r = await t.must('contacts', { action: 'worklist-call', contact_id: a.id, note: 'no answer' });
  assert.ok(r.call_id);
  const row = await one('SELECT * FROM crm_call_logs WHERE id=?', [r.call_id]);
  assert.equal(Number(row.contact_id), Number(a.id));
  assert.equal(await nc.isNeverContacted(t.scope, a.id), false);
});

test('text from the worklist: a draft is saved on the thread and nothing is sent', async () => {
  const t = await workspace(); const a = await mk(t, 'Text Tessa');
  const r = await t.must('contacts', { action: 'worklist-text', contact_id: a.id, body: 'Hi Tessa, introducing ourselves.' });
  assert.ok(r.draft_id);
  const draft = await one('SELECT * FROM crm_messages WHERE id=?', [r.draft_id]);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.direction, 'outbound');
  assert.match(draft.body, /introducing ourselves/);
  const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND direction='outbound' AND status NOT IN ('draft','blocked','failed','discarded')", [t.workspaceId]);
  assert.equal(Number(sent.n), 0); // nothing left the building
  assert.equal(await nc.isNeverContacted(t.scope, a.id), false); // the disposition, not the draft, takes her off the list
});

test('mark contacted with a follow-up: a manual action is queued for the assignee and the contact leaves the list', async () => {
  const t = await workspace(); const a = await mk(t, 'Mark Marta');
  const r = await t.must('contacts', { action: 'worklist-contacted', contact_id: a.id, follow_up_days: 7 });
  assert.ok(r.follow_up_id);
  const row = await one('SELECT * FROM crm_manual_actions WHERE id=?', [r.follow_up_id]);
  assert.equal(row.kind, 'followup');
  assert.equal(Number(row.contact_id), Number(a.id));
  assert.equal(Number(row.assignee_id), t.userId);
  const days = (new Date(row.due_at).getTime() - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7.1, `due in ~7 days, got ${days}`);
  assert.equal(await nc.isNeverContacted(t.scope, a.id), false);
});

// ---------- the list on the page ----------
test('the contacts page carries the built-in list with its count, renders the worklist, and refuses to delete the built-in list', async () => {
  const t = await workspace(); const a = await mk(t, 'Panel Paula');
  const list = await t.get('contacts', '');
  const sys = list.extra.lists.find((l) => l.id === 'never-contacted');
  assert.ok(sys, 'the built-in list is in the smart-list chips');
  assert.equal(sys.count, 1);
  const html = await t.page('&list=never-contacted');
  assert.match(html, /data-worklist/);
  assert.match(html, /Panel Paula/);
  const del = await t.act('contacts', { action: 'delete-list', list_id: 'never-contacted' });
  assert.equal(del.statusCode, 400);
  assert.equal(await nc.neverContactedCount(t.scope), 1); // Paula is still waiting
  assert.ok(a.id);
});
