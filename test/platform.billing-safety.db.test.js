// Cross-check support exceptions with the real billing event and entitlement paths.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { appsFor, appRows } = await import('../src/entitlements.js');
const { applyBillingEvent } = await import('../src/billing.js');
const url='/account/platform';
let app, staff, tenant, tick;
async function make(plan) {
  const email=randomUUID()+'@example.com';
  const {workspaceId,userId}=await createWorkspaceWithOwner({email,password:randomUUID(),workspaceName:'Test account',plan});
  await q('UPDATE users SET email_verified_at=NOW(),totp_enabled_at=NOW() WHERE workspace_id=? AND id=?',[workspaceId,userId]);
  const cookie='rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,mfa:1,exp:Date.now()+3600000});
  return {workspaceId,userId,email,b:createBrowser(app,{cookie})};
}
before(async()=>{
  await ensureTestDb();
  config.platformAdminUserIds=[1234567];
  app=await buildApp({logger:false});
});
beforeEach(async()=>{
  await resetTables();
  staff=await make('internal');
  tenant=await make('pro');
  config.platformAdminUserIds=[staff.userId];
  tick=Date.now()-20000;
});
after(async()=>{await app?.close();await closePool();});

async function event(action,expires=Date.now()+86400000) {
  const result=await applyBillingEvent({email:tenant.email,eventId:randomUUID(),subscriptionId:'sub'+tenant.workspaceId,
    customerId:'cust'+tenant.workspaceId,action,plan:'pro',occurredAt:new Date(tick+=1000),currentPeriodEnd:new Date(expires)});
  assert.equal(result.ignored,false);
  assert.equal(Number(result.workspaceId),tenant.workspaceId);
}
const post=(decision,revision=0,app='field')=>staff.b.post(url+'/access',{app,decision,workspace_id:tenant.workspaceId,
  revision:String(revision),hours:'1',confirm:'1',reason:'Case 407'});
async function verify(expected) {
  assert.equal((await appsFor(tenant.workspaceId)).has('field'),expected);
  const page=await staff.b.get(url+'?workspace_id='+tenant.workspaceId);
  assert.equal(page.statusCode,200);
  const item=page.body.split('data-app="field"')[1].split('</article>')[0];
  assert.ok(item.includes('data-effective="'+(expected?'on':'off')+'"'));
  return item;
}

test('an earlier allow cannot undo a payment failure or cancellation, and recovery uses the current billing row',async()=>{
  await event('purchase');
  assert.equal((await post('allow')).statusCode,303);
  await event('payment_failed');
  assert.match(await verify(false),/Billing lock/);
  const page=await tenant.b.get('/settings/apps');
  assert.equal(page.statusCode,200);
  const field=page.body.split('data-app="field"')[1].split('</article>')[0];
  assert.doesNotMatch(field,/Temporary access/);
  assert.match(field,/Payment past due/);
  assert.equal((await post('reset',1)).statusCode,303);
  assert.equal((await post('allow',2)).statusCode,409);
  await event('reactivate');
  await verify(true);
  assert.equal((await post('allow',2)).statusCode,303);
  await event('cancel');
  await verify(false);
  assert.deepEqual(await appsFor(tenant.workspaceId),new Set(['seo']));
  const [row]= (await appRows(tenant.workspaceId)).filter(row=>row.app==='field');
  assert.equal(row.status,'canceled');
  assert.equal(row.subscription_id,'sub'+tenant.workspaceId);
});

test('an elapsed paid period blocks a new allow without deleting provider history',async()=>{
  await event('purchase',Date.now()-2000);
  assert.equal((await post('allow')).statusCode,409);
  assert.match(await verify(false),/Billing lock/);
  const count=await one("SELECT COUNT(*) n FROM platform_access_events WHERE workspace_id=? AND target_workspace_id=? AND action='allow'",[staff.workspaceId,tenant.workspaceId]);
  assert.equal(Number(count.n),0);
  await event('renew');
  await verify(true);
});

test('expired grants do not become an empty table and fall back to the paid plan',async()=>{
  await q('UPDATE workspace_apps SET ends_at=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE workspace_id=?',[tenant.workspaceId]);
  assert.deepEqual(await appsFor(tenant.workspaceId),new Set());
  assert.equal((await post('allow')).statusCode,409);
  const other=await make('pro');
  assert.deepEqual(await appsFor(other.workspaceId),new Set(['seo','crm','field']));
});

test('a live pause wins through renewals, a valid manual exception still works, and disabling the console removes it',async()=>{
  await event('purchase');
  assert.equal((await post('pause')).statusCode,303);
  assert.equal((await post('allow',0,'books')).statusCode,303);
  await event('renew');
  await verify(false);
  assert.equal((await appsFor(tenant.workspaceId)).has('books'),true);
  config.platformAdminUserIds=[];
  assert.deepEqual(await appsFor(tenant.workspaceId),new Set(['seo','crm','field']));
  assert.equal((await staff.b.get(url)).statusCode,403);
});
