import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRuns, summarizeSignals } from '../src/ros/territory-signals.js';

const lat = 38.041555;
const lon = -84.5037;
const result = (title, rank, domain = null, cid = null) => ({title,rank,domain,cid});
const cell = (position, results, extras = {}) => ({lat,lon,position,results,...extras});
const run = (run_at, cells, extras = {}) => ({
  id:1, keyword:'Pipe repair', project_id:7, run_at, grid:{cells}, ...extras,
});
const mine = result('Our shop',1,'our.example','001');
const rival = result('Creek',2,'www.creek.example','002');
const lead = result('Creek',1,'creek.example','002');
const second = result('Brook',2,'brook.example','003');

test('saved JSON and object grids keep one latest successful measurement per month, point and search', () => {
  const diagnostics = {};
  const runs = [
    run('2026-10-30', [cell(4,[lead])]), run('2026-11-03',[cell(null,[lead])]),
    run('2026-11-22 23:30:00',[cell(1,[mine,rival])],{keyword:'  PIPE   repair '}),
    run(new Date('2026-11-22T23:30:00Z'),[],{id:3,grid:JSON.stringify({cells:[cell(3,[lead,second,mineAt(3)])]})}),
    run('2026-11-30T23:30:00-03:00',[cell(1,[mine,rival])]),
    run('2026-11-26',[cell(null,[],{note:'no results (40102)'})]),
    run('2026-11-27',[cell(null,[],{note:'private failure detail'})]),
    run('2026-11-28',[cell(null,[],{error:'failure'})]),
  ];
  const saved = structuredClone(runs);
  const rows = normalizeRuns(runs,diagnostics);
  assert.deepEqual(runs,saved);
  assert.deepEqual(rows,normalizeRuns([...runs].reverse()));
  assert.deepEqual(rows.map(r=>[r.day,r.ours]),[['2026-12-01',1],['2026-11-22',3],['2026-10-30',4]]);
  assert.deepEqual(rows[0],{lat,lon,keyword:'Pipe repair',day:'2026-12-01',month:'2026-12',ours:1,
    rivals:[{name:'Creek',position:2,domain:'creek.example'}]});
  assert.equal(diagnostics.failed,2);
  assert.equal(diagnostics.empty,1);
  assert.equal(diagnostics.superseded,2);
  assert.doesNotMatch(JSON.stringify(rows),/private failure|Our shop|002/);
});

function mineAt(rank) { return {...mine,rank}; }

test('legacy top three, valid absence, repeated domains and per-measurement competitive pressure', () => {
  const rows = normalizeRuns([
    run('2026-11-05',[{lat,lon,position:8,top:[lead,second,{...lead,rank:3}]}]),
    run('2026-11-07',[cell(1,[mine,rival]),cell(null,[lead,second],{lat:lat+0.001})],{keyword:'Burst main'}),
  ]);
  assert.deepEqual(summarizeSignals(rows),{
    points:2, measurements:3, first:1, top3:1, keywords:2, latest:'2026-11-07', bestRival:'Creek',
    rivals:[
      {name:'Creek',first:2,top3:3,overlap:3,ahead:2,domain:'creek.example'},
      {name:'Brook',first:0,top3:2,overlap:2,ahead:2,domain:'brook.example'},
    ],
  });
});

test('do not combine branches with different Maps ids, shared names or shared domains', () => {
  const rows = normalizeRuns([run('2026-12-05', [
    cell(2,[lead,mineAt(2),result('Creek',3,'creek.example','099')]),
    cell(1,[mine,rival,result('Creek',3,'other.example')],{lon:lon+1}),
  ])]);
  const stats = summarizeSignals(rows);
  assert.equal(stats.rivals.length,3);
  assert.equal(stats.rivals[0].overlap,2);
  assert.equal(stats.rivals[1].overlap,1);
  assert.equal(stats.rivals[2].overlap,1);
  assert.equal(stats.top3,2);
  assert.ok(stats.rivals.every(row=>row.name !== 'Our shop'));
});

