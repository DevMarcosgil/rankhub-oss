// Private campaign analysis. The calling route loads the active owner's game.
// Keep the model safe to export. Names and source notes stay in the view.
import { toCsv } from '../util/csv.js';
import { marketOverhead } from './market-engine.js';

const sum=(list,read=n=>n)=>list.reduce((s,x)=>s+read(x),0);
const percent=(n,total)=>total?Math.round(1000*n/total)/10:null;
const money=n=>n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
const firmId=i=>i?'Rival '+i:'Your firm';
const totals=({profit,cash,sales,leads})=>({profit,cash,sales,leads});

function company(p,i,allSales){
  const {revenue,costs,profit,leads,bookings,sales,outlay,order,capacity,missed,subcontracted,
    search,paid,outreach,repeat,referrals}=p.last;
  const fixed=marketOverhead(p.staff,p.vans);
  return {
    id:firmId(i),revenue,costs,profit,margin:percent(profit,revenue),outlay,cashChange:revenue-outlay,
    cash:p.cash,fixed,runway:Math.floor(Math.max(0,p.cash)*10/fixed)/10,pending:p.pendingCash,
    totalProfit:p.profit,totalRevenue:p.revenue,totalMargin:percent(p.profit,p.revenue),
    totalSales:p.sales,share:percent(p.sales,allSales),leads,bookings,sales,conversion:percent(bookings,leads),
    capacity,missed,subcontracted,free:capacity-bookings,utilization:percent(bookings,capacity),
    channels:{search,paid,outreach,repeat,referrals},ads:order.ads,paidCost:paid?Math.round(order.ads/paid):null,
  };
}

function district(a,i,prior){
  const total=sum(a.sales);
  const top=Math.max(...a.sales);
  const leaders=top?a.sales.flatMap((n,k)=>n===top?[k]:[]):[];
  // Engine shares sum to 100 once any firm has closed a sale in the area.
  // Its all-zero opening vector has no denominator for a share comparison.
  const previous=prior?.shares?.[i];
  const measured=previous>0 || prior?.areaSales?.[i]>0;
  const change=total && Number.isFinite(previous) && measured ? a.shares[0]-previous : null;
  return {id:'Area '+i,leaders,total,sales:[...a.sales],shares:a.shares.map(n=>total?n:null),
    needed:Math.max(0,Math.max(...a.sales.slice(1))+1-a.sales[0]),change,
    activity:a.activity,leads:a.visitors[0],bookings:a.booked[0]};
}

function pipeline(state,owner){
  if(state.setup.vertical!=='realty')return [];
  let cash=owner.cash;
  return [1,2].map(offset=>{
    const month=state.month+offset;
    const due=state.players[0].pending.filter(x=>x.due===month);
    const receipts=sum(due,x=>x.rate*x.count);
    const scored=month<=state.setup.turns;
    cash+=receipts-owner.fixed;
    return {month,sales:sum(due,x=>x.count),receipts,scored,cashAfterFixed:scored?cash:null};
  });
}

const orderFields={
  area:['Target','index'],ads:['Ad spend','USD'],prospect:['Outreach','hours'],seo:['SEO','hours'],
  hire:['Hires','people'],train:['Training','people'],vans:['Vehicles','count'],stock:['Kits','count'],
  price:['Price','%'],focus:['Approach',''],difficulty:['Intensity',''],
};
function firstDifference(a,month){
  const change=a.firstChange;
  if(!a.sameSetup || !change || !Number.isInteger(change.month) || change.month<1 ||
      change.month>Math.min(a.month,month))return null;
  const fields=[];
  for(const {key,before,after} of change.fields){
    if(!Object.hasOwn(orderFields,key))continue;
    const [label,unit]=orderFields[key];
    const options=key==='focus'?['quality','local','coverage']:['gentle','even','tough'];
    if(![before,after].every(v=>unit?Number.isSafeInteger(v):options.includes(v)))continue;
    fields.push({key,label,unit,before,after});
  }
  return fields.length?{month:change.month,fields}:null;
}

