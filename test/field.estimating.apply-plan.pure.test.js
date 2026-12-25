import assert from 'node:assert/strict';
import { test } from 'node:test';
import { knownEstimateUnit, snapshotFromPriced } from '../src/field/item-picker.js';
import { findSketchApplyTarget, isPlanApply, planApplyQuantity, sketchApplyTargets, quantityFromArea } from '../src/field/estimate-mode.js';

const shape = (id, area_id, kind) => ({ id, type: 'area', appearance: { attrs: { area_id, kind } } });
const plan = (id, kind, markups) => ({ id, kind, data: { markups } });
const area = (id, kind, shape_id, quantities = {}, geometry = {}) => ({ id, kind, name: 'Same name', quantities, geometry: { shape_id, ...geometry } });
const seen = (tt) => tt.map(t => t.surface);

test('floor target IDs stay on their saved plan; unlinked, wrong kind, deleted and stale shape links never become targets', () => {
  const a = plan(1, 'floor', [shape('room-a', 11), shape('bad-shape', 12, 'room'), shape('unlinked', null, 'room'),
    shape('detached', 13, 'room'), shape('stairs', 14, 'stair'), shape('block', 15, 'block')]);
  const b = plan(2, 'floor', [shape('room-a', 21, 'room')]); // can even reuse a shape ID in a different plan
  const rows = [area(11, 'room', 'room-a', { Floor: 0, Ceiling: null, Squares: 3 }, { blocks: [{ area_sf: 0 }, { area_sf: null }] }),
    area(12, 'room', 'later-shape', { Floor: 22 }), area(14, 'stair', 'stairs', { Floor: 44 }),
    area(15, 'room', 'block', { Floor: 55 }), area(21, 'room', 'room-a', { Floor: 21 })];
  const targets = sketchApplyTargets(a, [a, b], rows);
  assert.deepEqual(seen(targets), ['Floor','Ceiling','block','block']);
  assert.deepEqual(targets.map(t => [t.area_id,t.unit,t.quantity]), [[11,'SF',0],[11,'SF',null],[11,'SF',0],[11,'SF',null]]);
  assert.deepEqual(sketchApplyTargets(b, [a,b], rows).map(t => t.area_id), [21]);
  const pick = { area_id:11,surface:'block',apply_shape_id:'room-a' };
  for (const block_index of [null,undefined,'',' ','00',-1,'1.5',[]]) assert.equal(findSketchApplyTarget(targets,{...pick,block_index}),null);
  assert.equal(findSketchApplyTarget(targets,{...pick,block_index:'0'}).quantity,0);
  assert.equal(findSketchApplyTarget(targets,{...pick,block_index:1}).quantity,null);
  assert.equal(findSketchApplyTarget(targets,{...pick,block_index:'0',apply_shape_id:'other'}),null);
  assert.equal(quantityFromArea(rows[0], 'block', '').quantity, 0); // legacy behavior intentionally unchanged
});
test('shared area is blocked across plans and duplicate active plan links are not counted twice', () => {
  const a=plan(1,'floor',[shape('same',11,'room'),shape('other',12,'room'),shape('dupe',12,'room')]);
  const b=plan(2,'floor',[shape('same',11,'room')]);
  assert.deepEqual(sketchApplyTargets(a,[a,b],[area(11,'room','same',{Floor:33}),area(12,'room','other',{Floor:33})]),[]);
});
test('roof honors stored sources and units; exterior omits whole-plan metrics; labels exist for offered canonical vocabulary', () => {
  const roofVocabulary = ['RoofFloor','Squares','Eaves','Rakes','Ridge','Hips','Valleys','StepFlash','Soffits','Fascia','Gutters'];
  const rv = Object.fromEntries(roofVocabulary.map(s => [s,3]));
  const r=plan(1,'roof',[shape('r1',11,'roof_face'),shape('r2',12,'roof_face'),shape('hole',13,'hole')]);
  const e=plan(2,'exterior',[shape('wall',21,'wall')]);
  const rows=[{...area(11,'roof','r1',rv,{sketch_totals:{area_sf:99}}),measure_id:3},
    area(12,'roof','r2',{RoofFloor:230,Squares:2.3},{quantities_from:'sketch'}),
    area(13,'roof','hole',{RoofFloor:1}),area(21,'exterior','wall',{Exterior:30,ExteriorSubs:25,Footprint:900,BuildingPerimeter:500})];
  const t=sketchApplyTargets(r,[r,e],rows);
  assert.deepEqual(seen(t.filter(x=>x.area_id===11)),roofVocabulary);
  assert.ok(t.every(x=>x.label && ['SF','SQ','LF'].includes(x.unit)));
  assert.deepEqual(t.filter(x=>x.surface==='Squares').map(x=>[x.quantity,x.unit,x.origin]),[[3,'SQ','Saved linked roof measurement'],[2.3,'SQ','Saved area quantity']]);
  assert.deepEqual(seen(sketchApplyTargets(e,[r,e],rows)),['Exterior','ExteriorSubs']);
});
test('stored quantity requires matching item unit; blank, 0 and missing are distinct; legacy without new keys remains legacy', () => {
  const saved={apply_quantity_mode:'saved'}, typed={apply_quantity_mode:'typed'}, target={quantity:0,unit:'SF'};
  assert.equal(planApplyQuantity(saved,target,'SF'),0);
  assert.match(planApplyQuantity(saved,target,'EA').error,/item unit/);
  assert.match(planApplyQuantity(saved,{...target,quantity:null},'SF').error,/item unit/);
  assert.equal(planApplyQuantity({...typed,quantity:'0'},target,'EA'),0);
  assert.equal(planApplyQuantity({apply_quantity_mode:'blank',quantity:'97'},target,'EA'),null);
  for(const quantity of ['',null,'blank',undefined,-1,'bad']) assert.match(planApplyQuantity({...typed,quantity},target,'EA').error,/number|enter a quantity/i);
  assert.equal(isPlanApply({quantity:0,area_id:1}),false);
  assert.equal(isPlanApply({apply_plan_revision:'',area_id:1}),true);
});

test('unknown bundle purchase unit does not become an automatically eligible EA quantity', () => {
  const bundle = { unit:'bundle', estimate_unit:'' };
  assert.equal(snapshotFromPriced(bundle).unit,'EA'); // preserve existing legacy line fallback
  assert.equal(knownEstimateUnit(bundle),null);
  assert.equal(knownEstimateUnit({unit:'each'}),'EA');
  assert.equal(knownEstimateUnit({...bundle,estimate_unit:'SF'}),'SF');
  assert.match(planApplyQuantity({apply_quantity_mode:'saved'},{quantity:4,unit:'EA'},knownEstimateUnit(bundle)).error,/item unit/);
});