test('invalid timestamps, coordinates and failed cells never become observed misses', () => {
  const diagnostics = {};
  assert.deepEqual(normalizeRuns([
    run('2026-02-30',[cell(1,[mine])]), run('not a day',[cell(1,[mine])]),
    run('2026-12-10', [], {grid:'not JSON'}), run('2026-12-10',[],{grid:'{}'}),
    run('2026-12-10', [cell(1,[mine],{lat:null}),cell(1,[mine],{lon:'181'}),cell(1,[mine],{lat:[]}),
      cell(-1,[lead]),cell(null,[]),cell(null,[result('Invalid',21)]),null]),
  ],diagnostics),[]);
  assert.ok(diagnostics.invalid >= 8);
  assert.equal(diagnostics.empty,1);
  assert.deepEqual(summarizeSignals([]),{points:0,measurements:0,first:0,top3:0,bestRival:null,rivals:[],keywords:0,latest:null});
});

test('zero coordinates, deep results, historical keyword fallback and safe public fields', () => {
  const row = {grid:{keyword:' Water  heater ',runAt:'2026-11-01T02:00:00.000Z',cells:[
    cell(20,[result('East',8,'https://east.example/path?token=private'),result('West',11,'someone@host.example'),mineAt(20)], {lat:0,lon:0}),
  ]}};
  const [obs] = normalizeRuns([row]);
  assert.equal(obs.keyword,'Water heater');
  assert.equal(obs.lat,0);
  assert.equal(obs.lon,0);
  assert.equal(obs.rivals.length,2);
  assert.equal(obs.rivals[0].domain,'east.example');
  assert.equal(obs.rivals[1].domain,null);
  const summary = summarizeSignals([obs]);
  assert.equal(summary.first,0);
  assert.equal(summary.rivals[0].ahead,1);
  assert.doesNotMatch(JSON.stringify(obs),/token|someone@|Our shop/);
});

test('mixed projects fail closed, input limits take the newest data and report truncation', () => {
  assert.throws(()=>normalizeRuns([run('2026-11-01',[]),run('2026-11-01',[],{project_id:8})]),/project/i);
  const diagnostics = {};
  const rows = normalizeRuns(Array.from({length:502},(_,i)=>
    run('2026-12-01',[cell(1,[mine])],{id:i+1,keyword:'service '+i})),diagnostics);
  assert.equal(rows.length,500);
  assert.ok(rows.some(row=>row.keyword==='service 501'));
  assert.equal(diagnostics.truncated,2);
  assert.deepEqual(normalizeRuns(null),[]);
});

test('retains independent points when overlapping grids are rerun, preserving failed retry provenance', () => {
  const diagnostics = {};
  const rows = normalizeRuns([
    run('2026-11-01',[cell(1,[mine]),cell(3,[lead],{lat:38.05})]),
    run('2026-11-06',[cell(2,[lead],{lat:38.04155501}),cell(null,[],{lat:38.05,note:'timeout'})]),
    run('2026-12-03',[cell(null,[lead]),cell(1,[mine],{lat:38.05})]),
  ],diagnostics);
  assert.equal(diagnostics.failed,1);
  assert.equal(diagnostics.superseded,1);
  assert.equal(rows.length,4);
  assert.equal(summarizeSignals(rows).points,2);
  const november = rows.filter(row=>row.month==='2026-11');
  assert.equal(summarizeSignals(november).top3,2);
  assert.equal(summarizeSignals(november).latest,'2026-11-06');
  assert.equal(november.find(row=>row.lat===38.05).day,'2026-11-01');
});

test('each measurement counts a listing once, even with stray duplicate owner and rival positions', () => {
  const rows = normalizeRuns([run('2026-10-03',[cell(1,[mine,rival,mineAt(3),{...rival,rank:4}])])]);
  assert.equal(rows[0].rivals.length,1);
  assert.equal(rows[0].rivals[0].position,2);
  assert.equal(summarizeSignals(rows).rivals[0].ahead,0);
});

test('caps oversized saved grids and keeps the declared listing depth', () => {
  const diagnostics = {};
  const oversized = Array.from({length:50},(_,i)=>cell(1,[mine],{lat:lat+i/1000}));
  oversized[0].results = Array.from({length:21},(_,i)=>result('shop '+i,i+1));
  const rows = normalizeRuns([run('2026-08-04',oversized)],diagnostics);
  assert.equal(rows.length,49);
  assert.equal(diagnostics.truncated,2);
  assert.equal(rows[0].rivals.length,19);
});
