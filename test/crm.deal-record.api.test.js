import { grantTestApps } from './helpers.js';
// test/crm.deal-record.api.test.js — the deal record through the API and MCP: owner on read and update, deal notes list and add,
// tasks linked to a deal, the confirm rule on MCP writes, and tenant isolation on every new read and write.
// Needs MariaDB. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { MCP_TOOLS, R14_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const { hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

let seq = 0;
async function account(scopes = ['read', 'run', 'write', 'publish']) {
  seq += 1;
  const email = `deal-api${seq}@example.com`;
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: `Dee ${seq}`, workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['crm']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const call = (method, url, payload) => app.inject({ method, url, headers: H, payload });
  const c = (await call('POST', '/api/v1/ghl/contacts/', { locationId: String(project.id), firstName: 'Casey', lastName: 'Customer', email: `casey${seq}@example.com` })).json().contact;
  const pipes = (await call('GET', `/api/v1/ghl/opportunities/pipelines?locationId=${project.id}`)).json().pipelines;
  const opp = (await call('POST', '/api/v1/ghl/opportunities/', { locationId: String(project.id), contactId: c.id, name: 'Roof repair', monetaryValue: 2500, pipelineStageId: pipes[0].stages[0].id })).json().opportunity;
  const mid = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [user.workspace_id, `mate${seq}@example.com`, 'Morgan Member', hashPassword('longenough123'), 'member'])).insertId);
  return { H, call, user, project, browser, contact: c, pipes, opp, mate: mid };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: r.isError, body: JSON.parse(r.content[0].text) };
}
const tool = (a, body) => a.call('POST', '/api/v1/tools/crm/opportunities', { project: a.project.id, ...body });

test('GHL shape: an opportunity reads with assignedTo (null when unassigned) and its name; PUT assignedTo sets it and null clears it', async () => {
  const a = await account();
  const got = (await a.call('GET', `/api/v1/ghl/opportunities/${a.opp.id}`)).json().opportunity;
  assert.equal(got.assignedTo, null); assert.equal(got.assignedToName, null);
  const set = await a.call('PUT', `/api/v1/ghl/opportunities/${a.opp.id}`, { assignedTo: String(a.mate) });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(set.json().opportunity.assignedTo, String(a.mate)); assert.equal(set.json().opportunity.assignedToName, 'Morgan Member');
  const cleared = await a.call('PUT', `/api/v1/ghl/opportunities/${a.opp.id}`, { assignedTo: null });
  assert.equal(cleared.json().opportunity.assignedTo, null);
});

test('GHL shape: search filters by assignedTo, and "unassigned" finds the deals with no owner', async () => {
  const a = await account();
  const second = (await a.call('POST', '/api/v1/ghl/opportunities/', { locationId: String(a.project.id), contactId: a.contact.id, name: 'Gutters', monetaryValue: 10, pipelineStageId: a.pipes[0].stages[0].id })).json().opportunity;
  await a.call('PUT', `/api/v1/ghl/opportunities/${second.id}`, { assignedTo: String(a.mate) });
  const s = async (b) => (await a.call('POST', '/api/v1/ghl/opportunities/search', { locationId: String(a.project.id), ...b })).json().opportunities.map((o) => o.name).sort();
  assert.deepEqual(await s({ assignedTo: String(a.mate) }), ['Gutters']);
  assert.deepEqual(await s({ assignedTo: 'unassigned' }), ['Roof repair']);
  assert.deepEqual(await s({}), ['Gutters', 'Roof repair']);
});

test('GHL shape: an owner from another workspace is refused and nothing changes', async () => {
  const a = await account(); const b = await account();
  const r = await a.call('PUT', `/api/v1/ghl/opportunities/${a.opp.id}`, { assignedTo: String(b.mate) });
  assert.ok(r.statusCode >= 400 && r.statusCode < 500, r.body);
  assert.equal((await one('SELECT assignee_id FROM crm_opportunities WHERE id=?', [a.opp.id])).assignee_id, null);
});

