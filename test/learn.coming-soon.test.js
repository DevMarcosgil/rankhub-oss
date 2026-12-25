import { identity as tr } from '../src/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { comingSoon } from '../src/learn/coming-soon.js';

const preview=readFileSync(new URL('../views/ros/learn-coming-soon.ejs',import.meta.url),'utf8');
test('each upcoming game has its own playable premise, goal, audience and time estimate',()=>{
  assert.equal(comingSoon.length,15);
  for (const key of ['id','title','mechanic','success']) {
    assert.equal(new Set(comingSoon.map(g=>g[key])).size,15);
  }
  for (const vertical of ['services','realty','both']) {
    assert.equal(comingSoon.filter(g=>g.vertical===vertical).length,5);
  }
  for(const game of comingSoon){
    assert.match(game.id,/^[a-z]+(?:-[a-z]+)*$/);
    for(const key of ['role','title','category','mechanic','success']) assert.ok(game[key].trim(),game.id+' '+key);
    assert.ok(Number.isInteger(game.minutes)&&game.minutes>0);
  }
});

test('catalog previews are native disclosures with original art and no launch, submission or tracking',()=>{
  const html=ejs.render(preview,{tr,comingSoon});
  assert.match(html,/id="coming-soon"/);
  assert.equal((html.match(/<details\b/g)||[]).length,15);
  assert.equal((html.match(/<summary\b/g)||[]).length,15);
  assert.equal((html.match(/type="radio"/g)||[]).length,3);
  assert.equal(new Set([...html.matchAll(/<svg[\s\S]*?<\/svg>/g)].map(match=>match[0])).size,15);
  for(const game of comingSoon) {
    assert.ok(html.includes(ejs.escapeXML(game.title)));
    assert.ok(html.includes(ejs.escapeXML(game.success)));
  }
  assert.doesNotMatch(html,/<(?:a|button|form|script)\b|data-course=|onclick=|href=/i);
});
