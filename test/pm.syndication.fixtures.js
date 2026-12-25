import {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp,redactUrl}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Feed manager',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Internal project','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId,base:'/pm/listings?project='+projectId,b:session(userId,workspaceId)};
  const p=await createProperty(s,{name:'Sensitive building',unit_labels:'One\nTwo\nThree'});
  s.units=(await readProperty(s,p.id)).units;
  await q('UPDATE pm_units SET market_rent_cents=114400,beds=2 WHERE workspace_id=? AND project_id=? AND property_id=?',[workspaceId,projectId,p.id]);
  return s;
}
const post=(s,input)=>s.b.post(s.base,{project:String(s.projectId),...input});
async function save(s,input){
  const res=await post(s,input);
  assert.equal(res.statusCode,303,res.body.slice(0,120));
}
const publish=(s,index=0,channel='Partner',headline='Rental '+index)=>save(s,{action:'publish',price:'114400',confirm:'yes',
  duration:'14',headline,channel,unit:s.units[index].id,revision:s.units[index].revision,description:'Contact the leasing office.'});
async function page(s){
  const response=await s.b.get(s.base);
  assert.equal(response.statusCode,200,response.body.slice(0,140));
  return load(response.body);
}
export const allHomes=form=>form.find('[name=listings]').toArray().map(el=>el.attribs.value);
export const partnerHomes=async(s,id)=>allHomes((await page(s))('[data-partner="'+id+'"] [data-refresh]'));
async function options(s,channel='Partner'){
  const form=(await page(s))('form[data-syndicate]').filter((_,f)=>f.attribs['data-syndicate']===channel).first();
  const stamp=form.find('input[name=stamp]').val();
  assert.ok(stamp);
  return {action:'syndicate',listings:allHomes(form),channel,partner:'Example syndicator',duration:'30',stamp,confirm:'yes'};
}
async function issued(s){
  const $=await page(s);
  const card=$('[data-partner]').first();
  const path=new URL(card.find('[data-catalog]').val()).pathname;
  assert.match(path,/^\/share\/rental-feed\/[a-f0-9]{32}\/catalog$/);
  assert.equal(redactUrl(path),'/share/rental-feed/[redacted]/catalog');
  return {path,partnerId:card.attr('data-partner'),revision:card.attr('data-revision')};
}
async function make(s){
  await publish(s);
  await save(s,await options(s));
  return issued(s);
}

export {app,setup,post,save,publish,page,options,issued,make,redactUrl,q,one,setView,setWorkspaceApps};
