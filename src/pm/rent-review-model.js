import { fail } from '../crm/store.js';
import { toCsv } from '../util/csv.js';
import { nextPeriod, addDays } from './leases.js';

export const kinds = {
  rent:'Rent only', other:'Fees, utilities and repairs', deposit:'Deposits only', all:'All charges',
};
export const views = {
  all:'All relevant leases', live:'Active and notice', late:'Past due', open:'Open balance',
  paid:'Payment activity', check:'Needs review',
};
export const ages = {
  future:'Due later',today:'Due today',d1:'1–30 days late',d31:'31–60 days late',
  d61:'61–90 days late',d91:'91+ days late',undated:'Missing due date',
};
export const pageSize = 30;

export function reviewFilters(input,today) {
  const {view='all',kind='rent',property='',search='',page='1',month=today.slice(0,7)}=input;
  if (Object.keys(input).some(k=>!['view','kind','property','search','page','month'].includes(k)) ||
      Object.values(input).some(v=>typeof v!=='string') ||
      !Object.hasOwn(views,view) || !Object.hasOwn(kinds,kind) ||
      !/^[1-9]\d{0,5}$/.test(page) || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month) ||
      month>today.slice(0,7) || search.length>100 || /[\0-\x1f]/.test(search) ||
      (property!=='' && (!/^[1-9]\d*$/.test(property) || !Number.isSafeInteger(Number(property))))) {
    fail(400,'Check the property, collection month and report filters.');
  }
  const through=month===today.slice(0,7) ? today : addDays(nextPeriod(month)+'-01',-1);
  return {view,kind,property:property?Number(property):null,search:search.trim(),page:Number(page),month,through};
}

function cents(value) {
  const n=Number(value);
  if (!Number.isSafeInteger(n)) fail(422,'Amounts exceed the reporting limit. Select one property or a smaller group of leases.');
  return n;
}
const emptyAging=()=>Object.fromEntries(Object.keys(ages).map(k=>[k,0]));
const empty=()=>({aging:emptyAging(),balance:0,overdue:0,received:0,reversed:0,net:0,
  drafts:0,excluded:0,undated:0,openInvoices:0});
const aged=(days)=>days===null?'undated':days<0?'future':days===0?'today':
  days<=30?'d1':days<=60?'d31':days<=90?'d61':'d91';
function addAmounts(target,amounts) {
  for(const key of ['balance','overdue','received','reversed','net','drafts','excluded','undated','openInvoices']) {
    target[key]=cents(target[key]+amounts[key]);
  }
  for(const k of Object.keys(ages)) target.aging[k]=cents(target.aging[k]+amounts.aging[k]);
}
function matchesKind(filter,kind) {
  return filter==='all' || (filter==='other'?['fee','utility','late','chargeback'].includes(kind):filter===kind);
}
function matchesView(row,view) {
  switch(view) {
    case 'live': return row.live;
    case 'late': return row.overdue>0;
    case 'open': return row.balance>0;
    case 'paid': return row.received>0 || row.reversed>0;
    case 'check': return row.undated+row.excluded+row.drafts>0;
    default: return true;
  }
}

