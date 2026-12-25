// Rehearse one extra hire on top of all commitments in the entered draft.
// Scenarios carry their own cash, team, inventory, reputation and obligations.
import {marketOverhead,marketSigningCost,quote,step} from './market-engine.js';
import {planNextMonth} from './market-strategy.js';

const trials=11;
const unavailable=reason=>({available:false,reason});
const count=(rows,test)=>rows.filter(test).length;
function range(rows,read){
  const values=rows.map(read).sort((a,b)=>a-b);
  return {low:values[0],median:values[Math.floor(values.length/2)],high:values.at(-1)};
}

function simulate(opening,draft,months){
  const rows=[];
  let state=opening;
  for(let i=0;i<months;i++){
    const {order,capped}=i===0?{order:draft,capped:false}:planNextMonth(state,draft);
    state=step(state,order);
    const p=state.players[0];
    rows.push({cash:p.cash,profit:p.last.profit,sales:p.last.sales,capped});
  }
  const p=state.players[0];
  // Each pending batch can contain several files. Fees can differ by cohort.
  const pendingFiles=p.pending.reduce((n,item)=>n+item.count,0);
  return {rows,pendingFiles,pending:p.pendingCash};
}

function pairedPath(state,order,hireOrder,months,trial){
  // A separate stride from the game calendar and the one-month comparison.
  // Each pair starts with identical history and follows the same shocks.
  const seed=(state.setup.seed+Math.imul(trial,0xbb67ae85))>>>0;
  const opening={...state,setup:{...state.setup,seed,evidence:[]}};
  const control=simulate(opening,order,months);
  const expanded=simulate(opening,hireOrder,months);
  const base=control.rows,hire=expanded.rows;
  let cumulative=0;
  let extraSales=0;
  const rows=hire.map((p,i)=>{
    const profit=p.profit-base[i].profit;
    const sales=p.sales-base[i].sales;
    cumulative+=profit;
    extraSales+=sales;
    return {profit,cumulative,sales,cash:p.cash};
  });
  // The contribution on each extra closing already includes its signing cost.
  // Only the change in unsettled files adds costs without offsetting receipts.
  const pendingCosts=(expanded.pendingFiles-control.pendingFiles)*marketSigningCost;
  return {rows,profit:cumulative,extraSales,extraPending:expanded.pending-control.pending,pendingCosts,
    baseDeficit:base.some(p=>p.cash<0),hireDeficit:hire.some(p=>p.cash<0),
    capped:hire.some((p,i)=>p.capped||base[i].capped)};
}

export function hiringOutlook(state,draft){
  const {turns,vertical}=state.setup;
  const months=Math.min(6,turns-state.month);
  if(months<=0)return unavailable('This campaign is complete. Replay to explore a hiring decision.');
  const base=quote(state,draft);
  const {order}=base;
  const realty=vertical==='realty';
  if(months<(realty?4:2))return unavailable(realty
    ?'Allow four months for hiring, new files and the two-month closing delay.'
    :'The new hire starts next month, after this campaign ends.');
  const staff=state.players[0].staff+order.hire;
  if(staff>=100)return unavailable('The draft already reaches the team limit of 100 people.');
  if(base.cashAvailable-base.upfront<1200)return unavailable('Keep $1,200 in cash available up front for one additional hire.');
  const hired=quote(state,{...order,hire:order.hire+1});
  const upfront=hired.upfront-base.upfront;
  const payroll=marketOverhead(staff+1,0)-marketOverhead(staff,0);
  const totalCost=upfront+payroll*(months-1);
  // This threshold assumes in-house delivery at the draft rate. Simulations
  // below account for outsourcing, cash limits and unsettled files separately.
  const contribution=base.rate-(realty?marketSigningCost:350+85);
  const paths=Array.from({length:trials},(_,i)=>pairedPath(state,order,hired.order,months,i+1));
  const monthly=Array.from({length:months},(_,i)=>{
    const rows=paths.map(p=>p.rows[i]);
    const median=key=>range(rows,r=>r[key]).median;
    return {month:state.month+i+1,profit:median('profit'),cumulative:median('cumulative'),
      sales:median('sales'),cash:median('cash'),deficits:count(rows,p=>p.cash<0)};
  });
  return {available:true,vertical,months,trials,order,hireOrder:hired.order,upfront,payroll,totalCost,
    contribution,breakEvenSales:Math.ceil(totalCost/contribution),
    pendingCosts:range(paths,p=>p.pendingCosts),
    periodBreakEvenSales:range(paths,p=>Math.max(0,Math.ceil((totalCost+p.pendingCosts)/contribution))),
    paybackCases:count(paths,p=>p.profit>=0),profit:range(paths,p=>p.profit),
    extraSales:range(paths,p=>p.extraSales),extraPending:range(paths,p=>p.extraPending),
    baseDeficits:count(paths,p=>p.baseDeficit),hireDeficits:count(paths,p=>p.hireDeficit),
    lowestCash:Math.min(...paths.flatMap(p=>p.rows.map(r=>r.cash))),
    cappedCases:count(paths,p=>p.capped),monthly};
}
