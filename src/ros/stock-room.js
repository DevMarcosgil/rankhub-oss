// This is a planning and receiving register for local supplies. External
// purchases, transfers between trucks, invoices and Books remain separate.
import { appsFor } from '../entitlements.js';
import { directOwner } from '../launch/feature-panel.js';
import { fail, idOf, str, txRetry } from '../crm/store.js';
import { fmtQty, qtyMilli } from '../field/stock-core.js';
import { addDays, checkRange } from '../books/financials.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { loadSupplyBoard, applySupplyChange, adjustSupply, supplyQuantity } from './strategy-resources.js';

const path='/ros/grow/stock';
const ids=s=>[s.workspaceId,s.projectId];
const day=()=>new Date().toISOString().slice(0,10);
const nonnegative=n=>n>0n?n:0n;
const roundUp=(n,pack)=>(n+pack-1n)/pack*pack;
const cost=(milli,cents)=>(milli*BigInt(cents)+500n)/1000n;
const pending=order=>['ordered','partial'].includes(order.status);
const text=(v,label,max=100,optional=false)=>{
  const clean=str(v,{min:optional?0:1,max,label});
  if (/[\x00-\x1f\x7f]/.test(clean)) fail(400,label+' must fit on one line.');
  return clean;
};
function days(v,label,min) {
  if (!['string','number'].includes(typeof v) || !/^\d{1,3}$/.test(v) || Number(v)<min || Number(v)>365)
    fail(400,'Enter '+label+' between '+min+' and 365 days.');
  return Number(v);
}
function cents(value) {
  if (typeof value!=='string' || !/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) fail(400,'Use a USD unit cost with up to two decimal places.');
  const [whole,part='']=value.split('.');
  return BigInt(whole)*100n+BigInt(part.padEnd(2,'0'));
}
function date(value,min='1900-01-01',max='9998-12-31') {
  if (typeof value!=='string' || value<min || value>max) fail(400,'Check the order and delivery dates.');
  checkRange(value,value);
  return value;
}
function mapSource(row) {
  return {supplier:row.supplier,supplierSku:row.supplier_sku,unitCostCents:String(row.unit_cost_cents),
    leadDays:row.lead_days,reviewDays:row.review_days,pack:fmtQty(row.pack_milli),minimumOrder:fmtQty(row.minimum_order_milli)};
}
function mapOrder(row,today) {
  const quantity=BigInt(row.quantity_milli), received=BigInt(row.received_milli);
  const total=cost(quantity,row.unit_cost_cents), accrued=cost(received,row.unit_cost_cents);
  return {
    id:Number(row.id),itemId:Number(row.supply_id),supplier:row.supplier,supplierSku:row.supplier_sku,
    reference:row.reference,status:row.status,orderedOn:row.ordered_on,expected:row.expected_on,
    quantity:fmtQty(quantity),received:fmtQty(received),remaining:fmtQty(quantity-received),
    unitCostCents:String(row.unit_cost_cents),totalCostCents:String(total),receivedCostCents:String(accrued),
    openCostCents:pending(row)?String(total-accrued):'0',late:pending(row) && row.expected_on<today,
  };
}
const ordersSql=`SELECT id,supply_id,supplier,supplier_sku,unit_cost_cents,quantity_milli,received_milli,status,reference,
  DATE_FORMAT(ordered_on,'%Y-%m-%d') AS ordered_on,DATE_FORMAT(expected_on,'%Y-%m-%d') AS expected_on
  FROM ros_supply_orders WHERE workspace_id=? AND project_id=?`;

