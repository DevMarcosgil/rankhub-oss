import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {businessDay}=await import('../src/field/store.js');
const {createProperty,readProperty}=await import('../src/pm/properties.js');
const {hashOffer}=await import('../src/pm/listings-referrals.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

const contact={name:'New renter',email:'renter@example.org',consent:'yes'};
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',
    workspaceName:'Leasing office',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm']);
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Test homes','')",[workspaceId])).insertId;
  const owner=createBrowser(app,{cookie:'rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  const guest=createBrowser(app),ids=[workspaceId,projectId],scope={workspaceId,userId,projectId};
  const prop=await createProperty(scope,{name:'Test property',unit_labels:'One'});
  const [unit]=(await readProperty(scope,prop.id)).units;
  await q('UPDATE pm_units SET market_rent_cents=129900 WHERE workspace_id=? AND project_id=? AND id=?',[...ids,unit.id]);
  const base='/pm/listings?project='+projectId,queue='/pm/applications?project='+projectId;
  const offer={action:'publish',channel:'Homes',price:'129900',headline:'Available home',description:'Contact the office.',
    unit:unit.id,revision:unit.revision,page:'yes',duration:'14',confirm:'yes'};
  const post=body=>owner.post(base,{project:projectId,...body});
  const save=async body=>assert.equal((await post(body)).statusCode,303);
  const page=async()=>load((await owner.get(base)).body);
  const cards=()=>q(`SELECT a.id,a.stage,a.follow_up_on,c.guest_name,h.action_label,h.user_id
    FROM pm_applications a JOIN pm_applicants c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id
      AND c.application_id=a.id AND c.position_no=1
    JOIN pm_application_history h ON h.workspace_id=a.workspace_id AND h.project_id=a.project_id AND h.application_id=a.id
    WHERE a.workspace_id=? AND a.project_id=? AND a.unit_id=? ORDER BY a.id,h.id`,[...ids,unit.id]);
  const inquire=async(link,extra={})=>{
    const response=await guest.post(link,{...contact,...extra});
    assert.equal(response.statusCode,200);
    assert.match(response.body,/Inquiry received/);
    assert.doesNotMatch(response.body,/renter@example|New renter|Old renter|Retry name/);
  };
  const retry=link=>Promise.all([inquire(link),inquire(link)]);
  const partner=async name=>{
    const form=(await page())('[data-syndicate="Homes"]');
    const stamp=form.find('[name=stamp]').val(),listings=form.find('[name=listings]').val();
    await save({action:'syndicate',listings,channel:'Homes',duration:'14',partner:name,inquiries:'yes',stamp,confirm:'yes'});
    const section=(await page())('[data-partner]').first();
    const path=new URL(section.find('[data-catalog]').val()).pathname;
    const [item]=(await guest.get(path)).json().listings;
    const url=new URL(item.inquiry_url);
    return {link:url.pathname+url.search,path,id:Number(section.attr('data-partner')),external:item.id};
  };
  await save(offer);
  const live=await page(),direct=live('[data-rental-page]').attr('href'),listing=live('input[name=listing]').first().val();
  return {workspaceId,userId,projectId,ids,guest,owner,base,queue,offer,post,save,page,cards,inquire,retry,partner,direct,listing};
}

test('a public request cannot disappear into a staff-created or completed card, and retries keep the original contact',async()=>{
  const s=await setup(),project=s.projectId;
  const manual=await s.owner.post(s.queue,{project,action:'create',unit:s.offer.unit,name:'Old renter',
    email:contact.email,source:'listing',due:businessDay().date});
  assert.equal(manual.statusCode,303);
  const before=await s.cards();
  await s.retry(s.direct);
  await s.inquire(s.direct,{name:'Retry name',email:'RENTER@EXAMPLE.ORG'});
  const current=await s.cards();
  assert.equal(current.length,2);
  assert.deepEqual(current[0],before[0]);
  assert.equal(current[1].user_id,null);
  assert.equal(current[1].guest_name,contact.name);
  assert.ok(current[1].follow_up_on);
  assert.ok(current[1].action_label.startsWith('Public listing #'+s.listing+' · permission to reply by email'));
  const close=await s.owner.post(s.queue,{project,action:'close',reason:'other',card:current[1].id,revision:1});
  assert.equal(close.statusCode,303);
  await s.retry(s.direct);
  const open=async()=>(await s.cards()).filter(c=>c.user_id===null&&c.stage==='inquiry');
  const afterClose=await open();
  assert.equal(afterClose.length,1);
  const [next]=afterClose;
  assert.notEqual(next.id,current[1].id);
  await q("UPDATE pm_applications SET stage='drafted' WHERE workspace_id=? AND project_id=? AND id=?",[...s.ids,next.id]);
  await s.inquire(s.direct);
  assert.equal((await open()).length,1);
  await s.save(s.offer);
  const replacement=(await s.page())('[data-rental-page]').attr('href');
  await s.inquire(replacement);
  const currentCards=await open();
  assert.equal(currentCards.length,2);
  await q('UPDATE pm_applications SET created_at=DATE_SUB(UTC_TIMESTAMP(3),INTERVAL 25 HOUR) WHERE workspace_id=? AND project_id=? AND id=?',
    [...s.ids,currentCards.at(-1).id]);
  await s.inquire(replacement);
  assert.equal((await open()).length,3);
});

test('one email and unit can have independently attributed partner and website inquiries in both shells',async()=>{
  const s=await setup(),a=await s.partner('First'),b=await s.partner('Second');
  const form=(await s.page())('[data-new-site="Homes"]');
  const site={channel:'Homes',title:'Rental website',intro:'Available homes',listings:s.listing,inquiries:'yes',confirm:'yes'};
  await s.save({...site,action:'publish-site',duration:'14',stamp:form.find('[name=stamp]').val()});
  const section=(await s.page())('[data-vacancy-site]').first(),siteId=section.attr('data-vacancy-site');
  const website=async()=>load((await s.guest.get(section.find('[data-open-site]').attr('href'))).body)('article a[href*="view=listing"]').attr('href');
  for(const link of [a.link,b.link,await website()])await s.retry(link);
  await s.save({...site,action:'refresh-site',revision:'1',siteId,stamp:section.find('[data-refresh-site] [name=stamp]').val()});
  await s.inquire(await website());
  const cards=await s.cards();
  assert.equal(cards.length,4);
  assert.ok(cards.every(card=>card.user_id===null&&card.action_label.includes('permission to reply by email')));
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const desk=await s.page();
    const queue=load((await s.owner.get(s.queue+'&source=listing')).body);
    assert.equal(queue('a.pmo-row').length,4);
    for(const partner of [a,b]){
      const link=desk('[data-partner="'+partner.id+'"] [data-referral]');
      assert.equal(link.length,1);
      const card=load((await s.owner.get(link.attr('href'))).body);
      assert.ok(card('[data-guest-origin]').text().includes('Partner feed #'+partner.id));
    }
    const links=desk('[data-site-referral]');
    assert.equal(links.length,2);
    for(const [i,el] of links.toArray().entries()){
      const card=load((await s.owner.get(desk(el).attr('href'))).body);
      assert.ok(card('[data-guest-origin]').text().includes('Rental website #'+siteId+' · Version '+(2-i)));
    }
  }
});

test('unsafe public text is rejected before replacing an approved listing or its partner link',async()=>{
  const s=await setup(),partner=await s.partner('Local');
  for(const change of [{headline:'Read /ShArE/application/token'},{description:'Access '+ 'A1'.repeat(16)},
    {description:'Visit https://example.org/share/application/'+ 'a'.repeat(32)},{description:'Text\u0007code'}]){
    const result=await s.post({...s.offer,...change});
    assert.equal(result.statusCode,400);
    assert.doesNotMatch(result.body,/share\/application|a{32}/i);
  }
  for(const url of [s.direct,partner.link])assert.equal((await s.guest.get(url)).statusCode,200);
  assert.equal((await s.guest.get(partner.path)).json().listings.length,1);
});

test('old private text is withheld from public pages, inquiry posts, partner feeds and listing exports',async()=>{
  const s=await setup(),partner=await s.partner('Local');
  const secret='A1'.repeat(16);
  await q('UPDATE pm_listing_feeds SET description=? WHERE workspace_id=? AND project_id=? AND id=?',
    ['Access '+secret,...s.ids,s.listing]);
  // Recreate a legacy approval of this content so a changed hash alone
  // cannot explain why the partner catalog removes it.
  const [legacy]=await q(`SELECT f.headline,f.description,f.approved_rent,f.expires_at,f.approved_city,f.approved_state,u.beds
    FROM pm_listing_feeds f JOIN pm_units u ON u.workspace_id=f.workspace_id AND u.project_id=f.project_id
      AND u.id=f.unit_id AND u.property_id=f.property_id WHERE f.workspace_id=? AND f.project_id=? AND f.id=?`,[...s.ids,s.listing]);
  await q('UPDATE pm_listing_items SET content_hash=? WHERE workspace_id=? AND project_id=? AND listing_id=? AND channel_id=?',
    [hashOffer(legacy),...s.ids,s.listing,partner.id]);
  for(const url of [s.direct.split('?')[0],s.direct,partner.link]){
    const result=await s.guest.get(url);
    assert.equal(result.statusCode,404);
    assert.ok(!result.body.includes(secret));
  }
  assert.equal((await s.guest.post(s.direct,contact)).statusCode,404);
  assert.equal((await s.cards()).length,0);
  const csv=await s.owner.get(s.base+'&download=csv');
  assert.equal(csv.statusCode,200);
  assert.ok(!csv.body.includes(secret)&&!csv.body.includes(s.offer.headline));
  const json=(await s.guest.get(partner.path)).json();
  assert.deepEqual(json.listings,[]);
  assert.deepEqual(json.withdrawn,[partner.external]);
  const xml=await s.guest.get(partner.path+'?format=xml');
  assert.ok(!xml.body.includes(secret));
  assert.equal(load(xml.body,{xmlMode:true})('withdrawn id').text(),partner.external);
  await q("UPDATE pm_listing_feeds SET description='Contact office',headline='Read /ShArE/application/secret' WHERE workspace_id=? AND project_id=? AND id=?",[...s.ids,s.listing]);
  assert.equal((await s.guest.get(s.direct)).statusCode,404);
  await q('UPDATE pm_listing_feeds SET headline=? WHERE workspace_id=? AND project_id=? AND id=?',['Home\u0007available',...s.ids,s.listing]);
  assert.equal((await s.guest.get(s.direct)).statusCode,404);
  await s.save({...s.offer,description:'Contact the office.\r\nLeasing@example.org'});
  assert.equal((await s.guest.get(s.direct)).statusCode,404);
  const fresh=(await s.page())('[data-rental-page]').attr('href');
  assert.equal((await s.guest.get(fresh)).statusCode,200);
});
