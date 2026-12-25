import {fail} from '../crm/store.js';
import {toCsv} from '../util/csv.js';
import {dollars} from './rent-review-model.js';

function check(value){
  if(!Number.isSafeInteger(value)) fail(422,'Review the worksheet totals before allocating.');
  return value;
}
export function parseAmount(value,label){
  if(typeof value!=='string'||!/^\d{1,12}(?:\.\d{1,2})?$/.test(value))
    fail(400,'Enter '+label+' with up to two decimal places.');
  const [n,part='']=value.split('.');
  return check(Number(n)*100+Number(part.padEnd(2,'0')));
}
const sum=values=>values.reduce((a,b)=>check(a+check(b)),0);

// Floor each owner's exact share and distribute leftover cents by remainder.
// The ownership id breaks ties independently of display order and locale.
export function apportion(amount,owners){
  const raw=owners.map(owner=>{
    const numerator=BigInt(amount)*BigInt(owner.bp);
    return {...owner,share:Number(numerator/10000n),remainder:Number(numerator%10000n)};
  });
  const count=amount-sum(raw.map(o=>o.share));
  raw.sort((a,b)=>b.remainder-a.remainder||a.id-b.id);
  return raw.map(({remainder,...o},i)=>({...o,share:o.share+(i<count?1:0)})).sort((a,b)=>a.id-b.id);
}
export function distributionPlan(s,holders,terms,placements){
  const rent=check(s.rent_collected_cents);
  const management=terms?Math.max(terms.minimum,Number((BigInt(rent)*BigInt(terms.bp)+5000n)/10000n)):check(s.management_fee_cents);
  const leasing=terms?check(terms.placement*placements.length):0;
  const fees=sum([management,leasing]);
  const net=sum([s.opening_balance_cents,rent,s.other_income_cents,-check(s.expenses_cents),-fees]);
  const available=Math.max(0,check(net-check(s.reserve_hold_cents)));
  const prior=check(s.owner_draw_cents);
  let block='';
  if(holders.some(o=>o.start>s.period_start || (o.end && o.end<s.period_end)))
    block='Ownership changed during the period. Review the split manually before paying.';
  else if(holders.some(o=>o.bp<=0) || sum(holders.map(o=>o.bp))!==10000)
    block='Complete property ownership records so the shares total exactly 100%.';
  else if(prior>available) block='Recorded payments exceed cash available after the reserve. Check the worksheet.';
  return {terms,placements,management,leasing,fees,net,available,prior,block,owners:block?[]:apportion(available,holders)};
}

export function applyEvents(plan,events){
  const reversed=new Set(events.map(e=>e.reverse).filter(Boolean));
  const active=events.filter(e=>!e.reverse && !reversed.has(e.id));
  const owners=plan.owners.map(o=>{
    const amount=kind=>sum(active.filter(e=>e.kind===kind && e.owner===o.id).map(e=>e.amount));
    const drawn=amount('draw');
    const contribution=amount('contribution');
    const remaining=sum([o.share,-o.paid,-drawn]);
    if(remaining<0) fail(409,'That would exceed this owner’s remaining allocation.');
    return {...o,drawn,contribution,remaining};
  });
  const remaining=sum(owners.map(o=>o.remaining));
  const contributed=sum(owners.map(o=>o.contribution));
  const paid=sum(owners.map(o=>o.paid+o.drawn));
  return {...plan,owners,remaining,paid,contributed,afterFees:sum([plan.net,contributed,-paid]),reversed,
    linked:active.find(e=>e.kind==='link')||null};
}

export function allocationCsv(statement,result,ownerId){
  const labels=['Property','From','Through','Owner','Ownership ID','Share %','Allocated USD','Paid on worksheet USD',
    'Additional draws USD','Contributions USD','Remaining USD'];
  const rows=result.owners.filter(o=>!ownerId || o.id===ownerId).map(o=>
    [statement.property_name,statement.period_start,statement.period_end,o.name,o.id,dollars(o.bp),dollars(o.share),
      dollars(o.paid),dollars(o.drawn),dollars(o.contribution),dollars(o.remaining)]);
  return toCsv(labels.map((label,key)=>({key,label})),rows);
}
