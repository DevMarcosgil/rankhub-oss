import {q} from '../db.js';
import {fail,str,activity,txRetry} from '../crm/store.js';
import {businessDay,fmtDate,dateOf,writeLog} from '../field/store.js';
import {insertWorkOrder} from '../field/work-orders.js';
import {fmtQty} from '../field/stock-core.js';
import {readStockRoom,workOrderSupplyIn} from '../ros/stock-room.js';
import {createPropertyJobIn} from './properties.js';
import {contactsOf} from './contacts.js';
import {propertyFilterSql,requirePropertyAccess} from './access.js';
import {nextPeriod,dueOnFor,addDays} from './leases.js';
import {validId} from './operations-access.js';

const scoped='workspace_id=? AND project_id=? AND property_id=?';
const required=(v,label,max=500)=>str(v,{label,max,min:1});
const id=v=>{
  if(!validId(v)) fail(400,'Choose a valid record.');
  return Number(v);
};
const day=v=>{
  const value=dateOf(required(v,'Date',10));
  if(value<'1900-01-01'||value>'9998-12-31') fail(400,'Choose a valid date.');
  return value;
};
function plan(input){
  const months=id(input.months);
  if(months>12) fail(400,'Choose a service interval of 1 to 12 months.');
  return {months,due:day(input.due),task:required(input.task,'Service task')};
}
function nextDate(date,months){
  let period=date.slice(0,7);
  for(let i=0;i<months;i++) period=nextPeriod(period);
  return dueOnFor(period,date.slice(-2));
}
const stockMoves=['reserve','release','use','fill'];
const links=`SELECT l.id,l.work_order_id,l.draft_order_id,a.id AS allocation,a.name,a.unit,a.quantity_milli,a.status,a.closed_at
  FROM pm_equipment_parts l JOIN ros_resource_allocations a ON a.workspace_id=l.workspace_id AND a.project_id=l.project_id AND a.id=l.allocation_id
  WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.equipment_id=?`;
const orderSql=`SELECT w.id,w.status FROM field_work_orders w JOIN field_jobs j ON j.workspace_id=w.workspace_id
  AND j.project_id=w.project_id AND j.id=w.job_id WHERE w.workspace_id=? AND w.project_id=? AND j.property_id=?
  AND w.id=? AND j.unit_id<=>? AND j.archived_at IS NULL AND j.deleted_at IS NULL`;
const props=`SELECT id,name FROM pm_properties WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND status<>'inactive'`;
const activeOwner=`SELECT c.id,c.name FROM pm_ownerships o JOIN crm_contacts c
  ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
  WHERE o.workspace_id=? AND o.project_id=? AND o.property_id=? AND o.to_on IS NULL
  AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
  ORDER BY o.pct_bp DESC,o.id LIMIT 1`;

