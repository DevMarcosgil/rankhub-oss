import {test} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {createHash} from 'node:crypto';
import {createBrowser} from './helpers.js';
import {app,setup,post,save,partnerHomes,publish,page,options,issued,make,redactUrl,q,one,setView,setWorkspaceApps} from './pm.syndication.fixtures.js';
const {hashToken}=await import('../src/util/token-hash.js');

test('owner separately authorizes an exact channel snapshot, then verifies partner fetches by receipt code',async()=>{
  const s=await setup();
  await publish(s);
  const stale=await options(s);
  await publish(s,1);
  await publish(s,2,'Unrelated channel','Never syndicate');
  assert.equal((await post(s,stale)).statusCode,409);
  const approval=await options(s);
  assert.equal((await post(s,{...approval,confirm:''})).statusCode,400);
  assert.equal((await post(s,{...approval,channel:'Unrelated channel'})).statusCode,409);
  const race=await Promise.all([post(s,approval),post(s,approval)]);
  assert.deepEqual(race.map(r=>r.statusCode).sort(),[303,409]);
  const {path,partnerId}=await issued(s);
  const guest=createBrowser(app);
  const fetched=await guest.get(path);
  assert.equal(fetched.statusCode,200);
  assert.match(fetched.headers['cache-control'],/no-store/);
  const body=fetched.json();
  assert.equal(body.listings.length,2);
  assert.deepEqual(body.withdrawn,[]);
  assert.equal(new Set(body.listings.map(r=>r.id)).size,2);
  assert.ok(body.listings.every(r=>r.rent_cents===114400&&/^[0-9a-f]{32}$/.test(r.id)));
  assert.doesNotMatch(fetched.body,/Internal project|Sensitive building|Never syndicate|Partner|unit_id|partner_id|workspace_id|project_id/);
  const digest=createHash('sha256').update(fetched.body).digest('hex');
  assert.equal(fetched.headers.etag,'"'+digest+'"');
  const code=fetched.headers['x-rankhub-receipt'];
  assert.match(code,/^[a-f0-9]{32}$/);
  const count=await one('SELECT * FROM pm_listing_fetches WHERE workspace_id=? AND project_id=? AND channel_id=?',[s.workspaceId,s.projectId,partnerId]);
  assert.equal(count.receipt_hash,hashToken(code));
  assert.ok(!JSON.stringify(count).includes(code));
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.equal($(view==='app'?'body[data-shell=ros]':'#classic-navigation').length,1);
    assert.match($('[data-partner]').first().text(),new RegExp(digest));
    assert.ok(!$.html().includes(code));
  }
  const confirm={action:'verify-receipt',partnerId,code};
  assert.equal((await post(s,{...confirm,code:'f'.repeat(32)})).statusCode,409);
  await save(s,confirm);
  assert.equal((await post(s,confirm)).statusCode,409);
  assert.match((await page(s))('[data-partner]').text(),/Receipt verified/);
  const csv=await s.b.get(s.base+'&download=partner-history&partnerId='+partnerId);
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.match(csv.body,new RegExp(digest));
  assert.ok(!csv.body.includes(code)&&!csv.body.includes(path));
  const refresh={action:'refresh-partner',partnerId,revision:1,stamp:approval.stamp,confirm:'yes'};
  assert.equal((await post(s,refresh)).statusCode,409);
});
test('price changes and withdrawals create stable tombstones, additions need review, owner can reconcile removal',async()=>{
  const s=await setup();
  const {path,partnerId,revision}=await make(s);
  const guest=createBrowser(app);
  const read=async()=> (await guest.get(path)).json();
  const first=(await read()).listings[0].id;
  const ids=[s.workspaceId,s.projectId,s.units[0].id];
  await publish(s,1);
  assert.equal((await read()).listings.length,1);
  await q('UPDATE pm_units SET market_rent_cents=124400 WHERE workspace_id=? AND project_id=? AND id=?',ids);
  const removed=await read();
  assert.deepEqual(removed.listings,[]);
  assert.deepEqual(removed.withdrawn,[first]);
  await q('UPDATE pm_units SET market_rent_cents=114400 WHERE workspace_id=? AND project_id=? AND id=?',ids);
  assert.equal((await read()).listings.length,0);
  const mark=(await page(s))('form[data-removal]').first();
  const item=mark.find('input[name=item]').val(),fetchId=mark.find('input[name=fetchId]').val();
  assert.ok(item&&fetchId);
  const result={action:'removed',item,fetchId,partnerId,evidence:'Case REF-123 confirmed by website',confirm:'yes'};
  assert.equal((await post(s,{...result,evidence:''})).statusCode,400);
  await save(s,result);
  assert.equal((await post(s,result)).statusCode,409);
  await publish(s,0,'Partner','Updated headline');
  const stamp=(await page(s))('form[data-refresh] [name=stamp]').first().val();
  await save(s,{action:'refresh-partner',listings:await partnerHomes(s,partnerId),partnerId,revision,stamp,confirm:'yes'});
  const refreshed=await read();
  assert.equal(refreshed.listings.length,2);
  assert.equal(refreshed.listings.find(r=>r.headline==='Updated headline').id,first);
  assert.equal((await post(s,result)).statusCode,409);
  const listing=await one("SELECT id FROM pm_listing_feeds WHERE workspace_id=? AND project_id=? AND unit_id=? AND active_slot=0",ids);
  await save(s,{action:'withdraw',listing:listing.id});
  const changed=await read();
  assert.equal(changed.listings.length,1);
  assert.deepEqual(changed.withdrawn,[first]);
});
test('removal evidence rejects credentials and contacts, and old unsafe references stay hidden after revocation',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const {path,partnerId,revision}=await make(s);
  const response=await guest.get(path);
  await save(s,await verification(s,partnerId));
  await save(s,{action:'revoke-partner',partnerId,revision,confirm:'yes'});
  const form=(await page(s))('form[data-removal]');
  const item=form.find('[name=item]').val(),fetchId=form.find('[name=fetchId]').val();
  const removal={action:'removed',item,fetchId,partnerId,confirm:'yes'};
  for(const evidence of [path,response.headers['x-rankhub-receipt'],'Case #'+response.headers['x-rankhub-receipt'],
    'person@example.org','Call 555-010-1234','555-1234','token 124','OK','A '.repeat(51),'# #']){
    assert.equal((await post(s,{...removal,evidence})).statusCode,400);
  }
  const scope=[s.workspaceId,s.projectId,partnerId,item,fetchId];
  const where='workspace_id=? AND project_id=? AND channel_id=? AND item_id=? AND fetch_id=?';
  assert.equal((await q('SELECT id FROM pm_listing_removals WHERE '+where,scope)).length,0);
  await save(s,{...removal,evidence:'Agency case #927'});
  assert.match((await page(s))('[data-partner]').text(),/Agency case #927/);
  await q('UPDATE pm_listing_removals SET evidence=? WHERE '+where,[path,...scope]);
  await q('UPDATE pm_listing_checks SET evidence=? WHERE '+where,['555-010-1234',...scope]);
  const history=await s.b.get(s.base+'&download=checks&partnerId='+partnerId);
  assert.match(history.body,/Reference hidden/);
  assert.doesNotMatch(history.body,/555-010-1234/);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.ok(!$.html().includes(path));
    assert.match($('[data-partner]').text(),/Reference hidden/);
    assert.doesNotMatch($.html(),/555-010-1234/);
    assert.equal($('form[data-removal]').length,0);
  }
});

