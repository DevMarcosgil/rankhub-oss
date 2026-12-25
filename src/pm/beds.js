import {tx,fail,activity} from '../crm/store.js';
import {businessDay,centsOf,fmtDate,retryTx,writeLog} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {lockUnitRow} from './inspections.js';
import {insertUnit} from './properties.js';
import {createLeaseIn} from './leases.js';
import {requireClearUnit} from './beds-access.js';

const keys=scope=>[scope.workspaceId,scope.projectId];
function record(value,label){
  if(!validId(value)) fail(400,'Choose a '+label+'.');
  return Number(value);
}
function confirmed(input){
  if(input.confirm!=='1') fail(400,'Review the change and check the confirmation box.');
}
function revision(unit,input){
  if(!validId(input.revision) || Number(unit.revision)!==Number(input.revision))
    fail(409,'This room changed. Refresh Student housing to check its status.');
}
function amount(value){
  const cents=centsOf(value,'Monthly rent');
  if(!cents) fail(400,'Monthly rent must be more than zero.');
  return cents;
}
async function roomForUpdate(db,scope,input){
  const unit=await lockUnitRow(db,scope,record(input.room,'room'));
  const property=await db.get(`SELECT kind,status FROM pm_properties
    WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE`,[...keys(scope),unit.property_id]);
  if(!property || property.kind!=='residential' || !['managed','both'].includes(property.status))
    fail(409,'Choose a managed residential property.');
  const nested=await db.get(`SELECT id FROM pm_beds WHERE workspace_id=? AND project_id=?
    AND unit_id=? FOR UPDATE`,[...keys(scope),unit.id]);
  if(nested) fail(409,'Choose a whole unit. An individual bed cannot be split.');
  return unit;
}
async function children(db,scope,room){
  return db.all(`SELECT b.slot,b.unit_id,b.enabled,u.status FROM pm_beds b JOIN pm_units u
    ON u.id=b.unit_id AND u.workspace_id=b.workspace_id AND u.project_id=b.project_id AND u.property_id=b.property_id
    WHERE b.workspace_id=? AND b.project_id=? AND b.property_id=? AND b.parent_unit_id=?
    ORDER BY b.slot FOR UPDATE`,[...keys(scope),room.property_id,room.id]);
}
async function setRoomMode(db,scope,room,split,count){
  const next=split?'offline':'vacant';
  await db.run(`UPDATE pm_units SET status=?,revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?`,
    [next,...keys(scope),room.id]);
  const event=split?'split':'restored';
  const text=split?'Set up '+count+' beds in unit '+room.label:'Restored whole unit '+room.label;
  await writeLog(db,scope,null,'property',text);
  await activity(db,scope,'pm.beds.'+event,room.id,text);
  return {room:Number(room.id),split};
}

