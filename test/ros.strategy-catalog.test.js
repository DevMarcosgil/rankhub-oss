import test from 'node:test';
import assert from 'node:assert/strict';
import { strategyCatalog,paths } from '../src/ros/strategy-catalog.js';
test('both role catalogs have distinct content, parent order, industry coverage and attainable goals',()=>{
 const all=new Set();
 for(const v of ['services','realty']){
  const tracks=strategyCatalog(v),known=new Set();
  assert.equal(tracks.length,19);
  assert.equal(tracks.some(t=>t.key==='property'),v==='realty');
  assert.equal(tracks.some(t=>t.key==='field'),v==='services');
  for(const t of tracks){
   assert.ok(paths[t.aim]);
   assert.equal(t.plays.length,5);
   for(const p of t.plays){
    assert.ok(p.metric&&p.title&&p.mechanic&&p.description);
    assert.ok(p.needs.every(n=>known.has(n)));
    assert.ok(!known.has(p.id));
    known.add(p.id);
    all.add(p.id);
   }
  }
  assert.equal(known.size,95);
 }
 assert.equal(all.size,100);
});