test('retirement clears partner inventory, revocation kills access and keeps outstanding removals visible',async()=>{
  const s=await setup(),other=await setup(),guest=createBrowser(app);
  const {path,partnerId,revision}=await make(s);
  const id=(await guest.get(path)).json().listings[0].id;
  const retire={action:'retire',partnerId,revision,confirm:'yes'};
  assert.equal((await post(other,retire)).statusCode,404);
  assert.equal((await other.b.get(other.base+'&download=partner-history&partnerId='+partnerId)).statusCode,404);
  await save(s,retire);
  const retired=(await guest.get(path)).json();
  assert.equal(retired.listings.length,0);
  assert.deepEqual(retired.withdrawn,[id]);
  assert.equal((await post(s,retire)).statusCode,409);
  await save(s,{...retire,action:'revoke-partner',revision:'2'});
  assert.equal((await guest.get(path)).statusCode,404);
  assert.equal((await page(s))('form[data-removal]').length,1);
  assert.equal((await page(s))('[data-catalog]').length,0);
});
test('deactivated owner, expiry, hidden inventory and missing PM entitlement fail closed',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const {path,partnerId}=await make(s);
  await q("UPDATE pm_units SET status='occupied' WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,s.units[0].id]);
  assert.equal((await guest.get(path)).json().listings.length,0);
  await q('UPDATE users SET deactivated_at=NOW() WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  assert.equal((await guest.get(path)).statusCode,404);
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',[s.workspaceId,s.userId]);
  await q("UPDATE workspace_apps SET status='canceled' WHERE workspace_id=? AND app='pm'",[s.workspaceId]);
  assert.equal((await guest.get(path)).statusCode,404);
  await setWorkspaceApps(s.workspaceId,['pm']);
  await q('UPDATE pm_listing_channels SET expires_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,partnerId]);
  assert.equal((await guest.get(path)).statusCode,404);
});

async function verification(s,partnerId){
  const $=await page(s);
  const form=$('[data-partner="'+partnerId+'"] form[data-publication-check]').first();
  assert.equal(form.length,1,'A current fetched listing is ready for a check');
  const keys=['item','listing','fetchId','partnerId','external','revision','previous'];
  const values=Object.fromEntries(keys.map(key=>[key,form.find('input[name='+key+']').val()]));
  assert.ok(Object.values(values).every(Boolean));
  return {...values,action:'check-publication',confirm:'yes',result:'published',evidence:'Case #145',
    url:'https://rentals.example.org/homes/apt-14'};
}

test('explicit owner checks track a failed price, correction and review deadline on the exact fetched item in both shells',async()=>{
  const s=await setup(),other=await setup(),guest=createBrowser(app);
  const {path,partnerId}=await make(s);
  assert.equal((await page(s))('form[data-publication-check]').length,0);
  const fetch=await guest.get(path);
  const first=await verification(s,partnerId);
  assert.equal(first.external,fetch.json().listings[0].id);
  assert.equal((await post(other,first)).statusCode,404);
  assert.equal((await post(s,{...first,result:'corrected'})).statusCode,409);
  for(const change of [{confirm:''},{result:'unknown'},{url:''},{evidence:'https://example.org/private'},
    {url:'javascript:alert(1)'},{url:'http://rentals.example.org/x'},{url:'https://127.0.0.1/x'},
    {url:'https://guest:key@example.org/id'},{url:'https://foo.internal/x'},{url:'https://example.org/private?id=1'},
    {url:'https://example.org/x#token'},{url:'https://example.org'+path},{url:'https://example.org/'+first.external}]){
    assert.equal((await post(s,{...first,...change})).statusCode,400);
  }
  for(const change of [{listing:'99999999'},{external:'f'.repeat(32)},{fetchId:'99999999'},{revision:'7'},{previous:'12'}])
    assert.equal((await post(s,{...first,...change})).statusCode,409);
  await save(s,{...first,result:'accepted',url:''});
  assert.equal((await post(s,first)).statusCode,409);
  const next=await verification(s,partnerId);
  await save(s,{...next,result:'price',evidence:'Mismatch #144',url:''});
  assert.match((await page(s))('[data-publication-status]').text(),/Price mismatch/);
  const correction={...await verification(s,partnerId),result:'corrected'};
  const race=await Promise.all([post(s,correction),post(s,correction)]);
  assert.deepEqual(race.map(r=>r.statusCode).sort(),[303,409]);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.match($('[data-publication-status]').text(),/Corrected/);
    assert.match($('[data-publication-history]').text(),/Mismatch #144/);
    assert.equal($('a[href="'+first.url+'"]').length,0);
    assert.match($('[data-publication-history]').text(),/Case #145/);
  }
  const history=s.base+'&download=checks&partnerId='+partnerId;
  const csv=await s.b.get(history);
  assert.equal(csv.statusCode,200);
  assert.match(csv.body,/corrected/);
  assert.match(csv.body,/failed,price/);
  assert.ok(csv.body.includes(first.external)&&csv.body.includes(first.url)&&!csv.body.includes(path));
  assert.equal((await other.b.get(other.base+'&download=checks&partnerId='+partnerId)).statusCode,404);
  const again=await guest.get(path);
  assert.equal(again.body,fetch.body);
  assert.match((await page(s))('[data-publication-status]').text(),/Corrected/);
  assert.equal((await post(s,{...correction,previous:(await verification(s,partnerId)).previous})).statusCode,409);
  await q('UPDATE pm_listing_checks SET review_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 MINUTE) WHERE workspace_id=? AND project_id=? AND channel_id=?',[s.workspaceId,s.projectId,partnerId]);
  assert.match((await page(s))('[data-publication-status]').text(),/Review due/);
  await save(s,await verification(s,partnerId));
  assert.match((await page(s))('[data-publication-status]').text(),/Published/);
});

test('refresh, expiry and withdrawal prevent stale publication reports and keep the last check as history',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const {path,partnerId,revision}=await make(s);
  await guest.get(path);
  const old=await verification(s,partnerId);
  await save(s,old);
  await publish(s,0,'Partner','Replacement terms');
  const pending=await page(s);
  assert.equal(pending('form[data-publication-check]').length,0);
  assert.equal(pending('form[data-removal]').length,1);
  assert.equal((await post(s,{...old,previous:'1'})).statusCode,409);
  await save(s,{action:'refresh-partner',listings:await partnerHomes(s,partnerId),partnerId,revision,stamp:pending('form[data-refresh] [name=stamp]').val(),confirm:'yes'});
  const refreshed=await page(s);
  assert.equal(refreshed('form[data-publication-check]').length,0);
  assert.match(refreshed('[data-publication-status]').text(),/Awaiting fetch/);
  await guest.get(path);
  const fresh=await verification(s,partnerId);
  assert.equal(fresh.external,old.external);
  assert.notEqual(fresh.listing,old.listing);
  assert.equal((await post(s,{...fresh,fetchId:old.fetchId})).statusCode,409);
  await save(s,fresh);
  const current=await verification(s,partnerId);
  const ids=[s.workspaceId,s.projectId,partnerId];
  await q('UPDATE pm_listing_channels SET expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 HOUR) WHERE workspace_id=? AND project_id=? AND id=?',ids);
  assert.match((await page(s))('[data-publication-status]').text(),/Expires soon/);
  await q('UPDATE pm_listing_channels SET expires_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',ids);
  assert.equal((await post(s,current)).statusCode,409);
  const ended=await page(s);
  assert.equal(ended('form[data-publication-check]').length,0);
  assert.equal(ended('form[data-removal]').length,1);
  assert.match(ended('[data-publication-history]').text(),/Case #145/);
});

test('partner XML carries the JSON inventory and withdrawals with escaped text, digest, receipt and no private fields',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const title='A & B <rooms> "safe"';
  await publish(s,0,'Partner',title);
  await save(s,await options(s));
  const {path,partnerId,revision}=await issued(s);
  const link=path+'?format=xml';
  const address=new URL((await page(s))('[data-catalog-xml]').val());
  assert.ok(address.pathname+address.search===link);
  assert.equal((await guest.get(path+'?format=html')).statusCode,400);
  const json=(await guest.get(path)).json();
  const xml=await guest.get(link);
  assert.equal(xml.statusCode,200);
  assert.match(xml.headers['content-type'],/^application\/xml/);
  const doc=load(xml.body,{xmlMode:true});
  assert.equal(doc('catalog').attr('mode'),'replace');
  assert.equal(doc('listings listing id').text(),json.listings[0].id);
  assert.equal(doc('listing headline').text(),title);
  assert.equal(doc('listing rent_cents').text(),'114400');
  assert.equal(doc('catalog > expires_at').text(),json.expires_at);
  assert.doesNotMatch(xml.body,/workspace_id|project_id|Sensitive building|<rooms>|Partner|Internal project/);
  assert.equal(xml.headers.etag,'"'+createHash('sha256').update(xml.body).digest('hex')+'"');
  await save(s,{action:'verify-receipt',partnerId,code:xml.headers['x-rankhub-receipt']});
  await save(s,await verification(s,partnerId));
  assert.match((await s.b.get(s.base+'&download=partner-history&partnerId='+partnerId)).body,/,xml,/);
  await save(s,{action:'retire',partnerId,revision,confirm:'yes'});
  const withdrawn=load((await guest.get(link)).body,{xmlMode:true});
  assert.equal(withdrawn('listing').length,0);
  assert.equal(withdrawn('withdrawn id').text(),json.listings[0].id);
  await save(s,{action:'revoke-partner',partnerId,revision:2,confirm:'yes'});
  assert.equal((await guest.get(link)).statusCode,404);
});

test('a new receipt cannot mask unresolved issues and independent partners never share checks for one unit',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const left=await make(s);
  await save(s,{...await options(s),partner:'Partner two'});
  const right=await issued(s);
  await guest.get(left.path);
  await guest.get(right.path);
  const first=await verification(s,left.partnerId);
  const second=await verification(s,right.partnerId);
  assert.notEqual(first.external,second.external);
  assert.equal((await post(s,{...first,partnerId:right.partnerId})).statusCode,409);
  assert.equal((await post(s,{...second,fetchId:first.fetchId})).statusCode,409);
  await save(s,{...first,result:'rejected',url:''});
  await save(s,second);
  const updated=await guest.get(left.path);
  await save(s,{action:'verify-receipt',partnerId:left.partnerId,code:updated.headers['x-rankhub-receipt']});
  const unresolved=await verification(s,left.partnerId);
  assert.equal((await post(s,{...unresolved,result:'accepted',url:''})).statusCode,409);
  assert.equal((await post(s,unresolved)).statusCode,409);
  await q('UPDATE pm_listing_fetches SET fetched_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 2 DAY) WHERE workspace_id=? AND project_id=? AND channel_id=?',
    [s.workspaceId,s.projectId,left.partnerId]);
  const $=await page(s);
  const leftCard=$('[data-partner="'+left.partnerId+'"]');
  assert.match(leftCard.find('[data-publication-status]').text(),/Rejected by partner/);
  assert.match(leftCard.find('[data-publication-status]').text(),/Last fetch over 24 hours ago/);
  assert.equal(leftCard.find('option[value=published]').length,0);
  assert.match($('[data-partner="'+right.partnerId+'"] [data-publication-status]').text(),/Published/);
  await save(s,{...unresolved,result:'corrected'});
  await save(s,{action:'revoke-partner',partnerId:left.partnerId,revision:left.revision,confirm:'yes'});
  assert.equal((await post(s,unresolved)).statusCode,409);
  const ended=await page(s);
  assert.equal(ended('[data-partner="'+left.partnerId+'"] form[data-removal]').length,1);
  assert.equal(ended('[data-partner="'+right.partnerId+'"] form[data-publication-check]').length,1);
});

async function refreshInventory(s,partnerId){
  const card=(await page(s))('[data-partner="'+partnerId+'"]');
  const stamp=card.find('[data-refresh] [name=stamp]').val();
  await save(s,{action:'refresh-partner',listings:await partnerHomes(s,partnerId),partnerId,revision:card.attr('data-revision'),stamp,confirm:'yes'});
}

test('an unresolved mismatch survives identical refreshes and a price replacement until verified against a new fetch',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const {path,partnerId}=await make(s);
  await guest.get(path);
  const original=await verification(s,partnerId);
  await save(s,{...original,result:'price',evidence:'Mismatch #332',url:''});
  for(const replace of [false,true]){
    if(replace){
      await q('UPDATE pm_units SET market_rent_cents=126000 WHERE workspace_id=? AND project_id=? AND id=?',
        [s.workspaceId,s.projectId,s.units[0].id]);
      await save(s,{action:'publish',channel:'Partner',price:'126000',unit:s.units[0].id,revision:s.units[0].revision,
        headline:'New terms',description:'Contact leasing',duration:'14',confirm:'yes'});
    }
    await refreshInventory(s,partnerId);
    const waiting=await page(s);
    assert.match(waiting('[data-publication-status]').text(),/Price mismatch/);
    assert.match(waiting('[data-publication-status]').text(),/Awaiting fetch/);
    assert.equal(waiting('form[data-publication-check]').length,0);
    const fetched=await guest.get(path);
    assert.equal(fetched.json().listings[0].rent_cents,replace?126000:114400);
    await save(s,{action:'verify-receipt',partnerId,code:fetched.headers['x-rankhub-receipt']});
    const current=await verification(s,partnerId);
    assert.equal(current.external,original.external);
    assert.equal(current.listing!==original.listing,replace);
    assert.equal((await post(s,{...current,result:'accepted',url:''})).statusCode,409);
    assert.equal((await post(s,current)).statusCode,409);
    assert.equal((await post(s,{...current,result:'corrected',url:''})).statusCode,400);
    for(const view of ['classic','app']){
      await setView(s.workspaceId,s.userId,view);
      const $=await page(s);
      assert.match($('[aria-label="Partner follow-up"]').text(),/1 issue\b/);
      assert.match($('[data-publication-status]').text(),/Price mismatch/);
      assert.match($('[data-publication-history]').text(),/Mismatch #332/);
      assert.equal($('[data-publication-check] option[value=accepted], [data-publication-check] option[value=published]').length,0);
      assert.equal($('[data-publication-check] option[value=corrected]').length,1);
    }
  }
  const corrected={...await verification(s,partnerId),result:'corrected',evidence:'Case #885'};
  await save(s,corrected);
  const done=await page(s);
  assert.match(done('[data-publication-status]').text(),/Corrected/);
  assert.match(done('[aria-label="Partner follow-up"]').text(),/0 issues/);
  assert.equal((await post(s,corrected)).statusCode,409);
});

test('a confirmed removal after a repeated import resolves an old issue without marking the next offer corrected',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const {path,partnerId}=await make(s);
  await guest.get(path);
  const initial=await verification(s,partnerId);
  await save(s,{...initial,result:'rejected',url:''});
  await guest.get(path);
  await save(s,{action:'withdraw',listing:initial.listing});
  const pending=await page(s);
  const fetchId=pending('[data-removal] [name=fetchId]').val();
  assert.notEqual(fetchId,initial.fetchId);
  assert.match(pending('[data-publication-status]').text(),/Rejected by partner/);
  await save(s,{action:'removed',item:initial.item,fetchId,partnerId,evidence:'Case #729',confirm:'yes'});
  await publish(s);
  await refreshInventory(s,partnerId);
  await guest.get(path);
  const current=await verification(s,partnerId);
  assert.equal(current.external,initial.external);
  const $=await page(s);
  assert.equal($('[data-publication-check] option[value=corrected]').length,0);
  assert.match($('[data-publication-history]').text(),/Rejected by partner/);
  assert.equal((await post(s,{...current,result:'corrected'})).statusCode,409);
  await save(s,current);
});

