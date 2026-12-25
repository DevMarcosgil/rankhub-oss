import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { registerHooks } from 'node:module';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.TELEPHONY_RUNBOOK='1';
// Exercise the effective-access veto even on branches without the platform
// override migration. Only the runbook's reader can lose access here. Its
// underlying grants, the app middleware and all SQL still use the real DB.
const runbookUrl=new URL('../src/launch/phone-runbook.js',import.meta.url).href;
const entitlementHook=registerHooks({
  resolve(specifier,context,next) {
    const resolved=next(specifier,context);
    if (context.parentURL!==runbookUrl || specifier!=='../entitlements.js') return resolved;
    const wrapper=`import { appsFor as read } from ${JSON.stringify(resolved.url)};
      export async function appsFor(id,...args) {
        const apps=await read(id,...args);
        if (id===globalThis[Symbol.for('runbook.test.paused')]) apps.delete('crm');
        return apps;
      }`;
    return {url:'data:text/javascript,'+encodeURIComponent(wrapper),shortCircuit:true};
  },
});
const { buildApp }=await import('../src/app.js').finally(()=>entitlementHook.deregister());
const { applyBillingEvent }=await import('../src/billing.js');
const { q,one,closePool }=await import('../src/db.js');
const { config }=await import('../src/config.js');
const { createWorkspaceWithOwner,signSession }=await import('../src/auth.js');
const { saveProjectConnection }=await import('../src/connections.js');
const route='/settings/phone-runbook';
let app, operator, target;
const sid=kind=>kind+randomBytes(16).toString('hex');
const account=sid('AC'), token=randomUUID(), num=sid('PN'), hook=sid('');
const brand=sid('BN'), service=sid('MG'), phone='+18595550191';
const orig=globalThis.fetch;
const requests=[];
const keys=['subaccount','credentials','number','global','sms','brand','campaign'];
const states=page=>Object.fromEntries([...page.body.matchAll(/data-step="([a-z]+)" data-state="([a-z]+)"/g)].map(m=>[m[1],m[2]]));
function privateOnly(page) {
  for (const value of [token,account,num,hook,brand,service,phone]) assert.ok(!page.body.includes(value));
  assert.match(page.headers['cache-control'],/no-store/);
}
async function make(plan) {
  const email=randomUUID()+'@example.com';
  const {workspaceId,userId}=await createWorkspaceWithOwner({email,password:randomUUID(),workspaceName:'Synthetic',plan});
  const {insertId:projectId}=await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[workspaceId,'Shop',randomUUID()+'.example']);
  const cookie='rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000});
  return {workspaceId,userId,projectId,email,cookie,b:createBrowser(app,{cookie})};
}
const inputs=()=>({workspace_id:target.workspaceId,project_id:target.projectId});
const url=()=>route+'?'+new URLSearchParams(inputs());
const verify=(extra={})=>operator.b.post(route,{...inputs(),action:'verify',...extra});
const saved=()=>one('SELECT * FROM va_telephony_provisioning WHERE workspace_id=? AND project_id=?',[target.workspaceId,target.projectId]);
async function membership(role='admin') {
  await q('INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,?)',[target.workspaceId,operator.userId,role]);
}
async function provision() {
  const {workspaceId:w,projectId:p}=target;
  await saveProjectConnection(w,p,'twilio',{account_sid:account,auth_token:token});
  const {insertId}=await q("INSERT INTO crm_phone_numbers (workspace_id,project_id,e164,provider_sid,token,source) VALUES (?,?,?,?,?,'purchased')",[w,p,phone,num,hook]);
  await q('INSERT INTO crm_phone_switches (workspace_id,sms_live) VALUES (?,1)',[w]);
  for (const [kind,id] of [['a2p_brand',brand],['a2p_campaign',service]]) {
    await q("INSERT INTO crm_phone_registrations (workspace_id,project_id,kind,status,provider_sid) VALUES (?,?,?,'approved',?)",[w,p,kind,id]);
  }
  return insertId;
}
before(async()=>{ await ensureTestDb();app=await buildApp({logger:false}); });
beforeEach(async()=>{
  await resetTables();
  requests.length=0;
  globalThis.fetch=async(url,opts)=>{requests.push(opts.method);throw Error('private response omitted');};
  config.crm.twilioEnabled=false;config.crm.sendEnabled=false;
  config.supportAccessEmails=[];
  operator=await make('internal');target=await make('pro');
  config.owner.email=operator.email;
});
after(async()=>{globalThis.fetch=orig;await app?.close();await closePool();});

