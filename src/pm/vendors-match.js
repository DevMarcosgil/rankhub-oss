import {fail} from '../crm/store.js';

// Use fixed SQL expressions only. Preserve letters, numbers, installment
// suffixes and leading zeros across PM, job bills and company bills.
export const invoiceKey=expr=>{
  if(!/^(?:[a-z]\.invoice_no|\?)$/.test(expr))throw new Error('Invalid invoice field');
  return `LOWER(REGEXP_REPLACE(`+expr+`,'[[:space:]._/-]+',''))`;
};
const sources=[
  ['field_ap','job','Job bill'],
  ['field_company_expenses','company','Company bill'],
  ['pm_vendor_invoices','submission','Other submission'],
];
const condition=type=>type==='submission'?"x.status<>'returned'":"x.kind='bill'";

// The vendor row serializes PM submissions across different orders. Never tell
// a portal user which other property, bill or company expense matched.
export async function reserveNumber(db,keys,vendor,number){
  if(!number.replace(/[\s._/-]/g,''))fail(400,'Enter a vendor invoice number.');
  const v=await db.get('SELECT id FROM books_vendors WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE',
    [...keys,vendor]);
  if(!v)fail(404,'Vendor unavailable.');
  for(const [table,type] of sources){
    const found=await db.get(`SELECT x.id FROM `+table+` x WHERE x.workspace_id=? AND x.project_id=? AND x.vendor_id=?
      AND `+condition(type)+' AND '+invoiceKey('x.invoice_no')+'='+invoiceKey('?')+' LIMIT 1 FOR UPDATE',[...keys,vendor,number]);
    if(found)fail(409,'That vendor invoice number is in use. Check the original and contact the office.');
  }
}

export const conflictColumns=(lock=false)=>sources.map(([table,type])=>`(SELECT x.id FROM `+table+` x
    WHERE x.workspace_id=i.workspace_id AND x.project_id=i.project_id AND x.vendor_id=i.vendor_id AND `+condition(type)+
    (type==='submission'?' AND x.id<>i.id':'')+
    ' AND '+invoiceKey('x.invoice_no')+'='+invoiceKey('i.invoice_no')+' ORDER BY x.id LIMIT 1'+(lock?' FOR UPDATE':'')+
    ') AS duplicate_'+type).join(', ');

export function matchingBills(r){
  return sources.flatMap(([,type,label])=>{
    const id=r['duplicate_'+type];
    return id?[{type,label,id}]:[];
  });
}
