// test/field.creation-source.test.js — RX-w1-15: field_jobs.creation_source is written in the job's own INSERT, by the path that made it.
// Import and sheet-sync rows, the Instant Estimator, the public request page, REST API v1 / MCP (board create, create from
// template, new job from a contact) and the board form (explicit value) are checked here, plus Roofr's source names.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-creation-source-'));
process.env.FILE_STORAGE_DIR = STORE;
delete process.env.GEOCODE_ENABLED;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const E = await import('../src/field/estimator.js');
const { applySheetImport } = await import('../src/field/import.js');
const requests = await import('../src/field/requests.js');
const org = await import('../src/field/jobs-org.js');
const crm = await import('../src/crm/store.js');
const bv = await import('../src/field/board-view.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, pid: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}
const via = async id => (await one('SELECT creation_source AS s FROM field_jobs WHERE id=?', [id])).s;

test('a job made by a person is "user"; an unknown or blank creation_source falls back to "user"', async () => {
  const t = await tenant('u@cs.test');
  assert.equal(await via((await field.createJobTx(t.scope, { customer_name: 'Ann Lee' })).id), 'user');
  assert.equal(await via((await field.createJobTx(t.scope, { customer_name: 'Bo Lee', creation_source: 'nonsense' })).id), 'user');
});

test('createJob writes a named creation_source in the INSERT (zapier, voice, measurement)', async () => {
  const t = await tenant('n@cs.test');
  for (const s of ['zapier', 'voice', 'measurement']) assert.equal(await via((await field.createJobTx(t.scope, { customer_name: `Cy ${s}`, creation_source: s })).id), s);
});

test('a sheet-sync row (source "sheet", the Roofing Books pull) is "import"', async () => {
  const t = await tenant('s@cs.test');
  assert.equal(await via((await field.createJobTx(t.scope, { customer_name: 'Sy Sheetly', source: 'sheet' })).id), 'import');
});

test('sheet import rows are "import"', async () => {
  const t = await tenant('i@cs.test');
  const yy = String(field.businessDay().yy).padStart(2, '0');
  const csv = ['Company,Status,Date Recieved,Job ID,Customer Name', `CRR,Paid,7/20/2026,${yy}-76-Quillfeather,Tom Quillfeather`].join('\r\n');
  assert.equal((await applySheetImport(t.scope, { tab: 'master', csv })).counts.create, 1);
  assert.equal((await one('SELECT creation_source AS s FROM field_jobs WHERE job_code=?', [`${yy}-76-Quillfeather`])).s, 'import');
});

test('the Instant Estimator job card is "instant_estimator"', async () => {
  const t = await tenant('e@cs.test');
  const l = await E.createEstimator(t.scope, { name: 'Website estimate' });
  const body = { request_key: crypto.randomUUID(), name: 'Hannah Homeowner', email: 'h@homes.example', phone: '555-0100', address: '1427 Maple Lane, Richmond, KY 40475', material: 'tpo', pitch_band: 'low', stories: '1' };
  const r = await createBrowserless(l.token, body);
  assert.equal(r.statusCode, 200, r.body);
  const sub = await one('SELECT job_id FROM field_estimator_submissions WHERE estimator_id=?', [l.id]);
  assert.ok(sub?.job_id, 'a job card was made');
  assert.equal(await via(sub.job_id), 'instant_estimator');
});
const createBrowserless = (token, payload) => createBrowser(app).post(`/estimate/${token}`, payload);

test('a job made from a public request page is "website"; a staff-entered request is "user"', async () => {
  const t = await tenant('r@cs.test');
  const page = await q("INSERT INTO field_requests (workspace_id, project_id, source, status, name, address, request_key) VALUES (?,?,'page','open','Pat Page','1 Elm St','k1')", [t.workspaceId, t.pid]);
  const staff = await q("INSERT INTO field_requests (workspace_id, project_id, source, status, name, address, request_key) VALUES (?,?,'staff','open','Sam Staff','2 Elm St','k2')", [t.workspaceId, t.pid]);
  const a = await requests.convertRequest(t.scope, { request_id: page.insertId });
  const b = await requests.convertRequest(t.scope, { request_id: staff.insertId });
  assert.equal(await via(a.job_id), 'website');
  assert.equal(await via(b.job_id), 'user');
});

// One signed-up account with a full API key. call() posts to REST API v1; mcp() goes through the MCP run_tool dispatcher.
async function apiAccount(email) {
  const b = createBrowser(app);
  await b.post('/signup', { email, password: 'longenough123', name: 'Api', workspace: 'Api Co' });
  await b.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  await q('UPDATE workspaces SET plan = "internal"');
  await q("INSERT IGNORE INTO workspace_apps (workspace_id, app, status, source) SELECT id, 'field', 'active', 'internal' FROM workspaces");
  const mint = await b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0]; assert.ok(key);
  const H = { authorization: `Bearer ${key}` };
  const project = await one('SELECT id, workspace_id FROM projects LIMIT 1');
  const user = await one('SELECT id FROM users WHERE email=?', [email]);
  const scope = { workspaceId: Number(project.workspace_id), projectId: Number(project.id), userId: Number(user.id) };
  const call = async (tool, action, params) => {
    const r = await app.inject({ method: 'POST', url: `/api/v1/tools/${tool}`, headers: H, payload: { project: project.id, run: true, confirm: true, action, params } });
    assert.equal(r.statusCode, 200, r.body); assert.ok(!r.json().error, r.body);
    return r;
  };
  const mcp = async (tool, action, params) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool, args: { project: project.id, action, params }, run: true, confirm: true } } } });
    assert.equal(r.statusCode, 200, r.body); assert.ok(!r.json().result.isError, r.body);
    return r;
  };
  const browser = async (tool, payload) => { const r = await b.post(`/${tool}?format=json&project=${project.id}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, project, scope, call, mcp, browser };
}
const viaCode = async surname => (await one('SELECT creation_source AS s FROM field_jobs WHERE job_code LIKE ? ORDER BY id DESC LIMIT 1', [`%-${surname}`])).s;

test('REST API v1 (and MCP, which re-enters it) stamps "api"; an explicit creation_source still wins', async () => {
  const a = await apiAccount('api@cs.test');
  await a.call('field/board', 'create', { customer_name: 'Api Person' });
  assert.equal(await viaCode('Person'), 'api');
  await a.call('field/board', 'create', { customer_name: 'Zap Zapperson', creation_source: 'zapier' });
  assert.equal(await viaCode('Zapperson'), 'zapier');
});

test('REST API v1: an unknown creation_source falls back to "api"; Roofr names are read as ours', async () => {
  const a = await apiAccount('alias@cs.test');
  await a.call('field/board', 'create', { customer_name: 'Nan Nonsense', creation_source: 'nonsense' });
  assert.equal(await viaCode('Nonsense'), 'api');
  await a.call('field/board', 'create', { customer_name: 'Ros Roofrsite', creation_source: 'roofr-site' });
  assert.equal(await viaCode('Roofrsite'), 'website');
  await a.call('field/board', 'create', { customer_name: 'Val Voicelead', creation_source: 'voice-lead' });
  assert.equal(await viaCode('Voicelead'), 'voice');
});

test("Roofr's source names map to ours; an API call with no known source is 'api', a browser form keeps what it sent", () => {
  assert.equal(bv.creationSourceOf('external-api'), 'api');
  assert.equal(bv.creationSourceOf('roofr-site'), 'website');
  assert.equal(bv.creationSourceOf('voice-lead'), 'voice');
  assert.equal(bv.creationSourceOf('instant-estimator'), 'instant_estimator');
  assert.equal(bv.creationSourceOf('measurement-report'), 'measurement');
  assert.equal(bv.creationSourceOf('constructor'), 'user');
  assert.equal(bv.creationSourceForCall({ api: true }, undefined), 'api');
  assert.equal(bv.creationSourceForCall({ api: true }, 'nonsense'), 'api');
  assert.equal(bv.creationSourceForCall({ api: true }, 'Zapier'), 'zapier');
  assert.equal(bv.creationSourceForCall({}, undefined), undefined);
  assert.equal(bv.creationSourceForCall({}, 'website'), 'website');
});

test('a job made from a job template is "api" through REST API v1 and MCP, "user" from the browser board', async () => {
  const a = await apiAccount('tpl@cs.test');
  const tpl = await org.createJobTemplate(a.scope, { name: 'Reroof' });
  await a.call('field/board', 'create-from-template', { template_id: tpl.id, customer_name: 'Tess Templeton' });
  assert.equal(await viaCode('Templeton'), 'api');
  await a.mcp('field/board', 'create-from-template', { template_id: tpl.id, customer_name: 'Mo Mcpherson' });
  assert.equal(await viaCode('Mcpherson'), 'api');
  await a.browser('field/board', { action: 'create-from-template', template_id: tpl.id, customer_name: 'Una Underhill' });
  assert.equal(await viaCode('Underhill'), 'user');
});

test('"New job" on a contact is "api" through REST API v1 and MCP, "user" from the browser', async () => {
  const a = await apiAccount('contact@cs.test');
  await (await import('./helpers.js')).grantTestApps(a.scope.workspaceId, ['crm']);
  const contact = async name => crm.tx(db => crm.createContact(db, a.scope, { name }));
  await a.call('crm/contacts', 'new-job', { contact_id: (await contact('Cal Contactly')).id });
  assert.equal(await viaCode('Contactly'), 'api');
  await a.mcp('crm/contacts', 'new-job', { contact_id: (await contact('Mia Mcpcontact')).id });
  assert.equal(await viaCode('Mcpcontact'), 'api');
  await a.browser('crm/contacts', { action: 'new-job', contact_id: (await contact('Bea Browserly')).id });
  assert.equal(await viaCode('Browserly'), 'user');
});

test('"New job" in the New proposal picker is "api" through REST API v1 and MCP, "user" from the browser', async () => {
  const a = await apiAccount('picker@cs.test');
  await a.call('field/proposals', 'create-job', { customer_name: 'Pip Pickerton' });
  assert.equal(await viaCode('Pickerton'), 'api');
  await a.mcp('field/proposals', 'create-job', { customer_name: 'Max Mcpicker' });
  assert.equal(await viaCode('Mcpicker'), 'api');
  await a.browser('field/proposals', { action: 'create-job', customer_name: 'Bo Browserpick' });
  assert.equal(await viaCode('Browserpick'), 'user');
});

// RX-w1-15 finish: the job's source follows the call that made it, not each path one by one.
const { withFlags } = await import('../src/context.js');

test('a job made during a REST API or MCP call is "api" on every path; an explicit source and an import row still win', async () => {
  const t = await tenant('via@cs.test');
  const inApi = (fn) => withFlags({ via: 'api' }, fn);
  assert.equal(await via((await inApi(() => field.createJobTx(t.scope, { customer_name: 'Vic Viaapi' }))).id), 'api');
  assert.equal(await via((await inApi(() => field.createJobTx(t.scope, { customer_name: 'Zed Viazap', creation_source: 'zapier' }))).id), 'zapier');
  assert.equal(await via((await inApi(() => field.createJobTx(t.scope, { customer_name: 'Ivy Viaimport', source: 'import' }))).id), 'import');
  assert.equal(await via((await field.createJobTx(t.scope, { customer_name: 'Una Viauser' })).id), 'user', 'outside an API call the default is unchanged');
});

test('a deal won during an API call makes an "api" job; won by a person it is "user"', async () => {
  const t = await tenant('won@cs.test');
  await crm.ensurePipeline(t.scope);
  const board = await crm.readPipeline(t.scope, {});
  const open = board.stages.find(x => x.kind === 'open'); const won = board.stages.find(x => x.kind === 'won');
  const win = async (name, wrap) => {
    const c = await crm.createContactTx(t.scope, { name });
    const d = await crm.createOpportunityTx(t.scope, { contact_id: c.id, stage_id: open.id, title: `${name} reroof` });
    await wrap(() => crm.moveOpportunity(t.scope, { opportunity_id: d.id, stage_id: won.id, expected_stage_id: open.id }));
    return (await one('SELECT creation_source AS s FROM field_jobs WHERE opportunity_id=?', [d.id])).s;
  };
  assert.equal(await win('Wes Wonapi', (fn) => withFlags({ via: 'api' }, fn)), 'api');
  assert.equal(await win('Wil Wonuser', (fn) => fn()), 'user');
});