// Preserve whole-unit history. A later split reuses its original bed IDs and
// QR links, including after a capacity reduction and subsequent expansion.
export async function splitRoom(scope,input){
  confirmed(input);
  if(!validId(input.count) || Number(input.count)<2 || Number(input.count)>26)
    fail(400,'Choose between 2 and 26 beds.');
  const count=Number(input.count);
  const rate=amount(input.rate);
  return retryTx(async db=>{
    const room=await roomForUpdate(db,scope,input);
    revision(room,input);
    if(room.status!=='vacant') fail(409,'Choose a vacant room.');
    if(room.label.length>32) fail(400,'Shorten the unit label to 32 characters before adding beds.');
    await requireClearUnit(db,scope,room.id);
    const known=await children(db,scope,room);
    if(known.some(row=>row.enabled)) fail(409,'This room is already rented by the bed.');
    const totals=await db.get(`SELECT COUNT(*) n FROM pm_units WHERE workspace_id=? AND project_id=?
      AND property_id=? FOR UPDATE`,[...keys(scope),room.property_id]);
    if(Number(totals.n)+Math.max(0,count-known.length)>500)
      fail(409,'These beds would exceed 500 unit records on the property.');
    for(let slot=1;slot<=count;slot++){
      const existing=known.find(row=>Number(row.slot)===slot);
      if(existing){
        await requireClearUnit(db,scope,existing.unit_id);
        await db.run(`UPDATE pm_units SET status='vacant',market_rent_cents=?,revision=revision+1
          WHERE workspace_id=? AND project_id=? AND id=?`,[rate,...keys(scope),existing.unit_id]);
        await db.run(`UPDATE pm_beds SET enabled=1,changed_by=? WHERE workspace_id=? AND project_id=? AND unit_id=?`,
          [scope.userId,...keys(scope),existing.unit_id]);
      }else{
        const unit=await insertUnit(db,scope,room.property_id,{label:room.label+' · Bed '+String.fromCharCode(64+slot),market_rent:input.rate});
        await db.run(`INSERT INTO pm_beds (workspace_id,project_id,property_id,parent_unit_id,unit_id,slot,changed_by)
          VALUES (?,?,?,?,?,?,?)`,[...keys(scope),room.property_id,room.id,unit.id,slot,scope.userId]);
      }
    }
    return setRoomMode(db,scope,room,true,count);
  });
}
export async function restoreRoom(scope,input){
  confirmed(input);
  return retryTx(async db=>{
    const room=await roomForUpdate(db,scope,input);
    revision(room,input);
    const beds=(await children(db,scope,room)).filter(row=>row.enabled);
    if(!beds.length || room.status!=='offline') fail(409,'This room is no longer rented by the bed.');
    for(const bed of beds){
      await requireClearUnit(db,scope,bed.unit_id);
      if(!['vacant','offline'].includes(bed.status)) fail(409,'Resolve occupied beds and turnovers before restoring this whole unit.');
      await db.run(`UPDATE pm_units SET status='offline',revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?`,
        [...keys(scope),bed.unit_id]);
    }
    await db.run(`UPDATE pm_beds SET enabled=0,changed_by=? WHERE workspace_id=? AND project_id=?
      AND parent_unit_id=? AND enabled=1`,[scope.userId,...keys(scope),room.id]);
    return setRoomMode(db,scope,room,false,beds.length);
  });
}

// Never add a requested roommate to the first lease. Both drafts and the
// staff attestation succeed together, or no resident, party or lease is saved.
export async function draftBedLeases(scope,input){
  const first=record(input.bed,'bed');
  const pair=Boolean(input.partner);
  const second=pair?record(input.partner,'second bed'):null;
  if(first===second) fail(400,'Choose two different beds.');
  if(pair && input.mutual!=='1') fail(400,'Confirm that both residents requested the match.');
  if(!pair && [input.partner_contact_id,input.partner_name,input.partner_email,input.partner_rent,input.partner_deposit,input.mutual].some(Boolean))
    fail(400,'Choose a second bed or clear the roommate details.');
  const make=(id,contact,name,email,rent,deposit)=>{
    if(!contact && !String(name||'').trim()) fail(400,'Choose each resident or enter a new name.');
    if(contact) record(contact,'resident');
    amount(rent);
    return {unit_id:id,tenant_contact_id:contact,new_contact_name:name,new_contact_email:email,
      start_on:input.start_on,end_on:input.end_on,due_day:input.due_day,rent,deposit};
  };
  const terms=[make(first,input.tenant_contact_id,input.new_contact_name,input.new_contact_email,input.rent,input.deposit)];
  if(pair) terms.push(make(second,input.partner_contact_id,input.partner_name,input.partner_email,input.partner_rent,input.partner_deposit));
  return retryTx(async db=>{
    const room=await roomForUpdate(db,scope,input);
    const beds=await children(db,scope,room);
    const leases=[];
    for(const term of terms){
      const bed=beds.find(b=>Number(b.unit_id)===term.unit_id && b.enabled);
      if(!bed) fail(404,'Bed not found in this room.');
      leases.push(await createLeaseIn(db,scope,term));
    }
    if(pair){
      const residents=await db.all(`SELECT contact_id,lease_id FROM pm_lease_parties
        WHERE workspace_id=? AND project_id=? AND lease_id IN (?,?) AND role='tenant' ORDER BY lease_id`,
        [...keys(scope),leases[0].id,leases[1].id]);
      if(residents.length!==2 || residents[0].contact_id===residents[1].contact_id)
        fail(409,'Choose two different residents.');
      await db.run(`INSERT INTO pm_bed_matches (workspace_id,project_id,property_id,parent_unit_id,first_lease_id,
        second_lease_id,first_contact_id,second_contact_id,confirmed_by) VALUES (?,?,?,?,?,?,?,?,?)`,
        [...keys(scope),room.property_id,room.id,leases[0].id,leases[1].id,residents[0].contact_id,residents[1].contact_id,scope.userId]);
      await activity(db,scope,'pm.beds.matched',room.id,'Mutual roommate request confirmed for leases #'+leases[0].id+' and #'+leases[1].id);
    }
    return {room:Number(room.id),leases};
  });
}