async function logEvent(db,scope,keys,action,{wo=null,date=businessDay().date,due,summary,vendor=''}){
  await db.run(`INSERT INTO pm_equipment_events (workspace_id,project_id,property_id,equipment_id,work_order_id,action,
      event_date,next_due,summary,vendor,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,
    [...keys,wo,action,date,due,summary,vendor,scope.userId]);
  await activity(db,scope,'pm.equipment.'+action,keys[3],'Equipment updated.');
  await writeLog(db,scope,null,'property','Equipment updated.');
}

async function register(db,scope,keys,input){
  const {months,due,task}=plan(input);
  const unit=input.unit?id(input.unit):null;
  if(unit&&!await db.get(`SELECT id FROM pm_units WHERE ${scoped} AND id=? FOR UPDATE`,[...keys,unit])) fail(404,'Unit not found.');
  const result=await db.run(`INSERT INTO pm_equipment
    (workspace_id,project_id,property_id,unit_id,asset_tag,name,model,location,task,next_due,cadence_months,created_by,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,[...keys,unit,required(input.reference,'Tag',80),required(input.name,'Name',140),
    str(input.model,{max:140}),str(input.location),task,due,months,scope.userId]);
  await logEvent(db,scope,[...keys,result.insertId],'register',{due,summary:task});
  return result.insertId;
}

async function partChange(db,scope,apps,keys,row,order,input){
  const action=input.action,wo=row.work_order_id;
  if(!wo||action!=='release'&&(!order||['declined','canceled'].includes(order.status))) fail(409,'Choose an active work order.');
  const allocation=action==='reserve'?null:id(input.allocation);
  if(allocation&&!await db.get(`SELECT id FROM pm_equipment_parts WHERE ${scoped}
      AND equipment_id=? AND work_order_id=? AND allocation_id=? FOR UPDATE`,[...keys,wo,allocation])) fail(404,'Reservation not found.');
  const result=await workOrderSupplyIn(db,scope,apps,{action,id:allocation,key:input.key,quantity:input.quantity,
    revision:input.stockRevision,auto:input.auto==='1',territory:'Property #'+row.property_id,note:'Work order #'+wo+' · '+row.asset_tag});
  const {allocationId,draftOrderId}=result;
  if(!allocation) await db.run(`INSERT INTO pm_equipment_parts (workspace_id,project_id,property_id,equipment_id,work_order_id,allocation_id,draft_order_id)
    VALUES (?,?,?,?,?,?,?)`,[...keys,wo,allocationId,draftOrderId]);
  await logEvent(db,scope,keys,result.action,{wo,due:fmtDate(row.next_due),
    summary:'Allocation #'+allocationId+(draftOrderId?' · Replenishment draft #'+draftOrderId:'')});
}

export async function equipmentChange(scope,apps,input,stock){
  const property=id(input.property);
  await requirePropertyAccess(scope,property);
  const keys=[scope.workspaceId,scope.projectId,property];
  const action=required(input.action,'Action',16);
  const supplies=stockMoves.includes(action);
  if(supplies&&!stock) fail(403,'Owner access to Field supplies is required.');
  try{
    return await txRetry(async db=>{
      if(supplies&&!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',keys.slice(0,2))) fail(404,'Business not found.');
      if(!await db.get(props+' AND id=? FOR UPDATE',keys)) fail(404,'Property not found.');
      if(action==='register') return register(db,scope,keys,input);
      const asset=id(input.asset),ref=[...keys,asset];
      const row=await db.get(`SELECT * FROM pm_equipment WHERE ${scoped} AND id=? FOR UPDATE`,ref);
      if(!row) fail(404,'Equipment not found.');
      if(row.retired_at||row.revision!==id(input.revision)) fail(409,'This record has changed. Refresh it before continuing.');
      const wo=row.work_order_id;
      const order=wo?await db.get(orderSql+' FOR UPDATE',[...keys,wo,row.unit_id]):null;
      if(supplies){
        await partChange(db,scope,apps,ref,row,order,input);
        return asset;
      }
      let due=fmtDate(row.next_due),months=row.cadence_months,task=row.task;
      let linked=wo,summary=task,date=businessDay().date,vendor='';
      if(action==='draft'){
        if(wo) fail(409,'Resolve the current order before making another.');
        // Ownership can change while the form is open. Resolve the default under the
        // property lock, then let the job service recheck contact visibility.
        const supplied=input.contact_id!=null&&input.contact_id!=='';
        const contact=supplied
          ? (await db.get(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=?
              AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL FOR UPDATE`,
            [scope.workspaceId,scope.projectId,id(input.contact_id)]))?.id
          : (await db.get(activeOwner+' FOR UPDATE',keys))?.id;
        if(!supplied&&input.ownerShown!==undefined&&String(input.ownerShown)!==String(contact??''))
          fail(409,'The default job contact changed. Refresh the equipment record and check the owner before drafting.');
        if(supplied&&!contact) fail(404,'Contact not found.');
        if(!contact) fail(400,'Choose a job contact. A company owner alone cannot be the contact for this visit.');
        const job=await createPropertyJobIn(db,scope,{property_id:property,unit_id:row.unit_id,contact_id:contact,
          type:'Maintenance',description:task,anchor_on:due});
        const draft=await insertWorkOrder(db,scope,job,{title:'Service · '+row.name,instructions:task+'\nTarget date '+due,
          show_customer:'0',show_costs:'0',create_event:'0',request_approval:'0'});
        linked=draft.id;
      } else {
        if(wo&&action!=='detach'&&!(action==='service'&&order?.status==='done')) fail(409,'Complete or cancel the work order in Field first.');
        if(wo&&await db.get(links+' AND l.work_order_id=? AND a.closed_at IS NULL LIMIT 1 FOR UPDATE',[...ref,wo]))
          fail(409,'Use or release the reserved supplies before closing this visit.');
        if(action==='service'){
          summary=required(input.summary,'Service notes');
          date=day(input.date);
          const last=await db.get(`SELECT MAX(event_date) latest FROM pm_equipment_events WHERE ${scoped} AND equipment_id=? AND action='service'`,ref);
          if(date>businessDay().date||date<fmtDate(last.latest)) fail(400,'Check the service date against the last service and today.');
          vendor=str(input.vendor,{max:160});
          due=nextDate(date,months);
          linked=null;
        } else if(action==='reschedule'){
          due=day(input.due);
          if(due<businessDay().date) fail(400,'Choose today or a future service date.');
          if(due===fmtDate(row.next_due)) fail(409,'This service date is already on the calendar.');
        } else if(action==='plan'){
          ({due,months,task}=plan(input));
          summary=task;
        } else if(action==='retire'||action==='detach'){
          if(action==='detach'&&(!wo||order&&!['canceled','declined'].includes(order.status))) fail(409,'Only canceled or unavailable work orders can be detached.');
          linked=null;
          summary=required(input.summary,'Reason');
        } else fail(400,'Choose an equipment action.');
      }
      await db.run(`UPDATE pm_equipment SET task=?,next_due=?,cadence_months=?,work_order_id=?,revision=revision+1,
        retired_at=IF(?=1,NOW(3),NULL) WHERE ${scoped} AND id=?`,[task,due,months,linked,action==='retire'?1:0,...ref]);
      await logEvent(db,scope,ref,action==='reschedule'?'plan':action,{wo:wo??linked,date,due,summary,vendor});
      return asset;
    });
  }catch(e){
    if(e.errno===1062) fail(409,'This tag or allocation already exists. Check existing records.');
    throw e;
  }
}

export async function equipmentData(scope,input,stock){
  const ids=[scope.workspaceId,scope.projectId];
  const vis=await propertyFilterSql(scope,'id');
  const properties=await q(props+vis.sql+' ORDER BY name,id',[...ids,...vis.args]);
  const propertyId=input.property===undefined?null:id(input.property);
  const property=properties.find(p=>p.id===propertyId);
  if(propertyId&&!property) fail(404,'Property not found.');
  const today=businessDay().date;
  const selected=property?[property.id]:properties.map(p=>p.id);
  const units=selected.length?await q('SELECT id,label,property_id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id IN (?) ORDER BY label,id',[...ids,selected]):[];
  const rows=selected.length?await q('SELECT * FROM pm_equipment WHERE workspace_id=? AND project_id=? AND property_id IN (?) ORDER BY next_due,id',[...ids,selected]):[];
  for(const row of rows){
    row.due=fmtDate(row.next_due);
    row.property=properties.find(p=>p.id===row.property_id)?.name;
    row.unit=units.find(u=>u.id===row.unit_id)?.label;
  }
  const model={properties,property,units,rows,today,upcoming:addDays(today,30),machine:null,stock};
  if(input.asset===undefined) return model;
  const asset=rows.find(r=>r.id===id(input.asset));
  if(!property||!asset) fail(404,'Equipment not found.');
  const keys=[...ids,property.id,asset.id];
  const wo=asset.work_order_id;
  const order=wo?(await q(orderSql,[...ids,property.id,wo,asset.unit_id]))[0]:null;
  const events=await q(`SELECT * FROM pm_equipment_events WHERE ${scoped} AND equipment_id=? ORDER BY id DESC`,keys);
  const parts=stock?await q(links+' ORDER BY l.id DESC',keys):[];
  const room=wo&&stock?await readStockRoom(scope):null;
  const draft=!wo&&!asset.retired_at;
  const owner=draft?(await q(activeOwner,[...ids,property.id]))[0]:null;
  const findContact=typeof input.findContact==='string'?input.findContact.trim().slice(0,160):'';
  const matches=draft?await contactsOf(scope,{find:findContact,picker:true}):[];
  const picker={findContact,contacts:matches.slice(0,50),moreContacts:matches.length>50};
  return {...model,...picker,machine:asset,order,owner,events:stock?events:events.filter(e=>!stockMoves.includes(e.action)&&e.action!=='need'),room,parts,fmtQty};
}
