import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCompetition, mapEvidence } from '../src/seo/report-competition.js';

const project = {domain:'mine.example',name:'Mine'};
const base = {keyword:'repair doors',device:'mobile',location_code:2840,run_date:'2026-11-05',position:5};
const rival = {domain:'rival.example',rank:2};

test('monthly growth respects calendar boundaries, gaps, zero baselines and missing estimates', () => {
  const history = [['2027-01',100],['2026-12',0],['2026-11',10],['2026-10',null],['2026-08',200]]
    .map(([month,organic_etv]) => ({domain:rival.domain,month,organic_etv}));
  const {competitors} = buildCompetition({project,rows:[],history});
  assert.equal(competitors[0].etv_change,100);
  assert.equal(competitors[0].etv_change_pct,null);
  assert.equal(competitors[0].top10_count,null);
  assert.deepEqual(competitors[0].trend.map(t => t.etv_change_pct), [null,-100,null,null,null]);
});

test('saved monthly sitemap additions count discoveries, never the baseline or a private URL', () => {
  const history = [{domain:rival.domain,month:'2026-12',organic_etv:12}];
  const discoveries = [{domain:rival.domain,month:'2026-12',new_pages:3}, {domain:rival.domain,month:'2026-11',new_pages:0}];
  const {competitors} = buildCompetition({project,rows:[],history,discoveries});
  assert.deepEqual(competitors[0].discoveries,discoveries.map(({month,new_pages}) => ({month,new_pages})));
});

test('local leaders use the best result per domain and query, no fabricated movement or invalid results', () => {
  const rows = [
    {...base,loc_name:'East',top10:[rival,{...rival,rank:3},{domain:project.domain,rank:5}]},
    {...base,loc_name:'West',top10:[{domain:project.domain,rank:1},rival],position:1,previous:5},
    {...base,loc_name:'West',top10:'invalid',position:null,previous:1},
  ];
  const {territories,competitors,keywords} = buildCompetition({project,rows,history:[]});
  assert.equal(territories[0].leaders[0].score,9);
  assert.equal(territories[1].leaders[0].ours,true);
  assert.equal(territories[1].gaps.length,0);
  assert.equal(competitors.length,1);
  assert.equal(competitors[0].top10_count,2);
  assert.equal(keywords.improved,1);
  assert.equal(keywords.declined,0);
  assert.equal(keywords.with_results,2);
});

test('watchlist stays visible even when many unrelated domains rank', () => {
  const rows = Array.from({length:80},(_,i)=>({...base,top10:[{domain:'site'+i+'.example',rank:1}]}));
  const report = buildCompetition({project,rows,history:[{domain:rival.domain,month:null}]});
  assert.equal(report.competitor_total,81);
  assert.ok(report.competitors.length <= 25);
  assert.equal(report.competitors.at(-1).domain,rival.domain);
});

test('deduplicate saved map grids, skip broken cells and never report error cells as a loss', () => {
  const valid = {keyword:'repair',grid:{gridId:1,gridLabel:'West',cells:[{error:'failed',top:[]},{note:'service timeout',top:[]},{note:'no results (40102)',top:[],results:[]},{top:[{title:'Rival',rank:1}]},null]}};
  const maps = mapEvidence([{grid:'oops'},valid,valid],project);
  assert.equal(maps.length,1);
  assert.equal(maps[0].cells,1);
  assert.equal(maps[0].depth,'top3');
  assert.equal(maps[0].leaders[0].visibility,100);
  assert.equal(maps[0].ours,null);
});
