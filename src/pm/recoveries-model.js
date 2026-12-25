import { fail } from '../crm/store.js';
import { centsOf } from '../field/store.js';

export const methods = {
  'utility-even':'Utilities · leased days',
  'utility-people':'Utilities · resident days',
  'utility-area':'Utilities · square foot days',
  'utility-meter':'Utilities · meter usage',
  'estimate-area':'CAM estimate · square foot days',
  'estimate-share':'CAM estimate · fixed percentages',
  'cam-area':'CAM reconciliation · square foot days',
  'cam-share':'CAM reconciliation · fixed percentages',
  sales:'Percentage rent · reported sales',
};

const money=(value,label,optional=false)=>{
  if(value!=null && typeof value!=='string')fail(400,'Enter a single '+label+' amount.');
  const amount=centsOf(value,label);
  if(!optional && amount==null)fail(400,'Enter '+label+'.');
  return amount;
};
function units(value,label,digits=0){
  const re=digits ? /^\d{1,9}(?:\.\d{1,3})?$/ : /^\d{1,9}$/;
  if(typeof value!=='string'||!re.test(value.trim())) fail(400,'Check '+label+' for each selected lease.');
  const [whole,frac='']=value.trim().split('.');
  return Number(whole+frac.padEnd(digits,'0'));
}
function percent(value,label){
  if(typeof value!=='string'||!/^\d{1,3}(?:\.\d{1,2})?$/.test(value.trim()))
    fail(400,'Enter '+label+' as a percentage with up to two decimal places.');
  const bp=money(value,label);
  if(bp>10000)fail(400,'A percentage cannot exceed 100.');
  return bp;
}

// Exact largest remainders. One residual owner row participates in rounding too.
// A tie always favors the lower lease ID and the owner comes last.
function apportion(amount,lines,denominator){
  const used=lines.reduce((n,l)=>n+l.weight,0);
  if(!Number.isSafeInteger(used)||!used)fail(400,'Enter a positive allocation across the selected leases.');
  const divisor=denominator??used;
  if(used>divisor)fail(400,'Allocated shares exceed the property total. Check lease dates, area and percentages.');
  const rows=[...lines,{id:Number.MAX_SAFE_INTEGER,weight:divisor-used}];
  const parts=rows.map(row=>{
    const n=BigInt(amount)*BigInt(row.weight);
    row.gross=Number(n/BigInt(divisor));
    return {row,rem:Number(n%BigInt(divisor))};
  });
  const left=amount-rows.reduce((n,row)=>n+row.gross,0);
  parts.sort((a,b)=>b.rem-a.rem || a.row.id-b.row.id);
  for(let i=0;i<left;i++) parts[i].row.gross++;
  return divisor;
}

export function allocatePool({method,days},leases,input){
  if(!Object.hasOwn(methods,method))fail(400,'Choose a billing method.');
  const [kind,basis]=method.split('-');
  const picks=new Set(leases.map(l=>'pick_'+l.id));
  for(const key of Object.keys(input)){
    if(key.startsWith('pick_')&&(!picks.has(key)||input[key]!=='1'))fail(400,'Choose eligible leases only.');
  }
  const included=leases.filter(l=>input['pick_'+l.id]==='1');
  if(!included.length)fail(400,'Select at least one lease.');
  let total=0,exclude=0,building=null,denominator=null;
  if(kind!=='sales'){
    total=money(input.total,'pool total');
    exclude=money(input.exclude,'excluded costs',true)??0;
    if(exclude>total || (!total&&kind!=='cam'))fail(400,'Check the bill total and excluded costs.');
    if(basis==='area'){
      building=units(input.building,'total rentable area');
      if(!building)fail(400,'Enter a positive total rentable area.');
      denominator=building*days;
    }else if(basis==='share')denominator=10000;
  }
  const lines=included.map(lease=>{
    const read=key=>input[key+'_'+lease.id];
    const cap=money(read('cap'),'period cap',true);
    const prior=kind==='cam' ? money(read('prior'),'other estimates already billed',true)??0 : 0;
    const estimates=kind==='cam'?lease.estimates??0:0;
    const line={...lease,cap,prior,estimates};
    if(kind==='sales'){
      const sales=money(read('sales'),'sales');
      const threshold=money(read('break'),'breakpoint');
      const rate=percent(read('rate'),'rent rate');
      if(!rate)fail(400,'Enter a positive rent percentage.');
      const gross=Number((BigInt(Math.max(0,sales-threshold))*BigInt(rate)+5000n)/10000n);
      total+=gross;
      return {...line,sales,threshold,rate,gross};
    }
    const value=basis==='even'?1:basis==='share'?percent(read('weight'),'lease share'):
      units(read('weight'),basis==='meter'?'meter usage':basis==='people'?'occupants':'square footage',basis==='meter'?3:0);
    if((basis==='area'||basis==='people')&&!value)fail(400,'Each selected lease needs a positive area or occupant count.');
    const weight=['area','people','even'].includes(basis)?value*lease.days:value;
    return {...line,value,weight};
  });
  if(kind!=='sales')denominator=apportion(total-exclude,lines,denominator);
  let owed=0,credit=0,applied=0,owner=total;
  for(const line of lines){
    line.net=Math.min(line.gross,line.cap??line.gross);
    line.balance=line.net-line.estimates-line.prior;
    if(!Number.isSafeInteger(line.balance)||line.balance < -100000000000)
      fail(400,'The credit exceeds the review limit. Check the billed amounts.');
    owner-=line.net;
    applied+=line.prior+line.estimates;
    owed+=Math.max(0,line.balance);
    credit+=Math.max(0,-line.balance);
  }
  return {total,exclude,building,denominator,lines,owner,owed,credit,applied};
}
