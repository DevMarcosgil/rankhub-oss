import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { buildApp } from '../src/app.js';
import { q, one, closePool } from '../src/db.js';
import { createWorkspaceWithOwner, signSession } from '../src/auth.js';
import { createJobTx } from '../src/field/store.js';
import { mintJobCode } from '../src/field/roofr-bulk-and-ids.js';

let app;
before(async () => {
  assert.ok(await dbAvailable(), 'requires MariaDB');
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function projectFor(account, label) {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [account.workspaceId, label, label + '.example']);
  return { ...account, projectId: Number(row.insertId) };
}
async function tenant(label) {
  const account = await createWorkspaceWithOwner({ plan: 'pro', email: label + '@example.com', password: 'fixture-password', workspaceName: label });
  const cookie = signSession({ uid: account.userId, wid: account.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return projectFor({ ...account, browser: createBrowser(app, { cookie: 'rh_session=' + cookie }) }, label);
}
const job = (s, customer) => createJobTx(s, { customer_name: customer });
const post = (scope, path, body) => scope.browser.post(path + '?format=json&project=' + scope.projectId, body);
const board = (scope, ids, body) => post(scope, '/field/board/bulk', { job_ids: ids, ...body });
async function ok(request) {
  const res = await request;
  assert.equal(res.statusCode, 200, res.body.slice(0, 1500));
  return res.json();
}

test('new jobs receive stable per-project sequential IDs and older job IDs remain available', async () => {
  const a = await tenant('codes');
  const next = await projectFor(a, 'second');
  const [first, second] = await Promise.all([job(a, 'Anne Owner'), job(a, 'Ben Owner')]);
  const other = await job(next, 'Cora Owner');
  const codes = [first.structured_job_code, second.structured_job_code].sort();
  assert.match(codes[0], /^JOB-\d{4}-0001$/);
  assert.match(codes[1], /^JOB-\d{4}-0002$/);
  assert.equal(other.structured_job_code, codes[0]);
  assert.deepEqual(await Promise.all([mintJobCode(a, first.id), mintJobCode(a, first.id)]), [first.structured_job_code, first.structured_job_code]);
  assert.match(first.job_code, /^\d{2}-\d+-Owner$/);
  const boardPage = await a.browser.get('/field/board?project=' + a.projectId);
  assert.equal(boardPage.statusCode, 200);
  assert.match(boardPage.body, new RegExp(first.structured_job_code));
  const jobPage = await a.browser.get(`/field/job?project=${a.projectId}&job=${first.id}`);
  assert.equal(jobPage.statusCode, 200, jobPage.body.slice(0, 450));
  assert.match(jobPage.body, new RegExp(first.job_code));
  assert.match(jobPage.body, new RegExp(first.structured_job_code));
  assert.ok(load(jobPage.body)('[data-roofr-blocking-tasks]').length);
  assert.ok(load(boardPage.body)('[data-roofr-bulk-jobs] input[name=job_ids]').length >= 2);
});

test('stage blockers give direct and atomic bulk 409s; another project or tenant cannot waive them', async () => {
  const a = await tenant('blockers');
  const other = await tenant('foreign');
  const next = await projectFor(a, 'neighbor');
  const first = await job(a, 'One Client');
  const second = await job(a, 'Two Client');
  const added = await ok(post(a, `/field/jobs/${second.id}/blockers`, { title: 'Permit recording', blocks_stage: 'Scheduled' }));
  const id = added.result.id;
  const move = { action: 'move_stage', stage: 'Scheduled' };
  for (const [path, body] of [
    ['/field/board', { action: 'move', job_id: second.id, status: 'Scheduled', expected_status: second.status }],
    ['/field/job', { action: 'update', job_id: second.id, status: 'Scheduled', revision: second.revision }],
    ['/field/board/bulk', { ...move, job_ids: [first.id, second.id] }],
  ]) {
    const res = await post(a, path, body);
    assert.equal(res.statusCode, 409, path + ': ' + res.body.slice(0, 700));
    const blocked = res.json().blockers;
    assert.equal(blocked[0].title, 'Permit recording');
    assert.equal(blocked[0].job_id, Number(second.id));
  }
  const before = await one('SELECT status FROM field_jobs WHERE id=?', [first.id]);
  assert.equal(before.status, first.status);
  for (const scope of [other, next]) {
    assert.equal((await post(scope, `/field/jobs/${second.id}/blockers/${id}/waive`, { reason: 'Address verified' })).statusCode, 404);
  }
  assert.equal((await post(a, `/field/jobs/${first.id}/blockers/${id}/done`, {})).statusCode, 404);
  assert.equal((await post(a, `/field/jobs/${second.id}/blockers/${id}/waive`, { reason: '' })).statusCode, 400);
  await ok(post(a, `/field/jobs/${second.id}/blockers/${id}/waive`, { reason: 'Permit already confirmed' }));
  await ok(board(a, [first.id, second.id], move));
  assert.equal((await one('SELECT COUNT(*) n FROM field_jobs WHERE project_id=? AND status=?', [a.projectId, 'Scheduled'])).n, 2);
  const row = await one('SELECT status,waived_reason,waived_by FROM field_blocking_tasks WHERE id=?', [id]);
  assert.equal(row.status, 'waived');
  assert.equal(row.waived_reason, 'Permit already confirmed');
  assert.equal(row.waived_by, a.userId);
});

test('completing a linked blocker closes its real CRM task and cannot complete a task reassigned to another job', async () => {
  const a = await tenant('linkedtasks');
  const home = await job(a, 'Home Client');
  const other = await job(a, 'Other Client');
  const create = async () => (await q('INSERT INTO crm_tasks (workspace_id,project_id,job_id,title,board_status) VALUES (?,?,?,?,?)',
    [a.workspaceId, a.projectId, home.id, 'Site signoff', 'doing'])).insertId;
  const task = await create();
  const attach = id => ok(post(a, `/field/jobs/${home.id}/blockers`, { task_id: id, blocks_stage: '*' }));
  const row = (await attach(task)).result;
  await ok(post(a, `/field/jobs/${home.id}/blockers/${row.id}/done`, {}));
  assert.ok((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [task])).completed_at);
  const moved = await create();
  const attached = (await attach(moved)).result;
  await q('UPDATE crm_tasks SET job_id=? WHERE id=?', [other.id, moved]);
  assert.equal((await post(a, `/field/jobs/${home.id}/blockers/${attached.id}/done`, {})).statusCode, 404);
  assert.equal((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [moved])).completed_at, null);
});

test('bulk changes reject mixed-project selections before committing and assign the actual job owner', async () => {
  const a = await tenant('bulkowner');
  const b = await tenant('otherowner');
  const home = await job(a, 'Home Client');
  const away = await job(b, 'Away Client');
  for (const action of ['assign', 'archive', 'move_stage']) {
    const r = await board(a, [home.id, away.id], { action, assignee_id: a.userId, stage: 'Scheduled' });
    assert.equal(r.statusCode, 404, action + ': ' + r.body.slice(0, 600));
  }
  const unchanged = await one('SELECT owner_user_id,archived_at,status FROM field_jobs WHERE id=?', [home.id]);
  assert.equal(unchanged.owner_user_id, null);
  assert.equal(unchanged.archived_at, null);
  assert.equal(unchanged.status, home.status);
  assert.equal((await board(a, [home.id], { action: 'assign', assignee_id: b.userId })).statusCode, 400);
  await ok(board(a, [home.id], { action: 'assign', assignee_id: a.userId }));
  assert.equal((await one('SELECT owner_user_id FROM field_jobs WHERE id=?', [home.id])).owner_user_id, a.userId);
  await ok(board(a, [home.id], { action: 'archive' }));
  assert.ok((await one('SELECT archived_at FROM field_jobs WHERE id=?', [home.id])).archived_at);
});

test('bulk calendar changes stay in-project and keep local meeting time across daylight saving', async () => {
  const a = await tenant('bulkcalendar');
  const b = await tenant('calendarforeign');
  const create = async scope => (await q(`INSERT INTO field_calendar_events
    (workspace_id,project_id,type,title,start_at,end_at,tz) VALUES (?,?,'meeting','Site visit','2027-03-13 14:00:00','2027-03-13 15:00:00','America/New_York')`,
    [scope.workspaceId, scope.projectId])).insertId;
  const id = await create(a);
  const foreign = await create(b);
  const batch = (ids, action, days) => post(a, '/field/calendar/bulk', { event_ids: ids, action, days });
  assert.equal((await batch([id, foreign], 'cancel')).statusCode, 404);
  assert.equal((await batch([id], 'shift_days', 1.5)).statusCode, 400);
  await ok(batch([id], 'shift_days', 1));
  const row = await one('SELECT start_at,end_at FROM field_calendar_events WHERE id=?', [id]);
  assert.equal(row.start_at.toISOString(), '2027-03-14T13:00:00.000Z');
  assert.equal(row.end_at.toISOString(), '2027-03-14T14:00:00.000Z');
  const html = await a.browser.get('/field/calendar?view=day&date=2027-03-14&project=' + a.projectId);
  assert.equal(html.statusCode, 200);
  assert.equal(load(html.body)('[data-roofr-bulk-calendar] input[name=event_ids]').val(), String(id));
  await ok(batch([id], 'cancel'));
  assert.equal(await one('SELECT id FROM field_calendar_events WHERE id=?', [id]), null);
  assert.ok(await one('SELECT id FROM field_calendar_events WHERE id=?', [foreign]));
});
