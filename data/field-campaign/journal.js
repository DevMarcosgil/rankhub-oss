// The offline journal stores starting resources and decisions. Every balance,
// territory and outcome is recomputed by the same engine used for live play.
import {start,step,quote} from '../../src/learn/market-engine.js';

const version=1;
const byteLimit=200000;
// A solo operator has a foothold in North Ridge. The two largest markets
// have established rivals. Property files occupy more hours than service jobs.
const districts=[
  // District, service opportunities, realty opportunities, competition, search presence by firm
  ['North Ridge',14,5,22,[22,8,7]],
  ['Cedar Park',18,6,27,[10,17,24]],
  ['Rivergate',23,8,46,[5,33,8]],
  ['Old Town',25,9,62,[8,11,37]],
  ['East Bank',19,7,36,[8,20,14]],
  ['Southport',12,5,19,[16,12,5]],
];
const rivals=[
  {name:'Apex Group',style:'expansion',cash:135000,staff:5,stock:40,vans:5,seo:66},
  {name:'Juniper',style:'brand',cash:72000,staff:3,stock:24,vans:3,seo:46},
];

export function scenario({vertical='services',turns=12,goal='profit',difficulty='even',
  cash=24000,staff=1,stock=12,vans=1,seo=18,seed=42}={}){
  return start({
    vertical,turns,goal,difficulty,seed,player:{name:'Your company',cash,staff,stock,vans,seo},
    rivals:vertical==='services'?[{...rivals[0],staff:4,vans:4},rivals[1]]:rivals,
    areas:districts.map(([name,services,realty,competition,presence])=>({
      name,competition,presence,demand:vertical==='realty'?realty:services,
    })),
  }).setup;
}

function settings(source,keys){
  if(!source||typeof source!=='object'||Array.isArray(source)||
     !keys.every(key=>Object.hasOwn(source,key)&&source[key]!==undefined))
    throw new Error('The starting settings are incomplete.');
  return Object.fromEntries(keys.map(key=>[key,source[key]]));
}

function play(setup,orders,record){
  if(!Array.isArray(orders)||orders.length>48)throw new Error('Choose up to 48 monthly decisions.');
  const opening=scenario({
    ...settings(setup,['vertical','turns','goal','difficulty','seed']),
    ...settings(setup.player,['cash','staff','stock','vans','seo']),
  });
  if(orders.length>opening.turns)throw new Error('The decisions exceed the campaign length.');
  let state=start(opening);
  const normalized=[];
  for(const raw of orders){
    const plan=quote(state,raw);
    const next=step(state,plan.order);
    if(record)record(state,next,plan);
    state=next;
    normalized.push(plan.order);
  }
  return {state,orders:normalized};
}

export function replay(setup,orders){
  return play(setup,orders);
}

function documentFor(run){
  return {version,setup:run.state.setup,orders:run.orders};
}

export function saveRun(setup,orders){
  return JSON.stringify(documentFor(replay(setup,orders)));
}

// Compare fields independently of key order and whitespace. Follow only the
// bounded, engine-generated structure, never arbitrary depth from a file.
function matches(value,expected){
  if(value===expected)return true;
  if(!value||!expected||typeof value!=='object'||typeof expected!=='object'||
     Array.isArray(value)!==Array.isArray(expected))return false;
  const keys=Object.keys(expected);
  return keys.length===Object.keys(value).length&&keys.every(key=>
    Object.hasOwn(value,key)&&matches(value[key],expected[key]));
}

// JSON.parse keeps only the last occurrence of a key. Count separators in
// the already parsed file (outside strings) to catch duplicate keys at any depth.
function keyCount(text){
  let count=0,quoted=false;
  for(let i=0;i<text.length;i++){
    if(quoted&&text[i]==='\\')i++;
    else if(text[i]==='"')quoted=!quoted;
    else if(!quoted&&text[i]===':')count++;
  }
  return count;
}

