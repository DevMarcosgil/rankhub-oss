import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewServer } from './fixtures/field-ui/server.mjs';
import { launchPhone, MEASURE } from '../scripts/lib/cdp-phone.mjs';

test('Field keeps phone navigation and unsaved work across portrait and landscape', async () => {
 const server=previewServer(); let posts=0;server.on('request',req=>{if(req.method==='POST') posts++;});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 let p;
 const base=`http://127.0.0.1:${server.address().port}`;
 const rotate=async(width,height)=>{await p.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:true});await new Promise(r=>setTimeout(r,100));};
 try {
  p=await launchPhone({width:390,height:844,mobile:true,scale:1});
  assert.ok(p);
  for(const screen of ['home','job','estimates']) {
   await rotate(390,844);await p.open(`${base}/field/${screen}?project=41&view=manager`);
   const menu=await p.evaluate('[...document.querySelectorAll(".m-tabs a")].map(a=>[a.textContent.trim(),a.getAttribute("href")])');
   for(const [w,h] of [[320,568],[390,844],[844,390],[956,440],[844,260],[390,844]]) {
    await rotate(w,h);
    assert.equal(await p.evaluate('document.querySelector(".m-tabs").checkVisibility()'),true,`${screen} ${w}x${h}: phone tabs stay available`);
    assert.equal(await p.evaluate('document.querySelector(".rail").checkVisibility()'),false);
    assert.deepEqual(await p.evaluate('[...document.querySelectorAll(".m-tabs a")].map(a=>[a.textContent.trim(),a.getAttribute("href")])'),menu);
    assert.equal((await p.evaluate(MEASURE(w))).overflow,false);
    const action = screen==='home' ? '.field-work-search button' : screen==='job' ? '.field-job-primary a' : '.est-start button';
    if (screen === 'estimates') {
     const sizes = await p.evaluate('[...document.querySelectorAll(".est-start input:not([type=hidden]),.est-start select,.est-start button")].map(el => el.getBoundingClientRect().height)');
     assert.ok(sizes.length >= 4 && sizes.every(height => height >= 44), `estimate controls at ${w}x${h}: ${sizes}`);
    }
    const reachable=await p.evaluate(`(()=>{const el=document.querySelector('${action}');el.scrollIntoView({block:'center'});const r=el.getBoundingClientRect(),bar=document.querySelector('.m-tabs').getBoundingClientRect();return r.height>=44 && r.top>=0 && r.bottom<=bar.top})()`);
    assert.equal(reachable,true,`${screen} ${w}x${h}: primary action scrolls clear of tabs`);
   }
  }
  await p.open(base+'/field/job?project=41&view=manager');
  await p.evaluate('document.querySelector("#job-edit").open=true;document.querySelector(".field-job-edit-form [name=address]").value="Unsaved orientation draft"');
  for(const [w,h] of [[844,390],[390,844],[956,440]]) {
   await rotate(w,h);
   assert.equal(await p.evaluate('document.querySelector(".field-job-edit-form [name=address]").value'),'Unsaved orientation draft');
   assert.equal(await p.evaluate('document.querySelector("#job-edit").open'),true);
  }
  await p.open(base+'/field/estimates?project=41&view=manager');
  await p.evaluate('document.querySelector(".est-start [name=name]").value="Unsaved roof estimate";document.querySelector(".est-start [name=job_id]").value="12"');
  await rotate(390,844);await rotate(844,390);
  assert.equal(await p.evaluate('document.querySelector(".est-start [name=name]").value'),'Unsaved roof estimate');
  assert.equal(await p.evaluate('document.querySelector(".est-start [name=job_id]").value'),'12');
  await p.evaluate('document.querySelector("[data-m-more]").open=true');await new Promise(r=>setTimeout(r,100));
  await rotate(390,844);await rotate(844,390);
  assert.equal(await p.evaluate('document.querySelector("[data-m-more]").open'),true);
  const box=await p.evaluate('(()=>{const r=document.querySelector(".m-sheet").getBoundingClientRect();return {top:r.top,bottom:r.bottom}})()');
  assert.ok(box.top>=0 && box.bottom<=390,JSON.stringify(box));
  await p.send('Page.bringToFront');
  await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  assert.equal(await p.evaluate('document.querySelector("[data-m-more]").open'),false);
  assert.equal(await p.evaluate('document.activeElement===document.querySelector("[data-m-more] > summary")'),true,'Escape returns focus');
  // Keyboard focus stays in the open menu, and close restores its trigger.
  await p.evaluate('document.querySelector("[data-m-more]").open=true');await new Promise(r=>setTimeout(r,100));
  assert.equal(await p.evaluate('document.activeElement.matches("[data-m-close]")'),true);
  await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:8});
  assert.equal(await p.evaluate('document.activeElement.closest(".m-sheet")!==null'),true);
  await p.evaluate('document.querySelector("[data-m-close]").click()');
  assert.equal(await p.evaluate('document.activeElement===document.querySelector("[data-m-more] > summary")'),true);
  await p.evaluate('document.querySelector(".est-start [name=name]").focus()');
  await rotate(844,260);
  assert.equal(await p.evaluate('document.body.classList.contains("kbd-open")'),true);
  await p.evaluate('document.activeElement.blur()');await new Promise(r=>setTimeout(r,100));
  assert.equal(await p.evaluate('document.querySelector(".m-tabs").checkVisibility()'),true);
  // Synthetic notch/home-indicator insets, not an iOS keyboard or device test.
  await p.send('Emulation.setSafeAreaInsetsOverride',{insets:{top:0,left:44,right:44,bottom:21}});
  await p.evaluate('document.querySelector("[data-m-more]").open=true');await new Promise(r=>setTimeout(r,100));
  const safe=await p.evaluate('(()=>{const e=document.querySelector(".m-sheet"),r=e.getBoundingClientRect();return {top:r.top,bottom:r.bottom,left:parseFloat(getComputedStyle(e).paddingLeft)}})()');
  assert.ok(safe.top>=0 && safe.bottom<=260-56-21 && safe.left>=44,JSON.stringify(safe));
  await p.send('Emulation.setSafeAreaInsetsOverride',{insets:{top:0,left:0,right:0,bottom:0}});
  await rotate(390,844);await p.open(base+'/field/job?project=41&view=manager');
  await p.evaluate('document.querySelector("#job-edit").open=true;document.querySelector(".field-job-edit-form [name=address]").value="Discard this";document.querySelector(".field-edit-cancel").click()');
  await new Promise(r=>setTimeout(r,800));
  assert.notEqual(await p.evaluate('document.querySelector(".field-job-edit-form [name=address]").value'),'Discard this');
  assert.equal(await p.evaluate('document.querySelector("#job-edit").open'),false);
  await p.open(base+'/field/home?project=41&view=tech');
  await p.evaluate('document.querySelector(".field-home-job-title a").click()');await new Promise(r=>setTimeout(r,800));
  assert.equal(await p.evaluate('location.pathname'),'/field/job');
  await p.evaluate('history.back()');await new Promise(r=>setTimeout(r,800));
  assert.equal(await p.evaluate('location.pathname'),'/field/home');
  await rotate(844,260);
  for (const selector of ['.app-menu','.m-acct']) {
   await p.evaluate(`document.querySelector('${selector}').open=true`);
   const menuBox=await p.evaluate(`(()=>{const r=document.querySelector('${selector} > :last-child').getBoundingClientRect();return {top:r.top,bottom:r.bottom}})()`);
   assert.ok(menuBox.top>=0 && menuBox.bottom<=260,selector+JSON.stringify(menuBox));
   await p.evaluate(`document.querySelector('${selector}').open=false`);
  }
  await p.send('Emulation.setTouchEmulationEnabled',{enabled:false});
  await p.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
  await p.open(base+'/field/estimates?project=41&view=manager');
  assert.equal(await p.evaluate('document.querySelector(".rail").checkVisibility()'),true);
  assert.equal(await p.evaluate('document.querySelector(".m-tabs").checkVisibility()'),false);
  assert.equal((await p.evaluate(MEASURE(1440))).overflow,false);
  assert.equal(await p.evaluate('[...document.querySelectorAll(".est-start input:not([type=hidden]),.est-start select,.est-start button")].every(el=>el.getBoundingClientRect().height>=44)'),true);
  assert.equal(posts,0,'rotation, disclosure, Cancel and back never save');
 } finally {await p?.close();await new Promise(r=>server.close(r));}
});