async function allowInquiry(s){
  const ids=[s.workspaceId,s.projectId,s.units[0].property_id];
  await q("UPDATE pm_properties SET city='Lexington',state='KY',postal='40502',address_line1='123 Secret Rd' WHERE workspace_id=? AND project_id=? AND id=?",ids);
  const input={action:'publish',price:'114400',confirm:'yes',duration:'14',headline:'Bright rental',channel:'Partner',
    unit:s.units[0].id,revision:s.units[0].revision,description:'Contact leasing',page:'yes',area:'yes'};
  const form=(await page(s))('input[name=unit][value="'+input.unit+'"]').closest('form');
  input.city=form.find('[name=city]').val();
  input.state=form.find('[name=state]').val();
  assert.equal(input.city,'Lexington');
  assert.equal((await post(s,{...input,city:'False City'})).statusCode,409);
  await save(s,input);
  return input;
}

test('location and referral permissions are independent, approved once per partner and absent on old feeds',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const old=await make(s);
  const csv=await s.b.get(s.base+'&download=csv');
  assert.ok(!csv.body.includes('city'));
  await allowInquiry(s);
  await publish(s,1);
  const ownerPage=await page(s);
  const stamp=ownerPage('[data-refresh] [name=stamp]').val();
  await save(s,{action:'refresh-partner',listings:await partnerHomes(s,old.partnerId),partnerId:old.partnerId,revision:old.revision,confirm:'yes',stamp,areas:'yes',inquiries:'yes'});
  const legacy=await guest.get(old.path);
  assert.doesNotMatch(legacy.body,/Lexington|inquiry_url|city|state/);
  assert.doesNotMatch((await guest.get(old.path+'?format=xml')).body,/Lexington|inquiry_url|city|state/);
  assert.match((await s.b.get(s.base+'&download=csv')).body,/Lexington,KY/);
  await save(s,{...await options(s),partner:'New partner',areas:'yes',inquiries:'yes'});
  const grant=await issued(s);
  const catalog=await guest.get(grant.path);
  const offers=catalog.json().listings;
  const offer=offers.find(o=>o.headline==='Bright rental');
  assert.equal(offer.city,'Lexington');
  assert.equal(offer.state,'KY');
  assert.ok(offer.inquiry_url?.startsWith('http://localhost:3000/share/rental-feed/'));
  assert.equal(offers.find(o=>o.headline==='Rental 1').inquiry_url,undefined);
  assert.doesNotMatch(catalog.body,/40502|123 Secret|Sensitive building|New partner|One|Partner/);
  const xml=load((await guest.get(grant.path+'?format=xml')).body,{xmlMode:true});
  assert.equal(xml('inquiry_url').text(),offer.inquiry_url);
  assert.equal(xml('listing city').text(),'Lexington');
  const individual=ownerPage('[data-rental-page]').attr('href');
  assert.ok(!catalog.body.includes(individual.split('/')[3].split('?')[0]));
  assert.ok(!catalog.body.includes(grant.path.split('/')[3]));
  await q("UPDATE pm_properties SET city='Frankfort' WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,s.units[0].property_id]);
  const changed=(await guest.get(grant.path)).json();
  assert.deepEqual(changed.withdrawn,[offer.id]);
  const target=new URL(offer.inquiry_url);
  assert.equal((await guest.get(target.pathname+target.search)).statusCode,404);
});

