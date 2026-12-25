// test/r11-crm.deals.test.js — r11 CRM track (2026-10-05):
//   BUG-013: a repeat public-form submission (new request_key) reuses the contact's OPEN deal from the same form and
//            adds a note, instead of a new deal + follow-up task each time.
//   BUG-028: deals carry updated_at and last_activity_at (migration 124), touched by stage moves, notes, tasks and
//            messages; the list view shows them and sorts / filters by them (the weekly stale review).
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const messaging = await import('../src/crm/messaging.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS crm deals' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'crm-deals.example']);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const read = async (tool, extra = '') => { const r = await b.get(`/crm/${tool}?format=json&project=${p.insertId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { b, read, projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}
const count = async (sql, args) => Number((await one(sql, args)).n);

test('BUG-013: a repeat submission reuses the open deal from the same form and adds a note; a closed deal gets a new one', async () => {
  const t = await tenant();
  const board = await crm.readPipeline(t.scope, {});
  const form = await crm.createForm(t.scope, { title: 'Roof quote', stage_id: board.stages[0].id });
  const send = () => t.b.post(`/f/${form.token}`, { name: 'Lead A', email: 'lead.a@rankhub-fixtures.com', request_key: crypto.randomUUID() }, { accept: 'application/json' });
  for (let i = 0; i < 3; i++) { const r = await send(); assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { received: true }); }
  const c = await one('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [t.projectId, 'lead.a@rankhub-fixtures.com']);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE contact_id=?', [c.id]), 1, 'one deal for three submissions');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=?', [c.id]), 1, 'one follow-up task');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_submissions WHERE contact_id=?', [c.id]), 3, 'every submission is still recorded');
  const notes = await q('SELECT body FROM crm_notes WHERE contact_id=?', [c.id]);
  assert.equal(notes.length, 2, 'each repeat adds a note');
  assert.match(notes[0].body, /Submitted "Roof quote" again/);
  // Win the deal: the next submission opens a new deal and a new follow-up.
  const deal = await one('SELECT id, stage_id FROM crm_opportunities WHERE contact_id=?', [c.id]);
  const won = board.stages.find(s => s.kind === 'won');
  await crm.moveOpportunity(t.scope, { opportunity_id: deal.id, stage_id: won.id, expected_stage_id: deal.stage_id });
  assert.equal((await send()).statusCode, 200);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE contact_id=?', [c.id]), 2, 'a won deal is not reused');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE contact_id=?', [c.id]), 2);
  // A different form still gets its own deal.
  const other = await crm.createForm(t.scope, { title: 'Gutter quote', stage_id: board.stages[0].id });
  assert.equal((await t.b.post(`/f/${other.token}`, { name: 'Lead A', email: 'lead.a@rankhub-fixtures.com', request_key: crypto.randomUUID() }, { accept: 'application/json' })).statusCode, 200);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE contact_id=?', [c.id]), 3);
});

test('BUG-028: deals get updated_at/last_activity_at, touched by moves, notes, tasks and messages; list sorts and filters by them', async () => {
  const t = await tenant();
  const board = await crm.readPipeline(t.scope, {});
  const [s1, s2] = board.stages;
  const idle = await crm.createContactTx(t.scope, { name: 'Idle Ida', email: 'ida@example.com' });
  const busy = await crm.createContactTx(t.scope, { name: 'Busy Bo', email: 'bo@example.com' });
  const dIdle = await crm.createOpportunityTx(t.scope, { contact_id: idle.id, stage_id: s1.id, title: 'Idle deal' });
  const dBusy = await crm.createOpportunityTx(t.scope, { contact_id: busy.id, stage_id: s1.id, title: 'Busy deal' });
  const fresh = await one('SELECT updated_at, last_activity_at FROM crm_opportunities WHERE id=?', [dIdle.id]);
  assert.ok(fresh.updated_at && fresh.last_activity_at, 'a new deal starts with both timestamps');
  await q('UPDATE crm_opportunities SET updated_at=DATE_SUB(NOW(3), INTERVAL 30 DAY), last_activity_at=DATE_SUB(NOW(3), INTERVAL 30 DAY), created_at=DATE_SUB(NOW(3), INTERVAL 40 DAY)');
  const recent = async id => (await one('SELECT TIMESTAMPDIFF(DAY, last_activity_at, NOW(3)) AS d, TIMESTAMPDIFF(DAY, updated_at, NOW(3)) AS u FROM crm_opportunities WHERE id=?', [id]));
  // A note on the contact touches activity.
  await crm.addNote(t.scope, { contact_id: busy.id, body: 'Called back' });
  assert.equal(Number((await recent(dBusy.id)).d), 0, 'note touched last_activity_at');
  assert.equal(Number((await recent(dIdle.id)).d), 30, 'the other deal is untouched');
  // A task and a message too.
  await q('UPDATE crm_opportunities SET last_activity_at=DATE_SUB(NOW(3), INTERVAL 30 DAY) WHERE id=?', [dBusy.id]);
  await crm.createTaskTx(t.scope, { contact_id: busy.id, title: 'Send quote' });
  assert.equal(Number((await recent(dBusy.id)).d), 0, 'task touched last_activity_at');
  await q('UPDATE crm_opportunities SET last_activity_at=DATE_SUB(NOW(3), INTERVAL 30 DAY) WHERE id=?', [dBusy.id]);
  const conv = await messaging.openConversation(t.scope, { contact_id: busy.id, channel: 'email' });
  await messaging.addNote(t.scope, { conversation_id: conv.id, body: 'Left a voicemail' });
  assert.equal(Number((await recent(dBusy.id)).d), 0, 'a conversation message touched last_activity_at');
  // A stage move touches both.
  await crm.moveOpportunity(t.scope, { opportunity_id: dIdle.id, stage_id: s2.id, expected_stage_id: s1.id });
  const moved = await recent(dIdle.id);
  assert.equal(Number(moved.d), 0); assert.equal(Number(moved.u), 0, 'move touched updated_at');
  await q('UPDATE crm_opportunities SET updated_at=DATE_SUB(NOW(3), INTERVAL 20 DAY), last_activity_at=DATE_SUB(NOW(3), INTERVAL 20 DAY) WHERE id=?', [dIdle.id]);

  // List: stale filter + sort, JSON and HTML.
  const stale = await t.read('opportunities', '&view=list&stale_days=14');
  assert.deepEqual(stale.extra.items.map(x => x.id), [dIdle.id], 'only the idle deal is stale > 14 days');
  assert.equal(stale.extra.total, 1);
  const byStale = await t.read('opportunities', '&view=list&sort=stale');
  assert.deepEqual(byStale.extra.items.map(x => x.id), [dIdle.id, dBusy.id]);
  const byActivity = await t.read('opportunities', '&view=list&sort=activity');
  assert.deepEqual(byActivity.extra.items.map(x => x.id), [dBusy.id, dIdle.id]);
  assert.ok(byActivity.extra.items[0].last_activity_at && byActivity.extra.items[0].updated_at);
  const html = await t.b.get(`/crm/opportunities?project=${t.projectId}&view=list&sort=stale`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, />Last activity</); assert.match(html.body, />Updated</);
  assert.match(html.body, /Least recent activity/);
});