async function history(db,scope,before) {
  const rows=await db.all(`SELECT c.revision,c.resource_key,c.actor_id,c.action,c.created_at,c.delta_milli,
      j.order_id,j.detail,j.receipt_ref,DATE_FORMAT(j.received_on,'%Y-%m-%d') AS received,j.quantity_milli,j.cost_cents,
      a.territory,a.quantity_milli AS held,a.note
    FROM ros_resource_changes c
    LEFT JOIN ros_supply_journal j ON j.workspace_id=c.workspace_id AND j.project_id=c.project_id AND j.revision=c.revision
    LEFT JOIN ros_resource_allocations a ON a.workspace_id=c.workspace_id AND a.project_id=c.project_id AND a.id=c.allocation_id
    WHERE c.workspace_id=? AND c.project_id=? AND c.resource_key LIKE 'stock:%' AND c.revision<?
    ORDER BY c.revision DESC LIMIT 51`,[...ids(scope),before]);
  return rows.map(row=>({
    revision:Number(row.revision),key:row.resource_key,action:row.action,actorId:row.actor_id,at:row.created_at,
    delta:row.delta_milli==null?null:fmtQty(row.delta_milli),orderId:row.order_id==null?null:Number(row.order_id),
    detail:row.detail || row.note || '',territory:row.territory,reference:row.receipt_ref,date:row.received,
    quantity:row.quantity_milli!=null?fmtQty(row.quantity_milli):row.held!=null?fmtQty(row.held):null,
    costCents:row.cost_cents==null?null:String(row.cost_cents),
  }));
}

// Safety minimum and committed demand are additional to the trailing run
// rate. Convert forecasts to whole thousandths before rounding to pack size.
function planItem(item,today) {
  const used=BigInt(item.usedMilli);
  const free=BigInt(item.onHandMilli)-qtyMilli(item.held);
  // A single request is bounded, but the sum of many requests can exceed
  // the largest legal replenishment. Keep the total exact and split drafts.
  const baseline=item.allocations.reduce((n,a)=>a.status==='needed'?n+qtyMilli(a.quantity):n,qtyMilli(item.minimum));
  const supplier=item.source;
  const forecast=days=>(used*BigInt(days)+29n)/30n;
  const leadDemand=supplier?forecast(supplier.leadDays):0n;
  const target=baseline+(supplier?forecast(supplier.leadDays+supplier.reviewDays):0n);
  const position=free+item.incomingMilli;
  const shortage=nonnegative(baseline-free);
  const gap=nonnegative(target-position-item.draftedMilli);
  const reorder=position<=baseline+leadDemand;
  let suggested=0n,split=false;
  if (supplier && reorder && gap && !item.paused) {
    const minimum=qtyMilli(supplier.minimumOrder);
    const pack=qtyMilli(supplier.pack);
    suggested=roundUp(gap>minimum?gap:minimum,pack);
    const maxUnits=BigInt(supplier.unitCostCents)>0n ? 9223372036854775807000n/BigInt(supplier.unitCostCents) : 100000000000000n;
    const largest=(maxUnits>100000000000000n?100000000000000n:maxUnits)/pack*pack;
    if (suggested>largest) { suggested=largest; split=true; }
  }
  return {
    split,used:fmtQty(used),leadDemand:fmtQty(leadDemand),target:fmtQty(target),trigger:fmtQty(baseline+leadDemand),
    incoming:fmtQty(item.incomingMilli),drafted:fmtQty(item.draftedMilli),shortage:fmtQty(shortage),
    low:free<=baseline,reorder,suggested:fmtQty(suggested),estimatedArrival:supplier?addDays(today,supplier.leadDays):null,
    suggestedCostCents:supplier?String(cost(suggested,supplier.unitCostCents)):null,
    onHandCostCents:supplier?String(cost(BigInt(item.onHandMilli),supplier.unitCostCents)):null,
  };
}