function replayRows(state,history,archive){
  return archive.map((a,i)=>{
    const {month,vertical,difficulty}=a;
    const match=vertical===state.setup.vertical && history.find(h=>h.month===month);
    const current=match?totals(match):null;
    const baseline=totals(a);
    const delta=current?Object.fromEntries(Object.keys(current).map(k=>[k,current[k]-baseline[k]])):null;
    return {id:'Archive '+(i+1),month,vertical,difficulty,sameSetup:a.sameSetup===true,
      currentDifficulty:match?.difficulty??null,current,baseline,delta,
      firstChange:vertical===state.setup.vertical?firstDifference(a,state.month):null};
  });
}

// Describe tests for a replay, never a live hiring or spending instruction.
function decisions(report){
  const {firms:[us,...others],areas,forecast,month,turns}=report;
  const notes=[];
  const clearing=forecast.find(f=>f.scored)?.receipts??0;
  const reserve=us.cash+clearing-us.fixed;
  if(month<turns && reserve<0){
    notes.push('Check a '+money(-reserve)+' cash gap after next month’s fixed costs and scheduled receipts. Test zero discretionary spending before adding payroll.');
  }
  if(forecast.some(f=>!f.scored && f.receipts)){
    const late=sum(forecast,f=>f.scored?0:f.receipts);
    notes.push(money(late)+' in pending fees falls outside the score. Replay an earlier month to bring bookings forward.');
  }
  if(us.missed){
    const action=us.subcontracted
      ? 'Compare available kits and vehicles against staffed hours before increasing ad spend.'
      : 'Try shifting outreach or training hours into delivery before adding payroll.';
    notes.push(us.missed+(us.missed===1?' ready request':' ready requests')+' exceeded capacity. '+action);
  }else if(us.free){
    const tweak=areas.length>1?'a different target area':'a different price';
    notes.push(us.free+(us.free===1?' slot':' slots')+' went unused. Test '+tweak+' with the same budget and compare bookings per lead.');
  }else{
    notes.push('All slots filled. Test a price change and compare profit with the effect on bookings.');
  }
  if(us.ads && !us.channels.paid){
    notes.push('No bookings were attributed to '+money(us.ads)+' in ads. Replay with ads off and compare total bookings.');
  }
  const chase=areas.filter(a=>a.needed).sort((a,b)=>a.needed-b.needed || b.activity-a.activity)[0];
  if(chase){
    const test=areas.length>1?'Test local focus in '+chase.id+'. ':'';
    notes.push(test+'You need '+chase.needed+' more completed '+(chase.needed===1?'sale':'sales')+' to lead if rivals stay flat.');
  }else{
    const best=others.reduce((a,b)=>a.totalProfit>=b.totalProfit?a:b);
    notes.push('You lead every area. Compare your costs and pricing with '+best.id+', the strongest rival by cumulative profit.');
  }
  return notes;
}

export function marketReport({state,history=[],archive=[]}){
  if(!state?.month)return null;
  const {month,difficulty,setup:{vertical,goal,turns}}=state;
  const allSales=sum(state.players,p=>p.sales);
  const prior=history.find(h=>h.month===month-1);
  const firms=state.players.map((p,i)=>company(p,i,allSales));
  const areas=state.areas.map((a,i)=>district(a,i,prior));
  const report={month,difficulty,vertical,goal,turns,firms,areas,forecast:pipeline(state,firms[0]),
    history:history.map(h=>({month:h.month,...totals(h)})),replays:replayRows(state,history,archive)};
  return {...report,decisions:decisions(report)};
}

