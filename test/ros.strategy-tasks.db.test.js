import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.STRATEGY_TASKS = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { listTasksFull } = await import('../src/crm/tasks-extra.js');

let app, me, other, moveId, moveTitle;
const bridge = (project) => '/ros/grow/strategy-tasks?project=' + project;
before(async () => {
  await resetTables();
  app = await buildApp({ logger: false });
  async function owner(name) {
    const user = await createWorkspaceWithOwner({ email: name + '@example.org', password: 'test-password-123', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    const add = async (suffix) => (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, name + suffix])).insertId;
    const browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
    const project = await add(' HQ'), sibling = await add(' new');
    return { browser, project, sibling, ...user };
  }
  me = await owner('bridgefrontier');
  other = await owner('bridgeseparate');
  // Seed a season + one queued move through the real strategy-turns routes.
  const strat = '/ros/grow/strategy?project=' + me.project + '&format=json&vertical=services';
  assert.equal((await me.browser.post(strat, { action: 'allocate', revision: 0, cash: '200', hours: 10, aim: 'growth' })).statusCode, 200);
  assert.equal((await me.browser.post(strat, { action: 'queue', revision: 1, play: 'reach-1', owner: 'Campaign lead', hours: 6, cash: 100, baseline: 1, target: 5, days: 7, note: 'Measure a repeatable set of queries' })).statusCode, 200);
  const season = (await me.browser.get(strat)).json();
  moveId = season.active[0].id;
  moveTitle = season.active[0].title;
  assert.ok(moveId && moveTitle);
});
after(async () => { await app?.close(); await closePool(); });

const spawn = (browser, project, id) => browser.post(bridge(project) + '&format=json', { action: 'spawn', move_id: id });
const board = async (browser, project) => (await browser.get(bridge(project) + '&format=json&vertical=services')).json();

test('(a) spawn creates a real task in the Tasks app store, titled from the move and linked back', async () => {
  const res = await spawn(me.browser, me.project, moveId);
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const { taskId, created } = res.json();
  assert.equal(created, true);
  assert.ok(taskId > 0);
  // Visible through the Tasks app's own store read (the same list /ros/tasks renders).
  const tasks = await listTasksFull({ workspaceId: me.workspaceId, projectId: me.project, userId: me.userId }, { status: 'all' });
  const task = tasks.find(t => Number(t.id) === Number(taskId));
  assert.ok(task, 'spawned task must appear in listTasksFull');
  assert.equal(task.title, moveTitle);
  // The strategy move itself is not mutated by spawning.
  const move = await q('SELECT resolution, earned, closed_at FROM strategy_moves WHERE id=?', [moveId]);
  assert.equal(move[0].resolution, null);
  assert.equal(move[0].earned, 0);
  assert.equal(move[0].closed_at, null);
  // Bridge board shows the move with its linked task, live status To do.
  const b = await board(me.browser, me.project);
  const row = b.rows.find(r => r.moveId === moveId);
  assert.ok(row, 'bridge row for the move');
  assert.equal(Number(row.task.id), Number(taskId));
  assert.equal(row.task.status, 'todo');
  assert.equal(row.task.statusLabel, 'To do');
});

test('(b) spawning twice returns the same task and creates no duplicate', async () => {
  const again = await spawn(me.browser, me.project, moveId);
  assert.equal(again.statusCode, 200, again.body.slice(0, 200));
  const first = (await board(me.browser, me.project)).rows.find(r => r.moveId === moveId);
  assert.equal(again.json().created, false);
  assert.equal(Number(again.json().taskId), Number(first.task.id));
  const links = await q('SELECT * FROM strategy_task_links WHERE workspace_id=? AND project_id=? AND move_id=?', [me.workspaceId, me.project, moveId]);
  assert.equal(links.length, 1);
  const tasks = await listTasksFull({ workspaceId: me.workspaceId, projectId: me.project, userId: me.userId }, { status: 'all' });
  assert.equal(tasks.filter(t => t.title === moveTitle).length, 1);
});

test('(c) task status changes in the Tasks store are reflected on the bridge on re-read', async () => {
  const b0 = await board(me.browser, me.project);
  const taskId = b0.rows.find(r => r.moveId === moveId).task.id;
  const doing = await me.browser.post('/ros/tasks/' + taskId + '?project=' + me.project, { action: 'update', board_status: 'doing' });
  assert.equal(doing.statusCode, 303, doing.body.slice(0, 200));
  let row = (await board(me.browser, me.project)).rows.find(r => r.moveId === moveId);
  assert.equal(row.task.status, 'doing');
  assert.equal(row.task.statusLabel, 'In progress');
  const done = await me.browser.post('/ros/tasks/' + taskId + '?project=' + me.project, { action: 'complete' });
  assert.equal(done.statusCode, 303, done.body.slice(0, 200));
  row = (await board(me.browser, me.project)).rows.find(r => r.moveId === moveId);
  assert.equal(row.task.status, 'done');
  assert.equal(row.task.statusLabel, 'Done');
});

test('(d) scoping: a foreign workspace or sibling project cannot spawn from or see the move', async () => {
  assert.equal((await spawn(other.browser, other.project, moveId)).statusCode, 404);
  assert.equal((await spawn(me.browser, me.sibling, moveId)).statusCode, 404);
  const foreign = await board(other.browser, other.project);
  assert.ok(!foreign.rows.some(r => r.moveId === moveId), 'foreign board must not list the move');
  const links = await q('SELECT * FROM strategy_task_links WHERE move_id=?', [moveId]);
  assert.equal(links.length, 1);
  assert.equal(links[0].workspace_id, me.workspaceId);
  assert.equal(links[0].project_id, me.project);
});

test('bridge page renders for the owner', async () => {
  const page = await me.browser.get(bridge(me.project) + '&vertical=services');
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.match(page.body, /Strategy tasks/);
  assert.ok(page.body.includes(moveTitle));
});
