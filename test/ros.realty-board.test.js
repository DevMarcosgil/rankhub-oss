import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareNeighborhoods } from '../src/ros/realty-board.js';
const base={stock:1000,closed:25,turnoverPct:8,trailingClosed:80,active:10,pending:3,
  newListings:8,supplyMonths:1.5,medianDays:20,daysCount:20,listOffices:[{name:'North Realty',count:4}],buyOffices:[]};
const wrap=(name,rate)=>({...base,name,turnoverPct:rate,trailingClosed:rate==null?null:Math.round(rate*10)});
test('territory opportunity requires a measured peer group, volume and inventory',()=>{
  const items=[wrap('North',8),wrap('South',5),wrap('East',3),wrap('Unknown',null)];
  const {areas,medianRate}=compareNeighborhoods(items,[]);
  assert.equal(medianRate,5);
  assert.equal(areas.find(a=>a.name==='North').opportunity,true);
  assert.equal(areas.find(a=>a.name==='Unknown').opportunity,false);
  assert.equal(compareNeighborhoods(items.slice(0,2),[]).medianRate,null);
  for(const values of [{active:null},{closed:2},{supplyMonths:null},{supplyMonths:9}]){
    assert.equal(compareNeighborhoods([{...items[0],...values},...items.slice(1)],[]).areas.find(a=>a.name==='North').opportunity,false);
  }
});
test('previous month uses same area, with missing kept distinct from zero',()=>{
  const {areas}=compareNeighborhoods([baseWithName('North'),baseWithName('West')],[{...baseWithName('north'),closed:0}]);
  assert.equal(areas.find(a=>a.name==='North').change,25);
  assert.equal(areas.find(a=>a.name==='West').change,null);
  function baseWithName(name){return {...base,name};}
});
