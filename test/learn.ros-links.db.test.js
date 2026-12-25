import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {APP_KEYS,setWorkspaceApps}=await import('../src/entitlements.js');
const {setAssignment}=await import('../src/ui/roles.js');
const {resolveLearnLinks}=await import('../src/ros/learn-links.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function business(name,apps=APP_KEYS) {
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:name+'@example.org',password:'local-fixture-only',workspaceName:name});
  await setWorkspaceApps(workspaceId,apps);
  const add=async label=>(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?, '')",[workspaceId,label])).insertId;
  await add('First');
  const project=await add('Second');
  const web=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  const member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Learner','disabled','member')",
    [workspaceId,name+'-learner@example.org'])).insertId;
  return {project,workspaceId,userId,owner:web(userId),student:web(member),member};
}
async function shortcuts(web,route,project) {
  const res=await web.get(route+(route.includes('?')?'&':'?')+'project='+project);
  assert.equal(res.statusCode,200,route+' '+res.body.slice(0,80));
  const $=load(res.body);
  const links=$('[data-ros-practice]');
  assert.equal(links.parents('details,[hidden]').length,0);
  return {urls:links.map((_,el)=>$(el).attr('href')).get(),text:$('body').text()};
}
test('both Today and Grow views, All Apps and the Library expose the correct openable routes',async()=>{
  const {owner,project}=await business('learn-links');
  const learn='/ros/grow/learn?project='+project,market=learn+'&tab=market';
  const today='/ros/learn?project='+project;
  for(const path of ['/ros/today','/library/app/today','/ros/apps','/ros/grow','/library/app/grow','/library']){
    const {urls}=await shortcuts(owner,path,project);
    assert.deepEqual(urls,[path.endsWith('/today')?today:learn,market],path);
  }
  for(const path of [today,learn,market])assert.equal((await owner.get(path)).statusCode,200,path);
  for(const path of ['/ros/ask?q=market%20campaign','/library?q=market%20campaign']) {
    const {urls,text}=await shortcuts(owner,path,project);
    assert.deepEqual(urls,[market]);
    assert.doesNotMatch(text,/No matching apps|No jobs, customers, or invoices matched/);
  }
  assert.deepEqual((await shortcuts(owner,'/ros/ask?q=receivables',project)).urls,[]);
  for(const path of ['/library?','/library?q=play&','/library/app/ask?','/library/app/all-tools?']){
    const res=await owner.get(path+'project='+project);
    assert.equal(res.statusCode,200,path);
    const $=load(res.body);
    assert.equal($('form.ros-search[action="/library"] input[name=project]').val(),String(project),path);
    if(path.includes('/app/')) assert.ok($('a[data-search]').toArray().some(a=>$(a).attr('href')===market),path);
  }
});
test('learners keep personal training while owner-only and disabled tools remain hidden',async()=>{
  const {student,project,workspaceId,member}=await business('learn-members');
  const staff='/ros/learn?project='+project;
  for(const path of ['/library','/library/app/today','/ros/apps'])
    assert.deepEqual((await shortcuts(student,path,project)).urls,[staff],path);
  assert.equal((await student.get(staff)).statusCode,200);
  assert.equal((await student.get('/ros/grow/learn?project='+project+'&tab=market')).statusCode,403);
  await setAssignment(workspaceId,member,'foreman');
  const auth={kind:'session',workspace:{id:workspaceId},user:{id:member,role:'member'}};
  assert.deepEqual(await resolveLearnLinks({auth,apps:new Set(['seo'])},project),{learnHref:null,marketHref:null});
  const limited=await business('field-only',['field','crm']);
  await setWorkspaceApps(limited.workspaceId,['seo'],{status:'canceled'});
  assert.deepEqual((await shortcuts(limited.owner,'/library/app/today',limited.project)).urls,
    ['/ros/learn?project='+limited.project]);
});

test('an owner sees the next experiment date on Games, Classic and ROS with private measurements kept off launchers',async()=>{
  const {owner,student,workspaceId,userId,project}=await business('pilot-shelf');
  const startDay=new Date().toISOString().slice(0,10);
  const progress={version:1,history:[],active:{startDay,entries:[{count:784127},null,null,null],
    idea:{id:'kit-check',title:'SENSITIVE-DEPOT'},budgetCents:723941}};
  await q(`INSERT INTO ros_learning_records(user_id,workspace_id,project_id,track,revision,progress,sharing,target_day)
    VALUES(?,?,?,'market-pilot',1,?,0,NULL)`,[userId,workspaceId,project,JSON.stringify(progress)]);
  const check=async(web,path,present)=>{
    const page=await web.get(path+'?project='+project);
    assert.equal(page.statusCode,200,path);
    const $=load(page.body), link=$('[data-pilot-reminder]');
    assert.equal(link.length,present?1:0,path);
    if(present){
      assert.equal(link.attr('href'),'/ros/grow/learn?project='+project+'&tab=market&mode=pilot');
      assert.match(link.text(),/Week 2 check-in/);
      assert.match(link.text(),/UTC/);
    }
    assert.doesNotMatch(page.body,/SENSITIVE-DEPOT|784127|723941/);
  };
  await check(owner,'/ros/grow/learn',true);
  await check(owner,'/library',true);
  await check(student,'/library',false);
  const {setView}=await import('../src/ui/library.js');
  await setView(workspaceId,userId,'classic');
  await check(owner,'/overview',true);
  await q("UPDATE ros_learning_records SET progress=JSON_SET(progress,'$.active',NULL) WHERE user_id=? AND track='market-pilot'",[userId]);
  await check(owner,'/ros/grow/learn',false);
});
