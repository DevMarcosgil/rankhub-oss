// Four policies, paired on the same synthetic market shocks. Like market-engine,
// this practice model uses whole USD and never posts to the books.
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {fail} from '../crm/store.js';
import {marketOverhead,marketSigningCost,quote,step} from './market-engine.js';

const trials=15;
const goals=['profit','reach','resilience'];
const strategies=[
  {id:'entered',label:'Your plan',description:service=>service?
    'Play the draft once. Keep outreach, search, price, focus and ad target. Restock without further hiring, vehicles or training.':
    'Play the draft once. Keep outreach, search, fee and focus. Reserve overhead and signing costs before ads. Skip further hiring and training.'},
  {id:'protect',label:'Protect cash',description:service=>service?
    'Use local outreach and existing staff. Replenish kits against demand and skip ads and new overhead.':
    'Use local outreach and existing agents. Skip ads and new overhead while waiting for closings.'},
  {id:'reputation',label:'Build reputation',description:()=>'Invest in search and training. Prioritize quality and referrals over immediate capacity.'},
  {id:'expand',label:'Expand capacity',description:service=>service?
    'Advertise across districts, equip the crew and hire when bookings exceed capacity.':
    'Advertise across districts. Hire against missed bookings while new agents still have time to close files.'},
];
const count=(rows,test)=>rows.filter(test).length;
function range(rows,read){
  const values=rows.map(read).sort((a,b)=>a-b);
  return {low:values[0],median:values[Math.floor(values.length/2)],high:values.at(-1)};
}

export function forecastOptions(state,settings){
  if(!settings||typeof settings!=='object'||Array.isArray(settings)||
    Object.keys(settings).some(k=>!['months','reserve','goal'].includes(k)))fail(400,'Choose months, reserve and goal.');
  const {months:requestedMonths=3,reserve=0,goal=state.setup.goal}=settings;
  if(![3,6,12].includes(requestedMonths))fail(400,'Choose a forecast of 3, 6 or 12 months.');
  if(!Number.isSafeInteger(reserve)||reserve<0||reserve>1000000)fail(400,'Choose a whole-dollar reserve from 0 to 1,000,000.');
  if(!goals.includes(goal))fail(400,'Choose profit, reach or resilience.');
  const months=Math.min(requestedMonths,state.setup.turns-state.month);
  return {months,requestedMonths,reserve,goal};
}

// Plan from information already known at the start of this simulated month.
// Quote credits only fees clearing now. Protect the reserve and overhead
// before spending, including the maximum direct signing cost in realty.
// Existing commitments can still cause a shortfall, which the outlook counts.
// Hiring follows this same entered-draft policy with no extra cash reserve.
export function planNextMonth(s,draft,id='entered',remaining=s.setup.turns-s.month,reserve=0){
  const p=s.players[0],service=s.setup.vertical==='services';
  const o={...draft,stock:0,vans:0,train:0,hire:0,ads:0};
  const team=Math.min(p.staff,4);
  let ads=0;
  if(id==='entered')ads=draft.ads;
  if(id==='protect')Object.assign(o,{focus:'local',prospect:12*team,seo:4});
  if(id==='reputation')Object.assign(o,{focus:'quality',prospect:8*team,seo:16*team});
  if(id==='expand'){
    Object.assign(o,{focus:'coverage',prospect:16*team,seo:8});
    // More inquiries are less useful while a queue is already going unserved.
    ads=(p.last?.missed?150:550)*team;
  }
  const q=quote(s,o);
  let budget=Math.max(0,q.cashAvailable-reserve-q.fixed-(service?0:q.capacity*marketSigningCost));
  let capped=false;
  if(id==='reputation'&&remaining>1&&p.skill<85){
    const target=Math.min(team,Math.ceil(p.staff/3));
    o.train=Math.min(target,Math.floor(budget/250));
    capped=o.train<target;
    budget-=o.train*250;
  }
  if(service){
    const slots=Math.floor((q.hours-o.train*16)/12);
    const requests=p.last?p.last.bookings+p.last.missed:slots;
    const workload=id==='protect'?Math.min(slots,requests+1):slots;
    const kitsFor=vans=>Math.max(0,Math.min(vans*10,workload)-p.stock);
    if(id==='expand'&&p.vans*10<Math.min(slots,requests)&&p.vans<100){
      // Buy a van only when the team can equip it and pay its overhead now.
      const cost=2800+marketOverhead(p.staff,p.vans+1)-q.fixed;
      if(budget>=cost+kitsFor(p.vans+1)*85){
        o.vans=1;
        budget-=cost;
      }else capped=true;
    }
    const kits=kitsFor(p.vans+o.vans);
    o.stock=Math.min(kits,Math.floor(budget/85));
    budget-=o.stock*85;
    if(o.stock<kits)capped=true;
  }
  // A hire starts next month. New listings then need two months to settle.
  if(id==='expand'&&remaining>(service?1:3)&&p.staff<100&&p.last?.missed>0&&
    (!service||p.vans+o.vans>=p.staff)){
    const payroll=marketOverhead(p.staff+1,0)-marketOverhead(p.staff,0);
    if(budget>=1200+payroll){
      o.hire=1;
      budget-=1200+payroll;
    }else capped=true;
  }
  o.ads=Math.min(ads,budget);
  return {order:o,capped:capped||o.ads<ads};
}