test('public inquiry links are isolated per partner and invalidated on refresh, revoke or reapproval',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const listing=await allowInquiry(s);
  async function grant(partner){
    await save(s,{...await options(s),partner,inquiries:'yes'});
    const entry=await issued(s);
    const offer=(await guest.get(entry.path)).json().listings[0];
    assert.equal(offer.city,undefined);
    assert.ok(offer.inquiry_url);
    const {pathname,search}=new URL(offer.inquiry_url);
    assert.equal(redactUrl(pathname),'/share/rental-feed/[redacted]');
    return {...entry,link:pathname+search};
  }
  const a=await grant('Partner A'),b=await grant('Partner B');
  assert.ok(a.link!==b.link);
  const get=await guest.get(a.link);
  assert.equal(get.statusCode,200);
  assert.match(get.body,/Bright rental/);
  assert.doesNotMatch(get.body,/Partner A|Lexington|123 Secret|Sensitive building/);
  assert.equal((await guest.get(a.link.split('?')[0])).statusCode,404);
  const contact={name:'Prospect',email:'person@example.org',consent:'yes',partnerId:b.partnerId};
  const forged=a.link.replace(/.\?view=/,c=>(c[0]==='1'?'2':'1')+'?view=');
  assert.equal((await guest.post(forged,contact)).statusCode,404);
  assert.equal((await guest.post(a.link,{...contact,consent:'no'})).statusCode,400);
  for(const reply of await Promise.all([guest.post(a.link,contact),guest.post(a.link,contact)])){
    assert.equal(reply.statusCode,200);
    assert.match(reply.body,/Inquiry received/);
    assert.doesNotMatch(reply.body,/Partner A|Partner B|person@example/);
  }
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s);
    assert.equal($('[data-partner="'+a.partnerId+'"] [data-referral]').length,1);
    assert.equal($('[data-partner="'+b.partnerId+'"] [data-referral]').length,0);
    const url=$('[data-partner="'+a.partnerId+'"] [data-referral]').attr('href');
    const card=load((await s.b.get(url)).body);
    assert.ok(card('[data-guest-origin]').text().includes('Partner feed #'+a.partnerId));
    assert.equal(card('[data-guest-origin]').parents('details').length,0);
  }
  const stamp=(await page(s))('[data-partner="'+a.partnerId+'"] [data-refresh] [name=stamp]').val();
  await save(s,{action:'refresh-partner',listings:await partnerHomes(s,a.partnerId),partnerId:a.partnerId,revision:a.revision,stamp,confirm:'yes'});
  assert.equal((await guest.post(a.link,contact)).statusCode,404);
  const newer=new URL((await guest.get(a.path)).json().listings[0].inquiry_url);
  assert.equal((await guest.get(newer.pathname+newer.search)).statusCode,200);
  await save(s,{action:'revoke-partner',partnerId:b.partnerId,revision:b.revision,confirm:'yes'});
  assert.equal((await guest.post(b.link,contact)).statusCode,404);
  await save(s,listing);
  assert.equal((await guest.post(newer.pathname+newer.search,contact)).statusCode,404);
});

