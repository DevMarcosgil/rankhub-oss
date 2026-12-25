import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBrowser} from './helpers.js';
import {app,setup,post,save,publish,page,options,issued,make,q,setView,setWorkspaceApps} from './pm.syndication.fixtures.js';

const catalog=(s,id,format)=>s.base+'&download=preview&partnerId='+id+'&format='+format;
const ids=form=>form.find('[name=listings]').toArray().map(i=>i.attribs.value);
const refresh=async(s,channel)=>{
  const form=(await page(s))('[data-partner="'+channel.partnerId+'"] [data-refresh]');
  return {action:'refresh-partner',partnerId:channel.partnerId,revision:channel.revision,
    listings:ids(form),stamp:form.find('[name=stamp]').val(),confirm:'yes'};
};
async function snapshot(s,id){
  const args=[s.workspaceId,s.projectId,id];
  const query=table=>q('SELECT * FROM '+table+' WHERE workspace_id=? AND project_id=? AND channel_id=? ORDER BY item_id',args);
  return {
    items:await q('SELECT * FROM pm_listing_items WHERE workspace_id=? AND project_id=? AND channel_id=? ORDER BY id',args),
    fetches:await q('SELECT * FROM pm_listing_fetches WHERE workspace_id=? AND project_id=? AND channel_id=? ORDER BY id',args),
    deliveries:await query('pm_listing_deliveries'),
  };
}

test('staff previews preserve delivery evidence, pending replacement and exact JSON and XML content',async()=>{
  const s=await setup(),guest=createBrowser(app),channel=await make(s);
  const {partnerId:id,path}=channel;
  const before=await snapshot(s,id);
  const initial=await s.b.get(catalog(s,id,'json'));
  assert.match(initial.headers['content-type'],/^application\/json/);
  assert.deepEqual(await snapshot(s,id),before);
  assert.equal(initial.body,(await guest.get(path)).body);
  await publish(s,0,'Partner','Repriced and ready');
  await save(s,await refresh(s,channel));
  const first=await snapshot(s,id);
  const bodies={};
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.equal($('[data-partner] a[href*="/share/rental-feed/"]').length,0);
    assert.equal($('input[data-catalog][readonly]').length,1);
    assert.match($('[data-old-copy]').text(),/Rental 0/);
    for(const format of ['json','xml']){
      const url=$('[data-preview="'+format+'"]').attr('href');
      assert.equal(url,catalog(s,id,format));
      const res=await s.b.get(url);
      assert.equal(res.statusCode,200);
      assert.match(res.headers['cache-control'],/no-store/);
      assert.match(res.headers['content-disposition'],new RegExp('attachment.*preview-.*\\.'+format));
      assert.equal(res.headers['x-content-type-options'],'nosniff');
      assert.equal(res.headers['x-rankhub-receipt'],undefined);
      assert.match(res.body,/Repriced and ready/);
      assert.ok(!res.body.includes(path.split('/')[3]));
      bodies[format]=res.body;
    }
    assert.deepEqual(await snapshot(s,id),first);
  }
  assert.equal((await page(s))('[data-old-copy]').length,1);
  for(const format of ['json','xml'])assert.equal(bodies[format],(await guest.get(path+'?format='+format)).body);
  assert.equal((await page(s))('[data-old-copy]').length,0);
});

test('only authorized staff can preview a live or retiring feed for this business, never a revoked or expired one',async()=>{
  const s=await setup(),other=await setup(),guest=createBrowser(app);
  const channel=await make(s),id=channel.partnerId,link=catalog(s,id,'json');
  const privateRead=await guest.get(link);
  assert.ok([302,401,403].includes(privateRead.statusCode));
  assert.equal((await other.b.get(catalog(other,id,'json'))).statusCode,404);
  assert.equal((await s.b.get(catalog(s,id,'html'))).statusCode,400);
  await guest.get(channel.path);
  await save(s,{action:'retire',partnerId:id,revision:1,confirm:'yes'});
  const before=await snapshot(s,id);
  const retired=(await s.b.get(link)).json();
  assert.deepEqual(retired.listings,[]);
  assert.equal(retired.withdrawn.length,1);
  assert.deepEqual(await snapshot(s,id),before);
  await save(s,{action:'revoke-partner',partnerId:id,revision:2,confirm:'yes'});
  assert.equal((await s.b.get(link)).statusCode,404);
  const another=await make(s);
  await q('UPDATE pm_listing_channels SET expires_at=UTC_TIMESTAMP(3) WHERE workspace_id=? AND project_id=? AND id=?',
    [s.workspaceId,s.projectId,another.partnerId]);
  assert.equal((await s.b.get(catalog(s,another.partnerId,'xml'))).statusCode,404);
  await setWorkspaceApps(other.workspaceId,[],{source:'owner'});
  assert.notEqual((await other.b.get(catalog(other,id,'json'))).statusCode,200);
});

