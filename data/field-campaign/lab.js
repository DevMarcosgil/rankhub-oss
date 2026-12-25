import {strategyOutlook} from '../../src/learn/market-strategy.js';
import {channelOutlook} from '../../src/learn/market-channels.js';
import {hiringOutlook} from '../../src/learn/market-hiring.js';
import {territoryOutlook} from '../../src/learn/market-opportunities.js';

export const money=n=>n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
export function item(tag,text,parent,cls){
  const node=document.createElement(tag);
  if(text!=null)node.textContent=text;
  if(cls)node.className=cls;
  parent.append(node);
  return node;
}
function card(parent,title,main,description,notes,best,load){
  const el=item('article',null,parent,best?'best':'');
  item('h3',title+(best?' · Top pick':''),el);
  item('strong',main,el);
  item('p',description,el);
  item('small',notes,el);
  const button=item('button','Load plan',el);
  button.dataset.load=title;
  button.addEventListener('click',load);
}
const names={channels:'Marketing mix',strategy:'Operating strategy',hiring:'Hire one more person',territories:'Choose a district'};
export function decisionLab(type,state,order,show,apply){
  const {panel,body}=show(names[type]);
  const realty=state.setup.vertical==='realty';
  const units=realty?'closings':'jobs';
  const load=draft=>()=>{panel.close();apply(draft);};
  if(type==='hiring'){
    const h=hiringOutlook(state,order);
    if(!h.available)return item('p',h.reason,body);
    item('h3',h.paybackCases+' of '+h.trials+' scenarios covered the cost',body);
    item('p','One more person costs '+money(h.upfront)+' now and '+money(h.payroll)+' per month starting next month. Over '+h.months+' months that is '+money(h.totalCost)+'.',body);
    item('p','Median profit change '+money(h.profit.median)+' ('+money(h.profit.low)+' to '+money(h.profit.high)+'). Median extra '+units+' '+h.extraSales.median+'.',body);
    item('p','Break even at about '+h.periodBreakEvenSales.median+' additional '+units+' at the planned rate. The cash deficit count moves from '+h.baseDeficits+' to '+h.hireDeficits+' of '+h.trials+'.',body);
    if(realty)item('p','Median change in unsettled fees '+money(h.extraPending.median)+'. Unclosed files still incur signing costs.',body);
    item('button','Add one hire to the draft',body,'primary').onclick=load(h.hireOrder);
    return;
  }
  if(type==='territories'){
    const r=territoryOutlook(state,order);
    item('p',r.rationale,body);
    const cards=item('div',null,body,'cards');
    for(const a of r.rows){
      card(cards,state.areas[a.area].name,money(a.profit.median)+' firm profit',
        'Median local demand captured · '+a.leads.median+' inquiries and '+a.bookings.median+' bookings.',
        'District lead after this month in '+a.outright+' of 15 markets. '+a.needed+' more completed sales needed to move ahead today.',
        r.recommended===a.area,load({...order,area:a.area}));
    }
    item('p',r.method,body);
    return;
  }
  const form=item('form',null,body,'lab-settings');
  const controls=item('div',null,form,'pair');
  const months=item('select',null,item('label','Months to compare',controls));
  for(const n of [3,6,12])months.add(new Option(n+' months',String(n)));
  const reserve=item('input',null,item('label','Cash reserve ($)',controls));
  Object.assign(reserve,{value:'0',type:'number',min:'0',max:'1000000',required:true});
  const button=item('button','Recalculate',form);
  const result=item('div',null,body);
  let id=0;
  const active=token=>id===token&&panel.open&&result.isConnected;
  const calculate=async()=>{
    const token=++id;
    button.disabled=true;
    result.textContent='Simulating 15 matched markets…';
    try{
      const run=type==='channels'?channelOutlook:strategyOutlook;
      const outcome=await run(state,order,{months:Number(months.value),reserve:Number(reserve.value)});
      if(!active(token))return;
      const {plans,recommendation,recommended,tied,rationale}=outcome;
      const lead=recommendation?.id??recommended;
      result.replaceChildren();
      item('h3',outcome.months+' months simulated · '+(lead?plans.find(p=>p.id===lead).label+' ranks first':tied.length+' plans tied'),result);
      item('p',recommendation?.rationale??rationale,result);
      item('p','Each plan shows median results. Loading one changes this month’s draft only.',result);
      const cards=item('div',null,result,'cards');
      for(const p of plans){
        const description=type==='channels'?
          money(p.deltaProfit.median)+' vs. hold · '+p.ahead+' ahead, '+p.behind+' behind. '+p.missed.median+' turned away.':
          p.description;
        const fees=realty?' '+money(p.pending.median)+' in unsettled fees.':'';
        const notes=p.sales.median+' '+units+'. Below reserve in '+p.belowReserve+' of 15 markets.'+fees;
        card(cards,p.label,money(p.profit.median)+' profit',description,notes,p.id===lead,load(p.order));
      }
      if(outcome.method)item('p',outcome.method,result);
    }catch(error){
      if(active(token))result.textContent=error.message;
    }finally{if(active(token))button.disabled=false;}
  };
  form.oninput=()=>{
    id++;
    button.disabled=false;
    result.textContent='Recalculate to see the updated comparison.';
  };
  form.onsubmit=e=>{e.preventDefault();calculate();};
  calculate();
}