function simulate(opening,draft,id,first,{months,reserve}){
  let state=opening;
  const rows=[];
  for(let i=0;i<months;i++){
    const plan=i===0?first:planNextMonth(state,draft,id,months-i,reserve);
    state=step(state,plan.order);
    const p=state.players[0];
    const territories=count(state.areas,a=>a.sales[0]>Math.max(...a.sales.slice(1)));
    rows.push({cash:p.cash,staff:p.staff,sales:p.last.sales,profit:p.last.profit,
      cumulative:p.profit-opening.players[0].profit,territories,capped:plan.capped});
  }
  const p=state.players[0];
  return {rows,profit:rows.at(-1).cumulative,cash:p.cash,sales:p.sales-opening.players[0].sales,
    pending:p.pendingCash,staff:p.staff,reputation:p.reputation,territories:rows.at(-1).territories,
    lowestCash:Math.min(...rows.map(r=>r.cash)),capped:rows.some(r=>r.capped),
    met:state.goals.filter(g=>g.met).map(g=>g.id)};
}

function summarize(state,strategy,first,paths,baseline,{months,reserve,goal}){
  const {order,upfront,fixed,capacity}=quote(state,first.order);
  const monthly=Array.from({length:months},(_,i)=>{
    const rows=paths.map(p=>p.rows[i]);
    const median=key=>range(rows,r=>r[key]).median;
    return {month:state.month+i+1,profit:median('profit'),cumulative:median('cumulative'),cash:median('cash'),
      sales:median('sales'),staff:median('staff'),territories:median('territories'),
      deficits:count(rows,r=>r.cash<0),belowReserve:count(rows,r=>r.cash<reserve)};
  });
  // Compare each run with its own control before sorting the differences.
  const outcome=Object.fromEntries(['profit','cash','sales','pending','staff','reputation','territories']
    .map(key=>[key,range(paths,p=>p[key])]));
  const hits=Object.fromEntries(goals.map(id=>[id,count(paths,p=>p.met.includes(id))]));
  const description=strategy.description(state.setup.vertical==='services');
  return {id:strategy.id,label:strategy.label,description,order,upfront,fixed,capacity,...outcome,monthly,
    profitDelta:range(paths,(p,i)=>p.profit-baseline[i].profit),
    salesDelta:range(paths,(p,i)=>p.sales-baseline[i].sales),
    ahead:count(paths,(p,i)=>p.profit>baseline[i].profit),goals:hits,goalHits:hits[goal],
    lowestCash:Math.min(...paths.map(p=>p.lowestCash)),deficits:count(paths,p=>p.lowestCash<0),
    belowReserve:count(paths,p=>p.lowestCash<reserve),cappedCases:count(paths,p=>p.capped)};
}

function recommend(plans,goal){
  const tieBreak=(a,b)=>{
    if(goal==='reach')return b.territories.median-a.territories.median;
    if(goal==='resilience')return b.reputation.median-a.reputation.median||b.cash.median-a.cash.median;
    return 0;
  };
  const [best]=[...plans].sort((a,b)=>a.deficits-b.deficits||a.belowReserve-b.belowReserve||
    (a.deficits?b.lowestCash-a.lowestCash:0)||b.goalHits-a.goalHits||tieBreak(a,b)||b.profit.median-a.profit.median);
  const metric=goal==='reach'?'territories led and profit':goal==='resilience'?'reputation, cash and profit':'profit';
  const risk=best.deficits?' Every strategy risks a cash deficit. Review overhead and payment timing before acting.':
    best.belowReserve?' The reserve is still at risk.':'';
  const rationale='Of '+trials+' runs, '+best.deficits+' went negative, '+best.belowReserve+' dipped below reserve and '+
    best.goalHits+' met the '+goal+' goal. Fewer deficits and reserve breaches rank first, '+
    (best.deficits?'then a smaller worst-case funding gap and goal hits. ':'then goal hits. ')+
    'Ties use median '+metric+'.'+risk;
  return {id:best.id,label:best.label,rationale};
}

export async function strategyOutlook(state,order,settings={}){
  const config=forecastOptions(state,settings);
  const {vertical,turns,seed}=state.setup;
  const draft=quote(state,order).order;
  const first=strategies.map(({id})=>id==='entered'?{order:draft,capped:false}:
    planNextMonth(state,draft,id,config.months,config.reserve));
  const paths=strategies.map(()=>[]);
  for(let i=1;i<=trials;i++){
    // A large rehearsal may require 720 monthly steps. Let other requests
    // proceed between matched scenarios without changing the random stream.
    if(i>1)await yieldTurn();
    // This stride is distinct from the live month, hiring and comparison draws.
    const trialSeed=(seed+Math.imul(i,0x3c6ef373))>>>0;
    const opening={...state,setup:{...state.setup,evidence:[],seed:trialSeed}};
    for(const [j,{id}] of strategies.entries())paths[j].push(simulate(opening,draft,id,first[j],config));
  }
  const plans=strategies.map((strategy,j)=>summarize(state,strategy,first[j],paths[j],paths[0],config));
  return {vertical,month:state.month+1,turns,...config,trials,plans,recommendation:recommend(plans,config.goal)};
}