test('referrals fail closed on forged stored mappings, disabled permissions, invalid locations and withdrawal',async()=>{
  const s=await setup(),guest=createBrowser(app);
  const listing=await allowInquiry(s);
  const ids=[s.workspaceId,s.projectId];
  await save(s,{...await options(s),areas:'yes',inquiries:'yes'});
  const partner=await issued(s);
  const offer=(await guest.get(partner.path)).json().listings[0];
  const {pathname,search}=new URL(offer.inquiry_url);
  const token=pathname.split('/').at(-1);
  const path=pathname+search;
  const contact={name:'Prospect',email:'renter@example.org',consent:'yes'};
  const key=[...ids,partner.partnerId];
  const stored=await one('SELECT inquiry_hash,listing_id FROM pm_listing_items WHERE workspace_id=? AND project_id=? AND channel_id=?',key);
  assert.equal(stored.inquiry_hash,hashToken(token));
  const substitute='i'+'f'.repeat(64);
  const setHash=hash=>q('UPDATE pm_listing_items SET inquiry_hash=? WHERE workspace_id=? AND project_id=? AND channel_id=?',[hash,...key]);
  await setHash(hashToken(substitute));
  assert.equal((await guest.post(path.replace(token,substitute),contact)).statusCode,404);
  await setHash(stored.inquiry_hash);
  await q('UPDATE pm_listing_channels SET include_inquiries=0 WHERE workspace_id=? AND project_id=? AND id=?',key);
  assert.equal((await guest.post(path,contact)).statusCode,404);
  await q('UPDATE pm_listing_channels SET include_inquiries=1 WHERE workspace_id=? AND project_id=? AND id=?',key);
  assert.equal((await guest.get(path)).statusCode,200);
  await save(s,{action:'withdraw',listing:stored.listing_id});
  assert.equal((await guest.post(path,contact)).statusCode,404);
  assert.equal((await guest.get(path)).statusCode,404);
  const cards=await q('SELECT id FROM pm_applications WHERE workspace_id=? AND project_id=?',ids);
  assert.equal(cards.length,0);
  await q("UPDATE pm_properties SET city='123 Secret Rd' WHERE workspace_id=? AND project_id=? AND id=?",[...ids,s.units[0].property_id]);
  assert.equal((await page(s))('input[name=area]').length,0);
  assert.equal((await post(s,{...listing,city:'123 Secret Rd'})).statusCode,409);
});