test('selecting homes per partner excludes new and replaced listings by default and affects no other feed or website',async()=>{
  const s=await setup(),guest=createBrowser(app);
  await publish(s);await publish(s,1);
  const $=await page(s),form=$('[data-syndicate="Partner"]');
  const [two,first]=ids(form);
  assert.ok(first&&two);
  assert.equal(form.find('[name=listings]:checked').length,0);
  const site=$('[data-new-site="Partner"]');
  await save(s,{action:'publish-site',stamp:site.find('[name=stamp]').val(),channel:'Partner',listings:[first,two],
    title:'Both homes',intro:'Available homes',duration:'14',confirm:'yes'});
  const website=(await page(s))('[data-open-site]').attr('href');
  const approve=await options(s);
  await save(s,{...approve,listings:first});
  const a=await issued(s);
  await save(s,{...approve,partner:'Second partner',listings:[first,two]});
  const b=await issued(s);
  const old=(await guest.get(a.path)).json();
  assert.deepEqual(old.listings.map(o=>o.headline),['Rental 0']);
  const other=(await guest.get(b.path)).body;
  await setView(s.workspaceId,s.userId,'app');
  const card=(await page(s))('[data-partner="'+a.partnerId+'"]');
  assert.deepEqual(ids(card.find('[data-refresh]')),[two,first]);
  assert.equal(card.find('[name=listings]:checked').val(),first);
  assert.equal(card.find('[name=listings]:checked').length,1);
  const update=await refresh(s,a);
  await save(s,{...update,listings:two});
  assert.equal((await post(s,update)).statusCode,409);
  const changed=(await guest.get(a.path)).json();
  assert.deepEqual(changed.listings.map(o=>o.headline),['Rental 1']);
  assert.deepEqual(changed.withdrawn,[old.listings[0].id]);
  assert.equal((await guest.get(b.path)).body,other);
  const web=await guest.get(website);
  assert.match(web.body,/Rental 0/);assert.match(web.body,/Rental 1/);
  await publish(s,1,'Partner','New terms');
  const form2=(await page(s))('[data-partner="'+a.partnerId+'"] [data-refresh]');
  assert.equal(form2.find('[name=listings]:checked').length,0);
  assert.match(form2.text(),/Changed terms/);
});

test('missing, malformed, duplicate, foreign, unapproved or stale selections never mean all available',async()=>{
  const s=await setup(),other=await setup();
  await publish(s);await publish(s,1,'Other');await publish(other);
  const approve=await options(s);
  const first=ids((await page(s))('[data-syndicate="Partner"]'))[0];
  const otherId=ids((await page(s))('[data-syndicate="Other"]'))[0];
  const foreign=ids((await page(other))('[data-syndicate="Partner"]'))[0];
  for(const listings of [undefined,[],[first,first],'bad',[first,null]])
    assert.equal((await post(s,{...approve,listings})).statusCode,400);
  for(const listings of [foreign,otherId,[first,foreign]])
    assert.equal((await post(s,{...approve,listings})).statusCode,409);
  assert.equal((await page(s))('[data-partner]').length,0);
  await save(s,{...approve,listings:first});
  const channel=await issued(s),data=await refresh(s,channel);
  const original=await snapshot(s,channel.partnerId);
  assert.equal((await post(s,{...data,listings:[]})).statusCode,400);
  assert.equal((await post(s,{...data,listings:otherId})).statusCode,409);
  await publish(s,2);
  assert.equal((await post(s,data)).statusCode,409);
  assert.deepEqual(await snapshot(s,channel.partnerId),original);
});
