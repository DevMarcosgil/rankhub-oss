import {test,before,after,beforeEach,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {tenant,member,json,guardFetch} from './r13-seo.fixture.js';
import {ensureTestDb,resetTables} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.SEO_FIX_ENGINE='1';
process.env.SEO_FIXIT='1';
delete process.env.SEO_WP_PUSH_ENABLED;
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {saasDeps}=await import('../src/routes/saas.js');
const {fixitDeps}=await import('../src/seo/fixit.js');
const original=saasDeps.wordpressFetch,fixFetch=fixitDeps.fetch;
let app,guard,t;
before(async()=>{app=await buildApp({logger:false});});
beforeEach(async()=>{
  await resetTables();
  guard=guardFetch();
  t=await tenant(app,'owner@example.com',{domain:'river.example.org',name:'River'});
});
afterEach(()=>{
  saasDeps.wordpressFetch=original;
  fixitDeps.fetch=fixFetch;
  guard.restore();
  assert.deepEqual(guard.calls,[]);
});
after(async()=>{await app.close();await closePool();});
const check=(res,status=200)=>assert.equal(res.statusCode,status,res.body.slice(0,200));
const creds={kind:'wordpress',url:'https://wp.example.org/blog/',username:'writer',password:'test-only'};
const connect=async(body={})=>t.b.post('/settings/connections',{project:t.projectId,...creds,...body});
async function draft(){
  const doc=await q("INSERT INTO content_docs (workspace_id,project_id,kind,title,body) VALUES (?,?,'draft','Oak guide','Furniture restoration in Dover.')",[t.workspaceId,t.projectId]);
  const editor='/content/my-content?project='+t.projectId+'&doc='+doc.insertId;
  const url='/content/docs/'+doc.insertId+'/wordpress-draft';
  return {editor,url,send:(body={})=>t.b.post(url,{confirm:'yes',...body})};
}

test('optimizer renders the current tenant crawl and fix sheet, without leaking an unrelated crawl',async()=>{
  const other=await tenant(app,'other@example.com');
  for(const [workspace,slug] of [[t.workspaceId,'our-page'],[other.workspaceId,'foreign-page']]) {
    const crawl=await q("INSERT INTO crawls(project_id,workspace_id,state,pages_crawled) VALUES (?,?,'done',1)",[t.projectId,workspace]);
    const url='https://river.example.org/'+slug;
    await q("INSERT INTO crawl_pages(crawl_id,url,url_hash,status,title) VALUES (?,?,?,200,'Older title')",[crawl.insertId,url,'b'.repeat(64)]);
    await q("INSERT INTO crawl_issues(crawl_id,rule_id,severity,url,detail) VALUES (?,'missing_title','error',?,?)",[crawl.insertId,url,slug]);
  }
  const result=await t.b.get('/seo/optimizer?project='+t.projectId);
  check(result);
  assert.ok(result.body.includes('data-fix-plan-sheet'));
  assert.ok(result.body.includes('Live changes are disabled'));
  assert.ok(result.body.includes('data-fp-live disabled'));
  assert.ok(result.body.includes('our-page') && !result.body.includes('foreign-page'));
  assert.ok(!result.body.includes('Approve &amp; apply'));
});

test('a new domainless owner gets a useful next step instead of a clean bill of health',async()=>{
  const a=await tenant(app,'zero@example.com',{plan:'free',domain:''});
  const result=await a.b.get('/seo/optimizer?project='+a.projectId);
  check(result);
  assert.ok(result.body.includes('/ros/grow/launch?project='+a.projectId));
  assert.doesNotMatch(result.body,/That is a good week/);
});

test('a delayed authenticated readback reconciles the same exact document without posting twice',async()=>{
  const d=await draft();
  const pretend=await t.b.get(d.editor+'&wp=forged_success');
  check(pretend);
  assert.doesNotMatch(pretend.body,/>forged_success</);
  check(await connect(),302);
  let payload;
  const calls=[];
  saasDeps.wordpressFetch=async(url,opts)=>{
    calls.push({url,auth:opts.headers.Authorization,method:opts.method||'GET'});
    if(opts.method==='POST'){payload=JSON.parse(opts.body);return json({id:712,status:'draft'},201);}
    if(calls.length===2)return json({code:'gone'},404);
    const content=calls.length===3?'Other site post':payload.content;
    return json({id:712,status:'draft',title:{raw:payload.title},content:{raw:content}});
  };
  check(await d.send(),502);
  assert.equal(calls[0].url,'https://wp.example.org/blog/wp-json/wp/v2/posts');
  assert.equal(payload.status,'draft');
  const receipt=async()=>one('SELECT state,external_id FROM content_wp_drafts WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId]);
  assert.deepEqual({...await receipt()},{state:'uncertain',external_id:'712'});
  const waiting=await t.b.get(d.editor);
  assert.ok(waiting.body.includes('Check WordPress again'));
  check(await d.send(),409);
  const m=await member(app,t,'member@example.com');
  check(await m.b.post(d.url,{confirm:'yes',intent:'verify'}),403);
  check(await d.send({intent:'verify'}),409);
  assert.equal((await receipt()).state,'uncertain');
  check(await d.send({intent:'verify'}),302);
  assert.equal((await receipt()).state,'complete');
  const done=await t.b.get(d.editor);
  assert.ok(done.body.includes('WordPress draft #712')&&!done.body.includes('Send as WordPress draft'));
  assert.deepEqual(calls.map(c=>c.method),['POST','GET','GET','GET']);
  assert.ok(calls.every(c=>c.auth==='Basic '+Buffer.from('writer:test-only').toString('base64')));
});

test('gateway errors remain unconfirmed. Owner can reconcile an action using its exact payload only',async()=>{
  check(await connect(),302);
  check(await t.b.post('/actions',{project:t.projectId,title:'First draft'}),302);
  const {id}=await one('SELECT id FROM customer_actions WHERE workspace_id=?',[t.workspaceId]);
  const url='/actions/'+id+'/wordpress-draft';
  let writes=0;
  saasDeps.wordpressFetch=async(url,opts)=>{
    if(opts.method==='POST'){writes++;return json({message:'gateway problem'},502);}
    return json({id:81,status:'draft',title:{raw:'First draft'},content:{raw:'My copy'}});
  };
  const submit=body=>t.b.post(url,{confirm:'yes',...body});
  check(await submit({content:'My copy'}),502);
  check(await submit({content:'My copy'}),409);
  check(await submit({intent:'verify',post_id:81}),302);
  assert.equal(writes,1);
  assert.ok((await t.b.get('/actions')).body.includes('WordPress draft #81'));
});

test('a mismatched first read stays pending, wrong destinations and obsolete revisions never send',async()=>{
  const d=await draft();
  check(await connect({url:'https://wp.example.org/wp-admin/'}),400);
  check(await connect({url:'https://wp.example.org/blog?foo=bar'}),400);
  check(await connect(),302);
  let requests=0;
  saasDeps.wordpressFetch=async(url,opts)=>{
    requests++;
    return opts.method==='POST'?json({id:21,status:'draft'},201):json({id:21,status:'draft',content:{raw:'Wrong post'}});
  };
  check(await d.send({version:'obsolete'}),409);
  assert.equal(requests,0);
  check(await d.send(),502);
  check(await connect({url:'https://new.example.org'}),302);
  check(await d.send({intent:'verify'}),409);
  check(await d.send(),409);
  assert.equal(requests,2);
  const receipt=await one('SELECT state,external_id FROM content_wp_drafts WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId]);
  assert.deepEqual({...receipt},{state:'uncertain',external_id:'21'});
});

test('unconfirmed optimizer content cannot be resent. A saved draft connection cannot unlock push',async()=>{
  check(await connect(),302);
  const {syncFixActions,applyFixAction}=await import('../src/seo/fixit.js');
  const [item]=await syncFixActions(t.workspaceId,t.projectId,[{type:'content',title:'Brief',page:'https://river.example.org/repair',fix:{kind:'content-brief',draft:'Review the page'}}],t.userId);
  let requests=0;
  fixitDeps.fetch=async()=>{requests++;return json({message:'connection timed out'},504);};
  const response=await t.b.post('/seo/optimizer',{project:t.projectId,run:'1',fixit:'apply',fp:item.fp});
  check(response);
  assert.equal(requests,0);
  const input={workspaceId:t.workspaceId,projectId:t.projectId,userId:t.userId,fp:item.fp,connection:creds};
  assert.equal((await applyFixAction(input)).state,'uncertain');
  assert.equal((await applyFixAction(input)).state,'uncertain');
  assert.equal(requests,1);
});
