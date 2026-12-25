import { createHash } from 'node:crypto';
import { one,q } from '../db.js';
import { fail } from '../crm/store.js';
import { toCsv } from '../util/csv.js';
import { buildOwnerStatement, saveOwnerStatement } from './owner-statements.js';
import { validId, visibleBuilding } from './operations-access.js';
import { dollars } from './rent-review-model.js';
import { readRentReview } from './rent-review.js';
import { managedProperties } from './operations.js';
import { businessDay } from '../field/store.js';
import { addDays } from './leases.js';

export const fields=[
  ['opening','Opening balance','Balance at the end of the prior period.'],
  ['rent','Manual rent collected','Used only when you select manual rent above.'],
  ['other','Other income','Exclude security deposits and owner contributions.'],
  ['expenses','Expenses paid','Exclude the management fee and owner payments below.'],
  ['fee','Management fee (%)','Percentage of net rent collected, from 0 to 50.'],
  ['reserve','Minimum reserve','Cash to keep in the account after distributions.'],
  ['draw','Already paid to owner','Only include payments that actually left the account.'],
  ['actual','Bank balance (optional)','Use this property’s share of the bank balance at the end of the period.'],
];

function amount(value,label,signed=false) {
  if(typeof value!=='string' || !/^-?(?:\d{1,12}(?:\.\d{0,2})?|\.\d{1,2})$/.test(value) || (!signed && value.startsWith('-')))
    fail(400,'Check “'+label+'”. Enter '+(signed?'a ':'a nonnegative ')+'number with up to two decimal places.');
  const [whole,part='']=value.replace('-','').split('.');
  return (value.startsWith('-')?-1:1)*(Number(whole)*100+Number(part.padEnd(2,'0')));
}

export function statementItems(r) {
  return [
    ['Opening balance',r.opening_balance_cents],['Net rent collected',r.rent_collected_cents],
    ['Other income',r.other_income_cents],['Expenses paid',r.expenses_cents],
    ['Management fee ('+r.management_fee_pct+'%)',r.management_fee_cents],
    ['Minimum reserve',r.reserve_hold_cents],['Available before owner payments',r.suggested_draw_cents],
    [r.suggested_draw_cents==null?'Legacy draw estimate':'Already paid to owner',r.owner_draw_cents],
    ['Expected closing balance',r.closing_balance_cents],['Bank balance',r.actual_trust_balance_cents],
    ['Difference (bank minus expected)',r.trust_variance_cents],
  ];
}
export const comparison=r=>r.actual_trust_balance_cents==null?'Balance not supplied':
  r.trust_variance_cents===0?'Balances match':'Check the difference';

export function statementCsv(r) {
  const columns=['Property','From','Through','Rent source','Comparison','Item','USD'].map(key=>({key}));
  return toCsv(columns,statementItems(r).map(([Item,value])=>({
    Property:r.property_name,From:r.period_start,Through:r.period_end,'Rent source':r.rent_source||'External input',
    Comparison:comparison(r),Item,USD:dollars(value),
  })));
}

function calculate(body,report,property) {
  const {totals,filters}=report;
  const v={};
  if(!['manual','recorded'].includes(body.rentSource)) fail(400,'Choose a rent source.');
  for(const [key,label] of fields) {
    if(key==='rent' && body.rentSource==='recorded') {
      if(totals.net<0) fail(400,'Reversals exceed receipts. Review payments and enter a verified amount manually.');
      v.rent=totals.net;
    } else if(key==='actual' && (body[key]==='' || body[key]==null)) v.actual=null;
    else v[key]=amount(body[key],label,key==='opening'||key==='actual');
  }
  return {...buildOwnerStatement({
    propertyId:property.id,propertyName:property.name,periodStart:filters.month+'-01',periodEnd:filters.through,
    openingBalanceCents:v.opening,reserveHoldCents:v.reserve,managementFeePct:v.fee/100,
    actualTrustBalanceCents:v.actual,actualDrawCents:v.draw,
    ledgerEntries:['rent','income','expense'].map((kind,i)=>({kind,amount_cents:[v.rent,v.other,v.expenses][i]})),
  }),rent_source:body.rentSource,receipt_review:{net:totals.net,received:totals.received,reversed:totals.reversed,
    excluded:totals.excluded,drafts:totals.drafts,undated:totals.undated}};
}

export async function ownerReview(scope,rights,req) {
  const submitting=req.method==='POST';
  const input=submitting?req.body:req.query;
  const today=businessDay().date;
  const latest=today.slice(0,7);
  const state={fields,statementItems,comparison,dollars,latest,result:null,saved:null,report:null,problem:null,
    property:null,history:[],properties:[],form:{},stamp:null,month:input.month??addDays(latest+'-01',-1).slice(0,7)};
  const ids=[scope.workspaceId,scope.projectId];
  if(!submitting && input.saved!==undefined) {
    if(!validId(input.saved)) fail(404,'Saved statement not found.');
    const row=await one('SELECT id,property_id,statement_json FROM pm_owner_statements WHERE workspace_id=? AND project_id=? AND id=?',[...ids,input.saved]);
    if(!row) fail(404,'Saved statement not found.');
    state.property=await visibleBuilding(scope,row.property_id);
    const r=JSON.parse(row.statement_json);
    state.saved=row.id;
    state.result=r.actual_trust_balance_cents==null?{...r,trust_variance_cents:null,trust_reconciled:false}:r;
    state.month=r.period_start.slice(0,7);
    return state;
  }
  if(submitting && (!['preview','save'].includes(input.action) || !input.property || !input.month))
    fail(400,'Choose the property and month to preview.');
  if(submitting && input.action==='save' && !rights.saveStatement) fail(403,'Editing money is required to save.');
  state.properties=await managedProperties(scope);
  const id=input.property??state.properties[0]?.id;
  if(id==null) return state;
  const property=state.property=await visibleBuilding(scope,id);
  const report=state.report=await readRentReview(scope,{property:String(id),month:state.month,kind:'rent'});
  state.history=await q("SELECT id,DATE_FORMAT(period_start,'%Y-%m-%d') first_day,DATE_FORMAT(period_end,'%Y-%m-%d') last_day FROM pm_owner_statements WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY period_end DESC,id DESC LIMIT 24",[...ids,id]);
  state.form={rentSource:'recorded',opening:'0',rent:'',other:'0',expenses:'0',fee:'0',reserve:dollars(property.reserve_cents??0),draw:'0',actual:''};
  if(!submitting) return state;
  for(const key of Object.keys(state.form)) state.form[key]=typeof input[key]==='string'?input[key].slice(0,20):'';
  try {
    const record=calculate(input,report,property);
    const stamp=createHash('sha256').update(JSON.stringify({ids,user:scope.userId,record})).digest('hex');
    if(input.action==='save') {
      if(input.stamp!==stamp) fail(409,'The inputs or rent records changed. Preview again before saving.');
      if(record.rent_source==='recorded' && record.receipt_review.excluded)
        fail(409,'Resolve excluded records or verify the rent manually before saving.');
      return {redirectId:(await saveOwnerStatement(scope,record)).id};
    }
    state.result=record;
    state.stamp=stamp;
  } catch(error) {
    if(!error.crm || ![400,409].includes(error.statusCode)) throw error;
    state.problem={status:error.statusCode,message:error.message};
  }
  return state;
}