// Compare costs, never unlike units. Use current supplier terms for today's
// replacement estimate and the frozen original terms for open orders.
function supplierTotals(items,orders) {
  const vendors=new Map();
  const forName=name=>{
    const key=name.normalize('NFC').toLowerCase();
    if (!vendors.has(key)) vendors.set(key,{name,items:0,late:0,onHandCostCents:0n,
      suggestedCostCents:0n,draftCostCents:0n,incomingCostCents:0n});
    return vendors.get(key);
  };
  for (const item of items) {
    if (!item.source) continue;
    const vendor=forName(item.source.supplier);
    vendor.items++;
    vendor.onHandCostCents+=BigInt(item.onHandCostCents);
    vendor.suggestedCostCents+=BigInt(item.suggestedCostCents);
  }
  for (const order of orders) {
    const vendor=forName(order.supplier);
    if (order.status==='draft') vendor.draftCostCents+=BigInt(order.totalCostCents);
    else vendor.incomingCostCents+=BigInt(order.openCostCents);
    if (order.late) vendor.late++;
  }
  return [...vendors.values()].map(v=>({...v,onHandCostCents:String(v.onHandCostCents),
    suggestedCostCents:String(v.suggestedCostCents),draftCostCents:String(v.draftCostCents),
    incomingCostCents:String(v.incomingCostCents)})).sort((a,b)=>b.late-a.late||a.name.localeCompare(b.name));
}

async function snapshot(db,scope,apps,{summaryOnly=false,before}={}) {
  const board=await loadSupplyBoard(db,scope,apps,false);
  const today=day();
  const keys=ids(scope);
  const sources=await db.all('SELECT * FROM ros_supply_sources WHERE workspace_id=? AND project_id=?',keys);
  const usage=await db.all(`SELECT resource_key,-SUM(delta_milli) AS used_milli FROM ros_resource_changes
    WHERE workspace_id=? AND project_id=? AND action IN ('use','issue') AND delta_milli<0
    AND created_at>=? AND created_at<? GROUP BY resource_key`,[...keys,addDays(today,-29),addDays(today,1)]);
  const rows=await db.all(ordersSql+" AND status IN ('draft','ordered','partial') ORDER BY expected_on,id",keys);
  const items=board.inventory;
  const byKey=new Map();
  for (const item of items) {
    Object.assign(item,{allocations:[],incomingMilli:0n,draftedMilli:0n,usedMilli:'0',source:null,late:0});
    byKey.set(item.key,item);
  }
  for (const row of sources) {
    const item=byKey.get('stock:'+row.supply_id);
    if (item) item.source=mapSource(row);
  }
  for (const row of usage) {
    const item=byKey.get(row.resource_key);
    if (item) item.usedMilli=String(row.used_milli);
  }
  for (const a of board.allocations) byKey.get(a.key)?.allocations.push(a);
  let incomingCost=0n;
  const orders=[];
  for (const row of rows) {
    const item=byKey.get('stock:'+row.supply_id);
    if (!item) continue;
    const order=mapOrder(row,today);
    order.name=item.name;
    order.unit=item.unit;
    orders.push(order);
    if (pending(order)) {
      item.incomingMilli+=BigInt(row.quantity_milli)-BigInt(row.received_milli);
      incomingCost+=BigInt(order.openCostCents);
      if (order.late) item.late++;
    } else item.draftedMilli+=BigInt(row.quantity_milli);
  }
  for (const item of items) {
    Object.assign(item,planItem(item,today));
    delete item.usedMilli;
    delete item.incomingMilli;
    delete item.draftedMilli;
  }
  const summary={items:items.length,shortages:items.filter(i=>i.shortage!=='0').length,
    suggestions:items.filter(i=>i.suggested!=='0').length,openOrders:orders.filter(pending).length,lateOrders:orders.filter(o=>o.late).length,
    incomingCostCents:String(incomingCost)};
  if (summaryOnly) return summary;
  const historyRows=await history(db,scope,before==null?board.revision+1:idOf(before,'History position'));
  const recent=await db.all(ordersSql+" AND status IN ('received','cancelled') ORDER BY id DESC LIMIT 30",keys);
  const closed=recent.map(row=>{
    const order=mapOrder(row,today);
    const item=byKey.get('stock:'+order.itemId);
    return {...order,name:item?.name,unit:item?.unit};
  });
  return {name:board.name,revision:board.revision,today,summary,items,orders,closed,
    suppliers:supplierTotals(items,orders),unpriced:items.filter(i=>!i.source).length,
    suggestedCostCents:String(items.reduce((total,item)=>total+BigInt(item.suggestedCostCents||0),0n)),
    history:historyRows.slice(0,50),before:historyRows.length>50?historyRows[49].revision:null};
}

