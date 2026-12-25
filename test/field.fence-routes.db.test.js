import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
let app, owner, outsider, member;

before(async () => {
  await resetTables();
  app = await buildApp({ logger:false });
  function session(account, project) {
    const { userId:uid, workspaceId:wid } = account;
    const cookie = 'rh_session=' + signSession({ uid, wid, sv:0, exp:Date.now()+3600000 });
    const b = createBrowser(app,{cookie});
    const url = '/ros/grow/fence?project=' + project;
    const post = (action,fields={}) => b.post(url, { project:String(project), action, unit:'ft',
      wastePct:'10', panelWidth:'8', count:'1', label_0:'Back', length_0:'32', ...fields });
    return { b, uid, wid, url, project, post };
  }
  async function create(name) {
    const account = await createWorkspaceWithOwner({ email:name+'@example.org', password:'temporary1!test',
      workspaceName:name, plan:'internal' });
    await setWorkspaceApps(account.workspaceId,APP_KEYS);
    const project = await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')",[account.workspaceId,name]);
    return session(account,project.insertId);
  }
  owner = await create('Fence');
  outsider = await create('Far');
  const user = await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Rae','disabled','member')",
    [owner.wid,'rae@example.org']);
  member = session({ userId:user.insertId, workspaceId:owner.wid },owner.project);
});
after(async () => { await app?.close(); await closePool(); });

test('Classic and ROS show identical measurements, server previews and local exports', async () => {
  for (const view of ['classic','app']) {
    await setView(owner.wid, owner.uid, view);
    const page = await owner.b.get(owner.url);
    assert.equal(page.statusCode,200,page.body.slice(0,200));
    assert.match(page.body,view==='classic'?/id="classic-navigation"/:/data-shell="ros"/);
    assert.match(page.body,/Fence measurements/);
    assert.match(page.headers['cache-control'],/no-store/);
    assert.equal(load(page.body)('form#fence-form').attr('action'),owner.url);
    const add = await owner.post('add');
    assert.equal(load(add.body)('[name="length_1"]').length,1);
    const preview = await owner.post('preview',{ label_0:'<script>alert(1)</script>' });
    assert.equal(preview.statusCode,200);
    assert.doesNotMatch(preview.body,/<script>alert\(1\)/);
    assert.equal(load(preview.body)('[data-total="orderPanels"]').text().trim(),'5');
    const csv = await owner.post('csv',{ label_0:'=INJECT()' });
    assert.equal(csv.statusCode,200);
    assert.match(csv.headers['content-type'],/^text\/csv/);
    assert.match(csv.body,/'=INJECT\(\)/);
    const plan = await owner.post('save');
    assert.equal(plan.statusCode,200);
    assert.match(plan.headers['content-disposition'],/attachment/);
    assert.equal(plan.json().runs[0].length,32);
    assert.ok(!('project' in plan.json()));
  }
});

test('no stale export or supplier operation and no member or cross-workspace access', async () => {
  assert.equal((await owner.post('csv',{gateWidth_0:'34'})).statusCode,400);
  assert.equal((await owner.post('order')).statusCode,400);
  assert.equal((await owner.b.get('/ros/grow/fence')).statusCode,404);
  assert.equal((await outsider.b.get(owner.url)).statusCode,404);
  assert.equal((await owner.post('save',{project:String(outsider.project)})).statusCode,404);
  assert.equal((await member.b.get(member.url)).statusCode,403);
  assert.equal((await member.post('csv')).statusCode,403);
});
