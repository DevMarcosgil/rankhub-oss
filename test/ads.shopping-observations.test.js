import test from 'node:test';
import assert from 'node:assert/strict';
import { shoppingDomain,shoppingError,shoppingObservations,shoppingPage } from '../src/tools/shopping-observations.js';

const scope={workspace:{id:10},project:{id:17,workspace_id:10}};
const input={tab:'observed-keywords',domain:'store.com'};
const paid={type:'google_shopping_paid',domain:'www.Store.com',seller:'Store',title:'Roof kit',
  rank_absolute:4,price:32.45,currency:'USD',source_url:'https://www.store.com/kit?token=SECRET#customer'};
function check(id,keyword,items,meta={}){
  return {id,workspace_id:10,state:'done',type:'dfs_task',updated_at:new Date(Date.UTC(2026,10,1,12,id)),
    payload:{kind:'merchant',projectId:17,taskId:'SECRET-'+id,keyword,location:2840,...meta},result:{kind:'merchant',items}};
}
const page=(jobs,filters={})=>shoppingPage({...scope,input:{...input,...filters}},jobs);
const rows=(jobs,filters)=>page(jobs,filters).tables[0].rows;

test('only a bare merchant hostname and positive, canonical filter values are accepted',async()=>{
  assert.equal(shoppingDomain('  WWW.Shop.Store.CO.UK. '),'shop.store.co.uk');
  for(const bad of [null,false,['store.com'],'','co.uk','10.0.0.1','::1','192.168.1.1.','localhost','shop.local',
    'shop.internal','billing.lan','shop.onion','shop.corp','shop..com','a-.com','foo_bar.com','store.com:443',
    'store.com/','https://store.com','x@store.com','shopping.google.com','ad.doubleclick.net','www.google.co.uk',
    'www.googleadservices.com','bit.ly','a'.repeat(64)+'.com']){
    assert.equal(shoppingDomain(bad),'');
    assert.ok(shoppingError({domain:bad}));
  }
  assert.equal(shoppingError(input),null);
  assert.equal(shoppingError({...input,location:'2840',before_id:1}),null);
  for(const key of ['location','before_id']){
    for(const bad of [false,'1.1','-1','02','4 ',0,-2,[],[1],1.2,Number.MAX_SAFE_INTEGER+1])
      assert.ok(shoppingError({...input,[key]:bad}));
  }
  for(const bad of [{workspace:null},{project:null},{project:{id:0}},{project:{id:17,workspace_id:20}}])
    assert.equal((await shoppingObservations({...scope,input,...bad})).statusCode,404);
  for(const bad of [{tab:'unknown'},{domain:'localhost'},{location:'0'},{before_id:-1}])
    assert.equal((await shoppingObservations({...scope,input:{...input,...bad}})).statusCode,400);
});

