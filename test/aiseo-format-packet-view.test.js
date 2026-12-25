import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { load } from 'cheerio';
import { buildFormatPacket, FORMAT_PACKET_LIMITS } from '../src/content/aiseo-format-packet.js';

const view = readFileSync(new URL('../views/tools/content-repurpose.ejs', import.meta.url), 'utf8');
const render = (extra, project = {id:12}) => ejs.render(view, {tr, vm:{state:'ok',extra}, project, query:{}}, {
  includer: () => ({template:'<!-- shared partial -->'}),
});

test('packet mode is a POST with five escaped, copyable drafts and no legacy run action', () => {
  const packet = buildFormatPacket({title:'Roof care',sourceText:'First-party scope. </textarea><script>blocked()</script>'});
  const $ = load(render({packetMode:true,limits:FORMAT_PACKET_LIMITS,packet}));
  assert.equal($('form').length,1);
  assert.equal($('form').attr('method'),'post');
  assert.equal($('form').attr('action'),'/content/repurpose?mode=format-packet&project=12');
  assert.equal($('textarea[readonly]').length,5);
  assert.equal($('script').length,0);
  assert.equal($('input[name=run]').length,0);
});

test('legacy repurpose still has its original form; packet without a project has none', () => {
  const legacy = load(render({claude:true}));
  assert.equal(legacy('form').attr('method'),'get');
  assert.equal(legacy('input[name=run]').val(),'1');
  assert.equal(load(render({packetMode:true,limits:FORMAT_PACKET_LIMITS},null))('form').length,0);
});
