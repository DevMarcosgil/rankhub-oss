import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCsv } from '../src/util/csv.js';
import { prepare, readProperty } from '../scripts/reso-property.mjs';

const opts={asOf:'2024-05-31'};
const active={ ListingKey:'MLS_00123', StandardStatus:'Active', ListingContractDate:'2024-05-10', PostalCode:'02108-9988',
  ListPrice:'309000.50', DaysOnMarket:0, ListAgentFullName:'PRIVATE', ListOfficeName:'PRIVATE', BuyerOfficeName:'PRIVATE',
  BuyerAgentFullName:'PRIVATE', PublicRemarks:'PRIVATE', Latitude:41.0000123, Longitude:-72.111111 };
const closed={ ...active, ListingKey:'MLS_00124', StandardStatus:'Closed', CloseDate:'2024-05-30', ClosePrice:291234.12 };
const header='ListingKey,StandardStatus,ListDate,CloseDate,DaysOnMarket,ListPrice,ClosePrice,Area,AreaLatitude,AreaLongitude,HousingUnits,ListOfficeName,BuyerOfficeName,ListAgentFullName,BuyerAgentFullName';
const csvOf=(rows,options=opts)=>prepare(rows,options).batches[0];
const rowsOf=(rows,options=opts)=>parseCsv(csvOf(rows,options),{strictQuotes:true});

test('exact Realty headers and selected fields, preserved ZIP, no contacts, offices, raw remarks or point coordinates',()=>{
  const csv=csvOf([active,closed]);
  assert.equal(csv.split('\r\n')[0],header);
  const rows=rowsOf([active,closed]);
  assert.deepEqual(rows[1],['MLS_00123','Active','2024-05-10','','0','309000.50','','02108','','','','','','','']);
  assert.equal(rows[2][6],'291234.12');
  assert.doesNotMatch(csv,/PRIVATE|41\.0000123|-72\.111111|9988/);
});

test('reads UTF-8 JSON, OData and NDJSON locally, rejects incomplete pages or malformed input without echoing it',()=>{
  const row=JSON.stringify(active);
  for (const data of [row,'\ufeff['+row+']','{"value":['+row+']}','\n'+row+'\n']) {
    assert.deepEqual(readProperty(data),[active]);
  }
  assert.deepEqual(readProperty(row+'\r\n\n'+JSON.stringify(closed)),[active,{...closed,ClosePrice:'291234.12'}]);
  for (const data of ['','[','{PRIVATE','null','{"value":[],"@odata.nextLink":"https://PRIVATE.invalid/"}','[]','[null]','[{}]\n[{}]']) {
    assert.throws(()=>readProperty(data),err=>!err.message.includes('PRIVATE'));
  }
});

test('only valid broad city and county names with state, trusted area overlays independent of listing coordinates',()=>{
  const row={ ...active, City:'São José', CountyOrParish:'Santa Clara', StateOrProvince:'CA', Country:'US' };
  assert.equal(rowsOf([row],{...opts,area:'city'})[1][7],'São José, CA');
  const areas={'Santa Clara, CA':{AreaLatitude:37.335,AreaLongitude:-121.891,HousingUnits:45000}};
  const parts=rowsOf([row],{...opts,area:'county',areas})[1];
  assert.deepEqual(parts.slice(7,11),['Santa Clara, CA','37.34','-121.89','45000']);
  for(const City of [undefined,'1 Main St','@SUM(1)','http://example','PRIVATE@example.com','555 111 2222','x','San\nJose']) {
    assert.throws(()=>csvOf([{...row,City}],{...opts,area:'city'}));
  }
  for(const fields of [{HousingUnits:0},{HousingUnits:100000001},{AreaLatitude:1},{AreaLatitude:95,AreaLongitude:0},{StreetAddress:'PRIVATE'}]) {
    assert.throws(()=>csvOf([active],{...opts,areas:{'02108':fields}}));
  }
});

