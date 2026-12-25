// Read-only marketing experiments. Each plan shares the same market shocks and
// operating decisions. Only the use of marketing hours and ad cash changes.
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {quote,step} from './market-engine.js';
import {forecastOptions,planNextMonth} from './market-strategy.js';

const trials=15;
function alternatives(draft,hours){
  const variant=(id,label,ads,seo,prospect)=>({id,label,order:{...draft,ads,seo,prospect}});
  return [
    {id:'entered',label:'Your draft',order:draft},
    variant('hold','Hold',0,0,0),
    variant('search','SEO',0,hours,0),
    variant('prospect','Prospecting',0,0,hours),
    variant('paid','Paid ads',draft.ads,0,0),
    variant('balanced','Balanced',Math.floor(draft.ads/2),Math.ceil(hours/2),Math.floor(hours/2)),
  ];
}

function simulate(state,draft,{months,reserve}){
  const path={profit:0,adSpend:0,effortHours:0,leads:0,bookings:0,sales:0,missed:0,
    searchBookings:0,paidBookings:0,outreachBookings:0,lowCash:Infinity,capped:false};
  for(let i=0;i<months;i++){
    const {order,capped}=i===0?{order:draft,capped:false}:planNextMonth(state,draft,'entered',months-i,reserve);
    state=step(state,order);
    const {last,cash}=state.players[0];
    path.capped ||= capped;
    path.lowCash=Math.min(path.lowCash,cash);
    path.adSpend+=order.ads;
    path.effortHours+=order.seo+order.prospect;
    for(const k of ['profit','leads','bookings','sales','missed'])path[k]+=last[k];
    for(const k of ['search','paid','outreach'])path[k+'Bookings']+=last[k];
  }
  path.territories=state.areas.filter(a=>a.sales[0]>Math.max(...a.sales.slice(1))).length;
  path.pending=state.players[0].pendingCash;
  return path;
}

function summarize(plan,paths,control,reserve,realty){
  // Pair before sorting. Median results alone can hide a losing decision.
  const diff=(p,i)=>p.profit-control[i].profit;
  const range=read=>{
    const values=paths.map(read).sort((a,b)=>a-b);
    return {low:values[0],median:values[Math.floor(values.length/2)],high:values.at(-1)};
  };
  const metrics=['profit','adSpend','effortHours','leads','bookings','sales','missed','lowCash','territories',
    'searchBookings','paidBookings','outreachBookings'];
  const count=test=>paths.filter(test).length;
  return {...plan,...Object.fromEntries(metrics.map(k=>[k,range(p=>p[k])])),
    pending:realty?range(p=>p.pending):null,deltaProfit:range(diff),deltaSales:range((p,i)=>p.sales-control[i].sales),
    ahead:count((p,i)=>diff(p,i)>0),behind:count((p,i)=>diff(p,i)<0),cappedCases:count(p=>p.capped),
    deficits:count(p=>p.lowCash<0),belowReserve:count(p=>p.lowCash<reserve)};
}

function rank(plans,goal){
  const [metric,label]=goal==='reach'?['territories','areas led, then profit']:
    goal==='resilience'?['lowCash','lowest month-end cash, then profit']:['profit','realized profit'];
  const compare=(a,b)=>a.deficits-b.deficits||a.belowReserve-b.belowReserve||
    (a.deficits?b.lowCash.low-a.lowCash.low:0)||b[metric].median-a[metric].median||b.profit.median-a.profit.median;
  const [first]=[...plans].sort(compare);
  const best=plans.filter(p=>compare(first,p)===0).map(p=>p.id);
  const warning=first.deficits?' Every mix risks a cash deficit. Review financing before acting.':
    first.belowReserve?' Even the leading mix can dip below reserve.':'';
  return {recommended:best.length===1?first.id:null,tied:best.length>1?best:[],
    rationale:'Fewer cash deficits and reserve breaches rank first. '+
      (first.deficits?'Next comes the smallest worst-case funding gap. ':'')+
      'Remaining ties use median '+label+'.'+warning};
}

export async function channelOutlook(state,order,settings={}){
  const config=forecastOptions(state,settings);
  const {vertical,seed}=state.setup;
  const draft=quote(state,order).order;
  const hourLimit=draft.seo+draft.prospect;
  const choices=alternatives(draft,hourLimit);
  const paths=new Map(choices.map(p=>[p.id,[]]));
  for(let i=1;i<=trials;i++){
    if(i>1)await yieldTurn();
    const trialSeed=(seed+Math.imul(i,0x7f4a7c15))>>>0;
    const opening={...state,setup:{...state.setup,evidence:[],seed:trialSeed}};
    for(const choice of choices)paths.get(choice.id).push(simulate(opening,choice.order,config));
  }
  const plans=choices.map(p=>summarize(p,paths.get(p.id),paths.get('hold'),config.reserve,vertical==='realty'));
  return {vertical,...config,trials,adLimit:draft.ads,hourLimit,plans,...rank(plans,config.goal),
    method:'Hold keeps existing visibility and referrals. SEO and prospecting each use all draft marketing hours without ads. '+
      'Using only ads frees those hours. Balanced splits them and spends half the ad budget, rounded down. '+
      'All mixes keep your first-month operations. Later months repeat the mix without new hires, vehicles or training. '+
      'The model budgets for overhead, reserve and '+(vertical==='realty'?'signing costs':'restocking')+
      ' before repeat ads. Profit and completed sales are compared with hold in each matched scenario.'};
}
