import {q} from '../db.js';
import {txRetry,fail,str} from '../crm/store.js';
import {businessDay,centsOf,dateOf} from '../field/store.js';
import {consumeRateLimit} from '../security.js';
import {seal,unseal} from '../vault.js';
import {validId} from './operations-access.js';
import {parseInvoice} from './vendors-parse.js';
import {captureOrders,saveVendorInvoice} from './vendors.js';

const bind=s=>['pm-invoice-preview',s.workspaceId,s.projectId,s.userId].join(':');
const required=(value,label,max)=>str(value,{label,min:1,max});

async function reviewed(s,input,today){
  let ticket;
  try{
    ticket=unseal(required(input.ticket,'Preview',8000),bind(s));
  }catch{fail(400,'Open a fresh invoice preview before continuing.');}
  if(ticket.expires<Date.now()) fail(409,'This preview expired. Read the invoice again.');
  const number=required(input.number,'Invoice number',60);
  const amount=centsOf(required(input.amount,'Invoice amount',18));
  const date=dateOf(required(input.date,'Invoice date',10));
  const due=dateOf(str(input.due,{max:10}),'Due date');
  const summary=required(input.summary,'Work completed',1800);
  const reference=required(input.reference,'Source reference',160);
  if(!amount||date<'1900-01-01'||date>today||(due&&due<date)||input.confirm!=='1'||!/^[a-z0-9][a-z0-9./_-]*$/i.test(number))
    fail(400,'Verify the invoice number, positive amount, invoice and due dates and confirmation.');
  return txRetry(async db=>{
    const [order]=await captureOrders(db,s,ticket.order.id);
    if(!order||JSON.stringify(order)!==JSON.stringify(ticket.order))
      fail(409,'The assignment or invoice changed. Check the latest vendor invoices.');
    const capture={reference,due,staffId:s.userId,method:ticket.method,hash:ticket.hash};
    return saveVendorInvoice(db,s,{id:order.link_id,vendor_id:order.vendor_id,property_id:order.property_id},order,
      {number,amount,date,evidence:{summary,capture}});
  });
}

export async function vendorCapture({scope,post,input,base}){
  const today=businessDay().date;
  if(post&&input.action==='save'){
    const invoice=await reviewed(scope,input,today);
    return {redirect:base+'&invoice='+invoice};
  }
  const orders=await captureOrders({all:q},scope);
  const result={captureMode:true,invoice:null,orders,today,draft:null};
  if(!post) return result;
  if(input.action!=='extract'||!validId(input.order)) fail(400,'Choose an assigned order to read this invoice.');
  const order=orders.find(r=>r.id===Number(input.order));
  if(!order) fail(404,'Choose an available vendor assignment.');
  if(!await consumeRateLimit('pm-read-invoice:'+scope.userId,{limit:20,seconds:900})) fail(429,'Please try again in 15 minutes.');
  const draft=await parseInvoice(input);
  const ticket=JSON.stringify(seal({order,method:draft.method,hash:draft.hash,expires:Date.now()+900000},bind(scope)));
  return {...result,draft,order,ticket};
}
