import { test } from 'node:test';
import assert from 'node:assert/strict';
import { previewServer } from './fixtures/field-ui/server.mjs';
import { launchPhone, MEASURE } from '../scripts/lib/cdp-phone.mjs';

test('field workspace: responsive hierarchy, disclosure, role boundaries and safe interrupted forms', async () => {
 const server=previewServer(); await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base=`http://127.0.0.1:${server.address().port}`;
 let p;
 const read=expression=>p.evaluate(expression);
 try {
  p=await launchPhone({width:390,height:844,scale:1,mobile:false});
  assert.ok(p,'Chromium is required for this UI check');
  for(const width of [320,390,768,1440]) {
   await p.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
   for(const screen of ['home','job','board']) for(const view of ['tech','production','manager']) {
    await p.open(`${base}/field/${screen}?project=41&view=${view}`,50);
    const layout=await read(MEASURE(width)); assert.equal(layout.overflow,false,`${screen}/${view}/${width}: ${JSON.stringify(layout.offenders)}`);
    assert.equal(await read('!!document.querySelector("main.content h1")'),true);
   }
  }
  await p.open(base+'/field/board?project=41');
  assert.equal(await read('document.querySelectorAll("#classic-sidebar .classic-tool-section").length > 1'),true);
  assert.equal(await read('document.querySelector("#classic-sidebar .classic-tool-nav [aria-current=page]").pathname'),'/field/board');
  assert.equal(await read(`document.querySelector('.topbar .account > a[href="/account"]').checkVisibility()`),true);
  assert.equal(await read('document.querySelector("#classic-sidebar .acct-switch").open'),false);
  await read('document.querySelector("#classic-sidebar .acct-switch").open=true');
  assert.equal(await read('document.querySelector("#classic-sidebar .acct-switch .menu").checkVisibility()'),true);
  await read('document.querySelector("#classic-sidebar .acct-switch").open=false');

  assert.equal(await read('[...document.querySelectorAll(".field-card select[name=status]")].some(s=>s.hasAttribute("onchange"))'),false,'board status changes require confirmation');
  assert.equal(await read('document.querySelector(".field-card-status").open'),false);
  assert.equal(await read('Sortable.get(document.querySelector(".field-col")).options.filter.includes("summary")'),true,'disclosure does not start a drag');
  await read('window.boardSubmits=0;document.addEventListener("submit",e=>{window.boardSubmits++;e.preventDefault()});document.querySelector(".field-card-status").open=true;const bs=document.querySelector(".field-card-status select");bs.value="Complete";bs.dispatchEvent(new Event("change",{bubbles:true}))');
  assert.equal(await read('window.boardSubmits'),0);
  await read('document.querySelector(".field-card-status button").click()');
  assert.equal(await read('window.boardSubmits'),1);

  await p.open(base+'/field/home?project=41');
  assert.equal(await read('document.querySelector(".field-week").open'),false,'empty week is secondary');
  assert.equal(await read('document.querySelector(".field-view-switch").open'),false);
  assert.equal(await read('document.querySelector(".field-work-search [name=project]").value'),'41');
  assert.equal(await read('document.querySelector(".field-home-jobs").compareDocumentPosition(document.querySelector(".field-week")) & Node.DOCUMENT_POSITION_FOLLOWING'),4,'jobs precede weekly settings');
  await read('document.querySelector(".field-home-job-title a").click()');
  await new Promise(r=>setTimeout(r,150));
  assert.equal(await read('location.pathname'),'/field/job');
  await read('history.back()');
  await new Promise(r=>setTimeout(r,150));
  assert.equal(await read('location.pathname'),'/field/home');
  await p.open(base+'/field/job?project=41');
  assert.equal(await read('document.querySelector(".field-job-admin").open'),false);
  assert.deepEqual(await read('[...document.querySelectorAll(".field-job-primary a")].map(a => new URL(a.href).searchParams.get("tab")).sort()'), ['checklists','inbox','overview','photos','schedule','thread','time']);
  assert.equal(await read('[...document.querySelectorAll(".field-job-primary a")].every(a=>a.getBoundingClientRect().height>=44)'),true,'work actions meet 44px touch target');
  assert.equal(await read('document.querySelectorAll(".field-job-primary [aria-current=page]").length'),1);
  assert.equal(await read('document.querySelector(".field-job-directions").checkVisibility()'),true,'directions available without opening administration');
  // Native details remain keyboard operable, including repeated close/open with no lost input.
  await p.send('Page.bringToFront');
  await read('document.querySelector(".field-job-admin > summary").focus()');
  const enter=async()=>{await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});};
  await enter(); assert.equal(await read('document.querySelector(".field-job-admin").open'),true);
  await read('window.submits=0; document.addEventListener("submit",e=>{window.submits++;e.preventDefault()}); const s=document.querySelector("#job-status select");s.value="Complete";s.dispatchEvent(new Event("change",{bubbles:true}))');
  assert.equal(await read('window.submits'),0,'choosing a status must not save');
  for(let i=0;i<2;i++) await enter();
  assert.equal(await read('document.querySelector("#job-status select").value'),'Complete');
  await read('document.querySelector("#job-status button[type=submit]").click()');
  assert.equal(await read('window.submits'),1,'explicit update uses existing form');
  assert.equal(await read('document.querySelector("#job-status [name=expected_status]").value'),'Scheduled');
  assert.equal(await read('document.querySelector(".field-job-edit-form [name=revision]").value'),'1');
  await read('document.querySelector("#job-edit").open=true;document.querySelector(".field-job-edit-form [name=address]").value="Unsaved demo edit";document.querySelector(".field-job-edit-form .field-edit-cancel").click()');
  await new Promise(r=>setTimeout(r,200));
  assert.equal(await read('document.querySelector(".field-job-edit-form [name=address]").value'),'123 Example Lane, Richmond, KY');
  assert.equal(await read('document.querySelector("#job-edit").open'),false);
  await p.open(base+'/field/job?project=41&view=manager');
  assert.equal(await read('[...document.querySelectorAll(".field-job-sections a")].some(a=>a.href.includes("tab=costing"))'),true);
  await p.open(base+'/field/job?project=41&view=tech');
  assert.equal(await read('[...document.querySelectorAll(".field-job-sections a")].some(a=>a.href.includes("tab=costing"))'),false);
  for(const width of [390,1440]) for(const suffix of ['&empty=1','&state=error','&state=collecting']) {
   await p.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
   await p.open(base+'/field/home?project=41'+suffix);
   assert.equal(await read(MEASURE(width)).then(m=>m.overflow),false);
   if(suffix.includes('error')) assert.equal(await read('document.querySelector(".field-home-retry").getAttribute("href")'),'/field/home?project=41');
  }
 } finally {await p?.close(); await new Promise(r=>server.close(r));}
});
