import {test} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {createBrowser} from './helpers.js';
import {app,setup,post,save,publish,page,options,issued,setView,allHomes} from './pm.syndication.fixtures.js';
const {publicData}=await import('../src/pm/listings-availability.js');
const {vacancyPage}=await import('../src/pm/vacancy-pages.js');

const offer=s=>({action:'publish',channel:'Partner',unit:s.units[0].id,revision:s.units[0].revision,price:'114400',
  duration:'14',headline:'Garden apartment',description:'Ask about availability.',page:'yes',confirm:'yes',
  monthly_fee:'56.01',one_time_fee:'200',refundable_deposit:'500.5',application_fee:'0',confirm_costs:'yes'});
const expected={required_monthly_cents:5601,monthly_total_cents:120001,one_time_cents:20000,
  refundable_deposit_cents:50050,application_fee_cents:0};
const details=$=>{
  const text=$('[data-listing-costs]').first().text();
  for(const price of ['$56.01','$1,200.01','$200.00','$500.50','$0.00'])assert.ok(text.includes(price),price);
};
const homePage=async(s)=>{
  const form=(await page(s))('[data-new-site="Partner"]');
  await save(s,{action:'publish-site',channel:'Partner',duration:'7',title:'Available rentals',intro:'Find a home',
    stamp:form.find('[name=stamp]').val(),listings:allHomes(form),inquiries:'yes',confirm:'yes'});
  return (await page(s))('[data-open-site]').attr('href');
};

test('explicitly approved costs reach owner panels, public listings and all inquiry paths, XML and CSV with exact cents',async()=>{
  const s=await setup(),guest=createBrowser(app);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await page(s),form=$('input[name=unit]').first().closest('form');
    for(const name of ['monthly_fee','one_time_fee','refundable_deposit','application_fee','confirm_costs'])
      assert.equal(form.find('label input[name="'+name+'"]').length,1,name);
  }
  await save(s,offer(s));
  const $=await page(s);
  details($);
  const direct=$('[data-listing]').attr('href'),publicPage=$('[data-rental-page]').attr('href');
  const website=await homePage(s);
  await save(s,{...await options(s),inquiries:'yes'});
  const partner=await issued(s);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const panel=await page(s);
    for(const selector of ['#feeds','[data-new-site]','[data-syndicate]','[data-refresh]'])
      assert.ok(panel(selector+' [data-listing-costs]').text().includes('$1,200.01'),selector);
  }
  const preview=await s.b.get(s.base+'&download=preview&partnerId='+partner.partnerId+'&format=json');
  const pulled=await guest.get(partner.path);
  assert.equal(preview.body,pulled.body);
  const partnerItem=pulled.json().listings[0];
  const xml=load((await guest.get(partner.path+'?format=xml')).body,{xmlMode:true});
  const csv=(await s.b.get(s.base+'&download=csv')).body.replace(/^\uFEFF/,'').trim().split(/\r?\n/);
  const raw=(await guest.get(direct)).json();
  for(const [field,amount] of Object.entries(expected)){
    assert.equal(raw[field],amount,field);
    assert.equal(partnerItem[field],amount,field);
    assert.equal(xml('listing '+field).text(),String(amount),field);
    assert.equal(csv[1].split(',')[csv[0].split(',').indexOf(field)],String(amount),field);
  }
  const search=load((await guest.get(website+'?total=1200.01')).body);
  details(search);
  assert.equal(search('input[name=total]').val(),'1200.01');
  assert.equal(load((await guest.get(website+'?total=1200.00')).body)('[data-listing-costs]').length,0);
  const p=new URL(partnerItem.inquiry_url);
  const paths=[publicPage,p.pathname+p.search,search('a[href*="view=listing"]').first().attr('href')];
  for(const path of paths){
    const res=await guest.get(path);
    assert.equal(res.statusCode,200);
    details(load(res.body));
    assert.doesNotMatch(res.body,/Sensitive building/);
  }
  await save(s,{...offer(s),monthly_fee:'56.02'});
  for(const path of paths)assert.equal((await guest.get(path)).statusCode,404);
  assert.ok((await guest.get(partner.path)).json().withdrawn.includes(partnerItem.id));
  assert.equal(load((await guest.get(website)).body)('[data-listing-costs]').length,0);
});

