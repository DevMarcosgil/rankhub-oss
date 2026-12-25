import { identity as tr } from '../src/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import ejs from 'ejs';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';
import { marketOverhead, quote, start } from '../src/learn/market-engine.js';
import { marketMilestones } from '../src/learn/market-milestones.js';
import { channelOutlook } from '../src/learn/market-channels.js';

const sample = [
  {name:'Park <West>', lat:38.05, lng:-84.49, radiusKm:2.5, shares:[30,55,15]},
  {name:'Harbor', lat:37.9, lng:-84.39, shares:[50,20,30]},
  {name:'Unplaced', lat:null, lng:null, shares:[40,40,20]},
  {name:'Outside Mercator', lat:89, lng:1, shares:[0,50,50]},
];
const template = fs.readFileSync(new URL('../views/ros/market-board.ejs',import.meta.url),'utf8');
function render(rows,selected=0) {
  const areas=rows.map(r=>({sales:[20,10,5],demand:35,competition:60,...r}));
  const state={areas,month:3,setup:{turns:12,vertical:'services'},players:[
    {name:'Our team',token:'NEVER_SEND_OTHER_FIELDS'}, {name:'Group </div>'}, {name:'Company C'},
  ]};
  const timeline=[0,1,2,3].map(month=>({month,
    firms:state.players.map((_,i)=>({staff:1+i,seo:25,reputation:40,profit:100*month,cash:12000,ads:300*i,focus:month?'quality':null,area:month?0:null})),
    areas:areas.map(a=>({sales:month===3?a.sales:month?[1,month*3,0]:[0,0,0],visitors:[4,6,1],booked:[2,3,0],activity:34})),
  }));
  return ejs.render(template,{tr,state,selected,timeline});
}

test('market board exposes only the area data, keeps zero coordinates and escapes company and place names',()=>{
  const html=render([...sample,{...sample[1],lat:0,lng:0}],2);
  assert.match(html,/Park &lt;West&gt;/);
  assert.match(html,/Group &lt;\/div&gt;/);
  assert.doesNotMatch(html,/NEVER_SEND_OTHER_FIELDS|<West>|\/\/tile\.|onclick=/);
  assert.match(html,/3 of 5/);
  assert.match(html,/2.5 km radius/);
  assert.equal((html.match(/data-mb-area=/g)||[]).length,5);
  assert.match(html,/data-mb-area="2"[^>]+aria-pressed="true"/);
  assert.doesNotMatch(render(sample.slice(2)),/data-mb-mode="geo"/);
});

test('sales, not rounded percentages, determine the leading company and unsold areas stay neutral',()=>{
  const html=render([
    {...sample[0],sales:[1,1,1],shares:[34,33,33]},
    {...sample[1],sales:[5101,5100,0],shares:[50,50,0]},
    {...sample[2],sales:[2,3,0],shares:[40,60,0]},
    {...sample[3],sales:[0,0,0],shares:[0,0,0]},
  ]);
  assert.match(html,/data-rank="tie"[^>]*data-share="33.3"/);
  assert.match(html,/data-rank="lead"[^>]*data-share="50"/);
  assert.match(html,/1 sale ahead/);
  assert.match(html,/1 sale behind/);
  assert.match(html,/data-rank="quiet"[^>]*data-share=""/);
  assert.match(html,/No sales yet/);
});

