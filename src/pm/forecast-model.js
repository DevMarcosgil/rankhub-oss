import {fail} from '../crm/store.js';
import {centsOf} from '../field/store.js';
import {addDays,nextPeriod,dueOnFor} from './leases.js';

export const cases={contracts:'Recorded terms',renew:'Renew at expiry',turn:'Replace at expiry'};
export const prices={asking:'Unit asking rent',market:'Effective nearby asking rent'};
const dayCount=(a,b)=>(Date.parse(b)-Date.parse(a))/86400000;
const min=(a,b)=>a<b?a:b;
const max=(a,b)=>a>b?a:b;
const scaled=(cents,n,d)=>Number((BigInt(cents)*BigInt(n)+BigInt(Math.floor(d/2)))/BigInt(d));

export function integer(v,low,high,title){
  if(typeof v!=='string'||!/^\d{1,9}$/.test(v)||Number(v)<low||Number(v)>high)
    fail(400,'Enter '+title+' as a whole number from '+low+' to '+high+'.');
  return Number(v);
}
export function amount(v,title){
  if(typeof v!=='string'||!v.trim())fail(400,'Enter '+title+'.');
  return centsOf(v,title);
}
function rate(v,negative=false){
  if(typeof v!=='string'||!(/^-?\d{1,3}(?:\.\d{1,2})?$/).test(v))
    fail(400,'Enter percentages with up to two decimal places.');
  const bp=amount(v.replace(/^-/,'') ,'percentage')*(v.startsWith('-')?-1:1);
  if(bp>10000||bp<(negative?-10000:0))fail(400,'Check your rent change and collection percentages.');
  return bp;
}
export function plan(input){
  const pricing=input.pricing??'asking';
  if(typeof pricing!=='string'||!Object.hasOwn(prices,pricing))fail(400,'Choose how to price new leases.');
  return {
    delay:integer(input.delay??'30',0,366,'vacant days'),
    change:rate(input.change??'0',true),collection:rate(input.collection??'100'),
    discount:amount(input.discount??'0','the first-month concession'),
    turnCost:amount(input.turnCost??'0','the cost per new lease'),
    monthly:amount(input.monthly??'0','monthly operating expenses'),
    opening:amount(input.opening??'0','opening cash'),pricing,
  };
}

export function market(today,unit,observations){
  const values=[];
  const cutoff=addDays(today,-89);
  if(unit.sqft>0 && unit.baths>0 && unit.beds!=null){
    for(const o of observations){
      if(o.observed<cutoff||o.observed>today||o.beds!==unit.beds||o.baths!==unit.baths||
        o.sqft*5<unit.sqft*4||o.sqft*5>unit.sqft*6)continue;
      values.push(scaled(o.rent*o.months-o.offer,1,o.months));
    }
  }
  const n=values.length;
  if(n<3)return {n,median:null};
  values.sort((a,b)=>a-b);
  const median=n%2?values[(n-1)/2]:scaled(values[n/2-1]+values[n/2],1,2);
  return {n,median,low:values[0],high:values[n-1]};
}

function effectiveRent(lease,date){
  let rent=lease.rent;
  for(const step of lease.steps)if(step.on<=date)rent=step.amount;
  return rent;
}

function analyze(today,first,unit,options){
  const terms=unit.leases.slice().sort((a,b)=>a.start.localeCompare(b.start));
  const conflict=terms.some((lease,i)=>i>0&&(!terms[i-1].end||terms[i-1].end>=lease.start));
  const live=terms.find(t=>t.start<=today&&(!t.end||t.end>=today));
  const relevant=terms.filter(t=>!t.end||t.end>=first);
  const past=[unit.priorEnd,...terms.map(t=>t.end)].filter(d=>d&&d<today).sort().at(-1);
  const daysVacant=live||conflict||!past?null:dayCount(past,today);
  const comp=market(today,unit,unit.observations||[]);
  const mostRecent=terms.at(-1);
  const base=unit.asking|| (mostRecent?effectiveRent(mostRecent,mostRecent.end||today):unit.priorRent)||null;
  const useMarket=options.pricing==='market'&&comp.median!=null;
  const rate=useMarket?comp.median:base;
  const target=rate!=null?scaled(rate,10000+options.change,10000):null;
  const current=live&&!conflict?effectiveRent(live,today):null;
  return {id:unit.id,label:unit.label,status:unit.status,asking:unit.asking,daysVacant,conflict,current,
    occupied:!!live&&!conflict,comp,target,useMarket,terms:relevant,latest:mostRecent||null};
}

