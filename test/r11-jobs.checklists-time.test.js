// test/r11-jobs.checklists-time.test.js — r11 track A (jobs):
//   BUG-023: an item with required_photo_stage cannot be checked off (or filled in) until a photo of that stage is on
//            the job; the refusal is a 400 with a clear reason.
//   BUG-024: a stopped time entry can be edited (missed punch) with a Job Log line naming who and the old/new values;
//            approving a week locks it (add, edit, remove refused) until it is reopened; a Crew login cannot approve.
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { b, read, act, must, scope: { workspaceId, projectId, userId } };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS time' });
  await q("UPDATE users SET name='Olga Owner' WHERE id=?", [userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'time.example']);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}

test('BUG-023: a photo-required item is refused (400, clear reason) until a photo of that stage is on the job', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Pia Photo', address: '1 Fake St' });
  await t.must('job', { action: 'add-checklist', job_id: job.id, name: 'Tear-off', items: 'Plain step' });
  const list = await one('SELECT id FROM field_checklists WHERE job_id=?', [job.id]);
  await t.must('job', { action: 'add-item', checklist_id: list.id, text: 'Materials on site', required_photo_stage: 'materials' });
  await t.must('job', { action: 'add-item', checklist_id: list.id, text: 'Deck thickness', required_photo_stage: 'before', kind: 'number' });
  const items = await q('SELECT id, text, required_photo_stage FROM field_checklist_items WHERE checklist_id=? ORDER BY position', [list.id]);
  const [plain, mats, deck] = items;
  // A plain item checks off as before.
  await t.must('job', { action: 'toggle-item', item_id: plain.id, done: '1' });
  // The photo item is refused with the stage named; nothing is written.
  const refused = await t.act('job', { action: 'toggle-item', item_id: mats.id, done: '1' });
  assert.equal(refused.statusCode, 400, refused.body);
  assert.match(refused.json().error || refused.json().flash, /"materials" photo/);
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [mats.id])).done), 0);
  const valueRefused = await t.act('job', { action: 'set-value', item_id: deck.id, value: '7' });
  assert.equal(valueRefused.statusCode, 400, 'filling in a photo-required item is refused too');
  // A photo of another stage does not count; a trashed photo does not count; a live one of the stage does.
  await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by) VALUES (?,?,?,UUID(),'after',?)", [t.workspaceId, t.projectId, job.id, t.userId]);
  await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by, deleted_at) VALUES (?,?,?,UUID(),'materials',?,NOW())", [t.workspaceId, t.projectId, job.id, t.userId]);
  assert.equal((await t.act('job', { action: 'toggle-item', item_id: mats.id, done: '1' })).statusCode, 400);
  await q("INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, created_by) VALUES (?,?,?,UUID(),'materials',?)", [t.workspaceId, t.projectId, job.id, t.userId]);
  await t.must('job', { action: 'toggle-item', item_id: mats.id, done: '1' });
  assert.equal(Number((await one('SELECT done FROM field_checklist_items WHERE id=?', [mats.id])).done), 1);
  // Unchecking never needs a photo.
  await t.must('job', { action: 'toggle-item', item_id: mats.id, done: '0' });
  // The HTML says the photo is needed first.
  const html = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=checklists`);
  assert.match(html.body, /photo: materials needed first/);
});

test('BUG-024: edit a stopped entry with a Job Log line (who, old, new); an approved week refuses add, edit and remove until reopened', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Tess Time', address: '2 Fake St' });
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Wade Worker', rate: '20' });
  const e = await t.must('job', { action: 'add-time', job_id: job.id, worker_id: w.id, date: '2026-09-29', start: '08:00', end: '12:00' });
  // Missed punch: he left at 15:30.
  const res = await t.must('job', { action: 'update-time', entry_id: e.id, date: '2026-09-29', start: '08:00', end: '15:30', break_minutes: '30', note: 'forgot to clock out' });
  assert.equal(res.minutes, 420);
  const row = await one('SELECT minutes, break_minutes, edited_by, edited_at FROM field_time_entries WHERE id=?', [e.id]);
  assert.equal(Number(row.minutes), 420);
  assert.equal(Number(row.edited_by), t.userId);
  assert.ok(row.edited_at);
  const line = await one("SELECT said FROM field_log WHERE job_id=? AND said LIKE 'Time edited%' ORDER BY id DESC LIMIT 1", [job.id]);
  assert.match(line.said, /Time edited by Olga Owner: Wade Worker was 4h on 2026-09-29 08:00–12:00; now 7h on 2026-09-29 08:00–15:30 \(break 30 min\) "forgot to clock out"/);
  // A running timer cannot be edited.
  // Approve the week of 2026-09-29 (Monday 09-28).
  const ap = await t.must('timesheets', { action: 'approve-week', week: '2026-09-30', note: 'payroll' });
  assert.equal(ap.week, '2026-09-28');
  const sheet = await t.read('timesheets', '&week=2026-09-28');
  assert.equal(sheet.extra.approval.week_start, '2026-09-28');
  for (const [action, body] of [
    ['add-time', { job_id: job.id, worker_id: w.id, date: '2026-10-01', minutes: '60' }],
    ['update-time', { entry_id: e.id, date: '2026-09-29', start: '08:00', end: '16:00' }],
    ['remove-time', { entry_id: e.id }],
  ]) {
    const r = await t.act('job', { action, ...body });
    assert.equal(r.statusCode, 409, `${action} in a locked week: ${r.body}`);
    assert.match(r.json().error, /approved and locked/);
  }
  // Moving an entry INTO a locked week is refused as well.
  const other = await t.must('job', { action: 'add-time', job_id: job.id, worker_id: w.id, date: '2026-10-06', minutes: '30' });
  assert.equal((await t.act('job', { action: 'update-time', entry_id: other.id, date: '2026-09-30', minutes: '30' })).statusCode, 409);
  // A Crew login (time.edit, no jobs.edit) cannot approve or reopen.
  await team.seedDefaultRoles(t.scope);
  const crewRole = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Casey Crew', 'member']);
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = client(u.insertId, t.workspaceId, t.projectId);
  assert.equal((await crew.act('timesheets', { action: 'reopen-week', week: '2026-09-28' })).statusCode, 403);
  assert.equal((await crew.act('timesheets', { action: 'approve-week', week: '2026-10-05' })).statusCode, 403);
  // Reopen: changes are allowed again.
  await t.must('timesheets', { action: 'reopen-week', week: '2026-09-28' });
  await t.must('job', { action: 'remove-time', entry_id: e.id });
  // The HTML shows the approve control.
  const html = await t.b.get(`/field/timesheets?project=${t.projectId}&week=2026-09-28`);
  assert.match(html.body, /data-week-approval="open"/);
  assert.match(html.body, /Approve week/);
});

test('BUG-024: approving a week with a running timer in it is refused', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Rory Running', address: '3 Fake St' });
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Wade Worker', rate: '20' });
  const timer = await t.must('job', { action: 'start-timer', job_id: job.id, worker_id: w.id });
  const r = await t.act('timesheets', { action: 'approve-week' });
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /still running/);
  assert.equal((await t.act('job', { action: 'update-time', entry_id: timer.id, date: '2026-10-01', minutes: '30' })).statusCode, 409, 'a running timer is not edited');
});
