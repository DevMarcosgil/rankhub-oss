import assert from 'node:assert/strict';
import { test } from 'node:test';
import { engineDiversification, trafficLossScenario } from '../src/seo/aiseo-visibility-scenario.js';

const now = '2026-11-30T12:00:00Z';
const expectedEngines = ['chatgpt','google-ai','perplexity'];
const settings = { now,expectedEngines };
const row = (engine,ratePct,extra={}) => ({ engine,ratePct,sampleSize:12,source:'Saved prompt runs',asOf:'2026-11-30',metric:'mention-rate',cohort:'panel-nov',...extra });

test('uses equal-weighted comparable engine rates, not volume of sampled answers',()=>{
  const r=engineDiversification([row('chatgpt',90,{sampleSize:100}),row('google-ai',10),row('perplexity',0)],settings);
  assert.equal(r.status,'scored');
  assert.equal(r.score,27);
  assert.deepEqual(r.dominant,{engine:'chatgpt',sharePct:90,flagged:true});
  assert.equal(r.rows[2].status,'measured');
  assert.equal(r.rows[2].contributionPct,0);
  assert.ok(r.actions.some(x=>x.id==='reduce-dependence'));
  assert.equal(engineDiversification(expectedEngines.map(e=>row(e,70)),settings).score,100);
});

test('exposes missing, stale, thin and zero results without fabricating a whole-panel score',()=>{
  const r=engineDiversification([row('chatgpt',0),row('google-ai',30,{asOf:'2026-09-01'})],settings);
  assert.equal(r.status,'insufficient'); assert.equal(r.score,null);
  assert.deepEqual(r.rows.map(x=>[x.status,x.ratePct]),[['measured',0],['stale',30],['missing',null]]);
  assert.equal(engineDiversification([row('chatgpt',30,{sampleSize:1})],settings).rows[0].status,'thin');
  assert.equal(engineDiversification([row('chatgpt',30,{asOf:'2026-12-01'})],settings).rows[0].status,'future');
  assert.equal(engineDiversification([row('chatgpt',30),row('chatgpt',40)],settings).rows[0].status,'duplicate');
  assert.equal(engineDiversification(expectedEngines.map(e=>row(e,0)),settings).status,'no_visibility');
  assert.equal(engineDiversification(expectedEngines.map(e=>row(e,0)),settings).score,null);
});

test('does not blend differing cohorts or metrics; explicit expected comparison set is required',()=>{
  const rows=[row('chatgpt',40),row('google-ai',90),row('perplexity',60,{metric:'citations'})];
  const r=engineDiversification(rows,settings);
  assert.equal(r.status,'incomparable'); assert.equal(r.score,null);
  assert.ok(r.actions.some(x=>x.id==='align-evidence'));
  assert.equal(engineDiversification([row('chatgpt',40),row('google-ai',40)],{now}).score,null);
});

test('80% what-if affects only the designated cohort and computes leads from its actual conversion input',()=>{
  const r=trafficLossScenario({affectedVisits:1000,unaffectedVisits:300,affectedLeads:60,unaffectedLeads:20,source:'First-party Analytics',period:'2026 Q3'});
  assert.equal(r.lossPct,80); assert.equal(r.lostVisits,800);
  assert.equal(r.affectedLeadRatePct,6);
  assert.equal(r.totalBaselineVisits,1300); assert.equal(r.projectedTotalVisits,500);
  assert.equal(r.totalBaselineLeads,80); assert.equal(r.lostLeads,48); assert.equal(r.projectedTotalLeads,32);
  assert.ok(r.actions.some(x=>x.id==='protect-funnel'));
});

test('missing conversions and unaffected counts remain unknown, while known zero remains zero',()=>{
  const r=trafficLossScenario({affectedVisits:'100',unit:'clicks'});
  assert.equal(r.lostVisits,80); assert.equal(r.lostLeads,null);
  assert.equal(r.projectedTotalVisits,null); assert.equal(r.projectedTotalLeads,null);
  assert.ok(r.actions.some(x=>x.id==='match-conversions'));
  assert.equal(trafficLossScenario({affectedVisits:0,affectedLeads:0,unaffectedVisits:20}).lostVisits,0);
  assert.equal(trafficLossScenario({affectedVisits:0,affectedLeads:0}).lostLeads,0);
  assert.equal(trafficLossScenario({affectedVisits:20,affectedLeads:0},{lossPct:0}).lostVisits,0);
  assert.equal(trafficLossScenario({affectedVisits:''}).status,'missing_baseline');
});

test('rejects impossible conversions, bad quantities and out-of-range scenario inputs',()=>{
  assert.equal(trafficLossScenario({affectedVisits:1,affectedLeads:2}).status,'invalid');
  assert.equal(trafficLossScenario({affectedVisits:-1}).status,'invalid');
  assert.equal(trafficLossScenario({affectedVisits:42,unit:'impressions'}).lostVisits,null);
  assert.equal(trafficLossScenario({affectedVisits:42},{lossPct:101}).lostVisits,null);
  assert.equal(trafficLossScenario({affectedVisits:42},{lossPct:''}).status,'invalid');
  assert.equal(trafficLossScenario({affectedVisits:42},{lossPct:100}).remainingAffectedVisits,0);
});
