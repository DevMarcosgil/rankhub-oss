import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {file,scanNames} from '../src/pm/sanctions-files.js';

const sdn='\uFEFF123,"Díaz, Jo",individual,TEST,-0-,-0-,-0-,-0-,-0-,-0-,-0-,"example, only"\r\n'+
  '456,Example Company,"-0- ",TEST,-0-,-0-,-0-,-0-,-0-,-0-,-0-,-0-\r\n';
const alt='456,99,aka,"Jó Díaz",-0-\r\n456,100,f.k.a.,Earlier Company,-0-\r\n';
const bad={statusCode:400};

test('full SDN and ALT rows preserve original fingerprints and accented, reordered names',()=>{
  const evidence=scanNames('Jo Diaz',sdn,alt);
  assert.equal(evidence.primary,2);
  assert.equal(evidence.aliases,2);
  assert.deepEqual(evidence.hits.map(h=>[h.uid,h.via,h.match]),[['123','Primary','Same words'],['456','Alias','Same words']]);
  assert.equal(evidence.sdn,createHash('sha256').update(sdn).digest('hex'));
  assert.equal(evidence.alt,createHash('sha256').update(alt).digest('hex'));
  assert.equal(scanNames('Jo Diaz','123,"Díaz, Jo",individual,TEST\n456,Example,test,TEST').alt,null);
});

test('rejects swapped lists, truncated rows and missing values instead of reporting zero matches',()=>{
  for(const input of [alt,'123,99,aka,Jo Diaz','123,Example,company,TEST,extra','123,Example,company,  ',
    '123,-0-,individual,TEST','123,---,individual,TEST','123,Example,individual,-0-',
    '123,Example,individual,TEST\n123,Other,individual,TEST','123,"unclosed,individual,TEST']){
    assert.throws(()=>scanNames('Jo Diaz',input),bad,input);
  }
  assert.throws(()=>scanNames('Jo Diaz',sdn+'789,Other,company,TEST'),bad);
  assert.throws(()=>scanNames('Jo Diaz',sdn.replace('Example Company','\uFFFD')),bad);
  assert.throws(()=>scanNames('Jo Diaz','1,Jo Diaz,individual,TEST\r'.repeat(120001)),/120,000 rows/);
});

test('rejects mismatched, malformed or repeated alias records even after earlier valid hits',()=>{
  for(const row of ['999,101,aka,Unknown,extra','456,99,aka,Conflicting alias,extra','456,101,aka,-0-,extra',
    '456,101,aka,!!,extra','456,101,123,Name,extra','456,101,aka,Missing last field','456,101,aka,Unquoted, comma,extra']){
    assert.throws(()=>scanNames('Jo Diaz',sdn,alt+row),bad,row);
  }
});

test('an unselected optional upload is different from a named empty file or repeated input',()=>{
  assert.equal(file(undefined),'');
  assert.equal(file({upload:true,filename:'',buffer:Buffer.alloc(0)}),'');
  assert.equal(file({upload:true,filename:'alt.csv',buffer:Buffer.from(alt)}),alt);
  assert.equal(file(sdn),sdn);
  assert.throws(()=>file({upload:true,filename:'ALT.csv',buffer:Buffer.alloc(0)}),bad);
  assert.throws(()=>file([alt,alt]),bad);
  assert.throws(()=>file({upload:true,filename:'ALT.csv'}),bad);
});

test('rejects placeholder subjects and reports excessive matches without returning partial evidence',()=>{
  for(const name of ['--','-0-','12345']) assert.throws(()=>scanNames(name,sdn),bad);
  const many=Array.from({length:501},(_,index)=>(index+1)+',Example,company,TEST').join('\n');
  assert.throws(()=>scanNames('Example',many),{statusCode:422});
});