test('hosted rental directory requires explicit approval and keeps renter inquiries on the exact public site',async()=>{
  const s=await setup();
  const guest=createBrowser(app);
  await allowInquiry(s);
  await publish(s,1,'Partner','Second floor');
  const build=async mode=>{
    await setView(s.workspaceId,s.userId,mode);
    const $=await page(s);
    const section=$('#rental-sites');
    assert.equal(section.length,1);
    const form=section.find('[data-new-site="Partner"]');
    assert.equal(form.length,1);
    const listing=form.find('input[name=listings]').filter((_,el)=>$(el).closest('label').text().includes('Bright rental'));
    assert.equal(listing.length,1);
    assert.equal(form.find('[type=checkbox]:checked').length,0);
    return {action:'publish-site',stamp:form.find('[name=stamp]').val(),channel:'Partner',listings:listing.val(),
      title:'The Oaks <Homes>',intro:'Homes available this season',duration:'14',inquiries:'yes',confirm:'yes'};
  };
  const data=await build('classic');
  assert.deepEqual(data,await build('app'));
  assert.equal((await post(s,{...data,confirm:'no'})).statusCode,400);
  await save(s,data);
  const site=(await page(s))('[data-vacancy-site]').first();
  const siteId=site.attr('data-vacancy-site');
  const path=site.find('[data-open-site]').attr('href');
  assert.ok(/^\/share\/rental-feed\/s[a-f0-9]{32}\/homes$/.test(path));
  assert.equal(redactUrl(path),'/share/rental-feed/[redacted]/homes');
  const res=await guest.get(path);
  assert.equal(res.statusCode,200);
  assert.match(res.headers['cache-control'],/no-store/);
  assert.equal(res.headers['referrer-policy'],'no-referrer');
  assert.match(res.headers['x-robots-tag'],/noindex/);
  assert.doesNotMatch(res.body,/Sensitive building|Internal project|Partner|Second floor|123 Secret|Lexington|40502|Contact leasing|<Homes>|\/catalog|workspace_id|unit_id/i);
  const $=load(res.body);
  assert.equal($('h1').text().trim(),data.title);
  assert.equal($('article').length,1);
  assert.equal($('article h3').text().trim(),'Bright rental');
  const link=$('article a[href*="view=listing"]').attr('href');
  assert.ok(/^\/share\/rental-feed\/h[a-f0-9]{64}\?view=listing$/.test(link));
  assert.equal(redactUrl(link),'/share/rental-feed/[redacted]');
  assert.equal((await guest.get(link.split('?')[0])).statusCode,404);
  assert.equal((await guest.get(path.split('/homes')[0]+'/catalog')).statusCode,404);
  const sheet=await guest.get(link);
  assert.equal(sheet.statusCode,200);
  assert.doesNotMatch(sheet.body,/Contact leasing|Lexington|123 Secret|40502|Sensitive building|Internal project/);
  const contact={name:'Guest one',email:'guest-one@example.org',consent:'yes',siteId:'9901'};
  assert.equal((await guest.post(link,{...contact,consent:'no'})).statusCode,400);
  for(const response of await Promise.all([guest.post(link,contact),guest.post(link,contact)])){
    assert.equal(response.statusCode,200);
    assert.match(response.body,/Inquiry received/);
    assert.doesNotMatch(response.body,/guest-one@example.org|Guest one|Internal project/);
  }
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const desk=(await page(s))('[data-vacancy-site="'+siteId+'"]');
    const card=desk.find('[data-site-referral]');
    assert.equal(card.length,1);
    const result=await s.b.get(card.attr('href'));
    assert.equal(result.statusCode,200);
    const origin=load(result.body)('[data-guest-origin]');
    assert.ok(origin.text().includes(data.title));
    assert.ok(origin.text().includes('Rental website #'+siteId));
    assert.equal(origin.parents('details').length,0);
    assert.match(result.body,new RegExp('Rental website #'+siteId+'\\b'));
  }
  const revise={...data,action:'refresh-site',revision:'1',siteId,areas:'yes',descriptions:'yes',
    stamp:site.find('[data-refresh-site] [name=stamp]').val()};
  delete revise.duration;
  await save(s,revise);
  assert.equal((await guest.post(link,contact)).statusCode,404);
  const renewed=await guest.get(path);
  assert.equal(renewed.statusCode,200);
  assert.match(renewed.body,/Lexington/);
  assert.match(renewed.body,/Contact leasing/);
  const newer=load(renewed.body)('article a[href*="view=listing"]').attr('href');
  assert.ok(newer&&newer!==link);
  const refreshedPage=await guest.get(newer);
  assert.equal(refreshedPage.statusCode,200);
  assert.match(refreshedPage.body,/Contact leasing/);
  assert.match(refreshedPage.body,/Lexington/);
  const filtered=await guest.get(path+'?q=Bright&max=1000');
  assert.equal(filtered.statusCode,200);
  assert.match(filtered.body,/No rentals match your search/);
  assert.doesNotMatch(filtered.body,/Contact leasing/);
  const bad=await guest.get(path+'?max=1000&max=1200');
  assert.equal(bad.statusCode,400);
  assert.equal(load(bad.body)('main a').attr('href'),path);
  await save(s,{action:'revoke-site',siteId,revision:'2',confirm:'yes'});
  const closed=await guest.get(path);
  assert.equal(closed.statusCode,404);
  assert.doesNotMatch(closed.body,/Lexington|The Oaks|Bright rental|Contact leasing/);
  assert.equal((await guest.get(newer)).statusCode,404);
  assert.equal((await guest.post(newer,contact)).statusCode,404);
  const kept=(await page(s))('[data-vacancy-site="'+siteId+'"] [data-site-referral]').attr('href');
  const after=load((await s.b.get(kept)).body);
  assert.ok(after('[data-guest-origin]').text().includes(data.title));
  assert.ok(after('[data-guest-origin]').text().includes('Version 1'));
  assert.equal(after('[data-guest-origin] a').length,0);
});

