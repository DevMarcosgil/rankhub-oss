import {fail} from '../crm/store.js';

// Only fixed, explicitly approved amounts enter a public listing. No lease
// balances, resident waivers or recurring billing rules are consulted here.
const fields=[
  ['monthly_fee','required_monthly_cents','Required monthly fees'],
  ['one_time_fee','one_time_cents','One-time fees'],
  ['refundable_deposit','refundable_deposit_cents','Refundable deposit'],
  ['application_fee','application_fee_cents','Application fee'],
];
export const costColumns=fields.map(([,column])=>column);
export const costProjection=costColumns.map(column=>'f.'+column).join(',');
export const costKeys=[...costColumns,'monthly_total_cents'];

function cents(value,label){
  if(value===undefined||value==='')return null;
  if(typeof value!=='string'||!/^\d{1,7}(?:\.\d{1,2})?$/.test(value))
    fail(400,label+' must be a dollar amount from 0 to 9,999,999.99 with up to two decimal places. Leave it blank if unknown.');
  const [whole,fraction='']=value.split('.');
  return Number(whole)*100+Number(fraction.padEnd(2,'0'));
}

function monthlyTotal(rent,fees){
  const total=Number(rent)+fees;
  if(!Number.isSafeInteger(total))fail(400,'The monthly total exceeds the supported amount.');
  return total;
}

export function approvedCosts(input){
  const values=fields.map(([key,,label])=>cents(input[key],label));
  if(values.some(c=>c!==null)&&input.confirm_costs!=='yes')
    fail(400,'Confirm the fees and deposit are accurate and approved for public display, including any zero amounts.');
  if(values[0]!=null)monthlyTotal(input.price,values[0]);
  return values;
}

// Preserve the exact order and omission of fields for old offer hashes.
// Unknown is never a zero or a base-rent-only monthly total.
export function disclosedCosts(row){
  const data={};
  for(const column of costColumns){
    if(row[column]!=null)data[column]=Number(row[column]);
  }
  if(data.required_monthly_cents!=null)
    data.monthly_total_cents=monthlyTotal(row.approved_rent,data.required_monthly_cents);
  return data;
}
