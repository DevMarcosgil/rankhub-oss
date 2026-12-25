// test/field.jobs-board.route.test.js — lane E (Roofr walk 2026-10-30): migration 326 and the board / job routes that use it.
// Needs the test database (same harness as test/field.jobs-org.test.js). The pure rules are in test/field.jobs-board.view.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.GEOCODE_ENABLED;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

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
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' }, read, act, must };
}

test('migration 326 adds the job columns and the three saved-state columns', async () => {
  const cols = async t => new Set((await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?", [t])).map(r => r.c || r.COLUMN_NAME));
  const jobs = await cols('field_jobs'); const prefs = await cols('field_board_prefs');
  for (const c of ['close_date', 'job_name', 'creation_source', 'owner_user_id']) assert.ok(jobs.has(c), c);
  for (const c of ['board_state', 'list_state', 'calendar_state']) assert.ok(prefs.has(c), c);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name='326_field_board_calendar_extras.sql'"));
});

test('job page: close date, name and owner save, show on the card, filter and sort the board', async () => {
  const a = await tenant('owner-e1@example.com');
  const j1 = await field.createJobTx(a.scope, { customer_name: 'Pat Doe', address: '1 Main St', price: '1000' });
  const j2 = await field.createJobTx(a.scope, { customer_name: 'Sam Roe', address: '2 Oak St', price: '2000' });
  await a.must('job', { action: 'set-details', job_id: j1.id, close_date: '2099-01-15', job_name: 'Doe roof', owner_user_id: String(a.userId) });
  const row = await one('SELECT close_date, job_name, owner_user_id, creation_source FROM field_jobs WHERE id=?', [j1.id]);
  assert.equal(String(row.job_name), 'Doe roof'); assert.equal(Number(row.owner_user_id), a.userId); assert.equal(row.creation_source, 'user');
  assert.equal((await a.act('job', { action: 'set-details', job_id: j1.id, close_date: '2026-02-30' })).statusCode, 400, 'not a real day');
  assert.equal((await a.act('job', { action: 'set-details', job_id: j1.id, owner_user_id: '999999' })).statusCode, 400, 'owner must be on the team');
  const all = await a.read('board');
  assert.equal(all.extra.jobs.length, 2);
  assert.ok(all.extra.card_chips[j1.id].owner_initials, 'owner initials on the card');
  const byClose = await a.read('board', '&sort=close_asc');
  assert.equal(byClose.extra.jobs[0].id, j1.id, 'a job with a close date sorts before one without');
  const onlyDated = await a.read('board', '&close=none');
  assert.deepEqual(onlyDated.extra.jobs.map(j => j.id), [j2.id]);
  const owned = await a.read('board', `&owner=${a.userId}`);
  assert.deepEqual(owned.extra.jobs.map(j => j.id), [j1.id]);
  const byValue = await a.read('board', '&sort=value_desc');
  assert.deepEqual(byValue.extra.jobs.map(j => j.id), [j2.id, j1.id]);
});

test('list view: grid with the default columns, a header sort, and the saved view comes back without a query', async () => {
  const a = await tenant('owner-e2@example.com');
  await field.createJobTx(a.scope, { customer_name: 'Pat Doe', address: '1 Main St', price: '1000' });
  const list = await a.read('board', '&view=list');
  assert.ok(list.extra.list_grid.rows.length === 1 && list.extra.list_grid.head.length >= 8);
  assert.ok(Object.values(list.extra.row_actions)[0].some(x => x.key === 'proposal'));
  await a.must('board', { action: 'save-view', layout: 'list', sort: 'value_desc', columns: 'address,value' });
  const again = await a.read('board', '&view=list');
  assert.equal(again.extra.view_state.sort, 'value_desc'); assert.deepEqual(again.extra.list_selected, ['address', 'value']);
  const board = await a.read('board');
  assert.equal(board.extra.view_state.sort, 'updated_desc', 'the board keeps its own state');
});

test('stages: the last visible stage of a category cannot be hidden', async () => {
  const a = await tenant('owner-e3@example.com');
  await a.read('board'); // seeds the Default workflow
  const sts = await field.listStatuses(a.scope);
  const canceled = sts.find(s => s.label === 'Canceled');
  const r = await a.act('workflows', { action: 'hide-status', status_id: canceled.id, guard_categories: '1' });
  assert.equal(r.statusCode, 409, r.body);
  const needsBid = sts.find(s => s.label === 'Needs Bid');
  assert.equal((await a.act('workflows', { action: 'hide-status', status_id: needsBid.id, guard_categories: '1' })).statusCode, 200, 'Bid Submitted still holds the qualified category');
});

test('apply the proposal value to a job', async () => {
  const a = await tenant('owner-e4@example.com');
  const j = await field.createJobTx(a.scope, { customer_name: 'Pat Doe', address: '1 Main St' });
  const none = await a.act('job', { action: 'apply-value', job_id: j.id });
  assert.equal(none.statusCode, 409, 'no proposal, nothing to apply');
});
