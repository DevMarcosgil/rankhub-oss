import { before,after,test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { load } from 'cheerio';
import { createBrowser,ensureTestDb,resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const { buildApp }=await import('../src/app.js');
const { q,closePool }=await import('../src/db.js');
const { createWorkspaceWithOwner,signSession }=await import('../src/auth.js');
const { setWorkspaceApps }=await import('../src/entitlements.js');
const { setView }=await import('../src/ui/library.js');
const { createRole,setUserRole }=await import('../src/field/team.js');
const { createContactTx }=await import('../src/crm/store.js');
const { businessDay }=await import('../src/field/store.js');
const { createProperty,readProperty,updateUnit,setRoleProperties }=await import('../src/pm/properties.js');
const { addDays,activateLease,addRentStep,createLease,endLease }=await import('../src/pm/leases.js');
const today=businessDay().date;
let app;
const browser=(wid,uid)=>createBrowser(app,{cookie:'rh_session='+signSession({wid,uid,sv:0,exp:Date.now()+3600000})});
before(async()=>{ await resetTables(); app=await buildApp({logger:false}); });
after(async()=>{ await app?.close(); await closePool(); });

async function portfolio() {
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'example12345',workspaceName:'Rentals',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Compare','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId};
  const resident=await createContactTx(s,{name:'Never expose this renter',email:'private@example.org'});
  const url='/pm/rent-comparison?project='+projectId;
  return {...s,resident,b:browser(workspaceId,userId),url,report:id=>url+'&format=json&unit='+id};
}

async function housing(s,name,labels,property={}) {
  const p=await createProperty(s,{name,unit_labels:labels.join('\n'),city:'Richmond',state:'KY',
    postal:'40475',address_line1:'123 Private Avenue',notes:'Confidential note',...property});
  const units=(await readProperty(s,p.id)).units;
  for(const u of units) await updateUnit(s,{unit_id:u.id,revision:u.revision,beds:2,baths:'1.5',sqft:1000,market_rent:'8765'});
  return {property:p.id,ids:units.map(u=>u.id)};
}

async function rent(s,id,amount,{start=-30,end,draft=false}={}) {
  const lease=await createLease(s,{unit_id:id,tenant_contact_id:s.resident.id,start_on:addDays(today,start),
    end_on:end==null?'':addDays(today,end),rent:String(amount)});
  if(!draft) await activateLease(s,{lease_id:lease.id});
  return lease.id;
}

test('median uses current terms and dated rent steps, excludes the selected unit, and renders in Classic and ROS',async()=>{
  const s=await portfolio();
  const {ids:[unit,a,b,c,d]}=await housing(s,'Maple & Elm',['A','B','C','D','E']);
  await rent(s,unit,'1200');
  const stepped=await rent(s,a,'910');
  await addRentStep(s,{lease_id:stepped,effective_on:today,rent:'1450.50'});
  await addRentStep(s,{lease_id:stepped,effective_on:addDays(today,1),rent:'4000'});
  await rent(s,b,1300,{end:0});
  await rent(s,c,1600);
  const read=async()=>s.b.get(s.report(unit));
  const first=await read();
  assert.equal(first.statusCode,200,first.body.slice(0,150));
  const data=first.json();
  assert.deepEqual([data.today,data.sampleSize,data.propertyCount,data.target.currentCents],[today,3,1,120000]);
  assert.deepEqual(data.comparison,{medianCents:145050,lowCents:130000,highCents:160000});
  assert.doesNotMatch(first.body,/Never expose|private@example|Private Avenue|Confidential|8765|leaseId|contact_id|qr_token/);
  await rent(s,d,'1550.51');
  assert.equal((await read()).json().comparison.medianCents,150051);
  for(const mode of ['classic','app']){
    await setView(s.workspaceId,s.userId,mode);
    const response=await s.b.get(s.url+'&unit='+unit);
    assert.equal(response.statusCode,200,response.body.slice(0,150));
    assert.match(response.headers['cache-control'],/no-store/);
    assert.match(response.body,mode==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    const $=load(response.body);
    assert.equal($('.pm-comparison select[name=unit]').val(),String(unit));
    assert.match($('.pm-comparison [data-median]').text(),/\$1,500\.51/);
    assert.equal($('.pm-comparison form[method=post]').length,0);
    assert.doesNotMatch($('.pm-comparison').text(),/Never expose|Private Avenue|Confidential|8,765/);
  }
  const unchanged=(await q('SELECT market_rent_cents FROM pm_units WHERE id=?',[unit]))[0];
  assert.equal(Number(unchanged.market_rent_cents),876500);
});

test('insufficient data fails closed without expanding the area, sample, dates or home type',async()=>{
  const s=await portfolio();
  const empty=await s.b.get(s.url);
  assert.equal(empty.statusCode,200);
  assert.match(empty.body,/No residential units/);
  const {ids:[target,a,b,c,d,e,f,g,h,i]}=await housing(s,'Oak',['A','B','C','D','E','F','G','H','I','J']);
  const attrs=async(id,fields)=>updateUnit(s,{unit_id:id,...fields});
  await attrs(a,{sqft:800});
  await attrs(b,{sqft:1200});
  await attrs(c,{sqft:1201});
  await attrs(d,{beds:3});
  await attrs(e,{baths:1});
  for(const id of [a,b,c,d,e]) await rent(s,id,990);
  await rent(s,f,999,{draft:true});
  await rent(s,g,999,{end:-1});
  await rent(s,h,999,{start:1});
  const ended=await rent(s,i,999);
  await endLease(s,{lease_id:ended});
  for(const p of [{city:'Elsewhere'},{state:'VA'},{kind:'commercial'},{status:'inactive'}]) {
    const {ids}=await housing(s,'Excluded '+Object.values(p)[0],['A'],p);
    await rent(s,ids[0],1000);
  }
  const small=await s.b.get(s.report(target));
  assert.equal(small.statusCode,200,small.body.slice(0,180));
  assert.deepEqual([small.json().sampleSize,small.json().comparison,small.json().target.currentCents],[2,null,null]);
  assert.doesNotMatch(small.body,/99000|99900|medianCents|lowCents|highCents/);
  const html=await s.b.get(s.url+'&unit='+target);
  assert.match(html.body,/Need at least 3/);
  assert.equal(load(html.body)('[data-median]').length,0);
  // A stale notice and a pair of conflicting live leases stop contributing.
  await q("UPDATE pm_leases SET status='notice',move_out_on=? WHERE unit_id=?",[today,a]);
  assert.equal((await s.b.get(s.report(target))).json().sampleSize,2);
  await q('UPDATE pm_leases SET move_out_on=? WHERE unit_id=?',[addDays(today,-1),a]);
  const duplicate=await rent(s,b,1800,{draft:true});
  await q("UPDATE pm_leases SET status='active' WHERE id=?",[duplicate]);
  assert.equal((await s.b.get(s.report(target))).json().sampleSize,0);
  await attrs(target,{beds:'',sqft:''});
  const incomplete=(await s.b.get(s.report(target))).json();
  assert.deepEqual(incomplete.missing,['bedrooms','floor area']);
  assert.equal(incomplete.comparison,null);
});

test('both formats restrict role, assignment, workspace, project, extra filters and application access',async()=>{
  const s=await portfolio();
  const other=await portfolio();
  const {property,ids:[target,a,b]}=await housing(s,'Assigned',['A','B','C']);
  const {ids:[hidden]}=await housing(s,'Unassigned',['A']);
  for(const id of [a,b,hidden]) await rent(s,id,'1299');
  const grants=['properties.view','leases.view','money.view'];
  const login=async permissions=>{
    const id=(await q("INSERT INTO users (workspace_id,email,name,password_hash,role,email_verified_at) VALUES (?,?,'Reader','disabled','member',NOW())",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
    const role=await createRole(s,{name:'Compare '+id,permissions:[...permissions,'properties.assigned_only']});
    await setUserRole(s,{user_id:id,role_id:role.id});
    await setRoleProperties(s,{role_id:role.id,property_ids:String(property)});
    return browser(s.workspaceId,id);
  };
  const allowed=await login(grants);
  const blocked=await login(['properties.view','leases.view']);
  const limited=await login([...grants,'pay.products']);
  const project=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example.org')",[s.workspaceId])).insertId;
  assert.equal((await s.b.get(s.report(target))).json().sampleSize,3);
  const assigned=await allowed.get(s.report(target));
  assert.equal(assigned.statusCode,200,assigned.body.slice(0,180));
  assert.deepEqual([assigned.json().sampleSize,assigned.json().comparison],[2,null]);
  for(const suffix of ['','&format=json']) {
    const url=s.url+'&unit='+target+suffix;
    assert.equal((await blocked.get(url)).statusCode,403);
    assert.equal((await limited.get(url)).statusCode,403);
    assert.equal((await other.b.get(url)).statusCode,404);
    assert.equal((await allowed.get(s.url+'&unit='+hidden+suffix)).statusCode,404);
    assert.doesNotMatch((await allowed.get(url)).body,/Unassigned/);
    assert.equal((await s.b.get('/pm/rent-comparison?project='+project+'&unit='+target+suffix)).statusCode,404);
  }
  for(const bad of ['&unit=0','&unit=1.5','&unit=1&unit=2','&age=55','&format=csv'])
    assert.equal((await s.b.get(s.url+bad)).statusCode,400);
  await setWorkspaceApps(s.workspaceId,['pm'],{source:'owner',status:'canceled'});
  assert.equal((await s.b.get(s.report(target))).statusCode,403);
});