async function read(scope,options) {
  const apps=await appsFor(scope.workspaceId);
  return txRetry(db=>snapshot(db,scope,apps,options));
}
export const readStockSummary=scope=>read(scope,{summaryOnly:true});
export const readStockRoom=(scope,before)=>read(scope,{before});

async function setSupplier(db,scope,item,input) {
  const supplier=text(input.supplier,'Supplier');
  const sku=text(input.supplierSku,'Supplier SKU',64,true);
  const unitCost=cents(input.cost);
  const lead=days(input.leadDays,'lead time',0), review=days(input.reviewDays,'review period',1);
  const pack=supplyQuantity(input.pack), minimum=supplyQuantity(input.minimumOrder,true);
  if (cost(roundUp(minimum||pack,pack),unitCost)>9223372036854775807n)
    fail(400,'The minimum order cost is too high.');
  if (roundUp(minimum,pack)>100000000000000n) fail(400,'The minimum order cannot fit a valid whole pack.');
  await db.run(`INSERT INTO ros_supply_sources
    (workspace_id,project_id,supply_id,supplier,supplier_sku,unit_cost_cents,lead_days,review_days,pack_milli,minimum_order_milli)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE supplier=VALUES(supplier),supplier_sku=VALUES(supplier_sku),
      unit_cost_cents=VALUES(unit_cost_cents),lead_days=VALUES(lead_days),review_days=VALUES(review_days),
      pack_milli=VALUES(pack_milli),minimum_order_milli=VALUES(minimum_order_milli)`,
    [...ids(scope),item.id,supplier,sku,String(unitCost),lead,review,String(pack),String(minimum)]);
  return {key:item.key,detail:supplier+' · '+sku+' · lead '+lead+' days · review '+review+' days · pack '+fmtQty(pack)+' · minimum '+fmtQty(minimum),costCents:unitCost};
}

async function draft(db,scope,item,input) {
  if (item.paused) fail(409,'Resume the supply on the resource board first.');
  const source=await db.get('SELECT * FROM ros_supply_sources WHERE workspace_id=? AND project_id=? AND supply_id=?',[...ids(scope),item.id]);
  if (!source) fail(409,'Set supplier terms first.');
  const quantity=supplyQuantity(input.quantity);
  if (quantity<BigInt(source.minimum_order_milli) || quantity%BigInt(source.pack_milli)!==0n)
    fail(400,'Meet the supplier minimum and use whole packs.');
  if (cost(quantity,source.unit_cost_cents)>9223372036854775807n)
    fail(400,'Split this draft so each cost fits the supported range.');
  const row=await db.run(`INSERT INTO ros_supply_orders
    (workspace_id,project_id,supply_id,supplier,supplier_sku,unit_cost_cents,quantity_milli,status)
    VALUES (?,?,?,?,?,?,?,'draft')`,[...ids(scope),item.id,source.supplier,source.supplier_sku,source.unit_cost_cents,String(quantity)]);
  return {key:item.key,orderId:row.insertId,detail:source.supplier,quantity,costCents:cost(quantity,source.unit_cost_cents)};
}