// Shared by the two layouts. A draft holds its bed but never counts as a
// resident. A past-end agreement stays unavailable until staff close it.
export async function bedBoard(scope){
  const vis=await propertyFilterSql(scope,'p.id');
  const today=businessDay().date;
  const rows=await tx(db=>db.all(`SELECT p.id property_id,p.name,u.id,u.label,u.revision,u.status,u.market_rent_cents,
    b.parent_unit_id,b.slot,l.id lease_id,l.status lease_status,l.start_on,l.end_on,l.move_out_on,l.activated_at,
    COALESCE((SELECT s.rent_cents FROM pm_rent_steps s WHERE s.workspace_id=l.workspace_id AND s.project_id=l.project_id
      AND s.lease_id=l.id AND s.effective_on<=? ORDER BY s.effective_on DESC LIMIT 1),l.rent_cents) rent,
    (SELECT c.name FROM pm_lease_parties x JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=x.workspace_id
      AND c.project_id=x.project_id WHERE x.workspace_id=l.workspace_id AND x.project_id=l.project_id
      AND x.lease_id=l.id AND x.role='tenant' ORDER BY x.id LIMIT 1) resident,
    (SELECT t.status FROM pm_turnovers t WHERE t.workspace_id=u.workspace_id AND t.project_id=u.project_id
      AND t.unit_id=u.id AND t.status<>'leased' ORDER BY t.id DESC LIMIT 1) turn_status
    FROM pm_units u JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id
    LEFT JOIN pm_beds b ON b.unit_id=u.id AND b.property_id=p.id AND b.workspace_id=u.workspace_id AND b.project_id=u.project_id
    LEFT JOIN pm_leases l ON l.workspace_id=u.workspace_id AND l.project_id=u.project_id AND l.unit_id=u.id AND l.property_id=p.id
      AND l.id=(SELECT x.id FROM pm_leases x WHERE x.workspace_id=u.workspace_id AND x.project_id=u.project_id
        AND x.unit_id=u.id AND x.status<>'ended' ORDER BY x.status='draft',x.id LIMIT 1)
    WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL AND p.kind='residential'
      AND p.status IN ('managed','both') AND (b.enabled IS NULL OR b.enabled=1)${vis.sql}
    ORDER BY p.name,p.id,u.label,u.id`,[today,...keys(scope),...vis.args]));
  const parents=new Map(),candidates=[];
  for(const row of rows){
    if(row.parent_unit_id) continue;
    const base={id:Number(row.id),label:row.label,property:row.name,propertyId:Number(row.property_id),revision:Number(row.revision)};
    if(row.status==='vacant' && !row.lease_id && !row.turn_status) candidates.push(base);
    parents.set(base.id,{...base,beds:[],available:0,occupied:0,held:0,restorable:true});
  }
  for(const row of rows){
    const room=parents.get(Number(row.parent_unit_id));
    if(!room) continue;
    const lease=row.lease_id?{id:Number(row.lease_id),status:row.lease_status,start:fmtDate(row.start_on),
      end:fmtDate(row.end_on),moveOut:fmtDate(row.move_out_on),resident:row.resident,rent:Number(row.rent)}:null;
    const available=!lease && row.status==='vacant' && (!row.turn_status || row.turn_status==='ready');
    const occupied=lease && lease.status!=='draft' && lease.start<=today;
    if(available) room.available++;
    else if(occupied) room.occupied++;
    else if(lease) room.held++;
    if(lease || row.turn_status || !['vacant','offline'].includes(row.status)) room.restorable=false;
    room.beds.push({id:Number(row.id),label:row.label,slot:Number(row.slot),status:row.status,
      rate:row.market_rent_cents==null?null:Number(row.market_rent_cents),lease,turn:row.turn_status,available});
  }
  const rooms=[...parents.values()].filter(r=>r.beds.length);
  for(const room of rooms) room.beds.sort((a,b)=>a.slot-b.slot);
  return {today,candidates,rooms};
}