test('Tools API: crm/opportunities reads one deal with its notes and tasks, and writes notes and tasks with the write scope', async () => {
  const a = await account();
  const add = await tool(a, { run: true, action: 'add-deal-note', params: { opportunity_id: a.opp.id, body: 'Wants metal' } });
  assert.equal(add.statusCode, 200, add.body.slice(0, 300));
  const task = await tool(a, { run: true, action: 'add-deal-task', params: { opportunity_id: a.opp.id, title: 'Send quote', due_date: '2030-01-15', assignee_id: a.mate } });
  assert.equal(task.statusCode, 200, task.body.slice(0, 300));
  const read = await tool(a, { params: { opportunity: a.opp.id } });
  assert.equal(read.statusCode, 200, read.body.slice(0, 300));
  const x = read.json().extra ?? read.json().result?.extra ?? read.json();
  const ex = x.notes ? x : (x.data?.extra ?? x);
  assert.equal(ex.deal.id, Number(a.opp.id)); assert.deepEqual(ex.notes.map((n) => n.body), ['Wants metal']); assert.deepEqual(ex.tasks.map((t) => t.title), ['Send quote']);
  const done = await tool(a, { run: true, action: 'complete-deal-task', params: { opportunity_id: a.opp.id, task_id: ex.tasks[0].id } });
  assert.equal(done.statusCode, 200, done.body.slice(0, 300));
  const note = ex.notes[0];
  const ro = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/opportunities', headers: a.H, payload: { project: a.project.id, params: { opportunity: a.opp.id } } });
  assert.equal(ro.statusCode, 200);
  assert.ok(note.id);
});

test('Tools API: a read-only key cannot write a note or a task, and no row appears', async () => {
  const a = await account();
  const mint = await a.browser.post('/settings/api-keys', { name: 'ro', scopes: ['read'], expires_days: '90' });
  const ro = { authorization: `Bearer ${(mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0]}` };
  for (const [action, params] of [['add-deal-note', { body: 'x' }], ['add-deal-task', { title: 'x' }], ['save-deal', { title: 'x' }]]) {
    const r = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/opportunities', headers: ro, payload: { project: a.project.id, run: true, action, params: { opportunity_id: a.opp.id, ...params } } });
    assert.ok(r.statusCode === 403, `${action}: ${r.statusCode}`);
  }
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_notes')).n, 0); assert.equal((await one('SELECT COUNT(*) AS n FROM crm_tasks')).n, 0);
});

test('MCP: the deal tools are listed; the writes are refused without confirm=true and work with it', async () => {
  for (const n of ['crm_deal', 'crm_deal_save', 'crm_deal_note_add', 'crm_deal_task_add', 'crm_deal_task_complete']) assert.ok(MCP_TOOLS.some((t) => t.name === n), `${n} is an MCP tool`);
  const writes = ['crm_deal_save', 'crm_deal_note_add', 'crm_deal_task_add', 'crm_deal_task_complete'];
  for (const n of writes) assert.equal(R14_TOOLS[n][3].readOnlyHint, false, n);
  assert.equal(R14_TOOLS.crm_deal[3].readOnlyHint, true);
  const a = await account();
  const refused = await mcp(a.H, 'crm_deal_note_add', { project: a.project.id, opportunity_id: Number(a.opp.id), body: 'No confirm' });
  assert.equal(refused.isError, true); assert.equal(refused.body.error, 'confirm_required');
  assert.equal((await one('SELECT COUNT(*) AS n FROM crm_notes')).n, 0);
  const added = await mcp(a.H, 'crm_deal_note_add', { project: a.project.id, opportunity_id: Number(a.opp.id), body: 'Via MCP', confirm: true });
  assert.equal(added.isError, false, JSON.stringify(added.body).slice(0, 300));
  const t = await mcp(a.H, 'crm_deal_task_add', { project: a.project.id, opportunity_id: Number(a.opp.id), title: 'Call back', owner: a.mate, confirm: true });
  assert.equal(t.isError, false, JSON.stringify(t.body).slice(0, 300));
  const read = await mcp(a.H, 'crm_deal', { project: a.project.id, opportunity: Number(a.opp.id) });
  assert.equal(read.isError, false);
  const ex = read.body.extra;
  assert.deepEqual(ex.notes.map((n) => n.body), ['Via MCP']); assert.equal(ex.tasks[0].assignee_id, a.mate);
  const saved = await mcp(a.H, 'crm_deal_save', { project: a.project.id, opportunity_id: Number(a.opp.id), title: 'Roof repair', owner: a.mate, confirm: true });
  assert.equal(saved.isError, false, JSON.stringify(saved.body).slice(0, 300));
  assert.equal((await one('SELECT assignee_id FROM crm_opportunities WHERE id=?', [a.opp.id])).assignee_id, a.mate);
  const un = await mcp(a.H, 'crm_deal_save', { project: a.project.id, opportunity_id: Number(a.opp.id), title: 'Roof repair', owner: 'none', confirm: true });
  assert.equal(un.isError, false); assert.equal((await one('SELECT assignee_id FROM crm_opportunities WHERE id=?', [a.opp.id])).assignee_id, null);
  const done = await mcp(a.H, 'crm_deal_task_complete', { project: a.project.id, opportunity_id: Number(a.opp.id), task_id: ex.tasks[0].id, confirm: true });
  assert.equal(done.isError, false);
  assert.ok((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [ex.tasks[0].id])).completed_at);
});