test('phone map selects targets both ways and keeps unlocated areas off the geographic layer',async()=>{
  const requests=[];
  const app=http.createServer((req,res)=>{
    const p=req.url.match(/^\/static\/(territory-map\.(?:js|css)|market-board\.(?:js|css)|maps\/us-counties-2017\.topo\.gz)$/);
    if(p){
      requests.push(req.url);
      res.setHeader('Content-Type',p[1].endsWith('.js')?'text/javascript':p[1].endsWith('.gz')?'application/gzip':'text/css');
      return res.end(fs.readFileSync(new URL('../public/'+p[1],import.meta.url)));
    }
    const rows=req.url==='/none'?sample.slice(2):sample;
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'none'");
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <link rel="stylesheet" href="/static/territory-map.css"><link rel="stylesheet" href="/static/market-board.css">
      ${render(rows)}<select id="market-area">${rows.map((a,i)=>'<option value="'+i+'">'+i+'</option>').join('')}</select>
      <script src="/static/territory-map.js"></script><script src="/static/market-board.js"></script>`);
  });
  await new Promise(r=>app.listen(0,'127.0.0.1',r));
  let page;
  try {
    page=await launchPhone({width:360,height:760,scale:1});
    await page.send('Page.addScriptToEvaluateOnNewDocument',{source:'Object.defineProperty(window,"WebGL2RenderingContext",{value:null})'});
    const base='http://127.0.0.1:'+app.address().port;
    assert.equal((await page.open(base+'/')).overflow,false);
    const result=await page.evaluate(`(async()=>{
      const get=q=>document.querySelector(q);
      for(let i=0;i<80&&!get('.tm-county:not([hidden])');i++) await new Promise(r=>setTimeout(r,50));
      const area=()=>get('[data-mb-area][aria-pressed=true]').dataset.mbArea;
      const field=get('#market-area');
      const labels=[...document.querySelectorAll('.tm-chip')].map(x=>x.textContent);
      get('[data-tm-key="a:1"]').click();
      const geo=[area(),field.value];
      field.value='2';
      field.dispatchEvent(new Event('change',{bubbles:true}));
      const local=[area(),get('[data-mb-mode="plan"]').getAttribute('aria-pressed')];
      get('[data-mb-layer="demand"]').click();
      const demand=get('[data-mb-area="0"]').innerText.includes('35');
      get('[data-mb-area="0"]').click();
      const play=[area(),field.value];
      get('[data-mb-mode="geo"]').click();
      return {geo,local,demand,play,count:labels.length,private:!get('.tm-tile'),atlas:!get('.tm-county').hidden};
    })()`);
    assert.deepEqual(result,{geo:['1','1'],local:['2','true'],demand:true,play:['0','0'],count:2,private:true,atlas:true});
    const review=await page.evaluate(`(()=>{
      const get=q=>document.querySelector(q);
      const fire=(el,value,event)=>{el.value=value;el.dispatchEvent(new Event(event,{bubbles:true}));};
      fire(get('[data-mb-month]'),'2','input');
      fire(get('[data-mb-firm]'),'1','change');
      const b=get('[data-mb-area="1"]');
      b.click();
      const atTwo=[b.dataset.share,b.dataset.rank,get('#market-area').value,get('[data-mb-info="1"] .mb-standing').textContent];
      const rival=get('[data-mb-stats]').textContent;
      get('[data-mb-layer="movement"]').click();
      const movement=b.querySelector('.mb-reading').textContent;
      fire(get('[data-mb-month]'),'0','input');
      const opening=b.dataset.rank;
      get('[data-mb-latest]').click();
      const reset=[get('[data-mb-month]').value,get('[data-mb-firm]').value,b.getAttribute('aria-pressed'),get('#market-area').value];
      return {atTwo,rival,movement,opening,reset,overflow:document.documentElement.scrollWidth>innerWidth};
    })()`);
    assert.deepEqual(review.atTwo,['85.7','lead','0','5 sales ahead']);
    assert.match(review.rival,/Group <\/div>.*\$300/);
    assert.equal(review.movement,'+3');
    assert.equal(review.opening,'quiet');
    assert.deepEqual(review.reset,['3','0','false','0']);
    assert.equal(review.overflow,false);
    assert.deepEqual(await page.evaluate(`(()=>{
      const get=q=>document.querySelector(q);
      const play=get('[data-mb-play]'), month=get('[data-mb-month]');
      play.click();
      const playing=[play.textContent,month.value];
      play.click();
      get('[data-mb-area="1"]').click();
      const prior=get('#market-area').value;
      get('[data-mb-order]').click();
      return [...playing,play.textContent,prior,month.value,get('#market-area').value];
    })()`),['Pause history','0','Play history','0','3','1']);
    assert.ok(requests.includes('/static/maps/us-counties-2017.topo.gz'));
    assert.equal((await page.open(base+'/none')).overflow,false);
    assert.deepEqual(await page.evaluate(`(()=>{
      document.querySelector('[data-mb-area="1"]').click();
      return [document.querySelector('#market-area').value,!!document.querySelector('.tm-root')];
    })()`),['1',false]);
  }finally{await page?.close();app.close();}
});

async function marketingPage(classicTraining,vertical){
  const firm={name:'Our team',cash:60000,staff:2,seo:32,vans:2,stock:18};
  const state=start({vertical,turns:12,goal:'profit',difficulty:'even',seed:42,player:firm,
    rivals:[{...firm,name:'Rival',style:'expansion'}],
    areas:sample.slice(0,2).map(({name})=>({name,demand:100,competition:40}))});
  const order={area:1,ads:305,seo:5,prospect:12,focus:'quality',difficulty:'tough',price:105,
    hire:1,train:1,vans:0,stock:vertical==='services'?3:0};
  const preferences={months:3,goal:'resilience',reserve:5000};
  const html=await ejs.renderFile(new URL('../views/ros/page-market-game.ejs',import.meta.url).pathname,{tr,
    classicTraining,asset:p=>p,home:'/learn',url:'/campaign',error:'',notice:'',brief:'',projectId:1,
    state,order,preferences,revision:7,setup:null,history:[],archive:[],report:null,
    hiring:null,opportunities:null,comparison:null,outlook:null,marketOverhead,
    milestones:marketMilestones(state),forecast:quote(state,order),channels:await channelOutlook(state,order,preferences),
  });
  return classicTraining?'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'+html:html;
}

test('phone marketing plans fit both shells, load only a draft, restore it and flag stale results',async()=>{
  const classic=await marketingPage(true,'services'),ros=await marketingPage(false,'realty');
  const app=http.createServer((req,res)=>{
    const asset=req.url.match(/^\/static\/([a-z0-9-]+\.(?:js|css))$/);
    if(asset){
      res.setHeader('Content-Type',req.url.endsWith('.js')?'text/javascript':'text/css');
      return res.end(fs.readFileSync(new URL('../public/'+asset[1],import.meta.url)));
    }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src "+(req.url==='/plain'?"'none'":"'self'"));
    res.end(req.url==='/ros'?ros:classic);
  });
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  let page;
  try{
    const base='http://127.0.0.1:'+app.address().port;
    page=await launchPhone({width:360,height:760,scale:1});
    for(const shell of ['/classic','/ros']){
      await page.open(base+shell);
      const result=await page.evaluate(`(()=>{
        const panel=document.querySelector('#market-channels'),form=document.querySelector('#orders');
        const stale=panel.querySelector('[data-channels-stale]'),notice=form.querySelector('[data-draft-notice]');
        const buttons=[...panel.querySelectorAll('button[data-plan-order]')];
        const load=id=>buttons.find(b=>b.dataset.planId===id).click();
        const read=()=>Object.fromEntries(new FormData(form));
        const fits=el=>el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().left>=-1&&el.getBoundingClientRect().right<=361;
        const before=read(),initial=[stale.hidden,notice.hidden,fits(panel),buttons.every(b=>b.offsetWidth>0&&fits(b))];
        const action=form.querySelector('button[name=action][value=channels]')?.formAction;
        let submits=0;
        form.addEventListener('submit',event=>{event.preventDefault();submits++;});
        load('balanced');
        const balanced=read(),loaded=document.activeElement===form.elements.area&&!notice.hidden&&stale.hidden;
        form.elements.ads.value='88';
        form.elements.ads.dispatchEvent(new Event('input',{bubbles:true}));
        const outdated=!stale.hidden&&!notice.hidden&&form.querySelector('[data-forecast]').hidden;
        document.querySelector('[data-mb-area="0"]').click();
        const manual=read();
        load('entered');
        const restored=read(),selected=document.querySelector('[data-mb-area][aria-pressed=true]').dataset.mbArea;
        for(const detail of panel.querySelectorAll('details'))detail.open=true;
        const tables=[...panel.querySelectorAll('.mc-sheet')].map(sheet=>{
          sheet.scrollLeft=sheet.scrollWidth;
          return sheet.tabIndex===0&&sheet.scrollLeft>0&&sheet.querySelectorAll('thead th[scope=col]').length===buttons.length+1;
        });
        return {before,initial,action,ids:buttons.map(b=>b.dataset.planId),balanced,loaded,outdated,manual,restored,
          selected,submits,tables,expandedFits:fits(panel),pending:panel.innerText.includes('Pending fees')};
      })()`);
      assert.deepEqual(result.initial,[true,true,true,true],shell);
      assert.equal(result.action,base+'/campaign#market-channels',shell);
      assert.deepEqual(result.ids,['entered','hold','search','prospect','paid','balanced'],shell);
      assert.equal(result.before.revision,'7');
      assert.deepEqual(result.balanced,{...result.before,ads:'152',seo:'9',prospect:'8'},shell);
      assert.ok(result.loaded&&result.outdated,shell);
      assert.deepEqual(result.manual,{...result.balanced,ads:'88',area:'0'},shell);
      assert.deepEqual(result.restored,result.before,shell);
      assert.equal(result.selected,'1',shell);
      assert.equal(result.submits,0,shell);
      assert.deepEqual(result.tables,[true,true],shell);
      assert.equal(result.expandedFits,true,shell);
      assert.equal(result.pending,shell==='/ros');
    }
    await page.open(base+'/plain');
    assert.deepEqual(await page.evaluate(`(()=>{
      const panel=document.querySelector('#market-channels');
      return [panel.querySelectorAll('article').length,panel.querySelectorAll('[data-plan-order][hidden]').length,
        panel.querySelector('a[href="#orders"]').offsetWidth>0];
    })()`),[6,6,true]);
  }finally{await page?.close();app.close();}
});
