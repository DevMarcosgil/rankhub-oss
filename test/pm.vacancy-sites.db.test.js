import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {txRetry}=await import('../src/crm/store.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {hashToken,newHexToken}=await import('../src/util/token-hash.js');
const {seal}=await import('../src/vault.js');
const {businessDay}=await import('../src/field/store.js');
const {createCard}=await import('../src/pm/applications.js');
const {vacancyDashboard,updateSite,publicVacancySite,vacancyInquiry,recordVacancyReferral}=await import('../src/pm/vacancy-sites.js');
before(async()=>resetTables());
after(async()=>closePool());

const tokenOf=path=>path.split('/')[3].split('?')[0];
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',
    workspaceName:'Secret workspace',plan:'internal'});
  const projectId=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Secret business','')",[workspaceId])).insertId;
  await setWorkspaceApps(workspaceId,['pm']);
  const s={workspaceId,userId,projectId},ids=[workspaceId,projectId],channel='Secret channel';
  const p=await createProperty(s,{name:'Secret property',city:'Lexington',state:'KY',postal:'40502',
    address_line1:'123 Secret St',unit_labels:'Suite A\nSuite B\nSuite C\nSuite D'});
  const units=(await readProperty(s,p.id)).units;
  await q('UPDATE pm_units SET market_rent_cents=114400,beds=2 WHERE workspace_id=? AND project_id=? AND property_id=?',[...ids,p.id]);
  const tokens=[];
  const listing=async(index,selectedChannel=channel)=>{
    const unit=units[index],token=newHexToken(),hash=hashToken(token);
    tokens.push(token);
    const row=await q(`INSERT INTO pm_listing_feeds (workspace_id,project_id,property_id,unit_id,unit_revision,channel,headline,
        description,approved_rent,approved_by,expires_at,token_hash,token_sealed,allow_inquiry,approved_city,approved_state)
      VALUES (?,?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 14 DAY),?,?,?,?,?)`,[...ids,p.id,unit.id,unit.revision,
      selectedChannel,'Home '+index,'Office@example.org',114400,userId,hash,
      JSON.stringify(seal(token,'rental-feed:'+ids.join(':')+':'+hash)),index===1?0:1,index===1?'':'Lexington',index===1?'':'KY']);
    return row.insertId;
  };
  const first=await listing(0),second=await listing(1),other=await listing(2,'Off channel');
  const dashboard=()=>vacancyDashboard(s);
  const payload=async()=>{
    const {stamp}= (await dashboard()).siteGroups.find(g=>g.name===channel);
    return {action:'publish-site',stamp,channel,title:'Open homes',intro:'Explore the available homes.',duration:'7',
      listings:String(first),confirm:'yes'};
  };
  const publish=async(extra={})=>{
    const created=await updateSite(s,{...await payload(),...extra});
    const site=(await dashboard()).sites.find(r=>r.id===created.id);
    return {...site,token:tokenOf(site.path)};
  };
  const refresh=site=>({action:'refresh-site',stamp:site.group.stamp,channel,siteId:site.id,revision:site.revision,
    listings:[first,second],title:'More homes',intro:'Review current availability.',confirm:'yes'});
  const revoke=site=>updateSite(s,{action:'revoke-site',siteId:site.id,revision:site.revision,confirm:'yes'});
  return {s,ids,p,units,listing,tokens,first,second,other,dashboard,payload,publish,refresh,revoke};
}

test('a new website publishes only selected current approvals with no private links, contact, broad area or automatic additions',async()=>{
  const t=await setup(),body=await t.payload();
  for(const change of [{listings:[]},{confirm:'no'},{title:''},{duration:'90'},{intro:'Email /share/rental-feed/'+t.tokens[0]},
    {listings:[t.first,t.first]}]) await assert.rejects(updateSite(t.s,{...body,...change}),{statusCode:400});
  await assert.rejects(updateSite(t.s,{...body,listings:t.other}),{statusCode:409});
  const site=await t.publish();
  assert.equal(site.liveCount,1);
  assert.deepEqual(site.selected,[t.first]);
  assert.match(site.token,/^s[a-f0-9]{32}$/);
  const stored=await one('SELECT * FROM pm_vacancy_sites WHERE workspace_id=? AND project_id=? AND id=?',[...t.ids,site.id]);
  assert.equal(stored.token_hash,hashToken(site.token));
  assert.ok(!JSON.stringify(stored).includes(site.token));
  const directory=await publicVacancySite(site.token);
  assert.deepEqual(Object.keys(directory).sort(),['expires_at','intro','listings','title']);
  const [card]=directory.listings;
  assert.equal(directory.listings.length,1);
  assert.equal(card.headline,'Home 0');
  assert.equal(card.description,'');
  assert.equal(card.rent_cents,114400);
  assert.doesNotMatch(JSON.stringify(directory),/Suite|Secret|Lexington|40502|@|homes\/|inquiry_|token|_id/i);
  assert.ok(!t.tokens.some(raw=>JSON.stringify(directory).includes(raw)));
  assert.equal(await publicVacancySite(t.tokens[0]),null);
  assert.equal(await vacancyInquiry(site.token),null);
  await t.listing(3);
  assert.equal((await publicVacancySite(site.token)).listings.length,1);
  await assert.rejects(updateSite(t.s,body),{statusCode:409});
  await assert.rejects(updateSite(t.s,t.refresh(site)),{statusCode:409});
});

