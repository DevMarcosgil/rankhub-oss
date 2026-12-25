// A beneficiary allocation partitions an existing Books cash line. A refundable
// amount always belongs to a single lease party, property, fund type and bank.
import {createHash} from 'node:crypto';
import {fail} from '../crm/store.js';

export function cents(x){
  const n=Number(x);
  if(x==null || !Number.isSafeInteger(n)) fail(422,'This balance exceeds the supported range. Check the Books register.');
  return n;
}
export const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const add=(a,b)=>cents(a+b);
const sum=list=>list.reduce(add,0);

export function amountOf(value){
  if(typeof value!=='string' || !/^\d{1,13}(?:\.\d{1,2})?$/.test(value))
    fail(400,'Enter a positive amount in dollars with up to two decimal places.');
  const [d,f='']=value.split('.');
  const amount=cents(BigInt(d)*100n+BigInt(f.padEnd(2,'0')));
  if(!amount) fail(400,'Enter at least one cent.');
  return amount;
}

// Check every effective date, not just the current balance. A receipt dated
// after a refund cannot fund it. A reversal cancels exactly the original entry.
export function positions(rows){
  const reversed=new Set(rows.map(x=>x.reverse).filter(Boolean));
  const holdings=new Map(),assigned=new Map(),since=new Map();
  const live=rows.filter(row=>!row.reverse && !reversed.has(row.id));
  for(const row of live.slice().sort((a,b)=>a.day.localeCompare(b.day)||a.line-b.line||a.id-b.id)){
    if(!row.amount) continue;
    const pos=holdings.get(row.key)||{key:row.key,label:row.label,property:row.property,total:0,due:null};
    if(!pos.total) since.set(row.key,row.id);
    pos.total=add(pos.total,row.amount);
    if(pos.total<0) fail(409,'This would overdraw one beneficiary on '+row.day+'. Check the receipt, date and fund.');
    if(!pos.total) pos.due=null;
    holdings.set(row.key,pos);
    assigned.set(row.line,add(assigned.get(row.line)||0,row.amount));
  }
  // Later deadline updates are operational reminders, never a financial posting.
  for(const row of live){
    const pos=holdings.get(row.key);
    if(pos && pos.total && row.due && row.id>=since.get(row.key)) pos.due=row.due;
  }
  const balances=[...holdings.values()].sort((a,b)=>(a.due||'z').localeCompare(b.due||'z')||a.label.localeCompare(b.label));
  return {balances,assigned,reversed,total:sum(balances.map(x=>x.total))};
}

export function compareStatement(statement,lines,entries,unreviewed){
  const through=statement.day;
  const posted=lines.filter(l=>l.day<=through);
  const included=entries.filter(e=>e.amount && e.day<=through);
  const {assigned,balances,total}=positions(included);
  const missing=posted.filter(l=>l.amount!==(assigned.get(l.id)||0));
  const ids=new Set(posted.map(l=>l.id));
  const orphaned=[...assigned.keys()].filter(id=>!ids.has(id));
  // A later clearing must never change an earlier statement's outstanding items.
  const cleared=l=>l.cleared && l.cleared<=through;
  const pending=posted.filter(l=>!cleared(l));
  const deposits=sum(pending.filter(l=>l.amount>0).map(l=>l.amount));
  const withdrawals=sum(pending.filter(l=>l.amount<0).map(l=>l.amount));
  const adjusted=sum([statement.ending,deposits,withdrawals]);
  const control=sum(posted.map(l=>l.amount));
  const unassigned=missing.length+orphaned.length;
  const imported=unreviewed.filter(d=>d<=through).length;
  const bankDifference=add(adjusted,-control);
  const fundDifference=add(control,-total);
  const verified=statement.cleared===statement.ending && statement.difference===0;
  const ready=verified && !bankDifference && !fundDifference && !unassigned && !imported;
  const snapshot={statement:statement.id,through,ending:statement.ending,deposits,withdrawals,adjusted,control,total,
    outstanding:pending.map(l=>l.id),balances:balances.map(({key,label,total})=>({key,label,total})),
    source:digest([posted.map(l=>[l.id,l.day,l.amount,cleared(l)?l.cleared:null]),included.map(e=>[e.id,e.amount,e.key])])};
  return {snapshot,verified,ready,unassigned,imported,bankDifference,fundDifference,pending};
}
