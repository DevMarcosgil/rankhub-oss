import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {q,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps,APP_KEYS}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
let app,owner,main,sibling,member,browser;
const hub=id=>'/ros/grow/learn?project='+id;
const market=id=>hub(id)+'&tab=market';
const classic=async(user,view='classic')=>setView(owner.workspaceId,user,view);
const links=html=>[...html.matchAll(/href="([^"]*)"/g)].map(m=>m[1].replaceAll('&amp;','&'));
const read=async(b,path)=>{
 const r=await b.get(path);assert.equal(r.statusCode,200,path+' '+r.body.slice(0,140));return r.body;
};
before(async()=>{
 await resetTables();
 app=await buildApp({logger:false});
 owner=await createWorkspaceWithOwner({email:'learn-nav@example.org',password:'temporary1!test',workspaceName:'Demo business',plan:'internal'});
 const wid=owner.workspaceId;
 await setWorkspaceApps(wid,APP_KEYS);
 const add=async name=>(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')",[wid,name])).insertId;
 main=await add('Demo One');sibling=await add('Demo Two');
 member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Partner','disabled','member')",[wid,'nav-member@example.org'])).insertId;
 browser=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
});
after(async()=>{await app?.close();await closePool();});
test('Classic overview, desktop navigation, mobile More and Ctrl+K link to both active project pages',async()=>{
 await classic(owner.userId);
 const b=browser(owner.userId);
 for(const pid of [main,sibling]){
  const html=await read(b,'/overview?project='+pid);
  assert.match(html,/data-classic-today/);
  assert.match(html,/data-app-games class="app-link"/);
  assert.match(html,/data-app-games class="app-menu-item"/);
  assert.match(html,/app-link active" href="\/overview"/);
  for(const marker of ['data-training="overview"','data-training="sidebar"','data-training="mobile"']){
    const section=html.split(marker)[1]?.split('</nav>')[0];
    assert.ok(section,marker);
    assert.ok(links(section).includes(hub(pid)));assert.ok(links(section).includes(market(pid)));
  }
  const palette=JSON.parse(html.match(/id="rh-palette">(.+?)<\/script>/)[1]);
  for(const section of ['launch','board','fleet','licenses','stock','hiring','journey','market-review','report']){
    const path='/ros/grow/'+section+'?project='+pid;
    assert.ok(links(html).includes(path),path);
    assert.ok(palette.some(p=>p.h===path),path);
  }
  assert.ok(palette.some(p=>p.h.endsWith('?project='+pid+'#training')));
  assert.ok(palette.some(p=>p.h===hub(pid)&&p.t==='Play & Learn'));
  assert.ok(palette.some(p=>p.h===market(pid)&&p.t==='Market Campaign'));
 }
 const hubPage=await read(b,hub(sibling));
 assert.match(hubPage,/id="classic-navigation"/);
 assert.match(hubPage,/data-app-games class="app-link active"/);
 assert.match(hubPage,/id="coming-soon"/);
 assert.doesNotMatch(hubPage,/app-link active" href="\/seo/);
 assert.ok(links(hubPage).includes(market(sibling)));
 const game=await read(b,market(sibling));
 assert.match(game,/id="classic-navigation"/);
 assert.match(game,/id="settings"/);
 assert.equal((game.match(/<!doctype html>/gi)||[]).length,1);
 assert.ok(links(game).includes(hub(sibling)));
 assert.ok(!links(game).includes(market(main)));
});
test('ROS Ask and All Tools offer project-specific entries, Today training can reach the owner campaign',async()=>{
 await classic(owner.userId,'app');
 const b=browser(owner.userId);
 for(const pathname of ['/library','/library/app/ask','/library/app/all-tools','/library/app/grow','/library?q=game']){
  const html=await read(b,pathname+(pathname.includes('?')?'&':'?')+'project='+sibling);
  assert.ok(links(html).includes(market(sibling)),pathname+' campaign');
  assert.ok(links(html).includes(hub(sibling)),pathname+' training');
 }
 const library=await read(b,'/library?project='+sibling);
 assert.match(library,/data-home-screens=/);
 assert.equal((library.match(/data-game="/g)||[]).length,8);
 assert.equal((library.match(/data-widget="/g)||[]).length,40);
 assert.match(library,/data-app-games href=/);
 assert.ok(links(library).includes(hub(sibling)+'#coming-soon'));
 assert.ok(links(library).includes(hub(sibling)+'&track=roof'));
 assert.ok(!links(library).includes(hub(main)+'&track=roof'));
 const lesson=await read(b,'/ros/learn?project='+main);
 assert.match(lesson,/data-shell="ros"/);
 assert.ok(links(lesson).includes(market(main)));
 const game=await read(b,market(main));
 assert.match(game,/data-shell="ros"/);
 assert.doesNotMatch(game,/id="classic-navigation"/);
});
test('Classic and ROS expose 15 distinct playable challenges in the active business, separately from previews',async()=>{
 const b=browser(owner.userId);
 for(const view of ['classic','app']){
   await classic(owner.userId,view);
   const path=hub(sibling)+'&tab=challenges';
   const entry=await read(b,view==='classic'?hub(sibling):'/library?project='+sibling);
   assert.ok(links(entry).includes(path));
   const html=await read(b,path), $=load(html);
   assert.match(html,view==='classic'?/id="classic-navigation"/:/data-shell="ros"/);
   assert.equal($('[data-quick]').length,15);
   assert.equal($('[data-preview]').length,0);
   const keys=$('[data-quick]').toArray().map(el=>$(el).attr('data-quick'));
   assert.equal(new Set(keys).size,15);
   for(const key of keys)assert.ok(links(html).includes(path+'&game='+key),key);
   for(const kind of ['services','realty','both'])assert.equal($('[data-quick][data-vertical="'+kind+'"]').length,5);
   const start=load(await read(b,path+'&game=offers'));
   assert.equal(start('[data-challenge="offers"] .qc-start').attr('action'),path+'&game=offers');
   assert.equal(start('.qc-start input[name="revision"]').val(),'0');
   assert.equal(start('.qc-start input[name="confirm"]').val(),'yes');
   assert.equal(start('.qc-start input[name="action"]').val(),'start');
 }
});
test('an HTML challenge protects a saved run, survives switching shells and supports replay',async()=>{
 await classic(owner.userId);
 const b=browser(owner.userId);
 const path=hub(main)+'&tab=challenges', url=path+'&game=offers';
 const first=await b.get(url);
 assert.equal(first.statusCode,200);
 assert.match(first.headers['cache-control'],/no-store/);
 const type={'content-type':'application/x-www-form-urlencoded'};
 const submit=fields=>b.post(url,new URLSearchParams(fields).toString(),type);
 const start={action:'start',revision:'0',workshop:'yes'};
 const save=async(fields)=>{
   const r=await submit({confirm:'yes',...fields});
   assert.equal(r.statusCode,303);
   assert.equal(r.headers.location,url+'#challenge-turn');
 };
 assert.equal((await app.inject({method:'POST',url,headers:{...type,cookie:b.cookie()},
   payload:new URLSearchParams({...start,confirm:'yes'}).toString()})).statusCode,403);
 assert.equal((await submit(start)).statusCode,400);
 assert.equal((await submit({...start,confirm:'yes',project:String(sibling)})).statusCode,404);
 await save(start);
 const initial=load(await read(b,url));
 assert.equal(initial('.qc-choices').attr('action'),url);
 assert.equal(initial('[data-challenge-choice]').length,3);
 assert.equal(initial('.qc-choices input[name="revision"]').val(),'1');
 assert.equal((await submit({action:'restart',confirm:'yes',revision:'1'})).statusCode,400);
 assert.equal((await submit({action:'choose',confirm:'yes',revision:'1',choice:'made-up'})).statusCode,400);
 await save({action:'choose',revision:'1',choice:'cash'});
 const stale=await submit({action:'choose',confirm:'yes',revision:'1',choice:'loan'});
 assert.equal(stale.statusCode,409);
 assert.match(stale.body,/Progress changed/);
 assert.ok(links(stale.body).includes(url));
 await classic(owner.userId,'app');
 for(const page of [hub(main),'/library?project='+main]){
   const link=load(await read(b,page))('[data-quick-resume]');
   assert.equal(link.attr('href'),url);
   assert.match(link.text(),/Offer Night/);
 }
 assert.equal(load(await read(b,hub(sibling)))('[data-quick-resume]').length,0);
 const resume=load(await read(b,path));
 assert.equal(resume('[data-quick]').first().attr('data-quick'),'offers');
 assert.equal(resume('[data-quick="offers"]').attr('data-playing'),'true');
 const current=await read(b,url);
 assert.match(current,/data-shell="ros"/);
 assert.match(current,/Decision 2 of 4/);
 assert.match(current,/Birch/);
 const other=load(await read(b,hub(sibling)+'&tab=challenges&game=offers'));
 assert.equal(other('.qc-start input[name="revision"]').val(),'0');
 assert.equal(other('.qc-log').length,0);
 for(const [i,choice] of ['price','allowance','normal'].entries())await save({action:'choose',revision:String(i+2),choice});
 const end=load(await read(b,url));
 assert.match(end('.qc-outcome').text(),/Goal reached/);
 assert.equal(load(await read(b,hub(main)))('[data-quick-resume]').length,0);
 assert.equal(end('[data-challenge-choice]').length,0);
 assert.equal(end('.qc-log').first().find('li').length,4);
 const urlPdf=end('[data-debrief]').attr('href');
 assert.equal(urlPdf,url+'&download=debrief&revision=5');
 const pdf=await b.get(urlPdf);
 assert.equal(pdf.statusCode,200);
 assert.match(pdf.headers['cache-control'],/no-store/);
 assert.match(pdf.headers['content-type'],/application\/pdf/);
 assert.equal(pdf.rawPayload.slice(0,4).toString(),'%PDF');
 await save({action:'replay',revision:'5'});
 assert.equal((await b.get(urlPdf)).statusCode,409);
 const replay=load(await read(b,url));
 assert.equal(replay('.qc-choices button').text(),initial('.qc-choices button').text());
 await save({action:'choose',revision:'6',choice:'loan'});
 assert.match(load(await read(b,url))('.qc-feedback').text(),/Last time you chose Birch/);
});
test('a non-owner or a field-only account never gets an owner campaign in Classic',async()=>{
 await classic(member);
 const shared=await read(browser(member),'/overview?project='+main);
 assert.doesNotMatch(shared,/tab=market|data-owner-directory/);
 const restricted=await read(browser(member),'/library?project='+main);
 assert.doesNotMatch(restricted,/data-widget="(market-turn|next-hire|board-review|listing-turnover)"/);
 await classic(owner.userId);
 await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
 const b=browser(owner.userId);
 const field=await read(b,'/overview?project='+main);
 assert.ok(links(field).includes('/ros/learn?project='+main));
 assert.doesNotMatch(field,/tab=market/);
 assert.ok(links(field).includes('/ros/grow/fleet?project='+main));
 assert.ok(!links(field).includes('/ros/grow/launch?project='+main));
 assert.equal((await b.get(market(main))).statusCode,403);
});