test('vacancy search only uses public fields and keeps results stable through sorting and paging',async()=>{
  const {vacancyPage}=await import('../src/pm/vacancy-pages.js');
  const site={title:'Lakeside',intro:'Homes',listings:Array.from({length:15},(_,i)=>({
    headline:'Apartment '+(i+1),description:i===3?'Avoid match':'Bright',rent_cents:100000+i*50,
    bedrooms:i===5?null:i%5,...(i%2?{city:'Albany',state:'NY'}:{}),privateField:'Hidden'
  }))};
  const path='/share/rental-feed/s'+'1'.repeat(32)+'/homes';
  const model=query=>vacancyPage(site,path,query);
  const first=model({sort:'rent-desc',q:'Bright'});
  assert.equal(first.total,14);
  assert.equal(first.available,15);
  assert.equal(first.items.length,12);
  assert.equal(first.items[0].rent_cents,100700);
  assert.equal(first.prev,null);
  const second=model(Object.fromEntries(new URL(first.next,'https://example.org').searchParams));
  assert.equal(second.items.length,2);
  assert.equal(second.next,null);
  assert.ok(second.prev.includes('q=Bright'));
  assert.equal(model({area:'Albany, NY',q:'aPARtMent',beds:'2'}).total,4);
  assert.equal(model({max:'1001'}).total,3);
  assert.equal(model({beds:'0'}).total,2);
  assert.equal(model({q:'Hidden'}).total,0);
  assert.equal(model({max:'1',page:'12'}).items.length,0);
  assert.equal(model({q:'   '}).total,15);
  for(const query of [{q:'x'.repeat(101)},{q:['x','y']},{max:'0'},{max:'1e3'},{beds:'-1'},{page:'0'},
    {next:'https://example.org'},{sort:'__proto__'},{area:'West'.repeat(32)}]){
    assert.throws(()=>model(query),{statusCode:400});
  }
});