test('paid placements use the best absolute position per saved check, with separate coverage for unpaid and unidentified rows',()=>{
  const first=check(7,'roof kits',[
    {...paid,type:'google_shopping_serp',rank_absolute:1},
    {...paid,rank_absolute:3,domain:'shop.store.com',source_url:'https://shop.store.com/a?token=SECRET#top'},
    paid,{...paid,domain:null,seller:'Store.com',source_url:null,shopping_url:'https://shopping.google.com/product/SECRET'},
    {...paid,domain:'notstore.com',rank_absolute:2},{...paid,domain:'store.com.other.com',rank_absolute:1},
  ]);
  const older=check(4,'sealer',[{...paid,rank_absolute:null,source_url:'https://other.com/SECRET'}]);
  const jobs=[first,older];
  const before=structuredClone(jobs);
  const vm=page(jobs);
  assert.deepEqual(jobs,before);
  assert.deepEqual(vm,page(jobs));
  assert.equal(vm.tables[0].title,'Observed Shopping keywords');
  assert.deepEqual(vm.tables[0].rows[0],{keyword:'roof kits',position:3,seller:'Store',url:'https://shop.store.com/a',
    title:'Roof kit',price:32.45,currency:'USD',domain:'shop.store.com',location:2840,timestamp:first.updated_at.toISOString(),run:7});
  assert.equal(vm.tables[0].rows[1].url,null);
  assert.equal(vm.tables[0].rows[1].position,null);
  assert.equal(vm.tables[1].title,'Shopping check coverage');
  const coverage=vm.tables[1].rows[0];
  assert.deepEqual([coverage.paid,coverage.other,coverage.unattributed,coverage.target],[5,1,1,2]);
  assert.equal(vm.source.cached,true);
  assert.equal(vm.source.cost,0);
  assert.doesNotMatch(JSON.stringify(vm),/SECRET|#top/);
});

test('source links can establish a host, but redirects, unsafe links, unverified names and ordinary results cannot',()=>{
  const direct={...paid,domain:null,seller:'Different shop',source_url:'https://store.com/item?q=SECRET'};
  const job=check(4,'roof kit',[direct]);
  assert.equal(rows([job])[0].url,'https://store.com/item');
  for(const link of ['javascript:alert(1)','http://localhost/x','https://user:pass@store.com/x','https://store.com:444/',
    'https://store.com/go/SECRET','https://store.com/redirect?to=other.com','https://store.com/a?adurl=SECRET',
    'https://www.google.com/aclk?adurl=https://store.com/','https://googleadservices.com/x','https://bit.ly/SECRET','https://redirect.store.com/SECRET']){
    assert.deepEqual(rows([check(4,'term',[{...direct,source_url:link,seller:'store.com'}])]),[]);
  }
  assert.deepEqual(rows([{...job,result:{noResults:true,items:[direct]}}]),[]);
  assert.deepEqual(rows([check(2,'organic',[{...paid,type:'google_shopping_serp'}])]),[]);
  assert.deepEqual(rows([check(2,'seller',[{...direct,source_url:null,seller:'Store.com'}])]),[]);
  assert.equal(rows([check(3,'term',[{...paid,source_url:'javascript:alert(1)',price:'bad',currency:'USD!'}])])[0].price,null);
});

test('listings count distinct search terms, preserving merchant, currency and known or unknown location boundaries',()=>{
  const jobs=[
    check(7,'Roof kit',[{...paid,price:28},paid]),
    check(6,' ROOF  KIT ',[{...paid,title:'ROOF KIT'}]),
    check(5,'weather kit',[paid]),check(4,'Roof kit',[{...paid,currency:'CAD'}]),
    check(3,'Roof kit',[paid],{location:2124}),check(2,'Roof kit',[paid],{location:undefined}),
  ];
  const opt={tab:'observed-listings'};
  const vm=page(jobs,opt);
  assert.equal(vm.tables[0].title,'Observed Shopping listings');
  const all=vm.tables[0].rows;
  assert.equal(all.length,4);
  const lead=all.find(x=>x.count===2);
  assert.equal(lead.price,28);
  assert.equal(lead.currency,'USD');
  assert.equal(lead.run,7);
  assert.equal(lead.url,'https://www.store.com/kit');
  assert.ok(all.some(x=>x.location===null));
  assert.equal(rows(jobs,{...opt,location:'2840'}).length,2);
  assert.deepEqual(rows(jobs,{...opt,location:2124}),all.filter(x=>x.location===2124));
  assert.deepEqual(rows(jobs,{...opt,location:2826}),[]);
});

test('rival overlap requires the same paid check, with distinct keyword counts and no cross-country or cross-run inference',()=>{
  const rival={...paid,domain:'rival.org',source_url:null};
  const jobs=[
    check(9,'steel',[paid,rival,rival,{...paid,domain:'depot.store.com'}]),
    check(8,'Steel',[paid,rival]),check(7,'tile',[rival]),
    check(6,'slate',[paid,{...rival,type:'google_shopping_serp'}]),
    check(5,'slate',[{...rival,domain:'unrelated.org'}]),
    check(4,'metal',[paid,rival],{location:2124}),
    check(3,'only organic',[{...paid,type:'google_shopping_serp'},rival]),
  ];
  const vm=page(jobs,{tab:'observed-competitors'});
  assert.equal(vm.tables[0].title,'Observed Shopping competitors');
  assert.deepEqual(vm.tables[0].rows,[
    {domain:'rival.org',common:1,shoppingKeywords:3,location:2840,checks:2},
    {domain:'rival.org',common:1,shoppingKeywords:1,location:2124,checks:1},
  ]);
});

test('scope, job status, repeated task IDs, errors, malformed data and pagination cannot leak into the results',()=>{
  const row=check(12,'sealant',[paid]);
  const bad=check(13,'PRIVATE',[{...paid,title:'PRIVATE'}]);
  const jobs=[{...bad,workspace_id:99},{...bad,type:'other'},{...bad,state:'failed'},
    {...bad,payload:{...bad.payload,projectId:19}},{...bad,payload:{...bad.payload,projectId:null}},
    {...bad,payload:{...bad.payload,kind:'reviews'}},{...bad,payload:'broken'},
    {...row,payload:JSON.stringify(row.payload),result:JSON.stringify(row.result)},
    {...bad,id:11,result:{error:'PRIVATE',items:[paid]}},{...bad,id:10,result:'broken'},
    {...bad,id:9,result:{items:'broken'}},{...row,id:8}];
  const vm=page(jobs);
  assert.equal(vm.tables[0].rows.length,1);
  assert.equal(vm.tables[0].rows[0].run,12);
  assert.doesNotMatch(JSON.stringify(vm),/SECRET|PRIVATE/);
  const many=Array.from({length:10},(_,i)=>check(10-i,'term '+i,[paid]));
  const first=page(many);
  assert.equal(first.tables[0].rows.length,8);
  assert.equal(first.extra.before_id,3);
  const next=page(many,{before_id:'3'});
  assert.deepEqual(next.tables[0].rows.map(x=>x.run),[2,1]);
  assert.equal(next.extra.before_id,null);
  assert.deepEqual(rows([]),[]);
});
