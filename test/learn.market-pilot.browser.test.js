import { identity as tr } from '../src/i18n.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import ejs from 'ejs';
import {launchPhone} from '../scripts/lib/cdp-phone.mjs';

async function render(classicTraining,invalid=false){
  const pilotDay=(date,n)=>new Date(Date.parse(date)+86400000*n).toISOString().slice(0,10);
  const startDay='2026-01-01',today='2026-01-30';
  const weeks=[1,2,3,4].map(week=>({
    week,open:true,startDay:pilotDay(startDay,7*(week-1)),endDay:week===4?today:pilotDay(startDay,7*week-1),
    entry:{count:2,minutes:30,spendCents:245,done:true},
  }));
  const active={startDay,endDay:today,vertical:'services',month:1,baseline:4,target:8,hoursLimit:3,budgetCents:2000,weeks,
    idea:{id:'service-search',title:'One search change',unit:'inquiries',measure:'Count search inquiries.',steps:Array(4).fill('Review search.')},
    totals:{complete:true,count:8,recorded:4,done:4,met:true,delta:4,minutes:120,spendCents:980,costPerResultCents:123},
    review:{status:'decide',message:'Review the result.',week:null,dueDay:today,remainingCents:1020,remainingMinutes:60,targetGap:0,
      comparison:{id:1,startDay:'2025-11-01',endDay:'2025-11-30',countDelta:2,spendDeltaCents:-200,minutesDelta:0}}};
  const html=await ejs.renderFile(new URL('../views/ros/page-market-pilot.ejs',import.meta.url).pathname,{tr,
    classicTraining,asset:p=>p,related:()=>[],home:'/learn',url:'/campaign',pilotDay,
    pilot:{href:'/save',revision:6,history:[],calendarHref:'/calendar',active,today},
    error:invalid?'Check the weekly result.':'',
    draft:invalid?{action:'record',week:'1',count:'1000001',spend:'3.20',minutes:'45'}:{},
  });
  return classicTraining?'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'+html:html;
}

test('editing a check-in protects other weeks and the final decision in Classic and ROS',async()=>{
  const classic=await render(true),ros=await render(false),invalid=await render(true,true);
  const server=http.createServer((req,res)=>{
    const asset=req.url.match(/^\/static\/([a-z0-9-]+\.(?:js|css))$/);
    if(asset){
      res.setHeader('Content-Type',req.url.endsWith('.js')?'text/javascript':'text/css');
      return res.end(fs.readFileSync(new URL('../public/'+asset[1],import.meta.url)));
    }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src "+(req.url==='/plain'?"'none'":"'self'"));
    res.end(req.url==='/ros'?ros:req.url==='/invalid'?invalid:classic);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  let page;
  try{
    page=await launchPhone({width:360,height:760,scale:1});
    const base='http://127.0.0.1:'+server.address().port;
    for(const shell of ['/classic','/ros']){
      await page.open(base+shell);
      assert.deepEqual(await page.evaluate(`(()=>{
        const review=document.querySelector('[data-review-status="decide"]');
        return [review.scrollWidth<=review.clientWidth+1, review.textContent.includes('$10.20'),
          review.querySelector('.mp-comparison').textContent.includes('+2'),
          review.querySelector('.mp-comparison').textContent.includes('−$2.00')];
      })()`),[true,true,true,true]);
      assert.deepEqual(await page.evaluate(`(()=>{
        const week=document.querySelector('#pilot-week-1'), first=week.querySelector('form');
        const other=document.querySelector('#pilot-week-2 input[name=count]');
        const review=document.querySelector('#pilot-decision form');
        const warn=()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
        const submit=form=>{
          let allowed;
          document.addEventListener('submit',event=>{allowed=!event.defaultPrevented;event.preventDefault();},{once:true});
          form.requestSubmit();
          return allowed;
        };
        week.open=true;
        first.elements.count.value='5';
        first.elements.count.dispatchEvent(new Event('input',{bubbles:true}));
        first.elements.done.click();
        const values=[other.disabled,review.elements.decision.disabled,warn(),submit(review)];
        week.open=false;
        review.querySelector('[data-pilot-action]').click();
        values.push(week.open,document.activeElement===first.elements.count,first.elements.count.value);
        first.querySelector('[data-pilot-action]').click();
        values.push(first.elements.count.value,first.elements.done.checked,other.disabled,warn());
        review.elements.decision.value='stop';
        review.elements.decision.dispatchEvent(new Event('change',{bubbles:true}));
        values.push(first.elements.count.disabled);
        review.querySelector('[data-pilot-action]').click();
        values.push(review.elements.decision.value,first.elements.count.disabled);
        first.elements.done.click();
        first.elements.confirm.click();
        values.push(other.disabled,submit(first),new FormData(first).get('revision'));
        first.querySelector('[data-pilot-action]').click();
        return values;
      })()`),[true,true,true,false,true,true,'5','2',true,false,false,true,'',false,true,true,'6'],shell);
    }
    await page.open(base+'/invalid');
    assert.deepEqual(await page.evaluate(`(()=>{
      const f=document.querySelector('#pilot-week-1 form'),d=document.querySelector('[name=decision]');
      const locked=d.disabled;
      f.querySelector('[data-pilot-action]').click();
      return [locked,d.disabled,f.elements.count.value,f.elements.spend.value,f.elements.minutes.value,f.elements.done.checked];
    })()`),[true,false,'2','2.45','30',true]);
    await page.open(base+'/plain');
    assert.deepEqual(await page.evaluate(`(()=>{
      const f=document.querySelector('#pilot-week-1 form');
      f.elements.confirm.checked=true;
      return [f.checkValidity(),f.method,new FormData(f).get('week'),document.querySelector('[name=decision]').disabled,
        document.querySelector('[data-pilot-action]').getClientRects().length];
    })()`),[true,'post','1',false,0]);
  }finally{await page?.close();server.close();}
});
