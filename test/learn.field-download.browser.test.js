import test from 'node:test';
import assert from 'node:assert/strict';
import {launchPhone} from '../scripts/lib/cdp-phone.mjs';
import {fieldEdition} from '../src/learn/field-download.js';
import {scenario,replay} from '../data/field-campaign/journal.js';

test('offline file has the audited simulation and UI modules with no live application connection',async()=>{
  const html=(await fieldEdition()).toString();
  assert.match(html,/connect-src 'none'/);
  assert.match(html,/form-action 'none'/);
  assert.doesNotMatch(html,/<(?:link|script|video|img) [^>]*(?:src|href)=["']https?:/i);
  const {imports}=JSON.parse(html.match(/<script type="importmap">(.+?)<\/script>/)[1]);
  assert.equal(Object.keys(imports).length,12);
  for(const encoded of Object.values(imports)){
    assert.match(encoded,/^data:text\/javascript;base64,/);
    const source=Buffer.from(encoded.split(',')[1],'base64').toString();
    assert.doesNotMatch(source,/process\.env|document\.cookie|XMLHttpRequest|fetch\(|localStorage|sessionStorage|indexedDB|\/api\/v1|\.\.\/crm|node:/);
  }
  assert.equal(html,(await fieldEdition()).toString());
});

test('the downloaded file plays both trades on a phone with no network or cookie jar',async()=>{
  let page;
  try{
    page=await launchPhone({width:360,height:780,scale:1});
    await page.send('Network.enable');
    await page.send('Network.emulateNetworkConditions',{offline:true,latency:0,downloadThroughput:0,uploadThroughput:0});
    // Load the actual attachment bytes with no file permissions, cookies or HTTP server.
    const frameId=(await page.send('Page.getFrameTree')).frameTree.frame.id;
    const loaded=page.waitForEvent('Page.loadEventFired');
    await page.send('Page.setDocumentContent',{frameId,html:(await fieldEdition()).toString()});
    await loaded;
    const run=fn=>page.evaluate('('+fn.toString()+')()');
    assert.deepEqual(await run(()=>[document.documentElement.dataset.ready,document.querySelector('#area').options.length,
      !!document.querySelector('#map svg'),document.documentElement.scrollWidth<=361]),['true',6,true,true]);
    assert.deepEqual(await run(()=>{
      const select=index=>document.querySelectorAll('#map [role=button]')[index];
      select(3).dispatchEvent(new KeyboardEvent('keydown',{key:'Enter'}));
      const fromKeys=document.querySelector('#area').value;
      select(0).dispatchEvent(new MouseEvent('click',{bubbles:true}));
      return [fromKeys,document.querySelector('#area').value,select(0).getAttribute('aria-pressed')];
    }),['3','0','true']);
    const order=await run(()=>{
      const form=document.querySelector('#orders');
      form.elements.ads.value='999999';
      form.dispatchEvent(new Event('input',{bubbles:true}));
      const blocked=document.querySelector('#play').disabled;
      form.elements.ads.value='400';
      form.dispatchEvent(new Event('input',{bubbles:true}));
      const draft=Object.fromEntries([...new FormData(form)].map(([k,v])=>[k,isNaN(+v)?v:+v]));
      document.querySelector('#play').click();
      return {blocked,draft};
    });
    assert.equal(order.blocked,true);
    const {state}=replay(scenario(),[order.draft]);
    assert.equal(await run(()=>document.querySelector('#cash').textContent),
      '$'+state.players[0].cash.toLocaleString('en-US'));
    assert.equal(await run(()=>document.documentElement.dataset.month),'1');
    assert.equal(await run(()=>{
      document.querySelector('dialog[open]')?.close();
      document.querySelector('#milestones').click();
      const unlocked=document.querySelectorAll('#body .best').length;
      document.querySelector('#panel').close();
      document.querySelector('#timeline').click();
      const recorded=document.querySelector('#body select').options.length;
      document.querySelector('#panel').close();
      if(!unlocked||recorded!==2)return 'missing campaign history';
      document.querySelector('#undo').click();
      return document.documentElement.dataset.month;
    }),'0');
    assert.equal(await run(()=>{
      document.querySelector('#new').click();
      document.querySelector('#setup [name=vertical]').value='realty';
      document.querySelector('#setup [name=vertical]').dispatchEvent(new Event('change',{bubbles:true}));
      document.querySelector('#setup').requestSubmit();
      return document.documentElement.dataset.vertical;
    }),'realty');
    assert.deepEqual(await run(async()=>{
      document.querySelector('[data-test=channels]').click();
      for(let i=0;i<120&&!document.querySelector('[data-load]');i++)await new Promise(r=>setTimeout(r,50));
      const buttons=document.querySelectorAll('[data-load]');
      const fits=document.querySelector('dialog[open]').scrollWidth<=innerWidth;
      buttons[1].click();
      return [buttons.length,document.querySelector('#orders [name=ads]').value,document.documentElement.dataset.month,fits];
    }),[6,'0','0',true]);
    assert.deepEqual(await run(()=>{
      for(let i=0;i<12;i++){
        document.querySelector('#play').click();
        document.querySelector('dialog[open]')?.close();
      }
      return [document.documentElement.dataset.month,document.querySelector('#final').hidden,
        document.documentElement.scrollWidth<=361];
    }),['12',false,true]);
  }finally{
    await page?.close();
  }
});