test('operator can only inspect an exact authorized customer project with CRM',async()=>{
  assert.equal((await operator.b.get(url())).statusCode,404);
  assert.equal((await target.b.get(url())).statusCode,403);
  await membership();
  const page=await operator.b.get(url());
  assert.equal(page.statusCode,200);
  assert.deepEqual(Object.keys(states(page)),keys);
  assert.ok(Object.values(states(page)).every(x=>x==='waiting'));
  assert.equal(await saved(),null);
  privateOnly(page);
  assert.equal((await operator.b.get(route+'?workspace_id='+target.workspaceId+'&project_id='+operator.projectId)).statusCode,404);
  assert.equal((await operator.b.get(url()+'&project_id=1')).statusCode,400);
  assert.equal((await operator.b.get(route+'?workspace_id='+target.workspaceId)).statusCode,400);
  await q("UPDATE workspace_apps SET status='past_due' WHERE workspace_id=? AND app='crm'",[target.workspaceId]);
  assert.equal((await operator.b.get(url())).statusCode,404);
  assert.deepEqual(requests,[]);
});

test('ordinary internal owners, member-only access, and expired support grants do not qualify',async()=>{
  await membership('member');
  assert.equal((await operator.b.get(url())).statusCode,404);
  config.supportAccessEmails=[operator.email];
  await q("INSERT INTO support_access_grants (workspace_id, grantee_user_id,level,granted_by,expires_at) VALUES (?,?,'admin',?,DATE_ADD(NOW(),INTERVAL 1 HOUR))",
    [target.workspaceId,operator.userId,target.userId]);
  assert.equal((await operator.b.get(url())).statusCode,200);
  config.owner.email='';
  assert.equal((await operator.b.get(url())).statusCode,403);
  config.owner.email=operator.email;
  await q('UPDATE support_access_grants SET expires_at=DATE_SUB(NOW(),INTERVAL 1 HOUR) WHERE workspace_id=? AND grantee_user_id=?',[target.workspaceId,operator.userId]);
  assert.equal((await operator.b.get(url())).statusCode,404);
});

test('local records cannot impersonate carrier verification or turn on global settings',async()=>{
  await membership();
  await provision();
  const page=await operator.b.get(url());
  assert.equal(page.statusCode,200);
  privateOnly(page);
  assert.deepEqual(states(page),{subaccount:'waiting',credentials:'verified',number:'recorded',global:'waiting',sms:'verified',brand:'recorded',campaign:'recorded'});
  assert.equal((await verify()).statusCode,409);
  assert.deepEqual(requests,[]);
  assert.equal(config.crm.twilioEnabled,false);
  assert.equal(config.crm.sendEnabled,false);
  assert.equal(await saved(),null);
});

test('verification requires CSRF and does not accept credentials, status, number overrides or a missing seal',async()=>{
  await membership();
  config.crm.twilioEnabled=true;
  const forged=await app.inject({method:'POST',url:route,headers:{cookie:operator.cookie},payload:{...inputs(),action:'verify'}});
  assert.equal(forged.statusCode,403);
  assert.match(forged.body,/csrf/i);
  for (const extra of [{step_live_test_passed:'1'},{number_id:'0'},{account_sid:account},{action:'buy'}]) {
    assert.equal((await verify(extra)).statusCode,400);
  }
  assert.equal((await verify()).statusCode,409);
  assert.equal(await saved(),null);
  assert.deepEqual(requests,[]);
});

