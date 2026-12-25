import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewFilters, summarizeRent, rentCsv } from '../src/pm/rent-review-model.js';
import { addDays } from '../src/pm/leases.js';

const today = '2026-03-02';
const active = { id:1, propertyId:4, property:'=formula', unit:'12', tenants:'Lee', status:'active',
  rentCents:120000, depositCents:30000, start:'2025-07-01', end:null, dueDay:1 };
const charge = (id,age,overrides={})=>({
  id, leaseId:1, docId:100+id, state:'posted', docStatus:'issued', currency:'USD', references:1,
  kind:'rent', due:addDays(today,-age), billed:15000, paid:0, credited:0, received:0, reversed:0,
  ...overrides,
});
const review=(charges,leases=[active],query={})=>
  summarizeRent({leases,charges},reviewFilters(query,today),today);

test('due today, month ends, unaged, credits and all overdue boundaries reconcile to the cent',()=>{
  const data=review([
    ...[-1,0,1,30,31,60,61,90,91].map((n,i)=>charge(i+1,n)),
    charge(10,1,{due:null,paid:9000,credited:1000,docStatus:'partial',received:12000,reversed:3000}),
  ]);
  assert.deepEqual(data.totals.aging,{future:15000,today:15000,d1:30000,d31:30000,d61:30000,d91:15000,undated:5000});
  assert.equal(data.totals.balance,140000);
  assert.equal(data.totals.overdue,105000);
  assert.equal(data.totals.net,9000);
  assert.equal(data.rows[0].oldest,91);
  assert.equal(data.rows[0].invoices.length,10);
  assert.equal(data.rows[0].undated,1);
  assert.equal(data.rows[0].rentCents,120000);
  assert.equal(data.totals.monthlyRent,120000);
  assert.match(rentCsv(data),/'=formula/);
});

test('fresh receipts and outstanding balances survive move-out, without adding ended leases to current rent',()=>{
  const ended={...active,id:2,status:'ended'};
  const leases=[active,ended,{...ended,id:3}];
  const charges=[charge(1,6,{leaseId:2}),charge(2,4,{leaseId:2,docStatus:'paid',paid:15000,received:15000})];
  const report=review(charges,leases);
  assert.equal(report.rows.length,2);
  assert.equal(report.rows[0].id,2);
  assert.equal(report.totals.monthlyRent,active.rentCents);
  assert.equal(report.totals.balance,15000);
  assert.equal(report.totals.net,15000);
  assert.equal(review(charges,leases,{view:'late'}).rows[0].status,'ended');
  assert.equal(review(charges,leases,{view:'live'}).totals.net,0);
  assert.equal(review(charges,leases,{view:'paid'}).rows.length,1);
});

test('draft, void, ambiguous and foreign-currency invoices never manufacture receipts or amounts due',()=>{
  const checks=[
    charge(1,1,{docStatus:'void'}),
    charge(2,1,{state:'draft',docId:0}),
    charge(3,1,{state:'void'}),
    charge(4,1,{currency:'CAD',received:9000}),
    charge(5,1,{docStatus:null}),
    charge(6,1,{references:2}),
    charge(7,1,{references:2,docId:106}),
    charge(8,1,{paid:15001}),
    charge(9,1,{docStatus:'draft'}),
    charge(10,1,{docStatus:'paid',paid:15000,received:15000,reversed:15000}),
    charge(11,1,{kind:'fee'}),
    charge(12,1,{kind:'deposit'}),
  ];
  const report=review(checks);
  assert.equal(report.totals.balance,0);
  assert.equal(report.totals.net,0);
  assert.equal(report.totals.received,15000);
  assert.equal(report.totals.reversed,15000);
  assert.equal(report.rows[0].drafts,1);
  assert.equal(report.rows[0].excluded,7);
  assert.equal(review(checks,[active],{kind:'all'}).totals.balance,30000);
  assert.equal(review(checks,[active],{kind:'deposit'}).totals.balance,15000);
  assert.equal(review(checks,[active],{kind:'other'}).totals.balance,15000);
});

test('filters reject untrusted query fields and future reporting months, totals fail closed on unsafe cents',()=>{
  for(const query of [{month:'2026-04'},{month:'20'},{month:'2025-13'},{view:'constructor'},{view:['all']},
    {kind:'unknown'},{property:'-2'},{property:'99.1'},{property:['3']},{page:'1e2'},{workspaceId:7}]) {
    assert.throws(()=>reviewFilters(query,today),{statusCode:400});
  }
  assert.equal(reviewFilters({month:'2024-02'},today).through,'2024-02-29');
  assert.equal(reviewFilters({},today).through,today);
  assert.throws(()=>review([charge(1,3,{billed:Number.MAX_SAFE_INTEGER}),charge(2,1)]),{statusCode:422});
});

test('unknown invoice dates need review without aging a balance against a tenant',()=>{
  const report=review([charge(1,1,{due:'0000-00-00'}),charge(2,1,{due:'2026-02-30'})]);
  assert.equal(report.totals.undated,2);
  assert.equal(report.totals.aging.undated,30000);
  assert.equal(report.totals.overdue,0);
  assert.equal(report.totals.review,1);
  assert.deepEqual(report.rows[0].invoices.map(i=>i.due),[null,null]);
});
