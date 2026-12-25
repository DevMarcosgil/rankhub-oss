// A single-month rehearsal from the current saved position. No look-ahead
// into the actual month, and no player names, evidence or orders in storage.
import { quote, step } from './market-engine.js';

const trials=31;
const sum=(rows,read)=>rows.reduce((n,row,i)=>n+Number(read(row,i)),0);
function range(rows,read){
  const values=rows.map(read).sort((a,b)=>a-b);
  return {low:values[0],median:values[Math.floor(values.length/2)],high:values.at(-1)};
}

function alternatives(state,entered){
  const p=state.players[0], draft=entered.order;
  const service=state.setup.vertical==='services';
  const months=state.setup.turns-state.month;
  const base={...draft,stock:0,vans:0,train:0,hire:0,ads:0,prospect:12,seo:0};
  const lean={...base,focus:'local',ads:Math.min(100,Math.floor(draft.ads/3)),seo:months>1?4:0,
    stock:Math.min(draft.stock,Math.max(0,Math.min(p.vans*10,p.staff*7)-p.stock))};

  // Expand distribution with the team we already have. Reserve current
  // overhead first. A new hire cannot fix missed work in the current turn.
  const baseline=quote(state,base);
  const expand={...base,focus:'coverage',prospect:20*Math.min(4,p.staff),seo:months>1?12:0};
  let budget=Math.max(0,baseline.cashAvailable-baseline.fixed);
  if(service){
    const laborSlots=Math.floor((baseline.hoursTotal-expand.prospect-expand.seo)/12);
    const kitsFor=vans=>Math.max(0,Math.min(vans*10,laborSlots)-p.stock);
    // A new van cannot unlock work without enough cash to equip it.
    if(p.vans*10<laborSlots&&budget>=2800+180+85*kitsFor(p.vans+1)){
      expand.vans=1;
      budget-=2800+180;
    }
    expand.stock=Math.min(Math.floor(budget/85),kitsFor(p.vans+expand.vans));
    budget-=expand.stock*85;
  }
  expand.ads=Math.min(budget,Math.max(550,Math.min(5000,draft.ads+250)));
  budget-=expand.ads;
  // Leave room for the hiring fee and a month of additional payroll.
  if(months>(service?1:3)&&p.last?.missed>0&&p.staff<100&&budget>=1200+3600&&
    (!service||p.vans+expand.vans>=p.staff))expand.hire=1;

  // Even an exact match to a preset has a distinct counterfactual.
  function different(plan){
    if(Object.keys(plan).every(k=>plan[k]===draft[k]))plan.prospect+=4;
    return quote(state,plan);
  }
  return [entered,different(lean),different(expand)];
}

function summarize(q,rows,control,vertical){
  const result={order:q.order,capacity:q.capacity,upfront:q.upfront,fixed:q.fixed,hours:q.hours,
    cash:range(rows,p=>p.cash),deficits:sum(rows,p=>p.cash<0),
    ahead:sum(rows,(p,i)=>p.last.profit>control[i].last.profit)};
  for(const k of ['profit','leads','bookings','missed'])result[k]=range(rows,p=>p.last[k]);
  if(vertical==='realty'){
    result.newFees=range(rows,p=>p.last.bookings*q.rate);
    result.pending=range(rows,p=>p.pendingCash);
  }else{
    result.subcontracted=range(rows,p=>p.last.subcontracted);
    result.stock=range(rows,p=>p.stock);
  }
  return result;
}

export function compare(state,order,proposal=null){
  const entered=quote(state,order);
  const options=alternatives(state,entered);
  // Only the owner sets the rival intensity, including for the optional pasted draft.
  if(proposal)options.push(quote(state,{...proposal,difficulty:entered.order.difficulty}));
  const {vertical,seed,turns}=state.setup;
  const month=state.month+1;
  const rows=options.map(()=>[]);
  for(let i=1;i<=trials;i++){
    // An odd stride visits distinct uint32 values even across wraparound.
    // Keep it separate from the engine's calendar stride to avoid sampling
    // the actual next 31 months. Every order faces the same set of shocks.
    const trialSeed=(seed+Math.imul(i,0x6a09e667))>>>0;
    const trial={...state,setup:{...state.setup,evidence:[],seed:trialSeed}};
    for(const [j,q] of options.entries())rows[j].push(step(trial,q.order).players[0]);
  }
  const ids=['entered','lean','expand','coach'],labels=['Your plan','Lean','Expansion','AI proposal'];
  const plans=options.map((q,i)=>({id:ids[i],label:labels[i],...summarize(q,rows[i],rows[0],vertical)}));
  return {month,turns,vertical,trials,plans,incoming:entered.incoming,settlementMonth:vertical==='realty'?month+2:month};
}