function hypothetical(row,kind,p,first,last){
  const t=row.latest;
  if(kind==='contracts'||(t&&(!t.end||t.end>=last)))return null;
  const after=t?max(first,addDays(t.end,1)):first;
  const renew=kind==='renew'&&t&&t.end>=addDays(first,-1)&&t.status!=='notice'&&!t.moveOut;
  if(!renew&&row.target==null)return null;
  const start=renew?after:addDays(after,p.delay);
  if(start>last)return null;
  return {start,end:null,renew,due:renew?t.due:Number(start.slice(-2)),steps:[],
    rent:renew?scaled(effectiveRent(t,t.end),10000+p.change,10000):row.target};
}

// The charge run bills only dates inside a term. Forecast the same due dates,
// including 29/30/31 clamping. Never assume a prorated charge for a partial month.
function modelCase(units,kind,p,months){
  const first=months[0]+'-01',last=dueOnFor(months.at(-1),31);
  const homes=units.filter(u=>!u.conflict).map(u=>{
    const extra=hypothetical(u,kind,p,first,last);
    return extra?[...u.terms,extra]:u.terms;
  });
  let cash=p.opening;
  const rows=months.map(month=>{
    const start=month+'-01',end=dueOnFor(month,31);
    let empty=homes.length*(dayCount(start,end)+1),scheduled=0,assumed=0,concession=0,moves=0;
    for(const contracts of homes){
      for(const t of contracts){
        if(t.start>end||(t.end&&t.end<start))continue;
        empty-=dayCount(max(t.start,start),min(t.end||end,end))+1;
        const due=dueOnFor(month,t.due);
        if(due<t.start||(t.end&&due>t.end))continue;
        if(t.renew===undefined)scheduled+=effectiveRent(t,due);
        else{
          assumed+=t.rent;
          if(!t.renew&&due===t.start){
            concession+=Math.min(t.rent,p.discount);
            moves++;
          }
        }
      }
    }
    const receipts=scaled(scheduled+assumed-concession,p.collection,10000);
    const expenses=p.monthly+moves*p.turnCost;
    cash+=receipts-expenses;
    if(!Number.isSafeInteger(cash))fail(422,'The cash balance exceeds the supported limit.');
    return {month,scheduled,assumed,empty,moves,concession,receipts,expenses,cash};
  });
  const sum=key=>rows.reduce((n,r)=>n+r[key],0);
  return {rows,receipts:sum('receipts'),concession:sum('concession'),expenses:sum('expenses'),
    empty:sum('empty'),lowest:Math.min(...rows.map(r=>r.cash)),closing:cash};
}
export function model(today,homes,p){
  let cursor=today.slice(0,7);
  const months=Array.from({length:12},()=>cursor=nextPeriod(cursor));
  const units=homes.map(h=>analyze(today,months[0]+'-01',h,p));
  const scenarios=Object.fromEntries(Object.keys(cases).map(k=>[k,modelCase(units,k,p,months)]));
  const last=dueOnFor(months.at(-1),31);
  const unpriced=units.filter(r=>r.target==null&&(!r.latest||(r.latest.end&&r.latest.end<last))).length;
  return {today,options:p,scenarios,units,unpriced,conflicts:units.filter(r=>r.conflict).length,
    vacant:units.filter(r=>!r.occupied&&!r.conflict).length,
    rollovers:units.filter(r=>r.latest?.end&&r.latest.end>=today&&r.latest.end<last).length};
}

export function funnel(rows,spend){
  const channels=new Set([...rows,...spend].map(r=>r.source));
  return Array.from(channels).sort().map(source=>{
    const row=rows.find(r=>r.source===source)||{};
    const entries=spend.filter(x=>x.source===source);
    const total=entries.length?entries.reduce((v,x)=>v+x.cents,0):null;
    const count=key=>Number(row[key]??0);
    const signed=count('signed'),inquiries=count('inquiries');
    return {source,inquiries,tours:count('tours'),submitted:count('submitted'),drafted:count('drafted'),
      started:count('started'),signed,spend:total,
      conversion:inquiries?(100*signed/inquiries).toFixed(1)+'%':null,
      perSigned:signed&&total!=null?scaled(total,1,signed):null,
      perInquiry:inquiries&&total!=null?scaled(total,1,inquiries):null};
  });
}
