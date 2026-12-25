import {test} from 'node:test';
import assert from 'node:assert/strict';
import {inspectPayment} from '../src/pm/vendors-verification.js';

const bill={id:4,number:'A20',propertyId:8,vendorId:71,job:99,amount:2201,approval:'approved'};
const payment={id:4,paid_at:'2026-03-05',paid_cents:2201,entry_date:'2026-03-05',vendor_id:71,job_id:99,bank:8,
  journal:1,line:2,credit_cents:2201,account_id:7,paid_bank_account_id:7,
  status:'finished',statement:33,statement_end_on:'2026-03-31',difference_cents:0,finished_at:'2026-04-01'};
const read=(change={},live={})=>inspectPayment(bill,{...bill,state:'Paid in Books',...live},[{...payment,...change}],'2026-04-10');

test('a matching reconciled payment supports review with or without a bank import',()=>{
  assert.equal(read().ready,true);
  const match=read({linked:2,bank_line:2,bank_amount:-2201,match_amount:-2201,posted_on:'2026-03-06'});
  assert.equal(match.ready,true);
  assert.equal(match.bankMatch,true);
});

test('reject changed bills, changed funding and unresolved or future bank statements',()=>{
  for(const change of [
    {job_id:123},{vendor_id:2},{paid_cents:0},{credit_cents:2200},{entry_date:'2026-03-04'},{account_id:6},
    {statement_end_on:'2026-05-01'},{statement_end_on:'2026-03-01'},{statement:null},{journal:null},{line:null},
    {adjustment_journal_id:8},{difference_cents:1},{status:'open'},{status:'undone'},{bank:null},
    {linked:3,bank_line:3,bank_amount:-2201,match_amount:-2201,posted_on:'2026-04-15'},
    {linked:3,bank_line:3,bank_amount:-2202,match_amount:-2201,posted_on:'2026-03-06'}]){
    assert.equal(read(change).ready,false,JSON.stringify(change));
  }
  for(const change of [{number:'B100'},{account:47},{approval:'none'},{vendorId:1},{propertyId:393}]){
    assert.equal(read({},change).ready,false,JSON.stringify(change));
  }
});

test('a single live partial requires the same reconciliation as a full bill and keeps its exact balance open',()=>{
  const part={paid_cents:1200,credit_cents:1200};
  const partial=(ch={},live={})=>read({...part,...ch},{state:'Review partial payment',...live});
  assert.equal(partial().ready,true);
  assert.equal(partial().paid,1200);
  assert.equal(partial().due,1001);
  assert.match(partial().status,/Partial payment/);
  for(const change of [{line:null},{status:'open'},{adjustment_journal_id:3},{difference_cents:1},{credit_cents:1201},
    {vendor_id:123},{paid_bank_account_id:19},{linked:20,bank_amount:-2201,match_amount:-1200,bank_line:20,posted_on:'2026-03-01'}]){
    assert.equal(partial(change).ready,false,JSON.stringify(change));
  }
  assert.equal(partial({},{number:'changed'}).ready,false);
  assert.equal(partial({},{state:'Paid in Books'}).ready,false);
  assert.equal(inspectPayment(bill,{...bill,state:'Review partial payment'},[part,part],'2026-04-10').ready,false);
  assert.equal(read({paid_cents:2300,credit_cents:2300}).ready,false);
});
