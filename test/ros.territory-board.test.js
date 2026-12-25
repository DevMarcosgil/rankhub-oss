import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateArea, distanceKm, priorMonth, mapPoints } from '../src/ros/territory-board.js';
const center = {id:7,name:'Highlands',lat:38.24,lon:-85.72,radiusKm:4};
const sample=Array.from({length:10},(_,i)=>({
 lat:center.lat,lon:center.lon+.003*(i%5),month:'2026-03',day:'2026-03-15',keyword:i<5?'gutters':'roof repair',ours:i%5<3?1:null,
 rivals:[{name:'Summit',domain:'summit.example',position:i%5<3?2:1}]
}));
const stock={name:'Highlands',people:1,shortages:0,equipment:1,inventory:0};
const jobs=[{lat:38.24,lon:-85.72,count:3}];
const assess=(rows=sample,c=jobs,resources=stock,prior=[])=>evaluateArea(center,rows,prior,c,resources);
test('cross-dominance requires two measured search wins, field evidence and an unblocked team',()=>{
 const v=assess();
 assert.equal(v.tier,'cross');
 assert.equal(v.top3,6);
 assert.equal(v.leads,2);
 assert.equal(v.rivals[0].ahead,4);
 assert.equal(assess(sample,null).tier,'lead');
 assert.equal(assess(sample,[],null).tier,'lead');
 assert.equal(assess(sample,jobs,{...stock,shortages:1}).tier,'lead');
 assert.equal(assess(sample.slice(0,5)).tier,'lead');
 assert.equal(assess(sample.map(p=>({...p,lon:-85.72}))).tier,'scout');
 assert.equal(assess(sample.map(p=>({...p,lat:0}))).tier,'unknown');
 assert.equal(assess(sample.map(p=>({...p,ours:2}))).tier,'contested');
});
test('movement compares same keyword and point, excludes new and missing coverage',()=>{
 assert.equal(priorMonth('2026-01'),'2025-12');
 assert.equal(priorMonth('2024-03'),'2024-02');
 assert.equal(assess().movement.delta,null);
 const previous=sample.slice(0,5).map(p=>({...p,ours:4,month:'2026-02'}));
 assert.deepEqual(assess(sample,jobs,stock,previous).movement,{count:5,first:3,before:0,delta:60});
 assert.ok(distanceKm({lat:0,lon:-179.999},{lat:0,lon:179.999})<1);
 assert.equal(assess(sample,jobs,stock,previous.map(p=>({...p,keyword:'New'}))).movement.delta,null);
});
test('point layer keeps rank, rivals and named terms; jobs with no evidence never appear at rank points',()=>{
 const p=mapPoints(sample);
 assert.equal(p.length,5);
 assert.equal(p[0].samples.length,2);
 assert.equal(p[0].samples[0].rivals[0].name,'Summit');
 assert.equal(mapPoints([]).length,0);
});
