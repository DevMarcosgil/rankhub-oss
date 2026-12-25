import { identity as tr } from '../src/i18n.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import ejs from 'ejs';
import {launchPhone} from '../scripts/lib/cdp-phone.mjs';
import {widgetIdeas} from '../src/ros/widget-ideas.js';

test('ROS widget choices are unique across five groups and name concrete destinations',()=>{
  assert.equal(new Set(widgetIdeas.map(w=>w.id)).size,40);
  for(const key of ['work','customers','money','growth','games'])
    assert.equal(widgetIdeas.filter(w=>w.group===key).length,8);
  for(const {route,title,detail} of widgetIdeas){
    assert.ok(title && detail);
    assert.match(route,/^(?:\/ros\/[a-z0-9/-]+|@market|@learn\?track=[a-z]+)$/);
  }
});

test('phone screens support keyboard selection, widget filtering, limits, persistence and isolation',async()=>{
  const fixture=await ejs.renderFile(new URL('../views/library/home-screens.ejs',import.meta.url).pathname,{tr,
    screens:{key:'screen-key',snapshotHref:'/snapshots',games:[],widgets:widgetIdeas.map(w=>({...w,href:'/sample'}))},
    asset:p=>p,icon:()=>'',learnHref:null,marketHref:null,
    destinations:[{id:'jobs',name:'Jobs',color:'#000',icon:'jobs',tagline:'Review work'}],
  });
  const checks=[];
  const server=http.createServer((req,res)=>{
    if(req.url.startsWith('/snapshots?')){
      const ids=new URL(req.url,'http://localhost').searchParams.get('ids').split(',');
      checks.push(ids);
      if(checks.length===2){res.writeHead(503);return res.end();}
      res.setHeader('Content-Type','application/json');
      return res.end(JSON.stringify({asOf:new Date().toISOString(),unavailable:ids.filter(i=>i!=='next-visit'),
        widgets:{'next-visit':{value:'2 visits',detail:'<em>Today</em>'}}}));
    }
    if(/^\/static\/ros-screens\.(js|css)$/.test(req.url)){
      res.setHeader('Content-Type',req.url.endsWith('js')?'text/javascript':'text/css');
      return res.end(fs.readFileSync(new URL('../public/'+req.url.split('/').pop(),import.meta.url)));
    }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'+
      fixture.replace('screen-key',req.url==='/second'?'2.4.5':'2.4.3'));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let page;
  try{
    page=await launchPhone({width:360,height:760,scale:1});
    const base='http://127.0.0.1:'+server.address().port;
    assert.equal((await page.open(base+'/')).overflow,false);
    assert.equal(checks.length,0);
    assert.deepEqual(await page.evaluate(`(()=>{
      const get=q=>document.querySelector(q), all=q=>document.querySelectorAll(q);
      get('.hs-track').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
      const selected=get('[data-screen="1"]').getAttribute('aria-pressed');
      get('[data-pick]').click();
      const filter=get('dialog select');
      filter.value='growth';
      filter.dispatchEvent(new Event('change'));
      const shown=all('.hs-option:not([hidden])').length;
      get('[data-widget="next-hire"] button').click();
      get('[data-widget="exit-readiness"] button').click();
      const limit=get('[data-widget="search-fixes"] button').disabled;
      get('[data-done]').click();
      return [selected,shown,limit,all('[data-pinned]').length,get('dialog').open];
    })()`),['true',8,true,8,false]);
    const settle=()=>page.evaluate(`new Promise(resolve=>{
      let n=0;
      const timer=setInterval(()=>{
        if(document.querySelector('.hs-summary').textContent.match(/Checked|Couldn/)||n++>100){
          clearInterval(timer);resolve(document.querySelector('.hs-summary').textContent);
        }
      },30);
    })`);
    assert.match(await settle(),/Checked/);
    assert.equal(checks.length,1);
    assert.equal(checks[0].length,7);
    assert.ok(!checks[0].includes('market-turn'));
    assert.deepEqual(await page.evaluate(`(()=>{
      const get=q=>document.querySelector(q);
      get('[data-arrange]').click();
      get('.hs-reorder button:last-child').click();
      get('[data-arrange]').click();
      return [location.hash,get('[data-pinned]').dataset.pinned,get('.hs-number').textContent,
        get('[data-pinned=next-visit] small').textContent,!!get('[data-pinned] em')];
    })()`),['#widgets','missed-calls','2 visits','<em>Today</em>',false]);
    await page.evaluate("document.querySelector('[data-refresh]').click()");
    assert.match(await settle(),/Couldn/);
    assert.equal(await page.evaluate("document.querySelectorAll('.hs-number').length"),0);
    assert.deepEqual(await page.evaluate("JSON.parse(localStorage.getItem('rh.home.v1.2.4.3'))"),await page.evaluate("[...document.querySelectorAll('[data-pinned]')].map(a=>a.dataset.pinned)"));
    await page.open(base+'/second#widgets');
    assert.equal(await page.evaluate("document.querySelectorAll('[data-pinned]').length"),6);
    await page.open(base+'/#widgets');
    assert.equal(await page.evaluate("document.querySelector('[data-pinned]').dataset.pinned"),'missed-calls');
    assert.deepEqual(await page.evaluate(`(()=>{
      const count=()=>document.querySelectorAll('[data-pinned]').length;
      const n=count();
      document.querySelector('[data-pick]').click();
      document.querySelector('[data-reset]').click();
      return [n,count()];
    })()`),[8,6]);
  }finally{await page?.close();server.close();}
});
