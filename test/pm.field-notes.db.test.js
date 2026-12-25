import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const {createProperty,readProperty,setRoleProperties,updateUnit}=await import('../src/pm/properties.js');
const {addDays}=await import('../src/pm/leases.js');
const today=businessDay().date;
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Staff visits','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId,b:session(userId,workspaceId),url:'/pm/field-notes?project='+projectId};
  const p=await createProperty(s,{name:'Confidential Court',unit_labels:'15B,18B'});
  const [unit,other]=(await readProperty(s,p.id)).units;
  return {...s,unit,other};
}
const sheet=()=>({version:1,key:randomUUID(),observed:today,conditions:{kitchen:'leak',bath:'good'}});
const post=(s,input,actor=s.b)=>actor.post(s.url,{project:String(s.projectId),...input});
async function preview(s,data=sheet()){
  const form={action:'preview',unit:String(s.unit.id),payload:JSON.stringify(data)};
  const result=await post(s,form);
  assert.equal(result.statusCode,200,result.body.slice(0,120));
  const $=load(result.body);
  const stamp=$('[name=stamp]').val();
  assert.ok(stamp);
  assert.match($('[data-review-sheet]').text(),/Confidential Court/);
  return {...form,action:'save',stamp,confirm:'1'};
}
test('both interfaces provide a standalone blank kit with no property, authentication or remote dependencies and require verified import',async()=>{
  const s=await setup();
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.url);
    assert.equal(page.statusCode,200);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    const $=load(page.body);
    const href=$('a[download="rankhub-field-sheet.html"]').attr('href');
    assert.match(href,/^data:text\/html;base64,/);
    const html=Buffer.from(href.split(',')[1],'base64').toString('utf8');
    const offline=load(html);
    assert.equal(offline('html').attr('lang'),'en');
    assert.equal(offline('[data-visit-sheet] h2').text(),'Inspection sheet');
    assert.doesNotMatch(html,/Confidential Court|Staff visits|15B|18B|rh_session|_csrf|https?:|indexedDB|localStorage|fetch\(/);
    assert.match(html,/default-src 'none'/);
    assert.match(html,/sha256-/);
    assert.match(html,/Save offline file/);
    const confirmed=await preview(s);
    assert.equal((await post(s,{...confirmed,confirm:''})).statusCode,400);
    assert.equal((await post(s,{...confirmed,unit:String(s.other.id)})).statusCode,409);
    assert.equal((await post(s,{...confirmed,payload:JSON.stringify(sheet())})).statusCode,409);
    const results=await Promise.all([post(s,confirmed),post(s,confirmed)]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
    assert.match((await s.b.get(s.url)).body,/Kitchen/);
  }
});
test('reject unknown input, oversized reports, stale unit assignment and cross-project requests',async()=>{
  const s=await setup(),other=await setup();
  const input={action:'preview',unit:String(s.unit.id)};
  for(const change of [{version:9},{key:'invalid'},{observed:addDays(today,1)},{name:'Private resident'},
      {conditions:{kitchen:'<script>'}},{conditions:{entryCode:'1111'}},{conditions:{}}]){
    assert.equal((await post(s,{...input,payload:JSON.stringify({...sheet(),...change})})).statusCode,400);
  }
  assert.equal((await post(s,{...input,payload:'0'.repeat(5000)})).statusCode,413);
  const confirmed=await preview(s);
  await updateUnit(s,{unit_id:s.unit.id,status:'offline'});
  assert.equal((await post(s,confirmed)).statusCode,409);
  assert.equal((await post(s,confirmed,other.b)).statusCode,404);
  assert.equal((await post(s,{...input,unit:String(other.unit.id),payload:JSON.stringify(sheet())})).statusCode,404);
  const saved=await one('SELECT COUNT(*) n FROM pm_field_notes WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  assert.equal(Number(saved.n),0);
});
test('with assignments enforced, only explicit follow-up creates a maintenance request once without entry permission or dispatch',async()=>{
  const s=await setup();
  assert.equal((await post(s,await preview(s))).statusCode,303);
  const args=[s.workspaceId,s.projectId];
  const note=await one('SELECT id FROM pm_field_notes WHERE workspace_id=? AND project_id=?',args);
  const request={action:'repair',note:String(note.id),priority:'urgent',confirm:'1'};
  assert.equal((await q('SELECT id FROM pm_requests WHERE workspace_id=? AND project_id=?',args)).length,0);
  const visible=await createProperty(s,{name:'Public Court'});
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Staff','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Staff',permissions:['properties.assigned_only','properties.view','properties.edit']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:String(visible.id)});
  const limited=session(user,s.workspaceId);
  assert.doesNotMatch((await limited.get(s.url)).body,/Confidential Court/);
  assert.equal((await post(s,request,limited)).statusCode,404);
  assert.equal((await post(s,{action:'preview',unit:String(s.unit.id),payload:JSON.stringify(sheet())},limited)).statusCode,404);
  const both=await Promise.all([post(s,request),post(s,request)]);
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[303,409]);
  const rows=await q('SELECT * FROM pm_requests WHERE workspace_id=? AND project_id=?',args);
  assert.equal(rows.length,1);
  const r=rows[0];
  assert.equal(Number(r.unit_id),s.unit.id);
  assert.equal(r.priority,'urgent');
  assert.equal(Number(r.entry_ok),0);
  assert.equal(Number(r.work_order_id||0),0);
  assert.match(r.description,/Kitchen/);
  assert.doesNotMatch(r.description,/Bathroom/);
});