test('blank costs preserve legacy feed hashes and headers, disclosed zero differs from unknown, invalid edits never replace an offer',async()=>{
  const s=await setup(),guest=createBrowser(app);
  await publish(s);
  const path=(await page(s))('[data-listing]').attr('href');
  const original=(await guest.get(path)).body;
  const csv=await s.b.get(s.base+'&download=csv');
  assert.doesNotMatch(csv.body,/required_monthly|monthly_total|application_fee/);
  const published=JSON.parse(original);
  assert.deepEqual(Object.keys(published),['headline','description','rent_cents','currency','period','bedrooms','expires_at']);
  const legacy={headline:'Test',description:'Text',approved_rent:500,expires_at:'2027-01-01',beds:null};
  assert.equal(JSON.stringify(publicData(legacy)),JSON.stringify(publicData({...legacy,required_monthly_cents:null,one_time_cents:null,
    refundable_deposit_cents:null,application_fee_cents:null})));
  for(const extra of [{confirm_costs:''},{monthly_fee:'20.001'},{one_time_fee:'-2.50'},{refundable_deposit:'1e3'},
    {application_fee:['3','4']},{monthly_fee:'10000000000000000000'},{monthly_fee:0.01},{application_fee:' '}]){
    assert.equal((await post(s,{...offer(s),...extra})).statusCode,400);
    assert.equal((await guest.get(path)).body,original);
  }
  await save(s,{...offer(s),monthly_fee:'',one_time_fee:'',refundable_deposit:''});
  const partial=(await guest.get((await page(s))('[data-listing]').attr('href'))).json();
  assert.equal(partial.application_fee_cents,0);
  assert.ok(!('required_monthly_cents' in partial)&&!('monthly_total_cents' in partial)&&!('one_time_cents' in partial));
  await save(s,{...offer(s),monthly_fee:'0'});
  const explicit=(await guest.get((await page(s))('[data-listing]').attr('href'))).json();
  assert.equal(explicit.monthly_total_cents,114400);
});

test('monthly budget keeps unknown totals out, preserves exact cents, stable ties, base-rent search and pagination',()=>{
  const home=(id,total)=>({headline:'Home '+id,description:'',rent_cents:10000,monthly_total_cents:total});
  const base='/homes',site={listings:[home(0),home(1,10001),home(2,10000),home(3,10001)]};
  const search=query=>vacancyPage(site,base,query);
  assert.equal(search({max:'100'}).total,4);
  assert.deepEqual(search({total:'100.00'}).items,[site.listings[2]]);
  assert.equal(search({total:'100.01'}).total,3);
  for(const [sort,order] of [['total-asc',[2,1,3,0]],['total-desc',[1,3,2,0]]])
    assert.deepEqual(search({sort}).items,order.map(i=>site.listings[i]));
  for(const total of ['-1','0.001','100.019','1e2','99999999999999999999',['2']])assert.throws(()=>search({total}),{statusCode:400});
  site.listings.push(...Array.from({length:14},(_,i)=>home(4+i,10001)));
  const next=search({total:'100.01',sort:'total-desc'}).next;
  assert.match(next,/total=100.01/);assert.match(next,/sort=total-desc/);
});

test('a reapproval from a blank or older form cannot silently discard published fees',async()=>{
  const s=await setup(),guest=createBrowser(app);
  await save(s,offer(s));
  const path=(await page(s))('[data-listing]').attr('href');
  const blank={...offer(s),monthly_fee:'',one_time_fee:'',refundable_deposit:'',application_fee:'',confirm_costs:''};
  assert.equal((await post(s,blank)).statusCode,409);
  assert.equal((await guest.get(path)).json().monthly_total_cents,120001);
  await save(s,{...blank,confirm_costs:'yes'});
  assert.equal((await guest.get(path)).statusCode,404);
  const updated=(await guest.get((await page(s))('[data-listing]').attr('href'))).json();
  assert.ok(!('application_fee_cents' in updated)&&!('monthly_total_cents' in updated));
});

test('renter errors explain exact budgets and rate limits without disclosing fields or creating a card',async()=>{
  const s=await setup(),guest=createBrowser(app);
  await save(s,offer(s));
  const website=await homePage(s),link=(await page(s))('[data-rental-page]').attr('href');
  const bad=await guest.get(website+'?total=9.999');
  assert.equal(bad.statusCode,400);
  assert.match(bad.body,/two decimal places/);
  const {consumeRateLimit}=await import('../src/security.js');
  const {one}=await import('../src/db.js');
  for(let i=0;i<18;i++)await consumeRateLimit('pm-listing:POST:127.0.0.1',{limit:18,seconds:900});
  const r=await guest.post(link,{name:'Do Not Echo',email:'private-person@example.org',consent:'yes'});
  assert.equal(r.statusCode,429);
  assert.equal(r.headers['retry-after'],'900');
  assert.match(r.headers['cache-control'],/no-store/);
  const $=load(r.body);
  assert.match($('main').text(),/inquiry was not sent/i);
  assert.match($('main').text(),/15 minutes/);
  assert.doesNotMatch(r.body,/private-person|Do Not Echo|Garden apartment/);
  assert.ok(!r.body.includes(link.split('/')[3].split('?')[0]));
  const exists=await one('SELECT id FROM pm_applications WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  assert.equal(!!exists,false);
});