async function changeOrder(db,scope,board,input) {
  const today=day();
  const orderId=idOf(input.orderId,'Order');
  const where=[...ids(scope),orderId];
  const row=await db.get(ordersSql+' AND id=? FOR UPDATE',where);
  if (!row) fail(404,'Order not found.');
  const key='stock:'+row.supply_id;
  const item=board.inventory.find(i=>i.key===key);
  if (!item) fail(404,'Supply not found.');
  const order=mapOrder(row,today);
  const open=pending(order);
  if (!open && order.status!=='draft') fail(409,'This order is closed.');
  const balance=BigInt(row.quantity_milli)-BigInt(row.received_milli);
  if (input.action==='cancel') {
    const detail=text(input.reason,'Reason',240);
    await db.run(`UPDATE ros_supply_orders SET status='cancelled'
      WHERE workspace_id=? AND project_id=? AND id=?`,where);
    return {key,orderId,quantity:balance,detail};
  }
  if (input.action==='record') {
    if (open) fail(409,'This order was already recorded.');
    const reference=text(input.reference,'External order reference');
    const ordered=date(input.orderedOn,'1900-01-01',today), expected=date(input.expected,ordered);
    await db.run(`UPDATE ros_supply_orders SET status='ordered',reference=?,ordered_on=?,expected_on=?
      WHERE workspace_id=? AND project_id=? AND id=?`,[reference,ordered,expected,...where]);
    return {key,orderId,quantity:balance,detail:reference+' · '+ordered+' → '+expected,costCents:BigInt(order.totalCostCents)};
  }
  if (!open) fail(409,'Record an external order before receiving or rescheduling it.');
  if (input.action==='reschedule') {
    const expected=date(input.expected,order.orderedOn);
    const reason=text(input.reason,'Reason',240);
    await db.run('UPDATE ros_supply_orders SET expected_on=? WHERE workspace_id=? AND project_id=? AND id=?',[expected,...where]);
    return {key,orderId,detail:order.expected+' → '+expected+' · '+reason};
  }
  const quantity=supplyQuantity(input.quantity);
  if (quantity>balance) fail(409,'Received quantity exceeds the remaining order.');
  const receivedOn=date(input.date,order.orderedOn,today);
  const receipt=text(input.reference,'Receipt reference');
  const next=BigInt(row.received_milli)+quantity;
  // Round cumulative costs, then take the difference. Two half-unit receipts
  // on a $1.01 item must total 101 cents, even if they arrive weeks apart.
  const costCents=cost(next,row.unit_cost_cents)-BigInt(order.receivedCostCents);
  await adjustSupply(db,ids(scope),item,quantity);
  await db.run(`UPDATE ros_supply_orders SET received_milli=?,status=?
    WHERE workspace_id=? AND project_id=? AND id=?`,[String(next),quantity===balance?'received':'partial',...where]);
  return {key,orderId,quantity,delta:quantity,detail:order.supplier,receipt,receivedOn,costCents};
}

async function adjust(db,scope,board,input) {
  const {action}=input;
  if (['record','receive','cancel','reschedule'].includes(action)) return changeOrder(db,scope,board,input);
  if (['supplier','issue','draft'].includes(action)) {
    const item=board.inventory.find(i=>i.key===input.key);
    if (!item) fail(404,'Supply not found.');
    if (action==='supplier') return setSupplier(db,scope,item,input);
    if (action==='draft') return draft(db,scope,item,input);
    const quantity=supplyQuantity(input.quantity);
    if (quantity>BigInt(item.availableMilli)) fail(409,'Only unreserved, available stock can be issued.');
    await adjustSupply(db,ids(scope),item,-quantity);
    return {key:item.key,quantity,delta:-quantity,detail:text(input.reason,'Use or destination',240)};
  }
  const result=await applySupplyChange(db,scope,board,input);
  if (action==='count') result.detail=text(input.reason,'Count reason',240);
  return result;
}

const sqlNumber=n=>n==null?null:String(n);
async function recordChange(db,scope,board,input){
  const action=text(input.action,'Action',16);
  const event=await adjust(db,scope,board,{...input,action});
  const revision=board.revision+1;
  await db.run(`INSERT INTO ros_resource_changes
    (workspace_id,project_id,revision,actor_id,action,resource_key,allocation_id,delta_milli)
    VALUES (?,?,?,?,?,?,?,?)`,[...ids(scope),revision,scope.userId,action,event.key,event.id??null,sqlNumber(event.delta)]);
  if (event.detail) await db.run(`INSERT INTO ros_supply_journal
    (workspace_id,project_id,revision,order_id,detail,receipt_ref,received_on,quantity_milli,cost_cents)
    VALUES (?,?,?,?,?,?,?,?,?)`,[...ids(scope),revision,event.orderId??null,event.detail,event.receipt??null,
      event.receivedOn??null,sqlNumber(event.quantity),sqlNumber(event.costCents)]);
  return {revision,action,event};
}

