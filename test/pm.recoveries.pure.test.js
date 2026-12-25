import test from 'node:test';
import assert from 'node:assert/strict';
import {allocatePool} from '../src/pm/recoveries-model.js';

const leases=[{id:8,days:10},{id:6,days:10},{id:7,days:5}];
const pool=(method,input={},rows=leases)=>allocatePool({method,days:10},rows,{total:'100.01',pick_6:'1',pick_7:'1',pick_8:'1',...input});

test('allocated tenant cents and owner remainder reconcile to each bill, including ties and sub-cent weights',()=>{
  const even=pool('utility-even');
  assert.deepEqual(even.lines.map(l=>l.gross),[4000,4001,2000]);
  assert.equal(even.owner,0);
  const sub=pool('utility-meter',{weight_6:'1.011',weight_7:'1.011',weight_8:'1.011',exclude:'0.01'});
  assert.deepEqual(sub.lines.map(l=>l.gross),[3333,3334,3333]);
  assert.equal(sub.owner,1);
  for(let n=1;n<200;n++){
    const x=pool('utility-people',{total:String(n)+'.01',weight_6:'7',weight_7:'2',weight_8:'9',cap_7:'0.02'});
    assert.equal(x.owner+x.owed,n*100+1);
  }
});

test('square foot days retain vacancy costs and caps with the owner, then apply estimates without negative charges',()=>{
  const x=pool('cam-area',{building:'400',weight_6:'100',weight_7:'200',weight_8:'100',
    cap_6:'20',prior_6:'40',prior_7:'5',prior_8:'0',total:'100'});
  assert.deepEqual(x.lines.map(l=>l.balance),[2500,-2000,2000]);
  assert.equal(x.owner,3000);
  assert.equal(x.owed,4500);
  assert.equal(x.credit,2000);
  assert.equal(x.applied,4500);
  const y=pool('estimate-share',{weight_6:'50',weight_7:'10',weight_8:'0',total:'20.00'});
  assert.equal(y.owed,1200);
  assert.equal(y.owner,800);
});

test('percentage rent uses half-up cents above a breakpoint and a per-period cap',()=>{
  const x=pool('sales',{sales_6:'2.50',rate_6:'5',break_6:'0',sales_7:'80000',break_7:'1000',rate_7:'0.25',
    cap_7:'20.45',sales_8:'107',rate_8:'1',break_8:'150'});
  assert.deepEqual(x.lines.map(l=>l.gross),[0,13,19750]);
  assert.deepEqual(x.lines.map(l=>l.balance),[0,13,2045]);
  assert.equal(x.owed,2058);
});

test('reject malformed amounts, unsupported methods, impossible totals, excluded leases and injected lease keys',()=>{
  for(const pair of [['utility-even',{total:'1e5'}],['utility-even',{total:'1.234'}],['utility-even',{total:'-1'}],
    ['cam-share',{weight_6:'33.4',weight_7:'33.4',weight_8:'33.4'}],['utility-even',{pick_44:'1'}],
    ['utility-even',{pick_6:'',pick_7:'',pick_8:''}],['utility-even',{exclude:'200'}],
    ['utility-people',{weight_6:'1.5',weight_7:'1',weight_8:'1'}],['utility-meter',{weight_6:'0',weight_7:'0',weight_8:'0'}],
    ['utility-area',{weight_6:'9',weight_7:'9',weight_8:'9',building:'15'}],['unlisted',{}]])
    assert.throws(()=>pool(...pair),{statusCode:400});
});
