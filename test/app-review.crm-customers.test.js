process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';
process.env.UI_APP_LIBRARY = '1';

import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {dbAvailable, resetTables, createBrowser} from './helpers.js';

const {q, one, closePool} = await import('../src/db.js');
const {createWorkspaceWithOwner, signSession} = await import('../src/auth.js');
const {buildApp} = await import('../src/app.js');
const {setWorkspaceApps, APP_KEYS} = await import('../src/entitlements.js');

let app, browser, workspaceId, project;
before(async () => {
  assert.ok(await dbAvailable());
  await resetTables();
  const owner = await createWorkspaceWithOwner({
    plan:'pro', workspaceName:'Customer fixture', email:'owner@example.com', password:'fixture-only-password',
  });
  workspaceId = owner.workspaceId;
  await setWorkspaceApps(workspaceId, APP_KEYS);
  project = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Test','fixture.example')",[workspaceId])).insertId);
  app = await buildApp({logger:false});
  const cookie = 'rh_session='+signSession({uid:owner.userId,wid:workspaceId,sv:0,exp:Date.now()+86400000});
  browser = createBrowser(app,{cookie});
  await browser.get('/login');
});
after(async () => { await app?.close(); await closePool(); });

test('ROS customer form writes address and notes on the same Classic contact', async () => {
  const payload = {project,name:'Pat Owner',phone:'859-555-0112',address:'112 Main St',notes:'Use side gate.'};
  const res = await browser.post('/ros/customers/new',payload);
  assert.equal(res.statusCode,303);
  const id = Number(res.headers.location.match(/\/customers\/(\d+)/)?.[1]);
  assert.ok(id);
  const row = await one('SELECT address_line1,description FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?',[id,workspaceId,project]);
  assert.equal(row.address_line1,payload.address);
  assert.equal(row.description,payload.notes);
  const detail = await browser.get(res.headers.location);
  assert.equal(detail.statusCode,200);
  assert.match(detail.body,/112 Main St/);
});

test('quick add saves the address and makes the new customer searchable by it', async () => {
  const payload = {project,name:'Sam Owner',phone:'859-555-0113',address:'62 River Way'};
  const res = await browser.post('/api/ros/v2/customers',payload);
  assert.equal(res.statusCode,200);
  const {customer} = res.json();
  assert.equal(customer.address,payload.address);
  const found = await browser.get('/api/ros/v2/customers?project='+project+'&q=River');
  assert.equal(found.statusCode,200);
  assert.deepEqual(found.json().cards.map(c=>c.id),[customer.id]);
  const href = found.json().cards[0].href;
  assert.equal(href,'/ros/customers/'+customer.id+'?project='+project);
  assert.match((await browser.get(href)).body,/62 River Way/);
});

test('both customer forms and the server enforce the same address limit without silent data loss', async () => {
  const res = await browser.post('/api/ros/v2/customers',{project,name:'Long Address',phone:'859-555-0114',address:'R'.repeat(161)});
  assert.equal(res.statusCode,400);
  assert.equal(await one("SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND name='Long Address'",[workspaceId,project]),null);
  for (const path of ['/ros/customers','/ros/customers/new']) {
    const page = await browser.get(path+'?project='+project);
    assert.match(page.body,/<input[^>]*name="address"[^>]*maxlength="160"/);
  }
});
