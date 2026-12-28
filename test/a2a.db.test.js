// G-03 (Dec 28, 2026): A2A delegation surface, flag ON — the agent card
// serves anonymously, and an authenticated peer agent can delegate a task
// (message/send), read it back (tasks/get), list the workspace queue
// (tasks/list) and cancel it (tasks/cancel), all scoped to its workspace.
// The task is ACCEPTED into the workspace's delegation queue (a2a_tasks,
// migration 956); it does not execute business work by itself — execution
// stays with the workspace's own AI under harness/delegate. Run with its
// own database (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.A2A = '1';
const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { config } = await import('../src/config.js');

let app, browser, workspaceId, projectId, taskId;
const EMAIL = 'g03-owner@example.com';
const PASSWORD = 'temporary1!test';

const rpc = (method, params, id = 1) => browser.post('/a2a', { jsonrpc: '2.0', id, method, params });

before(async () => {
  assert.equal(config.a2a, true, 'flag must be on in this process');
  await resetTables();
  ({ workspaceId } = await createWorkspaceWithOwner({ email: EMAIL, password: PASSWORD, workspaceName: 'G03 Co', plan: 'internal' }));
  const ins = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'G03 Roofing', 'g03.example']);
  projectId = Number(ins.insertId);
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
  const login = await browser.post('/login', { email: EMAIL, password: PASSWORD });
  assert.ok([200, 302, 303].includes(login.statusCode), `login got ${login.statusCode}`);
});
after(async () => { await app?.close(); await closePool(); });

test('GET /.well-known/agent-card.json serves the card anonymously', async () => {
  const anon = createBrowser(app);
  const res = await anon.get('/.well-known/agent-card.json');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const card = JSON.parse(res.body);
  assert.equal(card.name, 'RankHub');
  assert.equal(card.url, `${config.appUrl}/a2a`);
  assert.deepEqual(card.skills.map((s) => s.id).sort(), ['dispatch', 'estimate', 'follow-up']);
  assert.equal(card.capabilities.streaming, false);
  assert.ok(!('validation' in card), 'the well-known card is the pure A2A document — the verdict lives on the status page');
});

test('GET /a2a-agent is public and states the surface honestly', async () => {
  const anon = createBrowser(app);
  const res = await anon.get('/a2a-agent');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.match(res.body, /Agent-to-agent delegation/);
  assert.match(res.body, /estimate/i);
  assert.match(res.body, /Card check: passed/);
  assert.ok(!/now listed|listed in the|certified/i.test(res.body), 'the page never claims a registry listing');
});

test('message/send accepts a delegated task into the workspace queue', async () => {
  const res = await rpc('message/send', {
    message: {
      role: 'user', messageId: 'm-1', contextId: 'ctx-g03',
      parts: [{ kind: 'text', text: 'Draft an estimate for the roof at 12 Main St' }],
      metadata: { skillId: 'estimate', project: projectId },
    },
  });
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 300)}`);
  const body = JSON.parse(res.body);
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 1);
  assert.ok(body.result?.id, 'a task id comes back');
  taskId = body.result.id;
  assert.equal(body.result.contextId, 'ctx-g03');
  assert.equal(body.result.status.state, 'submitted');
  assert.equal(body.result.metadata.skill_id, 'estimate');
  assert.equal(body.result.metadata.project_id, projectId);
  const row = await one('SELECT * FROM a2a_tasks WHERE task_id = ?', [taskId]);
  assert.ok(row, 'the task is stored');
  assert.equal(Number(row.workspace_id), workspaceId, 'stored under the caller workspace');
  assert.equal(row.state, 'submitted');
});

test('message/send refuses an unknown skill and a project outside the workspace', async () => {
  const badSkill = await rpc('message/send', {
    message: { role: 'user', parts: [{ kind: 'text', text: 'Teleport the crew' }], metadata: { skillId: 'teleport', project: projectId } },
  }, 2);
  const b1 = JSON.parse(badSkill.body);
  assert.equal(b1.error.code, -32602, `unknown skill refused: ${badSkill.body.slice(0, 200)}`);
  assert.match(b1.error.message, /skill/i);
  const badProject = await rpc('message/send', {
    message: { role: 'user', parts: [{ kind: 'text', text: 'Price it' }], metadata: { skillId: 'estimate', project: 999999 } },
  }, 3);
  const b2 = JSON.parse(badProject.body);
  assert.equal(b2.error.code, -32602, `foreign project refused: ${badProject.body.slice(0, 200)}`);
  const count = await one('SELECT COUNT(*) AS n FROM a2a_tasks WHERE workspace_id = ?', [workspaceId]);
  assert.equal(Number(count.n), 1, 'refused delegations store nothing');
});

test('tasks/get reads the task back; tasks/list shows the queue; unknown ids are TaskNotFound', async () => {
  const got = await rpc('tasks/get', { id: taskId }, 4);
  const g = JSON.parse(got.body);
  assert.equal(g.result.id, taskId);
  assert.equal(g.result.status.state, 'submitted');
  assert.equal(g.result.history[0].parts[0].text, 'Draft an estimate for the roof at 12 Main St');
  const list = await rpc('tasks/list', {}, 5);
  const l = JSON.parse(list.body);
  assert.equal(l.result.tasks.length, 1);
  assert.equal(l.result.tasks[0].id, taskId);
  const missing = await rpc('tasks/get', { id: 'a2a_does_not_exist' }, 6);
  assert.equal(JSON.parse(missing.body).error.code, -32001, 'A2A TaskNotFoundError');
});

test('tasks/cancel cancels a submitted task and a canceled task cannot be canceled again', async () => {
  const res = await rpc('tasks/cancel', { id: taskId }, 7);
  const body = JSON.parse(res.body);
  assert.equal(body.result.status.state, 'canceled');
  const row = await one('SELECT state FROM a2a_tasks WHERE task_id = ?', [taskId]);
  assert.equal(row.state, 'canceled');
  const again = await rpc('tasks/cancel', { id: taskId }, 8);
  assert.equal(JSON.parse(again.body).error.code, -32002, 'A2A TaskNotCancelableError');
});

test('streaming is refused as unsupported and unknown methods are method-not-found', async () => {
  const stream = await rpc('message/stream', { message: { role: 'user', parts: [] } }, 9);
  assert.equal(JSON.parse(stream.body).error.code, -32004, 'A2A UnsupportedOperationError — the card says streaming:false');
  const nope = await rpc('tasks/teleport', {}, 10);
  assert.equal(JSON.parse(nope.body).error.code, -32601);
});

test('an unauthenticated delegation attempt gets a JSON 401, never a task', async () => {
  const res = await app.inject({
    method: 'POST', url: '/a2a',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    payload: { jsonrpc: '2.0', id: 11, method: 'message/send', params: { message: { role: 'user', parts: [{ kind: 'text', text: 'x' }], metadata: { skillId: 'estimate', project: projectId } } } },
  });
  assert.equal(res.statusCode, 401, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const count = await one('SELECT COUNT(*) AS n FROM a2a_tasks', []);
  assert.equal(Number(count.n), 1, 'no task was stored for the anonymous caller');
});