export function marketReportCsv(report){
  // One measure per row keeps numbers numeric in a workbook or pivot table.
  // Use formula-guarded CSV even for simulated, allowlisted data.
  const rows=[];
  const add=(section,subject,month,metric,value,unit='')=>rows.push({section,subject,month,metric,value,unit});
  const {month}=report;
  const usd='USD';
  add('Simulation','Campaign',month,'Industry',report.vertical);
  add('Simulation','Campaign',month,'Goal',report.goal);
  add('Simulation','Campaign',month,'Rival intensity',report.difficulty);
  add('Simulation','Campaign',month,'Duration',report.turns,'months');
  for(const f of report.firms){
    for(const [metric,value,unit] of [
      ['Revenue',f.revenue,usd],['Expenses',f.costs,usd],['Monthly profit',f.profit,usd],['Monthly margin',f.margin,'%'],
      ['Cash outlay',f.outlay,usd],['Cash change',f.cashChange,usd],['Closing cash',f.cash,usd],
      ['Ongoing fixed costs',f.fixed,'USD/month'],['Fixed cost runway',f.runway,'months'],
      ['Total revenue',f.totalRevenue,usd],['Total profit',f.totalProfit,usd],['Total margin',f.totalMargin,'%'],
      ['Pending fees',f.pending,usd],['Total completed sales',f.totalSales,'sales'],['Total simulated share',f.share,'%'],
    ])add('Financials',f.id,month,metric,value,unit);
    for(const [metric,value] of [
      ['Leads',f.leads],['Bookings',f.bookings],['Completed sales',f.sales],['Slots',f.capacity],
      ['Unfilled',f.free],['Turned away',f.missed],['Subcontracted',f.subcontracted],
    ])add('Capacity',f.id,month,metric,value,'count');
    add('Capacity',f.id,month,'Lead conversion',f.conversion,'%');
    add('Capacity',f.id,month,'Utilization',f.utilization,'%');
    for(const [channel,n] of Object.entries(f.channels))add('Channels',f.id,month,channel,n,'bookings');
    add('Channels',f.id,month,'Ad spend',f.ads,usd);
    add('Channels',f.id,month,'Cost per paid booking',f.paidCost,usd);
  }
  for(const a of report.areas){
    a.shares.forEach((share,i)=>{
      add('Territory',a.id,month,firmId(i)+' share',share,'%');
      add('Territory',a.id,month,firmId(i)+' completed',a.sales[i],'sales');
    });
    add('Territory',a.id,month,'Your share change',a.change,'percentage points');
    add('Territory',a.id,month,'Sales needed to lead with rivals flat',a.needed,'sales');
    add('Territory',a.id,month,'Market opportunities',a.activity,'count');
    add('Territory',a.id,month,'Your leads',a.leads,'count');
    add('Territory',a.id,month,'Your bookings',a.bookings,'count');
  }
  for(const row of report.forecast){
    const post=(metric,value,unit)=>add('Pipeline','Your firm',row.month,metric,value,unit);
    post('Within campaign',row.scored?'yes':'no');
    post('Scheduled closings',row.sales,'count');
    post('Fees due',row.receipts,usd);
    post('Cash after fixed costs only',row.cashAfterFixed,usd);
  }
  for(const r of report.replays){
    add('Replay',r.id,r.month,'Industry',r.vertical);
    add('Replay',r.id,r.month,'Same setup',r.sameSetup?'yes':'no');
    add('Replay',r.id,r.month,'Archived intensity',r.difficulty);
    add('Replay',r.id,r.month,'Current intensity',r.currentDifficulty);
    if(r.firstChange)for(const f of r.firstChange.fields){
      add('First change',r.id,r.firstChange.month,'Archived '+f.key,f.before,f.unit);
      add('First change',r.id,r.firstChange.month,'Current '+f.key,f.after,f.unit);
    }
  }
  for(const [k,unit] of [['profit',usd],['cash',usd],['sales','count'],['leads','count']]){
    for(const h of report.history)add('History','Your firm',h.month,k==='cash'?'Closing cash':'Cumulative '+k,h[k],unit);
    for(const r of report.replays){
      add('Replay',r.id,r.month,'Archived '+k,r.baseline[k],unit);
      add('Replay',r.id,r.month,'Current minus archived '+k,r.delta?.[k],unit);
    }
  }
  report.decisions.forEach((note,i)=>add('Decision','Your firm',month,'Test '+(i+1),note));
  return toCsv(['Section','Subject','Month','Metric','Value','Unit'].map(label=>({label,key:label.toLowerCase()})),rows);
}
