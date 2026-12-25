// Only the parent OR its enabled beds are rental inventory. Old lease links
// continue to resolve even after staff restore the whole unit.
import {fail} from '../crm/store.js';
import {fmtDate} from '../field/store.js';

export const rentalUnitSql=`NOT EXISTS (SELECT 1 FROM pm_beds bs
  WHERE bs.workspace_id=u.workspace_id AND bs.project_id=u.project_id
    AND bs.property_id=u.property_id AND bs.parent_unit_id=u.id AND bs.enabled=1)
  AND NOT EXISTS (SELECT 1 FROM pm_beds bs
  WHERE bs.workspace_id=u.workspace_id AND bs.project_id=u.project_id
    AND bs.property_id=u.property_id AND bs.unit_id=u.id AND bs.enabled=0)`;

// The caller holds the unit lock. Use current reads so a concurrent switch
// between whole-unit and bed leasing never sees a stale inventory snapshot.
async function bedState(db,scope,id){
  return db.get(`SELECT b.parent_unit_id,b.unit_id,b.enabled FROM pm_beds b
    WHERE b.workspace_id=? AND b.project_id=? AND (b.unit_id=? OR b.parent_unit_id=?)
    ORDER BY b.enabled DESC LIMIT 1 FOR UPDATE`,[scope.workspaceId,scope.projectId,id,id]);
}
export async function requireRentalUnit(db,scope,unit){
  const row=await bedState(db,scope,unit.id);
  if(!row) return false;
  if(Number(row.parent_unit_id)===Number(unit.id)){
    if(row.enabled) fail(409,'This unit is rented by the bed. Open Student housing to choose a bed or restore the whole unit.');
    return false;
  }
  if(!row.enabled) fail(409,'This bed is offline. Open Student housing to manage the whole unit.');
  return true;
}
export async function requireBedEdit(db,scope,unit,fields){
  if(fields.label===unit.label && fields.status===unit.status) return;
  const row=await bedState(db,scope,unit.id);
  if(!row) return;
  if(fields.label!==unit.label) fail(409,'Room and bed labels are linked. Keep this label to preserve the bed history.');
  if(Number(row.parent_unit_id)===Number(unit.id) && !row.enabled) return;
  if(Number(row.unit_id)!==Number(unit.id) || !row.enabled)
    fail(409,'Manage whole-unit and bed availability in Student housing.');
  if(!['vacant','offline'].includes(fields.status) || !['vacant','offline'].includes(unit.status))
    fail(409,'Use the bed lease or turnover to change occupancy.');
  await requireClearUnit(db,scope,unit.id);
}
export async function requireClearUnit(db,scope,id,{allowReady=false}={}){
  const args=[scope.workspaceId,scope.projectId,id];
  const lease=await db.get(`SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=?
    AND unit_id=? AND status<>'ended' LIMIT 1 FOR UPDATE`,args);
  if(lease) fail(409,'Review the open lease or draft before changing this space.');
  const turn=await db.get(`SELECT id,status FROM pm_turnovers WHERE workspace_id=? AND project_id=?
    AND unit_id=? AND status<>'leased' LIMIT 1 FOR UPDATE`,args);
  if(turn && !(allowReady && turn.status==='ready')) fail(409,'Finish the open turnover before changing this space.');
}
function fixedTerm(end){
  if(!end) fail(400,'Enter a term end date for this bed.');
}
export async function requireBedDraft(db,scope,unit,end){
  if(!await requireRentalUnit(db,scope,unit)) return;
  fixedTerm(end);
  if(unit.status!=='vacant') fail(409,'Choose a vacant bed.');
  await requireClearUnit(db,scope,unit.id,{allowReady:true});
}

// A contact row serializes assignments of the same person to different rooms.
// A conflict never identifies another property or its residents.
async function checkDates(db,scope,lease,contactId,start,end){
  const args=[scope.workspaceId,scope.projectId,Number(contactId)];
  const person=await db.get('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',args);
  if(!person) fail(404,'Contact not found.');
  const clash=await db.get(`SELECT x.id FROM pm_lease_parties x JOIN pm_leases l
      ON l.workspace_id=x.workspace_id AND l.project_id=x.project_id AND l.id=x.lease_id
    JOIN pm_beds b ON b.workspace_id=l.workspace_id AND b.project_id=l.project_id AND b.unit_id=l.unit_id
    WHERE x.workspace_id=? AND x.project_id=? AND x.contact_id=? AND x.role='tenant'
      AND l.id<>? AND l.status<>'ended' AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?)
    LIMIT 1 FOR UPDATE`,[...args,lease.id,end,start]);
  if(clash) fail(409,'This resident already has a bed lease or draft during this term. Check their dates.');
}
export async function requireBedResident(db,scope,lease,contactId,role){
  if(role==='cosigner') return;
  const row=await bedState(db,scope,lease.unit_id);
  if(!row || Number(row.unit_id)!==Number(lease.unit_id)) return;
  const args=[scope.workspaceId,scope.projectId,lease.id];
  const current=await db.get(`SELECT id FROM pm_lease_parties WHERE workspace_id=? AND project_id=?
    AND lease_id=? AND role='tenant' LIMIT 1 FOR UPDATE`,args);
  if(role!=='tenant' || current) fail(409,'Each bed has one resident. Use a separate bed for another resident.');
  const term=await db.get('SELECT start_on,end_on FROM pm_leases WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',args);
  fixedTerm(term?.end_on);
  await checkDates(db,scope,lease,contactId,fmtDate(term.start_on),fmtDate(term.end_on));
}
export async function requireBedTerm(db,scope,lease,start,end){
  const row=await bedState(db,scope,lease.unit_id);
  if(!row || Number(row.unit_id)!==Number(lease.unit_id)) return;
  fixedTerm(end);
  const person=await db.get(`SELECT contact_id FROM pm_lease_parties WHERE workspace_id=? AND project_id=?
    AND lease_id=? AND role='tenant' LIMIT 1 FOR UPDATE`,[scope.workspaceId,scope.projectId,lease.id]);
  if(person) await checkDates(db,scope,lease,person.contact_id,start,end);
}
