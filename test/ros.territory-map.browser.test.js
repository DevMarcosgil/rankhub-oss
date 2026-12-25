import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';

const html = `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="/static/territory-map.css">
<style>body { margin:0 } #map { height:520px }</style>
<div id="map"></div>
<script src="/static/territory-map.js"></script>`;

test('territory map keeps accessible evidence, camera, opt-in and cleanup without WebGL', async () => {
  const app = http.createServer((req,res)=>{
    const file = req.url.match(/^\/static\/(territory-map\.(?:js|css))$/)?.[1];
    // No external network allowed in this test, even on developer machines.
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'none'");
    res.setHeader('Content-Type',file ? (file.endsWith('.js') ? 'text/javascript' : 'text/css') : 'text/html');
    res.end(file ? fs.readFileSync(new URL('../public/'+file,import.meta.url)) : html);
  });
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  let page;
  try {
    page=await launchPhone({width:390,height:660,scale:1});
    assert.ok(page);
    await page.open('http://127.0.0.1:'+app.address().port);
    const result = await page.evaluate(`(async()=>{
      Object.defineProperty(window,'WebGL2RenderingContext',{value:null});
      const next=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const taps=[];
      const api=await window.RankHubMap(document.querySelector('#map'),{
        onSelect:id=>taps.push(id),onPoint:p=>taps.push(p.title),onPin:p=>taps.push(Number(p.lat.toFixed(4))),
      });
      const place={lat:38,lon:-84};
      const area={...place,id:2,radiusKm:3,name:'East',label:'Lead',color:'#2df2bc'};
      const point={...place,label:'#2',weight:.8,title:'Repair work',color:'#2df2bc'};
      const get=q=>document.querySelector(q);
      api.render({areas:[area],points:[point]});
      await next();
      get('.tm-chip').click();
      get('.tm-dot').click();
      const before=get('.tm-coordinates').textContent;
      const key=key=>get('.tm-surface').dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key}));
      key('ArrowLeft');
      await next();
      const after=get('.tm-coordinates').textContent;
      api.render({areas:[area],points:[point,{...point,title:'More evidence'}],selected:2});
      await next();
      const stayed=get('.tm-coordinates').textContent===after;
      get('.tm-bundle').click();
      document.querySelectorAll('.tm-option')[1].click();
      api.fit(2);
      await next();
      const pressed=get('.tm-chip').getAttribute('aria-pressed');
      const privateMode=!get('.tm-tile') && get('.tm-credit').hidden;
      api.streets(true);
      await new Promise(resolve=>setTimeout(resolve,400));
      const referrer=get('.tm-tile').referrerPolicy;
      const attribution=get('.tm-credit').checkVisibility();
      api.streets(false);
      const cleared=!get('.tm-tile');
      api.render({});
      await next();
      key('Enter');
      api.destroy();
      return {taps,stayed,moved:before!==after,pressed,privateMode,attribution,referrer,cleared,destroyed:!get('.tm-root')};
    })()`);
    assert.deepEqual(result,{
      taps:[2,'Repair work','More evidence',38],stayed:true,moved:true,pressed:'true',
      privateMode:true,attribution:true,referrer:'strict-origin-when-cross-origin',cleared:true,destroyed:true,
    });
  } finally {
    await page?.close();
    app.close();
  }
});
