import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calculate, exercises } from '../public/learn-calculators.js';
test('runway excludes protected balances and treats a fully covered budget separately',()=>{
 assert.deepEqual(calculate('runway',['4200','1400','3200','4400','1200']),['-$400.00','8 full months']);
 assert.deepEqual(calculate('runway',['5500','300','1200','0','0']),['$4,000.00','Covered at this rate']);
 assert.equal(calculate('runway',['0','0','1','0','300'])[1],'0 full months');
});
test('price for margin, round up to the cent and reject 100% or invalid costs',()=>{
 assert.deepEqual(calculate('roof',['1000','30']),['$1,428.58','$428.58']);
 for(const values of [['20','100'],['-0.5','0'],['1.111','45'],['','2'],['0','40'],['1e5','1'],['30']])assert.throws(()=>calculate('roof',values));
});
test('hire capacity, market activity and seller unit economics have explicit denominators',()=>{
 assert.deepEqual(calculate('studio',['5400','320','20']),['17 visits','$1,000.00']);
 assert.deepEqual(calculate('realty',['1000','55','15','5']),['5.5%','3.0 per office']);
 assert.deepEqual(calculate('shop',['8','9.5','0.45','55']),['$6.79','9 orders']);
 assert.deepEqual(calculate('shop',['0.10','9.5','0.45','55']),['-$0.36','No positive proceeds']);
 for(const values of [['0','2','1','1'],['12.3','4','0','1'],['5','5','0','0']])assert.throws(()=>calculate('realty',values));
 assert.throws(()=>calculate('studio',['123','0','190']));
 assert.throws(()=>calculate('toString',[]));
});

test('search estimates separate paid jobs, lead quality and contribution from revenue',()=>{
  assert.deepEqual(calculate('agency',['700','28','7','260','1200']),['4.0%','25.0%','5 jobs','$620.00']);
  assert.deepEqual(calculate('agency',['10','0','0','0','1200']),['0.0%','No qualified leads','No positive contribution','-$1,200.00']);
  assert.deepEqual(calculate('agency',['0','0','0','30.01','0']),['No visits','No qualified leads','0 jobs','$0.00']);
  assert.deepEqual(calculate('agency',['1','1','1','0.19','0.20']),['100.0%','100.0%','2 jobs','-$0.01']);
  for(const values of [['9','10','1','1','1'],['9','6','7','1','1'],['10','8','0.5','1','1']])
    assert.throws(()=>calculate('agency',values));
});

test('dispatch respects vehicle downtime, qualified labor, unreserved kits and the target end balance',()=>{
  assert.deepEqual(calculate('dispatch',['8','9','10','4','8','2']),['6 jobs','2 jobs','2 kits']);
  assert.deepEqual(calculate('dispatch',['8','0','10','4','9','0']),['0 jobs','8 jobs','0 kits']);
  assert.deepEqual(calculate('dispatch',['2','4','3','0','1','0']),['1 job','1 job','1 kit']);
  assert.deepEqual(calculate('dispatch',['1','4','3','3','8','3']),['0 jobs','1 job','0 kits']);
  assert.deepEqual(calculate('dispatch',['1','4','3','0','8','3']),['1 job','0 jobs','0 kits']);
  for(const values of [['8','9','10','11','8','1'],['8','9','10','1','8.5','1'],['8','9','10','1','8','-1']])
    assert.throws(()=>calculate('dispatch',values));
});

test('territory estimates separate missing observations and economics constrained by team capacity',()=>{
  assert.deepEqual(calculate('districts',['60','12','9','8','5','160','500']),['20.0% to 35.0%','5 jobs','$300.00']);
  assert.deepEqual(calculate('districts',['60','0','60','2','0','160','500']),['0.0% to 100.0%','0 jobs','-$500.00']);
  assert.deepEqual(calculate('districts',['0','0','0','0','6','160','500']),['No observations','0 jobs','-$500.00']);
  assert.deepEqual(calculate('districts',['12','3','0','1','6','160.12','160.11']),['25.0%','1 job','$0.01']);
  for(const values of [['60','30','31','8','5','160','500'],['0','0','1','8','5','160','500'],['5','3','1','4','0.25','160','500']])
    assert.throws(()=>calculate('districts',values));
});

test('new calculator examples render one value per label and reject malformed inputs',()=>{
  for(const id of ['agency','dispatch','districts']){
    const example=exercises[id];
    const fields=example.fields.map(([,value])=>value);
    const result=calculate(id,fields);
    assert.equal(result.length,example.results.length);
    assert.ok(result.every(v=>v&&!/NaN|Infinity/.test(v)));
    for(const bad of ['',null,undefined,'1e9','-1','1000000000000','1.239']){
      for(let i=0;i<fields.length;i++) assert.throws(()=>calculate(id,fields.with(i,bad)));
    }
    assert.throws(()=>calculate(id,Array(fields.length)));
    assert.throws(()=>calculate(id,fields.slice(1)));
  }
});