// Invoice dates are editable after posting. Do not substitute the original charge date
// when an invoice has no due date, or reverse-engineer a payment date from paid_cents.
function addCharge(row,c,today) {
  if(c.state==='void') return;
  if(c.state==='draft') { row.drafts++; return; }
  if(c.state!=='posted' || !c.docId || Number(c.references)!==1 || c.currency!=='USD' ||
      !['issued','partial','paid'].includes(c.docStatus)) { row.excluded++; return; }

  const billed=cents(c.billed),paid=cents(c.paid),credited=cents(c.credited);
  const balance=cents(billed-paid-credited);
  if(Math.min(paid,credited,balance)<0 || (c.docStatus==='paid' && balance>0)) { row.excluded++; return; }
  const received=cents(c.received),reversed=cents(c.reversed);
  if(!balance && !received && !reversed) return;

  const entry=empty();
  // Legacy imports may have zero dates. Invalid dates must never advance a delinquency bucket.
  const timestamp=Date.parse(c.due);
  const due=Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0,10)===c.due ? c.due : null;
  const days=due ? (Date.parse(today)-timestamp)/86400000 : null;
  const bucket=aged(days);
  if(balance>0){
    entry.openInvoices=1;
    entry.balance=balance;
    entry.aging[bucket]=balance;
    if(days===null) entry.undated=1;
    else if(days>0) { entry.overdue=balance;row.oldest=Math.max(row.oldest,days); }
  }
  entry.received=received;
  entry.reversed=reversed;
  entry.net=cents(received-reversed);
  addAmounts(row,entry);
  row.invoices.push({number:c.number||'#'+c.docId,kind:c.kind,due,bucket:balance?bucket:null,
    billed,paid,credited,balance,received,reversed,net:entry.net});
}

export function summarizeRent({leases,charges},filters,today) {
  const selected=new Map();
  const search=filters.search.toLowerCase();
  for(const l of leases) {
    if(filters.property && l.propertyId!==filters.property) continue;
    if(search && ![l.tenants,l.property,l.unit].some(value=>String(value||'').toLowerCase().includes(search))) continue;
    const live=['active','notice'].includes(l.status);
    if(!live && l.status!=='ended') continue;
    selected.set(l.id,{...l,...empty(),live,rentCents:live?cents(l.rentCents):null,depositCents:cents(l.depositCents),oldest:0,invoices:[]});
  }
  for(const c of charges) {
    const row=selected.get(c.leaseId);
    if(row && matchesKind(filters.kind,c.kind)) addCharge(row,c,today);
  }

  const rows=[],totals={...empty(),monthlyRent:0,active:0,late:0,review:0};
  for(const row of selected.values()) {
    if(!row.live && !row.invoices.length && !matchesView(row,'check')) continue;
    if(!matchesView(row,filters.view)) continue;
    addAmounts(totals,row);
    if(row.live) { totals.active++;totals.monthlyRent=cents(totals.monthlyRent+row.rentCents); }
    if(row.overdue) totals.late++;
    if(matchesView(row,'check')) totals.review++;
    row.invoices.sort((a,b)=>Number(!a.balance)-Number(!b.balance) || (a.due||'9999').localeCompare(b.due||'9999'));
    rows.push(row);
  }
  rows.sort((a,b)=>b.oldest-a.oldest || b.overdue-a.overdue || b.balance-a.balance ||
    a.property.localeCompare(b.property) || a.unit.localeCompare(b.unit) || a.id-b.id);
  return {today,filters,totals,rows};
}

export const dollars = n=>{
  if(n==null) return '';
  const value=BigInt(n);
  const abs=value<0n?-value:value;
  return (value<0n?'-':'')+(abs/100n)+'.'+(abs%100n).toString().padStart(2,'0');
};
export function rentCsv({today,filters:f,rows}) {
  const money=['Monthly rent','Deposit in lease','Open','Past due',...Object.values(ages),'Payments','Reversals','Net receipts'];
  const labels=['Balances on (ET)','Receipts from','Receipts through','Charges','Property','Unit','Lease','Tenant names',
    'Status','Starts','Ends',...money.map(m=>m+' (USD)'),'Oldest late days','Open invoices','Drafts','Excluded','Missing dates'];
  return toCsv(labels.map((label,key)=>({label,key})),rows.map(r=>[
    today,f.month+'-01',f.through,kinds[f.kind],r.property,r.unit,r.id,r.tenants,r.status,r.start,r.end,
    ...[r.rentCents,r.depositCents,r.balance,r.overdue,...Object.values(r.aging),r.received,r.reversed,r.net].map(dollars),
    r.oldest,r.openInvoices,r.drafts,r.excluded,r.undated,
  ]));
}
