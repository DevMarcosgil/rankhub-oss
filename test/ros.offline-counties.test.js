import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';

const read=name=>fs.readFileSync(new URL('../public/'+name,import.meta.url));
const file='maps/us-counties-2017.topo.gz';
const code=read('territory-map.js').toString();
const context={window:{}};
vm.runInNewContext(code.replace('window.RankHubMap =','window.helpers={countyViewport,decodeCounties,project};window.RankHubMap ='),context);

test('only US regional views qualify, including Alaska across the date line and Hawaiʻi',()=>{
  const visible=(lat,lon,zoom=9)=>context.window.helpers.countyViewport({lat,lon,zoom},390,520);
  assert.ok(visible(38,-84));
  assert.ok(visible(51.9,179.8));
  assert.ok(visible(21.3,-157.8));
  assert.equal(visible(20,0,0),false);
  assert.equal(visible(51.5,-.1),false);
  assert.equal(visible(48,12),false);
});

test('pinned atlas integrity, size, real county geometry, names and fallback for unusable data',()=>{
  const compressed=read(file);
  assert.ok(compressed.length<320000);
  const raw=gunzipSync(compressed);
  assert.equal(createHash('sha256').update(raw).digest('hex'),'145aaf5d1433352a6a1d8e86b5f149c7c653f9171baf14aaf75ee66575def1b0');
  const {decodeCounties,project}=context.window.helpers;
  const atlas=decodeCounties(JSON.parse(raw));
  assert.ok(atlas.counties.length>3200);
  const county=atlas.counties.find(row=>row.id==='21067');
  assert.equal(county.name,'Fayette');
  assert.equal(county.state,'Kentucky');
  assert.ok(county.contains(project({lat:38.04,lon:-84.50})));
  assert.equal(county.contains(project({lat:37.6,lon:-84.5})),false);
  assert.throws(()=>decodeCounties({}));
});

test('actual canvas renders local lines and county labels behind pins, suppresses Streets, caches data and tolerates 404',async()=>{
  let requests=0, fail=false;
  const app=http.createServer((req,res)=>{
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'none'");
    if(req.url==='/static/'+file) {
      requests++;
      res.setHeader('Cache-Control','no-store');
      if(fail){res.writeHead(404);res.end();return;}
      res.setHeader('Content-Type','application/gzip');
      res.end(read(file));
    } else if (['/static/territory-map.css','/static/territory-map.js'].includes(req.url)) {
      res.setHeader('Content-Type',req.url.endsWith('css')?'text/css':'text/javascript');
      res.end(read(req.url.slice(8)));
    } else {
      res.setHeader('Content-Type','text/html');
      res.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><meta charset="utf-8"><link rel="stylesheet" href="/static/territory-map.css"><div id="map" style="height:520px"></div><script src="/static/territory-map.js"></script>');
    }
  });
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  let page;
  try {
    page=await launchPhone({width:390,height:630,scale:1});
    const base='http://127.0.0.1:'+app.address().port;
    const run=async()=>page.evaluate(`(async()=>{
      Object.defineProperty(window,'WebGL2RenderingContext',{value:null});
      const labels=[];
      const proto=CanvasRenderingContext2D.prototype, text=proto.fillText, stroke=proto.stroke;
      let countyLines=0;
      proto.fillText=function(s,...args){labels.push(s);return text.call(this,s,...args);};
      proto.stroke=function(...args){if(Math.abs(this.lineWidth-1.1)<0.01)countyLines++;return stroke.apply(this,args);};
      const api=await RankHubMap(document.querySelector('#map'));
      const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
      const center={lat:38.04,lon:-84.50};
      const area={...center,name:'Demo',radiusKm:40,id:1};
      const point={...center,label:'1',title:'Example'};
      api.render({areas:[area],points:[point]});
      const chip=()=>document.querySelector('.tm-county');
      for(let i=0;i<60 && chip()?.hidden;i++) {
        await wait(50);
        if(location.pathname==='/no-data' && i>=6) break;
      }
      const shown=chip()?.textContent||'';
      const pin=!!document.querySelector('.tm-dot');
      api.streets(true);
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const hidden=chip().hidden;
      api.streets(false);
      await wait(70);
      api.destroy();
      return {shown,labels,countyLines,pin,hidden};
    })()`);
    await page.open(base);
    const ok=await run();
    assert.equal(requests,1);
    assert.match(ok.shown,/Fayette/);
    assert.ok(ok.labels.some(name=>/Scott|Clark|Bourbon|Woodford|Jessamine|Madison/.test(name)));
    assert.ok(ok.countyLines>0 && ok.pin && ok.hidden);
    fail=true;
    await page.open(base+'/offline');
    const offline=await run();
    assert.match(offline.shown,/Fayette/);
    assert.equal(requests,1);
    await page.evaluate("caches.delete('rankhub-public-counties-2017-v1')");
    await page.open(base+'/no-data');
    const bad=await run();
    assert.equal(requests,2);
    assert.ok(bad.pin && bad.hidden);
    assert.equal(bad.labels.length,0);
  } finally {
    await page?.close();
    app.close();
  }
});
