// One month of simulated targeting decisions. Compare the entire company
// after retargeting, so a shift of existing work between areas is not growth.
import {quote,step} from './market-engine.js';

const trials=15;
const sum=(xs,read)=>xs.reduce((n,x)=>n+read(x),0);
function range(xs,read){
  const ordered=xs.map(read).sort((a,b)=>a-b);
  return {low:ordered[0],median:ordered[7],high:ordered[14]};
}
const needed=sales=>Math.max(0,Math.max(...sales.slice(1))+1-sales[0]);
function position({sales}){
  const rivalSales=Math.max(...sales.slice(1));
  const first=sales.indexOf(rivalSales,1);
  const rival=rivalSales>0 && first===sales.lastIndexOf(rivalSales)?first:null;
  return {rival,rivalSales,ourSales:sales[0],needed:needed(sales),defending:sales[0]>rivalSales};
}

function observe(state,area,rate,realty,withinCampaign,prior){
  const player=state.players[0],local=state.areas[area],last=player.last;
  const newFees=realty?last.bookings*rate:0;
  return {
    leads:local.visitors[0],bookings:local.booked[0],sales:local.sales[0]-prior,
    gap:needed(local.sales),missed:last.missed,profit:last.profit,cash:player.cash,newFees,
    // The fee comparison is a proxy for pipeline value, never cash received.
    value:last.profit+(withinCampaign?newFees:0),
    held:state.areas.filter(a=>needed(a.sales)===0).length,
  };
}

function summarize(area,opening,samples,baseline,realty){
  const row={area,...position(opening),
    ahead:samples.filter((s,i)=>s.value>baseline[i].value).length,
    outright:samples.filter(s=>s.gap===0).length,
    deficits:samples.filter(s=>s.cash<0).length,
    newFees:realty?range(samples,s=>s.newFees):null};
  for(const key of ['leads','bookings','sales','gap','missed','profit','cash'])
    row[key]=range(samples,s=>s[key]);
  return row;
}

// No rounded percentages or area order as tie breakers. A leading district
// counts only when our completed sales exceed every rival's cumulative total.
function rank(rows,samples,goal,focus){
  if(rows.length===1)return {recommended:0,tied:[],rationale:'Only one district is in play. There is no alternative target to compare.'};
  if(focus==='coverage')return {recommended:null,tied:rows.map(r=>r.area),
    rationale:'Coverage spreads effort evenly. Changing the target alone leaves every result unchanged.'};
  const safety={score:r=>-r.deficits,reason:'the fewest cash shortfalls'};
  const reserve={score:r=>r.cash.low,reason:'the strongest worst-case cash balance'};
  const value={score:r=>sum(samples[r.area],s=>s.value),reason:'the highest average comparison value'};
  const reach={score:r=>sum(samples[r.area],s=>s.held),reason:'the most districts led outright on average across the board'};
  const criteria=goal==='reach'?[safety,reach,value]:goal==='resilience'?[safety,reserve,value,reach]:[safety,value,reach];
  let candidates=rows;
  for(const {score,reason} of criteria){
    const best=Math.max(...candidates.map(score));
    candidates=candidates.filter(r=>score(r)===best);
    if(candidates.length===1){
      const pick=candidates[0];
      return {recommended:pick.area,tied:[],
        rationale:'This target ranks first with '+reason+'.'+(pick.deficits?
          ' Cash still falls below zero in '+pick.deficits+' of '+trials+' cases. Review spending before playing.':'')};
    }
  }
  return {recommended:null,tied:candidates.map(r=>r.area),
    rationale:'These targets share the best rank. Check local capacity and demand before committing to one.'};
}

function explanation(realty,withinCampaign,goal){
  const order=goal==='reach'?'districts led, then value':goal==='resilience'?
    'the minimum cash balance, then value, then districts led':'value, then districts led';
  const basis=!realty?'Value is monthly operating profit. Booked jobs finish this month.':
    withinCampaign?'Value adds new fees due in two months to monthly profit for comparison only. New files do not count as sales or cash yet.':
      'Value is monthly profit. New fees settle after the campaign and are excluded. Only earlier files can close now.';
  return 'Each target faces the same 15 alternate months. Ahead counts cases in which company-wide value beats your draft under the same conditions. '+
    basis+' Rank favors fewer cash deficits, then '+order+'. District leads count completed sales across the whole board.';
}

export function territoryOutlook(state,order){
  // Validate before trying any other area. Preserve the exact entered plan,
  // including its difficulty, changing only where the effort goes.
  const {order:draft,rate}=quote(state,order);
  const {vertical,turns,goal,seed}=state.setup;
  const realty=vertical==='realty',month=state.month+1;
  const settlementMonth=realty?month+2:null;
  const withinCampaign=!realty||settlementMonth<=turns;
  const samples=state.areas.map(()=>[]);
  for(let i=1;i<=trials;i++){
    // Odd stride keeps all unsigned trial seeds distinct, even at rollover.
    const alternate=(seed+Math.imul(i,0x3c6ef373))>>>0;
    const trial={...state,setup:{...state.setup,evidence:[],seed:alternate}};
    for(const [area,opening] of state.areas.entries()){
      const next=step(trial,{...draft,area});
      samples[area].push(observe(next,area,rate,realty,withinCampaign,opening.sales[0]));
    }
  }
  const rows=state.areas.map((a,i)=>summarize(i,a,samples[i],samples[draft.area],realty));
  return {vertical,month,trials,entered:draft.area,focus:draft.focus,settlementMonth,withinCampaign,rows,
    ...rank(rows,samples,goal,draft.focus),method:explanation(realty,withinCampaign,goal)};
}