test('applies status, date, dollar, DOM and key rules without invented dates or prices',()=>{
  const skipped={...active,ListingKey:'MLS_00125',StandardStatus:'Active Under Contract'};
  const p=prepare([{...active,StandardStatus:'active'},skipped],opts);
  assert.equal(p.summary.excluded,1);
  assert.equal(p.summary.included,1);
  assert.throws(()=>prepare([skipped],opts));
  assert.throws(()=>prepare([active,active],opts));
  assert.equal(rowsOf([active,{...active,ListingKey:active.ListingKey.toLowerCase()}]).length,3);
  for(const patch of [
    {ListingKey:'=2+2'}, {ListingKey:'bad value'}, {ListingKey:12345678901234568}, {PostalCode:2108}, {Country:'CA'},
    {StandardStatus:'New'}, {StandardStatus:'Closed'}, {ListingContractDate:'2024-02-30'},
    {ListingContractDate:'2024-06-01'}, {ListPrice:0}, {ListPrice:'999999999999.999'}, {ListPrice:'$123'},
    {CloseDate:'2024-05-14'}, {ClosePrice:20}, {DaysOnMarket:36501}, {DaysOnMarket:1.1}, {DaysOnMarket:-1},
  ]) assert.throws(()=>csvOf([{...active,...patch}]));
  assert.throws(()=>csvOf([{...closed,CloseDate:'2024-05-01'}]));
  assert.throws(()=>csvOf([{...closed,CloseDate:'2024-06-01'}]));
  assert.throws(()=>csvOf([active],{asOf:'3000-01-01'}));
  assert.throws(()=>csvOf([active],{}));
  assert.equal(rowsOf([{...active,ListPrice:'999999999999.99'}])[1][5],'999999999999.99');
  assert.equal(rowsOf([{...active,ListPrice:null,DaysOnMarket:null}])[1][5],'');
});

test('batches respect row and UTF-8 byte caps and reject duplicates across batches',()=>{
  const rows=Array.from({length:1001},(_,i)=>({...active,ListingKey:'X'.repeat(90)+i,City:'山'.repeat(90),StateOrProvince:'WA'}));
  const short=prepare(rows,opts);
  assert.equal(short.batches.length,2);
  assert.equal(parseCsv(short.batches[0]).length,1001);
  const wide=prepare(rows,{...opts,area:'city'});
  assert.ok(parseCsv(wide.batches[0]).length<1001);
  assert.equal(wide.batches.reduce((n,csv)=>n+parseCsv(csv).length-1,0),1001);
  for(const csv of wide.batches) assert.ok(Buffer.byteLength(csv)<=400000);
  assert.throws(()=>prepare([...rows,rows[0]],opts));
});

test('CLI dry run, exclusive private outputs, no secrets, no partial batches for invalid data',t=>{
  const dir=mkdtempSync(join(tmpdir(),'reso-local-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'source.json');
  const out=join(dir,'new-batches');
  const run=(...args)=>spawnSync(process.execPath,['scripts/reso-property.mjs','--input',file,'--as-of',opts.asOf,...args],{encoding:'utf8'});
  writeFileSync(file,JSON.stringify([active,closed]));
  const check=run('--check');
  assert.equal(check.status,0,check.stderr);
  assert.doesNotMatch(check.stdout,/PRIVATE|MLS_00123|02108/);
  assert.equal(existsSync(out),false);
  const write=run('--out',out);
  assert.equal(write.status,0,write.stderr);
  const target=join(out,'realty-2024-05-31-001.csv');
  assert.equal(readFileSync(target,'utf8'),csvOf([active,closed]));
  if(process.platform!=='win32') assert.equal(statSync(target).mode & 0o077,0);
  assert.notEqual(run('--out',out).status,0);
  writeFileSync(file,'{"ListingKey":"PRIVATE"\n');
  const bad=run('--out',out+'2');
  assert.notEqual(bad.status,0);
  assert.doesNotMatch(bad.stderr,/PRIVATE/);
  assert.equal(existsSync(out+'2'),false);
});


test('rejects withdrawn permissions, leases, mixed origins and unsafe numeric conversion',()=>{
  for(const patch of [{MlgCanView:false},{'@removed':{}},{PropertyType:'Residential Lease'},{StandardStatus:'Delete'}]) {
    assert.throws(()=>csvOf([{...active,...patch},closed]));
  }
  assert.throws(()=>csvOf([{...active,OriginatingSystemName:'A'},{...closed,OriginatingSystemName:'B'}]));
  assert.throws(()=>csvOf([{...active,OriginatingSystemKey:'AAA'},{...closed,OriginatingSystemKey:'BBB'}]));
  const sample = JSON.stringify(active).replace('"309000.50"','999999999999.991');
  assert.throws(()=>csvOf(readProperty(sample)));
  assert.equal(rowsOf(readProperty(sample.replace('999999999999.991','1234.5600')))[1][5],'1234.56');
});

test('one prepared export cannot exceed the project area limit',()=>{
  const records = Array.from({length:501},(_,i)=>({...active, ListingKey:'sample'+i, PostalCode:String(10001+i)}));
  assert.throws(()=>prepare(records,opts),/500 areas/);
});
