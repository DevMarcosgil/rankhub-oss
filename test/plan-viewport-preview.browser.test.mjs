import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, launch, pageFor, action } from './support/plan-viewport-fixture.mjs';
import { ptToPx } from '../public/field-plan-coords.js';

const browser = await launch();
test.after(() => browser.close());
for (const [rotation,mobile] of [[0,false],[90,true],[180,false],[270,true]]) {
  test('isolated viewport preview, rotation ' + rotation, async () => {
    const f = await fixture({rotation});
    const page = await pageFor(browser,mobile);
    const faults = [];
    page.on('pageerror',err => faults.push(err.message));
    const vp = key => page.locator('[data-vp="'+key+'"]');
    const xy = page.locator('[data-vp-coordinate]');
    const toggle = page.getByRole('button',{name:'Preview region scales'});
    const go = l => action(l,mobile);
    const apply = () => go(vp('apply'));
    const field = (k,v) => vp(k).fill(v);
    const fillRegion = async (name,scale,coords) => {
      await field('name',name); await field('ratio',scale);
      for (const [i,value] of coords.entries()) await xy.nth(i).fill(String(value));
      await apply();
    };
    try {
      await page.goto(f.url);
      await toggle.waitFor();
      await go(toggle);
      const panel = page.getByRole('region',{name:'Region scale preview'});
      await go(panel.locator('summary'));
      await fillRegion('North','1 in = 18 ft',[10,10,40,45]);
      assert.match(await vp('list').innerText(),/North .*2\.5 ft · 6\.25 sq ft · 7\.5 wall sq ft · 12\.5 cu ft/);
      assert.match(await vp('coverage').innerText(),/1 measurement/);
      await fillRegion('Bad','1 in = 36 ft',[40,10,85,45]);
      assert.match(await vp('status').innerText(),/cannot overlap or touch/);
      await field('name','South'); await field('ratio','1 in = 36 ft');
      await go(vp('pick'));
      const canvas = page.locator('#plan-root canvas');
      await canvas.evaluate(c => c.scrollIntoView({block:'center',inline:'center'}));
      // The raster is loaded lazily; no corner events are accepted before it's painted.
      await page.waitForFunction(() => {
        const c = document.querySelector('#plan-root canvas');
        return c && c.getContext('2d').getImageData(c.width*.72,c.height*.53,1,1).data[3] > 0;
      });
      const root = await page.locator('#plan-root').boundingBox();
      const s = rotation%180 ? [80,100] : [100,80];
      const w = Math.round(root.width), h = Math.round(root.height);
      const factor = Math.min(w/s[0], h/s[1])*.98;
      for (const [index,p] of [[55,10],[85,45]].entries()) {
        const [u,v] = ptToPx(p,{crop_box:[110,120,210,200],raster_px_per_pt:1,rotation});
        await actionThroughCanvas({x:(w-s[0]*factor)/2+u*factor,y:(h-s[1]*factor)/2+v*factor});
        const expected = index ? 'Corners set' : 'Tap the opposite corner';
        await page.waitForFunction(t=>document.querySelector('[data-vp="status"]').textContent.includes(t),expected,{timeout:5000});

      }
      async function actionThroughCanvas(position) {
        if (mobile) { const b=await canvas.boundingBox(); await page.touchscreen.tap(b.x+position.x,b.y+position.y); }
        else await canvas.click({position});
      }
      assert.match(await vp('status').innerText(),/Corners set/);
      const picked = await xy.evaluateAll(xs=>xs.map(x=>Number(x.value)));
      assert(picked.every((x,i)=>Math.abs(x-[55,10,85,45][i])<2),JSON.stringify(picked));
      await apply();
      assert.match(await vp('list').innerText(),/South .*5 ft/);
      await page.waitForFunction(() => {
        const c = document.querySelector('#plan-root canvas');
        const pixels = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        for (let i=0;i<pixels.length;i+=4) if (pixels[i]===29 && pixels[i+1]===78 && pixels[i+2]===216 && pixels[i+3]===255) return true;
        return false;
      });

      await go(page.getByRole('button',{name:'Edit region South'}));
      await field('ratio','1 in = 72 ft'); await apply();
      assert.match(await vp('list').innerText(),/South .*10 ft/);
      await go(page.getByRole('button',{name:'Remove region South'}));
      assert.doesNotMatch(await vp('list').innerText(),/South/);
      assert.equal(await page.locator('#plan-save').isDisabled(),true);
      await go(page.locator('#plan-strip [data-page="2"]'));
      assert.equal(await panel.isVisible(),false);
      await go(toggle); assert.doesNotMatch(await vp('list').innerText(),/North/);
      await go(page.locator('#plan-strip [data-page="3"]'));
      assert.equal(await toggle.isDisabled(),true);
      assert.equal(await panel.isVisible(),false);
      await page.goto(f.url.replace('&viewportPreview=1',''));
      assert.equal(await toggle.count(),0);
      assert.deepEqual(f.writes,[]);
      assert.deepEqual(f.unexpected,[]);
      assert.deepEqual(faults,[]);
    } finally { await page.close(); await f.close(); }
  });
}
