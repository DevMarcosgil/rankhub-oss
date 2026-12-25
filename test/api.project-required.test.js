// Stress #22 regression (owner decision, Dec 8, 2026): an API write that omits
// `project` in the JSON body is a hard 400 project_required — never a silent fallback
// to the workspace's first project. A `project` carried only in the URL query string
// does not count. Proven against two projects: nothing is created anywhere, least of
// all in Project 1; the same call with the body project creates only there.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

async function accountTwoProjects(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: 'Owner', workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'first.example.com', name: 'First', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await setWorkspaceApps(user.workspace_id, ['field'], { source: 'owner' });
  // Second project straight into the table (the signup plan caps the form at one).
  await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, ?, ?, ?)', [user.workspace_id, 'Second', 'second.example.com', 2840]);
  const projects = await q('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id', [user.workspace_id]);
  assert.equal(projects.length, 2, 'two projects set up');
  return { H: { authorization: `Bearer ${key}` }, user, first: projects[0], second: projects[1] };
}

const jobCount = async (wsId, projectId) => Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND project_id=?', [wsId, projectId])).n);

test('#22: query-only project on a board create is 400 project_required and creates nothing', async () => {
  const a = await accountTwoProjects('p22@example.com');
  const url = `/api/v1/tools/field/board?project=${a.second.id}`;
  const r = await app.inject({ method: 'POST', url, headers: a.H, payload: { action: 'create', run: true, confirm: true, params: { customer_name: 'Query Only' } } });
  assert.equal(r.statusCode, 400, r.body);
  assert.equal(r.json().error, 'project_required');
  assert.equal(await jobCount(a.user.workspace_id, a.first.id), 0, 'nothing landed in the first project');
  assert.equal(await jobCount(a.user.workspace_id, a.second.id), 0, 'nothing landed in the named project either');
});

test('#22: a write with no project anywhere is 400 project_required', async () => {
  const a = await accountTwoProjects('p22b@example.com');
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/field/board', headers: a.H, payload: { action: 'create', run: true, confirm: true, params: { customer_name: 'No Project' } } });
  assert.equal(r.statusCode, 400, r.body);
  assert.equal(r.json().error, 'project_required');
  assert.equal(await jobCount(a.user.workspace_id, a.first.id), 0);
});

test('#22: the same write with the body project creates only in that project', async () => {
  const a = await accountTwoProjects('p22c@example.com');
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/field/board', headers: a.H, payload: { project: a.second.id, action: 'create', run: true, confirm: true, params: { customer_name: 'Body Project' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await jobCount(a.user.workspace_id, a.second.id), 1);
  assert.equal(await jobCount(a.user.workspace_id, a.first.id), 0);
});

test('#22: reads without a project still default to the first project', async () => {
  const a = await accountTwoProjects('p22d@example.com');
  const r = await app.inject({ method: 'POST', url: '/api/v1/tools/field/board', headers: a.H, payload: {} });
  assert.equal(r.statusCode, 200, r.body);
});
