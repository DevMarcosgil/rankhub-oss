import {test} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {cookieFrom} from './helpers.js';
import {app,setup,post,save,partnerHomes,publish,page,make,q,one,setView,setWorkspaceApps} from './pm.syndication.fixtures.js';

const pull=async path=>app.inject({method:'GET',url:path});
function report(path,response,results,headers={}){
  const cookie=cookieFrom(response);
  return app.inject({method:'POST',url:path+'/results',headers:{cookie,'x-csrf-token':cookie.split('rh_csrf=')[1]?.split(';')[0],
    'x-rankhub-receipt':response.headers['x-rankhub-receipt'],'if-match':response.headers.etag,...headers},payload:{results}});
}
async function refresh(s,channel){
  const stamp=(await page(s))('form[data-refresh] [name=stamp]').val();
  await save(s,{action:'refresh-partner',...channel,listings:await partnerHomes(s,channel.partnerId),stamp,confirm:'yes'});
}

test('last response identifies the outstanding copy even when a second listing was approved but never served',async()=>{
  const s=await setup(),channel=await make(s);
  const first=await pull(channel.path);
  await publish(s,0,'Partner','Another home title');
  await refresh(s,channel);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.match($('[data-old-copy]').text(),/Rental 0/);
    assert.equal($('form[data-removal]').length,0);
  }
  await save(s,{action:'retire',partnerId:channel.partnerId,revision:'2',confirm:'yes'});
  const retired=await page(s);
  const summary=retired('form[data-removal]').parent().find('summary').text();
  assert.match(summary,/Rental 0/);
  assert.doesNotMatch(summary,/Another home title/);
  assert.deepEqual((await pull(channel.path)).json().withdrawn,[first.json().listings[0].id]);
});
test('a fetched replacement supersedes the previous copy, legacy revisions without delivery detail stay unknown',async()=>{
  const s=await setup(),channel=await make(s);
  await pull(channel.path);
  await publish(s,0,'Partner','Replacement listing');
  await refresh(s,channel);
  await pull(channel.path+'?format=xml');
  assert.equal((await page(s))('[data-old-copy]').length,0);
  await save(s,{action:'retire',partnerId:channel.partnerId,revision:'2',confirm:'yes'});
  const title=async()=>(await page(s))('form[data-removal]').parent().find('summary').text();
  assert.match(await title(),/Replacement listing/);
  await q('DELETE FROM pm_listing_deliveries WHERE workspace_id=? AND project_id=? AND channel_id=?',[s.workspaceId,s.projectId,channel.partnerId]);
  assert.match(await title(),/Earlier listing/);
});
test('partner results are scoped to an exact response, atomic, immutable, separate from staff checks and exportable',async()=>{
  const s=await setup(),t=await setup();
  await publish(s,1);
  const {path,partnerId}=await make(s),other=await make(t);
  const first=await pull(path),[a,b]=first.json().listings;
  const results=[{id:a.id,status:'published'},{id:b.id,status:'price'}];
  assert.equal((await report(path,first,results,{'x-csrf-token':''})).statusCode,403);
  assert.equal((await report(other.path,first,results)).statusCode,409);
  assert.equal((await report(path,first,results,{'if-match':'"'+'a'.repeat(64)+'"'})).statusCode,409);
  assert.equal((await report(path,first,results,{'x-rankhub-receipt':'0'.repeat(32)})).statusCode,409);
  for(const bad of [[],[results[0],results[0]],[{...results[0],message:'Private note'}],[{id:a.id,status:'invalid'}]]){
    assert.equal((await report(path,first,bad)).statusCode,400);
  }
  for(const bad of [[results[0],{id:'a'.repeat(32),status:'price'}],[results[0],{id:b.id,status:'removed'}]]){
    assert.equal((await report(path,first,bad)).statusCode,409);
  }
  const rows=()=>q('SELECT * FROM pm_listing_deliveries WHERE workspace_id=? AND project_id=? AND channel_id=? AND reported_at IS NOT NULL',
    [s.workspaceId,s.projectId,partnerId]);
  assert.equal((await rows()).length,0);
  const race=await Promise.all([report(path,first,results),report(path,first,results)]);
  for(const r of race){assert.equal(r.statusCode,200);assert.deepEqual(r.json(),{received:2});}
  assert.equal((await rows()).length,2);
  assert.equal((await report(path,first,[{id:b.id,status:'published'}])).statusCode,409);
  await pull(path);
  for(const mode of ['classic','app']){
    await setView(s.workspaceId,s.userId,mode);
    const $=await page(s);
    assert.match($('[data-partner-result]').text(),/Price mismatch/);
    assert.match($('[data-partner-result]').text(),/Published/);
    assert.match($('[data-publication-status]').text(),/Needs verification/);
    assert.equal($('[data-publication-history]').length,0);
    assert.match($('[aria-label="Partner follow-up"]').text(),/1 partner alert/);
  }
  const file='&download=partner-results&partnerId='+partnerId;
  const csv=await s.b.get(s.base+file);
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.ok(csv.body.includes(a.id)&&csv.body.includes(b.id)&&csv.body.includes('price'));
  assert.ok(!csv.body.includes(first.headers['x-rankhub-receipt'])&&!csv.body.includes(path));
  assert.equal((await t.b.get(t.base+file)).statusCode,404);
});
test('XML outcome, refresh, planned exit, removal dispute and revocation retain independent staff verification',async()=>{
  const s=await setup(),channel=await make(s),{path,partnerId}=channel;
  const first=await pull(path),id=first.json().listings[0].id;
  const second=await pull(path+'?format=xml');
  const results=[{id,status:'rejected'}];
  assert.equal((await report(path,second,results)).statusCode,200);
  assert.match((await page(s))('[data-partner-result]').text(),/Rejected/);
  await refresh(s,channel);
  assert.equal((await report(path,first,results)).statusCode,409);
  assert.equal((await page(s))('[data-partner-result]').length,0);
  await save(s,{action:'retire',partnerId,revision:'2',confirm:'yes'});
  const withdrawn=await pull(path);
  assert.equal((await report(path,withdrawn,[{id,status:'published'}])).statusCode,409);
  assert.equal((await report(path,withdrawn,[{id,status:'retained'}])).statusCode,200);
  const newer=await pull(path);
  assert.equal((await report(path,newer,[{id,status:'removed'}])).statusCode,200);
  assert.match((await page(s))('[data-partner-result]').text(),/Removed/);
  assert.equal((await page(s))('form[data-removal]').length,1);
  await save(s,{action:'revoke-partner',partnerId,revision:'3',confirm:'yes'});
  assert.equal((await report(path,newer,[{id,status:'removed'}])).statusCode,404);
  assert.equal((await page(s))('form[data-removal]').length,1);
});
test('replacing a website address invalidates both credentials and cannot add homes or extend access',async()=>{
  const s=await setup();
  await save(s,{action:'publish',price:'114400',duration:'14',confirm:'yes',page:'yes',headline:'Original home',channel:'Partner',
    unit:s.units[0].id,revision:s.units[0].revision,description:'Ask us.'});
  await publish(s,1);
  const f=(await page(s))('[data-new-site="Partner"]');
  const listing=f.find('[name=listings]').last().val();
  await save(s,{action:'publish-site',channel:'Partner',title:'My rental website',intro:'Search our homes',duration:'7',
    stamp:f.find('[name=stamp]').val(),listings:listing,inquiries:'yes',confirm:'yes'});
  const old=(await page(s))('[data-vacancy-site]').first();
  const url=old.find('[data-open-site]').attr('href');
  const inquiry=load((await pull(url)).body)('a[href*="view=listing"]').attr('href');
  assert.ok(inquiry);
  const website=old.attr('data-vacancy-site');
  const payload={action:'rotate-site',siteId:website,revision:'1',confirm:'yes',listings:f.find('[name=listings]').first().val(),
    duration:'30',areas:'yes',descriptions:'yes'};
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    assert.equal((await page(s))('form[data-rotate-site]').length,1);
  }
  assert.equal((await post(s,{...payload,confirm:''})).statusCode,400);
  const t=await setup();
  assert.equal((await post(t,payload)).statusCode,404);
  const data=()=>one('SELECT * FROM pm_vacancy_sites WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,website]);
  const before=await data();
  assert.deepEqual((await Promise.all([post(s,payload),post(s,payload)])).map(r=>r.statusCode).sort(),[303,409]);
  const after=await data();
  assert.equal(after.expires_at.getTime(),before.expires_at.getTime());
  assert.equal(after.include_descriptions,0);
  assert.equal(after.include_area,0);
  assert.equal(after.revision,2);
  assert.notEqual(after.token_hash,before.token_hash);
  assert.equal((await pull(url)).statusCode,404);
  assert.equal((await pull(inquiry)).statusCode,404);
  const next=(await page(s))('[data-open-site]').attr('href');
  const updated=await pull(next);
  assert.equal(updated.statusCode,200);
  assert.match(updated.body,/Original home/);
  assert.doesNotMatch(updated.body,/Rental 1/);
  const current=load(updated.body)('a[href*="view=listing"]').attr('href');
  assert.notEqual(current,inquiry);
  assert.equal((await pull(current)).statusCode,200);
});


test('late reports stay in history, membership, entitlement and expiry changes close the reporting endpoint',async()=>{
  const s=await setup(),{path,partnerId}=await make(s);
  const old=await pull(path),latest=await pull(path),id=old.json().listings[0].id;
  const result=[{id,status:'accepted'}];
  assert.equal((await report(path,latest,[{id,status:'details'}])).statusCode,200);
  assert.equal((await report(path,old,result)).statusCode,200);
  assert.match((await page(s))('[data-partner-result]').text(),/Incorrect details/);
  const csv=await s.b.get(s.base+'&download=partner-results&partnerId='+partnerId);
  assert.match(csv.body,/accepted/);
  const current=await pull(path);
  await q('UPDATE users SET deactivated_at=NOW() WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  assert.equal((await report(path,current,result)).statusCode,404);
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='pm'",[s.workspaceId]);
  assert.equal((await report(path,current,result)).statusCode,404);
  await setWorkspaceApps(s.workspaceId,['pm']);
  await q('UPDATE pm_listing_channels SET expires_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,partnerId]);
  assert.equal((await report(path,current,result)).statusCode,404);
});