test('a failed provider check leaves no optimistic approvals or sensitive audit detail',async()=>{
  await membership();
  await provision();
  config.crm.twilioEnabled=true;
  const page=await verify();
  assert.equal(page.statusCode,200);
  privateOnly(page);
  assert.deepEqual(requests,['GET']);
  const status=await saved();
  assert.equal(status.connection_state,'check_failed');
  assert.equal(Number(status.step_a2p_10dlc),0);
  assert.equal(Number(status.step_live_test_passed),0);
  assert.equal(status.phone_number_masked,null);
  const logs=await q('SELECT * FROM va_superadmin_audit_log WHERE target_workspace_id=?',[target.workspaceId]);
  assert.ok(logs.some(x=>x.action_type==='phone.verify'));
  for (const value of [token,account,num,hook,brand,service,phone,'private response']) assert.ok(!JSON.stringify(logs).includes(value));
});

test('disabled flag mounts no runbook and Settings hides the link',async()=>{
  assert.equal(config.telephonyRunbook,true);
  config.telephonyRunbook=false;
  let off;
  try {
    off=await buildApp({logger:false});
    assert.equal(off.hasRoute({method:'GET',url:route}),false);
    assert.equal(off.hasRoute({method:'POST',url:route}),false);
    const page=await createBrowser(off,{cookie:operator.cookie}).get('/settings/apps');
    assert.equal(page.statusCode,200);
    assert.ok(!page.body.includes(route));
  } finally {await off?.close();config.telephonyRunbook=true;}
});

function carrier(callback) {
  globalThis.fetch=async(url,opts)=>{
    requests.push(opts.method);
    if (callback) await callback(url);
    const common={account_sid:account};
    const base=config.appUrl+'/hooks/phone/'+hook;
    if (url.endsWith('/'+account+'.json')) return Response.json({sid:account,owner_account_sid:sid('AC'),status:'active'});
    if (url.includes('/IncomingPhoneNumbers/')) return Response.json({...common,sid:num,phone_number:phone,status:'in-use',
      capabilities:{sms:true,voice:true},voice_url:base+'/voice',voice_method:'POST',sms_url:base+'/sms',sms_method:'POST',
      status_callback:base+'/status',status_callback_method:'POST'});
    if (url.endsWith('/'+brand)) return Response.json({...common,sid:brand,status:'APPROVED'});
    if (url.endsWith('/Compliance/Usa2p')) return Response.json({compliance:[{...common,sid:sid('QE'),
      messaging_service_sid:service,brand_registration_sid:brand,campaign_status:'VERIFIED'}]});
    if (url.endsWith('/PhoneNumbers/'+num)) return Response.json({...common,sid:num,service_sid:service,phone_number:phone});
    throw Error('unexpected request');
  };
}

test('all verified steps persist without claiming a live test or changing workspace switches',async()=>{
  await membership();
  const id=await provision();
  config.crm.twilioEnabled=true;
  config.crm.sendEnabled=true;
  carrier();
  const page=await verify({number_id:id});
  assert.equal(page.statusCode,200);
  assert.deepEqual(requests,Array(5).fill('GET'));
  privateOnly(page);
  assert.deepEqual(states(page),Object.fromEntries(keys.map(k=>[k,'verified'])));
  const record=await saved();
  assert.equal(record.connection_state,'checks_passed');
  for (const key of ['step_number_attached','step_a2p_10dlc','step_webhooks_registered']) assert.equal(Number(record[key]),1);
  assert.equal(Number(record.step_live_test_passed),0);
  const switches=await one('SELECT sms_live,voice_live FROM crm_phone_switches WHERE workspace_id=?',[target.workspaceId]);
  assert.deepEqual([Number(switches.sms_live),Number(switches.voice_live)],[1,0]);
  const again=await operator.b.get(url());
  assert.equal(states(again).campaign,'recorded');
  assert.equal(requests.length,5);
});

test('loss of operator access during carrier verification prevents saving and disclosing the result',async()=>{
  await membership();
  await provision();
  config.crm.twilioEnabled=true;
  config.crm.sendEnabled=true;
  carrier(async()=>{await q('DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?',[target.workspaceId,operator.userId]);});
  const page=await verify();
  assert.equal(page.statusCode,404);
  assert.equal(await saved(),null);
});

