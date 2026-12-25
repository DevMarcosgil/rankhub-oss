process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';

// test/crm.kw-wave1-timeline.test.js — KW Wave 1 F4: the unified contact
// timeline. One stream over record changes, notes, messages, tasks and
// opportunity stage moves (which live in their own log table, not in
// crm_activity — the fixture writes a move row the way stage-moves.js does,
// and a second test drives a real move when the stage-move log is on).
// The Classic record page leads with the Timeline section; the ROS customer
// page carries the same stream. Needs MariaDB: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const timeline = await import('../src/crm/timeline.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS kw1 timeline') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `kw1t${seq}@example.com`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  await setWorkspaceApps(workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `kw1t-${seq}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner' };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const t = { b, userId, workspaceId, projectId, scope };
  t.url = (path = 'contacts', extra = '') => `/crm/${path}?format=json&project=${projectId}${extra}`;
  t.act = (path, body, extra) => b.post(t.url(path, extra), body);
  t.must = async (path, body, extra) => { const r = await t.act(path, body, extra); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json().result; };
  t.page = async (extra = '') => { const r = await b.get(`/crm/contacts?project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  t.ros = async (path) => { const r = await b.get(path); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.body; };
  return t;
}

// One of each kind, at known times in June 2026 (the contact.created
// activity lands at real "now", later than all of them).
async function fixture(t) {
  const c = await crm.createContactTx(t.scope, { name: 'Timeline Tara', phone: '859-555-0100' });
  const note = await crm.addNote(t.scope, { contact_id: c.id, body: 'Tara prefers morning visits.' });
  await q("UPDATE crm_notes SET created_at='2026-06-01 10:00:00.000' WHERE id=?", [note.id]);
  const conv = await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, c.id, 'sms']);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, created_at) VALUES (?,?,?,?,?,?,?, '2026-06-02 10:00:00.000')",
    [t.workspaceId, t.projectId, Number(conv.insertId), 'sms', 'inbound', 'Can you come Thursday?', 'received']);
  await q("INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, created_at) VALUES (?,?,?,?, '2026-06-03 10:00:00.000')", [t.workspaceId, t.projectId, c.id, 'Measure the roof']);
  const stages = (await crm.readPipeline(t.scope)).stages;
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stages[0].id, title: 'Tara roof', amount_cents: 1000 });
  await q("INSERT INTO crm_opportunity_stage_moves (workspace_id, project_id, opportunity_id, from_stage_id, to_stage_id, moved_by, source, moved_at) VALUES (?,?,?,?,?,?, 'board', '2026-06-04 10:00:00.000')",
    [t.workspaceId, t.projectId, deal.id, stages[0].id, stages[1].id, t.userId]);
  return { contact: c, deal, stages };
}

test('the timeline action returns every kind in newest-first order, the stage move among them', async () => {
  const t = await workspace(); const { contact, stages } = await fixture(t);
  const r = await t.must('contacts', { action: 'timeline', contact_id: contact.id, limit: 50 });
  const kinds = r.items.map((i) => i.kind);
  for (const k of ['activity', 'note', 'message', 'task', 'deal']) assert.ok(kinds.includes(k), `kind ${k} present`);
  const ats = r.items.map((i) => new Date(i.at).getTime());
  assert.deepEqual(ats, [...ats].sort((a, b) => b - a)); // strictly newest-first
  const move = r.items.find((i) => i.title === 'Opportunity stage move');
  assert.ok(move, 'the stage move is in the stream');
  assert.match(move.detail, new RegExp(stages[0].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(move.detail, new RegExp(stages[1].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  // the June fixtures land in their known order under the "now" activity row
  const idx = (pred) => r.items.findIndex(pred);
  const iMove = idx((i) => i.title === 'Opportunity stage move');
  const iTask = idx((i) => i.kind === 'task');
  const iMsg = idx((i) => i.kind === 'message');
  const iNote = idx((i) => i.kind === 'note');
  assert.ok(iMove < iTask && iTask < iMsg && iMsg < iNote, 'June items in time order');
});

test('cursor paging walks the whole stream with no overlap and no gaps', async () => {
  const t = await workspace(); const { contact } = await fixture(t);
  const all = await timeline.contactTimeline(t.scope, contact.id, { limit: 200 });
  const seen = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const r = await timeline.contactTimeline(t.scope, contact.id, { limit: 2, cursor });
    seen.push(...r.items.map((i) => `${i.kind}:${i.id}`));
    if (!r.next_cursor) break;
    cursor = r.next_cursor;
  }
  assert.equal(seen.length, all.items.length);
  assert.equal(new Set(seen).size, seen.length); // no item twice
  assert.deepEqual([...seen].sort(), all.items.map((i) => `${i.kind}:${i.id}`).sort());
});

test('the kind filter narrows the stream, and another workspace\u2019s contact is a 404', async () => {
  const t = await workspace(); const { contact } = await fixture(t);
  const notes = await t.must('contacts', { action: 'timeline', contact_id: contact.id, kind: 'note' });
  assert.ok(notes.items.length >= 1);
  assert.ok(notes.items.every((i) => i.kind === 'note'));
  const other = await workspace();
  const foreign = await crm.createContactTx(other.scope, { name: 'Foreign Fred' });
  const r = await t.act('contacts', { action: 'timeline', contact_id: foreign.id });
  assert.equal(r.statusCode, 404);
});

test('a real stage move lands in the timeline in the same flow that made it', { skip: process.env.CRM_STAGE_MOVE_LOG !== '1' ? 'run with CRM_STAGE_MOVE_LOG=1 to exercise the live move path' : false }, async () => {
  const t = await workspace();
  const c = await crm.createContactTx(t.scope, { name: 'Mover Mona' });
  const stages = (await crm.readPipeline(t.scope)).stages;
  const deal = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: stages[0].id, title: 'Mona roof', amount_cents: 500 });
  await crm.moveOpportunity(t.scope, { opportunity_id: deal.id, stage_id: stages[1].id, expected_stage_id: stages[0].id });
  const r = await timeline.contactTimeline(t.scope, c.id, { limit: 50 });
  assert.ok(r.items.some((i) => i.title === 'Opportunity stage move'), 'the move is in the timeline');
});

test('the Classic record page leads with the Timeline section and carries the Summary section', async () => {
  const t = await workspace(); const { contact } = await fixture(t);
  const html = await t.page(`&contact=${contact.id}`);
  const feedAt = html.indexOf('data-section="feed"');
  const detailsAt = html.indexOf('data-section="details"');
  assert.ok(feedAt > -1 && detailsAt > -1, 'both sections render');
  assert.ok(feedAt < detailsAt, 'Timeline is the first section on the record');
  assert.match(html, /<h4>Timeline /);
  assert.ok(html.indexOf('data-section="summary"') > -1, 'the Summary section renders');
  assert.match(html, /Tara prefers morning visits/); // the note shows in the timeline
});

test('the ROS customer page carries health, the timeline, and the list card shows the score', async () => {
  const t = await workspace(); const { contact, stages } = await fixture(t);
  const health = await import('../src/crm/health.js');
  await health.recomputeProjectHealth(t.scope);
  const html = await t.ros(`/ros/customers/${contact.id}?project=${t.projectId}`);
  assert.match(html, /Record health/);
  assert.match(html, /Timeline/);
  assert.match(html, /Opportunity stage move/);
  assert.match(html, new RegExp(stages[1].name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const list = await t.ros(`/ros/customers?project=${t.projectId}`);
  assert.match(list, /Record health: <strong>\d+%/);
});
