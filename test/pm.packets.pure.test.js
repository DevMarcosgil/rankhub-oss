import {test} from 'node:test';
import assert from 'node:assert/strict';
import {folderParts,packetOptions,packetTree,packetPattern} from '../src/pm/packets-options.js';

test('legacy owner packets retain precisely their original document hashes and detail level',()=>{
  const row={documents_json:'["abc"]',with_detail:0};
  assert.deepEqual(packetOptions(row),{documents:['abc'],folders:[],payments:false,contributions:false});
  assert.deepEqual(packetOptions({...row,with_detail:1}),{documents:['abc'],folders:[],payments:true,contributions:true});
});
test('same names on different properties never merge folders or share visible items',()=>{
  const item={property:'Duplex',propertyKey:7,start:'2026-01-01',section:'monthly',folder:'Monthly statements',
    folders:folderParts(' Operations / First Quarter ')};
  const tree=packetTree([item,{...item,propertyKey:8}]);
  assert.equal(tree.size,2);
  for(const node of tree.values()) assert.equal(node.children.get('Operations').children.get('First Quarter').items.length,1);
  for(const invalid of ['a / b / c','../records','a\\b','x\ny',['a']]) assert.throws(()=>folderParts(invalid),{statusCode:400});
});
test('next-month defaults preserve timing and selected sections without inheriting any file access',()=>{
  const prior={section_name:'monthly',documents_json:JSON.stringify({version:2,documents:['secret'],folders:['Reports'],
    payments:false,contributions:true}),period_end:'2026-01-31',release_on:'2026-02-04',expires_on:'2026-02-14'};
  const settings=packetPattern(prior,{end:'2026-02-28'},'2026-03-01');
  assert.deepEqual(settings,{section:'monthly',folder:'Reports',payments:false,contributions:true,release:'2026-03-04',expiry:'2026-03-14'});
  const late=packetPattern(prior,{end:'2026-02-28'},'2026-03-20');
  assert.equal(late.release,'2026-03-20');
  assert.equal(late.expiry,'2026-03-30');
});
