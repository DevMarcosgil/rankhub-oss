import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fenceTakeoff, fenceCsv, fenceResultSchema, fencePlanSchema } from '../src/field/fence-model.js';
import { readFenceForm, readFenceFile } from '../public/fence-math.js';
import { parseCsv } from '../src/util/csv.js';

const prices = { panelCents:6500, postCents:1800, gateCents:13000, laborCents:225 };
const plan = { unit:'ft', panelWidth:8, wastePct:10, closed:false, prices,
  runs:[{ label:'Back', length:32, gateWidth:4, gateOffset:10 }, { length:14, joinPrevious:true }] };
const invalid = { statusCode:400 };

test('a gate breaks the run into separate cuts and a joined corner needs only one post', () => {
  const result = fenceTakeoff(plan);
  assert.deepEqual(result.runs[0], {
    label:'Back', length:32, gateWidth:4, gateOffset:10, joinPrevious:false,
    leftPanels:2, rightPanels:3, leftCut:2, rightCut:2, panels:5, gates:1, fenceLength:28, posts:7, sharedPosts:0, offcut:12,
  });
  assert.deepEqual(result.totals, { grossLength:46, fenceLength:42, gateLength:4,
    gates:1, sharedPosts:1, posts:9, panels:7, sparePanels:1, orderPanels:8, offcut:14 });
  assert.deepEqual(result.costs, { panelsCents:52000, postsCents:16200, gatesCents:13000,
    laborCents:10350, materialsCents:81200, totalCents:91550 });
  assert.deepEqual(fenceTakeoff(result.plan), result);
  assert.equal(plan.runs[1].label, undefined);
  assert.equal(fenceResultSchema.properties.plan, fencePlanSchema);
  assert.equal(fencePlanSchema.additionalProperties, false);
});

test('metric precision, edge gates, and labor rounded once per job', () => {
  const result = fenceTakeoff({ ...plan, unit:'m', panelWidth:0.1, wastePct:0,
    runs:[{length:0.4, gateWidth:0.1, gateOffset:0.3}, {length:0.1,gateWidth:0.1}] });
  assert.equal(result.totals.fenceLength,0.3);
  assert.equal(result.totals.orderPanels,3);
  assert.equal(result.totals.posts,7);
  assert.equal(result.totals.offcut,0);
  assert.equal(result.costs.laborCents,113);
  assert.equal(result.runs[1].panels,0);
  assert.equal(result.runs[1].posts,2);
  assert.equal(result.runs[0].leftCut,0);
  const split = fenceTakeoff({ unit:'m', panelWidth:1.8, runs:[{ length:4.875, gateOffset:1.125, gateWidth:1.75 }] });
  assert.equal(split.runs[0].leftCut,1.125);
  assert.equal(split.runs[0].rightCut,0.2);
  assert.equal(split.runs[0].offcut,2.275);
  const loop = fenceTakeoff({ unit:'ft', panelWidth:8, wastePct:0, closed:true,
    runs:[{length:16},{length:12,joinPrevious:true},{length:12,joinPrevious:true}] });
  assert.equal(loop.totals.posts,6);
  assert.equal(loop.totals.sharedPosts,3);
  assert.equal(loop.costs,null);
});

test('refuse impossible or disconnected loops, bad gates, extra fields and imprecise quantities', () => {
  for (const changes of [
    {unit:'yd'}, {panelWidth:'8'}, {panelWidth:0}, {wastePct:50.1}, {closed:'false'}, {closed:true},
    {closed:true,runs:[{length:10},{length:5,joinPrevious:true},{length:5,joinPrevious:true}]},
    {closed:true,runs:[{length:4},{length:5},{length:5,joinPrevious:true}]},
    {runs:[]}, {runs:Array(25).fill({length:1})}, {runs:new Array(2)}, {prices:null},
    {prices:{panelCents:1}}, {prices:{...prices,postCents:-1}}, {prices:{...prices,laborCents:10.5}},
    {prices:{...prices,gateCents:1000001}}, {project:2},
  ]) assert.throws(()=>fenceTakeoff({...plan,...changes}),invalid);
  for (const run of [
    {length:0},{length:0.0001},{length:Infinity},{length:NaN},{length:'8'},{length:10001},
    {joinPrevious:true},{gateOffset:1},{gateWidth:-1},{gateWidth:4,gateOffset:5},
    {label:'A\nB'},{label:'x'.repeat(49)},{supplier:'order'},
  ]) assert.throws(()=>fenceTakeoff({...plan,runs:[{length:8,...run}]}),invalid);
});

test('CSV exports protect spreadsheet cells and include purchase quantities and integer cents', () => {
  const result = fenceTakeoff({ ...plan, runs:[{ ...plan.runs[0], label:' =INJECT()' },plan.runs[1]] });
  const csv = parseCsv(fenceCsv(result));
  assert.ok(csv.flat().includes("'=INJECT()"));
  assert.ok(csv.flat().includes('91550'));
  assert.ok(csv.some(row=>row.includes('Panels including spares') && row.includes('8') && row.includes('52000')));
});

test('browser inputs match the API, reject partial pricing and validate local backups anew', () => {
  const raw = { count:'2', unit:'ft', panelWidth:'8', wastePct:'10', length_0:'32', label_0:'Back',
    gateOffset_0:'10', gateWidth_0:'4', length_1:'14', joinPrevious_1:'1',
    panel:'65', post:'18.00', gate:'130', labor:'2.25' };
  const parsed = readFenceForm(raw);
  assert.deepEqual(parsed, fenceTakeoff(plan));
  assert.deepEqual(readFenceFile(JSON.stringify(parsed.plan)),parsed);
  assert.throws(()=>readFenceFile(' '.repeat(33000)));
  assert.throws(()=>readFenceFile(JSON.stringify({...parsed.plan, totals:{posts:0}})));
  assert.throws(()=>readFenceFile('{"__proto__":{"length":1}}'));
  for(const bad of [{post:''},{panel:'0.001'},{labor:'1e3'},{length_0:''},{count:'1.5'},{count:'25'},{closed:'yes'},{joinPrevious_1:'false'}])
    assert.throws(()=>readFenceForm({...raw,...bad}));
});
