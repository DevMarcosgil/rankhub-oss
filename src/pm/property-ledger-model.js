import {fail} from '../crm/store.js';
import {toCsv} from '../util/csv.js';

// Each original line keeps one dimension. A reversal swaps columns of the
// original lines and their balancing entries. This is important even when
// the original entry is outside the selected range.
export function cents(v){
  const n=Number(v);
  if(v==null||!Number.isSafeInteger(n)) fail(422,'Choose a smaller period. An amount cannot be represented safely.');
  return n;
}
const plus=(a,b)=>cents(cents(a)+cents(b));
const minus=(a,b)=>plus(a,-cents(b));
const conflict=()=>fail(409,'The source entry is incomplete or out of balance. Check it in Books.');
const mirror=(a,b)=>a.account===b.account&&a.basis===b.basis&&a.debit===b.credit&&a.credit===b.debit;

export function groupEntries(raw){
  const entries=new Map();
  for(const r of raw){
    if(!entries.has(r.id)) entries.set(r.id,{id:r.id,root:r.original||r.id,original:r.original,
      day:r.day,kind:r.kind,revision:r.revision||0,lines:[]});
    if(!r.line||!r.account||!r.number) conflict();
    entries.get(r.id).lines.push({line:r.line,basis:r.basis,account:r.account,number:r.number,name:r.name,
      debit:cents(r.debit),credit:cents(r.credit),book:r.property_id??null});
  }
  return entries;
}

export function dimensions(entry,basis,names,original){
  if(entry.original&&(!original||original.original||original.lines.length!==entry.lines.length))conflict();
  const net=new Map(),rows=[];
  let total=0;
  const emit=(line,generated=false)=>{
    if(!names.has(line.book)) conflict();
    const next={...line,generated,id:entry.id,original:entry.original,day:entry.day,source:entry.kind,
      entity:names.get(line.book),revision:original?.revision??entry.revision};
    if(entry.original) [next.debit,next.credit]=[next.credit,next.debit];
    rows.push(next);
  };
  const source=original||entry;
  for(const [index,line] of source.lines.entries()){
    if(entry.original&&!mirror(line,entry.lines[index]))conflict();
    if(!['cash','accrual','both'].includes(line.basis)||line.debit<0||line.credit<0||
      ((!line.debit)===(!line.credit))||!!source.revision!==(line.book!==null))conflict();
    if(line.basis!==basis&&line.basis!=='both')continue;
    const delta=minus(line.debit,line.credit);
    total=plus(total,delta);
    net.set(line.book,plus(net.get(line.book)||0,delta));
    emit({...line,line:entry.lines[index].line});
  }
  if(total!==0)conflict();
  // The manager is the clearing counterparty for each property. These
  // trial-balance lines are derived, never part of a consolidated export.
  for(const [book,amount] of net){
    if(book===0||book===null||!amount)continue;
    function offset(target,counterparty,sign){
      const receivable=sign>0;
      const number=(receivable?'FROM-':'TO-')+counterparty;
      emit({line:0,basis,account:number,number,book:target,
        name:(receivable?'Due from ':'Due to ')+names.get(counterparty),
        debit:Math.max(0,sign),credit:Math.max(0,-sign)},true);
    }
    offset(book,0,-amount);
    offset(0,book,amount);
  }
  return rows;
}

export function totalLines(rows){
  const chart=new Map();
  let debit=0,credit=0;
  for(const row of rows){
    const account=chart.get(row.account)||{number:row.number,name:row.name,generated:row.generated,debit:0,credit:0};
    debit=plus(debit,row.debit);
    credit=plus(credit,row.credit);
    account.debit=plus(account.debit,row.debit);
    account.credit=plus(account.credit,row.credit);
    account.net=minus(account.debit,account.credit);
    chart.set(row.account,account);
  }
  if(debit!==credit)conflict();
  return {debit,credit,accounts:[...chart.values()].sort((a,b)=>a.number.localeCompare(b.number))};
}

export function ledgerCsv(rows,basis){
  const columns=['day','id','original','source','line','revision','entity','number','name','debit','credit','generated','basis'];
  const labels=['Date','Journal ID','Reverses','Source','Line ID','Classification version','Book','Account','Name','Debit cents','Credit cents','Derived offset','Report basis'];
  return toCsv(columns.map((key,i)=>({key,label:labels[i]})),rows.map(r=>({...r,basis,generated:r.generated?'Yes':'No'})));
}