// The caller checks direct owner access and locks the project before reading
// the property and order. Journal the reservation and optional purchase draft
// in the same transaction as the property link. Nothing is sent to suppliers.
export async function workOrderSupplyIn(db,scope,apps,input){
  const board=await loadSupplyBoard(db,scope,apps,true,input.id);
  if(String(board.revision)!==text(input.revision,'Revision',18)) fail(409,'Stock changed. Review the latest counts and try again.');
  let action=input.action;
  if(action==='reserve'){
    const item=board.inventory.find(i=>i.key===input.key);
    if(!item) fail(404,'Supply not found.');
    if(item.paused) fail(409,'Resume this item before reserving supplies.');
    if(supplyQuantity(input.quantity)>BigInt(item.availableMilli)) action='need';
  } else if(!['fill','release','use'].includes(action)) fail(400,'Choose a part action.');
  const {event}=await recordChange(db,scope,board,{...input,action});
  let draftOrderId=null;
  if(input.auto && ['need','reserve','use'].includes(action)){
    const updated=await snapshot(db,scope,apps);
    const item=updated.items.find(i=>i.key===event.key);
    if(item.suggested!=='0'){
      const next=await recordChange(db,scope,{revision:updated.revision,inventory:updated.items},
        {action:'draft',key:item.key,quantity:item.suggested});
      draftOrderId=next.event.orderId;
    }
  }
  return {allocationId:event.id,action,draftOrderId};
}

export async function changeStockRoom(scope,input={}) {
  const apps=await appsFor(scope.workspaceId);
  try {
    return await txRetry(async db=>{
      const board=await loadSupplyBoard(db,scope,apps,true);
      if (String(board.revision)!==text(input.revision,'Revision',18)) fail(409,'The board changed. Review the latest counts and try again.');
      const {revision,action,event}=await recordChange(db,scope,board,input);
      return {revision,action,key:event.key,orderId:event.orderId??null};
    });
  } catch (err) {
    if (err.code==='ER_DUP_ENTRY') fail(409,'That order or receipt reference was already recorded. Check history.');
    throw err;
  }
}

export function mountStockRoom(app) {
  const owner=async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    if (!directOwner(req.auth) || req.ros?.role?.costData===false || req.packScope?.canMoney===false)
      return reply.code(403).send({error:'owner_cost_access_required'});
    if (req.query.project!==String(req.packScope.projectId)) return reply.code(404).send({error:'project_not_found'});
  };
  async function page(req,reply,error='') {
    const projectId=req.packScope.projectId;
    const view=await readStockRoom(req.packScope,req.query.before);
    if (req.query.format==='json') return reply.send({view});
    return reply.view('ros/page-stock-room.ejs',{
      ...await ownerGrowShell(req,projectId),view,projectId,error,saved:req.query.saved==='1'&&!error,
    });
  }
  app.get(path,{preHandler:owner},async(req,reply)=>page(req,reply));
  app.post(path,{preHandler:owner},async(req,reply)=>{
    try {
      const result=await changeStockRoom(req.packScope,req.body||{});
      if (req.query.format==='json') return reply.send(result);
      const target=['record','draft','reschedule'].includes(result.action)?'order-'+result.orderId:result.key;
      return reply.redirect(path+'?project='+req.packScope.projectId+'&saved=1#'+target,303);
    } catch(error) {
      if (!error.crm) throw error;
      reply.code(error.statusCode);
      if ([400,409].includes(error.statusCode) && req.headers.accept?.includes('text/html')) return page(req,reply,error.message);
      return reply.send({error:error.message});
    }
  });
}