async function paidCrm() {
  const subscriptionId='Sub_'+randomUUID();
  const result=await applyBillingEvent({eventId:randomUUID(),customerId:randomUUID(),subscriptionId,
    email:target.email,action:'purchase',plan:'pro',occurredAt:new Date(),currentPeriodEnd:new Date(Date.now()+3600000)});
  assert.equal(result.workspaceId,target.workspaceId);
  assert.equal(result.status,'active');
  assert.ok(result.apps.includes('crm'));
  return subscriptionId;
}

async function deniedBeforeCarrier() {
  const page=await operator.b.get(url());
  const check=await verify();
  assert.deepEqual([page.statusCode,check.statusCode],[404,404]);
  for (const response of [page,check]) { privateOnly(response); assert.deepEqual(states(response),{}); }
  assert.deepEqual(requests,[]);
  assert.equal(await saved(),null);
}

test('an active CRM row cannot outlive its exact paid subscription or borrow another workspace’s',async()=>{
  await membership();
  await provision();
  config.crm.twilioEnabled=true;
  const sub=await paidCrm();
  const w=target.workspaceId;
  assert.equal((await operator.b.get(url())).statusCode,200);
  for (const [status,end] of [['past_due',new Date(Date.now()+3600000)],['canceled',new Date(Date.now()+3600000)],
    ['active',new Date(Date.now()-1000)],['active',null]]) {
    await q("UPDATE billing_subscriptions SET status=?,current_period_end=? WHERE workspace_id=? AND provider='ghl' AND subscription_id=?",[status,end,w,sub]);
    await deniedBeforeCarrier();
  }
  await q("UPDATE billing_subscriptions SET current_period_end=DATE_ADD(NOW(3),INTERVAL 1 HOUR) WHERE workspace_id=? AND provider='ghl' AND subscription_id=?",[w,sub]);
  assert.equal((await operator.b.get(url())).statusCode,200);
  const other=await make('pro');
  const foreign='Sub_'+randomUUID();
  await applyBillingEvent({eventId:randomUUID(),customerId:randomUUID(),subscriptionId:foreign,
    email:other.email,action:'purchase',plan:'pro',occurredAt:new Date(),currentPeriodEnd:new Date(Date.now()+3600000)});
  for (const [provider,id] of [['ghl',foreign],['ghl',sub.toLowerCase()],['stripe',sub],['ghl',null],[null,sub]]) {
    await q("UPDATE workspace_apps SET provider=?,subscription_id=? WHERE workspace_id=? AND app='crm'",[provider,id,w]);
    await deniedBeforeCarrier();
  }
});

test('a paused effective entitlement vetoes even a paid, active CRM row',async t=>{
  await membership();
  await provision();
  config.crm.twilioEnabled=true;
  await paidCrm();
  assert.equal((await operator.b.get(url())).statusCode,200);
  const key=Symbol.for('runbook.test.paused');
  t.after(()=>{delete globalThis[key];});
  globalThis[key]=target.workspaceId;
  await deniedBeforeCarrier();
});

for (const loss of ['period expiry','pause']) {
  test('CRM '+loss+' during verification prevents returning or persisting carrier results',async t=>{
    await membership();
    await provision();
    config.crm.twilioEnabled=true;
    config.crm.sendEnabled=true;
    const sub=await paidCrm();
    const key=Symbol.for('runbook.test.paused');
    t.after(()=>{delete globalThis[key];});
    carrier(async()=>{
      if (requests.length!==1) return;
      if (loss==='pause') globalThis[key]=target.workspaceId;
      else await q("UPDATE billing_subscriptions SET current_period_end=DATE_SUB(NOW(3),INTERVAL 1 SECOND) WHERE workspace_id=? AND provider='ghl' AND subscription_id=?",[target.workspaceId,sub]);
    });
    const page=await verify();
    assert.equal(page.statusCode,404);
    assert.ok(requests.length>0);
    privateOnly(page);
    assert.deepEqual(states(page),{});
    assert.equal(await saved(),null);
    const audit=await q("SELECT action_type FROM va_superadmin_audit_log WHERE target_workspace_id=? AND action_type IN ('phone.check_requested','phone.verify')",[target.workspaceId]);
    assert.deepEqual(audit.map(row=>row.action_type),['phone.check_requested']);
  });
}
