import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import ejs from 'ejs';
import { launchPhone } from '../scripts/lib/cdp-phone.mjs';
import { maxRuns, priceNames, formatCents } from '../public/fence-math.js';

async function render(classicTraining) {
  const html = await ejs.renderFile(new URL('../views/ros/fence-measurements.ejs',import.meta.url).pathname,{
    classicTraining, asset:p=>p, tr:s=>s, projectId:1, project:{name:'Sample'}, url:'/ros/grow/fence?project=1',
    fields:{ count:'1', unit:'ft', panelWidth:'8', wastePct:'10' },
    result:null, error:'', maxRuns, priceNames, formatCents, sketches:[],
  });
  return classicTraining ? '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'+html : html;
}

// Runs in the page without relying on workspace data or a live service.
async function exercise() {
  const find = selector => document.querySelector(selector);
  const form = find('#fence-form');
  const field = name => form.elements.namedItem(name);
  const total = key => find('[data-total="'+key+'"]').textContent;
  const set = (name,value) => {
    const input = field(name);
    input.value = value;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const load = async plan => {
    const files = new DataTransfer();
    files.items.add(new File([JSON.stringify(plan)],'fence.json',{type:'application/json'}));
    const control = find('#fn-file');
    control.files = files.files;
    find('#fn-file-status').hidden = true;
    control.dispatchEvent(new Event('change'));
    for (let i=0;i<40 && find('#fn-file-status').hidden;i++) await new Promise(resolve=>setTimeout(resolve,20));
  };
  window.confirm = () => true;
  set('length_0',32);
  set('gateWidth_0',4);
  set('gateOffset_0',10);
  find('#fn-add').click();
  const focused = document.activeElement === field('length_1');
  set('length_1',14);
  field('joinPrevious_1').click();
  set('panel',65); set('post',18); set('gate',130); set('labor','2.25');
  const priced = [total('orderPanels'), total('posts'), find('[data-cost=totalCents]').textContent];
  const fits = Array.from(document.querySelectorAll('.fence, .fn-card, .fn-sketch, .fn-run')).every(el =>
    el.scrollWidth <= el.clientWidth+1 && el.getBoundingClientRect().right <= 361);
  set('gateOffset_0',30);
  const blocked = find('.fn-results').hidden && !find('#fn-error').hidden;
  find('.fn-remove').click();
  const removed = field('length_0').value === '14' && !field('joinPrevious_0').checked && total('posts') === '3';
  await load({ unit:'m', panelWidth:2, runs:[{length:4,label:'<b>Front</b>'}] });
  const restored = [field('unit').value, field('length_0').value, field('panel').value,
    find('[data-sketch=label]').textContent, find('#fn-pricing').hidden, !!find('.fn-sketch b')];
  await load({unit:'ft',panelWidth:8,runs:[{length:8,gateWidth:11}]});
  const protectedPlan = field('length_0').value === '4' && find('#fn-file-status').textContent.includes('extends past');
  return { focused, priced, fits, blocked, removed, restored, protectedPlan };
}

test('360px fence plans in both shells calculate, invalidate, remove, import safely and fit the screen',async () => {
  const classic = await render(true), ros = await render(false);
  const app = http.createServer((req,res) => {
    const asset = req.url.match(/^\/static\/([a-z0-9-]+\.(?:js|css))$/);
    if (asset) {
      res.setHeader('Content-Type',req.url.endsWith('.js') ? 'text/javascript' : 'text/css');
      return res.end(fs.readFileSync(new URL('../public/'+asset[1],import.meta.url)));
    }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'");
    res.end(req.url === '/ros' ? ros : classic);
  });
  await new Promise(resolve => app.listen(0,'127.0.0.1',resolve));
  let page;
  try {
    page = await launchPhone({width:360,height:760,scale:1});
    for (const path of ['/classic','/ros']) {
      await page.open('http://127.0.0.1:'+app.address().port+path);
      const result = await page.evaluate('('+exercise.toString()+')()');
      assert.deepEqual(result, {
        focused:true, priced:['8','9','$915.50'], fits:true, blocked:true, removed:true,
        restored:['m','4','','1. <b>Front</b>',true,false], protectedPlan:true,
      },path);
    }
  } finally {
    await page?.close();
    app.close();
  }
});