const {createCanvas}=await import('@napi-rs/canvas');
function capture(color='#148957'){
  const canvas=createCanvas(120,80);
  const ctx=canvas.getContext('2d');
  ctx.fillStyle=color;
  ctx.fillRect(0,0,120,80);
  const jpeg=canvas.toBuffer('image/jpeg',80);
  const marker=Buffer.from('private-gps-marker');
  return Buffer.concat([jpeg.subarray(0,2),Buffer.from([255,254,0,2+marker.length]),marker,jpeg.subarray(2)]).toString('base64url');
}
function illustrated(){
  return {...sheet(),version:2,kind:'move_in',photos:[{area:'kitchen',jpeg:capture()}]};
}
test('photo inspections preview, revise and persist privately with no original metadata in Classic and ROS',async()=>{
  const s=await setup();
  const ids=[s.workspaceId,s.projectId];
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const index=load((await s.b.get(s.url)).body);
    assert.equal(index('[data-photo-file]').length,1);
    const html=Buffer.from(index('a[download]').attr('href').split(',')[1],'base64').toString();
    assert.match(html,/AES-GCM/);
    assert.match(html,/PBKDF2/);
    const data=illustrated();
    const form={action:'preview',unit:String(s.unit.id),payload:JSON.stringify(data)};
    const result=await post(s,form);
    assert.equal(result.statusCode,200,result.body.slice(0,120));
    const $=load(result.body);
    assert.match($('[data-review-sheet]').text(),/Move-in/);
    assert.equal($('[data-review-sheet] img').length,1);
    const savedInput={...form,payload:$('[name=payload]').val(),stamp:$('[name=stamp]').val(),action:'save',confirm:'1'};
    const revised=await post(s,{...savedInput,action:'revise'});
    assert.equal(revised.statusCode,200);
    assert.ok(load(revised.body)('[data-resume-visit]').val());
    assert.equal((await post(s,{...savedInput,payload:JSON.stringify({...data,photos:[{area:'bath',jpeg:capture()}]})})).statusCode,409);
    const results=await Promise.all([post(s,savedInput),post(s,savedInput)]);
    assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
    const list=load((await s.b.get(s.url)).body);
    const url=list('[data-visit-gallery] a').first().attr('href');
    assert.match(url,/^\/pm\/field-note-photo\?project=/);
    const media=await s.b.get(url);
    assert.equal(media.statusCode,200);
    assert.match(media.headers['content-type'],/image\/jpeg/);
    assert.match(media.headers['cache-control'],/no-store/);
    assert.equal(media.headers['x-content-type-options'],'nosniff');
    assert.equal(media.rawPayload.subarray(0,2).toString('hex'),'ffd8');
    assert.equal(media.rawPayload.includes('private-gps-marker'),false);
  }
  assert.equal(Number((await one('SELECT COUNT(*) n FROM pm_field_note_photos WHERE workspace_id=? AND project_id=?',ids)).n),2);
});
test('photo access checks current staff permissions, assignments, workspace and project even for a known file URL',async()=>{
  const s=await setup(),other=await setup();
  const entry=await preview(s,illustrated());
  assert.equal((await post(s,entry)).statusCode,303);
  const url=load((await s.b.get(s.url)).body)('[data-visit-gallery] a').first().attr('href');
  const restricted=await createProperty(s,{name:'Other Block'});
  const actor=async(property,rights)=>{
    const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Field','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
    const role=await createRole(s,{name:'Worker '+user,permissions:['properties.assigned_only','properties.view','properties.edit','jobs.view',...rights]});
    await setUserRole(s,{user_id:user,role_id:role.id});
    await setRoleProperties(s,{role_id:role.id,property_ids:String(property)});
    return session(user,s.workspaceId);
  };
  const invisible=await actor(restricted.id,['documents.view','documents.edit']);
  const noDocs=await actor(s.unit.property_id,[]);
  const reader=await actor(s.unit.property_id,['documents.view']);
  assert.equal((await invisible.get(url)).statusCode,404);
  assert.equal((await noDocs.get(url)).statusCode,403);
  assert.equal((await reader.get(url)).statusCode,200);
  assert.equal((await other.b.get(url.replace('project='+s.projectId,'project='+other.projectId))).statusCode,404);
  const anonymous=await createBrowser(app).get(url);
  assert.equal(anonymous.statusCode,302);
  assert.match(anonymous.headers.location,/^\/login(?:\?|$)/);
  assert.notEqual(anonymous.headers['content-type'],'image/jpeg');
  assert.equal(load((await noDocs.get(s.url)).body)('[data-visit-gallery]').length,0);
  const payload=JSON.stringify(illustrated());
  assert.equal((await post(s,{action:'preview',unit:String(s.unit.id),payload},reader)).statusCode,403);
  assert.equal((await post(s,{action:'preview',unit:String(s.unit.id),payload},invisible)).statusCode,404);
});
test('refuse oversized, mislabeled, duplicate, orphaned or non-image evidence without saving a visit',async()=>{
  const s=await setup(),data=illustrated(),[photo]=data.photos;
  for(const [photos,status] of [
    [[{area:'entry',jpeg:photo.jpeg}],400],[[{...photo,extra:true}],400],
    [[{area:'kitchen',jpeg:Buffer.from('<svg></svg>').toString('base64url')}],415],
    [[{...photo,jpeg:'A'.repeat(245000)}],413],[[photo,photo],400],[Array(5).fill(photo),413]
  ]){
    const saved=await post(s,{action:'preview',unit:String(s.unit.id),payload:JSON.stringify({...data,photos})});
    assert.equal(saved.statusCode,status);
  }
  for(const table of ['pm_field_notes','pm_field_note_photos']){
    assert.equal(Number((await one('SELECT COUNT(*) n FROM '+table+' WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).n),0);
  }
});
