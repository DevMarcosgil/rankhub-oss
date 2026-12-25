import {test} from 'node:test';
import assert from 'node:assert/strict';
import { operationsRead, operationsDashboard } from '../src/api/learn-operations.js';

const header={projectId:17,vertical:'services',asOf:'2026-12-12'};
const project=(views,vertical='services')=>operationsDashboard({...header,vertical},views);
const secret='do not reveal';
test('invalid requests fail before any database lookup',async()=>{
  for(const query of [{vertical:'constructor'},{vertical:['services']},{project:2},{include:'names'},null,[]]) {
    assert.deepEqual(await operationsRead({},query),{error:'invalid_operations_query'});
  }
  assert.equal(await operationsRead({role:'member'},{}),null);
});

test('permission gaps, browser-only views, empty records and recorded zero stay distinct',()=>{
  const result=project({fleet:null,licenses:{total:0,attention:0,soon:0,undated:0,research:0},
    campaigns:{current:{total:1,active:1,paused:0,overLimit:0,overdue:0,unmeasured:0},
      period:{rounds:1,inquiries:0,qualified:0,wins:0},lifetime:{closePct:null}}});
  assert.equal(result.sections.stock.status,'unavailable');
  assert.equal(result.sections.stock.href,null);
  assert.equal(result.sections.fleet.status,'review');
  assert.equal(result.sections.fleet.href,'/ros/grow/fleet?project=17');
  assert.equal(result.sections.fleet.metrics,null);
  assert.equal(result.sections.licenses.status,'empty');
  assert.equal(result.sections.campaigns.status,'ready');
  assert.equal(result.sections.campaigns.metrics.wins,0);
  assert.equal(result.sections.campaigns.metrics.closePct,null);
  assert.equal(result.sections.campaigns.href,'/ros/grow/campaigns?project=17&vertical=services');
});

test('projections only expose numeric signals and fixed decisions even with hostile source values',()=>{
  const result=project({
    launch:{brief:{name:secret},approved:false,siteId:777999,checks:[{done:true,label:secret}],
      market:{action:secret,researched:1,total:1,withVolume:0}},
    licenses:{total:2,attention:1,soon:0,research:0,undated:0,notes:secret},
    strategy:{season:1,earned:[secret],active:[{objective:secret,overdue:true}],closed:[],available:[secret],victories:[]},
    board:{register:{items:[{lead:secret,pending:true,reviewDue:true}],readiness:{verified:0},overdue:1,soon:0},
      report:{sales:{current:{invoices:1,excluded:0,leading:[{name:secret,share:45}],ownerShare:100}},
        receivables:{open:'500',overdue:'150'}}},
    training:{workers:2,ready:secret,expired:1,roles:[secret]},
    stock:{items:3,shortages:1,openOrders:0,lateOrders:0,suggestions:1,incomingCostCents:'777999'},
    fleet:{[secret]:{name:secret,status:'blocked',hasPlan:false}},
    hiring:{live:{project:secret,active:2,signed:3,observedWeeks:0,latestAverage:null},plan:null},
  },'realty');
  assert.doesNotMatch(JSON.stringify(result),/do not reveal|777999/);
  assert.equal(result.sections.training.metrics.ready,null);
  assert.equal(result.sections.hiring.metrics.pressureMonths,null);
  assert.equal(result.sections.board.metrics.overduePct,30);
  assert.equal(result.sections.strategy.metrics.overdue,1);
  assert.equal(result.sections.fleet.metrics.blocked,1);
  assert.equal(result.sections.training.href,'/ros/grow/hiring?project=17#training');
  assert.ok(result.decisions.some(d=>d.section==='licenses'&&d.priority===1));
  assert.ok(result.decisions.every((d,i,a)=>d.href===result.sections[d.section].href&&d.action&&d.reason&&(!i||a[i-1].priority<=d.priority)));
  for(const section of Object.values(result.sections)) {
    assert.ok(Object.values(section.metrics||{}).every(n=>n===null||Number.isFinite(n)));
  }
  assert.deepEqual(JSON.parse(JSON.stringify(result)),result);
});

test('journey and scorecard distinguish phase progress from operational and transfer risks',()=>{
  const result=project({journey:{current:'hire',stages:[{key:'solo',done:5,total:5},{key:'hire',done:2,total:5}],
    procedures:[{title:secret}],urgent:[{note:secret}],evidence:{jobs:3,completeFiles:1},
    transition:{total:2,covered:1,readiness:[{},{}],verified:1,outstanding:2,actions:[{overdue:true}]}},
    scorecard:{summary:{configured:1,hits:0,misses:1,missing:0,unset:11,overdue:0},
      metrics:[{key:'margin',cells:[{actual:1450,manual:{note:secret}}]},{key:'won',cells:[{actual:0}]}]}});
  assert.equal(result.sections.journey.metrics.stage,2);
  assert.equal(result.sections.journey.metrics.completeFiles,1);
  assert.equal(result.sections.scorecard.metrics.marginPct,14.5);
  assert.equal(result.sections.scorecard.metrics.dealsWon,0);
  assert.equal(result.sections.scorecard.metrics.closePct,null);
  assert.doesNotMatch(JSON.stringify(result),/do not reveal/);
});

test('recorded comparisons stay distinct from missing map and staffing evidence',()=>{
  const result=project({
    territories:{samples:4,topThreePct:50,firstPct:25,closeToFirst:0,territories:{saved:2,contested:1,unknown:1,leading:0},
      movement:{matched:3,gained:0,lost:1},coverage:{truncated:true,omissions:2}},
    hiring:{live:{active:2,signed:3,observedWeeks:8,latestAverage:0},plan:{choice:secret,history:[secret],
      forecast:{inputs:{role_name:secret},pressure:[secret],staffing:{jobsToCover:8,monthsCovered:[secret]},caution:[secret]}}},
    scorecard:{summary:{configured:0,hits:0,misses:0,missing:0,unset:12,overdue:0},metrics:[{key:'hours',cells:[{actual:250}]}]},
  });
  assert.equal(result.sections.territories.metrics.limited,1);
  assert.equal(result.sections.territories.metrics.gained,0);
  assert.equal(result.sections.hiring.metrics.jobsToCover,8);
  assert.equal(result.sections.hiring.metrics.pressureMonths,1);
  assert.equal(result.sections.hiring.metrics.latestOvertimeMinutes,0);
  assert.equal(result.sections.hiring.metrics.priorOvertimeMinutes,null);
  assert.equal(result.sections.scorecard.status,'ready');
  assert.equal(result.sections.scorecard.metrics.hours,2.5);
  assert.ok(result.decisions.some(d=>d.section==='territories'));
  assert.doesNotMatch(JSON.stringify(result),/do not reveal/);
});