export function loadRun(text){
  if(typeof text!=='string'||text.length>byteLimit||new TextEncoder().encode(text).length>byteLimit)
    throw new Error('Choose a campaign JSON file of at most 200 kB.');
  let data;
  try{data=JSON.parse(text);}catch{throw new Error('This file is not valid campaign JSON.');}
  if(data?.version!==version)throw new Error('This campaign save version is unsupported.');
  const run=replay(data.setup,data.orders);
  const expected=documentFor(run);
  if(!matches(data,expected)||keyCount(text)!==keyCount(JSON.stringify(expected)))
    throw new Error('The file contains missing, changed or unexpected campaign fields.');
  return run;
}

const headings=[
  'Month','Industry','Goal','Goal met','Target district','Focus','Difficulty','Price (% of base)','Unit rate (USD)',
  'Ads (USD)','Prospecting hours','Search hours','People trained','Hires','Vans purchased','Kits purchased',
  'Opening cash (USD)','Revenue (USD)','Cash outlay (USD)','Cash change (USD)','Closing cash (USD)',
  'Overhead (USD)','Direct costs (USD)','Expenses (USD)','Monthly profit (USD)','Profit to date (USD)',
  'Pending files','Pending fees (USD)','Fees due next month (USD)','Fees due after campaign (USD)',
  'Staff this month','Staff next month','Vans','Kits consumed','Kits on hand','Skill','Reputation','Search visibility',
  'Delivery hours available','Capacity','Leads','Bookings','Completed sales','Missed requests','Subcontracted',
  'Search bookings','Paid bookings','Prospecting bookings','Repeat bookings','Referral bookings',
  'Sales to date','Districts led',
  ...rivals.flatMap(r=>[r.name+' sales to date',r.name+' profit to date (USD)']),
  ...districts.flatMap(([name])=>[name+' sales to date',name+' share (%)',name+' sales needed to lead']),
];

function monthly(before,state,plan){
  const {players:[owner,...others],areas,month,setup,goals}=state;
  const prior=before.players[0],m=owner.last,o=plan.order;
  const fees=when=>owner.pending.reduce((n,file)=>n+(when(file.due)?file.count*file.rate:0),0);
  const gap=a=>Math.max(0,1+Math.max(...a.sales.slice(1))-a.sales[0]);
  return [
    month,setup.vertical,setup.goal,goals.find(g=>g.id===setup.goal).met?'yes':'no',
    areas[o.area].name,o.focus,o.difficulty,o.price,plan.rate,
    o.ads,o.prospect,o.seo,o.train,o.hire,o.vans,o.stock,
    prior.cash,m.revenue,m.outlay,owner.cash-prior.cash,owner.cash,
    m.fixed,m.direct,m.costs,m.profit,owner.profit,
    owner.pending.reduce((n,file)=>n+file.count,0),owner.pendingCash,fees(d=>d===month+1),fees(d=>d>setup.turns),
    prior.staff,owner.staff,owner.vans,m.consumed,owner.stock,owner.skill,owner.reputation,owner.seo,
    m.hours,m.capacity,m.leads,m.bookings,m.sales,m.missed,m.subcontracted,
    m.search,m.paid,m.outreach,m.repeat,m.referrals,
    owner.sales,areas.filter(a=>gap(a)===0).length,
    ...others.flatMap(r=>[r.sales,r.profit]),
    ...areas.flatMap(a=>[a.sales[0],a.sales.some(Boolean)?a.shares[0]:null,gap(a)]),
  ];
}

// Use only known labels, choices and engine numbers. Preserve negative
// numeric amounts as numbers and guard text cells against spreadsheet formulas.
function cell(value){
  if(typeof value==='number')return String(value);
  const text=String(value??'');
  const safe=/^\s*[=+@-]|^[\r\n\t]/.test(text)?"'"+text:text;
  return /[",\r\n]/.test(safe)?'"'+safe.replace(/"/g,'""')+'"':safe;
}

export function ledgerCsv(setup,orders){
  const rows=[headings];
  play(setup,orders,(before,state,plan)=>rows.push(monthly(before,state,plan)));
  return rows.map(row=>row.map(cell).join(',')).join('\r\n')+'\r\n';
}