test('legacy website text with private links is withheld from directory and inquiry reads',async()=>{
  const t=await setup(),site=await t.publish({inquiries:'yes'});
  const inquiry=tokenOf((await publicVacancySite(site.token)).listings[0].inquiry_url);
  const prior=await vacancyInquiry(inquiry);
  await q('UPDATE pm_vacancy_sites SET intro=? WHERE workspace_id=? AND project_id=? AND id=?',
    ['See /share/application/'+t.tokens[0],...t.ids,site.id]);
  const blocked=(await t.dashboard()).sites.find(r=>r.id===site.id);
  assert.ok(blocked.blocked&&blocked.group&&!blocked.path&&!blocked.liveCount);
  await assert.rejects(updateSite(t.s,{action:'rotate-site',siteId:site.id,revision:1,confirm:'yes'}),{statusCode:409});
  assert.ok(await publicVacancySite(site.token)===null);
  assert.ok(await vacancyInquiry(inquiry)===null);
  assert.ok(await txRetry(db=>vacancyInquiry(inquiry,db,prior))===null);
});

test('explicit options only apply to eligible offers, refresh keeps site expiry and invalidates all older inquiry credentials',async()=>{
  const t=await setup(),other=await setup();
  const site=await t.publish({inquiries:'yes',areas:'yes',descriptions:'yes',listings:[t.first,t.second]});
  const homes=(await publicVacancySite(site.token)).listings;
  const first=homes.find(o=>o.headline==='Home 0'),second=homes.find(o=>o.headline==='Home 1');
  assert.equal(first.city,'Lexington');
  assert.equal(first.state,'KY');
  assert.equal(first.description,'Office@example.org');
  assert.equal(second.inquiry_url,undefined);
  assert.equal(second.city,undefined);
  assert.match(first.inquiry_url,/^\/share\/rental-feed\/h[a-f0-9]{64}\?view=listing$/);
  const inquiry=tokenOf(first.inquiry_url);
  assert.ok(!first.inquiry_url.includes(site.token)&&!t.tokens.some(token=>first.inquiry_url.includes(token)));
  const prior=await vacancyInquiry(inquiry);
  assert.equal(prior.site_id,site.id);
  assert.equal(prior.id,t.first);
  assert.equal(prior.description,'Office@example.org');
  assert.equal(prior.include_descriptions,1);
  assert.equal(await vacancyInquiry('h'+'f'.repeat(64)),null);
  assert.equal(await publicVacancySite(inquiry),null);
  const input={...t.refresh(site),inquiries:'yes'};
  await assert.rejects(updateSite(other.s,input),{statusCode:404});
  const race=await Promise.allSettled([updateSite(t.s,input),updateSite(t.s,input)]);
  assert.equal(race.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(race.find(result=>result.status==='rejected').reason.statusCode,409);
  const latest=(await t.dashboard()).sites[0];
  assert.ok(latest.path===site.path);
  assert.equal(latest.revision,2);
  assert.equal(latest.expires_at.getTime(),site.expires_at.getTime());
  assert.equal(await vacancyInquiry(inquiry),null);
  assert.equal(await txRetry(db=>vacancyInquiry(inquiry,db,prior)),null);
  const renewed=(await publicVacancySite(site.token)).listings.find(o=>o.inquiry_url);
  assert.equal(renewed.description,'');
  assert.equal(renewed.city,undefined);
  const fresh=tokenOf(renewed.inquiry_url);
  assert.ok(fresh!==inquiry);
  const current=await vacancyInquiry(fresh);
  assert.equal(current.include_descriptions,0);
  assert.equal(current.description,'');
  assert.ok(!current.approved_city);
  await assert.rejects(t.revoke(site),{statusCode:409});
  await t.revoke(latest);
  assert.equal(await publicVacancySite(site.token),null);
  assert.equal(await vacancyInquiry(fresh),null);
  await assert.rejects(t.revoke(latest),{statusCode:409});
});

test('inquiry attribution belongs to one exact site revision, persists on refresh, and hides redacted cards',async()=>{
  const t=await setup();
  const site=await t.publish({inquiries:'yes'});
  const token=tokenOf((await publicVacancySite(site.token)).listings[0].inquiry_url);
  const row=await vacancyInquiry(token);
  const {id}=await txRetry(async db=>{
    const current=await vacancyInquiry(token,db,row);
    const card=await createCard(db,t.s,{unit:current.unit_id,name:'Private renter',email:'renter@example.org',
      source:'listing',due:businessDay().date},{publicOrigin:'Website inquiry with email consent'});
    await recordVacancyReferral(db,current,card.id);
    return card;
  });
  await updateSite(t.s,t.refresh(site));
  const referral=await one('SELECT * FROM pm_vacancy_referrals WHERE workspace_id=? AND project_id=? AND application_id=?',[...t.ids,id]);
  assert.equal(referral.site_id,site.id);
  assert.equal(referral.revision,1);
  assert.equal(referral.site_title,site.title);
  assert.doesNotMatch(JSON.stringify(referral),/renter|@|share\/rental/);
  assert.equal((await t.dashboard()).sites[0].referrals[0].application_id,id);
  await q('UPDATE pm_applications SET redacted_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',[...t.ids,id]);
  assert.deepEqual((await t.dashboard()).sites[0].referrals,[]);
});

test('terms, approvals, access, entitlement, membership and expiration are checked against current data',async()=>{
  const t=await setup(),site=await t.publish({inquiries:'yes'});
  const inquiry=tokenOf((await publicVacancySite(site.token)).listings[0].inquiry_url);
  const unavailable=async()=>{
    assert.equal(await publicVacancySite(site.token),null);
    assert.equal(await vacancyInquiry(inquiry),null);
  };
  await setWorkspaceApps(t.s.workspaceId,['pm'],{status:'canceled'});
  await unavailable();
  await setWorkspaceApps(t.s.workspaceId,['pm']);
  const who=[t.s.workspaceId,t.s.userId];
  await q('UPDATE users SET deactivated_at=NOW() WHERE workspace_id=? AND id=?',who);
  await unavailable();
  await q('UPDATE users SET deactivated_at=NULL WHERE workspace_id=? AND id=?',who);
  await q("UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?",who);
  await unavailable();
  await assert.rejects(t.dashboard(),{statusCode:403});
  await q("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND user_id=?",who);
  const unit=[...t.ids,t.units[0].id];
  await q('UPDATE pm_units SET market_rent_cents=117700 WHERE workspace_id=? AND project_id=? AND id=?',unit);
  assert.equal(await vacancyInquiry(inquiry),null);
  assert.deepEqual((await publicVacancySite(site.token)).listings,[]);
  await q('UPDATE pm_units SET market_rent_cents=114400 WHERE workspace_id=? AND project_id=? AND id=?',unit);
  assert.deepEqual((await publicVacancySite(site.token)).listings,[]);
  await updateSite(t.s,t.refresh((await t.dashboard()).sites[0]));
  assert.equal((await publicVacancySite(site.token)).listings.length,2);
  await q("UPDATE pm_listing_feeds SET description='Secret modification' WHERE workspace_id=? AND project_id=? AND id=?",[...t.ids,t.first]);
  assert.equal((await publicVacancySite(site.token)).listings.length,1);
  await q('UPDATE pm_vacancy_sites SET expires_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',[...t.ids,site.id]);
  await unavailable();
});

test('separate sites cannot borrow a credential, obtain hidden contact details or write attribution to an unrelated home',async()=>{
  const t=await setup();
  const body=await t.payload();
  await assert.rejects(updateSite(t.s,{...body,duration:{toString:null}}),{statusCode:400});
  const a=await t.publish({inquiries:'yes'});
  const b=await t.publish({inquiries:'yes',title:'Another public page',descriptions:'yes'});
  const link=async site=>tokenOf((await publicVacancySite(site.token)).listings[0].inquiry_url);
  const left=await link(a),right=await link(b);
  assert.ok(left!==right);
  const prior=await vacancyInquiry(left);
  const current=await vacancyInquiry(right);
  assert.equal(await txRetry(db=>vacancyInquiry(right,db,prior)),null);
  const other=await txRetry(db=>createCard(db,t.s,{unit:t.units[1].id,name:'Private',email:'private@example.org',
    source:'listing',due:businessDay().date},{publicOrigin:'Website inquiry with email consent'}));
  await assert.rejects(txRetry(db=>recordVacancyReferral(db,current,other.id)),{statusCode:404});
  const token='h'+'a'.repeat(64);
  await q('UPDATE pm_vacancy_items SET inquiry_hash=? WHERE workspace_id=? AND project_id=? AND site_id=?',[hashToken(token),...t.ids,a.id]);
  assert.equal(await vacancyInquiry(token),null);
  assert.equal(await vacancyInquiry(left),null);
  assert.equal((await publicVacancySite(a.token)).listings[0].inquiry_url,undefined);
  assert.equal((await vacancyInquiry(right)).site_id,b.id);
  await q('UPDATE pm_listing_feeds SET active_slot=id,revoked_at=UTC_TIMESTAMP() WHERE workspace_id=? AND project_id=? AND id=?',[...t.ids,t.first]);
  assert.equal(await vacancyInquiry(right),null);
  assert.deepEqual((await publicVacancySite(b.token)).listings,[]);
});