test('MCP mapping: reads press no button; writes name the page action', () => {
  const r = toRestCall('crm_deal', { opportunity: 7, project: 2 });
  assert.deepEqual(r, { method: 'POST', path: '/api/v1/tools/crm/opportunities', body: { project: 2, params: { opportunity: 7 } } });
  const n = toRestCall('crm_deal_note_add', { opportunity_id: 7, body: 'hi', confirm: true });
  assert.equal(n.body.action, 'add-deal-note'); assert.equal(n.body.run, true); assert.deepEqual(n.body.params, { opportunity_id: 7, body: 'hi' });
  assert.equal(toRestCall('crm_deal_task_add', { opportunity_id: 7, title: 't', owner: 4, confirm: true }).body.params.assignee_id, 4);
  assert.equal(toRestCall('crm_deal_save', { opportunity_id: 7, owner: 'none', confirm: true }).body.params.assignee_id, 'none');
});

test('tenants (API and MCP): another workspace key cannot read, note, task, complete or reassign this deal', async () => {
  const a = await account(); const b = await account();
  await tool(a, { run: true, action: 'add-deal-note', params: { opportunity_id: a.opp.id, body: 'Secret' } });
  await tool(a, { run: true, action: 'add-deal-task', params: { opportunity_id: a.opp.id, title: 'Secret task' } });
  const taskId = (await one("SELECT id FROM crm_tasks WHERE title='Secret task'")).id;
  // B names A's deal id in B's own project
  const read = await tool(b, { params: { opportunity: a.opp.id } });
  // a read that finds nothing answers 200 with state "error" (every tool page does); it must carry none of A's data
  assert.equal(read.json().state, 'error', read.body.slice(0, 200)); assert.match(read.json().message, /not found/i); assert.doesNotMatch(read.body, /Secret|Roof repair/);
  for (const [action, params] of [['add-deal-note', { body: 'Hacked' }], ['add-deal-task', { title: 'Hacked' }], ['complete-deal-task', { task_id: taskId }], ['save-deal', { title: 'Hacked', assignee_id: b.mate }]]) {
    const r = await tool(b, { run: true, action, params: { opportunity_id: a.opp.id, ...params } });
    assert.equal(r.statusCode, 404, `${action}: ${r.body.slice(0, 160)}`);
  }
  const m = await mcp(b.H, 'crm_deal', { opportunity: Number(a.opp.id) });
  assert.equal(m.body.state, 'error'); assert.doesNotMatch(JSON.stringify(m.body), /Secret|Roof repair/);
  const w = await mcp(b.H, 'crm_deal_note_add', { opportunity_id: Number(a.opp.id), body: 'Hacked', confirm: true });
  assert.equal(w.isError, true);
  assert.equal((await one('SELECT title FROM crm_opportunities WHERE id=?', [a.opp.id])).title, 'Roof repair');
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_notes WHERE body='Hacked'")).n, 0);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_tasks WHERE title='Hacked'")).n, 0);
  assert.equal((await one('SELECT completed_at FROM crm_tasks WHERE id=?', [taskId])).completed_at, null);
  // the GHL shape too
  assert.ok((await b.call('GET', `/api/v1/ghl/opportunities/${a.opp.id}`)).statusCode >= 400);
});
