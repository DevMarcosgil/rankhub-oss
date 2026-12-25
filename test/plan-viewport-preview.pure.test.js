import test from 'node:test';
import assert from 'node:assert/strict';
import { previewTotals } from '../public/field-plan-viewport-preview.js';
const page = { crop_box:[110,120,210,200], scale:{ ft_per_pt:.125 } };
const regions = [
  { id:'a', bbox_pt:[10,10,40,45],ft_per_pt:.25 },
  { id:'b', bbox_pt:[55,10,85,45],ft_per_pt:.5 },
];
const mark = (id,x,y,attrs={}) => ({id,type:'length',vertices_pt:[[x,y],[x+10,y]],attrs});
test('distinct same-sheet factors, depth, excluded crossing and unchanged counts', () => {
  const result = previewTotals(page,regions,[
    mark('a',20,25,{depth:{value:3,unit:'ft'}}),mark('b',65,25),mark('outside',52,60),
    { ...mark('cross',4,30),vertices_pt:[[4,30],[49,30]] },
    {id:'area',type:'area',vertices_pt:[[20,30],[30,30],[30,40],[20,40]],attrs:{depth:{value:2,unit:'ft'}}},
    {id:'count',type:'count',vertices_pt:[[20,20]],attrs:{}},
  ]);
  assert.deepEqual(result.blocked,['cross']);
  assert.deepEqual(result.totals.get('a'), {feet:2.5,sqft:6.25,wall_sqft:7.5,cuft:12.5,marks:2});
  assert.deepEqual(result.totals.get('b'), {feet:5,sqft:0,wall_sqft:0,cuft:0,marks:1});
  assert.deepEqual(result.totals.get(null), {feet:1.25,sqft:0,wall_sqft:0,cuft:0,marks:1});
});
test('touching regions and upgrade cliffs return a failure without totals', () => {
  assert.deepEqual(previewTotals(page,[regions[0],{...regions[1],bbox_pt:[40,10,55,45]}],[]),{ok:false,reason:'overlapping-regions'});
  const long = { ...mark('many',20,20), vertices_pt:Array.from({length:500},()=>[20,20]) };
  assert.deepEqual(previewTotals(page,regions,[long]),{ok:false,reason:'work-limit'});
});
test('legacy imported PDF metadata never becomes an active scale', () => {
  const legacy = { ...page, pdf_viewports:[{id:'a',ft_per_pt:300}], scale:{ ...page.scale, viewport_id:'a' } };
  assert.equal(previewTotals(legacy,[],[mark('a',20,25)]).totals.get(null).feet, 1.25);
});
