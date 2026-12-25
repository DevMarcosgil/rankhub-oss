import test from 'node:test';
import assert from 'node:assert/strict';
import { marketMovement } from '../src/ros/market-movement.js';

const at=(n,ours,who='Cedar',keyword='Roofing')=>({lat:38,lon:-84+n/100,keyword,ours,
  rivals:who?[{name:who,domain:who.toLowerCase()+'.example',position:ours===1?2:1}]:[]});
test('only identical searches count toward control changes, while new coverage and unknown leaders stay distinct',()=>{
  const before=[at(0,1),at(1,4),at(2,2),at(3,1),at(4,1),at(7,1),at(8,5,'Old')];
  const now=[at(0,3),at(1,1),at(2,2),at(3,1),at(4,2,'Cedar','Siding'),at(5,1),at(7,null,null),at(8,2,'New')];
  const {summary,cells,companies,plays}=marketMovement(now,before);
  assert.deepEqual(summary,{matched:5,taken:1,lost:1,defended:1,changed:1,newPoints:2,ambiguous:1});
  assert.equal(cells.length,8);
  assert.equal(cells.find(c=>c.lon===-84).entries[0].state,'lost');
  const cedar=companies.find(r=>r.name==='Cedar');
  assert.equal(cedar.first,3);
  assert.equal(cedar.gained,1);
  assert.equal(cedar.lost,1);
  assert.equal(companies.find(r=>r.name==='Old').lost,1);
  assert.equal(plays.find(p=>p.term==='Roofing'&&p.domain==='cedar.example').close,2);
});
test('coincident searches preserve both wins, mixed changes do not cancel, ties stay unresolved',()=>{
  const before=[at(0,3),at(0,1,'Elm','Repair')];
  const now=[at(0,1),at(0,3,'Elm','repair'),at(1,2)];
  now[2].rivals.push({name:'Second',domain:null,position:1});
  const {cells,summary,companies}=marketMovement(now,before);
  assert.equal(cells[0].entries.length,2);
  assert.equal(cells[0].state,'mixed');
  assert.equal(cells[1].state,'unknown');
  assert.equal(summary.ambiguous,1);
  assert.equal(companies.find(c=>c.name==='Cedar').first,0);
  assert.equal(companies.find(c=>c.name==='Elm').first,1);
  assert.equal(summary.taken,1);
  assert.equal(summary.lost,1);
});
test('rank movement does not transfer customer data, provider ids or addresses',()=>{
  const now=at(1,3);
  now.address='do not show';
  now.rivals[0].cid='client-private';
  const data=marketMovement([now,now],[at(1,1)]);
  assert.equal(data.summary.matched,1);
  assert.doesNotMatch(JSON.stringify(data),/do not show|client-private/);
  assert.deepEqual(marketMovement([],[]).cells,[]);
});
